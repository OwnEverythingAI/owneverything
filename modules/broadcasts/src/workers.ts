import { randomUUID } from "node:crypto";
import {
  and,
  asc,
  count,
  eq,
  inArray,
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
  EmailDisplayName,
  EmailSendReceipt,
  ExecutionAuthorizationPort,
  OutboundEmail,
  type SegmentedRecipientCandidate,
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
  parseUnsubscribeSecrets,
  reconcileExpiredEmailDispatches,
  signUnsubscribeToken,
  touchRecord,
  workspaceRole,
  type ActionContext,
  type ActionRuntime,
  type Db,
  type DbExecutor,
  type EventBus,
  type PortRegistry,
  type Principal,
  type ServerPlugin,
} from "@owneverything/core";
import { openSenderSecret, resolveBroadcastsEncryptionKey } from "./credentials.ts";
import { BROADCASTS_EMAIL_WORKER } from "./index.ts";
import {
  broadcastAudiences,
  broadcastCampaigns,
  broadcastDeliveries,
  broadcastSenders,
  broadcastSuppressions,
  type FrozenBroadcastAudience,
} from "./schema.ts";
import {
  evaluateConsentEligibility,
  prepareSegmentationSnapshot,
} from "./segmentation.ts";
import {
  LEASE_MARGIN_MS,
  LEASE_MS,
  PROVIDER_CALL_TIMEOUT_MS,
  broadcastsConfiguration,
  computeCampaignDeliveryCounts,
  findBroadcastSenderForCampaign,
  isContactOptedOut,
  isRecipientSuppressed,
  isUnsubscribeSecretConfigured,
  laterDate,
  loadBroadcastSender,
  loadCampaign,
  loadConsentMapForEmails,
  loadSuppressedSetForEmails,
  normalizeEmail,
  nowDate,
  readBroadcastsSettings,
  resolveCampaignAudienceConfig,
  resolveCampaignDeliveryRecipientsInTx,
  snapshotCampaignDeliveriesInTx,
  type AudienceRow,
  type BroadcastsEventPublisher,
  type BroadcastsRolePermissions,
  type BroadcastsServerPluginConfig,
  type CampaignRow,
  type DeliveryRow,
  type SenderRow,
} from "./store.ts";
import {
  renderCampaignEmailForRecipient,
  renderSubjectLine,
  validateBroadcastSubdomain,
} from "./templates.ts";
import {
  buildPublicUnsubscribeUrl,
  buildUnsubscribeUrl,
  normalizePublicUrl,
  signCampaignUnsubscribeToken,
} from "./unsubscribe.ts";

export const MAX_BULK_BATCH_SIZE = 100;

export const DeliveryClaim = z.strictObject({
  id: z.uuid(),
  campaignId: z.uuid(),
  leaseToken: z.uuid(),
  attempts: z.number().int().positive(),
});
export type DeliveryClaim = z.infer<typeof DeliveryClaim>;

export const ClaimedBatchDelivery = z.strictObject({
  id: z.uuid(),
  campaignId: z.uuid(),
  contactId: z.uuid().nullable(),
  email: z.string(),
  consentRecordId: z.uuid().nullable(),
  variablesJson: z.record(z.string(), z.string()),
  leaseToken: z.uuid(),
  attempts: z.number().int().positive(),
  idempotencyKey: z.string(),
});
export type ClaimedBatchDelivery = z.infer<typeof ClaimedBatchDelivery>;

export const DeliveryBatchClaim = z.strictObject({
  campaignId: z.uuid(),
  audienceId: z.uuid().nullable(),
  broadcastSenderId: z.uuid().nullable(),
  coreEmailSenderId: z.uuid().nullable(),
  fromEmail: z.string(),
  fromName: EmailDisplayName.nullable().optional(),
  replyToEmail: z.string().nullable(),
  subjectTemplate: z.string(),
  renderedSubject: z.string(),
  previewText: z.string().nullable(),
  bodyMarkdown: z.string(),
  bodyText: z.string().nullable(),
  bodyHtml: z.string().nullable(),
  requireDoubleOptIn: z.boolean(),
  requireLegacyOptIn: z.boolean(),
  topicKey: z.string(),
  captureFormSlugs: z.array(z.string()),
  batchIdempotencyKey: z.string(),
  deliveries: z.array(ClaimedBatchDelivery).min(1).max(MAX_BULK_BATCH_SIZE),
});
export type DeliveryBatchClaim = z.infer<typeof DeliveryBatchClaim>;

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

export const FinishDelivery = DeliveryClaim.extend({
  outcome: z.enum([
    "sent",
    "suppressed",
    "bounced",
    "rejected",
    "failed",
    "blocked",
    "requeue",
  ]),
  dispatchId: z.uuid().nullable().optional(),
  receipt: EmailSendReceipt.optional(),
  code: z.string().max(200).optional(),
  message: z.string().max(1000).optional(),
  nextAttemptAt: z.iso.datetime().optional(),
});

export const FinishDeliveryBatchItem = z.strictObject({
  id: z.uuid(),
  leaseToken: z.uuid(),
  outcome: z.enum([
    "sent",
    "suppressed",
    "bounced",
    "rejected",
    "failed",
    "blocked",
    "requeue",
  ]),
  dispatchId: z.uuid().nullable().optional(),
  receipt: EmailSendReceipt.optional(),
  code: z.string().max(200).optional(),
  message: z.string().max(1000).optional(),
  nextAttemptAt: z.iso.datetime().optional(),
});

