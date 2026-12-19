import { z } from "zod";
import { ConfigurationRevision } from "./configuration.ts";
import { MailLane } from "./email.ts";
import { defineEvent } from "./events.ts";
import { definePort } from "./ports.ts";
import { RecordReference } from "./records.ts";

/**
 * Risk tiers governing agent autonomy and human approval interception (F18).
 */
export const ActionRiskTier = z.enum([
  "read",
  "internal_write",
  "external_effect",
  "admin",
]);
export type ActionRiskTier = z.infer<typeof ActionRiskTier>;

export const AutonomyDecision = z.enum(["auto", "approve", "deny"]);
export type AutonomyDecision = z.infer<typeof AutonomyDecision>;

export const ExternalToolApprovalMode = z.enum([
  "auto",
  "always_approve",
  "deny",
]);
export type ExternalToolApprovalMode = z.infer<typeof ExternalToolApprovalMode>;

export const AgentAutonomyPolicy = z.strictObject({
  read: AutonomyDecision.default("auto"),
  internal_write: AutonomyDecision.default("auto"),
  external_effect: AutonomyDecision.default("approve"),
  admin: AutonomyDecision.default("deny"),
  actionOverrides: z
    .record(z.string().min(1).max(120), AutonomyDecision)
    .default({}),
  toolApprovalOverrides: z
    .record(z.string().min(1).max(200), ExternalToolApprovalMode)
    .optional(),
});
export type AgentAutonomyPolicy = z.infer<typeof AgentAutonomyPolicy>;

export const DEFAULT_AGENT_AUTONOMY_POLICY: AgentAutonomyPolicy = {
  read: "auto",
  internal_write: "auto",
  external_effect: "approve",
  admin: "deny",
  actionOverrides: {},
};

/**
 * Returned by `ActionRuntime.execute` when an agent call hits an `"approve"`
 * autonomy policy gate instead of executing immediately.
 */
export const PendingApprovalOutcome = z.strictObject({
  status: z.literal("pending_approval"),
  approvalId: z.uuid(),
  autoRunsAt: z.iso.datetime().optional(),
});
export type PendingApprovalOutcome = z.infer<typeof PendingApprovalOutcome>;

export const ApprovalStatus = z.enum([
  "pending",
  "pending_veto",
  "approved",
  "rejected",
  "vetoed",
  "expired",
]);
export type ApprovalStatus = z.infer<typeof ApprovalStatus>;

export const ExecutionBasis = z.enum([
  "direct_human",
  "approval",
  "policy_grant",
  "veto_elapsed",
]);
export type ExecutionBasis = z.infer<typeof ExecutionBasis>;

export const CheckpointState = z.enum([
  "awaiting_approval",
  "ready_to_resume",
  "resumed",
  "abandoned",
]);
export type CheckpointState = z.infer<typeof CheckpointState>;

export const RunnerCheckpointStepKind = z.enum(["script", "cli", "action"]);
export type RunnerCheckpointStepKind = z.infer<typeof RunnerCheckpointStepKind>;

export const RunnerStepCheckpoint = z.strictObject({
  pipelineId: z.string().min(1).max(200),
  ownerUserId: z.string().min(1).max(200).optional(),
  scheduleId: z.uuid().optional(),
  scheduleRunId: z.uuid().optional(),
  stepIndex: z.number().int().nonnegative(),
  totalSteps: z.number().int().positive(),
  stepTitle: z.string().min(1).max(200),
  commandPreview: z.string().min(1).max(2000),
  workingDir: z.string().max(500).nullable().optional(),
  remainingSteps: z
    .array(
      z.strictObject({
        stepIndex: z.number().int().nonnegative(),
        title: z.string().min(1).max(200),
        kind: RunnerCheckpointStepKind,
        spec: z.record(z.string(), z.unknown()),
      }),
    )
    .max(50),
  resumeContext: z.record(z.string(), z.unknown()).default({}),
});
export type RunnerStepCheckpoint = z.infer<typeof RunnerStepCheckpoint>;

/**
 * What approving a held request will do, described by the action that was
 * requested (ADR 0080). It is read when the approval is opened, from the
 * records as they are now, and shown only to a reviewer who holds the
 * action's own permission. Every value is plain text.
 */
export const ApprovalSummary = z.object({
  /** The record to open for the full context. */
  record: RecordReference.nullable(),
  fields: z
    .array(
      z.object({ label: z.string().max(60), value: z.string().max(500) }),
    )
    .max(12),
  /** The start of any text that will leave the workspace. */
  excerpt: z.string().max(2000).nullable(),
  /** True when the text is longer than the excerpt. */
  excerptCut: z.boolean(),
  /** Why approving would fail or surprise, such as a draft edited since the request. */
  warning: z.string().max(300).nullable(),
});
export type ApprovalSummary = z.infer<typeof ApprovalSummary>;

export const RequesterKind = z.enum(["user", "personal_ai", "automation", "agent"]);
export type RequesterKind = z.infer<typeof RequesterKind>;

