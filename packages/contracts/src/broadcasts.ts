import { z } from "zod";
import { defineEvent } from "./events.ts";

export const BroadcastCampaignStatus = z.enum([
  "draft",
  "scheduled",
  "sending",
  "paused",
  "sent",
  "cancelled",
]);
export type BroadcastCampaignStatus = z.infer<typeof BroadcastCampaignStatus>;

export const BroadcastDeliveryStatus = z.enum([
  "queued",
  "sending",
  "sent",
  "suppressed",
  "bounced",
  "failed",
  "rejected",
  "blocked",
]);
export type BroadcastDeliveryStatus = z.infer<typeof BroadcastDeliveryStatus>;

export const BroadcastSuppressionReason = z.enum([
  "unsubscribe",
  "hard_bounce",
  "complaint",
  "manual",
]);
export type BroadcastSuppressionReason = z.infer<
  typeof BroadcastSuppressionReason
>;

export const BroadcastAudienceFilter = z.strictObject({
  companyIds: z.array(z.uuid()).max(200).optional(),
  requireEmailOptIn: z.boolean().optional(),
});
export type BroadcastAudienceFilter = z.infer<typeof BroadcastAudienceFilter>;

const BroadcastEmailAddress = z
  .email()
  .max(254)
  .refine((value) => !/[\r\n]/.test(value), "Use one address on one line");

const BroadcastSingleLineSubject = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine(
    (value) => !/[\r\n\0]/.test(value),
    "Subject must be a single line without control characters",
  );

const BroadcastSenderName = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .refine(
    (value) => !/[\r\n\0<>@]/.test(value),
    'Sender name cannot contain line breaks, angle brackets, or "@"',
  );

export const BROADCASTS_SETTINGS = {
  defaultFromName: "defaultFromName",
  defaultFromEmail: "defaultFromEmail",
  replyToEmail: "replyToEmail",
  emailApiKey: "emailApiKey",
  unsubscribeSigningSecret: "unsubscribeSigningSecret",
} as const;

export const BroadcastCampaignView = z.strictObject({
  id: z.uuid(),
  name: z.string().min(1).max(200),
  subject: z.string().min(1).max(200),
  bodyMarkdown: z.string().min(1).max(50000),
  bodyText: z.string().max(50000).nullable(),
  fromName: z.string().max(120).nullable(),
  fromEmail: z.string().max(320).nullable(),
  replyToEmail: z.string().max(320).nullable(),
  audienceFilter: BroadcastAudienceFilter,
  status: BroadcastCampaignStatus,
  scheduledAt: z.iso.datetime({ offset: true }).nullable(),
  startedAt: z.iso.datetime({ offset: true }).nullable(),
  sentAt: z.iso.datetime({ offset: true }).nullable(),
  pausedAt: z.iso.datetime({ offset: true }).nullable(),
  cancelledAt: z.iso.datetime({ offset: true }).nullable(),
  recipientCount: z.number().int().nonnegative(),
  queuedCount: z.number().int().nonnegative(),
  sentCount: z.number().int().nonnegative(),
  suppressedCount: z.number().int().nonnegative(),
  bouncedCount: z.number().int().nonnegative(),
  failedCount: z.number().int().nonnegative(),
  rejectedCount: z.number().int().nonnegative(),
  blockedCount: z.number().int().nonnegative(),
  version: z.number().int().positive(),
  createdBy: z.string().nullable(),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
});
export type BroadcastCampaignView = z.infer<typeof BroadcastCampaignView>;

/** Concise row for ADR 0076 list output. */
export const BroadcastCampaignSummaryView = z.strictObject({
  id: z.uuid(),
  name: z.string().min(1).max(200),
  subject: z.string().min(1).max(200),
  status: BroadcastCampaignStatus,
  scheduledAt: z.iso.datetime({ offset: true }).nullable(),
  sentAt: z.iso.datetime({ offset: true }).nullable(),
  recipientCount: z.number().int().nonnegative(),
  sentCount: z.number().int().nonnegative(),
  failedCount: z.number().int().nonnegative(),
  suppressedCount: z.number().int().nonnegative(),
  version: z.number().int().positive(),
  updatedAt: z.iso.datetime({ offset: true }),
});
export type BroadcastCampaignSummaryView = z.infer<
  typeof BroadcastCampaignSummaryView
>;

