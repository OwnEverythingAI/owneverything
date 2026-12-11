import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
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
 * The permissions of the `ops.alerts` service principal. The source's policy
 * opens a task or a ticket through Projects' and Support's public actions;
 * `project:read` finds a task that already references the alert.
 */
export const OPS_ALERT_SERVICE_PERMISSIONS = [
  "ops:ingest",
  "project:read",
  "project:write",
  "support:write",
] as const;

/**
 * What the store holds for one source key. `unreadable` means a sealed secret
 * exists but did not open, for example after the encryption key changed. It is
 * never the same as `none`: a source that has a stored secret must not fall
 * back to a host binding its owner believes was retired.
 */
export type StoredAlertSecret =
  | { status: "none" }
  | { status: "unreadable" }
  | { status: "stored"; secret: string };
/**
 * Signing secrets stored with the sources of one workspace (ADR 0079), as
 * `storedSourceSecrets` from `@owneverything/mod-ops/server` provides them.
 */
export interface StoredAlertSecrets {
  organizationId: string;
  secret(sourceKey: string): Promise<StoredAlertSecret>;
}
/**
 * At least one of `sources` and `stored`. A key with a stored secret verifies
 * against it alone; a host binding applies only to a key that has no stored
 * secret, so rotating in the workspace always retires the secret it replaces.
 * `log` receives operator messages, which never contain a secret; it defaults
 * to `console.error`.
 */
export type OpsAlertHandlerConfig = (
  | (z.input<typeof OpsAlertWebhookConfig> & { stored?: StoredAlertSecrets })
  | { sources?: undefined; stored: StoredAlertSecrets }
) & { log?: (message: string) => void };

/** One operator message per source key per minute, however many requests arrive. */
const UNREADABLE_LOG_INTERVAL_MS = 60_000;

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
 *
 * Until the signature verifies, the answer never depends on the source key:
 * an unknown key, a key with no secret, a stored secret that does not open and
 * a wrong signature all receive the same 401, after the same work. Only
 * checks on the request alone (method, header shape, body size) answer
 * earlier, and they answer every key alike. Content type and payload are
 * judged after verification.
 */
export function createOpsAlertHandler(
  runtime: Pick<ActionRuntime, "execute">,
  configuration: OpsAlertHandlerConfig,
  now = () => Date.now(),
) {
  const { stored, log = console.error, ...hostConfiguration } = configuration;
  const bindings = new Map<string, z.infer<typeof OpsAlertSourceBinding>>();
  // Host bindings are optional only when stored secrets are available.
  if (hostConfiguration.sources || !stored)
    for (const source of OpsAlertWebhookConfig.parse(hostConfiguration).sources)
      bindings.set(source.key, source);
  // Signs requests for keys that have no secret, so they cost what a real check costs.
  const decoy = randomBytes(32).toString("hex");
  const unreadableLogged = new Map<string, number>();
  const invalid = () => reply(401, { error: "Invalid alert signature" });
  return async (request: Request, sourceKey: string): Promise<Response> => {
    if (request.method !== "POST") return reply(405, { error: "POST required" });
    const timestamp = request.headers.get("x-owneverything-timestamp") ?? "";
    const signature = request.headers.get("x-owneverything-signature") ?? "";
    if (
      !/^\d{10}$/.test(timestamp) ||
      Math.abs(now() / 1000 - Number(timestamp)) >
        ALERT_SIGNATURE_WINDOW_SECONDS ||
      !/^v1=[a-f0-9]{64}$/.test(signature) ||
      !AlertSourceKey.safeParse(sourceKey).success
    )
      return invalid();
    // The size bound holds while reading, before anything is verified. It
    // depends on the request alone, so every key receives the same 413.
    const declared = Number(request.headers.get("content-length") ?? "0");
    if (declared > MAX_ALERT_BODY_BYTES)
      return reply(413, { error: "Request too large" });
    const chunks: Uint8Array[] = [];
    const reader = request.body?.getReader();
    if (reader) {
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
    }
    const raw = Buffer.concat(chunks);
    let binding: { key: string; organizationId: string; secret: string } | undefined;
    let unreadable = false;
    if (stored) {
      let found: StoredAlertSecret;
      try {
        found = await stored.secret(sourceKey);
      } catch {
        // The store could not be read at all, whatever the key: retryable, and nothing about it is echoed.
        return reply(503, { error: "Alert could not be recorded; retry" });
      }
      if (found.status === "stored")
        binding = {
          key: sourceKey,
          organizationId: stored.organizationId,
          secret: found.secret,
        };
      else if (found.status === "unreadable") {
        unreadable = true;
        const last = unreadableLogged.get(sourceKey) ?? -Infinity;
        if (now() - last >= UNREADABLE_LOG_INTERVAL_MS) {
          unreadableLogged.set(sourceKey, now());
          log(
            `Ops alert source "${sourceKey}" has a stored signing secret that cannot be opened, so its deliveries are refused. Restore the encryption key or rotate the source's secret.`,
          );
        }
      }
    }
    // A stored secret that does not open never falls back to host configuration:
    // the owner who rotated it believes the host secret is retired.
    if (!binding && !unreadable) binding = bindings.get(sourceKey);
    const expected = signAlert(binding?.secret ?? decoy, timestamp, raw);
    const matches = timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
    if (!binding || !matches) return invalid();
    if (!request.headers.get("content-type")?.startsWith("application/json"))
      return reply(415, { error: "JSON required" });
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
      permissions: [...OPS_ALERT_SERVICE_PERMISSIONS],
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
