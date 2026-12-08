import {
  index,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

/**
 * Generic external record links attaching external objects (e-signature envelopes,
 * bookings, campaigns, issues, etc.) to any OwnEverything RecordReference (ADR 0070).
 */
export const workspaceExternalLinks = pgTable(
  "workspace_external_links",
  {
    organizationId: text("organization_id").notNull(),
    id: text("id").notNull(),
    module: text("module").notNull(),
    recordType: text("record_type").notNull(),
    recordId: text("record_id").notNull(),
    externalAppId: text("external_app_id").notNull(),
    externalAppSlug: text("external_app_slug"),
    externalType: text("external_type").notNull(),
    externalId: text("external_id").notNull(),
    title: text("title").notNull(),
    status: text("status"),
    badgeTone: text("badge_tone", {
      enum: ["neutral", "info", "success", "warning", "danger"],
    })
      .notNull()
      .default("neutral"),
    deepLinkUrl: text("deep_link_url"),
    metadata: jsonb("metadata")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    uniqueIndex("workspace_external_links_unique_idx").on(
      t.organizationId,
      t.externalAppId,
      t.externalType,
      t.externalId,
      t.module,
      t.recordType,
      t.recordId,
    ),
    index("workspace_external_links_record_idx").on(
      t.organizationId,
      t.module,
      t.recordType,
      t.recordId,
    ),
  ],
);
