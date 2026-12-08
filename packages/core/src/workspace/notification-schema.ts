import { sql } from "drizzle-orm";
import {
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type { Actor } from "@owneverything/contracts";

/**
 * Unified in-app notifications (ADR 0054). One row per recipient. A row holds
 * a short title, an optional one-line summary and a record reference; it never
 * copies record content and never grants access to the record.
 */
export const workspaceNotifications = pgTable(
  "workspace_notifications",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    recipientId: text("recipient_id").notNull(),
    source: text("source").notNull(),
    kind: text("kind").notNull(),
    dedupKey: text("dedup_key").notNull(),
    title: text("title").notNull(),
    summary: text("summary"),
    recordModule: text("record_module").notNull(),
    recordType: text("record_type").notNull(),
    recordId: text("record_id").notNull(),
    /** Who caused it, for audit. Not shown as content. */
    actor: jsonb("actor").$type<Actor>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, precision: 6 })
      .notNull()
      .defaultNow(),
    acknowledgedAt: timestamp("acknowledged_at", { withTimezone: true }),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    uniqueIndex("workspace_notifications_dedup_idx").on(
      t.organizationId,
      t.recipientId,
      t.source,
      t.dedupKey,
    ),
    index("workspace_notifications_inbox_idx").on(
      t.organizationId,
      t.recipientId,
      t.createdAt,
      t.id,
    ),
    index("workspace_notifications_unread_idx")
      .on(t.organizationId, t.recipientId, t.createdAt, t.id)
      .where(sql`acknowledged_at is null`),
    index("workspace_notifications_record_idx").on(
      t.organizationId,
      t.source,
      t.recordModule,
      t.recordType,
      t.recordId,
    ),
  ],
);

/** A member's personal quiet setting (ADR 0054). */
export const notificationPreferences = pgTable(
  "workspace_notification_preferences",
  {
    organizationId: text("organization_id").notNull(),
    userId: text("user_id").notNull(),
    mutedSources: jsonb("muted_sources").$type<string[]>().notNull(),
    version: integer("version").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.organizationId, t.userId] })],
);
