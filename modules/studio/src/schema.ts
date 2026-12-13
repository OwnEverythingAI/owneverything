import {
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import type {
  MemoryActorKind,
  MemoryEntryKind,
  MemoryScopeKind,
} from "@owneverything/contracts";
import type {
  StudioCampaignStatus,
  StudioChannel,
  StudioDraftBodyJson,
  StudioDraftStatus,
  StudioFormat,
  StudioMemoryRefSnapshot,
  StudioPromotionStatus,
  StudioUtmDestinationType,
} from "./contracts.ts";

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
