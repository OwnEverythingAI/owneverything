import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  ActionError,
  isManagedAgent,
  requireManagedAgent,
  requireWorkspaceMember,
  scrubSecrets,
  workspaceApps,
  type ActionContext,
  type DbExecutor,
} from "@owneverything/core";
import {
  StudioAssetRecord,
  StudioCampaignRecord,
  StudioDestinationCapabilities,
  StudioDestinationRecord,
  StudioDraftAssetRecord,
  StudioDraftBodyJson,
  StudioDraftRecord,
  StudioLearningPromotionRecord,
  StudioPublicationPayloadSnapshot,
  StudioPublicationRecord,
  StudioPublisherConnectionRecord,
  StudioUtmLinkRecord,
} from "@owneverything/contracts";
import {
  studioAssets,
  studioCampaigns,
  studioDestinations,
  studioDraftAssets,
  studioDrafts,
  studioLearningPromotions,
  studioPublications,
  studioPublisherConnections,
  studioUtmLinks,
} from "./schema.ts";

export interface StudioAppConfig {
  defaultTimeZone: string | null;
  defaultUtmSource: string | null;
  allowedLandingHosts: string | null;
}

export async function readStudioAppConfig(
  db: DbExecutor,
  organizationId: string,
): Promise<StudioAppConfig> {
  const [row] = await db
    .select({ configJson: workspaceApps.configJson })
    .from(workspaceApps)
    .where(
      and(
        eq(workspaceApps.organizationId, organizationId),
        eq(workspaceApps.appId, "studio"),
      ),
    )
    .limit(1);

  const cfg = (row?.configJson ?? {}) as Record<string, unknown>;
  return {
    defaultTimeZone:
      typeof cfg["defaultTimeZone"] === "string" &&
      cfg["defaultTimeZone"].trim()
        ? cfg["defaultTimeZone"].trim()
        : null,
    defaultUtmSource:
      typeof cfg["defaultUtmSource"] === "string" &&
      cfg["defaultUtmSource"].trim()
        ? cfg["defaultUtmSource"].trim()
        : null,
    allowedLandingHosts:
      typeof cfg["allowedLandingHosts"] === "string" &&
      cfg["allowedLandingHosts"].trim()
        ? cfg["allowedLandingHosts"].trim()
        : null,
  };
}

export async function requireStudioReader(
  _input: unknown,
  ctx: ActionContext,
): Promise<void> {
  if (ctx.actor.kind === "user") {
    await requireWorkspaceMember(ctx);
    return;
  }
  if (ctx.actor.kind === "agent") {
    if (await isManagedAgent(ctx)) {
      await requireManagedAgent(ctx);
    }
    return;
  }
  if (ctx.actor.kind === "service") {
    return;
  }
  throw new ActionError("FORBIDDEN", "Unsupported actor kind");
}

export async function requireStudioWriter(
  _input: unknown,
  ctx: ActionContext,
): Promise<void> {
  if (ctx.actor.kind === "user") {
    const role = await requireWorkspaceMember(ctx);
    if (role === "viewer") {
      throw new ActionError("FORBIDDEN", "An owner or editor is required");
    }
    return;
  }
  if (ctx.actor.kind === "agent") {
    if (await isManagedAgent(ctx)) {
      const identity = await requireManagedAgent(ctx);
      if (identity.role === "viewer") {
        throw new ActionError(
          "FORBIDDEN",
          "Managed agent responsible member cannot be a viewer for writes",
        );
      }
    }
    return;
  }
  if (ctx.actor.kind === "service") {
    return;
  }
  throw new ActionError("FORBIDDEN", "Unsupported actor kind");
}

export async function requireStudioHumanOwner(
  _input: unknown,
  ctx: ActionContext,
): Promise<void> {
  if (
    ctx.actor.kind !== "user" ||
    ctx.actor.personalAi ||
    ctx.actor.automation
  ) {
    throw new ActionError(
      "FORBIDDEN",
      "Only a live workspace owner may manage Studio publisher connections",
    );
  }
  const role = await requireWorkspaceMember(ctx);
  if (role !== "owner") {
    throw new ActionError("FORBIDDEN", "A workspace owner is required");
  }
}

export async function requireStudioPublisherCaller(
  _input: unknown,
  ctx: ActionContext,
): Promise<void> {
  if (ctx.actor.kind === "service") {
    throw new ActionError(
      "FORBIDDEN",
      "Service principals cannot directly queue publications",
    );
  }
  if (ctx.actor.kind === "user") {
    const role = await requireWorkspaceMember(ctx);
    if (role === "viewer") {
      throw new ActionError("FORBIDDEN", "An owner or editor is required");
    }
    return;
  }
  if (ctx.actor.kind === "agent") {
    if (await isManagedAgent(ctx)) {
      const identity = await requireManagedAgent(ctx);
      if (identity.role === "viewer") {
        throw new ActionError(
          "FORBIDDEN",
          "Managed agent responsible member cannot be a viewer for publishing",
        );
      }
    }
    return;
  }
  throw new ActionError("FORBIDDEN", "Unsupported actor kind");
}

