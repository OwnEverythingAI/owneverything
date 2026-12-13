import type { RunnerStepCheckpoint } from "@owneverything/contracts";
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
 * Non-blocking agent action approvals (F18). When an agent calls an action
 * whose autonomy decision is `"approve"`, `ActionRuntime` persists the
 * validated, authorized call here instead of executing immediately.
 */
export const workspaceApprovals = pgTable(
  "workspace_approvals",
  {
    organizationId: text("organization_id").notNull(),
    id: text("id").notNull(),
    agentId: text("agent_id").notNull(),
    runId: text("run_id"),
    action: text("action").notNull(),
    riskTier: text("risk_tier", {
      enum: ["read", "internal_write", "external_effect", "admin"],
    }).notNull(),
    input: jsonb("input").notNull(),
    permissions: jsonb("permissions").$type<string[]>().notNull(),
    allowedActions: jsonb("allowed_actions").$type<string[] | null>(),
    reason: text("reason"),
    idempotencyKey: text("idempotency_key"),
    fingerprint: text("fingerprint").notNull(),
    editFingerprint: text("edit_fingerprint"),
    status: text("status", {
      enum: ["pending", "approved", "rejected"],
    })
      .notNull()
      .default("pending"),
    version: integer("version").notNull().default(1),
    requestedAt: timestamp("requested_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    resolvedBy: text("resolved_by"),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    resolutionNote: text("resolution_note"),
    executionReceiptKey: text("execution_receipt_key"),
    originalInput: jsonb("original_input"),
    editedBy: text("edited_by"),
    checkpointJson: jsonb("checkpoint_json").$type<RunnerStepCheckpoint | null>(),
    checkpointState: text("checkpoint_state", {
      enum: ["awaiting_approval", "ready_to_resume", "resumed", "abandoned"],
    }),
    requesterKind: text("requester_kind", {
      enum: ["user", "personal_ai", "automation", "agent"],
    })
      .notNull()
      .default("agent"),
    requesterId: text("requester_id").notNull().default(""),
    batchId: uuid("batch_id"),
    batchLabel: text("batch_label"),
    contentVersion: integer("content_version").notNull().default(1),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    index("workspace_approvals_status_idx").on(
      t.organizationId,
      t.status,
      t.requestedAt,
      t.id,
    ),
    index("workspace_approvals_batch_idx").on(
      t.organizationId,
      t.batchId,
      t.status,
      t.requestedAt,
    ),
    uniqueIndex("workspace_approvals_idempotency_idx")
      .on(t.organizationId, t.idempotencyKey)
      .where(sql`idempotency_key is not null`),
  ],
);