export const GovernanceCategory = z.enum([
  "external_send",
  "money_movement",
  "compliance",
  "destructive",
  "spend",
]);
export type GovernanceCategory = z.infer<typeof GovernanceCategory>;

export const ApproverEligibility = z.enum(["any_approver", "owner_only"]);
export type ApproverEligibility = z.infer<typeof ApproverEligibility>;

export const ApprovalOriginKind = z.enum([
  "interactive",
  "agent_run",
  "automation_rule",
  "schedule",
  "mcp",
  "personal_token",
]);
export type ApprovalOriginKind = z.infer<typeof ApprovalOriginKind>;

export const PolicyActorSelector = z.strictObject({
  actorKinds: z.array(RequesterKind).max(10).optional(),
  agentIds: z.array(z.string().min(1).max(200)).max(100).optional(),
  automationRuleIds: z.array(z.string().min(1).max(200)).max(100).optional(),
  scheduleIds: z.array(z.uuid()).max(100).optional(),
  personalTokenIds: z.array(z.string().min(1).max(200)).max(100).optional(),
});
export type PolicyActorSelector = z.infer<typeof PolicyActorSelector>;

export const InstalledExternalToolPin = z.strictObject({
  installationId: z.string().min(1).max(200),
  toolName: z.string().min(1).max(200),
  schemaHash: z.string().min(1).max(200),
});
export type InstalledExternalToolPin = z.infer<typeof InstalledExternalToolPin>;

export const ExtraCheckConditions = z.strictObject({
  minAmountMinor: z.number().int().nonnegative().optional(),
  currency: z.string().trim().min(3).max(8).optional(),
  minRecipients: z.number().int().positive().optional(),
  externalSendOnly: z.boolean().optional(),
});
export type ExtraCheckConditions = z.infer<typeof ExtraCheckConditions>;

export const ExtraCheckRule = z.strictObject({
  id: z.string().min(1).max(80),
  name: z.string().trim().min(1).max(120),
  enabled: z.boolean().default(true),
  governanceCategories: z.array(GovernanceCategory).max(10).optional(),
  modules: z.array(z.string().min(1).max(120)).max(100).optional(),
  actions: z.array(z.string().min(1).max(200)).max(200).optional(),
  installedExternalTools: z.array(InstalledExternalToolPin).max(100).optional(),
  actors: PolicyActorSelector.optional(),
  conditions: ExtraCheckConditions.optional(),
  effect: z.enum(["require_approval", "block"]),
  approverEligibility: ApproverEligibility.optional(),
  requireFourEyes: z.boolean().optional(),
  expiresAfterHours: z.number().int().min(1).max(720).optional(),
});
export type ExtraCheckRule = z.infer<typeof ExtraCheckRule>;

export const TrustGrantActor = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("personal_ai"),
    tokenId: z.string().min(1).max(200),
  }),
  z.strictObject({
    kind: z.literal("automation_rule"),
    ruleId: z.string().min(1).max(200),
    definitionHash: z.string().min(16).max(200).optional(),
  }),
  z.strictObject({
    kind: z.literal("agent"),
    agentId: z.string().min(1).max(200),
    scheduleId: z.uuid().optional(),
    scheduleDefinitionHash: z.string().min(16).max(200).optional(),
    triggerKind: z.enum(["cron", "manual", "resumed"]).optional(),
  }),
  z.strictObject({
    kind: z.literal("schedule"),
    scheduleId: z.uuid(),
    scheduleDefinitionHash: z.string().min(16).max(200),
  }),
]);
export type TrustGrantActor = z.infer<typeof TrustGrantActor>;

export const TrustGrantBudget = z.strictObject({
  maxExecutionsPerWindow: z.number().int().positive().optional(),
  windowHours: z.number().int().min(1).max(720).optional(),
  maxRecipientsPerExecution: z.number().int().positive().optional(),
  maxRecipientsPerWindow: z.number().int().positive().optional(),
  maxAmountMinorPerWindow: z.number().int().positive().optional(),
  currency: z.string().trim().min(3).max(8).optional(),
});
export type TrustGrantBudget = z.infer<typeof TrustGrantBudget>;

export const TrustGrantPinnedScope = z.strictObject({
  audienceDefinitionHash: z.string().min(16).max(200).optional(),
  senderIds: z.array(z.string().min(1).max(200)).max(50).optional(),
  allowedRecipientScope: z
    .enum(["workspace_members", "pinned_audience"])
    .optional(),
});
export type TrustGrantPinnedScope = z.infer<typeof TrustGrantPinnedScope>;

