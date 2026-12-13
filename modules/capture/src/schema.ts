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
  CaptureCrmSyncStatus,
  CaptureFormField,
  CaptureFormStatus,
  CaptureIngestSnapshot,
  CaptureSubmissionStatus,
  CaptureVerificationDispatchStatus,
  CaptureVerificationTokenStatus,
} from "@owneverything/contracts";

const at = (name: string) =>
  timestamp(name, { withTimezone: true, mode: "date" });

export const captureForms = pgTable(
  "capture_forms",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    description: text("description"),
    status: text("status").$type<CaptureFormStatus>().notNull().default("active"),
    fieldsJson: jsonb("fields_json")
      .$type<CaptureFormField[]>()
      .notNull()
      .default([]),
    doubleOptInRequired: boolean("double_opt_in_required")
      .notNull()
      .default(true),
    confirmationFrom: text("confirmation_from"),
    confirmationSubject: text("confirmation_subject"),
    confirmationBodyText: text("confirmation_body_text"),
    targetCrmListId: uuid("target_crm_list_id"),
    createDeal: boolean("create_deal").notNull().default(false),
    defaultDealStageKey: text("default_deal_stage_key"),
    defaultDealValueMinor: integer("default_deal_value_minor"),
    defaultDealCurrency: text("default_deal_currency"),
    createProjectTask: boolean("create_project_task").notNull().default(false),
    targetProjectId: uuid("target_project_id"),
    redirectUrl: text("redirect_url"),
    successMessage: text("success_message"),
    turnstileEnabled: boolean("turnstile_enabled").notNull().default(false),
    version: integer("version").notNull().default(1),
    createdBy: text("created_by").notNull(),
    createdAt: at("created_at").notNull(),
    updatedAt: at("updated_at").notNull(),
  },
  (t) => [
    primaryKey({ name: "capture_forms_pk", columns: [t.organizationId, t.id] }),
    uniqueIndex("capture_forms_slug_uidx").on(t.organizationId, t.slug),
  ],
);

export const captureSubmissions = pgTable(
  "capture_submissions",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    formId: uuid("form_id").notNull(),
    formSlug: text("form_slug").notNull(),
    emailNormalized: text("email_normalized").notNull(),
    displayName: text("display_name"),
    companyName: text("company_name"),
    companyDomain: text("company_domain"),
    rawPayload: jsonb("raw_payload")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    ingestSnapshot: jsonb("ingest_snapshot")
      .$type<CaptureIngestSnapshot>()
      .notNull(),
    untrustedText: boolean("untrusted_text").notNull().default(true),
    status: text("status")
      .$type<CaptureSubmissionStatus>()
      .notNull()
      .default("received"),
    crmSyncStatus: text("crm_sync_status")
      .$type<CaptureCrmSyncStatus>()
      .notNull()
      .default("not_ready"),
    crmContactId: uuid("crm_contact_id"),
    crmCompanyId: uuid("crm_company_id"),
    crmDealId: uuid("crm_deal_id"),
    crmListEntryId: uuid("crm_list_entry_id"),
    projectTaskId: uuid("project_task_id"),
    crmError: text("crm_error"),
    ipHash: text("ip_hash"),
    userAgent: text("user_agent"),
    idempotencyHash: text("idempotency_hash"),
    receivedAt: at("received_at").notNull(),
    confirmedAt: at("confirmed_at"),
    ingestedAt: at("ingested_at"),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    primaryKey({
      name: "capture_submissions_pk",
      columns: [t.organizationId, t.id],
    }),
    foreignKey({
      name: "capture_submissions_form_fk",
      columns: [t.organizationId, t.formId],
      foreignColumns: [captureForms.organizationId, captureForms.id],
    }).onDelete("cascade"),
    index("capture_submissions_form_received_idx").on(
      t.organizationId,
      t.formId,
      t.receivedAt,
    ),
    index("capture_submissions_email_received_idx").on(
      t.organizationId,
      t.emailNormalized,
      t.receivedAt,
    ),
    index("capture_submissions_crm_sync_idx").on(
      t.organizationId,
      t.crmSyncStatus,
    ),
    uniqueIndex("capture_submissions_idempotency_uidx")
      .on(t.organizationId, t.formId, t.idempotencyHash)
      .where(sql`idempotency_hash is not null`),
  ],
);

