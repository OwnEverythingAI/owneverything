import { z } from "zod";
import { ConfigurationRevision } from "./configuration.ts";
import { Id } from "./entities.ts";
import { definePort } from "./ports.ts";

/**
 * Typed automations (ADR 0043): one published event, an AND-only list of
 * field comparisons over its payload, and one public action whose input is
 * built from payload fields and literals. There is no expression language,
 * branching, chaining or templating. Anything more is a plugin.
 */
export const automationsConfigurationKey = "automations.rules";

/** A top-level payload field or action input property name. */
export const AutomationField = z
  .string()
  .regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/, "expected a top-level field name");
export const AutomationLiteral = z.union([
  z.string().max(2000),
  z.number().finite(),
  z.boolean(),
  z.null(),
]);
export const AutomationCondition = z.union([
  z.strictObject({
    field: AutomationField,
    operator: z.enum(["equals", "notEquals"]),
    value: AutomationLiteral,
  }),
  z.strictObject({
    field: AutomationField,
    operator: z.enum(["greaterThan", "lessThan"]),
    value: z.number().finite(),
  }),
  z.strictObject({
    field: AutomationField,
    operator: z.literal("in"),
    values: z
      .array(z.union([z.string().max(2000), z.number().finite()]))
      .min(1)
      .max(50),
  }),
]);
export type AutomationCondition = z.infer<typeof AutomationCondition>;
/** One action input property, copied from a payload field or set to a literal. */
export const AutomationInputMapping = z.union([
  z.strictObject({ property: AutomationField, field: AutomationField }),
  z.strictObject({ property: AutomationField, value: AutomationLiteral }),
]);
export type AutomationInputMapping = z.infer<typeof AutomationInputMapping>;
const automationFields = {
  id: z.uuid(),
  name: z.string().trim().min(1).max(120),
  enabled: z.boolean(),
  event: z.string().min(1).max(200),
  conditions: z.array(AutomationCondition).max(10),
  action: z.string().min(1).max(200),
  input: z.array(AutomationInputMapping).max(30),
};
/** What a person edits. The server assigns the responsible member. */
export const AutomationDraft = z.strictObject(automationFields);
export type AutomationDraft = z.infer<typeof AutomationDraft>;
/** A published automation. It runs with the responsible member's current permissions. */
export const Automation = z.strictObject({
  ...automationFields,
  responsibleMemberId: Id,
});
export type Automation = z.infer<typeof Automation>;
const uniqueIds = (
  value: { automations: { id: string }[] },
  ctx: z.RefinementCtx,
) => {
  const ids = value.automations.map((a) => a.id);
  if (new Set(ids).size !== ids.length)
    ctx.addIssue({ code: "custom", message: "Automation IDs must be unique" });
};
export const AutomationsConfiguration = z
  .strictObject({ automations: z.array(Automation).max(50) })
  .superRefine(uniqueIds);
export type AutomationsConfiguration = z.infer<typeof AutomationsConfiguration>;
export const AutomationsDraft = z
  .strictObject({ automations: z.array(AutomationDraft).max(50) })
  .superRefine(uniqueIds);
export type AutomationsDraft = z.infer<typeof AutomationsDraft>;
export const PublishAutomations = z.strictObject({
  content: AutomationsDraft,
  expectedRevision: z.number().int().positive().nullable(),
});
export const RevertAutomations = z.strictObject({
  revisionId: z.uuid(),
  expectedRevision: z.number().int().positive().nullable(),
});

