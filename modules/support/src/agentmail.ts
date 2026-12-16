import { createHash } from "node:crypto";
import { z } from "zod";
import {
  EmailAddress,
  EmailConnectionAgentMailPort,
  EmailOutboundPort,
  IngestSupportEmailResult,
  OutboundEmail,
  PLUGIN_API_VERSION,
  type EmailOutbound,
  type InboundEmail,
} from "@owneverything/contracts";
import {
  ActionError,
  verifyStandardWebhook,
  type ActionRuntime,
  type ServerPlugin,
} from "@owneverything/core";
import { agentMailAccount } from "./agentmail-account.ts";
import { isInternetMessageId, SUPPORT_EMAIL_INBOUND } from "./email.ts";

/**
 * AgentMail (https://agentmail.to) as the first `email.outbound` adapter and
 * inbound webhook for Support (ADR 0080). Plain `fetch`, no SDK. Request and
 * payload shapes follow the public documentation:
 *
 * - send: https://docs.agentmail.to/api-reference/inboxes/messages/send
 * - reply: https://docs.agentmail.to/api-reference/inboxes/messages/reply
 * - `message.received`: https://docs.agentmail.to/api-reference/webhooks/events/message-received
 * - delivery, retries and deduplication: https://docs.agentmail.to/webhooks-overview
 * - signatures: https://docs.agentmail.to/webhook-verification
 */
export const AGENTMAIL_PROVIDER = "agentmail";
const DEFAULT_BASE_URL = "https://api.agentmail.to";
const MAX_RESPONSE = 64 * 1024;
/** AgentMail leaves a body out of the webhook above 64 KiB; the envelope stays well under this. */
export const MAX_AGENTMAIL_WEBHOOK_BYTES = 1024 * 1024;
const MAX_TEXT = 50_000;
/** AgentMail / Svix webhook signing secrets start with `whsec_` followed by base64 bytes. */
const AGENTMAIL_WEBHOOK_SECRET_PATTERN = /^whsec_[A-Za-z0-9+/]{16,}={0,2}$/;

export interface AgentMailOptions {
  /** Another AgentMail region, such as `https://api.agentmail.eu`. */
  baseUrl?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/** A sanitized failure. `code` is from a fixed list; provider text is never echoed. */
export class AgentMailFailure extends Error {
  constructor(readonly code: string) {
    super(`AgentMail send failed (${code})`);
    this.name = "AgentMailFailure";
  }
}

/**
 * Statuses that mean AgentMail refused the request, so no message exists. The
 * send and reply pages document 400 (validation), 403 (message rejected) and
 * 404 (inbox or message not found); 401 and 422 are the same kind of refusal.
 * Everything else, including 409, 429 and 5xx, is an unknown outcome.
 */
const REFUSED: Record<number, string> = {
  400: "validation_error",
  401: "unauthorized",
  403: "message_rejected",
  404: "not_found",
  422: "validation_error",
};

async function boundedJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new AgentMailFailure("empty_response");
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_RESPONSE) {
        await reader.cancel();
        throw new AgentMailFailure("response_too_large");
      }
      parts.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString("utf8"));
  } catch {
    throw new AgentMailFailure("invalid_response");
  }
}

/** `{ "message_id": "...", "thread_id": "..." }` on both endpoints. */
const SendResponse = z.object({
  message_id: z.string().min(1).max(998),
  thread_id: z.string().min(1).max(998),
});

