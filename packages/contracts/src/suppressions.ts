import { z } from "zod";
import { SuppressionScope } from "./email-dispatch.ts";
import { Id } from "./entities.ts";
import { definePort } from "./ports.ts";

export const SuppressionChannel = z.enum(["email"]);
export type SuppressionChannel = z.infer<typeof SuppressionChannel>;

export const SuppressionMatchKind = z.enum(["address", "domain"]);
export type SuppressionMatchKind = z.infer<typeof SuppressionMatchKind>;

export const SuppressionReason = z.enum([
  "unsubscribe",
  "hard_bounce",
  "complaint",
]);
export type SuppressionReason = z.infer<typeof SuppressionReason>;

export const BufferedSuppressionItem = z.strictObject({
  channel: SuppressionChannel,
  matchKind: SuppressionMatchKind,
  targetNormalized: z.string().trim().min(1).max(320),
  scope: SuppressionScope,
  reason: SuppressionReason,
  sourceEventId: z.string().trim().min(1).max(300),
  createdAt: z.iso.datetime(),
});
export type BufferedSuppressionItem = z.infer<typeof BufferedSuppressionItem>;

export const ReconcileSuppressionsInput = z.strictObject({
  barrierId: z.string().trim().min(1).max(200).optional(),
  finalize: z.boolean().default(true),
  suppressions: z.array(BufferedSuppressionItem).max(1000).default([]),
});
export type ReconcileSuppressionsInput = z.infer<
  typeof ReconcileSuppressionsInput
>;

export const ReconcileSuppressionsResult = z.strictObject({
  ok: z.literal(true),
  barrierCleared: z.boolean(),
  barrierId: z.string().nullable(),
  replayedCount: z.number().int().nonnegative(),
  insertedCount: z.number().int().nonnegative(),
  portAppliedCount: z.number().int().nonnegative(),
});
export type ReconcileSuppressionsResult = z.infer<
  typeof ReconcileSuppressionsResult
>;

export interface SuppressionReplayAdapter {
  replaySuppressions(
    tx: unknown,
    input: {
      organizationId: string;
      suppressions: readonly BufferedSuppressionItem[];
    },
  ): Promise<{ appliedCount: number }>;
}

/**
 * Capability port allowing a suppression ledger provider (such as core email
 * delivery safety) to consume buffered suppressions replayed during
 * `workspace.suppression.reconcile` inside the same database transaction.
 */
export const SuppressionReplayPort = definePort<SuppressionReplayAdapter>(
  "suppressions.replay",
  "experimental",
);

export const SuppressionReconcileHttpBody = z.strictObject({
  organizationId: Id,
  barrierId: z.string().trim().min(1).max(200).optional(),
  finalize: z.boolean().default(true),
  suppressions: z.array(BufferedSuppressionItem).max(1000),
});
export type SuppressionReconcileHttpBody = z.infer<
  typeof SuppressionReconcileHttpBody
>;

export interface SuppressionMirrorAdapter {
  mirrorSuppressions(input: {
    organizationId: string;
    suppressions: readonly BufferedSuppressionItem[];
  }): Promise<{ bufferedCount: number }>;
}

/**
 * Capability port allowing a host or Control Plane adapter to durably mirror
 * live workspace email suppressions (unsubscribes, hard bounces, complaints)
 * outside database transactions so they survive tenant database rollbacks.
 */
export const SuppressionMirrorPort = definePort<SuppressionMirrorAdapter>(
  "suppressions.mirror",
  "experimental",
);

export const SuppressionMirrorHttpBody = z.strictObject({
  organizationId: Id,
  suppressions: z.array(BufferedSuppressionItem).min(1).max(500),
});
export type SuppressionMirrorHttpBody = z.infer<
  typeof SuppressionMirrorHttpBody
>;

export const SuppressionMirrorHttpResult = z.strictObject({
  ok: z.literal(true),
  bufferedCount: z.number().int().nonnegative(),
  totalReceived: z.number().int().nonnegative(),
});
export type SuppressionMirrorHttpResult = z.infer<
  typeof SuppressionMirrorHttpResult
>;