export const TrustGrantRule = z
  .strictObject({
    id: z.string().min(1).max(80),
    name: z.string().trim().min(1).max(120),
    enabled: z.boolean().default(true),
    actor: TrustGrantActor,
    action: z.string().min(1).max(200),
    mode: z.enum(["auto", "veto_window"]),
    vetoWindowMinutes: z.number().int().min(1).max(1440).optional(),
    duration: z.enum(["30d", "90d", "ongoing"]),
    expiresAt: z.iso.datetime().nullable(),
    promotedFromDuration: z.enum(["30d", "90d"]).optional(),
    promotedAt: z.iso.datetime().optional(),
    budget: TrustGrantBudget,
    pinnedScope: TrustGrantPinnedScope,
    createdByUserId: z.string().min(1).max(200),
  })
  .superRefine((rule, ctx) => {
    if ((rule.duration === "30d" || rule.duration === "90d") && !rule.expiresAt) {
      ctx.addIssue({
        code: "custom",
        path: ["expiresAt"],
        message:
          "Bounded trust grants (30d/90d) require an explicit expiresAt timestamp",
      });
    }
    if (rule.duration === "ongoing") {
      if (rule.expiresAt !== null) {
        ctx.addIssue({
          code: "custom",
          path: ["expiresAt"],
          message: "Ongoing trust grants must have expiresAt set to null",
        });
      }
      if (!rule.promotedFromDuration || !rule.promotedAt) {
        ctx.addIssue({
          code: "custom",
          path: ["duration"],
          message:
            "Ongoing trust grants must record promotedFromDuration and promotedAt from owner promotion",
        });
      }
    }
    if (rule.mode === "veto_window" && rule.vetoWindowMinutes === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["vetoWindowMinutes"],
        message: "veto_window grants require vetoWindowMinutes",
      });
    }
  });
export type TrustGrantRule = z.infer<typeof TrustGrantRule>;

export const ApprovalPolicyConfiguration = z.strictObject({
  /** Any AI-initiated external send requires human approval (overrides agent autonomy "auto"). */
  humanConfirmationForAiSends: z.boolean().default(true),
  /** Requester cannot approve their own request. Default OFF for solo-founder compatibility. */
  fourEyesApproval: z.boolean().default(false),
});
export type ApprovalPolicyConfiguration = z.infer<
  typeof ApprovalPolicyConfiguration
>;

export const DEFAULT_APPROVAL_POLICY: ApprovalPolicyConfiguration = {
  humanConfirmationForAiSends: true,
  fourEyesApproval: false,
};

export const ApprovalPolicyConfigurationV2 = z.strictObject({
  schemaVersion: z.literal(2).default(2),
  /** Any AI-initiated external send requires human approval (overrides agent autonomy "auto"). */
  humanConfirmationForAiSends: z.boolean().default(true),
  /** Requester cannot approve their own request. Default OFF for solo-founder compatibility. */
  fourEyesApproval: z.boolean().default(false),
  extraChecks: z.array(ExtraCheckRule).max(200).default([]),
  trustGrants: z.array(TrustGrantRule).max(200).default([]),
});
export type ApprovalPolicyConfigurationV2 = z.infer<
  typeof ApprovalPolicyConfigurationV2
>;

export const DEFAULT_APPROVAL_POLICY_V2: ApprovalPolicyConfigurationV2 = {
  schemaVersion: 2,
  humanConfirmationForAiSends: true,
  fourEyesApproval: false,
  extraChecks: [],
  trustGrants: [],
};

export const ApprovalPolicyDecisionLayer = z.enum([
  "excluded",
  "read_only",
  "explicit_deny",
  "disabled_identity",
  "schema_drift",
  "emergency_pause",
  "locked_floor",
  "extra_check_block",
  "extra_check_approval",
  "agent_ceiling",
  "external_tool_ceiling",
  "workspace_guardrail",
  "trust_grant",
  "default_allow",
]);
export type ApprovalPolicyDecisionLayer = z.infer<
  typeof ApprovalPolicyDecisionLayer
>;

export const ApprovalPolicyOutcome = z.enum([
  "allow",
  "require_approval",
  "veto_window",
  "block",
]);
export type ApprovalPolicyOutcome = z.infer<typeof ApprovalPolicyOutcome>;

export const ApprovalPolicyDecisionTrace = z.strictObject({
  outcome: ApprovalPolicyOutcome,
  matchedExtraCheckIds: z.array(z.string()),
  matchedGrantId: z.string().nullable(),
  decidingLayer: ApprovalPolicyDecisionLayer,
  requiredApproverRole: ApproverEligibility,
  requireFourEyes: z.boolean(),
  expiresAfterHours: z.number().int().positive().nullable().optional(),
  vetoWindowMinutes: z.number().int().positive().nullable().optional(),
  blockedReason: z.string().optional(),
  originalResponsibleUserIds: z.array(z.string().min(1)).optional(),
  requesterScheduleId: z.string().nullable().optional(),
  requesterScheduleDefinitionHash: z.string().nullable().optional(),
  requesterTriggerKind: z.enum(["cron", "manual", "resumed"]).nullable().optional(),
  requesterAutomationDefinitionHash: z.string().nullable().optional(),
  factsSnapshot: z.record(z.string(), z.unknown()),
});
export type ApprovalPolicyDecisionTrace = z.infer<
  typeof ApprovalPolicyDecisionTrace
>;

export const ApprovalRenderedPreview = z.strictObject({
  sender: z.string().max(320),
  recipient: z.string().max(320),
  subject: z.string().max(998),
  body: z.string().max(110000),
  bodyFormat: z.enum(["text", "html"]).default("text"),
  textBody: z.string().max(20000).nullable().optional(),
  mailLane: MailLane.optional(),
});
export type ApprovalRenderedPreview = z.infer<typeof ApprovalRenderedPreview>;

