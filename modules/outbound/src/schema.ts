import { sql } from "drizzle-orm";
import {
  boolean,
  foreignKey,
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
import type {
  OutboundApprovalMode,
  OutboundDeliveryFeedbackKind,
  OutboundDeliveryStatus,
  OutboundEnrollmentStatus,
  OutboundMailboxProvider,
  OutboundReplyClassification,
  OutboundReplyMatchKind,
  OutboundSequenceStatus,
} from "@owneverything/contracts";

const at = (name: string) =>
  timestamp(name, { withTimezone: true, mode: "date" });

export const outboundMailboxes = pgTable(
  "outbound_mailboxes",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    emailSenderId: uuid("email_sender_id").notNull(),
    inboxMailboxId: uuid("inbox_mailbox_id"),
    label: text("label").notNull(),
    providerKind: text("provider_kind")
      .$type<OutboundMailboxProvider>()
      .notNull(),
    fromAddress: text("from_address").notNull(),
    domainNormalized: text("domain_normalized").notNull(),
    providerInboxId: text("provider_inbox_id"),
    apiKeyEncrypted: text("api_key_encrypted"),
    /**
     * The workspace email connection (ADR 0089) whose key this mailbox sends
     * with. A linked mailbox stores no key of its own.
     */
    emailConnectionId: uuid("email_connection_id"),
    credentialVersion: integer("credential_version").notNull().default(1),
    enabled: boolean("enabled").notNull().default(true),
    minSpacingSeconds: integer("min_spacing_seconds").notNull().default(180),
    lastSentAt: at("last_sent_at"),
    nextEligibleSendAt: at("next_eligible_send_at"),
    version: integer("version").notNull().default(1),
    createdAt: at("created_at").notNull().defaultNow(),
    updatedAt: at("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({
      name: "outbound_mailboxes_pk",
      columns: [t.organizationId, t.id],
    }),
    uniqueIndex("outbound_mailboxes_sender_uidx").on(
      t.organizationId,
      t.emailSenderId,
    ),
    uniqueIndex("outbound_mailboxes_from_uidx").on(
      t.organizationId,
      t.fromAddress,
    ),
    index("outbound_mailboxes_domain_idx").on(
      t.organizationId,
      t.domainNormalized,
    ),
  ],
);

export const outboundSequences = pgTable(
  "outbound_sequences",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    name: text("name").notNull(),
    description: text("description"),
    status: text("status")
      .$type<OutboundSequenceStatus>()
      .notNull()
      .default("draft"),
    senderMailboxIds: uuid("sender_mailbox_ids").array().notNull(),
    targetCrmListId: uuid("target_crm_list_id"),
    approvalMode: text("approval_mode")
      .$type<OutboundApprovalMode>()
      .notNull()
      .default("full_batch"),
    templateApprovedBy: text("template_approved_by"),
    templateApprovedAt: at("template_approved_at"),
    templateApprovalId: uuid("template_approval_id"),
    templateVersion: integer("template_version").notNull().default(1),
    stopOnReply: boolean("stop_on_reply").notNull().default(true),
    stopOnDomainReply: boolean("stop_on_domain_reply").notNull().default(false),
    minJitterSeconds: integer("min_jitter_seconds").notNull().default(30),
    maxJitterSeconds: integer("max_jitter_seconds").notNull().default(240),
    sendWindowStartHour: integer("send_window_start_hour").notNull().default(8),
    sendWindowEndHour: integer("send_window_end_hour").notNull().default(18),
    sendWindowTz: text("send_window_tz").notNull().default("UTC"),
    version: integer("version").notNull().default(1),
    createdBy: text("created_by").notNull(),
    createdAt: at("created_at").notNull().defaultNow(),
    updatedAt: at("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({
      name: "outbound_sequences_pk",
      columns: [t.organizationId, t.id],
    }),
    index("outbound_sequences_status_idx").on(t.organizationId, t.status),
  ],
);

export const outboundSequenceSteps = pgTable(
  "outbound_sequence_steps",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    sequenceId: uuid("sequence_id").notNull(),
    stepOrder: integer("step_order").notNull(),
    delayDays: integer("delay_days").notNull().default(0),
    delayHours: integer("delay_hours").notNull().default(0),
    subjectTemplate: text("subject_template").notNull(),
    bodyTemplate: text("body_template").notNull(),
    replyInThread: boolean("reply_in_thread").notNull().default(true),
    version: integer("version").notNull().default(1),
    createdAt: at("created_at").notNull().defaultNow(),
    updatedAt: at("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({
      name: "outbound_sequence_steps_pk",
      columns: [t.organizationId, t.id],
    }),
    foreignKey({
      name: "outbound_sequence_steps_sequence_fk",
      columns: [t.organizationId, t.sequenceId],
      foreignColumns: [outboundSequences.organizationId, outboundSequences.id],
    }).onDelete("cascade"),
    uniqueIndex("outbound_sequence_steps_order_uidx").on(
      t.organizationId,
      t.sequenceId,
      t.stepOrder,
    ),
  ],
);

