import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { and, desc, eq, lt, or } from "drizzle-orm";
import { z } from "zod";
import {
  AddBroadcastSuppression,
  BroadcastAudiencePreviewView,
  BroadcastCampaignPage,
  BroadcastCampaignView,
  BroadcastDeliveryPage,
  BroadcastDeliveryView,
  BroadcastSuppressionPage,
  BroadcastSuppressionView,
  CancelBroadcastCampaign,
  EmailAddress,
  GetBroadcastCampaign,
  ListBroadcastCampaigns,
  ListBroadcastDeliveries,
  ListBroadcastSuppressions,
  PauseBroadcastCampaign,
  PreviewBroadcastAudience,
  RemoveBroadcastSuppression,
  ScheduleBroadcastCampaign,
  SendBroadcastCampaign,
  UpdateBroadcastCampaign,
  CreateBroadcastCampaign,
  type ApprovalSummary,
} from "@owneverything/contracts";
import {
  ActionError,
  acquireEmailRecipientLock,
  hasEmailBulkPort,
  isSendBarrierActive,
  requireWorkspaceMember,
  workspaceRole,
  type ActionContext,
  type AgentPresentation,
  type ServerPlugin,
} from "@owneverything/core";
import {
  BROADCASTS_UNSUBSCRIBE_SERVICE,
  events,
  manifest,
} from "./index.ts";
import { migrateBroadcasts } from "./migrate.ts";
import {
  broadcastCampaigns,
  broadcastDeliveries,
  broadcastSuppressions,
} from "./schema.ts";
import {
  broadcastsConfiguration,
  computeCampaignDeliveryCounts,
  eventPublisher,
  isUnsubscribeSecretConfigured,
  loadCampaign,
  normalizeEmail,
  nowDate,
  presentCampaign,
  presentDelivery,
  presentSuppression,
  resolveCampaignAudience,
  snapshotCampaignDeliveriesInTx,
  upsertBroadcastSuppressionInTx,
  type BroadcastsServerPluginConfig,
  type CampaignRow,
} from "./store.ts";
import {
  normalizePublicUrl,
  verifyCampaignUnsubscribeToken,
} from "./unsubscribe.ts";
import {
  installBroadcastsWorkerActions,
  nextBroadcastsWakeAt,
  runBroadcastsDeliveryOnce,
} from "./workers.ts";

export {
  BROADCASTS_EMAIL_WORKER,
  BROADCASTS_UNSUBSCRIBE_SERVICE,
  events,
  manifest,
} from "./index.ts";
export type {
  BroadcastsRolePermissions,
  BroadcastsServerPluginConfig,
  CreateBroadcastsServerPluginOptions,
} from "./store.ts";
export { migrateBroadcasts } from "./migrate.ts";
export { runBroadcastsDeliveryOnce } from "./workers.ts";

const CURSOR_PATTERN =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)~([0-9a-f-]{36})$/;

const CONCISE_CAMPAIGN_FIELDS = [
  "id",
  "name",
  "subject",
  "status",
  "scheduledAt",
  "sentAt",
  "recipientCount",
  "sentCount",
  "failedCount",
  "suppressedCount",
  "version",
  "updatedAt",
] as const;

const AgentBroadcastCampaignRow = BroadcastCampaignView.partial().required({
  id: true,
  name: true,
  subject: true,
  status: true,
  recipientCount: true,
  sentCount: true,
  failedCount: true,
  suppressedCount: true,
  version: true,
  updatedAt: true,
});

const AgentBroadcastCampaignPage = z.strictObject({
  rows: z.array(AgentBroadcastCampaignRow),
  nextCursor: z.string().nullable(),
});

type BroadcastCampaignPageValue = z.infer<typeof BroadcastCampaignPage>;

/** Campaigns as an AI client reads them over MCP (ADR 0076). */
export const campaignsForAgents: AgentPresentation<
  z.infer<typeof ListBroadcastCampaigns>,
  BroadcastCampaignPageValue
> = {
  defaults: { limit: 25 },
  output: AgentBroadcastCampaignPage,
  present(page, { detail }) {
    if (detail === "detailed") return page;
    return {
      ...page,
      rows: page.rows.map((row) =>
        Object.fromEntries(
          CONCISE_CAMPAIGN_FIELDS.map((key) => [
            key,
            (row as Record<string, unknown>)[key],
          ] as const).filter(([, value]) => value !== null && value !== undefined),
        ),
      ),
    };
  },
};

const CONCISE_DELIVERY_FIELDS = [
  "id",
  "campaignId",
  "email",
  "status",
  "attempts",
  "errorCode",
  "sentAt",
  "updatedAt",
] as const;

const AgentBroadcastDeliveryRow = BroadcastDeliveryView.partial().required({
  id: true,
  campaignId: true,
  email: true,
  status: true,
  attempts: true,
  updatedAt: true,
});

const AgentBroadcastDeliveryPage = z.strictObject({
  rows: z.array(AgentBroadcastDeliveryRow),
  nextCursor: z.string().nullable(),
});

type BroadcastDeliveryPageValue = z.infer<typeof BroadcastDeliveryPage>;

/** Deliveries as an AI client reads them over MCP (ADR 0076). */
export const deliveriesForAgents: AgentPresentation<
  z.infer<typeof ListBroadcastDeliveries>,
  BroadcastDeliveryPageValue
> = {
  defaults: { limit: 25 },
  output: AgentBroadcastDeliveryPage,
  present(page, { detail }) {
    if (detail === "detailed") return page;
    return {
      ...page,
      rows: page.rows.map((row) =>
        Object.fromEntries(
          CONCISE_DELIVERY_FIELDS.map((key) => [
            key,
            (row as Record<string, unknown>)[key],
          ] as const).filter(([, value]) => value !== null && value !== undefined),
        ),
      ),
    };
  },
};

function parseCursor(cursor: string): { at: Date; id: string } {
  const match = CURSOR_PATTERN.exec(cursor);
  if (!match) {
    throw new ActionError("INVALID_INPUT", "Invalid pagination cursor");
  }
  const at = new Date(match[1]!);
  if (Number.isNaN(at.getTime())) {
    throw new ActionError("INVALID_INPUT", "Invalid pagination cursor");
  }
  return { at, id: match[2]! };
}

