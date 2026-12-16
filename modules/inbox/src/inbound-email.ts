import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import {
  InboundEmail,
  InboxMessageReceivedPayload,
  IngestInboxEmail,
  IngestInboxEmailResult,
  type InboxEmailProvider,
} from "@owneverything/contracts";
import {
  ActionError,
  isWorkspaceMember,
  verifyStandardWebhook,
  verifyTimestampedHmac,
  type ServerPlugin,
} from "@owneverything/core";
import { changed, mailbox, now } from "./access.ts";
import {
  addressDomain,
  cleanMessageId,
  isMailboxOwnedAddress,
  matchAliasRule,
  parseReferences,
  senderAddress,
} from "./routing.ts";
export { senderAddress } from "./routing.ts";
import { mailboxes, messages, threads, tombstones } from "./schema.ts";

export const INBOX_EMAIL_INBOUND = "inbox.inbound";
export const MAX_INBOX_WEBHOOK_BYTES = 1024 * 1024;
const MAX_TEXT = 50_000;

export type WebhookEmailProvider = Exclude<InboxEmailProvider, "gmail">;

export type HeaderLookup =
  | Headers
  | Readonly<Record<string, string | readonly string[] | undefined>>;

export type WebhookValidationIssue = {
  path: string;
  code: string;
};

export type ParsedProviderInboundEmail =
  | {
      ok: true;
      outcome: "message";
      message: InboundEmail;
      deliveredTo: string[];
      cc: string[];
    }
  | {
      ok: true;
      outcome: "ignored";
      reason: "event_type";
    }
  | {
      ok: false;
      reason: "invalid_signature" | "invalid_json" | "invalid_payload";
      issues?: readonly WebhookValidationIssue[];
    };

function summarizeZodIssues(error: z.ZodError): WebhookValidationIssue[] {
  return error.issues.slice(0, 10).map((issue) => ({
    path: issue.path.map(String).join(".") || "(body)",
    code: issue.code,
  }));
}

function getHeader(headers: HeaderLookup, name: string): string | null {
  if (headers instanceof Headers) {
    return headers.get(name);
  }
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() !== target || v === undefined) continue;
    return Array.isArray(v) ? (v[0] ?? null) : (v as string);
  }
  return null;
}

const line = (max: number) =>
  z
    .string()
    .transform((value) => value.replace(/[\r\n]+/g, " ").slice(0, max));

const isInternetMessageId = (value: string) =>
  /^<[^<>\s]+@[^<>\s]+>$/.test(value);

function normalizeAddressList(value: unknown): string[] {
  if (!value) return [];
  if (typeof value === "string") {
    return value
      .split(",")
      .map((entry) => entry.trim().slice(0, 1000))
      .filter(Boolean)
      .slice(0, 100);
  }
  if (Array.isArray(value)) {
    return value
      .filter((entry): entry is string => typeof entry === "string")
      .map((entry) => entry.trim().slice(0, 1000))
      .filter(Boolean)
      .slice(0, 100);
  }
  return [];
}

/** Deduplicate and cap merged recipient lists to the 100-entry intake contract limit. */
function mergeAddressLists(...lists: readonly string[][]): string[] {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const list of lists) {
    for (const entry of list) {
      const key = entry.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(entry);
      if (merged.length >= 100) return merged;
    }
  }
  return merged;
}

function nonBlank(value: string | null | undefined): string | undefined {
  return value && value.trim().length > 0 ? value : undefined;
}

function headerMap(rawHeaders: unknown): Record<string, string> {
  const map: Record<string, string> = {};
  if (!rawHeaders) return map;
  if (Array.isArray(rawHeaders)) {
    for (const item of rawHeaders) {
      if (
        item &&
        typeof item === "object" &&
        typeof (item as { name?: unknown }).name === "string" &&
        typeof (item as { value?: unknown }).value === "string"
      ) {
        map[(item as { name: string }).name.toLowerCase()] = (
          item as { value: string }
        ).value;
      }
    }
    return map;
  }
  if (typeof rawHeaders === "object") {
    for (const [k, v] of Object.entries(rawHeaders as Record<string, unknown>)) {
      if (typeof v === "string") map[k.toLowerCase()] = v;
      else if (Array.isArray(v) && typeof v[0] === "string") {
        map[k.toLowerCase()] = v[0];
      }
    }
  }
  return map;
}