export function agentMail(options: AgentMailOptions = {}): EmailOutbound {
  const base = new URL(options.baseUrl ?? DEFAULT_BASE_URL);
  const fetcher = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 15_000;
  return {
    provider: AGENTMAIL_PROVIDER,
    async send(input) {
      const apiKey = input.credentials["apiKey"];
      const parsed = OutboundEmail.safeParse(input.message);
      if (!parsed.success || !apiKey || /[\r\n]/.test(apiKey))
        return { status: "rejected", code: "invalid_request" };
      const message = parsed.data;
      // `encodeURIComponent` leaves dots alone, and URL normalization would
      // treat a segment of `.` or `..` as a path step to another endpoint.
      if (
        [message.from, message.replyToProviderMessageId].some(
          (segment) => segment === "." || segment === "..",
        )
      )
        return { status: "rejected", code: "invalid_request" };
      const inbox = `/v0/inboxes/${encodeURIComponent(message.from)}/messages`;
      const sendHeaders: Record<string, string> = {};
      if (message.headers?.["List-Unsubscribe"] !== undefined) {
        sendHeaders["List-Unsubscribe"] = message.headers["List-Unsubscribe"];
      }
      if (message.headers?.["List-Unsubscribe-Post"] !== undefined) {
        sendHeaders["List-Unsubscribe-Post"] =
          message.headers["List-Unsubscribe-Post"];
      }
      // Only when the conversation began with another provider.
      if (message.inReplyTo) {
        sendHeaders["In-Reply-To"] = message.inReplyTo;
        sendHeaders["References"] = [...message.references, message.inReplyTo]
          .filter((id, index, all) => all.indexOf(id) === index)
          .join(" ");
      }
      // AgentMail's message ID is the Message-ID header, so replying to it
      // lets AgentMail thread the reply and set In-Reply-To and References.
      // The reply endpoint takes no subject: AgentMail derives it from the
      // message answered, so `message.subject` is not sent on this path.
      const target = message.replyToProviderMessageId
        ? {
            path: `${inbox}/${encodeURIComponent(message.replyToProviderMessageId)}/reply`,
            body: { to: [message.to], text: message.text },
          }
        : {
            path: `${inbox}/send`,
            body: {
              to: [message.to],
              subject: message.subject,
              text: message.text,
              ...(message.replyTo ? { reply_to: [message.replyTo] } : {}),
              ...(Object.keys(sendHeaders).length > 0
                ? { headers: sendHeaders }
                : {}),
            },
          };
      // The send endpoint takes no idempotency key, so none is sent: a lost
      // response is an uncertain outcome that a person reconciles.
      const timeout = AbortSignal.timeout(timeoutMs);
      let response: Response;
      try {
        response = await fetcher(new URL(target.path, base), {
          method: "POST",
          redirect: "error",
          signal: input.signal
            ? AbortSignal.any([input.signal, timeout])
            : timeout,
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(target.body),
        });
      } catch {
        throw new AgentMailFailure("request_failed");
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        const refused = REFUSED[response.status];
        if (refused) return { status: "rejected", code: refused };
        throw new AgentMailFailure(
          response.status >= 500 ? "provider_unavailable" : "provider_error",
        );
      }
      const body = SendResponse.safeParse(await boundedJson(response));
      if (!body.success) throw new AgentMailFailure("invalid_response");
      return {
        status: "sent",
        providerMessageId: body.data.message_id,
        internetMessageId: isInternetMessageId(body.data.message_id)
          ? body.data.message_id
          : null,
        providerThreadId: body.data.thread_id,
      };
    },
  };
}

/** Always composed: the workspace's own settings decide whether it is used. */
export function agentMailPlugin(options: AgentMailOptions = {}): ServerPlugin {
  return {
    manifest: {
      name: "support-agentmail",
      version: "0.5.0",
      apiVersion: `^${PLUGIN_API_VERSION}`,
      description:
        "AgentMail adapter for outbound email, workspace email connections and Support's inbound mail webhook.",
      entities: [],
      permissions: [],
      publishes: [],
      subscribes: [],
      actions: [],
      provides: [EmailOutboundPort.key, EmailConnectionAgentMailPort.key],
    },
    install({ ports }) {
      ports.provide("support-agentmail", EmailOutboundPort, agentMail(options));
      // The same account, for workspace email connections (ADR 0089).
      ports.provide(
        "support-agentmail",
        EmailConnectionAgentMailPort,
        agentMailAccount(options),
      );
    },
  };
}

/* ---- Inbound webhook ---- */

const line = (max: number) =>
  z
    .string()
    .transform((value) => value.replace(/[\r\n]+/g, " ").slice(0, max));
