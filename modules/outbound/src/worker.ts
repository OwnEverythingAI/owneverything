import { randomUUID } from "node:crypto";
import { and, asc, eq, isNotNull, isNull, lt, lte, or, sql } from "drizzle-orm";
import {
  ExecutionAuthorizationPort,
  OutboundEmail,
} from "@owneverything/contracts";
import {
  InMemoryEventBus,
  PreClaimDispatchError,
  dispatchOutboundEmail,
  emailDispatches,
  emailSenders,
  hasEmailOutboundPort,
  isSendBarrierActive,
  lockEmailConnectionForSend,
  isSendBarrierBlocked,
  readEmailConnectionApiKey,
  reconcileExpiredEmailDispatches,
  workspaceApps,
  type ActionRuntime,
  type Db,
  type DbExecutor,
  type DnsResolver,
  type EventBus,
  type PortRegistry,
} from "@owneverything/core";
import { openMailboxApiKey, resolveOutboundEncryptionKey } from "./credentials.ts";
import {
  OUTBOUND_CB_MAX_BOUNCE_RATE,
  OUTBOUND_CB_MAX_COMPLAINT_RATE,
  advanceToSendWindow,
  computeNextMailboxEligibleAt,
  computeNextSendAt,
  evaluateRampProgression,
  isMailboxPacingReady,
  isWithinSendWindow,
  renderEmailTemplate,
  utcDayKey,
} from "./pacing.ts";
import {
  outboundDeliveries,
  outboundDomainHealth,
  outboundDomainQuotas,
  outboundEnrollments,
  outboundMailboxes,
  outboundSequences,
  outboundSequenceSteps,
} from "./schema.ts";

export const OUTBOUND_ENROLLMENT_LEASE_MS = 150_000;

export interface OutboundAppConfig {
  readonly allowTemplateApprovedSequences: boolean;
  readonly defaultSendWindowTz: string;
  readonly defaultDomainDailyCap: number;
  readonly dailyBounceLimitRate: number;
  readonly dailyComplaintLimitRate: number;
}

export interface OutboundWorkerOptions {
  readonly encryptionKey?: string;
  readonly dnsResolver?: DnsResolver;
  readonly now?: () => Date;
  readonly rng?: () => number;
  readonly signal?: AbortSignal;
  readonly workerId?: string;
}

function parsePositiveInt(
  raw: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  if (!/^[1-9]\d*$/.test(trimmed)) return fallback;
  const n = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function parseRate(raw: unknown, fallback: number): number {
  if (typeof raw !== "string") return fallback;
  const n = Number.parseFloat(raw.trim());
  if (!Number.isFinite(n) || n <= 0 || n >= 1) return fallback;
  return n;
}

export async function readOutboundAppConfig(
  db: DbExecutor,
  organizationId: string,
): Promise<OutboundAppConfig> {
  const [row] = await db
    .select({ configJson: workspaceApps.configJson })
    .from(workspaceApps)
    .where(
      and(
        eq(workspaceApps.organizationId, organizationId),
        eq(workspaceApps.appId, "outbound"),
      ),
    )
    .limit(1);
  const cfg = (row?.configJson ?? {}) as Record<string, unknown>;
  return {
    allowTemplateApprovedSequences:
      cfg["allowTemplateApprovedSequences"] === true,
    defaultSendWindowTz:
      typeof cfg["defaultSendWindowTz"] === "string" &&
      cfg["defaultSendWindowTz"].trim().length > 0
        ? cfg["defaultSendWindowTz"].trim()
        : "UTC",
    defaultDomainDailyCap: parsePositiveInt(
      cfg["defaultDomainDailyCap"],
      10,
      1,
      50,
    ),
    dailyBounceLimitRate: Math.min(
      OUTBOUND_CB_MAX_BOUNCE_RATE,
      parseRate(cfg["dailyBounceLimitRate"], OUTBOUND_CB_MAX_BOUNCE_RATE),
    ),
    dailyComplaintLimitRate: Math.min(
      OUTBOUND_CB_MAX_COMPLAINT_RATE,
      parseRate(
        cfg["dailyComplaintLimitRate"],
        OUTBOUND_CB_MAX_COMPLAINT_RATE,
      ),
    ),
  };
}

function nextUtcMidnight(now: Date): Date {
  return new Date(
    Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate() + 1,
      0,
      0,
      0,
      0,
    ),
  );
}

async function publishOutboundEvent(
  bus: EventBus,
  tx: DbExecutor,
  organizationId: string,
  type:
    | "outbound.enrollment.changed"
    | "outbound.delivery.changed",
  aggregateId: string,
  payload: Record<string, unknown>,
  now: Date,
): Promise<void> {
  await bus.publish(
    {
      id: randomUUID(),
      type,
      aggregateId,
      organizationId,
      actor: { kind: "service", id: "outbound.worker" },
      occurredAt: now.toISOString(),
      payload,
    },
    { tx },
  );
}

export async function nextOutboundWakeAt(context: {
  readonly db: Db;
  readonly organizationId: string;
  readonly ports: PortRegistry;
  readonly now?: () => Date;
}): Promise<Date | null> {
  if (!hasEmailOutboundPort(context.ports)) {
    return null;
  }
  if (
    (await isSendBarrierBlocked(context.db, context.organizationId)) ||
    (await isSendBarrierActive(context.db, context.organizationId))
  ) {
    return null;
  }

  const [leaseRow] = await context.db
    .select({
      nextLease: sql<string | null>`min(${outboundEnrollments.leaseExpiresAt}) filter (where ${outboundEnrollments.leaseToken} is not null and ${outboundEnrollments.leaseExpiresAt} is not null)`,
    })
    .from(outboundEnrollments)
    .where(eq(outboundEnrollments.organizationId, context.organizationId));

  const [dueRow] = await context.db
    .select({
      nextDue: sql<string | null>`min(GREATEST(${outboundEnrollments.nextSendAt}, COALESCE(${outboundMailboxes.nextEligibleSendAt}, ${outboundEnrollments.nextSendAt}), COALESCE(${outboundMailboxes.lastSentAt} + (${outboundMailboxes.minSpacingSeconds} * interval '1 second'), ${outboundEnrollments.nextSendAt})))`,
    })
    .from(outboundEnrollments)
    .innerJoin(
      outboundSequences,
      and(
        eq(outboundSequences.organizationId, outboundEnrollments.organizationId),
        eq(outboundSequences.id, outboundEnrollments.sequenceId),
      ),
    )
    .innerJoin(
      outboundMailboxes,
      and(
        eq(outboundMailboxes.organizationId, outboundEnrollments.organizationId),
        eq(outboundMailboxes.id, outboundEnrollments.assignedMailboxId),
      ),
    )
    .innerJoin(
      emailSenders,
      and(
        eq(emailSenders.organizationId, outboundMailboxes.organizationId),
        eq(emailSenders.id, outboundMailboxes.emailSenderId),
      ),
    )
    .leftJoin(
      outboundDomainHealth,
      and(
        eq(outboundDomainHealth.organizationId, outboundMailboxes.organizationId),
        eq(
          outboundDomainHealth.domainNormalized,
          outboundMailboxes.domainNormalized,
        ),
      ),
    )
    .where(
      and(
        eq(outboundEnrollments.organizationId, context.organizationId),
        eq(outboundEnrollments.status, "active"),
        isNull(outboundEnrollments.leaseToken),
        isNotNull(outboundEnrollments.nextSendAt),
        eq(outboundSequences.status, "active"),
        eq(outboundMailboxes.enabled, true),
        eq(emailSenders.status, "active"),
        eq(emailSenders.circuitBreakerPaused, false),
        sql`coalesce(${outboundDomainHealth.circuitBreakerPaused}, false) = false`,
        sql`(
          ${outboundSequences.approvalMode} = 'template_approved'
          OR EXISTS (
            SELECT 1
            FROM outbound_deliveries d
            WHERE d.organization_id = ${outboundEnrollments.organizationId}
              AND d.enrollment_id = ${outboundEnrollments.id}
              AND d.step_order = ${outboundEnrollments.currentStepOrder} + 1
              AND d.status = 'approved_queued'
          )
        )`,
      ),
    );

  const candidates = [leaseRow?.nextLease, dueRow?.nextDue]
    .map((v) => (v ? Date.parse(v) : Number.NaN))
    .filter((ms) => !Number.isNaN(ms));
  return candidates.length > 0 ? new Date(Math.min(...candidates)) : null;
}

