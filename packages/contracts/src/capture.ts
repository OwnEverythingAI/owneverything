import { z } from "zod";
import { EmailAddress, EmailDisplayName } from "./email.ts";
import { defineEvent } from "./events.ts";

const CaptureRecordId = z.uuid();
const CapturePipelineStageKey = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/);
const CaptureCompanyDomain = z
  .string()
  .trim()
  .toLowerCase()
  .max(253)
  .regex(/^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/);

export const CaptureFormSlug = z
  .string()
  .trim()
  .min(2)
  .max(64)
  .regex(/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])$/);
export type CaptureFormSlug = z.infer<typeof CaptureFormSlug>;

export const CaptureFormStatus = z.enum(["active", "paused", "archived"]);
export type CaptureFormStatus = z.infer<typeof CaptureFormStatus>;

export const CaptureSubmissionStatus = z.enum([
  "received",
  "pending_confirmation",
  "confirmed",
  "suppressed",
  "spam_rejected",
]);
export type CaptureSubmissionStatus = z.infer<typeof CaptureSubmissionStatus>;

export const CaptureCrmSyncStatus = z.enum([
  "not_ready",
  "pending",
  "synced",
  "skipped_crm_disabled",
  "failed",
]);
export type CaptureCrmSyncStatus = z.infer<typeof CaptureCrmSyncStatus>;

export const CaptureVerificationTokenStatus = z.enum([
  "pending",
  "consumed",
  "expired",
  "revoked",
]);
export type CaptureVerificationTokenStatus = z.infer<
  typeof CaptureVerificationTokenStatus
>;

export const CaptureVerificationDispatchStatus = z.enum([
  "pending",
  "sending",
  "queued",
  "sent",
  "suppressed",
  "rejected",
  "uncertain",
]);
export type CaptureVerificationDispatchStatus = z.infer<
  typeof CaptureVerificationDispatchStatus
>;

export const CaptureFormFieldType = z.enum([
  "text",
  "email",
  "textarea",
  "select",
  "checkbox",
  "url",
  "phone",
]);
export type CaptureFormFieldType = z.infer<typeof CaptureFormFieldType>;

export const CaptureFormField = z.strictObject({
  key: z.string().regex(/^[a-z][a-z0-9_]{0,47}$/),
  label: z.string().trim().min(1).max(120),
  type: CaptureFormFieldType,
  required: z.boolean().default(false),
  placeholder: z.string().max(160).optional(),
  options: z.array(z.string().trim().min(1).max(80)).max(50).optional(),
  maxLength: z.number().int().min(1).max(4000).optional(),
});
export type CaptureFormField = z.infer<typeof CaptureFormField>;

export const CaptureUtmTouch = z.strictObject({
  utmSource: z.string().trim().max(200).nullable().default(null),
  utmMedium: z.string().trim().max(200).nullable().default(null),
  utmCampaign: z.string().trim().max(200).nullable().default(null),
  utmTerm: z.string().trim().max(200).nullable().default(null),
  utmContent: z.string().trim().max(200).nullable().default(null),
  referrer: z.string().trim().max(1000).nullable().default(null),
  landingPath: z.string().trim().max(500).nullable().default(null),
  occurredAt: z.iso.datetime({ offset: true }),
});
export type CaptureUtmTouch = z.infer<typeof CaptureUtmTouch>;

export const CaptureTokenString = z
  .string()
  .regex(/^v1\.[0-9a-f-]{36}\.\d{1,12}\.[a-f0-9]{64}$/);
export type CaptureTokenString = z.infer<typeof CaptureTokenString>;

export const CaptureFormRecord = z.strictObject({
  id: CaptureRecordId,
  slug: CaptureFormSlug,
  name: z.string().trim().min(1).max(120),
  description: z.string().max(1000).nullable(),
  status: CaptureFormStatus,
  fields: z.array(CaptureFormField),
  doubleOptInRequired: z.boolean(),
  confirmationFrom: EmailAddress.nullable(),
  confirmationSubject: z.string().max(300).nullable(),
  confirmationBodyText: z.string().max(8000).nullable(),
  targetCrmListId: CaptureRecordId.nullable(),
  createDeal: z.boolean(),
  defaultDealStageKey: CapturePipelineStageKey.nullable(),
  defaultDealValueMinor: z.number().int().min(0).nullable(),
  defaultDealCurrency: z.string().regex(/^[A-Z]{3}$/).nullable(),
  createProjectTask: z.boolean(),
  targetProjectId: CaptureRecordId.nullable(),
  redirectUrl: z.string().max(1000).nullable(),
  successMessage: z.string().max(1000).nullable(),
  turnstileEnabled: z.boolean(),
  version: z.number().int().positive(),
  createdBy: z.string(),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
});
export type CaptureFormRecord = z.infer<typeof CaptureFormRecord>;