export function normalizeTags(tags: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const clean = raw.trim().toLowerCase();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

export function advisoryLockKey(
  namespace: string,
  organizationId: string,
  key: string,
): [number, number] {
  const digest = createHash("sha256")
    .update(`${namespace}:${organizationId}:${key}`, "utf8")
    .digest();
  return [digest.readInt32BE(0), digest.readInt32BE(4)];
}

function isDisallowedExternalPostHost(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (
    !h ||
    h === "localhost" ||
    h === "::1" ||
    h === "0.0.0.0" ||
    h.endsWith(".localhost") ||
    h.endsWith(".local") ||
    h.endsWith(".internal")
  ) {
    return true;
  }
  if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h)) {
    return true;
  }
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) {
    return true;
  }
  if (/^(fc|fd|fe80):/i.test(h)) {
    return true;
  }
  return false;
}

function looksLikeSignedStorageString(value: string): boolean {
  const lower = value.toLowerCase();
  return (
    lower.includes("x-amz-signature") ||
    lower.includes("x-amz-credential") ||
    lower.includes("/api/storage/local/")
  );
}

export function sanitizeExternalPostId(
  raw: unknown,
  extraSecrets: readonly (string | undefined)[] = [],
): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || looksLikeSignedStorageString(trimmed)) return null;
  const scrubbed = scrubSecrets(trimmed, extraSecrets).trim();
  if (!scrubbed || looksLikeSignedStorageString(scrubbed)) return null;
  return scrubbed.slice(0, 255);
}

export function sanitizeExternalPostUrl(
  raw: unknown,
  extraSecrets: readonly (string | undefined)[] = [],
): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 1000 || looksLikeSignedStorageString(trimmed)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password) return null;
  if (isDisallowedExternalPostHost(parsed.hostname)) return null;
  for (const key of parsed.searchParams.keys()) {
    const lk = key.toLowerCase();
    if (
      lk === "x-amz-signature" ||
      lk === "x-amz-credential" ||
      lk === "x-amz-security-token" ||
      lk === "sig" ||
      lk === "token"
    ) {
      return null;
    }
  }
  const normalized = parsed.toString();
  if (normalized.length > 1000) return null;
  const scrubbed = scrubSecrets(normalized, extraSecrets);
  if (scrubbed !== normalized) return null;
  return normalized;
}

export function toStudioCampaignRecord(
  row: typeof studioCampaigns.$inferSelect,
): StudioCampaignRecord {
  return StudioCampaignRecord.parse({
    id: row.id,
    name: row.name,
    description: row.description,
    goal: row.goal,
    defaultUtmCampaign: row.defaultUtmCampaign,
    status: row.status,
    startDate: row.startDate ? row.startDate.toISOString() : null,
    endDate: row.endDate ? row.endDate.toISOString() : null,
    version: row.version,
    createdBy: row.createdBy,
    updatedBy: row.updatedBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  });
}

export function toStudioUtmLinkRecord(
  row: typeof studioUtmLinks.$inferSelect,
): StudioUtmLinkRecord {
  return StudioUtmLinkRecord.parse({
    id: row.id,
    campaignId: row.campaignId,
    label: row.label,
    destinationType: row.destinationType,
    captureFormId: row.captureFormId,
    captureFormSlug: row.captureFormSlug,
    baseUrl: row.baseUrl,
    utmSource: row.utmSource,
    utmMedium: row.utmMedium,
    utmCampaign: row.utmCampaign,
    utmTerm: row.utmTerm,
    utmContent: row.utmContent,
    builtUrl: row.builtUrl,
    version: row.version,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  });
}

export function toStudioDraftRecord(
  row: typeof studioDrafts.$inferSelect,
): StudioDraftRecord {
  return StudioDraftRecord.parse({
    id: row.id,
    campaignId: row.campaignId,
    channel: row.channel,
    format: row.format,
    title: row.title,
    bodyText: row.bodyText,
    bodyJson: StudioDraftBodyJson.parse(row.bodyJson ?? {}),
    memoryRefs: row.memoryRefsJson ?? [],
    utmLinkId: row.utmLinkId,
    utmUrl: row.utmUrl,
    scheduledFor: row.scheduledFor ? row.scheduledFor.toISOString() : null,
    timeZone: row.timeZone,
    status: row.status,
    externalKey: row.externalKey ?? null,
    batchTag: row.batchTag ?? null,
    exportedAt: row.exportedAt ? row.exportedAt.toISOString() : null,
    version: row.version,
    createdBy: row.createdBy,
    updatedBy: row.updatedBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  });
}