async function requireMemberReader(ctx: ActionContext) {
  if (ctx.actor.kind === "user") {
    await requireWorkspaceMember(ctx);
  }
}

async function requireMemberWriter(ctx: ActionContext) {
  if (ctx.actor.kind === "user") {
    const role = await requireWorkspaceMember(ctx);
    if (role === "viewer") {
      throw new ActionError("FORBIDDEN", "An owner or editor is required");
    }
  }
}

async function requireMemberManager(ctx: ActionContext) {
  if (ctx.actor.kind === "user") {
    const role = await requireWorkspaceMember(ctx);
    if (role !== "owner") {
      throw new ActionError(
        "FORBIDDEN",
        "An owner is required to manage suppressions",
      );
    }
  }
}

async function resolveSendActor(
  ctx: ActionContext,
  rolePermissions?: BroadcastsServerPluginConfig["rolePermissions"],
  options?: { allowUnapprovedAutomation?: boolean },
): Promise<{ kind: string; id: string }> {
  if (ctx.approvedBy) {
    const approverRole = await workspaceRole(
      ctx.tx,
      ctx.organizationId,
      ctx.approvedBy,
    );
    if (approverRole !== "owner" && approverRole !== "editor") {
      throw new ActionError("FORBIDDEN", "An owner or editor must approve");
    }
    if (
      rolePermissions &&
      (!rolePermissions[approverRole].includes("broadcasts:send") ||
        !rolePermissions[approverRole].includes("broadcasts:read"))
    ) {
      throw new ActionError(
        "FORBIDDEN",
        "Approver lacks broadcasts send permission",
      );
    }
    return { kind: "user", id: ctx.approvedBy };
  }
  if (ctx.actor.kind === "user") {
    const role = await requireWorkspaceMember(ctx);
    if (role === "viewer") {
      throw new ActionError("FORBIDDEN", "An owner or editor is required");
    }
    if (ctx.actor.automation && !options?.allowUnapprovedAutomation) {
      throw new ActionError(
        "FORBIDDEN",
        "Automation broadcast sends require human confirmation",
      );
    }
    return { kind: "user", id: ctx.actor.id };
  }
  if (ctx.actor.kind === "agent") {
    return { kind: "agent", id: ctx.actor.id };
  }
  throw new ActionError(
    "FORBIDDEN",
    "A member or an approved agent must manage campaign delivery",
  );
}

async function assertBroadcastSendPrerequisites(
  ctx: ActionContext,
  campaign: CampaignRow,
  config: BroadcastsServerPluginConfig,
): Promise<string> {
  if (!normalizePublicUrl(config.publicUrl)) {
    throw new ActionError(
      "CONFLICT",
      "Public URL must be configured before sending campaigns",
    );
  }
  const settings = await broadcastsConfiguration(ctx.tx, ctx.organizationId);
  const fromEmail = campaign.fromEmail ?? settings.defaultFromEmail;
  if (!fromEmail || !EmailAddress.safeParse(fromEmail).success) {
    throw new ActionError(
      "INVALID_INPUT",
      "Configure a sender email address on the campaign or Broadcasts settings before sending",
    );
  }
  if (!settings.hasEmailApiKey) {
    throw new ActionError(
      "INVALID_INPUT",
      "Configure emailApiKey in Broadcasts settings before sending",
    );
  }
  if (
    !(await isUnsubscribeSecretConfigured(
      ctx.tx,
      ctx.organizationId,
      config.unsubscribeSecretEnv,
    ))
  ) {
    throw new ActionError(
      "INVALID_INPUT",
      "Configure unsubscribeSigningSecret (or OWNEVERYTHING_UNSUBSCRIBE_SECRET) before sending",
    );
  }
  return fromEmail;
}

function buildCampaignApprovalSummary(
  campaign: CampaignRow,
  actionLabel: string,
  extraFields: Array<{ label: string; value: string }>,
  warning: string | null,
): ApprovalSummary {
  return {
    record: { module: "broadcasts", type: "campaign", id: campaign.id },
    fields: [
      { label: "Action", value: actionLabel },
      { label: "Campaign", value: campaign.name.slice(0, 500) },
      { label: "Subject", value: campaign.subject.slice(0, 500) },
      ...extraFields,
    ],
    excerpt: campaign.bodyMarkdown.slice(0, 1500),
    excerptCut: campaign.bodyMarkdown.length > 1500,
    warning: warning ? warning.slice(0, 300) : null,
  };
}

function buildBroadcastApprovalPreviewBody(campaign: CampaignRow): string {
  const rawMarkdown = campaign.bodyMarkdown.trim();
  const rawText = campaign.bodyText?.trim() ?? null;
  if (rawText !== null && rawText !== rawMarkdown) {
    return `HTML (rendered from Markdown):\n${rawMarkdown}\n\nPlain-text alternative:\n${rawText}`;
  }
  return campaign.bodyMarkdown;
}

