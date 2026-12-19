import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import {
  BROADCASTS_SETTINGS,
  BroadcastAudiencePreviewView,
  BroadcastAudienceView,
  BroadcastCampaignSummaryView,
  BroadcastCampaignView,
  BroadcastConsentRecordView,
  BroadcastDeliveryView,
  BroadcastSenderView,
  BroadcastSuppressionView,
  BroadcastWebhookEventView,
  EmailAddress,
  type BroadcastAudienceFilter,
  type SegmentedRecipientCandidate,
} from "@owneverything/contracts";
import {
  ActionError,
  acquireEmailRecipientLock,
  contactSuppressions,
  contacts,
  isRecipientSuppressedByReplay,
  parseUnsubscribeSecrets,
  readAppSecrets,
  workspaceApps,
  workspaceReplayedSuppressions,
  type ActionContext,
  type DbExecutor,
  type EventBus,
} from "@owneverything/core";
import {
  broadcastAudiences,
  broadcastCampaigns,
  broadcastConsentRecords,
  broadcastDeliveries,
  broadcastSenders,
  broadcastSuppressions,
  broadcastWebhookEvents,
  type FrozenBroadcastAudience,
} from "./schema.ts";
import { evaluateConsentEligibility } from "./segmentation.ts";

export const LEASE_MS = 60_000;
export const LEASE_MARGIN_MS = 30_000;
export const PROVIDER_CALL_TIMEOUT_MS = LEASE_MARGIN_MS - 2_000;

export type BroadcastsRolePermissions = Readonly<
  Record<"owner" | "editor" | "viewer", readonly string[]>
>;

export interface BroadcastsServerPluginConfig {
  rolePermissions?: BroadcastsRolePermissions;
  publicUrl?: string;
  publicBaseUrl?: string;
  unsubscribeSecretEnv?: string;
  unsubscribeSecret?: string;
  encryptionKey?: string;
  webhookSigningSecret?: string;
}

export type CreateBroadcastsServerPluginOptions = BroadcastsServerPluginConfig;

export type SenderRow = typeof broadcastSenders.$inferSelect;
export type AudienceRow = typeof broadcastAudiences.$inferSelect;
export type ConsentRow = typeof broadcastConsentRecords.$inferSelect;
export type CampaignRow = typeof broadcastCampaigns.$inferSelect;
export type DeliveryRow = typeof broadcastDeliveries.$inferSelect;
export type SuppressionRow = typeof broadcastSuppressions.$inferSelect;
export type WebhookEventRow = typeof broadcastWebhookEvents.$inferSelect;

export const nowDate = () => new Date();
export const laterDate = (ms: number) => new Date(Date.now() + ms);

export function effectivePublicUrl(
  config: BroadcastsServerPluginConfig,
): string | undefined {
  return config.publicBaseUrl ?? config.publicUrl;
}

