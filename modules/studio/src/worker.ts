import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNotNull, lte, or, sql } from "drizzle-orm";
import {
  ExecutionAuthorizationPort,
  ObjectStoragePort,
  studioPublisherPortFor,
  type StudioPublicationAssetSnapshot,
  type StudioPublicationReceiptEntry,
  type StudioPublisherAdvanceResult,
  type StudioPublisherMediaAccess,
} from "@owneverything/contracts";
import {
  isSendBarrierBlocked,
  lockRuntimeStateShare,
  scrubSecrets,
  workspaceApprovalRuntimeState,
  type DbExecutor,
  type EventBus,
  type WorkerLoopContext,
  type WorkerLoopDefinition,
  type WorkerLoopWakeContext,
} from "@owneverything/core";
import {
  openStudioAttemptCheckpoint,
  openStudioConnectionCredentials,
  resolveStudioEncryptionKey,
  sealStudioAttemptCheckpoint,
} from "./credentials.ts";
import { computePublicationContentFingerprint } from "./publishing.ts";
import {
  studioAssets,
  studioDestinations,
  studioPublicationAttempts,
  studioPublications,
  studioPublisherConnections,
} from "./schema.ts";
import {
  sanitizeExternalPostId,
  sanitizeExternalPostUrl,
  toStudioDestinationRecord,
  toStudioPublicationRecord,
} from "./shared.ts";

const LEASE_DURATION_MS = 90_000;
const MAX_RETRY_ATTEMPTS = 5;
const MAX_PROCESSING_AGE_MS = 24 * 60 * 60 * 1000;
const WORKER_ACTOR = { kind: "service" as const, id: "studio.publish.worker" };

function stablePublicationIdempotencyKey(publicationId: string): string {
  return `studio:pub:${publicationId}`;
}

function appendSanitizedReceipt(
  existing: readonly StudioPublicationReceiptEntry[],
  entry: StudioPublicationReceiptEntry,
  extraSecrets: readonly string[] = [],
): StudioPublicationReceiptEntry[] {
  const sanitized: StudioPublicationReceiptEntry = {
    ...entry,
    ...(entry.detail
      ? { detail: scrubSecrets(entry.detail, extraSecrets).slice(0, 500) }
      : {}),
  };
  return [...existing, sanitized].slice(-50);
}

function createMediaAccess(
  ports: WorkerLoopContext["ports"],
): StudioPublisherMediaAccess {
  return {
    async presignAssetGet(
      asset: StudioPublicationAssetSnapshot,
      expiresInSeconds = 900,
    ) {
      const storage = ports.get(ObjectStoragePort);
      if (!storage) {
        throw new Error("Object storage port is not configured");
      }
      return storage.createPresignedGet({
        key: asset.storageKey,
        versionId: asset.storageVersionId,
        expiresInSeconds,
        responseContentType: asset.mimeType,
      });
    },
    async openAssetStream(
      asset: StudioPublicationAssetSnapshot,
      range?: { start: number; end?: number },
    ) {
      const storage = ports.get(ObjectStoragePort);
      if (!storage) {
        throw new Error("Object storage port is not configured");
      }
      const res = await storage.openReadStream({
        key: asset.storageKey,
        versionId: asset.storageVersionId,
        ...(range ? { range } : {}),
      });
      return res.stream;
    },
  };
}

type DispatchGateResult =
  | { ok: true }
  | { ok: false; errorCode: string; reason: string };

async function verifyPublicationDispatchGateInTx(
  tx: DbExecutor,
  ctx: WorkerLoopContext,
  pub: typeof studioPublications.$inferSelect,
  dest: typeof studioDestinations.$inferSelect | null,
  conn: typeof studioPublisherConnections.$inferSelect | null,
): Promise<DispatchGateResult> {
  if (!conn || conn.status !== "active") {
    return {
      ok: false,
      errorCode: "connection_inactive",
      reason: `Publisher connection is ${conn?.status ?? "missing"}; dispatch blocked`,
    };
  }
  if (conn.authorizationGeneration !== pub.authorizationGeneration) {
    return {
      ok: false,
      errorCode: "authorization_generation_changed",
      reason:
        "Publisher connection credentials or account changed since approval; re-prepare and re-approve required",
    };
  }
  if (!dest || !dest.enabled || dest.status !== "active") {
    return {
      ok: false,
      errorCode: "destination_disabled",
      reason:
        "Target Studio destination is disabled or inactive; dispatch blocked",
    };
  }
  if (
    dest.externalChannelId !== pub.pinnedExternalChannelId ||
    conn.externalAccountId !== pub.pinnedExternalAccountId
  ) {
    return {
      ok: false,
      errorCode: "destination_pin_mismatch",
      reason:
        "Destination channel or account identity no longer matches the approved publication pin",
    };
  }
  if (!pub.executionAuthorizationId) {
    return {
      ok: false,
      errorCode: "execution_authorization_missing",
      reason:
        "Publication is missing a mandatory ExecutionAuthorization record; refusing dispatch",
    };
  }
  const authPort = ctx.ports.get(ExecutionAuthorizationPort);
  if (!authPort) {
    return {
      ok: false,
      errorCode: "authorization_port_missing",
      reason:
        "ExecutionAuthorizationPort is unavailable; refusing external publish",
    };
  }
  const verified = await authPort.verifyInTx(tx, {
    organizationId: ctx.organizationId,
    executionAuthorizationId: pub.executionAuthorizationId,
    action: "studio.publication.queue",
    expectedTargetRecordRef: {
      module: "studio",
      type: "publication",
      id: pub.id,
    },
    requireBinding: true,
  });
  if (!verified.ok) {
    return {
      ok: false,
      errorCode: "authorization_revoked",
      reason: verified.reason,
    };
  }
  const pinnedFp = verified.factsJson?.["contentFingerprint"];
  if (typeof pinnedFp !== "string" || pinnedFp !== pub.contentFingerprint) {
    return {
      ok: false,
      errorCode: "fingerprint_mismatch",
      reason:
        "Publication content fingerprint is missing or does not match approved authorization",
    };
  }
  const approvedDryRun = verified.factsJson?.["dryRunOnly"];
  if (typeof approvedDryRun !== "boolean") {
    return {
      ok: false,
      errorCode: "dry_run_fact_missing",
      reason:
        "Approved execution authorization is missing the frozen dryRunOnly fact; refusing dispatch",
    };
  }
  const snapshotDryRun = pub.payloadSnapshotJson.dryRunOnly === true;
  if ((approvedDryRun || snapshotDryRun) && !dest.dryRunOnly) {
    return {
      ok: false,
      errorCode: "dry_run_mode_drift",
      reason:
        "Publication was approved for dry-run only, but destination is now live; prepare and approve a fresh live publication",
    };
  }
  const recomputedFingerprint = computePublicationContentFingerprint({
    destinationId: dest.id,
    pinnedExternalAccountId: conn.externalAccountId,
    pinnedExternalChannelId: dest.externalChannelId,
    dryRunOnly: snapshotDryRun,
    authorizationGeneration: pub.authorizationGeneration,
    schedulingMode: pub.schedulingMode,
    scheduledFor: pub.scheduledFor?.toISOString() ?? null,
    timeZone: pub.timeZone,
    payloadSnapshot: pub.payloadSnapshotJson,
  });
  if (recomputedFingerprint !== pub.contentFingerprint) {
    return {
      ok: false,
      errorCode: "snapshot_integrity_mismatch",
      reason:
        "Publication frozen snapshot or destination pin failed SHA-256 integrity verification",
    };
  }
  return { ok: true };
}