export const outboundEnrollments = pgTable(
  "outbound_enrollments",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    sequenceId: uuid("sequence_id").notNull(),
    crmContactId: uuid("crm_contact_id").notNull(),
    crmCompanyId: uuid("crm_company_id"),
    recipientEmail: text("recipient_email").notNull(),
    recipientNormalized: text("recipient_normalized").notNull(),
    recipientDomain: text("recipient_domain").notNull(),
    assignedMailboxId: uuid("assigned_mailbox_id"),
    variablesJson: jsonb("variables_json")
      .$type<Record<string, string>>()
      .notNull()
      .default({}),
    currentStepOrder: integer("current_step_order").notNull().default(0),
    status: text("status")
      .$type<OutboundEnrollmentStatus>()
      .notNull()
      .default("pending_approval"),
    haltReason: text("halt_reason"),
    haltedAt: at("halted_at"),
    lastSentAt: at("last_sent_at"),
    nextSendAt: at("next_send_at"),
    lastApprovalId: uuid("last_approval_id"),
    lastThreadId: text("last_thread_id"),
    lastInternetMessageId: text("last_internet_message_id"),
    leaseToken: uuid("lease_token"),
    leaseExpiresAt: at("lease_expires_at"),
    version: integer("version").notNull().default(1),
    createdAt: at("created_at").notNull().defaultNow(),
    updatedAt: at("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({
      name: "outbound_enrollments_pk",
      columns: [t.organizationId, t.id],
    }),
    foreignKey({
      name: "outbound_enrollments_sequence_fk",
      columns: [t.organizationId, t.sequenceId],
      foreignColumns: [outboundSequences.organizationId, outboundSequences.id],
    }).onDelete("cascade"),
    uniqueIndex("outbound_enrollments_active_contact_uidx").on(
      t.organizationId,
      t.sequenceId,
      t.crmContactId,
    ),
    uniqueIndex("outbound_enrollments_active_addr_uidx")
      .on(t.organizationId, t.sequenceId, t.recipientNormalized)
      .where(sql`status IN ('pending_approval', 'active', 'paused')`),
    index("outbound_enrollments_due_idx").on(
      t.organizationId,
      t.status,
      t.nextSendAt,
    ),
    index("outbound_enrollments_reply_addr_idx").on(
      t.organizationId,
      t.recipientNormalized,
      t.status,
    ),
    index("outbound_enrollments_reply_domain_idx").on(
      t.organizationId,
      t.recipientDomain,
      t.status,
    ),
    index("outbound_enrollments_lease_idx").on(
      t.organizationId,
      t.status,
      t.leaseExpiresAt,
    ),
  ],
);

export const outboundDeliveries = pgTable(
  "outbound_deliveries",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    sequenceId: uuid("sequence_id").notNull(),
    enrollmentId: uuid("enrollment_id").notNull(),
    stepOrder: integer("step_order").notNull(),
    mailboxId: uuid("mailbox_id").notNull(),
    emailSenderId: uuid("email_sender_id").notNull(),
    dispatchId: uuid("dispatch_id"),
    idempotencyKey: text("idempotency_key").notNull(),
    batchId: uuid("batch_id"),
    approvalId: uuid("approval_id"),
    approvalContentVersion: integer("approval_content_version"),
    approvalFingerprint: text("approval_fingerprint"),
    approvedBy: text("approved_by"),
    executionAuthorizationId: uuid("execution_authorization_id"),
    fromAddress: text("from_address").notNull(),
    /**
     * The workspace email connection and provider inbox the mailbox was
     * linked to when this delivery was prepared (ADR 0089). The send goes
     * ahead only while the mailbox is still linked the same way, so these
     * also say which connection sent it: feedback from a connection's webhook
     * is matched against them, never against the mailbox as it is now.
     */
    emailConnectionId: uuid("email_connection_id"),
    providerInboxId: text("provider_inbox_id"),
    recipientNormalized: text("recipient_normalized").notNull(),
    renderedSubject: text("rendered_subject").notNull(),
    renderedBody: text("rendered_body").notNull(),
    status: text("status")
      .$type<OutboundDeliveryStatus>()
      .notNull()
      .default("pending_approval"),
    blockReason: text("block_reason"),
    errorCode: text("error_code"),
    providerMessageId: text("provider_message_id"),
    internetMessageId: text("internet_message_id"),
    providerThreadId: text("provider_thread_id"),
    feedbackKind: text("feedback_kind").$type<OutboundDeliveryFeedbackKind>(),
    feedbackEventId: text("feedback_event_id"),
    feedbackRecordedAt: at("feedback_recorded_at"),
    sentAt: at("sent_at"),
    version: integer("version").notNull().default(1),
    createdAt: at("created_at").notNull().defaultNow(),
    updatedAt: at("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({
      name: "outbound_deliveries_pk",
      columns: [t.organizationId, t.id],
    }),
    foreignKey({
      name: "outbound_deliveries_enrollment_fk",
      columns: [t.organizationId, t.enrollmentId],
      foreignColumns: [
        outboundEnrollments.organizationId,
        outboundEnrollments.id,
      ],
    }).onDelete("cascade"),
    uniqueIndex("outbound_deliveries_step_uidx").on(
      t.organizationId,
      t.enrollmentId,
      t.stepOrder,
    ),
    uniqueIndex("outbound_deliveries_feedback_event_uidx")
      .on(t.organizationId, t.feedbackEventId)
      .where(sql`feedback_event_id IS NOT NULL`),
    index("outbound_deliveries_status_enrollment_idx").on(
      t.organizationId,
      t.status,
      t.enrollmentId,
    ),
    index("outbound_deliveries_internet_msg_idx").on(
      t.organizationId,
      t.internetMessageId,
    ),
    index("outbound_deliveries_provider_msg_idx").on(
      t.organizationId,
      t.providerMessageId,
    ),
    index("outbound_deliveries_dispatch_idx").on(
      t.organizationId,
      t.dispatchId,
    ),
    index("outbound_deliveries_provider_thread_idx").on(
      t.organizationId,
      t.providerThreadId,
    ),
    index("outbound_deliveries_approval_idx").on(
      t.organizationId,
      t.approvalId,
    ),
    index("outbound_deliveries_mailbox_sent_idx").on(
      t.organizationId,
      t.mailboxId,
      t.sentAt,
    ),
  ],
);

