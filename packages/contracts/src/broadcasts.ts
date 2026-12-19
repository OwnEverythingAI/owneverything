import { z } from "zod";
import { CrmFilterGroup } from "./crm.ts";
import { DnsPreflightResult } from "./email.ts";
import { defineEvent } from "./events.ts";

export const BroadcastCampaignStatus = z.enum([
  "draft",
  "scheduled",
  "sending",
  "paused",
  "paused_circuit_breaker",
  "paused_policy_revoked",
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

export const BroadcastProviderKind = z.enum([
  "resend",
  "postmark",
  "ses",
  "custom",
]);
export type BroadcastProviderKind = z.infer<typeof BroadcastProviderKind>;

export const BroadcastSenderStatus = z.enum([
  "pending_dns",
  "active",
  "paused_circuit_breaker",
  "disabled",
]);
export type BroadcastSenderStatus = z.infer<typeof BroadcastSenderStatus>;

export const BroadcastSenderKey = z
  .string()
  .trim()
  .min(2)
  .max(64)
  .regex(/^[a-z0-9](?:[a-z0-9_-]{0,62}[a-z0-9])$/);
export type BroadcastSenderKey = z.infer<typeof BroadcastSenderKey>;

export const BroadcastTopicKey = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^(?:\*|[a-z0-9][a-z0-9_-]{0,79})$/);
export type BroadcastTopicKey = z.infer<typeof BroadcastTopicKey>;

export const BroadcastSlug = z
  .string()
  .trim()
  .min(2)
  .max(80)
  .regex(/^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])$/);
export type BroadcastSlug = z.infer<typeof BroadcastSlug>;

export const BroadcastFeedbackKind = z.enum(["hard_bounce", "complaint"]);
export type BroadcastFeedbackKind = z.infer<typeof BroadcastFeedbackKind>;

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

const BroadcastPreviewText = z
  .string()
  .trim()
  .max(300)
  .refine(
    (value) => !/[\r\n\0]/.test(value),
    "Preview text must be a single line without control characters",
  );

export const BROADCASTS_SETTINGS = {
  defaultFromName: "defaultFromName",
  defaultFromEmail: "defaultFromEmail",
  replyToEmail: "replyToEmail",
  emailApiKey: "emailApiKey",
  emailWebhookSecret: "emailWebhookSecret",
  unsubscribeSigningSecret: "unsubscribeSigningSecret",
} as const;

/* ---- Senders ---- */

export const BroadcastSenderView = z.strictObject({
  id: z.uuid(),
  emailSenderId: z.uuid(),
  senderKey: BroadcastSenderKey,
  label: z.string().min(1).max(120),
  providerKind: BroadcastProviderKind,
  fromAddress: z.string().max(320),
  replyTo: z.string().max(320).nullable(),
  domainNormalized: z.string().min(3).max(253),
  dkimSelectors: z.array(z.string().min(1).max(63)),
  credentialVersion: z.number().int().positive(),
  hasApiKey: z.boolean(),
  hasWebhookSecret: z.boolean(),
  status: BroadcastSenderStatus,
  dnsCheckedAt: z.iso.datetime({ offset: true }).nullable(),
  dnsStatus: DnsPreflightResult.nullable(),
  dailyCap: z.number().int().positive(),
  sentCountTotal: z.number().int().nonnegative(),
  bouncedCountTotal: z.number().int().nonnegative(),
  complainedCountTotal: z.number().int().nonnegative(),
  cbResetSentTotal: z.number().int().nonnegative(),
  cbResetBouncedTotal: z.number().int().nonnegative(),
  cbResetComplainedTotal: z.number().int().nonnegative(),
  cbResetAt: z.iso.datetime({ offset: true }).nullable(),
  circuitBreakerPaused: z.boolean(),
  circuitBreakerReason: z.string().nullable(),
  pausedAt: z.iso.datetime({ offset: true }).nullable(),
  version: z.number().int().positive(),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
});
export type BroadcastSenderView = z.infer<typeof BroadcastSenderView>;

