import { sql } from "drizzle-orm";
import {
  bigint,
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
import type {
  MemoryActorKind,
  MemoryEntryKind,
  MemoryScopeKind,
  StudioAssetKind,
  StudioAssetStatus,
  StudioCampaignStatus,
  StudioChannel,
  StudioDestinationCapabilities,
  StudioDestinationIdentityConfidence,
  StudioDestinationStatus,
  StudioDraftAssetRole,
  StudioDraftBodyJson,
  StudioDraftStatus,
  StudioFormat,
  StudioMemoryRefSnapshot,
  StudioPromotionStatus,
  StudioPublicationAttemptStatus,
  StudioPublicationPayloadSnapshot,
  StudioPublicationReceiptEntry,
  StudioPublicationStatus,
  StudioPublisherAuthMode,
  StudioPublisherConnectionStatus,
  StudioPublisherMode,
  StudioPublisherProvider,
  StudioSchedulingMode,
  StudioTargetPlatform,
  StudioUtmDestinationType,
} from "@owneverything/contracts";

const at = (name: string) =>
  timestamp(name, { withTimezone: true, mode: "date" });

export const studioCampaigns = pgTable(
  "studio_campaigns",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    name: text("name").notNull(),
    description: text("description"),
    goal: text("goal"),
    defaultUtmCampaign: text("default_utm_campaign"),
    status: text("status")
      .$type<StudioCampaignStatus>()
      .notNull()
      .default("planning"),
    startDate: at("start_date"),
    endDate: at("end_date"),
    version: integer("version").notNull().default(1),
    createdBy: text("created_by").notNull(),
    updatedBy: text("updated_by").notNull(),
    createdAt: at("created_at").notNull().defaultNow(),
    updatedAt: at("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({
      name: "studio_campaigns_pk",
      columns: [t.organizationId, t.id],
    }),
    index("studio_campaigns_org_status_updated_idx").on(
      t.organizationId,
      t.status,
      t.updatedAt,
    ),
  ],
);

export const studioUtmLinks = pgTable(
  "studio_utm_links",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    campaignId: uuid("campaign_id"),
    label: text("label").notNull(),
    destinationType: text("destination_type")
      .$type<StudioUtmDestinationType>()
      .notNull(),
    captureFormId: uuid("capture_form_id"),
    captureFormSlug: text("capture_form_slug"),
    baseUrl: text("base_url").notNull(),
    utmSource: text("utm_source").notNull(),
    utmMedium: text("utm_medium").notNull(),
    utmCampaign: text("utm_campaign").notNull(),
    utmTerm: text("utm_term"),
    utmContent: text("utm_content"),
    builtUrl: text("built_url").notNull(),
    version: integer("version").notNull().default(1),
    createdBy: text("created_by").notNull(),
    createdAt: at("created_at").notNull().defaultNow(),
    updatedAt: at("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({
      name: "studio_utm_links_pk",
      columns: [t.organizationId, t.id],
    }),
    foreignKey({
      name: "studio_utm_links_campaign_fk",
      columns: [t.organizationId, t.campaignId],
      foreignColumns: [studioCampaigns.organizationId, studioCampaigns.id],
    }).onDelete("set null"),
    index("studio_utm_links_org_campaign_created_idx").on(
      t.organizationId,
      t.campaignId,
      t.createdAt,
    ),
    index("studio_utm_links_org_slug_idx").on(
      t.organizationId,
      t.captureFormSlug,
    ),
  ],
);