export const BroadcastCampaignSummaryPage = z.strictObject({
  rows: z.array(BroadcastCampaignSummaryView),
  nextCursor: z.string().nullable(),
});
export type BroadcastCampaignSummaryPage = z.infer<
  typeof BroadcastCampaignSummaryPage
>;

export const BroadcastCampaignPage = z.strictObject({
  rows: z.array(z.union([BroadcastCampaignSummaryView, BroadcastCampaignView])),
  nextCursor: z.string().nullable(),
});
export type BroadcastCampaignPage = z.infer<typeof BroadcastCampaignPage>;

export const BroadcastDeliveryView = z.strictObject({
  id: z.uuid(),
  campaignId: z.uuid(),
  contactId: z.uuid().nullable(),
  email: z.string().max(320),
  status: BroadcastDeliveryStatus,
  attempts: z.number().int().nonnegative(),
  nextAttemptAt: z.iso.datetime({ offset: true }).nullable(),
  providerMessageId: z.string().max(998).nullable(),
  errorCode: z.string().max(200).nullable(),
  errorMessage: z.string().max(1000).nullable(),
  sentAt: z.iso.datetime({ offset: true }).nullable(),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
});
export type BroadcastDeliveryView = z.infer<typeof BroadcastDeliveryView>;

export const BroadcastDeliveryPage = z.strictObject({
  rows: z.array(BroadcastDeliveryView),
  nextCursor: z.string().nullable(),
});
export type BroadcastDeliveryPage = z.infer<typeof BroadcastDeliveryPage>;

export const BroadcastSuppressionView = z.strictObject({
  email: z.string().max(320),
  reason: BroadcastSuppressionReason,
  source: z.string().max(200).nullable(),
  createdBy: z.string().nullable(),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
});
export type BroadcastSuppressionView = z.infer<typeof BroadcastSuppressionView>;

export const BroadcastSuppressionPage = z.strictObject({
  rows: z.array(BroadcastSuppressionView),
  nextCursor: z.string().nullable(),
});
export type BroadcastSuppressionPage = z.infer<typeof BroadcastSuppressionPage>;

export const BroadcastAudiencePreviewView = z.strictObject({
  totalContacts: z.number().int().nonnegative(),
  sendableCount: z.number().int().nonnegative(),
  suppressedCount: z.number().int().nonnegative(),
  missingEmailCount: z.number().int().nonnegative(),
  optOutCount: z.number().int().nonnegative(),
});
export type BroadcastAudiencePreviewView = z.infer<
  typeof BroadcastAudiencePreviewView
>;

export const ListBroadcastCampaigns = z.strictObject({
  status: BroadcastCampaignStatus.optional(),
  limit: z.number().int().min(1).max(100).default(50),
  cursor: z.string().max(200).optional(),
});
export type ListBroadcastCampaigns = z.infer<typeof ListBroadcastCampaigns>;

export const GetBroadcastCampaign = z.strictObject({
  id: z.uuid(),
});
export type GetBroadcastCampaign = z.infer<typeof GetBroadcastCampaign>;

export const CreateBroadcastCampaign = z.strictObject({
  name: z.string().trim().min(1).max(200),
  subject: BroadcastSingleLineSubject,
  bodyMarkdown: z.string().trim().min(1).max(50000),
  bodyText: z.string().trim().min(1).max(50000).nullable().optional(),
  fromName: BroadcastSenderName.nullable().optional(),
  fromEmail: BroadcastEmailAddress.nullable().optional(),
  replyToEmail: BroadcastEmailAddress.nullable().optional(),
  audienceFilter: BroadcastAudienceFilter.optional(),
});
export type CreateBroadcastCampaign = z.infer<typeof CreateBroadcastCampaign>;

export const UpdateBroadcastCampaign = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive().optional(),
  name: z.string().trim().min(1).max(200).optional(),
  subject: BroadcastSingleLineSubject.optional(),
  bodyMarkdown: z.string().trim().min(1).max(50000).optional(),
  bodyText: z.string().trim().min(1).max(50000).nullable().optional(),
  fromName: BroadcastSenderName.nullable().optional(),
  fromEmail: BroadcastEmailAddress.nullable().optional(),
  replyToEmail: BroadcastEmailAddress.nullable().optional(),
  audienceFilter: BroadcastAudienceFilter.optional(),
});
export type UpdateBroadcastCampaign = z.infer<typeof UpdateBroadcastCampaign>;

