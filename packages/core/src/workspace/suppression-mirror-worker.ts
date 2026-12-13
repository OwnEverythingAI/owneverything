import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, isNotNull, lte, sql } from "drizzle-orm";
import { z } from "zod";
import {
  BufferedSuppressionItem,
  SuppressionMirrorPort,
} from "@owneverything/contracts";
import {
  ActionError,
  type ActionContext,
  type ActionRegistry,
  type Principal,
} from "../actions/registry.ts";
import type { Db } from "../db/index.ts";
import type { PortRegistry } from "../plugins/ports.ts";
import { normalizeSuppressionTarget } from "../security/unsubscribe-token.ts";
import {
  contactSuppressions,
  workspaceSuppressionMirrors,
} from "./suppression-schema.ts";

/** Enqueue live suppressions for out-of-band mirroring. Service-only. */
export const SUPPRESSION_MIRROR_PERMISSION = "suppression:mirror";
/** Service actor identity for the live suppression mirror queue/worker. */
export const SUPPRESSION_MIRROR_SERVICE = "workspace.suppression.mirror";

const LEASE_MS = 30_000;
const BATCH_LIMIT = 25;
export const MAX_SUPPRESSION_MIRROR_ATTEMPTS = 8;

const EnqueueSuppressionMirrorInput = z.strictObject({
  suppressionId: z.uuid(),
});
const EnqueueSuppressionMirrorResult = z.strictObject({
  queued: z.boolean(),
});

export function suppressionMirrorPrincipal(organizationId: string): Principal {
  return {
    organizationId,
    actor: { kind: "service", id: SUPPRESSION_MIRROR_SERVICE },
    permissions: [SUPPRESSION_MIRROR_PERMISSION],
  };
}

function mirrorBackoffMs(attempts: number): number {
  const step = Math.max(0, attempts - 1);
  return Math.min(300_000, 5_000 * 2 ** step);
}

function truncateError(error: unknown): string {
  const raw =
    error instanceof Error ? error.message : String(error ?? "mirror_failed");
  return raw.slice(0, 500);
}

function isPermanentMirrorHttpError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const status = (error as { status?: unknown }).status;
  return status === 400;
}

/**
 * Registers the service-only `workspace.suppressionMirror.enqueue` action
 * (ADR 0087). Outbox subscribers call this fast DB-only action; actual HTTP
 * delivery runs out-of-band in `runSuppressionMirrorOnce`, outside any DB
 * transaction and isolated from co-subscribers like broadcasts sync.
 */
