import { createHash, randomUUID } from "node:crypto";
import { and, desc, eq, lt, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
  AgentAutonomyPolicy,
  AgentRunTriggererPort,
  ApprovalPolicyConfigurationV2,
  ApprovalPolicyState,
  ApprovalRenderedPreview,
  ApprovalSummary,
  ApproveWorkspaceApproval,
  AutomationApprovalPort,
  BatchApproveWorkspaceApprovals,
  BatchApproveWorkspaceApprovalsResult,
  BatchRejectWorkspaceApprovals,
  BatchRejectWorkspaceApprovalsResult,
  ClaimApprovalCheckpointResume,
  ClaimApprovalCheckpointResumeResult,
  ConfigurationRevision,
  CountWorkspaceApprovals,
  EditWorkspaceApproval,
  GetWorkspaceApproval,
  ListWorkspaceApprovals,
  PublishApprovalPolicy,
  RecordReference,
  RejectWorkspaceApproval,
  RequestApprovalCheckpoint,
  RequestApprovalCheckpointResult,
  ScheduleLineagePort,
  ScheduleStandingPort,
  WorkspaceApproval,
  WorkspaceApprovalPage,
  WorkspaceApprovalPendingCount,
  filterPermissionsByEnabledApps,
  type Actor,
  type ApprovalOriginKind,
  type BatchApproveResultItem,
  type RequesterKind,
  type RunnerStepCheckpoint,
} from "@owneverything/contracts";
import {
  ActionError,
  resolveAutonomyDecision,
  touchRecord,
  type ActionContext,
  type ActionRegistry,
  type RegisteredAction,
} from "../actions/registry.ts";
import {
  EXTERNAL_TOOL_INVOKE_ACTION,
  MAX_TOUCHED,
  canonical,
  resolveExternalToolAutonomyDecision,
  withoutSecretFields,
} from "../actions/runtime.ts";
import type { ConfigurationRegistry } from "../configuration/registry.ts";
import { publishConfiguration } from "../configuration/store.ts";
import type { DbExecutor } from "../db/index.ts";
import { actionReceipts } from "../db/records.ts";
import type { EventBus } from "../events/bus.ts";
import type { PortRegistry } from "../plugins/ports.ts";
import { managedAgents } from "./agent-schema.ts";
import { requireManagedAgent, responsibleRole } from "./agents.ts";
import { isAppEnabled, listEnabledAppIds } from "./app-enablement.ts";
import {
  APPROVAL_POLICY_KEY,
  loadApprovalPolicyStrict,
  migrateApprovalPolicyV1ToV2,
} from "./approval-policy.ts";
import { workspaceApprovals } from "./approval-schema.ts";
import { workspaceRole } from "./members.ts";
import { personalMcpTokens } from "./personal-token-schema.ts";

export const APPROVAL_READ = "approval:read";
export const APPROVAL_MANAGE = "approval:manage";
export const APPROVAL_CHECKPOINT = "approval:checkpoint";
export const RUNNER_STEP_CHECKPOINT_ACTION = "runner.step.checkpoint";

type ApprovalRow = typeof workspaceApprovals.$inferSelect;
type ApprovalView = z.infer<typeof WorkspaceApproval>;

/**
 * Approvals are reviewed and resolved by people (ADR 0063). The runtime has
 * already checked `approval:read` or `approval:manage` against the host's role
 * map; this rechecks the member's role inside the transaction so a demotion
 * or removal takes effect at once. Owners always qualify. Editors qualify
 * when the role map grants them the permission. Viewers, agents and services
 * never do, whatever a role map says.
 */
export async function liveApprover(_input: unknown, ctx: ActionContext) {
  if (ctx.actor.kind === "user" && ctx.actor.automation) {
    throw new ActionError(
      "FORBIDDEN",
      "Automations cannot review or resolve approvals",
    );
  }
  const role =
    ctx.actor.kind === "user"
      ? await workspaceRole(ctx.tx, ctx.organizationId, ctx.actor.id)
      : null;
  if (role !== "owner" && role !== "editor") {
    throw new ActionError(
      "FORBIDDEN",
      "Only workspace owners, and editors granted approval access, can review and resolve approvals",
    );
  }
}

function effectiveRequesterKind(row: ApprovalRow): RequesterKind {
  if (row.requesterId !== "") return row.requesterKind;
  if (row.agentId.startsWith("user:")) return "user";
  if (row.agentId.startsWith("automation:")) return "automation";
  return "agent";
}

function effectiveRequesterId(row: ApprovalRow, kind: RequesterKind): string {
  if (row.requesterId) return row.requesterId;
  if (kind === "user") return row.agentId.replace(/^user:/, "");
  if (kind === "automation") return row.agentId.replace(/^automation:/, "");
  return row.agentId;
}

async function resolveEffectiveRequester(
  tx: DbExecutor,
  row: ApprovalRow,
): Promise<{ kind: RequesterKind; requesterId: string }> {
  if (row.requesterId !== "") {
    return { kind: row.requesterKind, requesterId: row.requesterId };
  }
  if (row.agentId.startsWith("personal-ai:")) {
    const tokenId = row.agentId.slice("personal-ai:".length);
    if (tokenId) {
      const [token] = await tx
        .select({ userId: personalMcpTokens.userId })
        .from(personalMcpTokens)
        .where(
          and(
            eq(personalMcpTokens.organizationId, row.organizationId),
            eq(personalMcpTokens.id, tokenId),
          ),
        )
        .limit(1);
      if (token?.userId) {
        return { kind: "personal_ai", requesterId: token.userId };
      }
    }
    return { kind: "agent", requesterId: row.agentId };
  }
  const kind = effectiveRequesterKind(row);
  return { kind, requesterId: effectiveRequesterId(row, kind) };
}

const TARGET_RECORD_ID_KEYS = [
  "id",
  "replyId",
  "ticketId",
  "messageId",
  "threadId",
  "senderId",
  "mailboxId",
  "dispatchId",
  "invoiceId",
  "deliveryId",
  "enrollmentId",
  "campaignId",
  "batchId",
  "audienceId",
  "broadcastSenderId",
  "promotionId",
  "draftId",
] as const;

const EXTERNAL_SEND_ROUTING_KEYS = [
  "to",
  "toAddress",
  "recipient",
  "recipientEmail",
  "recipientNormalized",
  "from",
  "fromAddress",
  "replyTo",
  "cc",
  "bcc",
  "channel",
  "channelId",
  "emailSenderId",
] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function assertNoExternalSendRoutingChange(
  originalInput: unknown,
  editedInput: unknown,
): void {
  if (!isPlainObject(originalInput) || !isPlainObject(editedInput)) {
    return;
  }
  for (const key of EXTERNAL_SEND_ROUTING_KEYS) {
    if (originalInput[key] === undefined && editedInput[key] === undefined) {
      continue;
    }
    if (canonical(editedInput[key] ?? null) !== canonical(originalInput[key] ?? null)) {
      throw new ActionError(
        "FORBIDDEN",
        `Personal AI Connections cannot change routing field "${key}" when editing a pending external-send draft`,
      );
    }
  }
}

function assertNoTargetIdSwap(
  originalInput: unknown,
  editedInput: unknown,
): void {
  if (!isPlainObject(originalInput) || !isPlainObject(editedInput)) {
    return;
  }
  for (const key of TARGET_RECORD_ID_KEYS) {
    if (
      (originalInput[key] !== undefined || editedInput[key] !== undefined) &&
      editedInput[key] !== originalInput[key]
    ) {
      throw new ActionError(
        "CONFLICT",
        `Cannot swap target record identifier "${key}" when editing an approval`,
      );
    }
  }
}

