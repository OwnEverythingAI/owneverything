import { z } from "zod";
import { CaptureFormSlug } from "./capture.ts";
import { defineEvent } from "./events.ts";
import {
  MemoryActorKind,
  MemoryEntryKind,
  MemoryScopeKind,
  MemoryTag,
} from "./memory.ts";

import {
  StudioAssetKind,
  StudioAssetStatus,
  StudioDestinationStatus,
  StudioPublicationStatus,
  StudioPublisherConnectionStatus,
  StudioPublisherProvider,
  StudioTargetPlatform,
} from "./studio-publishing.ts";

export * from "./studio-publishing.ts";

const StudioRecordId = z.uuid();
const OffsetDateTime = z.iso.datetime({ offset: true });

export const StudioChannel = z.enum([
  "linkedin",
  "x",
  "shorts_script",
  "reddit",
  "newsletter",
  "blog",
  "community",
  "custom",
]);
export type StudioChannel = z.infer<typeof StudioChannel>;

export const StudioFormat = z.enum([
  "post",
  "thread",
  "article",
  "newsletter_excerpt",
  "script",
  "custom",
]);
export type StudioFormat = z.infer<typeof StudioFormat>;

export const StudioDraftStatus = z.enum([
  "idea",
  "draft",
  "scheduled",
  "ready_for_export",
  "exported",
  "archived",
]);
export type StudioDraftStatus = z.infer<typeof StudioDraftStatus>;

export const StudioCampaignStatus = z.enum([
  "planning",
  "active",
  "completed",
  "archived",
]);
export type StudioCampaignStatus = z.infer<typeof StudioCampaignStatus>;

export const StudioMemoryRefKind = z.enum(["entry", "brief"]);
export type StudioMemoryRefKind = z.infer<typeof StudioMemoryRefKind>;

export const StudioUtmDestinationType = z.enum([
  "capture_form",
  "landing_url",
]);
export type StudioUtmDestinationType = z.infer<typeof StudioUtmDestinationType>;

export const StudioExportFormat = z.enum(["markdown", "json", "channel_text"]);
export type StudioExportFormat = z.infer<typeof StudioExportFormat>;

export const StudioPromotionStatus = z.enum([
  "proposed",
  "promoted",
  "rejected",
]);
export type StudioPromotionStatus = z.infer<typeof StudioPromotionStatus>;

export const StudioMemoryRefInput = z.strictObject({
  kind: StudioMemoryRefKind,
  id: StudioRecordId,
});
export type StudioMemoryRefInput = z.infer<typeof StudioMemoryRefInput>;

export const StudioMemoryRefSnapshot = z.strictObject({
  kind: StudioMemoryRefKind,
  id: StudioRecordId,
  title: z.string().max(200),
  excerpt: z.string().max(600),
  version: z.number().int().positive(),
  capturedAt: OffsetDateTime,
});
export type StudioMemoryRefSnapshot = z.infer<typeof StudioMemoryRefSnapshot>;

export const StudioDraftBodyJson = z.strictObject({
  hook: z.string().max(1000).optional(),
  sections: z.array(z.string().max(10000)).max(30).default([]),
  cta: z.string().max(500).optional(),
  hashtags: z.array(z.string().trim().min(1).max(60)).max(20).default([]),
  notes: z.string().max(4000).optional(),
});
export type StudioDraftBodyJson = z.infer<typeof StudioDraftBodyJson>;

export const StudioCampaignRecord = z.strictObject({
  id: StudioRecordId,
  name: z.string().trim().min(1).max(160),
  description: z.string().max(4000).nullable(),
  goal: z.string().max(1000).nullable(),
  defaultUtmCampaign: z.string().max(120).nullable(),
  status: StudioCampaignStatus,
  startDate: OffsetDateTime.nullable(),
  endDate: OffsetDateTime.nullable(),
  version: z.number().int().positive(),
  createdBy: z.string(),
  updatedBy: z.string(),
  createdAt: OffsetDateTime,
  updatedAt: OffsetDateTime,
});
export type StudioCampaignRecord = z.infer<typeof StudioCampaignRecord>;