export function toStudioLearningPromotionRecord(
  row: typeof studioLearningPromotions.$inferSelect,
): StudioLearningPromotionRecord {
  return StudioLearningPromotionRecord.parse({
    id: row.id,
    draftId: row.draftId,
    campaignId: row.campaignId,
    kind: row.kind,
    title: row.title,
    body: row.body,
    scopeKind: row.scopeKind,
    scopeId: row.scopeId,
    scopeLabel: row.scopeLabel,
    tags: row.tags ?? [],
    changeNote: row.changeNote,
    status: row.status,
    memoryEntryId: row.memoryEntryId,
    receiptKey: row.receiptKey,
    proposedByKind: row.proposedByKind,
    proposedById: row.proposedById,
    promotedBy: row.promotedBy,
    promotedAt: row.promotedAt ? row.promotedAt.toISOString() : null,
    rejectedBy: row.rejectedBy,
    rejectedAt: row.rejectedAt ? row.rejectedAt.toISOString() : null,
    rejectionNote: row.rejectionNote,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  });
}

export function toStudioAssetRecord(
  row: typeof studioAssets.$inferSelect,
): StudioAssetRecord {
  return StudioAssetRecord.parse({
    id: row.id,
    kind: row.kind,
    filename: row.filename,
    mimeType: row.mimeType,
    byteSize: Number(row.byteSize),
    sha256: row.sha256,
    storageKey: row.storageKey,
    storageVersionId: row.storageVersionId,
    etag: row.etag,
    width: row.width,
    height: row.height,
    durationMs: row.durationMs,
    codecSummary: row.codecSummary,
    status: row.status,
    expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
    version: row.version,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  });
}

export function toStudioDraftAssetRecord(
  row: typeof studioDraftAssets.$inferSelect,
  assetRow?: typeof studioAssets.$inferSelect | null,
): StudioDraftAssetRecord {
  return StudioDraftAssetRecord.parse({
    id: row.id,
    draftId: row.draftId,
    assetId: row.assetId,
    role: row.role,
    sortOrder: row.sortOrder,
    altText: row.altText,
    createdAt: row.createdAt.toISOString(),
    ...(assetRow ? { asset: toStudioAssetRecord(assetRow) } : {}),
  });
}

export function toStudioPublisherConnectionRecord(
  row: typeof studioPublisherConnections.$inferSelect,
): StudioPublisherConnectionRecord {
  return StudioPublisherConnectionRecord.parse({
    id: row.id,
    provider: row.provider,
    providerMode: row.providerMode,
    authMode: row.authMode,
    label: row.label,
    status: row.status,
    baseUrl: row.baseUrl,
    externalAccountId: row.externalAccountId,
    hasCredentials: Boolean(row.credentialsEncrypted),
    secretVersion: row.secretVersion,
    authorizationGeneration: row.authorizationGeneration,
    metadata: (row.metadataJson ?? {}) as Record<string, unknown>,
    version: row.version,
    createdBy: row.createdBy,
    updatedBy: row.updatedBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  });
}

export function toStudioDestinationRecord(
  row: typeof studioDestinations.$inferSelect,
): StudioDestinationRecord {
  return StudioDestinationRecord.parse({
    id: row.id,
    connectionId: row.connectionId,
    provider: row.provider,
    targetPlatform: row.targetPlatform,
    externalChannelId: row.externalChannelId,
    canonicalPlatformAccountId: row.canonicalPlatformAccountId,
    identityConfidence: row.identityConfidence,
    handle: row.handle,
    displayName: row.displayName,
    avatarUrl: row.avatarUrl,
    capabilities: StudioDestinationCapabilities.parse(
      row.capabilitiesJson ?? {},
    ),
    enabled: row.enabled,
    dryRunOnly: row.dryRunOnly,
    status: row.status,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  });
}

export function toStudioPublicationRecord(
  row: typeof studioPublications.$inferSelect,
): StudioPublicationRecord {
  return StudioPublicationRecord.parse({
    id: row.id,
    batchId: row.batchId,
    externalKey: row.externalKey,
    batchTag: row.batchTag,
    draftId: row.draftId,
    destinationId: row.destinationId,
    connectionId: row.connectionId,
    authorizationGeneration: row.authorizationGeneration,
    pinnedExternalAccountId: row.pinnedExternalAccountId,
    pinnedExternalChannelId: row.pinnedExternalChannelId,
    schedulingMode: row.schedulingMode,
    scheduledFor: row.scheduledFor ? row.scheduledFor.toISOString() : null,
    timeZone: row.timeZone,
    payloadSnapshot: StudioPublicationPayloadSnapshot.parse(
      row.payloadSnapshotJson,
    ),
    contentFingerprint: row.contentFingerprint,
    executionAuthorizationId: row.executionAuthorizationId,
    status: row.status,
    attemptCount: row.attemptCount,
    nextAttemptAt: row.nextAttemptAt ? row.nextAttemptAt.toISOString() : null,
    externalPostId: row.externalPostId,
    externalPostUrl: row.externalPostUrl,
    receipts: row.receiptsJson ?? [],
    warnings: row.warningsJson ?? [],
    publishedAt: row.publishedAt ? row.publishedAt.toISOString() : null,
    lastErrorCode: row.lastErrorCode,
    lastErrorSummary: row.lastErrorSummary,
    version: row.version,
    createdBy: row.createdBy,
    approvedBy: row.approvedBy,
    updatedBy: row.updatedBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  });
}
