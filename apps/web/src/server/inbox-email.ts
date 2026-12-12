import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { IngestInboxEmailResult } from "@owneverything/contracts";
import { ActionError, type ActionRuntime, type Db } from "@owneverything/core";
import { getWorkspace } from "@owneverything/host/server";
import { credentialKey, openCredential } from "@owneverything/mod-inbox/credentials";
import {
  INBOX_EMAIL_INBOUND,
  MAX_INBOX_WEBHOOK_BYTES,
  parseProviderInboundEmail,
} from "@owneverything/mod-inbox/inbound-email";
import { mailboxes } from "@owneverything/mod-inbox/schema";
import { resolveInboxEncryptionKey } from "./platform.ts";

const WebhookProvider = z.enum(["agentmail", "resend", "cloudflare"]);
const MailboxId = z.uuid();

const answer = (status: number, body: object) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

export interface InboxEmailWebhookOptions {
  db: Db;
  runtime: Pick<ActionRuntime, "execute">;
  organizationId: string;
  encryptionKey?: string;
  now?: () => number;
}

/**
 * Provider-neutral inbound email webhook handler for
 * `POST /api/inbox/email/:provider/:mailboxId`.
 *
 * Reads exact raw bytes (max 1 MiB), looks up the mailbox server-side,
 * verifies the provider signature before JSON.parse, and returns a uniform
 * `401` on unknown, disabled, mismatched-provider, or unconfigured mailboxes
 * to prevent unauthenticated mailbox enumeration.
 */
export function createInboxEmailWebhookHandler(
  options: InboxEmailWebhookOptions,
) {
  const now = options.now ?? (() => Date.now());

  return async (
    request: Request,
    provider: string,
    mailboxId: string,
  ): Promise<Response> => {
    if (request.method !== "POST") {
      return answer(405, { error: "POST required" });
    }

    const parsedProvider = WebhookProvider.safeParse(provider);
    const parsedMailboxId = MailboxId.safeParse(mailboxId);
    if (!parsedProvider.success || !parsedMailboxId.success) {
      return answer(400, { error: "Invalid webhook target" });
    }

    let key: Buffer;
    try {
      const rawKey = options.encryptionKey?.trim();
      if (!rawKey) {
        return answer(503, { error: "Inbox email channel is not configured" });
      }
      key = credentialKey(rawKey);
    } catch {
      return answer(503, { error: "Inbox email channel is not configured" });
    }

    const declared = Number(request.headers.get("content-length") ?? "0");
    if (Number.isFinite(declared) && declared > MAX_INBOX_WEBHOOK_BYTES) {
      return answer(413, { error: "Request too large" });
    }

    let raw: Buffer;
    const reader = request.body?.getReader();
    if (!reader) {
      raw = Buffer.alloc(0);
    } else {
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        for (;;) {
          const part = await reader.read();
          if (part.done) break;
          size += part.value.length;
          if (size > MAX_INBOX_WEBHOOK_BYTES) {
            await reader.cancel();
            return answer(413, { error: "Request too large" });
          }
          chunks.push(part.value);
        }
      } catch {
        return answer(400, { error: "Unable to read request" });
      } finally {
        reader.releaseLock();
      }
      raw = Buffer.concat(chunks);
    }

    const [row] = await options.db
      .select({
        id: mailboxes.id,
        enabled: mailboxes.enabled,
        provider: mailboxes.provider,
        credentialVersion: mailboxes.credentialVersion,
        webhookSecretEncrypted: mailboxes.webhookSecretEncrypted,
      })
      .from(mailboxes)
      .where(
        and(
          eq(mailboxes.organizationId, options.organizationId),
          eq(mailboxes.id, parsedMailboxId.data),
        ),
      )
      .limit(1);

    if (
      !row ||
      !row.enabled ||
      row.provider !== parsedProvider.data ||
      !row.webhookSecretEncrypted
    ) {
      return answer(401, { error: "Invalid webhook signature" });
    }

    let webhookSecret: string;
    try {
      webhookSecret = openCredential(
        row.webhookSecretEncrypted,
        key,
        options.organizationId,
        row.id,
        row.credentialVersion,
      );
    } catch {
      return answer(401, { error: "Invalid webhook signature" });
    }

    const parsed = parseProviderInboundEmail(
      parsedProvider.data,
      raw,
      request.headers,
      webhookSecret,
      { nowMs: now() },
    );

    if (!parsed.ok) {
      if (parsed.reason === "invalid_signature") {
        return answer(401, { error: "Invalid webhook signature" });
      }
      if (parsed.reason === "invalid_json") {
        return answer(400, { error: "Invalid JSON" });
      }
      return answer(400, { error: "Invalid event payload" });
    }

    if (parsed.outcome === "ignored") {
      return answer(200, { ok: true, outcome: "ignored" });
    }

    const deliverySeed = [
      parsedProvider.data,
      row.id,
      parsed.message.providerMessageId,
      request.headers.get("svix-id") ??
        request.headers.get("webhook-id") ??
        createHash("sha256").update(raw).digest("hex"),
    ].join(":");
    const retryKey = `inbox.email:${parsedProvider.data}:${createHash("sha256").update(deliverySeed).digest("hex")}`;

    try {
      const result = IngestInboxEmailResult.parse(
        await options.runtime.execute(
          "inbox.email.ingest",
          {
            mailboxId: row.id,
            message: parsed.message,
            deliveredTo: parsed.deliveredTo,
            cc: parsed.cc,
          },
          {
            organizationId: options.organizationId,
            actor: { kind: "service", id: INBOX_EMAIL_INBOUND },
            permissions: ["inbox:run"],
          },
          retryKey,
        ),
      );
      return answer(200, { ok: true, ...result });
    } catch (error) {
      if (error instanceof ActionError) {
        if (error.code === "NOT_FOUND") {
          return answer(401, { error: "Invalid webhook signature" });
        }
        const status = {
          FORBIDDEN: 403,
          CONFLICT: 409,
          INVALID_INPUT: 400,
        }[error.code];
        const message = {
          FORBIDDEN: "Inbox is not accepting email in this workspace",
          CONFLICT: "Delivery conflicted; retry",
          INVALID_INPUT: "Message was not accepted",
        }[error.code];
        return answer(status, { error: message });
      }
      if (error instanceof z.ZodError) {
        return answer(400, { error: "Message was not accepted" });
      }
      return answer(503, { error: "Message could not be recorded; retry" });
    }
  };
}

export async function handleInboxEmailWebhook(
  request: Request,
  provider: string,
  mailboxId: string,
): Promise<Response> {
  const workspace = getWorkspace();
  if (!workspace) {
    return answer(503, { error: "Workspace is not configured" });
  }
  const encryptionKey = resolveInboxEncryptionKey();
  return createInboxEmailWebhookHandler({
    db: workspace.platform.db,
    runtime: workspace.platform.runtime,
    organizationId: workspace.config.organizationId,
    ...(encryptionKey ? { encryptionKey } : {}),
  })(request, provider, mailboxId);
}
