import type {
  Actor,
  SuppressionChannel,
  SuppressionMatchKind,
  SuppressionReason,
  SuppressionScope,
} from "@owneverything/contracts";
import { sql } from "drizzle-orm";
import {
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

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

export const contactSuppressions = pgTable(
  "contact_suppressions",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    channel: text("channel", { enum: ["email"] }).notNull().default("email"),
    matchKind: text("match_kind", { enum: ["address", "domain"] }).notNull(),
    targetNormalized: text("target_normalized").notNull(),
    scope: text("scope", {
      enum: ["marketing_all", "outbound", "broadcast"],
    }).notNull(),
    reason: text("reason", {
      enum: ["unsubscribe", "hard_bounce", "complaint", "manual_dnc"],
    }).notNull(),
    consentSource: text("consent_source"),
    sourceEventId: text("source_event_id"),
    createdBy: jsonb("created_by").$type<Actor>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedBy: text("revoked_by"),
    revokeReason: text("revoke_reason"),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    uniqueIndex("contact_suppressions_active_uidx")
      .on(
        t.organizationId,
        t.channel,
        t.matchKind,
        t.targetNormalized,
        t.scope,
      )
      .where(sql`revoked_at is null`),
    uniqueIndex("contact_suppressions_source_event_uidx")
      .on(t.organizationId, t.channel, t.sourceEventId)
      .where(sql`source_event_id is not null`),
    index("contact_suppressions_lookup_idx").on(
      t.organizationId,
      t.channel,
      t.targetNormalized,
      t.revokedAt,
    ),
  ],
);

/**
 * Isolated durable queue for mirroring live compliance suppressions to the
 * Control Plane buffer (ADR 0087). Stores only `(organization_id, suppression_id)`
 * with zero PII; the dedicated `suppression-mirror` worker resolves the target
 * and performs the signed HTTP call outside any DB transaction.
 */
export const workspaceSuppressionMirrors = pgTable(
  "workspace_suppression_mirrors",
  {
    organizationId: text("organization_id").notNull(),
    suppressionId: uuid("suppression_id").notNull(),
    status: text("status", {
      enum: ["queued", "sending", "mirrored", "failed"],
    })
      .notNull()
      .default("queued"),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    leaseToken: uuid("lease_token"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    mirroredAt: timestamp("mirrored_at", { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.suppressionId] }),
    index("workspace_suppression_mirrors_due_idx").on(
      t.organizationId,
      t.status,
      t.nextAttemptAt,
    ),
  ],
);