export const WorkspaceApproval = z.object({
  id: z.uuid(),
  agentId: z.string(),
  runId: z.string().nullable(),
  action: z.string(),
  riskTier: ActionRiskTier,
  input: z.unknown(),
  reason: z.string().nullable(),
  status: ApprovalStatus,
  version: z.number().int().positive(),
  requestedAt: z.iso.datetime(),
  resolvedBy: z.string().nullable(),
  resolvedAt: z.iso.datetime().nullable(),
  resolutionNote: z.string().nullable(),
  executionReceiptKey: z.string().nullable(),
  originalInput: z.unknown().nullable().optional(),
  editedBy: z.string().nullable().optional(),
  requesterKind: RequesterKind.optional(),
  requesterId: z.string().optional(),
  batchId: z.uuid().nullable().optional(),
  batchLabel: z.string().nullable().optional(),
  contentVersion: z.number().int().positive().optional(),
  fingerprint: z.string().optional(),
  externalSend: z.boolean().optional(),
  renderedPreview: ApprovalRenderedPreview.nullable().optional(),
  /** Present on `workspace.approval.get` for a pending request whose action describes itself. */
  summary: ApprovalSummary.nullable().optional(),
  /**
   * True for a pending request whose action describes itself. Such a request
   * is approved one at a time, after its summary was read: batch approval
   * refuses it.
   */
  reviewIndividually: z.boolean().optional(),
  /**
   * True on `workspace.approval.get` when the action describes itself, the
   * reviewer may see the description, and it could not be built. The reviewer
   * must check the request another way before approving.
   */
  summaryUnavailable: z.boolean().optional(),
  /** Present when the approval holds a resumable runner-step checkpoint. */
  checkpoint: RunnerStepCheckpoint.nullable().optional(),
  /** Lifecycle state of a resumable runner-step checkpoint. */
  checkpointState: CheckpointState.nullable().optional(),
  policyDecision: ApprovalPolicyDecisionTrace.nullable().optional(),
  requiredApproverRole: ApproverEligibility.nullable().optional(),
  requireFourEyes: z.boolean().optional(),
  expiresAt: z.iso.datetime().nullable().optional(),
  vetoExpiresAt: z.iso.datetime().nullable().optional(),
  reservationId: z.uuid().nullable().optional(),
  executionAuthorizationId: z.uuid().nullable().optional(),
  deliveryEscalationRequired: z.boolean().optional(),
  requestedByMemberId: z.string().nullable().optional(),
  originKind: ApprovalOriginKind.nullable().optional(),
  originRefId: z.string().nullable().optional(),
  redraftAttempt: z.number().int().min(0).max(2).optional(),
  redraftedFromApprovalId: z.uuid().nullable().optional(),
  redraftFeedback: z.string().max(1000).nullable().optional(),
});
export type WorkspaceApproval = z.infer<typeof WorkspaceApproval>;

export const WorkspaceApprovalPage = z.object({
  rows: z.array(WorkspaceApproval),
  nextAfter: z.string().nullable(),
});
export type WorkspaceApprovalPage = z.infer<typeof WorkspaceApprovalPage>;

export const ListWorkspaceApprovals = z.strictObject({
  status: ApprovalStatus.optional(),
  agentId: z.string().min(1).max(200).optional(),
  riskTier: ActionRiskTier.optional(),
  batchId: z.uuid().optional(),
  requesterKind: RequesterKind.optional(),
  needsMe: z.boolean().optional(),
  after: z.string().min(1).max(200).optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
export type ListWorkspaceApprovals = z.infer<typeof ListWorkspaceApprovals>;

export const GetWorkspaceApproval = z.strictObject({
  id: z.uuid(),
});
export type GetWorkspaceApproval = z.infer<typeof GetWorkspaceApproval>;

export const CountWorkspaceApprovals = z.strictObject({
  needsMe: z.boolean().optional(),
  limit: z.number().int().min(1).max(100).default(99),
});
export type CountWorkspaceApprovals = z.infer<typeof CountWorkspaceApprovals>;

export const WorkspaceApprovalPendingCount = z.object({
  pending: z.number().int().nonnegative(),
  more: z.boolean(),
});
export type WorkspaceApprovalPendingCount = z.infer<
  typeof WorkspaceApprovalPendingCount
>;

export const ApproveWorkspaceApproval = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive().optional(),
  note: z.string().trim().max(500).optional(),
  input: z.unknown().optional(),
});
export type ApproveWorkspaceApproval = z.infer<typeof ApproveWorkspaceApproval>;

export const VetoWorkspaceApproval = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive().optional(),
  note: z.string().trim().max(500).optional(),
});
export type VetoWorkspaceApproval = z.infer<typeof VetoWorkspaceApproval>;

export const RunNowWorkspaceApproval = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive().optional(),
  note: z.string().trim().max(500).optional(),
  input: z.unknown().optional(),
});
export type RunNowWorkspaceApproval = z.infer<typeof RunNowWorkspaceApproval>;