function parseDateIso(value: unknown, fallbackNowMs: number): string {
  if (typeof value === "string" && value.trim()) {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  }
  return new Date(fallbackNowMs).toISOString();
}

const AgentMailMessage = z.object({
  inbox_id: z.string().min(1).max(320),
  thread_id: z.string().min(1).max(998),
  message_id: z.string().min(1).max(998),
  timestamp: z
    .string()
    .max(100)
    .refine((value) => !Number.isNaN(new Date(value).getTime())),
  from: z.string().nullish(),
  // Live AgentMail webhooks emit `from_` as a string alongside `from`;
  // older payload examples emit it as a list of strings.
  from_: z.union([z.string(), z.array(z.string()).max(10)]).nullish(),
  to: z.union([z.array(z.string()), z.string()]).nullish(),
  cc: z.union([z.array(z.string()), z.string()]).nullish(),
  delivered_to: z.union([z.array(z.string()), z.string()]).nullish(),
  received_for: z.union([z.array(z.string()), z.string()]).nullish(),
  subject: z.string().nullish(),
  text: z.string().nullish(),
  preview: z.string().nullish(),
  in_reply_to: z.string().nullish(),
  references: z.union([z.array(z.string()), z.string()]).nullish(),
  attachments: z.array(z.unknown()).nullish(),
  body_url: z.string().nullish(),
  headers: z.unknown().optional(),
});

const AgentMailEvent = z.object({
  event_type: z.string().max(100),
  message: z.unknown().optional(),
});

function normalizeAgentMail(
  payload: unknown,
  nowMs: number,
): ParsedProviderInboundEmail {
  const event = AgentMailEvent.safeParse(payload);
  if (!event.success) {
    return {
      ok: false,
      reason: "invalid_payload",
      issues: summarizeZodIssues(event.error),
    };
  }
  if (event.data.event_type !== "message.received") {
    return { ok: true, outcome: "ignored", reason: "event_type" };
  }
  const parsed = AgentMailMessage.safeParse(event.data.message);
  if (!parsed.success) {
    return {
      ok: false,
      reason: "invalid_payload",
      issues: summarizeZodIssues(parsed.error),
    };
  }
  const mail = parsed.data;
  const hdrs = headerMap(mail.headers);
  const rawFrom =
    nonBlank(mail.from) ??
    (Array.isArray(mail.from_)
      ? mail.from_.find((entry) => entry.trim().length > 0)
      : nonBlank(mail.from_)) ??
    "";
  const from = rawFrom.slice(0, 1000);
  const hasText = mail.text != null && mail.text.trim().length > 0;
  const text = hasText ? mail.text! : (mail.preview ?? "");
  const deliveredTo = mergeAddressLists(
    normalizeAddressList(mail.delivered_to),
    normalizeAddressList(hdrs["delivered-to"]),
    normalizeAddressList(hdrs["x-original-to"]),
  );
  const cc = mergeAddressLists(
    normalizeAddressList(mail.cc),
    normalizeAddressList(hdrs["cc"]),
  );
  const message = InboundEmail.safeParse({
    provider: "agentmail",
    providerMessageId: mail.message_id,
    providerThreadId: mail.thread_id,
    internetMessageId: isInternetMessageId(mail.message_id)
      ? mail.message_id
      : cleanMessageId(hdrs["message-id"]),
    inReplyTo: cleanMessageId(mail.in_reply_to ?? hdrs["in-reply-to"]),
    references: parseReferences(mail.references ?? hdrs["references"]),
    inbox: mail.inbox_id,
    from,
    fromAddress: senderAddress(from),
    to: normalizeAddressList(mail.to),
    subject: line(998).parse(mail.subject ?? ""),
    text: text.slice(0, MAX_TEXT),
    truncated: text.length > MAX_TEXT || !hasText || !!mail.body_url,
    hasAttachments: (mail.attachments?.length ?? 0) > 0,
    sentAt: parseDateIso(mail.timestamp, nowMs),
  });
  if (!message.success) {
    return {
      ok: false,
      reason: "invalid_payload",
      issues: summarizeZodIssues(message.error),
    };
  }
  return { ok: true, outcome: "message", message: message.data, deliveredTo, cc };
}

