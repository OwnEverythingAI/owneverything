import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { and, asc, desc, eq, gt, gte, inArray, isNull, lt, ne, sql } from "drizzle-orm";
import { z } from "zod";
import {
  CaptureFormRecord,
  CreateStudioCampaign,
  CreateStudioDraft,
  CreateStudioUtmLink,
  DeleteStudioUtmLink,
  ExportStudioDraft,
  ExportStudioDraftResult,
  GetStudioCampaign,
  GetStudioConfig,
  GetStudioDraft,
  GetStudioLearning,
  GetStudioUtmLink,
  ListStudioCalendar,
  ListStudioCalendarResult,
  ListStudioCampaigns,
  ListStudioCampaignsResult,
  ListStudioDrafts,
  ListStudioDraftsResult,
  ListStudioLearnings,
  ListStudioLearningsResult,
  ListStudioUtmLinks,
  ListStudioUtmLinksResult,
  MarkStudioDraftExported,
  MemoryEntry,
  ObjectStoragePort,
  PromoteStudioLearning,
  ProposeStudioLearning,
  RejectStudioLearning,
  StudioCampaignRecord,
  StudioConfigResult,
  StudioDraftBodyJson,
  StudioDraftRecord,
  StudioLearningPromotionRecord,
  StudioUtmLinkRecord,
  UpdateStudioCampaign,
  UpdateStudioDraft,
  UpdateStudioUtmLink,
  UpsertStudioDraftByExternalKey,
  type ApprovalSummary,
} from "@owneverything/contracts";
import {
  ActionError,
  isManagedAgent,
  isValidIanaTimeZone,
  requireManagedAgent,
  requireWorkspaceMember,
  type ActionContext,
  type ServerPlugin,
} from "@owneverything/core";
import { exportDraft } from "./export.ts";
import { registerStudioAssetActions } from "./assets.ts";
import { events, manifest, studioEvents } from "./index.ts";
import {
  redactUnauthorizedMemoryRefs,
  resolveMemorySnapshots,
} from "./memory-grounding.ts";
import { migrateStudio } from "./migrate.ts";
import { registerStudioPublishingActions } from "./publishing.ts";
import { createStudioPublishWorkerLoop } from "./worker.ts";
import {
  studioCampaigns,
  studioDrafts,
  studioLearningPromotions,
  studioUtmLinks,
} from "./schema.ts";
import {
  advisoryLockKey,
  normalizeTags,
  readStudioAppConfig,
  requireStudioReader,
  requireStudioWriter,
  toStudioCampaignRecord,
  toStudioDraftRecord,
  toStudioLearningPromotionRecord,
  toStudioUtmLinkRecord,
} from "./shared.ts";
import {
  buildCaptureFormUtmUrl,
  buildLandingUtmUrl,
  type BuiltUtmUrlResult,
} from "./utm.ts";

export { events, manifest, studioEvents };
export { migrateStudio };

export type StudioRolePermissions = Readonly<
  Record<string, readonly string[]>
>;

export interface StudioPluginOptions {
  rolePermissions?: StudioRolePermissions | undefined;
  publicBaseUrl?: string | undefined;
  allowedLandingHosts?: string | undefined;
  encryptionKey?: string | undefined;
  maxWorkspaceStorageBytes?: number | undefined;
}

const MAX_CALENDAR_RANGE_MS = 93 * 24 * 60 * 60 * 1000;

const DeleteStudioUtmLinkResult = z.strictObject({
  id: z.uuid(),
  deleted: z.literal(true),
});

