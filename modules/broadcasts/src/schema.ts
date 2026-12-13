import { sql } from "drizzle-orm";
import {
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
import { contacts } from "@owneverything/core";
import type {
  BroadcastAudienceFilter,
  BroadcastCampaignStatus,
  BroadcastDeliveryStatus,
  BroadcastSuppressionReason,
} from "@owneverything/contracts";

const at = (name: string) =>
  timestamp(name, { withTimezone: true, mode: "date" });

export const broadcastCampaigns = pgTable(
  "broadcast_campaigns",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    name: text("name").notNull(),
    subject: text("subject").notNull(),
    bodyMarkdown: text("body_markdown").notNull(),
    bodyText: text("body_text"),
    fromName: text("from_name"),
    fromEmail: text("from_email"),
    replyToEmail: text("reply_to_email"),
    audienceFilter: jsonb("audience_filter")
      .$type<BroadcastAudienceFilter>()
      .notNull()
      .default({}),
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
    failedCount: integer("failed_count").notNull().default(0),
    rejectedCount: integer("rejected_count").notNull().default(0),
    blockedCount: integer("blocked_count").notNull().default(0),
    version: integer("version").notNull().default(1),
    createdByActorKind: text("created_by_actor_kind"),
    createdByActorId: text("created_by_actor_id"),
    sentByActorKind: text("sent_by_actor_kind"),
    sentByActorId: text("sent_by_actor_id"),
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
    index("broadcast_campaigns_updated_idx").on(
      t.organizationId,
      t.updatedAt,
      t.id,
    ),
    check(
      "broadcast_campaigns_status_chk",
      sql`${t.status} in ('draft', 'scheduled', 'sending', 'paused', 'sent', 'cancelled')`,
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
    status: text("status")
      .$type<BroadcastDeliveryStatus>()
      .notNull()
      .default("queued"),
    attemptedByActorKind: text("attempted_by_actor_kind"),
    attemptedByActorId: text("attempted_by_actor_id"),
    leaseExpiresAt: at("lease_expires_at"),
    leaseToken: uuid("lease_token"),
    providerMessageId: text("provider_message_id"),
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
    index("broadcast_deliveries_active_idx")
      .on(t.organizationId, t.status, t.nextAttemptAt, t.leaseExpiresAt)
      .where(sql`${t.status} in ('queued', 'sending')`),
    index("broadcast_deliveries_campaign_created_idx").on(
      t.organizationId,
      t.campaignId,
      t.createdAt,
      t.id,
    ),
    check(
      "broadcast_deliveries_status_chk",
      sql`${t.status} in ('queued', 'sending', 'sent', 'suppressed', 'bounced', 'failed', 'rejected', 'blocked')`,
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
