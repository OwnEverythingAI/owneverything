import { z } from "zod";
import { definePort } from "./ports.ts";
import { EmailAddress, InboundEmail, MessageId } from "./email.ts";

export const InboxEmailProvider = z.enum([
  "gmail",
  "agentmail",
  "resend",
  "cloudflare",
]);
export type InboxEmailProvider = z.infer<typeof InboxEmailProvider>;

export const InboxOutboundProvider = z.enum(["gmail", "agentmail", "resend"]);
export type InboxOutboundProvider = z.infer<typeof InboxOutboundProvider>;

export const MailAddress = z
  .email()
  .max(254)
  .refine((v) => !/[\r\n]/.test(v));

export const MailboxAliasRule = z.strictObject({
  id: z.uuid(),
  /** Full address (`sponsors@example.com`) or local-part prefix (`sponsors@` / `sponsors`). */
  pattern: z.string().trim().min(1).max(254),
  label: z.string().trim().min(1).max(60),
  assigneeId: z.string().min(1).max(200).nullable().optional(),
  initialStatus: z.enum(["open", "waiting", "resolved"]).optional(),
  priority: z.number().int().min(0).max(1000).default(100),
  enabled: z.boolean().default(true),
});
export type MailboxAliasRule = z.infer<typeof MailboxAliasRule>;

export const InboxId = z.strictObject({ id: z.uuid() });
export const InboxChange = InboxId.extend({
  expectedVersion: z.number().int().positive(),
});
export const InboxResult = z
  .object({ id: z.uuid(), version: z.number().int().positive() })
  .strip();

export const ConfigureWebhookMailbox = z.strictObject({
  id: z.uuid().optional(),
  expectedVersion: z.number().int().positive().optional(),
  name: z.string().trim().min(1).max(100),
  provider: z.enum(["agentmail", "resend", "cloudflare"]),
  outboundProvider: z.enum(["agentmail", "resend"]).nullable().optional(),
  email: MailAddress,
  providerInboxId: z.string().trim().min(1).max(320).nullable().optional(),
  apiKey: z.string().trim().min(1).max(8000).optional(),
  webhookSecret: z.string().trim().min(1).max(8000).optional(),
  /**
   * Receive and send through a workspace email connection (ADR 0089) instead
   * of secrets stored on this mailbox. Not together with `apiKey` or
   * `webhookSecret`; null unlinks. Linking erases the mailbox's own secrets.
   */
  emailConnectionId: z.uuid().nullable().optional(),
  aliases: z.array(MailboxAliasRule).max(100).optional(),
  memberIds: z.array(z.string().min(1).max(200)).max(100).optional(),
  enabled: z.boolean().optional(),
});

export const UpdateMailboxAliases = InboxChange.extend({
  aliases: z.array(MailboxAliasRule).max(100),
});

export const IngestInboxEmail = z.strictObject({
  mailboxId: z.uuid(),
  /**
   * The workspace email connection whose signature the delivery carried
   * (ADR 0089). The message is recorded only while the mailbox is linked to
   * that connection; without it, only into a mailbox that is not linked.
   */
  emailConnectionId: z.uuid().optional(),
  message: InboundEmail,
  deliveredTo: z.array(z.string().max(1000)).max(100).default([]),
  cc: z.array(z.string().max(1000)).max(100).default([]),
});

export const IngestInboxEmailResult = z.object({
  outcome: z.enum(["recorded", "duplicate", "ignored"]),
  threadId: z.uuid().nullable(),
  messageId: z.uuid().nullable(),
  matchedAlias: z.string().nullable().default(null),
  routeTag: z.string().nullable().default(null),
});

export const InboxMessageReceivedPayload = z.object({
  mailboxId: z.uuid(),
  threadId: z.uuid(),
  messageId: z.uuid(),
  from: z.string(),
  fromAddress: EmailAddress.nullable(),
  fromDomain: z.string().nullable(),
  to: z.string(),
  subject: z.string(),
  inReplyTo: z.string().nullable(),
  references: z.array(z.string()),
  providerThreadId: z.string().nullable(),
  matchedAlias: z.string().nullable(),
  routeTag: z.string().nullable(),
  /**
   * For a mailbox on a workspace email connection (ADR 0089): the connection
   * whose verified webhook delivered the message and the provider inbox it
   * arrived at. A subscriber uses them to keep what it infers from the
   * message within that connection's own mail.
   */
  emailConnectionId: z.uuid().nullable().default(null),
  providerInboxId: z.string().max(320).nullable().default(null),
});

export const InboxAliasRoutedPayload = z.object({
  mailboxId: z.uuid(),
  threadId: z.uuid(),
  ruleId: z.uuid(),
  matchedAlias: z.string(),
  routeTag: z.string(),
  assigneeId: z.string().nullable(),
});

export const MailboxRecord = z
  .object({
    id: z.uuid(),
    ownerId: z.string(),
    name: z.string(),
    email: z.string().nullable(),
    memberIds: z.array(z.string()),
    version: z.number().int(),
    enabled: z.boolean(),
    connected: z.boolean(),
    canManage: z.boolean(),
    lastSyncedAt: z.string().nullable(),
    error: z.string().nullable(),
    syncRequested: z.boolean(),
    captureSince: z.string(),
    provider: InboxEmailProvider.default("gmail"),
    outboundProvider: InboxOutboundProvider.nullable().default(null),
    providerInboxId: z.string().nullable().default(null),
    aliases: z.array(MailboxAliasRule).default([]),
    hasWebhookSecret: z.boolean().default(false),
    hasApiKey: z.boolean().default(false),
    /** The workspace email connection this mailbox uses, when linked. */
    emailConnectionId: z.uuid().nullable().default(null),
  })
  .strip();