export const FinishDeliveryBatch = z.strictObject({
  campaignId: z.uuid(),
  broadcastSenderId: z.uuid().nullable().optional(),
  items: z.array(FinishDeliveryBatchItem).min(1).max(MAX_BULK_BATCH_SIZE),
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

export async function recalculateAndMaybeFinalizeCampaign(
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
  const awaitingSnapshot =
    campaign.audienceId !== null && campaign.audienceSnapshotJson === null;
  const allDone =
    campaign.status === "sending" &&
    !awaitingSnapshot &&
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
      complainedCount: counts.complainedCount,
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

async function resolveRegisteredSenderContext(
  tx: DbExecutor,
  organizationId: string,
  campaign: CampaignRow,
  settings: Awaited<ReturnType<typeof broadcastsConfiguration>>,
  config: BroadcastsServerPluginConfig,
): Promise<{
  sender: SenderRow | null;
  coreSenderId: string | null;
  fromEmail: string | null;
  replyToEmail: string | null;
  blockOutcome?: "requeue" | "blocked";
  blockCode?: string;
}> {
  let sender: SenderRow | null = null;
  if (campaign.broadcastSenderId) {
    const [foundSender] = await tx
      .select()
      .from(broadcastSenders)
      .where(
        and(
          eq(broadcastSenders.organizationId, organizationId),
          eq(broadcastSenders.id, campaign.broadcastSenderId),
        ),
      )
      .limit(1);
    sender = foundSender ?? null;
    if (!sender) {
      return {
        sender: null,
        coreSenderId: null,
        fromEmail: null,
        replyToEmail: campaign.replyToEmail,
        blockOutcome: "blocked",
        blockCode: campaign.executionAuthorizationId
          ? "sender_authorization_mismatch"
          : "sender_not_configured",
      };
    }
    if (
      campaign.executionAuthorizationId &&
      campaign.fromEmail &&
      normalizeEmail(sender.fromAddress) !== normalizeEmail(campaign.fromEmail)
    ) {
      return {
        sender,
        coreSenderId: sender.emailSenderId,
        fromEmail: sender.fromAddress,
        replyToEmail: campaign.replyToEmail ?? sender.replyTo,
        blockOutcome: "blocked",
        blockCode: "sender_authorization_mismatch",
      };
    }
  } else {
    // When executionAuthorizationId is pinned, never swap to a mutated workspace defaultFromEmail.
    const candidateFrom = campaign.executionAuthorizationId
      ? campaign.fromEmail
      : (campaign.fromEmail ?? settings.defaultFromEmail);
    if (candidateFrom) {
      sender = await findBroadcastSenderForCampaign(
        tx,
        organizationId,
        {
          broadcastSenderId: campaign.broadcastSenderId,
          fromEmail: candidateFrom,
        },
      );
    }
  }

  if (!sender) {
    const fromEmail = campaign.executionAuthorizationId
      ? campaign.fromEmail
      : (campaign.fromEmail ?? settings.defaultFromEmail);
    if (
      !fromEmail ||
      !EmailAddress.safeParse(fromEmail).success ||
      !settings.hasEmailApiKey
    ) {
      return {
        sender: null,
        coreSenderId: null,
        fromEmail: null,
        replyToEmail: campaign.replyToEmail,
        blockOutcome: "blocked",
        blockCode: campaign.executionAuthorizationId
          ? "sender_authorization_mismatch"
          : "sender_not_configured",
      };
    }
    const normalizedFrom = fromEmail.trim().toLowerCase();
    const [matchedCore] = await tx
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
    return {
      sender: null,
      coreSenderId: matchedCore?.id ?? null,
      fromEmail,
      replyToEmail: campaign.replyToEmail,
    };
  }

  if (sender.circuitBreakerPaused || sender.status === "paused_circuit_breaker") {
    return {
      sender,
      coreSenderId: sender.emailSenderId,
      fromEmail: sender.fromAddress,
      replyToEmail: campaign.replyToEmail ?? sender.replyTo,
      blockOutcome: "requeue",
      blockCode: "circuit_breaker",
    };
  }
  if (sender.status === "disabled") {
    return {
      sender,
      coreSenderId: sender.emailSenderId,
      fromEmail: sender.fromAddress,
      replyToEmail: campaign.replyToEmail ?? sender.replyTo,
      blockOutcome: "blocked",
      blockCode: "sender_not_active",
    };
  }
  if (sender.status !== "active" || sender.dnsStatusJson?.ok !== true) {
    return {
      sender,
      coreSenderId: sender.emailSenderId,
      fromEmail: sender.fromAddress,
      replyToEmail: campaign.replyToEmail ?? sender.replyTo,
      blockOutcome: "requeue",
      blockCode: "dns_not_verified",
    };
  }
  if (!validateBroadcastSubdomain(sender.fromAddress).ok) {
    return {
      sender,
      coreSenderId: sender.emailSenderId,
      fromEmail: sender.fromAddress,
      replyToEmail: campaign.replyToEmail ?? sender.replyTo,
      blockOutcome: "blocked",
      blockCode: "root_domain_rejected",
    };
  }

  const [coreSender] = await tx
    .select()
    .from(coreSchema.emailSenders)
    .where(
      and(
        eq(coreSchema.emailSenders.organizationId, organizationId),
        eq(coreSchema.emailSenders.id, sender.emailSenderId),
      ),
    )
    .limit(1);

  if (!coreSender || coreSender.status === "paused_circuit_breaker") {
    return {
      sender,
      coreSenderId: sender.emailSenderId,
      fromEmail: sender.fromAddress,
      replyToEmail: campaign.replyToEmail ?? sender.replyTo,
      blockOutcome: "requeue",
      blockCode: "circuit_breaker",
    };
  }
  if (coreSender.status !== "active") {
    return {
      sender,
      coreSenderId: sender.emailSenderId,
      fromEmail: sender.fromAddress,
      replyToEmail: campaign.replyToEmail ?? sender.replyTo,
      blockOutcome: "requeue",
      blockCode:
        coreSender.status === "pending_dns"
          ? "dns_not_verified"
          : "sender_not_active",
    };
  }

  let hasApiKey = Boolean(sender.apiKeyEncrypted) || settings.hasEmailApiKey;
  if (sender.apiKeyEncrypted) {
    try {
      const key = resolveBroadcastsEncryptionKey(config.encryptionKey);
      const opened = openSenderSecret(
        sender.apiKeyEncrypted,
        key,
        organizationId,
        sender.id,
        sender.credentialVersion,
        "api_key",
      );
      hasApiKey = opened.trim().length > 0;
    } catch {
      hasApiKey = false;
    }
  }
  if (!hasApiKey) {
    return {
      sender,
      coreSenderId: sender.emailSenderId,
      fromEmail: sender.fromAddress,
      replyToEmail: campaign.replyToEmail ?? sender.replyTo,
      blockOutcome: "blocked",
      blockCode: "sender_not_configured",
    };
  }

  return {
    sender,
    coreSenderId: sender.emailSenderId,
    fromEmail: sender.fromAddress,
    replyToEmail: campaign.replyToEmail ?? sender.replyTo,
  };
}

async function resolvePublicOrLegacyUnsubscribeUrl(
  db: DbExecutor,
  organizationId: string,
  campaign: CampaignRow,
  email: string,
  hasRegisteredSender: boolean,
  config: BroadcastsServerPluginConfig,
): Promise<{ ok: true; url: string } | { ok: false; code: string }> {
  const normalizedBase = normalizePublicUrl(config.publicUrl);
  if (!normalizedBase) {
    return { ok: false, code: "public_url_not_configured" };
  }

  const explicitEnvRing =
    config.unsubscribeSecret ?? process.env["OWNEVERYTHING_UNSUBSCRIBE_SECRET"];
  const explicitEnvOk = Boolean(parseUnsubscribeSecrets(explicitEnvRing));
  const configEnvRingOk = Boolean(
    parseUnsubscribeSecrets(config.unsubscribeSecretEnv),
  );

  const preferPublicEndpoint =
    explicitEnvOk ||
    hasRegisteredSender ||
    campaign.broadcastSenderId !== null ||
    campaign.audienceId !== null;

  if (preferPublicEndpoint) {
    const ringSecret = explicitEnvOk
      ? explicitEnvRing!
      : configEnvRingOk
        ? config.unsubscribeSecretEnv!
        : null;

    if (ringSecret) {
      try {
        const token = signUnsubscribeToken(
          {
            organizationId,
            subject: normalizeEmail(email),
            kind: "address",
            scope: "marketing_all",
            campaignId: campaign.id,
          },
          ringSecret,
        );
        const url = buildPublicUnsubscribeUrl(config.publicUrl, token);
        if (url) {
          return { ok: true, url };
        }
      } catch {
        // Fallback below if ring parsing unexpectedly fails
      }
    }
  }

  try {
    const token = await signCampaignUnsubscribeToken(
      db,
      {
        organizationId,
        email,
        campaignId: campaign.id,
      },
      config.unsubscribeSecret ?? config.unsubscribeSecretEnv,
    );
    const url = buildUnsubscribeUrl(config.publicUrl, token);
    if (!url) {
      return { ok: false, code: "public_url_not_configured" };
    }
    return { ok: true, url };
  } catch {
    return { ok: false, code: "unsubscribe_secret_missing" };
  }
}

async function applyDeliveryOutcomeUpdate(
  tx: DbExecutor,
  organizationId: string,
  row: DeliveryRow,
  input: z.infer<typeof FinishDeliveryBatchItem>,
  now: Date,
): Promise<boolean> {
  let sentIncremented = false;
  if (input.outcome === "sent") {
    if (!input.receipt) {
      throw new ActionError("INVALID_INPUT", "Provider receipt required");
    }
    await tx
      .update(broadcastDeliveries)
      .set({
        status: "sent",
        dispatchId: input.dispatchId ?? row.dispatchId,
        providerMessageId: input.receipt.providerMessageId,
        internetMessageId: input.receipt.internetMessageId ?? null,
        sentAt: now,
        leaseToken: null,
        leaseExpiresAt: null,
        errorCode: null,
        errorMessage: null,
        updatedAt: now,
      })
      .where(
        and(
          eq(broadcastDeliveries.organizationId, organizationId),
          eq(broadcastDeliveries.id, row.id),
        ),
      );
    sentIncremented = true;
  } else if (input.outcome === "requeue") {
    const nextAt = input.nextAttemptAt ? new Date(input.nextAttemptAt) : null;
    await tx
      .update(broadcastDeliveries)
      .set({
        status: "queued",
        ...(input.dispatchId !== undefined
          ? { dispatchId: input.dispatchId }
          : {}),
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
          eq(broadcastDeliveries.organizationId, organizationId),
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
    await tx
      .update(broadcastDeliveries)
      .set({
        status: "queued",
        ...(input.dispatchId !== undefined
          ? { dispatchId: input.dispatchId }
          : {}),
        leaseToken: null,
        leaseExpiresAt: null,
        nextAttemptAt: laterDate(backoffMs),
        errorCode: sanitizeProviderCode(input.code, "transient_retry_pending"),
        errorMessage: input.message ? input.message.slice(0, 1000) : null,
        updatedAt: now,
      })
      .where(
        and(
          eq(broadcastDeliveries.organizationId, organizationId),
          eq(broadcastDeliveries.id, row.id),
        ),
      );
  } else {
    const code = sanitizeProviderCode(input.code, input.outcome);
    await tx
      .update(broadcastDeliveries)
      .set({
        status: input.outcome,
        ...(input.dispatchId !== undefined
          ? { dispatchId: input.dispatchId }
          : {}),
        leaseToken: null,
        leaseExpiresAt: null,
        nextAttemptAt: null,
        errorCode: code,
        errorMessage: input.message ? input.message.slice(0, 1000) : null,
        updatedAt: now,
      })
      .where(
        and(
          eq(broadcastDeliveries.organizationId, organizationId),
          eq(broadcastDeliveries.id, row.id),
        ),
      );
  }
  return sentIncremented;
}

export function installBroadcastsWorkerActions(
  { actions, ports }: Pick<Parameters<ServerPlugin["install"]>[0], "actions" | "ports">,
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

  async function checkCampaignSendableInTx(
    campaign: CampaignRow,
    delivery: DeliveryRow | null,
    ctx: ActionContext,
    settings: Awaited<ReturnType<typeof broadcastsConfiguration>>,
    options?: { readOnly?: boolean },
  ): Promise<
    | {
        ok: true;
        fromEmail: string;
        fromName: string | null;
        replyToEmail: string | null;
        sender: SenderRow | null;
        coreSenderId: string | null;
      }
    | {
        ok: false;
        outcome: "blocked" | "requeue";
        code: string;
      }
  > {
    if (!(await isAppEnabled(ctx.tx, ctx.organizationId, "broadcasts"))) {
      return { ok: false, outcome: "blocked", code: "app_disabled" };
    }
    if (await isSendBarrierActive(ctx.tx, ctx.organizationId)) {
      return { ok: false, outcome: "requeue", code: "send_barrier_active" };
    }
    if (
      campaign.status === "paused" ||
      campaign.status === "paused_circuit_breaker" ||
      campaign.status === "paused_policy_revoked"
    ) {
      return {
        ok: false,
        outcome: "requeue",
        code:
          campaign.status === "paused_circuit_breaker"
            ? "circuit_breaker"
            : campaign.status === "paused_policy_revoked"
              ? "policy_revoked"
              : "campaign_paused",
      };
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
      delivery?.attemptedByActorKind ??
      campaign.createdByActorKind;
    const senderId =
      campaign.sentByActorId ??
      delivery?.attemptedByActorId ??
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

    let verifiedBasis: string | null = null;
    let verifiedFactsJson: Readonly<Record<string, unknown>> | null = null;
    if (campaign.executionAuthorizationId && !options?.readOnly) {
      const authPort = ports.get(ExecutionAuthorizationPort);
      if (!authPort) {
        return {
          ok: false,
          outcome: "blocked",
          code: "authorization_port_unavailable",
        };
      }
      const authRes = await authPort.verifyInTx(ctx.tx, {
        organizationId: ctx.organizationId,
        executionAuthorizationId: campaign.executionAuthorizationId,
        expectedActions: [
          "broadcasts.campaign.schedule",
          "broadcasts.campaign.send",
          "broadcasts.campaign.resume",
        ],
        expectedTargetRecordRef: {
          module: "broadcasts",
          type: "campaign",
          id: campaign.id,
        },
        requireUnpausedGrant: true,
      });
      if (!authRes.ok) {
        if (authRes.policyRevoked) {
          const nowPause = nowDate();
          const nextVersion = campaign.version + 1;
          await ctx.tx
            .update(broadcastCampaigns)
            .set({
              status: "paused_policy_revoked",
              pausedAt: campaign.pausedAt ?? nowPause,
              version: nextVersion,
              updatedAt: nowPause,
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
              status: "paused_policy_revoked",
              version: nextVersion,
            },
            ctx,
          );
          return { ok: false, outcome: "requeue", code: "policy_revoked" };
        }
        return {
          ok: false,
          outcome: "blocked",
          code: "authorization_revoked",
        };
      }
      verifiedBasis = authRes.basis;
      verifiedFactsJson = authRes.factsJson ?? null;
    }
    if (!normalizePublicUrl(config.publicUrl)) {
      return {
        ok: false,
        outcome: "blocked",
        code: "public_url_not_configured",
      };
    }

    const hasUnsubSecret =
      Boolean(parseUnsubscribeSecrets(config.unsubscribeSecret)) ||
      (await isUnsubscribeSecretConfigured(
        ctx.tx,
        ctx.organizationId,
        config.unsubscribeSecretEnv,
      ));
    if (!hasUnsubSecret) {
      return {
        ok: false,
        outcome: "blocked",
        code: "unsubscribe_secret_missing",
      };
    }

    const senderCtx = await resolveRegisteredSenderContext(
      ctx.tx,
      ctx.organizationId,
      campaign,
      settings,
      config,
    );
    const authorizedSenderId =
      (verifiedBasis === "policy_grant" || verifiedBasis === "veto_elapsed") &&
      verifiedFactsJson?.["senderId"] != null
        ? String(verifiedFactsJson["senderId"])
        : null;
    if (
      authorizedSenderId !== null &&
      (senderCtx.sender?.id ?? campaign.broadcastSenderId ?? null) !==
        authorizedSenderId
    ) {
      if (!options?.readOnly) {
        const nowPause = nowDate();
        const nextVersion = campaign.version + 1;
        await ctx.tx
          .update(broadcastCampaigns)
          .set({
            status: "paused_policy_revoked",
            pausedAt: campaign.pausedAt ?? nowPause,
            version: nextVersion,
            updatedAt: nowPause,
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
            status: "paused_policy_revoked",
            version: nextVersion,
          },
          ctx,
        );
        return { ok: false, outcome: "requeue", code: "policy_revoked" };
      }
      return { ok: false, outcome: "blocked", code: "policy_revoked" };
    }
    if (
      campaign.executionAuthorizationId &&
      !options?.readOnly &&
      (senderCtx.blockCode === "sender_authorization_mismatch" ||
        senderCtx.blockCode === "sender_not_active")
    ) {
      const nowPause = nowDate();
      const nextVersion = campaign.version + 1;
      await ctx.tx
        .update(broadcastCampaigns)
        .set({
          status: "paused_policy_revoked",
          pausedAt: campaign.pausedAt ?? nowPause,
          version: nextVersion,
          updatedAt: nowPause,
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
          status: "paused_policy_revoked",
          version: nextVersion,
        },
        ctx,
      );
      return { ok: false, outcome: "requeue", code: "policy_revoked" };
    }
    if (senderCtx.blockOutcome && senderCtx.blockCode) {
      return {
        ok: false,
        outcome: senderCtx.blockOutcome,
        code: senderCtx.blockCode,
      };
    }
    if (!senderCtx.fromEmail) {
      return {
        ok: false,
        outcome: "blocked",
        code: "sender_not_configured",
      };
    }

    const rawFromName = campaign.fromName ?? settings.defaultFromName;
    const parsedFromName = rawFromName
      ? EmailDisplayName.safeParse(rawFromName)
      : null;
    const fromName = parsedFromName?.success ? parsedFromName.data : null;

    return {
      ok: true,
      fromEmail: senderCtx.fromEmail,
      fromName,
      replyToEmail: senderCtx.replyToEmail,
      sender: senderCtx.sender,
      coreSenderId: senderCtx.coreSenderId,
    };
  }

  async function checkRecipientSendableInTx(
    campaign: CampaignRow,
    audience: FrozenBroadcastAudience | AudienceRow | null,
    delivery: DeliveryRow,
    ctx: ActionContext,
    suppressedEmails: ReadonlySet<string>,
    consentMap: ReadonlyMap<
      string,
      readonly {
        id: string;
        topicKey: string;
        status: "confirmed" | "revoked";
        sourceModule: string | null;
        consentSource: string;
      }[]
    >,
  ): Promise<
    | { ok: true }
    | { ok: false; outcome: "suppressed"; code: string }
  > {
    const normalizedRecipient = normalizeEmail(delivery.email);
    const suppressed = suppressedEmails.has(normalizedRecipient);
    const consentRecords = consentMap.get(normalizedRecipient) ?? [];

    if (audience) {
      const consentEval = evaluateConsentEligibility({
        topicKey: audience.topicKey,
        captureFormSlugs: audience.captureFormSlugs ?? [],
        requireDoubleOptIn: audience.requireDoubleOptIn,
        suppressed,
        consentRecords,
      });
      if (!consentEval.eligible) {
        return {
          ok: false,
          outcome: "suppressed",
          code: consentEval.reason,
        };
      }
    } else {
      const consentEval = evaluateConsentEligibility({
        topicKey: campaign.topicKey,
        captureFormSlugs: [],
        requireDoubleOptIn: false,
        suppressed,
        consentRecords,
      });
      if (!consentEval.eligible) {
        return {
          ok: false,
          outcome: "suppressed",
          code: consentEval.reason,
        };
      }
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
        normalizeEmail(contact.email ?? "") !== normalizedRecipient ||
        isContactOptedOut(
          attrs,
          campaign.audienceId === null &&
            campaign.audienceFilter?.requireEmailOptIn === true,
        )
      ) {
        return { ok: false, outcome: "suppressed", code: "contact_opted_out" };
      }
    }

    return { ok: true };
  }

  async function checkDeliverySendable(
    campaign: CampaignRow,
    delivery: DeliveryRow,
    ctx: ActionContext,
    options?: { readOnly?: boolean },
  ): Promise<
    | {
        ok: true;
        fromEmail: string;
        fromName: string | null;
        replyToEmail: string | null;
      }
    | {
        ok: false;
        outcome: "suppressed" | "blocked" | "requeue";
        code: string;
      }
  > {
    const settings = await broadcastsConfiguration(ctx.tx, ctx.organizationId);
    const campaignCheck = await checkCampaignSendableInTx(
      campaign,
      delivery,
      ctx,
      settings,
      options,
    );
    if (!campaignCheck.ok) {
      return campaignCheck;
    }
    const audience = await resolveCampaignAudienceConfig(
      ctx.tx,
      ctx.organizationId,
      campaign,
    );
    const normalizedRecipient = normalizeEmail(delivery.email);
    const suppressed = await isRecipientSuppressed(
      ctx.tx,
      ctx.organizationId,
      normalizedRecipient,
    );
    const consentMap = await loadConsentMapForEmails(
      ctx.tx,
      ctx.organizationId,
      [normalizedRecipient],
    );
    const suppressedSet = new Set<string>();
    if (suppressed) suppressedSet.add(normalizedRecipient);

    const recipientCheck = await checkRecipientSendableInTx(
      campaign,
      audience,
      delivery,
      ctx,
      suppressedSet,
      consentMap,
    );
    if (!recipientCheck.ok) {
      return recipientCheck;
    }
    return {
      ok: true,
      fromEmail: campaignCheck.fromEmail,
      fromName: campaignCheck.fromName,
      replyToEmail: campaignCheck.replyToEmail,
    };
  }

  async function expireStaleLeasesAndSyncDispatchesInTx(
    ctx: ActionContext,
    now: Date,
  ): Promise<boolean> {
    const sendingRows = await ctx.tx
      .select()
      .from(broadcastDeliveries)
      .where(
        and(
          eq(broadcastDeliveries.organizationId, ctx.organizationId),
          eq(broadcastDeliveries.status, "sending"),
        ),
      )
      .limit(100);

    if (sendingRows.length === 0) return false;

    let anySettled = false;

    const idempotencyKeys = sendingRows.map(
      (r) => `broadcast-${r.campaignId}-${r.id}-a${r.attempts}`,
    );
    const dispatches =
      idempotencyKeys.length > 0
        ? await ctx.tx
            .select()
            .from(coreSchema.emailDispatches)
            .where(
              and(
                eq(coreSchema.emailDispatches.organizationId, ctx.organizationId),
                inArray(coreSchema.emailDispatches.idempotencyKey, idempotencyKeys),
              ),
            )
        : [];
    const dispatchByKey = new Map(dispatches.map((d) => [d.idempotencyKey, d]));

    const toSettleByCampaign = new Map<
      string,
      Array<{
        delivery: DeliveryRow;
        dispatch: (typeof dispatches)[number] | null;
      }>
    >();
    for (const row of sendingRows) {
      const key = `broadcast-${row.campaignId}-${row.id}-a${row.attempts}`;
      const dispatch = dispatchByKey.get(key) ?? null;
      const dispatchSettled =
        dispatch !== null && dispatch.status !== "claimed";
      const leaseExpired = Boolean(row.leaseExpiresAt && row.leaseExpiresAt < now);
      if (!dispatchSettled && !leaseExpired) continue;

      const list = toSettleByCampaign.get(row.campaignId);
      if (list) list.push({ delivery: row, dispatch });
      else toSettleByCampaign.set(row.campaignId, [{ delivery: row, dispatch }]);
    }

    for (const campaignId of [...toSettleByCampaign.keys()].sort()) {
      const campaign = await loadCampaign(ctx, campaignId, true);
      let settledAny = false;
      let sentForCampaign = 0;

      const items = [...toSettleByCampaign.get(campaignId)!].sort((a, b) =>
        a.delivery.id.localeCompare(b.delivery.id),
      );

      for (const { delivery, dispatch } of items) {
        const [locked] = await ctx.tx
          .select()
          .from(broadcastDeliveries)
          .where(
            and(
              eq(broadcastDeliveries.organizationId, ctx.organizationId),
              eq(broadcastDeliveries.id, delivery.id),
            ),
          )
          .for("update");
        if (!locked || locked.status !== "sending") continue;

        touchRecord(ctx, {
          module: "broadcasts",
          type: "delivery",
          id: locked.id,
        });

        if (dispatch && dispatch.status === "accepted") {
          await ctx.tx
            .update(broadcastDeliveries)
            .set({
              status: "sent",
              dispatchId: dispatch.id,
              providerMessageId: dispatch.providerMessageId,
              internetMessageId: dispatch.internetMessageId,
              sentAt: dispatch.completedAt ?? now,
              leaseToken: null,
              leaseExpiresAt: null,
              errorCode: null,
              errorMessage: null,
              updatedAt: now,
            })
            .where(
              and(
                eq(broadcastDeliveries.organizationId, ctx.organizationId),
                eq(broadcastDeliveries.id, locked.id),
              ),
            );
          sentForCampaign += 1;
          settledAny = true;
        } else if (dispatch && dispatch.status === "rejected") {
          if (dispatch.errorCode === "rate_limited") {
            await ctx.tx
              .update(broadcastDeliveries)
              .set({
                status: "queued",
                dispatchId: dispatch.id,
                leaseToken: null,
                leaseExpiresAt: null,
                nextAttemptAt: laterDate(60_000),
                errorCode: "rate_limited",
                updatedAt: now,
              })
              .where(
                and(
                  eq(broadcastDeliveries.organizationId, ctx.organizationId),
                  eq(broadcastDeliveries.id, locked.id),
                ),
              );
          } else {
            await ctx.tx
              .update(broadcastDeliveries)
              .set({
                status: "rejected",
                dispatchId: dispatch.id,
                leaseToken: null,
                leaseExpiresAt: null,
                nextAttemptAt: null,
                errorCode: sanitizeProviderCode(
                  dispatch.errorCode ?? undefined,
                  "rejected",
                ),
                updatedAt: now,
              })
              .where(
                and(
                  eq(broadcastDeliveries.organizationId, ctx.organizationId),
                  eq(broadcastDeliveries.id, locked.id),
                ),
              );
          }
          settledAny = true;
        } else if (dispatch && dispatch.status === "blocked") {
          const reason = dispatch.blockReason ?? "blocked";
          if (
            reason === "suppressed" ||
            reason === "contact_opted_out" ||
            reason === "consent_revoked" ||
            reason === "consent_not_confirmed"
          ) {
            await ctx.tx
              .update(broadcastDeliveries)
              .set({
                status: "suppressed",
                dispatchId: dispatch.id,
                leaseToken: null,
                leaseExpiresAt: null,
                nextAttemptAt: null,
                errorCode: reason,
                updatedAt: now,
              })
              .where(
                and(
                  eq(broadcastDeliveries.organizationId, ctx.organizationId),
                  eq(broadcastDeliveries.id, locked.id),
                ),
              );
          } else if (
            reason === "send_barrier" ||
            reason === "campaign_paused" ||
            reason === "policy_revoked" ||
            reason === "quota_exceeded" ||
            reason === "circuit_breaker" ||
            reason === "rate_limited"
          ) {
            await ctx.tx
              .update(broadcastDeliveries)
              .set({
                status: "queued",
                dispatchId: dispatch.id,
                leaseToken: null,
                leaseExpiresAt: null,
                nextAttemptAt:
                  reason === "quota_exceeded"
                    ? new Date(nextUtcMidnightIso(now))
                    : laterDate(60_000),
                errorCode: sanitizeProviderCode(reason, "requeued"),
                updatedAt: now,
              })
              .where(
                and(
                  eq(broadcastDeliveries.organizationId, ctx.organizationId),
                  eq(broadcastDeliveries.id, locked.id),
                ),
              );
          } else {
            await ctx.tx
              .update(broadcastDeliveries)
              .set({
                status: "blocked",
                dispatchId: dispatch.id,
                leaseToken: null,
                leaseExpiresAt: null,
                nextAttemptAt: null,
                errorCode: sanitizeProviderCode(reason, "blocked"),
                updatedAt: now,
              })
              .where(
                and(
                  eq(broadcastDeliveries.organizationId, ctx.organizationId),
                  eq(broadcastDeliveries.id, locked.id),
                ),
              );
          }
          settledAny = true;
        } else {
          const ambiguousCode = dispatch?.errorCode
            ? `ambiguous_${sanitizeProviderCode(dispatch.errorCode, "uncertain")}`
            : "lease_expired_ambiguous";
          await ctx.tx
            .update(broadcastDeliveries)
            .set({
              status: "failed",
              ...(dispatch ? { dispatchId: dispatch.id } : {}),
              leaseToken: null,
              leaseExpiresAt: null,
              nextAttemptAt: null,
              errorCode: ambiguousCode,
              errorMessage: "Delivery lease expired before completion",
              updatedAt: now,
            })
            .where(
              and(
                eq(broadcastDeliveries.organizationId, ctx.organizationId),
                eq(broadcastDeliveries.id, locked.id),
              ),
            );
          settledAny = true;
        }
      }

      if (sentForCampaign > 0 && campaign.broadcastSenderId) {
        await ctx.tx
          .update(broadcastSenders)
          .set({
            sentCountTotal: sql`${broadcastSenders.sentCountTotal} + ${sentForCampaign}`,
            updatedAt: now,
          })
          .where(
            and(
              eq(broadcastSenders.organizationId, ctx.organizationId),
              eq(broadcastSenders.id, campaign.broadcastSenderId),
            ),
          );
      }

      if (settledAny) {
        anySettled = true;
        touchRecord(ctx, {
          module: "broadcasts",
          type: "campaign",
          id: campaignId,
        });
        await recalculateAndMaybeFinalizeCampaign(ctx, publish, campaignId, now);
      }
    }
    return anySettled;
  }

  async function promoteDueScheduledCampaignsInTx(
    ctx: ActionContext,
    now: Date,
  ): Promise<boolean> {
    let anyPromoted = false;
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

      // Segmented audienceId campaigns wait for out-of-tx pre-snapshot before promoting
      if (campaign.audienceId !== null && campaign.audienceSnapshotJson === null) {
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

      let verifiedBasis: string | null = null;
      let verifiedFactsJson: Readonly<Record<string, unknown>> | null = null;
      if (campaign.executionAuthorizationId) {
        const authPort = ports.get(ExecutionAuthorizationPort);
        if (!authPort) {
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
        const authRes = await authPort.verifyInTx(ctx.tx, {
          organizationId: ctx.organizationId,
          executionAuthorizationId: campaign.executionAuthorizationId,
          expectedActions: [
            "broadcasts.campaign.schedule",
            "broadcasts.campaign.send",
            "broadcasts.campaign.resume",
          ],
          expectedTargetRecordRef: {
            module: "broadcasts",
            type: "campaign",
            id: campaign.id,
          },
          requireUnpausedGrant: true,
        });
        if (!authRes.ok) {
          const nextPausedStatus = authRes.policyRevoked
            ? ("paused_policy_revoked" as const)
            : ("paused" as const);
          const nextVersion = campaign.version + 1;
          await ctx.tx
            .update(broadcastCampaigns)
            .set({
              status: nextPausedStatus,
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
              status: nextPausedStatus,
              version: nextVersion,
            },
            ctx,
          );
          continue;
        }
        verifiedBasis = authRes.basis;
        verifiedFactsJson = authRes.factsJson ?? null;
      }

      const settings = await broadcastsConfiguration(
        ctx.tx,
        ctx.organizationId,
      );
      const senderCtx = await resolveRegisteredSenderContext(
        ctx.tx,
        ctx.organizationId,
        campaign,
        settings,
        config,
      );

      // Pause on circuit breaker with paused_circuit_breaker rather than failing
      if (senderCtx.blockCode === "circuit_breaker") {
        const nextVersion = campaign.version + 1;
        await ctx.tx
          .update(broadcastCampaigns)
          .set({
            status: "paused_circuit_breaker",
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
            status: "paused_circuit_breaker",
            version: nextVersion,
          },
          ctx,
        );
        continue;
      }

      const senderKind =
        campaign.sentByActorKind ?? campaign.createdByActorKind;
      const senderId = campaign.sentByActorId ?? campaign.createdByActorId;
      const actorOk = await actorHasBroadcastsAuthority(
        ctx.tx,
        ctx.organizationId,
        rolePermissions,
        senderKind,
        senderId,
        "broadcasts:send",
      );
      const hasUnsubSecret =
        Boolean(parseUnsubscribeSecrets(config.unsubscribeSecret)) ||
        (await isUnsubscribeSecretConfigured(
          ctx.tx,
          ctx.organizationId,
          config.unsubscribeSecretEnv,
        ));
      const hasPublicUrl = Boolean(normalizePublicUrl(config.publicUrl));

      touchRecord(ctx, {
        module: "broadcasts",
        type: "campaign",
        id: campaign.id,
      });

      const authorizedSenderId =
        (verifiedBasis === "policy_grant" || verifiedBasis === "veto_elapsed") &&
        verifiedFactsJson?.["senderId"] != null
          ? String(verifiedFactsJson["senderId"])
          : null;
      const senderMismatch =
        authorizedSenderId !== null &&
        (senderCtx.sender?.id ?? campaign.broadcastSenderId ?? null) !==
          authorizedSenderId;

      if (
        !actorOk ||
        senderMismatch ||
        senderCtx.blockOutcome !== undefined ||
        !senderCtx.fromEmail ||
        !EmailAddress.safeParse(senderCtx.fromEmail).success ||
        !hasUnsubSecret ||
        !hasPublicUrl
      ) {
        const nextPausedStatus =
          campaign.executionAuthorizationId &&
          (senderMismatch ||
            senderCtx.blockCode === "sender_authorization_mismatch" ||
            senderCtx.blockCode === "sender_not_active" ||
            senderCtx.blockCode === "sender_not_configured")
            ? ("paused_policy_revoked" as const)
            : ("paused" as const);
        const nextVersion = campaign.version + 1;
        await ctx.tx
          .update(broadcastCampaigns)
          .set({
            status: nextPausedStatus,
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
            status: nextPausedStatus,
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
      const resolvedRecipients = await resolveCampaignDeliveryRecipientsInTx(
        ctx.tx,
        ctx.organizationId,
        campaign,
      );
      const authorizedRecipientCap =
        typeof verifiedFactsJson?.["recipientCount"] === "number" &&
        Number.isFinite(verifiedFactsJson["recipientCount"])
          ? Number(verifiedFactsJson["recipientCount"])
          : campaign.recipientCount;
      if (
        (verifiedBasis === "policy_grant" || verifiedBasis === "veto_elapsed") &&
        (resolvedRecipients.length > campaign.recipientCount ||
          resolvedRecipients.length > authorizedRecipientCap)
      ) {
        const nextVersion = campaign.version + 1;
        await ctx.tx
          .update(broadcastCampaigns)
          .set({
            status: "paused_policy_revoked",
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
            status: "paused_policy_revoked",
            version: nextVersion,
          },
          ctx,
        );
        continue;
      }
      await snapshotCampaignDeliveriesInTx(
        ctx.tx,
        ctx.organizationId,
        campaign,
        actor,
        now,
        resolvedRecipients,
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
          complainedCount: counts.complainedCount,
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
      anyPromoted = true;
    }
    return anyPromoted;
  }

  async function snapshotUnpopulatedSendingCampaignsInTx(
    ctx: ActionContext,
    now: Date,
  ): Promise<boolean> {
    const candidates = await ctx.tx
      .select({ id: broadcastCampaigns.id })
      .from(broadcastCampaigns)
      .where(
        and(
          eq(broadcastCampaigns.organizationId, ctx.organizationId),
          eq(broadcastCampaigns.status, "sending"),
          eq(broadcastCampaigns.recipientCount, 0),
          or(
            isNull(broadcastCampaigns.audienceId),
            isNotNull(broadcastCampaigns.audienceSnapshotJson),
          ),
        ),
      )
      .orderBy(asc(broadcastCampaigns.id))
      .limit(10);

    let anySnapshotted = false;
    for (const candidate of candidates) {
      const campaign = await loadCampaign(ctx, candidate.id, true);
      if (campaign.status !== "sending" || campaign.recipientCount !== 0) {
        continue;
      }
      if (campaign.audienceId !== null && campaign.audienceSnapshotJson === null) {
        continue;
      }

      const [existingCountRow] = await ctx.tx
        .select({ total: count() })
        .from(broadcastDeliveries)
        .where(
          and(
            eq(broadcastDeliveries.organizationId, ctx.organizationId),
            eq(broadcastDeliveries.campaignId, campaign.id),
          ),
        );
      if (Number(existingCountRow?.total ?? 0) === 0) {
        const actor = {
          kind:
            campaign.sentByActorKind ?? campaign.createdByActorKind ?? "user",
          id: campaign.sentByActorId ?? campaign.createdByActorId ?? "system",
        };
        await snapshotCampaignDeliveriesInTx(
          ctx.tx,
          ctx.organizationId,
          campaign,
          actor,
          now,
        );
      }
      await recalculateAndMaybeFinalizeCampaign(ctx, publish, campaign.id, now);
      anySnapshotted = true;
    }
    return anySnapshotted;
  }

  actions.register("broadcasts", {
    name: "broadcasts.delivery.pending",
    description:
      "Check for due scheduled campaigns, pending audience snapshots, queued deliveries, or expired leases.",
    permission: "broadcasts:mail",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    personalAiCallable: false,
    automationCallable: false,
    governanceExcluded: true,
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

      const [pendingSnapshotCampaign] = await ctx.tx
        .select({ id: broadcastCampaigns.id })
        .from(broadcastCampaigns)
        .where(
          and(
            eq(broadcastCampaigns.organizationId, ctx.organizationId),
            eq(broadcastCampaigns.status, "sending"),
            or(
              and(
                isNotNull(broadcastCampaigns.audienceId),
                isNull(broadcastCampaigns.audienceSnapshotJson),
              ),
              eq(broadcastCampaigns.recipientCount, 0),
            ),
          ),
        )
        .limit(1);
      if (pendingSnapshotCampaign) return true;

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
      if (expired) return true;

      const [expiredDispatch] = await ctx.tx
        .select({ id: coreSchema.emailDispatches.id })
        .from(coreSchema.emailDispatches)
        .where(
          and(
            eq(coreSchema.emailDispatches.organizationId, ctx.organizationId),
            eq(coreSchema.emailDispatches.sourceModule, "broadcasts"),
            eq(coreSchema.emailDispatches.status, "claimed"),
            lt(coreSchema.emailDispatches.leaseExpiresAt, now),
          ),
        )
        .limit(1);
      return Boolean(expiredDispatch);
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
    automationCallable: false,
    governanceExcluded: true,
    input: z.strictObject({}),
    output: z.strictObject({ claim: DeliveryClaim.nullable() }),
    authorize: requireDeliveryWorker,
    handler: async (_, ctx) => {
      const now = nowDate();
      await expireStaleLeasesAndSyncDispatchesInTx(ctx, now);
      await promoteDueScheduledCampaignsInTx(ctx, now);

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
          asc(broadcastDeliveries.email),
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

        const check = await checkDeliverySendable(campaign, row, ctx, {
        readOnly: true,
      });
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
              nextAttemptAt: null,
              errorCode: check.code,
              updatedAt: now,
            })
            .where(
              and(
                eq(broadcastDeliveries.organizationId, ctx.organizationId),
                eq(broadcastDeliveries.id, row.id),
              ),
            );
          await recalculateAndMaybeFinalizeCampaign(
            ctx,
            publish,
            campaign.id,
            now,
          );
          continue;
        }

        const leaseToken = randomUUID();
        const attempts = row.attempts + 1;
        await ctx.tx
          .update(broadcastDeliveries)
          .set({
            status: "sending",
            leaseToken,
            leaseExpiresAt: laterDate(LEASE_MS),
            attempts,
            updatedAt: now,
          })
          .where(
            and(
              eq(broadcastDeliveries.organizationId, ctx.organizationId),
              eq(broadcastDeliveries.id, row.id),
            ),
          );

        return {
          claim: {
            id: row.id,
            campaignId: row.campaignId,
            leaseToken,
            attempts,
          },
        };
      }

      return { claim: null };
    },
  });

  actions.register("broadcasts", {
    name: "broadcasts.delivery.authorize",
    description:
      "Recheck live lease, barrier, suppression, and sender authority before sending.",
    permission: "broadcasts:mail",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    personalAiCallable: false,
    automationCallable: false,
    governanceExcluded: true,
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

      const check = await checkDeliverySendable(campaign, row, ctx, {
        readOnly: true,
      });
      if (!check.ok) {
        return {
          ok: false as const,
          outcome: check.outcome,
          code: check.code,
        };
      }

      const hasSender =
        campaign.broadcastSenderId !== null ||
        Boolean(
          await findBroadcastSenderForCampaign(
            ctx.tx,
            ctx.organizationId,
            {
              broadcastSenderId: campaign.broadcastSenderId,
              fromEmail: check.fromEmail,
            },
          ),
        );
      const unsub = await resolvePublicOrLegacyUnsubscribeUrl(
        ctx.tx,
        ctx.organizationId,
        campaign,
        row.email,
        hasSender,
        config,
      );
      if (!unsub.ok) {
        return {
          ok: false as const,
          outcome: "blocked" as const,
          code: unsub.code,
        };
      }

      const rendered = renderCampaignEmailForRecipient({
        subject: campaign.subject,
        previewText: campaign.previewText,
        bodyMarkdown: campaign.bodyMarkdown,
        bodyText: campaign.bodyText,
        bodyHtml: campaign.bodyHtml,
        variables: row.variablesJson ?? {},
        unsubscribeUrl: unsub.url,
      });

      const headers = {
        "List-Unsubscribe": `<${unsub.url}>`,
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" as const,
      };
      const parsed = OutboundEmail.safeParse({
        from: check.fromEmail,
        ...(check.fromName ? { fromName: check.fromName } : {}),
        to: row.email,
        ...(check.replyToEmail ? { replyTo: check.replyToEmail } : {}),
        subject: rendered.subject,
        text: rendered.text,
        ...(rendered.html !== undefined ? { html: rendered.html } : {}),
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
        unsubscribeUrl: unsub.url,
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
    automationCallable: false,
    governanceExcluded: true,
    input: FinishDelivery,
    output: z.strictObject({ recorded: z.boolean() }),
    authorize: requireDeliveryWorker,
    handler: async (input, ctx) => {
      const campaign = await loadCampaign(ctx, input.campaignId, true);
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
      const sentIncremented = await applyDeliveryOutcomeUpdate(
        ctx.tx,
        ctx.organizationId,
        row,
        input,
        now,
      );
      if (sentIncremented && campaign.broadcastSenderId) {
        await ctx.tx
          .update(broadcastSenders)
          .set({
            sentCountTotal: sql`${broadcastSenders.sentCountTotal} + 1`,
            updatedAt: now,
          })
          .where(
            and(
              eq(broadcastSenders.organizationId, ctx.organizationId),
              eq(broadcastSenders.id, campaign.broadcastSenderId),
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

  actions.register("broadcasts", {
    name: "broadcasts.delivery.claimBatch",
    description:
      "Promote scheduled campaigns, settle stale dispatches, and claim up to 100 queued deliveries sharing (campaignId, renderedSubject).",
    permission: "broadcasts:mail",
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    personalAiCallable: false,
    automationCallable: false,
    governanceExcluded: true,
    input: z.strictObject({
      maxBatchSize: z.number().int().min(1).max(MAX_BULK_BATCH_SIZE).default(MAX_BULK_BATCH_SIZE),
    }),
    output: z.strictObject({
      batch: DeliveryBatchClaim.nullable(),
      progressed: z.boolean(),
    }),
    authorize: requireDeliveryWorker,
    handler: async (input, ctx) => {
      const now = nowDate();
      let progressed = false;
      if (await expireStaleLeasesAndSyncDispatchesInTx(ctx, now)) {
        progressed = true;
      }
      if (await promoteDueScheduledCampaignsInTx(ctx, now)) {
        progressed = true;
      }
      if (await snapshotUnpopulatedSendingCampaignsInTx(ctx, now)) {
        progressed = true;
      }

      const candidateRows = await ctx.tx
        .select({
          id: broadcastDeliveries.id,
          campaignId: broadcastDeliveries.campaignId,
          variablesJson: broadcastDeliveries.variablesJson,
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
          asc(broadcastDeliveries.email),
          asc(broadcastDeliveries.id),
        )
        .limit(400);

      if (candidateRows.length === 0) {
        return { batch: null, progressed };
      }

      const settings = await broadcastsConfiguration(
        ctx.tx,
        ctx.organizationId,
      );

      // Group candidates by campaignId in canonical order and find first sendable campaign + (campaignId, renderedSubject) group
      const campaignIdsSeen = [...new Set(candidateRows.map((c) => c.campaignId))];

      for (const campaignId of campaignIdsSeen) {
        const campaign = await loadCampaign(ctx, campaignId, true);
        if (campaign.status !== "sending") continue;

        const campaignCandidates = candidateRows.filter(
          (c) => c.campaignId === campaignId,
        );
        if (campaignCandidates.length === 0) continue;

        const candidateIds = campaignCandidates
          .map((c) => c.id)
          .sort((a, b) => a.localeCompare(b));
        const lockedRows = await ctx.tx
          .select()
          .from(broadcastDeliveries)
          .where(
            and(
              eq(broadcastDeliveries.organizationId, ctx.organizationId),
              eq(broadcastDeliveries.campaignId, campaignId),
              inArray(broadcastDeliveries.id, candidateIds),
              eq(broadcastDeliveries.status, "queued"),
            ),
          )
          .orderBy(asc(broadcastDeliveries.id))
          .for("update", { skipLocked: true });

        if (lockedRows.length === 0) continue;

        lockedRows.sort(
          (a, b) =>
            a.createdAt.getTime() - b.createdAt.getTime() ||
            a.email.localeCompare(b.email) ||
            a.id.localeCompare(b.id),
        );

        const campaignCheck = await checkCampaignSendableInTx(
          campaign,
          lockedRows[0]!,
          ctx,
          settings,
        );

        if (!campaignCheck.ok) {
          if (campaignCheck.outcome === "requeue") {
            // Campaign-wide pause/barrier/circuit-breaker/dns_not_verified: defer due queued rows so worker does not spin every 2s
            const retryAt = laterDate(5 * 60_000);
            await ctx.tx
              .update(broadcastDeliveries)
              .set({
                nextAttemptAt: retryAt,
                errorCode: sanitizeProviderCode(campaignCheck.code, "requeued"),
                updatedAt: now,
              })
              .where(
                and(
                  eq(broadcastDeliveries.organizationId, ctx.organizationId),
                  eq(broadcastDeliveries.campaignId, campaign.id),
                  eq(broadcastDeliveries.status, "queued"),
                  or(
                    isNull(broadcastDeliveries.nextAttemptAt),
                    lte(broadcastDeliveries.nextAttemptAt, now),
                  ),
                ),
              );
            continue;
          }
          for (const row of lockedRows) {
            await ctx.tx
              .update(broadcastDeliveries)
              .set({
                status: "blocked",
                leaseToken: null,
                leaseExpiresAt: null,
                nextAttemptAt: null,
                errorCode: campaignCheck.code,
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
            campaign.id,
            now,
          );
          continue;
        }

        const audience = await resolveCampaignAudienceConfig(
          ctx.tx,
          ctx.organizationId,
          campaign,
        );

        const firstRenderedSubject = renderSubjectLine(
          campaign.subject,
          lockedRows[0]!.variablesJson ?? {},
        );
        const effectiveMaxBatch =
          campaignCheck.sender !== null || campaign.audienceId !== null
            ? input.maxBatchSize
            : 1;
        const sameGroupRows = lockedRows
          .filter(
            (r) =>
              renderSubjectLine(campaign.subject, r.variablesJson ?? {}) ===
              firstRenderedSubject,
          )
          .slice(0, effectiveMaxBatch);

        const groupEmails = sameGroupRows.map((r) => normalizeEmail(r.email));
        const suppressedEmails = await loadSuppressedSetForEmails(
          ctx.tx,
          ctx.organizationId,
          groupEmails,
        );
        const consentMap = await loadConsentMapForEmails(
          ctx.tx,
          ctx.organizationId,
          groupEmails,
        );

        const claimedDeliveries: ClaimedBatchDelivery[] = [];
        let changedCampaignCounts = false;

        for (const row of sameGroupRows) {
          const recipientCheck = await checkRecipientSendableInTx(
            campaign,
            audience,
            row,
            ctx,
            suppressedEmails,
            consentMap,
          );
          if (!recipientCheck.ok) {
            touchRecord(ctx, {
              module: "broadcasts",
              type: "delivery",
              id: row.id,
            });
            await ctx.tx
              .update(broadcastDeliveries)
              .set({
                status: recipientCheck.outcome,
                leaseToken: null,
                leaseExpiresAt: null,
                nextAttemptAt: null,
                errorCode: recipientCheck.code,
                updatedAt: now,
              })
              .where(
                and(
                  eq(broadcastDeliveries.organizationId, ctx.organizationId),
                  eq(broadcastDeliveries.id, row.id),
                ),
              );
            changedCampaignCounts = true;
            continue;
          }

          touchRecord(ctx, {
            module: "broadcasts",
            type: "delivery",
            id: row.id,
          });
          const leaseToken = randomUUID();
          const attempts = row.attempts + 1;
          await ctx.tx
            .update(broadcastDeliveries)
            .set({
              status: "sending",
              leaseToken,
              leaseExpiresAt: laterDate(LEASE_MS),
              attempts,
              updatedAt: now,
            })
            .where(
              and(
                eq(broadcastDeliveries.organizationId, ctx.organizationId),
                eq(broadcastDeliveries.id, row.id),
              ),
            );

          claimedDeliveries.push({
            id: row.id,
            campaignId: row.campaignId,
            contactId: row.contactId,
            email: row.email,
            consentRecordId: row.consentRecordId,
            variablesJson: row.variablesJson ?? {},
            leaseToken,
            attempts,
            idempotencyKey: `broadcast-${campaign.id}-${row.id}-a${attempts}`,
          });
        }

        if (changedCampaignCounts && claimedDeliveries.length === 0) {
          progressed = true;
          await recalculateAndMaybeFinalizeCampaign(
            ctx,
            publish,
            campaign.id,
            now,
          );
          continue;
        }

        if (claimedDeliveries.length > 0) {
          progressed = true;
          if (changedCampaignCounts) {
            await recalculateAndMaybeFinalizeCampaign(
              ctx,
              publish,
              campaign.id,
              now,
            );
          }
          const batchIdempotencyKey = `broadcast-batch-${campaign.id}-${randomUUID()}`;
          return {
            batch: {
              campaignId: campaign.id,
              audienceId: campaign.audienceId,
              broadcastSenderId: campaignCheck.sender?.id ?? null,
              coreEmailSenderId: campaignCheck.coreSenderId,
              fromEmail: campaignCheck.fromEmail,
              fromName: campaignCheck.fromName,
              replyToEmail: campaignCheck.replyToEmail,
              subjectTemplate: campaign.subject,
              renderedSubject: firstRenderedSubject,
              previewText: campaign.previewText,
              bodyMarkdown: campaign.bodyMarkdown,
              bodyText: campaign.bodyText,
              bodyHtml: campaign.bodyHtml,
              requireDoubleOptIn: audience?.requireDoubleOptIn ?? false,
              requireLegacyOptIn:
                campaign.audienceId === null &&
                campaign.audienceFilter?.requireEmailOptIn === true,
              topicKey: audience?.topicKey ?? campaign.topicKey,
              captureFormSlugs: audience?.captureFormSlugs ?? [],
              batchIdempotencyKey,
              deliveries: claimedDeliveries,
            },
            progressed: true,
          };
        }
      }

      return { batch: null, progressed };
    },
  });

  actions.register("broadcasts", {
    name: "broadcasts.delivery.finishBatch",
    description:
      "Record settled outcomes for a claimed broadcast delivery batch and recalculate campaign counts.",
    permission: "broadcasts:mail",
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    personalAiCallable: false,
    automationCallable: false,
    governanceExcluded: true,
    input: FinishDeliveryBatch,
    output: z.strictObject({ recorded: z.number().int().nonnegative() }),
    authorize: requireDeliveryWorker,
    handler: async (input, ctx) => {
      const now = nowDate();
      const sortedItems = [...input.items].sort((a, b) =>
        a.id.localeCompare(b.id),
      );

      // Canonical lock order: broadcast_senders (if set) -> broadcast_campaigns -> broadcast_deliveries ORDER BY id
      if (input.broadcastSenderId) {
        await ctx.tx
          .select({ id: broadcastSenders.id })
          .from(broadcastSenders)
          .where(
            and(
              eq(broadcastSenders.organizationId, ctx.organizationId),
              eq(broadcastSenders.id, input.broadcastSenderId),
            ),
          )
          .for("update");
      }

      const campaign = await loadCampaign(ctx, input.campaignId, true);
      touchRecord(ctx, {
        module: "broadcasts",
        type: "campaign",
        id: campaign.id,
      });

      const deliveryIds = sortedItems.map((item) => item.id);
      const lockedRows = await ctx.tx
        .select()
        .from(broadcastDeliveries)
        .where(
          and(
            eq(broadcastDeliveries.organizationId, ctx.organizationId),
            eq(broadcastDeliveries.campaignId, input.campaignId),
            inArray(broadcastDeliveries.id, deliveryIds),
          ),
        )
        .orderBy(asc(broadcastDeliveries.id))
        .for("update");
      const rowsById = new Map(lockedRows.map((r) => [r.id, r]));

      let recorded = 0;
      let sentCountDelta = 0;

      for (const item of sortedItems) {
        const row = rowsById.get(item.id);
        if (!row) continue;
        if (row.status !== "sending" || row.leaseToken !== item.leaseToken) {
          continue;
        }
        touchRecord(ctx, {
          module: "broadcasts",
          type: "delivery",
          id: row.id,
        });
        const wasSent = await applyDeliveryOutcomeUpdate(
          ctx.tx,
          ctx.organizationId,
          row,
          item,
          now,
        );
        if (wasSent) sentCountDelta += 1;
        recorded += 1;
      }

      if (sentCountDelta > 0 && (input.broadcastSenderId ?? campaign.broadcastSenderId)) {
        const targetSenderId =
          input.broadcastSenderId ?? campaign.broadcastSenderId!;
        await ctx.tx
          .update(broadcastSenders)
          .set({
            sentCountTotal: sql`${broadcastSenders.sentCountTotal} + ${sentCountDelta}`,
            updatedAt: now,
          })
          .where(
            and(
              eq(broadcastSenders.organizationId, ctx.organizationId),
              eq(broadcastSenders.id, targetSenderId),
            ),
          );
      }

      await recalculateAndMaybeFinalizeCampaign(
        ctx,
        publish,
        campaign.id,
        now,
      );
      return { recorded };
    },
  });
}

async function resolveBatchSendCredentials(
  db: Db,
  organizationId: string,
  batch: DeliveryBatchClaim,
  config: BroadcastsServerPluginConfig,
): Promise<{ apiKey: string } | null> {
  if (batch.broadcastSenderId) {
    const sender = await loadBroadcastSender(
      db,
      organizationId,
      batch.broadcastSenderId,
    );
    if (sender.apiKeyEncrypted) {
      const key = resolveBroadcastsEncryptionKey(config.encryptionKey);
      const apiKey = openSenderSecret(
        sender.apiKeyEncrypted,
        key,
        organizationId,
        sender.id,
        sender.credentialVersion,
        "api_key",
      );
      if (apiKey.trim()) return { apiKey };
    }
  }
  const settings = await readBroadcastsSettings(db, organizationId);
  if (settings.emailApiKey) {
    return { apiKey: settings.emailApiKey };
  }
  return null;
}

export async function runBroadcastsDeliveryOnce(
  platform: {
    runtime: Pick<ActionRuntime, "execute">;
    db: Db;
    ports: PortRegistry;
    bus?: EventBus | undefined;
    config?: BroadcastsServerPluginConfig | undefined;
  },
  organizationId: string,
  options: { signal?: AbortSignal } = {},
): Promise<boolean> {
  if (await isSendBarrierActive(platform.db, organizationId)) {
    return false;
  }
  if (!hasEmailBulkPort(platform.ports)) return false;

  const pluginConfig = platform.config ?? {};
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

  // Step 1: Reconcile expired email_dispatches leases outside tx when bus is provided
  if (platform.bus) {
    await reconcileExpiredEmailDispatches(platform.db, platform.bus, organizationId, {
      limit: 100,
    });
  }

  // Step 2: Prepare audience snapshot out-of-tx for segmented campaigns awaiting snapshot
  const now = nowDate();
  const pendingSnapshotCampaigns = await platform.db
    .select()
    .from(broadcastCampaigns)
    .where(
      and(
        eq(broadcastCampaigns.organizationId, organizationId),
        isNotNull(broadcastCampaigns.audienceId),
        isNull(broadcastCampaigns.audienceSnapshotJson),
        or(
          eq(broadcastCampaigns.status, "sending"),
          and(
            eq(broadcastCampaigns.status, "scheduled"),
            lte(broadcastCampaigns.scheduledAt, now),
          ),
        ),
      ),
    )
    .limit(5);

  for (const campaign of pendingSnapshotCampaigns) {
    if (!campaign.audienceId) continue;
    const audience = await resolveCampaignAudienceConfig(
      platform.db,
      organizationId,
      campaign,
    );
    if (!audience) continue;
    const snapshot = await prepareSegmentationSnapshot({
      execute: (...args) => platform.runtime.execute(...args),
      organizationId,
      audience: {
        id: audience.id,
        topicKey: audience.topicKey,
        crmListId: audience.crmListId,
        crmFilter: audience.crmFilterJson,
        geoFilter: audience.geoFilterJson,
        tagFilter: audience.tagFilterJson,
        captureFormSlugs: audience.captureFormSlugs ?? [],
        requireDoubleOptIn: audience.requireDoubleOptIn,
      },
    });
    await call("broadcasts.campaign.saveAudienceSnapshot", {
      id: campaign.id,
      evaluatedAt: snapshot.evaluatedAt,
      candidates: [...snapshot.candidates] as SegmentedRecipientCandidate[],
    });
  }

  // Step 3: Claim up to 100 queued deliveries grouped by (campaignId, renderedSubject)
  const { batch, progressed } = z
    .object({ batch: DeliveryBatchClaim.nullable(), progressed: z.boolean() })
    .parse(
      await call("broadcasts.delivery.claimBatch", {
        maxBatchSize: MAX_BULK_BATCH_SIZE,
      }),
    );

  if (!batch) {
    return progressed || pendingSnapshotCampaigns.length > 0;
  }

  // Resolve credentials & per-recipient rendered content/unsubscribe URLs outside transaction
  const credentials = await resolveBatchSendCredentials(
    platform.db,
    organizationId,
    batch,
    pluginConfig,
  );
  if (!credentials) {
    await call("broadcasts.delivery.finishBatch", {
      campaignId: batch.campaignId,
      broadcastSenderId: batch.broadcastSenderId,
      items: batch.deliveries.map((d) => ({
        id: d.id,
        leaseToken: d.leaseToken,
        outcome: "blocked" as const,
        code: "sender_not_configured",
      })),
    });
    return true;
  }

  const campaignStub = {
    id: batch.campaignId,
    audienceId: batch.audienceId,
    broadcastSenderId: batch.broadcastSenderId,
  } as CampaignRow;
  const hasRegisteredSender = Boolean(batch.broadcastSenderId);

  const claimByKey = new Map<string, ClaimedBatchDelivery>();
  const finishPreBlocked: Array<z.infer<typeof FinishDeliveryBatchItem>> = [];
  const bulkRecipients: Array<{
    to: string;
    idempotencyKey: string;
    headers: {
      "List-Unsubscribe": string;
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click";
    };
    text: string;
    html?: string;
    variables: Record<string, string>;
  }> = [];

  for (const delivery of batch.deliveries) {
    const unsub = await resolvePublicOrLegacyUnsubscribeUrl(
      platform.db,
      organizationId,
      campaignStub,
      delivery.email,
      hasRegisteredSender,
      pluginConfig,
    );
    if (!unsub.ok) {
      finishPreBlocked.push({
        id: delivery.id,
        leaseToken: delivery.leaseToken,
        outcome: "blocked",
        code: unsub.code,
      });
      continue;
    }

    const rendered = renderCampaignEmailForRecipient({
      subject: batch.subjectTemplate,
      previewText: batch.previewText,
      bodyMarkdown: batch.bodyMarkdown,
      bodyText: batch.bodyText,
      bodyHtml: batch.bodyHtml,
      variables: delivery.variablesJson,
      unsubscribeUrl: unsub.url,
    });
    const headers = {
      "List-Unsubscribe": `<${unsub.url}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" as const,
    };

    claimByKey.set(delivery.idempotencyKey, delivery);
    bulkRecipients.push({
      to: delivery.email,
      idempotencyKey: delivery.idempotencyKey,
      headers,
      text: rendered.text,
      ...(rendered.html !== undefined ? { html: rendered.html } : {}),
      variables: {
        ...delivery.variablesJson,
        unsubscribe_url: unsub.url,
      },
    });
  }

  if (finishPreBlocked.length > 0) {
    await call("broadcasts.delivery.finishBatch", {
      campaignId: batch.campaignId,
      broadcastSenderId: batch.broadcastSenderId,
      items: finishPreBlocked,
    });
  }

  if (bulkRecipients.length === 0) {
    return true;
  }

  bulkRecipients.sort((a, b) =>
    claimByKey
      .get(a.idempotencyKey)!
      .id.localeCompare(claimByKey.get(b.idempotencyKey)!.id),
  );

  const sendSignal = buildBoundedSignal(options.signal);
  const deferKey = `${organizationId}:${batch.campaignId}`;

  let dispatchResult: Awaited<ReturnType<typeof dispatchBulkEmail>>;
  try {
    dispatchResult = await dispatchBulkEmail({
      db: platform.db,
      ports: platform.ports,
      organizationId,
      sourceModule: "broadcasts",
      sourceRecordId: batch.campaignId,
      mailLaneHint: "broadcast_bulk",
      ...(batch.coreEmailSenderId
        ? { senderId: batch.coreEmailSenderId }
        : { senderKey: "broadcasts:default" }),
      beforeClaimCheck: async (tx) => {
        const [campaign] = await tx
          .select()
          .from(broadcastCampaigns)
          .where(
            and(
              eq(broadcastCampaigns.organizationId, organizationId),
              eq(broadcastCampaigns.id, batch.campaignId),
            ),
          )
          .limit(1)
          .for("update");
        if (!campaign) {
          return { ok: false, reason: "campaign_not_sending" };
        }
        if (
          campaign.status === "paused" ||
          campaign.status === "paused_circuit_breaker" ||
          campaign.status === "paused_policy_revoked"
        ) {
          return {
            ok: false,
            reason:
              campaign.status === "paused_circuit_breaker"
                ? "circuit_breaker"
                : campaign.status === "paused_policy_revoked"
                  ? "policy_revoked"
                  : "campaign_paused",
          };
        }
        if (campaign.status !== "sending") {
          return { ok: false, reason: "campaign_not_sending" };
        }
        if (campaign.executionAuthorizationId) {
          const authPort = platform.ports.get(ExecutionAuthorizationPort);
          if (!authPort) {
            return { ok: false, reason: "authorization_port_unavailable" };
          }
          const authRes = await authPort.verifyInTx(tx, {
            organizationId,
            executionAuthorizationId: campaign.executionAuthorizationId,
            expectedActions: [
              "broadcasts.campaign.schedule",
              "broadcasts.campaign.send",
              "broadcasts.campaign.resume",
            ],
            expectedTargetRecordRef: {
              module: "broadcasts",
              type: "campaign",
              id: campaign.id,
            },
            requireUnpausedGrant: true,
          });
          if (!authRes.ok) {
            if (authRes.policyRevoked) {
              const nowPause = nowDate();
              const nextVersion = campaign.version + 1;
              await tx
                .update(broadcastCampaigns)
                .set({
                  status: "paused_policy_revoked",
                  pausedAt: campaign.pausedAt ?? nowPause,
                  version: nextVersion,
                  updatedAt: nowPause,
                })
                .where(
                  and(
                    eq(broadcastCampaigns.organizationId, organizationId),
                    eq(broadcastCampaigns.id, campaign.id),
                  ),
                );
              if (platform.bus) {
                await platform.bus.publish(
                  {
                    id: randomUUID(),
                    type: "broadcasts.campaign.paused",
                    aggregateId: campaign.id,
                    organizationId,
                    occurredAt: nowPause.toISOString(),
                    actor: { kind: "service", id: BROADCASTS_EMAIL_WORKER },
                    payload: {
                      campaignId: campaign.id,
                      status: "paused_policy_revoked",
                      version: nextVersion,
                    },
                  },
                  { tx },
                );
              }
              return { ok: false, reason: "policy_revoked" };
            }
            return { ok: false, reason: "authorization_revoked" };
          }
          if (
            (authRes.basis === "policy_grant" ||
              authRes.basis === "veto_elapsed") &&
            authRes.factsJson?.["senderId"] != null &&
            (campaign.broadcastSenderId ?? null) !==
              String(authRes.factsJson["senderId"])
          ) {
            const nowPause = nowDate();
            const nextVersion = campaign.version + 1;
            await tx
              .update(broadcastCampaigns)
              .set({
                status: "paused_policy_revoked",
                pausedAt: campaign.pausedAt ?? nowPause,
                version: nextVersion,
                updatedAt: nowPause,
              })
              .where(
                and(
                  eq(broadcastCampaigns.organizationId, organizationId),
                  eq(broadcastCampaigns.id, campaign.id),
                ),
              );
            if (platform.bus) {
              await platform.bus.publish(
                {
                  id: randomUUID(),
                  type: "broadcasts.campaign.paused",
                  aggregateId: campaign.id,
                  organizationId,
                  occurredAt: nowPause.toISOString(),
                  actor: { kind: "service", id: BROADCASTS_EMAIL_WORKER },
                  payload: {
                    campaignId: campaign.id,
                    status: "paused_policy_revoked",
                    version: nextVersion,
                  },
                },
                { tx },
              );
            }
            return { ok: false, reason: "policy_revoked" };
          }
        }
        if (batch.broadcastSenderId) {
          const [sender] = await tx
            .select({
              status: broadcastSenders.status,
              circuitBreakerPaused: broadcastSenders.circuitBreakerPaused,
            })
            .from(broadcastSenders)
            .where(
              and(
                eq(broadcastSenders.organizationId, organizationId),
                eq(broadcastSenders.id, batch.broadcastSenderId),
              ),
            )
            .limit(1);
          if (!sender || sender.status !== "active" || sender.circuitBreakerPaused) {
            return {
              ok: false,
              reason: sender?.circuitBreakerPaused
                ? "circuit_breaker"
                : "sender_not_active",
            };
          }
        }
        return { ok: true };
      },
      beforeRecipientClaimCheck: async (tx, recipient) => {
        const claimItem = claimByKey.get(recipient.idempotencyKey);
        if (!claimItem) {
          return { ok: false, reason: "lease_invalid" };
        }
        const [delivery] = await tx
          .select()
          .from(broadcastDeliveries)
          .where(
            and(
              eq(broadcastDeliveries.organizationId, organizationId),
              eq(broadcastDeliveries.id, claimItem.id),
              eq(broadcastDeliveries.campaignId, claimItem.campaignId),
            ),
          )
          .for("update");
        if (
          !delivery ||
          delivery.status !== "sending" ||
          delivery.leaseToken !== claimItem.leaseToken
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

        const consentMap = await loadConsentMapForEmails(tx, organizationId, [
          normalizedRecipient,
        ]);
        const consentRecords = consentMap.get(normalizedRecipient) ?? [];
        const consentEval = evaluateConsentEligibility({
          topicKey: batch.topicKey,
          captureFormSlugs: batch.audienceId ? batch.captureFormSlugs : [],
          requireDoubleOptIn: batch.audienceId ? batch.requireDoubleOptIn : false,
          suppressed: false,
          consentRecords,
        });
        if (!consentEval.eligible) {
          return { ok: false, reason: consentEval.reason };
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
              batch.requireLegacyOptIn,
            )
          ) {
            return { ok: false, reason: "contact_opted_out" };
          }
        }

        return { ok: true };
      },
      credentials,
      message: {
        from: batch.fromEmail,
        ...(batch.fromName ? { fromName: batch.fromName } : {}),
        ...(batch.replyToEmail ? { replyTo: batch.replyToEmail } : {}),
        subject: batch.renderedSubject,
        text: bulkRecipients[0]!.text,
        ...(bulkRecipients[0]!.html !== undefined
          ? { html: bulkRecipients[0]!.html }
          : {}),
        batchIdempotencyKey: batch.batchIdempotencyKey,
        recipients: bulkRecipients,
      },
      signal: sendSignal,
    });
  } catch (error) {
    if (error instanceof PreClaimDispatchError) {
      const attempts = bumpBroadcastDeferCount(deferKey);
      if (attempts > MAX_BROADCAST_DEFER_ATTEMPTS) {
        broadcastDeferCounts.delete(deferKey);
        await call("broadcasts.delivery.finishBatch", {
          campaignId: batch.campaignId,
          broadcastSenderId: batch.broadcastSenderId,
          items: [...claimByKey.values()].map((claimItem) => ({
            id: claimItem.id,
            leaseToken: claimItem.leaseToken,
            outcome: "blocked" as const,
            code: "pre_claim_retry_limit",
          })),
        });
        return true;
      }
      await call("broadcasts.delivery.finishBatch", {
        campaignId: batch.campaignId,
        broadcastSenderId: batch.broadcastSenderId,
        items: [...claimByKey.values()].map((claimItem) => ({
          id: claimItem.id,
          leaseToken: claimItem.leaseToken,
          outcome: "requeue" as const,
          code: "pre_claim_error",
        })),
      });
      return false;
    }
    broadcastDeferCounts.delete(deferKey);
    const code = coded.safeParse(error);
    await call("broadcasts.delivery.finishBatch", {
      campaignId: batch.campaignId,
      broadcastSenderId: batch.broadcastSenderId,
      items: [...claimByKey.values()].map((claimItem) => ({
        id: claimItem.id,
        leaseToken: claimItem.leaseToken,
        outcome: "failed" as const,
        code: code.success
          ? `ambiguous_${sanitizeProviderCode(code.data.code, "dispatch_error")}`
          : "ambiguous_dispatch_error",
      })),
    });
    return true;
  }

  broadcastDeferCounts.delete(deferKey);

  const outcomeByKey = new Map(
    dispatchResult.results.map((r) => [r.idempotencyKey, r.outcome]),
  );

  const finishItems: Array<z.infer<typeof FinishDeliveryBatchItem>> = [];
  let anyAcceptedOrTerminal = false;

  for (const [key, claimItem] of claimByKey.entries()) {
    const outcome = outcomeByKey.get(key);
    if (!outcome) {
      finishItems.push({
        id: claimItem.id,
        leaseToken: claimItem.leaseToken,
        outcome: "failed",
        code: "ambiguous_missing_dispatch_outcome",
      });
      anyAcceptedOrTerminal = true;
      continue;
    }

    if (outcome.status === "accepted") {
      finishItems.push({
        id: claimItem.id,
        leaseToken: claimItem.leaseToken,
        outcome: "sent",
        dispatchId: outcome.dispatchId,
        receipt: {
          providerMessageId: outcome.providerMessageId,
          internetMessageId: outcome.internetMessageId,
          providerThreadId: outcome.providerThreadId,
        },
      });
      anyAcceptedOrTerminal = true;
      continue;
    }

    if (outcome.status === "blocked") {
      const reason = outcome.blockReason;
      if (reason === "send_barrier") {
        finishItems.push({
          id: claimItem.id,
          leaseToken: claimItem.leaseToken,
          outcome: "requeue",
          dispatchId: outcome.dispatchId,
          code: "send_barrier_active",
        });
      } else if (reason === "campaign_paused") {
        finishItems.push({
          id: claimItem.id,
          leaseToken: claimItem.leaseToken,
          outcome: "requeue",
          dispatchId: outcome.dispatchId,
          code: "campaign_paused",
        });
      } else if (reason === "policy_revoked") {
        finishItems.push({
          id: claimItem.id,
          leaseToken: claimItem.leaseToken,
          outcome: "requeue",
          dispatchId: outcome.dispatchId,
          code: "policy_revoked",
          nextAttemptAt: laterDate(5 * 60_000).toISOString(),
        });
      } else if (reason === "quota_exceeded") {
        finishItems.push({
          id: claimItem.id,
          leaseToken: claimItem.leaseToken,
          outcome: "requeue",
          dispatchId: outcome.dispatchId,
          code: "quota_exceeded",
          nextAttemptAt: nextUtcMidnightIso(),
        });
      } else if (
        reason === "circuit_breaker" ||
        reason === "sender_not_active" ||
        reason === "dns_not_verified" ||
        reason === "adapter_unavailable"
      ) {
        finishItems.push({
          id: claimItem.id,
          leaseToken: claimItem.leaseToken,
          outcome: "requeue",
          dispatchId: outcome.dispatchId,
          code: reason,
          nextAttemptAt: laterDate(5 * 60_000).toISOString(),
        });
      } else if (
        reason === "suppressed" ||
        reason === "contact_opted_out" ||
        reason === "consent_revoked" ||
        reason === "consent_not_confirmed"
      ) {
        finishItems.push({
          id: claimItem.id,
          leaseToken: claimItem.leaseToken,
          outcome: "suppressed",
          dispatchId: outcome.dispatchId,
          code: reason,
        });
        anyAcceptedOrTerminal = true;
      } else {
        finishItems.push({
          id: claimItem.id,
          leaseToken: claimItem.leaseToken,
          outcome: "blocked",
          dispatchId: outcome.dispatchId,
          code: reason,
        });
        anyAcceptedOrTerminal = true;
      }
      continue;
    }

    if (outcome.status === "rejected") {
      if (outcome.code === "rate_limited") {
        finishItems.push({
          id: claimItem.id,
          leaseToken: claimItem.leaseToken,
          outcome: "requeue",
          dispatchId: outcome.dispatchId,
          code: "rate_limited",
          nextAttemptAt: laterDate(60_000).toISOString(),
        });
      } else {
        finishItems.push({
          id: claimItem.id,
          leaseToken: claimItem.leaseToken,
          outcome: "rejected",
          dispatchId: outcome.dispatchId,
          code: outcome.code,
        });
        anyAcceptedOrTerminal = true;
      }
      continue;
    }

    finishItems.push({
      id: claimItem.id,
      leaseToken: claimItem.leaseToken,
      outcome: "failed",
      dispatchId: outcome.dispatchId,
      code: `ambiguous_${sanitizeProviderCode(outcome.errorCode, "uncertain")}`,
    });
    anyAcceptedOrTerminal = true;
  }

  await call("broadcasts.delivery.finishBatch", {
    campaignId: batch.campaignId,
    broadcastSenderId: batch.broadcastSenderId,
    items: finishItems,
  });

  return anyAcceptedOrTerminal;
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

  const [snapshotPendingRow] = await db
    .select({
      minCreated: sql<Date | string | null>`min(${broadcastCampaigns.createdAt})`,
    })
    .from(broadcastCampaigns)
    .where(
      and(
        eq(broadcastCampaigns.organizationId, organizationId),
        eq(broadcastCampaigns.status, "sending"),
        or(
          and(
            isNotNull(broadcastCampaigns.audienceId),
            isNull(broadcastCampaigns.audienceSnapshotJson),
          ),
          eq(broadcastCampaigns.recipientCount, 0),
        ),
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

  const [dispatchLeaseRow] = await db
    .select({
      minLease: sql<Date | string | null>`min(${coreSchema.emailDispatches.leaseExpiresAt})`,
    })
    .from(coreSchema.emailDispatches)
    .where(
      and(
        eq(coreSchema.emailDispatches.organizationId, organizationId),
        eq(coreSchema.emailDispatches.sourceModule, "broadcasts"),
        eq(coreSchema.emailDispatches.status, "claimed"),
        isNotNull(coreSchema.emailDispatches.leaseExpiresAt),
      ),
    );

  const candidates = [
    scheduledRow?.minScheduled,
    snapshotPendingRow?.minCreated,
    queuedRow?.minQueued,
    leaseRow?.minLease,
    dispatchLeaseRow?.minLease,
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