export const studioDrafts = pgTable(
  "studio_drafts",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    campaignId: uuid("campaign_id"),
    channel: text("channel").$type<StudioChannel>().notNull(),
    format: text("format").$type<StudioFormat>().notNull().default("post"),
    title: text("title").notNull(),
    bodyText: text("body_text").notNull().default(""),
    bodyJson: jsonb("body_json")
      .$type<StudioDraftBodyJson>()
      .notNull()
      .default({ sections: [], hashtags: [] }),
    memoryRefsJson: jsonb("memory_refs_json")
      .$type<StudioMemoryRefSnapshot[]>()
      .notNull()
      .default([]),
    utmLinkId: uuid("utm_link_id"),
    utmUrl: text("utm_url"),
    scheduledFor: at("scheduled_for"),
    timeZone: text("time_zone").notNull().default("UTC"),
    status: text("status").$type<StudioDraftStatus>().notNull().default("idea"),
    externalKey: text("external_key"),
    batchTag: text("batch_tag"),
    exportedAt: at("exported_at"),
    version: integer("version").notNull().default(1),
    createdBy: text("created_by").notNull(),
    updatedBy: text("updated_by").notNull(),
    createdAt: at("created_at").notNull().defaultNow(),
    updatedAt: at("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({
      name: "studio_drafts_pk",
      columns: [t.organizationId, t.id],
    }),
    foreignKey({
      name: "studio_drafts_campaign_fk",
      columns: [t.organizationId, t.campaignId],
      foreignColumns: [studioCampaigns.organizationId, studioCampaigns.id],
    }).onDelete("set null"),
    foreignKey({
      name: "studio_drafts_utm_link_fk",
      columns: [t.organizationId, t.utmLinkId],
      foreignColumns: [studioUtmLinks.organizationId, studioUtmLinks.id],
    }).onDelete("set null"),
    index("studio_drafts_org_scheduled_idx").on(
      t.organizationId,
      t.scheduledFor,
      t.id,
    ),
    index("studio_drafts_org_status_updated_idx").on(
      t.organizationId,
      t.status,
      t.updatedAt,
    ),
    index("studio_drafts_org_channel_status_idx").on(
      t.organizationId,
      t.channel,
      t.status,
    ),
    index("studio_drafts_org_campaign_idx").on(t.organizationId, t.campaignId),
    uniqueIndex("studio_drafts_org_external_key_uidx")
      .on(t.organizationId, t.externalKey)
      .where(sql`${t.externalKey} is not null`),
    index("studio_drafts_org_batch_tag_idx").on(t.organizationId, t.batchTag),
  ],
);

export const studioLearningPromotions = pgTable(
  "studio_learning_promotions",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    draftId: uuid("draft_id"),
    campaignId: uuid("campaign_id"),
    kind: text("kind").$type<MemoryEntryKind>().notNull().default("learning"),
    title: text("title").notNull(),
    body: text("body").notNull(),
    scopeKind: text("scope_kind")
      .$type<MemoryScopeKind>()
      .notNull()
      .default("workspace"),
    scopeId: text("scope_id"),
    scopeLabel: text("scope_label"),
    tags: jsonb("tags").$type<string[]>().notNull().default([]),
    changeNote: text("change_note"),
    status: text("status")
      .$type<StudioPromotionStatus>()
      .notNull()
      .default("proposed"),
    memoryEntryId: uuid("memory_entry_id"),
    receiptKey: text("receipt_key"),
    proposedByKind: text("proposed_by_kind").$type<MemoryActorKind>().notNull(),
    proposedById: text("proposed_by_id").notNull(),
    promotedBy: text("promoted_by"),
    promotedAt: at("promoted_at"),
    rejectedBy: text("rejected_by"),
    rejectedAt: at("rejected_at"),
    rejectionNote: text("rejection_note"),
    version: integer("version").notNull().default(1),
    createdAt: at("created_at").notNull().defaultNow(),
    updatedAt: at("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({
      name: "studio_learning_promotions_pk",
      columns: [t.organizationId, t.id],
    }),
    foreignKey({
      name: "studio_learning_promotions_draft_fk",
      columns: [t.organizationId, t.draftId],
      foreignColumns: [studioDrafts.organizationId, studioDrafts.id],
    }).onDelete("set null"),
    foreignKey({
      name: "studio_learning_promotions_campaign_fk",
      columns: [t.organizationId, t.campaignId],
      foreignColumns: [studioCampaigns.organizationId, studioCampaigns.id],
    }).onDelete("set null"),
    index("studio_learning_promotions_org_status_updated_idx").on(
      t.organizationId,
      t.status,
      t.updatedAt,
    ),
    index("studio_learning_promotions_org_draft_idx").on(
      t.organizationId,
      t.draftId,
    ),
  ],
);