async function applyAcceptedDeliveryToEnrollmentInTx(
  tx: DbExecutor,
  bus: EventBus,
  organizationId: string,
  enrollment: typeof outboundEnrollments.$inferSelect,
  delivery: typeof outboundDeliveries.$inferSelect,
  sequence: typeof outboundSequences.$inferSelect,
  acceptedAt: Date,
  providerThreadId: string | null,
  internetMessageId: string | null,
  now: Date,
  rng: () => number,
): Promise<void> {
  const [nextStep] = await tx
    .select()
    .from(outboundSequenceSteps)
    .where(
      and(
        eq(outboundSequenceSteps.organizationId, organizationId),
        eq(outboundSequenceSteps.sequenceId, sequence.id),
        eq(outboundSequenceSteps.stepOrder, delivery.stepOrder + 1),
      ),
    )
    .limit(1);

  let nextStatus = enrollment.status;
  let nextSendAt: Date | null = null;
  const isStillActive = enrollment.status === "active";

  if (!nextStep) {
    if (isStillActive) {
      nextStatus = "completed";
    }
  } else if (isStillActive) {
    const scheduledAt = computeNextSendAt({
      baseTime: acceptedAt,
      delayDays: nextStep.delayDays,
      delayHours: nextStep.delayHours,
      minJitterSeconds: sequence.minJitterSeconds,
      maxJitterSeconds: sequence.maxJitterSeconds,
      sendWindowStartHour: sequence.sendWindowStartHour,
      sendWindowEndHour: sequence.sendWindowEndHour,
      sendWindowTz: sequence.sendWindowTz,
      rng,
    });
    nextSendAt = scheduledAt;

    if (sequence.approvalMode === "full_batch") {
      const [nextDelivery] = await tx
        .select({ status: outboundDeliveries.status })
        .from(outboundDeliveries)
        .where(
          and(
            eq(outboundDeliveries.organizationId, organizationId),
            eq(outboundDeliveries.enrollmentId, enrollment.id),
            eq(outboundDeliveries.stepOrder, nextStep.stepOrder),
          ),
        )
        .limit(1);
      if (nextDelivery?.status === "approved_queued") {
        nextStatus = "active";
      } else {
        nextStatus = "pending_approval";
      }
    } else {
      nextStatus = "active";
    }
  }

  const nextVersion = enrollment.version + 1;
  await tx
    .update(outboundEnrollments)
    .set({
      currentStepOrder: Math.max(enrollment.currentStepOrder, delivery.stepOrder),
      status: nextStatus,
      lastSentAt: acceptedAt,
      nextSendAt,
      lastThreadId: providerThreadId ?? enrollment.lastThreadId,
      lastInternetMessageId:
        internetMessageId ?? enrollment.lastInternetMessageId,
      leaseToken: null,
      leaseExpiresAt: null,
      version: nextVersion,
      updatedAt: now,
    })
    .where(
      and(
        eq(outboundEnrollments.organizationId, organizationId),
        eq(outboundEnrollments.id, enrollment.id),
      ),
    );

  await publishOutboundEvent(
    bus,
    tx,
    organizationId,
    "outbound.enrollment.changed",
    enrollment.id,
    {
      id: enrollment.id,
      sequenceId: enrollment.sequenceId,
      status: nextStatus,
      currentStepOrder: Math.max(
        enrollment.currentStepOrder,
        delivery.stepOrder,
      ),
      version: nextVersion,
    },
    now,
  );
}

const BOUNDED_SENDER_BACKOFF_MS = 5 * 60 * 1000;
const TRANSIENT_OR_SENDER_BLOCK_REASONS = new Set([
  "send_barrier",
  "quota_exceeded",
  "domain_daily_quota_exceeded",
  "mailbox_pacing_deferred",
  "adapter_unavailable",
  "circuit_breaker",
  "domain_circuit_breaker",
  "sender_not_active",
  "dns_not_verified",
  "mailbox_disabled",
]);

function computeDeferredSendAt(
  blockReason: string,
  now: Date,
  sequence: {
    sendWindowStartHour: number;
    sendWindowEndHour: number;
    sendWindowTz: string;
  },
  freshMailbox?: {
    nextEligibleSendAt: Date | null;
    minSpacingSeconds: number;
  } | null,
): Date {
  let deferredAt = new Date(
    now.getTime() +
      (blockReason === "send_barrier" || blockReason === "adapter_unavailable"
        ? 60_000
        : BOUNDED_SENDER_BACKOFF_MS),
  );
  if (
    blockReason === "quota_exceeded" ||
    blockReason === "domain_daily_quota_exceeded"
  ) {
    deferredAt = nextUtcMidnight(now);
  } else if (blockReason === "mailbox_pacing_deferred") {
    deferredAt =
      freshMailbox?.nextEligibleSendAt &&
      freshMailbox.nextEligibleSendAt.getTime() > now.getTime()
        ? freshMailbox.nextEligibleSendAt
        : new Date(
            now.getTime() + (freshMailbox?.minSpacingSeconds ?? 180) * 1000,
          );
  }
  return advanceToSendWindow(
    deferredAt,
    sequence.sendWindowStartHour,
    sequence.sendWindowEndHour,
    sequence.sendWindowTz,
  );
}

async function ensureAndLockDomainHealthAndQuotaInTx(
  tx: DbExecutor,
  organizationId: string,
  domainNormalized: string,
  windowDate: string,
  defaultDailyCap: number,
  now: Date,
): Promise<typeof outboundDomainHealth.$inferSelect | undefined> {
  await tx
    .insert(outboundDomainHealth)
    .values({
      organizationId,
      domainNormalized,
      dailyCap: defaultDailyCap,
      rampStage: 1,
      sentCountTotal: 0,
      bouncedCountTotal: 0,
      complainedCountTotal: 0,
      cbResetSentTotal: 0,
      cbResetBouncedTotal: 0,
      cbResetComplainedTotal: 0,
      circuitBreakerPaused: false,
      version: 1,
      updatedAt: now,
    })
    .onConflictDoNothing({
      target: [
        outboundDomainHealth.organizationId,
        outboundDomainHealth.domainNormalized,
      ],
    });

  const [health] = await tx
    .select()
    .from(outboundDomainHealth)
    .where(
      and(
        eq(outboundDomainHealth.organizationId, organizationId),
        eq(outboundDomainHealth.domainNormalized, domainNormalized),
      ),
    )
    .for("update");

  await tx
    .insert(outboundDomainQuotas)
    .values({
      organizationId,
      domainNormalized,
      windowDate,
      claimedCount: 0,
      sentCount: 0,
      dailyCapSnapshot: health?.dailyCap ?? defaultDailyCap,
      updatedAt: now,
    })
    .onConflictDoNothing({
      target: [
        outboundDomainQuotas.organizationId,
        outboundDomainQuotas.domainNormalized,
        outboundDomainQuotas.windowDate,
      ],
    });

  await tx
    .select({ windowDate: outboundDomainQuotas.windowDate })
    .from(outboundDomainQuotas)
    .where(
      and(
        eq(outboundDomainQuotas.organizationId, organizationId),
        eq(outboundDomainQuotas.domainNormalized, domainNormalized),
        eq(outboundDomainQuotas.windowDate, windowDate),
      ),
    )
    .for("update");

  return health;
}

async function applyLockedDomainAcceptedStatsInTx(
  tx: DbExecutor,
  health: typeof outboundDomainHealth.$inferSelect | undefined,
  organizationId: string,
  domainNormalized: string,
  sentAt: Date,
  defaultDailyCap: number,
  now: Date,
): Promise<void> {
  const dayKey = utcDayKey(sentAt);
  if (health) {
    const nextTotal = health.sentCountTotal + 1;
    const ramp = evaluateRampProgression(health.rampStage, nextTotal);
    await tx
      .update(outboundDomainHealth)
      .set({
        sentCountTotal: nextTotal,
        rampStage: ramp.rampStage,
        dailyCap: Math.max(health.dailyCap, ramp.dailyCap),
        lastSentAt: sentAt,
        version: health.version + 1,
        updatedAt: now,
      })
      .where(
        and(
          eq(outboundDomainHealth.organizationId, organizationId),
          eq(outboundDomainHealth.domainNormalized, domainNormalized),
        ),
      );
  }

  await tx
    .insert(outboundDomainQuotas)
    .values({
      organizationId,
      domainNormalized,
      windowDate: dayKey,
      claimedCount: 1,
      sentCount: 1,
      dailyCapSnapshot: health?.dailyCap ?? defaultDailyCap,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [
        outboundDomainQuotas.organizationId,
        outboundDomainQuotas.domainNormalized,
        outboundDomainQuotas.windowDate,
      ],
      set: {
        sentCount: sql`${outboundDomainQuotas.sentCount} + 1`,
        updatedAt: now,
      },
    });
}

