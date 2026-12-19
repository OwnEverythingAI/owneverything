import { sql } from "drizzle-orm";
import {
  boolean,
  check,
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
import type { z } from "zod";
import { contacts } from "@owneverything/core";
import type {
  BroadcastAudienceFilter,
  BroadcastCampaignStatus,
  BroadcastConsentProofKind,
  BroadcastConsentStatus,
  BroadcastDeliveryStatus,
  BroadcastFeedbackKind,
  BroadcastGeoFilter,
  BroadcastProviderKind,
  BroadcastSenderStatus,
  BroadcastSuppressionReason,
  BroadcastTagFilter,
  BroadcastWebhookOutcome,
  BroadcastWebhookProvider,
  CrmFilterGroup,
  DnsPreflightResult,
  SegmentedRecipientCandidate,
} from "@owneverything/contracts";

const at = (name: string) =>
  timestamp(name, { withTimezone: true, mode: "date" });

export const broadcastSenders = pgTable(
  "broadcast_senders",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    emailSenderId: uuid("email_sender_id").notNull(),
    senderKey: text("sender_key").notNull(),
    label: text("label").notNull(),
    providerKind: text("provider_kind")
      .$type<BroadcastProviderKind>()
      .notNull(),
    fromAddress: text("from_address").notNull(),
    replyTo: text("reply_to"),
    domainNormalized: text("domain_normalized").notNull(),
    dkimSelectors: text("dkim_selectors").array().notNull().default([]),
    apiKeyEncrypted: text("api_key_encrypted"),
    webhookSecretEncrypted: text("webhook_secret_encrypted"),
    credentialVersion: integer("credential_version").notNull().default(1),
    status: text("status")
      .$type<BroadcastSenderStatus>()
      .notNull()
      .default("pending_dns"),
    dnsCheckedAt: at("dns_checked_at"),
    dnsStatusJson: jsonb("dns_status_json").$type<DnsPreflightResult | null>(),
    dailyCap: integer("daily_cap").notNull().default(200),
    sentCountTotal: integer("sent_count_total").notNull().default(0),
    bouncedCountTotal: integer("bounced_count_total").notNull().default(0),
    complainedCountTotal: integer("complained_count_total").notNull().default(0),
    cbResetSentTotal: integer("cb_reset_sent_total").notNull().default(0),
    cbResetBouncedTotal: integer("cb_reset_bounced_total").notNull().default(0),
    cbResetComplainedTotal: integer("cb_reset_complained_total")
      .notNull()
      .default(0),
    cbResetAt: at("cb_reset_at"),
    circuitBreakerPaused: boolean("circuit_breaker_paused")
      .notNull()
      .default(false),
    circuitBreakerReason: text("circuit_breaker_reason"),
    pausedAt: at("paused_at"),
    version: integer("version").notNull().default(1),
    createdAt: at("created_at").notNull().defaultNow(),
    updatedAt: at("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({
      name: "broadcast_senders_pk",
      columns: [t.organizationId, t.id],
    }),
    uniqueIndex("broadcast_senders_email_sender_uidx").on(
      t.organizationId,
      t.emailSenderId,
    ),
    uniqueIndex("broadcast_senders_key_uidx").on(
      t.organizationId,
      t.senderKey,
    ),
    uniqueIndex("broadcast_senders_from_uidx").on(
      t.organizationId,
      t.fromAddress,
    ),
  ],
);

export const broadcastAudiences = pgTable(
  "broadcast_audiences",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    description: text("description"),
    topicKey: text("topic_key").notNull().default("*"),
    crmListId: uuid("crm_list_id"),
    crmFilterJson: jsonb("crm_filter_json").$type<z.infer<typeof CrmFilterGroup> | null>(),
    geoFilterJson: jsonb("geo_filter_json").$type<BroadcastGeoFilter | null>(),
    tagFilterJson: jsonb("tag_filter_json").$type<BroadcastTagFilter | null>(),
    captureFormSlugs: text("capture_form_slugs").array().notNull().default([]),
    requireDoubleOptIn: boolean("require_double_opt_in")
      .notNull()
      .default(true),
    estimatedCount: integer("estimated_count").notNull().default(0),
    lastEvaluatedAt: at("last_evaluated_at"),
    version: integer("version").notNull().default(1),
    createdBy: text("created_by").notNull(),
    createdAt: at("created_at").notNull().defaultNow(),
    updatedAt: at("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({
      name: "broadcast_audiences_pk",
      columns: [t.organizationId, t.id],
    }),
    uniqueIndex("broadcast_audiences_slug_uidx").on(t.organizationId, t.slug),
  ],
);

