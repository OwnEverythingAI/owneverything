import type { DnsPreflightResult } from "@owneverything/contracts";
import { sql } from "drizzle-orm";
import {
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

export const emailSenders = pgTable(
  "email_senders",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    senderKey: text("sender_key").notNull(),
    module: text("module").notNull(),
    fromAddress: text("from_address").notNull(),
    domain: text("domain").notNull(),
    mailLane: text("mail_lane", {
      enum: ["transactional", "outbound_1to1", "broadcast_bulk"],
    }).notNull(),
    providerKind: text("provider_kind", {
      enum: ["agentmail", "resend", "postmark", "ses", "gmail", "m365", "custom"],
    }).notNull(),
    transport: text("transport", {
      enum: ["email.outbound", "email.bulk", "inbox.mail"],
    }).notNull(),
    isRootDomain: boolean("is_root_domain").notNull().default(false),
    dedicatedSecondaryDomain: boolean("dedicated_secondary_domain")
      .notNull()
      .default(false),
    status: text("status", {
      enum: ["pending_dns", "active", "paused_circuit_breaker", "disabled"],
    })
      .notNull()
      .default("pending_dns"),
    dailyCap: integer("daily_cap").notNull().default(10),
    rampStage: integer("ramp_stage").notNull().default(1),
    sentCountTotal: integer("sent_count_total").notNull().default(0),
    bouncedCountTotal: integer("bounced_count_total").notNull().default(0),
    complainedCountTotal: integer("complained_count_total").notNull().default(0),
    dnsCheckedAt: timestamp("dns_checked_at", { withTimezone: true }),
    dnsStatusJson: jsonb("dns_status_json").$type<DnsPreflightResult | null>(),
    circuitBreakerReason: text("circuit_breaker_reason"),
    circuitBreakerPaused: boolean("circuit_breaker_paused").notNull().default(false),
    circuitBreakerPausedAt: timestamp("circuit_breaker_paused_at", { withTimezone: true }),
    cbResetSentTotal: integer("cb_reset_sent_total").notNull().default(0),
    cbResetBouncedTotal: integer("cb_reset_bounced_total").notNull().default(0),
    cbResetComplainedTotal: integer("cb_reset_complained_total").notNull().default(0),
    version: integer("version").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    uniqueIndex("email_senders_key_uidx").on(t.organizationId, t.senderKey),
  ],
);

export const emailDispatches = pgTable(
  "email_dispatches",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    batchId: uuid("batch_id"),
    senderId: uuid("sender_id"),
    sourceModule: text("source_module").notNull(),
    sourceRecordId: text("source_record_id"),
    mailLane: text("mail_lane", {
      enum: ["transactional", "outbound_1to1", "broadcast_bulk"],
    }).notNull(),
    transport: text("transport", {
      enum: ["email.outbound", "email.bulk", "inbox.mail"],
    }).notNull(),
    fromAddress: text("from_address").notNull(),
    recipientNormalized: text("recipient_normalized").notNull(),
    recipientDomain: text("recipient_domain").notNull(),
    subject: text("subject").notNull(),
    approvalId: uuid("approval_id"),
    approvalVersion: integer("approval_version"),
    approvalContentVersion: integer("approval_content_version"),
    approvalFingerprint: text("approval_fingerprint"),
    metadataJson: jsonb("metadata_json").$type<{
      payloadFingerprint?: string;
    } | null>(),
    status: text("status", {
      enum: ["claimed", "accepted", "rejected", "uncertain", "blocked"],
    }).notNull(),
    blockReason: text("block_reason"),
    provider: text("provider"),
    providerMessageId: text("provider_message_id"),
    internetMessageId: text("internet_message_id"),
    providerThreadId: text("provider_thread_id"),
    errorCode: text("error_code"),
    leaseToken: uuid("lease_token"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    claimedAt: timestamp("claimed_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    reconciledAt: timestamp("reconciled_at", { withTimezone: true }),
    reconciledBy: text("reconciled_by"),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    uniqueIndex("email_dispatches_idempotency_uidx")
      .on(t.organizationId, t.idempotencyKey)
      .where(sql`status IN ('claimed', 'accepted', 'uncertain')`),
    index("email_dispatches_lease_idx").on(
      t.organizationId,
      t.status,
      t.leaseExpiresAt,
    ),
    index("email_dispatches_sender_claimed_idx").on(
      t.organizationId,
      t.senderId,
      t.claimedAt,
    ),
    index("email_dispatches_recipient_claimed_idx").on(
      t.organizationId,
      t.recipientNormalized,
      t.claimedAt,
    ),
  ],
);

export const emailBarrierClears = pgTable(
  "email_barrier_clears",
  {
    organizationId: text("organization_id").notNull(),
    barrierToken: text("barrier_token").notNull(),
    clearedAt: timestamp("cleared_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    clearedBy: text("cleared_by").notNull(),
  },
  (t) => [primaryKey({ columns: [t.organizationId, t.barrierToken] })],
);
