import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import {
  BROADCASTS_SETTINGS,
  BroadcastAudiencePreviewView,
  BroadcastCampaignSummaryView,
  BroadcastCampaignView,
  BroadcastDeliveryView,
  BroadcastSuppressionView,
  EmailAddress,
  type BroadcastAudienceFilter,
} from "@owneverything/contracts";
import {
  ActionError,
  acquireEmailRecipientLock,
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
  broadcastCampaigns,
  broadcastDeliveries,
  broadcastSuppressions,
} from "./schema.ts";

export const LEASE_MS = 60_000;
export const LEASE_MARGIN_MS = 30_000;
export const PROVIDER_CALL_TIMEOUT_MS = LEASE_MARGIN_MS - 2_000;

export type BroadcastsRolePermissions = Readonly<
  Record<"owner" | "editor" | "viewer", readonly string[]>
>;

export interface BroadcastsServerPluginConfig {
  rolePermissions?: BroadcastsRolePermissions;
  publicUrl?: string;
  unsubscribeSecretEnv?: string;
}

export type CreateBroadcastsServerPluginOptions = BroadcastsServerPluginConfig;

export type CampaignRow = typeof broadcastCampaigns.$inferSelect;
export type DeliveryRow = typeof broadcastDeliveries.$inferSelect;
export type SuppressionRow = typeof broadcastSuppressions.$inferSelect;

export const nowDate = () => new Date();
export const laterDate = (ms: number) => new Date(Date.now() + ms);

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

export function presentCampaign(row: CampaignRow): BroadcastCampaignView {
  return BroadcastCampaignView.parse({
    id: row.id,
    name: row.name,
    subject: row.subject,
    bodyMarkdown: row.bodyMarkdown,
    bodyText: row.bodyText,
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
    configuration.hasEmailApiKey || configuration.hasUnsubscribeSigningSecret
      ? await readAppSecrets(db, organizationId, "broadcasts")
      : {};
  const rawEmailApiKey = secrets[BROADCASTS_SETTINGS.emailApiKey]?.trim();
  const rawUnsubSecret =
    secrets[BROADCASTS_SETTINGS.unsubscribeSigningSecret]?.trim();
  return {
    ...configuration,
    emailApiKey: rawEmailApiKey ? rawEmailApiKey : null,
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

/**
 * Returns true if `email` is suppressed either in `broadcast_suppressions`
 * OR in `@owneverything/core`'s `workspace_replayed_suppressions`.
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

  return isRecipientSuppressedByReplay(db, organizationId, normalized, [
    ...BROADCAST_REPLAY_SUPPRESSION_SCOPES,
  ]);
}

async function loadSuppressedSetForEmails(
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
  contactId: string;
  email: string;
}

export interface ResolvedAudienceResult {
  preview: BroadcastAudiencePreviewView;
  recipients: ResolvedAudienceRecipient[];
}

export async function resolveCampaignAudience(
  db: DbExecutor,
  organizationId: string,
  filter: BroadcastAudienceFilter,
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
  const candidateByEmail = new Map<string, ResolvedAudienceRecipient>();

  for (const row of rows) {
    const rawEmail = row.email ? normalizeEmail(row.email) : "";
    if (!rawEmail || !EmailAddress.safeParse(rawEmail).success) {
      missingEmailCount += 1;
      continue;
    }
    const attrs =
      row.attributes && typeof row.attributes === "object"
        ? row.attributes
        : {};
    if (isContactOptedOut(attrs, requireOptIn)) {
      optOutCount += 1;
      continue;
    }
    if (!candidateByEmail.has(rawEmail)) {
      candidateByEmail.set(rawEmail, {
        contactId: row.id,
        email: rawEmail,
      });
    }
  }

  const candidateEmails = [...candidateByEmail.keys()];
  const suppressedSet = await loadSuppressedSetForEmails(
    db,
    organizationId,
    candidateEmails,
  );

  let suppressedCount = 0;
  const recipients: ResolvedAudienceRecipient[] = [];
  for (const recipient of candidateByEmail.values()) {
    if (suppressedSet.has(recipient.email)) {
      suppressedCount += 1;
      continue;
    }
    recipients.push(recipient);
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

export async function snapshotCampaignDeliveriesInTx(
  tx: DbExecutor,
  organizationId: string,
  campaign: CampaignRow,
  actor: { kind: string; id: string },
  now: Date,
): Promise<{ recipientCount: number; queuedCount: number }> {
  const audience = await resolveCampaignAudience(
    tx,
    organizationId,
    campaign.audienceFilter ?? {},
  );

  if (audience.recipients.length > 0) {
    const chunkSize = 500;
    for (let i = 0; i < audience.recipients.length; i += chunkSize) {
      const chunk = audience.recipients.slice(i, i + chunkSize);
      await tx
        .insert(broadcastDeliveries)
        .values(
          chunk.map((recipient) => ({
            organizationId,
            id: randomUUID(),
            campaignId: campaign.id,
            contactId: recipient.contactId,
            email: recipient.email,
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
      bouncedCount: sql<number>`count(*) filter (where ${broadcastDeliveries.status} = 'bounced')::int`,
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
