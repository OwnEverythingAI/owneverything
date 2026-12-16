import { createHash } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import {
  IngestInboxEmailResult,
  IngestOutboundWebhookFeedbackResult,
} from "@owneverything/contracts";
import {
  ActionError,
  isAppEnabled,
  markEmailConnectionWebhookVerified,
  readEmailConnectionWebhookSecret,
  verifyStandardWebhook,
  type ActionRuntime,
  type Db,
} from "@owneverything/core";
import { getWorkspace } from "@owneverything/host/server";
import {
  INBOX_EMAIL_INBOUND,
  parseProviderInboundEmail,
} from "@owneverything/mod-inbox/inbound-email";
import { mailboxes } from "@owneverything/mod-inbox/schema";
import { OUTBOUND_WEBHOOK_SERVICE } from "@owneverything/mod-outbound";
import { normalizeOutboundWebhookPayload } from "./outbound.ts";
import {
  defaultEmailWebhookLogger,
  emitEmailWebhookLog,
  type EmailWebhookLogger,
  type WebhookConsumerOutcomeLog,
  type WebhookValidationIssue,
} from "./webhook-log.ts";

/**
 * The one webhook a workspace email connection receives its provider's events
 * on (ADR 0089): `POST /webhooks/email/agentmail/:connectionId`.
 *
 * A driving adapter (ADR 0023 rule 5). It bounds the body, verifies the
 * Standard Webhooks signature over the exact bytes with the connection's own
 * secret, and only then parses anything. A verified event goes to the intake
 * action of each app it concerns, under that app's own service identity:
 *
 * - `message.bounced`, `message.complained` → Outbound's feedback intake,
 *   which feeds deliverability circuit breakers and suppressions.
 * - `message.received` → the Inbox mailbox linked to this connection for the
 *   inbox the event names. Inbox publishes `inbox.message.received`, which
 *   Outbound's stop-on-reply already listens for.
 *
 * `/webhooks/email/outbound` and `/api/inbox/email/:provider/:mailboxId` are
 * unchanged and keep serving mailboxes that hold their own secrets.
 */
export const MAX_EMAIL_CONNECTION_WEBHOOK_BYTES = 1024 * 1024;
/** A provider posts a small JSON document; a body that trickles in is not one. */
const READ_DEADLINE_MS = 10_000;

const WEBHOOK_PROVIDERS = ["agentmail"] as const;
const Provider = z.enum(WEBHOOK_PROVIDERS);
const ConnectionId = z.uuid();
const Envelope = z.object({
  event_type: z.string().min(1).max(100),
  event_id: z.string().min(1).max(500).optional(),
});

const answer = (status: number, body: object) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
/** One answer for every connection that cannot receive, so none can be told apart. */
const refused = () => answer(401, { error: "Invalid webhook signature" });

type ConsumerOutcome = {
  consumer: "outbound" | "inbox";
  outcome: string;
  /** The provider should deliver again: nothing was decided. */
  retry: boolean;
};

export interface EmailConnectionWebhookOptions {
  db: Db;
  runtime: Pick<ActionRuntime, "execute">;
  organizationId: string;
  now?: () => number;
  log?: EmailWebhookLogger;
}

async function readBounded(
  request: Request,
): Promise<{ raw: Buffer } | { status: 400 | 408 | 413 }> {
  const reader = request.body?.getReader();
  if (!reader) return { status: 400 };
  const chunks: Uint8Array[] = [];
  let size = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), READ_DEADLINE_MS);
  });
  try {
    for (;;) {
      const part = await Promise.race([reader.read(), deadline]);
      if (part === "timeout") {
        await reader.cancel().catch(() => undefined);
        return { status: 408 };
      }
      if (part.done) break;
      size += part.value.length;
      if (size > MAX_EMAIL_CONNECTION_WEBHOOK_BYTES) {
        await reader.cancel().catch(() => undefined);
        return { status: 413 };
      }
      chunks.push(part.value);
    }
  } catch {
    return { status: 400 };
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
  return { raw: Buffer.concat(chunks) };
}

/** What a consumer's refusal means for the delivery. Never its message. */
function failure(
  consumer: ConsumerOutcome["consumer"],
  error: unknown,
): ConsumerOutcome {
  if (error instanceof ActionError) {
    // A conflict is a race with another delivery; anything else the action
    // decided and would decide again.
    return error.code === "CONFLICT"
      ? { consumer, outcome: "conflict", retry: true }
      : { consumer, outcome: "rejected", retry: false };
  }
  if (error instanceof z.ZodError)
    return { consumer, outcome: "rejected", retry: false };
  return { consumer, outcome: "unavailable", retry: true };
}