export const broadcastConsentRecords = pgTable(
  "broadcast_consent_records",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    emailNormalized: text("email_normalized").notNull(),
    topicKey: text("topic_key").notNull().default("*"),
    status: text("status")
      .$type<BroadcastConsentStatus>()
      .notNull()
      .default("confirmed"),
    proofKind: text("proof_kind")
      .$type<BroadcastConsentProofKind>()
      .notNull(),
    consentSource: text("consent_source").notNull(),
    sourceModule: text("source_module"),
    sourceRecordId: text("source_record_id"),
    verificationTokenHash: text("verification_token_hash"),
    ipHash: text("ip_hash"),
    userAgent: text("user_agent"),
    confirmedAt: at("confirmed_at").notNull(),
    revokedAt: at("revoked_at"),
    revokeReason: text("revoke_reason"),
    createdAt: at("created_at").notNull().defaultNow(),
    updatedAt: at("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({
      name: "broadcast_consent_records_pk",
      columns: [t.organizationId, t.id],
    }),
    uniqueIndex("broadcast_consent_active_uidx")
      .on(t.organizationId, t.emailNormalized, t.topicKey)
      .where(sql`status = 'confirmed'`),
    uniqueIndex("broadcast_consent_source_uidx")
      .on(t.organizationId, t.sourceModule, t.sourceRecordId, t.topicKey)
      .where(sql`source_record_id is not null`),
    index("broadcast_consent_email_idx").on(
      t.organizationId,
      t.emailNormalized,
      t.status,
    ),
  ],
);

export interface FrozenBroadcastAudience {
  id: string;
  topicKey: string;
  crmListId: string | null;
  crmFilterJson: z.infer<typeof CrmFilterGroup> | null;
  geoFilterJson: BroadcastGeoFilter | null;
  tagFilterJson: BroadcastTagFilter | null;
  captureFormSlugs: string[];
  requireDoubleOptIn: boolean;
}