async function normalizeEditedApprovalInput(
  action: RegisteredAction,
  existingInput: unknown,
  editedInput: unknown,
  ctx: ActionContext,
): Promise<unknown> {
  let nextInput = action.input.parse(editedInput);
  assertNoTargetIdSwap(existingInput, nextInput);
  if (
    isPlainObject(existingInput) &&
    isPlainObject(nextInput) &&
    existingInput["expectedVersion"] !== undefined
  ) {
    if (
      nextInput["expectedVersion"] !== undefined &&
      nextInput["expectedVersion"] !== existingInput["expectedVersion"]
    ) {
      throw new ActionError(
        "CONFLICT",
        "Cannot substitute bound expectedVersion when editing an approval",
      );
    }
    if (nextInput["expectedVersion"] === undefined) {
      nextInput = action.input.parse({
        ...nextInput,
        expectedVersion: existingInput["expectedVersion"],
      });
    }
  }
  if (
    action.bindApprovalInput &&
    (!isPlainObject(nextInput) || nextInput["expectedVersion"] === undefined)
  ) {
    nextInput = await action.bindApprovalInput(nextInput, ctx);
  }
  const editableSet = new Set(action.editableApprovalFields);
  if (isPlainObject(existingInput) && isPlainObject(nextInput)) {
    const allKeys = new Set([
      ...Object.keys(existingInput),
      ...Object.keys(nextInput),
    ]);
    const changedKeys: string[] = [];
    for (const key of allKeys) {
      if (key === "expectedVersion" && action.bindApprovalInput) continue;
      const prevVal = existingInput[key];
      const nextVal = nextInput[key];
      if (canonical(nextVal ?? null) !== canonical(prevVal ?? null)) {
        changedKeys.push(key);
      }
    }
    if (editableSet.size === 0) {
      throw new ActionError(
        "INVALID_INPUT",
        `Action "${action.name}" does not allow editing approval inputs`,
      );
    }
    for (const key of changedKeys) {
      if (!editableSet.has(key)) {
        throw new ActionError(
          "INVALID_INPUT",
          `Field "${key}" cannot be edited during approval for action "${action.name}"`,
        );
      }
    }
  } else if (editableSet.size === 0) {
    throw new ActionError(
      "INVALID_INPUT",
      `Action "${action.name}" does not allow editing approval inputs`,
    );
  }
  action.validate(nextInput);
  return nextInput;
}

function view(
  row: ApprovalRow,
  resolved?: { kind: RequesterKind; requesterId: string },
): ApprovalView {
  const requesterKind = resolved?.kind ?? effectiveRequesterKind(row);
  const requesterId =
    resolved?.requesterId ?? effectiveRequesterId(row, requesterKind);
  return {
    id: row.id,
    agentId: row.agentId,
    runId: row.runId,
    action: row.action,
    riskTier: row.riskTier,
    input: row.input,
    reason: row.reason,
    status: row.status,
    version: row.version,
    requestedAt: row.requestedAt.toISOString(),
    resolvedBy: row.resolvedBy,
    resolvedAt: row.resolvedAt?.toISOString() ?? null,
    resolutionNote: row.resolutionNote,
    executionReceiptKey: row.executionReceiptKey,
    requesterKind,
    requesterId,
    batchId: row.batchId ?? null,
    batchLabel: row.batchLabel ?? null,
    contentVersion: row.contentVersion ?? 1,
    fingerprint: row.editFingerprint ?? row.fingerprint,
    ...(row.originalInput !== null ? { originalInput: row.originalInput } : {}),
    ...(row.editedBy !== null ? { editedBy: row.editedBy } : {}),
    ...(row.checkpointJson !== null ? { checkpoint: row.checkpointJson } : {}),
    ...(row.checkpointState !== null ? { checkpointState: row.checkpointState } : {}),
    ...(row.policyDecision !== null && row.policyDecision !== undefined
      ? { policyDecision: row.policyDecision }
      : {}),
    ...(row.requiredApproverRole !== null &&
    row.requiredApproverRole !== undefined
      ? { requiredApproverRole: row.requiredApproverRole }
      : {}),
    ...(row.requireFourEyes ? { requireFourEyes: row.requireFourEyes } : {}),
    ...(row.expiresAt !== null && row.expiresAt !== undefined
      ? { expiresAt: row.expiresAt.toISOString() }
      : {}),
    ...(row.requestedByMemberId !== null &&
    row.requestedByMemberId !== undefined
      ? { requestedByMemberId: row.requestedByMemberId }
      : {}),
    ...(row.originKind !== null && row.originKind !== undefined
      ? { originKind: row.originKind }
      : {}),
    ...(row.originRefId !== null && row.originRefId !== undefined
      ? { originRefId: row.originRefId }
      : {}),
  };
}

function formatStepSpecSummary(
  spec: Record<string, unknown>,
  maxLength = 220,
): string {
  let raw: string;
  try {
    raw = JSON.stringify(spec);
  } catch {
    raw = "[unserializable]";
  }
  if (!raw) return "{}";
  return raw.length > maxLength ? `${raw.slice(0, maxLength - 1)}…` : raw;
}

function cursorOf(row: ApprovalRow): string {
  return `${row.requestedAt.toISOString()}|${row.id}`;
}

function parseCursor(cursor: string): { at: Date; id: string } {
  const split = cursor.indexOf("|");
  if (split <= 0)
    throw new ActionError("INVALID_INPUT", "Invalid approval cursor");
  const atRaw = cursor.slice(0, split);
  const idRaw = cursor.slice(split + 1);
  const ms = Date.parse(atRaw);
  if (Number.isNaN(ms) || !z.uuid().safeParse(idRaw).success)
    throw new ActionError("INVALID_INPUT", "Invalid approval cursor");
  return { at: new Date(ms), id: idRaw };
}