const captureFormFieldsShape = {
  slug: CaptureFormSlug,
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(1000).nullable().optional(),
  status: CaptureFormStatus.default("active"),
  fields: z.array(CaptureFormField).max(30).default([]),
  doubleOptInRequired: z.boolean().default(true),
  confirmationFrom: EmailAddress.nullable().optional(),
  confirmationSubject: z
    .string()
    .trim()
    .max(300)
    .regex(/^[^\r\n]*$/, "Use a single line")
    .nullable()
    .optional(),
  confirmationBodyText: z.string().trim().max(8000).nullable().optional(),
  targetCrmListId: CaptureRecordId.nullable().optional(),
  createDeal: z.boolean().default(false),
  defaultDealStageKey: CapturePipelineStageKey.nullable().optional(),
  defaultDealValueMinor: z
    .number()
    .int()
    .min(0)
    .max(Number.MAX_SAFE_INTEGER)
    .nullable()
    .optional(),
  defaultDealCurrency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .nullable()
    .optional(),
  createProjectTask: z.boolean().default(false),
  targetProjectId: CaptureRecordId.nullable().optional(),
  redirectUrl: z.string().trim().max(1000).nullable().optional(),
  successMessage: z.string().trim().max(1000).nullable().optional(),
  turnstileEnabled: z.boolean().default(false),
};

export const CreateCaptureForm = z.strictObject(captureFormFieldsShape);
export type CreateCaptureForm = z.infer<typeof CreateCaptureForm>;

export const UpdateCaptureForm = z.strictObject({
  id: CaptureRecordId,
  expectedVersion: z.number().int().positive(),
  slug: CaptureFormSlug.optional(),
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().max(1000).nullable().optional(),
  status: CaptureFormStatus.optional(),
  fields: z.array(CaptureFormField).max(30).optional(),
  doubleOptInRequired: z.boolean().optional(),
  confirmationFrom: EmailAddress.nullable().optional(),
  confirmationSubject: z
    .string()
    .trim()
    .max(300)
    .regex(/^[^\r\n]*$/, "Use a single line")
    .nullable()
    .optional(),
  confirmationBodyText: z.string().trim().max(8000).nullable().optional(),
  targetCrmListId: CaptureRecordId.nullable().optional(),
  createDeal: z.boolean().optional(),
  defaultDealStageKey: CapturePipelineStageKey.nullable().optional(),
  defaultDealValueMinor: z
    .number()
    .int()
    .min(0)
    .max(Number.MAX_SAFE_INTEGER)
    .nullable()
    .optional(),
  defaultDealCurrency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .nullable()
    .optional(),
  createProjectTask: z.boolean().optional(),
  targetProjectId: CaptureRecordId.nullable().optional(),
  redirectUrl: z.string().trim().max(1000).nullable().optional(),
  successMessage: z.string().trim().max(1000).nullable().optional(),
  turnstileEnabled: z.boolean().optional(),
});
export type UpdateCaptureForm = z.infer<typeof UpdateCaptureForm>;

export const GetCaptureForm = z
  .strictObject({
    id: CaptureRecordId.optional(),
    slug: CaptureFormSlug.optional(),
  })
  .refine(
    (v) => v.id !== undefined || v.slug !== undefined,
    "Provide form id or slug",
  );
export type GetCaptureForm = z.infer<typeof GetCaptureForm>;

export const ListCaptureForms = z.strictObject({
  status: CaptureFormStatus.optional(),
  limit: z.number().int().min(1).max(100).default(50),
  after: CaptureRecordId.optional(),
});
export type ListCaptureForms = z.infer<typeof ListCaptureForms>;