// ---------------------------------------------------------------------------
// Phase 1 — Media Assets (ADR 0102 / ADR 0103)
// ---------------------------------------------------------------------------

export const studioAssets = pgTable(
  "studio_assets",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    kind: text("kind").$type<StudioAssetKind>().notNull(),
    filename: text("filename").notNull(),
    mimeType: text("mime_type").notNull(),
    byteSize: bigint("byte_size", { mode: "number" }).notNull(),
    sha256: text("sha256").notNull(),
    storageKey: text("storage_key").notNull(),
    storageVersionId: text("storage_version_id"),
    etag: text("etag"),
    width: integer("width"),
    height: integer("height"),
    durationMs: integer("duration_ms"),
    codecSummary: text("codec_summary"),
    status: text("status")
      .$type<StudioAssetStatus>()
      .notNull()
      .default("pending"),
    expiresAt: at("expires_at"),
    version: integer("version").notNull().default(1),
    createdBy: text("created_by").notNull(),
    createdAt: at("created_at").notNull().defaultNow(),
    updatedAt: at("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({
      name: "studio_assets_pk",
      columns: [t.organizationId, t.id],
    }),
    index("studio_assets_org_status_updated_idx").on(
      t.organizationId,
      t.status,
      t.updatedAt,
    ),
    index("studio_assets_org_kind_status_idx").on(
      t.organizationId,
      t.kind,
      t.status,
    ),
    index("studio_assets_org_status_expires_idx").on(
      t.organizationId,
      t.status,
      t.expiresAt,
    ),
  ],
);

export const studioDraftAssets = pgTable(
  "studio_draft_assets",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    draftId: uuid("draft_id").notNull(),
    assetId: uuid("asset_id").notNull(),
    role: text("role")
      .$type<StudioDraftAssetRole>()
      .notNull()
      .default("primary"),
    sortOrder: integer("sort_order").notNull().default(0),
    altText: text("alt_text"),
    createdAt: at("created_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({
      name: "studio_draft_assets_pk",
      columns: [t.organizationId, t.id],
    }),
    foreignKey({
      name: "studio_draft_assets_draft_fk",
      columns: [t.organizationId, t.draftId],
      foreignColumns: [studioDrafts.organizationId, studioDrafts.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "studio_draft_assets_asset_fk",
      columns: [t.organizationId, t.assetId],
      foreignColumns: [studioAssets.organizationId, studioAssets.id],
    }).onDelete("restrict"),
    uniqueIndex("studio_draft_assets_unique_role_uidx").on(
      t.organizationId,
      t.draftId,
      t.assetId,
      t.role,
    ),
    index("studio_draft_assets_org_draft_order_idx").on(
      t.organizationId,
      t.draftId,
      t.sortOrder,
    ),
    index("studio_draft_assets_org_asset_idx").on(
      t.organizationId,
      t.assetId,
    ),
  ],
);

// ---------------------------------------------------------------------------
// Phase 2A — Publisher Connections, Destinations & Publications (ADR 0103)
// ---------------------------------------------------------------------------

export const studioPublisherConnections = pgTable(
  "studio_publisher_connections",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    provider: text("provider").$type<StudioPublisherProvider>().notNull(),
    providerMode: text("provider_mode").$type<StudioPublisherMode>().notNull(),
    authMode: text("auth_mode").$type<StudioPublisherAuthMode>().notNull(),
    label: text("label").notNull(),
    status: text("status")
      .$type<StudioPublisherConnectionStatus>()
      .notNull()
      .default("active"),
    baseUrl: text("base_url"),
    credentialsEncrypted: text("credentials_encrypted").notNull(),
    secretVersion: integer("secret_version").notNull().default(1),
    authorizationGeneration: integer("authorization_generation")
      .notNull()
      .default(1),
    externalAccountId: text("external_account_id"),
    metadataJson: jsonb("metadata_json")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    version: integer("version").notNull().default(1),
    createdBy: text("created_by").notNull(),
    updatedBy: text("updated_by").notNull(),
    createdAt: at("created_at").notNull().defaultNow(),
    updatedAt: at("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({
      name: "studio_publisher_connections_pk",
      columns: [t.organizationId, t.id],
    }),
    index("studio_publisher_connections_org_provider_status_idx").on(
      t.organizationId,
      t.provider,
      t.status,
    ),
  ],
);

