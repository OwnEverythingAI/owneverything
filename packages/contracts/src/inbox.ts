import { z } from "zod";
import { definePort } from "./ports.ts";
export const InboxId = z.strictObject({ id: z.uuid() });
export const InboxChange = InboxId.extend({
  expectedVersion: z.number().int().positive(),
});
export const InboxResult = z
  .object({ id: z.uuid(), version: z.number().int().positive() })
  .strip();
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
  })
  .strip();
export const InboxSetup = z.object({
  configured: z.boolean(),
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
  })
  .strip();
export const InboxMessage = z
  .object({
    id: z.uuid(),
    threadId: z.uuid(),
    providerId: z.string(),
    from: z.string(),
    to: z.string(),
    subject: z.string(),
    text: z.string(),
    sentAt: z.string(),
    direction: z.enum(["inbound", "outbound"]),
    deleted: z.boolean(),
    internetMessageId: z.string().nullable(),
    hasAttachments: z.boolean(),
  })
  .strip();
export const MailAddress = z
  .email()
  .max(254)
  .refine((v) => !/[\r\n]/.test(v));
export const ReplyContent = z.strictObject({
  to: MailAddress,
  body: z.string().trim().min(1).max(20000),
});
export const InboxReply = z
  .object({
    id: z.uuid(),
    threadId: z.uuid(),
    to: z.string(),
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
    threadId: string;
    replyId: string;
    to: string;
    subject: string;
    body: string;
    inReplyTo: string | null;
    /** Recheck live authority immediately before the external send, after credential refresh. */
    authorize: () => Promise<boolean>;
  }): Promise<{ id: string } | null>;
}
export const InboxProviderPort = definePort<InboxProvider>(
  "inbox.mail",
  "experimental",
);