const ResendData = z.object({
  email_id: z.string().min(1).max(998).nullish(),
  id: z.string().min(1).max(998).nullish(),
  message_id: z.string().min(1).max(998).nullish(),
  thread_id: z.string().min(1).max(998).nullish(),
  created_at: z.string().max(100).nullish(),
  from: z.string().max(1000),
  to: z.union([z.array(z.string()), z.string()]).nullish(),
  cc: z.union([z.array(z.string()), z.string()]).nullish(),
  delivered_to: z.union([z.array(z.string()), z.string()]).nullish(),
  received_for: z.union([z.array(z.string()), z.string()]).nullish(),
  subject: z.string().nullish(),
  text: z.string().nullish(),
  in_reply_to: z.string().nullish(),
  references: z.union([z.array(z.string()), z.string()]).nullish(),
  attachments: z.array(z.unknown()).nullish(),
  headers: z.unknown().optional(),
});

const ResendEvent = z.object({
  type: z.string().max(100),
  created_at: z.string().max(100).nullish(),
  data: z.unknown().optional(),
});

function normalizeResend(
  payload: unknown,
  nowMs: number,
): ParsedProviderInboundEmail {
  const event = ResendEvent.safeParse(payload);
  if (!event.success) {
    return {
      ok: false,
      reason: "invalid_payload",
      issues: summarizeZodIssues(event.error),
    };
  }
  if (event.data.type !== "email.received") {
    return { ok: true, outcome: "ignored", reason: "event_type" };
  }
  const parsed = ResendData.safeParse(event.data.data);
  if (!parsed.success) {
    return {
      ok: false,
      reason: "invalid_payload",
      issues: summarizeZodIssues(parsed.error),
    };
  }
  const data = parsed.data;
  const hdrs = headerMap(data.headers);
  const providerMessageId = data.email_id ?? data.id ?? data.message_id;
  if (!providerMessageId) return { ok: false, reason: "invalid_payload" };
  const to = normalizeAddressList(data.to);
  const explicitDeliveredTo = mergeAddressLists(
    normalizeAddressList(data.delivered_to),
    normalizeAddressList(hdrs["delivered-to"]),
    normalizeAddressList(hdrs["x-original-to"]),
  );
  const receivedFor = normalizeAddressList(data.received_for);
  const deliveredTo = mergeAddressLists(explicitDeliveredTo, receivedFor);
  const cc = mergeAddressLists(
    normalizeAddressList(data.cc),
    normalizeAddressList(hdrs["cc"]),
  );
  // Preserve existing inbox precedence (`delivered_to` -> `to`) and only fall
  // back to Resend's forwarding metadata `received_for` when both are absent.
  const inbox = explicitDeliveredTo[0] ?? to[0] ?? receivedFor[0];
  if (!inbox) return { ok: false, reason: "invalid_payload" };
  const text = data.text ?? "";
  const rawMsgId = data.message_id ?? hdrs["message-id"];
  const message = InboundEmail.safeParse({
    provider: "resend",
    providerMessageId,
    providerThreadId: data.thread_id ?? null,
    internetMessageId:
      rawMsgId && isInternetMessageId(rawMsgId) ? rawMsgId : null,
    inReplyTo: cleanMessageId(data.in_reply_to ?? hdrs["in-reply-to"]),
    references: parseReferences(data.references ?? hdrs["references"]),
    inbox: inbox.slice(0, 320),
    from: data.from.slice(0, 1000),
    fromAddress: senderAddress(data.from),
    to,
    subject: line(998).parse(data.subject ?? ""),
    text: text.slice(0, MAX_TEXT),
    truncated: text.length > MAX_TEXT || data.text == null,
    hasAttachments: (data.attachments?.length ?? 0) > 0,
    sentAt: parseDateIso(data.created_at ?? event.data.created_at, nowMs),
  });
  if (!message.success) {
    return {
      ok: false,
      reason: "invalid_payload",
      issues: summarizeZodIssues(message.error),
    };
  }
  return { ok: true, outcome: "message", message: message.data, deliveredTo, cc };
}

