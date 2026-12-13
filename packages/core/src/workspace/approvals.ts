import { createHash, randomUUID } from "node:crypto";
import { and, desc, eq, lt, or } from "drizzle-orm";
import { z } from "zod";
import {
  AgentAutonomyPolicy,
  ApprovalSummary,
  ApproveWorkspaceApproval,
  AutomationApprovalPort,
  BatchApproveWorkspaceApprovals,
  BatchApproveWorkspaceApprovalsResult,
  ClaimApprovalCheckpointResume,
  ClaimApprovalCheckpointResumeResult,
  CountWorkspaceApprovals,
  GetWorkspaceApproval,
  ListWorkspaceApprovals,
  RecordReference,
  RejectWorkspaceApproval,
  RequestApprovalCheckpoint,
  RequestApprovalCheckpointResult,
  WorkspaceApproval,
  WorkspaceApprovalPage,
  WorkspaceApprovalPendingCount,
  filterPermissionsByEnabledApps,
  type Actor,
  type BatchApproveResultItem,
  type RunnerStepCheckpoint,
} from "@owneverything/contracts";
import {
  ActionError,
  resolveAutonomyDecision,
  type ActionContext,
  type ActionRegistry,
} from "../actions/registry.ts";
import {
  EXTERNAL_TOOL_INVOKE_ACTION,
  MAX_TOUCHED,
  canonical,
  resolveExternalToolAutonomyDecision,
  withoutSecretFields,
} from "../actions/runtime.ts";
import type { DbExecutor } from "../db/index.ts";
import { actionReceipts } from "../db/records.ts";
import type { EventBus } from "../events/bus.ts";
import type { PortRegistry } from "../plugins/ports.ts";
import { managedAgents } from "./agent-schema.ts";
import { requireManagedAgent, responsibleRole } from "./agents.ts";
import { isAppEnabled, listEnabledAppIds } from "./app-enablement.ts";
import { workspaceApprovals } from "./approval-schema.ts";
import { workspaceRole } from "./members.ts";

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