export const studioDestinations = pgTable(
  "studio_destinations",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    connectionId: uuid("connection_id").notNull(),
    provider: text("provider").$type<StudioPublisherProvider>().notNull(),
    targetPlatform: text("target_platform")
      .$type<StudioTargetPlatform>()
      .notNull(),
    externalChannelId: text("external_channel_id").notNull(),
    canonicalPlatformAccountId: text("canonical_platform_account_id"),
    identityConfidence: text("identity_confidence")
      .$type<StudioDestinationIdentityConfidence>()
      .notNull()
      .default("unverified"),
    handle: text("handle"),
    displayName: text("display_name").notNull(),
    avatarUrl: text("avatar_url"),
    capabilitiesJson: jsonb("capabilities_json")
      .$type<StudioDestinationCapabilities>()
      .notNull(),
    enabled: boolean("enabled").notNull().default(true),
    dryRunOnly: boolean("dry_run_only").notNull().default(true),
    status: text("status")
      .$type<StudioDestinationStatus>()
      .notNull()
      .default("active"),
    version: integer("version").notNull().default(1),
    createdAt: at("created_at").notNull().defaultNow(),
    updatedAt: at("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({
      name: "studio_destinations_pk",
      columns: [t.organizationId, t.id],
    }),
    foreignKey({
      name: "studio_destinations_connection_fk",
      columns: [t.organizationId, t.connectionId],
      foreignColumns: [
        studioPublisherConnections.organizationId,
        studioPublisherConnections.id,
      ],
    }).onDelete("cascade"),
    uniqueIndex("studio_destinations_conn_platform_channel_uidx").on(
      t.organizationId,
      t.connectionId,
      t.targetPlatform,
      t.externalChannelId,
    ),
    index("studio_destinations_org_platform_canonical_idx").on(
      t.organizationId,
      t.targetPlatform,
      t.canonicalPlatformAccountId,
    ),
  ],
);

export const studioPublications = pgTable(
  "studio_publications",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    batchId: uuid("batch_id"),
    externalKey: text("external_key"),
    batchTag: text("batch_tag"),
    draftId: uuid("draft_id").notNull(),
    destinationId: uuid("destination_id").notNull(),
    connectionId: uuid("connection_id").notNull(),
    authorizationGeneration: integer("authorization_generation").notNull(),
    pinnedExternalAccountId: text("pinned_external_account_id"),
    pinnedExternalChannelId: text("pinned_external_channel_id").notNull(),
    schedulingMode: text("scheduling_mode")
      .$type<StudioSchedulingMode>()
      .notNull()
      .default("publish_now"),
    scheduledFor: at("scheduled_for"),
    timeZone: text("time_zone").notNull().default("UTC"),
    payloadSnapshotJson: jsonb("payload_snapshot_json")
      .$type<StudioPublicationPayloadSnapshot>()
      .notNull(),
    contentFingerprint: text("content_fingerprint").notNull(),
    executionAuthorizationId: uuid("execution_authorization_id"),
    status: text("status")
      .$type<StudioPublicationStatus>()
      .notNull()
      .default("prepared"),
    attemptCount: integer("attempt_count").notNull().default(0),
    nextAttemptAt: at("next_attempt_at"),
    leaseToken: text("lease_token"),
    leaseExpiresAt: at("lease_expires_at"),
    externalPostId: text("external_post_id"),
    externalPostUrl: text("external_post_url"),
    receiptsJson: jsonb("receipts_json")
      .$type<StudioPublicationReceiptEntry[]>()
      .notNull()
      .default([]),
    warningsJson: jsonb("warnings_json")
      .$type<string[]>()
      .notNull()
      .default([]),
    publishedAt: at("published_at"),
    lastErrorCode: text("last_error_code"),
    lastErrorSummary: text("last_error_summary"),
    version: integer("version").notNull().default(1),
    createdBy: text("created_by").notNull(),
    approvedBy: text("approved_by"),
    updatedBy: text("updated_by").notNull(),
    createdAt: at("created_at").notNull().defaultNow(),
    updatedAt: at("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({
      name: "studio_publications_pk",
      columns: [t.organizationId, t.id],
    }),
    foreignKey({
      name: "studio_publications_draft_fk",
      columns: [t.organizationId, t.draftId],
      foreignColumns: [studioDrafts.organizationId, studioDrafts.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "studio_publications_destination_fk",
      columns: [t.organizationId, t.destinationId],
      foreignColumns: [studioDestinations.organizationId, studioDestinations.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "studio_publications_connection_fk",
      columns: [t.organizationId, t.connectionId],
      foreignColumns: [
        studioPublisherConnections.organizationId,
        studioPublisherConnections.id,
      ],
    }).onDelete("restrict"),
    uniqueIndex("studio_publications_org_external_key_uidx")
      .on(t.organizationId, t.externalKey)
      .where(sql`${t.externalKey} is not null`),
    index("studio_publications_org_status_scheduled_idx").on(
      t.organizationId,
      t.status,
      t.scheduledFor,
    ),
    index("studio_publications_org_status_next_attempt_idx").on(
      t.organizationId,
      t.status,
      t.nextAttemptAt,
    ),
    index("studio_publications_org_status_lease_idx").on(
      t.organizationId,
      t.status,
      t.leaseExpiresAt,
    ),
    index("studio_publications_org_batch_status_idx").on(
      t.organizationId,
      t.batchTag,
      t.status,
    ),
    index("studio_publications_org_draft_created_idx").on(
      t.organizationId,
      t.draftId,
      t.createdAt,
    ),
    check(
      "studio_publications_exec_auth_required_chk",
      sql`${t.status} not in ('queued', 'scheduled', 'dispatching', 'processing', 'scheduled_in_provider', 'requires_user_action', 'published', 'dry_run_succeeded', 'uncertain') or ${t.executionAuthorizationId} is not null`,
    ),
  ],
);

