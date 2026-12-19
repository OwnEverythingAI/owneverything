import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { companies } from "@owneverything/core";
import type {
  Actor,
  TicketPolicy,
  TicketSlaPolicy,
} from "@owneverything/contracts";
import type { z } from "zod";

export const tickets = pgTable(
  "support_tickets",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    subject: text("subject").notNull(),
    description: text("description").notNull(),
    companyId: uuid("company_id"),
    projectId: uuid("project_id"),
    /** A key from the queue's workflow (ADR 0053). */
    status: text("status").notNull(),
    statusCategory: text("status_category", {
      enum: ["new", "open", "pending", "resolved", "closed"],
    })
      .notNull()
      .default("new"),
    priority: text("priority", {
      enum: ["low", "normal", "high", "urgent"],
    }).notNull(),
    queue: text("queue").notNull(),
    assigneeId: text("assignee_id"),
    version: integer("version").notNull().default(1),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    createdBy: jsonb("created_by").$type<Actor>().notNull(),
    policy: jsonb("policy").$type<z.infer<typeof TicketPolicy>>().notNull(),
    slaPolicy: jsonb("sla_policy").$type<z.infer<typeof TicketSlaPolicy>>(),
    firstResponseDueAt: text("first_response_due_at"),
    resolutionDueAt: text("resolution_due_at"),
    firstRespondedAt: text("first_responded_at"),
    resolvedAt: text("resolved_at"),
    slaPausedAt: text("sla_paused_at"),
    slaPausedMinutes: integer("sla_paused_minutes").notNull().default(0),
    firstResponseBreachedAt: text("first_response_breached_at"),
    resolutionBreachedAt: text("resolution_breached_at"),
    mergedIntoId: uuid("merged_into_id"),
    /** The status before merging, restored by unmerge. */
    mergedFromStatus: text("merged_from_status"),
    /** The customer's address in lower case (ADR 0080). */
    requesterEmail: text("requester_email"),
    /** A core contact matched by email; a soft reference, so CRM can remove the contact. */
    requesterContactId: uuid("requester_contact_id"),
    channel: text("channel", { enum: ["internal", "email"] })
      .notNull()
      .default("internal"),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    foreignKey({
      columns: [t.organizationId, t.companyId],
      foreignColumns: [companies.organizationId, companies.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.mergedIntoId],
      foreignColumns: [t.organizationId, t.id],
    }),
    index("support_tickets_status_idx").on(t.organizationId, t.status, t.id),
    index("support_tickets_category_idx").on(
      t.organizationId,
      t.statusCategory,
      t.id,
    ),
    index("support_tickets_assignee_idx").on(
      t.organizationId,
      t.assigneeId,
      t.id,
    ),
    index("support_tickets_priority_idx").on(
      t.organizationId,
      t.priority,
      t.id,
    ),
    index("support_tickets_queue_idx").on(t.organizationId, t.queue, t.id),
    index("support_tickets_queue_created_idx").on(
      t.organizationId,
      t.queue,
      t.createdAt,
    ),
    index("support_tickets_company_idx").on(
      t.organizationId,
      t.companyId,
      t.id,
    ),
    index("support_tickets_first_response_due_idx").on(
      t.organizationId,
      t.firstResponseDueAt,
    ),
    index("support_tickets_resolution_due_idx").on(
      t.organizationId,
      t.resolutionDueAt,
    ),
    index("support_tickets_merged_idx").on(t.organizationId, t.mergedIntoId),
  ],
);
export const notes = pgTable(
  "support_notes",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    ticketId: uuid("ticket_id").notNull(),
    body: text("body").notNull(),
    author: jsonb("author").$type<Actor>().notNull(),
    createdAt: text("created_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    foreignKey({
      columns: [t.organizationId, t.ticketId],
      foreignColumns: [tickets.organizationId, tickets.id],
    }),
    index("support_notes_ticket_idx").on(t.organizationId, t.ticketId, t.id),
  ],
);
/**
 * A ticket's email conversation (ADR 0080): messages the customer sent and
 * replies to them. A reply is a draft until a member sends it; the worker
 * claims it with a lease and records what the provider said (ADR 0036).
 */
