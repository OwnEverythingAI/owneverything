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
