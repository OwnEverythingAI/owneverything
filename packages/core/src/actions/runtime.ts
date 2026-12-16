import { createHash, randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import {
  Actor,
  AgentActionRateLimitPort,
  AgentAutonomyPolicy,
  ApprovalPolicyConfiguration,
  DEFAULT_AGENT_AUTONOMY_POLICY,
  DEFAULT_APPROVAL_POLICY,
  ExternalToolPort,
  Id,
  RecordReference,
  appIdForPlugin,
  type ActionRiskTier,
  type AutonomyDecision,
  type ExternalToolDescriptor,
  type InvokeExternalToolInput,
  type PendingApprovalOutcome,
  type RequesterKind,
} from "@owneverything/contracts";
import { currentConfiguration } from "../configuration/store.ts";
import type { Db, DbExecutor } from "../db/index.ts";
import { actionFailures, actionReceipts } from "../db/records.ts";
import { outbox } from "../db/schema.ts";
import type { EventBus } from "../events/bus.ts";
import type { PortRegistry } from "../plugins/ports.ts";
import { managedAgents } from "../workspace/agent-schema.ts";
import { workspaceApprovals } from "../workspace/approval-schema.ts";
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
export const APPROVAL_POLICY_KEY = "workspace.approval.policy";

async function loadApprovalPolicySafe(
  db: DbExecutor,
  organizationId: string,
): Promise<ApprovalPolicyConfiguration> {
  try {
    const current = await currentConfiguration(
      db,
      organizationId,
      APPROVAL_POLICY_KEY,
    );
    return ApprovalPolicyConfiguration.parse(current?.content ?? {});
  } catch {
    return ApprovalPolicyConfiguration.parse(DEFAULT_APPROVAL_POLICY);
  }
}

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
  ): Promise<unknown> {
    let action: ReturnType<ActionRegistry["get"]> | undefined;
    try {
      action = this.registry.get(name);
    } catch {
      // Unknown names come from callers; they are not recorded verbatim.
    }
    try {
      return await this.#execute(name, input, principal, idempotencyKey);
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
      principal.actor.kind === "user" &&
      principal.actor.personalAi &&
      !action.personalAiCallable
    ) {
      throw new ActionError(
        "FORBIDDEN",
        `Action "${name}" requires a browser session or operator CLI and cannot be called through a Personal AI Connection`,
      );
    }
    const parsed = action.input.parse(input);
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
    if (externalToolInput && (agentActor || personalAiActor)) {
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
    const preApprovalPolicy =
      action.externalSend || principal.forceApproval === true
        ? await loadApprovalPolicySafe(this.db, principal.organizationId)
        : {
            fourEyesApproval: false,
            humanConfirmationForAiSends: false,
            requireBatchReviewAbove: 20,
          };
    const isAiRequester =
      isAgent || personalAiActor !== null || automationActor !== null;
    const preHumanUser =
      !isAiRequester && principal.actor.kind === "user"
        ? principal.actor
        : null;
    const preAiExternalSendApproval =
      isAiRequester &&
      action.externalSend &&
      !hasApprovedBy &&
      preApprovalPolicy.humanConfirmationForAiSends;
    const preHumanExternalSendApproval = Boolean(
      preHumanUser &&
        !hasApprovedBy &&
        (principal.forceApproval === true ||
          (action.externalSend && preApprovalPolicy.fourEyesApproval)),
    );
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
          : (action.alwaysRequireAgentApproval || preAiExternalSendApproval) &&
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
          let txExternalTool = preExternalTool;
          if (
            externalToolInput &&
            (isAgent || personalAiActor || automationActor)
          ) {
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
          const txApprovalPolicy =
            action.externalSend || principal.forceApproval === true
              ? await loadApprovalPolicySafe(tx, principal.organizationId)
              : {
                  fourEyesApproval: false,
                  humanConfirmationForAiSends: false,
                  requireBatchReviewAbove: 20,
                };
          const aiExternalSendNeedsApproval =
            isAiRequester &&
            action.externalSend &&
            !hasApprovedBy &&
            txApprovalPolicy.humanConfirmationForAiSends;
          const humanExternalSendNeedsApproval = Boolean(
            preHumanUser &&
              !hasApprovedBy &&
              (principal.forceApproval === true ||
                (action.externalSend && txApprovalPolicy.fourEyesApproval)),
          );
          if (isAgent) {
            const [agentRow] = await tx
              .select({
                autonomyPolicy: managedAgents.autonomyPolicy,
                enabled: managedAgents.enabled,
              })
              .from(managedAgents)
              .where(
                and(
                  eq(managedAgents.organizationId, principal.organizationId),
                  eq(managedAgents.agentId, principal.actor.id),
                ),
              );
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
            decision =
              isCheckpointRequest && rawDecision === "approve"
                ? "auto"
                : (action.alwaysRequireAgentApproval ||
                      aiExternalSendNeedsApproval) &&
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
          const personalAiNeedsApproval = Boolean(
            (personalAiActor || automationActor) &&
              isExternalToolInvoke &&
              txExternalTool?.defaultApproval === "always_approve",
          );
          const shouldInterceptApproval =
            (isAgent && decision === "approve") ||
            personalAiNeedsApproval ||
            aiExternalSendNeedsApproval ||
            humanExternalSendNeedsApproval;
        action.validate(parsed);
        await action.authorize(parsed, { ...principal, tx });
        if (
          idempotencyKey &&
          (action.mutation || shouldInterceptApproval)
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
            replayed = true;
            return {
              status: "pending_approval",
              approvalId: existingApproval.id,
            } satisfies PendingApprovalOutcome;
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
        if (shouldInterceptApproval) {
          if (isExternalToolInvoke && txExternalTool?.requiresReconfirmation) {
            throw new ActionError(
              "CONFLICT",
              `External MCP tool "${externalToolInput!.appSlug}.${externalToolInput!.toolName}" definition changed upstream; a workspace owner must re-confirm it before invocation`,
            );
          }
          const approvalId = randomUUID();
          const now = new Date();
          const requesterKind: RequesterKind = personalAiActor
            ? "personal_ai"
            : automationActor
              ? "automation"
              : agentActor
                ? "agent"
                : "user";
          const requesterId = personalAiActor
            ? personalAiActor.id
            : automationActor
              ? automationActor.automation!.id
              : agentActor
                ? agentActor.id
                : principal.actor.id;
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
              : null;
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
            ? await action.bindApprovalInput(parsed, { ...principal, tx })
            : parsed;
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
            status: "pending",
            version: 1,
            requestedAt: now,
            requesterKind,
            requesterId,
            batchId,
            batchLabel,
            contentVersion: 1,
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
            preAiExternalSendApproval ||
            preHumanExternalSendApproval ||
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
