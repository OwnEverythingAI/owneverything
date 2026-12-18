import { z } from "zod";
import { definePort } from "./ports.ts";

/**
 * Provider-neutral email (ADR 0080). One outbound port, `email.outbound`,
 * which ADR 0063 named, and one inbound message shape that a provider's
 * verified webhook is normalized into. Plain text is always required; an
 * optional HTML body may accompany it for transactional mail. No attachments.
 */

/** One mailbox address, without a display name or line breaks. */
export const EmailAddress = z
  .email()
  .max(254)
  .refine((value) => !/[\r\n]/.test(value), "Use one address on one line");
/** Single-line RFC 5322 sender display name without control characters, angle brackets, or "@". */
export const EmailDisplayName = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .refine(
    (value) => !/[\x00-\x1f\x7f<>@]/.test(value),
    'Display name must be a single line without control characters, angle brackets, or "@"',
  );
export type EmailDisplayName = z.infer<typeof EmailDisplayName>;

/**
 * Formats an RFC 5322 `From` header value (`"Display Name" <addr>`) when a
 * valid display name is provided for a bare email address, escaping quotes and
 * backslashes. Falls back to the bare `from` value if `fromName` is omitted,
 * invalid, or `from` already contains angle brackets.
 */
export function formatEmailFromHeader(
  from: string,
  fromName?: string | null,
): string {
  if (!fromName || /[<>]/.test(from)) return from;
  const parsed = EmailDisplayName.safeParse(fromName);
  if (!parsed.success) return from;
  const escaped = parsed.data.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `"${escaped}" <${from}>`;
}
/** An RFC 5322 Message-ID or a provider's own message ID. */
export const MessageId = z
  .string()
  .min(1)
  .max(998)
  .regex(/^[^\r\n]+$/, "Use a single line");
/** An adapter's short name, such as `agentmail`. */
export const EmailProviderId = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/);

/** Typed outbound headers allowlist (RFC 8058). */
const LIST_UNSUBSCRIBE_ENTRY_PATTERN =
  /^<(https:\/\/[^<>\s]+|mailto:[^<>\s]+@[^<>\s]+)>$/i;

function parseListUnsubscribeEntries(value: string): string[] | null {
  const parts = value.split(",").map((part) => part.trim());
  if (parts.length === 0) return null;
  for (const part of parts) {
    if (!LIST_UNSUBSCRIBE_ENTRY_PATTERN.test(part)) return null;
  }
  return parts;
}

export const OutboundEmailHeaders = z
  .strictObject({
    "List-Unsubscribe": z
      .string()
      .min(1)
      .max(2000)
      .regex(/^[^\r\n]+$/, "Use a single line")
      .refine(
        (value) => parseListUnsubscribeEntries(value) !== null,
        "List-Unsubscribe must contain comma-separated <https://...> or <mailto:...> entries",
      )
      .optional(),
    "List-Unsubscribe-Post": z.literal("List-Unsubscribe=One-Click").optional(),
  })
  .superRefine((headers, ctx) => {
    if (headers["List-Unsubscribe-Post"]) {
      const raw = headers["List-Unsubscribe"];
      const entries = raw ? parseListUnsubscribeEntries(raw) : null;
      const hasHttps = entries?.some((entry) =>
        /^<https:\/\//i.test(entry),
      );
      if (!raw || !hasHttps) {
        ctx.addIssue({
          code: "custom",
          path: ["List-Unsubscribe"],
          message:
            "List-Unsubscribe-Post requires List-Unsubscribe with an <https://...> URI (RFC 8058)",
        });
      }
    }
  });
export type OutboundEmailHeaders = z.infer<typeof OutboundEmailHeaders>;