export function registerApprovalActions(
  actions: ActionRegistry,
  bus: EventBus,
  ports?: PortRegistry,
  configurations?: ConfigurationRegistry,
): void {
  configurations?.register("workspace", {
    key: APPROVAL_POLICY_KEY,
    schemaVersion: 2,
    schema: ApprovalPolicyConfigurationV2,
    migrate: migrateApprovalPolicyV1ToV2,
  });

  /** Whether the requested action describes itself to a reviewer (ADR 0080). */
  function describesItself(actionName: string): boolean {
    if (actionName === RUNNER_STEP_CHECKPOINT_ACTION) return true;
    try {
      return Boolean(actions.get(actionName).approvalSummary);
    } catch {
      return false;
    }
  }
  function isExternalSendAction(actionName: string): boolean {
    try {
      return actions.get(actionName).externalSend === true;
    } catch {
      return false;
    }
  }
  /** A pending request that must be read before it is approved says so in every view. */
  const shown = (
    row: ApprovalRow,
    resolved?: { kind: RequesterKind; requesterId: string },
  ): ApprovalView => ({
    ...view(row, resolved),
    ...(isExternalSendAction(row.action) ? { externalSend: true } : {}),
    ...(row.status === "pending" &&
    (row.batchId ?? null) === null &&
    describesItself(row.action)
      ? { reviewIndividually: true }
      : {}),
  });

  async function summarizePreview(
    row: ApprovalRow,
    ctx: ActionContext,
  ): Promise<Pick<ApprovalView, "renderedPreview">> {
    if (row.status !== "pending") return {};
    let action: RegisteredAction;
    try {
      action = actions.get(row.action);
    } catch {
      return {};
    }
    if (!action.approvalPreview) return {};
    if (
      !ctx.permissions.includes(action.permission) ||
      !(await isAppEnabled(ctx.tx, ctx.organizationId, action.plugin))
    ) {
      return {};
    }
    try {
      const renderedPreview = await ctx.tx.transaction(async (savepoint) =>
        ApprovalRenderedPreview.nullable().parse(
          await action.approvalPreview!(row.input, { ...ctx, tx: savepoint }),
        ),
      );
      return renderedPreview ? { renderedPreview } : {};
    } catch {
      return {};
    }
  }
  /**
   * What the requested action says approving will do (ADR 0080). Only for a
   * pending request, and only for a reviewer who holds the action's own
   * permission, because the summary can quote the records it acts on. When it
   * cannot be built the reviewer is told so (`summaryUnavailable`) rather than
   * shown nothing. It runs in a savepoint, so a failed query inside it cannot
   * leave the reviewer's transaction aborted.
   */
  async function summarize(
    row: ApprovalRow,
    ctx: ActionContext,
  ): Promise<Pick<ApprovalView, "summary" | "summaryUnavailable">> {
    if (row.status !== "pending" || !describesItself(row.action)) return {};
    if (row.action === RUNNER_STEP_CHECKPOINT_ACTION) {
      if (!ctx.permissions.includes(APPROVAL_CHECKPOINT)) return {};
      const cp = row.checkpointJson;
      if (!cp) return { summaryUnavailable: true };
      const maxRemainingStepFields = 8;
      const visibleSteps =
        cp.remainingSteps.length <= maxRemainingStepFields
          ? cp.remainingSteps
          : cp.remainingSteps.slice(0, maxRemainingStepFields - 1);
      const remainingStepFields = visibleSteps.map((step) => ({
        label: `Next step ${step.stepIndex + 1}`.slice(0, 60),
        value: `[${step.kind}] ${step.title} — ${formatStepSpecSummary(step.spec)}`.slice(
          0,
          500,
        ),
      }));
      if (cp.remainingSteps.length > maxRemainingStepFields) {
        const overflow = cp.remainingSteps.slice(maxRemainingStepFields - 1);
        remainingStepFields.push({
          label: "More steps",
          value: `+${overflow.length} more: ${overflow
            .map((step) => `[${step.kind}] ${step.title}`)
            .join(", ")}`.slice(0, 500),
        });
      }
      return {
        summary: ApprovalSummary.parse({
          record: null,
          fields: [
            { label: "Step", value: cp.stepTitle.slice(0, 500) },
            { label: "Progress", value: `${cp.stepIndex + 1} of ${cp.totalSteps}` },
            {
              label: "Working dir",
              value: (cp.workingDir ?? "(default)").slice(0, 500),
            },
            {
              label: "Remaining steps",
              value: String(cp.remainingSteps.length),
            },
            ...remainingStepFields,
          ],
          excerpt: cp.commandPreview.slice(0, 2000),
          excerptCut: cp.commandPreview.length > 2000,
          warning: null,
        }),
      };
    }
    const action = actions.get(row.action);
    if (
      !ctx.permissions.includes(action.permission) ||
      !(await isAppEnabled(ctx.tx, ctx.organizationId, action.plugin))
    )
      return {};
    try {
      const summary = await ctx.tx.transaction(async (savepoint) =>
        ApprovalSummary.nullable().parse(
          await action.approvalSummary!(row.input, { ...ctx, tx: savepoint }),
        ),
      );
      return summary ? { summary } : { summaryUnavailable: true };
    } catch {
      return { summaryUnavailable: true };
    }
  }
  async function resolveDbNow(tx: DbExecutor): Promise<Date> {
    const nowRows = (await tx.execute(
      sql`select clock_timestamp() as "now"`,
    )) as unknown as Array<{ now: Date | string }>;
    const rawNow = nowRows[0]?.now;
    if (!rawNow) {
      throw new Error("Failed to read database current timestamp");
    }
    return rawNow instanceof Date ? rawNow : new Date(rawNow);
  }

  async function assertRequesterStandingInTx(
    tx: DbExecutor,
    ctx: ActionContext,
    row: ApprovalRow,
    action: RegisteredAction | null | undefined,
    dbNow: Date,
  ): Promise<{
    kind: RequesterKind;
    reqId: string;
    identity: typeof managedAgents.$inferSelect | null;
  }> {
    const { kind, requesterId: reqId } = await resolveEffectiveRequester(
      tx,
      row,
    );
    const effectiveKind: RequesterKind =
      row.requesterKind === "personal_ai" || row.requesterKind === "user"
        ? row.requesterKind
        : kind;

    const hasPersonalAiOrigin =
      effectiveKind === "personal_ai" ||
      row.originKind === "personal_token" ||
      row.agentId.startsWith("personal-ai:");
    if (hasPersonalAiOrigin) {
      const tokenId =
        row.originRefId ??
        (row.agentId.startsWith("personal-ai:")
          ? row.agentId.slice("personal-ai:".length)
          : null);
      if (!tokenId) {
        throw new ActionError(
          "FORBIDDEN",
          "Originating Personal AI Connection token has been revoked or expired",
        );
      }
      const [tokenRow] = await tx
        .select({
          userId: personalMcpTokens.userId,
          revokedAt: personalMcpTokens.revokedAt,
          expiresAt: personalMcpTokens.expiresAt,
        })
        .from(personalMcpTokens)
        .where(
          and(
            eq(personalMcpTokens.organizationId, ctx.organizationId),
            eq(personalMcpTokens.id, tokenId),
          ),
        )
        .limit(1);
      if (
        !tokenRow ||
        tokenRow.revokedAt !== null ||
        (tokenRow.expiresAt !== null &&
          tokenRow.expiresAt.getTime() <= dbNow.getTime()) ||
        (reqId && tokenRow.userId !== reqId)
      ) {
        throw new ActionError(
          "FORBIDDEN",
          "Originating Personal AI Connection token has been revoked or expired",
        );
      }
    }

    if (effectiveKind === "user" || effectiveKind === "personal_ai") {
      if (!reqId) {
        throw new ActionError(
          "FORBIDDEN",
          "Originating workspace member identity is missing",
        );
      }
      const liveRole = await workspaceRole(tx, ctx.organizationId, reqId);
      if (!liveRole) {
        throw new ActionError(
          "FORBIDDEN",
          "Originating workspace member is no longer in this workspace",
        );
      }
      const isMutation =
        action?.mutation === true ||
        row.action === RUNNER_STEP_CHECKPOINT_ACTION;
      if (isMutation && liveRole === "viewer") {
        throw new ActionError(
          "FORBIDDEN",
          "Originating workspace member has been demoted to viewer",
        );
      }
      return { kind: effectiveKind, reqId, identity: null };
    }

    if (effectiveKind === "automation") {
      if (row.action === RUNNER_STEP_CHECKPOINT_ACTION) {
        throw new ActionError(
          "FORBIDDEN",
          "Automations cannot execute runner checkpoints",
        );
      }
      return { kind: effectiveKind, reqId, identity: null };
    }

    const [identity] = await tx
      .select()
      .from(managedAgents)
      .where(
        and(
          eq(managedAgents.organizationId, ctx.organizationId),
          eq(managedAgents.agentId, row.agentId),
        ),
      );
    if (identity) {
      if (
        !identity.enabled ||
        !(await responsibleRole(tx, ctx.organizationId, identity))
      ) {
        throw new ActionError(
          "FORBIDDEN",
          "Agent is disabled or lacks an active responsible member",
        );
      }
    }
    return { kind: effectiveKind, reqId, identity: identity ?? null };
  }

  async function resolveExecutionActor(
    tx: DbExecutor,
    ctx: ActionContext,
    row: ApprovalRow,
    action: RegisteredAction,
    targetInput: unknown,
    dbNow?: Date,
  ): Promise<{
    executionActor: Actor;
    requesterPermissions: readonly string[];
  }> {
    const effectiveNow = dbNow ?? (await resolveDbNow(tx));
    const { kind, reqId, identity } = await assertRequesterStandingInTx(
      tx,
      ctx,
      row,
      action,
      effectiveNow,
    );
    let requesterPermissions: readonly string[] = row.permissions;

    if (kind === "automation") {
      // ADR 0078: a rule's request is honoured only while the rule that asked
      // may still act. Without the Automations module nothing can say so.
      const automationId = row.agentId.startsWith("automation:")
        ? row.agentId.slice("automation:".length)
        : reqId;
      const standing = await ports?.get(AutomationApprovalPort)?.standing(tx, {
        organizationId: ctx.organizationId,
        automationId,
        retryKey: row.idempotencyKey,
      });
      if (!standing)
        throw new ActionError(
          "CONFLICT",
          "The automation that made this request can no longer be checked. Reject the request.",
        );
      if (!standing.ok) throw new ActionError("CONFLICT", standing.reason);
      if (!standing.permissions.includes(action.permission))
        throw new ActionError(
          "FORBIDDEN",
          `The automation's responsible member no longer has ${action.permission}. Reject the request.`,
        );
      // The action's own rule for who may call it, asked of that member today.
      try {
        await action.authorize(targetInput, {
          organizationId: ctx.organizationId,
          actor: { kind: "user", id: standing.responsibleMemberId },
          permissions: [...standing.permissions],
          tx,
        });
      } catch (error) {
        if (!(error instanceof ActionError)) throw error;
        throw new ActionError(
          "FORBIDDEN",
          "The automation's responsible member may no longer make this call. Reject the request.",
        );
      }
      requesterPermissions = row.permissions.filter((permission) =>
        standing.permissions.includes(permission),
      );
      return {
        executionActor: { kind: "user", id: standing.responsibleMemberId },
        requesterPermissions,
      };
    }

    if (kind === "user" || kind === "personal_ai") {
      return {
        executionActor: { kind: "user", id: reqId },
        requesterPermissions,
      };
    }

    if (identity) {
      const policy = AgentAutonomyPolicy.parse(identity.autonomyPolicy);
      const policyDecision =
        row.action === EXTERNAL_TOOL_INVOKE_ACTION &&
        targetInput &&
        typeof targetInput === "object" &&
        typeof (targetInput as { appSlug?: unknown }).appSlug === "string" &&
        typeof (targetInput as { toolName?: unknown }).toolName === "string"
          ? resolveExternalToolAutonomyDecision(
              policy,
              action,
              `ext.${(targetInput as { appSlug: string }).appSlug}.${(targetInput as { toolName: string }).toolName}`,
              null,
            )
          : resolveAutonomyDecision(policy, action);
      if (policyDecision === "deny") {
        throw new ActionError(
          "FORBIDDEN",
          `Action "${row.action}" is denied by agent autonomy policy`,
        );
      }
    }

    return {
      executionActor: {
        kind: "agent",
        id: row.agentId,
        ...(row.runId ? { runId: row.runId } : {}),
      },
      requesterPermissions,
    };
  }

  async function assertRequiredApproverRole(
    tx: DbExecutor,
    ctx: ActionContext,
    row: ApprovalRow,
  ): Promise<void> {
    const required =
      row.requiredApproverRole ?? row.policyDecision?.requiredApproverRole;
    if (required === "owner_only") {
      const role = await workspaceRole(tx, ctx.organizationId, ctx.actor.id);
      if (role !== "owner") {
        throw new ActionError(
          "FORBIDDEN",
          "Only workspace owners can resolve this owner-only approval",
        );
      }
    }
  }

  function assertPersonalAiCanResolve(
    ctx: ActionContext,
    action: RegisteredAction | null,
    policy: ApprovalPolicyConfigurationV2,
    row: ApprovalRow,
  ): void {
    if (ctx.actor.kind !== "user" || !ctx.actor.personalAi) return;
    const requiredApproverRole =
      row.requiredApproverRole ?? row.policyDecision?.requiredApproverRole;
    const requireFourEyes =
      policy.fourEyesApproval ||
      row.requireFourEyes ||
      row.policyDecision?.requireFourEyes === true;
    const decidingLayer = row.policyDecision?.decidingLayer;

    if (
      (action?.externalSend && policy.humanConfirmationForAiSends) ||
      action?.alwaysRequireAgentApproval ||
      row.riskTier === "admin" ||
      action?.riskTier === "admin" ||
      (action && !action.personalAiCallable) ||
      (row.action === EXTERNAL_TOOL_INVOKE_ACTION && !row.policyDecision) ||
      row.action === RUNNER_STEP_CHECKPOINT_ACTION ||
      requiredApproverRole === "owner_only" ||
      requireFourEyes ||
      decidingLayer === "extra_check_approval" ||
      decidingLayer === "locked_floor" ||
      decidingLayer === "external_tool_ceiling"
    ) {
      throw new ActionError(
        "FORBIDDEN",
        "This approval requires direct human confirmation in the browser or CLI and cannot be resolved through a Personal AI Connection",
      );
    }
  }

  async function assertPersonalAiCanEdit(
    tx: DbExecutor,
    ctx: ActionContext,
    row: ApprovalRow,
    action: RegisteredAction,
    policy: ApprovalPolicyConfigurationV2,
    editedInput: unknown,
  ): Promise<void> {
    if (
      ctx.actor.kind !== "user" ||
      !ctx.actor.personalAi ||
      !action.externalSend ||
      !policy.humanConfirmationForAiSends
    ) {
      return;
    }
    const { kind, requesterId } = await resolveEffectiveRequester(tx, row);
    const isOwnPendingDraft =
      (kind === "personal_ai" || kind === "user") &&
      requesterId !== null &&
      requesterId === ctx.actor.id;
    if (!isOwnPendingDraft) {
      throw new ActionError(
        "FORBIDDEN",
        "Personal AI Connections can only revise their own pending external-send drafts",
      );
    }
    assertNoExternalSendRoutingChange(row.originalInput ?? row.input, editedInput);
  }

  async function assertFourEyes(
    tx: DbExecutor,
    ctx: ActionContext,
    row: ApprovalRow,
    policy: ApprovalPolicyConfigurationV2,
  ): Promise<void> {
    const fourEyesRequired =
      policy.fourEyesApproval ||
      row.requireFourEyes ||
      row.policyDecision?.requireFourEyes === true;
    if (!fourEyesRequired) return;

    if (ctx.actor.kind === "user" && ctx.actor.personalAi) {
      throw new ActionError(
        "FORBIDDEN",
        "Four-Eyes Approval is enabled: Personal AI Connections cannot satisfy Four-Eyes approval",
      );
    }

    const blockedMemberIds = new Set<string>();
    if (row.requestedByMemberId) {
      blockedMemberIds.add(row.requestedByMemberId);
    }
    for (const originalUserId of row.policyDecision?.originalResponsibleUserIds ??
      []) {
      if (originalUserId) {
        blockedMemberIds.add(originalUserId);
      }
    }
    if (row.checkpointJson?.ownerUserId) {
      blockedMemberIds.add(row.checkpointJson.ownerUserId);
    }
    const { kind, requesterId: reqId } = await resolveEffectiveRequester(
      tx,
      row,
    );
    if ((kind === "user" || kind === "personal_ai") && reqId) {
      blockedMemberIds.add(reqId);
    } else if (kind === "agent") {
      const [identity] = await tx
        .select({ ownerUserId: managedAgents.ownerUserId })
        .from(managedAgents)
        .where(
          and(
            eq(managedAgents.organizationId, row.organizationId),
            eq(managedAgents.agentId, row.agentId),
          ),
        );
      if (identity?.ownerUserId) {
        blockedMemberIds.add(identity.ownerUserId);
      }
      if (row.runId) {
        const lineage = await ports
          ?.get(ScheduleLineagePort)
          ?.lookupRunLineage(tx, {
            organizationId: row.organizationId,
            runId: row.runId,
          });
        if (lineage?.responsibleMemberId) {
          blockedMemberIds.add(lineage.responsibleMemberId);
        } else {
          const triggererUserId = await ports
            ?.get(AgentRunTriggererPort)
            ?.lookupTriggererUserId(tx, {
              organizationId: row.organizationId,
              runId: row.runId,
            });
          if (triggererUserId) {
            blockedMemberIds.add(triggererUserId);
          }
        }
      }
    } else if (kind === "automation") {
      const automationId = row.agentId.startsWith("automation:")
        ? row.agentId.slice("automation:".length)
        : reqId;
      const standing = await ports?.get(AutomationApprovalPort)?.standing(tx, {
        organizationId: row.organizationId,
        automationId,
        retryKey: row.idempotencyKey,
      });
      if (standing?.ok && standing.responsibleMemberId) {
        blockedMemberIds.add(standing.responsibleMemberId);
      }
      if (row.originKind === "schedule" && row.originRefId) {
        const schedStanding = await ports
          ?.get(ScheduleStandingPort)
          ?.standing(tx, {
            organizationId: row.organizationId,
            scheduleId: row.originRefId,
            allowOneShotDisabled: true,
          });
        if (schedStanding?.ok && schedStanding.responsibleMemberId) {
          blockedMemberIds.add(schedStanding.responsibleMemberId);
        }
      }
    }

    if (blockedMemberIds.has(ctx.actor.id)) {
      throw new ActionError(
        "FORBIDDEN",
        "Four-Eyes Approval is enabled: requester cannot approve their own request",
      );
    }
  }

  async function approveOne(
    tx: DbExecutor,
    ctx: ActionContext,
    id: string,
    expectedVersion: number | undefined,
    note: string | undefined,
    editedInput?: unknown,
    expectedContentVersion?: number | undefined,
  ): Promise<ApprovalView> {
    const [row] = await tx
      .select()
      .from(workspaceApprovals)
      .where(
        and(
          eq(workspaceApprovals.organizationId, ctx.organizationId),
          eq(workspaceApprovals.id, id),
        ),
      )
      .for("update");
    if (!row)
      throw new ActionError("NOT_FOUND", "Approval request not found");
    if (expectedVersion !== undefined && row.version !== expectedVersion)
      throw new ActionError(
        "CONFLICT",
        "Approval changed; refresh before resolving",
      );
    if (
      expectedContentVersion !== undefined &&
      (row.contentVersion ?? 1) !== expectedContentVersion
    )
      throw new ActionError(
        "CONFLICT",
        "Approval content changed; refresh before resolving",
      );
    if (row.status !== "pending")
      throw new ActionError("CONFLICT", `Approval is already ${row.status}`);
    const dbNow = await resolveDbNow(tx);
    if (row.expiresAt && new Date(row.expiresAt).getTime() <= dbNow.getTime()) {
      throw new ActionError("CONFLICT", "Approval request has expired");
    }

    const isCheckpoint = row.action === RUNNER_STEP_CHECKPOINT_ACTION;
    const action = isCheckpoint ? null : actions.get(row.action);
    const requiredPermission = isCheckpoint
      ? APPROVAL_CHECKPOINT
      : action!.permission;
    if (!ctx.permissions.includes(requiredPermission)) {
      throw new ActionError(
        "FORBIDDEN",
        `Missing permission to approve action: ${requiredPermission}`,
      );
    }

    const { content: approvalPolicy } = await loadApprovalPolicyStrict(
      tx,
      ctx.organizationId,
    );
    await assertRequiredApproverRole(tx, ctx, row);
    assertPersonalAiCanResolve(ctx, action, approvalPolicy, row);
    await assertFourEyes(tx, ctx, row, approvalPolicy);
    await assertRequesterStandingInTx(tx, ctx, row, action, dbNow);

    if (isCheckpoint) {
      if (editedInput !== undefined) {
        throw new ActionError(
          "INVALID_INPUT",
          "Runner-step checkpoints cannot be edited during approval",
        );
      }
      const agentActor: Actor = {
        kind: "agent",
        id: row.agentId,
        ...(row.runId ? { runId: row.runId } : {}),
      };
      const executionReceiptKey = `approval:${row.id}`;
      await tx.insert(actionReceipts).values({
        organizationId: ctx.organizationId,
        key: executionReceiptKey,
        action: row.action,
        fingerprint: row.fingerprint,
        result: {
          checkpointState: "ready_to_resume",
          pipelineId: row.checkpointJson?.pipelineId ?? null,
          stepIndex: row.checkpointJson?.stepIndex ?? null,
        },
        actor: agentActor,
        touched: [],
      });
      const now = new Date();
      const [updated] = await tx
        .update(workspaceApprovals)
        .set({
          status: "approved",
          checkpointState: "ready_to_resume",
          resolvedBy: ctx.actor.id,
          resolvedAt: now,
          resolutionNote: note ?? null,
          executionReceiptKey,
          version: row.version + 1,
        })
        .where(
          and(
            eq(workspaceApprovals.organizationId, ctx.organizationId),
            eq(workspaceApprovals.id, row.id),
          ),
        )
        .returning();
      await bus.publish(
        {
          id: randomUUID(),
          type: "workspace.approval.resolved",
          aggregateId: row.id,
          organizationId: ctx.organizationId,
          actor: ctx.actor,
          occurredAt: now.toISOString(),
          payload: {
            approvalId: row.id,
            agentId: row.agentId,
            runId: row.runId,
            action: row.action,
            status: "approved",
            resolvedBy: ctx.actor.id,
            requesterKind: effectiveRequesterKind(row),
            requesterId: effectiveRequesterId(row, effectiveRequesterKind(row)),
            batchId: row.batchId ?? null,
            contentVersion: row.contentVersion ?? 1,
          },
        },
        { tx },
      );
      return view(updated!);
    }

    const wasEdited = editedInput !== undefined;
    const targetInput = wasEdited
      ? await normalizeEditedApprovalInput(action!, row.input, editedInput, {
          ...ctx,
          tx,
        })
      : row.input;

    const { executionActor, requesterPermissions } = await resolveExecutionActor(
      tx,
      ctx,
      row,
      action!,
      targetInput,
      dbNow,
    );

    if (row.allowedActions && !row.allowedActions.includes(row.action)) {
      throw new ActionError(
        "FORBIDDEN",
        `Action "${row.action}" is not allowed for this approval's run credential`,
      );
    }

    const enabledApps = await listEnabledAppIds(tx, ctx.organizationId);
    const effectivePermissions = filterPermissionsByEnabledApps(
      requesterPermissions,
      enabledApps,
    );
    const executionReceiptKey = `approval:${row.id}`;
    const touched = new Map<string, RecordReference>();
    const touch = (reference: RecordReference) => {
      const parsedReference = RecordReference.safeParse(reference);
      if (!parsedReference.success || touched.size >= MAX_TOUCHED) return;
      const { module, type, id: refId } = parsedReference.data;
      touched.set(JSON.stringify([module, type, refId]), {
        module,
        type,
        id: refId,
      });
    };

    const nextContentVersion = wasEdited
      ? (row.contentVersion ?? 1) + 1
      : (row.contentVersion ?? 1);
    const executionFingerprint = wasEdited
      ? createHash("sha256")
          .update(
            canonical({
              action: row.action,
              input: targetInput,
              actor: executionActor,
            }),
          )
          .digest("hex")
      : (row.editFingerprint ?? row.fingerprint);

    const execResult = await actions.invoke(row.action, targetInput, {
      organizationId: ctx.organizationId,
      actor: executionActor,
      permissions: effectivePermissions,
      ...(row.allowedActions ? { allowedActions: row.allowedActions } : {}),
      tx,
      receiptKey: executionReceiptKey,
      touch,
      ...(ctx.onCommit ? { onCommit: ctx.onCommit } : {}),
      approvedBy: ctx.actor.id,
      approvalContext: {
        approvalId: row.id,
        contentVersion: nextContentVersion,
        fingerprint: executionFingerprint,
      },
    });

    await tx.insert(actionReceipts).values({
      organizationId: ctx.organizationId,
      key: executionReceiptKey,
      action: row.action,
      fingerprint: executionFingerprint,
      result: withoutSecretFields(execResult, action!.secretResultFields),
      actor: executionActor,
      touched: [...touched.values()],
    });

    const now = new Date();
    const [updated] = await tx
      .update(workspaceApprovals)
      .set({
        ...(wasEdited
          ? {
              input: targetInput,
              originalInput: row.originalInput ?? row.input,
              editedBy: ctx.actor.id,
              editFingerprint: executionFingerprint,
              contentVersion: nextContentVersion,
            }
          : {}),
        status: "approved",
        resolvedBy: ctx.actor.id,
        resolvedAt: now,
        resolutionNote: note ?? null,
        executionReceiptKey,
        version: row.version + 1,
      })
      .where(
        and(
          eq(workspaceApprovals.organizationId, ctx.organizationId),
          eq(workspaceApprovals.id, row.id),
        ),
      )
      .returning();

    const resolved = await resolveEffectiveRequester(tx, updated!);
    await bus.publish(
      {
        id: randomUUID(),
        type: "workspace.approval.resolved",
        aggregateId: row.id,
        organizationId: ctx.organizationId,
        actor: ctx.actor,
        occurredAt: now.toISOString(),
        payload: {
          approvalId: row.id,
          agentId: row.agentId,
          runId: row.runId,
          action: row.action,
          status: "approved",
          resolvedBy: ctx.actor.id,
          requesterKind: resolved.kind,
          requesterId: resolved.requesterId,
          batchId: row.batchId ?? null,
          contentVersion: nextContentVersion,
          ...(wasEdited || row.editedBy !== null ? { edited: true } : {}),
        },
      },
      { tx },
    );

    return view(updated!, resolved);
  }

  actions.register("workspace", {
    name: "workspace.approval.list",
    description:
      "Owners and editors granted approval access: list pending or resolved agent action approval requests, newest first.",
    permission: APPROVAL_READ,
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    personalAiCallable: true,
    automationCallable: false,
    governanceExcluded: true,
    input: ListWorkspaceApprovals,
    output: WorkspaceApprovalPage,
    authorize: liveApprover,
    handler: async (input, ctx) => {
      const cursor = input.after ? parseCursor(input.after) : null;
      const rows = await ctx.tx
        .select()
        .from(workspaceApprovals)
        .where(
          and(
            eq(workspaceApprovals.organizationId, ctx.organizationId),
            input.status
              ? eq(workspaceApprovals.status, input.status)
              : undefined,
            input.agentId
              ? eq(workspaceApprovals.agentId, input.agentId)
              : undefined,
            input.riskTier
              ? eq(workspaceApprovals.riskTier, input.riskTier)
              : undefined,
            input.batchId
              ? eq(workspaceApprovals.batchId, input.batchId)
              : undefined,
            input.requesterKind
              ? eq(workspaceApprovals.requesterKind, input.requesterKind)
              : undefined,
            cursor
              ? or(
                  lt(workspaceApprovals.requestedAt, cursor.at),
                  and(
                    eq(workspaceApprovals.requestedAt, cursor.at),
                    lt(workspaceApprovals.id, cursor.id),
                  ),
                )
              : undefined,
          ),
        )
        .orderBy(
          desc(workspaceApprovals.requestedAt),
          desc(workspaceApprovals.id),
        )
        .limit(input.limit + 1);
      const page = rows.slice(0, input.limit);
      const mapped: ApprovalView[] = [];
      for (const row of page) {
        const resolved = await resolveEffectiveRequester(ctx.tx, row);
        const base = shown(row, resolved);
        if (
          row.status === "pending" &&
          ((row.batchId ?? null) !== null || !describesItself(row.action))
        ) {
          mapped.push({ ...base, ...(await summarizePreview(row, ctx)) });
        } else {
          mapped.push(base);
        }
      }
      return {
        rows: mapped,
        nextAfter: rows.length > input.limit ? cursorOf(page.at(-1)!) : null,
      };
    },
  });

  actions.register("workspace", {
    name: "workspace.approval.get",
    description:
      "Owners and editors granted approval access: read one agent action approval request by ID.",
    permission: APPROVAL_READ,
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    personalAiCallable: true,
    automationCallable: false,
    governanceExcluded: true,
    input: GetWorkspaceApproval,
    output: WorkspaceApproval,
    authorize: liveApprover,
    handler: async (input, ctx) => {
      const [row] = await ctx.tx
        .select()
        .from(workspaceApprovals)
        .where(
          and(
            eq(workspaceApprovals.organizationId, ctx.organizationId),
            eq(workspaceApprovals.id, input.id),
          ),
        );
      if (!row)
        throw new ActionError("NOT_FOUND", "Approval request not found");
      const resolved = await resolveEffectiveRequester(ctx.tx, row);
      return {
        ...shown(row, resolved),
        ...(await summarize(row, ctx)),
        ...(await summarizePreview(row, ctx)),
      };
    },
  });

  actions.register("workspace", {
    name: "workspace.approval.count",
    description:
      "Owners and editors granted approval access: count pending agent action approval requests up to limit.",
    permission: APPROVAL_READ,
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    automationCallable: false,
    governanceExcluded: true,
    input: CountWorkspaceApprovals,
    output: WorkspaceApprovalPendingCount,
    authorize: liveApprover,
    handler: async (input, ctx) => {
      const rows = await ctx.tx
        .select({ id: workspaceApprovals.id })
        .from(workspaceApprovals)
        .where(
          and(
            eq(workspaceApprovals.organizationId, ctx.organizationId),
            eq(workspaceApprovals.status, "pending"),
          ),
        )
        .limit(input.limit + 1);
      return {
        pending: Math.min(rows.length, input.limit),
        more: rows.length > input.limit,
      };
    },
  });

  actions.register("workspace", {
    name: "workspace.approval.approve",
    description:
      "Owners and editors granted approval access: approve a pending agent action and execute its stored (or edited) input atomically.",
    permission: APPROVAL_MANAGE,
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    personalAiCallable: true,
    automationCallable: false,
    governanceExcluded: true,
    input: ApproveWorkspaceApproval,
    output: WorkspaceApproval,
    authorize: liveApprover,
    handler: async (input, ctx) => {
      if (
        ctx.actor.kind === "user" &&
        ctx.actor.personalAi &&
        input.expectedVersion === undefined
      ) {
        throw new ActionError(
          "INVALID_INPUT",
          "expectedVersion is required when resolving approvals through a Personal AI Connection",
        );
      }
      return approveOne(
        ctx.tx,
        ctx,
        input.id,
        input.expectedVersion,
        input.note,
        input.input,
      );
    },
  });

  actions.register("workspace", {
    name: "workspace.approval.reject",
    description:
      "Owners and editors granted approval access: reject a pending agent action approval request without executing it.",
    permission: APPROVAL_MANAGE,
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    personalAiCallable: true,
    automationCallable: false,
    governanceExcluded: true,
    input: RejectWorkspaceApproval,
    output: WorkspaceApproval,
    authorize: liveApprover,
    handler: async (input, ctx) => {
      if (
        ctx.actor.kind === "user" &&
        ctx.actor.personalAi &&
        input.expectedVersion === undefined
      ) {
        throw new ActionError(
          "INVALID_INPUT",
          "expectedVersion is required when resolving approvals through a Personal AI Connection",
        );
      }
      const [row] = await ctx.tx
        .select()
        .from(workspaceApprovals)
        .where(
          and(
            eq(workspaceApprovals.organizationId, ctx.organizationId),
            eq(workspaceApprovals.id, input.id),
          ),
        )
        .for("update");
      if (!row)
        throw new ActionError("NOT_FOUND", "Approval request not found");
      await assertRequiredApproverRole(ctx.tx, ctx, row);
      if (
        input.expectedVersion !== undefined &&
        row.version !== input.expectedVersion
      ) {
        throw new ActionError(
          "CONFLICT",
          "Approval changed; refresh before resolving",
        );
      }
      if (row.status !== "pending") {
        throw new ActionError("CONFLICT", `Approval is already ${row.status}`);
      }
      const now = new Date();
      const [updated] = await ctx.tx
        .update(workspaceApprovals)
        .set({
          status: "rejected",
          ...(row.action === RUNNER_STEP_CHECKPOINT_ACTION
            ? { checkpointState: "abandoned" as const }
            : {}),
          resolvedBy: ctx.actor.id,
          resolvedAt: now,
          resolutionNote: input.note ?? null,
          version: row.version + 1,
        })
        .where(
          and(
            eq(workspaceApprovals.organizationId, ctx.organizationId),
            eq(workspaceApprovals.id, row.id),
          ),
        )
        .returning();

      await bus.publish(
        {
          id: randomUUID(),
          type: "workspace.approval.resolved",
          aggregateId: row.id,
          organizationId: ctx.organizationId,
          actor: ctx.actor,
          occurredAt: now.toISOString(),
          payload: {
            approvalId: row.id,
            agentId: row.agentId,
            runId: row.runId,
            action: row.action,
            status: "rejected",
            resolvedBy: ctx.actor.id,
          },
        },
        { tx: ctx.tx },
      );

      return view(updated!);
    },
  });

  actions.register("workspace", {
    name: "workspace.approval.edit",
    description:
      "Owners and editors granted approval access: edit a pending approval draft, bump contentVersion, and re-compute its execution fingerprint.",
    permission: APPROVAL_MANAGE,
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    personalAiCallable: true,
    automationCallable: false,
    governanceExcluded: true,
    input: EditWorkspaceApproval,
    output: WorkspaceApproval,
    touches: (_input, out) => [
      { module: "approvals", type: "approval", id: out.id },
    ],
    authorize: liveApprover,
    handler: async (input, ctx) => {
      const [row] = await ctx.tx
        .select()
        .from(workspaceApprovals)
        .where(
          and(
            eq(workspaceApprovals.organizationId, ctx.organizationId),
            eq(workspaceApprovals.id, input.id),
          ),
        )
        .for("update");
      if (!row) {
        throw new ActionError("NOT_FOUND", "Approval request not found");
      }
      await assertRequiredApproverRole(ctx.tx, ctx, row);
      if (row.version !== input.expectedVersion) {
        throw new ActionError(
          "CONFLICT",
          "Approval changed; refresh before editing",
        );
      }
      if (row.status !== "pending") {
        throw new ActionError("CONFLICT", `Approval is already ${row.status}`);
      }
      if (row.action === RUNNER_STEP_CHECKPOINT_ACTION) {
        throw new ActionError(
          "INVALID_INPUT",
          "Runner-step checkpoints cannot be edited",
        );
      }

      const action = actions.get(row.action);
      if (!ctx.permissions.includes(action.permission)) {
        throw new ActionError(
          "FORBIDDEN",
          `Missing permission to edit action: ${action.permission}`,
        );
      }
      const { content: approvalPolicy } = await loadApprovalPolicyStrict(
        ctx.tx,
        ctx.organizationId,
      );

      const parsedInput = action.input.parse(input.input);
      await assertPersonalAiCanEdit(
        ctx.tx,
        ctx,
        row,
        action,
        approvalPolicy,
        parsedInput,
      );
      const parsed = await normalizeEditedApprovalInput(
        action,
        row.input,
        parsedInput,
        ctx,
      );

      const { executionActor } = await resolveExecutionActor(
        ctx.tx,
        ctx,
        row,
        action,
        parsed,
      );

      const nextFingerprint = createHash("sha256")
        .update(
          canonical({
            action: row.action,
            input: parsed,
            actor: executionActor,
          }),
        )
        .digest("hex");
      const nextContentVersion = (row.contentVersion ?? 1) + 1;
      const nextVersion = row.version + 1;
      const now = new Date();

      const [updated] = await ctx.tx
        .update(workspaceApprovals)
        .set({
          originalInput: row.originalInput ?? row.input,
          input: parsed,
          editedBy: ctx.actor.id,
          editFingerprint: nextFingerprint,
          contentVersion: nextContentVersion,
          version: nextVersion,
        })
        .where(
          and(
            eq(workspaceApprovals.organizationId, ctx.organizationId),
            eq(workspaceApprovals.id, row.id),
          ),
        )
        .returning();

      touchRecord(ctx, {
        module: "approvals",
        type: "approval",
        id: row.id,
      });

      const kind = effectiveRequesterKind(row);
      await bus.publish(
        {
          id: randomUUID(),
          type: "workspace.approval.edited",
          aggregateId: row.id,
          organizationId: ctx.organizationId,
          actor: ctx.actor,
          occurredAt: now.toISOString(),
          payload: {
            approvalId: row.id,
            agentId: row.agentId,
            requesterKind: kind,
            requesterId: effectiveRequesterId(row, kind),
            editedBy: ctx.actor.id,
            version: nextVersion,
            contentVersion: nextContentVersion,
            fingerprint: nextFingerprint,
          },
        },
        { tx: ctx.tx },
      );

      return {
        ...shown(updated!),
        ...(await summarize(updated!, ctx)),
        ...(await summarizePreview(updated!, ctx)),
      };
    },
  });

  actions.register("workspace", {
    name: "workspace.approval.batchApprove",
    description:
      "Owners and editors granted approval access: approve multiple pending agent actions with per-item transactional isolation.",
    permission: APPROVAL_MANAGE,
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    personalAiCallable: true,
    automationCallable: false,
    governanceExcluded: true,
    input: BatchApproveWorkspaceApprovals,
    output: BatchApproveWorkspaceApprovalsResult,
    authorize: liveApprover,
    handler: async (input, ctx) => {
      const results: BatchApproveResultItem[] = [];
      let approvedCount = 0;
      let failedCount = 0;
      for (const id of input.ids) {
        try {
          // An unbatched request whose action describes itself (or any
          // runner-step checkpoint) is approved only after opening it.
          const [held] = await ctx.tx
            .select({
              action: workspaceApprovals.action,
              batchId: workspaceApprovals.batchId,
            })
            .from(workspaceApprovals)
            .where(
              and(
                eq(workspaceApprovals.organizationId, ctx.organizationId),
                eq(workspaceApprovals.id, id),
              ),
            );
          if (
            held &&
            (held.action === RUNNER_STEP_CHECKPOINT_ACTION ||
              ((held.batchId ?? null) === null && describesItself(held.action)))
          )
            throw new ActionError(
              "INVALID_INPUT",
              "Review this request individually: open it to see what approving will do",
            );
          const expectedVersion = input.expectedVersions?.[id];
          const expectedContentVersion = input.expectedContentVersions?.[id];
          const savepointHooks: Array<() => void | Promise<void>> = [];
          const savepointCtx: ActionContext = {
            ...ctx,
            onCommit: (hook) => {
              savepointHooks.push(hook);
            },
          };
          const approval = await ctx.tx.transaction(async (sp) => {
            savepointHooks.length = 0;
            return approveOne(
              sp,
              savepointCtx,
              id,
              expectedVersion,
              input.note,
              undefined,
              expectedContentVersion,
            );
          });
          for (const hook of savepointHooks) {
            ctx.onCommit?.(hook);
          }
          approvedCount++;
          results.push({ id, ok: true, approval });
        } catch (error) {
          failedCount++;
          const code =
            error instanceof ActionError
              ? error.code
              : error instanceof z.ZodError
                ? "INVALID_INPUT"
                : "ERROR";
          const message =
            error instanceof ActionError
              ? error.message
              : error instanceof z.ZodError
                ? "Invalid action input"
                : "Unable to approve action";
          results.push({ id, ok: false, code, message });
        }
      }
      return { results, approvedCount, failedCount };
    },
  });

  actions.register("workspace", {
    name: "workspace.approval.batchReject",
    description:
      "Owners and editors granted approval access: reject multiple pending approvals with per-item savepoint isolation.",
    permission: APPROVAL_MANAGE,
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    personalAiCallable: true,
    automationCallable: false,
    governanceExcluded: true,
    input: BatchRejectWorkspaceApprovals,
    output: BatchRejectWorkspaceApprovalsResult,
    authorize: liveApprover,
    handler: async (input, ctx) => {
      const results: BatchApproveResultItem[] = [];
      let rejectedCount = 0;
      let failedCount = 0;
      for (const id of input.ids) {
        try {
          const approval = await ctx.tx.transaction(async (sp) => {
            const [row] = await sp
              .select()
              .from(workspaceApprovals)
              .where(
                and(
                  eq(workspaceApprovals.organizationId, ctx.organizationId),
                  eq(workspaceApprovals.id, id),
                ),
              )
              .for("update");
            if (!row) {
              throw new ActionError("NOT_FOUND", "Approval request not found");
            }
            await assertRequiredApproverRole(sp, ctx, row);
            const expectedVersion = input.expectedVersions?.[id];
            if (
              expectedVersion !== undefined &&
              row.version !== expectedVersion
            ) {
              throw new ActionError(
                "CONFLICT",
                "Approval changed; refresh before resolving",
              );
            }
            if (row.status !== "pending") {
              throw new ActionError(
                "CONFLICT",
                `Approval is already ${row.status}`,
              );
            }
            const now = new Date();
            const [updated] = await sp
              .update(workspaceApprovals)
              .set({
                status: "rejected",
                ...(row.action === RUNNER_STEP_CHECKPOINT_ACTION
                  ? { checkpointState: "abandoned" as const }
                  : {}),
                resolvedBy: ctx.actor.id,
                resolvedAt: now,
                resolutionNote: input.note ?? null,
                version: row.version + 1,
              })
              .where(
                and(
                  eq(workspaceApprovals.organizationId, ctx.organizationId),
                  eq(workspaceApprovals.id, row.id),
                ),
              )
              .returning();

            const kind = effectiveRequesterKind(row);
            await bus.publish(
              {
                id: randomUUID(),
                type: "workspace.approval.resolved",
                aggregateId: row.id,
                organizationId: ctx.organizationId,
                actor: ctx.actor,
                occurredAt: now.toISOString(),
                payload: {
                  approvalId: row.id,
                  agentId: row.agentId,
                  runId: row.runId,
                  action: row.action,
                  status: "rejected",
                  resolvedBy: ctx.actor.id,
                  requesterKind: kind,
                  requesterId: effectiveRequesterId(row, kind),
                  batchId: row.batchId ?? null,
                  contentVersion: row.contentVersion ?? 1,
                },
              },
              { tx: sp },
            );

            return view(updated!);
          });
          rejectedCount++;
          results.push({ id, ok: true, approval });
        } catch (error) {
          failedCount++;
          const code =
            error instanceof ActionError
              ? error.code
              : error instanceof z.ZodError
                ? "INVALID_INPUT"
                : "ERROR";
          const message =
            error instanceof ActionError
              ? error.message
              : error instanceof z.ZodError
                ? "Invalid action input"
                : "Unable to reject action";
          results.push({ id, ok: false, code, message });
        }
      }
      return { results, rejectedCount, failedCount };
    },
  });

  actions.register("workspace", {
    name: "workspace.approval.policy.get",
    description:
      "Owners and editors granted approval access: read workspace approval policy (human confirmation, four-eyes, extra checks, and trust grants).",
    permission: APPROVAL_READ,
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    personalAiCallable: true,
    automationCallable: false,
    governanceExcluded: true,
    input: z.strictObject({}),
    output: ApprovalPolicyState,
    authorize: liveApprover,
    handler: async (_input, ctx) =>
      loadApprovalPolicyStrict(ctx.tx, ctx.organizationId),
  });

  actions.register("workspace", {
    name: "workspace.approval.policy.publish",
    description:
      "Owners only: publish workspace approval policy settings (human confirmation, four-eyes approval, extra checks, and trust grants).",
    permission: "configuration:publish",
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    personalAiCallable: false,
    automationCallable: false,
    governanceExcluded: true,
    input: PublishApprovalPolicy,
    output: ConfigurationRevision,
    authorize: async (_input, ctx) => {
      if (ctx.actor.kind !== "user" || ctx.actor.automation) {
        throw new ActionError(
          "FORBIDDEN",
          "Only workspace owners can publish approval policy",
        );
      }
      const role = await workspaceRole(
        ctx.tx,
        ctx.organizationId,
        ctx.actor.id,
      );
      if (role !== "owner") {
        throw new ActionError(
          "FORBIDDEN",
          "Only workspace owners can publish approval policy",
        );
      }
    },
    handler: async ({ content, expectedRevision }, ctx) => {
      const parsed = ApprovalPolicyConfigurationV2.parse(content);
      if (parsed.trustGrants.length > 0) {
        throw new ActionError(
          "INVALID_INPUT",
          "Trust grants require Phase 2A execution authorization and budget reservations",
        );
      }
      return publishConfiguration(
        ctx,
        bus,
        APPROVAL_POLICY_KEY,
        2,
        parsed,
        expectedRevision,
      );
    },
  });

  actions.register("workspace", {
    name: "workspace.approval.requestCheckpoint",
    description:
      "Pause a multi-step runner pipeline at an approval gate and persist a resumable checkpoint.",
    permission: APPROVAL_CHECKPOINT,
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: true,
    personalAiCallable: true,
    automationCallable: false,
    governanceExcluded: true,
    input: RequestApprovalCheckpoint,
    output: RequestApprovalCheckpointResult,
    touches: (_, out) => [
      { module: "approvals", type: "approval", id: out.approvalId },
    ],
    authorize: async (input, ctx) => {
      if (ctx.actor.kind === "user") {
        const role = await workspaceRole(
          ctx.tx,
          ctx.organizationId,
          ctx.actor.id,
        );
        if (role !== "owner" && role !== "editor") {
          throw new ActionError(
            "FORBIDDEN",
            "Only workspace owners and editors can request approval checkpoints",
          );
        }
        if (
          input.checkpoint.ownerUserId &&
          input.checkpoint.ownerUserId !== ctx.actor.id
        ) {
          throw new ActionError(
            "FORBIDDEN",
            "Cannot request a checkpoint on behalf of another user",
          );
        }
        return;
      }
      if (ctx.actor.kind === "agent") {
        const identity = await requireManagedAgent(ctx);
        if (
          input.checkpoint.ownerUserId &&
          input.checkpoint.ownerUserId !== identity.ownerUserId
        ) {
          throw new ActionError(
            "FORBIDDEN",
            "Cannot request a checkpoint on behalf of another user",
          );
        }
      }
    },
    handler: async (input, ctx) => {
      let ownerUserId = input.checkpoint.ownerUserId;
      let requestedByMemberId: string | null = ownerUserId ?? null;
      if (ctx.actor.kind === "user") {
        ownerUserId = ctx.actor.id;
        requestedByMemberId = ctx.actor.id;
      } else if (ctx.actor.kind === "agent") {
        const identity = await requireManagedAgent(ctx);
        ownerUserId = identity.ownerUserId;
        requestedByMemberId = identity.ownerUserId;
        if (ctx.actor.runId) {
          const lineage = await ports
            ?.get(ScheduleLineagePort)
            ?.lookupRunLineage(ctx.tx, {
              organizationId: ctx.organizationId,
              runId: ctx.actor.runId,
            });
          if (lineage) {
            requestedByMemberId = lineage.responsibleMemberId;
          } else {
            const triggererUserId = await ports
              ?.get(AgentRunTriggererPort)
              ?.lookupTriggererUserId(ctx.tx, {
                organizationId: ctx.organizationId,
                runId: ctx.actor.runId,
              });
            requestedByMemberId = triggererUserId ?? identity.ownerUserId;
          }
        }
      }
      const checkpoint: RunnerStepCheckpoint = {
        ...input.checkpoint,
        ...(ownerUserId ? { ownerUserId } : {}),
      };
      const approvalId = randomUUID();
      const now = new Date();
      const approvalAgentId =
        ctx.actor.kind === "user"
          ? ctx.actor.personalAi?.tokenId
            ? `personal-ai:${ctx.actor.personalAi.tokenId}`
            : `user:${ctx.actor.id}`
          : ctx.actor.id;
      const runId =
        ctx.actor.kind === "agent" ? (ctx.actor.runId ?? null) : null;
      const storedInput = {
        stepTitle: checkpoint.stepTitle,
        commandPreview: checkpoint.commandPreview,
        remainingStepCount: checkpoint.remainingSteps.length,
      };
      const fingerprint = createHash("sha256")
        .update(
          canonical({
            action: RUNNER_STEP_CHECKPOINT_ACTION,
            checkpoint,
            actor: ctx.actor,
          }),
        )
        .digest("hex");

      const checkpointRequesterKind: RequesterKind =
        ctx.actor.kind === "agent"
          ? "agent"
          : ctx.actor.kind === "user" && ctx.actor.personalAi
            ? "personal_ai"
            : "user";
      const checkpointOriginKind: ApprovalOriginKind =
        ctx.actor.kind === "agent"
          ? checkpoint.scheduleId
            ? "schedule"
            : "agent_run"
          : ctx.actor.kind === "user" && ctx.actor.personalAi
            ? "personal_token"
            : "interactive";
      const checkpointOriginRefId =
        ctx.actor.kind === "agent"
          ? (checkpoint.scheduleRunId ??
            checkpoint.scheduleId ??
            ctx.actor.runId ??
            ctx.actor.id)
          : ctx.actor.kind === "user" && ctx.actor.personalAi
            ? ctx.actor.personalAi.tokenId
            : null;

      await ctx.tx.insert(workspaceApprovals).values({
        organizationId: ctx.organizationId,
        id: approvalId,
        agentId: approvalAgentId,
        runId,
        action: RUNNER_STEP_CHECKPOINT_ACTION,
        riskTier: "external_effect",
        input: storedInput,
        permissions: [...ctx.permissions],
        allowedActions: ctx.allowedActions ? [...ctx.allowedActions] : null,
        reason: input.reason ?? null,
        idempotencyKey: null,
        fingerprint,
        status: "pending",
        version: 1,
        requestedAt: now,
        requesterKind: checkpointRequesterKind,
        requesterId: ctx.actor.id,
        requestedByMemberId,
        originKind: checkpointOriginKind,
        originRefId: checkpointOriginRefId,
        checkpointJson: checkpoint,
        checkpointState: "awaiting_approval",
      });

      await bus.publish(
        {
          id: randomUUID(),
          type: "workspace.approval.requested",
          aggregateId: approvalId,
          organizationId: ctx.organizationId,
          actor: ctx.actor,
          occurredAt: now.toISOString(),
          payload: {
            approvalId,
            agentId: approvalAgentId,
            runId,
            action: RUNNER_STEP_CHECKPOINT_ACTION,
            riskTier: "external_effect",
          },
        },
        { tx: ctx.tx },
      );

      return {
        status: "pending_approval" as const,
        approvalId,
        version: 1,
      };
    },
  });

  actions.register("workspace", {
    name: "workspace.approval.claimResume",
    description:
      "Atomically claim an approved runner checkpoint in ready_to_resume state and mark it resumed.",
    permission: APPROVAL_CHECKPOINT,
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: false,
    personalAiCallable: true,
    automationCallable: false,
    governanceExcluded: true,
    input: ClaimApprovalCheckpointResume,
    output: ClaimApprovalCheckpointResumeResult,
    touches: (_, out) => [
      { module: "approvals", type: "approval", id: out.approvalId },
    ],
    authorize: async (_input, ctx) => {
      if (ctx.actor.kind === "user") {
        const role = await workspaceRole(
          ctx.tx,
          ctx.organizationId,
          ctx.actor.id,
        );
        if (role !== "owner" && role !== "editor") {
          throw new ActionError(
            "FORBIDDEN",
            "Only workspace owners and editors can claim checkpoint resumes",
          );
        }
      } else if (ctx.actor.kind !== "agent") {
        throw new ActionError(
          "FORBIDDEN",
          "Only workspace members or the originating agent run can claim checkpoint resumes",
        );
      }
    },
    handler: async (input, ctx) => {
      const [row] = await ctx.tx
        .select()
        .from(workspaceApprovals)
        .where(
          and(
            eq(workspaceApprovals.organizationId, ctx.organizationId),
            eq(workspaceApprovals.id, input.id),
          ),
        )
        .for("update");
      if (!row) {
        throw new ActionError("NOT_FOUND", "Approval request not found");
      }
      if (row.action !== RUNNER_STEP_CHECKPOINT_ACTION) {
        throw new ActionError(
          "CONFLICT",
          "Approval is not a resumable runner checkpoint",
        );
      }

      if (ctx.actor.kind === "user") {
        const role = await workspaceRole(
          ctx.tx,
          ctx.organizationId,
          ctx.actor.id,
        );
        const isOwner = role === "owner";
        const isCheckpointOwner =
          Boolean(row.checkpointJson?.ownerUserId) &&
          row.checkpointJson?.ownerUserId === ctx.actor.id;
        if (!isOwner && !isCheckpointOwner) {
          throw new ActionError(
            "FORBIDDEN",
            "Only the checkpoint owner or a workspace owner can claim resume",
          );
        }
      } else if (ctx.actor.kind === "agent") {
        const matchesAgent = row.agentId === ctx.actor.id;
        const matchesRun =
          Boolean(ctx.actor.runId) && row.runId === ctx.actor.runId;
        if (!matchesAgent || !matchesRun) {
          throw new ActionError(
            "FORBIDDEN",
            "Checkpoint belongs to a different agent or run",
          );
        }
      } else {
        throw new ActionError(
          "FORBIDDEN",
          "Only workspace members or the originating agent run can claim checkpoint resumes",
        );
      }

      if (row.version !== input.expectedVersion) {
        throw new ActionError(
          "CONFLICT",
          "Approval changed; refresh before resuming",
        );
      }
      if (
        row.status !== "approved" ||
        row.checkpointState !== "ready_to_resume"
      ) {
        throw new ActionError(
          "CONFLICT",
          `Checkpoint cannot be resumed (status=${row.status}, checkpointState=${row.checkpointState ?? "none"})`,
        );
      }
      if (!row.checkpointJson) {
        throw new ActionError("CONFLICT", "Approval has no checkpoint payload");
      }

      const [updated] = await ctx.tx
        .update(workspaceApprovals)
        .set({
          checkpointState: "resumed",
          version: row.version + 1,
        })
        .where(
          and(
            eq(workspaceApprovals.organizationId, ctx.organizationId),
            eq(workspaceApprovals.id, row.id),
          ),
        )
        .returning();

      return {
        approvalId: row.id,
        version: updated!.version,
        checkpoint: row.checkpointJson,
        editedInput: row.input,
      };
    },
  });
}
