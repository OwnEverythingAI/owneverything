import { and, eq } from "drizzle-orm";
import {
  ActionError,
  isManagedAgent,
  requireManagedAgent,
  requireWorkspaceMember,
  workspaceApps,
  type ActionContext,
  type DbExecutor,
} from "@owneverything/core";
import {
  StudioCampaignRecord,
  StudioDraftBodyJson,
  StudioDraftRecord,
  StudioLearningPromotionRecord,
  StudioUtmLinkRecord,
} from "@owneverything/contracts";
import {
  studioCampaigns,
  studioDrafts,
  studioLearningPromotions,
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
