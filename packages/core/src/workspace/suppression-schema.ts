import {
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import type {
  SuppressionChannel,
  SuppressionMatchKind,
  SuppressionReason,
  SuppressionScope,
} from "@owneverything/contracts";

/**
 * Records completed external send-barrier reconciliations so restarts continue
 * seeing a barrier as cleared once Control Plane has replayed buffered
 * suppressions for that barrier ID.
 */
export const sendBarrierResolutions = pgTable(
  "send_barrier_resolutions",
  {
    organizationId: text("organization_id").notNull(),
    barrierId: text("barrier_id").notNull(),
    replayedCount: integer("replayed_count").notNull().default(0),
    resolvedAt: timestamp("resolved_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.organizationId, t.barrierId] })],
);

/**
 * Idempotent core ledger of buffered suppressions replayed from Control Plane
 * upon workspace resume or Neon branch rollback.
 */
export const workspaceReplayedSuppressions = pgTable(
  "workspace_replayed_suppressions",
  {
    organizationId: text("organization_id").notNull(),
    id: text("id").notNull(),
    channel: text("channel").$type<SuppressionChannel>().notNull(),
    matchKind: text("match_kind").$type<SuppressionMatchKind>().notNull(),
    targetNormalized: text("target_normalized").notNull(),
    scope: text("scope").$type<SuppressionScope>().notNull(),
    reason: text("reason").$type<SuppressionReason>().notNull(),
    sourceEventId: text("source_event_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    uniqueIndex("workspace_replayed_suppressions_org_event_idx").on(
      t.organizationId,
      t.sourceEventId,
    ),
    index("workspace_replayed_suppressions_org_target_idx").on(
      t.organizationId,
      t.targetNormalized,
    ),
  ],
);
