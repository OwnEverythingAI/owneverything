import { randomUUID } from "node:crypto";
import {
  and,
  asc,
  eq,
  isNotNull,
  isNull,
  lt,
  lte,
  or,
  sql,
} from "drizzle-orm";
import { z } from "zod";
import {
  EmailAddress,
  EmailSendReceipt,
  OutboundEmail,
} from "@owneverything/contracts";
import {
  ActionError,
  PreClaimDispatchError,
  contacts,
  coreSchema,
  dispatchBulkEmail,
  hasEmailBulkPort,
  isAppEnabled,
  isSendBarrierActive,
  managedAgents,
  touchRecord,
  workspaceRole,
  type ActionContext,
  type ActionRuntime,
  type Db,
  type DbExecutor,
  type PortRegistry,
  type Principal,
  type ServerPlugin,
} from "@owneverything/core";
import { BROADCASTS_EMAIL_WORKER } from "./index.ts";
import {
  broadcastCampaigns,
  broadcastDeliveries,
  broadcastSuppressions,
} from "./schema.ts";
import {
  LEASE_MARGIN_MS,
  LEASE_MS,
  PROVIDER_CALL_TIMEOUT_MS,
  broadcastsConfiguration,
  computeCampaignDeliveryCounts,
  isContactOptedOut,
  isRecipientSuppressed,
  isUnsubscribeSecretConfigured,
  laterDate,
  loadCampaign,
  normalizeEmail,
  nowDate,
  readBroadcastsSettings,
  snapshotCampaignDeliveriesInTx,
  type BroadcastsEventPublisher,
  type BroadcastsRolePermissions,
  type BroadcastsServerPluginConfig,
  type CampaignRow,
  type DeliveryRow,
} from "./store.ts";
import {
  buildUnsubscribeUrl,
  normalizePublicUrl,
  signCampaignUnsubscribeToken,
} from "./unsubscribe.ts";

export const DeliveryClaim = z.strictObject({
  id: z.uuid(),
  campaignId: z.uuid(),
  leaseToken: z.uuid(),
  attempts: z.number().int().positive(),
});
export type DeliveryClaim = z.infer<typeof DeliveryClaim>;

const ProviderCode = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);
const coded = z.object({ code: z.string().max(200) });

const AuthorizeDeliveryResult = z.discriminatedUnion("ok", [
  z.strictObject({
    ok: z.literal(true),
    message: OutboundEmail,
    unsubscribeUrl: z.string().url(),
    headers: z.strictObject({
      "List-Unsubscribe": z.string().min(1).max(1000),
      "List-Unsubscribe-Post": z.literal("List-Unsubscribe=One-Click"),
    }),
  }),
  z.strictObject({
    ok: z.literal(false),
    outcome: z.enum(["suppressed", "blocked", "requeue"]),
    code: z.string().max(64),
  }),
]);

const FinishDelivery = DeliveryClaim.extend({
  outcome: z.enum([
    "sent",
    "suppressed",
    "bounced",
    "rejected",
    "failed",
    "blocked",
    "requeue",
  ]),
  receipt: EmailSendReceipt.optional(),
  code: z.string().max(200).optional(),
  message: z.string().max(1000).optional(),
  nextAttemptAt: z.iso.datetime().optional(),
});

function nextUtcMidnightIso(now = new Date()): string {
  return new Date(
    Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate() + 1,
      0,
      0,
      0,
      0,
    ),
  ).toISOString();
}

const MAX_BROADCAST_DEFER_ATTEMPTS = 5;
const MAX_BROADCAST_DEFER_CACHE = 5000;
const broadcastDeferCounts = new Map<string, number>();

function bumpBroadcastDeferCount(key: string): number {
  const next = (broadcastDeferCounts.get(key) ?? 0) + 1;
  if (
    !broadcastDeferCounts.has(key) &&
    broadcastDeferCounts.size >= MAX_BROADCAST_DEFER_CACHE
  ) {
    const oldest = broadcastDeferCounts.keys().next().value;
    if (oldest !== undefined) broadcastDeferCounts.delete(oldest);
  }
  broadcastDeferCounts.set(key, next);
  return next;
}

function sanitizeProviderCode(
  raw: string | undefined,
  fallback: string,
): string {
  if (!raw) return fallback;
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  const parsed = ProviderCode.safeParse(normalized);
  return parsed.success ? parsed.data : fallback;
}