export function registerSuppressionMirrorActions(actions: ActionRegistry): void {
  const requireMirrorService = async (_input: unknown, ctx: ActionContext) => {
    if (
      ctx.actor.kind !== "service" ||
      ctx.actor.id !== SUPPRESSION_MIRROR_SERVICE
    ) {
      throw new ActionError(
        "FORBIDDEN",
        "Only the workspace suppression mirror service may enqueue mirror rows",
      );
    }
  };

  actions.register("workspace", {
    name: "workspace.suppressionMirror.enqueue",
    description:
      "Queue a live compliance suppression for asynchronous mirroring to the Control Plane buffer.",
    permission: SUPPRESSION_MIRROR_PERMISSION,
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    personalAiCallable: false,
    input: EnqueueSuppressionMirrorInput,
    output: EnqueueSuppressionMirrorResult,
    authorize: requireMirrorService,
    handler: async (input, ctx) => {
      const now = new Date();
      const inserted = await ctx.tx
        .insert(workspaceSuppressionMirrors)
        .values({
          organizationId: ctx.organizationId,
          suppressionId: input.suppressionId,
          status: "queued",
          attempts: 0,
          nextAttemptAt: now,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing({
          target: [
            workspaceSuppressionMirrors.organizationId,
            workspaceSuppressionMirrors.suppressionId,
          ],
        })
        .returning({ suppressionId: workspaceSuppressionMirrors.suppressionId });
      return { queued: inserted.length > 0 };
    },
  });
}

/**
 * Runs one pass of the isolated `suppression-mirror` worker loop:
 * 1. Reclaims expired `sending` leases and claims up to `BATCH_LIMIT` due
 *    `queued` rows in a short DB transaction (`FOR UPDATE SKIP LOCKED`).
 * 2. Loads the matching `contact_suppressions` rows and posts the normalized
 *    compliance suppressions to `SuppressionMirrorPort` strictly OUTSIDE any
 *    DB transaction.
 * 3. Records `mirrored`, exponential-backoff `queued`, or terminal `failed`
 *    in a short DB transaction gated by `leaseToken`.
 */
export async function runSuppressionMirrorOnce(
  platform: { db: Db; ports: PortRegistry },
  organizationId: string,
  options: { signal?: AbortSignal; now?: () => Date } = {},
): Promise<boolean> {
  const mirrorPort = platform.ports.get(SuppressionMirrorPort);
  if (!mirrorPort) return false;
  if (options.signal?.aborted) return false;

  const nowFn = options.now ?? (() => new Date());
  const claimNow = nowFn();
  const leaseToken = randomUUID();
  const leaseExpiresAt = new Date(claimNow.getTime() + LEASE_MS);

  const { reclaimedCount, claimed } = await platform.db.transaction(
    async (tx) => {
      // Reclaim expired sending leases first.
      const expired = await tx
        .select({
          suppressionId: workspaceSuppressionMirrors.suppressionId,
          attempts: workspaceSuppressionMirrors.attempts,
        })
        .from(workspaceSuppressionMirrors)
        .where(
          and(
            eq(workspaceSuppressionMirrors.organizationId, organizationId),
            eq(workspaceSuppressionMirrors.status, "sending"),
            isNotNull(workspaceSuppressionMirrors.leaseExpiresAt),
            lte(workspaceSuppressionMirrors.leaseExpiresAt, claimNow),
          ),
        )
        .for("update", { skipLocked: true });

      for (const row of expired) {
        const exhausted = row.attempts >= MAX_SUPPRESSION_MIRROR_ATTEMPTS;
        await tx
          .update(workspaceSuppressionMirrors)
          .set({
            status: exhausted ? "failed" : "queued",
            leaseToken: null,
            leaseExpiresAt: null,
            nextAttemptAt: exhausted
              ? claimNow
              : new Date(claimNow.getTime() + mirrorBackoffMs(row.attempts)),
            lastError: "lease_expired",
            updatedAt: claimNow,
          })
          .where(
            and(
              eq(workspaceSuppressionMirrors.organizationId, organizationId),
              eq(workspaceSuppressionMirrors.suppressionId, row.suppressionId),
              eq(workspaceSuppressionMirrors.status, "sending"),
            ),
          );
      }

      const due = await tx
        .select({
          suppressionId: workspaceSuppressionMirrors.suppressionId,
          attempts: workspaceSuppressionMirrors.attempts,
        })
        .from(workspaceSuppressionMirrors)
        .where(
          and(
            eq(workspaceSuppressionMirrors.organizationId, organizationId),
            eq(workspaceSuppressionMirrors.status, "queued"),
            lte(workspaceSuppressionMirrors.nextAttemptAt, claimNow),
          ),
        )
        .orderBy(
          asc(workspaceSuppressionMirrors.nextAttemptAt),
          asc(workspaceSuppressionMirrors.suppressionId),
        )
        .limit(BATCH_LIMIT)
        .for("update", { skipLocked: true });

      if (due.length === 0) {
        return { reclaimedCount: expired.length, claimed: [] };
      }

      const dueIds = due.map((row) => row.suppressionId);
      const updated = await tx
        .update(workspaceSuppressionMirrors)
        .set({
          status: "sending",
          attempts: sql`${workspaceSuppressionMirrors.attempts} + 1`,
          leaseToken,
          leaseExpiresAt,
          updatedAt: claimNow,
        })
        .where(
          and(
            eq(workspaceSuppressionMirrors.organizationId, organizationId),
            inArray(workspaceSuppressionMirrors.suppressionId, dueIds),
            eq(workspaceSuppressionMirrors.status, "queued"),
          ),
        )
        .returning({
          suppressionId: workspaceSuppressionMirrors.suppressionId,
          attempts: workspaceSuppressionMirrors.attempts,
        });

      return { reclaimedCount: expired.length, claimed: updated };
    },
  );

  if (claimed.length === 0) {
    return reclaimedCount > 0;
  }

  const claimedIds = claimed.map((row) => row.suppressionId);

  // Read full suppression rows OUTSIDE any DB transaction (zero PII in queue/outbox).
  const suppressionRows = await platform.db
    .select()
    .from(contactSuppressions)
    .where(
      and(
        eq(contactSuppressions.organizationId, organizationId),
        inArray(contactSuppressions.id, claimedIds),
      ),
    );

  const itemsToMirror: BufferedSuppressionItem[] = [];
  for (const row of suppressionRows) {
    if (row.revokedAt !== null || row.channel !== "email") continue;
    if (
      row.reason !== "unsubscribe" &&
      row.reason !== "hard_bounce" &&
      row.reason !== "complaint"
    ) {
      continue;
    }
    // Enforce reconcile-grade target validation so malformed bounced addresses
    // never poison the Control Plane replay buffer or loop on HTTP 400.
    const normalized = normalizeSuppressionTarget(
      row.targetNormalized,
      row.matchKind,
    );
    if (!normalized) continue;

    itemsToMirror.push(
      BufferedSuppressionItem.parse({
        channel: "email",
        matchKind: row.matchKind,
        targetNormalized: normalized,
        scope: row.scope,
        reason: row.reason,
        sourceEventId: row.sourceEventId ?? `live:${row.id}`,
        createdAt: row.createdAt.toISOString(),
      }),
    );
  }

  let mirrorError: unknown = null;
  if (itemsToMirror.length > 0) {
    try {
      await mirrorPort.mirrorSuppressions({
        organizationId,
        suppressions: itemsToMirror,
      });
    } catch (error) {
      mirrorError = error;
    }
  }

  const finishNow = nowFn();
  await platform.db.transaction(async (tx) => {
    if (!mirrorError) {
      await tx
        .update(workspaceSuppressionMirrors)
        .set({
          status: "mirrored",
          mirroredAt: finishNow,
          leaseToken: null,
          leaseExpiresAt: null,
          lastError: null,
          updatedAt: finishNow,
        })
        .where(
          and(
            eq(workspaceSuppressionMirrors.organizationId, organizationId),
            inArray(workspaceSuppressionMirrors.suppressionId, claimedIds),
            eq(workspaceSuppressionMirrors.leaseToken, leaseToken),
          ),
        );
      return;
    }

    const permanent = isPermanentMirrorHttpError(mirrorError);
    const errorMessage = truncateError(mirrorError);
    for (const row of claimed) {
      const exhausted =
        permanent || row.attempts >= MAX_SUPPRESSION_MIRROR_ATTEMPTS;
      await tx
        .update(workspaceSuppressionMirrors)
        .set({
          status: exhausted ? "failed" : "queued",
          leaseToken: null,
          leaseExpiresAt: null,
          nextAttemptAt: exhausted
            ? finishNow
            : new Date(finishNow.getTime() + mirrorBackoffMs(row.attempts)),
          lastError: errorMessage,
          updatedAt: finishNow,
        })
        .where(
          and(
            eq(workspaceSuppressionMirrors.organizationId, organizationId),
            eq(workspaceSuppressionMirrors.suppressionId, row.suppressionId),
            eq(workspaceSuppressionMirrors.leaseToken, leaseToken),
          ),
        );
    }
  });

  return true;
}