export const CreateStudioCampaign = z.strictObject({
  name: z.string().trim().min(1).max(160),
  description: z.string().trim().max(4000).nullable().optional(),
  goal: z.string().trim().max(1000).nullable().optional(),
  defaultUtmCampaign: z.string().trim().max(120).nullable().optional(),
  status: StudioCampaignStatus.default("planning"),
  startDate: OffsetDateTime.nullable().optional(),
  endDate: OffsetDateTime.nullable().optional(),
});
export type CreateStudioCampaign = z.infer<typeof CreateStudioCampaign>;

export const UpdateStudioCampaign = z.strictObject({
  id: StudioRecordId,
  expectedVersion: z.number().int().positive(),
  name: z.string().trim().min(1).max(160).optional(),
  description: z.string().trim().max(4000).nullable().optional(),
  goal: z.string().trim().max(1000).nullable().optional(),
  defaultUtmCampaign: z.string().trim().max(120).nullable().optional(),
  status: StudioCampaignStatus.optional(),
  startDate: OffsetDateTime.nullable().optional(),
  endDate: OffsetDateTime.nullable().optional(),
});
export type UpdateStudioCampaign = z.infer<typeof UpdateStudioCampaign>;

export const GetStudioCampaign = z.strictObject({
  id: StudioRecordId,
});
export type GetStudioCampaign = z.infer<typeof GetStudioCampaign>;

export const ListStudioCampaigns = z.strictObject({
  status: StudioCampaignStatus.optional(),
  limit: z.number().int().min(1).max(100).default(50),
  after: StudioRecordId.optional(),
});
export type ListStudioCampaigns = z.infer<typeof ListStudioCampaigns>;

export const ListStudioCampaignsResult = z.strictObject({
  rows: z.array(StudioCampaignRecord),
  nextAfter: StudioRecordId.nullable(),
});
export type ListStudioCampaignsResult = z.infer<typeof ListStudioCampaignsResult>;

export const StudioUtmLinkRecord = z.strictObject({
  id: StudioRecordId,
  campaignId: StudioRecordId.nullable(),
  label: z.string().trim().min(1).max(160),
  destinationType: StudioUtmDestinationType,
  captureFormId: StudioRecordId.nullable(),
  captureFormSlug: CaptureFormSlug.nullable(),
  baseUrl: z.string().max(2048),
  utmSource: z.string().min(1).max(120),
  utmMedium: z.string().min(1).max(120),
  utmCampaign: z.string().min(1).max(120),
  utmTerm: z.string().max(120).nullable(),
  utmContent: z.string().max(120).nullable(),
  builtUrl: z.string().max(2048),
  version: z.number().int().positive(),
  createdBy: z.string(),
  createdAt: OffsetDateTime,
  updatedAt: OffsetDateTime,
});
export type StudioUtmLinkRecord = z.infer<typeof StudioUtmLinkRecord>;

export const CreateStudioUtmLink = z
  .strictObject({
    campaignId: StudioRecordId.nullable().optional(),
    label: z.string().trim().min(1).max(160),
    destinationType: StudioUtmDestinationType,
    captureFormSlug: CaptureFormSlug.nullable().optional(),
    landingUrl: z.string().trim().min(1).max(1000).nullable().optional(),
    utmSource: z.string().trim().min(1).max(120),
    utmMedium: z.string().trim().min(1).max(120),
    utmCampaign: z.string().trim().min(1).max(120),
    utmTerm: z.string().trim().max(120).nullable().optional(),
    utmContent: z.string().trim().max(120).nullable().optional(),
  })
  .refine(
    (v) =>
      v.destinationType !== "capture_form" ||
      (v.captureFormSlug !== undefined && v.captureFormSlug !== null),
    "captureFormSlug is required when destinationType is capture_form",
  )
  .refine(
    (v) =>
      v.destinationType !== "landing_url" ||
      (v.landingUrl !== undefined && v.landingUrl !== null),
    "landingUrl is required when destinationType is landing_url",
  );
export type CreateStudioUtmLink = z.infer<typeof CreateStudioUtmLink>;

