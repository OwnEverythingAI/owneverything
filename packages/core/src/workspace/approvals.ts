import { createHash, randomUUID } from "node:crypto";
import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, lt, lte, ne, notInArray, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
  AgentAutonomyPolicy,
  AgentRunTriggererPort,
  ApprovalConsequenceReplayInput,
  ApprovalConsequenceReplayResult,
  ApprovalGrantSuggestionsInput,
  ApprovalGrantSuggestionsResult,
  ApprovalPolicyCatalogResult,
  ApprovalPolicyConfigurationV2,
  ApprovalPolicyHistoryPage,
  ApprovalPolicyState,
  ApprovalRenderedPreview,
  ApprovalSummary,
  ApprovalTrustDigestInput,
  ApprovalTrustDigestResult,
  ApproveWorkspaceApproval,
  AutomationApprovalPort,
  BatchApproveWorkspaceApprovals,
  BatchApproveWorkspaceApprovalsResult,
  BatchRejectWorkspaceApprovals,
  BatchRejectWorkspaceApprovalsResult,
  CheckInTrustGrantInput,
  ClaimApprovalCheckpointResume,
  ClaimApprovalCheckpointResumeResult,
  ConfigurationRevision,
  CountWorkspaceApprovals,
  DEFAULT_AGENT_AUTONOMY_POLICY,
  EditWorkspaceApproval,
  EmergencyPauseState,
  ExecutionAuthorizationPort,
  ExternalToolPort,
  GetWorkspaceApproval,
  ListApprovalPolicyHistory,
  ListPersonalAiTokensResult,
  ListTrustGrantStatesResult,
  ListWorkspaceApprovals,
  NotificationDeliveryPort,
  PauseTrustGrantInput,
  PromoteTrustGrantInput,
  PublishApprovalPolicy,
  RecordReference,
  RejectWorkspaceApproval,
  RequestApprovalCheckpoint,
  RequestApprovalCheckpointResult,
  ResumeTrustGrantInput,
  RevertApprovalPolicy,
  RunNowWorkspaceApproval,
  ScheduleLineagePort,
  ScheduleStandingPort,
  SetEmergencyPauseInput,
  SimulateApprovalPolicy,
  SimulateApprovalPolicyResult,
  SuggestedTrustGrant,
  TrustGrantStateView,
  VetoWorkspaceApproval,
  WorkspaceApproval,
  WorkspaceApprovalPage,
  WorkspaceApprovalPendingCount,
  filterPermissionsByEnabledApps,
  type Actor,
  type ApprovalOriginKind,
  type ApprovalPolicyDecisionTrace,
  type BatchApproveResultItem,
  type ExecutionAuthorizationVerificationResult,
  type ExecutionBasis,
  type ExternalToolDescriptor,
  type RequesterKind,
  type RunnerStepCheckpoint,
  type TrustGrantActor,
  type TrustGrantPinnedScope,
  type TrustGrantRule,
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
  currentConfiguration,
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
  ONGOING_CHECKIN_INTERVAL_MS,
  ONGOING_DORMANCY_MS,
  computeGrantContentHash,
  evaluateApprovalPolicy,
  loadApprovalPolicyStrict,
  migrateApprovalPolicyV1ToV2,
  resolveOngoingDormancyAnchorMs,
  validateTrustGrantRule,
} from "./approval-policy.ts";
import {
  workspaceApprovalRuntimeState,
  workspaceApprovals,
  workspaceExecutionAuthorizations,
  workspaceGrantReservations,
  workspaceGrantState,
} from "./approval-schema.ts";
import { workspaceRole } from "./members.ts";
import { workspaceNotificationDeliveries } from "./notification-delivery-schema.ts";
import { personalMcpTokens } from "./personal-token-schema.ts";

export const APPROVAL_READ = "approval:read";
export const APPROVAL_MANAGE = "approval:manage";
export const APPROVAL_CHECKPOINT = "approval:checkpoint";
export const RUNNER_STEP_CHECKPOINT_ACTION = "runner.step.checkpoint";
export const VETO_MAX_LATENESS_MS = 15 * 60_000;

export async function resolveDbNow(tx: DbExecutor): Promise<Date> {
  if (typeof (tx as { execute?: unknown }).execute !== "function") {
    return new Date();
  }
  const nowRows = (await tx.execute(
    sql`select clock_timestamp() as "now"`,
  )) as unknown as Array<{ now: Date | string }>;
  const rawNow = nowRows[0]?.now;
  if (!rawNow) {
    return new Date();
  }
  return rawNow instanceof Date ? rawNow : new Date(rawNow);
}