async function reclaimExpiredEnrollmentLeases(
  db: Db,
  bus: EventBus,
  organizationId: string,
  nowFn: () => Date,
  rng: () => number,
  defaultDailyCap: number,
): Promise<boolean> {
  const nowCheck = nowFn();
  const expiredCandidates = await db
    .select({
      id: outboundEnrollments.id,
      leaseToken: outboundEnrollments.leaseToken,
    })
    .from(outboundEnrollments)
    .where(
      and(
        eq(outboundEnrollments.organizationId, organizationId),
        isNotNull(outboundEnrollments.leaseToken),
        lt(outboundEnrollments.leaseExpiresAt, nowCheck),
      ),
    )
    .orderBy(asc(outboundEnrollments.id))
    .limit(20);

  if (expiredCandidates.length === 0) {
    return false;
  }

  // Reconcile any expired core email dispatches first outside our reclamation tx.
  await reconcileExpiredEmailDispatches(db, bus, organizationId, {
    now: nowFn,
  });

  let reclaimedAny = false;
  for (const candidate of expiredCandidates) {
    const [preDelivery] = await db
      .select()
      .from(outboundDeliveries)
      .where(
        and(
          eq(outboundDeliveries.organizationId, organizationId),
          eq(outboundDeliveries.enrollmentId, candidate.id),
          eq(outboundDeliveries.status, "claimed"),
        ),
      )
      .orderBy(asc(outboundDeliveries.id))
      .limit(1);

    const [preMailbox] = preDelivery
      ? await db
          .select({ domainNormalized: outboundMailboxes.domainNormalized })
          .from(outboundMailboxes)
          .where(
            and(
              eq(outboundMailboxes.organizationId, organizationId),
              eq(outboundMailboxes.id, preDelivery.mailboxId),
            ),
          )
          .limit(1)
      : [];

    const [preDispatch] = preDelivery
      ? await db
          .select({ acceptedAt: emailDispatches.acceptedAt })
          .from(emailDispatches)
          .where(
            and(
              eq(emailDispatches.organizationId, organizationId),
              preDelivery.dispatchId
                ? eq(emailDispatches.id, preDelivery.dispatchId)
                : eq(emailDispatches.idempotencyKey, preDelivery.idempotencyKey),
            ),
          )
          .limit(1)
      : [];

    const didReclaim = await db.transaction(
      async (tx): Promise<boolean> => {
        const now = nowFn();
        // Canonical Lock Order:
        // 1. outbound_domain_health & outbound_domain_quotas BEFORE outbound_enrollments -> outbound_deliveries
        const acceptedAtHint = preDispatch?.acceptedAt ?? now;
        const lockedDomainHealth = preMailbox
          ? await ensureAndLockDomainHealthAndQuotaInTx(
              tx,
              organizationId,
              preMailbox.domainNormalized,
              utcDayKey(acceptedAtHint),
              defaultDailyCap,
              now,
            )
          : undefined;

        const [enrollment] = await tx
          .select()
          .from(outboundEnrollments)
          .where(
            and(
              eq(outboundEnrollments.organizationId, organizationId),
              eq(outboundEnrollments.id, candidate.id),
              isNotNull(outboundEnrollments.leaseToken),
              lt(outboundEnrollments.leaseExpiresAt, now),
            ),
          )
          .for("update", { skipLocked: true });
        if (!enrollment) {
          return false;
        }

        const [claimedDelivery] = await tx
          .select()
          .from(outboundDeliveries)
          .where(
            and(
              eq(outboundDeliveries.organizationId, organizationId),
              eq(outboundDeliveries.enrollmentId, enrollment.id),
              eq(outboundDeliveries.status, "claimed"),
            ),
          )
          .orderBy(asc(outboundDeliveries.id))
          .limit(1)
          .for("update");

        if (!claimedDelivery) {
          await tx
            .update(outboundEnrollments)
            .set({
              leaseToken: null,
              leaseExpiresAt: null,
              version: enrollment.version + 1,
              updatedAt: now,
            })
            .where(
              and(
                eq(outboundEnrollments.organizationId, organizationId),
                eq(outboundEnrollments.id, enrollment.id),
              ),
            );
          return true;
        }

        const [coreDispatch] = await tx
          .select()
          .from(emailDispatches)
          .where(
            and(
              eq(emailDispatches.organizationId, organizationId),
              claimedDelivery.dispatchId
                ? eq(emailDispatches.id, claimedDelivery.dispatchId)
                : eq(emailDispatches.idempotencyKey, claimedDelivery.idempotencyKey),
            ),
          )
          .limit(1);

        if (
          coreDispatch?.status === "claimed" &&
          coreDispatch.leaseExpiresAt &&
          coreDispatch.leaseExpiresAt > now
        ) {
          await tx
            .update(outboundEnrollments)
            .set({
              leaseExpiresAt: coreDispatch.leaseExpiresAt,
              updatedAt: now,
            })
            .where(
              and(
                eq(outboundEnrollments.organizationId, organizationId),
                eq(outboundEnrollments.id, enrollment.id),
              ),
            );
          return false;
        }

        if (coreDispatch?.status === "accepted") {
          const acceptedAt = coreDispatch.acceptedAt ?? now;
          await tx
            .update(outboundDeliveries)
            .set({
              status: "accepted",
              dispatchId: coreDispatch.id,
              providerMessageId: coreDispatch.providerMessageId,
              internetMessageId: coreDispatch.internetMessageId,
              providerThreadId: coreDispatch.providerThreadId,
              sentAt: acceptedAt,
              version: claimedDelivery.version + 1,
              updatedAt: now,
            })
            .where(
              and(
                eq(outboundDeliveries.organizationId, organizationId),
                eq(outboundDeliveries.id, claimedDelivery.id),
              ),
            );

          if (preMailbox) {
            await applyLockedDomainAcceptedStatsInTx(
              tx,
              lockedDomainHealth,
              organizationId,
              preMailbox.domainNormalized,
              acceptedAt,
              defaultDailyCap,
              now,
            );
          }

          const [sequence] = await tx
            .select()
            .from(outboundSequences)
            .where(
              and(
                eq(outboundSequences.organizationId, organizationId),
                eq(outboundSequences.id, enrollment.sequenceId),
              ),
            )
            .limit(1);

          if (sequence) {
            await applyAcceptedDeliveryToEnrollmentInTx(
              tx,
              bus,
              organizationId,
              enrollment,
              claimedDelivery,
              sequence,
              acceptedAt,
              coreDispatch.providerThreadId,
              coreDispatch.internetMessageId,
              now,
              rng,
            );
          } else {
            await tx
              .update(outboundEnrollments)
              .set({
                leaseToken: null,
                leaseExpiresAt: null,
                version: enrollment.version + 1,
                updatedAt: now,
              })
              .where(
                and(
                  eq(outboundEnrollments.organizationId, organizationId),
                  eq(outboundEnrollments.id, enrollment.id),
                ),
              );
          }

          await publishOutboundEvent(
            bus,
            tx,
            organizationId,
            "outbound.delivery.changed",
            claimedDelivery.id,
            {
              id: claimedDelivery.id,
              sequenceId: claimedDelivery.sequenceId,
              enrollmentId: claimedDelivery.enrollmentId,
              stepOrder: claimedDelivery.stepOrder,
              status: "accepted",
            },
            now,
          );
          return true;
        }

        if (
          coreDispatch?.status === "blocked" &&
          coreDispatch.blockReason &&
          TRANSIENT_OR_SENDER_BLOCK_REASONS.has(coreDispatch.blockReason)
        ) {
          const [sequence] = await tx
            .select()
            .from(outboundSequences)
            .where(
              and(
                eq(outboundSequences.organizationId, organizationId),
                eq(outboundSequences.id, enrollment.sequenceId),
              ),
            )
            .limit(1);
          const [freshMailbox] = await tx
            .select({
              nextEligibleSendAt: outboundMailboxes.nextEligibleSendAt,
              minSpacingSeconds: outboundMailboxes.minSpacingSeconds,
            })
            .from(outboundMailboxes)
            .where(
              and(
                eq(outboundMailboxes.organizationId, organizationId),
                eq(outboundMailboxes.id, claimedDelivery.mailboxId),
              ),
            )
            .limit(1);
          const deferredAt = computeDeferredSendAt(
            coreDispatch.blockReason,
            now,
            sequence ?? {
              sendWindowStartHour: 0,
              sendWindowEndHour: 24,
              sendWindowTz: "UTC",
            },
            freshMailbox,
          );
          await tx
            .update(outboundDeliveries)
            .set({
              status: "approved_queued",
              dispatchId: coreDispatch.id,
              version: claimedDelivery.version + 1,
              updatedAt: now,
            })
            .where(
              and(
                eq(outboundDeliveries.organizationId, organizationId),
                eq(outboundDeliveries.id, claimedDelivery.id),
              ),
            );
          await tx
            .update(outboundEnrollments)
            .set({
              nextSendAt:
                enrollment.status === "active"
                  ? deferredAt
                  : enrollment.nextSendAt,
              leaseToken: null,
              leaseExpiresAt: null,
              version: enrollment.version + 1,
              updatedAt: now,
            })
            .where(
              and(
                eq(outboundEnrollments.organizationId, organizationId),
                eq(outboundEnrollments.id, enrollment.id),
              ),
            );
          return true;
        }

        if (
          coreDispatch?.status === "rejected" ||
          coreDispatch?.status === "blocked"
        ) {
          const nextDeliveryStatus = coreDispatch.status;
          await tx
            .update(outboundDeliveries)
            .set({
              status: nextDeliveryStatus,
              dispatchId: coreDispatch.id,
              blockReason: coreDispatch.blockReason,
              errorCode: coreDispatch.errorCode,
              version: claimedDelivery.version + 1,
              updatedAt: now,
            })
            .where(
              and(
                eq(outboundDeliveries.organizationId, organizationId),
                eq(outboundDeliveries.id, claimedDelivery.id),
              ),
            );
          const nextEnrollmentStatus =
            enrollment.status === "active" ? "paused" : enrollment.status;
          await tx
            .update(outboundEnrollments)
            .set({
              status: nextEnrollmentStatus,
              haltReason:
                coreDispatch.blockReason ??
                coreDispatch.errorCode ??
                `dispatch_${nextDeliveryStatus}`,
              nextSendAt: null,
              leaseToken: null,
              leaseExpiresAt: null,
              version: enrollment.version + 1,
              updatedAt: now,
            })
            .where(
              and(
                eq(outboundEnrollments.organizationId, organizationId),
                eq(outboundEnrollments.id, enrollment.id),
              ),
            );
          await publishOutboundEvent(
            bus,
            tx,
            organizationId,
            "outbound.delivery.changed",
            claimedDelivery.id,
            {
              id: claimedDelivery.id,
              sequenceId: claimedDelivery.sequenceId,
              enrollmentId: claimedDelivery.enrollmentId,
              stepOrder: claimedDelivery.stepOrder,
              status: nextDeliveryStatus,
            },
            now,
          );
          return true;
        }

        // Uncertain or missing core dispatch: never auto-retry.
        const uncertainCode = coreDispatch?.errorCode ?? "lease_expired";
        await tx
          .update(outboundDeliveries)
          .set({
            status: "uncertain",
            dispatchId: coreDispatch?.id ?? claimedDelivery.dispatchId,
            errorCode: uncertainCode,
            version: claimedDelivery.version + 1,
            updatedAt: now,
          })
          .where(
            and(
              eq(outboundDeliveries.organizationId, organizationId),
              eq(outboundDeliveries.id, claimedDelivery.id),
            ),
          );

        const nextEnrollmentStatus =
          enrollment.status === "active" ? "failed" : enrollment.status;
        await tx
          .update(outboundEnrollments)
          .set({
            status: nextEnrollmentStatus,
            haltReason: "uncertain_delivery",
            haltedAt: enrollment.haltedAt ?? now,
            nextSendAt: null,
            leaseToken: null,
            leaseExpiresAt: null,
            version: enrollment.version + 1,
            updatedAt: now,
          })
          .where(
            and(
              eq(outboundEnrollments.organizationId, organizationId),
              eq(outboundEnrollments.id, enrollment.id),
            ),
          );

        await publishOutboundEvent(
          bus,
          tx,
          organizationId,
          "outbound.delivery.changed",
          claimedDelivery.id,
          {
            id: claimedDelivery.id,
            sequenceId: claimedDelivery.sequenceId,
            enrollmentId: claimedDelivery.enrollmentId,
            stepOrder: claimedDelivery.stepOrder,
            status: "uncertain",
          },
          now,
        );
        await publishOutboundEvent(
          bus,
          tx,
          organizationId,
          "outbound.enrollment.changed",
          enrollment.id,
          {
            id: enrollment.id,
            sequenceId: enrollment.sequenceId,
            status: nextEnrollmentStatus,
            currentStepOrder: enrollment.currentStepOrder,
            version: enrollment.version + 1,
          },
          now,
        );
        return true;
      },
      { accessMode: "read write" },
    );
    if (didReclaim) {
      reclaimedAny = true;
    }
  }

  return reclaimedAny;
}

