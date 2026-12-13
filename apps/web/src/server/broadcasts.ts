import { createHash } from "node:crypto";
import { and, eq, isNotNull } from "drizzle-orm";
import {
  BROADCASTS_SETTINGS,
  BroadcastWebhookIngestResult,
} from "@owneverything/contracts";
import {
  ActionError,
  EMAIL_MANAGE,
  isAppEnabled,
  readAppSecrets,
  verifyStandardWebhook,
} from "@owneverything/core";
import { getWorkspace, type Workspace } from "@owneverything/host/server";
import {
  openSenderSecret,
  resolveBroadcastsEncryptionKey,
} from "@owneverything/mod-broadcasts/credentials";
import { broadcastSenders } from "@owneverything/mod-broadcasts/schema";
import { BROADCASTS_WEBHOOK_SERVICE } from "@owneverything/mod-broadcasts/server";
import { createBroadcastUnsubscribeHandler } from "@owneverything/mod-broadcasts/unsubscribe";
import {
  MAX_BROADCAST_WEBHOOK_BYTES,
  extractStandardWebhookHeaders,
  verifyAndNormalizeBroadcastWebhook,
  type WebhookSecretCandidate,
} from "@owneverything/mod-broadcasts/webhooks";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;

function jsonReply(
  status: number,
  body: object,
  headers: HeadersInit = {},
): Response {
  return Response.json(body, {
    status,
    headers: { ...NO_STORE_HEADERS, ...headers },
  });
}

async function readBoundedWebhookBody(
  request: Request,
): Promise<
  | { readonly ok: true; readonly raw: Buffer }
  | { readonly ok: false; readonly status: 400 | 413; readonly error: string }
> {
  const declaredRaw = request.headers.get("content-length");
  if (declaredRaw !== null) {
    const declared = Number(declaredRaw.trim());
    if (!Number.isFinite(declared) || declared < 0) {
      return { ok: false, status: 400, error: "Invalid content-length" };
    }
    if (declared > MAX_BROADCAST_WEBHOOK_BYTES) {
      return { ok: false, status: 413, error: "Request body too large" };
    }
  }
  const reader = request.body?.getReader();
  if (!reader) {
    return { ok: true, raw: Buffer.alloc(0) };
  }

  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.length;
      if (total > MAX_BROADCAST_WEBHOOK_BYTES) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, status: 413, error: "Request body too large" };
      }
      chunks.push(part.value);
    }
  } catch {
    return { ok: false, status: 400, error: "Unable to read request body" };
  } finally {
    reader.releaseLock();
  }
  return { ok: true, raw: Buffer.concat(chunks) };
}

/**
 * Legacy RFC 8058 one-click and browser confirmation unsubscribe endpoint
 * (`/api/broadcasts/unsubscribe`) for workspaces using pre-GROW-7 per-app secrets
 * (ADR 0086). Canonical links use `/p/u/:token`.
 */
export async function handleBroadcastUnsubscribe(
  request: Request,
  workspace = getWorkspace(),
) {
  if (!workspace) {
    return new Response("Workspace is not configured", {
      status: 503,
      headers: { ...NO_STORE_HEADERS },
    });
  }
  return createBroadcastUnsubscribeHandler(
    { runtime: workspace.platform.runtime, db: workspace.platform.db },
    { organizationId: workspace.config.organizationId },
  )(request);
}

export interface BroadcastEmailWebhookOptions {
  readonly encryptionKey?: string | undefined;
  readonly globalSigningSecret?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly nowMs?: number | undefined;
}

/**
 * Signed inbound email delivery feedback webhook handler (`POST /webhooks/email/broadcasts`).
 *
 * - Enforces a 256 KiB body cap (`413`).
 * - Verifies Standard Webhooks signatures over exact raw bytes, splitting rotated
 *   comma-separated `whsec_...` entries into individual candidates.
 * - Strictly scopes `"sender"` and `"workspace"` secrets to `workspace.config.organizationId`
 *   and requires signed `organizationId` matching the workspace on `"global"` secrets (`403`).
 * - Invokes `broadcasts.webhook.ingest` when Broadcasts is enabled; when disabled, still
 *   records `marketing_all` suppressions via `workspace.suppression.add` for `hard_bounce`
 *   and `complaint` events (`200`).
 */