export const BroadcastSenderPage = z.strictObject({
  rows: z.array(BroadcastSenderView),
  nextCursor: z.string().nullable(),
});
export type BroadcastSenderPage = z.infer<typeof BroadcastSenderPage>;

export const RegisterBroadcastSender = z.strictObject({
  senderKey: BroadcastSenderKey,
  label: z.string().trim().min(1).max(120),
  providerKind: BroadcastProviderKind.default("resend"),
  fromAddress: BroadcastEmailAddress,
  replyTo: BroadcastEmailAddress.nullable().optional(),
  dkimSelectors: z.array(z.string().trim().min(1).max(63)).max(10).default([]),
  dailyCap: z.number().int().min(1).max(100_000).default(200),
  apiKey: z.string().trim().min(1).max(500).optional(),
  webhookSecret: z.string().trim().min(1).max(500).optional(),
});
export type RegisterBroadcastSender = z.infer<typeof RegisterBroadcastSender>;

export const VerifyBroadcastSenderDns = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive().optional(),
  dkimSelectors: z.array(z.string().trim().min(1).max(63)).max(10).optional(),
});
export type VerifyBroadcastSenderDns = z.infer<typeof VerifyBroadcastSenderDns>;

export const UpdateBroadcastSender = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive().optional(),
  label: z.string().trim().min(1).max(120).optional(),
  replyTo: BroadcastEmailAddress.nullable().optional(),
  dkimSelectors: z.array(z.string().trim().min(1).max(63)).max(10).optional(),
  dailyCap: z.number().int().min(1).max(100_000).optional(),
  status: z.enum(["active", "disabled"]).optional(),
  resetCircuitBreaker: z.boolean().optional(),
  reason: z.string().trim().max(300).optional(),
  apiKey: z.string().trim().min(1).max(500).optional(),
  webhookSecret: z.string().trim().min(1).max(500).optional(),
});
export type UpdateBroadcastSender = z.infer<typeof UpdateBroadcastSender>;

export const ListBroadcastSenders = z.strictObject({
  status: BroadcastSenderStatus.optional(),
  limit: z.number().int().min(1).max(100).default(50),
  cursor: z.string().max(200).optional(),
});
export type ListBroadcastSenders = z.infer<typeof ListBroadcastSenders>;

/* ---- Audiences & Segmentation ---- */

export const BroadcastGeoFilter = z.strictObject({
  cities: z.array(z.string().trim().min(1).max(120)).max(50).optional(),
  regions: z.array(z.string().trim().min(1).max(120)).max(50).optional(),
  countries: z.array(z.string().trim().min(1).max(80)).max(50).optional(),
  townAttributeKey: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[a-z][a-z0-9_]*$/)
    .optional(),
});
export type BroadcastGeoFilter = z.infer<typeof BroadcastGeoFilter>;

export const BroadcastTagFilter = z.strictObject({
  tags: z.array(z.string().trim().min(1).max(80)).min(1).max(50),
  matchMode: z.enum(["any", "all"]).default("any"),
  attributeKey: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[a-z][a-z0-9_]*$/)
    .optional(),
});
export type BroadcastTagFilter = z.infer<typeof BroadcastTagFilter>;

export const BroadcastAudienceView = z.strictObject({
  id: z.uuid(),
  name: z.string().min(1).max(120),
  slug: BroadcastSlug,
  description: z.string().max(500).nullable(),
  topicKey: BroadcastTopicKey,
  crmListId: z.uuid().nullable(),
  crmFilter: CrmFilterGroup.nullable(),
  geoFilter: BroadcastGeoFilter.nullable(),
  tagFilter: BroadcastTagFilter.nullable(),
  captureFormSlugs: z.array(z.string().min(1).max(64)),
  requireDoubleOptIn: z.boolean(),
  estimatedCount: z.number().int().nonnegative(),
  lastEvaluatedAt: z.iso.datetime({ offset: true }).nullable(),
  version: z.number().int().positive(),
  createdBy: z.string(),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
});
export type BroadcastAudienceView = z.infer<typeof BroadcastAudienceView>;

