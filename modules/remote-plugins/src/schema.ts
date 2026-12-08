import { sql } from "drizzle-orm";
import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import type {
  ExternalToolApprovalMode,
  WorkspaceAppConfigValue,
} from "@owneverything/contracts";

export interface PinnedMcpToolEntry {
  hash: string;
  approved: boolean;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

/** One reviewed manifest per name. Removal is soft so runs keep their plugin. */
export const plugins = pgTable(
  "remote_plugins",
  {
    organizationId: text("organization_id").notNull(),
    id: text("id").notNull(),
    name: text("name").notNull(),
    agentId: text("agent_id").notNull(),
    manifest: jsonb("manifest").notNull(),
    state: text("state", { enum: ["disabled", "enabled"] }).notNull(),
    registeredBy: text("registered_by").notNull(),
    responsibleUserId: text("responsible_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    removedAt: timestamp("removed_at", { withTimezone: true }),
    version: integer("version").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    uniqueIndex("remote_plugins_name_idx")
      .on(t.organizationId, t.name)
      .where(sql`removed_at is null`),
  ],
);

/** A run keeps the manifest it was created with; later replacements never apply to it. */
export const runs = pgTable(
  "remote_plugin_runs",
  {
    organizationId: text("organization_id").notNull(),
    id: text("id").notNull(),
    pluginId: text("plugin_id").notNull(),
    pluginName: text("plugin_name").notNull(),
    pluginVersion: integer("plugin_version").notNull(),
    manifest: jsonb("manifest").notNull(),
    command: text("command").notNull(),
    input: jsonb("input").notNull(),
    status: text("status", {
      enum: [
        "queued",
        "leased",
        "running",
        "completed",
        "failed",
        "cancelled",
        "uncertain",
      ],
    }).notNull(),
    attempts: integer("attempts").notNull().default(0),
    leaseToken: text("lease_token"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    adapter: text("adapter"),
    handle: jsonb("handle"),
    result: jsonb("result"),
    error: jsonb("error"),
    usage: jsonb("usage"),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    version: integer("version").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    index("remote_plugin_runs_status_idx").on(
      t.organizationId,
      t.status,
      t.createdAt,
    ),
    index("remote_plugin_runs_plugin_idx").on(
      t.organizationId,
      t.pluginId,
      t.createdAt,
    ),
  ],
);

/** Installed app.json external apps (v0.5 F22). */
export const externalApps = pgTable(
  "remote_external_apps",
  {
    organizationId: text("organization_id").notNull(),
    id: text("id").notNull(),
    slug: text("slug").notNull(),
    agentId: text("agent_id").notNull(),
    manifestUrl: text("manifest_url"),
    manifest: jsonb("manifest").notNull(),
    state: text("state", { enum: ["disabled", "enabled"] }).notNull(),
    configJson: jsonb("config_json")
      .$type<Record<string, WorkspaceAppConfigValue>>()
      .notNull()
      .default({}),
    encryptedSecrets: text("encrypted_secrets"),
    secretKeys: jsonb("secret_keys").$type<string[]>().notNull().default([]),
    hasWebhookSecret: boolean("has_webhook_secret").notNull().default(false),
    webhookSecretVersion: integer("webhook_secret_version").notNull().default(0),
    secretsVersion: integer("secrets_version").notNull().default(1),
    registeredBy: text("registered_by").notNull(),
    responsibleUserId: text("responsible_user_id"),
    lastHealthStatus: text("last_health_status", {
      enum: ["unknown", "healthy", "unhealthy"],
    })
      .notNull()
      .default("unknown"),
    lastHealthAt: timestamp("last_health_at", { withTimezone: true }),
    lastHealthError: text("last_health_error"),
    baseUrlOverride: text("base_url_override"),
    trustTier: text("trust_tier", {
      enum: ["curated", "community", "custom"],
    })
      .notNull()
      .default("custom"),
    inboundHookTokenHash: text("inbound_hook_token_hash"),
    enabledWebhookEvents: jsonb("enabled_webhook_events")
      .$type<string[]>()
      .notNull()
      .default([]),
    confirmedVerifiedReads: jsonb("confirmed_verified_reads")
      .$type<string[]>()
      .notNull()
      .default([]),
    pinnedMcpTools: jsonb("pinned_mcp_tools")
      .$type<Record<string, PinnedMcpToolEntry>>()
      .notNull()
      .default({}),
    toolApprovalOverrides: jsonb("tool_approval_overrides")
      .$type<Record<string, ExternalToolApprovalMode>>()
      .notNull()
      .default({}),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    removedAt: timestamp("removed_at", { withTimezone: true }),
    version: integer("version").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    uniqueIndex("remote_external_apps_slug_idx")
      .on(t.organizationId, t.slug)
      .where(sql`removed_at is null`),
    uniqueIndex("remote_external_apps_hook_token_idx")
      .on(t.inboundHookTokenHash)
      .where(sql`inbound_hook_token_hash is not null and removed_at is null`),
  ],
);

/** Outbound event webhook deliveries for installed external apps (v0.5 F22). */
export const externalAppDeliveries = pgTable(
  "remote_external_app_deliveries",
  {
    organizationId: text("organization_id").notNull(),
    id: text("id").notNull(),
    appId: text("app_id").notNull(),
    eventId: text("event_id").notNull(),
    eventType: text("event_type").notNull(),
    aggregateId: text("aggregate_id").notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
    actor: jsonb("actor").notNull(),
    payload: jsonb("payload"),
    status: text("status", {
      enum: [
        "queued",
        "delivering",
        "delivered",
        "failed",
        "dead_lettered",
        "cancelled",
      ],
    }).notNull(),
    attempts: integer("attempts").notNull().default(0),
    leaseToken: text("lease_token"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    httpStatus: integer("http_status"),
    lastError: text("last_error"),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    uniqueIndex("remote_external_app_deliveries_event_idx").on(
      t.organizationId,
      t.appId,
      t.eventId,
    ),
    index("remote_external_app_deliveries_queue_idx").on(
      t.organizationId,
      t.status,
      t.nextAttemptAt,
      t.createdAt,
    ),
  ],
);

/** Outbox queue for external tool write executions (ADR 0070 + ADR 0072). */
export const externalToolExecutions = pgTable(
  "remote_external_tool_executions",
  {
    organizationId: text("organization_id").notNull(),
    id: text("id").notNull(),
    appId: text("app_id").notNull(),
    appSlug: text("app_slug").notNull(),
    toolName: text("tool_name").notNull(),
    source: text("source", { enum: ["http", "mcp"] }).notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    approvalId: text("approval_id"),
    actor: jsonb("actor").notNull(),
    input: jsonb("input").$type<Record<string, unknown>>().notNull(),
    status: text("status", {
      enum: ["queued", "running", "succeeded", "failed", "uncertain"],
    }).notNull(),
    attempts: integer("attempts").notNull().default(0),
    leaseToken: text("lease_token"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    result: jsonb("result"),
    error: text("error"),
    externalLinkId: text("external_link_id"),
    startedAt: timestamp("started_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    uniqueIndex("remote_external_tool_executions_idempotency_idx").on(
      t.organizationId,
      t.idempotencyKey,
    ),
    index("remote_external_tool_executions_queue_idx").on(
      t.organizationId,
      t.status,
      t.createdAt,
    ),
  ],
);

/** Deduplication and audit log for generic inbound webhooks (ADR 0070 + ADR 0072). */
export const inboundWebhookDeliveries = pgTable(
  "remote_inbound_webhook_deliveries",
  {
    organizationId: text("organization_id").notNull(),
    id: text("id").notNull(),
    appId: text("app_id").notNull(),
    webhookId: text("webhook_id"),
    deliveryKey: text("delivery_key").notNull(),
    eventType: text("event_type").notNull(),
    status: text("status", {
      enum: ["accepted", "ignored", "suppressed"],
    }).notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    uniqueIndex("remote_inbound_webhook_deliveries_dedupe_idx").on(
      t.organizationId,
      t.appId,
      t.deliveryKey,
    ),
  ],
);
