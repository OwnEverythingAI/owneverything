import { sql, type SQL } from "drizzle-orm";
import {
  boolean,
  customType,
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
import type { BriefContent } from "@owneverything/contracts";
import type { z } from "zod";

const tsvector = customType<{ data: string }>({
  dataType() {
    return "tsvector";
  },
});

export const channels = pgTable(
  "memory_channels",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    ownerId: text("owner_id").notNull(),
    teamId: text("team_id").notNull(),
    channelId: text("channel_id").notNull(),
    name: text("name").notNull(),
    workspaceUrl: text("workspace_url").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    uniqueIndex("memory_channel_source_idx").on(
      t.organizationId,
      t.teamId,
      t.channelId,
    ),
  ],
);

export const threads = pgTable(
  "memory_threads",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    channelId: uuid("channel_id").notNull(),
    rootTs: text("root_ts").notNull(),
    version: integer("version").notNull().default(1),
    sourceVersion: integer("source_version").notNull().default(1),
    updatedAt: text("updated_at").notNull(),
    brief: jsonb("brief").$type<z.infer<typeof BriefContent>>(),
    approvedSourceVersion: integer("approved_source_version"),
    approvedBy: text("approved_by"),
    approvedAt: text("approved_at"),
    agentId: text("agent_id"),
    ticketId: uuid("ticket_id"),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    uniqueIndex("memory_thread_source_idx").on(
      t.organizationId,
      t.channelId,
      t.rootTs,
    ),
    foreignKey({
      columns: [t.organizationId, t.channelId],
      foreignColumns: [channels.organizationId, channels.id],
    }),
    index("memory_thread_agent_idx").on(t.organizationId, t.agentId, t.id),
  ],
);

export const messages = pgTable(
  "memory_messages",
  {
    organizationId: text("organization_id").notNull(),
    channelId: uuid("channel_id").notNull(),
    ts: text("ts").notNull(),
    threadId: uuid("thread_id").notNull(),
    revision: text("revision").notNull(),
    authorId: text("author_id"),
    text: text("text").notNull(),
    deleted: boolean("deleted").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.channelId, t.ts] }),
    foreignKey({
      columns: [t.organizationId, t.threadId],
      foreignColumns: [threads.organizationId, threads.id],
    }),
    index("memory_message_thread_idx").on(t.organizationId, t.threadId, t.ts),
  ],
);

// Human-approved threaded replies (ADR 0041). Text stays here, never in events or receipts.
export const replies = pgTable(
  "memory_replies",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    threadId: uuid("thread_id").notNull(),
    channelId: uuid("channel_id").notNull(),
    text: text("text").notNull(),
    status: text("status", {
      enum: ["draft", "queued", "sending", "sent", "uncertain", "cancelled"],
    })
      .notNull()
      .default("draft"),
    version: integer("version").notNull().default(1),
    ticketId: uuid("ticket_id"),
    taskId: uuid("task_id"),
    createdBy: text("created_by").notNull(),
    createdAt: text("created_at").notNull(),
    approvedBy: text("approved_by"),
    approvedAt: text("approved_at"),
    approvedSourceVersion: integer("approved_source_version"),
    leaseToken: uuid("lease_token"),
    leaseExpiresAt: text("lease_expires_at"),
    sentAt: text("sent_at"),
    messageId: text("message_id"),
    error: text("error"),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    foreignKey({
      columns: [t.organizationId, t.threadId],
      foreignColumns: [threads.organizationId, threads.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.channelId],
      foreignColumns: [channels.organizationId, channels.id],
    }),
    index("memory_reply_thread_idx").on(t.organizationId, t.threadId, t.id),
    index("memory_reply_queue_idx").on(t.organizationId, t.status),
  ],
);