function view(row: ApprovalRow): ApprovalView {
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
    ...(row.originalInput !== null ? { originalInput: row.originalInput } : {}),
    ...(row.editedBy !== null ? { editedBy: row.editedBy } : {}),
    ...(row.checkpointJson !== null ? { checkpoint: row.checkpointJson } : {}),
    ...(row.checkpointState !== null ? { checkpointState: row.checkpointState } : {}),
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
): void {
  /** Whether the requested action describes itself to a reviewer (ADR 0080). */
  function describesItself(actionName: string): boolean {
    if (actionName === RUNNER_STEP_CHECKPOINT_ACTION) return true;
    try {
      return Boolean(actions.get(actionName).approvalSummary);
    } catch {
      return false;
    }
  }
  /** A pending request that must be read before it is approved says so in every view. */
  const shown = (row: ApprovalRow): ApprovalView => ({
    ...view(row),
    ...(row.status === "pending" && describesItself(row.action)
      ? { reviewIndividually: true }
      : {}),
  });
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
  async function approveOne(
    tx: DbExecutor,
    ctx: ActionContext,
    id: string,
    expectedVersion: number | undefined,
    note: string | undefined,
    editedInput?: unknown,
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
    if (row.status !== "pending")
      throw new ActionError("CONFLICT", `Approval is already ${row.status}`);

    if (row.action === RUNNER_STEP_CHECKPOINT_ACTION) {
      if (!ctx.permissions.includes(APPROVAL_CHECKPOINT)) {
        throw new ActionError(
          "FORBIDDEN",
          `Missing permission to approve action: ${APPROVAL_CHECKPOINT}`,
        );
      }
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
          },
        },
        { tx },
      );
      return view(updated!);
    }

    const action = actions.get(row.action);
    if (!ctx.permissions.includes(action.permission)) {
      throw new ActionError(
        "FORBIDDEN",
        `Missing permission to approve action: ${action.permission}`,
      );
    }

    const wasEdited = editedInput !== undefined;
    const targetInput = wasEdited
      ? (() => {
          const parsed = action.input.parse(editedInput);
          action.validate(parsed);
          return parsed;
        })()
      : row.input;

    // A request from a Personal AI Connection has no managed agent behind it:
    // the approver answers for it.
    const isPersonalAiApproval =
      row.agentId.startsWith("personal-ai:") || row.agentId.startsWith("user:");
    const isAutomationApproval = row.agentId.startsWith("automation:");
    // What the requester may still do. An agent's or a Personal AI's request
    // keeps the permissions it was stored with.
    let requesterPermissions: readonly string[] = row.permissions;
    if (isAutomationApproval) {
      // ADR 0078: a rule's request is honoured only while the rule that asked
      // may still act. Without the Automations module nothing can say so.
      const standing = await ports?.get(AutomationApprovalPort)?.standing(tx, {
        organizationId: ctx.organizationId,
        automationId: row.agentId.slice("automation:".length),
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
    }
    if (!isPersonalAiApproval && !isAutomationApproval) {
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
    }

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
    const agentActor: Actor = {
      kind: "agent",
      id: row.agentId,
      ...(row.runId ? { runId: row.runId } : {}),
    };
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

    const executionFingerprint = wasEdited
      ? createHash("sha256")
          .update(
            canonical({
              action: row.action,
              input: targetInput,
              actor: agentActor,
            }),
          )
          .digest("hex")
      : row.fingerprint;

    const execResult = await actions.invoke(row.action, targetInput, {
      organizationId: ctx.organizationId,
      actor: agentActor,
      permissions: effectivePermissions,
      ...(row.allowedActions ? { allowedActions: row.allowedActions } : {}),
      tx,
      receiptKey: executionReceiptKey,
      touch,
      approvedBy: ctx.actor.id,
    });

    await tx.insert(actionReceipts).values({
      organizationId: ctx.organizationId,
      key: executionReceiptKey,
      action: row.action,
      fingerprint: executionFingerprint,
      result: withoutSecretFields(execResult, action.secretResultFields),
      actor: agentActor,
      touched: [...touched.values()],
    });

    const now = new Date();
    const [updated] = await tx
      .update(workspaceApprovals)
      .set({
        ...(wasEdited
          ? {
              input: targetInput,
              originalInput: row.input,
              editedBy: ctx.actor.id,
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
          ...(wasEdited ? { edited: true } : {}),
        },
      },
      { tx },
    );

    return view(updated!);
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
      return {
        rows: page.map(shown),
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
      return { ...shown(row), ...(await summarize(row, ctx)) };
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
    name: "workspace.approval.batchApprove",
    description:
      "Owners and editors granted approval access: approve multiple pending agent actions with per-item transactional isolation.",
    permission: APPROVAL_MANAGE,
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    personalAiCallable: true,
    input: BatchApproveWorkspaceApprovals,
    output: BatchApproveWorkspaceApprovalsResult,
    authorize: liveApprover,
    handler: async (input, ctx) => {
      const results: BatchApproveResultItem[] = [];
      let approvedCount = 0;
      let failedCount = 0;
      for (const id of input.ids) {
        try {
          // A request whose action describes itself is approved only after
          // its summary was read, which a batch never does.
          const [held] = await ctx.tx
            .select({ action: workspaceApprovals.action })
            .from(workspaceApprovals)
            .where(
              and(
                eq(workspaceApprovals.organizationId, ctx.organizationId),
                eq(workspaceApprovals.id, id),
              ),
            );
          if (held && describesItself(held.action))
            throw new ActionError(
              "INVALID_INPUT",
              "Review this request individually: open it to see what approving will do",
            );
          const approval = await ctx.tx.transaction(async (sp) =>
            approveOne(sp, ctx, id, undefined, input.note),
          );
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
    name: "workspace.approval.requestCheckpoint",
    description:
      "Pause a multi-step runner pipeline at an approval gate and persist a resumable checkpoint.",
    permission: APPROVAL_CHECKPOINT,
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: true,
    personalAiCallable: true,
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
      if (ctx.actor.kind === "user") {
        ownerUserId = ctx.actor.id;
      } else if (ctx.actor.kind === "agent") {
        const identity = await requireManagedAgent(ctx);
        ownerUserId = identity.ownerUserId;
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
