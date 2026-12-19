import { createHash, randomUUID } from "node:crypto";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import {
  ClaimPairedScheduledRuns,
  ClaimPairedScheduledRunsResult,
  CreateScheduledJob,
  DeleteScheduledJob,
  DeletedScheduledJob,
  ListScheduledJobRuns,
  ListScheduledJobs,
  PauseScheduledJob,
  ReportPairedScheduledRun,
  ResumeScheduledJob,
  SCHEDULE_LINEAGE_CTX_SYMBOL,
  ScheduledJob,
  ScheduledJobList,
  ScheduledJobRun,
  ScheduledJobRunList,
  ScriptRunnerPort,
  TriggerScheduledJob,
  UpdateScheduledJob,
  type ScheduleLineageContext,
  type ScheduledScriptConfig,
} from "@owneverything/contracts";
import {
  ActionError,
  RUNNER_STEP_CHECKPOINT_ACTION,
  isValidIanaTimeZone,
  nextCronRunAt,
  parseCronExpression,
  requireWorkspaceMember,
  workspaceApprovals,
  workspaceRole,
  type ActionContext,
  type ActionRegistry,
  type ActionRuntime,
  type Db,
  type DbExecutor,
  type PortRegistry,
  type Principal,
  type WorkerLoopRegistry,
} from "@owneverything/core";
import { serviceId } from "./index.ts";
import { canonical } from "./rules.ts";
import { scheduledJobs, scheduledRuns } from "./schema.ts";

export function computeScheduleDefinitionHash(job: {
  id: string;
  scheduleKind: "cron" | "once";
  cronExpression: string | null;
  timeZone: string;
  runAt: string | null;
  mode: "agent" | "script";
  executionTarget: "cloud" | "paired_desktop";
  ownerUserId: string | null;
  agentId: string | null;
  threadMode: "fresh" | "persistent";
  threadKey: string | null;
  prompt: string;
  scriptConfigJson?: ScheduledScriptConfig | null;
  scriptConfig?: ScheduledScriptConfig | null;
  responsibleMemberId: string;
}): string {
  const scriptConfig =
    job.scriptConfigJson !== undefined
      ? job.scriptConfigJson
      : (job.scriptConfig ?? null);
  return createHash("sha256")
    .update(
      canonical({
        id: job.id,
        scheduleKind: job.scheduleKind,
        cronExpression: job.cronExpression ?? null,
        timeZone: job.timeZone,
        runAt: job.runAt ?? null,
        mode: job.mode,
        executionTarget: job.executionTarget,
        ownerUserId: job.ownerUserId ?? null,
        agentId: job.agentId ?? null,
        threadMode: job.threadMode,
        threadKey: job.threadKey ?? null,
        prompt: job.prompt,
        scriptConfig,
        responsibleMemberId: job.responsibleMemberId,
      }),
    )
    .digest("hex");
}

function toLineageTriggerKind(
  triggerKind: "schedule" | "manual" | "resume",
): "cron" | "manual" | "resumed" {
  if (triggerKind === "manual") return "manual";
  if (triggerKind === "resume") return "resumed";
  return "cron";
}

export type ScheduleRolePermissions = Readonly<
  Record<"owner" | "editor" | "viewer", readonly string[]>
>;

type ScheduledJobRow = typeof scheduledJobs.$inferSelect;
type ScheduledRunRow = typeof scheduledRuns.$inferSelect;

const DEFAULT_PAIRED_LEASE_MS = 5 * 60_000;
const MIN_CLOUD_LEASE_MS = 15 * 60_000;
const MAX_STDOUT_SUMMARY_CHARS = 4000;

function computeCloudLeaseExpiresAt(
  now: Date,
  scriptConfig: ScheduledScriptConfig | null | undefined,
): string {
  const timeoutMs = scriptConfig?.timeoutMs ?? 60_000;
  const leaseMs = Math.max(timeoutMs + 60_000, MIN_CLOUD_LEASE_MS);
  return new Date(now.getTime() + leaseMs).toISOString();
}

export interface GatekeeperResult {
  readonly outcome: "silent_tick" | "succeeded" | "failed";
  readonly wakeAgent: boolean;
  readonly prompt?: string;
  readonly payload?: unknown;
  readonly stdoutSummary: string | null;
}

function summarizeStdout(stdout: string | undefined): string | null {
  if (!stdout) return null;
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  return trimmed.length <= MAX_STDOUT_SUMMARY_CHARS
    ? trimmed
    : trimmed.slice(0, MAX_STDOUT_SUMMARY_CHARS);
}

/**
 * Evaluates exit code + stdout from a gatekeeper/script scheduled run:
 * - exit != 0 -> failed (`wakeAgent: false`)
 * - exit == 0 + empty trimmed stdout -> `silent_tick` (`wakeAgent: false`)
 * - exit == 0 + JSON `{ wakeAgent: false }` -> `silent_tick` (`wakeAgent: false`)
 * - exit == 0 + JSON `{ wakeAgent: true, prompt?, payload? }` -> `succeeded` (`wakeAgent: true`)
 * - exit == 0 + non-empty text -> `succeeded` (`wakeAgent: Boolean(wakeAgentId)`)
 */
export function parseGatekeeperOutput(
  exitCode: number,
  stdout: string,
  wakeAgentId?: string | null,
): GatekeeperResult {
  if (exitCode !== 0) {
    return {
      outcome: "failed",
      wakeAgent: false,
      stdoutSummary: summarizeStdout(stdout),
    };
  }

  const trimmed = stdout.trim();
  if (trimmed.length === 0) {
    return {
      outcome: "silent_tick",
      wakeAgent: false,
      stdoutSummary: null,
    };
  }

  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      if (record["wakeAgent"] === false) {
        return {
          outcome: "silent_tick",
          wakeAgent: false,
          stdoutSummary: summarizeStdout(trimmed),
        };
      }
      if (record["wakeAgent"] === true) {
        const prompt =
          typeof record["prompt"] === "string" && record["prompt"].trim().length > 0
            ? record["prompt"].trim()
            : undefined;
        const hasPayload = Object.hasOwn(record, "payload");
        return {
          outcome: "succeeded",
          wakeAgent: true,
          ...(prompt !== undefined ? { prompt } : {}),
          ...(hasPayload ? { payload: record["payload"] } : {}),
          stdoutSummary: summarizeStdout(trimmed),
        };
      }
    }
  } catch {
    // Non-JSON text falls through to plain-text output handling.
  }

  return {
    outcome: "succeeded",
    wakeAgent: Boolean(wakeAgentId),
    prompt: trimmed,
    stdoutSummary: summarizeStdout(trimmed),
  };
}