export function createBroadcastsServerPlugin(
  config: BroadcastsServerPluginConfig = {},
): ServerPlugin {
  return {
    manifest,
    migrate: migrateBroadcasts,
    migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)),
    install(context) {
      const { actions, bus } = context;
      const publish = eventPublisher(bus);

      installBroadcastsWorkerActions(context, config, publish);

      context.workers?.register(manifest.name, {
        id: "delivery-dispatch",
        description:
          "Promote scheduled campaigns and dispatch queued broadcast deliveries outside DB transactions.",
        idleIntervalMs: 2000,
        busyIntervalMs: 250,
        requiresSendBarrierClear: true,
        wakeActions: [
          "workspace.email.barrier.clear",
          "workspace.suppression.reconcile",
        ],
        readiness({ ports }) {
          if (!config.rolePermissions) {
            return {
              ready: false,
              reason: "Broadcasts was composed without the installation role map",
            };
          }
          if (!hasEmailBulkPort(ports)) {
            return {
              ready: false,
              reason: "No bulk email adapter is composed",
            };
          }
          return { ready: true };
        },
        nextWakeAt({ db, organizationId, ports }) {
          if (!config.rolePermissions) return null;
          return nextBroadcastsWakeAt({ db, organizationId, ports });
        },
        runOnce: ({ runtime, db, ports, organizationId, signal }) =>
          runBroadcastsDeliveryOnce({ runtime, db, ports }, organizationId, {
            signal,
          }),
      });

      actions.register("broadcasts", {
        name: "broadcasts.campaign.list",
        description:
          "List broadcast campaigns newest first with optional status filter.",
        permission: "broadcasts:read",
        mutation: false,
        riskTier: "read",
        agent: campaignsForAgents,
        input: ListBroadcastCampaigns,
        output: BroadcastCampaignPage,
        authorize: async (_, ctx) => requireMemberReader(ctx),
        handler: async (input, ctx) => {
          const cursor = input.cursor ? parseCursor(input.cursor) : null;
          const rows = await ctx.tx
            .select()
            .from(broadcastCampaigns)
            .where(
              and(
                eq(broadcastCampaigns.organizationId, ctx.organizationId),
                input.status
                  ? eq(broadcastCampaigns.status, input.status)
                  : undefined,
                cursor
                  ? or(
                      lt(broadcastCampaigns.updatedAt, cursor.at),
                      and(
                        eq(broadcastCampaigns.updatedAt, cursor.at),
                        lt(broadcastCampaigns.id, cursor.id),
                      ),
                    )
                  : undefined,
              ),
            )
            .orderBy(
              desc(broadcastCampaigns.updatedAt),
              desc(broadcastCampaigns.id),
            )
            .limit(input.limit + 1);

          const hasMore = rows.length > input.limit;
          const pageRows = hasMore ? rows.slice(0, input.limit) : rows;
          const last = pageRows[pageRows.length - 1];
          return {
            rows: pageRows.map(presentCampaign),
            nextCursor:
              hasMore && last
                ? `${last.updatedAt.toISOString()}~${last.id}`
                : null,
          };
        },
      });

      actions.register("broadcasts", {
        name: "broadcasts.campaign.get",
        description: "Get a single broadcast campaign by ID.",
        permission: "broadcasts:read",
        mutation: false,
        riskTier: "read",
        input: GetBroadcastCampaign,
        output: BroadcastCampaignView,
        authorize: async (_, ctx) => requireMemberReader(ctx),
        handler: async (input, ctx) => {
          const row = await loadCampaign(ctx, input.id);
          return presentCampaign(row);
        },
      });

      actions.register("broadcasts", {
        name: "broadcasts.campaign.create",
        description: "Create a draft broadcast email campaign.",
        permission: "broadcasts:write",
        mutation: true,
        riskTier: "internal_write",
        agentInvocable: true,
        input: CreateBroadcastCampaign,
        output: BroadcastCampaignView,
        touches: (_, out) => [
          { module: "broadcasts", type: "campaign", id: out.id },
        ],
        authorize: async (_, ctx) => requireMemberWriter(ctx),
        handler: async (input, ctx) => {
          const settings = await broadcastsConfiguration(
            ctx.tx,
            ctx.organizationId,
          );
          const now = nowDate();
          const fromName =
            input.fromName !== undefined
              ? input.fromName
              : settings.defaultFromName;
          const fromEmail =
            input.fromEmail !== undefined
              ? input.fromEmail
                ? normalizeEmail(input.fromEmail)
                : null
              : null;
          const replyToEmail =
            input.replyToEmail !== undefined
              ? input.replyToEmail
                ? normalizeEmail(input.replyToEmail)
                : null
              : null;

          const [created] = await ctx.tx
            .insert(broadcastCampaigns)
            .values({
              organizationId: ctx.organizationId,
              id: randomUUID(),
              name: input.name,
              subject: input.subject,
              bodyMarkdown: input.bodyMarkdown,
              bodyText: input.bodyText ?? null,
              fromName: fromName ?? null,
              fromEmail,
              replyToEmail,
              audienceFilter: input.audienceFilter ?? {},
              status: "draft",
              version: 1,
              createdByActorKind: ctx.actor.kind,
              createdByActorId: ctx.actor.id,
              createdAt: now,
              updatedAt: now,
            })
            .returning();

          const view = presentCampaign(created!);
          await publish(
            "broadcasts.campaign.created",
            view.id,
            {
              campaignId: view.id,
              status: view.status,
              version: view.version,
            },
            ctx,
          );
          return view;
        },
      });

      actions.register("broadcasts", {
        name: "broadcasts.campaign.update",
        description:
          "Update a draft broadcast campaign with optional optimistic version check.",
        permission: "broadcasts:write",
        mutation: true,
        riskTier: "internal_write",
        agentInvocable: true,
        input: UpdateBroadcastCampaign,
        output: BroadcastCampaignView,
        touches: (_, out) => [
          { module: "broadcasts", type: "campaign", id: out.id },
        ],
        authorize: async (_, ctx) => requireMemberWriter(ctx),
        handler: async (input, ctx) => {
          const current = await loadCampaign(ctx, input.id, true);
          if (current.status !== "draft") {
            throw new ActionError(
              "CONFLICT",
              "Only draft campaigns can be edited",
            );
          }
          if (
            input.expectedVersion !== undefined &&
            current.version !== input.expectedVersion
          ) {
            throw new ActionError(
              "CONFLICT",
              "Campaign changed; reload before continuing",
            );
          }

          const now = nowDate();
          const [updated] = await ctx.tx
            .update(broadcastCampaigns)
            .set({
              ...(input.name !== undefined ? { name: input.name } : {}),
              ...(input.subject !== undefined
                ? { subject: input.subject }
                : {}),
              ...(input.bodyMarkdown !== undefined
                ? { bodyMarkdown: input.bodyMarkdown }
                : {}),
              ...(input.bodyText !== undefined
                ? { bodyText: input.bodyText }
                : {}),
              ...(input.fromName !== undefined
                ? { fromName: input.fromName }
                : {}),
              ...(input.fromEmail !== undefined
                ? {
                    fromEmail: input.fromEmail
                      ? normalizeEmail(input.fromEmail)
                      : null,
                  }
                : {}),
              ...(input.replyToEmail !== undefined
                ? {
                    replyToEmail: input.replyToEmail
                      ? normalizeEmail(input.replyToEmail)
                      : null,
                  }
                : {}),
              ...(input.audienceFilter !== undefined
                ? { audienceFilter: input.audienceFilter }
                : {}),
              version: current.version + 1,
              updatedAt: now,
            })
            .where(
              and(
                eq(broadcastCampaigns.organizationId, ctx.organizationId),
                eq(broadcastCampaigns.id, current.id),
                eq(broadcastCampaigns.version, current.version),
              ),
            )
            .returning();

          if (!updated) {
            throw new ActionError(
              "CONFLICT",
              "Campaign changed; reload before continuing",
            );
          }

          const view = presentCampaign(updated);
          await publish(
            "broadcasts.campaign.updated",
            view.id,
            {
              campaignId: view.id,
              status: view.status,
              version: view.version,
            },
            ctx,
          );
          return view;
        },
      });

      actions.register("broadcasts", {
        name: "broadcasts.campaign.previewAudience",
        description:
          "Count matching contacts, sendable recipients, suppressed addresses, and opt-outs for a campaign filter.",
        permission: "broadcasts:read",
        mutation: false,
        riskTier: "read",
        input: PreviewBroadcastAudience,
        output: BroadcastAudiencePreviewView,
        authorize: async (_, ctx) => requireMemberReader(ctx),
        handler: async (input, ctx) => {
          let filter = input.audienceFilter;
          if (input.campaignId) {
            const campaign = await loadCampaign(ctx, input.campaignId);
            filter = input.audienceFilter ?? campaign.audienceFilter ?? {};
          }
          const resolved = await resolveCampaignAudience(
            ctx.tx,
            ctx.organizationId,
            filter ?? {},
          );
          return resolved.preview;
        },
      });

      actions.register("broadcasts", {
        name: "broadcasts.campaign.schedule",
        description:
          "Schedule a draft or already-scheduled campaign for future delivery.",
        permission: "broadcasts:send",
        mutation: true,
        riskTier: "external_effect",
        externalSend: true,
        agentInvocable: true,
        alwaysRequireAgentApproval: true,
        input: ScheduleBroadcastCampaign,
        output: BroadcastCampaignView,
        touches: (_, out) => [
          { module: "broadcasts", type: "campaign", id: out.id },
        ],
        authorize: async (input, ctx) => {
          await resolveSendActor(ctx, config.rolePermissions, {
            allowUnapprovedAutomation: true,
          });
          if (!hasEmailBulkPort(context.ports)) {
            throw new ActionError(
              "CONFLICT",
              "No bulk email adapter is composed",
            );
          }
          const campaign = await loadCampaign(ctx, input.id);
          if (
            input.expectedVersion !== undefined &&
            campaign.version !== input.expectedVersion
          ) {
            throw new ActionError(
              "CONFLICT",
              "Campaign changed; reload before continuing",
            );
          }
          if (campaign.status !== "draft" && campaign.status !== "scheduled") {
            throw new ActionError(
              "CONFLICT",
              "Only draft or scheduled campaigns can be scheduled",
            );
          }
          await assertBroadcastSendPrerequisites(ctx, campaign, config);
        },
        approvalSummary: async (input, ctx) => {
          const campaign = await loadCampaign(ctx, input.id);
          const audience = await resolveCampaignAudience(
            ctx.tx,
            ctx.organizationId,
            campaign.audienceFilter ?? {},
          );
          let warning: string | null = null;
          if (
            input.expectedVersion !== undefined &&
            campaign.version !== input.expectedVersion
          ) {
            warning = "Campaign version changed since request was made.";
          } else if (
            campaign.status !== "draft" &&
            campaign.status !== "scheduled"
          ) {
            warning = `Campaign is ${campaign.status} and cannot be scheduled.`;
          } else if (!normalizePublicUrl(config.publicUrl)) {
            warning = "Public URL is not configured for unsubscribe links.";
          }
          return buildCampaignApprovalSummary(
            campaign,
            "Schedule broadcast campaign",
            [
              { label: "Scheduled at", value: input.scheduledAt },
              {
                label: "Sendable recipients",
                value: String(audience.preview.sendableCount),
              },
            ],
            warning,
          );
        },
        bindApprovalInput: async (input, ctx) => {
          if (input.expectedVersion !== undefined) return input;
          const campaign = await loadCampaign(ctx, input.id);
          return { ...input, expectedVersion: campaign.version };
        },
        approvalPreview: async (input, ctx) => {
          const campaign = await loadCampaign(ctx, input.id);
          const settings = await broadcastsConfiguration(
            ctx.tx,
            ctx.organizationId,
          );
          const audience = await resolveCampaignAudience(
            ctx.tx,
            ctx.organizationId,
            campaign.audienceFilter ?? {},
          );
          const fromEmail =
            campaign.fromEmail ??
            settings.defaultFromEmail ??
            "Unconfigured broadcasts sender";
          const recipientSummary = `${audience.preview.sendableCount} sendable recipients (${audience.preview.suppressedCount} suppressed) · scheduled ${input.scheduledAt}`;
          return {
            sender: fromEmail.slice(0, 320),
            recipient: recipientSummary.slice(0, 320),
            subject: campaign.subject.slice(0, 998),
            body: buildBroadcastApprovalPreviewBody(campaign),
            bodyFormat: "text" as const,
            mailLane: "broadcast_bulk" as const,
          };
        },
        handler: async (input, ctx) => {
          const actor = await resolveSendActor(ctx, config.rolePermissions);
          if (!hasEmailBulkPort(context.ports)) {
            throw new ActionError(
              "CONFLICT",
              "No bulk email adapter is composed",
            );
          }
          const current = await loadCampaign(ctx, input.id, true);
          if (
            input.expectedVersion !== undefined &&
            current.version !== input.expectedVersion
          ) {
            throw new ActionError(
              "CONFLICT",
              "Campaign changed; reload before continuing",
            );
          }
          if (current.status !== "draft" && current.status !== "scheduled") {
            throw new ActionError(
              "CONFLICT",
              "Only draft or scheduled campaigns can be scheduled",
            );
          }
          await assertBroadcastSendPrerequisites(ctx, current, config);

          const scheduledAt = new Date(input.scheduledAt);
          if (Number.isNaN(scheduledAt.getTime())) {
            throw new ActionError("INVALID_INPUT", "Invalid scheduledAt timestamp");
          }

          const now = nowDate();
          const [updated] = await ctx.tx
            .update(broadcastCampaigns)
            .set({
              status: "scheduled",
              scheduledAt,
              sentByActorKind: actor.kind,
              sentByActorId: actor.id,
              version: current.version + 1,
              updatedAt: now,
            })
            .where(
              and(
                eq(broadcastCampaigns.organizationId, ctx.organizationId),
                eq(broadcastCampaigns.id, current.id),
                eq(broadcastCampaigns.version, current.version),
              ),
            )
            .returning();

          if (!updated) {
            throw new ActionError(
              "CONFLICT",
              "Campaign changed; reload before continuing",
            );
          }

          const view = presentCampaign(updated);
          await publish(
            "broadcasts.campaign.scheduled",
            view.id,
            {
              campaignId: view.id,
              status: "scheduled",
              scheduledAt: scheduledAt.toISOString(),
              version: view.version,
            },
            ctx,
          );
          return view;
        },
      });

      actions.register("broadcasts", {
        name: "broadcasts.campaign.send",
        description:
          "Snapshot eligible recipients and start sending a broadcast campaign.",
        permission: "broadcasts:send",
        mutation: true,
        riskTier: "external_effect",
        externalSend: true,
        agentInvocable: true,
        alwaysRequireAgentApproval: true,
        input: SendBroadcastCampaign,
        output: BroadcastCampaignView,
        touches: (_, out) => [
          { module: "broadcasts", type: "campaign", id: out.id },
        ],
        authorize: async (input, ctx) => {
          await resolveSendActor(ctx, config.rolePermissions, {
            allowUnapprovedAutomation: true,
          });
          if (!hasEmailBulkPort(context.ports)) {
            throw new ActionError(
              "CONFLICT",
              "No bulk email adapter is composed",
            );
          }
          const campaign = await loadCampaign(ctx, input.id);
          if (
            input.expectedVersion !== undefined &&
            campaign.version !== input.expectedVersion
          ) {
            throw new ActionError(
              "CONFLICT",
              "Campaign changed; reload before continuing",
            );
          }
          if (
            campaign.status !== "draft" &&
            campaign.status !== "scheduled" &&
            campaign.status !== "paused"
          ) {
            throw new ActionError(
              "CONFLICT",
              `Campaign in status "${campaign.status}" cannot be sent`,
            );
          }
          if (await isSendBarrierActive(ctx.tx, ctx.organizationId)) {
            throw new ActionError(
              "CONFLICT",
              "External sends paused pending suppression reconciliation",
            );
          }
          await assertBroadcastSendPrerequisites(ctx, campaign, config);
        },
        approvalSummary: async (input, ctx) => {
          const campaign = await loadCampaign(ctx, input.id);
          const audience = await resolveCampaignAudience(
            ctx.tx,
            ctx.organizationId,
            campaign.audienceFilter ?? {},
          );
          const settings = await broadcastsConfiguration(
            ctx.tx,
            ctx.organizationId,
          );
          const fromEmail =
            campaign.fromEmail ?? settings.defaultFromEmail ?? "Not configured";
          let warning: string | null = null;
          if (
            input.expectedVersion !== undefined &&
            campaign.version !== input.expectedVersion
          ) {
            warning = "Campaign version changed since request was made.";
          } else if (
            campaign.status !== "draft" &&
            campaign.status !== "scheduled" &&
            campaign.status !== "paused"
          ) {
            warning = `Campaign is ${campaign.status} and cannot be sent.`;
          } else if (await isSendBarrierActive(ctx.tx, ctx.organizationId)) {
            warning = "Send barrier is active pending suppression reconciliation.";
          } else if (!normalizePublicUrl(config.publicUrl)) {
            warning = "Public URL is not configured for unsubscribe links.";
          }
          return buildCampaignApprovalSummary(
            campaign,
            "Send broadcast campaign",
            [
              { label: "From", value: fromEmail },
              {
                label: "Recipients",
                value: `${audience.preview.sendableCount} sendable (${audience.preview.suppressedCount} suppressed)`,
              },
            ],
            warning,
          );
        },
        bindApprovalInput: async (input, ctx) => {
          if (input.expectedVersion !== undefined) return input;
          const campaign = await loadCampaign(ctx, input.id);
          return { ...input, expectedVersion: campaign.version };
        },
        approvalPreview: async (input, ctx) => {
          const campaign = await loadCampaign(ctx, input.id);
          const settings = await broadcastsConfiguration(
            ctx.tx,
            ctx.organizationId,
          );
          const audience = await resolveCampaignAudience(
            ctx.tx,
            ctx.organizationId,
            campaign.audienceFilter ?? {},
          );
          const fromEmail =
            campaign.fromEmail ??
            settings.defaultFromEmail ??
            "Unconfigured broadcasts sender";
          const recipientSummary = `${audience.preview.sendableCount} sendable recipients (${audience.preview.suppressedCount} suppressed)`;
          return {
            sender: fromEmail.slice(0, 320),
            recipient: recipientSummary.slice(0, 320),
            subject: campaign.subject.slice(0, 998),
            body: buildBroadcastApprovalPreviewBody(campaign),
            bodyFormat: "text" as const,
            mailLane: "broadcast_bulk" as const,
          };
        },
        handler: async (input, ctx) => {
          const actor = await resolveSendActor(ctx, config.rolePermissions);
          if (!hasEmailBulkPort(context.ports)) {
            throw new ActionError(
              "CONFLICT",
              "No bulk email adapter is composed",
            );
          }
          const current = await loadCampaign(ctx, input.id, true);
          if (
            input.expectedVersion !== undefined &&
            current.version !== input.expectedVersion
          ) {
            throw new ActionError(
              "CONFLICT",
              "Campaign changed; reload before continuing",
            );
          }
          if (
            current.status !== "draft" &&
            current.status !== "scheduled" &&
            current.status !== "paused"
          ) {
            throw new ActionError(
              "CONFLICT",
              `Campaign in status "${current.status}" cannot be sent`,
            );
          }
          if (await isSendBarrierActive(ctx.tx, ctx.organizationId)) {
            throw new ActionError(
              "CONFLICT",
              "External sends paused pending suppression reconciliation",
            );
          }
          await assertBroadcastSendPrerequisites(ctx, current, config);

          const now = nowDate();
          await snapshotCampaignDeliveriesInTx(
            ctx.tx,
            ctx.organizationId,
            current,
            actor,
            now,
          );
          const counts = await computeCampaignDeliveryCounts(
            ctx.tx,
            ctx.organizationId,
            current.id,
          );
          const nextStatus =
            counts.queuedCount === 0 && counts.sendingCount === 0
              ? ("sent" as const)
              : ("sending" as const);

          const [updated] = await ctx.tx
            .update(broadcastCampaigns)
            .set({
              status: nextStatus,
              startedAt: current.startedAt ?? now,
              sentAt: nextStatus === "sent" ? now : null,
              pausedAt: null,
              sentByActorKind: actor.kind,
              sentByActorId: actor.id,
              recipientCount: counts.recipientCount,
              queuedCount: counts.queuedCount,
              sentCount: counts.sentCount,
              suppressedCount: counts.suppressedCount,
              bouncedCount: counts.bouncedCount,
              failedCount: counts.failedCount,
              rejectedCount: counts.rejectedCount,
              blockedCount: counts.blockedCount,
              version: current.version + 1,
              updatedAt: now,
            })
            .where(
              and(
                eq(broadcastCampaigns.organizationId, ctx.organizationId),
                eq(broadcastCampaigns.id, current.id),
                eq(broadcastCampaigns.version, current.version),
              ),
            )
            .returning();

          if (!updated) {
            throw new ActionError(
              "CONFLICT",
              "Campaign changed; reload before continuing",
            );
          }

          const view = presentCampaign(updated);
          if (view.status === "sending") {
            await publish(
              "broadcasts.campaign.sending",
              view.id,
              {
                campaignId: view.id,
                status: "sending",
                recipientCount: view.recipientCount,
                version: view.version,
              },
              ctx,
            );
          } else {
            await publish(
              "broadcasts.campaign.sent",
              view.id,
              {
                campaignId: view.id,
                status: "sent",
                recipientCount: view.recipientCount,
                sentCount: view.sentCount,
                suppressedCount: view.suppressedCount,
                failedCount: view.failedCount,
                version: view.version,
              },
              ctx,
            );
          }
          return view;
        },
      });

      actions.register("broadcasts", {
        name: "broadcasts.campaign.pause",
        description: "Pause a scheduled or sending broadcast campaign.",
        permission: "broadcasts:send",
        mutation: true,
        riskTier: "external_effect",
        agentInvocable: true,
        alwaysRequireAgentApproval: true,
        input: PauseBroadcastCampaign,
        output: BroadcastCampaignView,
        touches: (_, out) => [
          { module: "broadcasts", type: "campaign", id: out.id },
        ],
        authorize: async (input, ctx) => {
          await resolveSendActor(ctx);
          const campaign = await loadCampaign(ctx, input.id);
          if (
            input.expectedVersion !== undefined &&
            campaign.version !== input.expectedVersion
          ) {
            throw new ActionError(
              "CONFLICT",
              "Campaign changed; reload before continuing",
            );
          }
          if (campaign.status !== "sending" && campaign.status !== "scheduled") {
            throw new ActionError(
              "CONFLICT",
              "Only sending or scheduled campaigns can be paused",
            );
          }
        },
        approvalSummary: async (input, ctx) => {
          const campaign = await loadCampaign(ctx, input.id);
          let warning: string | null = null;
          if (
            input.expectedVersion !== undefined &&
            campaign.version !== input.expectedVersion
          ) {
            warning = "Campaign version changed since request was made.";
          } else if (
            campaign.status !== "sending" &&
            campaign.status !== "scheduled"
          ) {
            warning = `Campaign is ${campaign.status} and cannot be paused.`;
          }
          return buildCampaignApprovalSummary(
            campaign,
            "Pause broadcast campaign",
            [
              { label: "Status", value: campaign.status },
              { label: "Queued", value: String(campaign.queuedCount) },
            ],
            warning,
          );
        },
        handler: async (input, ctx) => {
          await resolveSendActor(ctx);
          const current = await loadCampaign(ctx, input.id, true);
          if (
            input.expectedVersion !== undefined &&
            current.version !== input.expectedVersion
          ) {
            throw new ActionError(
              "CONFLICT",
              "Campaign changed; reload before continuing",
            );
          }
          if (current.status !== "sending" && current.status !== "scheduled") {
            throw new ActionError(
              "CONFLICT",
              "Only sending or scheduled campaigns can be paused",
            );
          }
          const now = nowDate();
          const [updated] = await ctx.tx
            .update(broadcastCampaigns)
            .set({
              status: "paused",
              pausedAt: now,
              version: current.version + 1,
              updatedAt: now,
            })
            .where(
              and(
                eq(broadcastCampaigns.organizationId, ctx.organizationId),
                eq(broadcastCampaigns.id, current.id),
                eq(broadcastCampaigns.version, current.version),
              ),
            )
            .returning();

          if (!updated) {
            throw new ActionError(
              "CONFLICT",
              "Campaign changed; reload before continuing",
            );
          }

          const view = presentCampaign(updated);
          await publish(
            "broadcasts.campaign.paused",
            view.id,
            {
              campaignId: view.id,
              status: "paused",
              version: view.version,
            },
            ctx,
          );
          return view;
        },
      });

      actions.register("broadcasts", {
        name: "broadcasts.campaign.cancel",
        description:
          "Cancel a broadcast campaign and block any remaining queued deliveries.",
        permission: "broadcasts:send",
        mutation: true,
        riskTier: "external_effect",
        agentInvocable: true,
        alwaysRequireAgentApproval: true,
        input: CancelBroadcastCampaign,
        output: BroadcastCampaignView,
        touches: (_, out) => [
          { module: "broadcasts", type: "campaign", id: out.id },
        ],
        authorize: async (input, ctx) => {
          await resolveSendActor(ctx);
          const campaign = await loadCampaign(ctx, input.id);
          if (
            input.expectedVersion !== undefined &&
            campaign.version !== input.expectedVersion
          ) {
            throw new ActionError(
              "CONFLICT",
              "Campaign changed; reload before continuing",
            );
          }
          if (campaign.status === "sent" || campaign.status === "cancelled") {
            throw new ActionError(
              "CONFLICT",
              `Campaign in status "${campaign.status}" cannot be cancelled`,
            );
          }
        },
        approvalSummary: async (input, ctx) => {
          const campaign = await loadCampaign(ctx, input.id);
          let warning: string | null = null;
          if (
            input.expectedVersion !== undefined &&
            campaign.version !== input.expectedVersion
          ) {
            warning = "Campaign version changed since request was made.";
          } else if (
            campaign.status === "sent" ||
            campaign.status === "cancelled"
          ) {
            warning = `Campaign is already ${campaign.status}.`;
          }
          return buildCampaignApprovalSummary(
            campaign,
            "Cancel broadcast campaign",
            [
              { label: "Status", value: campaign.status },
              { label: "Queued", value: String(campaign.queuedCount) },
            ],
            warning,
          );
        },
        handler: async (input, ctx) => {
          await resolveSendActor(ctx);
          const current = await loadCampaign(ctx, input.id, true);
          if (
            input.expectedVersion !== undefined &&
            current.version !== input.expectedVersion
          ) {
            throw new ActionError(
              "CONFLICT",
              "Campaign changed; reload before continuing",
            );
          }
          if (current.status === "sent" || current.status === "cancelled") {
            throw new ActionError(
              "CONFLICT",
              `Campaign in status "${current.status}" cannot be cancelled`,
            );
          }

          const now = nowDate();
          await ctx.tx
            .update(broadcastDeliveries)
            .set({
              status: "blocked",
              errorCode: "campaign_cancelled",
              errorMessage: "Campaign was cancelled before delivery",
              nextAttemptAt: null,
              updatedAt: now,
            })
            .where(
              and(
                eq(broadcastDeliveries.organizationId, ctx.organizationId),
                eq(broadcastDeliveries.campaignId, current.id),
                eq(broadcastDeliveries.status, "queued"),
              ),
            );

          const counts = await computeCampaignDeliveryCounts(
            ctx.tx,
            ctx.organizationId,
            current.id,
          );

          const [updated] = await ctx.tx
            .update(broadcastCampaigns)
            .set({
              status: "cancelled",
              cancelledAt: now,
              recipientCount: counts.recipientCount,
              queuedCount: counts.queuedCount,
              sentCount: counts.sentCount,
              suppressedCount: counts.suppressedCount,
              bouncedCount: counts.bouncedCount,
              failedCount: counts.failedCount,
              rejectedCount: counts.rejectedCount,
              blockedCount: counts.blockedCount,
              version: current.version + 1,
              updatedAt: now,
            })
            .where(
              and(
                eq(broadcastCampaigns.organizationId, ctx.organizationId),
                eq(broadcastCampaigns.id, current.id),
                eq(broadcastCampaigns.version, current.version),
              ),
            )
            .returning();

          if (!updated) {
            throw new ActionError(
              "CONFLICT",
              "Campaign changed; reload before continuing",
            );
          }

          const view = presentCampaign(updated);
          await publish(
            "broadcasts.campaign.cancelled",
            view.id,
            {
              campaignId: view.id,
              status: "cancelled",
              version: view.version,
            },
            ctx,
          );
          return view;
        },
      });

      actions.register("broadcasts", {
        name: "broadcasts.delivery.list",
        description: "List delivery attempts for a broadcast campaign.",
        permission: "broadcasts:read",
        mutation: false,
        riskTier: "read",
        agent: deliveriesForAgents,
        input: ListBroadcastDeliveries,
        output: BroadcastDeliveryPage,
        authorize: async (_, ctx) => requireMemberReader(ctx),
        handler: async (input, ctx) => {
          await loadCampaign(ctx, input.campaignId);
          const cursor = input.cursor ? parseCursor(input.cursor) : null;
          const rows = await ctx.tx
            .select()
            .from(broadcastDeliveries)
            .where(
              and(
                eq(broadcastDeliveries.organizationId, ctx.organizationId),
                eq(broadcastDeliveries.campaignId, input.campaignId),
                input.status
                  ? eq(broadcastDeliveries.status, input.status)
                  : undefined,
                cursor
                  ? or(
                      lt(broadcastDeliveries.createdAt, cursor.at),
                      and(
                        eq(broadcastDeliveries.createdAt, cursor.at),
                        lt(broadcastDeliveries.id, cursor.id),
                      ),
                    )
                  : undefined,
              ),
            )
            .orderBy(
              desc(broadcastDeliveries.createdAt),
              desc(broadcastDeliveries.id),
            )
            .limit(input.limit + 1);

          const hasMore = rows.length > input.limit;
          const pageRows = hasMore ? rows.slice(0, input.limit) : rows;
          const last = pageRows[pageRows.length - 1];
          return {
            rows: pageRows.map(presentDelivery),
            nextCursor:
              hasMore && last
                ? `${last.createdAt.toISOString()}~${last.id}`
                : null,
          };
        },
      });

      actions.register("broadcasts", {
        name: "broadcasts.suppression.list",
        description: "List suppressed email addresses for this workspace.",
        permission: "broadcasts:read",
        mutation: false,
        riskTier: "read",
        input: ListBroadcastSuppressions,
        output: BroadcastSuppressionPage,
        authorize: async (_, ctx) => requireMemberReader(ctx),
        handler: async (input, ctx) => {
          const cursor = input.cursor ? parseCursor(input.cursor) : null;
          const rows = await ctx.tx
            .select()
            .from(broadcastSuppressions)
            .where(
              and(
                eq(broadcastSuppressions.organizationId, ctx.organizationId),
                input.reason
                  ? eq(broadcastSuppressions.reason, input.reason)
                  : undefined,
                cursor
                  ? or(
                      lt(broadcastSuppressions.updatedAt, cursor.at),
                      and(
                        eq(broadcastSuppressions.updatedAt, cursor.at),
                        lt(broadcastSuppressions.id, cursor.id),
                      ),
                    )
                  : undefined,
              ),
            )
            .orderBy(
              desc(broadcastSuppressions.updatedAt),
              desc(broadcastSuppressions.id),
            )
            .limit(input.limit + 1);

          const hasMore = rows.length > input.limit;
          const pageRows = hasMore ? rows.slice(0, input.limit) : rows;
          const last = pageRows[pageRows.length - 1];
          return {
            rows: pageRows.map(presentSuppression),
            nextCursor:
              hasMore && last
                ? `${last.updatedAt.toISOString()}~${last.id}`
                : null,
          };
        },
      });

      actions.register("broadcasts", {
        name: "broadcasts.suppression.add",
        description:
          "Add or update a normalized email address on the workspace broadcast suppression list.",
        permission: "broadcasts:manage",
        mutation: true,
        riskTier: "internal_write",
        agentInvocable: true,
        input: AddBroadcastSuppression,
        output: BroadcastSuppressionView,
        touches: () => [{ module: "broadcasts", type: "suppression", id: "" }],
        authorize: async (_, ctx) => requireMemberManager(ctx),
        handler: async (input, ctx) => {
          const now = nowDate();
          const { row } = await upsertBroadcastSuppressionInTx(ctx.tx, {
            organizationId: ctx.organizationId,
            email: input.email,
            reason: input.reason,
            source: input.source ?? "manual",
            campaignId: null,
            createdBy:
              ctx.actor.kind === "user"
                ? ctx.actor.id
                : `${ctx.actor.kind}:${ctx.actor.id}`,
            now,
          });
          await publish(
            "broadcasts.suppression.added",
            row.id,
            {
              id: row.id,
              reason: row.reason,
            },
            ctx,
          );
          return presentSuppression(row);
        },
      });

      actions.register("broadcasts", {
        name: "broadcasts.suppression.remove",
        description:
          "Remove a normalized email address from the workspace broadcast suppression list.",
        permission: "broadcasts:manage",
        mutation: true,
        riskTier: "external_effect",
        agentInvocable: true,
        alwaysRequireAgentApproval: true,
        input: RemoveBroadcastSuppression,
        output: z.strictObject({ removed: z.boolean() }),
        touches: () => [{ module: "broadcasts", type: "suppression", id: "" }],
        authorize: async (_, ctx) => requireMemberManager(ctx),
        approvalSummary: async (input, ctx) => {
          const normalized = normalizeEmail(input.email);
          const [existing] = await ctx.tx
            .select({
              id: broadcastSuppressions.id,
              reason: broadcastSuppressions.reason,
              source: broadcastSuppressions.source,
            })
            .from(broadcastSuppressions)
            .where(
              and(
                eq(broadcastSuppressions.organizationId, ctx.organizationId),
                eq(broadcastSuppressions.email, normalized),
              ),
            )
            .limit(1);
          return {
            record: null,
            fields: [
              { label: "Action", value: "Remove broadcast suppression" },
              { label: "Email", value: normalized },
              {
                label: "Current reason",
                value: existing ? existing.reason : "Not currently suppressed",
              },
            ],
            excerpt: null,
            excerptCut: false,
            warning: existing
              ? existing.reason === "complaint" ||
                existing.reason === "hard_bounce"
                ? `Recipient is suppressed due to ${existing.reason}; removing allows future campaign sends.`
                : null
              : "No matching suppression entry exists for this address.",
          };
        },
        handler: async (input, ctx) => {
          const normalized = normalizeEmail(input.email);
          await acquireEmailRecipientLock(
            ctx.tx,
            ctx.organizationId,
            normalized,
          );
          const deleted = await ctx.tx
            .delete(broadcastSuppressions)
            .where(
              and(
                eq(broadcastSuppressions.organizationId, ctx.organizationId),
                eq(broadcastSuppressions.email, normalized),
              ),
            )
            .returning({ id: broadcastSuppressions.id });
          const removed = deleted.length > 0;
          if (removed) {
            await publish(
              "broadcasts.suppression.removed",
              deleted[0]!.id,
              { removed: true },
              ctx,
            );
          }
          return { removed };
        },
      });

      actions.register("broadcasts", {
        name: "broadcasts.suppression.unsubscribePublic",
        description:
          "Service-only RFC 8058 public unsubscribe handler recording a verified suppression.",
        permission: "broadcasts:mail",
        mutation: true,
        riskTier: "admin",
        agentInvocable: false,
        personalAiCallable: false,
        input: z.strictObject({
          token: z.string().min(1).max(4000),
        }),
        output: z.strictObject({
          ok: z.literal(true),
          email: z.string(),
          alreadySuppressed: z.boolean(),
        }),
        touches: () => [{ module: "broadcasts", type: "suppression", id: "" }],
        authorize: async (_, ctx) => {
          if (
            ctx.actor.kind !== "service" ||
            ctx.actor.id !== BROADCASTS_UNSUBSCRIBE_SERVICE
          ) {
            throw new ActionError(
              "FORBIDDEN",
              "Broadcast unsubscribe service required",
            );
          }
        },
        handler: async (input, ctx) => {
          const verified = await verifyCampaignUnsubscribeToken(
            ctx.tx,
            ctx.organizationId,
            input.token,
            config.unsubscribeSecretEnv,
          );
          if (!verified.ok) {
            throw new ActionError("INVALID_INPUT", verified.reason);
          }

          let campaignId: string | null = null;
          if (verified.claims.cid) {
            const [campaign] = await ctx.tx
              .select({ id: broadcastCampaigns.id })
              .from(broadcastCampaigns)
              .where(
                and(
                  eq(broadcastCampaigns.organizationId, ctx.organizationId),
                  eq(broadcastCampaigns.id, verified.claims.cid),
                ),
              )
              .limit(1);
            campaignId = campaign?.id ?? null;
          }

          const now = nowDate();
          const { row, alreadyExisted } = await upsertBroadcastSuppressionInTx(
            ctx.tx,
            {
              organizationId: ctx.organizationId,
              email: verified.claims.sub,
              reason: "unsubscribe",
              source: "one_click_unsubscribe",
              campaignId,
              createdBy: null,
              now,
            },
          );

          await publish(
            "broadcasts.suppression.added",
            row.id,
            {
              id: row.id,
              reason: row.reason,
            },
            ctx,
          );

          return {
            ok: true as const,
            email: row.email,
            alreadySuppressed: alreadyExisted,
          };
        },
      });
    },
  };
}

export const serverPlugin: ServerPlugin = createBroadcastsServerPlugin();
