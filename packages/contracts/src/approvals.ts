import { z } from "zod";
import { MailLane } from "./email.ts";
import { defineEvent } from "./events.ts";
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
});
export type PendingApprovalOutcome = z.infer<typeof PendingApprovalOutcome>;

export const ApprovalStatus = z.enum(["pending", "approved", "rejected"]);
export type ApprovalStatus = z.infer<typeof ApprovalStatus>;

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

export const ApprovalRenderedPreview = z.strictObject({
  sender: z.string().max(320),
  recipient: z.string().max(320),
  subject: z.string().max(998),
  body: z.string().max(110000),
  bodyFormat: z.enum(["text", "html"]).default("text"),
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
  after: z.string().min(1).max(200).optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
export type ListWorkspaceApprovals = z.infer<typeof ListWorkspaceApprovals>;

export const GetWorkspaceApproval = z.strictObject({
  id: z.uuid(),
});
export type GetWorkspaceApproval = z.infer<typeof GetWorkspaceApproval>;

export const CountWorkspaceApprovals = z.strictObject({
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

export const PublishApprovalPolicy = z.strictObject({
  content: ApprovalPolicyConfiguration,
  expectedRevision: z.number().int().positive().nullable(),
});
export type PublishApprovalPolicy = z.infer<typeof PublishApprovalPolicy>;

export const ApprovalPolicyState = z.strictObject({
  revision: z.number().int().positive().nullable(),
  content: ApprovalPolicyConfiguration,
});
export type ApprovalPolicyState = z.infer<typeof ApprovalPolicyState>;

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
] as const;