export async function handleBroadcastEmailWebhook(
  request: Request,
  workspace: Workspace = getWorkspace(),
  options: BroadcastEmailWebhookOptions = {},
): Promise<Response> {
  if (request.method.toUpperCase() !== "POST") {
    return jsonReply(
      405,
      { error: "Method Not Allowed" },
      { Allow: "POST" },
    );
  }
  if (!workspace) {
    return jsonReply(503, { error: "Workspace is not configured" });
  }

  const bounded = await readBoundedWebhookBody(request);
  if (!bounded.ok) {
    return jsonReply(bounded.status, { error: bounded.error });
  }

  const env = options.env ?? process.env;
  const organizationId = workspace.config.organizationId;
  const candidateSecrets: WebhookSecretCandidate[] = [];

  const senderRows = await workspace.platform.db
    .select({
      id: broadcastSenders.id,
      credentialVersion: broadcastSenders.credentialVersion,
      webhookSecretEncrypted: broadcastSenders.webhookSecretEncrypted,
    })
    .from(broadcastSenders)
    .where(
      and(
        eq(broadcastSenders.organizationId, organizationId),
        isNotNull(broadcastSenders.webhookSecretEncrypted),
      ),
    );

  const senderSecretEntries: Array<{ secret: string; senderId: string }> = [];
  const tokenOwners = new Map<string, Set<string>>();
  if (senderRows.length > 0) {
    try {
      const encKey = resolveBroadcastsEncryptionKey(options.encryptionKey, env);
      for (const row of senderRows) {
        if (!row.webhookSecretEncrypted) continue;
        try {
          const decrypted = openSenderSecret(
            row.webhookSecretEncrypted,
            encKey,
            organizationId,
            row.id,
            row.credentialVersion,
            "webhook_secret",
          ).trim();
          if (!decrypted) continue;
          for (const part of decrypted.split(",")) {
            const token = part.trim();
            if (!token) continue;
            senderSecretEntries.push({ secret: token, senderId: row.id });
            let owners = tokenOwners.get(token);
            if (!owners) {
              owners = new Set<string>();
              tokenOwners.set(token, owners);
            }
            owners.add(row.id);
          }
        } catch {
          // Skip sender secrets that cannot be decrypted under the active key.
        }
      }
    } catch {
      // Broadcasts encryption key not configured; fall back to workspace/global secrets.
    }
  }

  const seenSharedTokens = new Set<string>();
  for (const entry of senderSecretEntries) {
    const owners = tokenOwners.get(entry.secret);
    if (owners && owners.size > 1) {
      if (seenSharedTokens.has(entry.secret)) continue;
      seenSharedTokens.add(entry.secret);
      candidateSecrets.push({
        secret: entry.secret,
        scope: "sender",
        organizationId,
      });
    } else {
      candidateSecrets.push({
        secret: entry.secret,
        scope: "sender",
        organizationId,
        senderId: entry.senderId,
      });
    }
  }

  try {
    const appSecrets = await readAppSecrets(
      workspace.platform.db,
      organizationId,
      "broadcasts",
    );
    const workspaceSecret =
      appSecrets[BROADCASTS_SETTINGS.emailWebhookSecret]?.trim();
    if (workspaceSecret) {
      candidateSecrets.push({
        secret: workspaceSecret,
        scope: "workspace",
        organizationId,
      });
    }
  } catch {
    // App encryption key unavailable or app secret unreadable; fall back to global secret.
  }

  const globalSecret = (
    options.globalSigningSecret ??
    env["OWNEVERYTHING_EMAIL_WEBHOOK_SIGNING_SECRET"]
  )?.trim();
  if (globalSecret) {
    candidateSecrets.push({
      secret: globalSecret,
      scope: "global",
    });
  }

  const verified = verifyAndNormalizeBroadcastWebhook({
    rawBody: bounded.raw,
    headers: request.headers,
    candidateSecrets,
    ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
  });

  if (!verified.ok) {
    return jsonReply(verified.status, {
      error: verified.message,
      code: verified.code,
    });
  }

  if (verified.organizationId !== organizationId) {
    return jsonReply(403, {
      error: "Webhook tenant does not match workspace",
      code: "TENANT_MISMATCH",
    });
  }

  let uniqueSenderId: string | undefined = verified.senderId ?? undefined;
  if (uniqueSenderId) {
    const hdrs = extractStandardWebhookHeaders(request.headers);
    if (hdrs.id && hdrs.timestamp && hdrs.signature) {
      const matchedSenders = new Set<string>();
      for (const entry of senderSecretEntries) {
        if (
          verifyStandardWebhook({
            secret: entry.secret,
            id: hdrs.id,
            timestamp: hdrs.timestamp,
            signature: hdrs.signature,
            rawBody: bounded.raw,
            ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
          })
        ) {
          matchedSenders.add(entry.senderId);
          if (matchedSenders.size > 1) break;
        }
      }
      uniqueSenderId =
        matchedSenders.size === 1 ? [...matchedSenders][0] : undefined;
    }
  }

  const recordDisabledFallback = async (): Promise<Response> => {
    if (verified.event.kind === "ignored") {
      return jsonReply(200, {
        ok: true,
        duplicate: false,
        outcome: "ignored",
        webhookEventId: null,
        suppressedCount: 0,
        circuitBreakerTripped: false,
      });
    }
    let suppressedCount = 0;
    for (let i = 0; i < verified.event.recipientEmails.length; i += 1) {
      const email = verified.event.recipientEmails[i]!;
      const sourceEventId =
        verified.event.recipientEmails.length === 1
          ? verified.event.sourceEventId.slice(0, 200)
          : `${verified.event.sourceEventId.slice(0, 150)}:${i}:${createHash("sha256").update(email).digest("hex").slice(0, 16)}`;
      await workspace.platform.runtime.execute(
        "workspace.suppression.add",
        {
          matchKind: "address",
          target: email,
          scope: "marketing_all",
          reason: verified.event.kind,
          consentSource: `${verified.event.provider}:webhook`,
          sourceEventId,
        },
        {
          organizationId,
          actor: { kind: "service", id: BROADCASTS_WEBHOOK_SERVICE },
          permissions: [EMAIL_MANAGE],
          allowedActions: ["workspace.suppression.add"],
        },
        `broadcasts:webhook:disabled:${verified.event.provider}:${verified.event.eventHash}:${i}`,
      );
      suppressedCount += 1;
    }
    return jsonReply(200, {
      ok: true,
      duplicate: false,
      outcome: "processed",
      webhookEventId: null,
      suppressedCount,
      circuitBreakerTripped: false,
    });
  };

  try {
    const enabled = await isAppEnabled(
      workspace.platform.db,
      organizationId,
      "broadcasts",
    );
    if (!enabled) {
      return await recordDisabledFallback();
    }

    try {
      const result = BroadcastWebhookIngestResult.parse(
        await workspace.platform.runtime.execute(
          "broadcasts.webhook.ingest",
          {
            provider: verified.event.provider,
            sourceEventId: verified.event.sourceEventId,
            eventType: verified.event.eventType,
            payloadHash: verified.event.payloadHash,
            kind: verified.event.kind,
            recipientEmails: verified.event.recipientEmails,
            providerMessageId: verified.event.providerMessageId,
            occurredAt: verified.event.occurredAt,
            ...(uniqueSenderId ? { senderId: uniqueSenderId } : {}),
          },
          {
            organizationId,
            actor: { kind: "service", id: BROADCASTS_WEBHOOK_SERVICE },
            permissions: ["broadcasts:ingest"],
            allowedActions: ["broadcasts.webhook.ingest"],
          },
          `broadcasts:webhook:${verified.event.provider}:${verified.event.eventHash}`,
        ),
      );
      return jsonReply(200, result);
    } catch (err) {
      if (
        err instanceof ActionError &&
        err.code === "FORBIDDEN" &&
        /disabled in this workspace/i.test(err.message)
      ) {
        return await recordDisabledFallback();
      }
      throw err;
    }
  } catch (error) {
    if (error instanceof ActionError) {
      const status =
        error.code === "INVALID_INPUT"
          ? 400
          : error.code === "FORBIDDEN"
            ? 403
            : error.code === "NOT_FOUND"
              ? 404
              : 409;
      return jsonReply(status, { error: error.message });
    }
    return jsonReply(503, { error: "Webhook could not be processed; retry" });
  }
}