export const messages = pgTable(
  "support_messages",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    ticketId: uuid("ticket_id").notNull(),
    direction: text("direction", { enum: ["inbound", "outbound"] }).notNull(),
    status: text("status", {
      enum: [
        "received",
        "draft",
        "queued",
        "sending",
        "sent",
        "uncertain",
        "cancelled",
      ],
    }).notNull(),
    /** The sender as received, or the sending inbox once a reply is queued. */
    from: text("from").notNull(),
    /** An inbound sender's address alone, in lower case; null when unreadable. */
    fromAddress: text("from_address"),
    /**
     * An inbound message that joined the ticket from an address other than its
     * requester. It is kept and shown as such; replies never default to it.
     */
    senderMismatch: boolean("sender_mismatch").notNull().default(false),
    to: text("to").notNull(),
    subject: text("subject").notNull(),
    body: text("body").notNull(),
    truncated: boolean("truncated").notNull().default(false),
    hasAttachments: boolean("has_attachments").notNull().default(false),
    /** The adapter that received the message or was asked to send it. */
    provider: text("provider"),
    providerMessageId: text("provider_message_id"),
    /** The `Message-ID` header: what a customer's reply names in `In-Reply-To`. */
    internetMessageId: text("internet_message_id"),
    inReplyTo: text("in_reply_to"),
    references: jsonb("references").$type<string[]>().notNull().default([]),
    providerThreadId: text("provider_thread_id"),
    /** The provider's ID of the message a reply answers, fixed when it is queued. */
    replyToProviderMessageId: text("reply_to_provider_message_id"),
    createdBy: jsonb("created_by").$type<Actor>().notNull(),
    /**
     * The member who last edited a reply's text or recipient. Once a member
     * has edited an agent's draft it is no longer the agent's to change.
     */
    editedBy: text("edited_by"),
    /** The member who sent the reply or approved an agent's send. */
    approvedBy: text("approved_by"),
    approvedAt: text("approved_at"),
    executionAuthorizationId: uuid("execution_authorization_id"),
    sentAt: text("sent_at"),
    leaseToken: uuid("lease_token"),
    leaseExpiresAt: text("lease_expires_at"),
    error: text("error"),
    version: integer("version").notNull().default(1),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    foreignKey({
      columns: [t.organizationId, t.ticketId],
      foreignColumns: [tickets.organizationId, tickets.id],
    }),
    index("support_messages_ticket_idx").on(
      t.organizationId,
      t.ticketId,
      t.createdAt,
      t.id,
    ),
    // One row per provider message: a redelivered webhook cannot add a second.
    uniqueIndex("support_messages_provider_message_idx")
      .on(t.organizationId, t.providerMessageId)
      .where(sql`${t.providerMessageId} is not null`),
    index("support_messages_internet_message_idx").on(
      t.organizationId,
      t.internetMessageId,
    ),
    index("support_messages_provider_thread_idx").on(
      t.organizationId,
      t.providerThreadId,
    ),
    index("support_messages_status_idx").on(t.organizationId, t.status),
    // The newest inbound message of a workspace, read for the channel status.
    index("support_messages_direction_idx").on(
      t.organizationId,
      t.direction,
      t.createdAt,
    ),
  ],
);
/** Symmetric "related ticket" links, stored once with the lower ID first. */
export const relations = pgTable(
  "support_ticket_relations",
  {
    organizationId: text("organization_id").notNull(),
    lowId: uuid("low_id").notNull(),
    highId: uuid("high_id").notNull(),
    createdBy: jsonb("created_by").$type<Actor>().notNull(),
    createdAt: text("created_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.lowId, t.highId] }),
    foreignKey({
      columns: [t.organizationId, t.lowId],
      foreignColumns: [tickets.organizationId, tickets.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.highId],
      foreignColumns: [tickets.organizationId, tickets.id],
    }),
    check("support_ticket_relations_order", sql`${t.lowId} < ${t.highId}`),
    index("support_ticket_relations_high_idx").on(t.organizationId, t.highId),
  ],
);
export const cannedReplies = pgTable(
  "support_canned_replies",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    title: text("title").notNull(),
    body: text("body").notNull(),
    author: jsonb("author").$type<Actor>().notNull(),
    version: integer("version").notNull().default(1),
    archived: boolean("archived").notNull().default(false),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    index("support_canned_replies_title_idx").on(
      t.organizationId,
      t.archived,
      t.title,
    ),
  ],
);
