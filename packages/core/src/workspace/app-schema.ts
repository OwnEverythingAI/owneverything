import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from "drizzle-orm/pg-core";

/**
 * Runtime App Catalog state per organization (M1.1).
 * Non-secret configuration lives in `config_json`; secret fields are sealed
 * with AES-256-GCM in `encrypted_secrets` and only their key names appear in `secret_keys`.
 */
export const workspaceApps = pgTable(
  "workspace_apps",
  {
    organizationId: text("organization_id").notNull(),
    appId: text("app_id").notNull(),
    enabled: boolean("enabled").notNull(),
    configJson: jsonb("config_json")
      .$type<Record<string, string | boolean>>()
      .notNull()
      .default({}),
    encryptedSecrets: text("encrypted_secrets"),
    secretKeys: jsonb("secret_keys").$type<string[]>().notNull().default([]),
    version: integer("version").notNull().default(1),
    configuredAt: timestamp("configured_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.appId] }),
    index("workspace_apps_org_enabled_idx").on(t.organizationId, t.enabled),
  ],
);