export const PauseTrustGrantInput = z.strictObject({
  grantId: z.string().min(1).max(200),
  reason: z.string().trim().min(1).max(500).optional(),
});
export type PauseTrustGrantInput = z.infer<typeof PauseTrustGrantInput>;

export const ResumeTrustGrantInput = z.strictObject({
  grantId: z.string().min(1).max(200),
});
export type ResumeTrustGrantInput = z.infer<typeof ResumeTrustGrantInput>;

export const TrustGrantStateView = z.object({
  grantId: z.string(),
  pausedAt: z.iso.datetime().nullable(),
  pauseReason: z.string().nullable(),
  autoPausedByBreaker: z.boolean(),
  revocationGeneration: z.number().int().positive(),
  lastCheckedInAt: z.iso.datetime().nullable(),
  lastCheckInAt: z.iso.datetime().nullable().optional(),
  nextCheckInDueAt: z.iso.datetime().nullable().optional(),
  degradedToVetoAt: z.iso.datetime().nullable().optional(),
  degradedReason: z.string().nullable().optional(),
  dormantExpiredAt: z.iso.datetime().nullable().optional(),
  lastExecutedAt: z.iso.datetime().nullable(),
  updatedAt: z.iso.datetime(),
});
export type TrustGrantStateView = z.infer<typeof TrustGrantStateView>;

export const CheckInTrustGrantInput = z.strictObject({
  grantId: z.string().min(1).max(200),
});
export type CheckInTrustGrantInput = z.infer<typeof CheckInTrustGrantInput>;

export const PromoteTrustGrantInput = z.strictObject({
  grantId: z.string().min(1).max(200),
  expectedRevision: z.number().int().positive().nullable().optional(),
});
export type PromoteTrustGrantInput = z.infer<typeof PromoteTrustGrantInput>;

export const ApprovalConsequenceReplayInput = z.strictObject({
  lookbackDays: z.number().int().min(1).max(90).default(30),
  action: z.string().min(1).max(200).optional(),
  grantId: z.string().min(1).max(200).optional(),
});
export type ApprovalConsequenceReplayInput = z.infer<
  typeof ApprovalConsequenceReplayInput
>;

export const ApprovalConsequenceReplayCounts = z.object({
  autoExecuted: z.number().int().nonnegative(),
  vetoAutoExecuted: z.number().int().nonnegative(),
  vetoed: z.number().int().nonnegative(),
  manualApproved: z.number().int().nonnegative(),
  rejected: z.number().int().nonnegative(),
  expired: z.number().int().nonnegative(),
  redrafted: z.number().int().nonnegative(),
  escalated: z.number().int().nonnegative(),
  pending: z.number().int().nonnegative(),
  pendingVeto: z.number().int().nonnegative(),
});
export type ApprovalConsequenceReplayCounts = z.infer<
  typeof ApprovalConsequenceReplayCounts
>;

export const ApprovalConsequenceReplayActionSummary = z.object({
  action: z.string(),
  total: z.number().int().nonnegative(),
  autoExecuted: z.number().int().nonnegative(),
  vetoAutoExecuted: z.number().int().nonnegative(),
  vetoed: z.number().int().nonnegative(),
  manualApproved: z.number().int().nonnegative(),
  rejected: z.number().int().nonnegative(),
  expired: z.number().int().nonnegative(),
  redrafted: z.number().int().nonnegative(),
  escalated: z.number().int().nonnegative(),
});
export type ApprovalConsequenceReplayActionSummary = z.infer<
  typeof ApprovalConsequenceReplayActionSummary
>;

export const ApprovalConsequenceReplayResult = z.object({
  lookbackDays: z.number().int().positive(),
  fromAt: z.iso.datetime(),
  toAt: z.iso.datetime(),
  totalEvaluated: z.number().int().nonnegative(),
  counts: ApprovalConsequenceReplayCounts,
  byAction: z.array(ApprovalConsequenceReplayActionSummary),
});
export type ApprovalConsequenceReplayResult = z.infer<
  typeof ApprovalConsequenceReplayResult
>;

export const ApprovalTrustDigestInput = z.strictObject({
  lookbackDays: z.number().int().min(1).max(90).default(7),
});
export type ApprovalTrustDigestInput = z.infer<typeof ApprovalTrustDigestInput>;

export const ApprovalTrustDigestResult = z.object({
  lookbackDays: z.number().int().positive(),
  fromAt: z.iso.datetime(),
  toAt: z.iso.datetime(),
  autoExecuted: z.number().int().nonnegative(),
  vetoAutoExecuted: z.number().int().nonnegative(),
  vetoed: z.number().int().nonnegative(),
  manualApproved: z.number().int().nonnegative(),
  rejected: z.number().int().nonnegative(),
  redrafted: z.number().int().nonnegative(),
  degradedOngoing: z.number().int().nonnegative(),
  dormantExpired: z.number().int().nonnegative(),
  pausedByBreaker: z.number().int().nonnegative(),
  topGrantedActions: z.array(
    z.object({
      action: z.string(),
      count: z.number().int().nonnegative(),
    }),
  ),
});
export type ApprovalTrustDigestResult = z.infer<
  typeof ApprovalTrustDigestResult