// Hermes Shared Business Memory (F21)
export const entries = pgTable(
  "memory_entries",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    kind: text("kind", {
      enum: ["fact", "decision", "playbook", "learning"],
    }).notNull(),
    title: text("title").notNull(),
    body: text("body").notNull(),
    scopeKind: text("scope_kind", {
      enum: ["workspace", "customer", "project"],
    })
      .notNull()
      .default("workspace"),
    scopeId: text("scope_id"),
    scopeLabel: text("scope_label"),
    tags: jsonb("tags").$type<string[]>().notNull().default([]),
    tagsText: text("tags_text").notNull().default(""),
    status: text("status", { enum: ["active", "archived"] })
      .notNull()
      .default("active"),
    version: integer("version").notNull().default(1),
    sourceKind: text("source_kind", {
      enum: ["manual", "agent", "slack_thread", "external"],
    }).notNull(),
    sourceRef: text("source_ref"),
    threadId: uuid("thread_id"),
    createdByKind: text("created_by_kind", {
      enum: ["user", "agent", "service"],
    }).notNull(),
    createdById: text("created_by_id").notNull(),
    createdByName: text("created_by_name"),
    createdRunId: text("created_run_id"),
    updatedByKind: text("updated_by_kind", {
      enum: ["user", "agent", "service"],
    }).notNull(),
    updatedById: text("updated_by_id").notNull(),
    updatedByName: text("updated_by_name"),
    updatedRunId: text("updated_run_id"),
    archivedByKind: text("archived_by_kind", {
      enum: ["user", "agent", "service"],
    }),
    archivedById: text("archived_by_id"),
    archivedAt: text("archived_at"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    searchVector: tsvector("search_vector").generatedAlwaysAs(
      (): SQL =>
        sql`setweight(to_tsvector('english', coalesce(title, '')), 'A') || setweight(to_tsvector('english', coalesce(tags_text, '')), 'B') || setweight(to_tsvector('english', coalesce(body, '')), 'C') || setweight(to_tsvector('english', coalesce(scope_label, '')), 'D')`,
    ),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    foreignKey({
      columns: [t.organizationId, t.threadId],
      foreignColumns: [threads.organizationId, threads.id],
    }),
    index("memory_entries_scope_idx").on(
      t.organizationId,
      t.status,
      t.kind,
      t.scopeKind,
      t.scopeId,
      t.updatedAt,
    ),
    index("memory_entries_thread_idx").on(t.organizationId, t.threadId),
    index("memory_entries_tags_gin_idx").using(
      "gin",
      t.tags.op("jsonb_path_ops"),
    ),
    index("memory_entries_search_gin_idx").using("gin", t.searchVector),
  ],
);

export const entryRevisions = pgTable(
  "memory_entry_revisions",
  {
    organizationId: text("organization_id").notNull(),
    entryId: uuid("entry_id").notNull(),
    version: integer("version").notNull(),
    changeKind: text("change_kind", {
      enum: ["created", "updated", "archived", "restored", "promoted"],
    }).notNull(),
    kind: text("kind", {
      enum: ["fact", "decision", "playbook", "learning"],
    }).notNull(),
    title: text("title").notNull(),
    body: text("body").notNull(),
    scopeKind: text("scope_kind", {
      enum: ["workspace", "customer", "project"],
    }).notNull(),
    scopeId: text("scope_id"),
    scopeLabel: text("scope_label"),
    tags: jsonb("tags").$type<string[]>().notNull().default([]),
    status: text("status", { enum: ["active", "archived"] }).notNull(),
    sourceKind: text("source_kind", {
      enum: ["manual", "agent", "slack_thread", "external"],
    }).notNull(),
    sourceRef: text("source_ref"),
    authorActorKind: text("author_actor_kind", {
      enum: ["user", "agent", "service"],
    }).notNull(),
    authorActorId: text("author_actor_id").notNull(),
    authorName: text("author_name"),
    runId: text("run_id"),
    changeNote: text("change_note"),
    createdAt: text("created_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.entryId, t.version] }),
    foreignKey({
      columns: [t.organizationId, t.entryId],
      foreignColumns: [entries.organizationId, entries.id],
    }),
    index("memory_entry_revisions_entry_idx").on(
      t.organizationId,
      t.entryId,
      t.version,
    ),
  ],
);