export const UpdateStudioUtmLink = z.strictObject({
  id: StudioRecordId,
  expectedVersion: z.number().int().positive(),
  campaignId: StudioRecordId.nullable().optional(),
  label: z.string().trim().min(1).max(160).optional(),
  destinationType: StudioUtmDestinationType.optional(),
  captureFormSlug: CaptureFormSlug.nullable().optional(),
  landingUrl: z.string().trim().min(1).max(1000).nullable().optional(),
  utmSource: z.string().trim().min(1).max(120).optional(),
  utmMedium: z.string().trim().min(1).max(120).optional(),
  utmCampaign: z.string().trim().min(1).max(120).optional(),
  utmTerm: z.string().trim().max(120).nullable().optional(),
  utmContent: z.string().trim().max(120).nullable().optional(),
});
export type UpdateStudioUtmLink = z.infer<typeof UpdateStudioUtmLink>;

export const GetStudioUtmLink = z.strictObject({
  id: StudioRecordId,
});
export type GetStudioUtmLink = z.infer<typeof GetStudioUtmLink>;

export const ListStudioUtmLinks = z.strictObject({
  campaignId: StudioRecordId.optional(),
  destinationType: StudioUtmDestinationType.optional(),
  limit: z.number().int().min(1).max(100).default(50),
  after: StudioRecordId.optional(),
});
export type ListStudioUtmLinks = z.infer<typeof ListStudioUtmLinks>;

export const ListStudioUtmLinksResult = z.strictObject({
  rows: z.array(StudioUtmLinkRecord),
  nextAfter: StudioRecordId.nullable(),
});
export type ListStudioUtmLinksResult = z.infer<typeof ListStudioUtmLinksResult>;

export const DeleteStudioUtmLink = z.strictObject({
  id: StudioRecordId,
  expectedVersion: z.number().int().positive(),
});
export type DeleteStudioUtmLink = z.infer<typeof DeleteStudioUtmLink>;

export const StudioDraftRecord = z.strictObject({
  id: StudioRecordId,
  campaignId: StudioRecordId.nullable(),
  channel: StudioChannel,
  format: StudioFormat,
  title: z.string(),
  bodyText: z.string(),
  bodyJson: StudioDraftBodyJson,
  memoryRefs: z.array(StudioMemoryRefSnapshot),
  utmLinkId: StudioRecordId.nullable(),
  utmUrl: z.string().nullable(),
  scheduledFor: OffsetDateTime.nullable(),
  timeZone: z.string(),
  status: StudioDraftStatus,
  externalKey: z.string().max(200).nullable().default(null),
  batchTag: z.string().max(120).nullable().default(null),
  exportedAt: OffsetDateTime.nullable(),
  version: z.number().int().positive(),
  createdBy: z.string(),
  updatedBy: z.string(),
  createdAt: OffsetDateTime,
  updatedAt: OffsetDateTime,
});
export type StudioDraftRecord = z.infer<typeof StudioDraftRecord>;

export const CreateStudioDraft = z
  .strictObject({
    campaignId: StudioRecordId.nullable().optional(),
    channel: StudioChannel,
    format: StudioFormat.default("post"),
    title: z.string().trim().min(1).max(200),
    bodyText: z.string().max(40000).default(""),
    bodyJson: StudioDraftBodyJson.optional(),
    memoryRefs: z.array(StudioMemoryRefInput).max(10).default([]),
    utmLinkId: StudioRecordId.nullable().optional(),
    scheduledFor: OffsetDateTime.nullable().optional(),
    timeZone: z.string().trim().min(1).max(100).optional(),
    status: StudioDraftStatus.default("idea"),
    externalKey: z.string().trim().min(1).max(200).nullable().optional(),
    batchTag: z.string().trim().min(1).max(120).nullable().optional(),
  })
  .refine(
    (v) =>
      v.status !== "scheduled" ||
      (v.scheduledFor !== undefined && v.scheduledFor !== null),
    "scheduledFor is required when status is scheduled",
  );
export type CreateStudioDraft = z.infer<typeof CreateStudioDraft>;

