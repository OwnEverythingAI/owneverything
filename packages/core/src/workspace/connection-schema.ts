import {
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
} from "drizzle-orm/pg-core";

/**
 * Shared credential and connection vault per workspace (`@owneverything/core`).
 * Non-secret metadata lives in `metadata_json`; secrets are sealed with
 * AES-256-GCM in `encrypted_secrets` (bound via AAD to `[organizationId, id, secretVersion]`)
 * and only their key names appear in `secret_keys`.
 */
export const workspaceConnections = pgTable(
  "workspace_connections",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id").notNull(),
    domain: text("domain").notNull(),
    provider: text("provider").notNull(),
    label: text("label").notNull(),
    kind: text("kind", {
      enum: ["oauth2", "api_key", "webhook_secret", "basic", "mcp", "custom"],
    }).notNull(),
    scope: text("scope", { enum: ["workspace", "member"] })
      .notNull()
      .default("workspace"),
    ownerUserId: text("owner_user_id"),
    externalAccountId: text("external_account_id"),
    externalAccountLabel: text("external_account_label"),
    broker: text("broker").notNull().default("direct"),
    brokerConnectionId: text("broker_connection_id"),
    scopes: jsonb("scopes").$type<string[]>().notNull().default([]),
    status: text("status", {
      enum: ["pending", "active", "expired", "revoked", "error"],
    })
      .notNull()
      .default("active"),
    encryptedSecrets: text("encrypted_secrets"),
    secretKeys: jsonb("secret_keys").$type<string[]>().notNull().default([]),
    secretVersion: integer("secret_version").notNull().default(1),
    metadataJson: jsonb("metadata_json")
      .$type<Record<string, string | boolean | number | null>>()
      .notNull()
      .default({}),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    lastRefreshedAt: timestamp("last_refreshed_at", { withTimezone: true }),
    lastError: text("last_error"),
    refreshLockedUntil: timestamp("refresh_locked_until", {
      withTimezone: true,
    }),
    refreshLockOwner: text("refresh_lock_owner"),
    version: integer("version").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("workspace_connections_org_domain_idx").on(
      t.organizationId,
      t.domain,
    ),
    index("workspace_connections_org_provider_idx").on(
      t.organizationId,
      t.provider,
    ),
    index("workspace_connections_org_owner_idx").on(
      t.organizationId,
      t.ownerUserId,
    ),
  ],
);