function buildBoundedSignal(externalSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(PROVIDER_CALL_TIMEOUT_MS);
  return externalSignal
    ? AbortSignal.any([externalSignal, timeoutSignal])
    : timeoutSignal;
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function buildEmailTextBody(
  campaign: CampaignRow,
  unsubscribeUrl: string,
): string {
  const footer = `\n\n---\nUnsubscribe: ${unsubscribeUrl}`;
  const rawBody = (campaign.bodyText ?? campaign.bodyMarkdown).trim();
  const maxBodyLen = Math.max(1, 20_000 - footer.length);
  return `${rawBody.slice(0, maxBodyLen)}${footer}`;
}

function buildEmailHtmlBody(
  campaign: CampaignRow,
  unsubscribeUrl: string,
): string {
  const footer = `<hr /><p style="font-size:12px;color:#6b7280;">Don't want to receive these emails? <a href="${escapeHtml(unsubscribeUrl)}">Unsubscribe</a>.</p>`;
  const paragraphs = campaign.bodyMarkdown
    .trim()
    .split(/\n{2,}/)
    .map(
      (block) =>
        `<p>${escapeHtml(block).replace(/\r?\n/g, "<br />")}</p>`,
    )
    .join("");
  const maxBodyLen = Math.max(0, 100_000 - footer.length - 32);
  return `<div>${paragraphs.slice(0, maxBodyLen)}${footer}</div>`;
}

export async function actorHasBroadcastsAuthority(
  tx: DbExecutor,
  organizationId: string,
  rolePermissions: BroadcastsRolePermissions | undefined,
  actorKind: string | null,
  actorId: string | null,
  requiredPermission: string,
): Promise<boolean> {
  if (!rolePermissions || !actorKind || !actorId) return false;
  if (actorKind === "user") {
    const role = await workspaceRole(tx, organizationId, actorId);
    if (!role) return false;
    return (
      rolePermissions[role].includes(requiredPermission) &&
      rolePermissions[role].includes("broadcasts:read")
    );
  }
  if (actorKind === "agent") {
    const [agent] = await tx
      .select({
        enabled: managedAgents.enabled,
        ownerUserId: managedAgents.ownerUserId,
      })
      .from(managedAgents)
      .where(
        and(
          eq(managedAgents.organizationId, organizationId),
          eq(managedAgents.agentId, actorId),
        ),
      )
      .limit(1);
    if (!agent || !agent.enabled) return false;
    const ownerRole = await workspaceRole(
      tx,
      organizationId,
      agent.ownerUserId,
    );
    if (!ownerRole) return false;
    return (
      rolePermissions[ownerRole].includes(requiredPermission) &&
      rolePermissions[ownerRole].includes("broadcasts:read")
    );
  }
  return false;
}

async function recalculateAndMaybeFinalizeCampaign(
  ctx: ActionContext,
  publish: BroadcastsEventPublisher,
  campaignId: string,
  now: Date,
): Promise<void> {
  const campaign = await loadCampaign(ctx, campaignId, true);
  const counts = await computeCampaignDeliveryCounts(
    ctx.tx,
    ctx.organizationId,
    campaign.id,
  );
  const allDone =
    campaign.status === "sending" &&
    counts.queuedCount === 0 &&
    counts.sendingCount === 0;
  const nextStatus = allDone ? ("sent" as const) : campaign.status;
  const nextVersion = allDone ? campaign.version + 1 : campaign.version;
  const nextSentAt = allDone ? (campaign.sentAt ?? now) : campaign.sentAt;

  await ctx.tx
    .update(broadcastCampaigns)
    .set({
      status: nextStatus,
      sentAt: nextSentAt,
      recipientCount: counts.recipientCount,
      queuedCount: counts.queuedCount,
      sentCount: counts.sentCount,
      suppressedCount: counts.suppressedCount,
      bouncedCount: counts.bouncedCount,
      failedCount: counts.failedCount,
      rejectedCount: counts.rejectedCount,
      blockedCount: counts.blockedCount,
      version: nextVersion,
      updatedAt: now,
    })
    .where(
      and(
        eq(broadcastCampaigns.organizationId, ctx.organizationId),
        eq(broadcastCampaigns.id, campaign.id),
      ),
    );

  if (allDone) {
    await publish(
      "broadcasts.campaign.sent",
      campaign.id,
      {
        campaignId: campaign.id,
        status: "sent",
        recipientCount: counts.recipientCount,
        sentCount: counts.sentCount,
        suppressedCount: counts.suppressedCount,
        failedCount: counts.failedCount,
        version: nextVersion,
      },
      ctx,
    );
  }
}

export function installBroadcastsWorkerActions(
  { actions }: Pick<Parameters<ServerPlugin["install"]>[0], "actions">,
  config: BroadcastsServerPluginConfig,
  publish: BroadcastsEventPublisher,
) {
  const rolePermissions = config.rolePermissions;

  async function requireDeliveryWorker(_: unknown, ctx: ActionContext) {
    if (
      ctx.actor.kind !== "service" ||
      ctx.actor.id !== BROADCASTS_EMAIL_WORKER
    ) {
      throw new ActionError("FORBIDDEN", "Broadcast delivery worker required");
    }
  }

  async function checkDeliverySendable(
    campaign: CampaignRow,
    delivery: DeliveryRow,
    ctx: ActionContext,
  ): Promise<
    | { ok: true; fromEmail: string }
    | {
        ok: false;
        outcome: "suppressed" | "blocked" | "requeue";
        code: string;
      }
  > {
    if (!(await isAppEnabled(ctx.tx, ctx.organizationId, "broadcasts"))) {
      return { ok: false, outcome: "blocked", code: "app_disabled" };
    }
    if (await isSendBarrierActive(ctx.tx, ctx.organizationId)) {
      return { ok: false, outcome: "requeue", code: "send_barrier_active" };
    }
    if (campaign.status === "paused") {
      return { ok: false, outcome: "requeue", code: "campaign_paused" };
    }
    if (campaign.status !== "sending") {
      return {
        ok: false,
        outcome: "blocked",
        code:
          campaign.status === "cancelled"
            ? "campaign_cancelled"
            : "campaign_not_sending",
      };
    }
    const senderKind =
      campaign.sentByActorKind ??
      delivery.attemptedByActorKind ??
      campaign.createdByActorKind;
    const senderId =
      campaign.sentByActorId ??
      delivery.attemptedByActorId ??
      campaign.createdByActorId;
    const authorized = await actorHasBroadcastsAuthority(
      ctx.tx,
      ctx.organizationId,
      rolePermissions,
      senderKind,
      senderId,
      "broadcasts:send",
    );
    if (!authorized) {
      return { ok: false, outcome: "blocked", code: "unauthorized" };
    }
    if (!normalizePublicUrl(config.publicUrl)) {
      return {
        ok: false,
        outcome: "blocked",
        code: "public_url_not_configured",
      };
    }
    const settings = await broadcastsConfiguration(ctx.tx, ctx.organizationId);
    const fromEmail = campaign.fromEmail ?? settings.defaultFromEmail;
    if (
      !fromEmail ||
      !EmailAddress.safeParse(fromEmail).success ||
      !settings.hasEmailApiKey
    ) {
      return { ok: false, outcome: "blocked", code: "sender_not_configured" };
    }
    if (
      !(await isUnsubscribeSecretConfigured(
        ctx.tx,
        ctx.organizationId,
        config.unsubscribeSecretEnv,
      ))
    ) {
      return {
        ok: false,
        outcome: "blocked",
        code: "unsubscribe_secret_missing",
      };
    }
    if (delivery.contactId) {
      const [contact] = await ctx.tx
        .select({
          email: contacts.email,
          attributes: contacts.attributes,
        })
        .from(contacts)
        .where(
          and(
            eq(contacts.organizationId, ctx.organizationId),
            eq(contacts.id, delivery.contactId),
          ),
        )
        .limit(1);
      const attrs =
        contact?.attributes && typeof contact.attributes === "object"
          ? contact.attributes
          : {};
      if (
        !contact ||
        normalizeEmail(contact.email ?? "") !== delivery.email ||
        isContactOptedOut(
          attrs,
          campaign.audienceFilter?.requireEmailOptIn === true,
        )
      ) {
        return { ok: false, outcome: "suppressed", code: "contact_opted_out" };
      }
    }
    if (
      await isRecipientSuppressed(ctx.tx, ctx.organizationId, delivery.email)
    ) {
      return { ok: false, outcome: "suppressed", code: "suppressed" };
    }
    return { ok: true, fromEmail };
  }

  actions.register("broadcasts", {
    name: "broadcasts.delivery.pending",
    description:
      "Check for due scheduled campaigns, queued deliveries, or expired delivery leases.",
    permission: "broadcasts:mail",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    personalAiCallable: false,
    input: z.strictObject({}),
    output: z.boolean(),
    authorize: requireDeliveryWorker,
    handler: async (_, ctx) => {
      const now = nowDate();
      const [dueCampaign] = await ctx.tx
        .select({ id: broadcastCampaigns.id })
        .from(broadcastCampaigns)
        .where(
          and(
            eq(broadcastCampaigns.organizationId, ctx.organizationId),
            eq(broadcastCampaigns.status, "scheduled"),
            lte(broadcastCampaigns.scheduledAt, now),
          ),
        )
        .limit(1);
      if (dueCampaign) return true;

      const [queued] = await ctx.tx
        .select({ id: broadcastDeliveries.id })
        .from(broadcastDeliveries)
        .innerJoin(
          broadcastCampaigns,
          and(
            eq(
              broadcastCampaigns.organizationId,
              broadcastDeliveries.organizationId,
            ),
            eq(broadcastCampaigns.id, broadcastDeliveries.campaignId),
          ),
        )
        .where(
          and(
            eq(broadcastDeliveries.organizationId, ctx.organizationId),
            eq(broadcastDeliveries.status, "queued"),
            eq(broadcastCampaigns.status, "sending"),
            or(
              isNull(broadcastDeliveries.nextAttemptAt),
              lte(broadcastDeliveries.nextAttemptAt, now),
            ),
          ),
        )
        .limit(1);
      if (queued) return true;

      const [expired] = await ctx.tx
        .select({ id: broadcastDeliveries.id })
        .from(broadcastDeliveries)
        .where(
          and(
            eq(broadcastDeliveries.organizationId, ctx.organizationId),
            eq(broadcastDeliveries.status, "sending"),
            lt(broadcastDeliveries.leaseExpiresAt, now),
          ),
        )
        .limit(1);
      return Boolean(expired);
    },
  });

  actions.register("broadcasts", {
    name: "broadcasts.delivery.claim",
    description:
      "Promote due scheduled campaigns, expire stale delivery leases, and claim the next queued delivery.",
    permission: "broadcasts:mail",
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    personalAiCallable: false,
    input: z.strictObject({}),
    output: z.strictObject({ claim: DeliveryClaim.nullable() }),
    authorize: requireDeliveryWorker,
    handler: async (_, ctx) => {
      const now = nowDate();

      // 1. Expire stale "sending" leases as lease_expired_ambiguous (canonical lock order: campaigns -> deliveries)
      const expired = await ctx.tx
        .select({
          id: broadcastDeliveries.id,
          campaignId: broadcastDeliveries.campaignId,
        })
        .from(broadcastDeliveries)
        .where(
          and(
            eq(broadcastDeliveries.organizationId, ctx.organizationId),
            eq(broadcastDeliveries.status, "sending"),
            lt(broadcastDeliveries.leaseExpiresAt, now),
          ),
        )
        .limit(25);

      const expiredByCampaign = new Map<string, string[]>();
      for (const item of expired) {
        const list = expiredByCampaign.get(item.campaignId);
        if (list) list.push(item.id);
        else expiredByCampaign.set(item.campaignId, [item.id]);
      }

      for (const campaignId of [...expiredByCampaign.keys()].sort()) {
        await loadCampaign(ctx, campaignId, true);
        let expiredAny = false;
        for (const deliveryId of expiredByCampaign.get(campaignId)!) {
          const [row] = await ctx.tx
            .select()
            .from(broadcastDeliveries)
            .where(
              and(
                eq(broadcastDeliveries.organizationId, ctx.organizationId),
                eq(broadcastDeliveries.id, deliveryId),
              ),
            )
            .for("update");
          if (
            !row ||
            row.status !== "sending" ||
            !row.leaseExpiresAt ||
            row.leaseExpiresAt >= now
          ) {
            continue;
          }
          touchRecord(ctx, {
            module: "broadcasts",
            type: "delivery",
            id: row.id,
          });
          await ctx.tx
            .update(broadcastDeliveries)
            .set({
              status: "failed",
              leaseToken: null,
              leaseExpiresAt: null,
              nextAttemptAt: null,
              errorCode: "lease_expired_ambiguous",
              errorMessage: "Delivery lease expired before completion",
              updatedAt: now,
            })
            .where(
              and(
                eq(broadcastDeliveries.organizationId, ctx.organizationId),
                eq(broadcastDeliveries.id, row.id),
              ),
            );
          expiredAny = true;
        }
        if (expiredAny) {
          touchRecord(ctx, {
            module: "broadcasts",
            type: "campaign",
            id: campaignId,
          });
          await recalculateAndMaybeFinalizeCampaign(
            ctx,
            publish,
            campaignId,
            now,
          );
        }
      }

      // 2. Promote due "scheduled" campaigns -> snapshot deliveries inside tx (deterministic ascending id lock order)
      const dueCampaigns = await ctx.tx
        .select({ id: broadcastCampaigns.id })
        .from(broadcastCampaigns)
        .where(
          and(
            eq(broadcastCampaigns.organizationId, ctx.organizationId),
            eq(broadcastCampaigns.status, "scheduled"),
            lte(broadcastCampaigns.scheduledAt, now),
          ),
        )
        .orderBy(asc(broadcastCampaigns.id))
        .limit(10);

      for (const candidate of dueCampaigns) {
        const campaign = await loadCampaign(ctx, candidate.id, true);
        if (
          campaign.status !== "scheduled" ||
          !campaign.scheduledAt ||
          campaign.scheduledAt > now
        ) {
          continue;
        }

        const appEnabled = await isAppEnabled(
          ctx.tx,
          ctx.organizationId,
          "broadcasts",
        );
        const barrierBlocked = await isSendBarrierActive(
          ctx.tx,
          ctx.organizationId,
        );
        if (!appEnabled || barrierBlocked) {
          continue;
        }

        const settings = await broadcastsConfiguration(
          ctx.tx,
          ctx.organizationId,
        );
        const fromEmail = campaign.fromEmail ?? settings.defaultFromEmail;
        const senderKind =
          campaign.sentByActorKind ?? campaign.createdByActorKind;
        const senderId =
          campaign.sentByActorId ?? campaign.createdByActorId;
        const actorOk = await actorHasBroadcastsAuthority(
          ctx.tx,
          ctx.organizationId,
          rolePermissions,
          senderKind,
          senderId,
          "broadcasts:send",
        );
        const hasUnsubSecret = await isUnsubscribeSecretConfigured(
          ctx.tx,
          ctx.organizationId,
          config.unsubscribeSecretEnv,
        );
        const hasPublicUrl = Boolean(normalizePublicUrl(config.publicUrl));

        touchRecord(ctx, {
          module: "broadcasts",
          type: "campaign",
          id: campaign.id,
        });

        if (
          !actorOk ||
          !fromEmail ||
          !EmailAddress.safeParse(fromEmail).success ||
          !settings.hasEmailApiKey ||
          !hasUnsubSecret ||
          !hasPublicUrl
        ) {
          const nextVersion = campaign.version + 1;
          await ctx.tx
            .update(broadcastCampaigns)
            .set({
              status: "paused",
              pausedAt: now,
              version: nextVersion,
              updatedAt: now,
            })
            .where(
              and(
                eq(broadcastCampaigns.organizationId, ctx.organizationId),
                eq(broadcastCampaigns.id, campaign.id),
              ),
            );
          await publish(
            "broadcasts.campaign.paused",
            campaign.id,
            {
              campaignId: campaign.id,
              status: "paused",
              version: nextVersion,
            },
            ctx,
          );
          continue;
        }

        const actor = {
          kind: senderKind ?? "user",
          id: senderId ?? "system",
        };
        await snapshotCampaignDeliveriesInTx(
          ctx.tx,
          ctx.organizationId,
          campaign,
          actor,
          now,
        );
        const counts = await computeCampaignDeliveryCounts(
          ctx.tx,
          ctx.organizationId,
          campaign.id,
        );
        const nextStatus =
          counts.queuedCount === 0 && counts.sendingCount === 0
            ? ("sent" as const)
            : ("sending" as const);
        const nextVersion = campaign.version + 1;
        await ctx.tx
          .update(broadcastCampaigns)
          .set({
            status: nextStatus,
            startedAt: campaign.startedAt ?? now,
            sentAt: nextStatus === "sent" ? now : null,
            recipientCount: counts.recipientCount,
            queuedCount: counts.queuedCount,
            sentCount: counts.sentCount,
            suppressedCount: counts.suppressedCount,
            bouncedCount: counts.bouncedCount,
            failedCount: counts.failedCount,
            rejectedCount: counts.rejectedCount,
            blockedCount: counts.blockedCount,
            version: nextVersion,
            updatedAt: now,
          })
          .where(
            and(
              eq(broadcastCampaigns.organizationId, ctx.organizationId),
              eq(broadcastCampaigns.id, campaign.id),
            ),
          );

        if (nextStatus === "sending") {
          await publish(
            "broadcasts.campaign.sending",
            campaign.id,
            {
              campaignId: campaign.id,
              status: "sending",
              recipientCount: counts.recipientCount,
              version: nextVersion,
            },
            ctx,
          );
        } else {
          await publish(
            "broadcasts.campaign.sent",
            campaign.id,
            {
              campaignId: campaign.id,
              status: "sent",
              recipientCount: counts.recipientCount,
              sentCount: counts.sentCount,
              suppressedCount: counts.suppressedCount,
              failedCount: counts.failedCount,
              version: nextVersion,
            },
            ctx,
          );
        }
      }

      if (await isSendBarrierActive(ctx.tx, ctx.organizationId)) {
        return { claim: null };
      }

      // 3. Claim next "queued" delivery on a "sending" campaign
      const candidates = await ctx.tx
        .select({
          id: broadcastDeliveries.id,
          campaignId: broadcastDeliveries.campaignId,
        })
        .from(broadcastDeliveries)
        .innerJoin(
          broadcastCampaigns,
          and(
            eq(
              broadcastCampaigns.organizationId,
              broadcastDeliveries.organizationId,
            ),
            eq(broadcastCampaigns.id, broadcastDeliveries.campaignId),
          ),
        )
        .where(
          and(
            eq(broadcastDeliveries.organizationId, ctx.organizationId),
            eq(broadcastDeliveries.status, "queued"),
            eq(broadcastCampaigns.status, "sending"),
            or(
              isNull(broadcastDeliveries.nextAttemptAt),
              lte(broadcastDeliveries.nextAttemptAt, now),
            ),
          ),
        )
        .orderBy(
          asc(broadcastDeliveries.campaignId),
          asc(broadcastDeliveries.createdAt),
          asc(broadcastDeliveries.id),
        )
        .limit(20);

      for (const candidate of candidates) {
        const campaign = await loadCampaign(ctx, candidate.campaignId, true);
        const [row] = await ctx.tx
          .select()
          .from(broadcastDeliveries)
          .where(
            and(
              eq(broadcastDeliveries.organizationId, ctx.organizationId),
              eq(broadcastDeliveries.id, candidate.id),
            ),
          )
          .for("update");
        if (!row || row.status !== "queued" || campaign.status !== "sending") {
          continue;
        }

        touchRecord(ctx, {
          module: "broadcasts",
          type: "delivery",
          id: row.id,
        });

        const check = await checkDeliverySendable(campaign, row, ctx);
        if (!check.ok) {
          if (check.outcome === "requeue") {
            continue;
          }
          await ctx.tx
            .update(broadcastDeliveries)
            .set({
              status: check.outcome,
              leaseToken: null,
              leaseExpiresAt: null,
              errorCode: check.code,
              errorMessage:
                check.outcome === "suppressed"
                  ? "Recipient is on the suppression list"
                  : `Blocked before send (${check.code})`,
              updatedAt: now,
            })
            .where(
              and(
                eq(broadcastDeliveries.organizationId, ctx.organizationId),
                eq(broadcastDeliveries.id, row.id),
              ),
            );
          touchRecord(ctx, {
            module: "broadcasts",
            type: "campaign",
            id: campaign.id,
          });
          await recalculateAndMaybeFinalizeCampaign(
            ctx,
            publish,
            campaign.id,
            now,
          );
          continue;
        }

        const leaseToken = randomUUID();
        const [claimed] = await ctx.tx
          .update(broadcastDeliveries)
          .set({
            status: "sending",
            leaseToken,
            leaseExpiresAt: laterDate(LEASE_MS),
            attempts: row.attempts + 1,
            errorCode: null,
            errorMessage: null,
            updatedAt: now,
          })
          .where(
            and(
              eq(broadcastDeliveries.organizationId, ctx.organizationId),
              eq(broadcastDeliveries.id, row.id),
              eq(broadcastDeliveries.status, "queued"),
            ),
          )
          .returning();

        if (!claimed) continue;
        return {
          claim: {
            id: claimed.id,
            campaignId: claimed.campaignId,
            leaseToken,
            attempts: claimed.attempts,
          },
        };
      }

      return { claim: null };
    },
  });

  actions.register("broadcasts", {
    name: "broadcasts.delivery.authorize",
    description:
      "Recheck live lease, barrier, suppression, and sender authority before calling EmailBulkPort.",
    permission: "broadcasts:mail",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    personalAiCallable: false,
    input: DeliveryClaim,
    output: AuthorizeDeliveryResult,
    authorize: requireDeliveryWorker,
    handler: async (input, ctx) => {
      const [row] = await ctx.tx
        .select()
        .from(broadcastDeliveries)
        .where(
          and(
            eq(broadcastDeliveries.organizationId, ctx.organizationId),
            eq(broadcastDeliveries.id, input.id),
            eq(broadcastDeliveries.campaignId, input.campaignId),
          ),
        )
        .limit(1);
      if (
        !row ||
        row.status !== "sending" ||
        row.leaseToken !== input.leaseToken ||
        !row.leaseExpiresAt
      ) {
        return {
          ok: false as const,
          outcome: "blocked" as const,
          code: "lease_invalid",
        };
      }
      if (row.leaseExpiresAt < laterDate(LEASE_MARGIN_MS)) {
        return {
          ok: false as const,
          outcome: "requeue" as const,
          code: "lease_margin_exhausted",
        };
      }

      const [campaign] = await ctx.tx
        .select()
        .from(broadcastCampaigns)
        .where(
          and(
            eq(broadcastCampaigns.organizationId, ctx.organizationId),
            eq(broadcastCampaigns.id, row.campaignId),
          ),
        )
        .limit(1);
      if (!campaign) {
        return {
          ok: false as const,
          outcome: "blocked" as const,
          code: "campaign_not_sending",
        };
      }

      const check = await checkDeliverySendable(campaign, row, ctx);
      if (!check.ok) {
        return {
          ok: false as const,
          outcome: check.outcome,
          code: check.code,
        };
      }

      let token: string;
      try {
        token = await signCampaignUnsubscribeToken(
          ctx.tx,
          {
            organizationId: ctx.organizationId,
            email: row.email,
            campaignId: campaign.id,
          },
          config.unsubscribeSecretEnv,
        );
      } catch {
        return {
          ok: false as const,
          outcome: "blocked" as const,
          code: "unsubscribe_secret_missing",
        };
      }

      const unsubscribeUrl = buildUnsubscribeUrl(config.publicUrl, token);
      if (!unsubscribeUrl) {
        return {
          ok: false as const,
          outcome: "blocked" as const,
          code: "public_url_not_configured",
        };
      }

      const headers = {
        "List-Unsubscribe": `<${unsubscribeUrl}>`,
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" as const,
      };
      const parsed = OutboundEmail.safeParse({
        from: check.fromEmail,
        to: row.email,
        ...(campaign.replyToEmail ? { replyTo: campaign.replyToEmail } : {}),
        subject: campaign.subject,
        text: buildEmailTextBody(campaign, unsubscribeUrl),
        html: buildEmailHtmlBody(campaign, unsubscribeUrl),
        inReplyTo: null,
        references: [],
        replyToProviderMessageId: null,
        idempotencyKey: `broadcast-${campaign.id}-${row.id}-a${row.attempts}`,
        headers,
      });
      if (!parsed.success) {
        return {
          ok: false as const,
          outcome: "blocked" as const,
          code: "invalid_message",
        };
      }

      return {
        ok: true as const,
        message: parsed.data,
        unsubscribeUrl,
        headers,
      };
    },
  });

  actions.register("broadcasts", {
    name: "broadcasts.delivery.finish",
    description:
      "Record the outcome of a claimed broadcast delivery and recalculate campaign counts.",
    permission: "broadcasts:mail",
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    personalAiCallable: false,
    input: FinishDelivery,
    output: z.strictObject({ recorded: z.boolean() }),
    authorize: requireDeliveryWorker,
    handler: async (input, ctx) => {
      // Canonical lock order: lock broadcast_campaigns FIRST, then broadcast_deliveries
      await loadCampaign(ctx, input.campaignId, true);
      const [row] = await ctx.tx
        .select()
        .from(broadcastDeliveries)
        .where(
          and(
            eq(broadcastDeliveries.organizationId, ctx.organizationId),
            eq(broadcastDeliveries.id, input.id),
            eq(broadcastDeliveries.campaignId, input.campaignId),
          ),
        )
        .for("update");
      if (!row) {
        throw new ActionError("NOT_FOUND", "Broadcast delivery not found");
      }
      if (row.status !== "sending" || row.leaseToken !== input.leaseToken) {
        throw new ActionError(
          "CONFLICT",
          "Broadcast delivery lease changed before completion",
        );
      }

      touchRecord(ctx, {
        module: "broadcasts",
        type: "delivery",
        id: row.id,
      });
      touchRecord(ctx, {
        module: "broadcasts",
        type: "campaign",
        id: row.campaignId,
      });

      const now = nowDate();
      if (input.outcome === "sent") {
        if (!input.receipt) {
          throw new ActionError("INVALID_INPUT", "Provider receipt required");
        }
        await ctx.tx
          .update(broadcastDeliveries)
          .set({
            status: "sent",
            providerMessageId: input.receipt.providerMessageId,
            sentAt: now,
            leaseToken: null,
            leaseExpiresAt: null,
            errorCode: null,
            errorMessage: null,
            updatedAt: now,
          })
          .where(
            and(
              eq(broadcastDeliveries.organizationId, ctx.organizationId),
              eq(broadcastDeliveries.id, row.id),
            ),
          );
      } else if (input.outcome === "requeue") {
        const nextAt = input.nextAttemptAt ? new Date(input.nextAttemptAt) : null;
        await ctx.tx
          .update(broadcastDeliveries)
          .set({
            status: "queued",
            leaseToken: null,
            leaseExpiresAt: null,
            nextAttemptAt: nextAt,
            errorCode: input.code
              ? sanitizeProviderCode(input.code, "requeued")
              : null,
            errorMessage: input.message ? input.message.slice(0, 1000) : null,
            updatedAt: now,
          })
          .where(
            and(
              eq(broadcastDeliveries.organizationId, ctx.organizationId),
              eq(broadcastDeliveries.id, row.id),
            ),
          );
      } else if (
        input.outcome === "failed" &&
        input.code !== "lease_expired_ambiguous" &&
        !input.code?.startsWith("ambiguous_") &&
        row.attempts < 3
      ) {
        const backoffMs = 30_000 * 2 ** Math.max(0, row.attempts - 1);
        await ctx.tx
          .update(broadcastDeliveries)
          .set({
            status: "queued",
            leaseToken: null,
            leaseExpiresAt: null,
            nextAttemptAt: laterDate(backoffMs),
            errorCode: sanitizeProviderCode(
              input.code,
              "transient_retry_pending",
            ),
            errorMessage: input.message ? input.message.slice(0, 1000) : null,
            updatedAt: now,
          })
          .where(
            and(
              eq(broadcastDeliveries.organizationId, ctx.organizationId),
              eq(broadcastDeliveries.id, row.id),
            ),
          );
      } else {
        const code = sanitizeProviderCode(input.code, input.outcome);
        await ctx.tx
          .update(broadcastDeliveries)
          .set({
            status: input.outcome,
            leaseToken: null,
            leaseExpiresAt: null,
            nextAttemptAt: null,
            errorCode: code,
            errorMessage: input.message ? input.message.slice(0, 1000) : null,
            updatedAt: now,
          })
          .where(
            and(
              eq(broadcastDeliveries.organizationId, ctx.organizationId),
              eq(broadcastDeliveries.id, row.id),
            ),
          );
      }

      await recalculateAndMaybeFinalizeCampaign(
        ctx,
        publish,
        row.campaignId,
        now,
      );
      return { recorded: true };
    },
  });
}

export async function runBroadcastsDeliveryOnce(
  platform: {
    runtime: Pick<ActionRuntime, "execute">;
    db: Db;
    ports: PortRegistry;
  },
  organizationId: string,
  options: { signal?: AbortSignal } = {},
): Promise<boolean> {
  if (await isSendBarrierActive(platform.db, organizationId)) {
    return false;
  }
  if (!hasEmailBulkPort(platform.ports)) return false;

  const principal: Principal = {
    organizationId,
    actor: { kind: "service", id: BROADCASTS_EMAIL_WORKER },
    permissions: ["broadcasts:mail"],
  };
  const call = (name: string, input: unknown) =>
    platform.runtime.execute(name, input, principal, randomUUID());

  if (!(await call("broadcasts.delivery.pending", {}))) {
    return false;
  }

  const { claim } = z
    .object({ claim: DeliveryClaim.nullable() })
    .parse(await call("broadcasts.delivery.claim", {}));
  if (!claim) {
    return true;
  }

  // Let transient DB errors propagate instead of turning them into terminal blocks.
  const settings = await readBroadcastsSettings(platform.db, organizationId);
  const auth = AuthorizeDeliveryResult.parse(
    await call("broadcasts.delivery.authorize", claim),
  );

  if (!auth.ok) {
    await call("broadcasts.delivery.finish", {
      ...claim,
      outcome: auth.outcome,
      code: auth.code,
    });
    return true;
  }

  if (!settings.emailApiKey) {
    await call("broadcasts.delivery.finish", {
      ...claim,
      outcome: "blocked",
      code: "sender_not_configured",
    });
    return true;
  }

  const sendSignal = buildBoundedSignal(options.signal);
  const deferKey = `${organizationId}:${claim.id}`;
  let dispatchResult: Awaited<ReturnType<typeof dispatchBulkEmail>>;
  try {
    let broadcastSenderId: string | undefined;
    try {
      const normalizedFrom = auth.message.from.trim().toLowerCase();
      const [matchedSender] = await platform.db
        .select({ id: coreSchema.emailSenders.id })
        .from(coreSchema.emailSenders)
        .where(
          and(
            eq(coreSchema.emailSenders.organizationId, organizationId),
            eq(coreSchema.emailSenders.mailLane, "broadcast_bulk"),
            sql`lower(${coreSchema.emailSenders.fromAddress}) = ${normalizedFrom}`,
          ),
        )
        .orderBy(
          sql`case when ${coreSchema.emailSenders.module} = 'broadcasts' and ${coreSchema.emailSenders.status} = 'active' then 0 when ${coreSchema.emailSenders.module} = 'broadcasts' then 1 when ${coreSchema.emailSenders.status} = 'active' then 2 else 3 end`,
        )
        .limit(1);
      broadcastSenderId = matchedSender?.id;
    } catch (lookupError) {
      throw new PreClaimDispatchError(
        lookupError instanceof Error
          ? lookupError.message
          : "Pre-claim broadcasts sender lookup failed",
      );
    }

    dispatchResult = await dispatchBulkEmail({
      db: platform.db,
      ports: platform.ports,
      organizationId,
      sourceModule: "broadcasts",
      sourceRecordId: claim.campaignId,
      mailLaneHint: "broadcast_bulk",
      ...(broadcastSenderId
        ? { senderId: broadcastSenderId }
        : { senderKey: "broadcasts:default" }),
      beforeClaimCheck: async (tx) => {
        const [campaign] = await tx
          .select()
          .from(broadcastCampaigns)
          .where(
            and(
              eq(broadcastCampaigns.organizationId, organizationId),
              eq(broadcastCampaigns.id, claim.campaignId),
            ),
          )
          .for("update");
        if (!campaign) {
          return { ok: false, reason: "campaign_not_sending" };
        }
        if (campaign.status === "paused") {
          return { ok: false, reason: "campaign_paused" };
        }
        if (campaign.status === "cancelled") {
          return { ok: false, reason: "campaign_cancelled" };
        }
        if (campaign.status !== "sending") {
          return { ok: false, reason: "campaign_not_sending" };
        }
        const [delivery] = await tx
          .select()
          .from(broadcastDeliveries)
          .where(
            and(
              eq(broadcastDeliveries.organizationId, organizationId),
              eq(broadcastDeliveries.id, claim.id),
              eq(broadcastDeliveries.campaignId, claim.campaignId),
            ),
          )
          .for("update");
        if (
          !delivery ||
          delivery.status !== "sending" ||
          delivery.leaseToken !== claim.leaseToken
        ) {
          return { ok: false, reason: "lease_invalid" };
        }
        const normalizedRecipient = normalizeEmail(delivery.email);
        const [suppressed] = await tx
          .select({ id: broadcastSuppressions.id })
          .from(broadcastSuppressions)
          .where(
            and(
              eq(broadcastSuppressions.organizationId, organizationId),
              eq(broadcastSuppressions.email, normalizedRecipient),
            ),
          )
          .limit(1);
        if (suppressed) {
          return { ok: false, reason: "suppressed" };
        }
        if (delivery.contactId) {
          const [contact] = await tx
            .select({
              email: contacts.email,
              attributes: contacts.attributes,
            })
            .from(contacts)
            .where(
              and(
                eq(contacts.organizationId, organizationId),
                eq(contacts.id, delivery.contactId),
              ),
            )
            .limit(1)
            .for("update");
          if (
            !contact ||
            normalizeEmail(contact.email ?? "") !== normalizedRecipient ||
            isContactOptedOut(
              (contact.attributes ?? {}) as Record<string, unknown>,
              campaign.audienceFilter?.requireEmailOptIn === true,
            )
          ) {
            return { ok: false, reason: "contact_opted_out" };
          }
        }
        return { ok: true };
      },
      credentials: { apiKey: settings.emailApiKey },
      message: {
        from: auth.message.from,
        ...(auth.message.replyTo !== undefined
          ? { replyTo: auth.message.replyTo }
          : {}),
        subject: auth.message.subject,
        text: auth.message.text,
        ...(auth.message.html !== undefined ? { html: auth.message.html } : {}),
        batchIdempotencyKey: `broadcast-batch-${claim.id}-a${claim.attempts}`,
        recipients: [
          {
            to: auth.message.to,
            idempotencyKey: auth.message.idempotencyKey,
            headers: auth.headers,
          },
        ],
      },
      signal: sendSignal,
    });
  } catch (error) {
    if (error instanceof PreClaimDispatchError) {
      const attempts = bumpBroadcastDeferCount(deferKey);
      if (attempts > MAX_BROADCAST_DEFER_ATTEMPTS) {
        broadcastDeferCounts.delete(deferKey);
        await call("broadcasts.delivery.finish", {
          ...claim,
          outcome: "blocked",
          code: "pre_claim_retry_limit",
        });
        return true;
      }
      await call("broadcasts.delivery.finish", {
        ...claim,
        outcome: "requeue",
        code: "pre_claim_error",
      });
      return false;
    }
    broadcastDeferCounts.delete(deferKey);
    const code = coded.safeParse(error);
    await call("broadcasts.delivery.finish", {
      ...claim,
      outcome: "failed",
      code: code.success
        ? `ambiguous_${sanitizeProviderCode(code.data.code, "dispatch_error")}`
        : "ambiguous_dispatch_error",
    });
    return true;
  }
  broadcastDeferCounts.delete(deferKey);

  const outcome = dispatchResult.results[0]?.outcome;
  if (!outcome) {
    await call("broadcasts.delivery.finish", {
      ...claim,
      outcome: "failed",
      code: "ambiguous_missing_dispatch_outcome",
    });
    return true;
  }

  if (outcome.status === "accepted") {
    await call("broadcasts.delivery.finish", {
      ...claim,
      outcome: "sent",
      receipt: {
        providerMessageId: outcome.providerMessageId,
        internetMessageId: outcome.internetMessageId,
        providerThreadId: outcome.providerThreadId,
      },
    });
    return true;
  }
  if (outcome.status === "blocked") {
    if (outcome.blockReason === "send_barrier") {
      await call("broadcasts.delivery.finish", {
        ...claim,
        outcome: "requeue",
        code: "send_barrier_active",
      });
      return false;
    }
    if (outcome.blockReason === "campaign_paused") {
      await call("broadcasts.delivery.finish", {
        ...claim,
        outcome: "requeue",
        code: "campaign_paused",
      });
      return false;
    }
    if (outcome.blockReason === "quota_exceeded") {
      await call("broadcasts.delivery.finish", {
        ...claim,
        outcome: "requeue",
        code: "quota_exceeded",
        nextAttemptAt: nextUtcMidnightIso(),
      });
      return false;
    }
    if (
      outcome.blockReason === "circuit_breaker" ||
      outcome.blockReason === "sender_not_active" ||
      outcome.blockReason === "dns_not_verified" ||
      outcome.blockReason === "adapter_unavailable"
    ) {
      await call("broadcasts.delivery.finish", {
        ...claim,
        outcome: "requeue",
        code: outcome.blockReason,
        nextAttemptAt: laterDate(5 * 60_000).toISOString(),
      });
      return false;
    }
    if (outcome.blockReason === "suppressed") {
      await call("broadcasts.delivery.finish", {
        ...claim,
        outcome: "suppressed",
        code: "suppressed",
      });
      return true;
    }
    if (outcome.blockReason === "contact_opted_out") {
      await call("broadcasts.delivery.finish", {
        ...claim,
        outcome: "suppressed",
        code: "contact_opted_out",
      });
      return true;
    }
    await call("broadcasts.delivery.finish", {
      ...claim,
      outcome: "blocked",
      code: outcome.blockReason,
    });
    return true;
  }
  if (outcome.status === "rejected") {
    if (outcome.code === "rate_limited") {
      await call("broadcasts.delivery.finish", {
        ...claim,
        outcome: "requeue",
        code: "rate_limited",
        nextAttemptAt: laterDate(60_000).toISOString(),
      });
      return false;
    }
    await call("broadcasts.delivery.finish", {
      ...claim,
      outcome: "rejected",
      code: outcome.code,
    });
    return true;
  }
  await call("broadcasts.delivery.finish", {
    ...claim,
    outcome: "failed",
    code: `ambiguous_${sanitizeProviderCode(outcome.errorCode, "uncertain")}`,
  });
  return true;
}

export async function nextBroadcastsWakeAt({
  db,
  organizationId,
  ports,
}: {
  db: Db;
  organizationId: string;
  ports: PortRegistry;
}): Promise<Date | null> {
  if (!hasEmailBulkPort(ports)) {
    return null;
  }
  if (!(await isAppEnabled(db, organizationId, "broadcasts"))) {
    return null;
  }
  if (await isSendBarrierActive(db, organizationId)) {
    return null;
  }

  const [scheduledRow] = await db
    .select({
      minScheduled: sql<Date | string | null>`min(${broadcastCampaigns.scheduledAt})`,
    })
    .from(broadcastCampaigns)
    .where(
      and(
        eq(broadcastCampaigns.organizationId, organizationId),
        eq(broadcastCampaigns.status, "scheduled"),
        isNotNull(broadcastCampaigns.scheduledAt),
      ),
    );

  const [queuedRow] = await db
    .select({
      minQueued: sql<Date | string | null>`min(coalesce(${broadcastDeliveries.nextAttemptAt}, ${broadcastDeliveries.createdAt}))`,
    })
    .from(broadcastDeliveries)
    .innerJoin(
      broadcastCampaigns,
      and(
        eq(
          broadcastCampaigns.organizationId,
          broadcastDeliveries.organizationId,
        ),
        eq(broadcastCampaigns.id, broadcastDeliveries.campaignId),
      ),
    )
    .where(
      and(
        eq(broadcastDeliveries.organizationId, organizationId),
        eq(broadcastDeliveries.status, "queued"),
        eq(broadcastCampaigns.status, "sending"),
      ),
    );

  const [leaseRow] = await db
    .select({
      minLease: sql<Date | string | null>`min(${broadcastDeliveries.leaseExpiresAt})`,
    })
    .from(broadcastDeliveries)
    .where(
      and(
        eq(broadcastDeliveries.organizationId, organizationId),
        eq(broadcastDeliveries.status, "sending"),
        isNotNull(broadcastDeliveries.leaseExpiresAt),
      ),
    );

  const candidates = [
    scheduledRow?.minScheduled,
    queuedRow?.minQueued,
    leaseRow?.minLease,
  ]
    .map((val) => {
      if (!val) return null;
      const d = val instanceof Date ? val : new Date(val);
      return Number.isNaN(d.getTime()) ? null : d;
    })
    .filter((d): d is Date => d !== null);

  if (candidates.length === 0) return null;
  let earliest = candidates[0]!;
  for (let i = 1; i < candidates.length; i += 1) {
    if (candidates[i]!.getTime() < earliest.getTime()) {
      earliest = candidates[i]!;
    }
  }
  return earliest;
}