const CloudflarePayload = z.object({
  providerMessageId: z.string().min(1).max(998).nullish(),
  messageId: z.string().min(1).max(998).nullish(),
  message_id: z.string().min(1).max(998).nullish(),
  id: z.string().min(1).max(998).nullish(),
  providerThreadId: z.string().min(1).max(998).nullish(),
  threadId: z.string().min(1).max(998).nullish(),
  thread_id: z.string().min(1).max(998).nullish(),
  internetMessageId: z.string().max(998).nullish(),
  inReplyTo: z.string().max(998).nullish(),
  in_reply_to: z.string().max(998).nullish(),
  references: z.union([z.array(z.string()), z.string()]).nullish(),
  inbox: z.string().max(320).nullish(),
  from: z.string().max(1000),
  to: z.union([z.array(z.string()), z.string()]).nullish(),
  cc: z.union([z.array(z.string()), z.string()]).nullish(),
  deliveredTo: z.union([z.array(z.string()), z.string()]).nullish(),
  delivered_to: z.union([z.array(z.string()), z.string()]).nullish(),
  rcptTo: z.union([z.array(z.string()), z.string()]).nullish(),
  rcpt_to: z.union([z.array(z.string()), z.string()]).nullish(),
  subject: z.string().nullish(),
  text: z.string().nullish(),
  sentAt: z.string().max(100).nullish(),
  created_at: z.string().max(100).nullish(),
  hasAttachments: z.boolean().nullish(),
  attachments: z.array(z.unknown()).nullish(),
  headers: z.unknown().optional(),
});

function normalizeCloudflare(
  payload: unknown,
  nowMs: number,
): ParsedProviderInboundEmail {
  const parsed = CloudflarePayload.safeParse(payload);
  if (!parsed.success) {
    return {
      ok: false,
      reason: "invalid_payload",
      issues: summarizeZodIssues(parsed.error),
    };
  }
  const data = parsed.data;
  const hdrs = headerMap(data.headers);
  const rawInternetId =
    data.internetMessageId ??
    data.messageId ??
    data.message_id ??
    hdrs["message-id"] ??
    null;
  const providerMessageId =
    data.providerMessageId ??
    data.messageId ??
    data.message_id ??
    data.id ??
    rawInternetId;
  if (!providerMessageId) return { ok: false, reason: "invalid_payload" };
  const to = normalizeAddressList(data.to);
  const deliveredTo = mergeAddressLists(
    normalizeAddressList(data.deliveredTo ?? data.delivered_to),
    normalizeAddressList(data.rcptTo ?? data.rcpt_to),
    normalizeAddressList(hdrs["delivered-to"]),
    normalizeAddressList(hdrs["x-original-to"]),
  );
  const cc = mergeAddressLists(
    normalizeAddressList(data.cc),
    normalizeAddressList(hdrs["cc"]),
  );
  const inbox = data.inbox?.trim() || deliveredTo[0] || to[0];
  if (!inbox) return { ok: false, reason: "invalid_payload" };
  const text = data.text ?? "";
  const message = InboundEmail.safeParse({
    provider: "cloudflare",
    providerMessageId,
    providerThreadId:
      data.providerThreadId ?? data.threadId ?? data.thread_id ?? null,
    internetMessageId:
      rawInternetId && isInternetMessageId(rawInternetId) ? rawInternetId : null,
    inReplyTo: cleanMessageId(
      data.inReplyTo ?? data.in_reply_to ?? hdrs["in-reply-to"],
    ),
    references: parseReferences(data.references ?? hdrs["references"]),
    inbox: inbox.slice(0, 320),
    from: data.from.slice(0, 1000),
    fromAddress: senderAddress(data.from),
    to,
    subject: line(998).parse(data.subject ?? ""),
    text: text.slice(0, MAX_TEXT),
    truncated: text.length > MAX_TEXT || data.text == null,
    hasAttachments:
      data.hasAttachments ?? (data.attachments?.length ?? 0) > 0,
    sentAt: parseDateIso(data.sentAt ?? data.created_at, nowMs),
  });
  if (!message.success) {
    return {
      ok: false,
      reason: "invalid_payload",
      issues: summarizeZodIssues(message.error),
    };
  }
  return { ok: true, outcome: "message", message: message.data, deliveredTo, cc };
}