export const captureAttributions = pgTable(
  "capture_attributions",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    submissionId: uuid("submission_id").notNull(),
    emailNormalized: text("email_normalized").notNull(),
    crmContactId: uuid("crm_contact_id"),
    utmSource: text("utm_source"),
    utmMedium: text("utm_medium"),
    utmCampaign: text("utm_campaign"),
    utmTerm: text("utm_term"),
    utmContent: text("utm_content"),
    referrer: text("referrer"),
    landingPath: text("landing_path"),
    isFirstTouch: boolean("is_first_touch").notNull().default(false),
    isLastTouch: boolean("is_last_touch").notNull().default(false),
    occurredAt: at("occurred_at").notNull(),
    createdAt: at("created_at").notNull(),
  },
  (t) => [
    primaryKey({
      name: "capture_attributions_pk",
      columns: [t.organizationId, t.id],
    }),
    foreignKey({
      name: "capture_attributions_submission_fk",
      columns: [t.organizationId, t.submissionId],
      foreignColumns: [
        captureSubmissions.organizationId,
        captureSubmissions.id,
      ],
    }).onDelete("cascade"),
    uniqueIndex("capture_attributions_submission_uidx").on(
      t.organizationId,
      t.submissionId,
    ),
    index("capture_attributions_email_occurred_idx").on(
      t.organizationId,
      t.emailNormalized,
      t.occurredAt,
    ),
    index("capture_attributions_contact_idx").on(
      t.organizationId,
      t.crmContactId,
    ),
    index("capture_attributions_first_touch_idx")
      .on(t.organizationId, t.emailNormalized)
      .where(sql`is_first_touch = true`),
    index("capture_attributions_last_touch_idx")
      .on(t.organizationId, t.emailNormalized)
      .where(sql`is_last_touch = true`),
  ],
);

export const captureVerificationTokens = pgTable(
  "capture_verification_tokens",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    submissionId: uuid("submission_id").notNull(),
    formId: uuid("form_id").notNull(),
    emailNormalized: text("email_normalized").notNull(),
    tokenHash: text("token_hash").notNull(),
    status: text("status")
      .$type<CaptureVerificationTokenStatus>()
      .notNull()
      .default("pending"),
    dispatchStatus: text("dispatch_status")
      .$type<CaptureVerificationDispatchStatus>()
      .notNull()
      .default("pending"),
    dispatchError: text("dispatch_error"),
    providerMessageId: text("provider_message_id"),
    claimedAt: at("claimed_at"),
    leaseExpiresAt: at("lease_expires_at"),
    expiresAt: at("expires_at").notNull(),
    consumedAt: at("consumed_at"),
    createdAt: at("created_at").notNull(),
    updatedAt: at("updated_at").notNull(),
  },
  (t) => [
    primaryKey({
      name: "capture_verification_tokens_pk",
      columns: [t.organizationId, t.id],
    }),
    foreignKey({
      name: "capture_verification_tokens_submission_fk",
      columns: [t.organizationId, t.submissionId],
      foreignColumns: [
        captureSubmissions.organizationId,
        captureSubmissions.id,
      ],
    }).onDelete("cascade"),
    uniqueIndex("capture_verification_tokens_hash_uidx").on(
      t.organizationId,
      t.tokenHash,
    ),
    index("capture_verification_tokens_dispatch_created_idx").on(
      t.organizationId,
      t.dispatchStatus,
      t.createdAt,
    ),
    index("capture_verification_tokens_dispatch_lease_idx").on(
      t.organizationId,
      t.dispatchStatus,
      t.leaseExpiresAt,
    ),
  ],
);

export const captureRateLimits = pgTable(
  "capture_rate_limits",
  {
    organizationId: text("organization_id").notNull(),
    scopeKey: text("scope_key").notNull(),
    windowStart: at("window_start").notNull(),
    count: integer("count").notNull().default(0),
    expiresAt: at("expires_at").notNull(),
  },
  (t) => [
    primaryKey({
      name: "capture_rate_limits_pk",
      columns: [t.organizationId, t.scopeKey, t.windowStart],
    }),
    index("capture_rate_limits_expires_idx").on(t.expiresAt),
  ],
);