/** One message to send. The consumer has already decided every field. */
export const OutboundEmail = z.strictObject({
  /** The provider-side sending identity: an inbox or sender ID. */
  from: z.string().min(1).max(320),
  /** Optional RFC 5322 sender display name; adapters format `"Display Name" <from>`. */
  fromName: EmailDisplayName.nullable().optional(),
  to: EmailAddress,
  replyTo: EmailAddress.nullable().optional(),
  subject: z.string().max(998).regex(/^[^\r\n]*$/, "Use a single line"),
  text: z.string().min(1).max(20000),
  /** Optional HTML body for transactional mail; adapters that only send plain text may ignore it. */
  html: z.string().max(100000).optional(),
  /** Optional allowlisted outbound headers (e.g. RFC 8058 List-Unsubscribe). */
  headers: OutboundEmailHeaders.optional(),
  /** The Message-ID this answers, for the `In-Reply-To` header. */
  inReplyTo: MessageId.nullable(),
  /** Earlier Message-IDs in the conversation, oldest first. */
  references: z.array(MessageId).max(50),
  /**
   * The provider's own ID of the message this answers, when the same provider
   * holds it. An adapter that can reply in a thread uses it.
   */
  replyToProviderMessageId: MessageId.nullable(),
  /**
   * The consumer's stable ID for this send. An adapter passes it on where the
   * provider can use it. It is evidence for a person reconciling an uncertain
   * send, never a promise that the provider deduplicates.
   */
  idempotencyKey: z.string().min(1).max(200),
});
export type OutboundEmail = z.infer<typeof OutboundEmail>;

/** What the provider says it accepted. Consumers validate it as untrusted. */
export const EmailSendReceipt = z.object({
  providerMessageId: MessageId,
  /** The `Message-ID` header of the sent message, when the provider reports it. */
  internetMessageId: MessageId.nullable(),
  providerThreadId: z.string().min(1).max(998).nullable(),
});
export type EmailSendReceipt = z.infer<typeof EmailSendReceipt>;

/**
 * `rejected` means the provider refused the request before accepting the
 * message, so nothing was sent; `code` is a short adapter-defined reason.
 */
export type EmailSendResult =
  | ({ status: "sent" } & EmailSendReceipt)
  | { status: "rejected"; code: string };

/**
 * Outbound email (ADR 0080). Send one message. Resolve `sent` with the
 * provider's IDs, or `rejected` only when the provider refused the request
 * outright. Throw on anything else (a timeout, a lost or unreadable response,
 * a server error): the caller records an uncertain outcome and never retries
 * (ADR 0036). Credentials belong to the workspace and are passed per call as a
 * key-value map (e.g. `{ apiKey }` for API-key providers); an adapter never
 * reads the environment, files or the database, and never stores or logs
 * credentials.
 */
export interface EmailOutbound {
  /** The adapter's short name. A host mounts its inbound webhook under it. */
  readonly provider: string;
  send(input: {
    credentials: Readonly<Record<string, string>>;
    message: OutboundEmail;
    signal?: AbortSignal;
  }): Promise<EmailSendResult>;
}
export const EmailOutboundPort = definePort<EmailOutbound>(
  "email.outbound",
  "experimental",
);

/**
 * One received message after a provider's webhook was verified and
 * normalized. It carries nothing provider-specific beyond opaque IDs.
 */
export const InboundEmail = z.strictObject({
  provider: EmailProviderId,
  /** The provider's ID of this message, unique per receiving inbox. Deliveries deduplicate on it. */
  providerMessageId: MessageId,
  providerThreadId: z.string().min(1).max(998).nullable(),
  /** The message's own `Message-ID` header, when known. */
  internetMessageId: MessageId.nullable(),
  inReplyTo: MessageId.nullable(),
  references: z.array(MessageId).max(100),
  /** The receiving inbox, as the provider names it. */
  inbox: z.string().min(1).max(320),
  /** The sender as received, such as `Ada Lovelace <ada@example.com>`. */
  from: z.string().max(1000),
  /** The sender's address alone; null when it could not be read. */
  fromAddress: EmailAddress.nullable(),
  to: z.array(z.string().max(1000)).max(100),
  subject: z.string().max(998),
  /** Plain text, bounded by the adapter. */
  text: z.string().max(50000),
  /** True when the adapter cut the text or the provider left the body out. */
  truncated: z.boolean(),
  hasAttachments: z.boolean(),
  /** When the message was sent, as the provider reports it. */
  sentAt: z.iso.datetime(),
});
export type InboundEmail = z.infer<typeof InboundEmail>;


/* ---- 3-Lane Mail Policy, Senders, Dispatches & DNS Preflight ---- */

export const MailLane = z.enum([
  "transactional",
  "outbound_1to1",
  "broadcast_bulk",
]);
export type MailLane = z.infer<typeof MailLane>;