export const PublicCaptureFormInput = z.strictObject({
  slug: CaptureFormSlug,
});
export type PublicCaptureFormInput = z.infer<typeof PublicCaptureFormInput>;

export const PublicCaptureFormView = z.strictObject({
  slug: CaptureFormSlug,
  name: z.string(),
  description: z.string().nullable(),
  fields: z.array(CaptureFormField),
  doubleOptInRequired: z.boolean(),
  turnstileEnabled: z.boolean(),
  turnstileSiteKey: z.string().nullable(),
  successMessage: z.string().nullable(),
});
export type PublicCaptureFormView = z.infer<typeof PublicCaptureFormView>;

export const PublicSubmitCaptureInput = z.strictObject({
  slug: CaptureFormSlug,
  email: z.email().max(320),
  displayName: z.string().trim().max(200).nullable().optional(),
  companyName: z.string().trim().max(200).nullable().optional(),
  companyDomain: CaptureCompanyDomain.nullable().optional(),
  phone: z.string().trim().max(40).nullable().optional(),
  title: z.string().trim().max(120).nullable().optional(),
  fields: z.record(z.string().max(64), z.string().max(4000)).optional(),
  utmSource: z.string().trim().max(200).nullable().optional(),
  utmMedium: z.string().trim().max(200).nullable().optional(),
  utmCampaign: z.string().trim().max(200).nullable().optional(),
  utmTerm: z.string().trim().max(200).nullable().optional(),
  utmContent: z.string().trim().max(200).nullable().optional(),
  referrer: z.string().trim().max(1000).nullable().optional(),
  landingPath: z.string().trim().max(500).nullable().optional(),
  ipHash: z.string().max(128).nullable().optional(),
  userAgent: z.string().max(512).nullable().optional(),
  idempotencyHash: z.string().max(128).nullable().optional(),
});
export type PublicSubmitCaptureInput = z.infer<typeof PublicSubmitCaptureInput>;

export const PublicSubmitCaptureResult = z.strictObject({
  submissionId: CaptureRecordId,
  status: CaptureSubmissionStatus,
  doubleOptInRequired: z.boolean(),
  redirectUrl: z.string().nullable(),
  successMessage: z.string().nullable(),
});
export type PublicSubmitCaptureResult = z.infer<
  typeof PublicSubmitCaptureResult
>;

export const PublicConfirmCaptureInput = z.strictObject({
  slug: CaptureFormSlug,
  token: CaptureTokenString,
});
export type PublicConfirmCaptureInput = z.infer<
  typeof PublicConfirmCaptureInput
>;

export const PublicConfirmCaptureResult = z.strictObject({
  submissionId: CaptureRecordId,
  formSlug: CaptureFormSlug,
  alreadyConfirmed: z.boolean(),
  redirectUrl: z.string().nullable(),
  successMessage: z.string().nullable(),
});
export type PublicConfirmCaptureResult = z.infer<
  typeof PublicConfirmCaptureResult
>;

export const CaptureSubmissionRecord = z.strictObject({
  id: CaptureRecordId,
  formId: CaptureRecordId,
  formSlug: CaptureFormSlug,
  emailNormalized: z.string(),
  displayName: z.string().nullable(),
  companyName: z.string().nullable(),
  companyDomain: z.string().nullable(),
  rawPayload: z.record(z.string(), z.unknown()),
  untrustedText: z.literal(true),
  status: CaptureSubmissionStatus,
  crmSyncStatus: CaptureCrmSyncStatus,
  crmContactId: CaptureRecordId.nullable(),
  crmCompanyId: CaptureRecordId.nullable(),
  crmDealId: CaptureRecordId.nullable(),
  crmListEntryId: CaptureRecordId.nullable(),
  projectTaskId: CaptureRecordId.nullable(),
  crmError: z.string().nullable(),
  receivedAt: z.iso.datetime({ offset: true }),
  confirmedAt: z.iso.datetime({ offset: true }).nullable(),
  ingestedAt: z.iso.datetime({ offset: true }).nullable(),
  version: z.number().int().positive(),
});
export type CaptureSubmissionRecord = z.infer<typeof CaptureSubmissionRecord>;

