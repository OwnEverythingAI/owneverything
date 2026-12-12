import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import type {
  CustomModuleAgentAction,
  CustomModuleAutomationTemplate,
  CustomModuleField,
  CustomModuleIcon,
  CustomModuleLayout,
  CustomModulePlaybook,
  CustomRecordData,
} from "@owneverything/contracts";

/**
 * Declarative Custom Modules (ADR 0081): workspace-scoped mini-apps stored as
 * validated specs in Postgres without requiring a host rebuild.
 */
export const workspaceCustomModules = pgTable(
  "workspace_custom_modules",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id").notNull(),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    singularName: text("singular_name").notNull().default("Item"),
    keyPrefix: text("key_prefix").notNull().default("MOD"),
    description: text("description").notNull().default(""),
    icon: text("icon").$type<CustomModuleIcon>().notNull().default("lightbulb"),
    enabled: boolean("enabled").notNull().default(true),
    defaultLayout: text("default_layout")
      .$type<CustomModuleLayout>()
      .notNull()
      .default("cards"),
    statusField: text("status_field"),
    fieldsJson: jsonb("fields_json")
      .$type<CustomModuleField[]>()
      .notNull()
      .default([]),
    agentActionsJson: jsonb("agent_actions_json")
      .$type<CustomModuleAgentAction[]>()
      .notNull()
      .default([]),
    playbookJson: jsonb("playbook_json").$type<CustomModulePlaybook | null>(),
    automationTemplateJson: jsonb("automation_template_json").$type<
      CustomModuleAutomationTemplate | null
    >(),
    nextSequence: integer("next_sequence").notNull().default(1),
    version: integer("version").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    uniqueIndex("workspace_custom_modules_org_slug_idx").on(
      t.organizationId,
      t.slug,
    ),
    index("workspace_custom_modules_org_enabled_idx").on(
      t.organizationId,
      t.enabled,
    ),
  ],
);

/** Records owned by a declarative custom module (ADR 0081). */
export const workspaceCustomRecords = pgTable(
  "workspace_custom_records",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id").notNull(),
    moduleId: text("module_id")
      .notNull()
      .references(() => workspaceCustomModules.id, { onDelete: "cascade" }),
    moduleSlug: text("module_slug").notNull(),
    recordKey: text("record_key").notNull(),
    title: text("title").notNull(),
    description: text("description").notNull().default(""),
    status: text("status"),
    dataJson: jsonb("data_json").$type<CustomRecordData>().notNull().default({}),
    tagsJson: jsonb("tags_json").$type<string[]>().notNull().default([]),
    sourceLabel: text("source_label"),
    sourceUrl: text("source_url"),
    createdBy: text("created_by"),
    version: integer("version").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    uniqueIndex("workspace_custom_records_org_module_key_idx").on(
      t.organizationId,
      t.moduleId,
      t.recordKey,
    ),
    index("workspace_custom_records_org_slug_status_idx").on(
      t.organizationId,
      t.moduleSlug,
      t.status,
    ),
    index("workspace_custom_records_org_slug_updated_idx").on(
      t.organizationId,
      t.moduleSlug,
      t.updatedAt,
    ),
  ],
);
