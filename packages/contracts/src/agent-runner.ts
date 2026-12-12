import { z } from "zod";
import { AgentAutonomyPolicy } from "./approvals.ts";
import { AgentProvider } from "./agent-management.ts";
import { AgentIdentityGrants, RegisteredAgentId } from "./agent-identities.ts";
import { defineEvent } from "./events.ts";
import { definePort } from "./ports.ts";

export const AgentRunnerKind = z.enum(["builtin", "webhook", "cli"]);
export type AgentRunnerKind = z.infer<typeof AgentRunnerKind>;

export const CliRunnerPreset = z.enum([
  "claude",
  "codex",
  "gemini",
  "ollama",
  "openclaw",
]);
export type CliRunnerPreset = z.infer<typeof CliRunnerPreset>;

export const AgentExecutionTarget = z.enum(["cloud", "paired_desktop"]);
export type AgentExecutionTarget = z.infer<typeof AgentExecutionTarget>;

export const AgentTriggerKind = z.enum(["event", "heartbeat", "mention", "manual"]);
export type AgentTriggerKind = z.infer<typeof AgentTriggerKind>;

export const AgentRunStatus = z.enum([
  "queued",
  "running",
  "completed",
  "failed",
  "cancelled",
  "uncertain",
  "paused",
]);
export type AgentRunStatus = z.infer<typeof AgentRunStatus>;

export const AgentRoleTemplateId = z.enum([
  "onboarding-coordinator",
  "support-triager",
  "engineering-pm",
  "sales-crm-assistant",
]);
export type AgentRoleTemplateId = z.infer<typeof AgentRoleTemplateId>;

/**
 * Linear-time glob matcher for EventBus patterns (exact, `*`, `prefix.*`, `a.*.b`).
 */
export function matchesEventPattern(pattern: string, eventType: string): boolean {
  const trimmed = pattern.trim();
  if (!trimmed || !eventType) return false;
  if (trimmed === "*") return true;
  if (!trimmed.includes("*")) return trimmed === eventType;

  const segments = trimmed.split("*");
  let cursor = 0;
  for (let i = 0; i < segments.length; i++) {
    const part = segments[i]!;
    if (i === 0 && !eventType.startsWith(part)) return false;
    if (i === segments.length - 1) {
      if (part && !eventType.endsWith(part)) return false;
      if (part && cursor > eventType.length - part.length) return false;
      return true;
    }
    const found = eventType.indexOf(part, cursor);
    if (found === -1) return false;
    cursor = found + part.length;
  }
  return true;
}

export const EventPattern = z
  .string()
  .trim()
  .min(1)
  .max(160)
  .regex(/^[a-zA-Z0-9._*-]+$/, "Event pattern may use letters, digits, dots, dashes, underscores, and *");

export const AgentTriggerRule = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("event"),
    pattern: EventPattern,
    enabled: z.boolean().default(true),
  }),
  z.strictObject({
    kind: z.literal("heartbeat"),
    intervalMinutes: z.number().int().min(1).max(10_080),
    prompt: z.string().trim().max(2000).default(""),
    enabled: z.boolean().default(true),
  }),
  z.strictObject({
    kind: z.literal("mention"),
    enabled: z.boolean().default(true),
  }),
]);
export type AgentTriggerRule = z.infer<typeof AgentTriggerRule>;

export const AgentRateLimits = z.strictObject({
  maxConcurrentRuns: z.number().int().min(1).max(20).default(2),
  maxRunsPerHour: z.number().int().min(1).max(1000).default(30),
  maxActionsPerRun: z.number().int().min(1).max(500).default(25),
  maxActionsPerHour: z.number().int().min(1).max(10_000).default(200),
});
export type AgentRateLimits = z.infer<typeof AgentRateLimits>;

export const AgentRunTrigger = z.strictObject({
  kind: AgentTriggerKind,
  ref: z.string().max(300).optional(),
  eventId: z.string().max(200).optional(),
  eventType: z.string().max(200).optional(),
  actorId: z.string().max(200).optional(),
  payload: z.unknown().optional(),
});
export type AgentRunTrigger = z.infer<typeof AgentRunTrigger>;