/**
 * Verifies the provider's cryptographic webhook signature over exact raw bytes
 * BEFORE parsing JSON, then normalizes the event into a neutral `InboundEmail`.
 */
export function parseProviderInboundEmail(
  provider: WebhookEmailProvider,
  rawBody: string | Uint8Array,
  headers: HeaderLookup,
  webhookSecret: string,
  options: { nowMs?: number } = {},
): ParsedProviderInboundEmail {
  const nowMs = options.nowMs ?? Date.now();
  const verified =
    provider === "cloudflare"
      ? verifyTimestampedHmac({
          scheme: "v1",
          secret: webhookSecret,
          timestamp: getHeader(headers, "x-owneverything-timestamp"),
          signature: getHeader(headers, "x-owneverything-signature"),
          rawBody,
          nowMs,
        })
      : verifyStandardWebhook({
          secret: webhookSecret,
          id: getHeader(headers, "svix-id") ?? getHeader(headers, "webhook-id"),
          timestamp:
            getHeader(headers, "svix-timestamp") ??
            getHeader(headers, "webhook-timestamp"),
          signature:
            getHeader(headers, "svix-signature") ??
            getHeader(headers, "webhook-signature"),
          rawBody,
          nowMs,
        });

  if (!verified) {
    return { ok: false, reason: "invalid_signature" };
  }

  let payload: unknown;
  try {
    const text =
      typeof rawBody === "string"
        ? rawBody
        : Buffer.from(rawBody).toString("utf8");
    payload = JSON.parse(text);
  } catch {
    return { ok: false, reason: "invalid_json" };
  }

  if (provider === "agentmail") return normalizeAgentMail(payload, nowMs);
  if (provider === "resend") return normalizeResend(payload, nowMs);
  return normalizeCloudflare(payload, nowMs);
}

