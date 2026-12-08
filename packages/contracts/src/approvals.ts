import { z } from "zod";
import { defineEvent } from "./events.ts";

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

export const RejectWorkspaceApproval = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive().optional(),
  note: z.string().trim().max(500).optional(),
});
export type RejectWorkspaceApproval = z.infer<typeof RejectWorkspaceApproval>;

export const BatchApproveWorkspaceApprovals = z.strictObject({
  ids: z.array(z.uuid()).min(1).max(50),
  note: z.string().trim().max(500).optional(),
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

export const workspaceApprovalEvents = [
  defineEvent(
    "workspace.approval.requested",
    z.strictObject({
      approvalId: z.uuid(),
      agentId: z.string(),
      runId: z.string().nullable(),
      action: z.string(),
      riskTier: ActionRiskTier,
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
    }),
  ),
] as const;
