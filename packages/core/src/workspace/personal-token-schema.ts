import {
  index,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from "drizzle-orm/pg-core";

/**
 * Self-serve Personal AI Connection credentials (ADR 0062). Only the
 * SHA-256 hash of the `oe_user_` secret is stored, and revocation erases it.
 */
export const personalMcpTokens = pgTable(
  "personal_mcp_tokens",
  {
    organizationId: text("organization_id").notNull(),
    id: text("id").notNull(),
    userId: text("user_id").notNull(),
    name: text("name").notNull(),
    authMethod: text("auth_method", { enum: ["token", "oauth"] })
      .notNull()
      .default("token"),
    clientId: text("client_id"),
    secretHash: text("secret_hash").unique(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedBy: text("revoked_by"),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    index("personal_mcp_tokens_user_idx").on(
      t.organizationId,
      t.userId,
      t.createdAt,
    ),
  ],
);

/** Dynamic client registrations for MCP OAuth 2.1 (RFC 7591, ADR 0062). */
export const mcpOauthClients = pgTable(
  "mcp_oauth_clients",
  {
    organizationId: text("organization_id").notNull(),
    clientId: text("client_id").notNull(),
    clientName: text("client_name").notNull(),
    redirectUris: jsonb("redirect_uris").$type<string[]>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.organizationId, t.clientId] })],
);

/** Short-lived, single-use authorization codes for MCP OAuth 2.1 PKCE (ADR 0062). */
export const mcpOauthCodes = pgTable(
  "mcp_oauth_codes",
  {
    organizationId: text("organization_id").notNull(),
    codeHash: text("code_hash").primaryKey(),
    clientId: text("client_id").notNull(),
    clientName: text("client_name").notNull(),
    userId: text("user_id").notNull(),
    redirectUri: text("redirect_uri").notNull(),
    codeChallenge: text("code_challenge").notNull(),
    resource: text("resource"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
  },
  (t) => [index("mcp_oauth_codes_expires_idx").on(t.organizationId, t.expiresAt)],
);