export function createEmailConnectionWebhookHandler(
  options: EmailConnectionWebhookOptions,
) {
  const now = options.now ?? (() => Date.now());
  const log = options.log ?? defaultEmailWebhookLogger;
  const { db, runtime, organizationId } = options;
  const emit = (
    status: number,
    outcome: string,
    extra: {
      provider?: string;
      eventType?: string;
      consumers?: readonly WebhookConsumerOutcomeLog[];
      issues?: readonly WebhookValidationIssue[];
    } = {},
  ) =>
    emitEmailWebhookLog(log, {
      time: new Date(now()).toISOString(),
      event: "webhook.email",
      route: "email-connection",
      organizationId,
      ...(extra.provider ? { provider: extra.provider } : {}),
      status,
      outcome,
      ...(extra.eventType ? { eventType: extra.eventType } : {}),
      ...(extra.consumers?.length ? { consumers: extra.consumers } : {}),
      ...(extra.issues?.length ? { issues: extra.issues } : {}),
    });

  return async (
    request: Request,
    provider: string,
    connectionId: string,
  ): Promise<Response> => {
    if (request.method !== "POST")
      return answer(405, { error: "POST required" });
    const id =
      request.headers.get("svix-id") ?? request.headers.get("webhook-id");
    const timestamp =
      request.headers.get("svix-timestamp") ??
      request.headers.get("webhook-timestamp");
    const signature =
      request.headers.get("svix-signature") ??
      request.headers.get("webhook-signature");
    if (!id || !timestamp || !signature) {
      emit(401, "missing_headers");
      return refused();
    }

    // Size is judged before anything is looked up, so the answer to an
    // oversized body is the same for a real connection and an invented one.
    const declared = Number(request.headers.get("content-length") ?? "0");
    if (
      Number.isFinite(declared) &&
      declared > MAX_EMAIL_CONNECTION_WEBHOOK_BYTES
    ) {
      emit(413, "payload_too_large");
      return answer(413, { error: "Request too large" });
    }
    const body = await readBounded(request);
    if ("status" in body) {
      emit(body.status, body.status === 413 ? "payload_too_large" : "read_failed");
      return answer(body.status, {
        error:
          body.status === 413 ? "Request too large" : "Unable to read request",
      });
    }
    const raw = body.raw;

    const parsedProvider = Provider.safeParse(provider);
    const parsedId = ConnectionId.safeParse(connectionId);
    if (!parsedProvider.success || !parsedId.success) {
      emit(401, "invalid_target");
      return refused();
    }

    let secret: string | null;
    try {
      secret = await readEmailConnectionWebhookSecret(
        db,
        organizationId,
        parsedId.data,
        parsedProvider.data,
      );
    } catch {
      emit(503, "secret_unavailable", { provider: parsedProvider.data });
      return answer(503, { error: "Webhook is not available; retry" });
    }
    if (
      !secret ||
      !verifyStandardWebhook({
        secret,
        id,
        timestamp,
        signature,
        rawBody: raw,
        nowMs: now(),
      })
    ) {
      emit(401, secret ? "invalid_signature" : "connection_unavailable", {
        provider: parsedProvider.data,
      });
      return refused();
    }

    let payload: unknown;
    try {
      payload = JSON.parse(raw.toString("utf8"));
    } catch {
      emit(400, "invalid_json", { provider: parsedProvider.data });
      return answer(400, { error: "Invalid JSON" });
    }
    const envelope = Envelope.safeParse(payload);
    if (!envelope.success) {
      emit(400, "invalid_envelope", {
        provider: parsedProvider.data,
        issues: envelope.error.issues.slice(0, 10).map((issue) => ({
          path: issue.path.map(String).join(".") || "(body)",
          code: issue.code,
        })),
      });
      return answer(400, { error: "Invalid event payload" });
    }

    // Proof the webhook works, for the setup card. Never worth failing over.
    await markEmailConnectionWebhookVerified(
      db,
      organizationId,
      parsedId.data,
      new Date(now()),
    ).catch(() => undefined);

    // The provider's event ID is the same on every retry and across every
    // webhook that carries the event; the delivery ID is not.
    const eventId = envelope.data.event_id ?? id;
    const retryKey = (consumer: string, target: string) =>
      `email-connection:${consumer}:${createHash("sha256")
        .update(
          [parsedProvider.data, parsedId.data, target, eventId].join("\n"),
        )
        .digest("hex")}`;
    const outcomes: ConsumerOutcome[] = [];
    const eventType = envelope.data.event_type;

    try {
      if (eventType === "message.bounced" || eventType === "message.complained") {
        if (await isAppEnabled(db, organizationId, "outbound")) {
          const normalized = normalizeOutboundWebhookPayload(payload, eventId);
          if (normalized.kind === "invalid") {
            outcomes.push({
              consumer: "outbound",
              outcome: "rejected",
              retry: false,
            });
          } else if (
            normalized.kind === "feedback" &&
            !normalized.providerInboxId
          ) {
            // Without the inbox it names, the event cannot be tied to mail
            // this connection sent.
            outcomes.push({
              consumer: "outbound",
              outcome: "unmatched",
              retry: false,
            });
          } else if (normalized.kind === "feedback") {
            try {
              const result = IngestOutboundWebhookFeedbackResult.parse(
                await runtime.execute(
                  "outbound.webhook.ingest",
                  {
                    ...normalized.payload,
                    emailConnectionId: parsedId.data,
                    providerInboxId: normalized.providerInboxId,
                  },
                  {
                    organizationId,
                    actor: { kind: "service", id: OUTBOUND_WEBHOOK_SERVICE },
                    permissions: ["outbound:run"],
                  },
                  retryKey("outbound", "feedback"),
                ),
              );
              outcomes.push({
                consumer: "outbound",
                outcome: result.duplicate
                  ? "duplicate"
                  : result.recorded
                    ? "recorded"
                    : "unmatched",
                retry: false,
              });
            } catch (error) {
              outcomes.push(failure("outbound", error));
            }
          }
        }
      } else if (eventType === "message.received") {
        if (await isAppEnabled(db, organizationId, "inbox")) {
          // The signature is checked again on the same bytes: this is the
          // function the per-mailbox route uses, so both normalize alike.
          const parsed = parseProviderInboundEmail(
            parsedProvider.data,
            raw,
            request.headers,
            secret,
            { nowMs: now() },
          );
          if (!parsed.ok) {
            if (parsed.reason === "invalid_signature") {
              emit(401, "invalid_signature", {
                provider: parsedProvider.data,
                eventType,
              });
              return refused();
            }
            emit(400, parsed.reason, {
              provider: parsedProvider.data,
              eventType,
              ...(parsed.issues ? { issues: parsed.issues } : {}),
            });
            return answer(400, { error: "Invalid event payload" });
          }
          if (parsed.outcome === "message") {
            // Only a mailbox linked to this connection, and only for the
            // inbox the event names. The index allows one such mailbox.
            const targets = await db
              .select({ id: mailboxes.id })
              .from(mailboxes)
              .where(
                and(
                  eq(mailboxes.organizationId, organizationId),
                  eq(mailboxes.emailConnectionId, parsedId.data),
                  eq(mailboxes.provider, parsedProvider.data),
                  eq(mailboxes.enabled, true),
                  sql`lower(${mailboxes.providerInboxId}) = ${parsed.message.inbox.toLowerCase()}`,
                ),
              )
              .limit(5);
            for (const target of targets) {
              try {
                const result = IngestInboxEmailResult.parse(
                  await runtime.execute(
                    "inbox.email.ingest",
                    {
                      mailboxId: target.id,
                      emailConnectionId: parsedId.data,
                      message: parsed.message,
                      deliveredTo: parsed.deliveredTo,
                      cc: parsed.cc,
                    },
                    {
                      organizationId,
                      actor: { kind: "service", id: INBOX_EMAIL_INBOUND },
                      permissions: ["inbox:run"],
                    },
                    retryKey(
                      "inbox",
                      `${target.id}\n${parsed.message.providerMessageId}`,
                    ),
                  ),
                );
                outcomes.push({
                  consumer: "inbox",
                  outcome: result.outcome,
                  retry: false,
                });
              } catch (error) {
                outcomes.push(failure("inbox", error));
              }
            }
          }
        }
      }
    } catch {
      // A lookup failed before any consumer decided anything.
      emit(503, "lookup_failed", {
        provider: parsedProvider.data,
        eventType,
      });
      return answer(503, { error: "Delivery could not be recorded; retry" });
    }

    const consumerSummaries = outcomes.map(({ consumer, outcome }) => ({
      consumer,
      outcome,
    }));
    // Every consumer is idempotent, so one that could not decide sends the
    // whole delivery back to the provider's retry schedule.
    if (outcomes.some((entry) => entry.retry)) {
      emit(503, "consumer_retry", {
        provider: parsedProvider.data,
        eventType,
        consumers: consumerSummaries,
      });
      return answer(503, { error: "Delivery could not be recorded; retry" });
    }
    const finalOutcome = outcomes.length === 0 ? "ignored" : "processed";
    emit(200, finalOutcome, {
      provider: parsedProvider.data,
      eventType,
      consumers: consumerSummaries,
    });
    return answer(200, {
      ok: true,
      outcome: finalOutcome,
      consumers: consumerSummaries,
    });
  };
}

export async function handleEmailConnectionWebhook(
  request: Request,
  provider: string,
  connectionId: string,
): Promise<Response> {
  const workspace = getWorkspace();
  if (!workspace) return answer(503, { error: "Workspace is not configured" });
  return createEmailConnectionWebhookHandler({
    db: workspace.platform.db,
    runtime: workspace.platform.runtime,
    organizationId: workspace.config.organizationId,
  })(request, provider, connectionId);
}