/**
 * The `message` of a `message.received` event. Only the fields Support keeps
 * are read; everything else in the payload is dropped unparsed.
 */
const ReceivedMessage = z.object({
  inbox_id: z.string().min(1).max(320),
  thread_id: z.string().min(1).max(998),
  message_id: z.string().min(1).max(998),
  timestamp: z
    .string()
    .max(100)
    .refine((value) => !Number.isNaN(new Date(value).getTime())),
  from: z.string().optional(),
  // An older payload example names the sender `from_`, as a list.
  from_: z.array(z.string()).max(10).optional(),
  to: z.array(z.string()).optional(),
  subject: z.string().optional(),
  text: z.string().optional(),
  preview: z.string().optional(),
  in_reply_to: z.string().optional(),
  references: z.array(z.string()).optional(),
  attachments: z.array(z.unknown()).optional(),
  // Set instead of the body when the stored body is larger than 64 KiB.
  body_url: z.string().optional(),
});
const ReceivedEvent = z.object({
  event_type: z.string().max(100),
  event_id: z.string().min(1).max(500),
  message: z.unknown().optional(),
});
const messageId = (value: string | undefined) =>
  value && value.length <= 998 && !/[\r\n]/.test(value) ? value : null;

/** `Ada <ada@example.com>` or `ada@example.com` → the address alone. */
export function senderAddress(from: string): string | null {
  const bracketed = /<([^<>\s]+)>\s*$/.exec(from.trim());
  const address = EmailAddress.safeParse((bracketed?.[1] ?? from).trim());
  return address.success ? address.data.toLowerCase() : null;
}

/**
 * A verified AgentMail event as a neutral inbound message, or the reason it
 * is not one. Spam, blocked and unauthenticated mail arrive as their own
 * event types and never open a ticket.
 */
export function normalizeAgentMailEvent(
  payload: unknown,
):
  | { message: InboundEmail }
  | { ignored: "event_type" }
  | { invalid: z.ZodError } {
  const event = ReceivedEvent.safeParse(payload);
  if (!event.success) return { invalid: event.error };
  if (event.data.event_type !== "message.received")
    return { ignored: "event_type" };
  const received = ReceivedMessage.safeParse(event.data.message);
  if (!received.success) return { invalid: received.error };
  const mail = received.data;
  const from = (mail.from ?? mail.from_?.[0] ?? "").slice(0, 1000);
  // Plain text only. An HTML-only message keeps its preview and is marked cut.
  const text = mail.text ?? mail.preview ?? "";
  return {
    message: {
      provider: AGENTMAIL_PROVIDER,
      providerMessageId: mail.message_id,
      providerThreadId: mail.thread_id,
      internetMessageId: isInternetMessageId(mail.message_id)
        ? mail.message_id
        : null,
      inReplyTo: messageId(mail.in_reply_to),
      references: (mail.references ?? [])
        .map(messageId)
        .filter((id): id is string => id !== null)
        .slice(-100),
      inbox: mail.inbox_id,
      from,
      fromAddress: senderAddress(from),
      to: (mail.to ?? []).slice(0, 100).map((entry) => entry.slice(0, 1000)),
      subject: line(998).parse(mail.subject ?? ""),
      text: text.slice(0, MAX_TEXT),
      truncated:
        text.length > MAX_TEXT || mail.text === undefined || !!mail.body_url,
      hasAttachments: (mail.attachments?.length ?? 0) > 0,
      sentAt: new Date(mail.timestamp).toISOString(),
    },
  };
}

const answer = (status: number, body: object) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

/**
 * Driving adapter (ADR 0023 rule 5) for `POST /api/support/email/agentmail`:
 * bound the stream, verify the Svix signature over the exact bytes with the
 * workspace's own signing secret, and only then parse and call the trusted
 * intake action. It acknowledges after the action's transaction commits; a
 * failure before that returns a status AgentMail retries.
 */
