import {
  boolean,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
  uuid,
  foreignKey,
  index,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import type { InboxCursor, MailboxAliasRule } from "@owneverything/contracts";
const org = () => text("organization_id").notNull();
export const mailboxes = pgTable(
  "inbox_mailboxes",
  {
    organizationId: org(),
    id: uuid("id").notNull(),
    ownerId: text("owner_id").notNull(),
    name: text("name").notNull(),
    email: text("email"),
    memberIds: jsonb("member_ids").$type<string[]>().notNull().default([]),
    version: integer("version").notNull().default(1),
    enabled: boolean("enabled").notNull().default(true),
    credential: text("credential"),
    credentialVersion: integer("credential_version").notNull().default(1),
    provider: text("provider", {
      enum: ["gmail", "agentmail", "resend", "cloudflare"],
    })
      .notNull()
      .default("gmail"),
    outboundProvider: text("outbound_provider", {
      enum: ["gmail", "agentmail", "resend"],
    }),
    providerInboxId: text("provider_inbox_id"),
    webhookSecretEncrypted: text("webhook_secret_encrypted"),
    apiKeyEncrypted: text("api_key_encrypted"),
    /**
     * The workspace email connection (ADR 0089) this mailbox receives and
     * sends through. A linked mailbox stores no secret of its own.
     */
    emailConnectionId: uuid("email_connection_id"),
    aliasesJson: jsonb("aliases_json")
      .$type<MailboxAliasRule[]>()
      .notNull()
      .default([]),
    captureSince: text("capture_since").notNull(),
    cursor: jsonb("cursor").$type<InboxCursor>().notNull(),
    syncRequested: boolean("sync_requested").notNull().default(false),
    nextSyncAt: text("next_sync_at").notNull(),
    lastSyncedAt: text("last_synced_at"),
    consecutiveErrors: integer("consecutive_errors").notNull().default(0),
    watchExpiration: text("watch_expiration"),
    watchTopicName: text("watch_topic_name"),
    lastPushAt: text("last_push_at"),
    pushedHistoryId: text("pushed_history_id"),
    error: text("error"),
    leaseToken: uuid("lease_token"),
    leaseExpiresAt: text("lease_expires_at"),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    index("inbox_mailbox_owner").on(t.organizationId, t.ownerId),
    // One mailbox per provider inbox on a connection: a second one would hand
    // a private mailbox's future mail to whoever created it (ADR 0036).
    uniqueIndex("inbox_mailbox_connection_inbox")
      .on(t.organizationId, t.emailConnectionId, sql`lower(${t.providerInboxId})`)
      .where(sql`${t.emailConnectionId} is not null`),
  ],
);
export const oauthStates = pgTable(
  "inbox_oauth_states",
  {
    organizationId: org(),
    id: uuid("id").notNull(),
    mailboxId: uuid("mailbox_id").notNull(),
    ownerId: text("owner_id").notNull(),
    credentialVersion: integer("credential_version").notNull(),
    verifier: text("verifier").notNull(),
    expiresAt: text("expires_at").notNull(),
    consumed: boolean("consumed").notNull().default(false),
    completed: boolean("completed").notNull().default(false),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    foreignKey({
      columns: [t.organizationId, t.mailboxId],
      foreignColumns: [mailboxes.organizationId, mailboxes.id],
    }),
  ],
);
export const threads = pgTable(
  "inbox_threads",
  {
    organizationId: org(),
    id: uuid("id").notNull(),
    mailboxId: uuid("mailbox_id").notNull(),
    providerId: text("provider_id").notNull(),
    subject: text("subject").notNull(),
    snippet: text("snippet").notNull(),
    status: text("status", { enum: ["open", "waiting", "resolved"] })
      .notNull()
      .default("open"),
    assigneeId: text("assignee_id"),
    companyId: uuid("company_id"),
    projectId: uuid("project_id"),
    ticketId: uuid("ticket_id"),
    taskId: uuid("task_id"),
    matchedAlias: text("matched_alias"),
    routeTag: text("route_tag"),
    version: integer("version").notNull().default(1),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    uniqueIndex("inbox_thread_provider").on(
      t.organizationId,
      t.mailboxId,
      t.providerId,
    ),
    foreignKey({
      columns: [t.organizationId, t.mailboxId],
      foreignColumns: [mailboxes.organizationId, mailboxes.id],
    }),
    index("inbox_thread_mailbox").on(t.organizationId, t.mailboxId, t.id),
  ],
);
export const messages = pgTable(
  "inbox_messages",
  {
    organizationId: org(),
    id: uuid("id").notNull(),
    mailboxId: uuid("mailbox_id").notNull(),
    threadId: uuid("thread_id").notNull(),
    providerId: text("provider_id").notNull(),
    from: text("from").notNull(),
    to: text("to").notNull(),
    deliveredTo: text("delivered_to"),
    subject: text("subject").notNull(),
    text: text("text").notNull(),
    sentAt: text("sent_at").notNull(),
    direction: text("direction", { enum: ["inbound", "outbound"] }).notNull(),
    deleted: boolean("deleted").notNull().default(false),
    internetMessageId: text("internet_message_id"),
    hasAttachments: boolean("has_attachments").notNull().default(false),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    uniqueIndex("inbox_message_provider").on(
      t.organizationId,
      t.mailboxId,
      t.providerId,
    ),
    foreignKey({
      columns: [t.organizationId, t.threadId],
      foreignColumns: [threads.organizationId, threads.id],
    }),
  ],
);
export const tombstones = pgTable(
  "inbox_tombstones",
  {
    organizationId: org(),
    mailboxId: uuid("mailbox_id").notNull(),
    providerId: text("provider_id").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.mailboxId, t.providerId] }),
  ],
);
export const replies = pgTable(
  "inbox_replies",
  {
    organizationId: org(),
    id: uuid("id").notNull(),
    mailboxId: uuid("mailbox_id").notNull(),
    threadId: uuid("thread_id").notNull(),
    kind: text("kind", { enum: ["reply", "compose"] })
      .notNull()
      .default("reply"),
    to: text("to").notNull(),
    fromAddress: text("from_address"),
    body: text("body").notNull(),
    subject: text("subject").notNull(),
    inReplyTo: text("in_reply_to"),
    version: integer("version").notNull().default(1),
    status: text("status", {
      enum: ["draft", "queued", "sending", "sent", "uncertain", "cancelled"],
    })
      .notNull()
      .default("draft"),
    approvedBy: text("approved_by"),
    approvedAt: text("approved_at"),
    executionAuthorizationId: uuid("execution_authorization_id"),
    credentialVersion: integer("credential_version"),
    providerId: text("provider_id"),
    error: text("error"),
    createdAt: text("created_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    foreignKey({
      columns: [t.organizationId, t.threadId],
      foreignColumns: [threads.organizationId, threads.id],
    }),
    index("inbox_reply_queue").on(t.organizationId, t.mailboxId, t.status),
  ],
);
