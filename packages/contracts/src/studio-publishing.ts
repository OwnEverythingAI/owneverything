import { z } from "zod";
import { definePort, type PortDefinition } from "./ports.ts";
import { ObjectStorageCapabilities } from "./storage.ts";

const StudioRecordId = z.uuid();
const OffsetDateTime = z.iso.datetime({ offset: true });
const Sha256Hex = z.string().regex(/^[a-f0-9]{64}$/, "Expected 64-char lowercase hex SHA-256");

// ---------------------------------------------------------------------------
// Studio Config (Phase 0)
// ---------------------------------------------------------------------------

export const GetStudioConfig = z.strictObject({});
export type GetStudioConfig = z.infer<typeof GetStudioConfig>;

export const StudioConfigResult = z.strictObject({
  defaultTimeZone: z.string().nullable(),
  defaultUtmSource: z.string().nullable(),
  allowedLandingHosts: z.string().nullable(),
  storageConfigured: z.boolean(),
  storageCapabilities: ObjectStorageCapabilities.nullable(),
});
export type StudioConfigResult = z.infer<typeof StudioConfigResult>;

// ---------------------------------------------------------------------------
// Studio Media Assets (Phase 1 — ADR 0102 / ADR 0103)
// ---------------------------------------------------------------------------

export const StudioAssetKind = z.enum(["image", "video", "audio", "document"]);
export type StudioAssetKind = z.infer<typeof StudioAssetKind>;

export const StudioAssetStatus = z.enum(["pending", "ready", "deleted"]);
export type StudioAssetStatus = z.infer<typeof StudioAssetStatus>;

export const StudioDraftAssetRole = z.enum([
  "primary",
  "thumbnail",
  "carousel_item",
  "subtitle",
  "attachment",
]);
export type StudioDraftAssetRole = z.infer<typeof StudioDraftAssetRole>;

export const StudioAssetRecord = z.strictObject({
  id: StudioRecordId,
  kind: StudioAssetKind,
  filename: z.string().min(1).max(255),
  mimeType: z.string().min(1).max(160),
  byteSize: z.number().int().nonnegative(),
  sha256: Sha256Hex,
  storageKey: z.string().min(1).max(512),
  storageVersionId: z.string().max(255).nullable(),
  etag: z.string().max(255).nullable(),
  width: z.number().int().positive().nullable(),
  height: z.number().int().positive().nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
  codecSummary: z.string().max(200).nullable(),
  status: StudioAssetStatus,
  expiresAt: OffsetDateTime.nullable(),
  version: z.number().int().positive(),
  createdBy: z.string(),
  createdAt: OffsetDateTime,
  updatedAt: OffsetDateTime,
});
export type StudioAssetRecord = z.infer<typeof StudioAssetRecord>;

export const StudioDraftAssetRecord = z.strictObject({
  id: StudioRecordId,
  draftId: StudioRecordId,
  assetId: StudioRecordId,
  role: StudioDraftAssetRole,
  sortOrder: z.number().int().min(0),
  altText: z.string().max(1000).nullable(),
  createdAt: OffsetDateTime,
  asset: StudioAssetRecord.optional(),
});
export type StudioDraftAssetRecord = z.infer<typeof StudioDraftAssetRecord>;

export const RequestStudioAssetUpload = z.strictObject({
  filename: z.string().trim().min(1).max(255),
  mimeType: z.string().trim().min(1).max(160),
  byteSize: z.number().int().positive().max(524_288_000),
  sha256: Sha256Hex,
  kind: StudioAssetKind.optional(),
});
export type RequestStudioAssetUpload = z.infer<typeof RequestStudioAssetUpload>;

export const RequestStudioAssetUploadResult = z.strictObject({
  asset: StudioAssetRecord,
  /** Returned only to the requesting caller; stripped from action receipts. */
  uploadUrl: z.string().optional(),
  uploadMethod: z.literal("PUT"),
  /** Returned only to the requesting caller; stripped from action receipts. */
  uploadHeaders: z.record(z.string(), z.string()).optional(),
  expiresAt: OffsetDateTime,
});
export type RequestStudioAssetUploadResult = z.infer<
  typeof RequestStudioAssetUploadResult
>;