export function installInboundEmail({
  actions,
  bus,
}: Parameters<ServerPlugin["install"]>[0]) {
  actions.register("inbox", {
    name: "inbox.email.ingest",
    description:
      "Record one verified inbound email into a webhook-backed mailbox, applying alias routing and emitting typed inbox events.",
    permission: "inbox:run",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: false,
    personalAiCallable: false,
    input: IngestInboxEmail,
    output: IngestInboxEmailResult,
    authorize: async (_, c) => {
      if (c.actor.kind !== "service" || c.actor.id !== INBOX_EMAIL_INBOUND) {
        throw new ActionError("FORBIDDEN", "Inbox inbound service required");
      }
    },
    handler: async (i, c) => {
      const m = await mailbox(i.mailboxId, c, true);
      if (!m.enabled || m.provider === "gmail") {
        throw new ActionError(
          "CONFLICT",
          "Mailbox is not accepting webhook email",
        );
      }

      const mail = i.message;
      const aliases = m.aliasesJson ?? [];

      // The delivery was verified for one connection, or for the mailbox's
      // own secret. Under the row lock, the mailbox must still be what it
      // was verified as: relinked in the meantime, the message is not its.
      if ((i.emailConnectionId ?? null) !== (m.emailConnectionId ?? null)) {
        return {
          outcome: "ignored" as const,
          threadId: null,
          messageId: null,
          matchedAlias: null,
          routeTag: null,
        };
      }

      // Cross-inbox isolation: when providerInboxId is configured, ignore mail destined for another inbox.
      // A mailbox on a workspace email connection shares its webhook with the
      // account's other inboxes, so only the provider's own inbox ID counts.
      if (m.providerInboxId || m.emailConnectionId) {
        const expectedInbox = m.providerInboxId?.trim().toLowerCase();
        const primaryEmail = m.emailConnectionId
          ? undefined
          : m.email?.trim().toLowerCase();
        const receivedInbox = mail.inbox.trim().toLowerCase();
        if (
          receivedInbox !== expectedInbox &&
          (!primaryEmail || receivedInbox !== primaryEmail)
        ) {
          return {
            outcome: "ignored" as const,
            threadId: null,
            messageId: null,
            matchedAlias: null,
            routeTag: null,
          };
        }
      }

      // Anti-loop guard: ignore messages sent from the mailbox's own address or active alias.
      if (
        mail.fromAddress &&
        isMailboxOwnedAddress(m.email, aliases, mail.fromAddress)
      ) {
        return {
          outcome: "ignored" as const,
          threadId: null,
          messageId: null,
          matchedAlias: null,
          routeTag: null,
        };
      }

      const [tombstoned] = await c.tx
        .select({ providerId: tombstones.providerId })
        .from(tombstones)
        .where(
          and(
            eq(tombstones.organizationId, c.organizationId),
            eq(tombstones.mailboxId, m.id),
            eq(tombstones.providerId, mail.providerMessageId),
          ),
        )
        .limit(1);
      if (tombstoned) {
        return {
          outcome: "ignored" as const,
          threadId: null,
          messageId: null,
          matchedAlias: null,
          routeTag: null,
        };
      }

      const [seen] = await c.tx
        .select({ id: messages.id, threadId: messages.threadId })
        .from(messages)
        .where(
          and(
            eq(messages.organizationId, c.organizationId),
            eq(messages.mailboxId, m.id),
            eq(messages.providerId, mail.providerMessageId),
          ),
        )
        .limit(1);
      if (seen) {
        return {
          outcome: "duplicate" as const,
          threadId: seen.threadId,
          messageId: seen.id,
          matchedAlias: null,
          routeTag: null,
        };
      }

      const aliasMatch = matchAliasRule(
        aliases,
        {
          to: mail.to,
          deliveredTo: i.deliveredTo,
          cc: i.cc,
        },
        { mailboxDomain: addressDomain(m.email) },
      );

      let resolvedAssigneeId: string | null = null;
      const candidateAssignee = aliasMatch?.rule.assigneeId ?? null;
      if (
        candidateAssignee &&
        (m.ownerId === candidateAssignee ||
          m.memberIds.includes(candidateAssignee)) &&
        (await isWorkspaceMember(c.tx, c.organizationId, candidateAssignee))
      ) {
        resolvedAssigneeId = candidateAssignee;
      }

      // Threading: providerThreadId -> inReplyTo/references -> new thread.
      let existingThread: typeof threads.$inferSelect | undefined;
      if (mail.providerThreadId) {
        const [byProviderThread] = await c.tx
          .select()
          .from(threads)
          .where(
            and(
              eq(threads.organizationId, c.organizationId),
              eq(threads.mailboxId, m.id),
              eq(threads.providerId, mail.providerThreadId),
            ),
          )
          .limit(1);
        existingThread = byProviderThread;
      }

      if (!existingThread) {
        const headerIds = [
          ...new Set(
            [mail.inReplyTo, ...mail.references].filter((v): v is string =>
              Boolean(v),
            ),
          ),
        ];
        if (headerIds.length) {
          const [matchedMsg] = await c.tx
            .select({ threadId: messages.threadId })
            .from(messages)
            .where(
              and(
                eq(messages.organizationId, c.organizationId),
                eq(messages.mailboxId, m.id),
                eq(messages.deleted, false),
                inArray(messages.internetMessageId, headerIds),
              ),
            )
            .orderBy(desc(messages.sentAt), desc(messages.id))
            .limit(1);
          if (matchedMsg) {
            const [byHeaderThread] = await c.tx
              .select()
              .from(threads)
              .where(
                and(
                  eq(threads.organizationId, c.organizationId),
                  eq(threads.id, matchedMsg.threadId),
                ),
              )
              .limit(1);
            existingThread = byHeaderThread;
          }
        }
      }

      const occurredAt = now();
      const messageId = randomUUID();
      const toDisplay = mail.to.join(", ").slice(0, 4000);
      const deliveredToValue =
        i.deliveredTo[0] ?? aliasMatch?.matchedAddress ?? null;

      const applyExistingThread = async (
        targetThread: typeof threads.$inferSelect,
      ) => {
        const nextVersion = targetThread.version + 1;
        const nextMatchedAlias =
          targetThread.matchedAlias ?? aliasMatch?.matchedAddress ?? null;
        const nextRouteTag =
          targetThread.routeTag ?? aliasMatch?.rule.label ?? null;
        const nextAssigneeId = targetThread.assigneeId ?? resolvedAssigneeId;
        await c.tx
          .update(threads)
          .set({
            ...(mail.sentAt >= targetThread.updatedAt
              ? {
                  subject: mail.subject,
                  snippet: mail.text.slice(0, 200),
                  updatedAt: mail.sentAt,
                }
              : {}),
            status: "open",
            matchedAlias: nextMatchedAlias,
            routeTag: nextRouteTag,
            assigneeId: nextAssigneeId,
            version: nextVersion,
          })
          .where(
            and(
              eq(threads.organizationId, c.organizationId),
              eq(threads.id, targetThread.id),
            ),
          );
        return {
          threadId: targetThread.id,
          threadVersion: nextVersion,
          threadMatchedAlias: nextMatchedAlias,
          threadRouteTag: nextRouteTag,
          threadAssigneeId: nextAssigneeId,
        };
      };

      let resolvedThread: {
        threadId: string;
        threadVersion: number;
        threadMatchedAlias: string | null;
        threadRouteTag: string | null;
        threadAssigneeId: string | null;
      };

      if (existingThread) {
        resolvedThread = await applyExistingThread(existingThread);
      } else {
        const threadProviderId =
          mail.providerThreadId ??
          mail.internetMessageId ??
          mail.providerMessageId;
        const [insertedThread] = await c.tx
          .insert(threads)
          .values({
            organizationId: c.organizationId,
            id: randomUUID(),
            mailboxId: m.id,
            providerId: threadProviderId,
            subject: mail.subject,
            snippet: mail.text.slice(0, 200),
            status: aliasMatch?.rule.initialStatus ?? "open",
            assigneeId: resolvedAssigneeId,
            matchedAlias: aliasMatch?.matchedAddress ?? null,
            routeTag: aliasMatch?.rule.label ?? null,
            version: 1,
            updatedAt: mail.sentAt,
          })
          .onConflictDoNothing({
            target: [
              threads.organizationId,
              threads.mailboxId,
              threads.providerId,
            ],
          })
          .returning();

        if (insertedThread) {
          resolvedThread = {
            threadId: insertedThread.id,
            threadVersion: insertedThread.version,
            threadMatchedAlias: insertedThread.matchedAlias,
            threadRouteTag: insertedThread.routeTag,
            threadAssigneeId: insertedThread.assigneeId,
          };
        } else {
          const [conflictedThread] = await c.tx
            .select()
            .from(threads)
            .where(
              and(
                eq(threads.organizationId, c.organizationId),
                eq(threads.mailboxId, m.id),
                eq(threads.providerId, threadProviderId),
              ),
            )
            .limit(1);
          if (!conflictedThread) {
            throw new ActionError(
              "CONFLICT",
              "Thread could not be created or loaded",
            );
          }
          resolvedThread = await applyExistingThread(conflictedThread);
        }
      }

      const {
        threadId,
        threadVersion,
        threadMatchedAlias,
        threadRouteTag,
        threadAssigneeId,
      } = resolvedThread;

      const [insertedMessage] = await c.tx
        .insert(messages)
        .values({
          organizationId: c.organizationId,
          id: messageId,
          mailboxId: m.id,
          threadId,
          providerId: mail.providerMessageId,
          from: mail.from,
          to: toDisplay,
          deliveredTo: deliveredToValue,
          subject: mail.subject,
          text: mail.text,
          sentAt: mail.sentAt,
          direction: "inbound",
          deleted: false,
          internetMessageId: mail.internetMessageId,
          hasAttachments: mail.hasAttachments,
        })
        .onConflictDoNothing({
          target: [
            messages.organizationId,
            messages.mailboxId,
            messages.providerId,
          ],
        })
        .returning({ id: messages.id });

      if (!insertedMessage) {
        const [existing] = await c.tx
          .select({ id: messages.id, threadId: messages.threadId })
          .from(messages)
          .where(
            and(
              eq(messages.organizationId, c.organizationId),
              eq(messages.mailboxId, m.id),
              eq(messages.providerId, mail.providerMessageId),
            ),
          )
          .limit(1);
        return {
          outcome: "duplicate" as const,
          threadId: existing?.threadId ?? threadId,
          messageId: existing?.id ?? null,
          matchedAlias: null,
          routeTag: null,
        };
      }

      await c.tx
        .update(mailboxes)
        .set({ lastSyncedAt: occurredAt, error: null })
        .where(
          and(
            eq(mailboxes.organizationId, c.organizationId),
            eq(mailboxes.id, m.id),
          ),
        );

      await changed(bus, c, threadId, "message-received", threadVersion);
      await bus.publish(
        {
          id: randomUUID(),
          type: "inbox.message.received",
          aggregateId: threadId,
          organizationId: c.organizationId,
          occurredAt,
          actor: c.actor,
          payload: InboxMessageReceivedPayload.parse({
            mailboxId: m.id,
            threadId,
            messageId: insertedMessage.id,
            from: mail.from,
            fromAddress: mail.fromAddress,
            fromDomain: addressDomain(mail.fromAddress),
            to: toDisplay,
            subject: mail.subject,
            inReplyTo: mail.inReplyTo,
            references: mail.references,
            providerThreadId: mail.providerThreadId,
            matchedAlias: threadMatchedAlias,
            routeTag: threadRouteTag,
            emailConnectionId: m.emailConnectionId,
            providerInboxId: m.emailConnectionId ? m.providerInboxId : null,
          }),
        },
        { tx: c.tx },
      );

      if (aliasMatch) {
        await bus.publish(
          {
            id: randomUUID(),
            type: "inbox.alias.routed",
            aggregateId: threadId,
            organizationId: c.organizationId,
            occurredAt,
            actor: c.actor,
            payload: {
              mailboxId: m.id,
              threadId,
              ruleId: aliasMatch.rule.id,
              matchedAlias: aliasMatch.matchedAddress,
              routeTag: aliasMatch.rule.label,
              assigneeId: threadAssigneeId,
            },
          },
          { tx: c.tx },
        );
      }

      return {
        outcome: "recorded" as const,
        threadId,
        messageId,
        matchedAlias: threadMatchedAlias,
        routeTag: threadRouteTag,
      };
    },
  });
}