/** JSON types a field accepts, derived from its JSON Schema; empty means unknown. */
export const AutomationFieldInfo = z.object({
  name: z.string(),
  types: z.array(z.string()),
  required: z.boolean(),
});
export type AutomationFieldInfo = z.infer<typeof AutomationFieldInfo>;
export const AutomationCatalog = z.object({
  events: z.array(
    z.object({ type: z.string(), fields: z.array(AutomationFieldInfo) }),
  ),
  actions: z.array(
    z.object({
      name: z.string(),
      description: z.string(),
      permission: z.string(),
      mutation: z.boolean(),
      properties: z.array(AutomationFieldInfo),
    }),
  ),
});
export type AutomationCatalog = z.infer<typeof AutomationCatalog>;
export const AutomationPreview = z.object({
  valid: z.boolean(),
  /** The content that would be published, with responsible members assigned. */
  content: AutomationsConfiguration,
  automations: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      event: z.object({ type: z.string(), resolved: z.boolean() }),
      action: z.object({
        name: z.string(),
        resolved: z.boolean(),
        mutation: z.boolean().nullable(),
      }),
      conditions: z.array(
        z.object({ field: z.string(), resolved: z.boolean() }),
      ),
      input: z.array(
        z.object({
          property: z.string(),
          source: z.string(),
          resolved: z.boolean(),
        }),
      ),
      responsibleMember: z.object({
        id: z.string(),
        name: z.string().nullable(),
        permitted: z.boolean(),
      }),
      issues: z.array(z.string()),
    }),
  ),
});
export type AutomationPreview = z.infer<typeof AutomationPreview>;
export const AutomationRun = z.object({
  id: z.uuid(),
  automationId: z.uuid(),
  revisionId: z.uuid(),
  eventId: z.string(),
  eventType: z.string(),
  action: z.string(),
  responsibleMemberId: z.string(),
  outcome: z.enum(["succeeded", "failed"]),
  error: z.string().nullable(),
  attempts: z.number().int().positive(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type AutomationRun = z.infer<typeof AutomationRun>;
export const AutomationStats = z.object({
  automationId: z.uuid(),
  revisionId: z.uuid(),
  runs: z.number().int().nonnegative(),
  failures: z.number().int().nonnegative(),
  lastError: z.string().nullable(),
  lastRunAt: z.string().nullable(),
});
export const AutomationsState = z.object({
  current: ConfigurationRevision.nullable(),
  content: AutomationsConfiguration,
  history: z.array(ConfigurationRevision),
  stats: z.array(AutomationStats),
  members: z.array(z.object({ id: z.string(), name: z.string() })),
});

/**
 * One automation at a time (ADR 0075). The whole-list `publish` suits an
 * editor that already holds every rule. A caller that adds or changes one,
 * such as a member's AI client, names only that rule; the server publishes the
 * revision.
 */
const EventName = z
  .string()
  .min(1)
  .max(200)
  .describe("An event type from automations.event.list, such as crm.deal.won.");
const ActionName = z
  .string()
  .min(1)
  .max(200)
  .describe("An action name from automations.action.search, such as projects.task.create.");
const Conditions = z
  .array(AutomationCondition)
  .max(10)
  .describe(
    "Optional. The action runs only when every condition matches. Each compares one top-level field of the event.",
  );
const InputMappings = z
  .array(AutomationInputMapping)
  .max(30)
  .describe(
    "Builds the action's input. Each entry sets one top-level property from an event field ({property, field}) or to a fixed value ({property, value}). Set every required property.",
  );
const ExpectedRevision = z
  .number()
  .int()
  .positive()
  .describe("The revision that automations.automation.list returned.");

export const CreateAutomation = z.strictObject({
  name: automationFields.name,
  enabled: z.boolean().default(true),
  event: EventName,
  conditions: Conditions.default([]),
  action: ActionName,
  input: InputMappings.default([]),
});
export type CreateAutomation = z.infer<typeof CreateAutomation>;
/** Only the fields named change. */
export const UpdateAutomation = z.strictObject({
  id: z.uuid(),
  expectedRevision: ExpectedRevision,
  name: automationFields.name.optional(),
  enabled: z.boolean().optional(),
  event: EventName.optional(),
  conditions: Conditions.optional(),
  action: ActionName.optional(),
  input: InputMappings.optional(),
});
export type UpdateAutomation = z.infer<typeof UpdateAutomation>;
export const DeleteAutomation = z.strictObject({
  id: z.uuid(),
  expectedRevision: ExpectedRevision,
});
/** The rule as published and the revision that now holds it. */
export const PublishedAutomation = z.object({
  revision: z.number().int().positive(),
  automation: Automation,
});
export type PublishedAutomation = z.infer<typeof PublishedAutomation>;
export const DeletedAutomation = z.object({
  revision: z.number().int().positive(),
});
/** Published automations with who answers for each and how it ran in this revision. */
export const AutomationList = z.object({
  /** Null until something is published. Pass it as `expectedRevision`. */
  revision: z.number().int().positive().nullable(),
  automations: z.array(
    Automation.extend({
      /** Null when the responsible member has left the workspace. */
      responsibleMemberName: z.string().nullable(),
      runs: z.number().int().nonnegative(),
      failures: z.number().int().nonnegative(),
      lastError: z.string().nullable(),
    }),
  ),
});
export type AutomationList = z.infer<typeof AutomationList>;
export const AutomationEventList = z.object({
  events: AutomationCatalog.shape.events,
});
export const SearchAutomationActions = z.strictObject({
  query: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .describe('Words from the action you want, such as "create task" or "ticket".'),
  limit: z.number().int().min(1).max(50).default(10),
});
export const AutomationActionSearch = z.object({
  actions: AutomationCatalog.shape.actions,
  /** How many actions matched; more than `actions` holds when the limit cut it. */
  total: z.number().int().nonnegative(),
});

/**
 * A request an automation left in the Approvals Inbox (ADR 0078), as core
 * knows it: the rule, and the retry key its call carried.
 */
export interface AutomationApprovalRequest {
  readonly organizationId: string;
  readonly automationId: string;
  readonly retryKey: string | null;
  readonly allowMissingRetryKey?: boolean;
}
/**
 * Whether the rule that asked may still act. `ok` carries the rule's
 * responsible member and that member's permissions today.
 */
export type AutomationApprovalStanding =
  | {
      readonly ok: true;
      readonly responsibleMemberId: string;
      readonly permissions: readonly string[];
      readonly definitionHash?: string;
    }
  | { readonly ok: false; readonly reason: string };
export interface AutomationApprovalService {
  standing(
    db: unknown,
    request: AutomationApprovalRequest,
  ): Promise<AutomationApprovalStanding>;
}
/**
 * Core asks this before it runs an approved request from an automation, so a
 * rule that was removed, disabled or changed, or whose responsible member
 * lost access, cannot be approved into execution. Provided by the Automations
 * module; core refuses such an approval when nothing provides it.
 */
export const AutomationApprovalPort = definePort<AutomationApprovalService>(
  "automations.approval-standing",
  "experimental",
);

/**
 * Unified scheduled jobs (`cron` and one-shot `once`) running in either
 * `"agent"` or `"script"` mode on `"cloud"` or `"paired_desktop"` targets.
 */
export const ScheduledJobScheduleKind = z.enum(["cron", "once"]);
export type ScheduledJobScheduleKind = z.infer<typeof ScheduledJobScheduleKind>;

export const ScheduledJobMode = z.enum(["agent", "script"]);
export type ScheduledJobMode = z.infer<typeof ScheduledJobMode>;

export const ScheduledJobExecutionTarget = z.enum(["cloud", "paired_desktop"]);
export type ScheduledJobExecutionTarget = z.infer<
  typeof ScheduledJobExecutionTarget
>;

export const ScheduledJobThreadMode = z.enum(["fresh", "persistent"]);
export type ScheduledJobThreadMode = z.infer<typeof ScheduledJobThreadMode>;

export const ScheduledRunTriggerKind = z.enum(["schedule", "manual", "resume"]);
export type ScheduledRunTriggerKind = z.infer<typeof ScheduledRunTriggerKind>;

export const ScheduledRunStatus = z.enum([
  "queued",
  "running",
  "succeeded",
  "silent_tick",
  "paused_approval",
  "skipped_offline",
  "failed",
]);
export type ScheduledRunStatus = z.infer<typeof ScheduledRunStatus>;

export const ScheduledScriptStep = z.strictObject({
  stepIndex: z.number().int().nonnegative().optional(),
  title: z.string().trim().min(1).max(200),
  kind: z.enum(["script", "cli", "action"]),
  spec: z.record(z.string(), z.unknown()),
  requiresApproval: z.boolean().optional(),
});
export type ScheduledScriptStep = z.infer<typeof ScheduledScriptStep>;

export const ScheduledScriptConfig = z.strictObject({
  commandId: z.string().min(1).max(200).optional(),
  scriptPath: z.string().min(1).max(500).optional(),
  args: z.array(z.string().max(1000)).max(50).optional(),
  workingDir: z.string().max(500).optional(),
  timeoutMs: z.number().int().min(1000).max(3_600_000).default(60_000),
  steps: z.array(ScheduledScriptStep).max(50).optional(),
});
export type ScheduledScriptConfig = z.infer<typeof ScheduledScriptConfig>;

export const ScheduledJob = z.object({
  id: z.uuid(),
  name: z.string().trim().min(1).max(120),
  enabled: z.boolean(),
  pausedAt: z.string().nullable(),
  pausedReason: z.string().nullable(),
  scheduleKind: ScheduledJobScheduleKind,
  cronExpression: z.string().nullable(),
  timeZone: z.string(),
  runAt: z.string().nullable(),
  mode: ScheduledJobMode,
  executionTarget: ScheduledJobExecutionTarget,
  ownerUserId: z.string().nullable(),
  agentId: z.string().nullable(),
  threadMode: ScheduledJobThreadMode,
  threadKey: z.string().nullable(),
  prompt: z.string(),
  scriptConfig: ScheduledScriptConfig.nullable(),
  nextRunAt: z.string().nullable(),
  lastRunAt: z.string().nullable(),
  lastOutcome: z.string().nullable(),
  responsibleMemberId: z.string(),
  version: z.number().int().positive(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ScheduledJob = z.infer<typeof ScheduledJob>;

export const ScheduledJobRun = z.object({
  id: z.uuid(),
  scheduleId: z.uuid(),
  idempotencyKey: z.string(),
  triggerKind: ScheduledRunTriggerKind,
  scheduledFor: z.string(),
  mode: ScheduledJobMode,
  executionTarget: ScheduledJobExecutionTarget,
  status: ScheduledRunStatus,
  agentRunId: z.uuid().nullable(),
  approvalId: z.uuid().nullable(),
  exitCode: z.number().int().nullable(),
  stdoutSummary: z.string().nullable(),
  error: z.string().nullable(),
  leaseToken: z.uuid().nullable(),
  leaseExpiresAt: z.string().nullable(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ScheduledJobRun = z.infer<typeof ScheduledJobRun>;

export const ListScheduledJobs = z.strictObject({
  enabled: z.boolean().optional(),
  executionTarget: ScheduledJobExecutionTarget.optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
export type ListScheduledJobs = z.infer<typeof ListScheduledJobs>;

export const ScheduledJobList = z.object({
  schedules: z.array(ScheduledJob),
});
export type ScheduledJobList = z.infer<typeof ScheduledJobList>;

export const CreateScheduledJob = z.strictObject({
  name: z.string().trim().min(1).max(120),
  enabled: z.boolean().default(true),
  scheduleKind: ScheduledJobScheduleKind,
  cronExpression: z.string().trim().min(1).max(120).optional(),
  timeZone: z.string().trim().min(1).max(100).default("UTC"),
  runAt: z.iso.datetime().optional(),
  delaySeconds: z.number().int().positive().max(31_536_000).optional(),
  mode: ScheduledJobMode,
  executionTarget: ScheduledJobExecutionTarget.default("cloud"),
  ownerUserId: z.string().min(1).max(200).optional(),
  agentId: z.string().min(1).max(200).optional(),
  threadMode: ScheduledJobThreadMode.default("fresh"),
  threadKey: z.string().min(1).max(200).optional(),
  prompt: z.string().max(10_000).default(""),
  scriptConfig: ScheduledScriptConfig.optional(),
});
export type CreateScheduledJob = z.infer<typeof CreateScheduledJob>;

export const UpdateScheduledJob = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive(),
  name: z.string().trim().min(1).max(120).optional(),
  enabled: z.boolean().optional(),
  scheduleKind: ScheduledJobScheduleKind.optional(),
  cronExpression: z.string().trim().min(1).max(120).nullable().optional(),
  timeZone: z.string().trim().min(1).max(100).optional(),
  runAt: z.iso.datetime().nullable().optional(),
  delaySeconds: z.number().int().positive().max(31_536_000).optional(),
  mode: ScheduledJobMode.optional(),
  executionTarget: ScheduledJobExecutionTarget.optional(),
  ownerUserId: z.string().min(1).max(200).nullable().optional(),
  agentId: z.string().min(1).max(200).nullable().optional(),
  threadMode: ScheduledJobThreadMode.optional(),
  threadKey: z.string().min(1).max(200).nullable().optional(),
  prompt: z.string().max(10_000).optional(),
  scriptConfig: ScheduledScriptConfig.nullable().optional(),
});
export type UpdateScheduledJob = z.infer<typeof UpdateScheduledJob>;

export const PauseScheduledJob = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive(),
  reason: z.string().trim().max(500).optional(),
});
export type PauseScheduledJob = z.infer<typeof PauseScheduledJob>;

export const ResumeScheduledJob = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive(),
});
export type ResumeScheduledJob = z.infer<typeof ResumeScheduledJob>;

export const TriggerScheduledJob = z.strictObject({
  id: z.uuid(),
});
export type TriggerScheduledJob = z.infer<typeof TriggerScheduledJob>;

export const DeleteScheduledJob = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive(),
});
export type DeleteScheduledJob = z.infer<typeof DeleteScheduledJob>;

export const DeletedScheduledJob = z.object({
  id: z.uuid(),
  deleted: z.literal(true),
});
export type DeletedScheduledJob = z.infer<typeof DeletedScheduledJob>;

export const ListScheduledJobRuns = z.strictObject({
  scheduleId: z.uuid().optional(),
  runId: z.uuid().optional(),
  status: ScheduledRunStatus.optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
export type ListScheduledJobRuns = z.infer<typeof ListScheduledJobRuns>;

export const ScheduledJobRunList = z.object({
  runs: z.array(ScheduledJobRun),
});
export type ScheduledJobRunList = z.infer<typeof ScheduledJobRunList>;

export const ClaimPairedScheduledRuns = z.strictObject({
  limit: z.number().int().min(1).max(20).default(5),
  leaseSeconds: z.number().int().min(30).max(3600).default(300),
});
export type ClaimPairedScheduledRuns = z.infer<typeof ClaimPairedScheduledRuns>;

export const ClaimedPairedScheduledRun = z.object({
  run: ScheduledJobRun,
  job: ScheduledJob,
});
export type ClaimedPairedScheduledRun = z.infer<
  typeof ClaimedPairedScheduledRun
>;

export const ClaimPairedScheduledRunsResult = z.object({
  runs: z.array(ClaimedPairedScheduledRun),
});
export type ClaimPairedScheduledRunsResult = z.infer<
  typeof ClaimPairedScheduledRunsResult
>;

export const ReportPairedScheduledRun = z.strictObject({
  runId: z.uuid(),
  leaseToken: z.uuid(),
  exitCode: z.number().int().nullable().optional(),
  stdout: z.string().max(100_000).optional(),
  error: z.string().max(4000).optional(),
  approvalId: z.uuid().optional(),
  pausedForApproval: z.boolean().optional(),
  resumeAfterApproval: z.boolean().optional(),
});
export type ReportPairedScheduledRun = z.infer<typeof ReportPairedScheduledRun>;

export interface ScriptRunnerExecutionInput {
  readonly organizationId: string;
  readonly scheduleId: string;
  readonly scheduleRunId: string;
  readonly scriptConfig: ScheduledScriptConfig;
  readonly prompt: string;
  readonly signal?: AbortSignal;
}

export interface ScriptRunnerExecutionOutput {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr?: string;
}

/**
 * Optional host-provided sandbox for executing `mode === "script"` scheduled
 * jobs on cloud targets. When unbound, cloud script schedules fail explicitly
 * with `"No cloud script sandbox configured"`.
 */
export interface ScriptRunnerService {
  run(input: ScriptRunnerExecutionInput): Promise<ScriptRunnerExecutionOutput>;
}

export const ScriptRunnerPort = definePort<ScriptRunnerService>(
  "automations.script-runner",
  "experimental",
);

export const SCHEDULE_LINEAGE_CTX_SYMBOL = Symbol.for(
  "owneverything.automations.scheduleLineage",
);

export interface ScheduleLineageContext {
  readonly scheduleId: string;
  readonly scheduleRunId: string;
  readonly scheduleDefinitionHash: string;
  readonly triggerKind: "cron" | "manual" | "resumed";
}

export interface ScheduleLineageLookupInput {
  readonly organizationId: string;
  readonly runId?: string | null;
  readonly scheduleId?: string | null;
}

export interface ScheduleLineageInfo {
  readonly scheduleId: string;
  readonly scheduleRunId?: string | null;
  readonly scheduleDefinitionHash: string;
  readonly triggerKind: "cron" | "manual" | "resumed";
  readonly responsibleMemberId: string;
  readonly agentId?: string | null;
}

export interface ScheduleLineageService {
  lookupRunLineage(
    db: unknown,
    input: ScheduleLineageLookupInput,
  ): Promise<ScheduleLineageInfo | null>;
}

/**
 * Resolves authoritative server-side schedule lineage for an agent run or
 * schedule invocation without crossing module boundaries (ADR 0002).
 */
export const ScheduleLineagePort = definePort<ScheduleLineageService>(
  "automations.schedule-lineage",
  "experimental",
);

export interface ScheduleStandingRequest {
  readonly organizationId: string;
  readonly scheduleId: string;
  readonly expectedDefinitionHash?: string | null;
  readonly allowOneShotDisabled?: boolean;
}

export type ScheduleStandingResult =
  | {
      readonly ok: true;
      readonly scheduleId: string;
      readonly scheduleDefinitionHash: string;
      readonly responsibleMemberId: string;
      readonly permissions: readonly string[];
      readonly agentId?: string | null;
    }
  | { readonly ok: false; readonly reason: string };

export interface ScheduleStandingService {
  standing(
    db: unknown,
    request: ScheduleStandingRequest,
  ): Promise<ScheduleStandingResult>;
  verifyPairedRunLease?(
    db: unknown,
    input: {
      organizationId: string;
      scheduleRunId: string;
      leaseToken: string;
      callerUserId: string;
    },
  ): Promise<
    | { ok: true; scheduleId: string; scheduleDefinitionHash: string }
    | { ok: false }
  >;
  lookupScheduledRunLineage?(
    db: unknown,
    input: { organizationId: string; scheduleRunId: string },
  ): Promise<{
    scheduleId: string;
    scheduleRunId: string;
    scheduleDefinitionHash: string;
    responsibleMemberId: string;
  } | null>;
}

/**
 * Verifies live standing and pinned definition hash for a scheduled job before
 * delegated trust or delayed approval execution proceeds (ADR 0002, ADR 0095).
 */
export const ScheduleStandingPort = definePort<ScheduleStandingService>(
  "automations.schedule-standing",
  "experimental",
);