export const EmailProviderKind = z.enum([
  "agentmail",
  "resend",
  "postmark",
  "ses",
  "gmail",
  "m365",
  "custom",
]);
export type EmailProviderKind = z.infer<typeof EmailProviderKind>;

export const EmailTransportKind = z.enum([
  "email.outbound",
  "email.bulk",
  "inbox.mail",
]);
export type EmailTransportKind = z.infer<typeof EmailTransportKind>;

export const EmailSenderStatus = z.enum([
  "pending_dns",
  "active",
  "paused_circuit_breaker",
  "disabled",
]);
export type EmailSenderStatus = z.infer<typeof EmailSenderStatus>;

export const EmailDispatchLedgerStatus = z.enum([
  "claimed",
  "accepted",
  "rejected",
  "uncertain",
  "blocked",
]);
export type EmailDispatchLedgerStatus = z.infer<
  typeof EmailDispatchLedgerStatus
>;

export const DnsRecordCheck = z.strictObject({
  ok: z.boolean(),
  records: z.array(z.string()).default([]),
  detail: z.string().nullable().default(null),
});
export type DnsRecordCheck = z.infer<typeof DnsRecordCheck>;

export const DnsPreflightResult = z.strictObject({
  ok: z.boolean(),
  domain: z.string().min(1).max(253),
  checkedAt: z.iso.datetime(),
  spf: DnsRecordCheck,
  dkim: DnsRecordCheck,
  dmarc: DnsRecordCheck,
  mx: DnsRecordCheck,
  errors: z.array(z.string()),
});
export type DnsPreflightResult = z.infer<typeof DnsPreflightResult>;

export const EmailSender = z.strictObject({
  id: z.uuid(),
  senderKey: z.string().min(1).max(160),
  module: z.string().min(1).max(64),
  fromAddress: z.string().min(1).max(320),
  domain: z.string().min(1).max(253),
  mailLane: MailLane,
  providerKind: EmailProviderKind,
  transport: EmailTransportKind,
  isRootDomain: z.boolean(),
  dedicatedSecondaryDomain: z.boolean().default(false),
  status: EmailSenderStatus,
  dailyCap: z.number().int().positive(),
  rampStage: z.number().int().positive(),
  sentCountTotal: z.number().int().nonnegative(),
  bouncedCountTotal: z.number().int().nonnegative(),
  complainedCountTotal: z.number().int().nonnegative(),
  dnsCheckedAt: z.iso.datetime().nullable(),
  dnsStatus: DnsPreflightResult.nullable(),
  circuitBreakerReason: z.string().nullable(),
  version: z.number().int().positive(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type EmailSender = z.infer<typeof EmailSender>;

export const RegisterEmailSender = z.strictObject({
  senderKey: z.string().trim().min(1).max(160),
  module: z.string().trim().min(1).max(64),
  fromAddress: EmailAddress,
  mailLane: MailLane,
  providerKind: EmailProviderKind,
  transport: EmailTransportKind,
  isRootDomain: z.boolean().optional(),
  dedicatedSecondaryDomain: z.boolean().optional(),
  dkimSelectors: z.array(z.string().trim().min(1).max(63)).max(10).optional(),
  dailyCap: z.number().int().min(1).max(100_000).optional(),
});
export type RegisterEmailSender = z.infer<typeof RegisterEmailSender>;

export const VerifyEmailSenderDns = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive().optional(),
  dkimSelectors: z.array(z.string().trim().min(1).max(63)).max(10).optional(),
});
export type VerifyEmailSenderDns = z.infer<typeof VerifyEmailSenderDns>;

export const SetEmailSenderStatus = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive().optional(),
  status: z.enum(["active", "disabled"]),
  resetCircuitBreaker: z.boolean().optional(),
  reason: z.string().trim().max(300).optional(),
});
export type SetEmailSenderStatus = z.infer<typeof SetEmailSenderStatus>;