export const AgentRunRequest = z.strictObject({
  runId: z.uuid(),
  organizationId: z.string().min(1),
  agentId: RegisteredAgentId,
  attempt: z.number().int().positive(),
  runnerKind: AgentRunnerKind,
  trigger: AgentRunTrigger,
  instructions: z.string(),
  promptContext: z.string(),
  mcpUrl: z.string().url().optional(),
  runToken: z.string().min(1).optional(),
  connectionId: z.uuid().optional(),
  provider: AgentProvider.optional(),
  baseUrl: z.string().url().nullable().optional(),
  model: z.string().min(1).optional(),
  allowWebFetch: z.boolean().default(false),
  allowedActions: z.array(z.string()),
  permissions: z.array(z.string()),
  autonomyPolicy: AgentAutonomyPolicy,
  budgetRemainingMicroUsd: z.number().int().nonnegative().nullable(),
  rateLimits: AgentRateLimits,
  memoryScopes: z.array(z.string()).default(["workspace"]),
  deadlineAt: z.string(),
  webhookUrl: z.string().url().optional(),
  webhookSecret: z.string().optional(),
  webhookTimeoutMs: z.number().int().min(1000).max(120_000).optional(),
  cliPreset: CliRunnerPreset.optional(),
  cliWorkingDir: z.string().max(500).nullable().optional(),
  cliTimeoutMs: z.number().int().min(1000).max(600_000).optional(),
});
export type AgentRunRequest = z.infer<typeof AgentRunRequest>;

export const AgentRunUsage = z.strictObject({
  inputTokens: z.number().int().nonnegative().max(100_000_000).optional(),
  outputTokens: z.number().int().nonnegative().max(100_000_000).optional(),
  costMicroUsd: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  actionCalls: z.number().int().nonnegative().optional(),
  durationMs: z.number().int().nonnegative().optional(),
  selfReported: z.boolean().optional(),
});
export type AgentRunUsage = z.infer<typeof AgentRunUsage>;

export const AgentRunOutcome = z.strictObject({
  status: z.enum(["completed", "failed", "uncertain", "running"]),
  summary: z.string().max(20_000).optional(),
  pendingApprovalIds: z.array(z.string()).optional(),
  usage: AgentRunUsage.optional(),
  error: z
    .strictObject({
      code: z.string().max(120),
      message: z.string().max(4000),
    })
    .optional(),
});
export type AgentRunOutcome = z.infer<typeof AgentRunOutcome>;

export interface AgentRunner {
  readonly kind: AgentRunnerKind;
  execute(
    request: AgentRunRequest,
    options?: { signal?: AbortSignal },
  ): Promise<AgentRunOutcome>;
}

export const BuiltinAgentRunnerPort = definePort<AgentRunner>(
  "agents.runner.builtin",
  "experimental",
);
export const WebhookAgentRunnerPort = definePort<AgentRunner>(
  "agents.runner.webhook",
  "experimental",
);
export const CliAgentRunnerPort = definePort<AgentRunner>(
  "agents.runner.cli",
  "experimental",
);

export interface AgentActionQuotaCheck {
  organizationId: string;
  agentId: string;
  runId?: string;
  action: string;
  mutation: boolean;
}

export type AgentActionQuotaResult =
  | { allowed: true }
  | { allowed: false; reason: string };

export interface AgentActionRateLimitVerifier {
  consumeActionQuota(
    db: unknown,
    check: AgentActionQuotaCheck,
  ): Promise<AgentActionQuotaResult>;
}

export const AgentActionRateLimitPort = definePort<AgentActionRateLimitVerifier>(
  "agents.action-rate-limit",
  "experimental",
);

export const AgentRoleTemplate = z.object({
  id: AgentRoleTemplateId,
  name: z.string(),
  description: z.string(),
  defaultSlug: z.string(),
  suggestedApps: z.array(z.string()),
  defaultRunnerKind: AgentRunnerKind,
  systemInstructions: z.string(),
  defaultTriggers: z.array(AgentTriggerRule),
  permissions: z.array(z.string()),
  allowedActions: z.array(z.string()),
  autonomyPolicy: AgentAutonomyPolicy,
  memoryScopes: z.array(z.string()),
  budgets: z.object({
    monthlyMicroUsdCap: z.number().int().nonnegative().nullable(),
    maxConcurrentRuns: z.number().int().min(1).max(20),
    maxRunsPerHour: z.number().int().min(1).max(1000),
    maxActionsPerRun: z.number().int().min(1).max(500),
    maxActionsPerHour: z.number().int().min(1).max(10_000),
  }),
});
export type AgentRoleTemplate = z.infer<typeof AgentRoleTemplate>;

export const WebhookRunnerConfigView = z.object({
  url: z.string(),
  hasSecret: z.boolean(),
  timeoutMs: z.number().int(),
});

export const WebhookRunnerConfigInput = z.strictObject({
  url: z.string().trim().url().max(500),
  secret: z.string().trim().min(8).max(4096).optional(),
  clearSecret: z.boolean().optional(),
  timeoutMs: z.number().int().min(1000).max(120_000).default(15_000),
});

export const CliRunnerConfig = z.strictObject({
  preset: CliRunnerPreset,
  workingDir: z.string().trim().max(500).nullable().optional(),
  timeoutMs: z.number().int().min(1000).max(600_000).default(120_000),
});