export async function lockRuntimeStateForPolicyMutation(
  tx: DbExecutor,
  organizationId: string,
): Promise<typeof workspaceApprovalRuntimeState.$inferSelect | null> {
  if (typeof (tx as { execute?: unknown }).execute === "function") {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`approval-runtime-state:${organizationId}`}, 0))`,
    );
  }
  const query = tx
    .select()
    .from(workspaceApprovalRuntimeState)
    .where(eq(workspaceApprovalRuntimeState.organizationId, organizationId));
  const [row] =
    typeof (query as { for?: unknown }).for === "function"
      ? await query.for("update")
      : await query;
  return row ?? null;
}

export async function lockRuntimeStateShare(
  tx: DbExecutor,
  organizationId: string,
): Promise<typeof workspaceApprovalRuntimeState.$inferSelect | null> {
  if (typeof (tx as { execute?: unknown }).execute === "function") {
    await tx.execute(
      sql`select pg_advisory_xact_lock_shared(hashtextextended(${`approval-runtime-state:${organizationId}`}, 0))`,
    );
  }
  const query = tx
    .select()
    .from(workspaceApprovalRuntimeState)
    .where(eq(workspaceApprovalRuntimeState.organizationId, organizationId));
  const [row] =
    typeof (query as { for?: unknown }).for === "function"
      ? await query.for("share")
      : await query;
  return row ?? null;
}

async function sumReservationsInWindow(
  tx: DbExecutor,
  organizationId: string,
  grantId: string,
  windowStart: Date,
  windowEnd: Date,
  timeColumn: "created_at" | "effective_at",
): Promise<{ executions: number; recipients: number; amountMinor: number }> {
  const startIso = windowStart.toISOString();
  const endIso = windowEnd.toISOString();
  const timeCond =
    timeColumn === "created_at"
      ? and(
          gte(workspaceGrantReservations.createdAt, windowStart),
          lte(workspaceGrantReservations.createdAt, windowEnd),
        )
      : sql`coalesce(${workspaceGrantReservations.scheduledForAt}, ${workspaceGrantReservations.createdAt}) >= ${startIso}::timestamptz and coalesce(${workspaceGrantReservations.scheduledForAt}, ${workspaceGrantReservations.createdAt}) <= ${endIso}::timestamptz`;
  const [agg] = await tx
    .select({
      executions: sql<number>`coalesce(sum(${workspaceGrantReservations.executionsCount}), 0)::double precision`,
      recipients: sql<number>`coalesce(sum(${workspaceGrantReservations.recipientsCount}), 0)::double precision`,
      amountMinor: sql<number>`coalesce(sum(${workspaceGrantReservations.amountMinor}), 0)::double precision`,
    })
    .from(workspaceGrantReservations)
    .where(
      and(
        eq(workspaceGrantReservations.organizationId, organizationId),
        eq(workspaceGrantReservations.grantId, grantId),
        inArray(workspaceGrantReservations.status, ["reserved", "consumed"]),
        timeCond,
      ),
    );
  return {
    executions: Number(agg?.executions ?? 0),
    recipients: Number(agg?.recipients ?? 0),
    amountMinor: Number(agg?.amountMinor ?? 0),
  };
}

export async function reserveGrantBudgetInTx(
  tx: DbExecutor,
  input: {
    organizationId: string;
    grant: TrustGrantRule;
    facts: Readonly<Record<string, unknown>>;
    dbNow: Date;
    scheduledForAt?: Date | null;
    runtimeStateAlreadyLocked?: boolean;
  },
): Promise<
  | {
      ok: true;
      reservationId: string;
      grantState: typeof workspaceGrantState.$inferSelect;
      grantContentHash: string;
      effectiveNow: Date;
      effectiveMode: "auto" | "veto_window";
      degradedToVeto: boolean;
    }
  | { ok: false; reason: string }
> {
  const runtimeState = input.runtimeStateAlreadyLocked
    ? (
        await tx
          .select()
          .from(workspaceApprovalRuntimeState)
          .where(
            eq(workspaceApprovalRuntimeState.organizationId, input.organizationId),
          )
      )[0] ?? null
    : await lockRuntimeStateShare(tx, input.organizationId);

  if (runtimeState?.emergencyPausedAt) {
    return { ok: false, reason: "Workspace emergency pause is active" };
  }

  await tx
    .insert(workspaceGrantState)
    .values({
      organizationId: input.organizationId,
      grantId: input.grant.id,
    })
    .onConflictDoNothing();
  const [grantStateRow] = await tx
    .select()
    .from(workspaceGrantState)
    .where(
      and(
        eq(workspaceGrantState.organizationId, input.organizationId),
        eq(workspaceGrantState.grantId, input.grant.id),
      ),
    )
    .for("update");
  if (!grantStateRow) {
    return { ok: false, reason: "Trust grant state unavailable" };
  }
  let grantState = grantStateRow;
  // Sample clock_timestamp() AFTER acquiring workspace_grant_state FOR UPDATE
  // so concurrent transactions serialize reservation timestamps monotonically.
  const effectiveNow = await resolveDbNow(tx);
  if (
    grantState.pausedAt !== null ||
    grantState.revokedAt !== null ||
    grantState.dormantExpiredAt !== null ||
    grantState.autoPausedByBreaker
  ) {
    return { ok: false, reason: "Trust grant is paused" };
  }
  if (!input.grant.enabled) {
    return { ok: false, reason: "Trust grant is disabled" };
  }
  const grantorRole = await workspaceRole(
    tx,
    input.organizationId,
    input.grant.createdByUserId,
  );
  if (grantorRole !== "owner") {
    await tx
      .update(workspaceGrantState)
      .set({
        pausedAt: effectiveNow,
        pauseReason: "grantor_standing_lost",
        revocationGeneration: grantState.revocationGeneration + 1,
        updatedAt: effectiveNow,
      })
      .where(
        and(
          eq(workspaceGrantState.organizationId, input.organizationId),
          eq(workspaceGrantState.grantId, input.grant.id),
        ),
      );
    return {
      ok: false,
      reason: "Trust grant creator no longer holds workspace owner standing",
    };
  }
  if (input.grant.duration === "ongoing") {
    const anchorMs = resolveOngoingDormancyAnchorMs(
      grantState.lastExecutedAt,
      grantState.lastCheckedInAt,
      input.grant.promotedAt,
    );
    if (
      !Number.isFinite(anchorMs) ||
      effectiveNow.getTime() - anchorMs > ONGOING_DORMANCY_MS
    ) {
      await tx
        .update(workspaceGrantState)
        .set({
          dormantExpiredAt: effectiveNow,
          pausedAt: effectiveNow,
          pauseReason: "dormant_30d",
          revocationGeneration: grantState.revocationGeneration + 1,
          updatedAt: effectiveNow,
        })
        .where(
          and(
            eq(workspaceGrantState.organizationId, input.organizationId),
            eq(workspaceGrantState.grantId, input.grant.id),
          ),
        );
      return {
        ok: false,
        reason: "Ongoing trust grant expired due to 30 days of inactivity",
      };
    }
    if (grantState.nextCheckInDueAt === null) {
      return {
        ok: false,
        reason:
          "Ongoing trust grant is missing a 90-day check-in deadline; owner check-in or resume required",
      };
    }
    if (
      grantState.nextCheckInDueAt.getTime() <= effectiveNow.getTime() &&
      grantState.degradedToVetoAt === null
    ) {
      const [degradedRow] = await tx
        .update(workspaceGrantState)
        .set({
          degradedToVetoAt: effectiveNow,
          degradedReason: "checkin_overdue_90d",
          updatedAt: effectiveNow,
        })
        .where(
          and(
            eq(workspaceGrantState.organizationId, input.organizationId),
            eq(workspaceGrantState.grantId, input.grant.id),
          ),
        )
        .returning();
      if (degradedRow) {
        grantState = degradedRow;
      }
    }
  } else if (input.grant.expiresAt !== null) {
    const expiresMs = Date.parse(input.grant.expiresAt);
    if (!Number.isFinite(expiresMs) || expiresMs <= effectiveNow.getTime()) {
      return { ok: false, reason: "Trust grant has expired" };
    }
  }

  const rawRecipients = input.facts["recipientCount"];
  const recipientsCount =
    typeof rawRecipients === "number" && Number.isFinite(rawRecipients)
      ? Math.trunc(rawRecipients)
      : 0;
  if (recipientsCount < 0) {
    return { ok: false, reason: "Invalid negative recipient count" };
  }
  if (
    input.grant.budget.maxRecipientsPerExecution !== undefined &&
    recipientsCount > input.grant.budget.maxRecipientsPerExecution
  ) {
    return {
      ok: false,
      reason: "Execution recipient count exceeds trust grant per-execution cap",
    };
  }

  const rawAmount = input.facts["amountMinor"];
  const amountMinor =
    typeof rawAmount === "number" && Number.isFinite(rawAmount)
      ? Math.trunc(rawAmount)
      : 0;
  if (amountMinor < 0) {
    return { ok: false, reason: "Invalid negative amount" };
  }
  const currency =
    typeof input.facts["currency"] === "string"
      ? input.facts["currency"].trim().toUpperCase()
      : null;
  if (
    input.grant.budget.maxAmountMinorPerWindow !== undefined &&
    input.grant.budget.currency !== undefined &&
    currency !== null &&
    currency !== input.grant.budget.currency.toUpperCase()
  ) {
    return {
      ok: false,
      reason: "Execution currency does not match trust grant budget",
    };
  }

  const windowMs =
    input.grant.budget.windowHours !== undefined
      ? input.grant.budget.windowHours * 3_600_000
      : null;
  const submissionStart =
    windowMs !== null
      ? new Date(effectiveNow.getTime() - windowMs)
      : new Date(0);
  const submissionEnd = new Date(effectiveNow.getTime() + 1_000);

  const checkWindowTotals = (totals: {
    executions: number;
    recipients: number;
    amountMinor: number;
  }): { ok: true } | { ok: false; reason: string } => {
    if (
      input.grant.budget.maxExecutionsPerWindow !== undefined &&
      totals.executions + 1 > input.grant.budget.maxExecutionsPerWindow
    ) {
      return {
        ok: false,
        reason: "Trust grant window execution budget exhausted",
      };
    }
    if (
      input.grant.budget.maxRecipientsPerWindow !== undefined &&
      totals.recipients + recipientsCount >
        input.grant.budget.maxRecipientsPerWindow
    ) {
      return {
        ok: false,
        reason: "Trust grant window recipient budget exhausted",
      };
    }
    if (
      input.grant.budget.maxAmountMinorPerWindow !== undefined &&
      totals.amountMinor + amountMinor >
        input.grant.budget.maxAmountMinorPerWindow
    ) {
      return {
        ok: false,
        reason: "Trust grant window amount budget exhausted",
      };
    }
    return { ok: true };
  };

  const submissionUsage = await sumReservationsInWindow(
    tx,
    input.organizationId,
    input.grant.id,
    submissionStart,
    submissionEnd,
    "created_at",
  );
  const submissionCheck = checkWindowTotals(submissionUsage);
  if (!submissionCheck.ok) {
    return submissionCheck;
  }

  // Clamp past scheduledForAt to effectiveNow so overdue/backdated timestamps
  // always count against current delivery-window capacity.
  const effectiveScheduledForAt = input.scheduledForAt
    ? input.scheduledForAt.getTime() < effectiveNow.getTime()
      ? effectiveNow
      : input.scheduledForAt
    : null;

  // Exact overlapping rolling-window peak check across all windows [s, s + windowMs]
  // containing the effective anchor timestamp (handles out-of-order schedules cleanly).
  const anchorMs = (effectiveScheduledForAt ?? effectiveNow).getTime();
  if (windowMs === null) {
    const lifetimeUsage = await sumReservationsInWindow(
      tx,
      input.organizationId,
      input.grant.id,
      new Date(0),
      new Date(Math.max(anchorMs, effectiveNow.getTime()) + 86_400_000 * 3650),
      "effective_at",
    );
    const lifetimeCheck = checkWindowTotals(lifetimeUsage);
    if (!lifetimeCheck.ok) {
      return lifetimeCheck;
    }
  } else {
    const rangeStartIso = new Date(anchorMs - windowMs).toISOString();
    const rangeEndIso = new Date(anchorMs + windowMs).toISOString();
    const effectiveRows = await tx
      .select({
        effectiveAt: sql<Date | string>`coalesce(${workspaceGrantReservations.scheduledForAt}, ${workspaceGrantReservations.createdAt})`,
        executionsCount: workspaceGrantReservations.executionsCount,
        recipientsCount: workspaceGrantReservations.recipientsCount,
        amountMinor: workspaceGrantReservations.amountMinor,
      })
      .from(workspaceGrantReservations)
      .where(
        and(
          eq(workspaceGrantReservations.organizationId, input.organizationId),
          eq(workspaceGrantReservations.grantId, input.grant.id),
          inArray(workspaceGrantReservations.status, ["reserved", "consumed"]),
          sql`coalesce(${workspaceGrantReservations.scheduledForAt}, ${workspaceGrantReservations.createdAt}) >= ${rangeStartIso}::timestamptz and coalesce(${workspaceGrantReservations.scheduledForAt}, ${workspaceGrantReservations.createdAt}) <= ${rangeEndIso}::timestamptz`,
        ),
      );
    const events = effectiveRows
      .map((r) => {
        const ms = (
          r.effectiveAt instanceof Date
            ? r.effectiveAt
            : new Date(r.effectiveAt)
        ).getTime();
        return {
          ms,
          executions: Number(r.executionsCount ?? 0),
          recipients: Number(r.recipientsCount ?? 0),
          amountMinor: Number(r.amountMinor ?? 0),
        };
      })
      .filter((ev) => Number.isFinite(ev.ms));

    const candidateStarts = new Set<number>([anchorMs - windowMs, anchorMs]);
    for (const ev of events) {
      if (ev.ms >= anchorMs - windowMs && ev.ms <= anchorMs) {
        candidateStarts.add(ev.ms);
      }
      if (ev.ms > anchorMs && ev.ms <= anchorMs + windowMs) {
        candidateStarts.add(ev.ms - windowMs);
      }
    }
    for (const startMs of candidateStarts) {
      const endMs = startMs + windowMs;
      let executions = 0;
      let recipients = 0;
      let totalAmountMinor = 0;
      for (const ev of events) {
        if (ev.ms >= startMs && ev.ms <= endMs) {
          executions += ev.executions;
          recipients += ev.recipients;
          totalAmountMinor += ev.amountMinor;
        }
      }
      const peakCheck = checkWindowTotals({
        executions,
        recipients,
        amountMinor: totalAmountMinor,
      });
      if (!peakCheck.ok) {
        return peakCheck;
      }
    }
  }

  const reservationId = randomUUID();
  const grantContentHash = computeGrantContentHash(input.grant);
  const windowEndAt = effectiveScheduledForAt ?? effectiveNow;
  await tx.insert(workspaceGrantReservations).values({
    organizationId: input.organizationId,
    reservationId,
    grantId: input.grant.id,
    grantContentHash,
    revocationGeneration: grantState.revocationGeneration,
    status: "reserved",
    windowStartAt: submissionStart,
    windowEndAt,
    scheduledForAt: effectiveScheduledForAt,
    executionsCount: 1,
    recipientsCount,
    amountMinor,
    currency: currency ?? input.grant.budget.currency ?? null,
    createdAt: effectiveNow,
  });

  const degradedToVeto =
    input.grant.duration === "ongoing" &&
    (grantState.degradedToVetoAt !== null ||
      (grantState.nextCheckInDueAt !== null &&
        grantState.nextCheckInDueAt.getTime() <= effectiveNow.getTime()));
  const effectiveMode: "auto" | "veto_window" =
    input.grant.mode === "auto" && degradedToVeto
      ? "veto_window"
      : input.grant.mode;

  return {
    ok: true,
    reservationId,
    grantState,
    grantContentHash,
    effectiveNow,
    effectiveMode,
    degradedToVeto,
  };
}

export async function consumeGrantReservationInTx(
  tx: DbExecutor,
  organizationId: string,
  reservationId: string,
  dbNow: Date,
): Promise<typeof workspaceGrantReservations.$inferSelect | null> {
  const [updated] = await tx
    .update(workspaceGrantReservations)
    .set({
      status: "consumed",
      settledAt: dbNow,
    })
    .where(
      and(
        eq(workspaceGrantReservations.organizationId, organizationId),
        eq(workspaceGrantReservations.reservationId, reservationId),
        eq(workspaceGrantReservations.status, "reserved"),
      ),
    )
    .returning();
  return updated ?? null;
}

export async function releaseGrantReservationInTx(
  tx: DbExecutor,
  organizationId: string,
  reservationId: string,
  dbNow: Date,
): Promise<typeof workspaceGrantReservations.$inferSelect | null> {
  const [updated] = await tx
    .update(workspaceGrantReservations)
    .set({
      status: "released",
      settledAt: dbNow,
    })
    .where(
      and(
        eq(workspaceGrantReservations.organizationId, organizationId),
        eq(workspaceGrantReservations.reservationId, reservationId),
        eq(workspaceGrantReservations.status, "reserved"),
      ),
    )
    .returning();
  return updated ?? null;
}

export async function mintExecutionAuthorizationInTx(
  tx: DbExecutor,
  input: {
    organizationId: string;
    action: string;
    requesterKind: RequesterKind;
    requesterId: string;
    responsibleMemberId: string;
    basis: ExecutionBasis;
    approvalId?: string | null;
    grantId?: string | null;
    grantContentHash?: string | null;
    revocationGeneration?: number | null;
    targetRecordRef?: RecordReference | null;
    contentFingerprint: string;
    factsJson?: Record<string, unknown> | null;
    reservationId?: string | null;
    expiresAt?: Date | null;
  },
): Promise<string> {
  const id = randomUUID();
  await tx.insert(workspaceExecutionAuthorizations).values({
    organizationId: input.organizationId,
    id,
    action: input.action,
    requesterKind: input.requesterKind,
    requesterId: input.requesterId,
    responsibleMemberId: input.responsibleMemberId,
    basis: input.basis,
    approvalId: input.approvalId ?? null,
    grantId: input.grantId ?? null,
    grantContentHash: input.grantContentHash ?? null,
    revocationGeneration: input.revocationGeneration ?? null,
    targetRecordRef: input.targetRecordRef ?? null,
    contentFingerprint: input.contentFingerprint,
    factsJson: input.factsJson ?? null,
    reservationId: input.reservationId ?? null,
    expiresAt: input.expiresAt ?? null,
  });
  return id;
}

export async function verifyExecutionAuthorizationInTx(
  tx: DbExecutor,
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
): Promise<ExecutionAuthorizationVerificationResult> {
  if (input.requireBinding) {
    const hasActionBinding = Boolean(
      input.action || (input.expectedActions && input.expectedActions.length > 0),
    );
    const hasScopeBinding = Boolean(
      input.expectedTargetRecordRef || input.expectedContentFingerprint,
    );
    if (!hasActionBinding || !hasScopeBinding) {
      return {
        ok: false,
        reason: "Execution authorization binding expectations are required",
        policyRevoked: false,
      };
    }
  }
  const runtimeState = await lockRuntimeStateShare(tx, input.organizationId);
  const dbNow = await resolveDbNow(tx);

  const [auth] = await tx
    .select()
    .from(workspaceExecutionAuthorizations)
    .where(
      and(
        eq(workspaceExecutionAuthorizations.organizationId, input.organizationId),
        eq(workspaceExecutionAuthorizations.id, input.executionAuthorizationId),
      ),
    )
    .for("share");

  if (!auth) {
    return {
      ok: false,
      reason: "Execution authorization not found",
      policyRevoked: false,
    };
  }
  if (input.action && auth.action !== input.action) {
    return {
      ok: false,
      reason: "Execution authorization action mismatch",
      policyRevoked: false,
    };
  }
  if (
    input.expectedActions &&
    input.expectedActions.length > 0 &&
    !input.expectedActions.includes(auth.action)
  ) {
    return {
      ok: false,
      reason: "Execution authorization action mismatch",
      policyRevoked: false,
    };
  }
  if (
    input.expectedResponsibleMemberId &&
    auth.responsibleMemberId !== input.expectedResponsibleMemberId
  ) {
    return {
      ok: false,
      reason: "Execution authorization responsible member mismatch",
      policyRevoked: false,
    };
  }
  if (input.expectedTargetRecordRef) {
    const ref = auth.targetRecordRef;
    if (
      !ref ||
      ref.module !== input.expectedTargetRecordRef.module ||
      ref.type !== input.expectedTargetRecordRef.type ||
      ref.id !== input.expectedTargetRecordRef.id
    ) {
      return {
        ok: false,
        reason: "Execution authorization target record mismatch",
        policyRevoked: false,
      };
    }
  }
  if (
    input.expectedContentFingerprint &&
    auth.contentFingerprint !== input.expectedContentFingerprint
  ) {
    return {
      ok: false,
      reason: "Execution authorization content fingerprint mismatch",
      policyRevoked: false,
    };
  }
  if (auth.expiresAt && auth.expiresAt.getTime() <= dbNow.getTime()) {
    return {
      ok: false,
      reason: "Execution authorization has expired",
      policyRevoked: false,
    };
  }
  const liveMemberRole = await workspaceRole(
    tx,
    input.organizationId,
    auth.responsibleMemberId,
  );
  if (!liveMemberRole || liveMemberRole === "viewer") {
    return {
      ok: false,
      reason: "Responsible workspace member is no longer eligible",
      policyRevoked: true,
    };
  }
  if (runtimeState?.emergencyPausedAt && auth.basis !== "direct_human") {
    return {
      ok: false,
      reason: "Workspace emergency pause is active",
      policyRevoked: true,
    };
  }

  if (auth.grantId && input.requireUnpausedGrant !== false) {
    const [grantState] = await tx
      .select()
      .from(workspaceGrantState)
      .where(
        and(
          eq(workspaceGrantState.organizationId, input.organizationId),
          eq(workspaceGrantState.grantId, auth.grantId),
        ),
      )
      .for("share");
    if (
      !grantState ||
      grantState.pausedAt !== null ||
      grantState.revokedAt !== null ||
      grantState.dormantExpiredAt !== null ||
      grantState.autoPausedByBreaker
    ) {
      return {
        ok: false,
        reason: "Trust grant is paused",
        policyRevoked: true,
      };
    }
    if (
      auth.revocationGeneration !== null &&
      grantState.revocationGeneration !== auth.revocationGeneration
    ) {
      return {
        ok: false,
        reason: "Trust grant revocation generation invalidated authorization",
        policyRevoked: true,
      };
    }

    const { content: livePolicy } = await loadApprovalPolicyStrict(
      tx,
      input.organizationId,
    );
    const liveGrant = livePolicy.trustGrants.find((g) => g.id === auth.grantId);
    if (!liveGrant || !liveGrant.enabled) {
      return {
        ok: false,
        reason: "Trust grant is missing or disabled in live policy",
        policyRevoked: true,
      };
    }
    if (
      liveGrant.expiresAt !== null &&
      Date.parse(liveGrant.expiresAt) <= dbNow.getTime()
    ) {
      return {
        ok: false,
        reason: "Trust grant has expired",
        policyRevoked: true,
      };
    }
    if (liveGrant.duration === "ongoing") {
      const anchorMs = resolveOngoingDormancyAnchorMs(
        grantState.lastExecutedAt,
        grantState.lastCheckedInAt,
        liveGrant.promotedAt,
      );
      if (
        !Number.isFinite(anchorMs) ||
        dbNow.getTime() - anchorMs > ONGOING_DORMANCY_MS
      ) {
        return {
          ok: false,
          reason:
            "Ongoing trust grant has exceeded 30-day inactivity dormancy window",
          policyRevoked: true,
        };
      }
    }
    const liveGrantorRole = await workspaceRole(
      tx,
      input.organizationId,
      liveGrant.createdByUserId,
    );
    if (liveGrantorRole !== "owner") {
      return {
        ok: false,
        reason: "Trust grant creator no longer holds workspace owner standing",
        policyRevoked: true,
      };
    }
    if (
      auth.grantContentHash &&
      computeGrantContentHash(liveGrant) !== auth.grantContentHash
    ) {
      return {
        ok: false,
        reason: "Trust grant definition changed since authorization was minted",
        policyRevoked: true,
      };
    }
  }

  return {
    ok: true,
    basis: auth.basis as ExecutionBasis,
    responsibleMemberId: auth.responsibleMemberId,
    grantId: auth.grantId ?? null,
    authorizationId: auth.id,
    reservationId: auth.reservationId ?? null,
    factsJson: auth.factsJson ?? null,
  };
}

export interface GrantEvalStateEntry {
  pausedAt: Date | null;
  revokedAt: Date | null;
  pauseReason: string | null;
  autoPausedByBreaker: boolean;
  revocationGeneration: number;
  lastCheckedInAt: Date | null;
  nextCheckInDueAt: Date | null;
  degradedToVetoAt: Date | null;
  degradedReason: string | null;
  dormantExpiredAt: Date | null;
  lastExecutedAt: Date | null;
  grantorStandingOk: boolean;
}

export async function loadGrantStatesForEvaluationInTx(
  tx: DbExecutor,
  organizationId: string,
  policy: ApprovalPolicyConfigurationV2,
): Promise<Map<string, GrantEvalStateEntry>> {
  const result = new Map<string, GrantEvalStateEntry>();
  if (policy.trustGrants.length === 0) return result;
  const grantRows = await tx
    .select()
    .from(workspaceGrantState)
    .where(eq(workspaceGrantState.organizationId, organizationId));
  const grantorIds = [
    ...new Set(
      policy.trustGrants
        .map((g) => g.createdByUserId)
        .filter((id): id is string => typeof id === "string" && id.length > 0),
    ),
  ];
  const grantorRoleById = new Map<string, string>();
  if (grantorIds.length > 0) {
    const memberRows = await tx
      .select({ userId: memberships.userId, role: memberships.role })
      .from(memberships)
      .where(
        and(
          eq(memberships.organizationId, organizationId),
          inArray(memberships.userId, grantorIds),
        ),
      );
    for (const m of memberRows) {
      grantorRoleById.set(m.userId, m.role);
    }
  }
  const byId = new Map(grantRows.map((r) => [r.grantId, r]));
  for (const grant of policy.trustGrants) {
    const g = byId.get(grant.id);
    const grantorRole = grantorRoleById.get(grant.createdByUserId);
    const grantorStandingOk = grantorRole === "owner";
    result.set(grant.id, {
      pausedAt: g?.pausedAt ?? null,
      revokedAt: g?.revokedAt ?? null,
      pauseReason: g?.pauseReason ?? null,
      autoPausedByBreaker: g?.autoPausedByBreaker ?? false,
      revocationGeneration: g?.revocationGeneration ?? 1,
      lastCheckedInAt: g?.lastCheckedInAt ?? null,
      nextCheckInDueAt: g?.nextCheckInDueAt ?? null,
      degradedToVetoAt: g?.degradedToVetoAt ?? null,
      degradedReason: g?.degradedReason ?? null,
      dormantExpiredAt: g?.dormantExpiredAt ?? null,
      lastExecutedAt: g?.lastExecutedAt ?? null,
      grantorStandingOk,
    });
  }
  return result;
}

export async function reconcileOngoingGrantLifecycleInTx(
  tx: DbExecutor,
  organizationId: string,
  dbNow: Date,
): Promise<{ changed: number; degraded: number; dormant: number; standingSuspended: number }> {
  const { content: policy } = await loadApprovalPolicyStrict(tx, organizationId);
  if (policy.trustGrants.length === 0) {
    return { changed: 0, degraded: 0, dormant: 0, standingSuspended: 0 };
  }
  let changed = 0;
  let degraded = 0;
  let dormant = 0;
  let standingSuspended = 0;

  for (const grant of policy.trustGrants) {
    if (!grant.enabled) continue;
    await tx
      .insert(workspaceGrantState)
      .values({ organizationId, grantId: grant.id, updatedAt: dbNow })
      .onConflictDoNothing();
    const [locked] = await tx
      .select()
      .from(workspaceGrantState)
      .where(
        and(
          eq(workspaceGrantState.organizationId, organizationId),
          eq(workspaceGrantState.grantId, grant.id),
        ),
      )
      .for("update");
    if (
      !locked ||
      locked.pausedAt !== null ||
      locked.revokedAt !== null ||
      locked.dormantExpiredAt !== null
    ) {
      continue;
    }

    const rowDbNow = await resolveDbNow(tx);
    const grantorRole = await workspaceRole(
      tx,
      organizationId,
      grant.createdByUserId,
    );
    if (grantorRole !== "owner") {
      await tx
        .update(workspaceGrantState)
        .set({
          pausedAt: rowDbNow,
          pauseReason: "grantor_standing_lost",
          revocationGeneration: locked.revocationGeneration + 1,
          updatedAt: rowDbNow,
        })
        .where(
          and(
            eq(workspaceGrantState.organizationId, organizationId),
            eq(workspaceGrantState.grantId, grant.id),
          ),
        );
      changed += 1;
      standingSuspended += 1;
      continue;
    }

    if (grant.duration === "ongoing") {
      const anchorMs = resolveOngoingDormancyAnchorMs(
        locked.lastExecutedAt,
        locked.lastCheckedInAt,
        grant.promotedAt,
      );
      if (
        !Number.isFinite(anchorMs) ||
        rowDbNow.getTime() - anchorMs > ONGOING_DORMANCY_MS
      ) {
        await tx
          .update(workspaceGrantState)
          .set({
            dormantExpiredAt: rowDbNow,
            pausedAt: rowDbNow,
            pauseReason: "dormant_30d",
            revocationGeneration: locked.revocationGeneration + 1,
            updatedAt: rowDbNow,
          })
          .where(
            and(
              eq(workspaceGrantState.organizationId, organizationId),
              eq(workspaceGrantState.grantId, grant.id),
            ),
          );
        changed += 1;
        dormant += 1;
        continue;
      }
      if (
        locked.nextCheckInDueAt !== null &&
        locked.nextCheckInDueAt.getTime() <= rowDbNow.getTime() &&
        locked.degradedToVetoAt === null
      ) {
        await tx
          .update(workspaceGrantState)
          .set({
            degradedToVetoAt: rowDbNow,
            degradedReason: "checkin_overdue_90d",
            updatedAt: rowDbNow,
          })
          .where(
            and(
              eq(workspaceGrantState.organizationId, organizationId),
              eq(workspaceGrantState.grantId, grant.id),
            ),
          );
        changed += 1;
        degraded += 1;
      }
    }
  }

  return { changed, degraded, dormant, standingSuspended };
}

export async function autoPauseGrantByBreakerInTx(
  tx: DbExecutor,
  input: {
    organizationId: string;
    executionAuthorizationId?: string | null;
    grantId?: string | null;
    reason: string;
  },
): Promise<{ paused: boolean; grantId: string | null }> {
  let targetGrantId = input.grantId ?? null;
  if (!targetGrantId && input.executionAuthorizationId) {
    const [auth] = await tx
      .select({ grantId: workspaceExecutionAuthorizations.grantId })
      .from(workspaceExecutionAuthorizations)
      .where(
        and(
          eq(
            workspaceExecutionAuthorizations.organizationId,
            input.organizationId,
          ),
          eq(workspaceExecutionAuthorizations.id, input.executionAuthorizationId),
        ),
      )
      .limit(1);
    targetGrantId = auth?.grantId ?? null;
  }
  if (!targetGrantId) {
    return { paused: false, grantId: null };
  }

  const dbNow = await resolveDbNow(tx);
  await tx
    .insert(workspaceGrantState)
    .values({
      organizationId: input.organizationId,
      grantId: targetGrantId,
      pausedAt: dbNow,
      pauseReason: input.reason,
      autoPausedByBreaker: true,
      revocationGeneration: 1,
      updatedAt: dbNow,
    })
    .onConflictDoNothing();

  const [existing] = await tx
    .select()
    .from(workspaceGrantState)
    .where(
      and(
        eq(workspaceGrantState.organizationId, input.organizationId),
        eq(workspaceGrantState.grantId, targetGrantId),
      ),
    )
    .for("update");

  await tx
    .update(workspaceGrantState)
    .set({
      pausedAt: dbNow,
      pauseReason: input.reason,
      autoPausedByBreaker: true,
      revocationGeneration: (existing?.revocationGeneration ?? 1) + 1,
      updatedAt: dbNow,
    })
    .where(
      and(
        eq(workspaceGrantState.organizationId, input.organizationId),
        eq(workspaceGrantState.grantId, targetGrantId),
      ),
    );

  return { paused: true, grantId: targetGrantId };
}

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
  options?: { includeRedraftFeedback?: boolean },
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
    ...(row.vetoExpiresAt !== null && row.vetoExpiresAt !== undefined
      ? { vetoExpiresAt: row.vetoExpiresAt.toISOString() }
      : {}),
    ...(row.reservationId !== null && row.reservationId !== undefined
      ? { reservationId: row.reservationId }
      : {}),
    ...(row.executionAuthorizationId !== null &&
    row.executionAuthorizationId !== undefined
      ? { executionAuthorizationId: row.executionAuthorizationId }
      : {}),
    ...(row.deliveryEscalationRequired
      ? { deliveryEscalationRequired: true }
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
    redraftAttempt: row.redraftAttempt ?? 0,
    ...(row.redraftedFromApprovalId !== null &&
    row.redraftedFromApprovalId !== undefined
      ? { redraftedFromApprovalId: row.redraftedFromApprovalId }
      : {}),
    ...(options?.includeRedraftFeedback &&
    row.redraftFeedback !== null &&
    row.redraftFeedback !== undefined
      ? { redraftFeedback: row.redraftFeedback }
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
  if (ports && !ports.get(ExecutionAuthorizationPort)) {
    ports.provide("workspace", ExecutionAuthorizationPort, {
      verifyInTx: (tx, input) =>
        verifyExecutionAuthorizationInTx(tx as DbExecutor, input),
      autoPauseGrantByBreakerInTx: (tx, input) =>
        autoPauseGrantByBreakerInTx(tx as DbExecutor, input),
    });
  }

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
    options?: { includeRedraftFeedback?: boolean },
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
    return view(sanitizedRow, resolved, options);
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
    options?: { includeRedraftFeedback?: boolean },
  ): ApprovalView => ({
    ...viewRow(row, resolved, options),
    ...(isExternalSendAction(row.action) ? { externalSend: true } : {}),
    ...((row.status === "pending" || row.status === "pending_veto") &&
    (row.batchId ?? null) === null &&
    describesItself(row.action)
      ? { reviewIndividually: true }
      : {}),
  });

  async function summarizePreview(
    row: ApprovalRow,
    ctx: ActionContext,
  ): Promise<Pick<ApprovalView, "renderedPreview">> {
    if (row.status !== "pending" && row.status !== "pending_veto") return {};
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
    if (
      (row.status !== "pending" && row.status !== "pending_veto") ||
      !describesItself(row.action)
    )
      return {};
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
        row.originKind === "personal_token"
          ? (row.originRefId ??
            (row.agentId.startsWith("personal-ai:")
              ? row.agentId.slice("personal-ai:".length)
              : null))
          : row.agentId.startsWith("personal-ai:")
            ? row.agentId.slice("personal-ai:".length)
            : null;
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
    automationDefinitionHash: string | null;
    agentAutonomyPolicy: z.infer<typeof AgentAutonomyPolicy> | null;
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
        automationDefinitionHash: standing.definitionHash ?? null,
        agentAutonomyPolicy: null,
      };
    }

    if (kind === "user" || kind === "personal_ai") {
      return {
        executionActor: { kind: "user", id: reqId },
        requesterPermissions,
        automationDefinitionHash: null,
        agentAutonomyPolicy: null,
      };
    }

    let parsedAgentPolicy: z.infer<typeof AgentAutonomyPolicy> | null = null;
    if (identity) {
      const policy = AgentAutonomyPolicy.parse(identity.autonomyPolicy);
      parsedAgentPolicy = policy;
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
      automationDefinitionHash: null,
      agentAutonomyPolicy: parsedAgentPolicy,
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

  async function resolveScheduleLineageInTx(
    tx: DbExecutor,
    organizationId: string,
    row: ApprovalRow,
    cache?: Map<string, string | null>,
  ): Promise<{
    scheduleId: string | null;
    scheduleDefinitionHash: string | null;
    triggerKind: "cron" | "manual" | "resumed" | null;
    responsibleMemberId: string | null;
  }> {
    let scheduleId: string | null =
      row.policyDecision?.requesterScheduleId ?? null;
    let scheduleDefinitionHash: string | null =
      row.policyDecision?.requesterScheduleDefinitionHash ?? null;
    let triggerKind: "cron" | "manual" | "resumed" | null =
      row.policyDecision?.requesterTriggerKind ?? null;
    let responsibleMemberId: string | null = null;

    if (row.runId || scheduleId) {
      if (row.runId && cache?.has(row.runId)) {
        const cached = cache.get(row.runId) ?? null;
        if (cached) scheduleId = cached;
      } else {
        const lineage = await ports
          ?.get(ScheduleLineagePort)
          ?.lookupRunLineage(tx, {
            organizationId,
            ...(row.runId ? { runId: row.runId } : {}),
            ...(scheduleId ? { scheduleId } : {}),
          });
        if (lineage) {
          scheduleId ??= lineage.scheduleId;
          scheduleDefinitionHash ??= lineage.scheduleDefinitionHash;
          triggerKind ??= lineage.triggerKind;
          responsibleMemberId ??= lineage.responsibleMemberId;
          if (row.runId && scheduleId) cache?.set(row.runId, scheduleId);
          return {
            scheduleId,
            scheduleDefinitionHash,
            triggerKind,
            responsibleMemberId,
          };
        }
      }
    }

    if (row.originKind === "schedule") {
      const scheduleRunId = row.originRefId ?? row.runId;
      if (scheduleRunId) {
        const scheduledLineage = await ports
          ?.get(ScheduleStandingPort)
          ?.lookupScheduledRunLineage?.(tx, {
            organizationId,
            scheduleRunId,
          });
        if (scheduledLineage) {
          scheduleId ??= scheduledLineage.scheduleId;
          scheduleDefinitionHash ??= scheduledLineage.scheduleDefinitionHash;
          triggerKind ??= "cron";
          responsibleMemberId ??= scheduledLineage.responsibleMemberId;
          if (row.runId && scheduleId) cache?.set(row.runId, scheduleId);
          return {
            scheduleId,
            scheduleDefinitionHash,
            triggerKind,
            responsibleMemberId,
          };
        }
      }
      if (!scheduleId && row.originRefId && row.originRefId !== row.runId) {
        scheduleId = row.originRefId;
      }
    }

    if (row.runId && cache && !cache.has(row.runId)) {
      cache.set(row.runId, scheduleId);
    }

    return {
      scheduleId,
      scheduleDefinitionHash,
      triggerKind,
      responsibleMemberId,
    };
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
    }
    if (row.originKind === "schedule") {
      const resolvedSched = await resolveScheduleLineageInTx(
        tx,
        row.organizationId,
        row,
      );
      if (resolvedSched.responsibleMemberId) {
        blockedMemberIds.add(resolvedSched.responsibleMemberId);
      }
      if (resolvedSched.scheduleId) {
        const schedStanding = await ports
          ?.get(ScheduleStandingPort)
          ?.standing(tx, {
            organizationId: row.organizationId,
            scheduleId: resolvedSched.scheduleId,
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
    scheduleLineageCache?: Map<string, string | null>,
  ): Promise<boolean> {
    if (row.status !== "pending" && row.status !== "pending_veto") return false;
    if (
      row.status === "pending" &&
      row.expiresAt &&
      row.expiresAt.getTime() <= dbNow.getTime()
    ) {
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
      const resolvedSchedLineage = await resolveScheduleLineageInTx(
        tx,
        ctx.organizationId,
        row,
        scheduleLineageCache,
      );
      const rowScheduleId = resolvedSchedLineage.scheduleId;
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
              ? row.originKind === "personal_token"
                ? (row.originRefId ??
                  (row.agentId.startsWith("personal-ai:")
                    ? row.agentId.slice("personal-ai:".length)
                    : null))
                : row.agentId.startsWith("personal-ai:")
                  ? row.agentId.slice("personal-ai:".length)
                  : null
              : null,
          automationRuleId:
            resolvedRequester.kind === "automation"
              ? row.originKind === "automation_rule"
                ? row.originRefId
                : row.agentId.startsWith("automation:")
                  ? row.agentId.slice("automation:".length)
                  : resolvedRequester.requesterId
              : null,
          scheduleId: rowScheduleId,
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
    options?: { allowedStatus?: "pending" | "pending_veto" },
  ): Promise<ApprovalView> {
    const allowedStatus = options?.allowedStatus ?? "pending";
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
    if (row.status !== allowedStatus)
      throw new ActionError("CONFLICT", `Approval is already ${row.status}`);
    const dbNow = await resolveDbNow(tx);
    if (
      allowedStatus === "pending" &&
      row.expiresAt &&
      new Date(row.expiresAt).getTime() <= dbNow.getTime()
    ) {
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

    const {
      executionActor,
      requesterPermissions,
      automationDefinitionHash,
    } = await resolveExecutionActor(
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
    const resolvedSchedLineage = await resolveScheduleLineageInTx(
      tx,
      ctx.organizationId,
      row,
    );
    const liveScheduleId = resolvedSchedLineage.scheduleId;
    const liveScheduleDefHash = resolvedSchedLineage.scheduleDefinitionHash;
    const liveScheduleTriggerKind = resolvedSchedLineage.triggerKind;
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
            ? row.originKind === "personal_token"
              ? (row.originRefId ??
                (row.agentId.startsWith("personal-ai:")
                  ? row.agentId.slice("personal-ai:".length)
                  : null))
              : row.agentId.startsWith("personal-ai:")
                ? row.agentId.slice("personal-ai:".length)
                : null
            : null,
        automationRuleId:
          standing.kind === "automation"
            ? row.originKind === "automation_rule"
              ? row.originRefId
              : row.agentId.startsWith("automation:")
                ? row.agentId.slice("automation:".length)
                : standing.reqId
            : null,
        automationDefinitionHash,
        scheduleId: liveScheduleId,
        scheduleDefinitionHash: liveScheduleDefHash,
        triggerKind: liveScheduleTriggerKind,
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

    if (row.reservationId) {
      const consumed = await consumeGrantReservationInTx(
        tx,
        ctx.organizationId,
        row.reservationId,
        dbNow,
      );
      if (!consumed) {
        throw new ActionError(
          "CONFLICT",
          "Trust grant budget reservation for this request is no longer active",
        );
      }
    }

    const responsibleMemberId =
      row.requestedByMemberId ??
      (executionActor.kind === "user" ? executionActor.id : ctx.actor.id);
    const parsedTargetRef = RecordReference.safeParse(facts["targetRecordRef"]);
    const executionAuthorizationId = await mintExecutionAuthorizationInTx(tx, {
      organizationId: ctx.organizationId,
      action: row.action,
      requesterKind: standing.kind,
      requesterId: standing.reqId,
      responsibleMemberId,
      basis: "approval",
      approvalId: row.id,
      grantId: null,
      grantContentHash: null,
      revocationGeneration: null,
      ...(parsedTargetRef.success
        ? { targetRecordRef: parsedTargetRef.data }
        : {}),
      reservationId: row.reservationId ?? null,
      contentFingerprint: executionFingerprint,
      factsJson: facts,
    });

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
      executionAuthorizationId,
      approvalContext: {
        approvalId: row.id,
        contentVersion: nextContentVersion,
        fingerprint: executionFingerprint,
      },
      ...(preparedForRow !== undefined ? { prepared: preparedForRow } : {}),
    });

    const receiptInsert = tx.insert(actionReceipts).values({
      organizationId: ctx.organizationId,
      key: executionReceiptKey,
      action: row.action,
      fingerprint: executionFingerprint,
      result: withoutSecretFields(execResult, action!.secretResultFields),
      actor: executionActor,
      touched: [...touched.values()],
    });
    if (
      typeof (receiptInsert as { onConflictDoNothing?: unknown })
        .onConflictDoNothing === "function"
    ) {
      await receiptInsert.onConflictDoNothing();
    } else {
      await receiptInsert;
    }

    const now = dbNow;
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
        executionAuthorizationId,
        vetoExpiresAt: null,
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
        if (
          input.status &&
          input.status !== "pending" &&
          input.status !== "pending_veto"
        ) {
          return { rows: [], nextAfter: null };
        }
        const targetStatus = input.status ?? "pending";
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
        const scheduleLineageCache = new Map<string, string | null>();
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
                eq(workspaceApprovals.status, targetStatus),
                targetStatus === "pending"
                  ? or(
                      isNull(workspaceApprovals.expiresAt),
                      sql`${workspaceApprovals.expiresAt} > clock_timestamp()`,
                    )
                  : undefined,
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
                scheduleLineageCache,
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
            (row.status === "pending" || row.status === "pending_veto") &&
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
          (row.status === "pending" || row.status === "pending_veto") &&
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
        ...shown(row, resolved, { includeRedraftFeedback: true }),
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
        const scheduleLineageCache = new Map<string, string | null>();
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
                scheduleLineageCache,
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

  async function prepareSingleApprovalOutsideTx(
    input: { id: string; input?: unknown },
    prepCtx: Parameters<NonNullable<RegisteredAction["prepareOutsideTx"]>>[1],
    allowedStatus: "pending" | "pending_veto",
  ): Promise<unknown> {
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
      row.status !== allowedStatus ||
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
  }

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
    prepareOutsideTx: (input, prepCtx) =>
      prepareSingleApprovalOutsideTx(input, prepCtx, "pending"),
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
    name: "workspace.approval.veto",
    description:
      "Owners and editors granted approval access: veto a pending_veto action before its countdown elapses, releasing any reserved grant budget.",
    permission: APPROVAL_MANAGE,
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    personalAiCallable: true,
    automationCallable: false,
    governanceExcluded: true,
    input: VetoWorkspaceApproval,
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
      if (!row) {
        throw new ActionError("NOT_FOUND", "Approval request not found");
      }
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
      if (row.status !== "pending_veto") {
        throw new ActionError("CONFLICT", `Approval is already ${row.status}`);
      }
      const dbNow = await resolveDbNow(ctx.tx);
      if (row.reservationId) {
        await releaseGrantReservationInTx(
          ctx.tx,
          ctx.organizationId,
          row.reservationId,
          dbNow,
        );
      }
      const [updated] = await ctx.tx
        .update(workspaceApprovals)
        .set({
          status: "vetoed",
          vetoExpiresAt: null,
          resolvedBy: ctx.actor.id,
          resolvedAt: dbNow,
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

      const resolved = await resolveEffectiveRequester(ctx.tx, updated!);
      await bus.publish(
        {
          id: randomUUID(),
          type: "workspace.approval.resolved",
          aggregateId: row.id,
          organizationId: ctx.organizationId,
          actor: ctx.actor,
          occurredAt: dbNow.toISOString(),
          payload: {
            approvalId: row.id,
            agentId: row.agentId,
            runId: row.runId,
            action: row.action,
            status: "rejected",
            resolution: "vetoed",
            resolvedBy: ctx.actor.id,
            requesterKind: resolved.kind,
            requesterId: resolved.requesterId,
            batchId: row.batchId ?? null,
            contentVersion: row.contentVersion ?? 1,
          },
        },
        { tx: ctx.tx },
      );

      return viewRow(updated!, resolved);
    },
  });

  actions.register("workspace", {
    name: "workspace.approval.runNow",
    description:
      "Owners and editors granted approval access (browser/CLI only): execute a pending_veto action immediately.",
    permission: APPROVAL_MANAGE,
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    personalAiCallable: false,
    automationCallable: false,
    governanceExcluded: true,
    input: RunNowWorkspaceApproval,
    output: WorkspaceApproval,
    authorize: liveApprover,
    prepareOutsideTx: (input, prepCtx) =>
      prepareSingleApprovalOutsideTx(input, prepCtx, "pending_veto"),
    handler: async (input, ctx) => {
      return approveOne(
        ctx.tx,
        ctx,
        input.id,
        input.expectedVersion,
        input.note,
        input.input,
        undefined,
        ctx.prepared,
        { allowedStatus: "pending_veto" },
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
      const wantsRedraft = input.requestRedraft === true;
      if (wantsRedraft) {
        if (
          ctx.actor.kind !== "user" ||
          Boolean(ctx.actor.personalAi) ||
          Boolean(ctx.actor.automation)
        ) {
          throw new ActionError(
            "FORBIDDEN",
            "Redraft requests require a human reviewer in the workspace app or CLI",
          );
        }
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
      if (row.status !== "pending" && row.status !== "pending_veto") {
        throw new ActionError("CONFLICT", `Approval is already ${row.status}`);
      }
      const dbNow = await resolveDbNow(ctx.tx);
      if (
        row.status === "pending" &&
        row.expiresAt &&
        new Date(row.expiresAt).getTime() <= dbNow.getTime()
      ) {
        throw new ActionError("CONFLICT", "Approval request has expired");
      }
      const resolvedRequester = await resolveEffectiveRequester(ctx.tx, row);
      if (wantsRedraft) {
        if (row.status !== "pending") {
          throw new ActionError(
            "CONFLICT",
            "Redraft requests are only supported for pending approvals",
          );
        }
        if (resolvedRequester.kind !== "agent") {
          throw new ActionError(
            "CONFLICT",
            "Redraft requests are only supported for agent-initiated approvals",
          );
        }
        if ((row.redraftAttempt ?? 0) >= 2) {
          throw new ActionError(
            "CONFLICT",
            "Maximum of 2 redraft attempts reached for this request",
          );
        }
      }
      const sanitizedFeedback =
        wantsRedraft && input.redraftFeedback?.trim()
          ? input.redraftFeedback.trim().slice(0, 1000)
          : null;
      if (row.reservationId) {
        await releaseGrantReservationInTx(
          ctx.tx,
          ctx.organizationId,
          row.reservationId,
          dbNow,
        );
      }
      const wasPendingVeto = row.status === "pending_veto";
      const nextStatus = wasPendingVeto ? "vetoed" : "rejected";
      const resolutionKind = wasPendingVeto ? "vetoed" : "rejected";
      const now = dbNow;
      const [updated] = await ctx.tx
        .update(workspaceApprovals)
        .set({
          status: nextStatus,
          ...(wasPendingVeto ? { vetoExpiresAt: null } : {}),
          ...(row.action === RUNNER_STEP_CHECKPOINT_ACTION
            ? { checkpointState: "abandoned" as const }
            : {}),
          ...(wantsRedraft ? { redraftFeedback: sanitizedFeedback } : {}),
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
            resolution: resolutionKind,
            resolvedBy: ctx.actor.id,
          },
        },
        { tx: ctx.tx },
      );

      if (wantsRedraft) {
        await bus.publish(
          {
            id: randomUUID(),
            type: "workspace.approval.redraft_requested",
            aggregateId: row.id,
            organizationId: ctx.organizationId,
            actor: ctx.actor,
            occurredAt: now.toISOString(),
            payload: {
              approvalId: row.id,
              agentId: row.agentId,
              runId: row.runId,
              action: row.action,
              redraftAttempt: (row.redraftAttempt ?? 0) + 1,
            },
          },
          { tx: ctx.tx },
        );
      }

      return viewRow(updated!, resolvedRequester, {
        includeRedraftFeedback: true,
      });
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
      if (row.status !== "pending" && row.status !== "pending_veto") {
        throw new ActionError("CONFLICT", `Approval is already ${row.status}`);
      }
      const dbNow = await resolveDbNow(ctx.tx);
      if (
        row.status === "pending" &&
        row.expiresAt &&
        new Date(row.expiresAt).getTime() <= dbNow.getTime()
      ) {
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
      const now = dbNow;
      const wasPendingVeto = row.status === "pending_veto";
      if (wasPendingVeto && row.reservationId) {
        await releaseGrantReservationInTx(
          ctx.tx,
          ctx.organizationId,
          row.reservationId,
          dbNow,
        );
      }

      const [updated] = await ctx.tx
        .update(workspaceApprovals)
        .set({
          originalInput: row.originalInput ?? row.input,
          input: parsed,
          editedBy: ctx.actor.id,
          editFingerprint: nextFingerprint,
          contentVersion: nextContentVersion,
          version: nextVersion,
          ...(wasPendingVeto
            ? {
                status: "pending" as const,
                vetoExpiresAt: null,
                reservationId: null,
                deliveryEscalationRequired: false,
              }
            : {}),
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
      if (wasPendingVeto) {
        await bus.publish(
          {
            id: randomUUID(),
            type: "workspace.approval.requested",
            aggregateId: row.id,
            organizationId: ctx.organizationId,
            actor: ctx.actor,
            occurredAt: now.toISOString(),
            payload: {
              approvalId: row.id,
              agentId: row.agentId,
              runId: row.runId,
              action: row.action,
              riskTier: row.riskTier,
              requesterKind: kind,
              requesterId: effectiveRequesterId(row, kind),
              batchId: row.batchId ?? null,
              contentVersion: nextContentVersion,
              vetoExpiresAt: null,
            },
          },
          { tx: ctx.tx },
        );
      }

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
            if (row.status !== "pending" && row.status !== "pending_veto") {
              throw new ActionError(
                "CONFLICT",
                `Approval is already ${row.status}`,
              );
            }
            const dbNow = await resolveDbNow(sp);
            if (
              row.status === "pending" &&
              row.expiresAt &&
              new Date(row.expiresAt).getTime() <= dbNow.getTime()
            ) {
              throw new ActionError("CONFLICT", "Approval request has expired");
            }
            if (row.reservationId) {
              await releaseGrantReservationInTx(
                sp,
                ctx.organizationId,
                row.reservationId,
                dbNow,
              );
            }
            const wasPendingVeto = row.status === "pending_veto";
            const nextStatus = wasPendingVeto ? "vetoed" : "rejected";
            const resolutionKind = wasPendingVeto ? "vetoed" : "rejected";
            const now = dbNow;
            const [updated] = await sp
              .update(workspaceApprovals)
              .set({
                status: nextStatus,
                ...(wasPendingVeto ? { vetoExpiresAt: null } : {}),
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
                  resolution: resolutionKind,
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

  async function escalatePendingVetoRowInTx(
    tx: DbExecutor,
    ctx: ActionContext,
    row: ApprovalRow,
    dbNow: Date,
    options?: {
      incrementVetoAttempts?: number;
      deliveryEscalationRequired?: boolean;
    },
  ): Promise<ApprovalRow> {
    if (row.reservationId) {
      await releaseGrantReservationInTx(
        tx,
        ctx.organizationId,
        row.reservationId,
        dbNow,
      );
    }
    const [updated] = await tx
      .update(workspaceApprovals)
      .set({
        status: "pending",
        vetoExpiresAt: null,
        reservationId: null,
        ...(options?.incrementVetoAttempts !== undefined
          ? { vetoAttempts: options.incrementVetoAttempts }
          : {}),
        ...(options?.deliveryEscalationRequired !== undefined
          ? { deliveryEscalationRequired: options.deliveryEscalationRequired }
          : {}),
        version: row.version + 1,
      })
      .where(
        and(
          eq(workspaceApprovals.organizationId, ctx.organizationId),
          eq(workspaceApprovals.id, row.id),
          eq(workspaceApprovals.status, "pending_veto"),
        ),
      )
      .returning();
    const resultRow = updated ?? row;
    ctx.touch?.({
      module: "workspace",
      type: "approval",
      id: resultRow.id,
    });
    const resolved = await resolveEffectiveRequester(tx, resultRow);
    await bus.publish(
      {
        id: randomUUID(),
        type: "workspace.approval.requested",
        aggregateId: resultRow.id,
        organizationId: ctx.organizationId,
        actor: ctx.actor,
        occurredAt: dbNow.toISOString(),
        payload: {
          approvalId: resultRow.id,
          agentId: resultRow.agentId,
          runId: resultRow.runId,
          action: resultRow.action,
          riskTier: resultRow.riskTier,
          requesterKind: resolved.kind,
          requesterId: resolved.requesterId,
          batchId: resultRow.batchId ?? null,
          contentVersion: resultRow.contentVersion ?? 1,
          vetoExpiresAt: null,
        },
      },
      { tx },
    );
    return resultRow;
  }

  function hasSufficientVetoDeliveryLeadTime(
    row: { requestedAt: Date; vetoExpiresAt: Date | null },
    delivery:
      | { sentAt: Date | null; updatedAt: Date; createdAt: Date }
      | undefined,
  ): boolean {
    if (!delivery || !row.vetoExpiresAt) return false;
    const confirmedAt =
      delivery.sentAt ?? delivery.updatedAt ?? delivery.createdAt;
    const vetoMs = row.vetoExpiresAt.getTime();
    const leadMs = vetoMs - confirmedAt.getTime();
    if (leadMs <= 0) return false;
    const originalWindowMs = Math.max(0, vetoMs - row.requestedAt.getTime());
    const minLeadMs = Math.min(5 * 60_000, originalWindowMs * 0.5);
    return leadMs >= minLeadMs;
  }

  async function recordVetoAttemptFailureInTx(
    tx: DbExecutor,
    txCtx: ActionContext,
    row: ApprovalRow,
    nextAttempts: number,
    dbNow: Date,
  ): Promise<boolean> {
    if (nextAttempts >= 3) {
      await escalatePendingVetoRowInTx(tx, txCtx, row, dbNow, {
        incrementVetoAttempts: nextAttempts,
      });
      return true;
    }
    await tx
      .update(workspaceApprovals)
      .set({ vetoAttempts: nextAttempts })
      .where(
        and(
          eq(workspaceApprovals.organizationId, txCtx.organizationId),
          eq(workspaceApprovals.id, row.id),
          eq(workspaceApprovals.status, "pending_veto"),
          eq(workspaceApprovals.version, row.version),
        ),
      );
    return false;
  }

  async function handleVetoAttemptFailure(
    ctx: ActionContext,
    row: ApprovalRow,
    dbNow: Date,
  ): Promise<boolean> {
    const nextAttempts = row.vetoAttempts + 1;
    const escalated = await recordVetoAttemptFailureInTx(
      ctx.tx,
      ctx,
      row,
      nextAttempts,
      dbNow,
    );
    ctx.onAbort?.(async (abortTx) => {
      const abortCtx: ActionContext = {
        ...ctx,
        tx: abortTx,
        touch: () => {},
      };
      const [fresh] = await abortTx
        .select()
        .from(workspaceApprovals)
        .where(
          and(
            eq(workspaceApprovals.organizationId, ctx.organizationId),
            eq(workspaceApprovals.id, row.id),
            eq(workspaceApprovals.status, "pending_veto"),
            eq(workspaceApprovals.version, row.version),
          ),
        )
        .for("update");
      if (!fresh || fresh.vetoAttempts >= nextAttempts) return;
      await recordVetoAttemptFailureInTx(
        abortTx,
        abortCtx,
        fresh,
        nextAttempts,
        await resolveDbNow(abortTx),
      );
    });
    return escalated;
  }

  actions.register("workspace", {
    name: "workspace.approval.expireSweep",
    description:
      "Internal expiry and veto-window worker: expire overdue pending approvals and execute or escalate due pending_veto requests in bounded batches.",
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
      vetoExecutedCount: z.number().int().nonnegative().optional(),
      vetoEscalatedCount: z.number().int().nonnegative().optional(),
      grantLifecycleUpdatedCount: z.number().int().nonnegative().optional(),
      executedActions: z.array(z.string()).optional(),
    }),
    authorize: serviceOnly,
    prepareOutsideTx: async (input, prepCtx) => {
      const dueVetoRows = await prepCtx.db
        .select({
          id: workspaceApprovals.id,
          action: workspaceApprovals.action,
          input: workspaceApprovals.input,
          version: workspaceApprovals.version,
          requestedAt: workspaceApprovals.requestedAt,
          vetoExpiresAt: workspaceApprovals.vetoExpiresAt,
          deliveryEscalationRequired:
            workspaceApprovals.deliveryEscalationRequired,
        })
        .from(workspaceApprovals)
        .where(
          and(
            eq(workspaceApprovals.organizationId, prepCtx.organizationId),
            eq(workspaceApprovals.status, "pending_veto"),
            isNotNull(workspaceApprovals.vetoExpiresAt),
            sql`${workspaceApprovals.vetoExpiresAt} <= clock_timestamp()`,
          ),
        )
        .orderBy(asc(workspaceApprovals.vetoExpiresAt), asc(workspaceApprovals.id))
        .limit(input.limit);

      const preparedById = new Map<
        string,
        { ok: true; value: unknown } | { ok: false; error: unknown }
      >();
      const nowMs = Date.now();
      for (const row of dueVetoRows) {
        if (row.deliveryEscalationRequired) continue;
        if (
          row.vetoExpiresAt &&
          nowMs - row.vetoExpiresAt.getTime() > VETO_MAX_LATENESS_MS
        ) {
          continue;
        }
        const [confirmedDelivery] = await prepCtx.db
          .select({
            id: workspaceNotificationDeliveries.id,
            sentAt: workspaceNotificationDeliveries.sentAt,
            updatedAt: workspaceNotificationDeliveries.updatedAt,
            createdAt: workspaceNotificationDeliveries.createdAt,
          })
          .from(workspaceNotificationDeliveries)
          .where(
            and(
              eq(
                workspaceNotificationDeliveries.organizationId,
                prepCtx.organizationId,
              ),
              eq(workspaceNotificationDeliveries.subjectId, row.id),
              eq(workspaceNotificationDeliveries.subjectVersion, row.version),
              eq(workspaceNotificationDeliveries.kind, "approval-veto-window"),
              eq(workspaceNotificationDeliveries.status, "sent"),
            ),
          )
          .limit(1);
        if (!hasSufficientVetoDeliveryLeadTime(row, confirmedDelivery)) {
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
      await lockRuntimeStateShare(ctx.tx, ctx.organizationId);
      const dbNow = await resolveDbNow(ctx.tx);
      const grantLifecycleRes = await reconcileOngoingGrantLifecycleInTx(
        ctx.tx,
        ctx.organizationId,
        dbNow,
      );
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
        if (row.reservationId) {
          await releaseGrantReservationInTx(
            ctx.tx,
            ctx.organizationId,
            row.reservationId,
            dbNow,
          );
        }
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
        ctx.touch?.({
          module: "workspace",
          type: "approval",
          id: updated.id,
        });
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

      const preparedMap =
        ctx.prepared instanceof Map
          ? (ctx.prepared as Map<
              string,
              { ok: true; value: unknown } | { ok: false; error: unknown }
            >)
          : null;

      const dueVetoRows = await ctx.tx
        .select()
        .from(workspaceApprovals)
        .where(
          and(
            eq(workspaceApprovals.organizationId, ctx.organizationId),
            eq(workspaceApprovals.status, "pending_veto"),
            isNotNull(workspaceApprovals.vetoExpiresAt),
            sql`${workspaceApprovals.vetoExpiresAt} <= clock_timestamp()`,
          ),
        )
        .orderBy(asc(workspaceApprovals.vetoExpiresAt), asc(workspaceApprovals.id))
        .limit(input.limit)
        .for("update", { skipLocked: true });

      let vetoExecutedCount = 0;
      let vetoEscalatedCount = 0;
      const executedActions = new Set<string>();
      for (const row of dueVetoRows) {
        const isTooLate =
          row.vetoExpiresAt !== null &&
          dbNow.getTime() - row.vetoExpiresAt.getTime() > VETO_MAX_LATENESS_MS;
        if (isTooLate || row.deliveryEscalationRequired) {
          await escalatePendingVetoRowInTx(ctx.tx, ctx, row, dbNow);
          vetoEscalatedCount += 1;
          continue;
        }
        const [confirmedDelivery] = await ctx.tx
          .select({
            id: workspaceNotificationDeliveries.id,
            sentAt: workspaceNotificationDeliveries.sentAt,
            updatedAt: workspaceNotificationDeliveries.updatedAt,
            createdAt: workspaceNotificationDeliveries.createdAt,
          })
          .from(workspaceNotificationDeliveries)
          .where(
            and(
              eq(
                workspaceNotificationDeliveries.organizationId,
                ctx.organizationId,
              ),
              eq(workspaceNotificationDeliveries.subjectId, row.id),
              eq(workspaceNotificationDeliveries.subjectVersion, row.version),
              eq(workspaceNotificationDeliveries.kind, "approval-veto-window"),
              eq(workspaceNotificationDeliveries.status, "sent"),
            ),
          )
          .limit(1);
        if (!hasSufficientVetoDeliveryLeadTime(row, confirmedDelivery)) {
          await escalatePendingVetoRowInTx(ctx.tx, ctx, row, dbNow, {
            deliveryEscalationRequired: true,
          });
          vetoEscalatedCount += 1;
          continue;
        }

        const prepEntry = preparedMap?.get(row.id);
        if (prepEntry && !prepEntry.ok) {
          if (await handleVetoAttemptFailure(ctx, row, dbNow)) {
            vetoEscalatedCount += 1;
          }
          continue;
        }
        const preparedForRow = prepEntry?.ok ? prepEntry.value : undefined;

        const savepointHooks: Array<() => void | Promise<void>> = [];
        const savepointTouched: RecordReference[] = [];
        try {
          const outcome = await ctx.tx.transaction(async (sp) => {
            savepointHooks.length = 0;
            savepointTouched.length = 0;
            const spCtx: ActionContext = {
              ...ctx,
              tx: sp,
              onCommit: (hook) => {
                savepointHooks.push(hook);
              },
            };

            const [lockedRow] = await sp
              .select()
              .from(workspaceApprovals)
              .where(
                and(
                  eq(workspaceApprovals.organizationId, ctx.organizationId),
                  eq(workspaceApprovals.id, row.id),
                  eq(workspaceApprovals.status, "pending_veto"),
                ),
              )
              .for("update");
            if (!lockedRow) {
              return "skipped" as const;
            }
            const rowDbNow = await resolveDbNow(sp);
            const rowTooLate =
              lockedRow.vetoExpiresAt === null ||
              rowDbNow.getTime() - lockedRow.vetoExpiresAt.getTime() >
                VETO_MAX_LATENESS_MS;
            if (rowTooLate || lockedRow.deliveryEscalationRequired) {
              return "escalate" as const;
            }
            const [spConfirmedDelivery] = await sp
              .select({
                id: workspaceNotificationDeliveries.id,
                sentAt: workspaceNotificationDeliveries.sentAt,
                updatedAt: workspaceNotificationDeliveries.updatedAt,
                createdAt: workspaceNotificationDeliveries.createdAt,
              })
              .from(workspaceNotificationDeliveries)
              .where(
                and(
                  eq(
                    workspaceNotificationDeliveries.organizationId,
                    ctx.organizationId,
                  ),
                  eq(workspaceNotificationDeliveries.subjectId, lockedRow.id),
                  eq(
                    workspaceNotificationDeliveries.subjectVersion,
                    lockedRow.version,
                  ),
                  eq(
                    workspaceNotificationDeliveries.kind,
                    "approval-veto-window",
                  ),
                  eq(workspaceNotificationDeliveries.status, "sent"),
                ),
              )
              .limit(1);
            if (
              !hasSufficientVetoDeliveryLeadTime(lockedRow, spConfirmedDelivery)
            ) {
              return "escalate" as const;
            }

            const runtimeState = await lockRuntimeStateShare(
              sp,
              ctx.organizationId,
            );
            if (runtimeState?.emergencyPausedAt) {
              return "escalate" as const;
            }

            if (lockedRow.action === RUNNER_STEP_CHECKPOINT_ACTION) {
              return "escalate" as const;
            }
            const actionDef = actions.get(lockedRow.action);
            if (actionDef.governanceExcluded) {
              return "escalate" as const;
            }

            const matchedGrantId =
              lockedRow.policyDecision?.matchedGrantId ?? null;
            if (!matchedGrantId) {
              return "escalate" as const;
            }

            const { content: approvalPolicy } = await loadApprovalPolicyStrict(
              sp,
              ctx.organizationId,
            );
            const liveGrant = approvalPolicy.trustGrants.find(
              (g) => g.id === matchedGrantId,
            );
            if (
              !liveGrant ||
              !liveGrant.enabled ||
              (liveGrant.expiresAt !== null &&
                Date.parse(liveGrant.expiresAt) <= rowDbNow.getTime())
            ) {
              return "escalate" as const;
            }

            const [grantState] = await sp
              .select()
              .from(workspaceGrantState)
              .where(
                and(
                  eq(workspaceGrantState.organizationId, ctx.organizationId),
                  eq(workspaceGrantState.grantId, matchedGrantId),
                ),
              )
              .for("update");
            if (
              !grantState ||
              grantState.pausedAt !== null ||
              grantState.revokedAt !== null ||
              grantState.dormantExpiredAt !== null ||
              grantState.autoPausedByBreaker
            ) {
              return "escalate" as const;
            }
            const liveGrantorRole = await workspaceRole(
              sp,
              ctx.organizationId,
              liveGrant.createdByUserId,
            );
            if (liveGrantorRole !== "owner") {
              return "escalate" as const;
            }

            let lockedReservation:
              | typeof workspaceGrantReservations.$inferSelect
              | null = null;
            if (lockedRow.reservationId) {
              const [resRow] = await sp
                .select()
                .from(workspaceGrantReservations)
                .where(
                  and(
                    eq(
                      workspaceGrantReservations.organizationId,
                      ctx.organizationId,
                    ),
                    eq(
                      workspaceGrantReservations.reservationId,
                      lockedRow.reservationId,
                    ),
                  ),
                )
                .for("update");
              if (
                !resRow ||
                resRow.status !== "reserved" ||
                resRow.grantContentHash !== computeGrantContentHash(liveGrant) ||
                resRow.revocationGeneration !== grantState.revocationGeneration
              ) {
                return "escalate" as const;
              }
              lockedReservation = resRow;
            }

            const standing = await assertRequesterStandingInTx(
              sp,
              spCtx,
              lockedRow,
              actionDef,
              rowDbNow,
            );
            const {
              executionActor,
              requesterPermissions,
              automationDefinitionHash,
              agentAutonomyPolicy,
            } = await resolveExecutionActor(
              sp,
              spCtx,
              lockedRow,
              actionDef,
              lockedRow.input,
              rowDbNow,
            );
            if (row.allowedActions && !row.allowedActions.includes(row.action)) {
              throw new ActionError(
                "FORBIDDEN",
                `Action "${row.action}" is not allowed for this approval's run credential`,
              );
            }

            const resolvedSchedLineage = await resolveScheduleLineageInTx(
              sp,
              ctx.organizationId,
              lockedRow,
            );
            const liveScheduleId = resolvedSchedLineage.scheduleId;
            const liveScheduleDefHash =
              resolvedSchedLineage.scheduleDefinitionHash;
            const liveScheduleTriggerKind = resolvedSchedLineage.triggerKind;
            const schedPort = ports?.get(ScheduleStandingPort);
            if (
              lockedRow.originKind === "schedule" ||
              (liveScheduleId && schedPort)
            ) {
              if (!liveScheduleId || !schedPort) {
                return "escalate" as const;
              }
              const schedStanding = await schedPort.standing(sp, {
                organizationId: ctx.organizationId,
                scheduleId: liveScheduleId,
                expectedDefinitionHash: liveScheduleDefHash,
                allowOneShotDisabled: true,
              });
              if (!schedStanding.ok) {
                return "escalate" as const;
              }
            }

            let txExternalTool: ExternalToolDescriptor | null = null;
            if (
              actionDef.name === EXTERNAL_TOOL_INVOKE_ACTION &&
              isPlainObject(row.input) &&
              typeof row.input["appSlug"] === "string" &&
              typeof row.input["toolName"] === "string"
            ) {
              txExternalTool =
                (await ports
                  ?.get(ExternalToolPort)
                  ?.findTool(
                    sp,
                    ctx.organizationId,
                    row.input["appSlug"],
                    row.input["toolName"],
                  )) ?? null;
              if (txExternalTool?.requiresReconfirmation) {
                return "escalate" as const;
              }
            }

            let agentAutonomyDecision:
              | ReturnType<typeof resolveAutonomyDecision>
              | null = null;
            let agentActionOverride:
              | ReturnType<typeof resolveAutonomyDecision>
              | null = null;
            if (standing.kind === "agent") {
              const effectiveAgentPolicy =
                agentAutonomyPolicy ??
                AgentAutonomyPolicy.parse(
                  standing.identity?.autonomyPolicy ??
                    DEFAULT_AGENT_AUTONOMY_POLICY,
                );
              agentActionOverride =
                effectiveAgentPolicy.actionOverrides[actionDef.name] ?? null;
              agentAutonomyDecision =
                actionDef.name === EXTERNAL_TOOL_INVOKE_ACTION && txExternalTool
                  ? resolveExternalToolAutonomyDecision(
                      effectiveAgentPolicy,
                      actionDef,
                      `ext.${txExternalTool.appSlug}.${txExternalTool.toolName}`,
                      txExternalTool,
                    )
                  : resolveAutonomyDecision(effectiveAgentPolicy, actionDef);
              if (
                agentAutonomyDecision === "deny" ||
                agentAutonomyDecision === "approve" ||
                agentActionOverride === "deny" ||
                agentActionOverride === "approve"
              ) {
                return "escalate" as const;
              }
            }

            const enabledApps = await listEnabledAppIds(sp, ctx.organizationId);
            const effectivePermissions = filterPermissionsByEnabledApps(
              requesterPermissions,
              enabledApps,
            );
            const executionActorCtx: ActionContext = {
              ...spCtx,
              actor: executionActor,
              permissions: effectivePermissions,
              ...(row.allowedActions ? { allowedActions: row.allowedActions } : {}),
              tx: sp,
              ...(preparedForRow !== undefined
                ? { prepared: preparedForRow }
                : {}),
            };
            const facts = actionDef.approvalPolicyFacts
              ? await actionDef.approvalPolicyFacts(
                  lockedRow.input,
                  executionActorCtx,
                )
              : {};
            if (lockedReservation) {
              const rawLiveRecipients =
                facts["recipientCount"] ?? facts["recipientsCount"] ?? 0;
              const liveRecipients =
                typeof rawLiveRecipients === "number" &&
                Number.isFinite(rawLiveRecipients)
                  ? Math.trunc(rawLiveRecipients)
                  : 0;
              const rawLiveAmount = facts["amountMinor"] ?? 0;
              const liveAmount =
                typeof rawLiveAmount === "number" &&
                Number.isFinite(rawLiveAmount)
                  ? Math.trunc(rawLiveAmount)
                  : 0;
              if (
                liveRecipients < 0 ||
                liveAmount < 0 ||
                liveRecipients > lockedReservation.recipientsCount ||
                liveAmount > lockedReservation.amountMinor
              ) {
                return "escalate" as const;
              }
            }
            const liveDecision = evaluateApprovalPolicy({
              policy: approvalPolicy,
              now: rowDbNow,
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
                    ? lockedRow.originKind === "personal_token"
                      ? (lockedRow.originRefId ??
                        (lockedRow.agentId.startsWith("personal-ai:")
                          ? lockedRow.agentId.slice("personal-ai:".length)
                          : null))
                      : lockedRow.agentId.startsWith("personal-ai:")
                        ? lockedRow.agentId.slice("personal-ai:".length)
                        : null
                    : null,
                automationRuleId:
                  standing.kind === "automation"
                    ? row.originKind === "automation_rule"
                      ? row.originRefId
                      : row.agentId.startsWith("automation:")
                        ? row.agentId.slice("automation:".length)
                        : standing.reqId
                    : null,
                automationDefinitionHash,
                scheduleId: liveScheduleId,
                scheduleDefinitionHash: liveScheduleDefHash,
                triggerKind: liveScheduleTriggerKind,
                identityEnabled: standing.identity
                  ? standing.identity.enabled
                  : true,
                hasApprovedBy: false,
                forceApproval: false,
              },
              agentAutonomyDecision,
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
              runtimeState: runtimeState ?? null,
              grantStates: new Map([[matchedGrantId, grantState]]),
              reservationLedgerReady: true,
              facts,
            });
            if (
              liveDecision.outcome !== "veto_window" ||
              liveDecision.matchedGrantId !== matchedGrantId
            ) {
              return "escalate" as const;
            }

            const finalDbNow = await resolveDbNow(sp);
            if (
              lockedRow.vetoExpiresAt === null ||
              finalDbNow.getTime() - lockedRow.vetoExpiresAt.getTime() >
                VETO_MAX_LATENESS_MS
            ) {
              return "escalate" as const;
            }

            if (row.reservationId) {
              const consumed = await consumeGrantReservationInTx(
                sp,
                ctx.organizationId,
                row.reservationId,
                finalDbNow,
              );
              if (!consumed) {
                return "escalate" as const;
              }
            }

            const grantContentHash = computeGrantContentHash(liveGrant);
            const responsibleMemberId =
              row.requestedByMemberId ??
              (executionActor.kind === "user"
                ? executionActor.id
                : standing.identity?.ownerUserId ?? ctx.actor.id);
            const executionFingerprint = row.editFingerprint ?? row.fingerprint;
            const parsedTargetRef = RecordReference.safeParse(
              facts["targetRecordRef"],
            );
            const executionAuthorizationId =
              await mintExecutionAuthorizationInTx(sp, {
                organizationId: ctx.organizationId,
                action: row.action,
                requesterKind: standing.kind,
                requesterId: standing.reqId,
                responsibleMemberId,
                basis: "veto_elapsed",
                approvalId: row.id,
                grantId: liveGrant.id,
                grantContentHash,
                revocationGeneration: grantState.revocationGeneration,
                ...(parsedTargetRef.success
                  ? { targetRecordRef: parsedTargetRef.data }
                  : {}),
                reservationId: row.reservationId ?? null,
                contentFingerprint: executionFingerprint,
                factsJson: facts,
              });

            await sp
              .update(workspaceGrantState)
              .set({ lastExecutedAt: finalDbNow, updatedAt: finalDbNow })
              .where(
                and(
                  eq(workspaceGrantState.organizationId, ctx.organizationId),
                  eq(workspaceGrantState.grantId, liveGrant.id),
                ),
              );

            const executionReceiptKey = `approval:${row.id}`;
            const [existingReceipt] = await sp
              .select({ key: actionReceipts.key })
              .from(actionReceipts)
              .where(
                and(
                  eq(actionReceipts.organizationId, ctx.organizationId),
                  eq(actionReceipts.key, executionReceiptKey),
                ),
              )
              .limit(1);

            if (!existingReceipt) {
              const touched = new Map<string, RecordReference>();
              const touch = (reference: RecordReference) => {
                const parsedReference = RecordReference.safeParse(reference);
                if (!parsedReference.success || touched.size >= MAX_TOUCHED) {
                  return;
                }
                const { module, type, id: refId } = parsedReference.data;
                const ref = { module, type, id: refId };
                touched.set(JSON.stringify([module, type, refId]), ref);
                savepointTouched.push(ref);
              };
              const execResult = await actions.invoke(row.action, row.input, {
                organizationId: ctx.organizationId,
                actor: executionActor,
                permissions: effectivePermissions,
                ...(row.allowedActions
                  ? { allowedActions: row.allowedActions }
                  : {}),
                tx: sp,
                receiptKey: executionReceiptKey,
                touch,
                onCommit: (hook) => {
                  savepointHooks.push(hook);
                },
                executionAuthorizationId,
                approvalContext: {
                  approvalId: row.id,
                  contentVersion: row.contentVersion ?? 1,
                  fingerprint: executionFingerprint,
                },
                ...(preparedForRow !== undefined
                  ? { prepared: preparedForRow }
                  : {}),
              });
              await sp
                .insert(actionReceipts)
                .values({
                  organizationId: ctx.organizationId,
                  key: executionReceiptKey,
                  action: row.action,
                  fingerprint: executionFingerprint,
                  result: withoutSecretFields(
                    execResult,
                    actionDef.secretResultFields,
                  ),
                  actor: executionActor,
                  touched: [...touched.values()],
                })
                .onConflictDoNothing();
            }

            const [updated] = await sp
              .update(workspaceApprovals)
              .set({
                status: "approved",
                vetoExpiresAt: null,
                executionAuthorizationId,
                resolvedBy: "system:veto-elapsed",
                resolvedAt: finalDbNow,
                executionReceiptKey,
                version: row.version + 1,
              })
              .where(
                and(
                  eq(workspaceApprovals.organizationId, ctx.organizationId),
                  eq(workspaceApprovals.id, row.id),
                  eq(workspaceApprovals.status, "pending_veto"),
                ),
              )
              .returning();
            if (!updated) return "skipped" as const;

            const resolved = await resolveEffectiveRequester(sp, updated);
            await bus.publish(
              {
                id: randomUUID(),
                type: "workspace.approval.resolved",
                aggregateId: updated.id,
                organizationId: ctx.organizationId,
                actor: ctx.actor,
                occurredAt: finalDbNow.toISOString(),
                payload: {
                  approvalId: updated.id,
                  agentId: updated.agentId,
                  runId: updated.runId,
                  action: updated.action,
                  status: "approved",
                  resolution: "veto_elapsed",
                  resolvedBy: "system:veto-elapsed",
                  requesterKind: resolved.kind,
                  requesterId: resolved.requesterId,
                  batchId: updated.batchId ?? null,
                  contentVersion: updated.contentVersion ?? 1,
                },
              },
              { tx: sp },
            );

            return "executed" as const;
          });

          if (outcome === "executed") {
            for (const hook of savepointHooks) {
              ctx.onCommit?.(hook);
            }
            for (const ref of savepointTouched) {
              ctx.touch?.(ref);
            }
            ctx.touch?.({
              module: "workspace",
              type: "approval",
              id: row.id,
            });
            executedActions.add(row.action);
            vetoExecutedCount += 1;
          } else if (outcome === "escalate") {
            const escalateNow = await resolveDbNow(ctx.tx);
            await escalatePendingVetoRowInTx(ctx.tx, ctx, row, escalateNow);
            vetoEscalatedCount += 1;
          }
        } catch {
          const failNow = await resolveDbNow(ctx.tx);
          if (await handleVetoAttemptFailure(ctx, row, failNow)) {
            vetoEscalatedCount += 1;
          }
        }
      }

      return {
        expiredCount,
        vetoExecutedCount,
        vetoEscalatedCount,
        grantLifecycleUpdatedCount: grantLifecycleRes.changed,
        executedActions: [...executedActions],
      };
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

  async function syncGrantStateForPolicyChange(
    tx: DbExecutor,
    organizationId: string,
    prevPolicy: ApprovalPolicyConfigurationV2,
    nextPolicy: ApprovalPolicyConfigurationV2,
    dbNow: Date,
    options: { mode: "publish" | "revert" },
  ): Promise<void> {
    const nextById = new Map(nextPolicy.trustGrants.map((g) => [g.id, g]));
    const prevById = new Map(prevPolicy.trustGrants.map((g) => [g.id, g]));

    for (const prev of prevPolicy.trustGrants) {
      const next = nextById.get(prev.id);
      if (!next || !next.enabled) {
        const reason =
          options.mode === "revert"
            ? "Removed or disabled by policy revert — explicit owner reactivation required"
            : "Removed or disabled in policy publish — reactivate explicitly";
        await tx
          .insert(workspaceGrantState)
          .values({
            organizationId,
            grantId: prev.id,
            pausedAt: dbNow,
            pauseReason: reason,
            revokedAt: dbNow,
            revocationGeneration: 2,
            updatedAt: dbNow,
          })
          .onConflictDoUpdate({
            target: [
              workspaceGrantState.organizationId,
              workspaceGrantState.grantId,
            ],
            set: {
              pausedAt: sql`coalesce(${workspaceGrantState.pausedAt}, ${dbNow.toISOString()}::timestamptz)`,
              pauseReason: sql`coalesce(${workspaceGrantState.pauseReason}, ${reason})`,
              revokedAt: sql`coalesce(${workspaceGrantState.revokedAt}, ${dbNow.toISOString()}::timestamptz)`,
              revocationGeneration: sql`${workspaceGrantState.revocationGeneration} + 1`,
              nextCheckInDueAt: null,
              degradedToVetoAt: null,
              degradedReason: null,
              dormantExpiredAt: null,
              updatedAt: dbNow,
            },
          });
      }
    }

    for (const next of nextPolicy.trustGrants) {
      const prev = prevById.get(next.id);
      const wasEnabledInPrev = Boolean(prev?.enabled);
      const contentChanged =
        !prev ||
        prev.enabled !== next.enabled ||
        computeGrantContentHash(next) !== computeGrantContentHash(prev);

      const revertValidationError =
        options.mode === "revert" && next.enabled
          ? validateTrustGrantRule(next, { nowMs: dbNow.getTime() })
          : null;
      if (
        options.mode === "revert" &&
        next.enabled &&
        (!wasEnabledInPrev || revertValidationError !== null)
      ) {
        const reason =
          revertValidationError !== null
            ? "Reverted trust grant failed policy validation — review and republish"
            : "Restored by policy revert — explicit owner reactivation required";
        await tx
          .insert(workspaceGrantState)
          .values({
            organizationId,
            grantId: next.id,
            pausedAt: dbNow,
            pauseReason: reason,
            revokedAt: dbNow,
            revocationGeneration: 2,
            updatedAt: dbNow,
          })
          .onConflictDoUpdate({
            target: [
              workspaceGrantState.organizationId,
              workspaceGrantState.grantId,
            ],
            set: {
              pausedAt: sql`coalesce(${workspaceGrantState.pausedAt}, ${dbNow.toISOString()}::timestamptz)`,
              pauseReason: sql`coalesce(${workspaceGrantState.pauseReason}, ${reason})`,
              revokedAt: sql`coalesce(${workspaceGrantState.revokedAt}, ${dbNow.toISOString()}::timestamptz)`,
              revocationGeneration: sql`${workspaceGrantState.revocationGeneration} + 1`,
              ...(next.duration !== "ongoing"
                ? {
                    nextCheckInDueAt: null,
                    degradedToVetoAt: null,
                    degradedReason: null,
                    dormantExpiredAt: null,
                  }
                : {}),
              updatedAt: dbNow,
            },
          });
        continue;
      }

      let reEnabledInPublish = false;
      if (options.mode === "publish" && next.enabled && !wasEnabledInPrev) {
        reEnabledInPublish = true;
        const [existing] = await tx
          .select()
          .from(workspaceGrantState)
          .where(
            and(
              eq(workspaceGrantState.organizationId, organizationId),
              eq(workspaceGrantState.grantId, next.id),
            ),
          )
          .for("update");
        if (!existing) {
          await tx.insert(workspaceGrantState).values({
            organizationId,
            grantId: next.id,
            revokedAt: null,
            revocationGeneration: 2,
            updatedAt: dbNow,
          });
        } else {
          const clearAutoRevokePause =
            !existing.autoPausedByBreaker &&
            existing.revokedAt !== null &&
            existing.pausedAt !== null &&
            existing.pausedAt.getTime() === existing.revokedAt.getTime();
          await tx
            .update(workspaceGrantState)
            .set({
              revokedAt: null,
              ...(clearAutoRevokePause
                ? { pausedAt: null, pauseReason: null }
                : {}),
              revocationGeneration: existing.revocationGeneration + 1,
              updatedAt: dbNow,
            })
            .where(
              and(
                eq(workspaceGrantState.organizationId, organizationId),
                eq(workspaceGrantState.grantId, next.id),
              ),
            );
        }
      }

      if (
        !reEnabledInPublish &&
        contentChanged &&
        next.enabled
      ) {
        await tx
          .insert(workspaceGrantState)
          .values({
            organizationId,
            grantId: next.id,
            revocationGeneration: 2,
            updatedAt: dbNow,
          })
          .onConflictDoUpdate({
            target: [
              workspaceGrantState.organizationId,
              workspaceGrantState.grantId,
            ],
            set: {
              revocationGeneration: sql`${workspaceGrantState.revocationGeneration} + 1`,
              updatedAt: dbNow,
            },
          });
      }
      if (next.enabled && next.duration === "ongoing") {
        await tx
          .insert(workspaceGrantState)
          .values({
            organizationId,
            grantId: next.id,
            revocationGeneration: 2,
            lastCheckedInAt: dbNow,
            nextCheckInDueAt: new Date(
              dbNow.getTime() + ONGOING_CHECKIN_INTERVAL_MS,
            ),
            degradedToVetoAt: null,
            degradedReason: null,
            dormantExpiredAt: null,
            lastExecutedAt: dbNow,
            updatedAt: dbNow,
          })
          .onConflictDoNothing();
        const [ongoingRow] = await tx
          .select()
          .from(workspaceGrantState)
          .where(
            and(
              eq(workspaceGrantState.organizationId, organizationId),
              eq(workspaceGrantState.grantId, next.id),
            ),
          )
          .for("update");
        if (
          ongoingRow &&
          (ongoingRow.nextCheckInDueAt === null ||
            ongoingRow.lastCheckedInAt === null ||
            prev?.duration !== "ongoing")
        ) {
          const nextCheckInDueAt = new Date(
            dbNow.getTime() + ONGOING_CHECKIN_INTERVAL_MS,
          );
          await tx
            .update(workspaceGrantState)
            .set({
              lastCheckedInAt: dbNow,
              nextCheckInDueAt,
              degradedToVetoAt: null,
              degradedReason: null,
              dormantExpiredAt: null,
              lastExecutedAt: ongoingRow.lastExecutedAt ?? dbNow,
              updatedAt: dbNow,
            })
            .where(
              and(
                eq(workspaceGrantState.organizationId, organizationId),
                eq(workspaceGrantState.grantId, next.id),
              ),
            );
        }
      } else if (!next.enabled || next.duration !== "ongoing") {
        await tx
          .update(workspaceGrantState)
          .set({
            nextCheckInDueAt: null,
            degradedToVetoAt: null,
            degradedReason: null,
            dormantExpiredAt: null,
            updatedAt: dbNow,
          })
          .where(
            and(
              eq(workspaceGrantState.organizationId, organizationId),
              eq(workspaceGrantState.grantId, next.id),
              or(
                isNotNull(workspaceGrantState.nextCheckInDueAt),
                isNotNull(workspaceGrantState.degradedToVetoAt),
                isNotNull(workspaceGrantState.degradedReason),
                isNotNull(workspaceGrantState.dormantExpiredAt),
              ),
            ),
          );
      }
    }
  }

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
      await lockRuntimeStateForPolicyMutation(ctx.tx, ctx.organizationId);
      const dbNow = await resolveDbNow(ctx.tx);
      const { content: prevPolicy } = await loadApprovalPolicyStrict(
        ctx.tx,
        ctx.organizationId,
      );
      const parsed = ApprovalPolicyConfigurationV2.parse(content);
      const seenGrantIds = new Set<string>();
      const prevGrantsById = new Map(
        prevPolicy.trustGrants.map((g) => [g.id, g]),
      );
      const stampedGrants: TrustGrantRule[] = [];
      for (const grant of parsed.trustGrants) {
        if (seenGrantIds.has(grant.id)) {
          throw new ActionError(
            "INVALID_INPUT",
            `Duplicate trust grant id "${grant.id}"`,
          );
        }
        seenGrantIds.add(grant.id);
        const prev = prevGrantsById.get(grant.id);
        const unchanged =
          prev !== undefined &&
          computeGrantContentHash(prev) === computeGrantContentHash(grant);
        const validationError = validateTrustGrantRule(grant, {
          nowMs: dbNow.getTime(),
          allowExpired: !grant.enabled || unchanged,
        });
        if (validationError) {
          throw new ActionError("INVALID_INPUT", validationError);
        }
        let nextGrant: TrustGrantRule = grant;
        if (grant.duration === "ongoing") {
          if (grant.enabled) {
            const targetAction = actions.get(grant.action);
            if (!targetAction.hasCircuitBreaker) {
              throw new ActionError(
                "CONFLICT",
                `Action "${grant.action}" must declare circuit-breaker protection before promotion to ongoing`,
              );
            }
          }
          if (!prev) {
            throw new ActionError(
              "INVALID_INPUT",
              `Ongoing trust grant "${grant.id}" cannot be created from scratch; promote an existing 30d or 90d grant`,
            );
          }
          const coreSignature = (g: TrustGrantRule) =>
            canonical({
              action: g.action,
              actor: g.actor,
              pinnedScope: g.pinnedScope,
              budget: g.budget,
              mode: g.mode,
              vetoWindowMinutes: g.vetoWindowMinutes ?? null,
            });
          if (coreSignature(grant) !== coreSignature(prev)) {
            throw new ActionError(
              "CONFLICT",
              `Trust grant "${grant.id}" cannot change action, actor, scope, budget, or mode while ongoing or during promotion`,
            );
          }
          if (prev.duration !== "ongoing") {
            if (!prev.enabled || !grant.enabled) {
              throw new ActionError(
                "CONFLICT",
                `Disabled trust grant "${grant.id}" cannot be promoted to ongoing`,
              );
            }
            if (
              prev.expiresAt === null ||
              Date.parse(prev.expiresAt) <= dbNow.getTime()
            ) {
              throw new ActionError(
                "CONFLICT",
                `Expired trust grant "${grant.id}" cannot be promoted to ongoing`,
              );
            }
            if (grant.promotedFromDuration !== prev.duration) {
              throw new ActionError(
                "INVALID_INPUT",
                `Trust grant "${grant.id}" promotedFromDuration must match prior duration "${prev.duration}"`,
              );
            }
            const [grantState] = await ctx.tx
              .select()
              .from(workspaceGrantState)
              .where(
                and(
                  eq(workspaceGrantState.organizationId, ctx.organizationId),
                  eq(workspaceGrantState.grantId, grant.id),
                ),
              )
              .for("update");
            if (
              grantState &&
              (grantState.pausedAt !== null ||
                grantState.revokedAt !== null ||
                grantState.dormantExpiredAt !== null ||
                grantState.autoPausedByBreaker)
            ) {
              throw new ActionError(
                "CONFLICT",
                `Paused, revoked, or dormant trust grant "${grant.id}" cannot be promoted to ongoing`,
              );
            }
            const prevContentHash = computeGrantContentHash(prev);
            const [consumedRes] = await ctx.tx
              .select({ reservationId: workspaceGrantReservations.reservationId })
              .from(workspaceGrantReservations)
              .where(
                and(
                  eq(workspaceGrantReservations.organizationId, ctx.organizationId),
                  eq(workspaceGrantReservations.grantId, grant.id),
                  eq(workspaceGrantReservations.grantContentHash, prevContentHash),
                  eq(workspaceGrantReservations.status, "consumed"),
                ),
              )
              .limit(1);
            if (!consumedRes) {
              throw new ActionError(
                "CONFLICT",
                `Trust grant "${grant.id}" must have at least one executed action under its current bounded scope before promotion to ongoing`,
              );
            }
            nextGrant = {
              ...grant,
              promotedAt: dbNow.toISOString(),
            };
          } else {
            nextGrant = {
              ...grant,
              promotedFromDuration: prev.promotedFromDuration ?? grant.promotedFromDuration,
              promotedAt: prev.promotedAt ?? grant.promotedAt,
            };
          }
        }
        stampedGrants.push({
          ...nextGrant,
          createdByUserId: unchanged ? prev.createdByUserId : ctx.actor.id,
        });
      }
      const stampedPolicy: ApprovalPolicyConfigurationV2 = {
        ...parsed,
        trustGrants: stampedGrants,
      };
      const rev = await publishConfiguration(
        ctx,
        bus,
        APPROVAL_POLICY_KEY,
        2,
        stampedPolicy,
        expectedRevision,
      );
      await syncGrantStateForPolicyChange(
        ctx.tx,
        ctx.organizationId,
        prevPolicy,
        stampedPolicy,
        dbNow,
        { mode: "publish" },
      );
      return rev;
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
      await lockRuntimeStateForPolicyMutation(ctx.tx, ctx.organizationId);
      const dbNow = await resolveDbNow(ctx.tx);
      const { content: prevPolicy } = await loadApprovalPolicyStrict(
        ctx.tx,
        ctx.organizationId,
      );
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
      const rev = await publishConfiguration(
        ctx,
        bus,
        APPROVAL_POLICY_KEY,
        2,
        upgraded,
        expectedRevision,
      );
      await syncGrantStateForPolicyChange(
        ctx.tx,
        ctx.organizationId,
        prevPolicy,
        upgraded,
        dbNow,
        { mode: "revert" },
      );
      return rev;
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
      const grantStatesMap = await loadGrantStatesForEvaluationInTx(
        ctx.tx,
        ctx.organizationId,
        policy,
      );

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
      let simulatedScheduleDefinitionHash: string | null = null;
      let simulatedTriggerKind: "cron" | "manual" | "resumed" | null = null;
      let simulatedAutomationDefinitionHash: string | null = null;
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
          if (schedStanding?.ok) {
            simulatedScheduleDefinitionHash =
              schedStanding.scheduleDefinitionHash;
            simulatedTriggerKind = "cron";
            if (schedStanding.responsibleMemberId) {
              simulatedUserId ??= schedStanding.responsibleMemberId;
              prohibitedFourEyesMemberIds.add(schedStanding.responsibleMemberId);
            }
          } else if (schedStanding && !schedStanding.ok) {
            identityEnabled = false;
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
          if (standing?.ok) {
            simulatedAutomationDefinitionHash = standing.definitionHash ?? null;
            if (standing.responsibleMemberId) {
              simulatedUserId = standing.responsibleMemberId;
              prohibitedFourEyesMemberIds.add(standing.responsibleMemberId);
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
          if (schedStanding?.ok) {
            simulatedScheduleDefinitionHash =
              schedStanding.scheduleDefinitionHash;
            simulatedTriggerKind = "cron";
            if (schedStanding.responsibleMemberId) {
              simulatedUserId ??= schedStanding.responsibleMemberId;
              prohibitedFourEyesMemberIds.add(schedStanding.responsibleMemberId);
            }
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
          automationDefinitionHash: simulatedAutomationDefinitionHash,
          scheduleId: input.scheduleId ?? null,
          scheduleDefinitionHash: simulatedScheduleDefinitionHash,
          triggerKind: simulatedTriggerKind,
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
        reservationLedgerReady: true,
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
          hasCircuitBreaker: a.hasCircuitBreaker,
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
      await lockRuntimeStateForPolicyMutation(ctx.tx, ctx.organizationId);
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

  function formatGrantState(
    row: typeof workspaceGrantState.$inferSelect,
  ): z.infer<typeof TrustGrantStateView> {
    const checkedInIso = row.lastCheckedInAt?.toISOString() ?? null;
    return {
      grantId: row.grantId,
      pausedAt: row.pausedAt?.toISOString() ?? null,
      pauseReason: row.pauseReason ?? null,
      autoPausedByBreaker: row.autoPausedByBreaker,
      revocationGeneration: row.revocationGeneration,
      lastCheckedInAt: checkedInIso,
      lastCheckInAt: checkedInIso,
      nextCheckInDueAt: row.nextCheckInDueAt?.toISOString() ?? null,
      degradedToVetoAt: row.degradedToVetoAt?.toISOString() ?? null,
      degradedReason: row.degradedReason ?? null,
      dormantExpiredAt: row.dormantExpiredAt?.toISOString() ?? null,
      lastExecutedAt: row.lastExecutedAt?.toISOString() ?? null,
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  actions.register("workspace", {
    name: "workspace.approval.grant.pause",
    description:
      "Owners only: pause a Trust Grant immediately and bump its revocation generation.",
    permission: APPROVAL_MANAGE,
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    personalAiCallable: false,
    automationCallable: false,
    governanceExcluded: true,
    input: PauseTrustGrantInput,
    output: TrustGrantStateView,
    authorize: liveOwner,
    handler: async (input, ctx) => {
      await lockRuntimeStateForPolicyMutation(ctx.tx, ctx.organizationId);
      const dbNow = await resolveDbNow(ctx.tx);
      await ctx.tx
        .insert(workspaceGrantState)
        .values({
          organizationId: ctx.organizationId,
          grantId: input.grantId,
          pausedAt: dbNow,
          pauseReason: input.reason ?? null,
          autoPausedByBreaker: false,
          revocationGeneration: 1,
          updatedAt: dbNow,
        })
        .onConflictDoNothing();
      const [existing] = await ctx.tx
        .select()
        .from(workspaceGrantState)
        .where(
          and(
            eq(workspaceGrantState.organizationId, ctx.organizationId),
            eq(workspaceGrantState.grantId, input.grantId),
          ),
        )
        .for("update");
      const [updated] = await ctx.tx
        .update(workspaceGrantState)
        .set({
          pausedAt: dbNow,
          pauseReason: input.reason ?? null,
          autoPausedByBreaker: false,
          revocationGeneration: (existing?.revocationGeneration ?? 1) + 1,
          updatedAt: dbNow,
        })
        .where(
          and(
            eq(workspaceGrantState.organizationId, ctx.organizationId),
            eq(workspaceGrantState.grantId, input.grantId),
          ),
        )
        .returning();
      return formatGrantState(updated!);
    },
  });

  actions.register("workspace", {
    name: "workspace.approval.grant.resume",
    description:
      "Owners only: resume a paused or circuit-breaker-paused Trust Grant without resetting revocation generation.",
    permission: APPROVAL_MANAGE,
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    personalAiCallable: false,
    automationCallable: false,
    governanceExcluded: true,
    input: ResumeTrustGrantInput,
    output: TrustGrantStateView,
    authorize: liveOwner,
    handler: async (input, ctx) => {
      await lockRuntimeStateForPolicyMutation(ctx.tx, ctx.organizationId);
      const dbNow = await resolveDbNow(ctx.tx);
      const { content: currentPolicy } = await loadApprovalPolicyStrict(
        ctx.tx,
        ctx.organizationId,
      );
      const targetGrant = currentPolicy.trustGrants.find(
        (g) => g.id === input.grantId,
      );
      if (!targetGrant || !targetGrant.enabled) {
        throw new ActionError(
          "CONFLICT",
          `Trust grant "${input.grantId}" is missing or disabled and cannot be resumed`,
        );
      }
      await ctx.tx
        .insert(workspaceGrantState)
        .values({
          organizationId: ctx.organizationId,
          grantId: input.grantId,
          revocationGeneration: 1,
          lastCheckedInAt: dbNow,
          updatedAt: dbNow,
        })
        .onConflictDoNothing();
      const isOngoing = targetGrant.duration === "ongoing";
      const [existing] = await ctx.tx
        .select()
        .from(workspaceGrantState)
        .where(
          and(
            eq(workspaceGrantState.organizationId, ctx.organizationId),
            eq(workspaceGrantState.grantId, input.grantId),
          ),
        )
        .for("update");
      const nextCheckInDueAt = isOngoing
        ? new Date(dbNow.getTime() + ONGOING_CHECKIN_INTERVAL_MS)
        : (existing?.nextCheckInDueAt ?? null);
      const [updated] = await ctx.tx
        .update(workspaceGrantState)
        .set({
          pausedAt: null,
          pauseReason: null,
          autoPausedByBreaker: false,
          revokedAt: null,
          dormantExpiredAt: null,
          degradedToVetoAt: null,
          degradedReason: null,
          revocationGeneration: (existing?.revocationGeneration ?? 1) + 1,
          lastCheckedInAt: dbNow,
          ...(isOngoing
            ? {
                nextCheckInDueAt,
                lastExecutedAt:
                  existing?.dormantExpiredAt || existing?.pausedAt
                    ? dbNow
                    : (existing?.lastExecutedAt ?? dbNow),
              }
            : {}),
          updatedAt: dbNow,
        })
        .where(
          and(
            eq(workspaceGrantState.organizationId, ctx.organizationId),
            eq(workspaceGrantState.grantId, input.grantId),
          ),
        )
        .returning();
      return formatGrantState(updated!);
    },
  });

  actions.register("workspace", {
    name: "workspace.approval.grant.checkIn",
    description:
      "Owners only (browser/CLI): acknowledge a 90-day check-in for an active ongoing Trust Grant, restoring auto mode if degraded.",
    permission: APPROVAL_MANAGE,
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    personalAiCallable: false,
    automationCallable: false,
    governanceExcluded: true,
    input: CheckInTrustGrantInput,
    output: TrustGrantStateView,
    authorize: liveOwner,
    handler: async (input, ctx) => {
      await lockRuntimeStateForPolicyMutation(ctx.tx, ctx.organizationId);
      const dbNow = await resolveDbNow(ctx.tx);
      const { content: policy } = await loadApprovalPolicyStrict(
        ctx.tx,
        ctx.organizationId,
      );
      const grant = policy.trustGrants.find((g) => g.id === input.grantId);
      if (!grant || !grant.enabled) {
        throw new ActionError("NOT_FOUND", `Trust grant "${input.grantId}" not found or disabled`);
      }
      if (grant.duration !== "ongoing") {
        throw new ActionError(
          "CONFLICT",
          `Trust grant "${input.grantId}" is not an ongoing grant`,
        );
      }
      await ctx.tx
        .insert(workspaceGrantState)
        .values({
          organizationId: ctx.organizationId,
          grantId: input.grantId,
          revocationGeneration: 1,
          updatedAt: dbNow,
        })
        .onConflictDoNothing();
      const [existing] = await ctx.tx
        .select()
        .from(workspaceGrantState)
        .where(
          and(
            eq(workspaceGrantState.organizationId, ctx.organizationId),
            eq(workspaceGrantState.grantId, input.grantId),
          ),
        )
        .for("update");
      const rowDbNow = await resolveDbNow(ctx.tx);
      if (
        !existing ||
        existing.pausedAt !== null ||
        existing.revokedAt !== null ||
        existing.dormantExpiredAt !== null ||
        existing.autoPausedByBreaker
      ) {
        throw new ActionError(
          "CONFLICT",
          `Trust grant "${input.grantId}" is paused or dormant; resume it explicitly first`,
        );
      }
      const anchorMs = resolveOngoingDormancyAnchorMs(
        existing.lastExecutedAt,
        existing.lastCheckedInAt,
        grant.promotedAt,
      );
      if (
        !Number.isFinite(anchorMs) ||
        rowDbNow.getTime() - anchorMs > ONGOING_DORMANCY_MS
      ) {
        ctx.onAbort?.(async (abortTx) => {
          await lockRuntimeStateForPolicyMutation(abortTx, ctx.organizationId);
          const abortNow = await resolveDbNow(abortTx);
          const { content: liveAbortPolicy } = await loadApprovalPolicyStrict(
            abortTx,
            ctx.organizationId,
          );
          const liveAbortGrant = liveAbortPolicy.trustGrants.find(
            (g) => g.id === input.grantId,
          );
          if (
            !liveAbortGrant ||
            !liveAbortGrant.enabled ||
            liveAbortGrant.duration !== "ongoing"
          ) {
            return;
          }
          const [locked] = await abortTx
            .select()
            .from(workspaceGrantState)
            .where(
              and(
                eq(workspaceGrantState.organizationId, ctx.organizationId),
                eq(workspaceGrantState.grantId, input.grantId),
              ),
            )
            .for("update");
          if (
            locked &&
            locked.pausedAt === null &&
            locked.dormantExpiredAt === null
          ) {
            const abortAnchorMs = resolveOngoingDormancyAnchorMs(
              locked.lastExecutedAt,
              locked.lastCheckedInAt,
              liveAbortGrant.promotedAt,
            );
            if (
              !Number.isFinite(abortAnchorMs) ||
              abortNow.getTime() - abortAnchorMs > ONGOING_DORMANCY_MS
            ) {
              await abortTx
                .update(workspaceGrantState)
                .set({
                  dormantExpiredAt: abortNow,
                  pausedAt: abortNow,
                  pauseReason: "dormant_30d",
                  revocationGeneration: locked.revocationGeneration + 1,
                  updatedAt: abortNow,
                })
                .where(
                  and(
                    eq(workspaceGrantState.organizationId, ctx.organizationId),
                    eq(workspaceGrantState.grantId, input.grantId),
                  ),
                );
            }
          }
        });
        await ctx.tx
          .update(workspaceGrantState)
          .set({
            dormantExpiredAt: rowDbNow,
            pausedAt: rowDbNow,
            pauseReason: "dormant_30d",
            revocationGeneration: existing.revocationGeneration + 1,
            updatedAt: rowDbNow,
          })
          .where(
            and(
              eq(workspaceGrantState.organizationId, ctx.organizationId),
              eq(workspaceGrantState.grantId, input.grantId),
            ),
          );
        throw new ActionError(
          "CONFLICT",
          `Trust grant "${input.grantId}" expired from 30-day inactivity; resume explicitly first`,
        );
      }
      const nextCheckInDueAt = new Date(
        rowDbNow.getTime() + ONGOING_CHECKIN_INTERVAL_MS,
      );
      const [updated] = await ctx.tx
        .update(workspaceGrantState)
        .set({
          lastCheckedInAt: rowDbNow,
          nextCheckInDueAt,
          degradedToVetoAt: null,
          degradedReason: null,
          updatedAt: rowDbNow,
        })
        .where(
          and(
            eq(workspaceGrantState.organizationId, ctx.organizationId),
            eq(workspaceGrantState.grantId, input.grantId),
          ),
        )
        .returning();
      return formatGrantState(updated!);
    },
  });

  actions.register("workspace", {
    name: "workspace.approval.grant.promote",
    description:
      "Owners only (browser/CLI): promote an existing proven 30d/90d Trust Grant on a circuit-breaker action to ongoing duration.",
    permission: "configuration:publish",
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    personalAiCallable: false,
    automationCallable: false,
    governanceExcluded: true,
    input: PromoteTrustGrantInput,
    output: ConfigurationRevision,
    authorize: liveOwner,
    handler: async (input, ctx) => {
      await lockRuntimeStateForPolicyMutation(ctx.tx, ctx.organizationId);
      const dbNow = await resolveDbNow(ctx.tx);
      const current = await currentConfiguration(
        ctx.tx,
        ctx.organizationId,
        APPROVAL_POLICY_KEY,
      );
      const currentRevision = current?.revision ?? null;
      if (
        input.expectedRevision !== undefined &&
        currentRevision !== input.expectedRevision
      ) {
        throw new ActionError(
          "CONFLICT",
          `Approval policy changed (expected revision ${String(input.expectedRevision)}, found ${String(currentRevision)})`,
        );
      }
      const { content: prevPolicy } = await loadApprovalPolicyStrict(
        ctx.tx,
        ctx.organizationId,
      );
      const target = prevPolicy.trustGrants.find((g) => g.id === input.grantId);
      if (!target) {
        throw new ActionError("NOT_FOUND", `Trust grant "${input.grantId}" not found`);
      }
      if (!target.enabled) {
        throw new ActionError("CONFLICT", `Trust grant "${input.grantId}" is disabled`);
      }
      if (target.duration === "ongoing") {
        throw new ActionError("CONFLICT", `Trust grant "${input.grantId}" is already ongoing`);
      }
      if (
        target.expiresAt !== null &&
        Date.parse(target.expiresAt) <= dbNow.getTime()
      ) {
        throw new ActionError(
          "CONFLICT",
          `Trust grant "${input.grantId}" has already expired`,
        );
      }
      const targetAction = actions.get(target.action);
      if (!targetAction.hasCircuitBreaker) {
        throw new ActionError(
          "CONFLICT",
          `Action "${target.action}" does not declare circuit-breaker protection required for ongoing grants`,
        );
      }
      const [grantState] = await ctx.tx
        .select()
        .from(workspaceGrantState)
        .where(
          and(
            eq(workspaceGrantState.organizationId, ctx.organizationId),
            eq(workspaceGrantState.grantId, target.id),
          ),
        )
        .for("update");
      if (
        grantState &&
        (grantState.pausedAt !== null ||
          grantState.revokedAt !== null ||
          grantState.dormantExpiredAt !== null ||
          grantState.autoPausedByBreaker)
      ) {
        throw new ActionError(
          "CONFLICT",
          `Trust grant "${input.grantId}" is paused or revoked and cannot be promoted`,
        );
      }
      const targetContentHash = computeGrantContentHash(target);
      const [consumedRes] = await ctx.tx
        .select({ reservationId: workspaceGrantReservations.reservationId })
        .from(workspaceGrantReservations)
        .where(
          and(
            eq(workspaceGrantReservations.organizationId, ctx.organizationId),
            eq(workspaceGrantReservations.grantId, target.id),
            eq(workspaceGrantReservations.grantContentHash, targetContentHash),
            eq(workspaceGrantReservations.status, "consumed"),
          ),
        )
        .limit(1);
      if (!consumedRes) {
        throw new ActionError(
          "CONFLICT",
          `Trust grant "${input.grantId}" must have at least one executed action before promotion to ongoing`,
        );
      }

      const nextPolicy: ApprovalPolicyConfigurationV2 = {
        ...prevPolicy,
        trustGrants: prevPolicy.trustGrants.map((g) =>
          g.id === target.id
            ? {
                ...g,
                duration: "ongoing" as const,
                expiresAt: null,
                promotedFromDuration: target.duration as "30d" | "90d",
                promotedAt: dbNow.toISOString(),
                createdByUserId: ctx.actor.id,
              }
            : g,
        ),
      };
      const rev = await publishConfiguration(
        ctx,
        bus,
        APPROVAL_POLICY_KEY,
        2,
        nextPolicy,
        currentRevision,
      );
      await syncGrantStateForPolicyChange(
        ctx.tx,
        ctx.organizationId,
        prevPolicy,
        nextPolicy,
        dbNow,
        { mode: "publish" },
      );
      return rev;
    },
  });

  actions.register("workspace", {
    name: "workspace.approval.replay",
    description:
      "Owners and editors granted approval access: summarize approval outcomes and grant auto-executions over a lookback window.",
    permission: APPROVAL_READ,
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    personalAiCallable: false,
    automationCallable: false,
    governanceExcluded: true,
    input: ApprovalConsequenceReplayInput,
    output: ApprovalConsequenceReplayResult,
    authorize: liveApprover,
    handler: async (input, ctx) => {
      const dbNow = await resolveDbNow(ctx.tx);
      const fromAt = new Date(
        dbNow.getTime() - input.lookbackDays * 86_400_000,
      );

      const approvalGroups = await ctx.tx
        .select({
          action: workspaceApprovals.action,
          total: sql<number>`count(*)::int`,
          vetoAutoExecuted: sql<number>`count(*) filter (where ${workspaceApprovals.status} = 'approved' and ${workspaceApprovals.resolvedBy} = 'system:veto-elapsed')::int`,
          manualApproved: sql<number>`count(*) filter (where ${workspaceApprovals.status} = 'approved' and coalesce(${workspaceApprovals.resolvedBy}, '') <> 'system:veto-elapsed')::int`,
          vetoed: sql<number>`count(*) filter (where ${workspaceApprovals.status} = 'vetoed')::int`,
          rejected: sql<number>`count(*) filter (where ${workspaceApprovals.status} = 'rejected')::int`,
          expired: sql<number>`count(*) filter (where ${workspaceApprovals.status} = 'expired')::int`,
          pending: sql<number>`count(*) filter (where ${workspaceApprovals.status} = 'pending')::int`,
          pendingVeto: sql<number>`count(*) filter (where ${workspaceApprovals.status} = 'pending_veto')::int`,
          redrafted: sql<number>`count(*) filter (where ${workspaceApprovals.redraftAttempt} > 0 or (${workspaceApprovals.status} = 'rejected' and ${workspaceApprovals.redraftFeedback} is not null))::int`,
          escalated: sql<number>`count(*) filter (where ${workspaceApprovals.deliveryEscalationRequired} = true or ${workspaceApprovals.vetoAttempts} >= 3)::int`,
        })
        .from(workspaceApprovals)
        .where(
          and(
            eq(workspaceApprovals.organizationId, ctx.organizationId),
            gte(workspaceApprovals.requestedAt, fromAt),
            input.action
              ? eq(workspaceApprovals.action, input.action)
              : undefined,
            input.grantId
              ? sql`${workspaceApprovals.policyDecision}->>'matchedGrantId' = ${input.grantId}`
              : undefined,
          ),
        )
        .groupBy(workspaceApprovals.action);

      const autoAuthGroups = await ctx.tx
        .select({
          action: workspaceExecutionAuthorizations.action,
          autoExecuted: sql<number>`count(*)::int`,
        })
        .from(workspaceExecutionAuthorizations)
        .where(
          and(
            eq(workspaceExecutionAuthorizations.organizationId, ctx.organizationId),
            eq(workspaceExecutionAuthorizations.basis, "policy_grant"),
            gte(workspaceExecutionAuthorizations.createdAt, fromAt),
            input.action
              ? eq(workspaceExecutionAuthorizations.action, input.action)
              : undefined,
            input.grantId
              ? eq(workspaceExecutionAuthorizations.grantId, input.grantId)
              : undefined,
          ),
        )
        .groupBy(workspaceExecutionAuthorizations.action);

      const counts = {
        autoExecuted: 0,
        vetoAutoExecuted: 0,
        vetoed: 0,
        manualApproved: 0,
        rejected: 0,
        expired: 0,
        redrafted: 0,
        escalated: 0,
        pending: 0,
        pendingVeto: 0,
      };
      const byActionMap = new Map<
        string,
        {
          action: string;
          total: number;
          autoExecuted: number;
          vetoAutoExecuted: number;
          vetoed: number;
          manualApproved: number;
          rejected: number;
          expired: number;
          redrafted: number;
          escalated: number;
        }
      >();
      const ensureAction = (actionName: string) => {
        let entry = byActionMap.get(actionName);
        if (!entry) {
          entry = {
            action: actionName,
            total: 0,
            autoExecuted: 0,
            vetoAutoExecuted: 0,
            vetoed: 0,
            manualApproved: 0,
            rejected: 0,
            expired: 0,
            redrafted: 0,
            escalated: 0,
          };
          byActionMap.set(actionName, entry);
        }
        return entry;
      };

      let totalEvaluated = 0;
      for (const grp of autoAuthGroups) {
        const autoCount = Number(grp.autoExecuted);
        totalEvaluated += autoCount;
        counts.autoExecuted += autoCount;
        const entry = ensureAction(grp.action);
        entry.total += autoCount;
        entry.autoExecuted += autoCount;
      }

      for (const grp of approvalGroups) {
        const total = Number(grp.total);
        const vetoAutoExecuted = Number(grp.vetoAutoExecuted);
        const manualApproved = Number(grp.manualApproved);
        const vetoed = Number(grp.vetoed);
        const rejected = Number(grp.rejected);
        const expired = Number(grp.expired);
        const pending = Number(grp.pending);
        const pendingVeto = Number(grp.pendingVeto);
        const redrafted = Number(grp.redrafted);
        const escalated = Number(grp.escalated);
        totalEvaluated += total;
        counts.vetoAutoExecuted += vetoAutoExecuted;
        counts.manualApproved += manualApproved;
        counts.vetoed += vetoed;
        counts.rejected += rejected;
        counts.expired += expired;
        counts.pending += pending;
        counts.pendingVeto += pendingVeto;
        counts.redrafted += redrafted;
        counts.escalated += escalated;

        const entry = ensureAction(grp.action);
        entry.total += total;
        entry.vetoAutoExecuted += vetoAutoExecuted;
        entry.manualApproved += manualApproved;
        entry.vetoed += vetoed;
        entry.rejected += rejected;
        entry.expired += expired;
        entry.redrafted += redrafted;
        entry.escalated += escalated;
      }

      const byAction = [...byActionMap.values()].sort(
        (a, b) => b.total - a.total || a.action.localeCompare(b.action),
      );
      return {
        lookbackDays: input.lookbackDays,
        fromAt: fromAt.toISOString(),
        toAt: dbNow.toISOString(),
        totalEvaluated,
        counts,
        byAction,
      };
    },
  });

  actions.register("workspace", {
    name: "workspace.approval.digest",
    description:
      "Owners and editors granted approval access: summarize trust grant health, check-ins, dormancy, and approvals over a window.",
    permission: APPROVAL_READ,
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    personalAiCallable: false,
    automationCallable: false,
    governanceExcluded: true,
    input: ApprovalTrustDigestInput,
    output: ApprovalTrustDigestResult,
    authorize: liveApprover,
    handler: async (input, ctx) => {
      const dbNow = await resolveDbNow(ctx.tx);
      const fromAt = new Date(
        dbNow.getTime() - input.lookbackDays * 86_400_000,
      );

      const approvalGroups = await ctx.tx
        .select({
          action: workspaceApprovals.action,
          vetoAutoExecuted: sql<number>`count(*) filter (where ${workspaceApprovals.status} = 'approved' and ${workspaceApprovals.resolvedBy} = 'system:veto-elapsed')::int`,
          manualApproved: sql<number>`count(*) filter (where ${workspaceApprovals.status} = 'approved' and coalesce(${workspaceApprovals.resolvedBy}, '') <> 'system:veto-elapsed')::int`,
          vetoed: sql<number>`count(*) filter (where ${workspaceApprovals.status} = 'vetoed')::int`,
          rejected: sql<number>`count(*) filter (where ${workspaceApprovals.status} = 'rejected')::int`,
          redrafted: sql<number>`count(*) filter (where ${workspaceApprovals.redraftAttempt} > 0 or (${workspaceApprovals.status} = 'rejected' and ${workspaceApprovals.redraftFeedback} is not null))::int`,
        })
        .from(workspaceApprovals)
        .where(
          and(
            eq(workspaceApprovals.organizationId, ctx.organizationId),
            gte(workspaceApprovals.requestedAt, fromAt),
          ),
        )
        .groupBy(workspaceApprovals.action);
      const autoAuthGroups = await ctx.tx
        .select({
          action: workspaceExecutionAuthorizations.action,
          autoExecuted: sql<number>`count(*)::int`,
        })
        .from(workspaceExecutionAuthorizations)
        .where(
          and(
            eq(workspaceExecutionAuthorizations.organizationId, ctx.organizationId),
            eq(workspaceExecutionAuthorizations.basis, "policy_grant"),
            gte(workspaceExecutionAuthorizations.createdAt, fromAt),
          ),
        )
        .groupBy(workspaceExecutionAuthorizations.action);
      const [grantAgg] = await ctx.tx
        .select({
          degradedOngoing: sql<number>`count(*) filter (where ${workspaceGrantState.degradedToVetoAt} is not null)::int`,
          dormantExpired: sql<number>`count(*) filter (where ${workspaceGrantState.dormantExpiredAt} is not null)::int`,
          pausedByBreaker: sql<number>`count(*) filter (where ${workspaceGrantState.autoPausedByBreaker} = true)::int`,
        })
        .from(workspaceGrantState)
        .where(eq(workspaceGrantState.organizationId, ctx.organizationId));

      let autoExecuted = 0;
      let vetoAutoExecuted = 0;
      let vetoed = 0;
      let manualApproved = 0;
      let rejected = 0;
      let redrafted = 0;
      const grantedActionCounts = new Map<string, number>();

      for (const grp of autoAuthGroups) {
        const count = Number(grp.autoExecuted);
        autoExecuted += count;
        if (count > 0) {
          grantedActionCounts.set(
            grp.action,
            (grantedActionCounts.get(grp.action) ?? 0) + count,
          );
        }
      }
      for (const grp of approvalGroups) {
        const vetoCount = Number(grp.vetoAutoExecuted);
        vetoAutoExecuted += vetoCount;
        manualApproved += Number(grp.manualApproved);
        vetoed += Number(grp.vetoed);
        rejected += Number(grp.rejected);
        redrafted += Number(grp.redrafted);
        if (vetoCount > 0) {
          grantedActionCounts.set(
            grp.action,
            (grantedActionCounts.get(grp.action) ?? 0) + vetoCount,
          );
        }
      }

      const degradedOngoing = Number(grantAgg?.degradedOngoing ?? 0);
      const dormantExpired = Number(grantAgg?.dormantExpired ?? 0);
      const pausedByBreaker = Number(grantAgg?.pausedByBreaker ?? 0);

      const topGrantedActions = [...grantedActionCounts.entries()]
        .map(([action, count]) => ({ action, count }))
        .sort((a, b) => b.count - a.count || a.action.localeCompare(b.action))
        .slice(0, 5);

      return {
        lookbackDays: input.lookbackDays,
        fromAt: fromAt.toISOString(),
        toAt: dbNow.toISOString(),
        autoExecuted,
        vetoAutoExecuted,
        vetoed,
        manualApproved,
        rejected,
        redrafted,
        degradedOngoing,
        dormantExpired,
        pausedByBreaker,
        topGrantedActions,
      };
    },
  });

  actions.register("workspace", {
    name: "workspace.approval.suggestions",
    description:
      "Owners and editors granted approval access: suggest scoped veto-window Trust Grants for repeated manually approved actions.",
    permission: APPROVAL_READ,
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    personalAiCallable: false,
    automationCallable: false,
    governanceExcluded: true,
    input: ApprovalGrantSuggestionsInput,
    output: ApprovalGrantSuggestionsResult,
    authorize: liveApprover,
    handler: async (input, ctx) => {
      const dbNow = await resolveDbNow(ctx.tx);
      const fromAt = new Date(
        dbNow.getTime() - input.lookbackDays * 86_400_000,
      );
      const { content: policy } = await loadApprovalPolicyStrict(
        ctx.tx,
        ctx.organizationId,
      );

      const rows = await ctx.tx
        .select()
        .from(workspaceApprovals)
        .where(
          and(
            eq(workspaceApprovals.organizationId, ctx.organizationId),
            eq(workspaceApprovals.status, "approved"),
            isNotNull(workspaceApprovals.resolvedAt),
            gte(workspaceApprovals.resolvedAt, fromAt),
            ne(workspaceApprovals.resolvedBy, "system:veto-elapsed"),
          ),
        )
        .orderBy(desc(workspaceApprovals.resolvedAt))
        .limit(2000);

      const legacyTokenIds = [
        ...new Set(
          rows
            .filter(
              (r) =>
                r.requesterId === "" && r.agentId.startsWith("personal-ai:"),
            )
            .map((r) => r.agentId.slice("personal-ai:".length))
            .filter((id) => id.length > 0),
        ),
      ];
      const legacyTokenUserById = new Map<string, string>();
      if (legacyTokenIds.length > 0) {
        const tokRows = await ctx.tx
          .select({ id: personalMcpTokens.id, userId: personalMcpTokens.userId })
          .from(personalMcpTokens)
          .where(
            and(
              eq(personalMcpTokens.organizationId, ctx.organizationId),
              inArray(personalMcpTokens.id, legacyTokenIds),
            ),
          );
        for (const t of tokRows) {
          legacyTokenUserById.set(t.id, t.userId);
        }
      }

      const catalogMap = new Map(actions.catalog().map((a) => [a.name, a]));
      interface SuggestionBucket {
        suggestionKey: string;
        action: string;
        requesterKind: RequesterKind;
        actor: TrustGrantActor;
        pinnedScope: TrustGrantPinnedScope;
        approvedCount: number;
        lastApprovedAt: Date;
        maxRecipients: number;
      }
      const buckets = new Map<string, SuggestionBucket>();

      for (const row of rows) {
        const meta = catalogMap.get(row.action);
        if (!meta || !meta.allowPolicyGrant || meta.governanceExcluded) {
          continue;
        }
        let resolved: { kind: RequesterKind; requesterId: string };
        if (row.requesterId !== "") {
          resolved = { kind: row.requesterKind, requesterId: row.requesterId };
        } else if (row.agentId.startsWith("personal-ai:")) {
          const tokId = row.agentId.slice("personal-ai:".length);
          const tokUserId = tokId ? legacyTokenUserById.get(tokId) : undefined;
          resolved = tokUserId
            ? { kind: "personal_ai", requesterId: tokUserId }
            : { kind: "agent", requesterId: row.agentId };
        } else {
          const kind = effectiveRequesterKind(row);
          resolved = { kind, requesterId: effectiveRequesterId(row, kind) };
        }
        if (resolved.kind === "user") continue;

        let actor: TrustGrantActor | null = null;
        if (resolved.kind === "personal_ai") {
          const tokenId =
            row.originKind === "personal_token"
              ? (row.originRefId ??
                (row.agentId.startsWith("personal-ai:")
                  ? row.agentId.slice("personal-ai:".length)
                  : null))
              : row.agentId.startsWith("personal-ai:")
                ? row.agentId.slice("personal-ai:".length)
                : null;
          if (!tokenId) continue;
          actor = { kind: "personal_ai", tokenId };
        } else if (resolved.kind === "automation") {
          const schedId = row.policyDecision?.requesterScheduleId ?? null;
          const schedHash =
            row.policyDecision?.requesterScheduleDefinitionHash ?? null;
          if (schedId && schedHash && z.uuid().safeParse(schedId).success) {
            actor = {
              kind: "schedule",
              scheduleId: schedId,
              scheduleDefinitionHash: schedHash,
            };
          } else {
            const ruleId =
              row.originKind === "automation_rule"
                ? (row.originRefId ?? resolved.requesterId)
                : row.agentId.startsWith("automation:")
                  ? row.agentId.slice("automation:".length)
                  : resolved.requesterId;
            const defHash =
              row.policyDecision?.requesterAutomationDefinitionHash ?? null;
            if (!ruleId || !defHash) continue;
            actor = {
              kind: "automation_rule",
              ruleId,
              definitionHash: defHash,
            };
          }
        } else {
          const schedId = row.policyDecision?.requesterScheduleId ?? null;
          const schedHash =
            row.policyDecision?.requesterScheduleDefinitionHash ?? null;
          actor = {
            kind: "agent",
            agentId: row.agentId,
            ...(schedId && schedHash && z.uuid().safeParse(schedId).success
              ? {
                  scheduleId: schedId,
                  scheduleDefinitionHash: schedHash,
                }
              : {}),
          };
        }

        const facts = row.policyDecision?.factsSnapshot ?? {};
        const audienceDefinitionHash =
          typeof facts["audienceDefinitionHash"] === "string" &&
          facts["audienceDefinitionHash"].length >= 16
            ? facts["audienceDefinitionHash"]
            : undefined;
        const senderId =
          typeof facts["senderId"] === "string" && facts["senderId"].length > 0
            ? facts["senderId"]
            : undefined;
        const pinnedScope: TrustGrantPinnedScope = {
          ...(audienceDefinitionHash ? { audienceDefinitionHash } : {}),
          ...(senderId ? { senderIds: [senderId] } : {}),
          ...(audienceDefinitionHash
            ? { allowedRecipientScope: "pinned_audience" as const }
            : {}),
        };

        const alreadyCovered = policy.trustGrants.some((g) => {
          if (!g.enabled || g.action !== row.action) return false;
          if (g.actor.kind !== actor!.kind) return false;
          if (g.actor.kind === "agent" && actor!.kind === "agent") {
            if (g.actor.agentId !== actor!.agentId) return false;
          } else if (
            g.actor.kind === "personal_ai" &&
            actor!.kind === "personal_ai"
          ) {
            if (g.actor.tokenId !== actor!.tokenId) return false;
          } else if (
            g.actor.kind === "automation_rule" &&
            actor!.kind === "automation_rule"
          ) {
            if (g.actor.ruleId !== actor!.ruleId) return false;
          } else if (
            g.actor.kind === "schedule" &&
            actor!.kind === "schedule"
          ) {
            if (g.actor.scheduleId !== actor!.scheduleId) return false;
          }
          if (
            g.pinnedScope.audienceDefinitionHash &&
            g.pinnedScope.audienceDefinitionHash !== audienceDefinitionHash
          ) {
            return false;
          }
          return true;
        });
        if (alreadyCovered) continue;

        const bucketKey = canonical({
          action: row.action,
          actor,
          pinnedScope,
        });
        const recipientCount =
          typeof facts["recipientCount"] === "number" &&
          Number.isFinite(facts["recipientCount"])
            ? Math.max(0, Math.trunc(facts["recipientCount"]))
            : 0;
        const approvedAt = row.resolvedAt ?? row.requestedAt;
        const existingBucket = buckets.get(bucketKey);
        if (existingBucket) {
          existingBucket.approvedCount += 1;
          if (approvedAt.getTime() > existingBucket.lastApprovedAt.getTime()) {
            existingBucket.lastApprovedAt = approvedAt;
          }
          if (recipientCount > existingBucket.maxRecipients) {
            existingBucket.maxRecipients = recipientCount;
          }
        } else {
          buckets.set(bucketKey, {
            suggestionKey: createHash("sha256")
              .update(bucketKey)
              .digest("hex")
              .slice(0, 16),
            action: row.action,
            requesterKind: resolved.kind,
            actor,
            pinnedScope,
            approvedCount: 1,
            lastApprovedAt: approvedAt,
            maxRecipients: recipientCount,
          });
        }
      }

      const suggestions = [...buckets.values()]
        .filter((b) => b.approvedCount >= input.minApprovals)
        .sort(
          (a, b) =>
            b.approvedCount - a.approvedCount ||
            b.lastApprovedAt.getTime() - a.lastApprovedAt.getTime(),
        )
        .map((b) =>
          SuggestedTrustGrant.parse({
            suggestionKey: b.suggestionKey,
            action: b.action,
            requesterKind: b.requesterKind,
            actor: b.actor,
            pinnedScope: b.pinnedScope,
            approvedCount: b.approvedCount,
            lastApprovedAt: b.lastApprovedAt.toISOString(),
            suggestedMode: "veto_window",
            suggestedVetoWindowMinutes: 60,
            suggestedDuration: "30d",
            suggestedBudget: {
              maxExecutionsPerWindow: Math.max(5, b.approvedCount * 2),
              windowHours: 24,
              ...(b.maxRecipients > 0
                ? { maxRecipientsPerExecution: b.maxRecipients }
                : {}),
            },
          }),
        );

      return { suggestions };
    },
  });

  actions.register("workspace", {
    name: "workspace.approval.grant.states",
    description:
      "Owners and editors granted approval access: read live operational Trust Grant states.",
    permission: APPROVAL_READ,
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    personalAiCallable: false,
    automationCallable: false,
    governanceExcluded: true,
    input: z.strictObject({}),
    output: ListTrustGrantStatesResult,
    authorize: liveApprover,
    handler: async (_input, ctx) => {
      const rows = await ctx.tx
        .select()
        .from(workspaceGrantState)
        .where(eq(workspaceGrantState.organizationId, ctx.organizationId))
        .orderBy(asc(workspaceGrantState.grantId));
      return { states: rows.map(formatGrantState) };
    },
  });

  actions.register("workspace", {
    name: "workspace.approval.personalTokens.list",
    description:
      "Owners only: list Personal AI Connection token metadata without credentials.",
    permission: APPROVAL_READ,
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    personalAiCallable: false,
    automationCallable: false,
    governanceExcluded: true,
    input: z.strictObject({}),
    output: ListPersonalAiTokensResult,
    authorize: liveOwner,
    handler: async (_input, ctx) => {
      const dbNow = await resolveDbNow(ctx.tx);
      const rows = await ctx.tx
        .select({
          id: personalMcpTokens.id,
          name: personalMcpTokens.name,
          userId: personalMcpTokens.userId,
          expiresAt: personalMcpTokens.expiresAt,
          revokedAt: personalMcpTokens.revokedAt,
          lastUsedAt: personalMcpTokens.lastUsedAt,
        })
        .from(personalMcpTokens)
        .where(eq(personalMcpTokens.organizationId, ctx.organizationId))
        .orderBy(asc(personalMcpTokens.createdAt), asc(personalMcpTokens.id));
      return {
        tokens: rows.map((row) => ({
          id: row.id,
          label: row.name,
          userId: row.userId,
          active:
            row.revokedAt === null &&
            (row.expiresAt === null ||
              row.expiresAt.getTime() > dbNow.getTime()),
          expiresAt: row.expiresAt?.toISOString() ?? null,
          revokedAt: row.revokedAt?.toISOString() ?? null,
          lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
        })),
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

      let redraftAttempt = 0;
      let redraftedFromApprovalId: string | null = null;
      if (ctx.actor.kind === "agent" && ctx.actor.runId) {
        const redraftLineage = await ports
          ?.get(AgentRunTriggererPort)
          ?.lookupRedraftLineage?.(ctx.tx, {
            organizationId: ctx.organizationId,
            runId: ctx.actor.runId,
          });
        if (redraftLineage) {
          if (redraftLineage.redraftAttempt > 2) {
            throw new ActionError(
              "CONFLICT",
              "Maximum of 2 redraft attempts reached for this request",
            );
          }
          redraftAttempt = redraftLineage.redraftAttempt;
          redraftedFromApprovalId = redraftLineage.redraftedFromApprovalId;
        }
      }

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
        redraftAttempt,
        redraftedFromApprovalId,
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
