import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import {
  ReconcileSuppressionsInput,
  ReconcileSuppressionsResult,
  SuppressionReplayPort,
  type BufferedSuppressionItem,
  type SuppressionReason,
  type SuppressionScope,
} from "@owneverything/contracts";
import { ActionError, type ActionRegistry } from "../actions/registry.ts";
import type { DbExecutor } from "../db/index.ts";
import type { PortRegistry } from "../plugins/ports.ts";
import {
  isSendBarrierBlocked,
  markSendBarrierClearedInMemory,
  parseSendBarrierEnv,
} from "../security/send-barrier.ts";
import { normalizeSuppressionTarget } from "../security/unsubscribe-token.ts";
import { acquireEmailBatchLocks } from "../email/locks.ts";
import {
  contactSuppressions,
  sendBarrierResolutions,
  workspaceReplayedSuppressions,
} from "./suppression-schema.ts";

export const SUPPRESSION_RECONCILE = "suppression:reconcile";

function extractRecipientAddress(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const angleMatch = /<([^<>]+)>/.exec(trimmed);
  const candidate = angleMatch ? angleMatch[1]! : trimmed;
  return normalizeSuppressionTarget(candidate, "address");
}

/**
 * Checks whether an email recipient (exact normalized address or domain) is
 * suppressed in `workspace_replayed_suppressions`.
 *
 * Accepts either a scope allowlist array (backward compatible) or an options
 * object `{ scopes, reasons, matchMode }`:
 * - `matchMode: "all"` (default): matches rows whose scope is in `scopes` AND
 *   whose reason is in `reasons` (when both are given).
 * - `matchMode: "any"`: matches rows whose scope is in `scopes` OR whose
 *   reason is in `reasons` (used by transactional 1:1 Inbox/Support replies
 *   so explicit `"outbound"` suppressions and `"hard_bounce"` / `"complaint"`
 *   always block while `"marketing_all"` `"unsubscribe"` does not).
 */
export async function isRecipientSuppressedByReplay(
  db: DbExecutor,
  organizationId: string,
  recipientEmail: string,
  options:
    | readonly SuppressionScope[]
    | {
        readonly scopes?: readonly SuppressionScope[];
        readonly reasons?: readonly SuppressionReason[];
        readonly matchMode?: "all" | "any";
      } = ["outbound", "marketing_all", "broadcast"],
): Promise<boolean> {
  const scopes = Array.isArray(options)
    ? options
    : (options as { readonly scopes?: readonly SuppressionScope[] }).scopes;
  const reasons = Array.isArray(options)
    ? undefined
    : (options as { readonly reasons?: readonly SuppressionReason[] }).reasons;
  const matchMode = Array.isArray(options)
    ? "all"
    : ((options as { readonly matchMode?: "all" | "any" }).matchMode ?? "all");

  const hasScopes = Boolean(scopes && scopes.length > 0);
  const hasReasons = Boolean(reasons && reasons.length > 0);
  if (matchMode === "all") {
    if (scopes !== undefined && !hasScopes) return false;
    if (reasons !== undefined && !hasReasons) return false;
    if (!hasScopes && !hasReasons) return false;
  } else if (!hasScopes && !hasReasons) {
    return false;
  }

  const normalizedEmail = extractRecipientAddress(recipientEmail);
  if (!normalizedEmail) return false;
  const atIndex = normalizedEmail.indexOf("@");
  const domain = normalizedEmail.slice(atIndex + 1);

  const scopeFilter = hasScopes
    ? inArray(workspaceReplayedSuppressions.scope, [...scopes!])
    : undefined;
  const reasonFilter = hasReasons
    ? inArray(workspaceReplayedSuppressions.reason, [...reasons!])
    : undefined;
  const policyFilter =
    scopeFilter && reasonFilter
      ? matchMode === "any"
        ? or(scopeFilter, reasonFilter)
        : and(scopeFilter, reasonFilter)
      : (scopeFilter ?? reasonFilter);

  const [match] = await db
    .select({ id: workspaceReplayedSuppressions.id })
    .from(workspaceReplayedSuppressions)
    .where(
      and(
        eq(workspaceReplayedSuppressions.organizationId, organizationId),
        eq(workspaceReplayedSuppressions.channel, "email"),
        isNull(workspaceReplayedSuppressions.revokedAt),
        policyFilter,
        or(
          and(
            eq(workspaceReplayedSuppressions.matchKind, "address"),
            eq(workspaceReplayedSuppressions.targetNormalized, normalizedEmail),
          ),
          and(
            eq(workspaceReplayedSuppressions.matchKind, "domain"),
            eq(workspaceReplayedSuppressions.targetNormalized, domain),
          ),
        ),
      ),
    )
    .limit(1);
  return Boolean(match);
}