export const broadcastCampaigns = pgTable(
  "broadcast_campaigns",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    name: text("name").notNull(),
    broadcastSenderId: uuid("broadcast_sender_id"),
    emailSenderId: uuid("email_sender_id"),
    audienceId: uuid("audience_id"),
    topicKey: text("topic_key").notNull().default("*"),
    subject: text("subject").notNull(),
    previewText: text("preview_text"),
    bodyMarkdown: text("body_markdown").notNull(),
    bodyText: text("body_text"),
    bodyHtml: text("body_html"),
    fromName: text("from_name"),
    fromEmail: text("from_email"),
    replyToEmail: text("reply_to_email"),
    audienceFilter: jsonb("audience_filter")
      .$type<BroadcastAudienceFilter>()
      .notNull()
      .default({}),
    audienceSnapshotJson: jsonb("audience_snapshot_json").$type<
      SegmentedRecipientCandidate[] | null
    >(),
    frozenAudienceJson: jsonb("frozen_audience_json").$type<
      FrozenBroadcastAudience | null
    >(),
    status: text("status")
      .$type<BroadcastCampaignStatus>()
      .notNull()
      .default("draft"),
    scheduledAt: at("scheduled_at"),
    startedAt: at("started_at"),
    sentAt: at("sent_at"),
    pausedAt: at("paused_at"),
    cancelledAt: at("cancelled_at"),
    recipientCount: integer("recipient_count").notNull().default(0),
    queuedCount: integer("queued_count").notNull().default(0),
    sentCount: integer("sent_count").notNull().default(0),
    suppressedCount: integer("suppressed_count").notNull().default(0),
    bouncedCount: integer("bounced_count").notNull().default(0),
    complainedCount: integer("complained_count").notNull().default(0),
    failedCount: integer("failed_count").notNull().default(0),
    rejectedCount: integer("rejected_count").notNull().default(0),
    blockedCount: integer("blocked_count").notNull().default(0),
    version: integer("version").notNull().default(1),
    createdByActorKind: text("created_by_actor_kind"),
    createdByActorId: text("created_by_actor_id"),
    sentByActorKind: text("sent_by_actor_kind"),
    sentByActorId: text("sent_by_actor_id"),
    executionAuthorizationId: uuid("execution_authorization_id"),
    createdAt: at("created_at").notNull(),
    updatedAt: at("updated_at").notNull(),
  },
  (t) => [
    primaryKey({
      name: "broadcast_campaigns_pk",
      columns: [t.organizationId, t.id],
    }),
    index("broadcast_campaigns_status_scheduled_idx").on(
      t.organizationId,
      t.status,
      t.scheduledAt,
    ),
    index("broadcast_campaigns_sender_status_idx").on(
      t.organizationId,
      t.broadcastSenderId,
      t.status,
    ),
    index("broadcast_campaigns_updated_idx").on(
      t.organizationId,
      t.updatedAt,
      t.id,
    ),
    check(
      "broadcast_campaigns_status_chk",
      sql`${t.status} in ('draft', 'scheduled', 'sending', 'paused', 'paused_circuit_breaker', 'paused_policy_revoked', 'sent', 'cancelled')`,
    ),
    check(
      "broadcast_campaigns_recipient_count_chk",
      sql`${t.recipientCount} >= 0`,
    ),
    check("broadcast_campaigns_queued_count_chk", sql`${t.queuedCount} >= 0`),
    check("broadcast_campaigns_sent_count_chk", sql`${t.sentCount} >= 0`),
    check(
      "broadcast_campaigns_suppressed_count_chk",
      sql`${t.suppressedCount} >= 0`,
    ),
    check("broadcast_campaigns_bounced_count_chk", sql`${t.bouncedCount} >= 0`),
    check(
      "broadcast_campaigns_complained_count_chk",
      sql`${t.complainedCount} >= 0`,
    ),
    check("broadcast_campaigns_failed_count_chk", sql`${t.failedCount} >= 0`),
    check(
      "broadcast_campaigns_rejected_count_chk",
      sql`${t.rejectedCount} >= 0`,
    ),
    check("broadcast_campaigns_blocked_count_chk", sql`${t.blockedCount} >= 0`),
    check("broadcast_campaigns_version_chk", sql`${t.version} >= 1`),
  ],
);