>;

export const ApprovalGrantSuggestionsInput = z.strictObject({
  lookbackDays: z.number().int().min(1).max(90).default(30),
  minApprovals: z.number().int().min(2).max(50).default(3),
});
export type ApprovalGrantSuggestionsInput = z.infer<
  typeof ApprovalGrantSuggestionsInput
>;

export const SuggestedTrustGrant = z.object({
  suggestionKey: z.string(),
  action: z.string(),
  requesterKind: RequesterKind,
  actor: TrustGrantActor,
  pinnedScope: TrustGrantPinnedScope,
  approvedCount: z.number().int().positive(),
  lastApprovedAt: z.iso.datetime(),
  suggestedMode: z.literal("veto_window"),
  suggestedVetoWindowMinutes: z.number().int().positive(),
  suggestedDuration: z.literal("30d"),
  suggestedBudget: TrustGrantBudget,
});
export type SuggestedTrustGrant = z.infer<typeof SuggestedTrustGrant>;

export const ApprovalGrantSuggestionsResult = z.object({
  suggestions: z.array(SuggestedTrustGrant),
});
export type ApprovalGrantSuggestionsResult = z.infer<
  typeof ApprovalGrantSuggestionsResult
>;

export const ListTrustGrantStatesResult = z.object({
  states: z.array(TrustGrantStateView),
});
export type ListTrustGrantStatesResult = z.infer<
  typeof ListTrustGrantStatesResult
>;

export const PersonalAiTokenMetadata = z.object({
  id: z.string(),
  label: z.string(),
  userId: z.string(),
  active: z.boolean(),
  expiresAt: z.iso.datetime().nullable(),
  revokedAt: z.iso.datetime().nullable(),
  lastUsedAt: z.iso.datetime().nullable(),
});
export type PersonalAiTokenMetadata = z.infer<typeof PersonalAiTokenMetadata>;

export const ListPersonalAiTokensResult = z.object({
  tokens: z.array(PersonalAiTokenMetadata),
});
export type ListPersonalAiTokensResult = z.infer<
  typeof ListPersonalAiTokensResult
>;

export const EditWorkspaceApproval = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive(),
  input: z.unknown(),
  note: z.string().trim().max(500).optional(),
});
export type EditWorkspaceApproval = z.infer<typeof EditWorkspaceApproval>;

export const RejectWorkspaceApproval = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive().optional(),
  note: z.string().trim().max(500).optional(),
  requestRedraft: z.boolean().optional(),
  redraftFeedback: z.string().trim().max(1000).optional(),
});
export type RejectWorkspaceApproval = z.infer<typeof RejectWorkspaceApproval>;

export const BatchApproveWorkspaceApprovals = z.strictObject({
  ids: z.array(z.uuid()).min(1).max(50),
  note: z.string().trim().max(500).optional(),
  expectedVersions: z
    .record(z.uuid(), z.number().int().positive())
    .optional(),
  expectedContentVersions: z
    .record(z.uuid(), z.number().int().positive())
    .optional(),
});
export type BatchApproveWorkspaceApprovals = z.infer<
  typeof BatchApproveWorkspaceApprovals
>;

export const BatchApproveResultItem = z.discriminatedUnion("ok", [
  z.object({
    id: z.uuid(),
    ok: z.literal(true),
    approval: WorkspaceApproval,
  }),
  z.object({
    id: z.uuid(),
    ok: z.literal(false),
    code: z.string(),
    message: z.string(),
  }),
]);
export type BatchApproveResultItem = z.infer<typeof BatchApproveResultItem>;

export const BatchApproveWorkspaceApprovalsResult = z.object({
  results: z.array(BatchApproveResultItem),
  approvedCount: z.number().int().nonnegative(),
  failedCount: z.number().int().nonnegative(),
});
export type BatchApproveWorkspaceApprovalsResult = z.infer<
  typeof BatchApproveWorkspaceApprovalsResult
>;

export const BatchRejectWorkspaceApprovals = z.strictObject({
  ids: z.array(z.uuid()).min(1).max(50),
  note: z.string().trim().max(500).optional(),
  expectedVersions: z
    .record(z.uuid(), z.number().int().positive())
    .optional(),
});
export type BatchRejectWorkspaceApprovals = z.infer<
  typeof BatchRejectWorkspaceApprovals
>;

export const BatchRejectWorkspaceApprovalsResult = z.object({
  results: z.array(BatchApproveResultItem),
  rejectedCount: z.number().int().nonnegative(),
  failedCount: z.number().int().nonnegative(),
});
export type BatchRejectWorkspaceApprovalsResult = z.infer<
  typeof BatchRejectWorkspaceApprovalsResult
>;

export const SetEmergencyPauseInput = z.strictObject({
  paused: z.boolean(),
});
export type SetEmergencyPauseInput = z.infer<typeof SetEmergencyPauseInput>;

