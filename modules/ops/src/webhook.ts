import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { AlertSourceKey, AlertWebhookV1 } from "@owneverything/contracts";
import { ActionError, type ActionRuntime } from "@owneverything/core";
import { OPS_ALERT_SERVICE } from "./index.ts";

/** Maximum accepted request body. Larger deliveries receive 413 before parsing. */
export const MAX_ALERT_BODY_BYTES = 256 * 1024;
/** Accepted clock difference between the sender's timestamp header and this server. */
export const ALERT_SIGNATURE_WINDOW_SECONDS = 300;

/**
 * Host configuration binds each source key to exactly one local workspace and
 * secret. Incoming JSON never selects a workspace, source or principal.
 */
export const OpsAlertSourceBinding = z.strictObject({
  key: AlertSourceKey,
  organizationId: z.string().min(1).max(200),
  secret: z.string().min(32).max(512),
});
export const OpsAlertWebhookConfig = z.strictObject({
  sources: z
    .array(OpsAlertSourceBinding)
    .min(1)
    .max(50)
    .refine(
      (all) => new Set(all.map((s) => s.key)).size === all.length,
      "Each source key may be configured once",
    ),
});

/**
 * Signing secrets stored with the sources of one workspace (ADR 0079), as
 * `storedSourceSecrets` from `@owneverything/mod-ops/server` provides them.
 * `secret` resolves to null for a key with no stored secret.
 */
export interface StoredAlertSecrets {
  organizationId: string;
  secret(sourceKey: string): Promise<string | null>;
}
/**
 * At least one of the two. A key with a stored secret verifies against it
 * alone; a host binding applies only to a key that has no stored secret, so
 * rotating in the workspace always retires the secret it replaces.
 */
export type OpsAlertHandlerConfig =
  | (z.input<typeof OpsAlertWebhookConfig> & { stored?: StoredAlertSecrets })
  | { sources?: undefined; stored: StoredAlertSecrets };

/** The signature a sender computes: HMAC-SHA256 over `v1:<timestamp>:` followed by the exact body bytes. */
export function signAlert(secret: string, timestamp: string, body: Uint8Array | string) {
  return `v1=${createHmac("sha256", secret).update(`v1:${timestamp}:`).update(body).digest("hex")}`;
}

const reply = (status: number, body: object) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

/** Field paths and issue codes only: never echo sender values. */
function issues(error: z.ZodError) {
  return error.issues.slice(0, 10).map((issue) => ({
    path: issue.path.map(String).join(".") || "(body)",
    code: issue.code,
  }));
}

/**
 * Driving adapter (ADR 0023 rule 5): authenticate the exact bytes, bound the
 * stream, then call the trusted ingest action. It acknowledges only after the
 * action's transaction commits; failures before commit return a retryable status.
 */
export function createOpsAlertHandler(
  runtime: Pick<ActionRuntime, "execute">,
  configuration: OpsAlertHandlerConfig,
  now = () => Date.now(),
) {
  const { stored, ...hostConfiguration } = configuration;
  const bindings = new Map<string, z.infer<typeof OpsAlertSourceBinding>>();
  // Host bindings are optional only when stored secrets are available.
  if (hostConfiguration.sources || !stored)
    for (const source of OpsAlertWebhookConfig.parse(hostConfiguration).sources)
      bindings.set(source.key, source);
  return async (request: Request, sourceKey: string): Promise<Response> => {
    if (request.method !== "POST") return reply(405, { error: "POST required" });
    const timestamp = request.headers.get("x-owneverything-timestamp") ?? "";
    const signature = request.headers.get("x-owneverything-signature") ?? "";
    // Unknown sources are indistinguishable from bad signatures.
    if (
      !/^\d{10}$/.test(timestamp) ||
      Math.abs(now() / 1000 - Number(timestamp)) >
        ALERT_SIGNATURE_WINDOW_SECONDS ||
      !/^v1=[a-f0-9]{64}$/.test(signature) ||
      !AlertSourceKey.safeParse(sourceKey).success
    )
      return reply(401, { error: "Invalid alert signature" });
    let binding: { key: string; organizationId: string; secret: string } | undefined;
    if (stored) {
      let secret: string | null;
      try {
        secret = await stored.secret(sourceKey);
      } catch {
        // The store could not be read: retryable, and nothing about it is echoed.
        return reply(503, { error: "Alert could not be recorded; retry" });
      }
      if (secret)
        binding = {
          key: sourceKey,
          organizationId: stored.organizationId,
          secret,
        };
    }
    binding ??= bindings.get(sourceKey);
    if (!binding) return reply(401, { error: "Invalid alert signature" });
    if (!request.headers.get("content-type")?.startsWith("application/json"))
      return reply(415, { error: "JSON required" });
    const declared = Number(request.headers.get("content-length") ?? "0");
    if (declared > MAX_ALERT_BODY_BYTES)
      return reply(413, { error: "Request too large" });
    const reader = request.body?.getReader();
    if (!reader) return reply(400, { error: "Body required" });
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.length;
        if (size > MAX_ALERT_BODY_BYTES) {
          await reader.cancel();
          return reply(413, { error: "Request too large" });
        }
        chunks.push(part.value);
      }
    } catch {
      return reply(400, { error: "Unable to read request" });
    } finally {
      reader.releaseLock();
    }
    const raw = Buffer.concat(chunks);
    const expected = signAlert(binding.secret, timestamp, raw);
    if (!timingSafeEqual(Buffer.from(signature), Buffer.from(expected)))
      return reply(401, { error: "Invalid alert signature" });
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString("utf8"));
    } catch {
      return reply(400, { error: "Invalid JSON" });
    }
    const alert = AlertWebhookV1.safeParse(parsed);
    if (!alert.success)
      return reply(400, {
        error: "Invalid alert payload",
        issues: issues(alert.error),
      });
    const principal = {
      organizationId: binding.organizationId,
      actor: { kind: "service" as const, id: OPS_ALERT_SERVICE },
      // The source's policy opens a task or a ticket through Projects' and
      // Support's public actions; project:read finds a task that already
      // references the alert.
      permissions: [
        "ops:ingest",
        "project:read",
        "project:write",
        "support:write",
      ],
    };
    // Identical bytes are one delivery, however often the sender retries or re-signs them.
    const key = `ops:${binding.key}:${createHash("sha256").update(raw).digest("hex")}`;
    try {
      const result = z
        .object({ alertId: z.string().nullable(), applied: z.boolean() })
        .parse(
          await runtime.execute(
            "ops.alert.ingest",
            { sourceKey: binding.key, alert: alert.data },
            principal,
            key,
          ),
        );
      return reply(200, { ok: true, ...result });
    } catch (error) {
      // Never echo payloads, database errors or policy internals.
      if (error instanceof ActionError) {
        const status = {
          NOT_FOUND: 404,
          FORBIDDEN: 403,
          CONFLICT: 409,
          INVALID_INPUT: 400,
        }[error.code];
        const message = {
          NOT_FOUND: "Alert source is not configured",
          FORBIDDEN: "Alert source is not accepting deliveries",
          CONFLICT: "Alert delivery conflicted; retry",
          INVALID_INPUT: "Alert was not accepted",
        }[error.code];
        return reply(status, { error: message });
      }
      if (error instanceof z.ZodError)
        return reply(400, { error: "Alert was not accepted" });
      return reply(503, { error: "Alert could not be recorded; retry" });
    }
  };
}