export const PreviewBroadcastAudience = z.strictObject({
  campaignId: z.uuid().optional(),
  audienceFilter: BroadcastAudienceFilter.optional(),
});
export type PreviewBroadcastAudience = z.infer<typeof PreviewBroadcastAudience>;

export const ScheduleBroadcastCampaign = z.strictObject({
  id: z.uuid(),
  scheduledAt: z.iso.datetime({ offset: true }),
  expectedVersion: z.number().int().positive().optional(),
});
export type ScheduleBroadcastCampaign = z.infer<
  typeof ScheduleBroadcastCampaign
>;

export const SendBroadcastCampaign = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive().optional(),
});
export type SendBroadcastCampaign = z.infer<typeof SendBroadcastCampaign>;

export const PauseBroadcastCampaign = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive().optional(),
});
export type PauseBroadcastCampaign = z.infer<typeof PauseBroadcastCampaign>;

export const CancelBroadcastCampaign = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive().optional(),
});
export type CancelBroadcastCampaign = z.infer<typeof CancelBroadcastCampaign>;

export const ListBroadcastDeliveries = z.strictObject({
  campaignId: z.uuid(),
  status: BroadcastDeliveryStatus.optional(),
  limit: z.number().int().min(1).max(100).default(50),
  cursor: z.string().max(200).optional(),
});
export type ListBroadcastDeliveries = z.infer<typeof ListBroadcastDeliveries>;

export const ListBroadcastSuppressions = z.strictObject({
  reason: BroadcastSuppressionReason.optional(),
  limit: z.number().int().min(1).max(100).default(50),
  cursor: z.string().max(200).optional(),
});
export type ListBroadcastSuppressions = z.infer<
  typeof ListBroadcastSuppressions
>;

export const AddBroadcastSuppression = z.strictObject({
  email: BroadcastEmailAddress,
  reason: BroadcastSuppressionReason.default("manual"),
  source: z.string().trim().min(1).max(200).optional(),
});
export type AddBroadcastSuppression = z.infer<typeof AddBroadcastSuppression>;

export const RemoveBroadcastSuppression = z.strictObject({
  email: BroadcastEmailAddress,
});
export type RemoveBroadcastSuppression = z.infer<
  typeof RemoveBroadcastSuppression
>;

/** Metadata-only events; never include email addresses, subjects, or bodies. */
export const broadcastsEvents = [
  defineEvent(
    "broadcasts.campaign.created",
    z.strictObject({
      campaignId: z.uuid(),
      status: BroadcastCampaignStatus,
      version: z.number().int().positive(),
    }),
  ),
  defineEvent(
    "broadcasts.campaign.updated",
    z.strictObject({
      campaignId: z.uuid(),
      status: BroadcastCampaignStatus,
      version: z.number().int().positive(),
    }),
  ),
  defineEvent(
    "broadcasts.campaign.scheduled",
    z.strictObject({
      campaignId: z.uuid(),
      status: z.literal("scheduled"),
      scheduledAt: z.iso.datetime({ offset: true }),
      version: z.number().int().positive(),
    }),
  ),
  defineEvent(
    "broadcasts.campaign.sending",
    z.strictObject({
      campaignId: z.uuid(),
      status: z.literal("sending"),
      recipientCount: z.number().int().nonnegative(),
      version: z.number().int().positive(),
    }),
  ),
  defineEvent(
    "broadcasts.campaign.sent",
    z.strictObject({
      campaignId: z.uuid(),
      status: z.literal("sent"),
      recipientCount: z.number().int().nonnegative(),
      sentCount: z.number().int().nonnegative(),
      suppressedCount: z.number().int().nonnegative(),
      failedCount: z.number().int().nonnegative(),
      version: z.number().int().positive(),
    }),
  ),
  defineEvent(
    "broadcasts.campaign.paused",
    z.strictObject({
      campaignId: z.uuid(),
      status: z.literal("paused"),
      version: z.number().int().positive(),
    }),
  ),
  defineEvent(
    "broadcasts.campaign.cancelled",
    z.strictObject({
      campaignId: z.uuid(),
      status: z.literal("cancelled"),
      version: z.number().int().positive(),
    }),
  ),
  defineEvent(
    "broadcasts.suppression.added",
    z.strictObject({
      reason: BroadcastSuppressionReason,
      source: z.string().max(200).nullable(),
    }),
  ),
  defineEvent(
    "broadcasts.suppression.removed",
    z.strictObject({
      removed: z.boolean(),
    }),
  ),
] as const;