type ClaimedUnit =
  | { kind: "none" }
  | { kind: "state_updated" }
  | {
      kind: "claimed";
      enrollment: typeof outboundEnrollments.$inferSelect;
      sequence: typeof outboundSequences.$inferSelect;
      step: typeof outboundSequenceSteps.$inferSelect;
      mailbox: typeof outboundMailboxes.$inferSelect;
      delivery: typeof outboundDeliveries.$inferSelect;
      leaseToken: string;
    };

async function claimDueEnrollment(
  db: Db,
  bus: EventBus,
  organizationId: string,
  nowFn: () => Date,
  appConfig: OutboundAppConfig,
): Promise<ClaimedUnit> {
  const preNow = nowFn();
  const candidates = await db
    .select({
      enrollmentId: outboundEnrollments.id,
      mailboxId: outboundMailboxes.id,
    })
    .from(outboundEnrollments)
    .innerJoin(
      outboundSequences,
      and(
        eq(outboundSequences.organizationId, outboundEnrollments.organizationId),
        eq(outboundSequences.id, outboundEnrollments.sequenceId),
      ),
    )
    .innerJoin(
      outboundMailboxes,
      and(
        eq(outboundMailboxes.organizationId, outboundEnrollments.organizationId),
        eq(outboundMailboxes.id, outboundEnrollments.assignedMailboxId),
      ),
    )
    .innerJoin(
      emailSenders,
      and(
        eq(emailSenders.organizationId, outboundMailboxes.organizationId),
        eq(emailSenders.id, outboundMailboxes.emailSenderId),
      ),
    )
    .leftJoin(
      outboundDomainHealth,
      and(
        eq(outboundDomainHealth.organizationId, outboundMailboxes.organizationId),
        eq(
          outboundDomainHealth.domainNormalized,
          outboundMailboxes.domainNormalized,
        ),
      ),
    )
    .where(
      and(
        eq(outboundEnrollments.organizationId, organizationId),
        eq(outboundEnrollments.status, "active"),
        isNull(outboundEnrollments.leaseToken),
        isNotNull(outboundEnrollments.nextSendAt),
        lte(outboundEnrollments.nextSendAt, preNow),
        eq(outboundSequences.status, "active"),
        eq(outboundMailboxes.enabled, true),
        eq(emailSenders.status, "active"),
        eq(emailSenders.circuitBreakerPaused, false),
        sql`coalesce(${outboundDomainHealth.circuitBreakerPaused}, false) = false`,
        or(
          isNull(outboundMailboxes.nextEligibleSendAt),
          lte(outboundMailboxes.nextEligibleSendAt, preNow),
        ),
        sql`(${outboundMailboxes.lastSentAt} IS NULL OR ${outboundMailboxes.lastSentAt} + (${outboundMailboxes.minSpacingSeconds} * interval '1 second') <= ${preNow.toISOString()}::timestamptz)`,
        sql`(
          ${outboundSequences.approvalMode} = 'template_approved'
          OR EXISTS (
            SELECT 1
            FROM outbound_deliveries d
            WHERE d.organization_id = ${outboundEnrollments.organizationId}
              AND d.enrollment_id = ${outboundEnrollments.id}
              AND d.step_order = ${outboundEnrollments.currentStepOrder} + 1
              AND d.status = 'approved_queued'
          )
        )`,
      ),
    )
    .orderBy(asc(outboundEnrollments.nextSendAt), asc(outboundEnrollments.id))
    .limit(10);

  if (candidates.length === 0) {
    return { kind: "none" };
  }

  return db.transaction(
    async (tx): Promise<ClaimedUnit> => {
      const now = nowFn();
      const dayKey = utcDayKey(now);

      for (const candidate of candidates) {
        const [mailbox] = await tx
          .select()
          .from(outboundMailboxes)
          .where(
            and(
              eq(outboundMailboxes.organizationId, organizationId),
              eq(outboundMailboxes.id, candidate.mailboxId),
            ),
          )
          .for("update", { skipLocked: true });
        if (!mailbox || !mailbox.enabled) {
          continue;
        }

        const [senderRow] = await tx
          .select({
            status: emailSenders.status,
            circuitBreakerPaused: emailSenders.circuitBreakerPaused,
          })
          .from(emailSenders)
          .where(
            and(
              eq(emailSenders.organizationId, organizationId),
              eq(emailSenders.id, mailbox.emailSenderId),
            ),
          )
          .limit(1);
        if (
          !senderRow ||
          senderRow.status !== "active" ||
          senderRow.circuitBreakerPaused
        ) {
          continue;
        }

        // Pacing gate BEFORE DNS MX lookups or Chokepoint Tx 1.
        if (
          !isMailboxPacingReady({
            now,
            lastSentAt: mailbox.lastSentAt,
            nextEligibleSendAt: mailbox.nextEligibleSendAt,
            minSpacingSeconds: mailbox.minSpacingSeconds,
          })
        ) {
          continue;
        }

        const [domainHealth] = await tx
          .select()
          .from(outboundDomainHealth)
          .where(
            and(
              eq(outboundDomainHealth.organizationId, organizationId),
              eq(outboundDomainHealth.domainNormalized, mailbox.domainNormalized),
            ),
          )
          .limit(1);
        if (domainHealth?.circuitBreakerPaused) {
          continue;
        }

        const [quotaRow] = await tx
          .select()
          .from(outboundDomainQuotas)
          .where(
            and(
              eq(outboundDomainQuotas.organizationId, organizationId),
              eq(outboundDomainQuotas.domainNormalized, mailbox.domainNormalized),
              eq(outboundDomainQuotas.windowDate, dayKey),
            ),
          )
          .limit(1);
        const domainCap =
          domainHealth?.dailyCap ??
          quotaRow?.dailyCapSnapshot ??
          appConfig.defaultDomainDailyCap;
        if (quotaRow && quotaRow.claimedCount >= domainCap) {
          const [lockedForDefer] = await tx
            .select()
            .from(outboundEnrollments)
            .where(
              and(
                eq(outboundEnrollments.organizationId, organizationId),
                eq(outboundEnrollments.id, candidate.enrollmentId),
              ),
            )
            .for("update", { skipLocked: true });
          if (
            lockedForDefer &&
            lockedForDefer.status === "active" &&
            lockedForDefer.leaseToken === null
          ) {
            const [seqForDefer] = await tx
              .select({
                sendWindowStartHour: outboundSequences.sendWindowStartHour,
                sendWindowEndHour: outboundSequences.sendWindowEndHour,
                sendWindowTz: outboundSequences.sendWindowTz,
              })
              .from(outboundSequences)
              .where(
                and(
                  eq(outboundSequences.organizationId, organizationId),
                  eq(outboundSequences.id, lockedForDefer.sequenceId),
                ),
              )
              .limit(1);
            const deferredNextSend = seqForDefer
              ? advanceToSendWindow(
                  nextUtcMidnight(now),
                  seqForDefer.sendWindowStartHour,
                  seqForDefer.sendWindowEndHour,
                  seqForDefer.sendWindowTz,
                )
              : nextUtcMidnight(now);
            await tx
              .update(outboundEnrollments)
              .set({
                nextSendAt: deferredNextSend,
                version: lockedForDefer.version + 1,
                updatedAt: now,
              })
              .where(
                and(
                  eq(outboundEnrollments.organizationId, organizationId),
                  eq(outboundEnrollments.id, lockedForDefer.id),
                ),
              );
            return { kind: "state_updated" };
          }
          continue;
        }

        const [enrollment] = await tx
          .select()
          .from(outboundEnrollments)
          .where(
            and(
              eq(outboundEnrollments.organizationId, organizationId),
              eq(outboundEnrollments.id, candidate.enrollmentId),
            ),
          )
          .for("update", { skipLocked: true });
        if (
          !enrollment ||
          enrollment.status !== "active" ||
          enrollment.leaseToken !== null ||
          !enrollment.nextSendAt ||
          enrollment.nextSendAt.getTime() > now.getTime()
        ) {
          continue;
        }

        const [sequence] = await tx
          .select()
          .from(outboundSequences)
          .where(
            and(
              eq(outboundSequences.organizationId, organizationId),
              eq(outboundSequences.id, enrollment.sequenceId),
            ),
          )
          .limit(1);
        if (!sequence || sequence.status !== "active") {
          continue;
        }

        if (
          !isWithinSendWindow(
            now,
            sequence.sendWindowStartHour,
            sequence.sendWindowEndHour,
            sequence.sendWindowTz,
          )
        ) {
          const nextWindowAt = advanceToSendWindow(
            now,
            sequence.sendWindowStartHour,
            sequence.sendWindowEndHour,
            sequence.sendWindowTz,
          );
          await tx
            .update(outboundEnrollments)
            .set({
              nextSendAt: nextWindowAt,
              version: enrollment.version + 1,
              updatedAt: now,
            })
            .where(
              and(
                eq(outboundEnrollments.organizationId, organizationId),
                eq(outboundEnrollments.id, enrollment.id),
              ),
            );
          return { kind: "state_updated" };
        }

        if (
          sequence.approvalMode === "template_approved" &&
          (!appConfig.allowTemplateApprovedSequences ||
            sequence.templateApprovedBy === null)
        ) {
          const nextVersion = enrollment.version + 1;
          await tx
            .update(outboundEnrollments)
            .set({
              status: "paused",
              haltReason: "template_approval_revoked",
              nextSendAt: null,
              version: nextVersion,
              updatedAt: now,
            })
            .where(
              and(
                eq(outboundEnrollments.organizationId, organizationId),
                eq(outboundEnrollments.id, enrollment.id),
              ),
            );
          await publishOutboundEvent(
            bus,
            tx,
            organizationId,
            "outbound.enrollment.changed",
            enrollment.id,
            {
              id: enrollment.id,
              sequenceId: enrollment.sequenceId,
              status: "paused",
              currentStepOrder: enrollment.currentStepOrder,
              version: nextVersion,
            },
            now,
          );
          return { kind: "state_updated" };
        }

        const nextStepOrder = enrollment.currentStepOrder + 1;
        const [step] = await tx
          .select()
          .from(outboundSequenceSteps)
          .where(
            and(
              eq(outboundSequenceSteps.organizationId, organizationId),
              eq(outboundSequenceSteps.sequenceId, sequence.id),
              eq(outboundSequenceSteps.stepOrder, nextStepOrder),
            ),
          )
          .limit(1);
        if (!step) {
          const nextVersion = enrollment.version + 1;
          await tx
            .update(outboundEnrollments)
            .set({
              status: "completed",
              nextSendAt: null,
              version: nextVersion,
              updatedAt: now,
            })
            .where(
              and(
                eq(outboundEnrollments.organizationId, organizationId),
                eq(outboundEnrollments.id, enrollment.id),
              ),
            );
          await publishOutboundEvent(
            bus,
            tx,
            organizationId,
            "outbound.enrollment.changed",
            enrollment.id,
            {
              id: enrollment.id,
              sequenceId: enrollment.sequenceId,
              status: "completed",
              currentStepOrder: enrollment.currentStepOrder,
              version: nextVersion,
            },
            now,
          );
          return { kind: "state_updated" };
        }

        let [delivery] = await tx
          .select()
          .from(outboundDeliveries)
          .where(
            and(
              eq(outboundDeliveries.organizationId, organizationId),
              eq(outboundDeliveries.enrollmentId, enrollment.id),
              eq(outboundDeliveries.stepOrder, nextStepOrder),
            ),
          )
          .limit(1)
          .for("update");

        if (!delivery && sequence.approvalMode === "template_approved") {
          let rendered: { subject: string; body: string };
          try {
            rendered = renderEmailTemplate({
              subjectTemplate: step.subjectTemplate,
              bodyTemplate: step.bodyTemplate,
              variables: enrollment.variablesJson ?? {},
            });
          } catch {
            const nextVersion = enrollment.version + 1;
            await tx
              .update(outboundEnrollments)
              .set({
                status: "failed",
                haltReason: "template_render_failed",
                haltedAt: now,
                nextSendAt: null,
                version: nextVersion,
                updatedAt: now,
              })
              .where(
                and(
                  eq(outboundEnrollments.organizationId, organizationId),
                  eq(outboundEnrollments.id, enrollment.id),
                ),
              );
            await publishOutboundEvent(
              bus,
              tx,
              organizationId,
              "outbound.enrollment.changed",
              enrollment.id,
              {
                id: enrollment.id,
                sequenceId: enrollment.sequenceId,
                status: "failed",
                currentStepOrder: enrollment.currentStepOrder,
                version: nextVersion,
              },
              now,
            );
            return { kind: "state_updated" };
          }

          const deliveryId = randomUUID();
          const [inserted] = await tx
            .insert(outboundDeliveries)
            .values({
              organizationId,
              id: deliveryId,
              sequenceId: sequence.id,
              enrollmentId: enrollment.id,
              stepOrder: nextStepOrder,
              mailboxId: mailbox.id,
              emailSenderId: mailbox.emailSenderId,
              emailConnectionId: mailbox.emailConnectionId,
              providerInboxId: mailbox.emailConnectionId
                ? mailbox.providerInboxId
                : null,
              idempotencyKey: `outbound:${enrollment.id}:step:${nextStepOrder}:v1`,
              approvalId: sequence.templateApprovalId ?? null,
              approvedBy: sequence.templateApprovedBy,
              fromAddress: mailbox.fromAddress,
              recipientNormalized: enrollment.recipientNormalized,
              renderedSubject: rendered.subject,
              renderedBody: rendered.body,
              status: "approved_queued",
              version: 1,
              createdAt: now,
              updatedAt: now,
            })
            .returning();
          delivery = inserted!;
        }

        if (!delivery || delivery.status === "pending_approval") {
          if (sequence.approvalMode === "full_batch") {
            const nextVersion = enrollment.version + 1;
            await tx
              .update(outboundEnrollments)
              .set({
                status: "pending_approval",
                version: nextVersion,
                updatedAt: now,
              })
              .where(
                and(
                  eq(outboundEnrollments.organizationId, organizationId),
                  eq(outboundEnrollments.id, enrollment.id),
                ),
              );
            await publishOutboundEvent(
              bus,
              tx,
              organizationId,
              "outbound.enrollment.changed",
              enrollment.id,
              {
                id: enrollment.id,
                sequenceId: enrollment.sequenceId,
                status: "pending_approval",
                currentStepOrder: enrollment.currentStepOrder,
                version: nextVersion,
              },
              now,
            );
            return { kind: "state_updated" };
          }
          continue;
        }

        if (delivery.status === "uncertain") {
          const nextVersion = enrollment.version + 1;
          await tx
            .update(outboundEnrollments)
            .set({
              status: "failed",
              haltReason: "uncertain_delivery",
              haltedAt: now,
              nextSendAt: null,
              version: nextVersion,
              updatedAt: now,
            })
            .where(
              and(
                eq(outboundEnrollments.organizationId, organizationId),
                eq(outboundEnrollments.id, enrollment.id),
              ),
            );
          await publishOutboundEvent(
            bus,
            tx,
            organizationId,
            "outbound.enrollment.changed",
            enrollment.id,
            {
              id: enrollment.id,
              sequenceId: enrollment.sequenceId,
              status: "failed",
              currentStepOrder: enrollment.currentStepOrder,
              version: nextVersion,
            },
            now,
          );
          return { kind: "state_updated" };
        }

        if (delivery.status === "blocked" || delivery.status === "rejected") {
          const nextVersion = enrollment.version + 1;
          await tx
            .update(outboundEnrollments)
            .set({
              status: "paused",
              haltReason:
                delivery.blockReason ?? delivery.errorCode ?? "delivery_blocked",
              nextSendAt: null,
              version: nextVersion,
              updatedAt: now,
            })
            .where(
              and(
                eq(outboundEnrollments.organizationId, organizationId),
                eq(outboundEnrollments.id, enrollment.id),
              ),
            );
          await publishOutboundEvent(
            bus,
            tx,
            organizationId,
            "outbound.enrollment.changed",
            enrollment.id,
            {
              id: enrollment.id,
              sequenceId: enrollment.sequenceId,
              status: "paused",
              currentStepOrder: enrollment.currentStepOrder,
              version: nextVersion,
            },
            now,
          );
          return { kind: "state_updated" };
        }

        if (delivery.status !== "approved_queued") {
          continue;
        }

        const leaseToken = randomUUID();
        const leaseExpiresAt = new Date(
          now.getTime() + OUTBOUND_ENROLLMENT_LEASE_MS,
        );
        const [leasedEnrollment] = await tx
          .update(outboundEnrollments)
          .set({
            leaseToken,
            leaseExpiresAt,
            updatedAt: now,
          })
          .where(
            and(
              eq(outboundEnrollments.organizationId, organizationId),
              eq(outboundEnrollments.id, enrollment.id),
            ),
          )
          .returning();

        return {
          kind: "claimed",
          enrollment: leasedEnrollment ?? enrollment,
          sequence,
          step,
          mailbox,
          delivery,
          leaseToken,
        };
      }

      return { kind: "none" };
    },
    { accessMode: "read write" },
  );
}