export const EmergencyPauseState = z.strictObject({
  paused: z.boolean(),
  emergencyPausedAt: z.iso.datetime().nullable(),
  emergencyPausedBy: z.string().nullable(),
});
export type EmergencyPauseState = z.infer<typeof EmergencyPauseState>;

export const PublishApprovalPolicy = z.strictObject({
  content: ApprovalPolicyConfigurationV2,
  expectedRevision: z.number().int().positive().nullable(),
});
export type PublishApprovalPolicy = z.infer<typeof PublishApprovalPolicy>;

export const ApprovalPolicyState = z.strictObject({
  revision: z.number().int().positive().nullable(),
  content: ApprovalPolicyConfigurationV2,
  emergencyPause: EmergencyPauseState.optional(),
});
export type ApprovalPolicyState = z.infer<typeof ApprovalPolicyState>;

export const ListApprovalPolicyHistory = z.strictObject({
  limit: z.number().int().min(1).max(100).default(25),
  before: z.number().int().positive().optional(),
});
export type ListApprovalPolicyHistory = z.infer<typeof ListApprovalPolicyHistory>;

export const ApprovalPolicyHistoryPage = z.object({
  revisions: z.array(ConfigurationRevision),
  nextBefore: z.number().int().positive().nullable(),
});
export type ApprovalPolicyHistoryPage = z.infer<typeof ApprovalPolicyHistoryPage>;

export const RevertApprovalPolicy = z.strictObject({
  targetRevision: z.number().int().positive(),
  expectedRevision: z.number().int().positive().nullable(),
});
export type RevertApprovalPolicy = z.infer<typeof RevertApprovalPolicy>;

export const SimulateApprovalPolicy = z.strictObject({
  action: z.string().min(1).max(200),
  requesterKind: RequesterKind,
  agentId: z.string().min(1).max(200).optional(),
  automationRuleId: z.string().min(1).max(200).optional(),
  scheduleId: z.uuid().optional(),
  personalTokenId: z.string().min(1).max(200).optional(),
  externalTool: z
    .strictObject({
      appSlug: z.string().min(1).max(120),
      toolName: z.string().min(1).max(120),
    })
    .optional(),
  facts: z.record(z.string(), z.unknown()).optional(),
});
export type SimulateApprovalPolicy = z.infer<typeof SimulateApprovalPolicy>;

export const SimulateApprovalPolicyResult = z.object({
  decision: ApprovalPolicyDecisionTrace,
  eligibleApproversCount: z.number().int().nonnegative(),
  effectiveRole: z.enum(["owner", "editor", "none"]),
});
export type SimulateApprovalPolicyResult = z.infer<
  typeof SimulateApprovalPolicyResult
>;

export const ApprovalPolicyCatalogAction = z.object({
  name: z.string(),
  plugin: z.string(),
  description: z.string(),
  mutation: z.boolean(),
  riskTier: ActionRiskTier,
  externalSend: z.boolean(),
  alwaysRequireAgentApproval: z.boolean(),
  governanceCategories: z.array(GovernanceCategory),
  allowPolicyGrant: z.boolean(),
  editableApprovalFields: z.array(z.string()),
  governanceExcluded: z.boolean(),
  hasCircuitBreaker: z.boolean().optional(),
});
export type ApprovalPolicyCatalogAction = z.infer<
  typeof ApprovalPolicyCatalogAction
>;

export const ApprovalPolicyCatalogExternalTool = z.object({
  appId: z.uuid(),
  appSlug: z.string(),
  appName: z.string(),
  toolName: z.string(),
  canonicalName: z.string(),
  description: z.string(),
  source: z.enum(["http", "mcp"]),
  riskTier: ActionRiskTier,
  defaultApproval: z.enum(["always_approve", "auto"]),
  pinnedHash: z.string().nullable().optional(),
  requiresReconfirmation: z.boolean().optional(),
});
export type ApprovalPolicyCatalogExternalTool = z.infer<
  typeof ApprovalPolicyCatalogExternalTool
>;

export const ApprovalPolicyCatalogManagedAgent = z.object({
  agentId: z.string(),
  name: z.string().nullable(),
  description: z.string().nullable(),
  kind: z.enum(["module", "registered"]),
  enabled: z.boolean(),
  ownerUserId: z.string(),
  autonomyPolicy: AgentAutonomyPolicy,
});
export type ApprovalPolicyCatalogManagedAgent = z.infer<
  typeof ApprovalPolicyCatalogManagedAgent
>;

export const ApprovalPolicyCatalogResult = z.object({
  actions: z.array(ApprovalPolicyCatalogAction),
  installedExternalTools: z.array(ApprovalPolicyCatalogExternalTool),
  managedAgents: z.array(ApprovalPolicyCatalogManagedAgent),
  approverCounts: z.object({
    owners: z.number().int().nonnegative(),
    eligibleEditors: z.number().int().nonnegative(),
  }),
});
export type ApprovalPolicyCatalogResult = z.infer<
  typeof ApprovalPolicyCatalogResult
>;