export function effectiveUnsubscribeSecretEnv(
  config: BroadcastsServerPluginConfig,
): string | undefined {
  return config.unsubscribeSecret ?? config.unsubscribeSecretEnv;
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function formatActorRef(
  kind: string | null,
  id: string | null,
): string | null {
  if (!kind || !id) return null;
  return kind === "user" ? id : `${kind}:${id}`;
}

export function presentSender(row: SenderRow): BroadcastSenderView {
  return BroadcastSenderView.parse({
    id: row.id,
    emailSenderId: row.emailSenderId,
    senderKey: row.senderKey,
    label: row.label,
    providerKind: row.providerKind,
    fromAddress: row.fromAddress,
    replyTo: row.replyTo,
    domainNormalized: row.domainNormalized,
    dkimSelectors: row.dkimSelectors ?? [],
    credentialVersion: row.credentialVersion,
    hasApiKey: Boolean(row.apiKeyEncrypted),
    hasWebhookSecret: Boolean(row.webhookSecretEncrypted),
    status: row.status,
    dnsCheckedAt: row.dnsCheckedAt ? row.dnsCheckedAt.toISOString() : null,
    dnsStatus: row.dnsStatusJson ?? null,
    dailyCap: row.dailyCap,
    sentCountTotal: row.sentCountTotal,
    bouncedCountTotal: row.bouncedCountTotal,
    complainedCountTotal: row.complainedCountTotal,
    cbResetSentTotal: row.cbResetSentTotal,
    cbResetBouncedTotal: row.cbResetBouncedTotal,
    cbResetComplainedTotal: row.cbResetComplainedTotal,
    cbResetAt: row.cbResetAt ? row.cbResetAt.toISOString() : null,
    circuitBreakerPaused: row.circuitBreakerPaused,
    circuitBreakerReason: row.circuitBreakerReason,
    pausedAt: row.pausedAt ? row.pausedAt.toISOString() : null,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  });
}

export function presentAudience(row: AudienceRow): BroadcastAudienceView {
  return BroadcastAudienceView.parse({
    id: row.id,
    name: row.name,
    slug: row.slug,
    description: row.description,
    topicKey: row.topicKey,
    crmListId: row.crmListId,
    crmFilter: row.crmFilterJson ?? null,
    geoFilter: row.geoFilterJson ?? null,
    tagFilter: row.tagFilterJson ?? null,
    captureFormSlugs: row.captureFormSlugs ?? [],
    requireDoubleOptIn: row.requireDoubleOptIn,
    estimatedCount: row.estimatedCount,
    lastEvaluatedAt: row.lastEvaluatedAt
      ? row.lastEvaluatedAt.toISOString()
      : null,
    version: row.version,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  });
}

export function presentConsentRecord(
  row: ConsentRow,
): BroadcastConsentRecordView {
  return BroadcastConsentRecordView.parse({
    id: row.id,
    emailNormalized: row.emailNormalized,
    topicKey: row.topicKey,
    status: row.status,
    proofKind: row.proofKind,
    consentSource: row.consentSource,
    sourceModule: row.sourceModule,
    sourceRecordId: row.sourceRecordId,
    confirmedAt: row.confirmedAt.toISOString(),
    revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
    revokeReason: row.revokeReason,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  });
}

export function presentWebhookEvent(
  row: WebhookEventRow,
): BroadcastWebhookEventView {
  return BroadcastWebhookEventView.parse({
    id: row.id,
    provider: row.provider,
    sourceEventId: row.sourceEventId,
    eventType: row.eventType,
    payloadHash: row.payloadHash,
    recipientEmails: row.recipientEmails ?? [],
    providerMessageId: row.providerMessageId,
    outcome: row.outcome,
    processedAt: row.processedAt.toISOString(),
  });
}

export function presentCampaign(row: CampaignRow): BroadcastCampaignView {
  return BroadcastCampaignView.parse({
    id: row.id,
    name: row.name,
    subject: row.subject,
    bodyMarkdown: row.bodyMarkdown,
    bodyText: row.bodyText,
    bodyHtml: row.bodyHtml,
    previewText: row.previewText,
    broadcastSenderId: row.broadcastSenderId,
    emailSenderId: row.emailSenderId,
    audienceId: row.audienceId,
    topicKey: row.topicKey,
    fromName: row.fromName,
    fromEmail: row.fromEmail,
    replyToEmail: row.replyToEmail,
    audienceFilter: row.audienceFilter ?? {},
    status: row.status,
    scheduledAt: row.scheduledAt ? row.scheduledAt.toISOString() : null,
    startedAt: row.startedAt ? row.startedAt.toISOString() : null,
    sentAt: row.sentAt ? row.sentAt.toISOString() : null,
    pausedAt: row.pausedAt ? row.pausedAt.toISOString() : null,
    cancelledAt: row.cancelledAt ? row.cancelledAt.toISOString() : null,
    recipientCount: row.recipientCount,
    queuedCount: row.queuedCount,
    sentCount: row.sentCount,
    suppressedCount: row.suppressedCount,
    bouncedCount: row.bouncedCount,
    complainedCount: row.complainedCount,
    failedCount: row.failedCount,
    rejectedCount: row.rejectedCount,
    blockedCount: row.blockedCount,
    version: row.version,
    createdBy: formatActorRef(row.createdByActorKind, row.createdByActorId),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  });
}

export function presentCampaignSummary(
  row: CampaignRow,
): BroadcastCampaignSummaryView {
  return BroadcastCampaignSummaryView.parse({
    id: row.id,
    name: row.name,
    subject: row.subject,
    status: row.status,
    scheduledAt: row.scheduledAt ? row.scheduledAt.toISOString() : null,
    sentAt: row.sentAt ? row.sentAt.toISOString() : null,
    recipientCount: row.recipientCount,
    sentCount: row.sentCount,
    failedCount: row.failedCount,
    suppressedCount: row.suppressedCount,
    version: row.version,
    updatedAt: row.updatedAt.toISOString(),
  });
}

export function presentDelivery(row: DeliveryRow): BroadcastDeliveryView {
  return BroadcastDeliveryView.parse({
    id: row.id,
    campaignId: row.campaignId,
    contactId: row.contactId,
    email: row.email,
    status: row.status,
    attempts: row.attempts,
    nextAttemptAt: row.nextAttemptAt ? row.nextAttemptAt.toISOString() : null,
    providerMessageId: row.providerMessageId,
    internetMessageId: row.internetMessageId,
    dispatchId: row.dispatchId,
    consentRecordId: row.consentRecordId,
    feedbackKind: row.feedbackKind,
    feedbackEventId: row.feedbackEventId,
    feedbackRecordedAt: row.feedbackRecordedAt
      ? row.feedbackRecordedAt.toISOString()
      : null,
    errorCode: row.errorCode,
    errorMessage: row.errorMessage,
    sentAt: row.sentAt ? row.sentAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  });
}

export function presentSuppression(
  row: SuppressionRow,
): BroadcastSuppressionView {
  return BroadcastSuppressionView.parse({
    email: row.email,
    reason: row.reason,
    source: row.source,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  });
}

export async function loadCampaign(
  ctx: Pick<ActionContext, "tx" | "organizationId">,
  id: string,
  lock = false,
): Promise<CampaignRow> {
  const query = ctx.tx
    .select()
    .from(broadcastCampaigns)
    .where(
      and(
        eq(broadcastCampaigns.organizationId, ctx.organizationId),
        eq(broadcastCampaigns.id, id),
      ),
    );
  const [row] = lock ? await query.for("update") : await query;
  if (!row) {
    throw new ActionError(
      "NOT_FOUND",
      "Campaign is not available in this workspace",
    );
  }
  return row;
}

export async function loadBroadcastSender(
  db: DbExecutor,
  organizationId: string,
  senderId: string,
  lock = false,
): Promise<SenderRow> {
  const query = db
    .select()
    .from(broadcastSenders)
    .where(
      and(
        eq(broadcastSenders.organizationId, organizationId),
        eq(broadcastSenders.id, senderId),
      ),
    );
  const [row] = lock ? await query.for("update") : await query;
  if (!row) {
    throw new ActionError("NOT_FOUND", "Broadcast sender not found");
  }
  return row;
}

export async function findBroadcastSenderForCampaign(
  db: DbExecutor,
  organizationId: string,
  campaign: Pick<CampaignRow, "broadcastSenderId" | "fromEmail">,
  fallbackFromEmail?: string | null,
): Promise<SenderRow | null> {
  if (campaign.broadcastSenderId) {
    const [byId] = await db
      .select()
      .from(broadcastSenders)
      .where(
        and(
          eq(broadcastSenders.organizationId, organizationId),
          eq(broadcastSenders.id, campaign.broadcastSenderId),
        ),
      )
      .limit(1);
    return byId ?? null;
  }
  const effectiveFrom = campaign.fromEmail ?? fallbackFromEmail ?? null;
  if (effectiveFrom) {
    const normalized = normalizeEmail(effectiveFrom);
    const [byFrom] = await db
      .select()
      .from(broadcastSenders)
      .where(
        and(
          eq(broadcastSenders.organizationId, organizationId),
          eq(broadcastSenders.fromAddress, normalized),
        ),
      )
      .limit(1);
    return byFrom ?? null;
  }
  return null;
}

export function buildFrozenAudienceSnapshot(
  audience: AudienceRow,
): FrozenBroadcastAudience {
  return {
    id: audience.id,
    topicKey: audience.topicKey,
    crmListId: audience.crmListId ?? null,
    crmFilterJson: audience.crmFilterJson ?? null,
    geoFilterJson: audience.geoFilterJson ?? null,
    tagFilterJson: audience.tagFilterJson ?? null,
    captureFormSlugs: [...(audience.captureFormSlugs ?? [])],
    requireDoubleOptIn: audience.requireDoubleOptIn,
  };
}

export async function resolveCampaignAudienceConfig(
  db: DbExecutor,
  organizationId: string,
  campaign: Pick<CampaignRow, "audienceId" | "frozenAudienceJson">,
  lock?: "update" | "share",
): Promise<FrozenBroadcastAudience | null> {
  if (campaign.frozenAudienceJson) {
    return campaign.frozenAudienceJson;
  }
  if (!campaign.audienceId) {
    return null;
  }
  const audience = await loadAudience(
    db,
    organizationId,
    campaign.audienceId,
    lock,
  );
  return buildFrozenAudienceSnapshot(audience);
}

export async function loadAudience(
  db: DbExecutor,
  organizationId: string,
  audienceId: string,
  lock?: "update" | "share",
): Promise<AudienceRow> {
  const baseQuery = db
    .select()
    .from(broadcastAudiences)
    .where(
      and(
        eq(broadcastAudiences.organizationId, organizationId),
        eq(broadcastAudiences.id, audienceId),
      ),
    )
    .limit(1);
  const [row] = lock ? await baseQuery.for(lock) : await baseQuery;
  if (!row) {
    throw new ActionError("NOT_FOUND", "Broadcast audience not found");
  }
  return row;
}

export function eventPublisher(bus: EventBus) {
  return async (
    type: string,
    aggregateId: string,
    payload: unknown,
    ctx: ActionContext,
  ) => {
    await bus.publish(
      {
        id: randomUUID(),
        type,
        aggregateId,
        organizationId: ctx.organizationId,
        occurredAt: new Date().toISOString(),
        actor: ctx.actor,
        payload,
      },
      { tx: ctx.tx },
    );
  };
}

export type BroadcastsEventPublisher = ReturnType<typeof eventPublisher>;

export interface BroadcastsConfiguration {
  defaultFromName: string | null;
  defaultFromEmail: string | null;
  replyToEmail: string | null;
  hasEmailApiKey: boolean;
  hasEmailWebhookSecret: boolean;
  hasUnsubscribeSigningSecret: boolean;
}

export async function broadcastsConfiguration(
  db: DbExecutor,
  organizationId: string,
): Promise<BroadcastsConfiguration> {
  const [row] = await db
    .select({
      config: workspaceApps.configJson,
      secretKeys: workspaceApps.secretKeys,
    })
    .from(workspaceApps)
    .where(
      and(
        eq(workspaceApps.organizationId, organizationId),
        eq(workspaceApps.appId, "broadcasts"),
      ),
    )
    .limit(1);

  const config = row?.config ?? {};
  const secretKeys = row?.secretKeys ?? [];

  const rawFromName = config[BROADCASTS_SETTINGS.defaultFromName];
  const defaultFromName =
    typeof rawFromName === "string" &&
    rawFromName.trim().length > 0 &&
    rawFromName.trim().length <= 120 &&
    !/[\r\n\0<>@]/.test(rawFromName)
      ? rawFromName.trim()
      : null;

  const rawFromEmail = config[BROADCASTS_SETTINGS.defaultFromEmail];
  const defaultFromEmail =
    typeof rawFromEmail === "string" &&
    EmailAddress.safeParse(rawFromEmail.trim()).success
      ? normalizeEmail(rawFromEmail)
      : null;

  const rawReplyTo = config[BROADCASTS_SETTINGS.replyToEmail];
  const replyToEmail =
    typeof rawReplyTo === "string" &&
    EmailAddress.safeParse(rawReplyTo.trim()).success
      ? normalizeEmail(rawReplyTo)
      : null;

  return {
    defaultFromName,
    defaultFromEmail,
    replyToEmail,
    hasEmailApiKey: secretKeys.includes(BROADCASTS_SETTINGS.emailApiKey),
    hasEmailWebhookSecret: secretKeys.includes(
      BROADCASTS_SETTINGS.emailWebhookSecret,
    ),
    hasUnsubscribeSigningSecret: secretKeys.includes(
      BROADCASTS_SETTINGS.unsubscribeSigningSecret,
    ),
  };
}

export async function readBroadcastsSettings(
  db: DbExecutor,
  organizationId: string,
) {
  const configuration = await broadcastsConfiguration(db, organizationId);
  const secrets =
    configuration.hasEmailApiKey ||
    configuration.hasEmailWebhookSecret ||
    configuration.hasUnsubscribeSigningSecret
      ? await readAppSecrets(db, organizationId, "broadcasts")
      : {};
  const rawEmailApiKey = secrets[BROADCASTS_SETTINGS.emailApiKey]?.trim();
  const rawEmailWebhookSecret =
    secrets[BROADCASTS_SETTINGS.emailWebhookSecret]?.trim();
  const rawUnsubSecret =
    secrets[BROADCASTS_SETTINGS.unsubscribeSigningSecret]?.trim();
  return {
    ...configuration,
    emailApiKey: rawEmailApiKey ? rawEmailApiKey : null,
    emailWebhookSecret: rawEmailWebhookSecret ? rawEmailWebhookSecret : null,
    unsubscribeSigningSecret: rawUnsubSecret ? rawUnsubSecret : null,
  };
}

export async function isUnsubscribeSecretConfigured(
  db: DbExecutor,
  organizationId: string,
  secretEnv: string | undefined = process.env["OWNEVERYTHING_UNSUBSCRIBE_SECRET"],
): Promise<boolean> {
  const config = await broadcastsConfiguration(db, organizationId);
  if (config.hasUnsubscribeSigningSecret) {
    const secrets = await readAppSecrets(db, organizationId, "broadcasts");
    if (secrets[BROADCASTS_SETTINGS.unsubscribeSigningSecret]?.trim()) {
      return true;
    }
  }
  return parseUnsubscribeSecrets(secretEnv) !== null;
}

export const BROADCAST_REPLAY_SUPPRESSION_SCOPES = [
  "outbound",
  "marketing_all",
  "broadcast",
] as const;

export const BROADCAST_CORE_SUPPRESSION_SCOPES = [
  "marketing_all",
  "broadcast",
] as const;

/**
 * Returns true if `email` is suppressed in `broadcast_suppressions`,
 * core `contact_suppressions` (`marketing_all` / `broadcast`), OR
 * `workspace_replayed_suppressions`.
 */
export async function isRecipientSuppressed(
  db: DbExecutor,
  organizationId: string,
  email: string,
): Promise<boolean> {
  const normalized = normalizeEmail(email);
  if (!normalized || !EmailAddress.safeParse(normalized).success) {
    return false;
  }
  const [localMatch] = await db
    .select({ id: broadcastSuppressions.id })
    .from(broadcastSuppressions)
    .where(
      and(
        eq(broadcastSuppressions.organizationId, organizationId),
        eq(broadcastSuppressions.email, normalized),
      ),
    )
    .limit(1);
  if (localMatch) return true;

  const atIndex = normalized.indexOf("@");
  const domain = atIndex > 0 ? normalized.slice(atIndex + 1) : "";
  const [coreMatch] = await db
    .select({ id: contactSuppressions.id })
    .from(contactSuppressions)
    .where(
      and(
        eq(contactSuppressions.organizationId, organizationId),
        eq(contactSuppressions.channel, "email"),
        isNull(contactSuppressions.revokedAt),
        inArray(contactSuppressions.scope, [...BROADCAST_CORE_SUPPRESSION_SCOPES]),
        or(
          and(
            eq(contactSuppressions.matchKind, "address"),
            eq(contactSuppressions.targetNormalized, normalized),
          ),
          domain
            ? and(
                eq(contactSuppressions.matchKind, "domain"),
                eq(contactSuppressions.targetNormalized, domain),
              )
            : undefined,
        ),
      ),
    )
    .limit(1);
  if (coreMatch) return true;

  return isRecipientSuppressedByReplay(db, organizationId, normalized, [
    ...BROADCAST_REPLAY_SUPPRESSION_SCOPES,
  ]);
}

export async function loadSuppressedSetForEmails(
  db: DbExecutor,
  organizationId: string,
  normalizedEmails: readonly string[],
): Promise<Set<string>> {
  const suppressed = new Set<string>();
  if (normalizedEmails.length === 0) return suppressed;

  const uniqueEmails = [...new Set(normalizedEmails)];
  const chunkSize = 500;
  for (let i = 0; i < uniqueEmails.length; i += chunkSize) {
    const chunk = uniqueEmails.slice(i, i + chunkSize);
    const localRows = await db
      .select({ email: broadcastSuppressions.email })
      .from(broadcastSuppressions)
      .where(
        and(
          eq(broadcastSuppressions.organizationId, organizationId),
          inArray(broadcastSuppressions.email, chunk),
        ),
      );
    for (const row of localRows) {
      suppressed.add(normalizeEmail(row.email));
    }
  }

  const domains = [
    ...new Set(
      uniqueEmails
        .map((email) => {
          const at = email.indexOf("@");
          return at > 0 ? email.slice(at + 1) : "";
        })
        .filter(Boolean),
    ),
  ];

  const suppressedDomains = new Set<string>();
  for (let i = 0; i < uniqueEmails.length; i += chunkSize) {
    const chunk = uniqueEmails.slice(i, i + chunkSize);
    const coreAddrRows = await db
      .select({ target: contactSuppressions.targetNormalized })
      .from(contactSuppressions)
      .where(
        and(
          eq(contactSuppressions.organizationId, organizationId),
          eq(contactSuppressions.channel, "email"),
          isNull(contactSuppressions.revokedAt),
          inArray(contactSuppressions.scope, [...BROADCAST_CORE_SUPPRESSION_SCOPES]),
          eq(contactSuppressions.matchKind, "address"),
          inArray(contactSuppressions.targetNormalized, chunk),
        ),
      );
    for (const row of coreAddrRows) {
      suppressed.add(row.target);
    }

    const replayAddrRows = await db
      .select({ target: workspaceReplayedSuppressions.targetNormalized })
      .from(workspaceReplayedSuppressions)
      .where(
        and(
          eq(workspaceReplayedSuppressions.organizationId, organizationId),
          eq(workspaceReplayedSuppressions.channel, "email"),
          isNull(workspaceReplayedSuppressions.revokedAt),
          inArray(workspaceReplayedSuppressions.scope, [
            ...BROADCAST_REPLAY_SUPPRESSION_SCOPES,
          ]),
          eq(workspaceReplayedSuppressions.matchKind, "address"),
          inArray(workspaceReplayedSuppressions.targetNormalized, chunk),
        ),
      );
    for (const row of replayAddrRows) {
      suppressed.add(row.target);
    }
  }

  for (let i = 0; i < domains.length; i += chunkSize) {
    const chunk = domains.slice(i, i + chunkSize);
    const coreDomainRows = await db
      .select({ target: contactSuppressions.targetNormalized })
      .from(contactSuppressions)
      .where(
        and(
          eq(contactSuppressions.organizationId, organizationId),
          eq(contactSuppressions.channel, "email"),
          isNull(contactSuppressions.revokedAt),
          inArray(contactSuppressions.scope, [...BROADCAST_CORE_SUPPRESSION_SCOPES]),
          eq(contactSuppressions.matchKind, "domain"),
          inArray(contactSuppressions.targetNormalized, chunk),
        ),
      );
    for (const row of coreDomainRows) {
      suppressedDomains.add(row.target);
    }

    const replayDomainRows = await db
      .select({ target: workspaceReplayedSuppressions.targetNormalized })
      .from(workspaceReplayedSuppressions)
      .where(
        and(
          eq(workspaceReplayedSuppressions.organizationId, organizationId),
          eq(workspaceReplayedSuppressions.channel, "email"),
          isNull(workspaceReplayedSuppressions.revokedAt),
          inArray(workspaceReplayedSuppressions.scope, [
            ...BROADCAST_REPLAY_SUPPRESSION_SCOPES,
          ]),
          eq(workspaceReplayedSuppressions.matchKind, "domain"),
          inArray(workspaceReplayedSuppressions.targetNormalized, chunk),
        ),
      );
    for (const row of replayDomainRows) {
      suppressedDomains.add(row.target);
    }
  }

  if (suppressedDomains.size > 0) {
    for (const email of uniqueEmails) {
      const at = email.indexOf("@");
      if (at > 0 && suppressedDomains.has(email.slice(at + 1))) {
        suppressed.add(email);
      }
    }
  }

  return suppressed;
}

export async function loadConsentMapForEmails(
  db: DbExecutor,
  organizationId: string,
  normalizedEmails: readonly string[],
): Promise<Map<string, ConsentRow[]>> {
  const byEmail = new Map<string, ConsentRow[]>();
  if (normalizedEmails.length === 0) return byEmail;
  const uniqueEmails = [...new Set(normalizedEmails)];
  const chunkSize = 500;
  for (let i = 0; i < uniqueEmails.length; i += chunkSize) {
    const chunk = uniqueEmails.slice(i, i + chunkSize);
    const rows = await db
      .select()
      .from(broadcastConsentRecords)
      .where(
        and(
          eq(broadcastConsentRecords.organizationId, organizationId),
          inArray(broadcastConsentRecords.emailNormalized, chunk),
        ),
      )
      .orderBy(
        desc(broadcastConsentRecords.updatedAt),
        desc(broadcastConsentRecords.createdAt),
      );
    for (const row of rows) {
      const list = byEmail.get(row.emailNormalized);
      if (list) list.push(row);
      else byEmail.set(row.emailNormalized, [row]);
    }
  }
  return byEmail;
}

export async function upsertConsentRecordInTx(
  tx: DbExecutor,
  bus: EventBus,
  input: {
    organizationId: string;
    email: string;
    topicKey: string;
    proofKind: "capture_doi" | "api_double_opt_in" | "verified_import";
    consentSource: string;
    sourceModule?: string | null;
    sourceRecordId?: string | null;
    verificationTokenHash?: string | null;
    ipHash?: string | null;
    userAgent?: string | null;
    confirmedAt: Date;
    actor: ActionContext["actor"];
    now: Date;
  },
): Promise<{ row: ConsentRow; created: boolean }> {
  const emailNormalized = normalizeEmail(input.email);
  if (!emailNormalized || !EmailAddress.safeParse(emailNormalized).success) {
    throw new ActionError("INVALID_INPUT", "Invalid consent email address");
  }

  await acquireEmailRecipientLock(tx, input.organizationId, emailNormalized);

  if (input.sourceRecordId) {
    const [bySource] = await tx
      .select()
      .from(broadcastConsentRecords)
      .where(
        and(
          eq(broadcastConsentRecords.organizationId, input.organizationId),
          input.sourceModule
            ? eq(broadcastConsentRecords.sourceModule, input.sourceModule)
            : isNull(broadcastConsentRecords.sourceModule),
          eq(broadcastConsentRecords.sourceRecordId, input.sourceRecordId),
          eq(broadcastConsentRecords.topicKey, input.topicKey),
        ),
      )
      .limit(1);
    if (bySource) {
      return { row: bySource, created: false };
    }
  }

  const [existingActive] = await tx
    .select()
    .from(broadcastConsentRecords)
    .where(
      and(
        eq(broadcastConsentRecords.organizationId, input.organizationId),
        eq(broadcastConsentRecords.emailNormalized, emailNormalized),
        eq(broadcastConsentRecords.topicKey, input.topicKey),
        eq(broadcastConsentRecords.status, "confirmed"),
      ),
    )
    .limit(1)
    .for("update");

  if (existingActive) {
    const [updated] = await tx
      .update(broadcastConsentRecords)
      .set({
        proofKind: input.proofKind,
        consentSource: input.consentSource,
        sourceModule: input.sourceModule ?? null,
        sourceRecordId: input.sourceRecordId ?? null,
        confirmedAt: input.confirmedAt,
        updatedAt: input.now,
      })
      .where(
        and(
          eq(broadcastConsentRecords.organizationId, input.organizationId),
          eq(broadcastConsentRecords.id, existingActive.id),
        ),
      )
      .returning();
    return { row: updated ?? existingActive, created: false };
  }

  const [inserted] = await tx
    .insert(broadcastConsentRecords)
    .values({
      organizationId: input.organizationId,
      id: randomUUID(),
      emailNormalized,
      topicKey: input.topicKey,
      status: "confirmed",
      proofKind: input.proofKind,
      consentSource: input.consentSource,
      sourceModule: input.sourceModule ?? null,
      sourceRecordId: input.sourceRecordId ?? null,
      verificationTokenHash: input.verificationTokenHash ?? null,
      ipHash: input.ipHash ?? null,
      userAgent: input.userAgent ?? null,
      confirmedAt: input.confirmedAt,
      revokedAt: null,
      revokeReason: null,
      createdAt: input.now,
      updatedAt: input.now,
    })
    .onConflictDoNothing()
    .returning();

  if (!inserted) {
    const [raced] = await tx
      .select()
      .from(broadcastConsentRecords)
      .where(
        and(
          eq(broadcastConsentRecords.organizationId, input.organizationId),
          eq(broadcastConsentRecords.emailNormalized, emailNormalized),
          eq(broadcastConsentRecords.topicKey, input.topicKey),
          eq(broadcastConsentRecords.status, "confirmed"),
        ),
      )
      .limit(1);
    if (raced) return { row: raced, created: false };
    throw new ActionError("CONFLICT", "Consent record conflicted; retry");
  }

  await bus.publish(
    {
      id: randomUUID(),
      type: "broadcasts.consent.recorded",
      aggregateId: inserted.id,
      organizationId: input.organizationId,
      actor: input.actor,
      occurredAt: input.now.toISOString(),
      payload: {
        consentRecordId: inserted.id,
        topicKey: inserted.topicKey,
        proofKind: inserted.proofKind,
      },
    },
    { tx },
  );

  return { row: inserted, created: true };
}

export async function revokeConsentRecordsInTx(
  tx: DbExecutor,
  bus: EventBus,
  input: {
    organizationId: string;
    matchKind?: "address" | "domain";
    target: string;
    topicKey?: string;
    reason: string;
    actor: ActionContext["actor"];
    now: Date;
    recordMarkerIfNone?: boolean;
  },
): Promise<{ revokedCount: number }> {
  const matchKind = input.matchKind ?? "address";
  const normalizedTarget = input.target.trim().toLowerCase().replace(/^@+/, "");

  if (matchKind === "address") {
    await acquireEmailRecipientLock(tx, input.organizationId, normalizedTarget);
  }

  const targetFilter =
    matchKind === "domain"
      ? sql`split_part(${broadcastConsentRecords.emailNormalized}, '@', 2) = ${normalizedTarget}`
      : eq(broadcastConsentRecords.emailNormalized, normalizedTarget);

  const revokedRows = await tx
    .update(broadcastConsentRecords)
    .set({
      status: "revoked",
      revokedAt: input.now,
      revokeReason: input.reason.slice(0, 200),
      updatedAt: input.now,
    })
    .where(
      and(
        eq(broadcastConsentRecords.organizationId, input.organizationId),
        targetFilter,
        eq(broadcastConsentRecords.status, "confirmed"),
        input.topicKey
          ? eq(broadcastConsentRecords.topicKey, input.topicKey)
          : undefined,
      ),
    )
    .returning();

  for (const row of revokedRows) {
    await bus.publish(
      {
        id: randomUUID(),
        type: "broadcasts.consent.revoked",
        aggregateId: row.id,
        organizationId: input.organizationId,
        actor: input.actor,
        occurredAt: input.now.toISOString(),
        payload: {
          consentRecordId: row.id,
          topicKey: row.topicKey,
          reason: row.revokeReason ?? input.reason,
        },
      },
      { tx },
    );
  }

  if (revokedRows.length === 0 && input.recordMarkerIfNone && matchKind === "address") {
    const topicKey = input.topicKey ?? "*";
    const [existingRevoked] = await tx
      .select({ id: broadcastConsentRecords.id })
      .from(broadcastConsentRecords)
      .where(
        and(
          eq(broadcastConsentRecords.organizationId, input.organizationId),
          eq(broadcastConsentRecords.emailNormalized, normalizedTarget),
          eq(broadcastConsentRecords.topicKey, topicKey),
          eq(broadcastConsentRecords.status, "revoked"),
        ),
      )
      .limit(1);
    if (!existingRevoked) {
      const [marker] = await tx
        .insert(broadcastConsentRecords)
        .values({
          organizationId: input.organizationId,
          id: randomUUID(),
          emailNormalized: normalizedTarget,
          topicKey,
          status: "revoked",
          proofKind: "api_double_opt_in",
          consentSource: "revocation",
          sourceModule: "broadcasts",
          sourceRecordId: null,
          confirmedAt: input.now,
          revokedAt: input.now,
          revokeReason: input.reason.slice(0, 200),
          createdAt: input.now,
          updatedAt: input.now,
        })
        .returning();
      if (marker) {
        await bus.publish(
          {
            id: randomUUID(),
            type: "broadcasts.consent.revoked",
            aggregateId: marker.id,
            organizationId: input.organizationId,
            actor: input.actor,
            occurredAt: input.now.toISOString(),
            payload: {
              consentRecordId: marker.id,
              topicKey: marker.topicKey,
              reason: marker.revokeReason ?? input.reason,
            },
          },
          { tx },
        );
        return { revokedCount: 1 };
      }
    }
  }

  return { revokedCount: revokedRows.length };
}

export function isContactOptedOut(
  attributes: Record<string, unknown>,
  requireEmailOptIn: boolean,
): boolean {
  if (
    attributes["broadcasts.emailOptOut"] === true ||
    attributes["emailOptOut"] === true ||
    attributes["marketingOptOut"] === true ||
    attributes["broadcasts.emailOptIn"] === false ||
    attributes["emailOptIn"] === false ||
    attributes["marketingOptIn"] === false
  ) {
    return true;
  }
  if (requireEmailOptIn) {
    const optedIn =
      attributes["broadcasts.emailOptIn"] === true ||
      attributes["emailOptIn"] === true ||
      attributes["marketingOptIn"] === true;
    return !optedIn;
  }
  return false;
}

export interface ResolvedAudienceRecipient {
  contactId: string | null;
  email: string;
  consentRecordId?: string | null;
  variables?: Record<string, string>;
}

export interface ResolvedAudienceResult {
  preview: BroadcastAudiencePreviewView;
  recipients: ResolvedAudienceRecipient[];
}

export async function resolveCampaignAudience(
  db: DbExecutor,
  organizationId: string,
  filter: BroadcastAudienceFilter,
  options?: { topicKey?: string },
): Promise<ResolvedAudienceResult> {
  if (filter.companyIds && filter.companyIds.length === 0) {
    return {
      preview: BroadcastAudiencePreviewView.parse({
        totalContacts: 0,
        sendableCount: 0,
        suppressedCount: 0,
        missingEmailCount: 0,
        optOutCount: 0,
      }),
      recipients: [],
    };
  }

  const rows = await db
    .select({
      id: contacts.id,
      email: contacts.email,
      attributes: contacts.attributes,
    })
    .from(contacts)
    .where(
      and(
        eq(contacts.organizationId, organizationId),
        filter.companyIds && filter.companyIds.length > 0
          ? inArray(contacts.companyId, filter.companyIds)
          : undefined,
      ),
    );

  const requireOptIn = filter.requireEmailOptIn === true;
  let missingEmailCount = 0;
  let optOutCount = 0;
  const candidateByEmail = new Map<
    string,
    { contactId: string; email: string; attrs: Record<string, unknown> }
  >();

  for (const row of rows) {
    const rawEmail = row.email ? normalizeEmail(row.email) : "";
    if (!rawEmail || !EmailAddress.safeParse(rawEmail).success) {
      missingEmailCount += 1;
      continue;
    }
    const attrs =
      row.attributes && typeof row.attributes === "object"
        ? (row.attributes as Record<string, unknown>)
        : {};
    if (isContactOptedOut(attrs, false)) {
      optOutCount += 1;
      continue;
    }
    if (!candidateByEmail.has(rawEmail)) {
      candidateByEmail.set(rawEmail, {
        contactId: row.id,
        email: rawEmail,
        attrs,
      });
    }
  }

  const candidateEmails = [...candidateByEmail.keys()];
  const suppressedSet = await loadSuppressedSetForEmails(
    db,
    organizationId,
    candidateEmails,
  );
  const consentMap = await loadConsentMapForEmails(
    db,
    organizationId,
    candidateEmails,
  );

  const topicKey = options?.topicKey ?? "*";
  let suppressedCount = 0;
  const recipients: ResolvedAudienceRecipient[] = [];
  for (const candidate of candidateByEmail.values()) {
    if (suppressedSet.has(candidate.email)) {
      suppressedCount += 1;
      continue;
    }
    const consentRecords = (consentMap.get(candidate.email) ?? []).map((r) => ({
      id: r.id,
      topicKey: r.topicKey,
      status: r.status,
      sourceModule: r.sourceModule,
      consentSource: r.consentSource,
    }));
    const consentEval = evaluateConsentEligibility({
      topicKey,
      captureFormSlugs: [],
      requireDoubleOptIn: false,
      suppressed: false,
      consentRecords,
    });
    if (!consentEval.eligible) {
      optOutCount += 1;
      continue;
    }
    if (
      requireOptIn &&
      !consentEval.consentRecordId &&
      isContactOptedOut(candidate.attrs, true)
    ) {
      optOutCount += 1;
      continue;
    }
    recipients.push({
      contactId: candidate.contactId,
      email: candidate.email,
      consentRecordId: consentEval.consentRecordId,
    });
  }

  return {
    preview: BroadcastAudiencePreviewView.parse({
      totalContacts: rows.length,
      sendableCount: recipients.length,
      suppressedCount,
      missingEmailCount,
      optOutCount,
    }),
    recipients,
  };
}

export async function resolveSegmentedAudienceCandidatesInTx(
  tx: DbExecutor,
  organizationId: string,
  audience: Pick<
    AudienceRow,
    "topicKey" | "captureFormSlugs" | "requireDoubleOptIn"
  >,
  candidates: readonly SegmentedRecipientCandidate[],
): Promise<{
  eligible: ResolvedAudienceRecipient[];
  suppressedCount: number;
  missingConsentCount: number;
}> {
  const normalizedEmails = candidates.map((c) => normalizeEmail(c.emailNormalized));
  const suppressedSet = await loadSuppressedSetForEmails(
    tx,
    organizationId,
    normalizedEmails,
  );
  const consentMap = await loadConsentMapForEmails(
    tx,
    organizationId,
    normalizedEmails,
  );

  const contactIds = candidates
    .map((c) => c.crmContactId)
    .filter((id): id is string => Boolean(id));
  const contactAttrsById = new Map<string, Record<string, unknown>>();
  for (let i = 0; i < contactIds.length; i += 500) {
    const chunk = contactIds.slice(i, i + 500);
    const rows = await tx
      .select({ id: contacts.id, attributes: contacts.attributes })
      .from(contacts)
      .where(
        and(
          eq(contacts.organizationId, organizationId),
          inArray(contacts.id, chunk),
        ),
      );
    for (const r of rows) {
      contactAttrsById.set(
        r.id,
        r.attributes && typeof r.attributes === "object"
          ? (r.attributes as Record<string, unknown>)
          : {},
      );
    }
  }

  const eligible: ResolvedAudienceRecipient[] = [];
  let suppressedCount = 0;
  let missingConsentCount = 0;

  for (const candidate of candidates) {
    const email = normalizeEmail(candidate.emailNormalized);
    const contactAttrs = candidate.crmContactId
      ? contactAttrsById.get(candidate.crmContactId)
      : undefined;
    if (contactAttrs && isContactOptedOut(contactAttrs, false)) {
      missingConsentCount += 1;
      continue;
    }
    const isSuppressed = suppressedSet.has(email);
    const consentRecords = (consentMap.get(email) ?? []).map((r) => ({
      id: r.id,
      topicKey: r.topicKey,
      status: r.status,
      sourceModule: r.sourceModule,
      consentSource: r.consentSource,
    }));
    const consentEval = evaluateConsentEligibility({
      topicKey: audience.topicKey,
      captureFormSlugs: audience.captureFormSlugs ?? [],
      requireDoubleOptIn: audience.requireDoubleOptIn,
      suppressed: isSuppressed,
      consentRecords,
    });
    if (!consentEval.eligible) {
      if (consentEval.reason === "suppressed") suppressedCount += 1;
      else missingConsentCount += 1;
      continue;
    }
    eligible.push({
      contactId: candidate.crmContactId,
      email,
      consentRecordId: consentEval.consentRecordId,
      variables: candidate.variables,
    });
  }

  return { eligible, suppressedCount, missingConsentCount };
}

export async function resolveCampaignDeliveryRecipientsInTx(
  tx: DbExecutor,
  organizationId: string,
  campaign: CampaignRow,
): Promise<ResolvedAudienceRecipient[]> {
  if (campaign.audienceId) {
    const audience =
      campaign.frozenAudienceJson ??
      (await loadAudience(tx, organizationId, campaign.audienceId));
    const snapshot = campaign.audienceSnapshotJson ?? [];
    const resolved = await resolveSegmentedAudienceCandidatesInTx(
      tx,
      organizationId,
      audience,
      snapshot,
    );
    return resolved.eligible;
  }
  const audience = await resolveCampaignAudience(
    tx,
    organizationId,
    campaign.audienceFilter ?? {},
    { topicKey: campaign.topicKey },
  );
  return audience.recipients;
}

export async function snapshotCampaignDeliveriesInTx(
  tx: DbExecutor,
  organizationId: string,
  campaign: CampaignRow,
  actor: { kind: string; id: string },
  now: Date,
  preResolvedRecipients?: readonly ResolvedAudienceRecipient[],
): Promise<{ recipientCount: number; queuedCount: number }> {
  const recipients = preResolvedRecipients
    ? [...preResolvedRecipients]
    : await resolveCampaignDeliveryRecipientsInTx(tx, organizationId, campaign);

  if (recipients.length > 0) {
    const chunkSize = 500;
    for (let i = 0; i < recipients.length; i += chunkSize) {
      const chunk = recipients.slice(i, i + chunkSize);
      await tx
        .insert(broadcastDeliveries)
        .values(
          chunk.map((recipient) => ({
            organizationId,
            id: randomUUID(),
            campaignId: campaign.id,
            contactId: recipient.contactId,
            email: recipient.email,
            consentRecordId: recipient.consentRecordId ?? null,
            variablesJson: recipient.variables ?? {},
            status: "queued" as const,
            attemptedByActorKind: actor.kind,
            attemptedByActorId: actor.id,
            attempts: 0,
            nextAttemptAt: now,
            createdAt: now,
            updatedAt: now,
          })),
        )
        .onConflictDoNothing({
          target: [
            broadcastDeliveries.organizationId,
            broadcastDeliveries.campaignId,
            broadcastDeliveries.email,
          ],
        });
    }
  }

  // Ensure paused/resumed deliveries without actor attribution get current actor
  await tx
    .update(broadcastDeliveries)
    .set({
      attemptedByActorKind: actor.kind,
      attemptedByActorId: actor.id,
      nextAttemptAt: now,
      updatedAt: now,
    })
    .where(
      and(
        eq(broadcastDeliveries.organizationId, organizationId),
        eq(broadcastDeliveries.campaignId, campaign.id),
        eq(broadcastDeliveries.status, "queued"),
        or(
          isNull(broadcastDeliveries.attemptedByActorKind),
          isNull(broadcastDeliveries.attemptedByActorId),
        ),
      ),
    );

  const counts = await computeCampaignDeliveryCounts(
    tx,
    organizationId,
    campaign.id,
  );
  return {
    recipientCount: counts.recipientCount,
    queuedCount: counts.queuedCount,
  };
}

export interface CampaignDeliveryCounts {
  recipientCount: number;
  queuedCount: number;
  sendingCount: number;
  sentCount: number;
  suppressedCount: number;
  bouncedCount: number;
  complainedCount: number;
  failedCount: number;
  rejectedCount: number;
  blockedCount: number;
}

export async function computeCampaignDeliveryCounts(
  db: DbExecutor,
  organizationId: string,
  campaignId: string,
): Promise<CampaignDeliveryCounts> {
  const [row] = await db
    .select({
      recipientCount: sql<number>`count(*)::int`,
      queuedCount: sql<number>`count(*) filter (where ${broadcastDeliveries.status} = 'queued')::int`,
      sendingCount: sql<number>`count(*) filter (where ${broadcastDeliveries.status} = 'sending')::int`,
      sentCount: sql<number>`count(*) filter (where ${broadcastDeliveries.status} = 'sent')::int`,
      suppressedCount: sql<number>`count(*) filter (where ${broadcastDeliveries.status} = 'suppressed')::int`,
      bouncedCount: sql<number>`count(*) filter (where ${broadcastDeliveries.status} = 'bounced' or ${broadcastDeliveries.feedbackKind} = 'hard_bounce')::int`,
      complainedCount: sql<number>`count(*) filter (where ${broadcastDeliveries.feedbackKind} = 'complaint')::int`,
      failedCount: sql<number>`count(*) filter (where ${broadcastDeliveries.status} = 'failed')::int`,
      rejectedCount: sql<number>`count(*) filter (where ${broadcastDeliveries.status} = 'rejected')::int`,
      blockedCount: sql<number>`count(*) filter (where ${broadcastDeliveries.status} = 'blocked')::int`,
    })
    .from(broadcastDeliveries)
    .where(
      and(
        eq(broadcastDeliveries.organizationId, organizationId),
        eq(broadcastDeliveries.campaignId, campaignId),
      ),
    );
  return {
    recipientCount: Number(row?.recipientCount ?? 0),
    queuedCount: Number(row?.queuedCount ?? 0),
    sendingCount: Number(row?.sendingCount ?? 0),
    sentCount: Number(row?.sentCount ?? 0),
    suppressedCount: Number(row?.suppressedCount ?? 0),
    bouncedCount: Number(row?.bouncedCount ?? 0),
    complainedCount: Number(row?.complainedCount ?? 0),
    failedCount: Number(row?.failedCount ?? 0),
    rejectedCount: Number(row?.rejectedCount ?? 0),
    blockedCount: Number(row?.blockedCount ?? 0),
  };
}

const SUPPRESSION_PRECEDENCE: Record<
  "unsubscribe" | "hard_bounce" | "complaint" | "manual",
  number
> = {
  complaint: 4,
  hard_bounce: 3,
  unsubscribe: 2,
  manual: 1,
};

export async function upsertBroadcastSuppressionInTx(
  tx: DbExecutor,
  input: {
    organizationId: string;
    email: string;
    reason: "unsubscribe" | "hard_bounce" | "complaint" | "manual";
    source: string | null;
    campaignId: string | null;
    createdBy: string | null;
    now: Date;
  },
): Promise<{ row: SuppressionRow; alreadyExisted: boolean }> {
  const normalized = normalizeEmail(input.email);
  if (!normalized || !EmailAddress.safeParse(normalized).success) {
    throw new ActionError("INVALID_INPUT", "Invalid email address");
  }

  await acquireEmailRecipientLock(tx, input.organizationId, normalized);

  const [existing] = await tx
    .select()
    .from(broadcastSuppressions)
    .where(
      and(
        eq(broadcastSuppressions.organizationId, input.organizationId),
        eq(broadcastSuppressions.email, normalized),
      ),
    )
    .limit(1)
    .for("update");

  if (!existing) {
    const [inserted] = await tx
      .insert(broadcastSuppressions)
      .values({
        organizationId: input.organizationId,
        id: randomUUID(),
        email: normalized,
        reason: input.reason,
        source: input.source,
        campaignId: input.campaignId,
        createdBy: input.createdBy,
        createdAt: input.now,
        updatedAt: input.now,
      })
      .onConflictDoNothing({
        target: [
          broadcastSuppressions.organizationId,
          broadcastSuppressions.email,
        ],
      })
      .returning();
    if (inserted) {
      return { row: inserted, alreadyExisted: false };
    }
  }

  const [lockedExisting] = existing
    ? [existing]
    : await tx
        .select()
        .from(broadcastSuppressions)
        .where(
          and(
            eq(broadcastSuppressions.organizationId, input.organizationId),
            eq(broadcastSuppressions.email, normalized),
          ),
        )
        .limit(1);

  const shouldUpgrade =
    !lockedExisting ||
    SUPPRESSION_PRECEDENCE[input.reason] >=
      SUPPRESSION_PRECEDENCE[lockedExisting.reason];

  const [updated] = await tx
    .update(broadcastSuppressions)
    .set({
      ...(shouldUpgrade
        ? {
            reason: input.reason,
            source: input.source,
            ...(input.campaignId !== null
              ? { campaignId: input.campaignId }
              : {}),
          }
        : {}),
      updatedAt: input.now,
    })
    .where(
      and(
        eq(broadcastSuppressions.organizationId, input.organizationId),
        eq(broadcastSuppressions.email, normalized),
      ),
    )
    .returning();

  return { row: updated!, alreadyExisted: true };
}