export const CompleteStudioAssetUpload = z.strictObject({
  assetId: StudioRecordId,
  expectedVersion: z.number().int().positive(),
  width: z.number().int().positive().max(16_384).nullable().optional(),
  height: z.number().int().positive().max(16_384).nullable().optional(),
  durationMs: z.number().int().nonnegative().max(86_400_000).nullable().optional(),
  codecSummary: z.string().trim().max(200).nullable().optional(),
});
export type CompleteStudioAssetUpload = z.infer<typeof CompleteStudioAssetUpload>;

export const GetStudioAsset = z.strictObject({
  id: StudioRecordId,
});
export type GetStudioAsset = z.infer<typeof GetStudioAsset>;

export const ListStudioAssets = z.strictObject({
  kind: StudioAssetKind.optional(),
  status: StudioAssetStatus.optional(),
  limit: z.number().int().min(1).max(100).default(50),
  after: StudioRecordId.optional(),
});
export type ListStudioAssets = z.infer<typeof ListStudioAssets>;

export const ListStudioAssetsResult = z.strictObject({
  rows: z.array(StudioAssetRecord),
  nextAfter: StudioRecordId.nullable(),
});
export type ListStudioAssetsResult = z.infer<typeof ListStudioAssetsResult>;

export const DeleteStudioAsset = z.strictObject({
  id: StudioRecordId,
  expectedVersion: z.number().int().positive(),
});
export type DeleteStudioAsset = z.infer<typeof DeleteStudioAsset>;

export const DeleteStudioAssetResult = z.strictObject({
  id: StudioRecordId,
  deleted: z.literal(true),
});
export type DeleteStudioAssetResult = z.infer<typeof DeleteStudioAssetResult>;

export const GetStudioAssetPreviewUrl = z.strictObject({
  id: StudioRecordId,
  disposition: z.enum(["inline", "attachment"]).default("inline"),
});
export type GetStudioAssetPreviewUrl = z.infer<typeof GetStudioAssetPreviewUrl>;

export const GetStudioAssetPreviewUrlResult = z.strictObject({
  id: StudioRecordId,
  /** Ephemeral signed URL; stripped from action receipts. */
  url: z.string().optional(),
  mimeType: z.string(),
  filename: z.string(),
  expiresAt: OffsetDateTime,
});
export type GetStudioAssetPreviewUrlResult = z.infer<
  typeof GetStudioAssetPreviewUrlResult
>;

export const AttachStudioDraftAsset = z.strictObject({
  draftId: StudioRecordId,
  assetId: StudioRecordId,
  role: StudioDraftAssetRole.default("primary"),
  sortOrder: z.number().int().min(0).max(1000).optional(),
  altText: z.string().trim().max(1000).nullable().optional(),
});
export type AttachStudioDraftAsset = z.infer<typeof AttachStudioDraftAsset>;

export const DetachStudioDraftAsset = z.strictObject({
  draftId: StudioRecordId,
  assetId: StudioRecordId,
  role: StudioDraftAssetRole.optional(),
});
export type DetachStudioDraftAsset = z.infer<typeof DetachStudioDraftAsset>;

export const DetachStudioDraftAssetResult = z.strictObject({
  draftId: StudioRecordId,
  assetId: StudioRecordId,
  detached: z.boolean(),
});
export type DetachStudioDraftAssetResult = z.infer<
  typeof DetachStudioDraftAssetResult
>;

export const ReorderStudioDraftAssets = z.strictObject({
  draftId: StudioRecordId,
  items: z
    .array(
      z.strictObject({
        id: StudioRecordId,
        sortOrder: z.number().int().min(0).max(1000),
        role: StudioDraftAssetRole.optional(),
        altText: z.string().trim().max(1000).nullable().optional(),
      }),
    )
    .min(1)
    .max(50),
});
export type ReorderStudioDraftAssets = z.infer<typeof ReorderStudioDraftAssets>;

export const ListStudioDraftAssets = z.strictObject({
  draftId: StudioRecordId,
});
export type ListStudioDraftAssets = z.infer<typeof ListStudioDraftAssets>;

export const ListStudioDraftAssetsResult = z.strictObject({
  rows: z.array(StudioDraftAssetRecord),
});
export type ListStudioDraftAssetsResult = z.infer<
  typeof ListStudioDraftAssetsResult
>;

// ---------------------------------------------------------------------------
// Studio Publisher Connections, Destinations & Publications (Phase 2A)
// ---------------------------------------------------------------------------

