import { createHash, randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, ne, notInArray, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
  AgentAutonomyPolicy,
  AgentRunTriggererPort,
  ApprovalPolicyCatalogResult,
  ApprovalPolicyConfigurationV2,
  ApprovalPolicyHistoryPage,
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
  DEFAULT_AGENT_AUTONOMY_POLICY,
  EditWorkspaceApproval,
  EmergencyPauseState,
  ExternalToolPort,
  GetWorkspaceApproval,
  ListApprovalPolicyHistory,
  ListWorkspaceApprovals,
  NotificationDeliveryPort,
  PublishApprovalPolicy,
  RecordReference,
  RejectWorkspaceApproval,
  RequestApprovalCheckpoint,
  RequestApprovalCheckpointResult,
  RevertApprovalPolicy,
  ScheduleLineagePort,
  ScheduleStandingPort,
  SetEmergencyPauseInput,
  SimulateApprovalPolicy,
  SimulateApprovalPolicyResult,
  WorkspaceApproval,
  WorkspaceApprovalPage,
  WorkspaceApprovalPendingCount,
  filterPermissionsByEnabledApps,
  type Actor,
  type ApprovalOriginKind,
  type ApprovalPolicyDecisionTrace,
  type BatchApproveResultItem,
  type ExternalToolDescriptor,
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
import { memberships } from "../auth/schema.ts";
import type { RolePermissions } from "../auth/index.ts";
import type { ConfigurationRegistry } from "../configuration/registry.ts";
import { configurationRevisions } from "../configuration/schema.ts";
import {
  configurationHistory,
  publishConfiguration,
} from "../configuration/store.ts";
import type { DbExecutor } from "../db/index.ts";
import { actionReceipts } from "../db/records.ts";
import type { EventBus } from "../events/bus.ts";
import type { PortRegistry } from "../plugins/ports.ts";
import { managedAgents } from "./agent-schema.ts";
import { requireManagedAgent, responsibleRole } from "./agents.ts";
import { isAppEnabled, listEnabledAppIds } from "./app-enablement.ts";
import {
  APPROVAL_POLICY_KEY,
  evaluateApprovalPolicy,
  loadApprovalPolicyStrict,
  migrateApprovalPolicyV1ToV2,
} from "./approval-policy.ts";
import {
  workspaceApprovalRuntimeState,
  workspaceApprovals,
  workspaceGrantState,
} from "./approval-schema.ts";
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

async function liveOwner(_input: unknown, ctx: ActionContext) {
  if (ctx.actor.kind !== "user" || ctx.actor.automation) {
    throw new ActionError(
      "FORBIDDEN",
      "Only workspace owners can manage approval policy",
    );
  }
  const role = await workspaceRole(ctx.tx, ctx.organizationId, ctx.actor.id);
  if (role !== "owner") {
    throw new ActionError(
      "FORBIDDEN",
      "Only workspace owners can manage approval policy",
    );
  }
}

async function serviceOnly(_input: unknown, ctx: ActionContext) {
  if (ctx.actor.kind !== "service") {
    throw new ActionError(
      "FORBIDDEN",
      "Only internal service workers can run approval expiry sweeps",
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
  rolePermissions?: RolePermissions,
): void {
  configurations?.register("workspace", {
    key: APPROVAL_POLICY_KEY,
    schemaVersion: 2,
    schema: ApprovalPolicyConfigurationV2,
    migrate: migrateApprovalPolicyV1ToV2,
  });

  const LEGACY_SECRET_APPROVAL_ACTIONS = new Set([
    "workspace.email.connection.connect",
    "workspace.email.connection.setWebhookSecret",
    "workspace.email.connection.provisionWebhook",
  ]);
  function secretInputFieldsForRow(row: ApprovalRow): readonly string[] {
    let actionDef: RegisteredAction | null = null;
    if (row.action !== RUNNER_STEP_CHECKPOINT_ACTION) {
      try {
        actionDef = actions.get(row.action);
      } catch {
        actionDef = null;
      }
    }
    if (
      actionDef?.governanceExcluded ||
      LEGACY_SECRET_APPROVAL_ACTIONS.has(row.action)
    ) {
      return [
        "apiKey",
        "webhookSecret",
        "secret",
        "secrets",
        "credentials",
        "token",
      ];
    }
    return [];
  }
  function viewRow(
    row: ApprovalRow,
    resolved?: { kind: RequesterKind; requesterId: string },
  ): ApprovalView {
    const redactFields = secretInputFieldsForRow(row);
    const sanitizedRow: ApprovalRow =
      redactFields.length > 0
        ? {
            ...row,
            input: withoutSecretFields(row.input, redactFields),
            originalInput:
              row.originalInput !== null
                ? withoutSecretFields(row.originalInput, redactFields)
                : null,
          }
        : row;
    return view(sanitizedRow, resolved);
  }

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
    ...viewRow(row, resolved),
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

  function requiresDirectHumanConfirmation(
    action: RegisteredAction | null,
    policy: ApprovalPolicyConfigurationV2,
    row: ApprovalRow,
    liveDecision?: ApprovalPolicyDecisionTrace | null,
  ): boolean {
    const requiredApproverRole =
      row.requiredApproverRole ?? row.policyDecision?.requiredApproverRole;
    const requireFourEyes =
      policy.fourEyesApproval ||
      row.requireFourEyes ||
      row.policyDecision?.requireFourEyes === true;
    const decidingLayer = row.policyDecision?.decidingLayer;

    return Boolean(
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
        decidingLayer === "external_tool_ceiling" ||
        (liveDecision &&
          (liveDecision.requiredApproverRole === "owner_only" ||
            liveDecision.requireFourEyes ||
            liveDecision.matchedExtraCheckIds.length > 0 ||
            liveDecision.decidingLayer === "extra_check_approval" ||
            liveDecision.decidingLayer === "locked_floor" ||
            liveDecision.decidingLayer === "external_tool_ceiling")),
    );
  }

  function assertPersonalAiCanResolve(
    ctx: ActionContext,
    action: RegisteredAction | null,
    policy: ApprovalPolicyConfigurationV2,
    row: ApprovalRow,
  ): void {
    if (ctx.actor.kind !== "user" || !ctx.actor.personalAi) return;
    if (requiresDirectHumanConfirmation(action, policy, row)) {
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

  async function collectProhibitedFourEyesMemberIds(
    tx: DbExecutor,
    row: ApprovalRow,
    resolvedRequester?: { kind: RequesterKind; requesterId: string },
    agentOwnerCache?: Map<string, string | null>,
  ): Promise<Set<string>> {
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
    const { kind, requesterId: reqId } =
      resolvedRequester ?? (await resolveEffectiveRequester(tx, row));
    if ((kind === "user" || kind === "personal_ai") && reqId) {
      blockedMemberIds.add(reqId);
    } else if (kind === "agent") {
      let ownerUserId: string | null | undefined = agentOwnerCache?.get(
        row.agentId,
      );
      if (ownerUserId === undefined) {
        const [identity] = await tx
          .select({ ownerUserId: managedAgents.ownerUserId })
          .from(managedAgents)
          .where(
            and(
              eq(managedAgents.organizationId, row.organizationId),
              eq(managedAgents.agentId, row.agentId),
            ),
          );
        ownerUserId = identity?.ownerUserId ?? null;
        agentOwnerCache?.set(row.agentId, ownerUserId);
      }
      if (ownerUserId) {
        blockedMemberIds.add(ownerUserId);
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
    return blockedMemberIds;
  }

  async function assertFourEyes(
    tx: DbExecutor,
    ctx: ActionContext,
    row: ApprovalRow,
    policy: ApprovalPolicyConfigurationV2,
    liveFourEyesRequired = false,
  ): Promise<void> {
    const fourEyesRequired =
      liveFourEyesRequired ||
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

    const blockedMemberIds = await collectProhibitedFourEyesMemberIds(tx, row);
    if (blockedMemberIds.has(ctx.actor.id)) {
      throw new ActionError(
        "FORBIDDEN",
        "Four-Eyes Approval is enabled: requester cannot approve their own request",
      );
    }
  }

  async function isRowNeedsMeEligible(
    tx: DbExecutor,
    ctx: ActionContext,
    row: ApprovalRow,
    callerRole: "owner" | "editor",
    policy: ApprovalPolicyConfigurationV2,
    dbNow: Date,
    resolvedRequester: { kind: RequesterKind; requesterId: string },
    agentOwnerCache: Map<string, string | null>,
    externalToolCache?: Map<string, ExternalToolDescriptor | null>,
  ): Promise<boolean> {
    if (row.status !== "pending") return false;
    if (row.expiresAt && row.expiresAt.getTime() <= dbNow.getTime()) {
      return false;
    }
    if (!ctx.permissions.includes(APPROVAL_MANAGE)) {
      return false;
    }
    let actionDef: RegisteredAction | null = null;
    if (row.action !== RUNNER_STEP_CHECKPOINT_ACTION) {
      try {
        actionDef = actions.get(row.action);
      } catch {
        actionDef = null;
      }
    }
    const hasExecutionPermission =
      row.action === RUNNER_STEP_CHECKPOINT_ACTION
        ? ctx.permissions.includes(APPROVAL_CHECKPOINT)
        : Boolean(actionDef && ctx.permissions.includes(actionDef.permission));
    if (!hasExecutionPermission) {
      return false;
    }
    if (actionDef?.governanceExcluded) {
      return false;
    }
    const requiredRole =
      row.requiredApproverRole ?? row.policyDecision?.requiredApproverRole;
    if (requiredRole === "owner_only" && callerRole !== "owner") {
      return false;
    }
    let liveDecision: ApprovalPolicyDecisionTrace | null = null;
    if (
      actionDef &&
      actionDef.mutation &&
      !actionDef.governanceExcluded &&
      (policy.extraChecks.length > 0 ||
        row.action === EXTERNAL_TOOL_INVOKE_ACTION)
    ) {
      let rowExternalTool: ExternalToolDescriptor | null = null;
      if (
        row.action === EXTERNAL_TOOL_INVOKE_ACTION &&
        isPlainObject(row.input) &&
        typeof row.input["appSlug"] === "string" &&
        typeof row.input["toolName"] === "string"
      ) {
        const cacheKey = `${row.input["appSlug"]}\0${row.input["toolName"]}`;
        if (externalToolCache?.has(cacheKey)) {
          rowExternalTool = externalToolCache.get(cacheKey) ?? null;
        } else {
          rowExternalTool =
            (await ports
              ?.get(ExternalToolPort)
              ?.findTool(
                tx,
                ctx.organizationId,
                row.input["appSlug"],
                row.input["toolName"],
              )) ?? null;
          externalToolCache?.set(cacheKey, rowExternalTool);
        }
      }
      liveDecision = evaluateApprovalPolicy({
        policy,
        now: dbNow,
        action: {
          name: actionDef.name,
          plugin: actionDef.plugin,
          mutation: actionDef.mutation,
          riskTier: actionDef.riskTier,
          externalSend: actionDef.externalSend,
          alwaysRequireAgentApproval: actionDef.alwaysRequireAgentApproval,
          governanceExcluded: actionDef.governanceExcluded,
          governanceCategories: actionDef.governanceCategories,
          allowPolicyGrant: actionDef.allowPolicyGrant,
        },
        actor: {
          requesterKind: resolvedRequester.kind,
          requesterId: resolvedRequester.requesterId,
          userId:
            resolvedRequester.kind === "user" ||
            resolvedRequester.kind === "personal_ai"
              ? resolvedRequester.requesterId
              : row.requestedByMemberId ?? null,
          agentId: resolvedRequester.kind === "agent" ? row.agentId : null,
          personalTokenId:
            resolvedRequester.kind === "personal_ai"
              ? (row.originRefId ??
                (row.agentId.startsWith("personal-ai:")
                  ? row.agentId.slice("personal-ai:".length)
                  : null))
              : null,
          automationRuleId:
            resolvedRequester.kind === "automation"
              ? row.originKind === "automation_rule"
                ? row.originRefId
                : row.agentId.startsWith("automation:")
                  ? row.agentId.slice("automation:".length)
                  : resolvedRequester.requesterId
              : null,
          scheduleId: row.originKind === "schedule" ? row.originRefId : null,
          identityEnabled: true,
          hasApprovedBy: true,
          forceApproval: false,
        },
        externalTool: rowExternalTool
          ? {
              installationId: rowExternalTool.appId,
              toolName: rowExternalTool.toolName,
              schemaHash: rowExternalTool.pinnedHash ?? null,
              defaultApproval: rowExternalTool.defaultApproval,
              ...(rowExternalTool.requiresReconfirmation !== undefined
                ? {
                    requiresReconfirmation:
                      rowExternalTool.requiresReconfirmation,
                  }
                : {}),
            }
          : null,
        facts: row.policyDecision?.factsSnapshot ?? {},
      });
      if (liveDecision.outcome === "block") {
        return false;
      }
      if (
        liveDecision.requiredApproverRole === "owner_only" &&
        callerRole !== "owner"
      ) {
        return false;
      }
    }
    if (ctx.actor.kind === "user" && ctx.actor.personalAi) {
      if (requiresDirectHumanConfirmation(actionDef, policy, row, liveDecision)) {
        return false;
      }
    }
    const fourEyesRequired =
      policy.fourEyesApproval ||
      row.requireFourEyes ||
      row.policyDecision?.requireFourEyes === true ||
      Boolean(liveDecision?.requireFourEyes);
    if (fourEyesRequired) {
      const blocked = await collectProhibitedFourEyesMemberIds(
        tx,
        row,
        resolvedRequester,
        agentOwnerCache,
      );
      if (blocked.has(ctx.actor.id)) {
        return false;
      }
    }
    return true;
  }

  async function countEligibleApproversInTx(
    tx: DbExecutor,
    ctx: ActionContext,
    excludeUserIds?: ReadonlySet<string>,
    actionPermission?: string,
  ): Promise<{ owners: number; eligibleEditors: number }> {
    const adapter = ports?.get(NotificationDeliveryPort);
    const editorsCanApprove = adapter
      ? adapter.approverRoles.includes("editor")
      : rolePermissions
        ? rolePermissions.editor.includes(APPROVAL_MANAGE)
        : process.env["OWNEVERYTHING_TEAM_APPROVALS"] === "1";

    const ownersCanExecute =
      !actionPermission ||
      !rolePermissions?.owner ||
      rolePermissions.owner.includes(actionPermission);
    const editorsCanApproveAndExecute =
      editorsCanApprove &&
      (!actionPermission ||
        !rolePermissions?.editor ||
        rolePermissions.editor.includes(actionPermission));

    const excluded =
      excludeUserIds && excludeUserIds.size > 0
        ? [...excludeUserIds]
        : null;

    const roleCounts = await tx
      .select({
        role: memberships.role,
        count: sql<number>`count(*)::int`,
      })
      .from(memberships)
      .where(
        and(
          eq(memberships.organizationId, ctx.organizationId),
          excluded ? notInArray(memberships.userId, excluded) : undefined,
        ),
      )
      .groupBy(memberships.role);

    let owners = 0;
    let editors = 0;
    for (const r of roleCounts) {
      if (r.role === "owner") owners = Number(r.count);
      else if (r.role === "editor") editors = Number(r.count);
    }
    return {
      owners: ownersCanExecute ? owners : 0,
      eligibleEditors: editorsCanApproveAndExecute ? editors : 0,
    };
  }

  async function approveOne(
    tx: DbExecutor,
    ctx: ActionContext,
    id: string,
    expectedVersion: number | undefined,
    note: string | undefined,
    editedInput?: unknown,
    expectedContentVersion?: number | undefined,
    preparedForRow?: unknown,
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
    const standing = await assertRequesterStandingInTx(
      tx,
      ctx,
      row,
      action,
      dbNow,
    );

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
            resolution: "approved",
            resolvedBy: ctx.actor.id,
            requesterKind: effectiveRequesterKind(row),
            requesterId: effectiveRequesterId(row, effectiveRequesterKind(row)),
            batchId: row.batchId ?? null,
            contentVersion: row.contentVersion ?? 1,
          },
        },
        { tx },
      );
      return viewRow(updated!);
    }

    if (action!.governanceExcluded) {
      throw new ActionError(
        "CONFLICT",
        "This action is excluded from approval governance and cannot be approved; reject the stale request.",
      );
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

    const facts = action!.approvalPolicyFacts
      ? await action!.approvalPolicyFacts(targetInput, {
          ...ctx,
          tx,
          ...(preparedForRow !== undefined ? { prepared: preparedForRow } : {}),
        })
      : {};
    let txExternalTool: ExternalToolDescriptor | null = null;
    if (
      row.action === EXTERNAL_TOOL_INVOKE_ACTION &&
      isPlainObject(targetInput) &&
      typeof targetInput["appSlug"] === "string" &&
      typeof targetInput["toolName"] === "string"
    ) {
      txExternalTool =
        (await ports
          ?.get(ExternalToolPort)
          ?.findTool(
            tx,
            ctx.organizationId,
            targetInput["appSlug"],
            targetInput["toolName"],
          )) ?? null;
    }
    const liveDecision = evaluateApprovalPolicy({
      policy: approvalPolicy,
      now: dbNow,
      action: {
        name: action!.name,
        plugin: action!.plugin,
        mutation: action!.mutation,
        riskTier: action!.riskTier,
        externalSend: action!.externalSend,
        alwaysRequireAgentApproval: action!.alwaysRequireAgentApproval,
        governanceExcluded: action!.governanceExcluded,
        governanceCategories: action!.governanceCategories,
        allowPolicyGrant: action!.allowPolicyGrant,
      },
      actor: {
        requesterKind: standing.kind,
        requesterId: standing.reqId,
        userId:
          standing.kind === "user" || standing.kind === "personal_ai"
            ? standing.reqId
            : (row.requestedByMemberId ??
              standing.identity?.ownerUserId ??
              null),
        agentId: standing.kind === "agent" ? row.agentId : null,
        personalTokenId:
          standing.kind === "personal_ai"
            ? (row.originRefId ??
              (row.agentId.startsWith("personal-ai:")
                ? row.agentId.slice("personal-ai:".length)
                : null))
            : null,
        automationRuleId:
          standing.kind === "automation"
            ? row.originKind === "automation_rule"
              ? row.originRefId
              : row.agentId.startsWith("automation:")
                ? row.agentId.slice("automation:".length)
                : standing.reqId
            : null,
        scheduleId: row.originKind === "schedule" ? row.originRefId : null,
        identityEnabled: standing.identity ? standing.identity.enabled : true,
        hasApprovedBy: true,
        forceApproval: false,
      },
      externalTool: txExternalTool
        ? {
            installationId: txExternalTool.appId,
            toolName: txExternalTool.toolName,
            schemaHash: txExternalTool.pinnedHash ?? null,
            defaultApproval: txExternalTool.defaultApproval,
            ...(txExternalTool.requiresReconfirmation !== undefined
              ? { requiresReconfirmation: txExternalTool.requiresReconfirmation }
              : {}),
          }
        : null,
      facts,
    });
    if (liveDecision.outcome === "block") {
      throw new ActionError(
        "CONFLICT",
        "Approval blocked by current workspace approval policy",
      );
    }
    if (liveDecision.requiredApproverRole === "owner_only") {
      const callerRole =
        ctx.actor.kind === "user"
          ? await workspaceRole(tx, ctx.organizationId, ctx.actor.id)
          : null;
      if (callerRole !== "owner") {
        throw new ActionError(
          "FORBIDDEN",
          "Only workspace owners can resolve this owner-only approval",
        );
      }
    }
    if (liveDecision.requireFourEyes) {
      await assertFourEyes(tx, ctx, row, approvalPolicy, true);
    }
    if (
      ctx.actor.kind === "user" &&
      ctx.actor.personalAi &&
      requiresDirectHumanConfirmation(action!, approvalPolicy, row, liveDecision)
    ) {
      throw new ActionError(
        "FORBIDDEN",
        "This approval requires direct human confirmation in the browser or CLI and cannot be resolved through a Personal AI Connection",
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
      ...(preparedForRow !== undefined ? { prepared: preparedForRow } : {}),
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
          resolution: "approved",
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

    return viewRow(updated!, resolved);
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
      if (input.needsMe === true) {
        if (input.status && input.status !== "pending") {
          return { rows: [], nextAfter: null };
        }
        const callerRole =
          ctx.actor.kind === "user"
            ? await workspaceRole(ctx.tx, ctx.organizationId, ctx.actor.id)
            : null;
        if (callerRole !== "owner" && callerRole !== "editor") {
          return { rows: [], nextAfter: null };
        }
        if (!ctx.permissions.includes(APPROVAL_MANAGE)) {
          return { rows: [], nextAfter: null };
        }
        const { content: approvalPolicy } = await loadApprovalPolicyStrict(
          ctx.tx,
          ctx.organizationId,
        );
        const dbNow = await resolveDbNow(ctx.tx);
        const agentOwnerCache = new Map<string, string | null>();
        const externalToolCache = new Map<
          string,
          ExternalToolDescriptor | null
        >();
        const batchSize = Math.min(Math.max(input.limit * 2, 100), 500);
        const matched: Array<{
          row: ApprovalRow;
          resolved: { kind: RequesterKind; requesterId: string };
        }> = [];
        let scanCursor = cursor;
        for (;;) {
          const batch: ApprovalRow[] = await ctx.tx
            .select()
            .from(workspaceApprovals)
            .where(
              and(
                eq(workspaceApprovals.organizationId, ctx.organizationId),
                eq(workspaceApprovals.status, "pending"),
                or(
                  isNull(workspaceApprovals.expiresAt),
                  sql`${workspaceApprovals.expiresAt} > clock_timestamp()`,
                ),
                callerRole !== "owner"
                  ? and(
                      or(
                        isNull(workspaceApprovals.requiredApproverRole),
                        ne(
                          workspaceApprovals.requiredApproverRole,
                          "owner_only",
                        ),
                      ),
                      sql`coalesce(${workspaceApprovals.policyDecision}->>'requiredApproverRole', '') <> 'owner_only'`,
                    )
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
                scanCursor
                  ? or(
                      lt(workspaceApprovals.requestedAt, scanCursor.at),
                      and(
                        eq(workspaceApprovals.requestedAt, scanCursor.at),
                        lt(workspaceApprovals.id, scanCursor.id),
                      ),
                    )
                  : undefined,
              ),
            )
            .orderBy(
              desc(workspaceApprovals.requestedAt),
              desc(workspaceApprovals.id),
            )
            .limit(batchSize);

          if (batch.length === 0) break;
          for (const row of batch) {
            const resolved = await resolveEffectiveRequester(ctx.tx, row);
            if (
              await isRowNeedsMeEligible(
                ctx.tx,
                ctx,
                row,
                callerRole,
                approvalPolicy,
                dbNow,
                resolved,
                agentOwnerCache,
                externalToolCache,
              )
            ) {
              matched.push({ row, resolved });
              if (matched.length > input.limit) break;
            }
          }
          if (matched.length > input.limit || batch.length < batchSize) break;
          const tail = batch.at(-1)!;
          scanCursor = { at: tail.requestedAt, id: tail.id };
        }
        const page = matched.slice(0, input.limit);
        const mapped: ApprovalView[] = [];
        for (const { row, resolved } of page) {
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
          nextAfter:
            matched.length > input.limit ? cursorOf(page.at(-1)!.row) : null,
        };
      }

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
      if (input.needsMe === true) {
        const callerRole =
          ctx.actor.kind === "user"
            ? await workspaceRole(ctx.tx, ctx.organizationId, ctx.actor.id)
            : null;
        if (callerRole !== "owner" && callerRole !== "editor") {
          return { pending: 0, more: false };
        }
        if (!ctx.permissions.includes(APPROVAL_MANAGE)) {
          return { pending: 0, more: false };
        }
        const { content: approvalPolicy } = await loadApprovalPolicyStrict(
          ctx.tx,
          ctx.organizationId,
        );
        const dbNow = await resolveDbNow(ctx.tx);
        const agentOwnerCache = new Map<string, string | null>();
        const externalToolCache = new Map<
          string,
          ExternalToolDescriptor | null
        >();
        const batchSize = Math.min(Math.max(input.limit * 2, 100), 500);
        let count = 0;
        let scanCursor: { at: Date; id: string } | null = null;
        for (;;) {
          const batch: ApprovalRow[] = await ctx.tx
            .select()
            .from(workspaceApprovals)
            .where(
              and(
                eq(workspaceApprovals.organizationId, ctx.organizationId),
                eq(workspaceApprovals.status, "pending"),
                or(
                  isNull(workspaceApprovals.expiresAt),
                  sql`${workspaceApprovals.expiresAt} > clock_timestamp()`,
                ),
                callerRole !== "owner"
                  ? and(
                      or(
                        isNull(workspaceApprovals.requiredApproverRole),
                        ne(
                          workspaceApprovals.requiredApproverRole,
                          "owner_only",
                        ),
                      ),
                      sql`coalesce(${workspaceApprovals.policyDecision}->>'requiredApproverRole', '') <> 'owner_only'`,
                    )
                  : undefined,
                scanCursor
                  ? or(
                      lt(workspaceApprovals.requestedAt, scanCursor.at),
                      and(
                        eq(workspaceApprovals.requestedAt, scanCursor.at),
                        lt(workspaceApprovals.id, scanCursor.id),
                      ),
                    )
                  : undefined,
              ),
            )
            .orderBy(
              desc(workspaceApprovals.requestedAt),
              desc(workspaceApprovals.id),
            )
            .limit(batchSize);

          if (batch.length === 0) break;
          for (const row of batch) {
            const resolved = await resolveEffectiveRequester(ctx.tx, row);
            if (
              await isRowNeedsMeEligible(
                ctx.tx,
                ctx,
                row,
                callerRole,
                approvalPolicy,
                dbNow,
                resolved,
                agentOwnerCache,
                externalToolCache,
              )
            ) {
              count += 1;
              if (count > input.limit) break;
            }
          }
          if (count > input.limit || batch.length < batchSize) break;
          const tail = batch.at(-1)!;
          scanCursor = { at: tail.requestedAt, id: tail.id };
        }
        return {
          pending: Math.min(count, input.limit),
          more: count > input.limit,
        };
      }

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
    prepareOutsideTx: async (input, prepCtx) => {
      if (prepCtx.actor.kind !== "user" || prepCtx.actor.automation) {
        return undefined;
      }
      const callerRole = await workspaceRole(
        prepCtx.db,
        prepCtx.organizationId,
        prepCtx.actor.id,
      );
      if (callerRole !== "owner" && callerRole !== "editor") {
        return undefined;
      }
      const [row] = await prepCtx.db
        .select({
          id: workspaceApprovals.id,
          action: workspaceApprovals.action,
          input: workspaceApprovals.input,
          status: workspaceApprovals.status,
          requiredApproverRole: workspaceApprovals.requiredApproverRole,
          policyDecision: workspaceApprovals.policyDecision,
        })
        .from(workspaceApprovals)
        .where(
          and(
            eq(workspaceApprovals.organizationId, prepCtx.organizationId),
            eq(workspaceApprovals.id, input.id),
          ),
        )
        .limit(1);
      if (
        !row ||
        row.status !== "pending" ||
        row.action === RUNNER_STEP_CHECKPOINT_ACTION
      ) {
        return undefined;
      }
      const requiredRole =
        row.requiredApproverRole ?? row.policyDecision?.requiredApproverRole;
      if (requiredRole === "owner_only" && callerRole !== "owner") {
        return undefined;
      }
      let actionDef: RegisteredAction;
      try {
        actionDef = actions.get(row.action);
      } catch {
        return undefined;
      }
      if (actionDef.governanceExcluded || !actionDef.prepareOutsideTx) {
        return undefined;
      }
      const rawTargetInput =
        input.input !== undefined
          ? isPlainObject(input.input) &&
            isPlainObject(row.input) &&
            input.input["expectedVersion"] === undefined &&
            row.input["expectedVersion"] !== undefined
            ? { ...input.input, expectedVersion: row.input["expectedVersion"] }
            : input.input
          : row.input;
      const parsedTarget = actionDef.input.safeParse(rawTargetInput);
      if (!parsedTarget.success) return undefined;
      return await actionDef.prepareOutsideTx(parsedTarget.data, prepCtx);
    },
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
        undefined,
        ctx.prepared,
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
      const dbNow = await resolveDbNow(ctx.tx);
      if (row.expiresAt && new Date(row.expiresAt).getTime() <= dbNow.getTime()) {
        throw new ActionError("CONFLICT", "Approval request has expired");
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
            resolution: "rejected",
            resolvedBy: ctx.actor.id,
          },
        },
        { tx: ctx.tx },
      );

      return viewRow(updated!);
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
      const dbNow = await resolveDbNow(ctx.tx);
      if (row.expiresAt && new Date(row.expiresAt).getTime() <= dbNow.getTime()) {
        throw new ActionError("CONFLICT", "Approval request has expired");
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

      const resolved = await resolveEffectiveRequester(ctx.tx, updated!);
      const freshSummary = await summarize(updated!, ctx);
      const freshPreview = await summarizePreview(updated!, ctx);
      return {
        ...shown(updated!, resolved),
        summary: null,
        ...freshSummary,
        renderedPreview: null,
        ...freshPreview,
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
    prepareOutsideTx: async (input, prepCtx) => {
      if (prepCtx.actor.kind !== "user" || prepCtx.actor.automation) {
        return undefined;
      }
      const callerRole = await workspaceRole(
        prepCtx.db,
        prepCtx.organizationId,
        prepCtx.actor.id,
      );
      if (callerRole !== "owner" && callerRole !== "editor") {
        return undefined;
      }
      const uniqueIds = [...new Set(input.ids)];
      if (uniqueIds.length === 0) {
        return new Map<
          string,
          { ok: true; value: unknown } | { ok: false; error: unknown }
        >();
      }
      const rows = await prepCtx.db
        .select({
          id: workspaceApprovals.id,
          action: workspaceApprovals.action,
          input: workspaceApprovals.input,
          status: workspaceApprovals.status,
          batchId: workspaceApprovals.batchId,
          requiredApproverRole: workspaceApprovals.requiredApproverRole,
          policyDecision: workspaceApprovals.policyDecision,
        })
        .from(workspaceApprovals)
        .where(
          and(
            eq(workspaceApprovals.organizationId, prepCtx.organizationId),
            inArray(workspaceApprovals.id, uniqueIds),
          ),
        );
      const preparedById = new Map<
        string,
        { ok: true; value: unknown } | { ok: false; error: unknown }
      >();
      for (const row of rows) {
        if (row.status !== "pending") continue;
        if (
          row.action === RUNNER_STEP_CHECKPOINT_ACTION ||
          ((row.batchId ?? null) === null && describesItself(row.action))
        ) {
          continue;
        }
        const requiredRole =
          row.requiredApproverRole ?? row.policyDecision?.requiredApproverRole;
        if (requiredRole === "owner_only" && callerRole !== "owner") {
          continue;
        }
        let actionDef: RegisteredAction;
        try {
          actionDef = actions.get(row.action);
        } catch {
          continue;
        }
        if (actionDef.governanceExcluded || !actionDef.prepareOutsideTx) {
          continue;
        }
        try {
          const parsedTarget = actionDef.input.safeParse(row.input);
          if (!parsedTarget.success) continue;
          const value = await actionDef.prepareOutsideTx(
            parsedTarget.data,
            prepCtx,
          );
          preparedById.set(row.id, { ok: true, value });
        } catch (error) {
          preparedById.set(row.id, { ok: false, error });
        }
      }
      return preparedById;
    },
    handler: async (input, ctx) => {
      const preparedMap =
        ctx.prepared instanceof Map
          ? (ctx.prepared as Map<
              string,
              { ok: true; value: unknown } | { ok: false; error: unknown }
            >)
          : null;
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
          const prepEntry = preparedMap?.get(id);
          if (prepEntry && !prepEntry.ok) {
            throw prepEntry.error;
          }
          const preparedForRow = prepEntry?.ok ? prepEntry.value : undefined;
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
              preparedForRow,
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
            const dbNow = await resolveDbNow(sp);
            if (
              row.expiresAt &&
              new Date(row.expiresAt).getTime() <= dbNow.getTime()
            ) {
              throw new ActionError("CONFLICT", "Approval request has expired");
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
                  resolution: "rejected",
                  resolvedBy: ctx.actor.id,
                  requesterKind: kind,
                  requesterId: effectiveRequesterId(row, kind),
                  batchId: row.batchId ?? null,
                  contentVersion: row.contentVersion ?? 1,
                },
              },
              { tx: sp },
            );

            return viewRow(updated!);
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
    name: "workspace.approval.expireSweep",
    description:
      "Internal expiry worker: expire overdue pending approvals in bounded batches.",
    permission: APPROVAL_MANAGE,
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    personalAiCallable: false,
    automationCallable: false,
    governanceExcluded: true,
    input: z.strictObject({
      limit: z.number().int().min(1).max(500).default(100),
    }),
    output: z.strictObject({
      expiredCount: z.number().int().nonnegative(),
    }),
    authorize: serviceOnly,
    handler: async (input, ctx) => {
      const dbNow = await resolveDbNow(ctx.tx);
      const dueRows = await ctx.tx
        .select()
        .from(workspaceApprovals)
        .where(
          and(
            eq(workspaceApprovals.organizationId, ctx.organizationId),
            eq(workspaceApprovals.status, "pending"),
            isNotNull(workspaceApprovals.expiresAt),
            sql`${workspaceApprovals.expiresAt} <= clock_timestamp()`,
          ),
        )
        .orderBy(asc(workspaceApprovals.expiresAt), asc(workspaceApprovals.id))
        .limit(input.limit)
        .for("update", { skipLocked: true });

      let expiredCount = 0;
      for (const row of dueRows) {
        const [updated] = await ctx.tx
          .update(workspaceApprovals)
          .set({
            status: "expired",
            ...(row.action === RUNNER_STEP_CHECKPOINT_ACTION
              ? { checkpointState: "abandoned" as const }
              : {}),
            resolvedBy: "system:expiry",
            resolvedAt: dbNow,
            version: row.version + 1,
          })
          .where(
            and(
              eq(workspaceApprovals.organizationId, ctx.organizationId),
              eq(workspaceApprovals.id, row.id),
              eq(workspaceApprovals.status, "pending"),
            ),
          )
          .returning();
        if (!updated) continue;
        expiredCount += 1;
        const resolved = await resolveEffectiveRequester(ctx.tx, updated);
        await bus.publish(
          {
            id: randomUUID(),
            type: "workspace.approval.resolved",
            aggregateId: updated.id,
            organizationId: ctx.organizationId,
            actor: ctx.actor,
            occurredAt: dbNow.toISOString(),
            payload: {
              approvalId: updated.id,
              agentId: updated.agentId,
              runId: updated.runId,
              action: updated.action,
              status: "rejected",
              resolution: "expired",
              resolvedBy: "system:expiry",
              requesterKind: resolved.kind,
              requesterId: resolved.requesterId,
              batchId: updated.batchId ?? null,
              contentVersion: updated.contentVersion ?? 1,
            },
          },
          { tx: ctx.tx },
        );
      }

      return { expiredCount };
    },
  });

  actions.register("workspace", {
    name: "workspace.approval.policy.get",
    description:
      "Owners and editors granted approval access: read workspace approval policy (human confirmation, four-eyes, extra checks, and trust grants) and emergency pause state.",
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
    handler: async (_input, ctx) => {
      const policyState = await loadApprovalPolicyStrict(
        ctx.tx,
        ctx.organizationId,
      );
      const [runtimeState] = await ctx.tx
        .select()
        .from(workspaceApprovalRuntimeState)
        .where(
          eq(workspaceApprovalRuntimeState.organizationId, ctx.organizationId),
        );
      return {
        ...policyState,
        emergencyPause: {
          paused: Boolean(runtimeState?.emergencyPausedAt),
          emergencyPausedAt:
            runtimeState?.emergencyPausedAt?.toISOString() ?? null,
          emergencyPausedBy: runtimeState?.emergencyPausedBy ?? null,
        },
      };
    },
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
    name: "workspace.approval.policy.history",
    description:
      "Owners and editors granted approval access: list paginated historical revisions of the workspace approval policy.",
    permission: APPROVAL_READ,
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    personalAiCallable: false,
    automationCallable: false,
    governanceExcluded: true,
    input: ListApprovalPolicyHistory,
    output: ApprovalPolicyHistoryPage,
    authorize: liveApprover,
    handler: async (input, ctx) => {
      const rows = await configurationHistory(
        ctx.tx,
        ctx.organizationId,
        APPROVAL_POLICY_KEY,
        input.limit + 1,
        input.before,
      );
      const revisions = rows.slice(0, input.limit);
      return {
        revisions,
        nextBefore:
          rows.length > input.limit
            ? (revisions.at(-1)?.revision ?? null)
            : null,
      };
    },
  });

  actions.register("workspace", {
    name: "workspace.approval.policy.revert",
    description:
      "Owners only: revert workspace approval policy to an earlier revision without clearing emergency pause or grant operational state.",
    permission: "configuration:publish",
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    personalAiCallable: false,
    automationCallable: false,
    governanceExcluded: true,
    input: RevertApprovalPolicy,
    output: ConfigurationRevision,
    authorize: liveOwner,
    handler: async ({ targetRevision, expectedRevision }, ctx) => {
      const [target] = await ctx.tx
        .select()
        .from(configurationRevisions)
        .where(
          and(
            eq(configurationRevisions.organizationId, ctx.organizationId),
            eq(configurationRevisions.key, APPROVAL_POLICY_KEY),
            eq(configurationRevisions.revision, targetRevision),
          ),
        )
        .limit(1);
      if (!target) {
        throw new ActionError(
          "NOT_FOUND",
          `Approval policy revision ${targetRevision} not found`,
        );
      }
      let upgraded: ApprovalPolicyConfigurationV2;
      try {
        upgraded = migrateApprovalPolicyV1ToV2(
          target.content,
          target.schemaVersion,
        );
      } catch (err) {
        throw new ActionError(
          "INVALID_INPUT",
          err instanceof Error ? err.message : "Invalid approval policy revision",
        );
      }
      if (upgraded.trustGrants.length > 0) {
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
        upgraded,
        expectedRevision,
      );
    },
  });

  actions.register("workspace", {
    name: "workspace.approval.policy.simulate",
    description:
      "Owners and editors granted approval access (browser/CLI only): simulate the effective approval policy decision for an action and actor.",
    permission: APPROVAL_READ,
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    personalAiCallable: false,
    automationCallable: false,
    governanceExcluded: true,
    input: SimulateApprovalPolicy,
    output: SimulateApprovalPolicyResult,
    authorize: liveApprover,
    handler: async (input, ctx) => {
      const registeredAction = actions.get(input.action);
      const { content: policy } = await loadApprovalPolicyStrict(
        ctx.tx,
        ctx.organizationId,
      );
      const dbNow = await resolveDbNow(ctx.tx);
      const [runtimeStateRow] = await ctx.tx
        .select({
          emergencyPausedAt: workspaceApprovalRuntimeState.emergencyPausedAt,
          emergencyPausedBy: workspaceApprovalRuntimeState.emergencyPausedBy,
        })
        .from(workspaceApprovalRuntimeState)
        .where(
          eq(workspaceApprovalRuntimeState.organizationId, ctx.organizationId),
        );
      const grantStatesMap = new Map<
        string,
        {
          pausedAt: Date | null;
          pauseReason: string | null;
          autoPausedByBreaker: boolean;
          revocationGeneration: number;
        }
      >();
      if (policy.trustGrants.length > 0) {
        const grantRows = await ctx.tx
          .select()
          .from(workspaceGrantState)
          .where(eq(workspaceGrantState.organizationId, ctx.organizationId));
        for (const g of grantRows) {
          grantStatesMap.set(g.grantId, {
            pausedAt: g.pausedAt,
            pauseReason: g.pauseReason,
            autoPausedByBreaker: g.autoPausedByBreaker,
            revocationGeneration: g.revocationGeneration,
          });
        }
      }

      let extTool: ExternalToolDescriptor | null = null;
      if (input.externalTool) {
        extTool =
          (await ports
            ?.get(ExternalToolPort)
            ?.findTool(
              ctx.tx,
              ctx.organizationId,
              input.externalTool.appSlug,
              input.externalTool.toolName,
            )) ?? null;
      }

      let identityEnabled = true;
      let agentAutonomyDecision: ReturnType<typeof resolveAutonomyDecision> | null =
        null;
      let agentActionOverride: ReturnType<typeof resolveAutonomyDecision> | null =
        null;
      let simulatedUserId: string | null = null;
      const prohibitedFourEyesMemberIds = new Set<string>();
      if (input.requesterKind === "user") {
        simulatedUserId = ctx.actor.id;
        prohibitedFourEyesMemberIds.add(ctx.actor.id);
      } else if (input.requesterKind === "agent") {
        let agentRow: typeof managedAgents.$inferSelect | undefined;
        if (input.agentId) {
          [agentRow] = await ctx.tx
            .select()
            .from(managedAgents)
            .where(
              and(
                eq(managedAgents.organizationId, ctx.organizationId),
                eq(managedAgents.agentId, input.agentId),
              ),
            );
          if (agentRow) {
            identityEnabled = agentRow.enabled;
            if (agentRow.ownerUserId) {
              simulatedUserId = agentRow.ownerUserId;
              prohibitedFourEyesMemberIds.add(agentRow.ownerUserId);
            }
          }
        }
        if (input.scheduleId) {
          const schedStanding = await ports
            ?.get(ScheduleStandingPort)
            ?.standing(ctx.tx, {
              organizationId: ctx.organizationId,
              scheduleId: input.scheduleId,
              allowOneShotDisabled: true,
            });
          if (schedStanding?.ok && schedStanding.responsibleMemberId) {
            simulatedUserId ??= schedStanding.responsibleMemberId;
            prohibitedFourEyesMemberIds.add(schedStanding.responsibleMemberId);
          }
        }
        const agentPolicy = AgentAutonomyPolicy.parse(
          agentRow?.autonomyPolicy ?? DEFAULT_AGENT_AUTONOMY_POLICY,
        );
        agentActionOverride =
          agentPolicy.actionOverrides[registeredAction.name] ?? null;
        agentAutonomyDecision =
          registeredAction.name === EXTERNAL_TOOL_INVOKE_ACTION && extTool
            ? resolveExternalToolAutonomyDecision(
                agentPolicy,
                registeredAction,
                `ext.${extTool.appSlug}.${extTool.toolName}`,
                extTool,
              )
            : resolveAutonomyDecision(agentPolicy, registeredAction);
      } else if (input.requesterKind === "personal_ai") {
        if (input.personalTokenId) {
          const [tokenRow] = await ctx.tx
            .select({
              userId: personalMcpTokens.userId,
              revokedAt: personalMcpTokens.revokedAt,
              expiresAt: personalMcpTokens.expiresAt,
            })
            .from(personalMcpTokens)
            .where(
              and(
                eq(personalMcpTokens.organizationId, ctx.organizationId),
                eq(personalMcpTokens.id, input.personalTokenId),
              ),
            )
            .limit(1);
          if (tokenRow) {
            if (
              tokenRow.revokedAt !== null ||
              (tokenRow.expiresAt !== null &&
                tokenRow.expiresAt.getTime() <= dbNow.getTime())
            ) {
              identityEnabled = false;
            }
            if (tokenRow.userId) {
              simulatedUserId = tokenRow.userId;
              prohibitedFourEyesMemberIds.add(tokenRow.userId);
            }
          } else {
            simulatedUserId = ctx.actor.id;
            prohibitedFourEyesMemberIds.add(ctx.actor.id);
          }
        } else {
          simulatedUserId = ctx.actor.id;
          prohibitedFourEyesMemberIds.add(ctx.actor.id);
        }
      } else if (input.requesterKind === "automation") {
        if (input.automationRuleId) {
          const standing = await ports
            ?.get(AutomationApprovalPort)
            ?.standing(ctx.tx, {
              organizationId: ctx.organizationId,
              automationId: input.automationRuleId,
              retryKey: null,
              allowMissingRetryKey: true,
            });
          if (standing?.ok && standing.responsibleMemberId) {
            simulatedUserId = standing.responsibleMemberId;
            prohibitedFourEyesMemberIds.add(standing.responsibleMemberId);
          }
        }
        if (input.scheduleId) {
          const schedStanding = await ports
            ?.get(ScheduleStandingPort)
            ?.standing(ctx.tx, {
              organizationId: ctx.organizationId,
              scheduleId: input.scheduleId,
              allowOneShotDisabled: true,
            });
          if (schedStanding?.ok && schedStanding.responsibleMemberId) {
            simulatedUserId ??= schedStanding.responsibleMemberId;
            prohibitedFourEyesMemberIds.add(schedStanding.responsibleMemberId);
          }
        }
      }

      const requesterId =
        input.requesterKind === "agent"
          ? (input.agentId ?? "agent:simulated")
          : input.requesterKind === "automation"
            ? (input.automationRuleId ??
              input.scheduleId ??
              "automation:simulated")
            : (simulatedUserId ?? ctx.actor.id);

      const decision = evaluateApprovalPolicy({
        policy,
        now: dbNow,
        action: {
          name: registeredAction.name,
          plugin: registeredAction.plugin,
          mutation: registeredAction.mutation,
          riskTier: registeredAction.riskTier,
          externalSend: registeredAction.externalSend,
          alwaysRequireAgentApproval:
            registeredAction.alwaysRequireAgentApproval,
          governanceExcluded: registeredAction.governanceExcluded,
          governanceCategories: registeredAction.governanceCategories,
          allowPolicyGrant: registeredAction.allowPolicyGrant,
        },
        actor: {
          requesterKind: input.requesterKind,
          requesterId,
          userId: simulatedUserId,
          agentId: input.agentId ?? null,
          personalTokenId: input.personalTokenId ?? null,
          automationRuleId: input.automationRuleId ?? null,
          scheduleId: input.scheduleId ?? null,
          identityEnabled,
          hasApprovedBy: false,
          forceApproval: false,
        },
        agentAutonomyDecision,
        agentActionOverride,
        externalTool: extTool
          ? {
              installationId: extTool.appId,
              toolName: extTool.toolName,
              schemaHash: extTool.pinnedHash ?? null,
              defaultApproval: extTool.defaultApproval,
              ...(extTool.requiresReconfirmation !== undefined
                ? { requiresReconfirmation: extTool.requiresReconfirmation }
                : {}),
            }
          : null,
        runtimeState: runtimeStateRow ?? null,
        grantStates: grantStatesMap,
        reservationLedgerReady: false,
        facts: input.facts ?? {},
      });

      const { owners, eligibleEditors } = await countEligibleApproversInTx(
        ctx.tx,
        ctx,
        decision.requireFourEyes ? prohibitedFourEyesMemberIds : undefined,
        registeredAction.permission,
      );
      const eligibleApproversCount =
        decision.outcome === "block"
          ? 0
          : decision.requiredApproverRole === "owner_only"
            ? owners
            : owners + eligibleEditors;
      const callerRole =
        ctx.actor.kind === "user"
          ? await workspaceRole(ctx.tx, ctx.organizationId, ctx.actor.id)
          : null;
      const effectiveRole =
        callerRole === "owner" || callerRole === "editor"
          ? callerRole
          : "none";

      return {
        decision,
        eligibleApproversCount,
        effectiveRole,
      };
    },
  });

  actions.register("workspace", {
    name: "workspace.approval.policy.catalog",
    description:
      "Owners and editors granted approval access (browser/CLI only): list governable actions, installed external tools, managed agents, and live approver counts.",
    permission: APPROVAL_READ,
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    personalAiCallable: false,
    automationCallable: false,
    governanceExcluded: true,
    input: z.strictObject({}),
    output: ApprovalPolicyCatalogResult,
    authorize: liveApprover,
    handler: async (_input, ctx) => {
      const catalogActions = actions
        .catalog()
        .map((a) => ({
          name: a.name,
          plugin: a.plugin,
          description: a.description,
          mutation: a.mutation,
          riskTier: a.riskTier,
          externalSend: a.externalSend,
          alwaysRequireAgentApproval: a.alwaysRequireAgentApproval,
          governanceCategories: [...a.governanceCategories],
          allowPolicyGrant: a.allowPolicyGrant,
          editableApprovalFields: [...a.editableApprovalFields],
          governanceExcluded: a.governanceExcluded,
        }))
        .sort((a, b) => a.name.localeCompare(b.name));

      const externalToolsService = ports?.get(ExternalToolPort);
      const rawTools = externalToolsService
        ? await externalToolsService.listEnabledTools(
            ctx.tx,
            ctx.organizationId,
          )
        : [];
      const installedExternalTools = rawTools.map((tool) => ({
        appId: tool.appId,
        appSlug: tool.appSlug,
        appName: tool.appName,
        toolName: tool.toolName,
        canonicalName: tool.canonicalName,
        description: tool.description,
        source: tool.source,
        riskTier: tool.riskTier,
        defaultApproval: tool.defaultApproval,
        pinnedHash: tool.pinnedHash ?? null,
        ...(tool.requiresReconfirmation !== undefined
          ? { requiresReconfirmation: tool.requiresReconfirmation }
          : {}),
      }));

      const agentRows = await ctx.tx
        .select()
        .from(managedAgents)
        .where(eq(managedAgents.organizationId, ctx.organizationId))
        .orderBy(asc(managedAgents.agentId));
      const managedAgentsList = agentRows.map((row) => ({
        agentId: row.agentId,
        name: row.name,
        description: row.description,
        kind: row.kind,
        enabled: row.enabled,
        ownerUserId: row.ownerUserId,
        autonomyPolicy: AgentAutonomyPolicy.parse(row.autonomyPolicy),
      }));

      const approverCounts = await countEligibleApproversInTx(ctx.tx, ctx);

      return {
        actions: catalogActions,
        installedExternalTools,
        managedAgents: managedAgentsList,
        approverCounts,
      };
    },
  });

  actions.register("workspace", {
    name: "workspace.approval.emergencyPause.set",
    description:
      "Owners only: enable or clear the workspace emergency pause on delegated and autonomous mutations.",
    permission: APPROVAL_MANAGE,
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    personalAiCallable: false,
    automationCallable: false,
    governanceExcluded: true,
    input: SetEmergencyPauseInput,
    output: EmergencyPauseState,
    authorize: liveOwner,
    handler: async (input, ctx) => {
      const dbNow = await resolveDbNow(ctx.tx);
      const pausedAt = input.paused ? dbNow : null;
      const pausedBy = input.paused ? ctx.actor.id : null;
      const [saved] = await ctx.tx
        .insert(workspaceApprovalRuntimeState)
        .values({
          organizationId: ctx.organizationId,
          emergencyPausedAt: pausedAt,
          emergencyPausedBy: pausedBy,
          updatedAt: dbNow,
        })
        .onConflictDoUpdate({
          target: workspaceApprovalRuntimeState.organizationId,
          set: {
            emergencyPausedAt: pausedAt,
            emergencyPausedBy: pausedBy,
            updatedAt: dbNow,
          },
        })
        .returning();
      touchRecord(ctx, {
        module: "approvals",
        type: "runtime-state",
        id: ctx.organizationId,
      });
      return {
        paused: Boolean(saved?.emergencyPausedAt),
        emergencyPausedAt: saved?.emergencyPausedAt?.toISOString() ?? null,
        emergencyPausedBy: saved?.emergencyPausedBy ?? null,
      };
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
