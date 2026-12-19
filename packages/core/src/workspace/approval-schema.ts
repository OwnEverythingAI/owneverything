import type {
  ApprovalPolicyDecisionTrace,
  RecordReference,
  RunnerStepCheckpoint,
} from "@owneverything/contracts";
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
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
 * Non-blocking agent action approvals (F18) and governed action approvals (ADR 0095).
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
      enum: [
        "pending",
        "pending_veto",
        "approved",
        "rejected",
        "vetoed",
        "expired",
      ],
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
    policyDecision: jsonb(
      "policy_decision",
    ).$type<ApprovalPolicyDecisionTrace | null>(),
    requiredApproverRole: text("required_approver_role", {
      enum: ["any_approver", "owner_only"],
    }),
    requireFourEyes: boolean("require_four_eyes").notNull().default(false),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    requestedByMemberId: text("requested_by_member_id"),
    originKind: text("origin_kind", {
      enum: [
        "interactive",
        "agent_run",
        "automation_rule",
        "schedule",
        "mcp",
        "personal_token",
      ],
    }),
    originRefId: text("origin_ref_id"),
    retryAttempts: integer("retry_attempts").notNull().default(0),
    reservationId: uuid("reservation_id"),
    executionAuthorizationId: uuid("execution_authorization_id"),
    vetoExpiresAt: timestamp("veto_expires_at", { withTimezone: true }),
    vetoAttempts: integer("veto_attempts").notNull().default(0),
    deliveryEscalationRequired: boolean("delivery_escalation_required")
      .notNull()
      .default(false),
    redraftAttempt: integer("redraft_attempt").notNull().default(0),
    redraftedFromApprovalId: uuid("redrafted_from_approval_id"),
    redraftFeedback: text("redraft_feedback"),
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
    index("workspace_approvals_expires_idx")
      .on(t.organizationId, t.expiresAt)
      .where(sql`status = 'pending' and expires_at is not null`),
    index("workspace_approvals_veto_wake_idx")
      .on(t.organizationId, t.vetoExpiresAt)
      .where(sql`status = 'pending_veto' and veto_expires_at is not null`),
  ],
);

/**
 * Mutable operational Emergency Pause state separated from immutable
 * `configuration_revisions` so policy reverts never clear an active pause (ADR 0095).
 */
export const workspaceApprovalRuntimeState = pgTable(
  "workspace_approval_runtime_state",
  {
    organizationId: text("organization_id").primaryKey(),
    emergencyPausedAt: timestamp("emergency_paused_at", { withTimezone: true }),
    emergencyPausedBy: text("emergency_paused_by"),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
);

/**
 * Mutable per-grant operational state (pause, circuit-breaker auto-pause,
 * revocation generation, check-in/execution timestamps) separated from immutable
 * policy revisions (ADR 0095).
 */
export const workspaceGrantState = pgTable(
  "workspace_grant_state",
  {
    organizationId: text("organization_id").notNull(),
    grantId: text("grant_id").notNull(),
    pausedAt: timestamp("paused_at", { withTimezone: true }),
    pauseReason: text("pause_reason"),
    autoPausedByBreaker: boolean("auto_paused_by_breaker")
      .notNull()
      .default(false),
    revocationGeneration: integer("revocation_generation").notNull().default(1),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    lastCheckedInAt: timestamp("last_checked_in_at", { withTimezone: true }),
    nextCheckInDueAt: timestamp("next_check_in_due_at", { withTimezone: true }),
    degradedToVetoAt: timestamp("degraded_to_veto_at", { withTimezone: true }),
    degradedReason: text("degraded_reason"),
    dormantExpiredAt: timestamp("dormant_expired_at", { withTimezone: true }),
    lastExecutedAt: timestamp("last_executed_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.grantId] }),
    index("workspace_grant_state_checkin_due_idx")
      .on(t.organizationId, t.nextCheckInDueAt)
      .where(sql`next_check_in_due_at is not null and paused_at is null`),
  ],
);

/**
 * Immutable execution authorization records minted for direct, approved,
 * grant-backed, or veto-elapsed executions (ADR 0095).
 */
export const workspaceExecutionAuthorizations = pgTable(
  "workspace_execution_authorizations",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").defaultRandom().notNull(),
    action: text("action").notNull(),
    requesterKind: text("requester_kind").notNull(),
    requesterId: text("requester_id").notNull(),
    responsibleMemberId: text("responsible_member_id").notNull(),
    basis: text("basis").notNull(),
    approvalId: text("approval_id"),
    grantId: text("grant_id"),
    grantContentHash: text("grant_content_hash"),
    revocationGeneration: integer("revocation_generation"),
    targetRecordRef: jsonb("target_record_ref").$type<RecordReference | null>(),
    contentFingerprint: text("content_fingerprint").notNull(),
    factsJson: jsonb("facts_json").$type<Record<string, unknown> | null>(),
    reservationId: uuid("reservation_id"),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    index("workspace_exec_auth_grant_idx").on(t.organizationId, t.grantId),
    index("workspace_exec_auth_approval_idx").on(
      t.organizationId,
      t.approvalId,
    ),
  ],
);

/**
 * Transactional budget reservation ledger for Trust Grants (ADR 0095).
 */
export const workspaceGrantReservations = pgTable(
  "workspace_grant_reservations",
  {
    organizationId: text("organization_id").notNull(),
    reservationId: uuid("reservation_id").notNull(),
    grantId: text("grant_id").notNull(),
    grantContentHash: text("grant_content_hash").notNull(),
    revocationGeneration: integer("revocation_generation").notNull().default(1),
    status: text("status", {
      enum: ["reserved", "consumed", "released"],
    }).notNull(),
    windowStartAt: timestamp("window_start_at", {
      withTimezone: true,
    }).notNull(),
    windowEndAt: timestamp("window_end_at", { withTimezone: true }).notNull(),
    scheduledForAt: timestamp("scheduled_for_at", { withTimezone: true }),
    executionsCount: integer("executions_count").notNull().default(1),
    recipientsCount: integer("recipients_count").notNull().default(0),
    amountMinor: bigint("amount_minor", { mode: "number" }).notNull().default(0),
    currency: text("currency"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    settledAt: timestamp("settled_at", { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.reservationId] }),
    index("workspace_grant_res_window_idx").on(
      t.organizationId,
      t.grantId,
      t.status,
      t.windowStartAt,
      t.windowEndAt,
    ),
  ],
);