export function registerSuppressionActions(
  actions: ActionRegistry,
  ports: PortRegistry,
): void {
  actions.register("workspace", {
    name: "workspace.suppression.reconcile",
    description:
      "Idempotently replay externally buffered email suppressions and clear the external startup/rollback send barrier.",
    permission: SUPPRESSION_RECONCILE,
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    personalAiCallable: false,
    input: ReconcileSuppressionsInput,
    output: ReconcileSuppressionsResult,
    authorize: async (input, ctx) => {
      if (ctx.actor.kind !== "service") {
        throw new ActionError(
          "FORBIDDEN",
          "Only trusted host services may reconcile suppressions",
        );
      }
      const barrier = parseSendBarrierEnv();
      if (barrier.state === "malformed") {
        throw new ActionError(
          "CONFLICT",
          "Send barrier configuration is malformed",
        );
      }
      if (
        barrier.state === "active" &&
        barrier.barrierId !== null &&
        input.barrierId !== undefined &&
        input.barrierId !== barrier.barrierId
      ) {
        throw new ActionError(
          "CONFLICT",
          "Reconciliation barrierId does not match active send barrier",
        );
      }
      if (
        input.barrierId &&
        input.finalize &&
        (barrier.state !== "active" || barrier.barrierId !== input.barrierId)
      ) {
        throw new ActionError(
          "CONFLICT",
          "No matching active named send barrier for finalized reconciliation",
        );
      }
    },
    handler: async (input, ctx) => {
      const barrier = parseSendBarrierEnv();

      const normalizedItems: BufferedSuppressionItem[] = [];
      const emailTargets: string[] = [];
      for (const item of input.suppressions) {
        const normalizedTarget = normalizeSuppressionTarget(
          item.targetNormalized,
          item.matchKind,
        );
        if (!normalizedTarget) {
          throw new ActionError(
            "INVALID_INPUT",
            `Invalid ${item.matchKind} suppression target`,
          );
        }
        const normalizedItem: BufferedSuppressionItem = {
          ...item,
          targetNormalized: normalizedTarget,
        };
        normalizedItems.push(normalizedItem);
        if (normalizedItem.channel === "email") {
          emailTargets.push(normalizedItem.targetNormalized);
        }
      }

      if (emailTargets.length > 0) {
        await acquireEmailBatchLocks(ctx.tx, ctx.organizationId, emailTargets);
      }

      const newlyInsertedItems: BufferedSuppressionItem[] = [];

      for (const normalizedItem of normalizedItems) {

        const [existingContact] = await ctx.tx
          .select({
            id: contactSuppressions.id,
            revokedAt: contactSuppressions.revokedAt,
          })
          .from(contactSuppressions)
          .where(
            and(
              eq(contactSuppressions.organizationId, ctx.organizationId),
              eq(contactSuppressions.channel, normalizedItem.channel),
              eq(contactSuppressions.sourceEventId, normalizedItem.sourceEventId),
            ),
          )
          .limit(1)
          .for("update");

        const alreadyRevokedAt = existingContact?.revokedAt ?? null;
        const inserted = await ctx.tx
          .insert(workspaceReplayedSuppressions)
          .values({
            organizationId: ctx.organizationId,
            id: randomUUID(),
            channel: normalizedItem.channel,
            matchKind: normalizedItem.matchKind,
            targetNormalized: normalizedItem.targetNormalized,
            scope: normalizedItem.scope,
            reason: normalizedItem.reason,
            sourceEventId: normalizedItem.sourceEventId,
            createdAt: new Date(normalizedItem.createdAt),
            revokedAt: alreadyRevokedAt,
          })
          .onConflictDoNothing({
            target: [
              workspaceReplayedSuppressions.organizationId,
              workspaceReplayedSuppressions.sourceEventId,
            ],
          })
          .returning({ id: workspaceReplayedSuppressions.id });
        if (inserted.length > 0) {
          if (!alreadyRevokedAt) {
            newlyInsertedItems.push(normalizedItem);
          }
          continue;
        }

        const [existing] = await ctx.tx
          .select({
            channel: workspaceReplayedSuppressions.channel,
            matchKind: workspaceReplayedSuppressions.matchKind,
            targetNormalized: workspaceReplayedSuppressions.targetNormalized,
            scope: workspaceReplayedSuppressions.scope,
            reason: workspaceReplayedSuppressions.reason,
          })
          .from(workspaceReplayedSuppressions)
          .where(
            and(
              eq(workspaceReplayedSuppressions.organizationId, ctx.organizationId),
              eq(
                workspaceReplayedSuppressions.sourceEventId,
                normalizedItem.sourceEventId,
              ),
            ),
          )
          .limit(1);
        if (
          !existing ||
          existing.channel !== normalizedItem.channel ||
          existing.matchKind !== normalizedItem.matchKind ||
          existing.targetNormalized !== normalizedItem.targetNormalized ||
          existing.scope !== normalizedItem.scope ||
          existing.reason !== normalizedItem.reason
        ) {
          throw new ActionError(
            "CONFLICT",
            `Conflicting suppression payload for sourceEventId "${normalizedItem.sourceEventId}"`,
          );
        }
      }

      let portAppliedCount = 0;
      const replayPort = ports.get(SuppressionReplayPort);
      if (replayPort && newlyInsertedItems.length > 0) {
        const result = await replayPort.replaySuppressions(ctx.tx, {
          organizationId: ctx.organizationId,
          suppressions: newlyInsertedItems,
        });
        portAppliedCount = result.appliedCount;
      }

      const insertedCount = newlyInsertedItems.length;
      const replayedCount = insertedCount;
      const legacyToken = process.env["OWNEVERYTHING_SEND_BARRIER_TOKEN"]?.trim() || null;
      const shouldClearNamedBarrier =
        barrier.state === "active" &&
        barrier.barrierId !== null &&
        input.finalize &&
        input.barrierId === barrier.barrierId;
      const shouldClearUnnamedBarrier =
        barrier.state === "active" &&
        barrier.barrierId === null &&
        !legacyToken &&
        input.finalize;

      if (
        shouldClearNamedBarrier &&
        barrier.state === "active" &&
        barrier.barrierId
      ) {
        const clearedBarrierId = barrier.barrierId;
        const now = new Date();
        await ctx.tx
          .insert(sendBarrierResolutions)
          .values({
            organizationId: ctx.organizationId,
            barrierId: clearedBarrierId,
            replayedCount,
            resolvedAt: now,
          })
          .onConflictDoUpdate({
            target: [
              sendBarrierResolutions.organizationId,
              sendBarrierResolutions.barrierId,
            ],
            set: {
              replayedCount: sql`${sendBarrierResolutions.replayedCount} + ${replayedCount}`,
              resolvedAt: now,
            },
          });
        ctx.onCommit?.(() => {
          markSendBarrierClearedInMemory(ctx.organizationId, clearedBarrierId);
        });
      } else if (shouldClearUnnamedBarrier) {
        ctx.onCommit?.(() => {
          markSendBarrierClearedInMemory(ctx.organizationId, null);
        });
      }

      const barrierCleared = shouldClearUnnamedBarrier
        ? true
        : !(await isSendBarrierBlocked(
            ctx.tx,
            ctx.organizationId,
            undefined,
            { updateMemoryCache: false },
          ));

      return {
        ok: true as const,
        barrierCleared,
        barrierId: input.barrierId ?? null,
        replayedCount,
        insertedCount,
        portAppliedCount,
      };
    },
  });
}