export const BroadcastAudiencePage = z.strictObject({
  rows: z.array(BroadcastAudienceView),
  nextCursor: z.string().nullable(),
});
export type BroadcastAudiencePage = z.infer<typeof BroadcastAudiencePage>;

export const CreateBroadcastAudience = z.strictObject({
  name: z.string().trim().min(1).max(120),
  slug: BroadcastSlug,
  description: z.string().trim().max(500).nullable().optional(),
  topicKey: BroadcastTopicKey.default("*"),
  crmListId: z.uuid().nullable().optional(),
  crmFilter: CrmFilterGroup.nullable().optional(),
  geoFilter: BroadcastGeoFilter.nullable().optional(),
  tagFilter: BroadcastTagFilter.nullable().optional(),
  captureFormSlugs: z.array(z.string().trim().min(1).max(64)).max(30).default([]),
  requireDoubleOptIn: z.literal(true).default(true),
});
export type CreateBroadcastAudience = z.infer<typeof CreateBroadcastAudience>;

export const UpdateBroadcastAudience = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive().optional(),
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().max(500).nullable().optional(),
  topicKey: BroadcastTopicKey.optional(),
  crmListId: z.uuid().nullable().optional(),
  crmFilter: CrmFilterGroup.nullable().optional(),
  geoFilter: BroadcastGeoFilter.nullable().optional(),
  tagFilter: BroadcastTagFilter.nullable().optional(),
  captureFormSlugs: z.array(z.string().trim().min(1).max(64)).max(30).optional(),
});
export type UpdateBroadcastAudience = z.infer<typeof UpdateBroadcastAudience>;

export const ListBroadcastAudiences = z.strictObject({
  topicKey: BroadcastTopicKey.optional(),
  limit: z.number().int().min(1).max(100).default(50),
  cursor: z.string().max(200).optional(),
});
export type ListBroadcastAudiences = z.infer<typeof ListBroadcastAudiences>;

export const PreviewBroadcastSegmentedAudience = z.strictObject({
  id: z.uuid(),
  limit: z.number().int().min(1).max(100).default(25),
});
export type PreviewBroadcastSegmentedAudience = z.infer<
  typeof PreviewBroadcastSegmentedAudience
>;

export const SegmentedRecipientCandidate = z.strictObject({
  emailNormalized: BroadcastEmailAddress,
  crmContactId: z.uuid().nullable(),
  displayName: z.string().nullable(),
  variables: z.record(z.string(), z.string()),
  matchedTowns: z.array(z.string()),
  matchedTags: z.array(z.string()),
});
export type SegmentedRecipientCandidate = z.infer<
  typeof SegmentedRecipientCandidate
>;

export const BroadcastAudienceSegmentedPreviewResult = z.strictObject({
  audienceId: z.uuid(),
  totalMatchedCrm: z.number().int().nonnegative(),
  eligibleCount: z.number().int().nonnegative(),
  excludedMissingConsentCount: z.number().int().nonnegative(),
  excludedSuppressedCount: z.number().int().nonnegative(),
  sample: z.array(SegmentedRecipientCandidate),
  evaluatedAt: z.iso.datetime({ offset: true }),
});
export type BroadcastAudienceSegmentedPreviewResult = z.infer<
  typeof BroadcastAudienceSegmentedPreviewResult
>;

/* ---- Consent Records ---- */

export const BroadcastConsentStatus = z.enum(["confirmed", "revoked"]);
export type BroadcastConsentStatus = z.infer<typeof BroadcastConsentStatus>;