export const StudioPublisherProvider = z.enum([
  "webhook",
  "buffer",
  "youtube",
  "meta",
  "linkedin",
  "tiktok",
  "x",
]);
export type StudioPublisherProvider = z.infer<typeof StudioPublisherProvider>;

export const StudioPublisherMode = z.enum([
  "webhook_bridge",
  "aggregator_byos",
  "direct_oauth",
  "direct_key",
]);
export type StudioPublisherMode = z.infer<typeof StudioPublisherMode>;

export const StudioPublisherAuthMode = z.enum([
  "api_key",
  "hmac_secret",
  "oauth2_broker",
  "oauth2_direct",
]);
export type StudioPublisherAuthMode = z.infer<typeof StudioPublisherAuthMode>;

export const StudioTargetPlatform = z.enum([
  "youtube",
  "instagram",
  "facebook",
  "linkedin",
  "tiktok",
  "x",
  "webhook",
  "custom",
]);
export type StudioTargetPlatform = z.infer<typeof StudioTargetPlatform>;

export const StudioPublisherConnectionStatus = z.enum([
  "active",
  "paused",
  "revoked",
  "disconnected",
  "error",
]);
export type StudioPublisherConnectionStatus = z.infer<
  typeof StudioPublisherConnectionStatus
>;

export const StudioDestinationStatus = z.enum(["active", "archived", "error"]);
export type StudioDestinationStatus = z.infer<typeof StudioDestinationStatus>;

export const StudioDestinationIdentityConfidence = z.enum([
  "verified",
  "inferred",
  "unverified",
]);
export type StudioDestinationIdentityConfidence = z.infer<
  typeof StudioDestinationIdentityConfidence
>;

export const StudioSchedulingMode = z.enum([
  "publish_now",
  "schedule_in_oe",
  "schedule_in_provider",
]);
export type StudioSchedulingMode = z.infer<typeof StudioSchedulingMode>;

export const StudioPublicationStatus = z.enum([
  "prepared",
  "pending_approval",
  "queued",
  "scheduled",
  "scheduled_in_provider",
  "dispatching",
  "processing",
  "published",
  "requires_user_action",
  "dry_run_succeeded",
  "failed",
  "uncertain",
  "canceled",
  "superseded",
]);
export type StudioPublicationStatus = z.infer<typeof StudioPublicationStatus>;

export const StudioPublicationAttemptStatus = z.enum([
  "running",
  "succeeded",
  "failed",
  "uncertain",
  "abandoned",
]);
export type StudioPublicationAttemptStatus = z.infer<
  typeof StudioPublicationAttemptStatus
>;

export const StudioPlatformOptions = z.strictObject({
  /** Buffer scheduling mode (`automatic` vs `notification` mobile reminder). */
  bufferSchedulingType: z.enum(["automatic", "notification"]).optional(),
  /** Instagram Reels / Feed collaborator handles. */
  instagramCollaborators: z.array(z.string().trim().min(1).max(100)).max(5).optional(),
  /** Instagram / Facebook location ID (e.g., Facebook Page or Place ID). */
  locationId: z.string().trim().min(1).max(200).optional(),
  /** Share Instagram Reel to main feed grid. */
  shareToFeed: z.boolean().optional(),
  /** YouTube privacy status. */
  youtubePrivacyStatus: z.enum(["private", "unlisted", "public"]).optional(),
  /** YouTube Shorts / Video category ID. */
  youtubeCategoryId: z.string().trim().min(1).max(32).optional(),
  /** YouTube COPPA made-for-kids flag. */
  youtubeMadeForKids: z.boolean().optional(),
  /** YouTube synthetic media disclosure flag. */
  youtubeContainsSyntheticMedia: z.boolean().optional(),
  /** Optional first comment to attach after publishing (adapter-dependent). */
  firstComment: z.string().trim().max(2200).optional(),
  /** Custom JSON metadata passed to webhook bridge adapters. */
  webhookMeta: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
});
export type StudioPlatformOptions = z.infer<typeof StudioPlatformOptions>;

export const StudioPublisherConnectionRecord = z.strictObject({
  id: StudioRecordId,
  provider: StudioPublisherProvider,
  providerMode: StudioPublisherMode,
  authMode: StudioPublisherAuthMode,
  label: z.string().min(1).max(160),
  status: StudioPublisherConnectionStatus,
  baseUrl: z.string().max(1000).nullable(),
  externalAccountId: z.string().max(200).nullable(),
  hasCredentials: z.boolean(),
  secretVersion: z.number().int().positive(),
  authorizationGeneration: z.number().int().positive(),
  metadata: z.record(z.string(), z.unknown()),
  version: z.number().int().positive(),
  createdBy: z.string(),
  updatedBy: z.string(),
  createdAt: OffsetDateTime,
  updatedAt: OffsetDateTime,
});
export type StudioPublisherConnectionRecord = z.infer<
  typeof StudioPublisherConnectionRecord
