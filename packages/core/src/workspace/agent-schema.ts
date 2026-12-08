import {
  DEFAULT_AGENT_AUTONOMY_POLICY,
  type AgentAutonomyPolicy,
} from "@owneverything/contracts";
import { sql } from "drizzle-orm";
import {
  boolean,
  foreignKey,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

/**
 * Managed identities are separate from human accounts and workspace memberships.
 * `kind` is `module` for identities a module manages (for example remote
 * plugins) and `registered` for workspace-registered identities (ADR 0058),
 * which carry a name, a version and an explicit brief grant.
 */
export const managedAgents = pgTable(
  "managed_agents",
  {
    organizationId: text("organization_id").notNull(),
    agentId: text("agent_id").notNull(),
    ownerUserId: text("owner_user_id").notNull(),
    enabled: boolean("enabled").notNull(),
    kind: text("kind", { enum: ["module", "registered"] })
      .notNull()
      .default("module"),
    name: text("name"),
    description: text("description"),
    version: integer("version").notNull().default(1),
    briefs: boolean("briefs").notNull().default(false),
    autonomyPolicy: jsonb("autonomy_policy")
      .$type<AgentAutonomyPolicy>()
      .notNull()
      .default(DEFAULT_AGENT_AUTONOMY_POLICY),
    createdBy: text("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.organizationId, t.agentId] })],
);

export const managedAgentGrants = pgTable(
  "managed_agent_grants",
  {
    organizationId: text("organization_id").notNull(),
    agentId: text("agent_id").notNull(),
    resourceKind: text("resource_kind", {
      enum: ["document-space", "channel", "project"],
    }).notNull(),
    resourceId: text("resource_id").notNull(),
    /**
     * `write` is the module grant of ADR 0022 (read and change). Registered
     * identities (ADR 0058) hold `read`, `propose` (projects) or `write`
     * (channel posting) only.
     */
    access: text("access", { enum: ["read", "propose", "write"] })
      .notNull()
      .default("write"),
  },
  (t) => [
    primaryKey({
      columns: [t.organizationId, t.agentId, t.resourceKind, t.resourceId],
    }),
    foreignKey({
      columns: [t.organizationId, t.agentId],
      foreignColumns: [managedAgents.organizationId, managedAgents.agentId],
    }).onDelete("cascade"),
  ],
);

/**
 * Remote agent credentials (ADR 0039). Only the SHA-256 hash of the secret is
 * stored, and revocation erases it. One unrevoked credential per identity.
 */
export const agentCredentials = pgTable(
  "agent_credentials",
  {
    organizationId: text("organization_id").notNull(),
    agentId: text("agent_id").notNull(),
    version: integer("version").notNull(),
    secretHash: text("secret_hash").unique(),
    permissions: jsonb("permissions").$type<string[]>().notNull(),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedBy: text("revoked_by"),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.agentId, t.version] }),
    uniqueIndex("agent_credentials_active_idx")
      .on(t.organizationId, t.agentId)
      .where(sql`revoked_at is null`),
    foreignKey({
      columns: [t.organizationId, t.agentId],
      foreignColumns: [managedAgents.organizationId, managedAgents.agentId],
    }).onDelete("cascade"),
  ],
);

/**
 * Per-run gateway credentials (ADR 0044): the `run` scope of ADR 0039's
 * credential model. Bound to one run of one managed identity, with an explicit
 * action allowlist and an expiry equal to the run's lease. Only the hash is
 * stored; revocation erases it. A new attempt of the same run replaces the row.
 */
export const runCredentials = pgTable(
  "run_credentials",
  {
    organizationId: text("organization_id").notNull(),
    runId: text("run_id").notNull(),
    agentId: text("agent_id").notNull(),
    attempt: integer("attempt").notNull(),
    secretHash: text("secret_hash").unique(),
    permissions: jsonb("permissions").$type<string[]>().notNull(),
    actions: jsonb("actions").$type<string[]>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.runId] }),
    foreignKey({
      columns: [t.organizationId, t.agentId],
      foreignColumns: [managedAgents.organizationId, managedAgents.agentId],
    }).onDelete("cascade"),
  ],
);