export function scheduledJobView(row: ScheduledJobRow): ScheduledJob {
  return {
    id: row.id,
    name: row.name,
    enabled: row.enabled,
    pausedAt: row.pausedAt ?? null,
    pausedReason: row.pausedReason ?? null,
    scheduleKind: row.scheduleKind,
    cronExpression: row.cronExpression ?? null,
    timeZone: row.timeZone,
    runAt: row.runAt ?? null,
    mode: row.mode,
    executionTarget: row.executionTarget,
    ownerUserId: row.ownerUserId ?? null,
    agentId: row.agentId ?? null,
    threadMode: row.threadMode,
    threadKey: row.threadKey ?? null,
    prompt: row.prompt,
    scriptConfig: row.scriptConfigJson ?? null,
    nextRunAt: row.nextRunAt ?? null,
    lastRunAt: row.lastRunAt ?? null,
    lastOutcome: row.lastOutcome ?? null,
    responsibleMemberId: row.responsibleMemberId,
    version: row.version,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function scheduledRunView(
  row: ScheduledRunRow,
  options: { includeLeaseToken?: boolean } = {},
): ScheduledJobRun {
  const includeLeaseToken = options.includeLeaseToken === true;
  return {
    id: row.id,
    scheduleId: row.scheduleId,
    idempotencyKey: row.idempotencyKey,
    triggerKind: row.triggerKind,
    scheduledFor: row.scheduledFor,
    mode: row.mode,
    executionTarget: row.executionTarget,
    status: row.status,
    agentRunId: row.agentRunId ?? null,
    approvalId: row.approvalId ?? null,
    exitCode: row.exitCode ?? null,
    stdoutSummary: row.stdoutSummary ?? null,
    error: row.error ?? null,
    leaseToken: includeLeaseToken ? (row.leaseToken ?? null) : null,
    leaseExpiresAt: row.leaseExpiresAt ?? null,
    startedAt: row.startedAt ?? null,
    finishedAt: row.finishedAt ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function hasValidScriptConfig(
  config: ScheduledScriptConfig | null | undefined,
): config is ScheduledScriptConfig {
  return Boolean(
    config &&
      (config.commandId ||
        config.scriptPath ||
        (config.steps && config.steps.length > 0)),
  );
}

function sanitizeError(error: unknown): string {
  if (error instanceof ActionError) {
    return `${error.code}: ${error.message}`.slice(0, 4000);
  }
  if (error instanceof z.ZodError) {
    return `INVALID_INPUT: ${error.issues
      .slice(0, 5)
      .map((i) => `${i.path.join(".") || "input"} ${i.message}`)
      .join("; ")}`.slice(0, 4000);
  }
  if (error instanceof Error && error.message.trim()) {
    return error.message.trim().slice(0, 4000);
  }
  return "Unexpected scheduled job execution error";
}

function human(ctx: ActionContext) {
  if (ctx.actor.kind === "user" && ctx.actor.automation) {
    throw new ActionError("FORBIDDEN", "Automations cannot change schedules");
  }
  return requireWorkspaceMember(ctx);
}

function service(ctx: ActionContext) {
  if (ctx.actor.kind !== "service" || ctx.actor.id !== serviceId) {
    throw new ActionError(
      "FORBIDDEN",
      "Only the automations worker may dispatch scheduled jobs",
    );
  }
}

async function pairedCaller(ctx: ActionContext): Promise<"owner" | "editor"> {
  if (ctx.actor.kind !== "user" || ctx.actor.automation) {
    throw new ActionError(
      "FORBIDDEN",
      "Only an authenticated workspace user may claim or report paired runs",
    );
  }
  const role = await requireWorkspaceMember(ctx);
  if (role !== "owner" && role !== "editor") {
    throw new ActionError(
      "FORBIDDEN",
      "Workspace owner or editor membership is required for paired runners",
    );
  }
  return role;
}

function canAccessPairedJob(
  job: Pick<ScheduledJobRow, "executionTarget" | "ownerUserId">,
  userId: string,
  role: "owner" | "editor",
): boolean {
  if (job.executionTarget !== "paired_desktop") return false;
  return job.ownerUserId === userId || (job.ownerUserId === null && role === "owner");
}

function isPairedJobOwner(
  job: Pick<ScheduledJobRow, "executionTarget" | "ownerUserId">,
  userId: string,
  role: "owner" | "editor" | "viewer",
): boolean {
  if (job.executionTarget !== "paired_desktop") return true;
  if (role === "viewer") return false;
  return canAccessPairedJob(job, userId, role);
}

function redactPairedJobView(
  row: ScheduledJobRow,
  userId: string,
  role: "owner" | "editor" | "viewer",
): ScheduledJob {
  const view = scheduledJobView(row);
  if (!isPairedJobOwner(row, userId, role)) {
    return { ...view, prompt: "", scriptConfig: null };
  }
  return view;
}

function assertPairedScheduleOwner(
  row: Pick<ScheduledJobRow, "executionTarget" | "ownerUserId">,
  userId: string,
  role: "owner" | "editor" | "viewer",
): void {
  if (!isPairedJobOwner(row, userId, role)) {
    throw new ActionError(
      "FORBIDDEN",
      "Only the paired_desktop schedule owner can modify or trigger it",
    );
  }
}

function validateScheduleInputs(params: {
  scheduleKind: "cron" | "once";
  cronExpression: string | null;
  timeZone: string;
  runAt: string | null;
  delaySeconds?: number | undefined;
  mode: "agent" | "script";
  agentId: string | null;
  scriptConfig: ScheduledScriptConfig | null;
  now: Date;
}): {
  cronExpression: string | null;
  runAt: string | null;
  nextRunAtBase: string;
} {
  if (!isValidIanaTimeZone(params.timeZone)) {
    throw new ActionError(
      "INVALID_INPUT",
      `Invalid IANA timezone: "${params.timeZone}"`,
    );
  }
  if (params.mode === "agent" && !params.agentId?.trim()) {
    throw new ActionError(
      "INVALID_INPUT",
      "agentId is required when mode is agent",
    );
  }
  if (params.mode === "script" && !hasValidScriptConfig(params.scriptConfig)) {
    throw new ActionError(
      "INVALID_INPUT",
      "scriptConfig must specify commandId, scriptPath, or at least one step when mode is script",
    );
  }

  if (params.scheduleKind === "cron") {
    if (!params.cronExpression?.trim()) {
      throw new ActionError(
        "INVALID_INPUT",
        "cronExpression is required when scheduleKind is cron",
      );
    }
    if (params.runAt !== null || params.delaySeconds !== undefined) {
      throw new ActionError(
        "INVALID_INPUT",
        "runAt and delaySeconds are only valid when scheduleKind is once",
      );
    }
    try {
      parseCronExpression(params.cronExpression, params.timeZone);
    } catch (err) {
      throw new ActionError(
        "INVALID_INPUT",
        err instanceof Error ? err.message : "Invalid cron expression",
      );
    }
    const next = nextCronRunAt(
      params.cronExpression.trim(),
      params.timeZone,
      params.now,
    ).toISOString();
    return {
      cronExpression: params.cronExpression.trim(),
      runAt: null,
      nextRunAtBase: next,
    };
  }

  // scheduleKind === "once"
  if (params.cronExpression !== null && params.cronExpression.trim().length > 0) {
    throw new ActionError(
      "INVALID_INPUT",
      "cronExpression is only valid when scheduleKind is cron",
    );
  }
  if (params.runAt !== null && params.delaySeconds !== undefined) {
    throw new ActionError(
      "INVALID_INPUT",
      "Specify either runAt or delaySeconds, not both",
    );
  }
  let resolvedRunAt: string | null = null;
  if (params.delaySeconds !== undefined) {
    resolvedRunAt = new Date(
      params.now.getTime() + params.delaySeconds * 1000,
    ).toISOString();
  } else if (params.runAt !== null) {
    const parsedMs = Date.parse(params.runAt);
    if (Number.isNaN(parsedMs)) {
      throw new ActionError("INVALID_INPUT", "Invalid runAt timestamp");
    }
    resolvedRunAt = new Date(parsedMs).toISOString();
  }
  if (!resolvedRunAt) {
    throw new ActionError(
      "INVALID_INPUT",
      "runAt or delaySeconds is required when scheduleKind is once",
    );
  }
  return {
    cronExpression: null,
    runAt: resolvedRunAt,
    nextRunAtBase: resolvedRunAt,
  };
}

async function resolveOwnerUserId(
  tx: DbExecutor,
  organizationId: string,
  actorId: string,
  actorRole: "owner" | "editor" | "viewer",
  requestedOwnerUserId: string | null | undefined,
  executionTarget: "cloud" | "paired_desktop",
  fallbackOwnerUserId: string | null = null,
): Promise<string | null> {
  if (executionTarget === "paired_desktop") {
    if (
      requestedOwnerUserId !== undefined &&
      requestedOwnerUserId !== actorId
    ) {
      throw new ActionError(
        "FORBIDDEN",
        "paired_desktop schedules must be owned by the creating or updating user",
      );
    }
    if (fallbackOwnerUserId !== null && fallbackOwnerUserId !== actorId) {
      throw new ActionError(
        "FORBIDDEN",
        "Only the paired_desktop schedule owner can modify it",
      );
    }
    return actorId;
  }
  if (requestedOwnerUserId === undefined) {
    return fallbackOwnerUserId;
  }
  if (requestedOwnerUserId === null) {
    if (actorRole !== "owner") {
      throw new ActionError(
        "FORBIDDEN",
        "Only workspace owners can clear schedule ownership",
      );
    }
    return null;
  }
  if (requestedOwnerUserId !== actorId && actorRole !== "owner") {
    throw new ActionError(
      "FORBIDDEN",
      "Only workspace owners can assign a schedule to another member",
    );
  }
  const targetRole = await workspaceRole(tx, organizationId, requestedOwnerUserId);
  if (targetRole !== "owner" && targetRole !== "editor") {
    throw new ActionError(
      "INVALID_INPUT",
      "ownerUserId must belong to an active workspace owner or editor",
    );
  }
  return requestedOwnerUserId;
}

async function buildAgentPromptContext(
  db: DbExecutor,
  organizationId: string,
  job: ScheduledJob,
  scheduledFor: string,
  runId: string,
  overridePrompt?: string,
  payload?: unknown,
): Promise<string> {
  const basePrompt =
    overridePrompt?.trim() ||
    job.prompt.trim() ||
    `Scheduled run for "${job.name}" (${scheduledFor})`;

  const sections: string[] = [
    `[Scheduled automation: "${job.name}" (${job.id}), run ${runId}]`,
  ];
  if (job.threadMode === "persistent") {
    const threadKey = job.threadKey ?? `schedule:${job.id}`;
    sections.push(`[Scheduled thread: ${threadKey}]`);
    const priorRuns = await db
      .select({
        scheduledFor: scheduledRuns.scheduledFor,
        stdoutSummary: scheduledRuns.stdoutSummary,
        finishedAt: scheduledRuns.finishedAt,
      })
      .from(scheduledRuns)
      .where(
        and(
          eq(scheduledRuns.organizationId, organizationId),
          eq(scheduledRuns.scheduleId, job.id),
          eq(scheduledRuns.status, "succeeded"),
        ),
      )
      .orderBy(desc(scheduledRuns.createdAt))
      .limit(3);
    const contextLines = priorRuns
      .filter((r) => Boolean(r.stdoutSummary))
      .map(
        (r) =>
          `- ${r.finishedAt ?? r.scheduledFor}: ${r.stdoutSummary!.slice(0, 400)}`,
      );
    if (contextLines.length > 0) {
      sections.push(`Recent run context:\n${contextLines.join("\n")}`);
    }
  }
  sections.push(basePrompt);
  if (payload !== undefined) {
    try {
      sections.push(`Trigger payload: ${JSON.stringify(payload).slice(0, 4000)}`);
    } catch {
      // Ignore unserializable payload.
    }
  }
  const combined = sections.join("\n\n");
  return combined.length <= 16_000 ? combined : combined.slice(0, 16_000);
}

const DispatchInput = z.strictObject({
  limit: z.number().int().min(1).max(50).default(20),
});

const DispatchOutput = z.object({
  claimedCount: z.number().int().nonnegative(),
  cloudRuns: z.array(
    z.object({
      run: ScheduledJobRun,
      job: ScheduledJob,
    }),
  ),
});

const SettlementItem = z.strictObject({
  runId: z.uuid(),
  status: z.enum(["succeeded", "silent_tick", "failed"]),
  agentRunId: z.uuid().nullable().optional(),
  exitCode: z.number().int().nullable().optional(),
  stdoutSummary: z.string().max(MAX_STDOUT_SUMMARY_CHARS).nullable().optional(),
  error: z.string().max(4000).nullable().optional(),
});

const SweepInput = z.strictObject({
  settlements: z.array(SettlementItem).default([]),
});

const SweepOutput = z.object({
  settledCount: z.number().int().nonnegative(),
  expiredCount: z.number().int().nonnegative(),
});

const RenewPairedScheduledLeaseInput = z.strictObject({
  scheduleRunId: z.uuid().optional(),
  runId: z.uuid().optional(),
  leaseToken: z.uuid(),
  leaseSeconds: z.number().int().min(10).max(3600).default(300),
});

const RenewPairedScheduledLeaseOutput = z.object({
  scheduleRunId: z.uuid(),
  leaseExpiresAt: z.string(),
});

/**
 * Indexed single-round-trip wake query for embedded-mode zero-idle-DB polling.
 * Returns `null` when no enabled unpaused job has a `nextRunAt` and no
 * `queued` / `running` run has a `leaseExpiresAt`.
 */
export async function nextScheduledJobWakeAt(params: {
  readonly db: Db;
  readonly organizationId: string;
}): Promise<Date | null> {
  const [row] = await params.db
    .select({
      nextJobAt: sql<string | null>`(
        select min(${scheduledJobs.nextRunAt})
        from ${scheduledJobs}
        where ${scheduledJobs.organizationId} = ${params.organizationId}
          and ${scheduledJobs.enabled} = true
          and ${scheduledJobs.pausedAt} is null
          and ${scheduledJobs.nextRunAt} is not null
      )`,
      nextLeaseAt: sql<string | null>`(
        select min(${scheduledRuns.leaseExpiresAt})
        from ${scheduledRuns}
        where ${scheduledRuns.organizationId} = ${params.organizationId}
          and ${scheduledRuns.status} in ('queued', 'running')
          and ${scheduledRuns.leaseExpiresAt} is not null
      )`,
      hasTerminalPaused: sql<boolean>`exists (
        select 1
        from ${scheduledRuns} r
        inner join ${workspaceApprovals} a
          on a.organization_id = r.organization_id
         and a.id = r.approval_id::text
        where r.organization_id = ${params.organizationId}
          and r.status = 'paused_approval'
          and a.status in ('rejected', 'vetoed', 'expired')
      )`,
    })
    .from(sql`(select 1) as _automations_wake_probe`);

  if (row?.hasTerminalPaused) {
    return new Date(0);
  }

  const candidates = [row?.nextJobAt, row?.nextLeaseAt]
    .filter((value): value is string => typeof value === "string" && value.length > 0)
    .map((value) => Date.parse(value))
    .filter((ms) => !Number.isNaN(ms));

  if (candidates.length === 0) return null;
  return new Date(Math.min(...candidates));
}

export function installScheduledJobActions(options: {
  actions: ActionRegistry;
  grants?: ScheduleRolePermissions;
}) {
  const { actions, grants } = options;

  actions.register("automations", {
    name: "automations.schedule.list",
    description: "List scheduled cron and one-shot jobs in this workspace.",
    permission: "automations:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    personalAiCallable: true,
    input: ListScheduledJobs,
    output: ScheduledJobList,
    authorize: async (_, ctx) => void (await human(ctx)),
    handler: async (input, ctx) => {
      const role = await human(ctx);
      const rows = await ctx.tx
        .select()
        .from(scheduledJobs)
        .where(
          and(
            eq(scheduledJobs.organizationId, ctx.organizationId),
            input.enabled !== undefined
              ? eq(scheduledJobs.enabled, input.enabled)
              : undefined,
            input.executionTarget
              ? eq(scheduledJobs.executionTarget, input.executionTarget)
              : undefined,
          ),
        )
        .orderBy(desc(scheduledJobs.updatedAt), desc(scheduledJobs.id))
        .limit(input.limit);
      return {
        schedules: rows.map((row) =>
          redactPairedJobView(row, ctx.actor.id, role),
        ),
      };
    },
  });

  actions.register("automations", {
    name: "automations.schedule.create",
    description:
      "Create a cron (5-field IANA timezone) or one-shot (runAt or delaySeconds) scheduled job in agent or script mode.",
    permission: "configuration:publish",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: false,
    personalAiCallable: true,
    input: CreateScheduledJob,
    output: ScheduledJob,
    touches: (_, out) => [
      { module: "automations", type: "schedule", id: out.id },
    ],
    authorize: async (_, ctx) => void (await human(ctx)),
    handler: async (input, ctx) => {
      const role = await human(ctx);
      const now = new Date();
      const nowIso = now.toISOString();
      const id = randomUUID();

      const validated = validateScheduleInputs({
        scheduleKind: input.scheduleKind,
        cronExpression: input.cronExpression ?? null,
        timeZone: input.timeZone,
        runAt: input.runAt ?? null,
        delaySeconds: input.delaySeconds,
        mode: input.mode,
        agentId: input.agentId ?? null,
        scriptConfig: input.scriptConfig ?? null,
        now,
      });

      const ownerUserId = await resolveOwnerUserId(
        ctx.tx,
        ctx.organizationId,
        ctx.actor.id,
        role,
        input.ownerUserId,
        input.executionTarget,
      );

      if (
        input.executionTarget === "paired_desktop" &&
        input.agentId &&
        ownerUserId !== ctx.actor.id
      ) {
        throw new ActionError(
          "FORBIDDEN",
          "paired_desktop wakeAgent requires ownerUserId === responsibleMemberId",
        );
      }

      const threadKey =
        input.threadMode === "persistent"
          ? (input.threadKey ?? `schedule:${id}`)
          : (input.threadKey ?? null);

      const [created] = await ctx.tx
        .insert(scheduledJobs)
        .values({
          organizationId: ctx.organizationId,
          id,
          name: input.name,
          enabled: input.enabled,
          pausedAt: null,
          pausedReason: null,
          scheduleKind: input.scheduleKind,
          cronExpression: validated.cronExpression,
          timeZone: input.timeZone,
          runAt: validated.runAt,
          mode: input.mode,
          executionTarget: input.executionTarget,
          ownerUserId,
          agentId: input.agentId ?? null,
          threadMode: input.threadMode,
          threadKey,
          prompt: input.prompt,
          scriptConfigJson: input.scriptConfig ?? null,
          nextRunAt: input.enabled ? validated.nextRunAtBase : null,
          lastRunAt: null,
          lastOutcome: null,
          responsibleMemberId: ctx.actor.id,
          version: 1,
          createdAt: nowIso,
          updatedAt: nowIso,
        })
        .returning();

      return scheduledJobView(created!);
    },
  });

  actions.register("automations", {
    name: "automations.schedule.update",
    description: "Update a scheduled job with optimistic version checking.",
    permission: "configuration:publish",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: false,
    personalAiCallable: true,
    input: UpdateScheduledJob,
    output: ScheduledJob,
    touches: (input) => [
      { module: "automations", type: "schedule", id: input.id },
    ],
    authorize: async (_, ctx) => void (await human(ctx)),
    handler: async (input, ctx) => {
      const role = await human(ctx);
      const [row] = await ctx.tx
        .select()
        .from(scheduledJobs)
        .where(
          and(
            eq(scheduledJobs.organizationId, ctx.organizationId),
            eq(scheduledJobs.id, input.id),
          ),
        )
        .for("update");
      if (!row) {
        throw new ActionError("NOT_FOUND", "Scheduled job not found");
      }
      assertPairedScheduleOwner(row, ctx.actor.id, role);
      if (row.version !== input.expectedVersion) {
        throw new ActionError(
          "CONFLICT",
          "Scheduled job changed; refresh and retry",
        );
      }

      const now = new Date();
      const nowIso = now.toISOString();
      const scheduleKind = input.scheduleKind ?? row.scheduleKind;
      const timeZone = input.timeZone ?? row.timeZone;
      const mode = input.mode ?? row.mode;
      const enabled = input.enabled ?? row.enabled;
      const executionTarget = input.executionTarget ?? row.executionTarget;
      const agentId = input.agentId !== undefined ? input.agentId : row.agentId;
      const scriptConfig =
        input.scriptConfig !== undefined
          ? input.scriptConfig
          : row.scriptConfigJson;

      if (input.runAt !== undefined && input.delaySeconds !== undefined) {
        throw new ActionError(
          "INVALID_INPUT",
          "Specify either runAt or delaySeconds, not both",
        );
      }

      const cronExpression =
        scheduleKind === "cron"
          ? input.cronExpression !== undefined
            ? input.cronExpression
            : row.cronExpression
          : null;
      const rawRunAt =
        scheduleKind === "once"
          ? input.delaySeconds !== undefined
            ? null
            : input.runAt !== undefined
              ? input.runAt
              : row.runAt
          : null;

      const validated = validateScheduleInputs({
        scheduleKind,
        cronExpression,
        timeZone,
        runAt: rawRunAt,
        delaySeconds: input.delaySeconds,
        mode,
        agentId,
        scriptConfig,
        now,
      });

      const ownerUserId = await resolveOwnerUserId(
        ctx.tx,
        ctx.organizationId,
        ctx.actor.id,
        role,
        input.ownerUserId,
        executionTarget,
        row.ownerUserId,
      );

      if (
        executionTarget === "paired_desktop" &&
        agentId &&
        ownerUserId !== ctx.actor.id
      ) {
        throw new ActionError(
          "FORBIDDEN",
          "paired_desktop wakeAgent requires ownerUserId === responsibleMemberId",
        );
      }

      const threadMode = input.threadMode ?? row.threadMode;
      const threadKey =
        input.threadKey !== undefined
          ? input.threadKey
          : threadMode === "persistent" && !row.threadKey
            ? `schedule:${row.id}`
            : row.threadKey;

      let nextRunAt: string | null = null;
      if (enabled) {
        if (scheduleKind === "cron") {
          nextRunAt = validated.nextRunAtBase;
        } else {
          const scheduleChanged =
            input.scheduleKind !== undefined ||
            input.runAt !== undefined ||
            input.delaySeconds !== undefined ||
            (!row.enabled && enabled);
          nextRunAt = scheduleChanged ? validated.nextRunAtBase : row.nextRunAt;
        }
      }

      const [updated] = await ctx.tx
        .update(scheduledJobs)
        .set({
          name: input.name ?? row.name,
          enabled,
          scheduleKind,
          cronExpression: validated.cronExpression,
          timeZone,
          runAt: validated.runAt,
          mode,
          executionTarget,
          ownerUserId,
          agentId,
          threadMode,
          threadKey,
          prompt: input.prompt ?? row.prompt,
          scriptConfigJson: scriptConfig,
          nextRunAt,
          responsibleMemberId: ctx.actor.id,
          version: row.version + 1,
          updatedAt: nowIso,
        })
        .where(
          and(
            eq(scheduledJobs.organizationId, ctx.organizationId),
            eq(scheduledJobs.id, row.id),
          ),
        )
        .returning();

      return redactPairedJobView(updated!, ctx.actor.id, role);
    },
  });

  actions.register("automations", {
    name: "automations.schedule.pause",
    description: "Pause a scheduled job without deleting its schedule.",
    permission: "configuration:publish",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: false,
    personalAiCallable: true,
    input: PauseScheduledJob,
    output: ScheduledJob,
    touches: (input) => [
      { module: "automations", type: "schedule", id: input.id },
    ],
    authorize: async (_, ctx) => void (await human(ctx)),
    handler: async (input, ctx) => {
      const role = await human(ctx);
      const [row] = await ctx.tx
        .select()
        .from(scheduledJobs)
        .where(
          and(
            eq(scheduledJobs.organizationId, ctx.organizationId),
            eq(scheduledJobs.id, input.id),
          ),
        )
        .for("update");
      if (!row) {
        throw new ActionError("NOT_FOUND", "Scheduled job not found");
      }
      assertPairedScheduleOwner(row, ctx.actor.id, role);
      if (row.version !== input.expectedVersion) {
        throw new ActionError(
          "CONFLICT",
          "Scheduled job changed; refresh and retry",
        );
      }
      const nowIso = new Date().toISOString();
      const [updated] = await ctx.tx
        .update(scheduledJobs)
        .set({
          pausedAt: nowIso,
          pausedReason: input.reason ?? "Paused by member",
          version: row.version + 1,
          updatedAt: nowIso,
        })
        .where(
          and(
            eq(scheduledJobs.organizationId, ctx.organizationId),
            eq(scheduledJobs.id, row.id),
          ),
        )
        .returning();
      return redactPairedJobView(updated!, ctx.actor.id, role);
    },
  });

  actions.register("automations", {
    name: "automations.schedule.resume",
    description: "Resume a paused scheduled job and recompute its nextRunAt.",
    permission: "configuration:publish",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: false,
    personalAiCallable: true,
    input: ResumeScheduledJob,
    output: ScheduledJob,
    touches: (input) => [
      { module: "automations", type: "schedule", id: input.id },
    ],
    authorize: async (_, ctx) => void (await human(ctx)),
    handler: async (input, ctx) => {
      const role = await human(ctx);
      const [row] = await ctx.tx
        .select()
        .from(scheduledJobs)
        .where(
          and(
            eq(scheduledJobs.organizationId, ctx.organizationId),
            eq(scheduledJobs.id, input.id),
          ),
        )
        .for("update");
      if (!row) {
        throw new ActionError("NOT_FOUND", "Scheduled job not found");
      }
      assertPairedScheduleOwner(row, ctx.actor.id, role);
      if (row.version !== input.expectedVersion) {
        throw new ActionError(
          "CONFLICT",
          "Scheduled job changed; refresh and retry",
        );
      }
      const now = new Date();
      const nowIso = now.toISOString();
      let nextRunAt: string | null = null;
      if (row.enabled) {
        if (row.scheduleKind === "cron" && row.cronExpression) {
          nextRunAt = nextCronRunAt(
            row.cronExpression,
            row.timeZone,
            now,
          ).toISOString();
        } else if (row.scheduleKind === "once") {
          nextRunAt = row.nextRunAt ?? row.runAt;
        }
      }
      const [updated] = await ctx.tx
        .update(scheduledJobs)
        .set({
          pausedAt: null,
          pausedReason: null,
          nextRunAt,
          version: row.version + 1,
          updatedAt: nowIso,
        })
        .where(
          and(
            eq(scheduledJobs.organizationId, ctx.organizationId),
            eq(scheduledJobs.id, row.id),
          ),
        )
        .returning();
      return redactPairedJobView(updated!, ctx.actor.id, role);
    },
  });

  actions.register("automations", {
    name: "automations.schedule.trigger",
    description: "Enqueue an immediate manual run for a scheduled job.",
    permission: "configuration:publish",
    mutation: true,
    riskTier: "external_effect",
    agentInvocable: false,
    personalAiCallable: true,
    input: TriggerScheduledJob,
    output: ScheduledJobRun,
    touches: (_, out) => [
      { module: "automations", type: "scheduled_run", id: out.id },
      ...(out.agentRunId
        ? [{ module: "agents", type: "run", id: out.agentRunId }]
        : []),
    ],
    authorize: async (_, ctx) => void (await human(ctx)),
    handler: async (input, ctx) => {
      const role = await human(ctx);
      const [job] = await ctx.tx
        .select()
        .from(scheduledJobs)
        .where(
          and(
            eq(scheduledJobs.organizationId, ctx.organizationId),
            eq(scheduledJobs.id, input.id),
          ),
        )
        .for("update");
      if (!job) {
        throw new ActionError("NOT_FOUND", "Scheduled job not found");
      }
      assertPairedScheduleOwner(job, ctx.actor.id, role);
      const now = new Date();
      const nowIso = now.toISOString();
      const runId = randomUUID();
      const idempotencyKey = `manual:${job.id}:${ctx.receiptKey ?? runId}`;
      const leaseExpiresAt =
        job.executionTarget === "paired_desktop"
          ? new Date(now.getTime() + DEFAULT_PAIRED_LEASE_MS).toISOString()
          : nowIso;
      const [created] = await ctx.tx
        .insert(scheduledRuns)
        .values({
          organizationId: ctx.organizationId,
          id: runId,
          scheduleId: job.id,
          idempotencyKey,
          triggerKind: "manual",
          scheduledFor: nowIso,
          mode: job.mode,
          executionTarget: job.executionTarget,
          status: "queued",
          agentRunId: null,
          approvalId: null,
          exitCode: null,
          stdoutSummary: null,
          error: null,
          leaseToken: null,
          leaseExpiresAt,
          startedAt: null,
          finishedAt: null,
          createdAt: nowIso,
          updatedAt: nowIso,
        })
        .returning();
      return scheduledRunView(created!);
    },
  });

  actions.register("automations", {
    name: "automations.schedule.delete",
    description: "Delete a scheduled job and cancel any queued runs.",
    permission: "configuration:publish",
    mutation: true,
    riskTier: "internal_write",
    governanceCategories: ["destructive"],
    agentInvocable: false,
    personalAiCallable: true,
    input: DeleteScheduledJob,
    output: DeletedScheduledJob,
    touches: (input) => [
      { module: "automations", type: "schedule", id: input.id },
    ],
    authorize: async (_, ctx) => void (await human(ctx)),
    handler: async (input, ctx) => {
      const role = await human(ctx);
      const [row] = await ctx.tx
        .select()
        .from(scheduledJobs)
        .where(
          and(
            eq(scheduledJobs.organizationId, ctx.organizationId),
            eq(scheduledJobs.id, input.id),
          ),
        )
        .for("update");
      if (!row) {
        throw new ActionError("NOT_FOUND", "Scheduled job not found");
      }
      if (!isPairedJobOwner(row, ctx.actor.id, role)) {
        const ownerRole =
          row.ownerUserId !== null
            ? await workspaceRole(ctx.tx, ctx.organizationId, row.ownerUserId)
            : null;
        const ownerActive = ownerRole !== null && ownerRole !== "viewer";
        if (role !== "owner" || ownerActive) {
          throw new ActionError(
            "FORBIDDEN",
            "Only the paired_desktop schedule owner can delete an active paired schedule",
          );
        }
      }
      if (row.version !== input.expectedVersion) {
        throw new ActionError(
          "CONFLICT",
          "Scheduled job changed; refresh and retry",
        );
      }
      await ctx.tx
        .delete(scheduledRuns)
        .where(
          and(
            eq(scheduledRuns.organizationId, ctx.organizationId),
            eq(scheduledRuns.scheduleId, row.id),
            eq(scheduledRuns.status, "queued"),
          ),
        );
      await ctx.tx
        .delete(scheduledJobs)
        .where(
          and(
            eq(scheduledJobs.organizationId, ctx.organizationId),
            eq(scheduledJobs.id, row.id),
          ),
        );
      return { id: row.id, deleted: true as const };
    },
  });

  actions.register("automations", {
    name: "automations.schedule.runs",
    description: "List execution runs for scheduled jobs, newest first.",
    permission: "automations:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    personalAiCallable: true,
    input: ListScheduledJobRuns,
    output: ScheduledJobRunList,
    authorize: async (_, ctx) => void (await human(ctx)),
    handler: async (input, ctx) => {
      const role = await human(ctx);
      const rows = await ctx.tx
        .select()
        .from(scheduledRuns)
        .where(
          and(
            eq(scheduledRuns.organizationId, ctx.organizationId),
            input.scheduleId
              ? eq(scheduledRuns.scheduleId, input.scheduleId)
              : undefined,
            input.runId ? eq(scheduledRuns.id, input.runId) : undefined,
            input.status ? eq(scheduledRuns.status, input.status) : undefined,
          ),
        )
        .orderBy(desc(scheduledRuns.createdAt), desc(scheduledRuns.id))
        .limit(input.limit);

      const pairedScheduleIds = [
        ...new Set(
          rows
            .filter((r) => r.executionTarget === "paired_desktop")
            .map((r) => r.scheduleId),
        ),
      ];
      const ownerBySchedule = new Map<string, string | null>();
      if (pairedScheduleIds.length > 0) {
        const jobOwners = await ctx.tx
          .select({
            id: scheduledJobs.id,
            ownerUserId: scheduledJobs.ownerUserId,
          })
          .from(scheduledJobs)
          .where(
            and(
              eq(scheduledJobs.organizationId, ctx.organizationId),
              inArray(scheduledJobs.id, pairedScheduleIds),
            ),
          );
        for (const j of jobOwners) {
          ownerBySchedule.set(j.id, j.ownerUserId);
        }
      }

      return {
        runs: rows.map((row) => {
          const view = scheduledRunView(row);
          const ownerId = ownerBySchedule.get(row.scheduleId) ?? null;
          const canReadPairedDetail = isPairedJobOwner(
            { executionTarget: row.executionTarget, ownerUserId: ownerId },
            ctx.actor.id,
            role,
          );
          return {
            ...view,
            leaseToken: null,
            ...(canReadPairedDetail ? {} : { stdoutSummary: null }),
          };
        }),
      };
    },
  });

  actions.register("automations", {
    name: "automations.schedule.claimPaired",
    description:
      "Paired desktop runner only: atomically claim queued paired_desktop runs owned by the caller.",
    permission: "automations:paired",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: false,
    personalAiCallable: true,
    automationCallable: false,
    governanceExcluded: true,
    input: ClaimPairedScheduledRuns,
    output: ClaimPairedScheduledRunsResult,
    touches: (_, out) =>
      out.runs.map((item) => ({
        module: "automations",
        type: "scheduled_run",
        id: item.run.id,
      })),
    authorize: async (_, ctx) => void (await pairedCaller(ctx)),
    handler: async (input, ctx) => {
      const role = await pairedCaller(ctx);
      const now = new Date();
      const nowIso = now.toISOString();
      const leaseExpiresAt = new Date(
        now.getTime() + input.leaseSeconds * 1000,
      ).toISOString();

      const candidates = (await ctx.tx.execute(sql`
        select r.id as "runId"
        from ${scheduledRuns} r
        inner join ${scheduledJobs} j
          on j.organization_id = r.organization_id
         and j.id = r.schedule_id
        where r.organization_id = ${ctx.organizationId}
          and r.execution_target = 'paired_desktop'
          and r.status = 'queued'
          and j.execution_target = 'paired_desktop'
          and (
            j.owner_user_id = ${ctx.actor.id}
            or (j.owner_user_id is null and ${role === "owner"})
          )
        order by r.created_at asc, r.id asc
        limit ${input.limit}
        for update of r skip locked
      `)) as unknown as Array<{ runId: string }>;

      if (candidates.length === 0) {
        return { runs: [] };
      }

      const claimed: Array<{ run: ScheduledJobRun; job: ScheduledJob }> = [];
      for (const candidate of candidates) {
        const leaseToken = randomUUID();
        const [updatedRun] = await ctx.tx
          .update(scheduledRuns)
          .set({
            status: "running",
            leaseToken,
            leaseExpiresAt,
            startedAt: sql`coalesce(${scheduledRuns.startedAt}, ${nowIso})`,
            updatedAt: nowIso,
          })
          .where(
            and(
              eq(scheduledRuns.organizationId, ctx.organizationId),
              eq(scheduledRuns.id, candidate.runId),
            ),
          )
          .returning();
        if (!updatedRun) continue;
        const [jobRow] = await ctx.tx
          .select()
          .from(scheduledJobs)
          .where(
            and(
              eq(scheduledJobs.organizationId, ctx.organizationId),
              eq(scheduledJobs.id, updatedRun.scheduleId),
            ),
          );
        if (!jobRow) continue;
        claimed.push({
          run: scheduledRunView(updatedRun, { includeLeaseToken: true }),
          job: scheduledJobView(jobRow),
        });
      }

      return { runs: claimed };
    },
  });

  actions.register("automations", {
    name: "automations.schedule.reportPaired",
    description:
      "Paired desktop runner only: report execution outcome, silent-tick suppression, or approval checkpoint pause.",
    permission: "automations:paired",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: false,
    personalAiCallable: true,
    automationCallable: false,
    governanceExcluded: true,
    input: ReportPairedScheduledRun,
    output: ScheduledJobRun,
    touches: (_, out) => [
      { module: "automations", type: "scheduled_run", id: out.id },
      ...(out.agentRunId
        ? [{ module: "agents", type: "run", id: out.agentRunId }]
        : []),
    ],
    authorize: async (_, ctx) => void (await pairedCaller(ctx)),
    handler: async (input, ctx) => {
      const role = await pairedCaller(ctx);
      const [run] = await ctx.tx
        .select()
        .from(scheduledRuns)
        .where(
          and(
            eq(scheduledRuns.organizationId, ctx.organizationId),
            eq(scheduledRuns.id, input.runId),
          ),
        )
        .for("update");
      if (!run) {
        throw new ActionError("NOT_FOUND", "Scheduled run not found");
      }

      const [job] = await ctx.tx
        .select()
        .from(scheduledJobs)
        .where(
          and(
            eq(scheduledJobs.organizationId, ctx.organizationId),
            eq(scheduledJobs.id, run.scheduleId),
          ),
        )
        .for("update");
      if (!job) {
        throw new ActionError("NOT_FOUND", "Scheduled job not found");
      }
      if (!canAccessPairedJob(job, ctx.actor.id, role)) {
        throw new ActionError(
          "FORBIDDEN",
          "You do not own this paired desktop schedule",
        );
      }

      if (run.status !== "running" && run.status !== "paused_approval") {
        throw new ActionError(
          "CONFLICT",
          `Scheduled run is already ${run.status}`,
        );
      }
      if (!run.leaseToken || run.leaseToken !== input.leaseToken) {
        throw new ActionError("CONFLICT", "Invalid or expired lease token");
      }

      if (
        input.approvalId !== undefined &&
        input.approvalId !== run.approvalId
      ) {
        if (!input.pausedForApproval) {
          throw new ActionError(
            "CONFLICT",
            "approvalId does not match the run's checkpoint approvalId",
          );
        }
        if (
          run.status === "paused_approval" ||
          (run.status === "running" && run.approvalId !== null)
        ) {
          if (run.approvalId === null) {
            throw new ActionError(
              "CONFLICT",
              "approvalId does not match the paused run's checkpoint approvalId",
            );
          }
          const [prevApproval] = await ctx.tx
            .select({
              action: workspaceApprovals.action,
              status: workspaceApprovals.status,
              checkpointState: workspaceApprovals.checkpointState,
            })
            .from(workspaceApprovals)
            .where(
              and(
                eq(workspaceApprovals.organizationId, ctx.organizationId),
                eq(workspaceApprovals.id, run.approvalId),
              ),
            )
            .for("update");
          const prevReady =
            prevApproval?.status === "approved" &&
            (prevApproval.action !== RUNNER_STEP_CHECKPOINT_ACTION ||
              prevApproval.checkpointState === "resumed");
          if (!prevReady) {
            throw new ActionError(
              "CONFLICT",
              "approvalId does not match the paused run's checkpoint approvalId",
            );
          }
        } else if (run.approvalId !== null) {
          throw new ActionError(
            "CONFLICT",
            "approvalId does not match the run's checkpoint approvalId",
          );
        }
      }

      if (
        input.pausedForApproval &&
        input.approvalId !== undefined &&
        input.approvalId !== run.approvalId
      ) {
        const [nextApproval] = await ctx.tx
          .select({
            status: workspaceApprovals.status,
            action: workspaceApprovals.action,
            checkpointJson: workspaceApprovals.checkpointJson,
            runId: workspaceApprovals.runId,
            originKind: workspaceApprovals.originKind,
            originRefId: workspaceApprovals.originRefId,
          })
          .from(workspaceApprovals)
          .where(
            and(
              eq(workspaceApprovals.organizationId, ctx.organizationId),
              eq(workspaceApprovals.id, input.approvalId),
            ),
          )
          .for("update");
        if (!nextApproval) {
          throw new ActionError("NOT_FOUND", "Checkpoint approval not found");
        }
        if (nextApproval.action === RUNNER_STEP_CHECKPOINT_ACTION) {
          if (nextApproval.status !== "pending") {
            throw new ActionError(
              "CONFLICT",
              "approvalId must reference a pending runner checkpoint record",
            );
          }
          if (
            nextApproval.checkpointJson?.scheduleRunId !== run.id ||
            nextApproval.checkpointJson?.ownerUserId !==
              (job.ownerUserId ?? job.responsibleMemberId)
          ) {
            throw new ActionError(
              "CONFLICT",
              "Checkpoint approval does not belong to this scheduled run or owner",
            );
          }
        } else {
          if (
            nextApproval.status !== "pending" &&
            nextApproval.status !== "pending_veto"
          ) {
            throw new ActionError(
              "CONFLICT",
              "approvalId must reference a pending or pending_veto approval record",
            );
          }
          const tiedToRun =
            nextApproval.runId === run.id &&
            nextApproval.originRefId === run.id &&
            nextApproval.originKind === "schedule";
          if (!tiedToRun) {
            throw new ActionError(
              "CONFLICT",
              "Approval does not belong to this scheduled run",
            );
          }
        }
      }

      const nowIso = new Date().toISOString();

      if (input.pausedForApproval && input.resumeAfterApproval) {
        throw new ActionError(
          "INVALID_INPUT",
          "Cannot set both pausedForApproval and resumeAfterApproval",
        );
      }

      if (input.resumeAfterApproval) {
        if (run.status !== "paused_approval") {
          throw new ActionError(
            "CONFLICT",
            "Only paused_approval runs can resume after approval",
          );
        }
        if (ctx.actor.id !== (job.ownerUserId ?? job.responsibleMemberId)) {
          throw new ActionError(
            "FORBIDDEN",
            "Only the paired schedule owner can resume after approval",
          );
        }
        const targetApprovalId = input.approvalId ?? run.approvalId;
        if (!targetApprovalId) {
          throw new ActionError(
            "CONFLICT",
            "Paused run is missing an approvalId",
          );
        }
        const [approval] = await ctx.tx
          .select({
            id: workspaceApprovals.id,
            action: workspaceApprovals.action,
            status: workspaceApprovals.status,
            checkpointState: workspaceApprovals.checkpointState,
          })
          .from(workspaceApprovals)
          .where(
            and(
              eq(workspaceApprovals.organizationId, ctx.organizationId),
              eq(workspaceApprovals.id, targetApprovalId),
            ),
          )
          .for("update");
        if (!approval) {
          throw new ActionError("NOT_FOUND", "Approval record not found");
        }
        if (approval.status !== "approved") {
          throw new ActionError(
            "CONFLICT",
            "Approval must be approved before resuming run",
          );
        }
        if (approval.action === RUNNER_STEP_CHECKPOINT_ACTION) {
          if (
            approval.checkpointState !== "ready_to_resume" &&
            approval.checkpointState !== "resumed"
          ) {
            throw new ActionError(
              "CONFLICT",
              "Checkpoint approval is not ready to resume",
            );
          }
          if (approval.checkpointState === "ready_to_resume") {
            await ctx.tx
              .update(workspaceApprovals)
              .set({ checkpointState: "resumed" })
              .where(
                and(
                  eq(workspaceApprovals.organizationId, ctx.organizationId),
                  eq(workspaceApprovals.id, approval.id),
                ),
              );
          }
        }
        const refreshedLeaseExpiresAt = new Date(
          Date.now() + DEFAULT_PAIRED_LEASE_MS,
        ).toISOString();
        const [resumedRun] = await ctx.tx
          .update(scheduledRuns)
          .set({
            status: "running",
            leaseExpiresAt: refreshedLeaseExpiresAt,
            updatedAt: nowIso,
          })
          .where(
            and(
              eq(scheduledRuns.organizationId, ctx.organizationId),
              eq(scheduledRuns.id, run.id),
            ),
          )
          .returning();
        return scheduledRunView(resumedRun!);
      }

      if (input.pausedForApproval) {
        const [pausedRun] = await ctx.tx
          .update(scheduledRuns)
          .set({
            status: "paused_approval",
            approvalId: input.approvalId ?? run.approvalId ?? null,
            leaseExpiresAt: null,
            updatedAt: nowIso,
          })
          .where(
            and(
              eq(scheduledRuns.organizationId, ctx.organizationId),
              eq(scheduledRuns.id, run.id),
            ),
          )
          .returning();
        await ctx.tx
          .update(scheduledJobs)
          .set({
            lastRunAt: nowIso,
            lastOutcome: "paused_approval",
            updatedAt: nowIso,
          })
          .where(
            and(
              eq(scheduledJobs.organizationId, ctx.organizationId),
              eq(scheduledJobs.id, job.id),
            ),
          );
        return scheduledRunView(pausedRun!);
      }

      const effectiveExitCode =
        input.exitCode !== undefined && input.exitCode !== null
          ? input.exitCode
          : input.error
            ? 1
            : 0;
      const gate = parseGatekeeperOutput(
        effectiveExitCode,
        input.stdout ?? "",
        job.agentId,
      );

      if (run.status === "paused_approval" && gate.outcome !== "failed") {
        if (!run.approvalId) {
          throw new ActionError(
            "CONFLICT",
            "Paused run is missing a checkpoint approvalId",
          );
        }
        const [settledApproval] = await ctx.tx
          .select({
            action: workspaceApprovals.action,
            status: workspaceApprovals.status,
            checkpointState: workspaceApprovals.checkpointState,
          })
          .from(workspaceApprovals)
          .where(
            and(
              eq(workspaceApprovals.organizationId, ctx.organizationId),
              eq(workspaceApprovals.id, run.approvalId),
            ),
          )
          .for("update");
        const approvalReady =
          settledApproval?.status === "approved" &&
          (settledApproval.action !== RUNNER_STEP_CHECKPOINT_ACTION ||
            settledApproval.checkpointState === "resumed");
        if (!approvalReady) {
          throw new ActionError(
            "CONFLICT",
            "Checkpoint approval must be approved and resumed before settling run",
          );
        }
      }

      let finalStatus: "succeeded" | "silent_tick" | "failed" = gate.outcome;
      let finalError: string | null =
        gate.outcome === "failed"
          ? (input.error?.trim() || `Exited with code ${effectiveExitCode}`).slice(
              0,
              4000,
            )
          : null;
      let agentRunId: string | null = run.agentRunId ?? null;

      if (gate.outcome === "succeeded" && gate.wakeAgent && job.agentId) {
        let hasAgentsTrigger = false;
        try {
          actions.get("agents.run.trigger");
          hasAgentsTrigger = true;
        } catch {
          hasAgentsTrigger = false;
        }

        if (hasAgentsTrigger) {
          const responsibleRole = await workspaceRole(
            ctx.tx,
            ctx.organizationId,
            job.responsibleMemberId,
          );
          const memberPermissions =
            responsibleRole && grants ? grants[responsibleRole] : null;
          if (
            job.ownerUserId !== job.responsibleMemberId ||
            responsibleRole !== "owner" ||
            !memberPermissions ||
            !memberPermissions.includes("agents:manage")
          ) {
            const forbiddenMsg =
              "Schedule responsible member is no longer an active owner with agents:manage permission";
            ctx.onAbort?.(async (abortTx) => {
              const failedAt = new Date().toISOString();
              await abortTx
                .update(scheduledRuns)
                .set({
                  status: "failed",
                  error: forbiddenMsg,
                  leaseToken: null,
                  leaseExpiresAt: null,
                  finishedAt: failedAt,
                  updatedAt: failedAt,
                })
                .where(
                  and(
                    eq(scheduledRuns.organizationId, ctx.organizationId),
                    eq(scheduledRuns.id, run.id),
                  ),
                );
              await abortTx
                .update(scheduledJobs)
                .set({
                  lastRunAt: failedAt,
                  lastOutcome: "failed",
                  updatedAt: failedAt,
                })
                .where(
                  and(
                    eq(scheduledJobs.organizationId, ctx.organizationId),
                    eq(scheduledJobs.id, job.id),
                  ),
                );
            });
            throw new ActionError("FORBIDDEN", forbiddenMsg);
          }
          try {
              const promptContext = await buildAgentPromptContext(
                ctx.tx,
                ctx.organizationId,
                scheduledJobView(job),
                run.scheduledFor,
                run.id,
                gate.prompt,
                gate.payload,
              );
              const triggerRef =
                job.threadMode === "persistent"
                  ? (job.threadKey ?? `schedule:${job.id}`)
                  : `schedule:${job.id}:${run.id}`;
              const triggered = (await ctx.tx.transaction(async (sp) =>
                actions.invoke(
                  "agents.run.trigger",
                  {
                    agentId: job.agentId,
                    triggerKind: "manual",
                    promptContext,
                    triggerRef,
                  },
                  {
                    organizationId: ctx.organizationId,
                    actor: {
                      kind: "user",
                      id: job.responsibleMemberId,
                      automation: {
                        id: job.id,
                        revisionId: job.id,
                      },
                    },
                    permissions: ["agents:manage"],
                    tx: sp,
                    [SCHEDULE_LINEAGE_CTX_SYMBOL]: {
                      scheduleId: job.id,
                      scheduleRunId: run.id,
                      scheduleDefinitionHash:
                        computeScheduleDefinitionHash(job),
                      triggerKind: toLineageTriggerKind(run.triggerKind),
                    } satisfies ScheduleLineageContext,
                  } as ActionContext,
                ),
              )) as { id?: string } | null;
              if (triggered && typeof triggered.id === "string") {
                agentRunId = triggered.id;
              }
            } catch (err) {
              finalStatus = "failed";
              finalError = sanitizeError(err);
            }
        }
      }

      const [finished] = await ctx.tx
        .update(scheduledRuns)
        .set({
          status: finalStatus,
          approvalId: input.approvalId ?? run.approvalId ?? null,
          agentRunId,
          exitCode: effectiveExitCode,
          stdoutSummary: gate.stdoutSummary,
          error: finalError,
          leaseToken: null,
          leaseExpiresAt: null,
          finishedAt: nowIso,
          updatedAt: nowIso,
        })
        .where(
          and(
            eq(scheduledRuns.organizationId, ctx.organizationId),
            eq(scheduledRuns.id, run.id),
          ),
        )
        .returning();

      await ctx.tx
        .update(scheduledJobs)
        .set({
          lastRunAt: nowIso,
          lastOutcome: finalStatus,
          updatedAt: nowIso,
        })
        .where(
          and(
            eq(scheduledJobs.organizationId, ctx.organizationId),
            eq(scheduledJobs.id, job.id),
          ),
        );

      return scheduledRunView(finished!);
    },
  });

  actions.register("automations", {
    name: "automations.schedule.renewPairedLease",
    description:
      "Paired desktop runner only: extend the active lease on a running paired_desktop scheduled run.",
    permission: "automations:paired",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: false,
    personalAiCallable: true,
    automationCallable: false,
    governanceExcluded: true,
    input: RenewPairedScheduledLeaseInput,
    output: RenewPairedScheduledLeaseOutput,
    touches: (input) => {
      const id = input.scheduleRunId ?? input.runId;
      return id
        ? [{ module: "automations", type: "scheduled_run", id }]
        : [];
    },
    validate: (input) => {
      if (!input.scheduleRunId && !input.runId) {
        throw new ActionError(
          "INVALID_INPUT",
          "scheduleRunId or runId is required",
        );
      }
      if (
        input.scheduleRunId &&
        input.runId &&
        input.scheduleRunId !== input.runId
      ) {
        throw new ActionError(
          "INVALID_INPUT",
          "scheduleRunId and runId must match when both are provided",
        );
      }
    },
    authorize: async (_, ctx) => void (await pairedCaller(ctx)),
    handler: async (input, ctx) => {
      const role = await pairedCaller(ctx);
      const scheduleRunId = input.scheduleRunId ?? input.runId;
      if (!scheduleRunId) {
        throw new ActionError(
          "INVALID_INPUT",
          "scheduleRunId or runId is required",
        );
      }
      const [run] = await ctx.tx
        .select()
        .from(scheduledRuns)
        .where(
          and(
            eq(scheduledRuns.organizationId, ctx.organizationId),
            eq(scheduledRuns.id, scheduleRunId),
          ),
        )
        .for("update");
      if (!run) {
        throw new ActionError("NOT_FOUND", "Scheduled run not found");
      }

      const [job] = await ctx.tx
        .select()
        .from(scheduledJobs)
        .where(
          and(
            eq(scheduledJobs.organizationId, ctx.organizationId),
            eq(scheduledJobs.id, run.scheduleId),
          ),
        )
        .for("update");
      if (!job) {
        throw new ActionError("NOT_FOUND", "Scheduled job not found");
      }
      if (!canAccessPairedJob(job, ctx.actor.id, role)) {
        throw new ActionError(
          "FORBIDDEN",
          "You do not own this paired desktop schedule",
        );
      }

      if (run.status !== "running") {
        throw new ActionError(
          "CONFLICT",
          `Scheduled run is ${run.status}, not running`,
        );
      }
      if (!run.leaseToken || run.leaseToken !== input.leaseToken) {
        throw new ActionError("CONFLICT", "Invalid or expired lease token");
      }

      const now = new Date();
      const existingExpiryMs = run.leaseExpiresAt
        ? Date.parse(run.leaseExpiresAt)
        : Number.NaN;
      if (Number.isNaN(existingExpiryMs) || existingExpiryMs <= now.getTime()) {
        throw new ActionError("CONFLICT", "Lease has already expired");
      }
      const nowIso = now.toISOString();
      const leaseExpiresAt = new Date(
        now.getTime() + input.leaseSeconds * 1000,
      ).toISOString();
      await ctx.tx
        .update(scheduledRuns)
        .set({
          leaseExpiresAt,
          updatedAt: nowIso,
        })
        .where(
          and(
            eq(scheduledRuns.organizationId, ctx.organizationId),
            eq(scheduledRuns.id, run.id),
          ),
        );

      return {
        scheduleRunId: run.id,
        leaseExpiresAt,
      };
    },
  });

  actions.register("automations", {
    name: "automations.schedule.dispatch",
    description:
      "Worker only: atomically claim due scheduled jobs and queued cloud runs.",
    permission: "automations:run",
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    personalAiCallable: false,
    automationCallable: false,
    governanceExcluded: true,
    input: DispatchInput,
    output: DispatchOutput,
    authorize: async (_, ctx) => service(ctx),
    handler: async (input, ctx) => {
      const now = new Date();
      const nowIso = now.toISOString();
      const cloudRuns: Array<{ run: ScheduledJobRun; job: ScheduledJob }> = [];
      let claimedCount = 0;

      // 1. Claim due enabled unpaused jobs and advance nextRunAt atomically.
      const dueIds = (await ctx.tx.execute(sql`
        select id
        from ${scheduledJobs}
        where organization_id = ${ctx.organizationId}
          and enabled = true
          and paused_at is null
          and next_run_at is not null
          and next_run_at <= ${nowIso}
        order by next_run_at asc, id asc
        limit ${input.limit}
        for update skip locked
      `)) as unknown as Array<{ id: string }>;

      for (const due of dueIds) {
        const [job] = await ctx.tx
          .select()
          .from(scheduledJobs)
          .where(
            and(
              eq(scheduledJobs.organizationId, ctx.organizationId),
              eq(scheduledJobs.id, due.id),
            ),
          );
        if (!job || !job.enabled || job.pausedAt !== null || !job.nextRunAt) {
          continue;
        }
        try {
          await ctx.tx.transaction(async (sp) => {
            const scheduledFor = job.nextRunAt!;
            const scheduledForMs = Date.parse(scheduledFor);
            const anchor = new Date(
              Math.max(
                now.getTime(),
                Number.isNaN(scheduledForMs) ? now.getTime() : scheduledForMs,
              ),
            );

            let nextRunAt: string | null = null;
            let nextEnabled: boolean = job.enabled;
            if (job.scheduleKind === "cron" && job.cronExpression) {
              nextRunAt = nextCronRunAt(
                job.cronExpression,
                job.timeZone,
                anchor,
              ).toISOString();
            } else {
              nextRunAt = null;
              nextEnabled = false;
            }

            const [updatedJob] = await sp
              .update(scheduledJobs)
              .set({
                nextRunAt,
                enabled: nextEnabled,
                updatedAt: nowIso,
              })
              .where(
                and(
                  eq(scheduledJobs.organizationId, ctx.organizationId),
                  eq(scheduledJobs.id, job.id),
                ),
              )
              .returning();

            const runId = randomUUID();
            const idempotencyKey = `cron:${job.id}:${scheduledFor}`;
            const isCloud = job.executionTarget === "cloud";
            const [insertedRun] = await sp
              .insert(scheduledRuns)
              .values({
                organizationId: ctx.organizationId,
                id: runId,
                scheduleId: job.id,
                idempotencyKey,
                triggerKind: "schedule",
                scheduledFor,
                mode: job.mode,
                executionTarget: job.executionTarget,
                status: isCloud ? "running" : "queued",
                agentRunId: null,
                approvalId: null,
                exitCode: null,
                stdoutSummary: null,
                error: null,
                leaseToken: null,
                leaseExpiresAt: isCloud
                  ? computeCloudLeaseExpiresAt(now, job.scriptConfigJson)
                  : new Date(now.getTime() + DEFAULT_PAIRED_LEASE_MS).toISOString(),
                startedAt: isCloud ? nowIso : null,
                finishedAt: null,
                createdAt: nowIso,
                updatedAt: nowIso,
              })
              .onConflictDoNothing({
                target: [
                  scheduledRuns.organizationId,
                  scheduledRuns.scheduleId,
                  scheduledRuns.idempotencyKey,
                ],
              })
              .returning();

            if (insertedRun) {
              claimedCount += 1;
              ctx.touch?.({
                module: "automations",
                type: "scheduled_run",
                id: insertedRun.id,
              });
              if (isCloud && updatedJob) {
                cloudRuns.push({
                  run: scheduledRunView(insertedRun),
                  job: scheduledJobView(updatedJob),
                });
              }
            }
          });
        } catch (err) {
          await ctx.tx
            .update(scheduledJobs)
            .set({
              enabled: false,
              pausedAt: nowIso,
              pausedReason: sanitizeError(err).slice(0, 500),
              nextRunAt: null,
              updatedAt: nowIso,
            })
            .where(
              and(
                eq(scheduledJobs.organizationId, ctx.organizationId),
                eq(scheduledJobs.id, job.id),
              ),
            );
        }
      }

      // 2. Claim manually queued cloud runs.
      const queuedCloudIds = (await ctx.tx.execute(sql`
        select id
        from ${scheduledRuns}
        where organization_id = ${ctx.organizationId}
          and execution_target = 'cloud'
          and status = 'queued'
        order by created_at asc, id asc
        limit ${input.limit}
        for update skip locked
      `)) as unknown as Array<{ id: string }>;

      for (const item of queuedCloudIds) {
        const [existingRun] = await ctx.tx
          .select()
          .from(scheduledRuns)
          .where(
            and(
              eq(scheduledRuns.organizationId, ctx.organizationId),
              eq(scheduledRuns.id, item.id),
            ),
          );
        if (!existingRun) continue;
        const [jobRow] = await ctx.tx
          .select()
          .from(scheduledJobs)
          .where(
            and(
              eq(scheduledJobs.organizationId, ctx.organizationId),
              eq(scheduledJobs.id, existingRun.scheduleId),
            ),
          );
        if (!jobRow) continue;
        const [updatedRun] = await ctx.tx
          .update(scheduledRuns)
          .set({
            status: "running",
            leaseExpiresAt: computeCloudLeaseExpiresAt(
              now,
              jobRow.scriptConfigJson,
            ),
            startedAt: sql`coalesce(${scheduledRuns.startedAt}, ${nowIso})`,
            updatedAt: nowIso,
          })
          .where(
            and(
              eq(scheduledRuns.organizationId, ctx.organizationId),
              eq(scheduledRuns.id, item.id),
            ),
          )
          .returning();
        if (!updatedRun) continue;
        claimedCount += 1;
        cloudRuns.push({
          run: scheduledRunView(updatedRun),
          job: scheduledJobView(jobRow),
        });
      }

      return { claimedCount, cloudRuns };
    },
  });

  actions.register("automations", {
    name: "automations.schedule.sweep",
    description:
      "Worker only: settle cloud runs, expire unclaimed paired_desktop leases as skipped_offline, and fail abandoned checkpoint runs.",
    permission: "automations:run",
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    personalAiCallable: false,
    automationCallable: false,
    governanceExcluded: true,
    input: SweepInput,
    output: SweepOutput,
    authorize: async (_, ctx) => service(ctx),
    handler: async (input, ctx) => {
      const nowIso = new Date().toISOString();
      let settledCount = 0;
      let expiredCount = 0;

      for (const settlement of input.settlements) {
        const [updatedRun] = await ctx.tx
          .update(scheduledRuns)
          .set({
            status: settlement.status,
            agentRunId: settlement.agentRunId ?? null,
            exitCode: settlement.exitCode ?? null,
            stdoutSummary: settlement.stdoutSummary ?? null,
            error: settlement.error ?? null,
            leaseToken: null,
            leaseExpiresAt: null,
            finishedAt: nowIso,
            updatedAt: nowIso,
          })
          .where(
            and(
              eq(scheduledRuns.organizationId, ctx.organizationId),
              eq(scheduledRuns.id, settlement.runId),
            ),
          )
          .returning();
        if (updatedRun) {
          settledCount += 1;
          await ctx.tx
            .update(scheduledJobs)
            .set({
              lastRunAt: nowIso,
              lastOutcome: settlement.status,
              updatedAt: nowIso,
            })
            .where(
              and(
                eq(scheduledJobs.organizationId, ctx.organizationId),
                eq(scheduledJobs.id, updatedRun.scheduleId),
              ),
            );
        }
      }

      // Expire unclaimed or stale paired_desktop runs past leaseExpiresAt.
      const expiredRows = await ctx.tx
        .update(scheduledRuns)
        .set({
          status: "skipped_offline",
          leaseToken: null,
          leaseExpiresAt: null,
          finishedAt: nowIso,
          error: "Paired desktop runner offline or lease expired",
          updatedAt: nowIso,
        })
        .where(
          and(
            eq(scheduledRuns.organizationId, ctx.organizationId),
            eq(scheduledRuns.executionTarget, "paired_desktop"),
            inArray(scheduledRuns.status, ["queued", "running"]),
            sql`${scheduledRuns.leaseExpiresAt} is not null and ${scheduledRuns.leaseExpiresAt} <= ${nowIso}`,
          ),
        )
        .returning({
          id: scheduledRuns.id,
          scheduleId: scheduledRuns.scheduleId,
        });

      for (const expired of expiredRows) {
        expiredCount += 1;
        await ctx.tx
          .update(scheduledJobs)
          .set({
            lastRunAt: nowIso,
            lastOutcome: "skipped_offline",
            updatedAt: nowIso,
          })
          .where(
            and(
              eq(scheduledJobs.organizationId, ctx.organizationId),
              eq(scheduledJobs.id, expired.scheduleId),
            ),
          );
      }

      // Expire stale running cloud runs past leaseExpiresAt to failed.
      const expiredCloudRows = await ctx.tx
        .update(scheduledRuns)
        .set({
          status: "failed",
          leaseToken: null,
          leaseExpiresAt: null,
          finishedAt: nowIso,
          error: "Cloud scheduled run lease expired",
          updatedAt: nowIso,
        })
        .where(
          and(
            eq(scheduledRuns.organizationId, ctx.organizationId),
            eq(scheduledRuns.executionTarget, "cloud"),
            eq(scheduledRuns.status, "running"),
            sql`${scheduledRuns.leaseExpiresAt} is not null and ${scheduledRuns.leaseExpiresAt} <= ${nowIso}`,
          ),
        )
        .returning({
          id: scheduledRuns.id,
          scheduleId: scheduledRuns.scheduleId,
        });

      for (const expired of expiredCloudRows) {
        expiredCount += 1;
        await ctx.tx
          .update(scheduledJobs)
          .set({
            lastRunAt: nowIso,
            lastOutcome: "failed",
            updatedAt: nowIso,
          })
          .where(
            and(
              eq(scheduledJobs.organizationId, ctx.organizationId),
              eq(scheduledJobs.id, expired.scheduleId),
            ),
          );
      }

      // Mark paused_approval runs whose checkpoint approval was rejected, vetoed, or expired as failed.
      const rejectedPaused = await ctx.tx
        .select({
          runId: scheduledRuns.id,
          scheduleId: scheduledRuns.scheduleId,
          approvalStatus: workspaceApprovals.status,
        })
        .from(scheduledRuns)
        .innerJoin(
          workspaceApprovals,
          and(
            eq(workspaceApprovals.organizationId, scheduledRuns.organizationId),
            sql`${workspaceApprovals.id} = ${scheduledRuns.approvalId}::text`,
          ),
        )
        .where(
          and(
            eq(scheduledRuns.organizationId, ctx.organizationId),
            eq(scheduledRuns.status, "paused_approval"),
            inArray(workspaceApprovals.status, ["rejected", "vetoed", "expired"]),
          ),
        );

      for (const row of rejectedPaused) {
        const failureReason =
          row.approvalStatus === "vetoed"
            ? "Checkpoint approval vetoed"
            : row.approvalStatus === "expired"
              ? "Checkpoint approval expired"
              : "Checkpoint approval rejected";
        const [failedRun] = await ctx.tx
          .update(scheduledRuns)
          .set({
            status: "failed",
            error: failureReason,
            leaseToken: null,
            leaseExpiresAt: null,
            finishedAt: nowIso,
            updatedAt: nowIso,
          })
          .where(
            and(
              eq(scheduledRuns.organizationId, ctx.organizationId),
              eq(scheduledRuns.id, row.runId),
              eq(scheduledRuns.status, "paused_approval"),
            ),
          )
          .returning();
        if (failedRun) {
          settledCount += 1;
          await ctx.tx
            .update(scheduledJobs)
            .set({
              lastRunAt: nowIso,
              lastOutcome: "failed",
              updatedAt: nowIso,
            })
            .where(
              and(
                eq(scheduledJobs.organizationId, ctx.organizationId),
                eq(scheduledJobs.id, row.scheduleId),
              ),
            );
        }
      }

      return { settledCount, expiredCount };
    },
  });
}

export function registerScheduledJobWorker(options: {
  workers?: WorkerLoopRegistry;
  grants?: ScheduleRolePermissions;
}) {
  const { workers, grants } = options;
  if (!workers) return;

  workers.register("automations", {
    id: "scheduled-jobs",
    description:
      "Dispatch due cron and one-shot scheduled jobs and sweep expired paired-runner leases.",
    idleIntervalMs: 5000,
    busyIntervalMs: 250,
    wakeActions: [
      "automations.schedule.create",
      "automations.schedule.update",
      "automations.schedule.pause",
      "automations.schedule.resume",
      "automations.schedule.trigger",
      "automations.schedule.delete",
      "workspace.approval.approve",
      "workspace.approval.reject",
      "workspace.approval.veto",
      "workspace.approval.runNow",
      "workspace.approval.expireSweep",
      "workspace.approval.expired",
    ],
    nextWakeAt: ({ db, organizationId }) =>
      nextScheduledJobWakeAt({ db, organizationId }),
    runOnce: ({ db, runtime, ports, organizationId, signal }) =>
      runScheduledJobsOnce(
        { db, runtime, ports, ...(grants ? { grants } : {}) },
        organizationId,
        signal,
      ),
  });
}

export async function runScheduledJobsOnce(
  context: {
    readonly db: Db;
    readonly runtime: ActionRuntime;
    readonly ports: PortRegistry;
    readonly grants?: ScheduleRolePermissions;
  },
  organizationId: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const nextWake = await nextScheduledJobWakeAt({
    db: context.db,
    organizationId,
  });
  if (!nextWake || nextWake.getTime() > Date.now()) {
    const [rejectedCheck] = await context.db
      .select({ id: scheduledRuns.id })
      .from(scheduledRuns)
      .innerJoin(
        workspaceApprovals,
        and(
          eq(workspaceApprovals.organizationId, scheduledRuns.organizationId),
          sql`${workspaceApprovals.id} = ${scheduledRuns.approvalId}::text`,
        ),
      )
      .where(
        and(
          eq(scheduledRuns.organizationId, organizationId),
          eq(scheduledRuns.status, "paused_approval"),
          inArray(workspaceApprovals.status, ["rejected", "vetoed", "expired"]),
        ),
      )
      .limit(1);
    if (!rejectedCheck) {
      return false;
    }
  }

  const workerPrincipal: Principal = {
    organizationId,
    actor: { kind: "service", id: serviceId },
    permissions: ["automations:run"],
  };

  const dispatched = DispatchOutput.parse(
    await context.runtime.execute(
      "automations.schedule.dispatch",
      {},
      workerPrincipal,
      `automations:dispatch:${randomUUID()}`,
    ),
  );

  const triggerAgentForJob = async (
    job: ScheduledJob,
    run: ScheduledJobRun,
    overridePrompt?: string,
    payload?: unknown,
  ): Promise<string> => {
    const role = await workspaceRole(
      context.db,
      organizationId,
      job.responsibleMemberId,
    );
    const permissions = role && context.grants ? context.grants[role] : null;
    if (
      role !== "owner" ||
      !permissions ||
      !permissions.includes("agents:manage")
    ) {
      throw new ActionError(
        "FORBIDDEN",
        "Schedule responsible member is no longer an active owner with agents:manage permission",
      );
    }
    const promptContext = await buildAgentPromptContext(
      context.db,
      organizationId,
      job,
      run.scheduledFor,
      run.id,
      overridePrompt,
      payload,
    );
    const triggerRef =
      job.threadMode === "persistent"
        ? (job.threadKey ?? `schedule:${job.id}`)
        : `schedule:${job.id}:${run.id}`;
    const agentRun = (await context.runtime.execute(
      "agents.run.trigger",
      {
        agentId: job.agentId,
        triggerKind: "manual",
        promptContext,
        triggerRef,
      },
      {
        organizationId,
        actor: {
          kind: "user",
          id: job.responsibleMemberId,
          automation: {
            id: job.id,
            revisionId: job.id,
          },
        },
        permissions: ["agents:manage"],
        [SCHEDULE_LINEAGE_CTX_SYMBOL]: {
          scheduleId: job.id,
          scheduleRunId: run.id,
          scheduleDefinitionHash: computeScheduleDefinitionHash(job),
          triggerKind: toLineageTriggerKind(run.triggerKind),
        } satisfies ScheduleLineageContext,
      } as Principal,
      `schedule-agent:${run.id}`,
    )) as { id: string };
    return agentRun.id;
  };

  const settlements: Array<z.infer<typeof SettlementItem>> = [];

  for (const { run, job } of dispatched.cloudRuns) {
    if (signal?.aborted) {
      settlements.push({
        runId: run.id,
        status: "failed",
        error: "Worker aborted before run completed",
      });
      continue;
    }
    if (job.mode === "agent") {
      if (!job.agentId) {
        settlements.push({
          runId: run.id,
          status: "failed",
          error: "Scheduled job has mode=agent without agentId",
        });
        continue;
      }
      try {
        const agentRunId = await triggerAgentForJob(job, run);
        settlements.push({
          runId: run.id,
          status: "succeeded",
          agentRunId,
        });
      } catch (err) {
        settlements.push({
          runId: run.id,
          status: "failed",
          error: sanitizeError(err),
        });
      }
      continue;
    }

    // mode === "script" on cloud target
    const scriptRunner = context.ports.get(ScriptRunnerPort);
    if (!scriptRunner) {
      settlements.push({
        runId: run.id,
        status: "failed",
        error: "No cloud script sandbox configured",
      });
      continue;
    }

    try {
      const output = await scriptRunner.run({
        organizationId,
        scheduleId: job.id,
        scheduleRunId: run.id,
        scriptConfig: job.scriptConfig ?? { timeoutMs: 60_000 },
        prompt: job.prompt,
        ...(signal ? { signal } : {}),
      });
      const gate = parseGatekeeperOutput(
        output.exitCode,
        output.stdout,
        job.agentId,
      );
      if (gate.outcome === "silent_tick") {
        settlements.push({
          runId: run.id,
          status: "silent_tick",
          exitCode: output.exitCode,
          stdoutSummary: gate.stdoutSummary,
        });
      } else if (gate.outcome === "failed") {
        settlements.push({
          runId: run.id,
          status: "failed",
          exitCode: output.exitCode,
          stdoutSummary: gate.stdoutSummary,
          error: (
            output.stderr?.trim() || `Exited with code ${output.exitCode}`
          ).slice(0, 4000),
        });
      } else if (gate.wakeAgent && job.agentId) {
        const agentRunId = await triggerAgentForJob(
          job,
          run,
          gate.prompt,
          gate.payload,
        );
        settlements.push({
          runId: run.id,
          status: "succeeded",
          agentRunId,
          exitCode: output.exitCode,
          stdoutSummary: gate.stdoutSummary,
        });
      } else {
        settlements.push({
          runId: run.id,
          status: "succeeded",
          exitCode: output.exitCode,
          stdoutSummary: gate.stdoutSummary,
        });
      }
    } catch (err) {
      settlements.push({
        runId: run.id,
        status: "failed",
        error: sanitizeError(err),
      });
    }
  }

  const swept = SweepOutput.parse(
    await context.runtime.execute(
      "automations.schedule.sweep",
      { settlements },
      workerPrincipal,
      `automations:sweep:${randomUUID()}`,
    ),
  );

  return (
    dispatched.claimedCount > 0 ||
    swept.settledCount > 0 ||
    swept.expiredCount > 0
  );
}