export const ListEmailSenders = z.strictObject({
  module: z.string().min(1).max(64).optional(),
  mailLane: MailLane.optional(),
  status: EmailSenderStatus.optional(),
  after: z.string().min(1).max(200).optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
export type ListEmailSenders = z.infer<typeof ListEmailSenders>;

export const EmailSenderPage = z.object({
  rows: z.array(EmailSender),
  nextAfter: z.string().nullable(),
});
export type EmailSenderPage = z.infer<typeof EmailSenderPage>;

export const EmailDispatchRecord = z.strictObject({
  id: z.uuid(),
  idempotencyKey: z.string(),
  batchId: z.uuid().nullable(),
  senderId: z.uuid().nullable(),
  sourceModule: z.string(),
  sourceRecordId: z.string().nullable(),
  mailLane: MailLane,
  transport: EmailTransportKind,
  fromAddress: z.string(),
  recipientNormalized: z.string(),
  recipientDomain: z.string(),
  subject: z.string(),
  approvalId: z.uuid().nullable(),
  approvalVersion: z.number().int().positive().nullable(),
  approvalContentVersion: z.number().int().positive().nullable(),
  approvalFingerprint: z.string().nullable(),
  status: EmailDispatchLedgerStatus,
  blockReason: z.string().nullable(),
  provider: z.string().nullable(),
  providerMessageId: z.string().nullable(),
  internetMessageId: z.string().nullable(),
  providerThreadId: z.string().nullable(),
  errorCode: z.string().nullable(),
  claimedAt: z.iso.datetime(),
  completedAt: z.iso.datetime().nullable(),
  reconciledAt: z.iso.datetime().nullable(),
  reconciledBy: z.string().nullable(),
});
export type EmailDispatchRecord = z.infer<typeof EmailDispatchRecord>;

export const ListEmailDispatches = z.strictObject({
  status: EmailDispatchLedgerStatus.optional(),
  senderId: z.uuid().optional(),
  batchId: z.uuid().optional(),
  recipient: z.string().min(1).max(320).optional(),
  after: z.string().min(1).max(200).optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
export type ListEmailDispatches = z.infer<typeof ListEmailDispatches>;

export const EmailDispatchPage = z.object({
  rows: z.array(EmailDispatchRecord),
  nextAfter: z.string().nullable(),
});
export type EmailDispatchPage = z.infer<typeof EmailDispatchPage>;

export const ReconcileEmailDispatch = z.strictObject({
  id: z.uuid(),
  outcome: z.enum(["accepted", "rejected"]),
  providerMessageId: MessageId.optional(),
  internetMessageId: MessageId.nullable().optional(),
  reason: z.string().trim().max(300).optional(),
});
export type ReconcileEmailDispatch = z.infer<typeof ReconcileEmailDispatch>;

export const ClearSendBarrier = z.strictObject({
  token: z.string().min(1).max(200).optional(),
});
export type ClearSendBarrier = z.infer<typeof ClearSendBarrier>;

export const ClearSendBarrierResult = z.strictObject({
  cleared: z.boolean(),
  token: z.string(),
});
export type ClearSendBarrierResult = z.infer<typeof ClearSendBarrierResult>;

/* ---- Dedicated Bulk Port (`email.bulk`) ---- */

export const BulkEmailRecipient = z.strictObject({
  to: EmailAddress,
  idempotencyKey: z.string().min(1).max(200),
  headers: OutboundEmailHeaders.optional(),
  text: z.string().min(1).max(20000).optional(),
  html: z.string().max(100000).optional(),
  variables: z.record(z.string(), z.string().max(2000)).optional(),
});
export type BulkEmailRecipient = z.infer<typeof BulkEmailRecipient>;

export const BulkEmailMessage = z.strictObject({
  from: z.string().min(1).max(320),
  /** Optional RFC 5322 sender display name; adapters format `"Display Name" <from>`. */
  fromName: EmailDisplayName.nullable().optional(),
  replyTo: EmailAddress.nullable().optional(),
  subject: z.string().max(998).regex(/^[^\r\n]*$/, "Use a single line"),
  text: z.string().min(1).max(20000),
  html: z.string().max(100000).optional(),
  batchIdempotencyKey: z.string().min(1).max(200),
  recipients: z.array(BulkEmailRecipient).min(1).max(100),
});
export type BulkEmailMessage = z.infer<typeof BulkEmailMessage>;

export const BulkRecipientOutcome = z.discriminatedUnion("status", [
  z.strictObject({
    to: EmailAddress,
    idempotencyKey: z.string().min(1).max(200),
    status: z.literal("accepted"),
    providerMessageId: MessageId,
    internetMessageId: MessageId.nullable(),
  }),
  z.strictObject({
    to: EmailAddress,
    idempotencyKey: z.string().min(1).max(200),
    status: z.literal("rejected"),
    code: z.string().min(1).max(200),
  }),
  z.strictObject({
    to: EmailAddress,
    idempotencyKey: z.string().min(1).max(200),
    status: z.literal("uncertain"),
    code: z.string().min(1).max(200),
  }),
]);
export type BulkRecipientOutcome = z.infer<typeof BulkRecipientOutcome>;

export const EmailBulkSendResult = z.strictObject({
  results: z.array(BulkRecipientOutcome),
});
export type EmailBulkSendResult = z.infer<typeof EmailBulkSendResult>;

export interface EmailBulk {
  readonly provider: string;
  sendBatch(input: {
    credentials: Readonly<Record<string, string>>;
    message: BulkEmailMessage;
    signal?: AbortSignal;
  }): Promise<EmailBulkSendResult>;
}
export const EmailBulkPort = definePort<EmailBulk>(
  "email.bulk",
  "experimental",
);

/* ---- Contact Suppressions Ledger ---- */

export const SuppressionChannel = z.enum(["email"]);
export type SuppressionChannel = z.infer<typeof SuppressionChannel>;

export const SuppressionMatchKind = z.enum(["address", "domain"]);
export type SuppressionMatchKind = z.infer<typeof SuppressionMatchKind>;

export const SuppressionScope = z.enum([
  "marketing_all",
  "outbound",
  "broadcast",
]);
export type SuppressionScope = z.infer<typeof SuppressionScope>;

export const SuppressionReason = z.enum([
  "unsubscribe",
  "hard_bounce",
  "complaint",
  "manual_dnc",
]);
export type SuppressionReason = z.infer<typeof SuppressionReason>;

export const ContactSuppression = z.strictObject({
  id: z.uuid(),
  channel: SuppressionChannel,
  matchKind: SuppressionMatchKind,
  targetNormalized: z.string().min(1).max(320),
  scope: SuppressionScope,
  reason: SuppressionReason,
  consentSource: z.string().nullable(),
  sourceEventId: z.string().nullable(),
  createdAt: z.iso.datetime(),
  revokedAt: z.iso.datetime().nullable(),
  revokedBy: z.string().nullable(),
  revokeReason: z.string().nullable(),
});
export type ContactSuppression = z.infer<typeof ContactSuppression>;

export const AddContactSuppression = z.strictObject({
  matchKind: SuppressionMatchKind,
  target: z.string().trim().min(1).max(320),
  scope: SuppressionScope.default("marketing_all"),
  reason: SuppressionReason,
  consentSource: z.string().trim().max(200).optional(),
  sourceEventId: z.string().trim().max(200).optional(),
});
export type AddContactSuppression = z.infer<typeof AddContactSuppression>;

export const RevokeContactSuppression = z.strictObject({
  id: z.uuid(),
  reason: z.string().trim().min(1).max(500),
});
export type RevokeContactSuppression = z.infer<typeof RevokeContactSuppression>;

export const CheckContactSuppression = z.strictObject({
  email: EmailAddress,
  scopes: z.array(SuppressionScope).min(1).max(3).optional(),
});
export type CheckContactSuppression = z.infer<typeof CheckContactSuppression>;

export const CheckContactSuppressionResult = z.strictObject({
  suppressed: z.boolean(),
  suppression: ContactSuppression.nullable(),
});
export type CheckContactSuppressionResult = z.infer<
  typeof CheckContactSuppressionResult
>;

export const ListContactSuppressions = z.strictObject({
  matchKind: SuppressionMatchKind.optional(),
  scope: SuppressionScope.optional(),
  includeRevoked: z.boolean().default(false),
  target: z.string().min(1).max(320).optional(),
  after: z.string().min(1).max(200).optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
export type ListContactSuppressions = z.infer<typeof ListContactSuppressions>;

export const ContactSuppressionPage = z.object({
  rows: z.array(ContactSuppression),
  nextAfter: z.string().nullable(),
});
export type ContactSuppressionPage = z.infer<typeof ContactSuppressionPage>;
