import { createHash, randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import {
  Actor,
  AgentActionRateLimitPort,
  AgentAutonomyPolicy,
  AgentRunTriggererPort,
  AutomationApprovalPort,
  DEFAULT_AGENT_AUTONOMY_POLICY,
  ExternalToolPort,
  Id,
  RecordReference,
  ScheduleLineagePort,
  ScheduleStandingPort,
  appIdForPlugin,
  type ActionRiskTier,
  type ApprovalOriginKind,
  type ApprovalPolicyDecisionTrace,
  type AutonomyDecision,
  type ExternalToolDescriptor,
  type InvokeExternalToolInput,
  type PendingApprovalOutcome,
  type RequesterKind,
} from "@owneverything/contracts";
import type { Db, DbExecutor } from "../db/index.ts";
import { actionFailures, actionReceipts } from "../db/records.ts";
import { outbox } from "../db/schema.ts";
import type { EventBus } from "../events/bus.ts";
import type { PortRegistry } from "../plugins/ports.ts";
import { managedAgents } from "../workspace/agent-schema.ts";
import {
  APPROVAL_POLICY_KEY,
  evaluateApprovalPolicy,
  loadApprovalPolicyStrict,
} from "../workspace/approval-policy.ts";
import {
  workspaceApprovals,
  workspaceGrantState,
} from "../workspace/approval-schema.ts";
import {
  consumeGrantReservationInTx,
  loadGrantStatesForEvaluationInTx,
  lockRuntimeStateShare,
  mintExecutionAuthorizationInTx,
  reserveGrantBudgetInTx,
  resolveDbNow,
} from "../workspace/approvals.ts";
import { isAppEnabled } from "../workspace/apps.ts";
import {
  ActionError,
  ActionRegistry,
  resolveAutonomyDecision,
  type Principal,
} from "./registry.ts";

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object")
    return `{${Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
      .join(",")}}`;
  return JSON.stringify(value) ?? "null";
}
/** One-time result fields never reach the stored receipt (ADR 0039). */
export function withoutSecretFields(
  result: unknown,
  fields: readonly string[],
) {
  if (!fields.length || result === null || typeof result !== "object")
    return result;
  const stored = { ...(result as Record<string, unknown>) };
  for (const field of fields) delete stored[field];
  return stored;
}
/** The outcome code recorded for a failed execution: never the error message. */
function outcomeOf(error: unknown): string {
  if (error instanceof ActionError) return error.code;
  if (error instanceof z.ZodError) return "INVALID_INPUT";
  return "ERROR";
}
/** The most record references one receipt keeps (ADR 0060). */
export const MAX_TOUCHED = 200;
/** The retry key hash stored on failed attempts and shown by the audit surface. */
export function retryKeyHash(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

export const EXTERNAL_TOOL_INVOKE_ACTION = "workspace.externalTool.invoke";
export { APPROVAL_POLICY_KEY };

/**
 * Resolves the autonomy decision for an Autonomous Agent invoking an external
 * tool via `workspace.externalTool.invoke` (ADR 0070 + ADR 0072).
 */
export function resolveExternalToolAutonomyDecision(
  policy: AgentAutonomyPolicy,
  action: { name: string; riskTier: ActionRiskTier },
  canonicalTool: string,
  tool: Pick<ExternalToolDescriptor, "defaultApproval"> | null,
): AutonomyDecision {
  const override = policy.toolApprovalOverrides?.[canonicalTool];
  if (override === "deny") return "deny";
  if (override === "always_approve") return "approve";
  if (override === "auto") return "auto";
  const baseDecision = resolveAutonomyDecision(policy, action);
  if (baseDecision === "deny") return "deny";
  if (tool?.defaultApproval === "always_approve") return "approve";
  return baseDecision;
}
/** Committed mutation metadata passed to post-commit listeners. */
export interface CommittedMutationEvent {
  organizationId: string;
  action: string;
  touched: readonly RecordReference[];
  input: unknown;
  result: unknown;
  pendingApprovalId?: string;
}

/** Optional lifecycle hooks for `ActionRuntime`. */
export interface ActionRuntimeOptions {
  onMutationCommitted?: (
    event: CommittedMutationEvent,
  ) => void | Promise<void>;
}

async function resolveAgentOriginInTx(
  tx: DbExecutor,
  ports: PortRegistry | undefined,
  organizationId: string,
  agentActor: Extract<Actor, { kind: "agent" }>,
  agentOwnerUserId: string | null,
): Promise<{
  requestedByMemberId: string | null;
  originKind: ApprovalOriginKind;
  originRefId: string;
  scheduleId: string | null;
  scheduleDefinitionHash: string | null;
  scheduleTriggerKind: "cron" | "manual" | "resumed" | null;
  scheduleStandingFailed: boolean;
  redraftAttempt: number;
  redraftedFromApprovalId: string | null;
}> {
  if (agentActor.runId) {
    const redraft = await ports
      ?.get(AgentRunTriggererPort)
      ?.lookupRedraftLineage?.(tx, {
        organizationId,
        runId: agentActor.runId,
      });
    const redraftAttempt = redraft?.redraftAttempt
      ? Math.min(2, Math.max(1, redraft.redraftAttempt))
      : 0;
    const redraftedFromApprovalId = redraft?.redraftedFromApprovalId ?? null;
    const lineage = await ports?.get(ScheduleLineagePort)?.lookupRunLineage(tx, {
      organizationId,
      runId: agentActor.runId,
    });
    if (lineage) {
      const standingPort = ports?.get(ScheduleStandingPort);
      const standing = await standingPort?.standing(tx, {
        organizationId,
        scheduleId: lineage.scheduleId,
        expectedDefinitionHash: lineage.scheduleDefinitionHash,
        allowOneShotDisabled: true,
      });
      const standingOk = Boolean(standingPort && standing?.ok);
      return {
        requestedByMemberId: lineage.responsibleMemberId,
        originKind: "schedule",
        originRefId: lineage.scheduleRunId ?? lineage.scheduleId,
        scheduleId: standingOk ? lineage.scheduleId : null,
        scheduleDefinitionHash: standingOk
          ? lineage.scheduleDefinitionHash
          : null,
        scheduleTriggerKind: standingOk ? lineage.triggerKind : null,
        scheduleStandingFailed: !standingOk,
        redraftAttempt,
        redraftedFromApprovalId,
      };
    }
    const triggererUserId = await ports
      ?.get(AgentRunTriggererPort)
      ?.lookupTriggererUserId(tx, {
        organizationId,
        runId: agentActor.runId,
      });
    return {
      requestedByMemberId: triggererUserId ?? agentOwnerUserId,
      originKind: "agent_run",
      originRefId: agentActor.runId,
      scheduleId: null,
      scheduleDefinitionHash: null,
      scheduleTriggerKind: null,
      scheduleStandingFailed: false,
      redraftAttempt,
      redraftedFromApprovalId,
    };
  }
  return {
    requestedByMemberId: agentOwnerUserId,
    originKind: "agent_run",
    originRefId: agentActor.id,
    scheduleId: null,
    scheduleDefinitionHash: null,
    scheduleTriggerKind: null,
    scheduleStandingFailed: false,
    redraftAttempt: 0,
    redraftedFromApprovalId: null,
  };
}

/** Transactions, authorization, retry receipts, and audit identity surround every override. */
export class ActionRuntime {
  readonly db: Db;
  readonly registry: ActionRegistry;
  readonly bus?: EventBus;
  readonly ports?: PortRegistry;
  readonly #onMutationCommitted?: (
    event: CommittedMutationEvent,
  ) => void | Promise<void>;
  constructor(
    db: Db,
    registry: ActionRegistry,
    bus?: EventBus,
    ports?: PortRegistry,
    options?: ActionRuntimeOptions,
  ) {
    this.db = db;
    this.registry = registry;
    if (bus) this.bus = bus;
    if (ports) this.ports = ports;
    if (options?.onMutationCommitted) {
      this.#onMutationCommitted = options.onMutationCommitted;
    }
  }
  /** Runs one action in its own transaction. */
  async execute(
    name: string,
    input: unknown,
    principal: Principal,
    idempotencyKey?: string,
    options?: {
      pairedScheduleLease?: { scheduleRunId: string; leaseToken: string };
    },
  ): Promise<unknown> {
    let action: ReturnType<ActionRegistry["get"]> | undefined;
    try {
      action = this.registry.get(name);
    } catch {
      // Unknown names come from callers; they are not recorded verbatim.
    }
    try {
      return await this.#execute(
        name,
        input,
        principal,
        idempotencyKey,
        options,
      );
    } catch (error) {
      if (action?.mutation)
        await this.#recordFailure(
          action.name,
          principal,
          idempotencyKey,
          outcomeOf(error),
        );
      throw error;
    }
  }
  /**
   * Records a refused or failed mutation attempt after its transaction rolled
   * back (ADR 0060): the action, actor, outcome code and a retry key hash.
   * Never the input, result or error message. Best effort: an audit write
   * failure never replaces the action's own error.
   */
  async #recordFailure(
    action: string,
    principal: Principal,
    idempotencyKey: string | undefined,
    outcome: string,
  ) {
    const organization = Id.safeParse(principal.organizationId);
    const actor = Actor.safeParse(principal.actor);
    if (!organization.success || !actor.success) return;
    try {
      await this.db.insert(actionFailures).values({
        organizationId: organization.data,
        id: randomUUID(),
        action,
        actor: actor.data,
        outcome,
        keyHash:
          idempotencyKey && idempotencyKey.length <= 200
            ? retryKeyHash(idempotencyKey)
            : null,
      });
    } catch {
      // The attempt still fails with its own error.
    }
  }
  async #execute(
    name: string,
    input: unknown,
    principal: Principal,
    idempotencyKey: string | undefined,
    options?: {
      pairedScheduleLease?: { scheduleRunId: string; leaseToken: string };
    },
  ): Promise<unknown> {
    Id.parse(principal.organizationId);
    Actor.parse(principal.actor);
    const action = this.registry.get(name);
    if (principal.allowedActions && !principal.allowedActions.includes(name))
      throw new ActionError(
        "FORBIDDEN",
        `Not among the actions this credential may call: ${name}`,
      );
    if (!(await isAppEnabled(this.db, principal.organizationId, action.plugin)))
      throw new ActionError(
        "FORBIDDEN",
        `App "${appIdForPlugin(action.plugin) ?? action.plugin}" is disabled in this workspace`,
      );
    if (!principal.permissions.includes(action.permission))
      throw new ActionError(
        "FORBIDDEN",
        `Missing permission: ${action.permission}`,
      );
    if (
      principal.actor.kind === "agent" &&
      !action.agentInvocable &&
      action.governanceExcluded &&
      !(
        Boolean(principal.actor.runId) &&
        (name === "agents.run.complete" ||
          name === "workspace.approval.claimResume")
      )
    ) {
      throw new ActionError(
        "FORBIDDEN",
        `Action "${name}" cannot be invoked by an agent`,
      );
    }
    if (
      principal.actor.kind === "user" &&
      principal.actor.personalAi &&
      !action.personalAiCallable
    ) {
      throw new ActionError(
        "FORBIDDEN",
        `Action "${name}" requires a browser session or operator CLI and cannot be called through a Personal AI Connection`,
      );
    }
    if (
      principal.actor.kind === "user" &&
      principal.actor.automation &&
      !action.automationCallable
    ) {
      throw new ActionError(
        "FORBIDDEN",
        `Action "${name}" cannot be invoked by an automation`,
      );
    }
    const uiPluginActor =
      principal.actor.kind === "user" && principal.actor.uiPlugin
        ? principal.actor
        : null;
    if (uiPluginActor) {
      if (
        !action.uiPluginCallable ||
        action.riskTier === "admin" ||
        action.riskTier === "external_effect" ||
        action.secretResultFields.length > 0
      ) {
        throw new ActionError(
          "FORBIDDEN",
          `Action "${name}" cannot be invoked by a Runtime UI Plugin`,
        );
      }
      if (!principal.uiPluginCapabilities) {
        throw new ActionError(
          "FORBIDDEN",
          `Runtime UI Plugin principal is missing capability grants for "${name}"`,
        );
      }
    }
    const parsed = action.input.parse(input);
    if (uiPluginActor) {
      const grant = principal.uiPluginCapabilities!.find(
        (candidate) => candidate.action === name,
      );
      if (!grant) {
        throw new ActionError(
          "FORBIDDEN",
          `Action "${name}" is not granted to this Runtime UI Plugin revision`,
        );
      }
      if (action.uiPluginScopeCheck && !action.uiPluginScopeCheck(grant, parsed)) {
        throw new ActionError(
          "FORBIDDEN",
          `Input for "${name}" is outside this Runtime UI Plugin revision's approved resource scope`,
        );
      }
    }
    if (action.mutation && (!idempotencyKey || idempotencyKey.length > 200))
      throw new ActionError(
        "INVALID_INPUT",
        "Mutations require an idempotency key (1–200 characters)",
      );
    if (
      !action.mutation &&
      idempotencyKey !== undefined &&
      (!idempotencyKey || idempotencyKey.length > 200)
    )
      throw new ActionError(
        "INVALID_INPUT",
        "Idempotency key must be 1–200 characters",
      );
    if (uiPluginActor && idempotencyKey !== undefined) {
      const keyHash = createHash("sha256")
        .update(`${uiPluginActor.id}:${idempotencyKey}`)
        .digest("hex")
        .slice(0, 32);
      idempotencyKey = `ui-plugin:${uiPluginActor.uiPlugin!.pluginId.slice(0, 36)}:${keyHash}`;
    }
    const fingerprint = createHash("sha256")
      .update(
        canonical({ action: name, input: parsed, actor: principal.actor }),
      )
      .digest("hex");
    const agentActor =
      principal.actor.kind === "agent" ? principal.actor : null;
    const personalAiActor =
      principal.actor.kind === "user" && principal.actor.personalAi
        ? principal.actor
        : null;
    // A typed automation acts as its responsible member (ADR 0043). An
    // external tool it invokes keeps the tool's approval setting (ADR 0078).
    const automationActor =
      principal.actor.kind === "user" && principal.actor.automation
        ? principal.actor
        : null;
    const isAgent = agentActor !== null;
    const isRunCompletion =
      Boolean(agentActor?.runId) && name === "agents.run.complete";
    const isCheckpointRequest = name === "workspace.approval.requestCheckpoint";
    const isExternalToolInvoke = name === EXTERNAL_TOOL_INVOKE_ACTION;
    const externalToolInput = isExternalToolInvoke
      ? (parsed as InvokeExternalToolInput)
      : null;
    const canonicalExternalTool = externalToolInput
      ? `ext.${externalToolInput.appSlug}.${externalToolInput.toolName}`
      : null;
    let preExternalTool: ExternalToolDescriptor | null = null;
    if (externalToolInput) {
      const externalToolService = this.ports?.get(ExternalToolPort);
      if (externalToolService) {
        preExternalTool = await externalToolService.findTool(
          this.db,
          principal.organizationId,
          externalToolInput.appSlug,
          externalToolInput.toolName,
        );
      }
    }
    const hasApprovedBy = Boolean(
      (principal as { approvedBy?: string }).approvedBy,
    );
    const isAiRequester =
      isAgent || personalAiActor !== null || automationActor !== null;
    const preHumanUser =
      !isAiRequester && !uiPluginActor && principal.actor.kind === "user"
        ? principal.actor
        : null;
    let preDecision: AutonomyDecision | null = null;
    let isIdempotentReplay = false;
    if (agentActor) {
      const [preAgent] = await this.db
        .select({
          autonomyPolicy: managedAgents.autonomyPolicy,
          enabled: managedAgents.enabled,
        })
        .from(managedAgents)
        .where(
          and(
            eq(managedAgents.organizationId, principal.organizationId),
            eq(managedAgents.agentId, agentActor.id),
          ),
        );
      if (preAgent && !preAgent.enabled)
        throw new ActionError(
          "FORBIDDEN",
          "Enabled managed agent is required; unavailable to disabled managed agents",
        );
      const prePolicy = AgentAutonomyPolicy.parse(
        preAgent?.autonomyPolicy ??
          principal.autonomyPolicy ??
          DEFAULT_AGENT_AUTONOMY_POLICY,
      );
      const rawPreDecision = isRunCompletion
        ? "auto"
        : isExternalToolInvoke && canonicalExternalTool
          ? resolveExternalToolAutonomyDecision(
              prePolicy,
              action,
              canonicalExternalTool,
              preExternalTool,
            )
          : resolveAutonomyDecision(prePolicy, action);
      preDecision =
        isCheckpointRequest && rawPreDecision === "approve"
          ? "auto"
          : action.alwaysRequireAgentApproval &&
              rawPreDecision === "auto" &&
              !hasApprovedBy
            ? "approve"
            : rawPreDecision;
      if (preDecision === "deny")
        throw new ActionError(
          "FORBIDDEN",
          `Action "${name}" is denied by agent autonomy policy`,
        );
      if (
        idempotencyKey &&
        (action.mutation || (isAgent && preDecision === "approve"))
      ) {
        if (action.mutation) {
          const [existingReceipt] = await this.db
            .select({ id: actionReceipts.key })
            .from(actionReceipts)
            .where(
              and(
                eq(actionReceipts.organizationId, principal.organizationId),
                eq(actionReceipts.key, idempotencyKey),
                eq(actionReceipts.fingerprint, fingerprint),
              ),
            );
          if (existingReceipt) isIdempotentReplay = true;
        }
        if (!isIdempotentReplay) {
          const [existingApproval] = await this.db
            .select({ id: workspaceApprovals.id })
            .from(workspaceApprovals)
            .where(
              and(
                eq(workspaceApprovals.organizationId, principal.organizationId),
                eq(workspaceApprovals.idempotencyKey, idempotencyKey),
                eq(workspaceApprovals.fingerprint, fingerprint),
              ),
            );
          if (existingApproval) isIdempotentReplay = true;
        }
      }
    }
    const consumesAgentQuota =
      Boolean(agentActor) &&
      !isRunCompletion &&
      !isIdempotentReplay &&
      Boolean(principal.managedAgent || agentActor?.runId) &&
      Boolean(this.ports?.get(AgentActionRateLimitPort));
    if (action.preValidate && !isIdempotentReplay) {
      await action.preValidate(parsed);
    }
    let prepared: unknown;
    if (action.prepareOutsideTx && !isIdempotentReplay) {
      prepared = await action.prepareOutsideTx(parsed, {
        db: this.db,
        organizationId: principal.organizationId,
        actor: principal.actor,
        ...(idempotencyKey ? { idempotencyKey } : {}),
      });
    }
    const abortHooks: Array<(tx: DbExecutor) => Promise<void>> = [];
    const commitHooks: Array<() => void | Promise<void>> = [];
    const onAbort = (fn: (tx: DbExecutor) => Promise<void>) => {
      abortHooks.push(fn);
    };
    const onCommit = (fn: () => void | Promise<void>) => {
      commitHooks.push(fn);
    };
    let replayed = false;
    let pendingApprovalId: string | undefined;
    let committedTouched: RecordReference[] = [];
    let result: unknown;
    try {
      result = await this.db.transaction(
        async (tx) => {
          abortHooks.length = 0;
          commitHooks.length = 0;
          replayed = false;
          pendingApprovalId = undefined;
          committedTouched = [];
          let decision: AutonomyDecision | null = null;
          let rawAutonomyDecision: AutonomyDecision | null = null;
          let agentActionOverride: AutonomyDecision | null = null;
          let agentOwnerUserId: string | null = null;
          let agentIdentityEnabled = true;
          let txExternalTool = preExternalTool;
          if (externalToolInput) {
            const externalToolService = this.ports?.get(ExternalToolPort);
            if (externalToolService) {
              txExternalTool = await externalToolService.findTool(
                tx,
                principal.organizationId,
                externalToolInput.appSlug,
                externalToolInput.toolName,
              );
            }
          }
          if (isAgent) {
            const [agentRow] = await tx
              .select({
                autonomyPolicy: managedAgents.autonomyPolicy,
                enabled: managedAgents.enabled,
                ownerUserId: managedAgents.ownerUserId,
              })
              .from(managedAgents)
              .where(
                and(
                  eq(managedAgents.organizationId, principal.organizationId),
                  eq(managedAgents.agentId, principal.actor.id),
                ),
              );
            if (agentRow) {
              agentOwnerUserId = agentRow.ownerUserId;
              agentIdentityEnabled = agentRow.enabled;
            }
            if (agentRow && !agentRow.enabled)
              throw new ActionError(
                "FORBIDDEN",
                "Enabled managed agent is required; unavailable to disabled managed agents",
              );
            const policy = AgentAutonomyPolicy.parse(
              agentRow?.autonomyPolicy ??
                principal.autonomyPolicy ??
                DEFAULT_AGENT_AUTONOMY_POLICY,
            );
            agentActionOverride = policy.actionOverrides[name] ?? null;
            const rawDecision = isRunCompletion
              ? "auto"
              : isExternalToolInvoke && canonicalExternalTool
                ? resolveExternalToolAutonomyDecision(
                    policy,
                    action,
                    canonicalExternalTool,
                    txExternalTool,
                  )
                : resolveAutonomyDecision(policy, action);
            rawAutonomyDecision = rawDecision;
            decision =
              isCheckpointRequest && rawDecision === "approve"
                ? "auto"
                : action.alwaysRequireAgentApproval &&
                    rawDecision === "auto" &&
                    !hasApprovedBy
                  ? "approve"
                  : rawDecision;
            if (decision === "deny")
              throw new ActionError(
                "FORBIDDEN",
                `Action "${name}" is denied by agent autonomy policy`,
              );
          }

        action.validate(parsed);
        await action.authorize(parsed, { ...principal, tx });
        if (
          idempotencyKey &&
          (action.mutation || (isAgent && decision === "approve"))
        ) {
          // Serializes retries across all Node processes. A hash collision only serializes unrelated requests.
          await tx.execute(
            sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify([principal.organizationId, idempotencyKey])}, 0))`,
          );
          if (action.mutation) {
            const [receipt] = await tx
              .select()
              .from(actionReceipts)
              .where(
                and(
                  eq(actionReceipts.organizationId, principal.organizationId),
                  eq(actionReceipts.key, idempotencyKey),
                ),
              );
            if (receipt) {
              if (receipt.fingerprint !== fingerprint)
                throw new ActionError(
                  "CONFLICT",
                  "Idempotency key already used for a different request",
                );
              replayed = true;
              return action.output.parse(receipt.result);
            }
          }
          const [existingApproval] = await tx
            .select({
              id: workspaceApprovals.id,
              fingerprint: workspaceApprovals.fingerprint,
              status: workspaceApprovals.status,
              executionReceiptKey: workspaceApprovals.executionReceiptKey,
              vetoExpiresAt: workspaceApprovals.vetoExpiresAt,
            })
            .from(workspaceApprovals)
            .where(
              and(
                eq(workspaceApprovals.organizationId, principal.organizationId),
                eq(workspaceApprovals.idempotencyKey, idempotencyKey),
              ),
            );
          if (existingApproval) {
            if (existingApproval.fingerprint !== fingerprint)
              throw new ActionError(
                "CONFLICT",
                "Idempotency key already used for a different request",
              );
            if (
              existingApproval.status === "pending" ||
              existingApproval.status === "pending_veto"
            ) {
              replayed = true;
              return {
                status: "pending_approval",
                approvalId: existingApproval.id,
                ...(existingApproval.status === "pending_veto" &&
                existingApproval.vetoExpiresAt
                  ? { autoRunsAt: existingApproval.vetoExpiresAt.toISOString() }
                  : {}),
              } satisfies PendingApprovalOutcome;
            }
            if (existingApproval.status === "approved") {
              if (existingApproval.executionReceiptKey) {
                const [execReceipt] = await tx
                  .select()
                  .from(actionReceipts)
                  .where(
                    and(
                      eq(actionReceipts.organizationId, principal.organizationId),
                      eq(
                        actionReceipts.key,
                        existingApproval.executionReceiptKey,
                      ),
                    ),
                  );
                if (execReceipt) {
                  replayed = true;
                  return action.output.parse(execReceipt.result);
                }
              }
              throw new ActionError(
                "CONFLICT",
                "Approval already approved and awaiting execution",
              );
            }
            throw new ActionError(
              "CONFLICT",
              `Approval request already ${existingApproval.status}`,
            );
          }
        }
        if (
          agentActor &&
          !isRunCompletion &&
          (principal.managedAgent || agentActor.runId)
        ) {
          const rateLimiter = this.ports?.get(AgentActionRateLimitPort);
          if (rateLimiter) {
            const quota = await rateLimiter.consumeActionQuota(tx, {
              organizationId: principal.organizationId,
              agentId: agentActor.id,
              ...(agentActor.runId ? { runId: agentActor.runId } : {}),
              action: name,
              mutation: action.mutation,
            });
            if (!quota.allowed) {
              throw new ActionError("FORBIDDEN", quota.reason);
            }
          }
        }

        const isServiceActor = principal.actor.kind === "service";
        const now =
          action.mutation && !action.governanceExcluded && !isServiceActor
            ? await resolveDbNow(tx)
            : new Date();
        const requesterKind: RequesterKind | null = personalAiActor
          ? "personal_ai"
          : automationActor
            ? "automation"
            : agentActor
              ? "agent"
              : isServiceActor
                ? null
                : "user";
        const requesterId = personalAiActor
          ? personalAiActor.id
          : automationActor
            ? automationActor.automation!.id
            : agentActor
              ? agentActor.id
              : principal.actor.id;

        let requestedByMemberId: string | null = null;
        let originKind: ApprovalOriginKind | null = null;
        let originRefId: string | null = null;
        let scheduleId: string | null = null;
        let scheduleDefinitionHash: string | null = null;
        let scheduleTriggerKind: "cron" | "manual" | "resumed" | null = null;
        let scheduleStandingFailed = false;
        let automationStandingFailed = false;
        let automationDefinitionHash: string | null = null;
        let pairedScheduleRunId: string | null = null;
        let redraftAttempt = 0;
        let redraftedFromApprovalId: string | null = null;

        const effectivePairedLease =
          options?.pairedScheduleLease ?? principal.pairedScheduleLease;
        const leaseCaller = preHumanUser ?? personalAiActor;
        if (effectivePairedLease && leaseCaller) {
          const leaseVerify = await this.ports
            ?.get(ScheduleStandingPort)
            ?.verifyPairedRunLease?.(tx, {
              organizationId: principal.organizationId,
              scheduleRunId: effectivePairedLease.scheduleRunId,
              leaseToken: effectivePairedLease.leaseToken,
              callerUserId: leaseCaller.id,
            });
          if (!leaseVerify || !leaseVerify.ok) {
            throw new ActionError("CONFLICT", "Invalid paired schedule lease");
          }
          pairedScheduleRunId = effectivePairedLease.scheduleRunId;
          scheduleId = leaseVerify.scheduleId;
          scheduleDefinitionHash = leaseVerify.scheduleDefinitionHash;
          scheduleTriggerKind = "cron";
        }

        let policyTrace: ApprovalPolicyDecisionTrace | null = null;
        let shouldInterceptApproval = false;
        let pendingVetoExpiresAt: Date | null = null;
        let pendingReservationId: string | null = null;
        let executionAuthorizationId: string | undefined;

        if (
          action.mutation &&
          !action.governanceExcluded &&
          !isServiceActor &&
          requesterKind !== null
        ) {
          if (agentActor) {
            const resolvedOrigin = await resolveAgentOriginInTx(
              tx,
              this.ports,
              principal.organizationId,
              agentActor,
              agentOwnerUserId,
            );
            requestedByMemberId = resolvedOrigin.requestedByMemberId;
            scheduleId = resolvedOrigin.scheduleId;
            scheduleDefinitionHash = resolvedOrigin.scheduleDefinitionHash;
            scheduleTriggerKind = resolvedOrigin.scheduleTriggerKind;
            scheduleStandingFailed = resolvedOrigin.scheduleStandingFailed;
            originKind = resolvedOrigin.originKind;
            originRefId = resolvedOrigin.originRefId;
            redraftAttempt = resolvedOrigin.redraftAttempt;
            redraftedFromApprovalId = resolvedOrigin.redraftedFromApprovalId;
          } else if (automationActor) {
            const automationPort = this.ports?.get(AutomationApprovalPort);
            const standing = await automationPort?.standing(tx, {
              organizationId: principal.organizationId,
              automationId: automationActor.automation!.id,
              retryKey: idempotencyKey ?? null,
            });
            if (automationPort && !standing?.ok) {
              automationStandingFailed = true;
            }
            requestedByMemberId = standing?.ok
              ? standing.responsibleMemberId
              : null;
            automationDefinitionHash = standing?.ok
              ? (standing.definitionHash ?? null)
              : null;
            originKind = "automation_rule";
            originRefId = automationActor.automation!.id;
          } else if (personalAiActor) {
            requestedByMemberId = personalAiActor.id;
            originKind = pairedScheduleRunId ? "schedule" : "personal_token";
            originRefId =
              pairedScheduleRunId ?? personalAiActor.personalAi?.tokenId ?? null;
          } else if (preHumanUser) {
            requestedByMemberId = preHumanUser.id;
            originKind = pairedScheduleRunId ? "schedule" : "interactive";
            originRefId = pairedScheduleRunId;
          }

          const runtimeStateRow = await lockRuntimeStateShare(
            tx,
            principal.organizationId,
          );
          const { content: txApprovalPolicy } = await loadApprovalPolicyStrict(
            tx,
            principal.organizationId,
          );
          const grantStatesMap = await loadGrantStatesForEvaluationInTx(
            tx,
            principal.organizationId,
            txApprovalPolicy,
          );
          const facts = action.approvalPolicyFacts
            ? await action.approvalPolicyFacts(parsed, {
                ...principal,
                tx,
                ...(prepared !== undefined ? { prepared } : {}),
              })
            : {};

          policyTrace = evaluateApprovalPolicy({
            policy: txApprovalPolicy,
            now,
            action: {
              name,
              plugin: action.plugin,
              mutation: action.mutation,
              riskTier: action.riskTier,
              externalSend: action.externalSend,
              alwaysRequireAgentApproval: action.alwaysRequireAgentApproval,
              governanceExcluded: action.governanceExcluded,
              governanceCategories: action.governanceCategories,
              allowPolicyGrant: action.allowPolicyGrant,
            },
            actor: {
              requesterKind,
              requesterId,
              userId: requestedByMemberId,
              agentId: agentActor?.id ?? null,
              personalTokenId: personalAiActor?.personalAi?.tokenId ?? null,
              automationRuleId: automationStandingFailed
                ? null
                : (automationActor?.automation?.id ?? null),
              automationDefinitionHash,
              scheduleId,
              scheduleDefinitionHash,
              triggerKind: scheduleTriggerKind,
              identityEnabled: agentIdentityEnabled,
              hasApprovedBy,
              isUiPlugin: Boolean(uiPluginActor),
              forceApproval: principal.forceApproval === true,
              ...(redraftAttempt > 0 ? { redraftAttempt } : {}),
            },
            agentAutonomyDecision: rawAutonomyDecision,
            agentActionOverride,
            externalTool: txExternalTool
              ? {
                  installationId: txExternalTool.appId,
                  toolName: txExternalTool.toolName,
                  schemaHash: txExternalTool.pinnedHash ?? null,
                  defaultApproval: txExternalTool.defaultApproval,
                  ...(txExternalTool.requiresReconfirmation !== undefined
                    ? {
                        requiresReconfirmation:
                          txExternalTool.requiresReconfirmation,
                      }
                    : {}),
                }
              : null,
            runtimeState: runtimeStateRow ?? null,
            grantStates: grantStatesMap,
            reservationLedgerReady: true,
            facts,
          });

          const originalResponsibleUserIds = [
            ...new Set(
              [requestedByMemberId, agentOwnerUserId].filter(
                (id): id is string => typeof id === "string" && id.length > 0,
              ),
            ),
          ];
          if (originalResponsibleUserIds.length > 0) {
            policyTrace = {
              ...policyTrace,
              originalResponsibleUserIds,
            };
          }

          if (
            (scheduleStandingFailed || automationStandingFailed) &&
            policyTrace.outcome !== "block" &&
            (policyTrace.matchedGrantId !== null ||
              policyTrace.decidingLayer === "trust_grant" ||
              policyTrace.outcome === "veto_window" ||
              (scheduleStandingFailed && policyTrace.outcome !== "require_approval"))
          ) {
            policyTrace = {
              ...policyTrace,
              outcome: "require_approval",
              decidingLayer: "workspace_guardrail",
              matchedGrantId: null,
              vetoWindowMinutes: null,
              blockedReason: scheduleStandingFailed
                ? "Scheduled job standing verification failed; manual approval required"
                : "Automation rule standing verification failed; trust grant cannot apply",
            };
          }

          if (policyTrace.outcome === "block") {
            throw new ActionError(
              policyTrace.decidingLayer === "schema_drift"
                ? "CONFLICT"
                : "FORBIDDEN",
              policyTrace.blockedReason ??
                `Action "${name}" is blocked by workspace approval policy`,
            );
          }

          const rawScheduledFor = facts["scheduledForAt"];
          const parsedScheduledFor =
            rawScheduledFor instanceof Date
              ? rawScheduledFor
              : typeof rawScheduledFor === "string" &&
                  !Number.isNaN(Date.parse(rawScheduledFor))
                ? new Date(rawScheduledFor)
                : null;

          if (
            (policyTrace.outcome === "allow" &&
              policyTrace.decidingLayer === "trust_grant" &&
              policyTrace.matchedGrantId) ||
            policyTrace.outcome === "veto_window"
          ) {
            const matchedGrant = policyTrace.matchedGrantId
              ? txApprovalPolicy.trustGrants.find(
                  (g) => g.id === policyTrace!.matchedGrantId,
                )
              : undefined;
            if (!matchedGrant) {
              policyTrace = {
                ...policyTrace,
                outcome: "require_approval",
                decidingLayer: "workspace_guardrail",
                matchedGrantId: null,
                vetoWindowMinutes: null,
              };
              shouldInterceptApproval = true;
            } else {
              const reservation = await reserveGrantBudgetInTx(tx, {
                organizationId: principal.organizationId,
                grant: matchedGrant,
                facts,
                dbNow: now,
                scheduledForAt: parsedScheduledFor,
                runtimeStateAlreadyLocked: true,
              });
              if (!reservation.ok) {
                policyTrace = {
                  ...policyTrace,
                  outcome: "require_approval",
                  decidingLayer: "workspace_guardrail",
                  matchedGrantId: null,
                  vetoWindowMinutes: null,
                  blockedReason: reservation.reason,
                };
                shouldInterceptApproval = true;
              } else if (reservation.effectiveMode === "auto") {
                const lockedNow = reservation.effectiveNow;
                await consumeGrantReservationInTx(
                  tx,
                  principal.organizationId,
                  reservation.reservationId,
                  lockedNow,
                );
                await tx
                  .update(workspaceGrantState)
                  .set({ lastExecutedAt: lockedNow, updatedAt: lockedNow })
                  .where(
                    and(
                      eq(
                        workspaceGrantState.organizationId,
                        principal.organizationId,
                      ),
                      eq(workspaceGrantState.grantId, matchedGrant.id),
                    ),
                  );
                const parsedTargetRef = RecordReference.safeParse(
                  facts["targetRecordRef"],
                );
                executionAuthorizationId = await mintExecutionAuthorizationInTx(
                  tx,
                  {
                    organizationId: principal.organizationId,
                    action: name,
                    requesterKind,
                    requesterId,
                    responsibleMemberId:
                      requestedByMemberId ?? principal.actor.id,
                    basis: "policy_grant",
                    grantId: matchedGrant.id,
                    grantContentHash: reservation.grantContentHash,
                    revocationGeneration:
                      reservation.grantState.revocationGeneration,
                    ...(parsedTargetRef.success
                      ? { targetRecordRef: parsedTargetRef.data }
                      : {}),
                    reservationId: reservation.reservationId,
                    contentFingerprint: fingerprint,
                    factsJson: facts,
                  },
                );
              } else {
                const vetoMinutes =
                  matchedGrant.vetoWindowMinutes ??
                  policyTrace.vetoWindowMinutes ??
                  60;
                policyTrace = {
                  ...policyTrace,
                  outcome: "veto_window",
                  vetoWindowMinutes: vetoMinutes,
                };
                pendingVetoExpiresAt = new Date(
                  reservation.effectiveNow.getTime() + vetoMinutes * 60_000,
                );
                pendingReservationId = reservation.reservationId;
                shouldInterceptApproval = true;
              }
            }
          } else {
            shouldInterceptApproval = policyTrace.outcome === "require_approval";
            if (
              !shouldInterceptApproval &&
              policyTrace.outcome === "allow" &&
              (action.allowPolicyGrant || action.externalSend) &&
              requesterKind === "user" &&
              !uiPluginActor
            ) {
              const parsedTargetRef = RecordReference.safeParse(
                facts["targetRecordRef"],
              );
              executionAuthorizationId = await mintExecutionAuthorizationInTx(
                tx,
                {
                  organizationId: principal.organizationId,
                  action: name,
                  requesterKind,
                  requesterId,
                  responsibleMemberId: requestedByMemberId ?? principal.actor.id,
                  basis: "direct_human",
                  ...(parsedTargetRef.success
                    ? { targetRecordRef: parsedTargetRef.data }
                    : {}),
                  contentFingerprint: fingerprint,
                  factsJson: facts,
                },
              );
            }
          }
        } else if (!action.mutation && !action.governanceExcluded) {
          shouldInterceptApproval = Boolean(isAgent && decision === "approve");
          if (shouldInterceptApproval && agentActor) {
            const resolvedOrigin = await resolveAgentOriginInTx(
              tx,
              this.ports,
              principal.organizationId,
              agentActor,
              agentOwnerUserId,
            );
            requestedByMemberId = resolvedOrigin.requestedByMemberId;
            scheduleId = resolvedOrigin.scheduleId;
            scheduleDefinitionHash = resolvedOrigin.scheduleDefinitionHash;
            scheduleTriggerKind = resolvedOrigin.scheduleTriggerKind;
            originKind = resolvedOrigin.originKind;
            originRefId = resolvedOrigin.originRefId;
            redraftAttempt = resolvedOrigin.redraftAttempt;
            redraftedFromApprovalId = resolvedOrigin.redraftedFromApprovalId;
            const originalResponsibleUserIds = [
              ...new Set(
                [requestedByMemberId, agentOwnerUserId].filter(
                  (id): id is string => typeof id === "string" && id.length > 0,
                ),
              ),
            ];
            policyTrace = {
              outcome: "require_approval",
              decidingLayer: "agent_ceiling",
              matchedExtraCheckIds: [],
              matchedGrantId: null,
              requiredApproverRole: "any_approver",
              requireFourEyes: false,
              factsSnapshot: {},
              ...(originalResponsibleUserIds.length > 0
                ? { originalResponsibleUserIds }
                : {}),
            };
          }
        }

        if (shouldInterceptApproval) {
          if (!requesterKind) {
            throw new ActionError(
              "FORBIDDEN",
              "Service actors cannot enter approval workflows",
            );
          }
          if (uiPluginActor) {
            throw new ActionError(
              "FORBIDDEN",
              `Action "${name}" requires workspace approval and cannot be queued from a Runtime UI Plugin`,
            );
          }
          if (isExternalToolInvoke && txExternalTool?.requiresReconfirmation) {
            throw new ActionError(
              "CONFLICT",
              `External MCP tool "${externalToolInput!.appSlug}.${externalToolInput!.toolName}" definition changed upstream; a workspace owner must re-confirm it before invocation`,
            );
          }
          const approvalId = randomUUID();
          const approvalAgentId = personalAiActor
            ? personalAiActor.personalAi?.tokenId
              ? `personal-ai:${personalAiActor.personalAi.tokenId}`
              : `user:${personalAiActor.id}`
            : automationActor
              ? `automation:${automationActor.automation!.id}`
              : preHumanUser
                ? `user:${preHumanUser.id}`
                : principal.actor.id;
          const batchId = principal.approvalBatch?.id ?? null;
          const batchLabel = principal.approvalBatch?.label ?? null;
          const runId =
            principal.actor.kind === "agent"
              ? (principal.actor.runId ?? null)
              : pairedScheduleRunId;
          const invokeReason =
            externalToolInput?.reason && externalToolInput.reason.trim().length > 0
              ? externalToolInput.reason.trim()
              : null;
          const approvalReason =
            principal.approvalReason ??
            invokeReason ??
            (personalAiActor && canonicalExternalTool
              ? `Personal AI (${personalAiActor.personalAi!.name}) requested always-approve tool ${canonicalExternalTool}`
              : automationActor && canonicalExternalTool
                ? `An automation requested always-approve tool ${canonicalExternalTool}`
                : null);
          const approvalInput = action.bindApprovalInput
            ? await action.bindApprovalInput(parsed, {
                ...principal,
                tx,
                ...(prepared !== undefined ? { prepared } : {}),
              })
            : parsed;
          const expiresAt = policyTrace?.expiresAfterHours
            ? new Date(
                now.getTime() + policyTrace.expiresAfterHours * 3_600_000,
              )
            : null;
          const isVetoWindow = Boolean(pendingVetoExpiresAt);
          await tx.insert(workspaceApprovals).values({
            organizationId: principal.organizationId,
            id: approvalId,
            agentId: approvalAgentId,
            runId,
            action: name,
            riskTier: action.riskTier,
            input: approvalInput,
            permissions: [...principal.permissions],
            allowedActions: principal.allowedActions
              ? [...principal.allowedActions]
              : null,
            reason: approvalReason,
            idempotencyKey: idempotencyKey ?? null,
            fingerprint,
            status: isVetoWindow ? "pending_veto" : "pending",
            version: 1,
            requestedAt: now,
            requesterKind,
            requesterId,
            batchId,
            batchLabel,
            contentVersion: 1,
            policyDecision: policyTrace,
            requiredApproverRole: policyTrace?.requiredApproverRole ?? null,
            requireFourEyes: policyTrace?.requireFourEyes ?? false,
            expiresAt: isVetoWindow ? null : expiresAt,
            vetoExpiresAt: pendingVetoExpiresAt,
            reservationId: pendingReservationId,
            requestedByMemberId,
            originKind,
            originRefId,
            redraftAttempt,
            redraftedFromApprovalId,
          });
          const event = {
            id: randomUUID(),
            type: "workspace.approval.requested",
            aggregateId: approvalId,
            organizationId: principal.organizationId,
            occurredAt: now.toISOString(),
            actor: principal.actor,
            payload: {
              approvalId,
              agentId: approvalAgentId,
              runId,
              action: name,
              riskTier: action.riskTier,
              requesterKind,
              requesterId,
              batchId,
              contentVersion: 1,
              ...(pendingVetoExpiresAt
                ? { vetoExpiresAt: pendingVetoExpiresAt.toISOString() }
                : {}),
            },
          };
          if (this.bus) {
            await this.bus.publish(event, { tx });
          } else {
            await tx.insert(outbox).values({
              id: event.id,
              organizationId: event.organizationId,
              aggregateId: event.aggregateId,
              type: event.type,
              occurredAt: now,
              actor: event.actor,
              payload: event.payload,
              nextAttemptAt: now,
            });
          }
          pendingApprovalId = approvalId;
          return {
            status: "pending_approval",
            approvalId,
            ...(pendingVetoExpiresAt
              ? { autoRunsAt: pendingVetoExpiresAt.toISOString() }
              : {}),
          } satisfies PendingApprovalOutcome;
        }
        const touched = new Map<string, RecordReference>();
        const touch = (reference: RecordReference) => {
          const parsedReference = RecordReference.safeParse(reference);
          if (!parsedReference.success || touched.size >= MAX_TOUCHED) return;
          const { module, type, id } = parsedReference.data;
          touched.set(JSON.stringify([module, type, id]), { module, type, id });
        };
          const result = await this.registry.invoke(name, parsed, {
            ...principal,
            tx,
            ...(idempotencyKey ? { receiptKey: idempotencyKey } : {}),
            ...(action.mutation && idempotencyKey ? { touch } : {}),
            ...(action.mutation ? { onAbort, onCommit } : {}),
            ...(prepared !== undefined ? { prepared } : {}),
            ...(executionAuthorizationId ? { executionAuthorizationId } : {}),
          });
          if (action.mutation && idempotencyKey)
            await tx.insert(actionReceipts).values({
              organizationId: principal.organizationId,
              key: idempotencyKey,
              action: name,
              fingerprint,
              result: withoutSecretFields(result, action.secretResultFields),
              actor: principal.actor,
              touched: [...touched.values()],
            });
          committedTouched = [...touched.values()];
          return result;
        },
        {
          accessMode:
            action.mutation ||
            preDecision === "approve" ||
            consumesAgentQuota
              ? "read write"
              : "read only",
        },
      );
    } catch (error) {
      if (abortHooks.length > 0) {
        try {
          await this.db.transaction(
            async (abortTx) => {
              for (const hook of abortHooks) {
                await hook(abortTx);
              }
            },
            { accessMode: "read write" },
          );
        } catch {
          // Best effort: preserve the action's own error and failure outcome.
        }
      }
      throw error;
    }
    if (!replayed && commitHooks.length > 0) {
      for (const hook of commitHooks) {
        try {
          await hook();
        } catch {
          // Best effort: transaction already committed.
        }
      }
    }
    if (
      !replayed &&
      (action.mutation || Boolean(pendingApprovalId)) &&
      this.bus?.notify
    ) {
      try {
        this.bus.notify();
      } catch {
        // Best effort: never fail a committed action if outbox wake errors.
      }
    }
    if (
      !replayed &&
      (action.mutation || pendingApprovalId) &&
      this.#onMutationCommitted
    ) {
      try {
        await this.#onMutationCommitted({
          organizationId: principal.organizationId,
          action: name,
          touched: committedTouched,
          input: parsed,
          result,
          ...(pendingApprovalId ? { pendingApprovalId } : {}),
        });
      } catch {
        // Best effort: never fail a committed action if hint dispatch errors.
      }
    }
    return result;
  }
}