export const RequestApprovalCheckpoint = z.strictObject({
  checkpoint: RunnerStepCheckpoint,
  reason: z.string().trim().min(1).max(1000).optional(),
});
export type RequestApprovalCheckpoint = z.infer<
  typeof RequestApprovalCheckpoint
>;

export const RequestApprovalCheckpointResult = z.strictObject({
  status: z.literal("pending_approval"),
  approvalId: z.uuid(),
  version: z.number().int().positive(),
});
export type RequestApprovalCheckpointResult = z.infer<
  typeof RequestApprovalCheckpointResult
>;

export const ClaimApprovalCheckpointResume = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive(),
});
export type ClaimApprovalCheckpointResume = z.infer<
  typeof ClaimApprovalCheckpointResume
>;

export const ClaimApprovalCheckpointResumeResult = z.strictObject({
  approvalId: z.uuid(),
  version: z.number().int().positive(),
  checkpoint: RunnerStepCheckpoint,
  editedInput: z.unknown().optional(),
});
export type ClaimApprovalCheckpointResumeResult = z.infer<
  typeof ClaimApprovalCheckpointResumeResult
>;

export interface AgentRunTriggererService {
  lookupTriggererUserId(
    db: unknown,
    input: { organizationId: string; runId: string },
  ): Promise<string | null>;
  lookupRedraftLineage?(
    db: unknown,
    input: { organizationId: string; runId: string },
  ): Promise<{ redraftAttempt: number; redraftedFromApprovalId: string } | null>;
}

export const AgentRunTriggererPort = definePort<AgentRunTriggererService>(
  "agents.run-triggerer",
  "experimental",
);

export type ExecutionAuthorizationVerificationResult =
  | {
      ok: true;
      basis: ExecutionBasis;
      responsibleMemberId: string;
      grantId: string | null;
      authorizationId: string;
      reservationId: string | null;
      factsJson?: Readonly<Record<string, unknown>> | null;
    }
  | {
      ok: false;
      reason: string;
      policyRevoked: boolean;
    };

export interface ExecutionAuthorizationService {
  verifyInTx(
    tx: unknown,
    input: {
      organizationId: string;
      executionAuthorizationId: string;
      action?: string;
      expectedActions?: readonly string[];
      expectedResponsibleMemberId?: string;
      expectedTargetRecordRef?: RecordReference | null;
      expectedContentFingerprint?: string;
      requireUnpausedGrant?: boolean;
      requireBinding?: boolean;
    },
  ): Promise<ExecutionAuthorizationVerificationResult>;
  autoPauseGrantByBreakerInTx(
    tx: unknown,
    input: {
      organizationId: string;
      executionAuthorizationId?: string | null;
      grantId?: string | null;
      reason: string;
    },
  ): Promise<{ paused: boolean; grantId: string | null }>;
}

export const ExecutionAuthorizationPort =
  definePort<ExecutionAuthorizationService>(
    "workspace.execution-authorization",
    "experimental",
  );

export const ApprovalRedraftRequestedEvent = z.strictObject({
  approvalId: z.uuid(),
  agentId: z.string(),
  runId: z.string().nullable(),
  action: z.string(),
  redraftAttempt: z.number().int().min(1).max(2),
});
export type ApprovalRedraftRequestedEvent = z.infer<
  typeof ApprovalRedraftRequestedEvent
>;

export const workspaceApprovalEvents = [
  defineEvent(
    "workspace.approval.requested",
    z.strictObject({
      approvalId: z.uuid(),
      agentId: z.string(),
      runId: z.string().nullable(),
      action: z.string(),
      riskTier: ActionRiskTier,
      requesterKind: RequesterKind.optional(),
      requesterId: z.string().optional(),
      batchId: z.uuid().nullable().optional(),
      contentVersion: z.number().int().positive().optional(),
      vetoExpiresAt: z.iso.datetime().nullable().optional(),
    }),
  ),
  defineEvent(
    "workspace.approval.resolved",
    z.strictObject({
      approvalId: z.uuid(),
      agentId: z.string(),
      runId: z.string().nullable(),
      action: z.string(),
      status: z.enum(["approved", "rejected"]),
      resolution: z
        .enum(["approved", "veto_elapsed", "rejected", "vetoed", "expired"])
        .optional(),
      resolvedBy: z.string(),
      edited: z.boolean().optional(),
      requesterKind: RequesterKind.optional(),
      requesterId: z.string().optional(),
      batchId: z.uuid().nullable().optional(),
      contentVersion: z.number().int().positive().optional(),
    }),
  ),
  defineEvent(
    "workspace.approval.edited",
    z.strictObject({
      approvalId: z.uuid(),
      agentId: z.string(),
      requesterKind: RequesterKind.optional(),
      requesterId: z.string().optional(),
      editedBy: z.string(),
      version: z.number().int().positive(),
      contentVersion: z.number().int().positive(),
      fingerprint: z.string(),
    }),
  ),
  defineEvent(
    "workspace.approval.redraft_requested",
    ApprovalRedraftRequestedEvent,
  ),
] as const;