export const UpsertStudioDraftByExternalKey = z
  .strictObject({
    externalKey: z.string().trim().min(1).max(200),
    campaignId: StudioRecordId.nullable().optional(),
    channel: StudioChannel,
    format: StudioFormat.default("post"),
    title: z.string().trim().min(1).max(200),
    bodyText: z.string().max(40000).default(""),
    bodyJson: StudioDraftBodyJson.optional(),
    memoryRefs: z.array(StudioMemoryRefInput).max(10).optional(),
    utmLinkId: StudioRecordId.nullable().optional(),
    scheduledFor: OffsetDateTime.nullable().optional(),
    timeZone: z.string().trim().min(1).max(100).optional(),
    status: StudioDraftStatus.default("draft"),
    batchTag: z.string().trim().min(1).max(120).nullable().optional(),
  })
  .refine(
    (v) =>
      v.status !== "scheduled" ||
      (v.scheduledFor !== undefined && v.scheduledFor !== null),
    "scheduledFor is required when status is scheduled",
  );
export type UpsertStudioDraftByExternalKey = z.infer<
  typeof UpsertStudioDraftByExternalKey
>;

export const UpdateStudioDraft = z.strictObject({
  id: StudioRecordId,
  expectedVersion: z.number().int().positive(),
  campaignId: StudioRecordId.nullable().optional(),
  channel: StudioChannel.optional(),
  format: StudioFormat.optional(),
  title: z.string().trim().min(1).max(200).optional(),
  bodyText: z.string().max(40000).optional(),
  bodyJson: StudioDraftBodyJson.optional(),
  memoryRefs: z.array(StudioMemoryRefInput).max(10).optional(),
  utmLinkId: StudioRecordId.nullable().optional(),
  scheduledFor: OffsetDateTime.nullable().optional(),
  timeZone: z.string().trim().min(1).max(100).optional(),
  status: StudioDraftStatus.optional(),
  externalKey: z.string().trim().min(1).max(200).nullable().optional(),
  batchTag: z.string().trim().min(1).max(120).nullable().optional(),
});
export type UpdateStudioDraft = z.infer<typeof UpdateStudioDraft>;

export const GetStudioDraft = z.strictObject({
  id: StudioRecordId,
});
export type GetStudioDraft = z.infer<typeof GetStudioDraft>;

export const ListStudioDrafts = z.strictObject({
  campaignId: StudioRecordId.optional(),
  channel: StudioChannel.optional(),
  status: StudioDraftStatus.optional(),
  batchTag: z.string().trim().min(1).max(120).optional(),
  limit: z.number().int().min(1).max(100).default(50),
  after: StudioRecordId.optional(),
});
export type ListStudioDrafts = z.infer<typeof ListStudioDrafts>;

export const ListStudioDraftsResult = z.strictObject({
  rows: z.array(StudioDraftRecord),
  nextAfter: StudioRecordId.nullable(),
});
export type ListStudioDraftsResult = z.infer<typeof ListStudioDraftsResult>;

export const ListStudioCalendar = z
  .strictObject({
    startAt: OffsetDateTime,
    endAt: OffsetDateTime,
    channel: StudioChannel.optional(),
    status: StudioDraftStatus.optional(),
    campaignId: StudioRecordId.optional(),
    includeUnscheduled: z.boolean().default(true),
  })
  .refine(
    (v) => Date.parse(v.startAt) < Date.parse(v.endAt),
    "startAt must precede endAt",
  );
export type ListStudioCalendar = z.infer<typeof ListStudioCalendar>;

export const ListStudioCalendarResult = z.strictObject({
  scheduled: z.array(StudioDraftRecord),
  unscheduled: z.array(StudioDraftRecord),
});
export type ListStudioCalendarResult = z.infer<typeof ListStudioCalendarResult>;

export const ExportStudioDraft = z.strictObject({
  id: StudioRecordId,
  format: StudioExportFormat,
});
export type ExportStudioDraft = z.infer<typeof ExportStudioDraft>;

export const ExportStudioDraftResult = z.strictObject({
  draftId: StudioRecordId,
  channel: StudioChannel,
  format: StudioExportFormat,
  filename: z.string(),
  mimeType: z.string(),
  content: z.string(),
  characterCount: z.number().int().min(0),
  threadParts: z.array(z.string()).optional(),
  status: StudioDraftStatus,
  version: z.number().int().positive(),
});
export type ExportStudioDraftResult = z.infer<typeof ExportStudioDraftResult>;