export const outboundDomainQuotas = pgTable(
  "outbound_domain_quotas",
  {
    organizationId: text("organization_id").notNull(),
    domainNormalized: text("domain_normalized").notNull(),
    windowDate: text("window_date").notNull(),
    claimedCount: integer("claimed_count").notNull().default(0),
    sentCount: integer("sent_count").notNull().default(0),
    dailyCapSnapshot: integer("daily_cap_snapshot").notNull(),
    updatedAt: at("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({
      name: "outbound_domain_quotas_pk",
      columns: [t.organizationId, t.domainNormalized, t.windowDate],
    }),
  ],
);

export const outboundDomainHealth = pgTable(
  "outbound_domain_health",
  {
    organizationId: text("organization_id").notNull(),
    domainNormalized: text("domain_normalized").notNull(),
    dailyCap: integer("daily_cap").notNull().default(10),
    rampStage: integer("ramp_stage").notNull().default(1),
    sentCountTotal: integer("sent_count_total").notNull().default(0),
    bouncedCountTotal: integer("bounced_count_total").notNull().default(0),
    complainedCountTotal: integer("complained_count_total").notNull().default(0),
    cbResetSentTotal: integer("cb_reset_sent_total").notNull().default(0),
    cbResetBouncedTotal: integer("cb_reset_bounced_total").notNull().default(0),
    cbResetComplainedTotal: integer("cb_reset_complained_total")
      .notNull()
      .default(0),
    circuitBreakerPaused: boolean("circuit_breaker_paused")
      .notNull()
      .default(false),
    circuitBreakerReason: text("circuit_breaker_reason"),
    pausedAt: at("paused_at"),
    cbResetAt: at("cb_reset_at"),
    lastSentAt: at("last_sent_at"),
    version: integer("version").notNull().default(1),
    updatedAt: at("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({
      name: "outbound_domain_health_pk",
      columns: [t.organizationId, t.domainNormalized],
    }),
  ],
);

export const outboundReplyEvents = pgTable(
  "outbound_reply_events",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    inboxMessageId: uuid("inbox_message_id").notNull(),
    enrollmentId: uuid("enrollment_id"),
    matchKind: text("match_kind").$type<OutboundReplyMatchKind>().notNull(),
    fromAddress: text("from_address"),
    fromDomain: text("from_domain"),
    classification: text("classification")
      .$type<OutboundReplyClassification>()
      .notNull()
      .default("unknown"),
    proposedApprovalId: uuid("proposed_approval_id"),
    processedAt: at("processed_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({
      name: "outbound_reply_events_pk",
      columns: [t.organizationId, t.id],
    }),
    uniqueIndex("outbound_reply_events_msg_uidx").on(
      t.organizationId,
      t.inboxMessageId,
    ),
  ],
);

export const outboundSchema = {
  outboundMailboxes,
  outboundSequences,
  outboundSequenceSteps,
  outboundEnrollments,
  outboundDeliveries,
  outboundDomainQuotas,
  outboundDomainHealth,
  outboundReplyEvents,
};