export const studioPublicationAssets = pgTable(
  "studio_publication_assets",
  {
    organizationId: text("organization_id").notNull(),
    publicationId: uuid("publication_id").notNull(),
    assetId: uuid("asset_id").notNull(),
  },
  (t) => [
    primaryKey({
      name: "studio_publication_assets_pk",
      columns: [t.organizationId, t.publicationId, t.assetId],
    }),
    foreignKey({
      name: "studio_publication_assets_pub_fk",
      columns: [t.organizationId, t.publicationId],
      foreignColumns: [
        studioPublications.organizationId,
        studioPublications.id,
      ],
    }).onDelete("cascade"),
    foreignKey({
      name: "studio_publication_assets_asset_fk",
      columns: [t.organizationId, t.assetId],
      foreignColumns: [studioAssets.organizationId, studioAssets.id],
    }).onDelete("restrict"),
    index("studio_publication_assets_org_asset_idx").on(
      t.organizationId,
      t.assetId,
    ),
  ],
);

export const studioPublicationAttempts = pgTable(
  "studio_publication_attempts",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    publicationId: uuid("publication_id").notNull(),
    attemptNumber: integer("attempt_number").notNull(),
    status: text("status")
      .$type<StudioPublicationAttemptStatus>()
      .notNull()
      .default("running"),
    checkpointEncrypted: text("checkpoint_encrypted"),
    idempotencyKey: text("idempotency_key").notNull(),
    startedAt: at("started_at").notNull().defaultNow(),
    finishedAt: at("finished_at"),
    errorCode: text("error_code"),
  },
  (t) => [
    primaryKey({
      name: "studio_publication_attempts_pk",
      columns: [t.organizationId, t.id],
    }),
    foreignKey({
      name: "studio_publication_attempts_pub_fk",
      columns: [t.organizationId, t.publicationId],
      foreignColumns: [
        studioPublications.organizationId,
        studioPublications.id,
      ],
    }).onDelete("cascade"),
    uniqueIndex("studio_publication_attempts_pub_num_uidx").on(
      t.organizationId,
      t.publicationId,
      t.attemptNumber,
    ),
    index("studio_publication_attempts_idempotency_idx").on(
      t.organizationId,
      t.idempotencyKey,
    ),
  ],
);