export const MarkStudioDraftExported = z.strictObject({
  id: StudioRecordId,
  expectedVersion: z.number().int().positive(),
});
export type MarkStudioDraftExported = z.infer<typeof MarkStudioDraftExported>;

export const StudioLearningPromotionRecord = z.strictObject({
  id: StudioRecordId,
  draftId: StudioRecordId.nullable(),
  campaignId: StudioRecordId.nullable(),
  kind: MemoryEntryKind,
  title: z.string(),
  body: z.string(),
  scopeKind: MemoryScopeKind,
  scopeId: z.string().nullable(),
  scopeLabel: z.string().nullable(),
  tags: z.array(z.string()),
  changeNote: z.string().nullable(),
  status: StudioPromotionStatus,
  memoryEntryId: StudioRecordId.nullable(),
  receiptKey: z.string().nullable(),
  proposedByKind: MemoryActorKind,
  proposedById: z.string(),
  promotedBy: z.string().nullable(),
  promotedAt: OffsetDateTime.nullable(),
  rejectedBy: z.string().nullable(),
  rejectedAt: OffsetDateTime.nullable(),
  rejectionNote: z.string().nullable(),
  version: z.number().int().positive(),
  createdAt: OffsetDateTime,
  updatedAt: OffsetDateTime,
});
export type StudioLearningPromotionRecord = z.infer<
  typeof StudioLearningPromotionRecord
>;

export const ProposeStudioLearning = z
  .strictObject({
    draftId: StudioRecordId.nullable().optional(),
    campaignId: StudioRecordId.nullable().optional(),
    kind: MemoryEntryKind.default("learning"),
    title: z.string().trim().min(1).max(200),
    body: z.string().trim().min(1).max(20000),
    scopeKind: MemoryScopeKind.default("workspace"),
    scopeId: z.string().trim().min(1).max(200).nullable().optional(),
    scopeLabel: z.string().trim().min(1).max(200).nullable().optional(),
    tags: z.array(MemoryTag).max(30).default([]),
    changeNote: z.string().trim().min(1).max(500).nullable().optional(),
  })
  .refine(
    (v) => v.scopeKind !== "workspace" || !v.scopeId,
    "scopeId must be omitted or null when scopeKind is workspace",
  );
export type ProposeStudioLearning = z.infer<typeof ProposeStudioLearning>;

export const PromoteStudioLearning = z
  .strictObject({
    promotionId: StudioRecordId.optional(),
    expectedVersion: z.number().int().positive().optional(),
    draftId: StudioRecordId.nullable().optional(),
    campaignId: StudioRecordId.nullable().optional(),
    kind: MemoryEntryKind.optional(),
    title: z.string().trim().min(1).max(200).optional(),
    body: z.string().trim().min(1).max(20000).optional(),
    scopeKind: MemoryScopeKind.optional(),
    scopeId: z.string().trim().min(1).max(200).nullable().optional(),
    scopeLabel: z.string().trim().min(1).max(200).nullable().optional(),
    tags: z.array(MemoryTag).max(30).optional(),
    changeNote: z.string().trim().min(1).max(500).nullable().optional(),
  })
  .refine(
    (v) =>
      (v.promotionId !== undefined && v.expectedVersion !== undefined) ||
      (v.promotionId === undefined &&
        v.expectedVersion === undefined &&
        v.title !== undefined &&
        v.body !== undefined),
    "Provide either (promotionId and expectedVersion) or direct (title and body)",
  )
  .refine(
    (v) => (v.scopeKind ?? "workspace") !== "workspace" || !v.scopeId,
    "scopeId must be omitted or null when scopeKind is workspace",
  );
export type PromoteStudioLearning = z.infer<typeof PromoteStudioLearning>;

export const RejectStudioLearning = z.strictObject({
  id: StudioRecordId,
  expectedVersion: z.number().int().positive(),
  note: z.string().trim().max(500).optional(),
});
export type RejectStudioLearning = z.infer<typeof RejectStudioLearning>;

export const GetStudioLearning = z.strictObject({
  id: StudioRecordId,
});
export type GetStudioLearning = z.infer<typeof GetStudioLearning>;