export const BroadcastConsentProofKind = z.enum([
  "capture_doi",
  "api_double_opt_in",
  "verified_import",
]);
export type BroadcastConsentProofKind = z.infer<
  typeof BroadcastConsentProofKind
>;

export const BroadcastConsentRecordView = z.strictObject({
  id: z.uuid(),
  emailNormalized: BroadcastEmailAddress,
  topicKey: BroadcastTopicKey,
  status: BroadcastConsentStatus,
  proofKind: BroadcastConsentProofKind,
  consentSource: z.string().min(1).max(200),
  sourceModule: z.string().nullable(),
  sourceRecordId: z.string().nullable(),
  confirmedAt: z.iso.datetime({ offset: true }),
  revokedAt: z.iso.datetime({ offset: true }).nullable(),
  revokeReason: z.string().nullable(),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
});
export type BroadcastConsentRecordView = z.infer<
  typeof BroadcastConsentRecordView
>;

export const BroadcastConsentRecordPage = z.strictObject({
  rows: z.array(BroadcastConsentRecordView),
  nextCursor: z.string().nullable(),
});
export type BroadcastConsentRecordPage = z.infer<
  typeof BroadcastConsentRecordPage
>;

export const RecordBroadcastConsent = z.strictObject({
  email: BroadcastEmailAddress,
  topicKey: BroadcastTopicKey.default("*"),
  proofKind: z.enum(["api_double_opt_in", "verified_import"]),
  consentSource: z.string().trim().min(1).max(200),
  confirmedAt: z.iso.datetime({ offset: true }).optional(),
  sourceModule: z.string().trim().min(1).max(80).optional(),
  sourceRecordId: z.string().trim().min(1).max(200).optional(),
  verificationTokenHash: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});
export type RecordBroadcastConsent = z.infer<typeof RecordBroadcastConsent>;

export const RevokeBroadcastConsent = z.strictObject({
  email: BroadcastEmailAddress,
  topicKey: BroadcastTopicKey.optional(),
  reason: z.string().trim().min(1).max(200).default("manual_revoke"),
});
export type RevokeBroadcastConsent = z.infer<typeof RevokeBroadcastConsent>;

export const ListBroadcastConsentRecords = z.strictObject({
  email: z.string().trim().max(320).optional(),
  topicKey: BroadcastTopicKey.optional(),
  status: BroadcastConsentStatus.optional(),
  limit: z.number().int().min(1).max(100).default(50),
  cursor: z.string().max(200).optional(),
});
export type ListBroadcastConsentRecords = z.infer<
  typeof ListBroadcastConsentRecords
>;

/* ---- Campaigns & Deliveries ---- */

export const BroadcastCampaignView = z.strictObject({
  id: z.uuid(),
  name: z.string().min(1).max(200),
  subject: z.string().min(1).max(200),
  bodyMarkdown: z.string().min(1).max(50000),
  bodyText: z.string().max(50000).nullable(),
  bodyHtml: z.string().max(250000).nullable().optional(),
  previewText: z.string().max(300).nullable().optional(),
  broadcastSenderId: z.uuid().nullable().optional(),
  emailSenderId: z.uuid().nullable().optional(),
  audienceId: z.uuid().nullable().optional(),
  topicKey: BroadcastTopicKey.optional(),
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
  complainedCount: z.number().int().nonnegative().optional(),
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
  internetMessageId: z.string().max(998).nullable().optional(),
  dispatchId: z.uuid().nullable().optional(),
  consentRecordId: z.uuid().nullable().optional(),
  feedbackKind: BroadcastFeedbackKind.nullable().optional(),
  feedbackEventId: z.string().max(300).nullable().optional(),
  feedbackRecordedAt: z.iso.datetime({ offset: true }).nullable().optional(),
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
  broadcastSenderId: z.uuid().optional(),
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
  bodyMarkdown: z.string().trim().min(1).max(18000),
  bodyText: z.string().trim().min(1).max(50000).nullable().optional(),
  bodyHtml: z.string().max(250000).nullable().optional(),
  previewText: BroadcastPreviewText.nullable().optional(),
  broadcastSenderId: z.uuid().nullable().optional(),
  audienceId: z.uuid().nullable().optional(),
  topicKey: BroadcastTopicKey.optional(),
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
  bodyMarkdown: z.string().trim().min(1).max(18000).optional(),
  bodyText: z.string().trim().min(1).max(50000).nullable().optional(),
  bodyHtml: z.string().max(250000).nullable().optional(),
  previewText: BroadcastPreviewText.nullable().optional(),
  broadcastSenderId: z.uuid().nullable().optional(),
  audienceId: z.uuid().nullable().optional(),
  topicKey: BroadcastTopicKey.optional(),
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

export const PrepareBroadcastCampaignAudience = z.strictObject({
  id: z.uuid(),
});
export type PrepareBroadcastCampaignAudience = z.infer<
  typeof PrepareBroadcastCampaignAudience
>;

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

export const ResumeBroadcastCampaign = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive().optional(),
});
export type ResumeBroadcastCampaign = z.infer<typeof ResumeBroadcastCampaign>;

