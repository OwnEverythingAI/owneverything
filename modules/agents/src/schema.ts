import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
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
import type { AgentTriggerRule, CliRunnerPreset } from "@owneverything/contracts";

/** Ciphertexts never leave the server; only the management projection is public. */
export const connections = pgTable(
  "agents_connections",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    name: text("name").notNull(),
    provider: text("provider", {
      enum: ["anthropic", "openai", "google", "openai_compatible", "ollama"],
    }).notNull(),
    baseUrl: text("base_url"),
    models: jsonb("models")
      .$type<
        {
          id: string;
          inputMicroUsdPerMillion: number;
          outputMicroUsdPerMillion: number;
        }[]
      >()
      .notNull(),
    encryptedKey: text("encrypted_key"),
    version: integer("version").notNull().default(1),
    status: text("status", {
      enum: [
        "unchecked",
        "queued",
        "checking",
        "validated",
        "invalid",
        "revoked",
      ],
    }).notNull(),
    checkedAt: text("checked_at"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    leaseToken: uuid("lease_token"),
    leaseExpiresAt: text("lease_expires_at"),
  },
  (t) => [primaryKey({ columns: [t.organizationId, t.id] })],
);

export const budgets = pgTable("agents_budgets", {
  organizationId: text("organization_id").primaryKey(),
  monthlyMicroUsd: bigint("monthly_micro_usd", { mode: "number" }).notNull(),
  maxConcurrent: integer("max_concurrent").notNull(),
  version: integer("version").notNull().default(1),
});

export const attempts = pgTable(
  "agents_attempts",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    runId: uuid("run_id").notNull(),
    projectId: uuid("project_id"),
    agentId: text("agent_id"),
    runnerKind: text("runner_kind", { enum: ["builtin", "webhook", "cli"] }),
    provider: text("provider", {
      enum: ["anthropic", "openai", "google", "openai_compatible", "ollama"],
    }).notNull(),
    connectionId: uuid("connection_id").notNull(),
    connectionVersion: integer("connection_version").notNull(),
    model: text("model").notNull(),
    inputRate: integer("input_rate").notNull(),
    outputRate: integer("output_rate").notNull(),
    status: text("status", {
      enum: ["reserved", "settled", "uncertain", "reconciled"],
    }).notNull(),
    version: integer("version").notNull().default(1),
    reservedMicroUsd: bigint("reserved_micro_usd", {
      mode: "number",
    }).notNull(),
    costMicroUsd: bigint("cost_micro_usd", { mode: "number" }),
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    outcome: text("outcome"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    leaseToken: uuid("lease_token").notNull(),
    leaseExpiresAt: text("lease_expires_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    foreignKey({
      columns: [t.organizationId, t.connectionId],
      foreignColumns: [connections.organizationId, connections.id],
    }),
    index("agents_attempts_budget").on(t.organizationId, t.createdAt),
    index("agents_attempts_agent_budget").on(
      t.organizationId,
      t.agentId,
      t.createdAt,
    ),
  ],
);

export const workerHealth = pgTable("agents_worker_health", {
  organizationId: text("organization_id").primaryKey(),
  workerId: text("worker_id").notNull(),
  lastSeenAt: text("last_seen_at").notNull(),
});