export const ListCaptureSubmissions = z.strictObject({
  formId: CaptureRecordId.optional(),
  status: CaptureSubmissionStatus.optional(),
  crmSyncStatus: CaptureCrmSyncStatus.optional(),
  limit: z.number().int().min(1).max(100).default(50),
  cursor: z
    .strictObject({
      receivedAt: z.iso.datetime({ offset: true }),
      id: CaptureRecordId,
    })
    .optional(),
});
export type ListCaptureSubmissions = z.infer<typeof ListCaptureSubmissions>;

export const CaptureSubmissionPage = z.strictObject({
  rows: z.array(CaptureSubmissionRecord),
  nextCursor: z
    .strictObject({
      receivedAt: z.iso.datetime({ offset: true }),
      id: CaptureRecordId,
    })
    .nullable(),
});
export type CaptureSubmissionPage = z.infer<typeof CaptureSubmissionPage>;

export const GetCaptureSubmission = z.strictObject({
  id: CaptureRecordId,
});
export type GetCaptureSubmission = z.infer<typeof GetCaptureSubmission>;

export const RetryCaptureCrmSync = z.strictObject({
  id: CaptureRecordId,
});
export type RetryCaptureCrmSync = z.infer<typeof RetryCaptureCrmSync>;

export const RecordCaptureSyncInput = z.strictObject({
  submissionId: CaptureRecordId,
  crmSyncStatus: CaptureCrmSyncStatus,
  crmContactId: CaptureRecordId.nullable().optional(),
  crmCompanyId: CaptureRecordId.nullable().optional(),
  crmDealId: CaptureRecordId.nullable().optional(),
  crmListEntryId: CaptureRecordId.nullable().optional(),
  projectTaskId: CaptureRecordId.nullable().optional(),
  crmError: z.string().max(500).nullable().optional(),
  ingestedAt: z.iso.datetime({ offset: true }).nullable().optional(),
});
export type RecordCaptureSyncInput = z.infer<typeof RecordCaptureSyncInput>;

export const GetCaptureSubmissionForSyncInput = z.strictObject({
  submissionId: CaptureRecordId,
});
export type GetCaptureSubmissionForSyncInput = z.infer<
  typeof GetCaptureSubmissionForSyncInput
>;

export const CaptureIngestSnapshot = z.strictObject({
  formSlug: CaptureFormSlug,
  email: z.email().max(320),
  displayName: z.string().trim().max(200).nullable().default(null),
  companyName: z.string().trim().max(200).nullable().default(null),
  companyDomain: CaptureCompanyDomain.nullable().default(null),
  phone: z.string().trim().max(40).nullable().default(null),
  title: z.string().trim().max(120).nullable().default(null),
  noteText: z.string().max(8000).nullable().default(null),
  targetListId: CaptureRecordId.nullable().default(null),
  createDeal: z.boolean().default(false),
  dealStageKey: CapturePipelineStageKey.nullable().default(null),
  dealValueMinor: z.number().int().min(0).nullable().default(null),
  dealCurrency: z.string().regex(/^[A-Z]{3}$/).nullable().default(null),
  createProjectTask: z.boolean().default(false),
  targetProjectId: CaptureRecordId.nullable().default(null),
  firstTouch: CaptureUtmTouch.nullable().default(null),
  lastTouch: CaptureUtmTouch.nullable().default(null),
});
export type CaptureIngestSnapshot = z.infer<typeof CaptureIngestSnapshot>;

export const GetCaptureSubmissionForSyncResult = z.strictObject({
  submission: CaptureSubmissionRecord,
  ingestSnapshot: CaptureIngestSnapshot,
});
export type GetCaptureSubmissionForSyncResult = z.infer<
  typeof GetCaptureSubmissionForSyncResult
>;

export const ClaimCaptureDoiInput = z.strictObject({});
export type ClaimCaptureDoiInput = z.infer<typeof ClaimCaptureDoiInput>;