export const ListStudioLearnings = z.strictObject({
  status: StudioPromotionStatus.optional(),
  draftId: StudioRecordId.optional(),
  campaignId: StudioRecordId.optional(),
  limit: z.number().int().min(1).max(100).default(50),
  after: StudioRecordId.optional(),
});
export type ListStudioLearnings = z.infer<typeof ListStudioLearnings>;

export const ListStudioLearningsResult = z.strictObject({
  rows: z.array(StudioLearningPromotionRecord),
  nextAfter: StudioRecordId.nullable(),
});
export type ListStudioLearningsResult = z.infer<
  typeof ListStudioLearningsResult
>;

export const studioEvents = [
  defineEvent(
    "studio.campaign.changed",
    z.strictObject({
      id: StudioRecordId,
      status: StudioCampaignStatus,
      version: z.number().int().positive(),
    }),
  ),
  defineEvent(
    "studio.draft.changed",
    z.strictObject({
      id: StudioRecordId,
      channel: StudioChannel,
      status: StudioDraftStatus,
      scheduledFor: OffsetDateTime.nullable(),
      version: z.number().int().positive(),
    }),
  ),
  defineEvent(
    "studio.draft.exported",
    z.strictObject({
      id: StudioRecordId,
      channel: StudioChannel,
      version: z.number().int().positive(),
    }),
  ),
  defineEvent(
    "studio.utm_link.changed",
    z.strictObject({
      id: StudioRecordId,
      destinationType: StudioUtmDestinationType,
      version: z.number().int().positive(),
    }),
  ),
  defineEvent(
    "studio.learning.proposed",
    z.strictObject({
      id: StudioRecordId,
      draftId: StudioRecordId.nullable(),
      kind: MemoryEntryKind,
      proposedByKind: MemoryActorKind,
      version: z.number().int().positive(),
    }),
  ),
  defineEvent(
    "studio.learning.promoted",
    z.strictObject({
      id: StudioRecordId,
      draftId: StudioRecordId.nullable(),
      memoryEntryId: StudioRecordId,
      kind: MemoryEntryKind,
      version: z.number().int().positive(),
    }),
  ),
  defineEvent(
    "studio.learning.rejected",
    z.strictObject({
      id: StudioRecordId,
      draftId: StudioRecordId.nullable(),
      version: z.number().int().positive(),
    }),
  ),
  defineEvent(
    "studio.asset.changed",
    z.strictObject({
      id: StudioRecordId,
      kind: StudioAssetKind,
      status: StudioAssetStatus,
      version: z.number().int().positive(),
    }),
  ),
  defineEvent(
    "studio.connection.changed",
    z.strictObject({
      id: StudioRecordId,
      provider: StudioPublisherProvider,
      status: StudioPublisherConnectionStatus,
      authorizationGeneration: z.number().int().positive(),
      version: z.number().int().positive(),
    }),
  ),
  defineEvent(
    "studio.destination.changed",
    z.strictObject({
      id: StudioRecordId,
      connectionId: StudioRecordId,
      targetPlatform: StudioTargetPlatform,
      enabled: z.boolean(),
      dryRunOnly: z.boolean(),
      status: StudioDestinationStatus,
      version: z.number().int().positive(),
    }),
  ),
  defineEvent(
    "studio.publication.changed",
    z.strictObject({
      id: StudioRecordId,
      draftId: StudioRecordId,
      destinationId: StudioRecordId,
      status: StudioPublicationStatus,
      version: z.number().int().positive(),
    }),
  ),
  defineEvent(
    "studio.publication.published",
    z.strictObject({
      id: StudioRecordId,
      draftId: StudioRecordId,
      destinationId: StudioRecordId,
      externalPostId: z.string().nullable(),
      version: z.number().int().positive(),
    }),
  ),
  defineEvent(
    "studio.publication.failed",
    z.strictObject({
      id: StudioRecordId,
      draftId: StudioRecordId,
      destinationId: StudioRecordId,
      errorCode: z.string().nullable(),
      version: z.number().int().positive(),
    }),
  ),
  defineEvent(
    "studio.publication.uncertain",
    z.strictObject({
      id: StudioRecordId,
      draftId: StudioRecordId,
      destinationId: StudioRecordId,
      errorCode: z.string().nullable(),
      version: z.number().int().positive(),
    }),
  ),
] as const;