export const profiles = pgTable(
  "agents_profiles",
  {
    organizationId: text("organization_id").notNull(),
    agentId: text("agent_id").notNull(),
    runnerKind: text("runner_kind", {
      enum: ["builtin", "webhook", "cli"],
    })
      .notNull()
      .default("builtin"),
    executionTarget: text("execution_target", {
      enum: ["cloud", "paired_desktop"],
    })
      .notNull()
      .default("cloud"),
    roleTemplateId: text("role_template_id"),
    connectionId: uuid("connection_id"),
    model: text("model"),
    systemInstructions: text("system_instructions").notNull().default(""),
    triggersJson: jsonb("triggers_json")
      .$type<AgentTriggerRule[]>()
      .notNull()
      .default([]),
    memoryScopesJson: jsonb("memory_scopes_json")
      .$type<string[]>()
      .notNull()
      .default(["workspace"]),
    allowedActionsJson: jsonb("allowed_actions_json").$type<string[] | null>(),
    permissionsJson: jsonb("permissions_json")
      .$type<string[]>()
      .notNull()
      .default([]),
    allowWebFetch: boolean("allow_web_fetch").notNull().default(false),
    webhookConfigJson: jsonb("webhook_config_json").$type<{
      url: string;
      timeoutMs: number;
    } | null>(),
    encryptedWebhookSecret: text("encrypted_webhook_secret"),
    cliConfigJson: jsonb("cli_config_json").$type<{
      preset: CliRunnerPreset;
      workingDir?: string | null;
      timeoutMs: number;
    } | null>(),
    monthlyMicroUsdCap: bigint("monthly_micro_usd_cap", { mode: "number" }),
    maxConcurrentRuns: integer("max_concurrent_runs").notNull().default(2),
    maxRunsPerHour: integer("max_runs_per_hour").notNull().default(30),
    maxActionsPerRun: integer("max_actions_per_run").notNull().default(25),
    maxActionsPerHour: integer("max_actions_per_hour").notNull().default(200),
    pausedAt: text("paused_at"),
    pausedReason: text("paused_reason"),
    lastHeartbeatAt: text("last_heartbeat_at"),
    nextHeartbeatAt: text("next_heartbeat_at"),
    version: integer("version").notNull().default(1),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.agentId] }),
    index("agents_profiles_heartbeat").on(t.organizationId, t.nextHeartbeatAt),
  ],
);

export const runs = pgTable(
  "agents_runs",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    agentId: text("agent_id").notNull(),
    runnerKind: text("runner_kind", {
      enum: ["builtin", "webhook", "cli"],
    }).notNull(),
    executionTarget: text("execution_target", {
      enum: ["cloud", "paired_desktop"],
    })
      .notNull()
      .default("cloud"),
    triggerKind: text("trigger_kind", {
      enum: ["event", "heartbeat", "mention", "manual"],
    }).notNull(),
    triggerRef: text("trigger_ref"),
    triggerEventId: text("trigger_event_id"),
    scheduleId: uuid("schedule_id"),
    scheduleRunId: uuid("schedule_run_id"),
    scheduleDefinitionHash: text("schedule_definition_hash"),
    scheduleTriggerKind: text("schedule_trigger_kind", {
      enum: ["cron", "manual", "resumed"],
    }),
    status: text("status", {
      enum: [
        "queued",
        "running",
        "completed",
        "failed",
        "cancelled",
        "uncertain",
        "paused",
      ],
    }).notNull(),
    attempt: integer("attempt").notNull().default(1),
    redraftAttempt: integer("redraft_attempt").notNull().default(0),
    redraftedFromApprovalId: uuid("redrafted_from_approval_id"),
    promptContext: text("prompt_context").notNull().default(""),
    summary: text("summary"),
    errorMessage: text("error_message"),
    pendingApprovalIdsJson: jsonb("pending_approval_ids_json")
      .$type<string[]>()
      .notNull()
      .default([]),
    actionCount: integer("action_count").notNull().default(0),
    maxActions: integer("max_actions").notNull().default(25),
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    costMicroUsd: bigint("cost_micro_usd", { mode: "number" }),
    usageSelfReported: boolean("usage_self_reported").notNull().default(false),
    leaseToken: uuid("lease_token"),
    leaseExpiresAt: text("lease_expires_at"),
    startedAt: text("started_at"),
    finishedAt: text("finished_at"),
    createdBy: text("created_by").notNull(),
    version: integer("version").notNull().default(1),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    index("agents_runs_agent_created").on(
      t.organizationId,
      t.agentId,
      t.createdAt,
    ),
    index("agents_runs_status_created").on(
      t.organizationId,
      t.status,
      t.createdAt,
    ),
    index("agents_runs_status_target_created").on(
      t.organizationId,
      t.status,
      t.executionTarget,
      t.createdAt,
    ),
    uniqueIndex("agents_runs_trigger_event_idx")
      .on(t.organizationId, t.agentId, t.triggerEventId)
      .where(sql`${t.triggerEventId} is not null`),
    uniqueIndex("agents_runs_redraft_approval_idx")
      .on(t.organizationId, t.redraftedFromApprovalId)
      .where(sql`${t.redraftedFromApprovalId} is not null`),
  ],
);

export const actionWindows = pgTable(
  "agents_action_windows",
  {
    organizationId: text("organization_id").notNull(),
    agentId: text("agent_id").notNull(),
    windowBucket: text("window_bucket").notNull(),
    actionCount: integer("action_count").notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.agentId, t.windowBucket] }),
  ],
);