export const ClaimCaptureDoiResult = z.strictObject({
  claimed: z
    .strictObject({
      tokenId: CaptureRecordId,
      submissionId: CaptureRecordId,
      formId: CaptureRecordId,
      formSlug: CaptureFormSlug,
      emailNormalized: EmailAddress,
      senderAddress: EmailAddress,
      fromName: EmailDisplayName.nullable().optional(),
      subject: z.string(),
      bodyText: z.string(),
      expiresUnix: z.number().int().positive(),
    })
    .nullable(),
  reclaimedCount: z.number().int().min(0),
});
export type ClaimCaptureDoiResult = z.infer<typeof ClaimCaptureDoiResult>;

export const FinishCaptureDoiInput = z.strictObject({
  tokenId: CaptureRecordId,
  dispatchStatus: z.enum([
    "queued",
    "deferred",
    "sent",
    "suppressed",
    "rejected",
    "uncertain",
  ]),
  providerMessageId: z.string().max(998).nullable().optional(),
  dispatchError: z.string().max(500).nullable().optional(),
});
export type FinishCaptureDoiInput = z.infer<typeof FinishCaptureDoiInput>;

export const FinishCaptureDoiResult = z.strictObject({
  tokenId: CaptureRecordId,
  dispatchStatus: CaptureVerificationDispatchStatus,
});
export type FinishCaptureDoiResult = z.infer<typeof FinishCaptureDoiResult>;

export const CaptureAttributionRecord = z.strictObject({
  id: CaptureRecordId,
  submissionId: CaptureRecordId,
  emailNormalized: z.string(),
  crmContactId: CaptureRecordId.nullable(),
  utmSource: z.string().nullable(),
  utmMedium: z.string().nullable(),
  utmCampaign: z.string().nullable(),
  utmTerm: z.string().nullable(),
  utmContent: z.string().nullable(),
  referrer: z.string().nullable(),
  landingPath: z.string().nullable(),
  isFirstTouch: z.boolean(),
  isLastTouch: z.boolean(),
  occurredAt: z.iso.datetime({ offset: true }),
  createdAt: z.iso.datetime({ offset: true }),
});
export type CaptureAttributionRecord = z.infer<typeof CaptureAttributionRecord>;

export const ListCaptureAttributions = z.strictObject({
  email: z.string().trim().max(320).optional(),
  crmContactId: CaptureRecordId.optional(),
  limit: z.number().int().min(1).max(100).default(50),
  cursor: z
    .strictObject({
      occurredAt: z.iso.datetime({ offset: true }),
      id: CaptureRecordId,
    })
    .optional(),
});
export type ListCaptureAttributions = z.infer<typeof ListCaptureAttributions>;

export const CaptureAttributionPage = z.strictObject({
  rows: z.array(CaptureAttributionRecord),
  nextCursor: z
    .strictObject({
      occurredAt: z.iso.datetime({ offset: true }),
      id: CaptureRecordId,
    })
    .nullable(),
});
export type CaptureAttributionPage = z.infer<typeof CaptureAttributionPage>;

export const captureEvents = [
  defineEvent(
    "capture.form.changed",
    z.strictObject({
      id: CaptureRecordId,
      slug: CaptureFormSlug,
      status: CaptureFormStatus,
      version: z.number().int().positive(),
    }),
  ),
  defineEvent(
    "capture.submission.received",
    z.strictObject({
      submissionId: CaptureRecordId,
      formId: CaptureRecordId,
      formSlug: CaptureFormSlug,
      emailNormalized: z.string(),
      doubleOptInRequired: z.boolean(),
    }),
  ),
  defineEvent(
    "capture.submission.pending_confirmation",
    z.strictObject({
      submissionId: CaptureRecordId,
      formId: CaptureRecordId,
      formSlug: CaptureFormSlug,
      tokenId: CaptureRecordId,
      emailNormalized: z.string(),
    }),
  ),
  defineEvent(
    "capture.submission.confirmed",
    z.strictObject({
      submissionId: CaptureRecordId,
      formId: CaptureRecordId,
      formSlug: CaptureFormSlug,
      emailNormalized: z.string(),
    }),
  ),
  defineEvent(
    "capture.submission.crm_synced",
    z.strictObject({
      submissionId: CaptureRecordId,
      crmSyncStatus: CaptureCrmSyncStatus,
      crmContactId: CaptureRecordId.nullable(),
      crmCompanyId: CaptureRecordId.nullable(),
      crmDealId: CaptureRecordId.nullable(),
    }),
  ),
] as const;