export const broadcastDeliveries = pgTable(
  "broadcast_deliveries",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    campaignId: uuid("campaign_id").notNull(),
    contactId: uuid("contact_id"),
    email: text("email").notNull(),
    consentRecordId: uuid("consent_record_id"),
    variablesJson: jsonb("variables_json")
      .$type<Record<string, string>>()
      .notNull()
      .default({}),
    dispatchId: uuid("dispatch_id"),
    status: text("status")
      .$type<BroadcastDeliveryStatus>()
      .notNull()
      .default("queued"),
    attemptedByActorKind: text("attempted_by_actor_kind"),
    attemptedByActorId: text("attempted_by_actor_id"),
    leaseExpiresAt: at("lease_expires_at"),
    leaseToken: uuid("lease_token"),
    providerMessageId: text("provider_message_id"),
    internetMessageId: text("internet_message_id"),
    feedbackKind: text("feedback_kind").$type<BroadcastFeedbackKind | null>(),
    feedbackEventId: text("feedback_event_id"),
    feedbackRecordedAt: at("feedback_recorded_at"),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: at("next_attempt_at"),
    sentAt: at("sent_at"),
    createdAt: at("created_at").notNull(),
    updatedAt: at("updated_at").notNull(),
  },
  (t) => [
    primaryKey({
      name: "broadcast_deliveries_pk",
      columns: [t.organizationId, t.id],
    }),
    foreignKey({
      name: "broadcast_deliveries_campaign_fk",
      columns: [t.organizationId, t.campaignId],
      foreignColumns: [broadcastCampaigns.organizationId, broadcastCampaigns.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "broadcast_deliveries_contact_fk",
      columns: [t.organizationId, t.contactId],
      foreignColumns: [contacts.organizationId, contacts.id],
    }).onDelete("set null"),
    uniqueIndex("broadcast_deliveries_campaign_email_uidx").on(
      t.organizationId,
      t.campaignId,
      t.email,
    ),
    uniqueIndex("broadcast_deliveries_feedback_event_uidx")
      .on(t.organizationId, t.feedbackEventId)
      .where(sql`feedback_event_id is not null`),
    index("broadcast_deliveries_active_idx")
      .on(t.organizationId, t.status, t.nextAttemptAt, t.leaseExpiresAt)
      .where(sql`${t.status} in ('queued', 'sending')`),
    index("broadcast_deliveries_campaign_created_idx").on(
      t.organizationId,
      t.campaignId,
      t.createdAt,
      t.id,
    ),
    index("broadcast_deliveries_provider_msg_idx").on(
      t.organizationId,
      t.providerMessageId,
    ),
    index("broadcast_deliveries_campaign_sent_idx").on(
      t.organizationId,
      t.campaignId,
      t.sentAt,
    ),
    index("broadcast_deliveries_email_sent_idx").on(
      t.organizationId,
      t.email,
      t.sentAt,
    ),
    check(
      "broadcast_deliveries_status_chk",
      sql`${t.status} in ('queued', 'sending', 'sent', 'suppressed', 'bounced', 'failed', 'rejected', 'blocked')`,
    ),
    check(
      "broadcast_deliveries_feedback_kind_chk",
      sql`${t.feedbackKind} is null or ${t.feedbackKind} in ('hard_bounce', 'complaint')`,
    ),
    check("broadcast_deliveries_attempts_chk", sql`${t.attempts} >= 0`),
  ],
);

export const broadcastSuppressions = pgTable(
  "broadcast_suppressions",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    email: text("email").notNull(),
    reason: text("reason").$type<BroadcastSuppressionReason>().notNull(),
    source: text("source"),
    campaignId: uuid("campaign_id"),
    createdBy: text("created_by"),
    createdAt: at("created_at").notNull(),
    updatedAt: at("updated_at").notNull(),
  },
  (t) => [
    primaryKey({
      name: "broadcast_suppressions_pk",
      columns: [t.organizationId, t.id],
    }),
    foreignKey({
      name: "broadcast_suppressions_campaign_fk",
      columns: [t.organizationId, t.campaignId],
      foreignColumns: [broadcastCampaigns.organizationId, broadcastCampaigns.id],
    }).onDelete("set null"),
    uniqueIndex("broadcast_suppressions_org_email_uidx").on(
      t.organizationId,
      t.email,
    ),
    index("broadcast_suppressions_updated_idx").on(
      t.organizationId,
      t.updatedAt,
      t.id,
    ),
    check(
      "broadcast_suppressions_reason_chk",
      sql`${t.reason} in ('unsubscribe', 'hard_bounce', 'complaint', 'manual')`,
    ),
  ],
);

export const broadcastWebhookEvents = pgTable(
  "broadcast_webhook_events",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    provider: text("provider").$type<BroadcastWebhookProvider>().notNull(),
    sourceEventId: text("source_event_id").notNull(),
    eventType: text("event_type").notNull(),
    payloadHash: text("payload_hash").notNull(),
    recipientEmails: text("recipient_emails").array().notNull().default([]),
    providerMessageId: text("provider_message_id"),
    outcome: text("outcome").$type<BroadcastWebhookOutcome>().notNull(),
    processedAt: at("processed_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({
      name: "broadcast_webhook_events_pk",
      columns: [t.organizationId, t.id],
    }),
    uniqueIndex("broadcast_webhook_events_source_uidx").on(
      t.organizationId,
      t.provider,
      t.sourceEventId,
    ),
    uniqueIndex("broadcast_webhook_events_hash_uidx").on(
      t.organizationId,
      t.payloadHash,
    ),
  ],
);