export function createStudioServerPlugin(
  options: StudioPluginOptions = {},
): ServerPlugin {
  const configuredPublicBaseUrl =
    "publicBaseUrl" in options
      ? options.publicBaseUrl
      : process.env["OWNEVERYTHING_PUBLIC_URL"];
  const fallbackAllowedLandingHosts = options.allowedLandingHosts?.trim()
    ? options.allowedLandingHosts.trim()
    : null;

  return {
    manifest,
    migrate: migrateStudio,
    migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)),
    install({ actions, bus, ports, workers }) {
      // -----------------------------------------------------------------------
      // Config & Storage Capabilities
      // -----------------------------------------------------------------------

      actions.register("studio", {
        name: "studio.config.get",
        description:
          "Read Studio workspace defaults (defaultTimeZone, defaultUtmSource, allowedLandingHosts) and object storage readiness.",
        permission: "studio:read",
        mutation: false,
        riskTier: "read",
        input: GetStudioConfig,
        output: StudioConfigResult,
        authorize: requireStudioReader,
        handler: async (_input, ctx) => {
          const appConfig = await readStudioAppConfig(
            ctx.tx,
            ctx.organizationId,
          );
          const storage = ports.get(ObjectStoragePort);
          return {
            defaultTimeZone: appConfig.defaultTimeZone,
            defaultUtmSource: appConfig.defaultUtmSource,
            allowedLandingHosts:
              appConfig.allowedLandingHosts ?? fallbackAllowedLandingHosts,
            storageConfigured: Boolean(storage),
            storageCapabilities: storage ? storage.capabilities : null,
          };
        },
      });
      async function assertCampaignOwned(
        ctx: ActionContext,
        campaignId: string | null | undefined,
      ): Promise<void> {
        if (!campaignId) return;
        const [row] = await ctx.tx
          .select({ id: studioCampaigns.id })
          .from(studioCampaigns)
          .where(
            and(
              eq(studioCampaigns.organizationId, ctx.organizationId),
              eq(studioCampaigns.id, campaignId),
            ),
          )
          .limit(1);
        if (!row) {
          throw new ActionError("NOT_FOUND", "Studio campaign not found");
        }
      }

      async function assertDraftOwned(
        ctx: ActionContext,
        draftId: string | null | undefined,
      ): Promise<void> {
        if (!draftId) return;
        const [row] = await ctx.tx
          .select({ id: studioDrafts.id })
          .from(studioDrafts)
          .where(
            and(
              eq(studioDrafts.organizationId, ctx.organizationId),
              eq(studioDrafts.id, draftId),
            ),
          )
          .limit(1);
        if (!row) {
          throw new ActionError("NOT_FOUND", "Studio draft not found");
        }
      }

      async function loadUtmLinkOwned(
        ctx: ActionContext,
        utmLinkId: string,
      ): Promise<typeof studioUtmLinks.$inferSelect> {
        const [row] = await ctx.tx
          .select()
          .from(studioUtmLinks)
          .where(
            and(
              eq(studioUtmLinks.organizationId, ctx.organizationId),
              eq(studioUtmLinks.id, utmLinkId),
            ),
          )
          .limit(1);
        if (!row) {
          throw new ActionError("NOT_FOUND", "Studio UTM link not found");
        }
        return row;
      }

      async function resolveUtmDestination(
        ctx: ActionContext,
        params: {
          destinationType: "capture_form" | "landing_url";
          captureFormSlug: string | null | undefined;
          landingUrl: string | null | undefined;
          utmSource: string;
          utmMedium: string;
          utmCampaign: string;
          utmTerm: string | null | undefined;
          utmContent: string | null | undefined;
        },
      ): Promise<{
        captureFormId: string | null;
        captureFormSlug: string | null;
        built: BuiltUtmUrlResult;
      }> {
        if (params.destinationType === "capture_form") {
          const slug = params.captureFormSlug?.trim();
          if (!slug) {
            throw new ActionError(
              "INVALID_INPUT",
              "captureFormSlug is required when destinationType is capture_form",
            );
          }
          const form = CaptureFormRecord.parse(
            await actions.invoke("capture.form.get", { slug }, ctx),
          );
          if (form.status !== "active") {
            throw new ActionError(
              "CONFLICT",
              `Capture form "${form.slug}" is ${form.status} and cannot be targeted by UTM links`,
            );
          }
          const built = buildCaptureFormUtmUrl({
            slug: form.slug,
            publicBaseUrl: configuredPublicBaseUrl,
            utmSource: params.utmSource,
            utmMedium: params.utmMedium,
            utmCampaign: params.utmCampaign,
            utmTerm: params.utmTerm,
            utmContent: params.utmContent,
          });
          return {
            captureFormId: form.id,
            captureFormSlug: form.slug,
            built,
          };
        }

        const landingUrl = params.landingUrl?.trim();
        if (!landingUrl) {
          throw new ActionError(
            "INVALID_INPUT",
            "landingUrl is required when destinationType is landing_url",
          );
        }
        const appConfig = await readStudioAppConfig(ctx.tx, ctx.organizationId);
        const allowedLandingHosts =
          appConfig.allowedLandingHosts ?? fallbackAllowedLandingHosts;
        const built = buildLandingUtmUrl({
          landingUrl,
          allowedLandingHosts,
          utmSource: params.utmSource,
          utmMedium: params.utmMedium,
          utmCampaign: params.utmCampaign,
          utmTerm: params.utmTerm,
          utmContent: params.utmContent,
        });
        return {
          captureFormId: null,
          captureFormSlug: null,
          built,
        };
      }

      // -----------------------------------------------------------------------
      // Campaigns
      // -----------------------------------------------------------------------

      actions.register("studio", {
        name: "studio.campaign.create",
        description: "Create a content campaign with optional date bounds and default UTM campaign tag.",
        permission: "studio:write",
        mutation: true,
        riskTier: "internal_write",
        agentInvocable: true,
        personalAiCallable: true,
        input: CreateStudioCampaign,
        output: StudioCampaignRecord,
        touches: (_input, output) => [
          { module: "studio", type: "campaign", id: output.id },
        ],
        authorize: requireStudioWriter,
        validate: (input) => {
          if (
            input.startDate &&
            input.endDate &&
            Date.parse(input.startDate) > Date.parse(input.endDate)
          ) {
            throw new ActionError(
              "INVALID_INPUT",
              "Campaign startDate cannot be after endDate",
            );
          }
        },
        handler: async (input, ctx) => {
          const id = randomUUID();
          const now = new Date();
          const [row] = await ctx.tx
            .insert(studioCampaigns)
            .values({
              organizationId: ctx.organizationId,
              id,
              name: input.name,
              description: input.description ?? null,
              goal: input.goal ?? null,
              defaultUtmCampaign: input.defaultUtmCampaign ?? null,
              status: input.status,
              startDate: input.startDate ? new Date(input.startDate) : null,
              endDate: input.endDate ? new Date(input.endDate) : null,
              version: 1,
              createdBy: ctx.actor.id,
              updatedBy: ctx.actor.id,
              createdAt: now,
              updatedAt: now,
            })
            .returning();

          const record = toStudioCampaignRecord(row!);
          await bus.publish(
            {
              id: randomUUID(),
              type: "studio.campaign.changed",
              organizationId: ctx.organizationId,
              actor: ctx.actor,
              aggregateId: record.id,
              occurredAt: now.toISOString(),
              payload: {
                id: record.id,
                status: record.status,
                version: record.version,
              },
            },
            { tx: ctx.tx },
          );
          return record;
        },
      });

      actions.register("studio", {
        name: "studio.campaign.update",
        description: "Update a content campaign using optimistic concurrency (expectedVersion).",
        permission: "studio:write",
        mutation: true,
        riskTier: "internal_write",
        agentInvocable: true,
        personalAiCallable: true,
        input: UpdateStudioCampaign,
        output: StudioCampaignRecord,
        touches: (_input, output) => [
          { module: "studio", type: "campaign", id: output.id },
        ],
        authorize: requireStudioWriter,
        handler: async (input, ctx) => {
          const [current] = await ctx.tx
            .select()
            .from(studioCampaigns)
            .where(
              and(
                eq(studioCampaigns.organizationId, ctx.organizationId),
                eq(studioCampaigns.id, input.id),
              ),
            )
            .for("update");
          if (!current) {
            throw new ActionError("NOT_FOUND", "Studio campaign not found");
          }
          if (current.version !== input.expectedVersion) {
            throw new ActionError(
              "CONFLICT",
              "Studio campaign changed; reload before saving",
            );
          }

          const nextStartDate =
            input.startDate !== undefined
              ? input.startDate
                ? new Date(input.startDate)
                : null
              : current.startDate;
          const nextEndDate =
            input.endDate !== undefined
              ? input.endDate
                ? new Date(input.endDate)
                : null
              : current.endDate;
          if (
            nextStartDate &&
            nextEndDate &&
            nextStartDate.getTime() > nextEndDate.getTime()
          ) {
            throw new ActionError(
              "INVALID_INPUT",
              "Campaign startDate cannot be after endDate",
            );
          }

          const now = new Date();
          const [updated] = await ctx.tx
            .update(studioCampaigns)
            .set({
              ...(input.name !== undefined ? { name: input.name } : {}),
              ...(input.description !== undefined
                ? { description: input.description }
                : {}),
              ...(input.goal !== undefined ? { goal: input.goal } : {}),
              ...(input.defaultUtmCampaign !== undefined
                ? { defaultUtmCampaign: input.defaultUtmCampaign }
                : {}),
              ...(input.status !== undefined ? { status: input.status } : {}),
              startDate: nextStartDate,
              endDate: nextEndDate,
              version: current.version + 1,
              updatedBy: ctx.actor.id,
              updatedAt: now,
            })
            .where(
              and(
                eq(studioCampaigns.organizationId, ctx.organizationId),
                eq(studioCampaigns.id, current.id),
                eq(studioCampaigns.version, input.expectedVersion),
              ),
            )
            .returning();
          if (!updated) {
            throw new ActionError(
              "CONFLICT",
              "Studio campaign changed; reload before saving",
            );
          }

          const record = toStudioCampaignRecord(updated);
          await bus.publish(
            {
              id: randomUUID(),
              type: "studio.campaign.changed",
              organizationId: ctx.organizationId,
              actor: ctx.actor,
              aggregateId: record.id,
              occurredAt: now.toISOString(),
              payload: {
                id: record.id,
                status: record.status,
                version: record.version,
              },
            },
            { tx: ctx.tx },
          );
          return record;
        },
      });

      actions.register("studio", {
        name: "studio.campaign.get",
        description: "Get a content campaign by ID.",
        permission: "studio:read",
        mutation: false,
        riskTier: "read",
        input: GetStudioCampaign,
        output: StudioCampaignRecord,
        authorize: requireStudioReader,
        handler: async (input, ctx) => {
          const [row] = await ctx.tx
            .select()
            .from(studioCampaigns)
            .where(
              and(
                eq(studioCampaigns.organizationId, ctx.organizationId),
                eq(studioCampaigns.id, input.id),
              ),
            )
            .limit(1);
          if (!row) {
            throw new ActionError("NOT_FOUND", "Studio campaign not found");
          }
          return toStudioCampaignRecord(row);
        },
      });

      actions.register("studio", {
        name: "studio.campaign.list",
        description: "List content campaigns in ID order with optional status filter.",
        permission: "studio:read",
        mutation: false,
        riskTier: "read",
        input: ListStudioCampaigns,
        output: ListStudioCampaignsResult,
        authorize: requireStudioReader,
        handler: async (input, ctx) => {
          const rows = await ctx.tx
            .select()
            .from(studioCampaigns)
            .where(
              and(
                eq(studioCampaigns.organizationId, ctx.organizationId),
                input.status
                  ? eq(studioCampaigns.status, input.status)
                  : undefined,
                input.after ? gt(studioCampaigns.id, input.after) : undefined,
              ),
            )
            .orderBy(asc(studioCampaigns.id))
            .limit(input.limit + 1);
          const page = rows.slice(0, input.limit);
          return {
            rows: page.map(toStudioCampaignRecord),
            nextAfter: rows.length > input.limit ? page.at(-1)!.id : null,
          };
        },
      });

      // -----------------------------------------------------------------------
      // UTM Links
      // -----------------------------------------------------------------------

      actions.register("studio", {
        name: "studio.utmLink.create",
        description: "Create a normalized UTM link targeting an active Capture form or allowlisted HTTPS landing URL.",
        permission: "studio:write",
        mutation: true,
        riskTier: "internal_write",
        agentInvocable: true,
        personalAiCallable: true,
        input: CreateStudioUtmLink,
        output: StudioUtmLinkRecord,
        touches: (_input, output) => [
          { module: "studio", type: "utm_link", id: output.id },
        ],
        authorize: requireStudioWriter,
        handler: async (input, ctx) => {
          await assertCampaignOwned(ctx, input.campaignId);
          const { captureFormId, captureFormSlug, built } =
            await resolveUtmDestination(ctx, {
              destinationType: input.destinationType,
              captureFormSlug: input.captureFormSlug,
              landingUrl: input.landingUrl,
              utmSource: input.utmSource,
              utmMedium: input.utmMedium,
              utmCampaign: input.utmCampaign,
              utmTerm: input.utmTerm,
              utmContent: input.utmContent,
            });

          const id = randomUUID();
          const now = new Date();
          const [row] = await ctx.tx
            .insert(studioUtmLinks)
            .values({
              organizationId: ctx.organizationId,
              id,
              campaignId: input.campaignId ?? null,
              label: input.label,
              destinationType: input.destinationType,
              captureFormId,
              captureFormSlug,
              baseUrl: built.baseUrl,
              utmSource: built.utmSource,
              utmMedium: built.utmMedium,
              utmCampaign: built.utmCampaign,
              utmTerm: built.utmTerm,
              utmContent: built.utmContent,
              builtUrl: built.builtUrl,
              version: 1,
              createdBy: ctx.actor.id,
              createdAt: now,
              updatedAt: now,
            })
            .returning();

          const record = toStudioUtmLinkRecord(row!);
          await bus.publish(
            {
              id: randomUUID(),
              type: "studio.utm_link.changed",
              organizationId: ctx.organizationId,
              actor: ctx.actor,
              aggregateId: record.id,
              occurredAt: now.toISOString(),
              payload: {
                id: record.id,
                destinationType: record.destinationType,
                version: record.version,
              },
            },
            { tx: ctx.tx },
          );
          return record;
        },
      });

      actions.register("studio", {
        name: "studio.utmLink.update",
        description: "Update a UTM link (re-validating active Capture forms or HTTPS landing URLs) and sync linked drafts.",
        permission: "studio:write",
        mutation: true,
        riskTier: "internal_write",
        agentInvocable: true,
        personalAiCallable: true,
        input: UpdateStudioUtmLink,
        output: StudioUtmLinkRecord,
        touches: (_input, output) => [
          { module: "studio", type: "utm_link", id: output.id },
        ],
        authorize: requireStudioWriter,
        handler: async (input, ctx) => {
          const [current] = await ctx.tx
            .select()
            .from(studioUtmLinks)
            .where(
              and(
                eq(studioUtmLinks.organizationId, ctx.organizationId),
                eq(studioUtmLinks.id, input.id),
              ),
            )
            .for("update");
          if (!current) {
            throw new ActionError("NOT_FOUND", "Studio UTM link not found");
          }
          if (current.version !== input.expectedVersion) {
            throw new ActionError(
              "CONFLICT",
              "Studio UTM link changed; reload before saving",
            );
          }

          const nextCampaignId =
            input.campaignId !== undefined
              ? input.campaignId
              : current.campaignId;
          await assertCampaignOwned(ctx, nextCampaignId);

          const nextDestinationType =
            input.destinationType ?? current.destinationType;
          const nextCaptureFormSlug =
            nextDestinationType === "capture_form"
              ? input.captureFormSlug !== undefined
                ? input.captureFormSlug
                : current.captureFormSlug
              : null;
          const nextLandingUrl =
            nextDestinationType === "landing_url"
              ? input.landingUrl !== undefined
                ? input.landingUrl
                : current.destinationType === "landing_url"
                  ? current.baseUrl
                  : null
              : null;

          const { captureFormId, captureFormSlug, built } =
            await resolveUtmDestination(ctx, {
              destinationType: nextDestinationType,
              captureFormSlug: nextCaptureFormSlug,
              landingUrl: nextLandingUrl,
              utmSource: input.utmSource ?? current.utmSource,
              utmMedium: input.utmMedium ?? current.utmMedium,
              utmCampaign: input.utmCampaign ?? current.utmCampaign,
              utmTerm:
                input.utmTerm !== undefined ? input.utmTerm : current.utmTerm,
              utmContent:
                input.utmContent !== undefined
                  ? input.utmContent
                  : current.utmContent,
            });

          const now = new Date();
          const [updated] = await ctx.tx
            .update(studioUtmLinks)
            .set({
              campaignId: nextCampaignId,
              label: input.label ?? current.label,
              destinationType: nextDestinationType,
              captureFormId,
              captureFormSlug,
              baseUrl: built.baseUrl,
              utmSource: built.utmSource,
              utmMedium: built.utmMedium,
              utmCampaign: built.utmCampaign,
              utmTerm: built.utmTerm,
              utmContent: built.utmContent,
              builtUrl: built.builtUrl,
              version: current.version + 1,
              updatedAt: now,
            })
            .where(
              and(
                eq(studioUtmLinks.organizationId, ctx.organizationId),
                eq(studioUtmLinks.id, current.id),
                eq(studioUtmLinks.version, input.expectedVersion),
              ),
            )
            .returning();
          if (!updated) {
            throw new ActionError(
              "CONFLICT",
              "Studio UTM link changed; reload before saving",
            );
          }

          await ctx.tx
            .update(studioDrafts)
            .set({ utmUrl: built.builtUrl })
            .where(
              and(
                eq(studioDrafts.organizationId, ctx.organizationId),
                eq(studioDrafts.utmLinkId, updated.id),
              ),
            );

          const record = toStudioUtmLinkRecord(updated);
          await bus.publish(
            {
              id: randomUUID(),
              type: "studio.utm_link.changed",
              organizationId: ctx.organizationId,
              actor: ctx.actor,
              aggregateId: record.id,
              occurredAt: now.toISOString(),
              payload: {
                id: record.id,
                destinationType: record.destinationType,
                version: record.version,
              },
            },
            { tx: ctx.tx },
          );
          return record;
        },
      });

      actions.register("studio", {
        name: "studio.utmLink.delete",
        description: "Delete a UTM link and clear its references on linked drafts atomically.",
        permission: "studio:write",
        mutation: true,
        riskTier: "internal_write",
        agentInvocable: true,
        personalAiCallable: true,
        input: DeleteStudioUtmLink,
        output: DeleteStudioUtmLinkResult,
        touches: (input) => [
          { module: "studio", type: "utm_link", id: input.id },
        ],
        authorize: requireStudioWriter,
        handler: async (input, ctx) => {
          const [current] = await ctx.tx
            .select()
            .from(studioUtmLinks)
            .where(
              and(
                eq(studioUtmLinks.organizationId, ctx.organizationId),
                eq(studioUtmLinks.id, input.id),
              ),
            )
            .for("update");
          if (!current) {
            throw new ActionError("NOT_FOUND", "Studio UTM link not found");
          }
          if (current.version !== input.expectedVersion) {
            throw new ActionError(
              "CONFLICT",
              "Studio UTM link changed; reload before deleting",
            );
          }

          await ctx.tx
            .update(studioDrafts)
            .set({ utmLinkId: null, utmUrl: null })
            .where(
              and(
                eq(studioDrafts.organizationId, ctx.organizationId),
                eq(studioDrafts.utmLinkId, current.id),
              ),
            );

          const deleted = await ctx.tx
            .delete(studioUtmLinks)
            .where(
              and(
                eq(studioUtmLinks.organizationId, ctx.organizationId),
                eq(studioUtmLinks.id, current.id),
                eq(studioUtmLinks.version, input.expectedVersion),
              ),
            )
            .returning({ id: studioUtmLinks.id });
          if (deleted.length === 0) {
            throw new ActionError(
              "CONFLICT",
              "Studio UTM link changed; reload before deleting",
            );
          }

          return { id: current.id, deleted: true as const };
        },
      });

      actions.register("studio", {
        name: "studio.utmLink.get",
        description: "Get a Studio UTM link by ID.",
        permission: "studio:read",
        mutation: false,
        riskTier: "read",
        input: GetStudioUtmLink,
        output: StudioUtmLinkRecord,
        authorize: requireStudioReader,
        handler: async (input, ctx) => {
          const row = await loadUtmLinkOwned(ctx, input.id);
          return toStudioUtmLinkRecord(row);
        },
      });

      actions.register("studio", {
        name: "studio.utmLink.list",
        description: "List Studio UTM links in ID order with optional campaign and destination filters.",
        permission: "studio:read",
        mutation: false,
        riskTier: "read",
        input: ListStudioUtmLinks,
        output: ListStudioUtmLinksResult,
        authorize: requireStudioReader,
        handler: async (input, ctx) => {
          const rows = await ctx.tx
            .select()
            .from(studioUtmLinks)
            .where(
              and(
                eq(studioUtmLinks.organizationId, ctx.organizationId),
                input.campaignId
                  ? eq(studioUtmLinks.campaignId, input.campaignId)
                  : undefined,
                input.destinationType
                  ? eq(studioUtmLinks.destinationType, input.destinationType)
                  : undefined,
                input.after ? gt(studioUtmLinks.id, input.after) : undefined,
              ),
            )
            .orderBy(asc(studioUtmLinks.id))
            .limit(input.limit + 1);
          const page = rows.slice(0, input.limit);
          return {
            rows: page.map(toStudioUtmLinkRecord),
            nextAfter: rows.length > input.limit ? page.at(-1)!.id : null,
          };
        },
      });

      // -----------------------------------------------------------------------
      // Drafts, Editorial Calendar & Manual Export
      // -----------------------------------------------------------------------

      actions.register("studio", {
        name: "studio.draft.create",
        description: "Create a multi-channel content draft grounded in Memory snapshots and optional UTM tracking link.",
        permission: "studio:write",
        mutation: true,
        riskTier: "internal_write",
        agentInvocable: true,
        personalAiCallable: true,
        input: CreateStudioDraft,
        output: StudioDraftRecord,
        touches: (_input, output) => [
          { module: "studio", type: "draft", id: output.id },
        ],
        authorize: requireStudioWriter,
        validate: (input) => {
          if (
            input.timeZone !== undefined &&
            !isValidIanaTimeZone(input.timeZone)
          ) {
            throw new ActionError(
              "INVALID_INPUT",
              `Invalid IANA time zone: ${input.timeZone}`,
            );
          }
          if (input.status === "scheduled" && !input.scheduledFor) {
            throw new ActionError(
              "INVALID_INPUT",
              "scheduledFor is required when status is scheduled",
            );
          }
        },
        handler: async (input, ctx) => {
          await assertCampaignOwned(ctx, input.campaignId);
          const utmLink = input.utmLinkId
            ? await loadUtmLinkOwned(ctx, input.utmLinkId)
            : null;
          const memorySnapshots = await resolveMemorySnapshots(
            actions,
            ctx,
            input.memoryRefs,
          );
          const appConfig = await readStudioAppConfig(
            ctx.tx,
            ctx.organizationId,
          );
          const resolvedTimeZone =
            input.timeZone ?? appConfig.defaultTimeZone ?? "UTC";
          if (!isValidIanaTimeZone(resolvedTimeZone)) {
            throw new ActionError(
              "INVALID_INPUT",
              `Invalid IANA time zone: ${resolvedTimeZone}`,
            );
          }

          const id = randomUUID();
          const now = new Date();
          const bodyJson = StudioDraftBodyJson.parse(input.bodyJson ?? {});

          const [row] = await ctx.tx
            .insert(studioDrafts)
            .values({
              organizationId: ctx.organizationId,
              id,
              campaignId: input.campaignId ?? null,
              channel: input.channel,
              format: input.format,
              title: input.title,
              bodyText: input.bodyText,
              bodyJson,
              memoryRefsJson: memorySnapshots,
              utmLinkId: utmLink?.id ?? null,
              utmUrl: utmLink?.builtUrl ?? null,
              scheduledFor: input.scheduledFor
                ? new Date(input.scheduledFor)
                : null,
              timeZone: resolvedTimeZone,
              status: input.status,
              externalKey: input.externalKey ?? null,
              batchTag: input.batchTag ?? null,
              exportedAt: null,
              version: 1,
              createdBy: ctx.actor.id,
              updatedBy: ctx.actor.id,
              createdAt: now,
              updatedAt: now,
            })
            .returning();

          const record = toStudioDraftRecord(row!);
          await bus.publish(
            {
              id: randomUUID(),
              type: "studio.draft.changed",
              organizationId: ctx.organizationId,
              actor: ctx.actor,
              aggregateId: record.id,
              occurredAt: now.toISOString(),
              payload: {
                id: record.id,
                channel: record.channel,
                status: record.status,
                scheduledFor: record.scheduledFor,
                version: record.version,
              },
            },
            { tx: ctx.tx },
          );
          return record;
        },
      });

      actions.register("studio", {
        name: "studio.draft.upsertByExternalKey",
        description:
          "Idempotently create or update a Studio draft keyed by organization-scoped externalKey for headless pipelines.",
        permission: "studio:write",
        mutation: true,
        riskTier: "internal_write",
        agentInvocable: true,
        personalAiCallable: true,
        input: UpsertStudioDraftByExternalKey,
        output: StudioDraftRecord,
        touches: (_input, output) => [
          { module: "studio", type: "draft", id: output.id },
        ],
        authorize: requireStudioWriter,
        validate: (input) => {
          if (
            input.timeZone !== undefined &&
            !isValidIanaTimeZone(input.timeZone)
          ) {
            throw new ActionError(
              "INVALID_INPUT",
              `Invalid IANA time zone: ${input.timeZone}`,
            );
          }
          if (input.status === "scheduled" && !input.scheduledFor) {
            throw new ActionError(
              "INVALID_INPUT",
              "scheduledFor is required when status is scheduled",
            );
          }
        },
        handler: async (input, ctx) => {
          await assertCampaignOwned(ctx, input.campaignId);
          const utmLink = input.utmLinkId
            ? await loadUtmLinkOwned(ctx, input.utmLinkId)
            : null;
          const appConfig = await readStudioAppConfig(
            ctx.tx,
            ctx.organizationId,
          );
          const resolvedTimeZone =
            input.timeZone ?? appConfig.defaultTimeZone ?? "UTC";
          if (!isValidIanaTimeZone(resolvedTimeZone)) {
            throw new ActionError(
              "INVALID_INPUT",
              `Invalid IANA time zone: ${resolvedTimeZone}`,
            );
          }

          const [lockA, lockB] = advisoryLockKey(
            "studio:draft:extkey",
            ctx.organizationId,
            input.externalKey,
          );
          await ctx.tx.execute(
            sql`select pg_advisory_xact_lock(${lockA}, ${lockB})`,
          );

          const [existing] = await ctx.tx
            .select()
            .from(studioDrafts)
            .where(
              and(
                eq(studioDrafts.organizationId, ctx.organizationId),
                eq(studioDrafts.externalKey, input.externalKey),
              ),
            )
            .for("update");

          const now = new Date();
          if (existing) {
            const nextMemoryRefs =
              input.memoryRefs !== undefined
                ? await resolveMemorySnapshots(actions, ctx, input.memoryRefs)
                : existing.memoryRefsJson;
            const [updated] = await ctx.tx
              .update(studioDrafts)
              .set({
                campaignId:
                  input.campaignId !== undefined
                    ? input.campaignId
                    : existing.campaignId,
                channel: input.channel,
                format: input.format,
                title: input.title,
                bodyText: input.bodyText,
                bodyJson:
                  input.bodyJson !== undefined
                    ? StudioDraftBodyJson.parse(input.bodyJson)
                    : existing.bodyJson,
                memoryRefsJson: nextMemoryRefs,
                utmLinkId:
                  input.utmLinkId !== undefined
                    ? (utmLink?.id ?? null)
                    : existing.utmLinkId,
                utmUrl:
                  input.utmLinkId !== undefined
                    ? (utmLink?.builtUrl ?? null)
                    : existing.utmUrl,
                scheduledFor:
                  input.scheduledFor !== undefined
                    ? input.scheduledFor
                      ? new Date(input.scheduledFor)
                      : null
                    : existing.scheduledFor,
                timeZone:
                  input.timeZone !== undefined
                    ? resolvedTimeZone
                    : existing.timeZone,
                status: input.status,
                batchTag:
                  input.batchTag !== undefined
                    ? input.batchTag
                    : existing.batchTag,
                version: existing.version + 1,
                updatedBy: ctx.actor.id,
                updatedAt: now,
              })
              .where(
                and(
                  eq(studioDrafts.organizationId, ctx.organizationId),
                  eq(studioDrafts.id, existing.id),
                ),
              )
              .returning();
            const rawRecord = toStudioDraftRecord(updated!);
            const record =
              input.memoryRefs === undefined
                ? (
                    await redactUnauthorizedMemoryRefs(actions, ctx, [
                      rawRecord,
                    ])
                  )[0]!
                : rawRecord;
            await bus.publish(
              {
                id: randomUUID(),
                type: "studio.draft.changed",
                organizationId: ctx.organizationId,
                actor: ctx.actor,
                aggregateId: record.id,
                occurredAt: now.toISOString(),
                payload: {
                  id: record.id,
                  channel: record.channel,
                  status: record.status,
                  scheduledFor: record.scheduledFor,
                  version: record.version,
                },
              },
              { tx: ctx.tx },
            );
            return record;
          }

          const memorySnapshots = await resolveMemorySnapshots(
            actions,
            ctx,
            input.memoryRefs ?? [],
          );
          const id = randomUUID();
          const bodyJson = StudioDraftBodyJson.parse(input.bodyJson ?? {});
          const [row] = await ctx.tx
            .insert(studioDrafts)
            .values({
              organizationId: ctx.organizationId,
              id,
              campaignId: input.campaignId ?? null,
              channel: input.channel,
              format: input.format,
              title: input.title,
              bodyText: input.bodyText,
              bodyJson,
              memoryRefsJson: memorySnapshots,
              utmLinkId: utmLink?.id ?? null,
              utmUrl: utmLink?.builtUrl ?? null,
              scheduledFor: input.scheduledFor
                ? new Date(input.scheduledFor)
                : null,
              timeZone: resolvedTimeZone,
              status: input.status,
              externalKey: input.externalKey,
              batchTag: input.batchTag ?? null,
              exportedAt: null,
              version: 1,
              createdBy: ctx.actor.id,
              updatedBy: ctx.actor.id,
              createdAt: now,
              updatedAt: now,
            })
            .returning();
          const record = toStudioDraftRecord(row!);
          await bus.publish(
            {
              id: randomUUID(),
              type: "studio.draft.changed",
              organizationId: ctx.organizationId,
              actor: ctx.actor,
              aggregateId: record.id,
              occurredAt: now.toISOString(),
              payload: {
                id: record.id,
                channel: record.channel,
                status: record.status,
                scheduledFor: record.scheduledFor,
                version: record.version,
              },
            },
            { tx: ctx.tx },
          );
          return record;
        },
      });

      actions.register("studio", {
        name: "studio.draft.update",
        description: "Update a content draft with optimistic concurrency (expectedVersion), refreshing Memory snapshots and UTM links when supplied.",
        permission: "studio:write",
        mutation: true,
        riskTier: "internal_write",
        agentInvocable: true,
        personalAiCallable: true,
        input: UpdateStudioDraft,
        output: StudioDraftRecord,
        touches: (_input, output) => [
          { module: "studio", type: "draft", id: output.id },
        ],
        authorize: requireStudioWriter,
        validate: (input) => {
          if (
            input.timeZone !== undefined &&
            !isValidIanaTimeZone(input.timeZone)
          ) {
            throw new ActionError(
              "INVALID_INPUT",
              `Invalid IANA time zone: ${input.timeZone}`,
            );
          }
        },
        handler: async (input, ctx) => {
          const [current] = await ctx.tx
            .select()
            .from(studioDrafts)
            .where(
              and(
                eq(studioDrafts.organizationId, ctx.organizationId),
                eq(studioDrafts.id, input.id),
              ),
            )
            .for("update");
          if (!current) {
            throw new ActionError("NOT_FOUND", "Studio draft not found");
          }
          if (current.version !== input.expectedVersion) {
            throw new ActionError(
              "CONFLICT",
              "Studio draft changed; reload before saving",
            );
          }

          const nextStatus = input.status ?? current.status;
          const nextScheduledFor =
            input.scheduledFor !== undefined
              ? input.scheduledFor
                ? new Date(input.scheduledFor)
                : null
              : current.scheduledFor;
          const nextTimeZone = input.timeZone ?? current.timeZone;
          if (!isValidIanaTimeZone(nextTimeZone)) {
            throw new ActionError(
              "INVALID_INPUT",
              `Invalid IANA time zone: ${nextTimeZone}`,
            );
          }
          if (nextStatus === "scheduled" && !nextScheduledFor) {
            throw new ActionError(
              "INVALID_INPUT",
              "scheduledFor is required when status is scheduled",
            );
          }

          const nextCampaignId =
            input.campaignId !== undefined
              ? input.campaignId
              : current.campaignId;
          await assertCampaignOwned(ctx, nextCampaignId);

          let nextUtmLinkId = current.utmLinkId;
          let nextUtmUrl = current.utmUrl;
          if (input.utmLinkId !== undefined) {
            if (input.utmLinkId === null) {
              nextUtmLinkId = null;
              nextUtmUrl = null;
            } else {
              const link = await loadUtmLinkOwned(ctx, input.utmLinkId);
              nextUtmLinkId = link.id;
              nextUtmUrl = link.builtUrl;
            }
          }

          const nextMemoryRefs =
            input.memoryRefs !== undefined
              ? await resolveMemorySnapshots(actions, ctx, input.memoryRefs)
              : current.memoryRefsJson;

          const now = new Date();
          const [updated] = await ctx.tx
            .update(studioDrafts)
            .set({
              campaignId: nextCampaignId,
              channel: input.channel ?? current.channel,
              format: input.format ?? current.format,
              title: input.title ?? current.title,
              bodyText: input.bodyText ?? current.bodyText,
              bodyJson:
                input.bodyJson !== undefined
                  ? StudioDraftBodyJson.parse(input.bodyJson)
                  : current.bodyJson,
              memoryRefsJson: nextMemoryRefs,
              utmLinkId: nextUtmLinkId,
              utmUrl: nextUtmUrl,
              scheduledFor: nextScheduledFor,
              timeZone: nextTimeZone,
              status: nextStatus,
              externalKey:
                input.externalKey !== undefined
                  ? input.externalKey
                  : current.externalKey,
              batchTag:
                input.batchTag !== undefined
                  ? input.batchTag
                  : current.batchTag,
              version: current.version + 1,
              updatedBy: ctx.actor.id,
              updatedAt: now,
            })
            .where(
              and(
                eq(studioDrafts.organizationId, ctx.organizationId),
                eq(studioDrafts.id, current.id),
                eq(studioDrafts.version, input.expectedVersion),
              ),
            )
            .returning();
          if (!updated) {
            throw new ActionError(
              "CONFLICT",
              "Studio draft changed; reload before saving",
            );
          }

          const rawRecord = toStudioDraftRecord(updated);
          const record =
            input.memoryRefs === undefined
              ? (
                  await redactUnauthorizedMemoryRefs(actions, ctx, [rawRecord])
                )[0]!
              : rawRecord;
          await bus.publish(
            {
              id: randomUUID(),
              type: "studio.draft.changed",
              organizationId: ctx.organizationId,
              actor: ctx.actor,
              aggregateId: record.id,
              occurredAt: now.toISOString(),
              payload: {
                id: record.id,
                channel: record.channel,
                status: record.status,
                scheduledFor: record.scheduledFor,
                version: record.version,
              },
            },
            { tx: ctx.tx },
          );
          return record;
        },
      });

      actions.register("studio", {
        name: "studio.draft.get",
        description: "Get a content draft by ID.",
        permission: "studio:read",
        mutation: false,
        riskTier: "read",
        input: GetStudioDraft,
        output: StudioDraftRecord,
        authorize: requireStudioReader,
        handler: async (input, ctx) => {
          const [row] = await ctx.tx
            .select()
            .from(studioDrafts)
            .where(
              and(
                eq(studioDrafts.organizationId, ctx.organizationId),
                eq(studioDrafts.id, input.id),
              ),
            )
            .limit(1);
          if (!row) {
            throw new ActionError("NOT_FOUND", "Studio draft not found");
          }
          const [redacted] = await redactUnauthorizedMemoryRefs(actions, ctx, [
            toStudioDraftRecord(row),
          ]);
          return redacted!;
        },
      });

      actions.register("studio", {
        name: "studio.draft.list",
        description: "List content drafts in ID order with optional campaign, channel, and status filters.",
        permission: "studio:read",
        mutation: false,
        riskTier: "read",
        input: ListStudioDrafts,
        output: ListStudioDraftsResult,
        authorize: requireStudioReader,
        handler: async (input, ctx) => {
          const rows = await ctx.tx
            .select()
            .from(studioDrafts)
            .where(
              and(
                eq(studioDrafts.organizationId, ctx.organizationId),
                input.campaignId
                  ? eq(studioDrafts.campaignId, input.campaignId)
                  : undefined,
                input.channel
                  ? eq(studioDrafts.channel, input.channel)
                  : undefined,
                input.status
                  ? eq(studioDrafts.status, input.status)
                  : undefined,
                input.batchTag
                  ? eq(studioDrafts.batchTag, input.batchTag)
                  : undefined,
                input.after ? gt(studioDrafts.id, input.after) : undefined,
              ),
            )
            .orderBy(asc(studioDrafts.id))
            .limit(input.limit + 1);
          const page = rows.slice(0, input.limit);
          const redactedRows = await redactUnauthorizedMemoryRefs(
            actions,
            ctx,
            page.map(toStudioDraftRecord),
          );
          return {
            rows: redactedRows,
            nextAfter: rows.length > input.limit ? page.at(-1)!.id : null,
          };
        },
      });

      actions.register("studio", {
        name: "studio.calendar.list",
        description: "List scheduled drafts in an editorial calendar range and optionally unscheduled backlog drafts.",
        permission: "studio:read",
        mutation: false,
        riskTier: "read",
        input: ListStudioCalendar,
        output: ListStudioCalendarResult,
        authorize: requireStudioReader,
        validate: (input) => {
          const startMs = Date.parse(input.startAt);
          const endMs = Date.parse(input.endAt);
          if (!(startMs < endMs)) {
            throw new ActionError("INVALID_INPUT", "startAt must precede endAt");
          }
          if (endMs - startMs > MAX_CALENDAR_RANGE_MS) {
            throw new ActionError(
              "INVALID_INPUT",
              "Calendar range cannot exceed 93 days",
            );
          }
        },
        handler: async (input, ctx) => {
          const startDate = new Date(input.startAt);
          const endDate = new Date(input.endAt);

          const scheduledRows = await ctx.tx
            .select()
            .from(studioDrafts)
            .where(
              and(
                eq(studioDrafts.organizationId, ctx.organizationId),
                gte(studioDrafts.scheduledFor, startDate),
                lt(studioDrafts.scheduledFor, endDate),
                input.channel
                  ? eq(studioDrafts.channel, input.channel)
                  : undefined,
                input.campaignId
                  ? eq(studioDrafts.campaignId, input.campaignId)
                  : undefined,
                input.status !== undefined
                  ? eq(studioDrafts.status, input.status)
                  : ne(studioDrafts.status, "archived"),
              ),
            )
            .orderBy(asc(studioDrafts.scheduledFor), asc(studioDrafts.id))
            .limit(500);

          const unscheduledRows = input.includeUnscheduled
            ? await ctx.tx
                .select()
                .from(studioDrafts)
                .where(
                  and(
                    eq(studioDrafts.organizationId, ctx.organizationId),
                    isNull(studioDrafts.scheduledFor),
                    input.channel
                      ? eq(studioDrafts.channel, input.channel)
                      : undefined,
                    input.campaignId
                      ? eq(studioDrafts.campaignId, input.campaignId)
                      : undefined,
                    input.status !== undefined
                      ? eq(studioDrafts.status, input.status)
                      : inArray(studioDrafts.status, [
                          "idea",
                          "draft",
                          "ready_for_export",
                        ]),
                  ),
                )
                .orderBy(desc(studioDrafts.updatedAt), asc(studioDrafts.id))
                .limit(50)
            : [];

          const combined = await redactUnauthorizedMemoryRefs(actions, ctx, [
            ...scheduledRows.map(toStudioDraftRecord),
            ...unscheduledRows.map(toStudioDraftRecord),
          ]);
          return {
            scheduled: combined.slice(0, scheduledRows.length),
            unscheduled: combined.slice(scheduledRows.length),
          };
        },
      });

      actions.register("studio", {
        name: "studio.draft.export",
        description: "Read-only deterministic export of a draft into markdown, json, or channel text without mutating state.",
        permission: "studio:read",
        mutation: false,
        riskTier: "read",
        input: ExportStudioDraft,
        output: ExportStudioDraftResult,
        authorize: requireStudioReader,
        handler: async (input, ctx) => {
          const [row] = await ctx.tx
            .select()
            .from(studioDrafts)
            .where(
              and(
                eq(studioDrafts.organizationId, ctx.organizationId),
                eq(studioDrafts.id, input.id),
              ),
            )
            .limit(1);
          if (!row) {
            throw new ActionError("NOT_FOUND", "Studio draft not found");
          }
          const [redacted] = await redactUnauthorizedMemoryRefs(actions, ctx, [
            toStudioDraftRecord(row),
          ]);
          return exportDraft(redacted!, input.format);
        },
      });

      actions.register("studio", {
        name: "studio.draft.markExported",
        description: "Transition a non-archived draft to exported status with optimistic concurrency.",
        permission: "studio:write",
        mutation: true,
        riskTier: "internal_write",
        agentInvocable: true,
        personalAiCallable: true,
        input: MarkStudioDraftExported,
        output: StudioDraftRecord,
        touches: (_input, output) => [
          { module: "studio", type: "draft", id: output.id },
        ],
        authorize: requireStudioWriter,
        handler: async (input, ctx) => {
          const [current] = await ctx.tx
            .select()
            .from(studioDrafts)
            .where(
              and(
                eq(studioDrafts.organizationId, ctx.organizationId),
                eq(studioDrafts.id, input.id),
              ),
            )
            .for("update");
          if (!current) {
            throw new ActionError("NOT_FOUND", "Studio draft not found");
          }
          if (current.version !== input.expectedVersion) {
            throw new ActionError(
              "CONFLICT",
              "Studio draft changed; reload before marking exported",
            );
          }
          if (current.status === "archived") {
            throw new ActionError(
              "CONFLICT",
              "Archived drafts cannot be marked exported",
            );
          }

          const now = new Date();
          const [updated] = await ctx.tx
            .update(studioDrafts)
            .set({
              status: "exported",
              exportedAt: now,
              version: current.version + 1,
              updatedBy: ctx.actor.id,
              updatedAt: now,
            })
            .where(
              and(
                eq(studioDrafts.organizationId, ctx.organizationId),
                eq(studioDrafts.id, current.id),
                eq(studioDrafts.version, input.expectedVersion),
              ),
            )
            .returning();
          if (!updated) {
            throw new ActionError(
              "CONFLICT",
              "Studio draft changed; reload before marking exported",
            );
          }

          const [record] = await redactUnauthorizedMemoryRefs(actions, ctx, [
            toStudioDraftRecord(updated),
          ]);
          await bus.publish(
            {
              id: randomUUID(),
              type: "studio.draft.exported",
              organizationId: ctx.organizationId,
              actor: ctx.actor,
              aggregateId: record!.id,
              occurredAt: now.toISOString(),
              payload: {
                id: record!.id,
                channel: record!.channel,
                version: record!.version,
              },
            },
            { tx: ctx.tx },
          );
          return record!;
        },
      });

      // -----------------------------------------------------------------------
      // Learning Proposals & Deliberate Human Promotion into Business Memory
      // -----------------------------------------------------------------------

      actions.register("studio", {
        name: "studio.learning.propose",
        description: "Propose a content learning for human review before promoting into Business Memory.",
        permission: "studio:write",
        mutation: true,
        riskTier: "internal_write",
        agentInvocable: true,
        personalAiCallable: true,
        input: ProposeStudioLearning,
        output: StudioLearningPromotionRecord,
        touches: (_input, output) => [
          { module: "studio", type: "learning", id: output.id },
        ],
        authorize: requireStudioWriter,
        validate: (input) => {
          if (input.scopeKind === "workspace" && input.scopeId) {
            throw new ActionError(
              "INVALID_INPUT",
              "scopeId must be omitted or null when scopeKind is workspace",
            );
          }
        },
        handler: async (input, ctx) => {
          await assertDraftOwned(ctx, input.draftId);
          await assertCampaignOwned(ctx, input.campaignId);

          const id = randomUUID();
          const now = new Date();
          const tags = normalizeTags(input.tags);
          const [row] = await ctx.tx
            .insert(studioLearningPromotions)
            .values({
              organizationId: ctx.organizationId,
              id,
              draftId: input.draftId ?? null,
              campaignId: input.campaignId ?? null,
              kind: input.kind,
              title: input.title,
              body: input.body,
              scopeKind: input.scopeKind,
              scopeId: input.scopeKind === "workspace" ? null : (input.scopeId ?? null),
              scopeLabel: input.scopeLabel ?? null,
              tags,
              changeNote: input.changeNote ?? null,
              status: "proposed",
              memoryEntryId: null,
              receiptKey: null,
              proposedByKind: ctx.actor.kind,
              proposedById: ctx.actor.id,
              promotedBy: null,
              promotedAt: null,
              rejectedBy: null,
              rejectedAt: null,
              rejectionNote: null,
              version: 1,
              createdAt: now,
              updatedAt: now,
            })
            .returning();

          const record = toStudioLearningPromotionRecord(row!);
          await bus.publish(
            {
              id: randomUUID(),
              type: "studio.learning.proposed",
              organizationId: ctx.organizationId,
              actor: ctx.actor,
              aggregateId: record.id,
              occurredAt: now.toISOString(),
              payload: {
                id: record.id,
                draftId: record.draftId,
                kind: record.kind,
                proposedByKind: record.proposedByKind,
                version: record.version,
              },
            },
            { tx: ctx.tx },
          );
          return record;
        },
      });

      actions.register("studio", {
        name: "studio.learning.get",
        description: "Get a Studio learning proposal or promotion record by ID.",
        permission: "studio:read",
        mutation: false,
        riskTier: "read",
        input: GetStudioLearning,
        output: StudioLearningPromotionRecord,
        authorize: requireStudioReader,
        handler: async (input, ctx) => {
          const [row] = await ctx.tx
            .select()
            .from(studioLearningPromotions)
            .where(
              and(
                eq(studioLearningPromotions.organizationId, ctx.organizationId),
                eq(studioLearningPromotions.id, input.id),
              ),
            )
            .limit(1);
          if (!row) {
            throw new ActionError("NOT_FOUND", "Learning proposal not found");
          }
          return toStudioLearningPromotionRecord(row);
        },
      });

      actions.register("studio", {
        name: "studio.learning.list",
        description: "List Studio learning proposals in ID order with optional status, draft, and campaign filters.",
        permission: "studio:read",
        mutation: false,
        riskTier: "read",
        input: ListStudioLearnings,
        output: ListStudioLearningsResult,
        authorize: requireStudioReader,
        handler: async (input, ctx) => {
          const rows = await ctx.tx
            .select()
            .from(studioLearningPromotions)
            .where(
              and(
                eq(studioLearningPromotions.organizationId, ctx.organizationId),
                input.status
                  ? eq(studioLearningPromotions.status, input.status)
                  : undefined,
                input.draftId
                  ? eq(studioLearningPromotions.draftId, input.draftId)
                  : undefined,
                input.campaignId
                  ? eq(studioLearningPromotions.campaignId, input.campaignId)
                  : undefined,
                input.after
                  ? gt(studioLearningPromotions.id, input.after)
                  : undefined,
              ),
            )
            .orderBy(asc(studioLearningPromotions.id))
            .limit(input.limit + 1);
          const page = rows.slice(0, input.limit);
          return {
            rows: page.map(toStudioLearningPromotionRecord),
            nextAfter: rows.length > input.limit ? page.at(-1)!.id : null,
          };
        },
      });

      actions.register("studio", {
        name: "studio.learning.reject",
        description: "Human-only rejection of a proposed learning without writing to Business Memory.",
        permission: "studio:promote",
        mutation: true,
        riskTier: "internal_write",
        agentInvocable: false,
        personalAiCallable: false,
        input: RejectStudioLearning,
        output: StudioLearningPromotionRecord,
        touches: (_input, output) => [
          { module: "studio", type: "learning", id: output.id },
        ],
        authorize: async (_input, ctx) => {
          if (
            ctx.actor.kind !== "user" ||
            ctx.actor.personalAi ||
            ctx.actor.automation
          ) {
            throw new ActionError(
              "FORBIDDEN",
              "Only a live workspace member may reject learning proposals",
            );
          }
          const role = await requireWorkspaceMember(ctx);
          if (role === "viewer") {
            throw new ActionError(
              "FORBIDDEN",
              "An owner or editor is required",
            );
          }
        },
        handler: async (input, ctx) => {
          const [current] = await ctx.tx
            .select()
            .from(studioLearningPromotions)
            .where(
              and(
                eq(studioLearningPromotions.organizationId, ctx.organizationId),
                eq(studioLearningPromotions.id, input.id),
              ),
            )
            .for("update");
          if (!current) {
            throw new ActionError("NOT_FOUND", "Learning proposal not found");
          }
          if (current.version !== input.expectedVersion) {
            throw new ActionError(
              "CONFLICT",
              "Learning proposal changed; reload before rejecting",
            );
          }
          if (current.status !== "proposed") {
            throw new ActionError(
              "CONFLICT",
              `Learning proposal is already ${current.status}`,
            );
          }

          const now = new Date();
          const [updated] = await ctx.tx
            .update(studioLearningPromotions)
            .set({
              status: "rejected",
              rejectedBy: ctx.actor.id,
              rejectedAt: now,
              rejectionNote: input.note?.trim() || null,
              version: current.version + 1,
              updatedAt: now,
            })
            .where(
              and(
                eq(studioLearningPromotions.organizationId, ctx.organizationId),
                eq(studioLearningPromotions.id, current.id),
                eq(studioLearningPromotions.version, input.expectedVersion),
              ),
            )
            .returning();
          if (!updated) {
            throw new ActionError(
              "CONFLICT",
              "Learning proposal changed; reload before rejecting",
            );
          }

          const record = toStudioLearningPromotionRecord(updated);
          await bus.publish(
            {
              id: randomUUID(),
              type: "studio.learning.rejected",
              organizationId: ctx.organizationId,
              actor: ctx.actor,
              aggregateId: record.id,
              occurredAt: now.toISOString(),
              payload: {
                id: record.id,
                draftId: record.draftId,
                version: record.version,
              },
            },
            { tx: ctx.tx },
          );
          return record;
        },
      });

      actions.register("studio", {
        name: "studio.learning.promote",
        description:
          "Deliberate human-gated promotion of a Studio learning into Business Memory (always requires human execution or workspace approval).",
        permission: "studio:promote",
        mutation: true,
        riskTier: "external_effect",
        agentInvocable: true,
        personalAiCallable: false,
        alwaysRequireAgentApproval: true,
        input: PromoteStudioLearning,
        output: StudioLearningPromotionRecord,
        touches: (_input, output) => [
          { module: "studio", type: "learning", id: output.id },
          ...(output.memoryEntryId
            ? [{ module: "memory", type: "entry", id: output.memoryEntryId }]
            : []),
          ...(output.draftId
            ? [{ module: "studio", type: "draft", id: output.draftId }]
            : []),
        ],
        validate: (input) => {
          const byId =
            input.promotionId !== undefined &&
            input.expectedVersion !== undefined;
          const direct =
            input.promotionId === undefined &&
            input.expectedVersion === undefined &&
            input.title !== undefined &&
            input.body !== undefined;
          if (!byId && !direct) {
            throw new ActionError(
              "INVALID_INPUT",
              "Provide either (promotionId and expectedVersion) or direct (title and body)",
            );
          }
          if ((input.scopeKind ?? "workspace") === "workspace" && input.scopeId) {
            throw new ActionError(
              "INVALID_INPUT",
              "scopeId must be omitted or null when scopeKind is workspace",
            );
          }
        },
        authorize: async (_input, ctx) => {
          if (!ctx.permissions.includes("memory:write")) {
            throw new ActionError(
              "FORBIDDEN",
              "Missing permission: memory:write",
            );
          }
          if (ctx.actor.kind === "service") {
            throw new ActionError(
              "FORBIDDEN",
              "Service principals cannot promote learnings into memory",
            );
          }
          if (ctx.actor.kind === "user") {
            if (ctx.actor.personalAi || ctx.actor.automation) {
              throw new ActionError(
                "FORBIDDEN",
                "Personal AI and automation actors cannot promote learnings without human approval",
              );
            }
            const role = await requireWorkspaceMember(ctx);
            if (role === "viewer") {
              throw new ActionError(
                "FORBIDDEN",
                "An owner or editor is required",
              );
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
          throw new ActionError("FORBIDDEN", "Unsupported actor kind");
        },
        approvalSummary: async (input, ctx): Promise<ApprovalSummary | null> => {
          if (input.promotionId) {
            const [row] = await ctx.tx
              .select()
              .from(studioLearningPromotions)
              .where(
                and(
                  eq(studioLearningPromotions.organizationId, ctx.organizationId),
                  eq(studioLearningPromotions.id, input.promotionId),
                ),
              )
              .limit(1);

            if (!row) {
              const bodyText = input.body ?? "";
              return {
                record: {
                  module: "studio",
                  type: "learning",
                  id: input.promotionId,
                },
                fields: [
                  { label: "Promotion ID", value: input.promotionId },
                  ...(input.title
                    ? [{ label: "Title", value: input.title.slice(0, 500) }]
                    : []),
                ],
                excerpt: bodyText ? bodyText.slice(0, 2000) : null,
                excerptCut: bodyText.length > 2000,
                warning:
                  "Approving will fail: learning proposal was not found.",
              };
            }

            const effectiveKind = input.kind ?? row.kind;
            const effectiveTitle = input.title ?? row.title;
            const effectiveBody = input.body ?? row.body;
            const effectiveScopeKind = input.scopeKind ?? row.scopeKind;
            const effectiveScopeId =
              input.scopeId !== undefined ? input.scopeId : row.scopeId;
            const effectiveScopeLabel =
              input.scopeLabel !== undefined
                ? input.scopeLabel
                : row.scopeLabel;
            const effectiveTags = normalizeTags(input.tags ?? row.tags ?? []);
            const effectiveDraftId =
              input.draftId !== undefined ? input.draftId : row.draftId;

            let warning: string | null = null;
            if (row.status !== "proposed") {
              warning = `Approving will fail: learning proposal is already ${row.status}.`;
            } else if (row.version !== input.expectedVersion) {
              warning =
                "Approving will fail: learning proposal changed since this request was made.";
            }

            const scopeValue =
              effectiveScopeLabel ??
              (effectiveScopeId
                ? `${effectiveScopeKind}:${effectiveScopeId}`
                : effectiveScopeKind);

            return {
              record: { module: "studio", type: "learning", id: row.id },
              fields: [
                { label: "Kind", value: effectiveKind },
                { label: "Title", value: effectiveTitle.slice(0, 500) },
                { label: "Scope", value: scopeValue.slice(0, 500) },
                {
                  label: "Tags",
                  value: (
                    effectiveTags.length > 0
                      ? effectiveTags.join(", ")
                      : "(none)"
                  ).slice(0, 500),
                },
                {
                  label: "Proposed by",
                  value: `${row.proposedByKind} (${row.proposedById})`.slice(
                    0,
                    500,
                  ),
                },
                ...(effectiveDraftId
                  ? [{ label: "Source draft", value: effectiveDraftId }]
                  : []),
              ],
              excerpt: effectiveBody.slice(0, 2000),
              excerptCut: effectiveBody.length > 2000,
              warning,
            };
          }

          const kind = input.kind ?? "learning";
          const title = input.title ?? "";
          const body = input.body ?? "";
          const scopeKind = input.scopeKind ?? "workspace";
          const scopeValue =
            input.scopeLabel ??
            (input.scopeId ? `${scopeKind}:${input.scopeId}` : scopeKind);
          const tags = normalizeTags(input.tags ?? []);

          return {
            record: input.draftId
              ? { module: "studio", type: "draft", id: input.draftId }
              : null,
            fields: [
              { label: "Kind", value: kind },
              { label: "Title", value: title.slice(0, 500) },
              { label: "Scope", value: scopeValue.slice(0, 500) },
              {
                label: "Tags",
                value: (
                  tags.length > 0 ? tags.join(", ") : "(none)"
                ).slice(0, 500),
              },
              ...(input.draftId
                ? [{ label: "Source draft", value: input.draftId }]
                : []),
            ],
            excerpt: body.slice(0, 2000),
            excerptCut: body.length > 2000,
            warning: null,
          };
        },
        handler: async (input, ctx) => {
          const isHumanUser =
            ctx.actor.kind === "user" &&
            !ctx.actor.personalAi &&
            !ctx.actor.automation;
          if (!isHumanUser && !ctx.approvedBy) {
            throw new ActionError(
              "FORBIDDEN",
              "Learning promotion requires a human user or an approved workspace approval",
            );
          }
          if (!ctx.permissions.includes("memory:write")) {
            throw new ActionError(
              "FORBIDDEN",
              "Missing permission: memory:write",
            );
          }

          let existing: typeof studioLearningPromotions.$inferSelect | null =
            null;
          if (input.promotionId) {
            const [row] = await ctx.tx
              .select()
              .from(studioLearningPromotions)
              .where(
                and(
                  eq(
                    studioLearningPromotions.organizationId,
                    ctx.organizationId,
                  ),
                  eq(studioLearningPromotions.id, input.promotionId),
                ),
              )
              .for("update");
            if (!row) {
              throw new ActionError(
                "NOT_FOUND",
                "Learning proposal not found",
              );
            }
            if (row.version !== input.expectedVersion) {
              throw new ActionError(
                "CONFLICT",
                "Learning proposal changed; reload before promoting",
              );
            }
            if (row.status !== "proposed") {
              throw new ActionError(
                "CONFLICT",
                `Learning proposal is already ${row.status}`,
              );
            }
            existing = row;
          }

          const draftId =
            input.draftId !== undefined
              ? input.draftId
              : (existing?.draftId ?? null);
          const campaignId =
            input.campaignId !== undefined
              ? input.campaignId
              : (existing?.campaignId ?? null);
          await assertDraftOwned(ctx, draftId);
          await assertCampaignOwned(ctx, campaignId);

          const kind = input.kind ?? existing?.kind ?? "learning";
          const title = input.title ?? existing!.title;
          const body = input.body ?? existing!.body;
          const scopeKind = input.scopeKind ?? existing?.scopeKind ?? "workspace";
          const scopeId =
            input.scopeId !== undefined
              ? input.scopeId
              : scopeKind === "workspace"
                ? null
                : (existing?.scopeId ?? null);
          if (scopeKind === "workspace" && scopeId) {
            throw new ActionError(
              "INVALID_INPUT",
              "scopeId must be omitted or null when scopeKind is workspace",
            );
          }
          const scopeLabel =
            input.scopeLabel !== undefined
              ? input.scopeLabel
              : (existing?.scopeLabel ?? null);
          const tags = normalizeTags(input.tags ?? existing?.tags ?? []);
          const changeNote =
            input.changeNote !== undefined
              ? input.changeNote
              : (existing?.changeNote ?? null);

          const promotionId = existing ? existing.id : randomUUID();
          const sourceKind =
            existing?.proposedByKind === "agent" || ctx.actor.kind === "agent"
              ? ("agent" as const)
              : ("manual" as const);
          const sourceRef = draftId
            ? `studio:draft:${draftId}`
            : `studio:promotion:${promotionId}`;

          const entry = MemoryEntry.parse(
            await actions.invoke(
              "memory.entry.create",
              {
                kind,
                title,
                body,
                scopeKind,
                scopeId,
                scopeLabel,
                tags,
                sourceKind,
                sourceRef,
                ...(changeNote ? { changeNote } : {}),
              },
              ctx,
            ),
          );

          const now = new Date();
          const promotedBy = ctx.approvedBy ?? ctx.actor.id;
          let savedRow: typeof studioLearningPromotions.$inferSelect;

          if (existing) {
            const [updated] = await ctx.tx
              .update(studioLearningPromotions)
              .set({
                draftId,
                campaignId,
                kind,
                title,
                body,
                scopeKind,
                scopeId,
                scopeLabel,
                tags,
                changeNote,
                status: "promoted",
                memoryEntryId: entry.id,
                receiptKey: ctx.receiptKey ?? null,
                promotedBy,
                promotedAt: now,
                version: existing.version + 1,
                updatedAt: now,
              })
              .where(
                and(
                  eq(
                    studioLearningPromotions.organizationId,
                    ctx.organizationId,
                  ),
                  eq(studioLearningPromotions.id, existing.id),
                  eq(studioLearningPromotions.version, existing.version),
                ),
              )
              .returning();
            if (!updated) {
              throw new ActionError(
                "CONFLICT",
                "Learning proposal changed; reload before promoting",
              );
            }
            savedRow = updated;
          } else {
            const [inserted] = await ctx.tx
              .insert(studioLearningPromotions)
              .values({
                organizationId: ctx.organizationId,
                id: promotionId,
                draftId,
                campaignId,
                kind,
                title,
                body,
                scopeKind,
                scopeId,
                scopeLabel,
                tags,
                changeNote,
                status: "promoted",
                memoryEntryId: entry.id,
                receiptKey: ctx.receiptKey ?? null,
                proposedByKind: ctx.actor.kind,
                proposedById: ctx.actor.id,
                promotedBy,
                promotedAt: now,
                rejectedBy: null,
                rejectedAt: null,
                rejectionNote: null,
                version: 1,
                createdAt: now,
                updatedAt: now,
              })
              .returning();
            savedRow = inserted!;
          }

          const record = toStudioLearningPromotionRecord(savedRow);
          await bus.publish(
            {
              id: randomUUID(),
              type: "studio.learning.promoted",
              organizationId: ctx.organizationId,
              actor: ctx.actor,
              aggregateId: record.id,
              occurredAt: now.toISOString(),
              payload: {
                id: record.id,
                draftId: record.draftId,
                memoryEntryId: entry.id,
                kind: record.kind,
                version: record.version,
              },
            },
            { tx: ctx.tx },
          );
          return record;
        },
      });

      // -----------------------------------------------------------------------
      // Phase 1 Media Assets, Phase 2A Publishing Engine & Worker Loop
      // -----------------------------------------------------------------------

      registerStudioAssetActions({
        actions,
        bus,
        ports,
        maxWorkspaceStorageBytes: options.maxWorkspaceStorageBytes,
      });

      registerStudioPublishingActions({
        actions,
        bus,
        ports,
        encryptionKey: options.encryptionKey,
      });

      workers?.register(
        "studio",
        createStudioPublishWorkerLoop({
          bus,
          encryptionKey: options.encryptionKey,
        }),
      );
    },
  };
}

export const serverPlugin = createStudioServerPlugin();