export const CancelBroadcastCampaign = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive().optional(),
});
export type CancelBroadcastCampaign = z.infer<typeof CancelBroadcastCampaign>;

export const ListBroadcastDeliveries = z.strictObject({
  campaignId: z.uuid(),
  status: BroadcastDeliveryStatus.optional(),
  feedbackKind: BroadcastFeedbackKind.optional(),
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

/* ---- Webhooks ---- */

export const BroadcastWebhookProvider = z.enum([
  "resend",
  "postmark",
  "ses",
  "standard_webhook",
]);
export type BroadcastWebhookProvider = z.infer<typeof BroadcastWebhookProvider>;

export const BroadcastWebhookOutcome = z.enum(["processed", "ignored"]);
export type BroadcastWebhookOutcome = z.infer<typeof BroadcastWebhookOutcome>;

export const BroadcastWebhookEventView = z.strictObject({
  id: z.uuid(),
  provider: BroadcastWebhookProvider,
  sourceEventId: z.string().min(1).max(300),
  eventType: z.string().min(1).max(120),
  payloadHash: z.string().regex(/^[a-f0-9]{64}$/),
  recipientEmails: z.array(z.string()),
  providerMessageId: z.string().nullable(),
  outcome: BroadcastWebhookOutcome,
  processedAt: z.iso.datetime({ offset: true }),
});
export type BroadcastWebhookEventView = z.infer<
  typeof BroadcastWebhookEventView
>;

export const BroadcastWebhookEventPage = z.strictObject({
  rows: z.array(BroadcastWebhookEventView),
  nextCursor: z.string().nullable(),
});
export type BroadcastWebhookEventPage = z.infer<
  typeof BroadcastWebhookEventPage
>;

export const ListBroadcastWebhookEvents = z.strictObject({
  provider: BroadcastWebhookProvider.optional(),
  outcome: BroadcastWebhookOutcome.optional(),
  limit: z.number().int().min(1).max(100).default(50),
  cursor: z.string().max(200).optional(),
});
export type ListBroadcastWebhookEvents = z.infer<
  typeof ListBroadcastWebhookEvents
>;

export const BroadcastWebhookNormalizedKind = z.enum([
  "hard_bounce",
  "complaint",
  "ignored",
]);
export type BroadcastWebhookNormalizedKind = z.infer<
  typeof BroadcastWebhookNormalizedKind
>;

export const BroadcastWebhookNormalizedEvent = z.strictObject({
  provider: BroadcastWebhookProvider,
  kind: BroadcastWebhookNormalizedKind,
  outcome: BroadcastWebhookOutcome,
  sourceEventId: z.string().min(1).max(300),
  eventType: z.string().min(1).max(120),
  eventHash: z.string().regex(/^[a-f0-9]{64}$/),
  payloadHash: z.string().regex(/^[a-f0-9]{64}$/),
  organizationId: z.string().min(1).max(200).nullable(),
  recipientEmail: BroadcastEmailAddress.nullable(),
  recipientEmails: z.array(BroadcastEmailAddress),
  providerMessageId: z.string().min(1).max(998).nullable(),
  occurredAt: z.iso.datetime({ offset: true }).nullable(),
  bounceType: z.string().nullable(),
});
export type BroadcastWebhookNormalizedEvent = z.infer<
  typeof BroadcastWebhookNormalizedEvent
>;

export const BroadcastWebhookIngestInput = z.strictObject({
  provider: BroadcastWebhookProvider,
  sourceEventId: z.string().min(1).max(300),
  eventType: z.string().min(1).max(120),
  payloadHash: z.string().regex(/^[a-f0-9]{64}$/),
  kind: BroadcastWebhookNormalizedKind,
  recipientEmails: z.array(BroadcastEmailAddress).max(100),
  providerMessageId: z.string().min(1).max(998).nullable().optional(),
  occurredAt: z.iso.datetime({ offset: true }).nullable().optional(),
  senderId: z.uuid().nullable().optional(),
});
export type BroadcastWebhookIngestInput = z.infer<
  typeof BroadcastWebhookIngestInput
>;

export const BroadcastWebhookIngestResult = z.strictObject({
  ok: z.literal(true),
  duplicate: z.boolean(),
  outcome: BroadcastWebhookOutcome,
  webhookEventId: z.uuid().nullable(),
  suppressedCount: z.number().int().nonnegative(),
  circuitBreakerTripped: z.boolean(),
});
export type BroadcastWebhookIngestResult = z.infer<
  typeof BroadcastWebhookIngestResult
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
      status: z.enum([
        "paused",
        "paused_circuit_breaker",
        "paused_policy_revoked",
      ]),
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
      id: z.uuid(),
      reason: BroadcastSuppressionReason,
    }),
  ),
  defineEvent(
    "broadcasts.suppression.removed",
    z.strictObject({
      removed: z.boolean(),
    }),
  ),
  defineEvent(
    "broadcasts.sender.changed",
    z.strictObject({
      senderId: z.uuid(),
      emailSenderId: z.uuid(),
      status: BroadcastSenderStatus,
      version: z.number().int().positive(),
    }),
  ),
  defineEvent(
    "broadcasts.sender.dns_verified",
    z.strictObject({
      senderId: z.uuid(),
      domainNormalized: z.string(),
      ok: z.boolean(),
    }),
  ),
  defineEvent(
    "broadcasts.audience.changed",
    z.strictObject({
      audienceId: z.uuid(),
      slug: BroadcastSlug,
      topicKey: BroadcastTopicKey,
      version: z.number().int().positive(),
    }),
  ),
  defineEvent(
    "broadcasts.consent.recorded",
    z.strictObject({
      consentRecordId: z.uuid(),
      topicKey: BroadcastTopicKey,
      proofKind: BroadcastConsentProofKind,
    }),
  ),
  defineEvent(
    "broadcasts.consent.revoked",
    z.strictObject({
      consentRecordId: z.uuid(),
      topicKey: BroadcastTopicKey,
      reason: z.string(),
    }),
  ),
  defineEvent(
    "broadcasts.circuit_breaker.tripped",
    z.strictObject({
      senderId: z.uuid(),
      emailSenderId: z.uuid(),
      reason: z.string(),
      bounceRate: z.number().nonnegative(),
      complaintRate: z.number().nonnegative(),
    }),
  ),
  defineEvent(
    "broadcasts.webhook.processed",
    z.strictObject({
      webhookEventId: z.uuid(),
      provider: BroadcastWebhookProvider,
      sourceEventId: z.string(),
      outcome: BroadcastWebhookOutcome,
    }),
  ),
] as const;