export function createStudioPublishWorkerLoop(options: {
  bus: EventBus;
  encryptionKey?: string | undefined;
}): WorkerLoopDefinition {
  const { bus, encryptionKey } = options;

  async function nextWakeAt(
    ctx: WorkerLoopWakeContext,
  ): Promise<Date | null> {
    const candidates: Date[] = [];

    // Respect Emergency Pause so paused workspaces do not hot-poll overdue publications.
    const [runtimeState] = await ctx.db
      .select({
        emergencyPausedAt: workspaceApprovalRuntimeState.emergencyPausedAt,
      })
      .from(workspaceApprovalRuntimeState)
      .where(eq(workspaceApprovalRuntimeState.organizationId, ctx.organizationId))
      .limit(1);

    if (!runtimeState?.emergencyPausedAt) {
      const [nextDuePub] = await ctx.db
        .select({
          dueAt: sql<Date | string | null>`min(coalesce(${studioPublications.nextAttemptAt}, ${studioPublications.scheduledFor}, ${studioPublications.createdAt}))`,
        })
        .from(studioPublications)
        .where(
          and(
            eq(studioPublications.organizationId, ctx.organizationId),
            inArray(studioPublications.status, [
              "queued",
              "scheduled",
              "processing",
            ]),
          ),
        );
      if (nextDuePub?.dueAt) {
        candidates.push(
          nextDuePub.dueAt instanceof Date
            ? nextDuePub.dueAt
            : new Date(nextDuePub.dueAt),
        );
      }

      const [nextLease] = await ctx.db
        .select({
          leaseAt: sql<Date | string | null>`min(${studioPublications.leaseExpiresAt})`,
        })
        .from(studioPublications)
        .where(
          and(
            eq(studioPublications.organizationId, ctx.organizationId),
            eq(studioPublications.status, "dispatching"),
            isNotNull(studioPublications.leaseExpiresAt),
          ),
        );
      if (nextLease?.leaseAt) {
        candidates.push(
          nextLease.leaseAt instanceof Date
            ? nextLease.leaseAt
            : new Date(nextLease.leaseAt),
        );
      }
    }

    const [nextPendingAsset] = await ctx.db
      .select({
        expAt: sql<Date | string | null>`min(${studioAssets.expiresAt})`,
      })
      .from(studioAssets)
      .where(
        and(
          eq(studioAssets.organizationId, ctx.organizationId),
          eq(studioAssets.status, "pending"),
          isNotNull(studioAssets.expiresAt),
        ),
      );
    if (nextPendingAsset?.expAt) {
      candidates.push(
        nextPendingAsset.expAt instanceof Date
          ? nextPendingAsset.expAt
          : new Date(nextPendingAsset.expAt),
      );
    }

    if (candidates.length === 0) return null;
    candidates.sort((a, b) => a.getTime() - b.getTime());
    return candidates[0]!;
  }

  async function sweepExpiredPendingUploads(
    ctx: WorkerLoopContext,
  ): Promise<boolean> {
    const now = new Date();
    const expired = await ctx.db
      .select()
      .from(studioAssets)
      .where(
        and(
          eq(studioAssets.organizationId, ctx.organizationId),
          eq(studioAssets.status, "pending"),
          isNotNull(studioAssets.expiresAt),
          lte(studioAssets.expiresAt, now),
        ),
      )
      .limit(10);
    if (expired.length === 0) return false;

    const storage = ctx.ports.get(ObjectStoragePort);
    for (const row of expired) {
      await ctx.db
        .update(studioAssets)
        .set({
          status: "deleted",
          version: row.version + 1,
          updatedAt: now,
        })
        .where(
          and(
            eq(studioAssets.organizationId, ctx.organizationId),
            eq(studioAssets.id, row.id),
            eq(studioAssets.status, "pending"),
          ),
        );
      if (storage) {
        await storage.deleteObject({ key: row.storageKey }).catch(() => {});
      }
    }
    return true;
  }

  async function reconcileExpiredLease(
    ctx: WorkerLoopContext,
  ): Promise<boolean> {
    const now = new Date();
    const newLeaseToken = randomUUID();
    const newLeaseExpiresAt = new Date(now.getTime() + LEASE_DURATION_MS);

    const claimed = await ctx.db.transaction(async (tx) => {
      // Lock runtime state in SHARE mode before checking Emergency Pause to close the direct_human pause race.
      await lockRuntimeStateShare(tx, ctx.organizationId);
      const [liveState] = await tx
        .select({
          emergencyPausedAt: workspaceApprovalRuntimeState.emergencyPausedAt,
        })
        .from(workspaceApprovalRuntimeState)
        .where(
          eq(workspaceApprovalRuntimeState.organizationId, ctx.organizationId),
        )
        .limit(1);
      if (liveState?.emergencyPausedAt) {
        return null;
      }

      const [stale] = await tx
        .select()
        .from(studioPublications)
        .where(
          and(
            eq(studioPublications.organizationId, ctx.organizationId),
            eq(studioPublications.status, "dispatching"),
            isNotNull(studioPublications.leaseExpiresAt),
            lte(studioPublications.leaseExpiresAt, now),
          ),
        )
        .orderBy(asc(studioPublications.leaseExpiresAt))
        .for("update", { skipLocked: true })
        .limit(1);
      if (!stale) return null;

      await tx
        .update(studioPublications)
        .set({
          leaseToken: newLeaseToken,
          leaseExpiresAt: newLeaseExpiresAt,
          updatedAt: now,
        })
        .where(
          and(
            eq(studioPublications.organizationId, ctx.organizationId),
            eq(studioPublications.id, stale.id),
          ),
        );

      const [dest] = await tx
        .select()
        .from(studioDestinations)
        .where(
          and(
            eq(studioDestinations.organizationId, ctx.organizationId),
            eq(studioDestinations.id, stale.destinationId),
          ),
        )
        .limit(1);
      const [conn] = await tx
        .select()
        .from(studioPublisherConnections)
        .where(
          and(
            eq(studioPublisherConnections.organizationId, ctx.organizationId),
            eq(studioPublisherConnections.id, stale.connectionId),
          ),
        )
        .limit(1);
      const [attempt] = await tx
        .select()
        .from(studioPublicationAttempts)
        .where(
          and(
            eq(studioPublicationAttempts.organizationId, ctx.organizationId),
            eq(studioPublicationAttempts.publicationId, stale.id),
          ),
        )
        .orderBy(desc(studioPublicationAttempts.attemptNumber))
        .limit(1);

      const gate = await verifyPublicationDispatchGateInTx(
        tx,
        ctx,
        stale,
        dest ?? null,
        conn ?? null,
      );

      return {
        pub: stale,
        dest: dest ?? null,
        conn: conn ?? null,
        attempt: attempt ?? null,
        gate,
      };
    });

    if (!claimed) return false;

    const { pub, dest, conn, attempt, gate } = claimed;
    const adapter = conn
      ? ctx.ports.get(studioPublisherPortFor(conn.provider))
      : undefined;

    let reconciledOutcome:
      | {
          status: "published";
          externalPostId: string | null;
          externalPostUrl: string | null;
          detail: string;
        }
      | {
          status: "scheduled_in_provider";
          externalPostId: string | null;
          externalPostUrl: string | null;
          detail: string;
        }
      | {
          status: "requires_user_action";
          externalPostId: string | null;
          externalPostUrl: string | null;
          detail: string;
        }
      | { status: "failed"; errorCode: string; detail: string }
      | { status: "processing"; nextPollAt: Date; detail: string }
      | { status: "uncertain"; errorCode: string; detail: string };

    if (!gate.ok) {
      // Never decrypt credentials or call reconcile() when connection/destination/authorization is revoked or drifted.
      reconciledOutcome = {
        status: "uncertain",
        errorCode: `reconcile_blocked_${gate.errorCode}`,
        detail: `Automatic lease reconciliation skipped (${gate.reason}); verify external delivery manually.`,
      };
    } else if (!conn || !dest || !adapter || !adapter.reconcile) {
      reconciledOutcome = {
        status: "uncertain",
        errorCode: "lease_expired_no_reconcile",
        detail:
          "Worker lease expired during dispatch and publisher does not support automatic reconciliation; manual review required.",
      };
    } else {
      let secretValues: string[] = [];
      try {
        const key = resolveStudioEncryptionKey(encryptionKey);
        const credentials = openStudioConnectionCredentials(
          conn.credentialsEncrypted,
          key,
          {
            organizationId: ctx.organizationId,
            connectionId: conn.id,
            secretVersion: conn.secretVersion,
          },
        );
        secretValues = Object.values(credentials);
        const checkpoint = attempt?.checkpointEncrypted
          ? openStudioAttemptCheckpoint(attempt.checkpointEncrypted, key, {
              organizationId: ctx.organizationId,
              publicationId: pub.id,
              attemptId: attempt.id,
            })
          : null;
        const res = await adapter.reconcile({
          organizationId: ctx.organizationId,
          publication: toStudioPublicationRecord(pub),
          destination: toStudioDestinationRecord(dest),
          connection: {
            id: conn.id,
            provider: conn.provider,
            baseUrl: conn.baseUrl,
            externalAccountId: conn.externalAccountId,
            credentials,
            metadata: (conn.metadataJson ?? {}) as Record<string, unknown>,
          },
          idempotencyKey:
            attempt?.idempotencyKey ?? stablePublicationIdempotencyKey(pub.id),
          checkpoint,
          signal: ctx.signal,
        });
        if (res.outcome === "published") {
          reconciledOutcome = {
            status: "published",
            externalPostId: sanitizeExternalPostId(
              res.externalPostId,
              secretValues,
            ),
            externalPostUrl: sanitizeExternalPostUrl(
              res.externalPostUrl,
              secretValues,
            ),
            detail: scrubSecrets(
              res.detail ?? "Recovered via reconcile()",
              secretValues,
            ),
          };
        } else if (res.outcome === "scheduled_in_provider") {
          reconciledOutcome = {
            status: "scheduled_in_provider",
            externalPostId: sanitizeExternalPostId(
              res.externalPostId,
              secretValues,
            ),
            externalPostUrl: sanitizeExternalPostUrl(
              res.externalPostUrl,
              secretValues,
            ),
            detail: scrubSecrets(
              res.detail ?? "Recovered via reconcile(): scheduled in provider",
              secretValues,
            ),
          };
        } else if (res.outcome === "requires_user_action") {
          reconciledOutcome = {
            status: "requires_user_action",
            externalPostId: sanitizeExternalPostId(
              res.externalPostId,
              secretValues,
            ),
            externalPostUrl: sanitizeExternalPostUrl(
              res.externalPostUrl,
              secretValues,
            ),
            detail: scrubSecrets(res.detail, secretValues),
          };
        } else if (res.outcome === "not_published") {
          reconciledOutcome = {
            status: "failed",
            errorCode: "reconciled_not_published",
            detail: scrubSecrets(
              res.detail ??
                "Crash recovery confirmed external post did not occur",
              secretValues,
            ),
          };
        } else if (res.outcome === "still_processing") {
          reconciledOutcome = {
            status: "processing",
            nextPollAt: res.nextPollAt,
            detail: scrubSecrets(
              res.detail ?? "Crash recovery: still processing remotely",
              secretValues,
            ),
          };
        } else {
          reconciledOutcome = {
            status: "uncertain",
            errorCode: "reconcile_uncertain",
            detail: scrubSecrets(res.detail, secretValues),
          };
        }
      } catch (err) {
        reconciledOutcome = {
          status: "uncertain",
          errorCode: "reconcile_error",
          detail: scrubSecrets(
            err instanceof Error
              ? err.message
              : "Reconcile error after lease expiry",
            secretValues,
          ).slice(0, 400),
        };
      }
    }

    const doneAt = new Date();
    await ctx.db.transaction(async (tx) => {
      const [current] = await tx
        .select()
        .from(studioPublications)
        .where(
          and(
            eq(studioPublications.organizationId, ctx.organizationId),
            eq(studioPublications.id, pub.id),
            eq(studioPublications.leaseToken, newLeaseToken),
          ),
        )
        .for("update");
      if (!current) return;

      const hasExternalMeta =
        reconciledOutcome.status === "published" ||
        reconciledOutcome.status === "scheduled_in_provider" ||
        reconciledOutcome.status === "requires_user_action";

      const receipts = appendSanitizedReceipt(current.receiptsJson ?? [], {
        at: doneAt.toISOString(),
        event: `lease_recovery:${reconciledOutcome.status}`,
        detail: reconciledOutcome.detail,
        ...(reconciledOutcome.status === "published" ||
        reconciledOutcome.status === "scheduled_in_provider" ||
        reconciledOutcome.status === "requires_user_action"
          ? {
              externalPostId: reconciledOutcome.externalPostId,
              externalPostUrl: reconciledOutcome.externalPostUrl,
            }
          : {}),
      });

      const [updated] = await tx
        .update(studioPublications)
        .set({
          status: reconciledOutcome.status,
          leaseToken: null,
          leaseExpiresAt: null,
          nextAttemptAt:
            reconciledOutcome.status === "processing"
              ? reconciledOutcome.nextPollAt
              : null,
          ...(reconciledOutcome.status === "published"
            ? {
                externalPostId: reconciledOutcome.externalPostId,
                externalPostUrl: reconciledOutcome.externalPostUrl,
                publishedAt: doneAt,
                lastErrorCode: null,
                lastErrorSummary: null,
              }
            : reconciledOutcome.status === "scheduled_in_provider" ||
                reconciledOutcome.status === "requires_user_action"
              ? {
                  externalPostId: reconciledOutcome.externalPostId,
                  externalPostUrl: reconciledOutcome.externalPostUrl,
                  lastErrorCode: null,
                  lastErrorSummary: null,
                }
              : reconciledOutcome.status === "failed" ||
                  reconciledOutcome.status === "uncertain"
                ? {
                    lastErrorCode: reconciledOutcome.errorCode,
                    lastErrorSummary: reconciledOutcome.detail.slice(0, 400),
                  }
                : {}),
          receiptsJson: receipts,
          version: current.version + 1,
          updatedBy: WORKER_ACTOR.id,
          updatedAt: doneAt,
        })
        .where(
          and(
            eq(studioPublications.organizationId, ctx.organizationId),
            eq(studioPublications.id, current.id),
            eq(studioPublications.leaseToken, newLeaseToken),
          ),
        )
        .returning();

      if (attempt) {
        await tx
          .update(studioPublicationAttempts)
          .set({
            status: hasExternalMeta
              ? "succeeded"
              : reconciledOutcome.status === "uncertain"
                ? "uncertain"
                : reconciledOutcome.status === "failed"
                  ? "failed"
                  : "running",
            finishedAt:
              reconciledOutcome.status === "processing" ? null : doneAt,
            errorCode:
              reconciledOutcome.status === "failed" ||
              reconciledOutcome.status === "uncertain"
                ? reconciledOutcome.errorCode
                : null,
          })
          .where(
            and(
              eq(studioPublicationAttempts.organizationId, ctx.organizationId),
              eq(studioPublicationAttempts.id, attempt.id),
            ),
          );
      }

      if (updated) {
        const eventType =
          updated.status === "published"
            ? "studio.publication.published"
            : updated.status === "uncertain"
              ? "studio.publication.uncertain"
              : updated.status === "failed"
                ? "studio.publication.failed"
                : "studio.publication.changed";
        await bus.publish(
          {
            id: randomUUID(),
            type: eventType,
            organizationId: ctx.organizationId,
            actor: WORKER_ACTOR,
            aggregateId: updated.id,
            occurredAt: doneAt.toISOString(),
            payload:
              eventType === "studio.publication.published"
                ? {
                    id: updated.id,
                    draftId: updated.draftId,
                    destinationId: updated.destinationId,
                    externalPostId: updated.externalPostId,
                    version: updated.version,
                  }
                : eventType === "studio.publication.failed" ||
                    eventType === "studio.publication.uncertain"
                  ? {
                      id: updated.id,
                      draftId: updated.draftId,
                      destinationId: updated.destinationId,
                      errorCode: updated.lastErrorCode,
                      version: updated.version,
                    }
                  : {
                      id: updated.id,
                      draftId: updated.draftId,
                      destinationId: updated.destinationId,
                      status: updated.status,
                      version: updated.version,
                    },
          },
          { tx },
        );
      }
    });

    return true;
  }

  async function runOnce(ctx: WorkerLoopContext): Promise<boolean> {
    if (ctx.signal.aborted) return false;

    // 1. Clean up any expired pending upload reservations.
    await sweepExpiredPendingUploads(ctx);

    // 2. ADR 0086 Send Barrier check (fail-closed).
    if (await isSendBarrierBlocked(ctx.db, ctx.organizationId)) {
      return false;
    }

    // 3. Fast pre-check for Emergency Pause across ALL execution bases.
    const [runtimeState] = await ctx.db
      .select({
        emergencyPausedAt: workspaceApprovalRuntimeState.emergencyPausedAt,
      })
      .from(workspaceApprovalRuntimeState)
      .where(eq(workspaceApprovalRuntimeState.organizationId, ctx.organizationId))
      .limit(1);
    if (runtimeState?.emergencyPausedAt) {
      return false;
    }

    // 4. Reconcile any crashed/expired dispatching lease before claiming new work.
    if (await reconcileExpiredLease(ctx)) {
      return true;
    }

    // 5. Claim one due queued/scheduled/processing publication.
    const now = new Date();
    const leaseToken = randomUUID();
    const leaseExpiresAt = new Date(now.getTime() + LEASE_DURATION_MS);

    type ClaimResult =
      | { kind: "none" }
      | { kind: "settled" }
      | {
          kind: "dispatch";
          pub: typeof studioPublications.$inferSelect;
          dest: typeof studioDestinations.$inferSelect;
          conn: typeof studioPublisherConnections.$inferSelect;
          attemptId: string;
          idempotencyKey: string;
          checkpointEncrypted: string | null;
          wasProcessing: boolean;
        };

    const claim = await ctx.db.transaction<ClaimResult>(async (tx) => {
      // Lock runtime state in SHARE mode before checking Emergency Pause (closes direct_human pause race).
      await lockRuntimeStateShare(tx, ctx.organizationId);
      const [liveState] = await tx
        .select({
          emergencyPausedAt: workspaceApprovalRuntimeState.emergencyPausedAt,
        })
        .from(workspaceApprovalRuntimeState)
        .where(
          eq(workspaceApprovalRuntimeState.organizationId, ctx.organizationId),
        )
        .limit(1);
      if (liveState?.emergencyPausedAt) {
        return { kind: "none" };
      }

      const [pub] = await tx
        .select()
        .from(studioPublications)
        .where(
          and(
            eq(studioPublications.organizationId, ctx.organizationId),
            inArray(studioPublications.status, [
              "queued",
              "scheduled",
              "processing",
            ]),
            or(
              lte(studioPublications.nextAttemptAt, now),
              and(
                sql`${studioPublications.nextAttemptAt} is null`,
                or(
                  sql`${studioPublications.scheduledFor} is null`,
                  lte(studioPublications.scheduledFor, now),
                ),
              ),
            ),
          ),
        )
        .orderBy(
          asc(
            sql`coalesce(${studioPublications.nextAttemptAt}, ${studioPublications.scheduledFor}, ${studioPublications.createdAt})`,
          ),
        )
        .for("update", { skipLocked: true })
        .limit(1);
      if (!pub) return { kind: "none" };

      const [dest] = await tx
        .select()
        .from(studioDestinations)
        .where(
          and(
            eq(studioDestinations.organizationId, ctx.organizationId),
            eq(studioDestinations.id, pub.destinationId),
          ),
        )
        .limit(1);
      const [conn] = await tx
        .select()
        .from(studioPublisherConnections)
        .where(
          and(
            eq(studioPublisherConnections.organizationId, ctx.organizationId),
            eq(studioPublisherConnections.id, pub.connectionId),
          ),
        )
        .limit(1);

      const failInTx = async (
        errorCode: string,
        errorSummary: string,
        targetStatus: "failed" | "uncertain" = "failed",
      ) => {
        const receipts = appendSanitizedReceipt(pub.receiptsJson ?? [], {
          at: now.toISOString(),
          event: targetStatus === "uncertain" ? "uncertain" : "blocked",
          detail: errorSummary,
        });
        const [updated] = await tx
          .update(studioPublications)
          .set({
            status: targetStatus,
            nextAttemptAt: null,
            leaseToken: null,
            leaseExpiresAt: null,
            lastErrorCode: errorCode,
            lastErrorSummary: errorSummary.slice(0, 400),
            receiptsJson: receipts,
            version: pub.version + 1,
            updatedBy: WORKER_ACTOR.id,
            updatedAt: now,
          })
          .where(
            and(
              eq(studioPublications.organizationId, ctx.organizationId),
              eq(studioPublications.id, pub.id),
            ),
          )
          .returning();
        if (updated) {
          await bus.publish(
            {
              id: randomUUID(),
              type:
                targetStatus === "uncertain"
                  ? "studio.publication.uncertain"
                  : "studio.publication.failed",
              organizationId: ctx.organizationId,
              actor: WORKER_ACTOR,
              aggregateId: updated.id,
              occurredAt: now.toISOString(),
              payload: {
                id: updated.id,
                draftId: updated.draftId,
                destinationId: updated.destinationId,
                errorCode,
                version: updated.version,
              },
            },
            { tx },
          );
        }
        return { kind: "settled" as const };
      };

      const wasProcessing = pub.status === "processing";
      const gate = await verifyPublicationDispatchGateInTx(
        tx,
        ctx,
        pub,
        dest ?? null,
        conn ?? null,
      );
      if (!gate.ok) {
        // If already accepted remotely (processing), park as uncertain instead of failed so we don't imply non-delivery.
        return failInTx(
          gate.errorCode,
          gate.reason,
          wasProcessing ? "uncertain" : "failed",
        );
      }

      const adapter = ctx.ports.get(studioPublisherPortFor(conn!.provider));
      if (!adapter) {
        return failInTx(
          "adapter_missing",
          `Studio publisher adapter for "${conn!.provider}" is not registered`,
          wasProcessing ? "uncertain" : "failed",
        );
      }

      // Dry-run safety gate: validate preflight and settle with ZERO external HTTP calls!
      if (dest!.dryRunOnly) {
        const storage = ctx.ports.get(ObjectStoragePort);
        const preflight = adapter.preflight({
          destination: toStudioDestinationRecord(dest!),
          schedulingMode: pub.schedulingMode,
          scheduledFor: pub.scheduledFor?.toISOString() ?? null,
          payload: pub.payloadSnapshotJson,
          storageCapabilities: storage?.capabilities ?? null,
        });
        if (!preflight.ok) {
          return failInTx(
            "dry_run_preflight_failed",
            preflight.errors.join("; "),
          );
        }
        const receipts = appendSanitizedReceipt(pub.receiptsJson ?? [], {
          at: now.toISOString(),
          event: "dry_run_succeeded",
          detail:
            "Destination is in dryRunOnly mode; validated snapshot and authorization with zero external requests.",
        });
        const [updated] = await tx
          .update(studioPublications)
          .set({
            status: "dry_run_succeeded",
            nextAttemptAt: null,
            leaseToken: null,
            leaseExpiresAt: null,
            receiptsJson: receipts,
            lastErrorCode: null,
            lastErrorSummary: null,
            version: pub.version + 1,
            updatedBy: WORKER_ACTOR.id,
            updatedAt: now,
          })
          .where(
            and(
              eq(studioPublications.organizationId, ctx.organizationId),
              eq(studioPublications.id, pub.id),
            ),
          )
          .returning();
        if (updated) {
          await bus.publish(
            {
              id: randomUUID(),
              type: "studio.publication.changed",
              organizationId: ctx.organizationId,
              actor: WORKER_ACTOR,
              aggregateId: updated.id,
              occurredAt: now.toISOString(),
              payload: {
                id: updated.id,
                draftId: updated.draftId,
                destinationId: updated.destinationId,
                status: updated.status,
                version: updated.version,
              },
            },
            { tx },
          );
        }
        return { kind: "settled" };
      }

      // Acquire lease + create/resume attempt record with one stable publication-scoped idempotency key.
      const idempotencyKey = stablePublicationIdempotencyKey(pub.id);
      let attemptId: string;
      let checkpointEncrypted: string | null = null;
      let nextAttemptCount = pub.attemptCount;

      if (wasProcessing) {
        const [existingAttempt] = await tx
          .select()
          .from(studioPublicationAttempts)
          .where(
            and(
              eq(studioPublicationAttempts.organizationId, ctx.organizationId),
              eq(studioPublicationAttempts.publicationId, pub.id),
            ),
          )
          .orderBy(desc(studioPublicationAttempts.attemptNumber))
          .limit(1);
        if (existingAttempt) {
          if (
            now.getTime() - existingAttempt.startedAt.getTime() >
            MAX_PROCESSING_AGE_MS
          ) {
            await tx
              .update(studioPublicationAttempts)
              .set({
                status: "uncertain",
                finishedAt: now,
                errorCode: "processing_timed_out",
              })
              .where(
                and(
                  eq(
                    studioPublicationAttempts.organizationId,
                    ctx.organizationId,
                  ),
                  eq(studioPublicationAttempts.id, existingAttempt.id),
                ),
              );
            return failInTx(
              "processing_timed_out",
              "Asynchronous publication exceeded maximum processing duration (24h); reconcile or confirm status manually",
              "uncertain",
            );
          }
          attemptId = existingAttempt.id;
          checkpointEncrypted = existingAttempt.checkpointEncrypted;
        } else {
          return failInTx(
            "processing_attempt_missing",
            "Processing publication is missing its attempt checkpoint; reconcile manually",
            "uncertain",
          );
        }
      } else {
        attemptId = randomUUID();
        nextAttemptCount = pub.attemptCount + 1;
        await tx.insert(studioPublicationAttempts).values({
          organizationId: ctx.organizationId,
          id: attemptId,
          publicationId: pub.id,
          attemptNumber: nextAttemptCount,
          status: "running",
          checkpointEncrypted: null,
          idempotencyKey,
          startedAt: now,
        });
      }

      const [claimedPub] = await tx
        .update(studioPublications)
        .set({
          status: "dispatching",
          attemptCount: nextAttemptCount,
          leaseToken,
          leaseExpiresAt,
          version: pub.version + 1,
          updatedBy: WORKER_ACTOR.id,
          updatedAt: now,
        })
        .where(
          and(
            eq(studioPublications.organizationId, ctx.organizationId),
            eq(studioPublications.id, pub.id),
          ),
        )
        .returning();

      return {
        kind: "dispatch",
        pub: claimedPub!,
        dest: dest!,
        conn: conn!,
        attemptId,
        idempotencyKey,
        checkpointEncrypted,
        wasProcessing,
      };
    });

    if (claim.kind === "none") return false;
    if (claim.kind === "settled") return true;

    // 6. Prepare credentials/checkpoint and execute adapter.advance() OUTSIDE any database transaction.
    const {
      pub,
      dest,
      conn,
      attemptId,
      idempotencyKey,
      checkpointEncrypted,
      wasProcessing,
    } = claim;
    const adapter = ctx.ports.get(studioPublisherPortFor(conn.provider))!;

    let key: Buffer | null = null;
    let secretValues: string[] = [];
    let result: StudioPublisherAdvanceResult;

    // Pre-dispatch setup inside try/catch so decryption or missing storage fails cleanly as pre-send terminal_error!
    let credentials: Record<string, string> | null = null;
    let checkpoint: Record<string, unknown> | null = null;
    let preDispatchFailure: StudioPublisherAdvanceResult | null = null;

    try {
      key = resolveStudioEncryptionKey(encryptionKey);
      credentials = openStudioConnectionCredentials(
        conn.credentialsEncrypted,
        key,
        {
          organizationId: ctx.organizationId,
          connectionId: conn.id,
          secretVersion: conn.secretVersion,
        },
      );
      secretValues = Object.values(credentials);
      checkpoint = checkpointEncrypted
        ? openStudioAttemptCheckpoint(checkpointEncrypted, key, {
            organizationId: ctx.organizationId,
            publicationId: pub.id,
            attemptId,
          })
        : null;
      if (
        !wasProcessing &&
        pub.payloadSnapshotJson.assets.length > 0 &&
        !ctx.ports.get(ObjectStoragePort)
      ) {
        preDispatchFailure = {
          outcome: "terminal_error",
          errorCode: "storage_port_missing",
          errorSummary:
            "ObjectStoragePort is not configured on this host; cannot sign media assets for dispatch",
        };
      }
    } catch (err) {
      preDispatchFailure = {
        outcome: wasProcessing ? "uncertain" : "terminal_error",
        errorCode: "credential_decryption_failed",
        errorSummary: scrubSecrets(
          err instanceof Error
            ? err.message
            : "Failed to decrypt publisher connection credentials",
          secretValues,
        ).slice(0, 400),
      };
    }

    if (preDispatchFailure) {
      result = preDispatchFailure;
    } else {
      const renewLease = async () => {
        await ctx.db
          .update(studioPublications)
          .set({
            leaseExpiresAt: new Date(Date.now() + LEASE_DURATION_MS),
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(studioPublications.organizationId, ctx.organizationId),
              eq(studioPublications.id, pub.id),
              eq(studioPublications.leaseToken, leaseToken),
            ),
          );
      };

      const heartbeat = setInterval(() => {
        void renewLease().catch(() => {});
      }, 30_000);
      heartbeat.unref?.();

      try {
        result = await adapter.advance({
          organizationId: ctx.organizationId,
          publication: toStudioPublicationRecord(pub),
          destination: toStudioDestinationRecord(dest),
          connection: {
            id: conn.id,
            provider: conn.provider,
            baseUrl: conn.baseUrl,
            externalAccountId: conn.externalAccountId,
            credentials: credentials!,
            metadata: (conn.metadataJson ?? {}) as Record<string, unknown>,
          },
          attemptId,
          idempotencyKey,
          checkpoint,
          media: createMediaAccess(ctx.ports),
          signal: ctx.signal,
          renewLease,
        });
      } catch (err) {
        result = {
          outcome: "uncertain",
          errorCode: "adapter_threw",
          errorSummary: scrubSecrets(
            err instanceof Error ? err.message : "Publisher adapter threw",
            secretValues,
          ).slice(0, 400),
        };
      } finally {
        clearInterval(heartbeat);
      }
    }

    // 7. Persist outcome in a short commit tx guarded by leaseToken.
    const doneAt = new Date();
    await ctx.db.transaction(async (tx) => {
      const [current] = await tx
        .select()
        .from(studioPublications)
        .where(
          and(
            eq(studioPublications.organizationId, ctx.organizationId),
            eq(studioPublications.id, pub.id),
            eq(studioPublications.leaseToken, leaseToken),
          ),
        )
        .for("update");

      if (!current) {
        // Lease changed while advance() was in flight — never silently drop a real provider outcome!
        const [latestPub] = await tx
          .select()
          .from(studioPublications)
          .where(
            and(
              eq(studioPublications.organizationId, ctx.organizationId),
              eq(studioPublications.id, pub.id),
            ),
          )
          .for("update");

        const latePostId =
          result.outcome === "published" ||
          result.outcome === "scheduled_in_provider" ||
          result.outcome === "requires_user_action"
            ? sanitizeExternalPostId(result.externalPostId, secretValues)
            : null;
        const latePostUrl =
          result.outcome === "published" ||
          result.outcome === "scheduled_in_provider" ||
          result.outcome === "requires_user_action"
            ? sanitizeExternalPostUrl(result.externalPostUrl, secretValues)
            : null;

        await tx
          .update(studioPublicationAttempts)
          .set({
            status:
              result.outcome === "published" ||
              result.outcome === "scheduled_in_provider" ||
              result.outcome === "requires_user_action"
                ? "succeeded"
                : result.outcome === "uncertain"
                  ? "uncertain"
                  : "failed",
            finishedAt: doneAt,
            errorCode:
              result.outcome === "retryable_error" ||
              result.outcome === "terminal_error" ||
              result.outcome === "uncertain"
                ? result.errorCode
                : "lease_lost_after_outcome",
          })
          .where(
            and(
              eq(studioPublicationAttempts.organizationId, ctx.organizationId),
              eq(studioPublicationAttempts.id, attemptId),
            ),
          );

        if (latestPub) {
          const receipts = appendSanitizedReceipt(
            latestPub.receiptsJson ?? [],
            {
              at: doneAt.toISOString(),
              event: `late_outcome:${result.outcome}`,
              detail: `Worker lease changed before commit; adapter reported "${result.outcome}"`,
              externalPostId: latePostId,
              externalPostUrl: latePostUrl,
            },
            secretValues,
          );
          await tx
            .update(studioPublications)
            .set({
              receiptsJson: receipts,
              ...(latePostId && !latestPub.externalPostId
                ? { externalPostId: latePostId }
                : {}),
              ...(latePostUrl && !latestPub.externalPostUrl
                ? { externalPostUrl: latePostUrl }
                : {}),
              version: latestPub.version + 1,
              updatedBy: WORKER_ACTOR.id,
              updatedAt: doneAt,
            })
            .where(
              and(
                eq(studioPublications.organizationId, ctx.organizationId),
                eq(studioPublications.id, latestPub.id),
              ),
            );
        }
        return;
      }

      const sealCheckpointIfPresent = (
        cp: Readonly<Record<string, unknown>> | null | undefined,
      ): string | null => {
        if (!cp || !key) return null;
        return sealStudioAttemptCheckpoint(cp, key, {
          organizationId: ctx.organizationId,
          publicationId: current.id,
          attemptId,
        });
      };

      if (result.outcome === "published") {
        const externalPostId = sanitizeExternalPostId(
          result.externalPostId,
          secretValues,
        );
        const externalPostUrl = sanitizeExternalPostUrl(
          result.externalPostUrl,
          secretValues,
        );
        const receipts = appendSanitizedReceipt(
          current.receiptsJson ?? [],
          {
            at: doneAt.toISOString(),
            event: "published",
            detail: result.detail ?? "Published successfully",
            externalPostId,
            externalPostUrl,
          },
          secretValues,
        );
        const [updated] = await tx
          .update(studioPublications)
          .set({
            status: "published",
            externalPostId,
            externalPostUrl,
            publishedAt: doneAt,
            nextAttemptAt: null,
            leaseToken: null,
            leaseExpiresAt: null,
            lastErrorCode: null,
            lastErrorSummary: null,
            receiptsJson: receipts,
            version: current.version + 1,
            updatedBy: WORKER_ACTOR.id,
            updatedAt: doneAt,
          })
          .where(
            and(
              eq(studioPublications.organizationId, ctx.organizationId),
              eq(studioPublications.id, current.id),
              eq(studioPublications.leaseToken, leaseToken),
            ),
          )
          .returning();
        await tx
          .update(studioPublicationAttempts)
          .set({ status: "succeeded", finishedAt: doneAt, errorCode: null })
          .where(
            and(
              eq(studioPublicationAttempts.organizationId, ctx.organizationId),
              eq(studioPublicationAttempts.id, attemptId),
            ),
          );
        if (updated) {
          await bus.publish(
            {
              id: randomUUID(),
              type: "studio.publication.published",
              organizationId: ctx.organizationId,
              actor: WORKER_ACTOR,
              aggregateId: updated.id,
              occurredAt: doneAt.toISOString(),
              payload: {
                id: updated.id,
                draftId: updated.draftId,
                destinationId: updated.destinationId,
                externalPostId: updated.externalPostId,
                version: updated.version,
              },
            },
            { tx },
          );
        }
        return;
      }

      if (
        result.outcome === "scheduled_in_provider" ||
        result.outcome === "requires_user_action"
      ) {
        const externalPostId = sanitizeExternalPostId(
          result.externalPostId,
          secretValues,
        );
        const externalPostUrl = sanitizeExternalPostUrl(
          result.externalPostUrl,
          secretValues,
        );
        const detail =
          result.outcome === "scheduled_in_provider"
            ? (result.detail ?? "Scheduled in remote publisher")
            : result.detail;
        const receipts = appendSanitizedReceipt(
          current.receiptsJson ?? [],
          {
            at: doneAt.toISOString(),
            event: result.outcome,
            detail,
            externalPostId,
            externalPostUrl,
          },
          secretValues,
        );
        const [updated] = await tx
          .update(studioPublications)
          .set({
            status: result.outcome,
            externalPostId,
            externalPostUrl,
            nextAttemptAt: null,
            leaseToken: null,
            leaseExpiresAt: null,
            lastErrorCode: null,
            lastErrorSummary: null,
            receiptsJson: receipts,
            version: current.version + 1,
            updatedBy: WORKER_ACTOR.id,
            updatedAt: doneAt,
          })
          .where(
            and(
              eq(studioPublications.organizationId, ctx.organizationId),
              eq(studioPublications.id, current.id),
              eq(studioPublications.leaseToken, leaseToken),
            ),
          )
          .returning();
        await tx
          .update(studioPublicationAttempts)
          .set({ status: "succeeded", finishedAt: doneAt, errorCode: null })
          .where(
            and(
              eq(studioPublicationAttempts.organizationId, ctx.organizationId),
              eq(studioPublicationAttempts.id, attemptId),
            ),
          );
        if (updated) {
          await bus.publish(
            {
              id: randomUUID(),
              type: "studio.publication.changed",
              organizationId: ctx.organizationId,
              actor: WORKER_ACTOR,
              aggregateId: updated.id,
              occurredAt: doneAt.toISOString(),
              payload: {
                id: updated.id,
                draftId: updated.draftId,
                destinationId: updated.destinationId,
                status: updated.status,
                version: updated.version,
              },
            },
            { tx },
          );
        }
        return;
      }

      if (result.outcome === "processing") {
        const sealedCp = sealCheckpointIfPresent(result.checkpoint);
        const receipts = appendSanitizedReceipt(
          current.receiptsJson ?? [],
          {
            at: doneAt.toISOString(),
            event: "processing",
            detail: result.detail ?? "Resumable upload/processing in progress",
          },
          secretValues,
        );
        const [updated] = await tx
          .update(studioPublications)
          .set({
            status: "processing",
            nextAttemptAt: result.nextPollAt,
            leaseToken: null,
            leaseExpiresAt: null,
            receiptsJson: receipts,
            version: current.version + 1,
            updatedBy: WORKER_ACTOR.id,
            updatedAt: doneAt,
          })
          .where(
            and(
              eq(studioPublications.organizationId, ctx.organizationId),
              eq(studioPublications.id, current.id),
              eq(studioPublications.leaseToken, leaseToken),
            ),
          )
          .returning();
        await tx
          .update(studioPublicationAttempts)
          .set({
            status: "running",
            finishedAt: null,
            checkpointEncrypted: sealedCp ?? checkpointEncrypted,
          })
          .where(
            and(
              eq(studioPublicationAttempts.organizationId, ctx.organizationId),
              eq(studioPublicationAttempts.id, attemptId),
            ),
          );
        if (updated) {
          await bus.publish(
            {
              id: randomUUID(),
              type: "studio.publication.changed",
              organizationId: ctx.organizationId,
              actor: WORKER_ACTOR,
              aggregateId: updated.id,
              occurredAt: doneAt.toISOString(),
              payload: {
                id: updated.id,
                draftId: updated.draftId,
                destinationId: updated.destinationId,
                status: updated.status,
                version: updated.version,
              },
            },
            { tx },
          );
        }
        return;
      }

      if (result.outcome === "retryable_error") {
        const safeErr = scrubSecrets(result.errorSummary, secretValues).slice(
          0,
          400,
        );
        const backoffMs =
          result.retryAfterMs ??
          Math.min(30 * 60_000, 15_000 * 2 ** Math.max(0, current.attemptCount - 1));

        // If polling an already-accepted 202 job fails transiently (e.g. 503), STAY in `processing` with the SAME attempt & checkpoint!
        if (wasProcessing) {
          const receipts = appendSanitizedReceipt(
            current.receiptsJson ?? [],
            {
              at: doneAt.toISOString(),
              event: "poll_retry_scheduled",
              detail: safeErr,
            },
            secretValues,
          );
          const [updated] = await tx
            .update(studioPublications)
            .set({
              status: "processing",
              nextAttemptAt: new Date(doneAt.getTime() + backoffMs),
              leaseToken: null,
              leaseExpiresAt: null,
              lastErrorCode: result.errorCode,
              lastErrorSummary: safeErr,
              receiptsJson: receipts,
              version: current.version + 1,
              updatedBy: WORKER_ACTOR.id,
              updatedAt: doneAt,
            })
            .where(
              and(
                eq(studioPublications.organizationId, ctx.organizationId),
                eq(studioPublications.id, current.id),
                eq(studioPublications.leaseToken, leaseToken),
              ),
            )
            .returning();
          await tx
            .update(studioPublicationAttempts)
            .set({
              status: "running",
              finishedAt: null,
              errorCode: result.errorCode,
              ...(result.checkpoint
                ? {
                    checkpointEncrypted: sealCheckpointIfPresent(
                      result.checkpoint,
                    ),
                  }
                : {}),
            })
            .where(
              and(
                eq(
                  studioPublicationAttempts.organizationId,
                  ctx.organizationId,
                ),
                eq(studioPublicationAttempts.id, attemptId),
              ),
            );
          if (updated) {
            await bus.publish(
              {
                id: randomUUID(),
                type: "studio.publication.changed",
                organizationId: ctx.organizationId,
                actor: WORKER_ACTOR,
                aggregateId: updated.id,
                occurredAt: doneAt.toISOString(),
                payload: {
                  id: updated.id,
                  draftId: updated.draftId,
                  destinationId: updated.destinationId,
                  status: updated.status,
                  version: updated.version,
                },
              },
              { tx },
            );
          }
          return;
        }

        const exhausted = current.attemptCount >= MAX_RETRY_ATTEMPTS;
        const nextStatus = exhausted ? "failed" : "queued";
        const receipts = appendSanitizedReceipt(
          current.receiptsJson ?? [],
          {
            at: doneAt.toISOString(),
            event: exhausted ? "retry_exhausted" : "retry_scheduled",
            detail: safeErr,
          },
          secretValues,
        );
        const [updated] = await tx
          .update(studioPublications)
          .set({
            status: nextStatus,
            nextAttemptAt: exhausted
              ? null
              : new Date(doneAt.getTime() + backoffMs),
            leaseToken: null,
            leaseExpiresAt: null,
            lastErrorCode: result.errorCode,
            lastErrorSummary: safeErr,
            receiptsJson: receipts,
            version: current.version + 1,
            updatedBy: WORKER_ACTOR.id,
            updatedAt: doneAt,
          })
          .where(
            and(
              eq(studioPublications.organizationId, ctx.organizationId),
              eq(studioPublications.id, current.id),
              eq(studioPublications.leaseToken, leaseToken),
            ),
          )
          .returning();
        await tx
          .update(studioPublicationAttempts)
          .set({
            status: "failed",
            finishedAt: doneAt,
            errorCode: result.errorCode,
            ...(result.checkpoint
              ? { checkpointEncrypted: sealCheckpointIfPresent(result.checkpoint) }
              : {}),
          })
          .where(
            and(
              eq(studioPublicationAttempts.organizationId, ctx.organizationId),
              eq(studioPublicationAttempts.id, attemptId),
            ),
          );
        if (updated) {
          await bus.publish(
            {
              id: randomUUID(),
              type: exhausted
                ? "studio.publication.failed"
                : "studio.publication.changed",
              organizationId: ctx.organizationId,
              actor: WORKER_ACTOR,
              aggregateId: updated.id,
              occurredAt: doneAt.toISOString(),
              payload: exhausted
                ? {
                    id: updated.id,
                    draftId: updated.draftId,
                    destinationId: updated.destinationId,
                    errorCode: updated.lastErrorCode,
                    version: updated.version,
                  }
                : {
                    id: updated.id,
                    draftId: updated.draftId,
                    destinationId: updated.destinationId,
                    status: updated.status,
                    version: updated.version,
                  },
            },
            { tx },
          );
        }
        return;
      }

      // terminal_error or uncertain
      const isUncertain = result.outcome === "uncertain";
      const safeErr = scrubSecrets(result.errorSummary, secretValues).slice(
        0,
        400,
      );
      const nextStatus = isUncertain ? "uncertain" : "failed";
      const receipts = appendSanitizedReceipt(
        current.receiptsJson ?? [],
        {
          at: doneAt.toISOString(),
          event: nextStatus,
          detail: safeErr,
        },
        secretValues,
      );
      const [updated] = await tx
        .update(studioPublications)
        .set({
          status: nextStatus,
          nextAttemptAt: null,
          leaseToken: null,
          leaseExpiresAt: null,
          lastErrorCode: result.errorCode,
          lastErrorSummary: safeErr,
          receiptsJson: receipts,
          version: current.version + 1,
          updatedBy: WORKER_ACTOR.id,
          updatedAt: doneAt,
        })
        .where(
          and(
            eq(studioPublications.organizationId, ctx.organizationId),
            eq(studioPublications.id, current.id),
            eq(studioPublications.leaseToken, leaseToken),
          ),
        )
        .returning();
      await tx
        .update(studioPublicationAttempts)
        .set({
          status: isUncertain ? "uncertain" : "failed",
          finishedAt: doneAt,
          errorCode: result.errorCode,
          ...(result.outcome === "uncertain" && result.checkpoint
            ? { checkpointEncrypted: sealCheckpointIfPresent(result.checkpoint) }
            : {}),
        })
        .where(
          and(
            eq(studioPublicationAttempts.organizationId, ctx.organizationId),
            eq(studioPublicationAttempts.id, attemptId),
          ),
        );
      if (updated) {
        await bus.publish(
          {
            id: randomUUID(),
            type: isUncertain
              ? "studio.publication.uncertain"
              : "studio.publication.failed",
            organizationId: ctx.organizationId,
            actor: WORKER_ACTOR,
            aggregateId: updated.id,
            occurredAt: doneAt.toISOString(),
            payload: {
              id: updated.id,
              draftId: updated.draftId,
              destinationId: updated.destinationId,
              errorCode: updated.lastErrorCode,
              version: updated.version,
            },
          },
          { tx },
        );
      }
    });

    return true;
  }

  return {
    id: "publish",
    description:
      "Idle-safe resumable Content Studio publishing worker with Emergency Pause, send-barrier, lease heartbeats, and crash reconciliation.",
    requiresSendBarrierClear: true,
    wakeActions: [
      "studio.publication.queue",
      "studio.publication.resolveUncertain",
    ],
    nextWakeAt,
    runOnce,
  };
}