async function releaseEnrollmentLease(
  db: Db,
  organizationId: string,
  enrollmentId: string,
  leaseToken: string,
  now: Date,
): Promise<void> {
  await db
    .update(outboundEnrollments)
    .set({
      leaseToken: null,
      leaseExpiresAt: null,
      updatedAt: now,
    })
    .where(
      and(
        eq(outboundEnrollments.organizationId, organizationId),
        eq(outboundEnrollments.id, enrollmentId),
        eq(outboundEnrollments.leaseToken, leaseToken),
      ),
    );
}

export async function runOutboundSequenceOnce(
  platform: {
    readonly db: Db;
    readonly runtime: ActionRuntime;
    readonly ports: PortRegistry;
    readonly bus?: EventBus;
  },
  organizationId: string,
  options: OutboundWorkerOptions = {},
): Promise<boolean> {
  if (!hasEmailOutboundPort(platform.ports)) {
    return false;
  }

  const nowFn = options.now ?? (() => new Date());
  const rng = options.rng ?? Math.random;
  const bus = platform.bus ?? new InMemoryEventBus();

  if (
    (await isSendBarrierBlocked(platform.db, organizationId)) ||
    (await isSendBarrierActive(platform.db, organizationId))
  ) {
    return false;
  }

  const appConfig = await readOutboundAppConfig(platform.db, organizationId);

  const reclaimed = await reclaimExpiredEnrollmentLeases(
    platform.db,
    bus,
    organizationId,
    nowFn,
    rng,
    appConfig.defaultDomainDailyCap,
  );
  if (reclaimed) {
    return true;
  }

  const claimed = await claimDueEnrollment(
    platform.db,
    bus,
    organizationId,
    nowFn,
    appConfig,
  );
  if (claimed.kind === "none") {
    return false;
  }
  if (claimed.kind === "state_updated") {
    return true;
  }

  const { enrollment, sequence, step, mailbox, delivery, leaseToken } = claimed;

  // Build credentials and thread headers strictly outside any DB transaction.
  const pauseForCredentials = async () => {
    await platform.db.transaction(async (tx) => {
      const now = nowFn();
      await tx
        .update(outboundDeliveries)
        .set({
          status: "blocked",
          blockReason: "credential_unavailable",
          version: delivery.version + 1,
          updatedAt: now,
        })
        .where(
          and(
            eq(outboundDeliveries.organizationId, organizationId),
            eq(outboundDeliveries.id, delivery.id),
          ),
        );
      await tx
        .update(outboundEnrollments)
        .set({
          status: "paused",
          haltReason: "credential_unavailable",
          nextSendAt: null,
          leaseToken: null,
          leaseExpiresAt: null,
          version: enrollment.version + 1,
          updatedAt: now,
        })
        .where(
          and(
            eq(outboundEnrollments.organizationId, organizationId),
            eq(outboundEnrollments.id, enrollment.id),
          ),
        );
    });
  };
  let credentials: Record<string, string> = {};
  if (mailbox.emailConnectionId) {
    // A linked mailbox has one source for its key: the workspace email
    // connection (ADR 0089). Disconnected or for another provider means no
    // key, and the send stops as it does for any unreadable credential.
    const apiKey = await readEmailConnectionApiKey(
      platform.db,
      organizationId,
      mailbox.emailConnectionId,
      mailbox.providerKind,
    );
    if (!apiKey) {
      await pauseForCredentials();
      return true;
    }
    credentials = {
      apiKey,
      ...(mailbox.providerInboxId ? { inboxId: mailbox.providerInboxId } : {}),
    };
  } else if (mailbox.apiKeyEncrypted) {
    try {
      const key = resolveOutboundEncryptionKey(options.encryptionKey);
      const apiKey = openMailboxApiKey(
        mailbox.apiKeyEncrypted,
        key,
        organizationId,
        mailbox.id,
        mailbox.credentialVersion,
      );
      credentials = {
        apiKey,
        ...(mailbox.providerInboxId
          ? { inboxId: mailbox.providerInboxId }
          : {}),
      };
    } catch {
      await pauseForCredentials();
      return true;
    }
  } else if (mailbox.providerInboxId) {
    credentials = { inboxId: mailbox.providerInboxId };
  }

  let inReplyTo: string | undefined;
  let references: string[] = [];
  if (step.replyInThread && enrollment.currentStepOrder > 0) {
    const prior = await platform.db
      .select({
        internetMessageId: outboundDeliveries.internetMessageId,
      })
      .from(outboundDeliveries)
      .where(
        and(
          eq(outboundDeliveries.organizationId, organizationId),
          eq(outboundDeliveries.enrollmentId, enrollment.id),
          eq(outboundDeliveries.status, "accepted"),
          isNotNull(outboundDeliveries.internetMessageId),
        ),
      )
      .orderBy(asc(outboundDeliveries.stepOrder));
    references = prior
      .map((p) => p.internetMessageId)
      .filter((id): id is string => typeof id === "string" && id.length > 0);
    inReplyTo = references.at(-1);
  }

  let emailMessage: OutboundEmail;
  try {
    emailMessage = OutboundEmail.parse({
      // A linked mailbox is addressed at the provider by its inbox ID, which
      // need not be the address; policy still judges the address (below).
      from: mailbox.emailConnectionId
        ? (mailbox.providerInboxId ?? delivery.fromAddress)
        : delivery.fromAddress,
      to: enrollment.recipientNormalized,
      subject: delivery.renderedSubject,
      text: delivery.renderedBody,
      idempotencyKey: delivery.idempotencyKey,
      inReplyTo: inReplyTo ?? null,
      references,
      replyToProviderMessageId: null,
    });
  } catch {
    await platform.db.transaction(async (tx) => {
      const now = nowFn();
      await tx
        .update(outboundDeliveries)
        .set({
          status: "rejected",
          errorCode: "invalid_email_payload",
          version: delivery.version + 1,
          updatedAt: now,
        })
        .where(
          and(
            eq(outboundDeliveries.organizationId, organizationId),
            eq(outboundDeliveries.id, delivery.id),
          ),
        );
      await tx
        .update(outboundEnrollments)
        .set({
          status: "failed",
          haltReason: "invalid_email_payload",
          haltedAt: now,
          nextSendAt: null,
          leaseToken: null,
          leaseExpiresAt: null,
          version: enrollment.version + 1,
          updatedAt: now,
        })
        .where(
          and(
            eq(outboundEnrollments.organizationId, organizationId),
            eq(outboundEnrollments.id, enrollment.id),
          ),
        );
    });
    return true;
  }

  let outcome: Awaited<ReturnType<typeof dispatchOutboundEmail>>;
  try {
    outcome = await dispatchOutboundEmail({
      db: platform.db,
      bus,
      ports: platform.ports,
      organizationId,
      sourceModule: "outbound",
      sourceRecordId: delivery.id,
      senderId: mailbox.emailSenderId,
      mailLaneHint: "outbound_1to1",
      isColdOutbound: true,
      batchId: delivery.batchId,
      ...(sequence.approvalMode === "full_batch"
        ? {
            ...(delivery.approvedBy
              ? {
                  approvalId: delivery.approvalId,
                  approvalVersion: null,
                  approvalContentVersion: delivery.approvalContentVersion,
                  approvalFingerprint: delivery.approvalFingerprint,
                  requesterKind: "user" as const,
                  approvedBy: delivery.approvedBy,
                }
              : {}),
            ...(delivery.executionAuthorizationId
              ? {
                  executionAuthorizationId: delivery.executionAuthorizationId,
                  expectedAction: "outbound.step.send",
                  expectedTargetRecordRef: {
                    module: "outbound",
                    type: "delivery",
                    id: delivery.id,
                  },
                }
              : {}),
          }
        : {
            approvalId: sequence.templateApprovalId ?? null,
            approvalVersion: null,
            requesterKind: "user" as const,
            approvedBy: sequence.templateApprovedBy,
          }),
      ...(mailbox.providerKind !== "custom"
        ? { expectedProvider: mailbox.providerKind }
        : {}),
      credentials,
      message: emailMessage,
      ...(mailbox.emailConnectionId
        ? { senderAddress: delivery.fromAddress }
        : {}),
      ...(options.dnsResolver ? { dnsResolver: options.dnsResolver } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      now: nowFn,
      beforeClaimCheck: async (tx) => {
        const now = nowFn();
        const dayKey = utcDayKey(now);

        // Canonical Lock Order after Chokepoint's acquireEmailRecipientLock & email_senders:
        // 1. outbound_domain_health & outbound_domain_quotas
        await tx
          .insert(outboundDomainHealth)
          .values({
            organizationId,
            domainNormalized: mailbox.domainNormalized,
            dailyCap: appConfig.defaultDomainDailyCap,
            rampStage: 1,
            sentCountTotal: 0,
            bouncedCountTotal: 0,
            complainedCountTotal: 0,
            cbResetSentTotal: 0,
            cbResetBouncedTotal: 0,
            cbResetComplainedTotal: 0,
            circuitBreakerPaused: false,
            version: 1,
            updatedAt: now,
          })
          .onConflictDoNothing({
            target: [
              outboundDomainHealth.organizationId,
              outboundDomainHealth.domainNormalized,
            ],
          });

        const [health] = await tx
          .select()
          .from(outboundDomainHealth)
          .where(
            and(
              eq(outboundDomainHealth.organizationId, organizationId),
              eq(outboundDomainHealth.domainNormalized, mailbox.domainNormalized),
            ),
          )
          .for("update");
        if (health?.circuitBreakerPaused) {
          return { ok: false, reason: "domain_circuit_breaker" };
        }

        const effectiveCap =
          health?.dailyCap ?? appConfig.defaultDomainDailyCap;
        await tx
          .insert(outboundDomainQuotas)
          .values({
            organizationId,
            domainNormalized: mailbox.domainNormalized,
            windowDate: dayKey,
            claimedCount: 0,
            sentCount: 0,
            dailyCapSnapshot: effectiveCap,
            updatedAt: now,
          })
          .onConflictDoNothing({
            target: [
              outboundDomainQuotas.organizationId,
              outboundDomainQuotas.domainNormalized,
              outboundDomainQuotas.windowDate,
            ],
          });

        const [quota] = await tx
          .select()
          .from(outboundDomainQuotas)
          .where(
            and(
              eq(outboundDomainQuotas.organizationId, organizationId),
              eq(outboundDomainQuotas.domainNormalized, mailbox.domainNormalized),
              eq(outboundDomainQuotas.windowDate, dayKey),
            ),
          )
          .for("update");
        if (!quota || quota.claimedCount >= effectiveCap) {
          return { ok: false, reason: "domain_daily_quota_exceeded" };
        }

        // 2. outbound_mailboxes
        const [lockedMailbox] = await tx
          .select()
          .from(outboundMailboxes)
          .where(
            and(
              eq(outboundMailboxes.organizationId, organizationId),
              eq(outboundMailboxes.id, mailbox.id),
            ),
          )
          .for("update");
        if (!lockedMailbox || !lockedMailbox.enabled) {
          return { ok: false, reason: "mailbox_disabled" };
        }
        if (
          !isMailboxPacingReady({
            now,
            lastSentAt: lockedMailbox.lastSentAt,
            nextEligibleSendAt: lockedMailbox.nextEligibleSendAt,
            minSpacingSeconds: lockedMailbox.minSpacingSeconds,
          })
        ) {
          return { ok: false, reason: "mailbox_pacing_deferred" };
        }

        // 3. outbound_enrollments
        const [lockedEnrollment] = await tx
          .select()
          .from(outboundEnrollments)
          .where(
            and(
              eq(outboundEnrollments.organizationId, organizationId),
              eq(outboundEnrollments.id, enrollment.id),
            ),
          )
          .orderBy(asc(outboundEnrollments.id))
          .for("update");
        if (
          !lockedEnrollment ||
          lockedEnrollment.status !== "active" ||
          lockedEnrollment.currentStepOrder !== step.stepOrder - 1 ||
          lockedEnrollment.leaseToken !== leaseToken
        ) {
          return { ok: false, reason: "enrollment_halted" };
        }

        const [liveSequence] = await tx
          .select()
          .from(outboundSequences)
          .where(
            and(
              eq(outboundSequences.organizationId, organizationId),
              eq(outboundSequences.id, sequence.id),
            ),
          )
          .limit(1);
        if (!liveSequence || liveSequence.status !== "active") {
          return { ok: false, reason: "sequence_not_active" };
        }
        if (liveSequence.approvalMode === "template_approved") {
          const liveConfig = await readOutboundAppConfig(tx, organizationId);
          if (
            !liveConfig.allowTemplateApprovedSequences ||
            liveSequence.templateApprovedBy === null
          ) {
            return { ok: false, reason: "template_approval_revoked" };
          }
        }

        // 4. outbound_deliveries
        const [lockedDelivery] = await tx
          .select()
          .from(outboundDeliveries)
          .where(
            and(
              eq(outboundDeliveries.organizationId, organizationId),
              eq(outboundDeliveries.id, delivery.id),
            ),
          )
          .orderBy(asc(outboundDeliveries.id))
          .for("update");
        if (!lockedDelivery || lockedDelivery.status !== "approved_queued") {
          return { ok: false, reason: "delivery_not_approved_queued" };
        }
        if (
          liveSequence.approvalMode === "full_batch" &&
          (!lockedDelivery.batchId ||
            (!lockedDelivery.approvedBy &&
              !lockedDelivery.executionAuthorizationId))
        ) {
          return { ok: false, reason: "approval_not_approved" };
        }
        if (lockedDelivery.executionAuthorizationId) {
          const authPort = platform.ports.get(ExecutionAuthorizationPort);
          if (!authPort) {
            return { ok: false, reason: "authorization_port_unavailable" };
          }
          const authRes = await authPort.verifyInTx(tx, {
            organizationId,
            executionAuthorizationId: lockedDelivery.executionAuthorizationId,
            action: "outbound.step.send",
            expectedTargetRecordRef: {
              module: "outbound",
              type: "delivery",
              id: lockedDelivery.id,
            },
            requireUnpausedGrant: true,
          });
          if (!authRes.ok) {
            return {
              ok: false,
              reason: authRes.policyRevoked
                ? "policy_revoked"
                : "authorization_revoked",
            };
          }
          if (authRes.factsJson != null) {
            const authRecipient = authRes.factsJson["recipientEmail"];
            if (
              authRecipient != null &&
              lockedDelivery.recipientNormalized.trim().toLowerCase() !==
                String(authRecipient).trim().toLowerCase()
            ) {
              return { ok: false, reason: "authorization_mismatch" };
            }
            const authSender = authRes.factsJson["senderId"];
            if (
              authSender != null &&
              lockedDelivery.mailboxId !== String(authSender)
            ) {
              return { ok: false, reason: "authorization_mismatch" };
            }
            const authSequence = authRes.factsJson["sequenceId"];
            if (
              authSequence != null &&
              lockedDelivery.sequenceId !== String(authSequence)
            ) {
              return { ok: false, reason: "authorization_mismatch" };
            }
          }
        }

        // The delivery was prepared, and for a batch approved, for one
        // credential source. It is sent only while the mailbox is still
        // linked the way it was then, to the key that was just read, and
        // while that connection still has a key. All of it is checked under
        // the mailbox row lock, so a relink or a disconnect cannot slip
        // between the key being read and the send being claimed.
        const sameInbox =
          (lockedDelivery.providerInboxId ?? "").toLowerCase() ===
          (lockedMailbox.emailConnectionId
            ? (lockedMailbox.providerInboxId ?? "")
            : ""
          ).toLowerCase();
        if (
          lockedDelivery.emailConnectionId !== lockedMailbox.emailConnectionId ||
          lockedMailbox.emailConnectionId !== mailbox.emailConnectionId ||
          lockedMailbox.credentialVersion !== mailbox.credentialVersion ||
          !sameInbox
        ) {
          return { ok: false, reason: "mailbox_credential_changed" };
        }
        // The connection row is share-locked until this claim commits, so a
        // disconnect waits for it and cannot land in between.
        if (
          lockedMailbox.emailConnectionId &&
          !(await lockEmailConnectionForSend(
            tx,
            organizationId,
            lockedMailbox.emailConnectionId,
          ))
        ) {
          return { ok: false, reason: "credential_unavailable" };
        }

        // All Chokepoint Tx 1 checks passed: claim delivery, quota, and advance mailbox pacing.
        const nextEligibleSendAt = computeNextMailboxEligibleAt({
          now,
          lastSentAt: lockedMailbox.lastSentAt,
          minSpacingSeconds: lockedMailbox.minSpacingSeconds,
          minJitterSeconds: liveSequence.minJitterSeconds,
          maxJitterSeconds: liveSequence.maxJitterSeconds,
          rng,
        });

        await tx
          .update(outboundDeliveries)
          .set({
            status: "claimed",
            version: lockedDelivery.version + 1,
            updatedAt: now,
          })
          .where(
            and(
              eq(outboundDeliveries.organizationId, organizationId),
              eq(outboundDeliveries.id, lockedDelivery.id),
            ),
          );

        await tx
          .update(outboundDomainQuotas)
          .set({
            claimedCount: quota.claimedCount + 1,
            dailyCapSnapshot: effectiveCap,
            updatedAt: now,
          })
          .where(
            and(
              eq(outboundDomainQuotas.organizationId, organizationId),
              eq(outboundDomainQuotas.domainNormalized, mailbox.domainNormalized),
              eq(outboundDomainQuotas.windowDate, dayKey),
            ),
          );

        await tx
          .update(outboundMailboxes)
          .set({
            lastSentAt: now,
            nextEligibleSendAt,
            version: lockedMailbox.version + 1,
            updatedAt: now,
          })
          .where(
            and(
              eq(outboundMailboxes.organizationId, organizationId),
              eq(outboundMailboxes.id, lockedMailbox.id),
            ),
          );

        return { ok: true };
      },
    });
  } catch (error) {
    await releaseEnrollmentLease(
      platform.db,
      organizationId,
      enrollment.id,
      leaseToken,
      nowFn(),
    );
    if (error instanceof PreClaimDispatchError) {
      return false;
    }
    throw error;
  }

  // Settle final delivery & enrollment state after Chokepoint returns.
  await platform.db.transaction(
    async (tx) => {
      const now = nowFn();
      // Canonical Lock Order:
      // 1. outbound_domain_health & outbound_domain_quotas BEFORE outbound_enrollments -> outbound_deliveries
      const lockedDomainHealth =
        outcome.status === "accepted"
          ? await ensureAndLockDomainHealthAndQuotaInTx(
              tx,
              organizationId,
              mailbox.domainNormalized,
              utcDayKey(now),
              appConfig.defaultDomainDailyCap,
              now,
            )
          : undefined;

      const [lockedEnrollment] = await tx
        .select()
        .from(outboundEnrollments)
        .where(
          and(
            eq(outboundEnrollments.organizationId, organizationId),
            eq(outboundEnrollments.id, enrollment.id),
          ),
        )
        .for("update");

      const [lockedDelivery] = await tx
        .select()
        .from(outboundDeliveries)
        .where(
          and(
            eq(outboundDeliveries.organizationId, organizationId),
            eq(outboundDeliveries.id, delivery.id),
          ),
        )
        .for("update");

      if (!lockedEnrollment || !lockedDelivery) {
        return;
      }

      if (outcome.status === "accepted") {
        if (lockedDelivery.status === "accepted") {
          return;
        }
        await tx
          .update(outboundDeliveries)
          .set({
            status: "accepted",
            dispatchId: outcome.dispatchId,
            providerMessageId: outcome.providerMessageId,
            internetMessageId: outcome.internetMessageId,
            providerThreadId: outcome.providerThreadId,
            blockReason: null,
            errorCode: null,
            sentAt: now,
            version: lockedDelivery.version + 1,
            updatedAt: now,
          })
          .where(
            and(
              eq(outboundDeliveries.organizationId, organizationId),
              eq(outboundDeliveries.id, lockedDelivery.id),
            ),
          );

        await applyLockedDomainAcceptedStatsInTx(
          tx,
          lockedDomainHealth,
          organizationId,
          mailbox.domainNormalized,
          now,
          appConfig.defaultDomainDailyCap,
          now,
        );

        await applyAcceptedDeliveryToEnrollmentInTx(
          tx,
          bus,
          organizationId,
          lockedEnrollment,
          lockedDelivery,
          sequence,
          now,
          outcome.providerThreadId,
          outcome.internetMessageId,
          now,
          rng,
        );

        await publishOutboundEvent(
          bus,
          tx,
          organizationId,
          "outbound.delivery.changed",
          lockedDelivery.id,
          {
            id: lockedDelivery.id,
            sequenceId: lockedDelivery.sequenceId,
            enrollmentId: lockedDelivery.enrollmentId,
            stepOrder: lockedDelivery.stepOrder,
            status: "accepted",
          },
          now,
        );
        return;
      }

      if (outcome.status === "uncertain") {
        await tx
          .update(outboundDeliveries)
          .set({
            status: "uncertain",
            dispatchId: outcome.dispatchId,
            errorCode: outcome.errorCode,
            version: lockedDelivery.version + 1,
            updatedAt: now,
          })
          .where(
            and(
              eq(outboundDeliveries.organizationId, organizationId),
              eq(outboundDeliveries.id, lockedDelivery.id),
            ),
          );

        const nextStatus =
          lockedEnrollment.status === "active"
            ? "failed"
            : lockedEnrollment.status;
        const nextVersion = lockedEnrollment.version + 1;
        await tx
          .update(outboundEnrollments)
          .set({
            status: nextStatus,
            haltReason:
              lockedEnrollment.status === "active"
                ? "uncertain_delivery"
                : lockedEnrollment.haltReason,
            haltedAt:
              lockedEnrollment.status === "active"
                ? now
                : lockedEnrollment.haltedAt,
            nextSendAt: null,
            leaseToken: null,
            leaseExpiresAt: null,
            version: nextVersion,
            updatedAt: now,
          })
          .where(
            and(
              eq(outboundEnrollments.organizationId, organizationId),
              eq(outboundEnrollments.id, lockedEnrollment.id),
            ),
          );

        await publishOutboundEvent(
          bus,
          tx,
          organizationId,
          "outbound.delivery.changed",
          lockedDelivery.id,
          {
            id: lockedDelivery.id,
            sequenceId: lockedDelivery.sequenceId,
            enrollmentId: lockedDelivery.enrollmentId,
            stepOrder: lockedDelivery.stepOrder,
            status: "uncertain",
          },
          now,
        );
        await publishOutboundEvent(
          bus,
          tx,
          organizationId,
          "outbound.enrollment.changed",
          lockedEnrollment.id,
          {
            id: lockedEnrollment.id,
            sequenceId: lockedEnrollment.sequenceId,
            status: nextStatus,
            currentStepOrder: lockedEnrollment.currentStepOrder,
            version: nextVersion,
          },
          now,
        );
        return;
      }

      if (outcome.status === "rejected") {
        await tx
          .update(outboundDeliveries)
          .set({
            status: "rejected",
            dispatchId: outcome.dispatchId,
            errorCode: outcome.code,
            version: lockedDelivery.version + 1,
            updatedAt: now,
          })
          .where(
            and(
              eq(outboundDeliveries.organizationId, organizationId),
              eq(outboundDeliveries.id, lockedDelivery.id),
            ),
          );

        const nextStatus =
          lockedEnrollment.status === "active"
            ? "failed"
            : lockedEnrollment.status;
        const nextVersion = lockedEnrollment.version + 1;
        await tx
          .update(outboundEnrollments)
          .set({
            status: nextStatus,
            haltReason:
              lockedEnrollment.status === "active"
                ? outcome.code
                : lockedEnrollment.haltReason,
            haltedAt:
              lockedEnrollment.status === "active"
                ? now
                : lockedEnrollment.haltedAt,
            nextSendAt: null,
            leaseToken: null,
            leaseExpiresAt: null,
            version: nextVersion,
            updatedAt: now,
          })
          .where(
            and(
              eq(outboundEnrollments.organizationId, organizationId),
              eq(outboundEnrollments.id, lockedEnrollment.id),
            ),
          );

        await publishOutboundEvent(
          bus,
          tx,
          organizationId,
          "outbound.delivery.changed",
          lockedDelivery.id,
          {
            id: lockedDelivery.id,
            sequenceId: lockedDelivery.sequenceId,
            enrollmentId: lockedDelivery.enrollmentId,
            stepOrder: lockedDelivery.stepOrder,
            status: "rejected",
          },
          now,
        );
        await publishOutboundEvent(
          bus,
          tx,
          organizationId,
          "outbound.enrollment.changed",
          lockedEnrollment.id,
          {
            id: lockedEnrollment.id,
            sequenceId: lockedEnrollment.sequenceId,
            status: nextStatus,
            currentStepOrder: lockedEnrollment.currentStepOrder,
            version: nextVersion,
          },
          now,
        );
        return;
      }

      // outcome.status === "blocked"
      if (TRANSIENT_OR_SENDER_BLOCK_REASONS.has(outcome.blockReason)) {
        const [freshMailbox] = await tx
          .select({
            nextEligibleSendAt: outboundMailboxes.nextEligibleSendAt,
            minSpacingSeconds: outboundMailboxes.minSpacingSeconds,
          })
          .from(outboundMailboxes)
          .where(
            and(
              eq(outboundMailboxes.organizationId, organizationId),
              eq(outboundMailboxes.id, mailbox.id),
            ),
          )
          .limit(1);

        const deferredAt = computeDeferredSendAt(
          outcome.blockReason,
          now,
          sequence,
          freshMailbox,
        );

        if (lockedDelivery.status === "claimed") {
          await tx
            .update(outboundDeliveries)
            .set({
              status: "approved_queued",
              dispatchId: outcome.dispatchId,
              version: lockedDelivery.version + 1,
              updatedAt: now,
            })
            .where(
              and(
                eq(outboundDeliveries.organizationId, organizationId),
                eq(outboundDeliveries.id, lockedDelivery.id),
              ),
            );
        }

        await tx
          .update(outboundEnrollments)
          .set({
            nextSendAt:
              lockedEnrollment.status === "active"
                ? deferredAt
                : lockedEnrollment.nextSendAt,
            leaseToken: null,
            leaseExpiresAt: null,
            version: lockedEnrollment.version + 1,
            updatedAt: now,
          })
          .where(
            and(
              eq(outboundEnrollments.organizationId, organizationId),
              eq(outboundEnrollments.id, lockedEnrollment.id),
            ),
          );
        return;
      }

      // Terminal / policy block.
      await tx
        .update(outboundDeliveries)
        .set({
          status: "blocked",
          dispatchId: outcome.dispatchId,
          blockReason:
            outcome.blockReason === "enrollment_halted"
              ? "halted_reply"
              : outcome.blockReason,
          version: lockedDelivery.version + 1,
          updatedAt: now,
        })
        .where(
          and(
            eq(outboundDeliveries.organizationId, organizationId),
            eq(outboundDeliveries.id, lockedDelivery.id),
          ),
        );

      let nextEnrollmentStatus = lockedEnrollment.status;
      let nextHaltReason = lockedEnrollment.haltReason;
      let nextHaltedAt = lockedEnrollment.haltedAt;
      if (lockedEnrollment.status === "active") {
        if (outcome.blockReason === "suppressed") {
          nextEnrollmentStatus = "halted_suppressed";
          nextHaltReason = "suppressed";
          nextHaltedAt = now;
        } else {
          nextEnrollmentStatus = "paused";
          nextHaltReason = outcome.blockReason;
        }
      }

      const nextVersion = lockedEnrollment.version + 1;
      await tx
        .update(outboundEnrollments)
        .set({
          status: nextEnrollmentStatus,
          haltReason: nextHaltReason,
          haltedAt: nextHaltedAt,
          nextSendAt: null,
          leaseToken: null,
          leaseExpiresAt: null,
          version: nextVersion,
          updatedAt: now,
        })
        .where(
          and(
            eq(outboundEnrollments.organizationId, organizationId),
            eq(outboundEnrollments.id, lockedEnrollment.id),
          ),
        );

      await publishOutboundEvent(
        bus,
        tx,
        organizationId,
        "outbound.delivery.changed",
        lockedDelivery.id,
        {
          id: lockedDelivery.id,
          sequenceId: lockedDelivery.sequenceId,
          enrollmentId: lockedDelivery.enrollmentId,
          stepOrder: lockedDelivery.stepOrder,
          status: "blocked",
        },
        now,
      );
      await publishOutboundEvent(
        bus,
        tx,
        organizationId,
        "outbound.enrollment.changed",
        lockedEnrollment.id,
        {
          id: lockedEnrollment.id,
          sequenceId: lockedEnrollment.sequenceId,
          status: nextEnrollmentStatus,
          currentStepOrder: lockedEnrollment.currentStepOrder,
          version: nextVersion,
        },
        now,
      );
    },
    { accessMode: "read write" },
  );

  return true;
}