export const AgentProfile = z.object({
  agentId: z.string(),
  runnerKind: AgentRunnerKind,
  executionTarget: AgentExecutionTarget.default("cloud"),
  roleTemplateId: AgentRoleTemplateId.nullable(),
  connectionId: z.uuid().nullable(),
  model: z.string().nullable(),
  systemInstructions: z.string(),
  triggers: z.array(AgentTriggerRule),
  memoryScopes: z.array(z.string()),
  permissions: z.array(z.string()),
  allowedActions: z.array(z.string()).nullable(),
  allowWebFetch: z.boolean(),
  webhookConfig: WebhookRunnerConfigView.nullable(),
  cliConfig: CliRunnerConfig.nullable(),
  monthlyMicroUsdCap: z.number().int().nonnegative().nullable(),
  maxConcurrentRuns: z.number().int().min(1).max(20),
  maxRunsPerHour: z.number().int().min(1).max(1000),
  maxActionsPerRun: z.number().int().min(1).max(500),
  maxActionsPerHour: z.number().int().min(1).max(10_000),
  pausedAt: z.string().nullable(),
  pausedReason: z.string().nullable(),
  lastHeartbeatAt: z.string().nullable(),
  nextHeartbeatAt: z.string().nullable(),
  version: z.number().int().positive(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type AgentProfile = z.infer<typeof AgentProfile>;

export const SaveAgentProfile = z.strictObject({
  agentId: RegisteredAgentId,
  expectedVersion: z.number().int().positive().nullable().optional(),
  runnerKind: AgentRunnerKind,
  executionTarget: AgentExecutionTarget.optional(),
  roleTemplateId: AgentRoleTemplateId.nullable().optional(),
  connectionId: z.uuid().nullable().optional(),
  model: z.string().trim().min(1).max(120).nullable().optional(),
  systemInstructions: z.string().max(16_000).default(""),
  triggers: z.array(AgentTriggerRule).max(25).default([]),
  memoryScopes: z.array(z.string().trim().min(1).max(60)).max(20).default(["workspace"]),
  permissions: z.array(z.string().trim().min(1).max(120)).max(100).default([]),
  allowedActions: z.array(z.string().trim().min(1).max(160)).max(200).nullable().optional(),
  allowWebFetch: z.boolean().default(false),
  webhookConfig: WebhookRunnerConfigInput.nullable().optional(),
  cliConfig: CliRunnerConfig.nullable().optional(),
  monthlyMicroUsdCap: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable().optional(),
  maxConcurrentRuns: z.number().int().min(1).max(20).default(2),
  maxRunsPerHour: z.number().int().min(1).max(1000).default(30),
  maxActionsPerRun: z.number().int().min(1).max(500).default(25),
  maxActionsPerHour: z.number().int().min(1).max(10_000).default(200),
});

export const InstantiateRoleTemplate = z.strictObject({
  templateId: AgentRoleTemplateId,
  agentId: RegisteredAgentId.optional(),
  name: z.string().trim().min(1).max(100).optional(),
  responsibleUserId: z.string().min(1).max(200),
  runnerKind: AgentRunnerKind.optional(),
  connectionId: z.uuid().nullable().optional(),
  model: z.string().trim().min(1).max(120).nullable().optional(),
  webhookConfig: WebhookRunnerConfigInput.nullable().optional(),
  cliConfig: CliRunnerConfig.nullable().optional(),
  grants: AgentIdentityGrants.optional(),
});

export const PauseAgentInput = z.strictObject({
  agentId: RegisteredAgentId,
  reason: z.string().trim().min(1).max(500).default("Paused by owner"),
});

export const ResumeAgentInput = z.strictObject({
  agentId: RegisteredAgentId,
});

export const AgentRun = z.object({
  id: z.uuid(),
  organizationId: z.string(),
  agentId: z.string(),
  runnerKind: AgentRunnerKind,
  executionTarget: AgentExecutionTarget.default("cloud"),
  triggerKind: AgentTriggerKind,
  triggerRef: z.string().nullable(),
  triggerEventId: z.string().nullable(),
  status: AgentRunStatus,
  attempt: z.number().int().positive(),
  promptContext: z.string(),
  summary: z.string().nullable(),
  errorMessage: z.string().nullable(),
  pendingApprovalIds: z.array(z.string()),
  actionCount: z.number().int().nonnegative(),
  maxActions: z.number().int().positive(),
  inputTokens: z.number().int().nonnegative().nullable(),
  outputTokens: z.number().int().nonnegative().nullable(),
  costMicroUsd: z.number().int().nonnegative().nullable(),
  usageSelfReported: z.boolean(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  createdBy: z.string(),
  version: z.number().int().positive(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type AgentRun = z.infer<typeof AgentRun>;

export const TriggerAgentRun = z.strictObject({
  agentId: RegisteredAgentId,
  triggerKind: z.enum(["manual", "mention"]).default("manual"),
  executionTarget: AgentExecutionTarget.optional(),
  promptContext: z.string().trim().min(1).max(16_000),
  triggerRef: z.string().trim().max(300).optional(),
});

export const ListAgentRuns = z.strictObject({
  agentId: RegisteredAgentId.optional(),
  status: AgentRunStatus.optional(),
  limit: z.number().int().min(1).max(100).default(50),
});

export const GetAgentRun = z.strictObject({
  runId: z.uuid(),
});

export const CancelAgentRun = z.strictObject({
  runId: z.uuid(),
});

export const CompleteAgentRun = z.strictObject({
  runId: z.uuid(),
  status: z.enum(["completed", "failed"]),
  summary: z.string().max(20_000).optional(),
  errorMessage: z.string().max(4000).optional(),
  usage: z
    .strictObject({
      inputTokens: z.number().int().min(0).max(100_000_000).optional(),
      outputTokens: z.number().int().min(0).max(100_000_000).optional(),
      costMicroUsd: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    })
    .optional(),
});

export const ClaimedRunPayload = z.object({
  run: AgentRun,
  request: z.object({
    runId: z.uuid(),
    organizationId: z.string(),
    agentId: z.string(),
    attempt: z.number().int(),
    runnerKind: z.enum(["builtin", "webhook", "cli"]),
    trigger: z.object({
      kind: z.enum(["event", "heartbeat", "mention", "manual"]),
      ref: z.string().optional(),
      eventId: z.string().optional(),
      eventType: z.string().optional(),
      actorId: z.string().optional(),
    }),
    instructions: z.string(),
    promptContext: z.string(),
    mcpUrl: z.string().optional(),
    connectionId: z.uuid().optional(),
    provider: AgentProvider.optional(),
    baseUrl: z.string().nullable().optional(),
    model: z.string().optional(),
    allowWebFetch: z.boolean(),
    allowedActions: z.array(z.string()),
    permissions: z.array(z.string()),
    autonomyPolicy: AgentAutonomyPolicy,
    budgetRemainingMicroUsd: z.number().nullable(),
    rateLimits: z.object({
      maxConcurrentRuns: z.number().int(),
      maxRunsPerHour: z.number().int(),
      maxActionsPerRun: z.number().int(),
      maxActionsPerHour: z.number().int(),
    }),
    memoryScopes: z.array(z.string()),
    deadlineAt: z.string(),
    webhookUrl: z.string().optional(),
    webhookTimeoutMs: z.number().int().optional(),
    cliPreset: CliRunnerPreset.optional(),
    cliWorkingDir: z.string().nullable().optional(),
    cliTimeoutMs: z.number().int().optional(),
  }),
});
export type ClaimedRunPayload = z.infer<typeof ClaimedRunPayload>;

export const ClaimedRunResult = z.object({
  claim: ClaimedRunPayload.nullable(),
  runToken: z.string().optional(),
  webhookSecret: z.string().optional(),
  leaseToken: z.uuid().optional(),
});
export type ClaimedRunResult = z.infer<typeof ClaimedRunResult>;

export const ClaimPairedAgentRun = z.strictObject({
  agentId: RegisteredAgentId.optional(),
  gatewayUrl: z.string().url().optional(),
  leaseSeconds: z.number().int().min(10).max(3600).optional(),
});
export type ClaimPairedAgentRun = z.infer<typeof ClaimPairedAgentRun>;

export const ReportPairedAgentRun = z.strictObject({
  runId: z.uuid(),
  leaseToken: z.uuid().optional(),
  status: z.enum(["completed", "failed", "uncertain"]),
  summary: z.string().max(20_000).optional(),
  errorMessage: z.string().max(4000).optional(),
  usage: z
    .strictObject({
      inputTokens: z.number().int().min(0).max(100_000_000).optional(),
      outputTokens: z.number().int().min(0).max(100_000_000).optional(),
      costMicroUsd: z
        .number()
        .int()
        .min(0)
        .max(Number.MAX_SAFE_INTEGER)
        .optional(),
    })
    .optional(),
});
export type ReportPairedAgentRun = z.infer<typeof ReportPairedAgentRun>;

export const agentRunnerEvents = [
  defineEvent(
    "agents.run.changed",
    z.strictObject({
      runId: z.uuid(),
      agentId: z.string(),
      status: AgentRunStatus,
      triggerKind: AgentTriggerKind,
      version: z.number().int().positive(),
    }),
  ),
  defineEvent(
    "agents.agent.paused",
    z.strictObject({
      agentId: z.string(),
      reason: z.string(),
      spentMicroUsd: z.number().int().nonnegative().optional(),
      capMicroUsd: z.number().int().nonnegative().optional(),
    }),
  ),
  defineEvent(
    "agents.agent.resumed",
    z.strictObject({
      agentId: z.string(),
    }),
  ),
] as const;
