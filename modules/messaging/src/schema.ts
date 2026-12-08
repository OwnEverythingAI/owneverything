import {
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
import type { Actor } from "@owneverything/contracts";

export const channels = pgTable(
  "messaging_channels",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    name: text("name").notNull(),
    visibility: text("visibility", {
      enum: ["workspace", "private", "direct"],
    }).notNull(),
    ownerId: text("owner_id").notNull(),
    version: integer("version").notNull().default(1),
    lastSequence: integer("last_sequence").notNull().default(0),
    projectId: uuid("project_id"),
    directKey: text("direct_key"),
    createdAt: text("created_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    uniqueIndex("messaging_direct_pair_idx").on(t.organizationId, t.directKey),
  ],
);
export const channelMembers = pgTable(
  "messaging_channel_members",
  {
    organizationId: text("organization_id").notNull(),
    channelId: uuid("channel_id").notNull(),
    userId: text("user_id").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.channelId, t.userId] }),
    foreignKey({
      columns: [t.organizationId, t.channelId],
      foreignColumns: [channels.organizationId, channels.id],
    }),
  ],
);
export const messages = pgTable(
  "messaging_messages",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    channelId: uuid("channel_id").notNull(),
    sequence: integer("sequence").notNull(),
    parentId: uuid("parent_id"),
    author: jsonb("author").$type<Actor>().notNull(),
    authorName: text("author_name").notNull(),
    mentions: jsonb("mentions")
      .$type<{ id: string; name: string }[]>()
      .notNull()
      .default([]),
    body: text("body").notNull(),
    documentId: uuid("document_id"),
    createdAt: text("created_at").notNull(),
    version: integer("version").notNull().default(1),
    editedAt: text("edited_at"),
    deletedAt: text("deleted_at"),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    uniqueIndex("messaging_sequence_idx").on(
      t.organizationId,
      t.channelId,
      t.sequence,
    ),
    uniqueIndex("messaging_message_channel_idx").on(
      t.organizationId,
      t.channelId,
      t.id,
    ),
    index("messaging_history_idx").on(t.organizationId, t.createdAt, t.id),
    index("messaging_thread_idx").on(
      t.organizationId,
      t.channelId,
      t.parentId,
      t.sequence,
    ),
    foreignKey({
      columns: [t.organizationId, t.channelId],
      foreignColumns: [channels.organizationId, channels.id],
    }),
    foreignKey({
      name: "messaging_parent_same_channel_fk",
      columns: [t.organizationId, t.channelId, t.parentId],
      foreignColumns: [t.organizationId, t.channelId, t.id],
    }),
  ],
);
export const readPositions = pgTable(
  "messaging_read_positions",
  {
    organizationId: text("organization_id").notNull(),
    channelId: uuid("channel_id").notNull(),
    userId: text("user_id").notNull(),
    sequence: integer("sequence").notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.channelId, t.userId] }),
    foreignKey({
      columns: [t.organizationId, t.channelId],
      foreignColumns: [channels.organizationId, channels.id],
    }),
  ],
);

export const channelServices = pgTable(
  "messaging_channel_services",
  {
    organizationId: text("organization_id").notNull(),
    channelId: uuid("channel_id").notNull(),
    serviceId: text("service_id").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.channelId, t.serviceId] }),
    foreignKey({
      columns: [t.organizationId, t.channelId],
      foreignColumns: [channels.organizationId, channels.id],
    }),
  ],
);

/** One row per member, message and emoji (ADR 0045). */
export const reactions = pgTable(
  "messaging_reactions",
  {
    organizationId: text("organization_id").notNull(),
    channelId: uuid("channel_id").notNull(),
    messageId: uuid("message_id").notNull(),
    userId: text("user_id").notNull(),
    emoji: text("emoji").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (t) => [
    primaryKey({
      columns: [t.organizationId, t.messageId, t.userId, t.emoji],
    }),
    index("messaging_reaction_message_idx").on(
      t.organizationId,
      t.messageId,
      t.createdAt,
    ),
    foreignKey({
      name: "messaging_reaction_message_fk",
      columns: [t.organizationId, t.channelId, t.messageId],
      foreignColumns: [
        messages.organizationId,
        messages.channelId,
        messages.id,
      ],
    }),
  ],
);