export function createAgentMailWebhookHandler(
  runtime: Pick<ActionRuntime, "execute">,
  workspace: {
    organizationId: string;
    /** The workspace's settings, decrypted; read per delivery so a change needs no restart. */
    settings(): Promise<{ inbox: string | null; webhookSecret: string | null }>;
  },
  now = () => Date.now(),
) {
  return async (request: Request): Promise<Response> => {
    if (request.method !== "POST") return answer(405, { error: "POST required" });
    const id = request.headers.get("svix-id");
    const timestamp = request.headers.get("svix-timestamp");
    const signature = request.headers.get("svix-signature");
    if (!id || !timestamp || !signature)
      return answer(401, { error: "Invalid webhook signature" });
    const declared = Number(request.headers.get("content-length") ?? "0");
    if (declared > MAX_AGENTMAIL_WEBHOOK_BYTES)
      return answer(413, { error: "Request too large" });
    let settings: Awaited<ReturnType<typeof workspace.settings>>;
    try {
      settings = await workspace.settings();
    } catch {
      // Never echo configuration errors, which can name secrets.
      return answer(503, { error: "Email channel is not available; retry" });
    }
    if (
      !settings.webhookSecret ||
      !settings.inbox ||
      !AGENTMAIL_WEBHOOK_SECRET_PATTERN.test(settings.webhookSecret)
    )
      return answer(503, { error: "Email channel is not configured" });
    const reader = request.body?.getReader();
    if (!reader) return answer(400, { error: "Body required" });
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.length;
        if (size > MAX_AGENTMAIL_WEBHOOK_BYTES) {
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
    const raw = Buffer.concat(chunks);
    if (
      !verifyStandardWebhook({
        secret: settings.webhookSecret,
        id,
        timestamp,
        signature,
        rawBody: raw,
        nowMs: now(),
      })
    )
      return answer(401, { error: "Invalid webhook signature" });
    let payload: unknown;
    try {
      payload = JSON.parse(raw.toString("utf8"));
    } catch {
      return answer(400, { error: "Invalid JSON" });
    }
    const event = normalizeAgentMailEvent(payload);
    if ("ignored" in event) return answer(200, { ok: true, outcome: "ignored" });
    if ("invalid" in event)
      // Field paths and issue codes only: never echo sender values.
      return answer(400, {
        error: "Invalid event payload",
        issues: event.invalid.issues.slice(0, 10).map((issue) => ({
          path: issue.path.map(String).join(".") || "(body)",
          code: issue.code,
        })),
      });
    // Mail for another inbox, and mail from the desk's own address, is not
    // Support's. It is dropped here, before the intake action, so no retry
    // receipt remembers the decision: once the inbox setting is corrected the
    // same delivery is accepted.
    const inbox = settings.inbox.toLowerCase();
    if (
      event.message.inbox.toLowerCase() !== inbox ||
      event.message.fromAddress === inbox
    )
      return answer(200, { ok: true, outcome: "ignored" });
    // Identical bytes are one delivery however often they are redelivered; a
    // re-serialized copy of the same message is absorbed by the intake action.
    const key = `support.email:${AGENTMAIL_PROVIDER}:${createHash("sha256").update(raw).digest("hex")}`;
    try {
      const result = IngestSupportEmailResult.parse(
        await runtime.execute(
          "support.email.ingest",
          { message: event.message },
          {
            organizationId: workspace.organizationId,
            actor: { kind: "service", id: SUPPORT_EMAIL_INBOUND },
            permissions: ["support:mail"],
          },
          key,
        ),
      );
      return answer(200, { ok: true, outcome: result.outcome });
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
          NOT_FOUND: "Email channel is not available",
          FORBIDDEN: "Support is not accepting email in this workspace",
          CONFLICT: "Delivery conflicted; retry",
          INVALID_INPUT: "Message was not accepted",
        }[error.code];
        return answer(status, { error: message });
      }
      if (error instanceof z.ZodError)
        return answer(400, { error: "Message was not accepted" });
      return answer(503, { error: "Message could not be recorded; retry" });
    }
  };
}