>;

export const CreateStudioPublisherConnection = z.strictObject({
  provider: StudioPublisherProvider,
  providerMode: StudioPublisherMode.optional(),
  authMode: StudioPublisherAuthMode.optional(),
  label: z.string().trim().min(1).max(160),
  baseUrl: z.string().trim().min(1).max(1000).nullable().optional(),
  externalAccountId: z.string().trim().min(1).max(200).nullable().optional(),
  /**
   * Plaintext credential fields (e.g. `apiKey`, `signingSecret`, `accessToken`,
   * `reconcilePath`) sealed immediately with AES-256-GCM and never returned.
   */
  credentials: z.record(z.string().min(1).max(100), z.string().min(1).max(4000)),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type CreateStudioPublisherConnection = z.infer<
  typeof CreateStudioPublisherConnection
>;

export const UpdateStudioPublisherConnection = z.strictObject({
  id: StudioRecordId,
  expectedVersion: z.number().int().positive(),
  label: z.string().trim().min(1).max(160).optional(),
  status: StudioPublisherConnectionStatus.optional(),
  baseUrl: z.string().trim().min(1).max(1000).nullable().optional(),
  externalAccountId: z.string().trim().min(1).max(200).nullable().optional(),
  /**
   * Updated secret fields. When `credentialUpdateKind` is `"token_refresh"`,
   * only `secretVersion` increments so existing scheduled publications keep
   * their pinned `authorizationGeneration`. When `"credential_rotation"`
   * (default), both `secretVersion` and `authorizationGeneration` increment.
   */
  credentials: z
    .record(z.string().min(1).max(100), z.string().min(1).max(4000))
    .optional(),
  credentialUpdateKind: z
    .enum(["credential_rotation", "token_refresh"])
    .default("credential_rotation"),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type UpdateStudioPublisherConnection = z.infer<
  typeof UpdateStudioPublisherConnection
>;

export const DisconnectStudioPublisherConnection = z.strictObject({
  id: StudioRecordId,
  expectedVersion: z.number().int().positive(),
});
export type DisconnectStudioPublisherConnection = z.infer<
  typeof DisconnectStudioPublisherConnection
>;

export const GetStudioPublisherConnection = z.strictObject({
  id: StudioRecordId,
});
export type GetStudioPublisherConnection = z.infer<
  typeof GetStudioPublisherConnection
>;

export const ListStudioPublisherConnections = z.strictObject({
  provider: StudioPublisherProvider.optional(),
  status: StudioPublisherConnectionStatus.optional(),
  limit: z.number().int().min(1).max(100).default(50),
  after: StudioRecordId.optional(),
});
export type ListStudioPublisherConnections = z.infer<
  typeof ListStudioPublisherConnections
>;

export const ListStudioPublisherConnectionsResult = z.strictObject({
  rows: z.array(StudioPublisherConnectionRecord),
  nextAfter: StudioRecordId.nullable(),
});
export type ListStudioPublisherConnectionsResult = z.infer<
  typeof ListStudioPublisherConnectionsResult
>;

export const StudioDestinationCapabilities = z.strictObject({
  supportsText: z.boolean().default(true),
  supportsImages: z.boolean().default(true),
  supportsCarousel: z.boolean().default(false),
  supportsVideo: z.boolean().default(false),
  supportsSchedulingInProvider: z.boolean().default(false),
  requiresPublicMediaUrl: z.boolean().default(false),
  maxTextLength: z.number().int().positive().nullable().default(null),
  maxAssets: z.number().int().positive().nullable().default(null),
  maxVideoBytes: z.number().int().positive().nullable().default(null),
});
export type StudioDestinationCapabilities = z.infer<
  typeof StudioDestinationCapabilities
>;

export const StudioDestinationRecord = z.strictObject({
  id: StudioRecordId,
  connectionId: StudioRecordId,
  provider: StudioPublisherProvider,
  targetPlatform: StudioTargetPlatform,
  externalChannelId: z.string().min(1).max(200),
  canonicalPlatformAccountId: z.string().max(200).nullable(),
  identityConfidence: StudioDestinationIdentityConfidence,
  handle: z.string().max(200).nullable(),
  displayName: z.string().min(1).max(200),
  avatarUrl: z.string().max(1000).nullable(),
  capabilities: StudioDestinationCapabilities,
  enabled: z.boolean(),
  dryRunOnly: z.boolean(),
  status: StudioDestinationStatus,
  version: z.number().int().positive(),
  createdAt: OffsetDateTime,
  updatedAt: OffsetDateTime,
});
export type StudioDestinationRecord = z.infer<typeof StudioDestinationRecord>;

export const DiscoverStudioDestinations = z.strictObject({
  connectionId: StudioRecordId,
});
export type DiscoverStudioDestinations = z.infer<
  typeof DiscoverStudioDestinations
>;

export const DiscoverStudioDestinationsResult = z.strictObject({
  connectionId: StudioRecordId,
  discovered: z.number().int().nonnegative(),
  destinations: z.array(StudioDestinationRecord),
});
export type DiscoverStudioDestinationsResult = z.infer<
  typeof DiscoverStudioDestinationsResult
>;

export const ListStudioDestinations = z.strictObject({
  connectionId: StudioRecordId.optional(),
  provider: StudioPublisherProvider.optional(),
  targetPlatform: StudioTargetPlatform.optional(),
  enabledOnly: z.boolean().optional(),
  limit: z.number().int().min(1).max(100).default(50),
  after: StudioRecordId.optional(),
});
export type ListStudioDestinations = z.infer<typeof ListStudioDestinations>;

export const ListStudioDestinationsResult = z.strictObject({
  rows: z.array(StudioDestinationRecord),
  nextAfter: StudioRecordId.nullable(),
});
export type ListStudioDestinationsResult = z.infer<
  typeof ListStudioDestinationsResult
>;

export const GetStudioDestination = z.strictObject({
  id: StudioRecordId,
});
export type GetStudioDestination = z.infer<typeof GetStudioDestination>;

export const UpdateStudioDestination = z.strictObject({
  id: StudioRecordId,
  expectedVersion: z.number().int().positive(),
  displayName: z.string().trim().min(1).max(200).optional(),
  enabled: z.boolean().optional(),
  dryRunOnly: z.boolean().optional(),
  status: StudioDestinationStatus.optional(),
});
export type UpdateStudioDestination = z.infer<typeof UpdateStudioDestination>;

export const StudioPublicationAssetSnapshot = z.strictObject({
  assetId: StudioRecordId,
  role: StudioDraftAssetRole,
  sortOrder: z.number().int().min(0),
  altText: z.string().max(1000).nullable(),
  kind: StudioAssetKind,
  filename: z.string(),
  mimeType: z.string(),
  byteSize: z.number().int().nonnegative(),
  sha256: Sha256Hex,
  storageKey: z.string(),
  storageVersionId: z.string().nullable(),
  etag: z.string().nullable(),
  width: z.number().int().positive().nullable(),
  height: z.number().int().positive().nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
});
export type StudioPublicationAssetSnapshot = z.infer<
  typeof StudioPublicationAssetSnapshot
>;

export const StudioPublicationPayloadSnapshot = z.strictObject({
  draftId: StudioRecordId,
  draftVersion: z.number().int().positive(),
  /** Frozen destination execution mode at preparation time (cannot silently flip Dry Run -> Live). */
  dryRunOnly: z.boolean().default(false),
  title: z.string(),
  channel: z.string(),
  format: z.string(),
  bodyText: z.string(),
  /** Outbound structured copy only; internal editorial notes are stripped before freezing. */
  bodyJson: z.strictObject({
    hook: z.string().optional(),
    sections: z.array(z.string()).default([]),
    cta: z.string().optional(),
    hashtags: z.array(z.string()).default([]),
  }),
  utmUrl: z.string().nullable(),
  assets: z.array(StudioPublicationAssetSnapshot),
  platformOptions: StudioPlatformOptions,
});
export type StudioPublicationPayloadSnapshot = z.infer<
  typeof StudioPublicationPayloadSnapshot
>;

export const StudioPublicationReceiptEntry = z.strictObject({
  at: OffsetDateTime,
  event: z.string().max(120),
  detail: z.string().max(500).nullable().optional(),
  externalPostId: z.string().max(255).nullable().optional(),
  externalPostUrl: z.string().max(1000).nullable().optional(),
});
export type StudioPublicationReceiptEntry = z.infer<
  typeof StudioPublicationReceiptEntry
>;

export const StudioPublicationRecord = z.strictObject({
  id: StudioRecordId,
  batchId: StudioRecordId.nullable(),
  externalKey: z.string().max(200).nullable(),
  batchTag: z.string().max(120).nullable(),
  draftId: StudioRecordId,
  destinationId: StudioRecordId,
  connectionId: StudioRecordId,
  authorizationGeneration: z.number().int().positive(),
  pinnedExternalAccountId: z.string().nullable(),
  pinnedExternalChannelId: z.string(),
  schedulingMode: StudioSchedulingMode,
  scheduledFor: OffsetDateTime.nullable(),
  timeZone: z.string(),
  payloadSnapshot: StudioPublicationPayloadSnapshot,
  contentFingerprint: Sha256Hex,
  executionAuthorizationId: StudioRecordId.nullable(),
  status: StudioPublicationStatus,
  attemptCount: z.number().int().nonnegative(),
  nextAttemptAt: OffsetDateTime.nullable(),
  externalPostId: z.string().nullable(),
  externalPostUrl: z.string().nullable(),
  receipts: z.array(StudioPublicationReceiptEntry),
  warnings: z.array(z.string()).default([]),
  publishedAt: OffsetDateTime.nullable(),
  lastErrorCode: z.string().nullable(),
  lastErrorSummary: z.string().nullable(),
  version: z.number().int().positive(),
  createdBy: z.string(),
  approvedBy: z.string().nullable(),
  updatedBy: z.string(),
  createdAt: OffsetDateTime,
  updatedAt: OffsetDateTime,
});
export type StudioPublicationRecord = z.infer<typeof StudioPublicationRecord>;

export const PrepareStudioPublication = z
  .strictObject({
    draftId: StudioRecordId,
    expectedDraftVersion: z.number().int().positive().optional(),
    destinationId: StudioRecordId,
    schedulingMode: StudioSchedulingMode.default("publish_now"),
    scheduledFor: OffsetDateTime.nullable().optional(),
    timeZone: z.string().trim().min(1).max(100).optional(),
    platformOptions: StudioPlatformOptions.optional(),
    externalKey: z.string().trim().min(1).max(200).nullable().optional(),
    batchTag: z.string().trim().min(1).max(120).nullable().optional(),
    batchId: StudioRecordId.nullable().optional(),
  })
  .refine(
    (v) =>
      v.schedulingMode === "publish_now" ||
      (v.scheduledFor !== undefined && v.scheduledFor !== null),
    "scheduledFor is required when schedulingMode is schedule_in_oe or schedule_in_provider",
  );
export type PrepareStudioPublication = z.infer<typeof PrepareStudioPublication>;

export const QueueStudioPublication = z.strictObject({
  publicationId: StudioRecordId,
  expectedVersion: z.number().int().positive(),
});
export type QueueStudioPublication = z.infer<typeof QueueStudioPublication>;

export const GetStudioPublication = z.strictObject({
  id: StudioRecordId,
});
export type GetStudioPublication = z.infer<typeof GetStudioPublication>;

export const ListStudioPublications = z.strictObject({
  draftId: StudioRecordId.optional(),
  destinationId: StudioRecordId.optional(),
  status: StudioPublicationStatus.optional(),
  batchTag: z.string().trim().min(1).max(120).optional(),
  limit: z.number().int().min(1).max(100).default(50),
  after: StudioRecordId.optional(),
});
export type ListStudioPublications = z.infer<typeof ListStudioPublications>;

export const ListStudioPublicationsResult = z.strictObject({
  rows: z.array(StudioPublicationRecord),
  nextAfter: StudioRecordId.nullable(),
});
export type ListStudioPublicationsResult = z.infer<
  typeof ListStudioPublicationsResult
>;

export const CancelStudioPublication = z.strictObject({
  id: StudioRecordId,
  expectedVersion: z.number().int().positive(),
  reason: z.string().trim().max(400).optional(),
});
export type CancelStudioPublication = z.infer<typeof CancelStudioPublication>;

export const BatchSupersedeStudioPublications = z.strictObject({
  batchTag: z.string().trim().min(1).max(120),
  reason: z.string().trim().max(400).optional(),
});
export type BatchSupersedeStudioPublications = z.infer<
  typeof BatchSupersedeStudioPublications
>;

export const BatchSupersedeStudioPublicationsResult = z.strictObject({
  batchTag: z.string(),
  supersededCount: z.number().int().nonnegative(),
  supersededIds: z.array(StudioRecordId),
  skippedDispatchedCount: z.number().int().nonnegative(),
});
export type BatchSupersedeStudioPublicationsResult = z.infer<
  typeof BatchSupersedeStudioPublicationsResult
>;

export const ResolveUncertainStudioPublication = z.strictObject({
  id: StudioRecordId,
  expectedVersion: z.number().int().positive(),
  resolution: z.enum(["reconcile", "confirm_published", "confirm_not_published"]),
  externalPostId: z.string().trim().min(1).max(255).optional(),
  externalPostUrl: z.string().trim().min(1).max(1000).optional(),
  note: z.string().trim().max(400).optional(),
});
export type ResolveUncertainStudioPublication = z.infer<
  typeof ResolveUncertainStudioPublication
>;

// ---------------------------------------------------------------------------
// Studio Publisher Capability Ports (ADR 0103)
// ---------------------------------------------------------------------------

export interface StudioDiscoveredDestination {
  readonly targetPlatform: StudioTargetPlatform;
  readonly externalChannelId: string;
  readonly canonicalPlatformAccountId: string | null;
  readonly identityConfidence: StudioDestinationIdentityConfidence;
  readonly handle: string | null;
  readonly displayName: string;
  readonly avatarUrl: string | null;
  readonly capabilities: StudioDestinationCapabilities;
}

export interface StudioPublisherPreflightInput {
  readonly destination: StudioDestinationRecord;
  readonly schedulingMode: StudioSchedulingMode;
  readonly scheduledFor: string | null;
  readonly payload: StudioPublicationPayloadSnapshot;
  readonly storageCapabilities: ObjectStorageCapabilities | null;
}

export interface StudioPublisherPreflightResult {
  readonly ok: boolean;
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
}

export interface StudioPublisherMediaAccess {
  /** Mints a short-lived presigned GET URL for a finalized snapshot asset. */
  presignAssetGet(
    asset: StudioPublicationAssetSnapshot,
    expiresInSeconds?: number,
  ): Promise<{ url: string; expiresAt: string }>;
  /** Opens a bounded stream directly from object storage. */
  openAssetStream(
    asset: StudioPublicationAssetSnapshot,
    range?: { start: number; end?: number },
  ): Promise<ReadableStream<Uint8Array>>;
}

export interface StudioPublisherAdvanceInput {
  readonly organizationId: string;
  readonly publication: StudioPublicationRecord;
  readonly destination: StudioDestinationRecord;
  readonly connection: {
    readonly id: string;
    readonly provider: StudioPublisherProvider;
    readonly baseUrl: string | null;
    readonly externalAccountId: string | null;
    readonly credentials: Readonly<Record<string, string>>;
    readonly metadata: Readonly<Record<string, unknown>>;
  };
  readonly attemptId: string;
  readonly idempotencyKey: string;
  readonly checkpoint: Readonly<Record<string, unknown>> | null;
  readonly media: StudioPublisherMediaAccess;
  readonly signal: AbortSignal;
  readonly renewLease: () => Promise<void>;
}

export type StudioPublisherAdvanceResult =
  | {
      readonly outcome: "published";
      readonly externalPostId: string | null;
      readonly externalPostUrl: string | null;
      readonly detail?: string;
    }
  | {
      readonly outcome: "scheduled_in_provider";
      readonly externalPostId: string | null;
      readonly externalPostUrl: string | null;
      readonly detail?: string;
    }
  | {
      readonly outcome: "requires_user_action";
      readonly externalPostId: string | null;
      readonly externalPostUrl: string | null;
      readonly detail: string;
    }
  | {
      readonly outcome: "processing";
      readonly checkpoint: Readonly<Record<string, unknown>>;
      readonly nextPollAt: Date;
      readonly detail?: string;
    }
  | {
      readonly outcome: "retryable_error";
      readonly errorCode: string;
      readonly errorSummary: string;
      readonly retryAfterMs?: number;
      readonly checkpoint?: Readonly<Record<string, unknown>> | null;
    }
  | {
      readonly outcome: "terminal_error";
      readonly errorCode: string;
      readonly errorSummary: string;
    }
  | {
      readonly outcome: "uncertain";
      readonly errorCode: string;
      readonly errorSummary: string;
      readonly checkpoint?: Readonly<Record<string, unknown>> | null;
    };

export interface StudioPublisherReconcileInput {
  readonly organizationId: string;
  readonly publication: StudioPublicationRecord;
  readonly destination: StudioDestinationRecord;
  readonly connection: {
    readonly id: string;
    readonly provider: StudioPublisherProvider;
    readonly baseUrl: string | null;
    readonly externalAccountId: string | null;
    readonly credentials: Readonly<Record<string, string>>;
    readonly metadata: Readonly<Record<string, unknown>>;
  };
  readonly idempotencyKey: string;
  readonly checkpoint: Readonly<Record<string, unknown>> | null;
  readonly signal: AbortSignal;
}

export type StudioPublisherReconcileResult =
  | {
      readonly outcome: "published";
      readonly externalPostId: string | null;
      readonly externalPostUrl: string | null;
      readonly detail?: string;
    }
  | {
      readonly outcome: "scheduled_in_provider";
      readonly externalPostId: string | null;
      readonly externalPostUrl: string | null;
      readonly detail?: string;
    }
  | {
      readonly outcome: "requires_user_action";
      readonly externalPostId: string | null;
      readonly externalPostUrl: string | null;
      readonly detail: string;
    }
  | {
      readonly outcome: "not_published";
      readonly detail?: string;
    }
  | {
      readonly outcome: "still_processing";
      readonly nextPollAt: Date;
      readonly checkpoint?: Readonly<Record<string, unknown>> | null;
      readonly detail?: string;
    }
  | {
      readonly outcome: "uncertain";
      readonly detail: string;
    };

export interface StudioPublisherAdapter {
  readonly provider: StudioPublisherProvider;
  readonly defaultProviderMode: StudioPublisherMode;
  readonly defaultAuthMode: StudioPublisherAuthMode;
  readonly supportsReconcile: boolean;
  discoverDestinations(input: {
    readonly baseUrl: string | null;
    readonly externalAccountId: string | null;
    readonly credentials: Readonly<Record<string, string>>;
    readonly metadata: Readonly<Record<string, unknown>>;
    readonly signal?: AbortSignal;
  }): Promise<readonly StudioDiscoveredDestination[]>;
  preflight(input: StudioPublisherPreflightInput): StudioPublisherPreflightResult;
  advance(input: StudioPublisherAdvanceInput): Promise<StudioPublisherAdvanceResult>;
  reconcile?(
    input: StudioPublisherReconcileInput,
  ): Promise<StudioPublisherReconcileResult>;
}

export const StudioWebhookPublisherPort = definePort<StudioPublisherAdapter>(
  "studio.publisher.webhook",
  "experimental",
);

export const StudioBufferPublisherPort = definePort<StudioPublisherAdapter>(
  "studio.publisher.buffer",
  "experimental",
);

export const StudioYouTubePublisherPort = definePort<StudioPublisherAdapter>(
  "studio.publisher.youtube",
  "experimental",
);

export const StudioMetaPublisherPort = definePort<StudioPublisherAdapter>(
  "studio.publisher.meta",
  "experimental",
);

export const StudioLinkedInPublisherPort = definePort<StudioPublisherAdapter>(
  "studio.publisher.linkedin",
  "experimental",
);

export const StudioTikTokPublisherPort = definePort<StudioPublisherAdapter>(
  "studio.publisher.tiktok",
  "experimental",
);

export const StudioXPublisherPort = definePort<StudioPublisherAdapter>(
  "studio.publisher.x",
  "experimental",
);

const STUDIO_PUBLISHER_PORTS: Record<
  StudioPublisherProvider,
  PortDefinition<StudioPublisherAdapter>
> = {
  webhook: StudioWebhookPublisherPort,
  buffer: StudioBufferPublisherPort,
  youtube: StudioYouTubePublisherPort,
  meta: StudioMetaPublisherPort,
  linkedin: StudioLinkedInPublisherPort,
  tiktok: StudioTikTokPublisherPort,
  x: StudioXPublisherPort,
};

export function studioPublisherPortFor(
  provider: StudioPublisherProvider,
): PortDefinition<StudioPublisherAdapter> {
  return STUDIO_PUBLISHER_PORTS[provider];
}
