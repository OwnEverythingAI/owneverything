import type {
  ScheduledJobExecutionTarget,
  ScheduledJobMode,
  ScheduledJobScheduleKind,
  ScheduledJobThreadMode,
  ScheduledRunStatus,
  ScheduledRunTriggerKind,
  ScheduledScriptConfig,
} from "@owneverything/contracts";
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
  uuid,
} from "drizzle-orm/pg-core";

/** One row per automation, revision and event. Retries update the same row. */
export const runs = pgTable(
  "automation_runs",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    automationId: uuid("automation_id").notNull(),
    revisionId: uuid("revision_id").notNull(),
    eventId: text("event_id").notNull(),
    eventType: text("event_type").notNull(),
    action: text("action").notNull(),
    responsibleMemberId: text("responsible_member_id").notNull(),
    outcome: text("outcome").$type<"succeeded" | "failed">().notNull(),
    error: text("error"),
    attempts: integer("attempts").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    uniqueIndex("automation_runs_event_idx").on(
      t.organizationId,
      t.automationId,
      t.revisionId,
      t.eventId,
    ),
    index("automation_runs_recent_idx").on(t.organizationId, t.updatedAt),
  ],
);

/** Cron and one-shot scheduled jobs running in `agent` or `script` mode. */
export const scheduledJobs = pgTable(
  "automations_scheduled_jobs",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    name: text("name").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    pausedAt: text("paused_at"),
    pausedReason: text("paused_reason"),
    scheduleKind: text("schedule_kind")
      .$type<ScheduledJobScheduleKind>()
      .notNull(),
    cronExpression: text("cron_expression"),
    timeZone: text("time_zone").notNull().default("UTC"),
    runAt: text("run_at"),
    mode: text("mode").$type<ScheduledJobMode>().notNull(),
    executionTarget: text("execution_target")
      .$type<ScheduledJobExecutionTarget>()
      .notNull()
      .default("cloud"),
    ownerUserId: text("owner_user_id"),
    agentId: text("agent_id"),
    threadMode: text("thread_mode")
      .$type<ScheduledJobThreadMode>()
      .notNull()
      .default("fresh"),
    threadKey: text("thread_key"),
    prompt: text("prompt").notNull().default(""),
    scriptConfigJson: jsonb("script_config_json").$type<ScheduledScriptConfig | null>(),
    nextRunAt: text("next_run_at"),
    lastRunAt: text("last_run_at"),
    lastOutcome: text("last_outcome"),
    responsibleMemberId: text("responsible_member_id").notNull(),
    version: integer("version").notNull().default(1),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    index("automations_scheduled_jobs_wake_idx").on(
      t.organizationId,
      t.enabled,
      t.nextRunAt,
    ),
  ],
);

/** Execution history and paired-runner leases for scheduled jobs. */
export const scheduledRuns = pgTable(
  "automations_scheduled_runs",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    scheduleId: uuid("schedule_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    triggerKind: text("trigger_kind")
      .$type<ScheduledRunTriggerKind>()
      .notNull(),
    scheduledFor: text("scheduled_for").notNull(),
    mode: text("mode").$type<ScheduledJobMode>().notNull(),
    executionTarget: text("execution_target")
      .$type<ScheduledJobExecutionTarget>()
      .notNull(),
    status: text("status").$type<ScheduledRunStatus>().notNull(),
    agentRunId: uuid("agent_run_id"),
    approvalId: uuid("approval_id"),
    exitCode: integer("exit_code"),
    stdoutSummary: text("stdout_summary"),
    error: text("error"),
    leaseToken: uuid("lease_token"),
    leaseExpiresAt: text("lease_expires_at"),
    startedAt: text("started_at"),
    finishedAt: text("finished_at"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    uniqueIndex("automations_scheduled_runs_idem_idx").on(
      t.organizationId,
      t.scheduleId,
      t.idempotencyKey,
    ),
    index("automations_scheduled_runs_schedule_idx").on(
      t.organizationId,
      t.scheduleId,
      t.createdAt,
    ),
    index("automations_scheduled_runs_lease_idx").on(
      t.organizationId,
      t.status,
      t.leaseExpiresAt,
    ),
  ],
);
