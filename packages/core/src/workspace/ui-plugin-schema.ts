import {
  boolean,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import type {
  CustomModuleIcon,
  UiPluginCapabilities,
  UiPluginRevisionEventKind,
  UiPluginRevisionStatus,
} from "@owneverything/contracts";

/**
 * Zero-Deploy Runtime UI Plugins (ADR 0107): mutable plugin shell mounted at
 * `/ui/$slug`. Activation points at an approved immutable revision in
 * `workspace_ui_plugin_revisions`.
 */
export const workspaceUiPlugins = pgTable(
  "workspace_ui_plugins",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id").notNull(),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    icon: text("icon").$type<CustomModuleIcon>().notNull().default("chart"),
    enabled: boolean("enabled").notNull().default(false),
    activeRevisionId: text("active_revision_id"),
    version: integer("version").notNull().default(1),
    createdBy: text("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    uniqueIndex("workspace_ui_plugins_org_slug_idx").on(
      t.organizationId,
      t.slug,
    ),
    uniqueIndex("workspace_ui_plugins_org_id_idx").on(t.organizationId, t.id),
    index("workspace_ui_plugins_org_enabled_idx").on(
      t.organizationId,
      t.enabled,
    ),
  ],
);

/**
 * Immutable revisions of a Runtime UI Plugin (ADR 0107).
 * Content (`cssBody`, `jsBody`, `capabilitiesJson`, `sdkVersion`) is frozen on
 * insert and integrity-bound by `contentSha256`.
 */
export const workspaceUiPluginRevisions = pgTable(
  "workspace_ui_plugin_revisions",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id").notNull(),
    pluginId: text("plugin_id").notNull(),
    revisionNumber: integer("revision_number").notNull(),
    status: text("status")
      .$type<UiPluginRevisionStatus>()
      .notNull()
      .default("draft"),
    sdkVersion: integer("sdk_version").notNull().default(1),
    summary: text("summary").notNull().default(""),
    proposedName: text("proposed_name"),
    proposedDescription: text("proposed_description"),
    proposedIcon: text("proposed_icon").$type<CustomModuleIcon>(),
    capabilitiesJson: jsonb("capabilities_json")
      .$type<UiPluginCapabilities>()
      .notNull()
      .default({ actions: [] }),
    cssBody: text("css_body").notNull().default(""),
    jsBody: text("js_body").notNull(),
    contentSha256: text("content_sha256").notNull(),
    byteSize: integer("byte_size").notNull(),
    authoredByActorKind: text("authored_by_actor_kind")
      .$type<"user" | "agent">()
      .notNull(),
    authoredByActorId: text("authored_by_actor_id").notNull(),
    approvedByUserId: text("approved_by_user_id"),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    foreignKey({
      name: "workspace_ui_plugin_revisions_org_plugin_fk",
      columns: [t.organizationId, t.pluginId],
      foreignColumns: [workspaceUiPlugins.organizationId, workspaceUiPlugins.id],
    }).onDelete("cascade"),
    uniqueIndex("workspace_ui_plugin_revisions_plugin_rev_idx").on(
      t.pluginId,
      t.revisionNumber,
    ),
    uniqueIndex("workspace_ui_plugin_revisions_org_plugin_id_idx").on(
      t.organizationId,
      t.pluginId,
      t.id,
    ),
    index("workspace_ui_plugin_revisions_org_status_idx").on(
      t.organizationId,
      t.status,
    ),
  ],
);

/**
 * Retained approval and lifecycle audit ledger (ADR 0107).
 * Deliberately carries NO cascade FK on `pluginId` so publication and approval
 * evidence survives plugin deletion.
 */
export const workspaceUiPluginRevisionEvents = pgTable(
  "workspace_ui_plugin_revision_events",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id").notNull(),
    pluginId: text("plugin_id").notNull(),
    pluginSlug: text("plugin_slug").notNull(),
    revisionId: text("revision_id"),
    revisionNumber: integer("revision_number"),
    eventKind: text("event_kind").$type<UiPluginRevisionEventKind>().notNull(),
    contentSha256: text("content_sha256"),
    capabilitiesSnapshotJson: jsonb("capabilities_snapshot_json").$type<
      UiPluginCapabilities | null
    >(),
    actorUserId: text("actor_user_id"),
    actorKind: text("actor_kind").notNull(),
    note: text("note"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("workspace_ui_plugin_rev_events_org_plugin_idx").on(
      t.organizationId,
      t.pluginId,
      t.createdAt,
    ),
  ],
);