export const InboxSetup = z.object({
  configured: z.boolean(),
  webhookConfigured: z.boolean().default(false),
  mailboxes: z.array(MailboxRecord),
});
export const InboxThread = z
  .object({
    id: z.uuid(),
    mailboxId: z.uuid(),
    providerId: z.string(),
    subject: z.string(),
    snippet: z.string(),
    status: z.enum(["open", "waiting", "resolved"]),
    assigneeId: z.string().nullable(),
    companyId: z.uuid().nullable(),
    projectId: z.uuid().nullable(),
    ticketId: z.uuid().nullable(),
    taskId: z.uuid().nullable(),
    version: z.number().int(),
    updatedAt: z.string(),
    matchedAlias: z.string().nullable().default(null),
    routeTag: z.string().nullable().default(null),
  })
  .strip();
export const InboxMessage = z
  .object({
    id: z.uuid(),
    threadId: z.uuid(),
    providerId: z.string(),
    from: z.string(),
    to: z.string(),
    deliveredTo: z.string().nullable().default(null),
    subject: z.string(),
    text: z.string(),
    sentAt: z.string(),
    direction: z.enum(["inbound", "outbound"]),
    deleted: z.boolean(),
    internetMessageId: z.string().nullable(),
    hasAttachments: z.boolean(),
  })
  .strip();
export const ReplyContent = z.strictObject({
  to: MailAddress,
  body: z.string().trim().min(1).max(20000),
  fromAddress: MailAddress.nullable().optional(),
});
export const ComposeInboxMessage = z.strictObject({
  mailboxId: z.uuid(),
  to: MailAddress,
  subject: z
    .string()
    .trim()
    .min(1)
    .max(998)
    .refine((v) => !/[\r\n]/.test(v)),
  body: z.string().trim().min(1).max(20000),
  fromAddress: MailAddress.nullable().optional(),
  id: z.uuid().optional(),
  expectedVersion: z.number().int().positive().optional(),
});
export const InboxComposeResult = InboxResult.extend({
  threadId: z.uuid(),
});
export const InboxReply = z
  .object({
    id: z.uuid(),
    threadId: z.uuid(),
    kind: z.enum(["reply", "compose"]).default("reply"),
    to: z.string(),
    fromAddress: z.string().nullable().default(null),
    body: z.string(),
    subject: z.string(),
    version: z.number().int(),
    status: z.enum([
      "draft",
      "queued",
      "sending",
      "sent",
      "uncertain",
      "cancelled",
    ]),
    approvedBy: z.string().nullable(),
    approvedAt: z.string().nullable(),
    providerId: z.string().nullable(),
    error: z.string().nullable(),
    createdAt: z.string(),
  })
  .strip();
export const InboxThreadDetail = z.object({
  mailboxProvider: InboxEmailProvider.optional(),
  thread: InboxThread,
  messages: z.array(InboxMessage),
  replies: z.array(InboxReply),
});
export const InboxCursor = z.object({
  historyId: z
    .string()
    .regex(/^\d{1,40}$/)
    .nullable(),
  pageToken: z.string().max(4096).nullable(),
  phase: z.enum(["full", "history"]),
  baseline: z
    .string()
    .regex(/^\d{1,40}$/)
    .nullable(),
});
export type InboxCursor = z.infer<typeof InboxCursor>;
export const ProviderMail = z.object({
  id: z.string().min(1).max(200),
  threadId: z.string().min(1).max(200),
  from: z.string().max(1000),
  to: z.string().max(4000),
  subject: z.string().max(998),
  text: z.string().max(50000),
  sentAt: z.iso.datetime(),
  internetMessageId: z.string().max(998).nullable(),
  inReplyTo: MessageId.nullable().optional().default(null),
  references: z.array(MessageId).max(100).optional().default([]),
  outbound: z.boolean(),
  hasAttachments: z.boolean(),
});
export const InboxSyncPage = z.object({
  messages: z.array(ProviderMail).max(100),
  deletedIds: z.array(z.string().max(200)).max(1000),
  cursor: InboxCursor,
  complete: z.boolean(),
  reset: z.boolean().default(false),
});
export interface InboxProvider {
  sync(input: {
    refreshToken: string;
    expectedEmail: string;
    since: string;
    cursor: InboxCursor;
  }): Promise<z.infer<typeof InboxSyncPage>>;
  send(input: {
    refreshToken: string;
    expectedEmail: string;
    threadId: string | null;
    replyId: string;
    to: string;
    subject: string;
    body: string;
    inReplyTo: string | null;
    /** Recheck live authority immediately before the external send, after credential refresh. */
    authorize: () => Promise<boolean>;
  }): Promise<{ id: string; threadId?: string | null } | null>;
  watch?(input: {
    refreshToken: string;
    expectedEmail: string;
    topicName: string;
  }): Promise<{ historyId: string; expiration: string }>;
}
export const InboxProviderPort = definePort<InboxProvider>(
  "inbox.mail",
  "experimental",
);
