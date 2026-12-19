import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { and, asc, count, desc, eq, gte, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
  AddBroadcastSuppression,
  BroadcastAudiencePage,
  BroadcastAudiencePreviewView,
  BroadcastAudienceSegmentedPreviewResult,
  BroadcastAudienceView,
  BroadcastCampaignPage,
  BroadcastCampaignView,
  BroadcastConsentRecordPage,
  BroadcastConsentRecordView,
  BroadcastDeliveryPage,
  BroadcastDeliveryView,
  BroadcastSenderPage,
  BroadcastSenderView,
  BroadcastSuppressionPage,
  BroadcastSuppressionView,
  BroadcastWebhookEventPage,
  BroadcastWebhookIngestInput,
  BroadcastWebhookIngestResult,
  CancelBroadcastCampaign,
  ContactSuppression,
  CreateBroadcastAudience,
  CreateBroadcastCampaign,
  DnsPreflightResult,
  EmailAddress,
  EmailSender,
  EmailTransportKind,
  ExecutionAuthorizationPort,
  GetBroadcastCampaign,
  ListBroadcastAudiences,
  ListBroadcastCampaigns,
  ListBroadcastConsentRecords,
  ListBroadcastDeliveries,
  ListBroadcastSenders,
  ListBroadcastSuppressions,
  ListBroadcastWebhookEvents,
  PauseBroadcastCampaign,
  PrepareBroadcastCampaignAudience,
  PreviewBroadcastAudience,
  PreviewBroadcastSegmentedAudience,
  RecordBroadcastConsent,
  RegisterBroadcastSender,
  RemoveBroadcastSuppression,
  ResumeBroadcastCampaign,
  RevokeBroadcastConsent,
  ScheduleBroadcastCampaign,
  SegmentedRecipientCandidate,
  SendBroadcastCampaign,
  UpdateBroadcastAudience,
  UpdateBroadcastCampaign,
  UpdateBroadcastSender,
  VerifyBroadcastSenderDns,
  type ApprovalSummary,
} from "@owneverything/contracts";
import {
  ActionError,
  acquireEmailBatchLocks,
  acquireEmailRecipientLock,
  coreSchema,
  hasEmailBulkPort,
  isSendBarrierActive,
  parseUnsubscribeSecrets,
  recordEmailDeliveryFeedback,
  requireWorkspaceMember,
  suppressContactInTx,
  touchRecord,
  tripEmailSenderCircuitBreakerInTx,
  verifySenderDnsPreflight,
  workspaceRole,
  type ActionContext,
  type AgentPresentation,
  type PortRegistry,
  type ServerPlugin,
} from "@owneverything/core";
import {
  openSenderSecret,
  resolveBroadcastsEncryptionKey,
  sealSenderSecret,
} from "./credentials.ts";
import {
  BROADCASTS_CONSENT_SYNC_SERVICE,
  BROADCASTS_UNSUBSCRIBE_SERVICE,
  BROADCASTS_WEBHOOK_SERVICE,
  events,
  manifest,
} from "./index.ts";
import { migrateBroadcasts } from "./migrate.ts";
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
import {
  prepareSegmentationSnapshot,
  type SegmentationSnapshotResult,
} from "./segmentation.ts";
import {
  broadcastsConfiguration,
  buildFrozenAudienceSnapshot,
  computeCampaignDeliveryCounts,
  eventPublisher,
  findBroadcastSenderForCampaign,
  isUnsubscribeSecretConfigured,
  loadAudience,
  loadBroadcastSender,
  loadCampaign,
  normalizeEmail,
  nowDate,
  presentAudience,
  presentCampaign,
  presentConsentRecord,
  presentDelivery,
  presentSender,
  presentSuppression,
  presentWebhookEvent,
  resolveCampaignAudience,
  resolveCampaignAudienceConfig,
  resolveCampaignDeliveryRecipientsInTx,
  resolveSegmentedAudienceCandidatesInTx,
  revokeConsentRecordsInTx,
  snapshotCampaignDeliveriesInTx,
  upsertBroadcastSuppressionInTx,
  upsertConsentRecordInTx,
  type AudienceRow,
  type BroadcastsServerPluginConfig,
  type CampaignRow,
  type SenderRow,
} from "./store.ts";
import { validateBroadcastSubdomain } from "./templates.ts";
import {
  normalizePublicUrl,
  verifyCampaignUnsubscribeToken,
} from "./unsubscribe.ts";
import {
  CIRCUIT_BREAKER_WINDOW_DAYS,
  computeRollingWindowCutoff,
  evaluateBroadcastCircuitBreaker,
} from "./webhooks.ts";
import {
  installBroadcastsWorkerActions,
  nextBroadcastsWakeAt,
  runBroadcastsDeliveryOnce,
} from "./workers.ts";

export {
  BROADCASTS_CONSENT_SYNC_SERVICE,
  BROADCASTS_EMAIL_WORKER,
  BROADCASTS_TARGETING_SERVICE,
  BROADCASTS_UNSUBSCRIBE_SERVICE,
  BROADCASTS_WEBHOOK_SERVICE,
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

const BULK_TRANSPORT = EmailTransportKind.options.find((t) =>
  t.endsWith(".bulk"),
)!;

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

const SaveAudienceSnapshotInput = z.strictObject({
  id: z.uuid(),
  evaluatedAt: z.iso.datetime({ offset: true }),
  candidates: z.array(SegmentedRecipientCandidate),
});

const SyncCaptureConfirmedInput = z.strictObject({
  submissionId: z.string().min(1).max(200),
  formId: z.string().min(1).max(200),
  formSlug: z.string().trim().min(1).max(80),
  emailNormalized: z.string().trim().min(3).max(320),
});

const SyncWorkspaceSuppressionInput = z.union([
  z.strictObject({
    suppressionId: z.uuid(),
    sourceEventId: z.string().trim().min(1).max(200),
  }),
  z.strictObject({
    matchKind: z.enum(["address", "domain"]),
    targetNormalized: z.string().trim().min(1).max(320),
    scope: z.enum(["marketing_all", "broadcast", "outbound"]),
    reason: z.string().trim().min(1).max(120),
    sourceEventId: z.string().trim().min(1).max(200),
  }),
]);

const CaptureConfirmedEventPayload = z.strictObject({
  submissionId: z.string().min(1),
  formId: z.string().min(1),
  formSlug: z.string().min(1),
  emailNormalized: z.string().min(3),
});

const WorkspaceSuppressionAddedPayload = z.strictObject({
  id: z.uuid(),
  matchKind: z.enum(["address", "domain"]),
  scope: z.enum(["marketing_all", "broadcast", "outbound"]),
  reason: z.string(),
});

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

async function requireOwnerUser(ctx: ActionContext) {
  if (ctx.actor.kind !== "user") {
    throw new ActionError(
      "FORBIDDEN",
      "Only workspace owners can manage broadcast senders",
    );
  }
  const role = await requireWorkspaceMember(ctx);
  if (role !== "owner") {
    throw new ActionError(
      "FORBIDDEN",
      "Only workspace owners can manage broadcast senders",
    );
  }
}

function getEncryptionKey(config: BroadcastsServerPluginConfig): Buffer {
  try {
    return resolveBroadcastsEncryptionKey(config.encryptionKey);
  } catch (err) {
    throw new ActionError(
      "CONFLICT",
      err instanceof Error
        ? err.message
        : "Broadcasts encryption key is not configured",
    );
  }
}

async function resolveSendActor(
  ctx: ActionContext,
  rolePermissions?: BroadcastsServerPluginConfig["rolePermissions"],
  options?: {
    allowUnapprovedAutomation?: boolean;
    ports?: PortRegistry;
    actionName?: string;
    campaignId?: string;
  },
): Promise<{ kind: string; id: string }> {
  let verifiedBasis:
    | "direct_human"
    | "approval"
    | "policy_grant"
    | "veto_elapsed"
    | null = null;
  let verifiedResponsibleMemberId: string | null = null;
  if (ctx.executionAuthorizationId) {
    const authPort = options?.ports?.get(ExecutionAuthorizationPort);
    if (!authPort) {
      throw new ActionError(
        "CONFLICT",
        "ExecutionAuthorizationPort is required when executionAuthorizationId is present",
      );
    }
    const ver = await authPort.verifyInTx(ctx.tx, {
      organizationId: ctx.organizationId,
      executionAuthorizationId: ctx.executionAuthorizationId,
      ...(options?.actionName
        ? { expectedActions: [options.actionName] }
        : {}),
      ...(options?.campaignId
        ? {
            expectedTargetRecordRef: {
              module: "broadcasts",
              type: "campaign",
              id: options.campaignId,
            },
          }
        : {}),
      requireUnpausedGrant: true,
    });
    if (!ver.ok) {
      throw new ActionError("FORBIDDEN", ver.reason);
    }
    const memberRole = await workspaceRole(
      ctx.tx,
      ctx.organizationId,
      ver.responsibleMemberId,
    );
    if (memberRole !== "owner" && memberRole !== "editor") {
      throw new ActionError(
        "FORBIDDEN",
        "An owner or editor must authorize campaign delivery",
      );
    }
    if (
      rolePermissions &&
      (!rolePermissions[memberRole].includes("broadcasts:send") ||
        !rolePermissions[memberRole].includes("broadcasts:read"))
    ) {
      throw new ActionError(
        "FORBIDDEN",
        "Authorizing member lacks broadcasts send permission",
      );
    }
    verifiedBasis = ver.basis;
    verifiedResponsibleMemberId = ver.responsibleMemberId;
  }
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
  if (
    verifiedResponsibleMemberId &&
    (verifiedBasis === "policy_grant" ||
      verifiedBasis === "veto_elapsed" ||
      verifiedBasis === "approval")
  ) {
    if (ctx.actor.kind === "agent") {
      return { kind: "agent", id: ctx.actor.id };
    }
    return { kind: "user", id: verifiedResponsibleMemberId };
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
): Promise<{ fromEmail: string; broadcastSenderId: string | null }> {
  if (!normalizePublicUrl(config.publicUrl)) {
    throw new ActionError(
      "CONFLICT",
      "Public URL must be configured before sending campaigns",
    );
  }
  const settings = await broadcastsConfiguration(ctx.tx, ctx.organizationId);

  let registeredSender: SenderRow | null = null;
  if (campaign.broadcastSenderId) {
    registeredSender = await loadBroadcastSender(
      ctx.tx,
      ctx.organizationId,
      campaign.broadcastSenderId,
    );
  } else {
    const candidateFrom = campaign.fromEmail ?? settings.defaultFromEmail;
    if (candidateFrom) {
      registeredSender = await findBroadcastSenderForCampaign(
        ctx.tx,
        ctx.organizationId,
        {
          broadcastSenderId: campaign.broadcastSenderId,
          fromEmail: candidateFrom,
        },
      );
    }
  }

  if (registeredSender) {
    if (
      registeredSender.circuitBreakerPaused ||
      registeredSender.status === "paused_circuit_breaker"
    ) {
      throw new ActionError(
        "CONFLICT",
        "Sender is paused by the bounce/complaint circuit breaker",
      );
    }
    if (registeredSender.status === "disabled") {
      throw new ActionError("CONFLICT", "Registered sender is disabled");
    }
    if (
      registeredSender.status !== "active" ||
      registeredSender.dnsStatusJson?.ok !== true
    ) {
      throw new ActionError(
        "CONFLICT",
        "Registered sender must pass DNS verification before sending",
      );
    }
    const subCheck = validateBroadcastSubdomain(registeredSender.fromAddress);
    if (!subCheck.ok) {
      throw new ActionError("INVALID_INPUT", subCheck.reason);
    }
    if (!registeredSender.apiKeyEncrypted && !settings.hasEmailApiKey) {
      throw new ActionError(
        "INVALID_INPUT",
        "Configure an API key on the registered sender or Broadcasts settings before sending",
      );
    }
    const hasUnsubSecret =
      Boolean(parseUnsubscribeSecrets(config.unsubscribeSecret)) ||
      (await isUnsubscribeSecretConfigured(
        ctx.tx,
        ctx.organizationId,
        config.unsubscribeSecretEnv,
      ));
    if (!hasUnsubSecret) {
      throw new ActionError(
        "INVALID_INPUT",
        "Configure unsubscribeSigningSecret (or OWNEVERYTHING_UNSUBSCRIBE_SECRET) before sending",
      );
    }
    return {
      fromEmail: registeredSender.fromAddress,
      broadcastSenderId: registeredSender.id,
    };
  }

  const fromEmail = campaign.fromEmail ?? settings.defaultFromEmail;
  if (!fromEmail || !EmailAddress.safeParse(fromEmail).success) {
    throw new ActionError(
      "INVALID_INPUT",
      "Configure a sender email address on the campaign or Broadcasts settings before sending",
    );
  }
  const normalizedFrom = normalizeEmail(fromEmail);
  const [matchedCore] = await ctx.tx
    .select({
      id: coreSchema.emailSenders.id,
      status: coreSchema.emailSenders.status,
      dnsStatusJson: coreSchema.emailSenders.dnsStatusJson,
      circuitBreakerPaused: coreSchema.emailSenders.circuitBreakerPaused,
    })
    .from(coreSchema.emailSenders)
    .where(
      and(
        eq(coreSchema.emailSenders.organizationId, ctx.organizationId),
        eq(coreSchema.emailSenders.mailLane, "broadcast_bulk"),
        sql`lower(${coreSchema.emailSenders.fromAddress}) = ${normalizedFrom}`,
      ),
    )
    .orderBy(
      sql`case when ${coreSchema.emailSenders.module} = 'broadcasts' and ${coreSchema.emailSenders.status} = 'active' then 0 when ${coreSchema.emailSenders.module} = 'broadcasts' then 1 when ${coreSchema.emailSenders.status} = 'active' then 2 else 3 end`,
    )
    .limit(1);
  if (!matchedCore) {
    throw new ActionError(
      "CONFLICT",
      `Register and DNS-verify sender "${normalizedFrom}" under Broadcasts -> Senders before sending`,
    );
  }
  if (
    matchedCore.circuitBreakerPaused ||
    matchedCore.status === "paused_circuit_breaker"
  ) {
    throw new ActionError(
      "CONFLICT",
      "Sender is paused by the bounce/complaint circuit breaker",
    );
  }
  if (matchedCore.status === "disabled") {
    throw new ActionError("CONFLICT", "Registered sender is disabled");
  }
  if (
    matchedCore.status !== "active" ||
    matchedCore.dnsStatusJson?.ok !== true
  ) {
    throw new ActionError(
      "CONFLICT",
      `Sender "${normalizedFrom}" must pass DNS verification under Broadcasts -> Senders before sending`,
    );
  }
  if (!settings.hasEmailApiKey) {
    throw new ActionError(
      "INVALID_INPUT",
      "Configure emailApiKey in Broadcasts settings before sending",
    );
  }
  const hasUnsubSecret =
    Boolean(parseUnsubscribeSecrets(config.unsubscribeSecret)) ||
    (await isUnsubscribeSecretConfigured(
      ctx.tx,
      ctx.organizationId,
      config.unsubscribeSecretEnv,
    ));
  if (!hasUnsubSecret) {
    throw new ActionError(
      "INVALID_INPUT",
      "Configure unsubscribeSigningSecret (or OWNEVERYTHING_UNSUBSCRIBE_SECRET) before sending",
    );
  }
  return {
    fromEmail,
    broadcastSenderId: null,
  };
}

function buildBroadcastApprovalPreviewContent(campaign: CampaignRow): {
  body: string;
  bodyFormat: "text" | "html";
  textBody: string | null;
} {
  if (campaign.bodyHtml !== null) {
    return {
      body: campaign.bodyHtml.slice(0, 110_000),
      bodyFormat: "html",
      textBody: (campaign.bodyText ?? campaign.bodyMarkdown).slice(0, 20_000),
    };
  }
  return {
    body: campaign.bodyMarkdown.slice(0, 110_000),
    bodyFormat: "text",
    textBody: campaign.bodyText !== null ? campaign.bodyText.slice(0, 20_000) : null,
  };
}

function buildCampaignApprovalSummary(
  campaign: CampaignRow,
  actionLabel: string,
  extraFields: Array<{ label: string; value: string }>,
  warning: string | null,
): ApprovalSummary {
  const excerptSource =
    campaign.bodyHtml !== null ? campaign.bodyHtml : campaign.bodyMarkdown;
  return {
    record: { module: "broadcasts", type: "campaign", id: campaign.id },
    fields: [
      { label: "Action", value: actionLabel },
      { label: "Campaign", value: campaign.name.slice(0, 500) },
      { label: "Subject", value: campaign.subject.slice(0, 500) },
      ...extraFields,
    ],
    excerpt: excerptSource.slice(0, 1500),
    excerptCut: excerptSource.length > 1500,
    warning: warning ? warning.slice(0, 300) : null,
  };
}

function canonicalFactsJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalFactsJson(entry)).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalFactsJson(v)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function computeCampaignAudienceDefinitionHash(params: {
  audienceId: string | null;
  topicKey: string;
  audienceConfig?: FrozenBroadcastAudience | null;
  audienceFilter?: Record<string, unknown> | null;
}): string {
  if (params.audienceId && params.audienceConfig) {
    return createHash("sha256")
      .update(
        canonicalFactsJson({
          kind: "segmented",
          audienceId: params.audienceId,
          topicKey: params.audienceConfig.topicKey,
          crmListId: params.audienceConfig.crmListId ?? null,
          crmFilter: params.audienceConfig.crmFilterJson ?? null,
          geoFilter: params.audienceConfig.geoFilterJson ?? null,
          tagFilter: params.audienceConfig.tagFilterJson ?? null,
          captureFormSlugs: [
            ...(params.audienceConfig.captureFormSlugs ?? []),
          ].sort(),
          requireDoubleOptIn: params.audienceConfig.requireDoubleOptIn,
        }),
      )
      .digest("hex");
  }
  return createHash("sha256")
    .update(
      canonicalFactsJson({
        kind: "legacy_filter",
        audienceId: null,
        topicKey: params.topicKey,
        audienceFilter: params.audienceFilter ?? {},
      }),
    )
    .digest("hex");
}

type PreparedSegmentationWithHash = SegmentationSnapshotResult & {
  audienceDefinitionHash?: string;
};

async function loadCampaignPolicyFacts(
  ctx: ActionContext & { prepared?: unknown },
  campaignId: string,
  scheduleMeta?: { scheduledForAt: string },
): Promise<Record<string, unknown>> {
  const [campaign] = await ctx.tx
    .select()
    .from(broadcastCampaigns)
    .where(
      and(
        eq(broadcastCampaigns.organizationId, ctx.organizationId),
        eq(broadcastCampaigns.id, campaignId),
      ),
    )
    .for("update");
  if (!campaign) return {};

  const prepared = ctx.prepared as PreparedSegmentationWithHash | null | undefined;
  let recipientCount = 0;
  let audienceConfig: FrozenBroadcastAudience | null = null;
  if (campaign.audienceId) {
    audienceConfig = await resolveCampaignAudienceConfig(
      ctx.tx,
      ctx.organizationId,
      campaign,
      "share",
    );
    const candidates =
      campaign.audienceSnapshotJson ?? prepared?.candidates ?? null;
    if (!audienceConfig || !candidates) {
      throw new ActionError(
        "CONFLICT",
        "Segmented audience snapshot could not be resolved for approval policy evaluation",
      );
    }
    if (prepared?.audienceDefinitionHash && !campaign.audienceSnapshotJson) {
      const liveHash = computeCampaignAudienceDefinitionHash({
        audienceId: campaign.audienceId,
        topicKey: campaign.topicKey,
        audienceConfig,
        audienceFilter: campaign.audienceFilter ?? {},
      });
      if (liveHash !== prepared.audienceDefinitionHash) {
        throw new ActionError(
          "CONFLICT",
          "Segmented audience changed before evaluation; retry",
        );
      }
    }
    const resolved = await resolveSegmentedAudienceCandidatesInTx(
      ctx.tx,
      ctx.organizationId,
      audienceConfig,
      candidates,
    );
    recipientCount = resolved.eligible.length;
  } else {
    const audience = await resolveCampaignAudience(
      ctx.tx,
      ctx.organizationId,
      campaign.audienceFilter ?? {},
      { topicKey: campaign.topicKey },
    );
    recipientCount = audience.preview.sendableCount;
  }

  let senderId: string | null = campaign.broadcastSenderId ?? null;
  if (!senderId) {
    const settings = await broadcastsConfiguration(ctx.tx, ctx.organizationId);
    const candidateFrom = campaign.fromEmail ?? settings.defaultFromEmail;
    if (candidateFrom) {
      const registeredSender = await findBroadcastSenderForCampaign(
        ctx.tx,
        ctx.organizationId,
        {
          broadcastSenderId: campaign.broadcastSenderId,
          fromEmail: candidateFrom,
        },
      );
      senderId = registeredSender?.id ?? null;
    }
  }

  const targetRecordRef = {
    module: "broadcasts",
    type: "campaign",
    id: campaign.id,
  };

  if (scheduleMeta) {
    const audienceDefinitionHash = computeCampaignAudienceDefinitionHash({
      audienceId: campaign.audienceId ?? null,
      topicKey: campaign.topicKey,
      audienceConfig,
      audienceFilter: campaign.audienceFilter ?? {},
    });
    return {
      recipientCount,
      audienceId: campaign.audienceId ?? null,
      audienceDefinitionHash,
      senderId,
      scheduledForAt: scheduleMeta.scheduledForAt,
      externalSend: true,
      allowedRecipientScope: "pinned_audience",
      targetRecordRef,
    };
  }

  return {
    recipientCount,
    audienceId: campaign.audienceId ?? null,
    senderId,
    targetRecordRef,
  };
}

function isBroadcastDisabledError(err: unknown): boolean {
  return (
    err instanceof ActionError &&
    err.code === "FORBIDDEN" &&
    /disabled in this workspace/i.test(err.message)
  );
}

export function createBroadcastsServerPlugin(
  config: BroadcastsServerPluginConfig = {},
): ServerPlugin {
  return {
    manifest,
    migrate: migrateBroadcasts,
    migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)),
    install(context) {
      const { actions, bus, execute } = context;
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
          runBroadcastsDeliveryOnce(
            { runtime, db, ports, bus, config },
            organizationId,
            { signal },
          ),
      });

      /* ---- Registered Senders ---- */

      actions.register("broadcasts", {
        name: "broadcasts.sender.register",
        description:
          "Owners only: register a dedicated-subdomain bulk broadcast sender with DNS preflight and sealed credentials.",
        permission: "broadcasts:manage",
        mutation: true,
        riskTier: "admin",
        agentInvocable: false,
        personalAiCallable: false,
        automationCallable: false,
        governanceExcluded: true,
        input: RegisterBroadcastSender,
        output: BroadcastSenderView,
        touches: (_, out) => [
          { module: "broadcasts", type: "broadcast_sender", id: out.id },
        ],
        authorize: async (_, ctx) => requireOwnerUser(ctx),
        handler: async (input, ctx) => {
          const normalizedFrom = normalizeEmail(input.fromAddress);
          const subCheck = validateBroadcastSubdomain(normalizedFrom);
          if (!subCheck.ok) {
            throw new ActionError("INVALID_INPUT", subCheck.reason);
          }

          const coreSender = EmailSender.parse(
            await actions.invoke(
              "workspace.email.sender.register",
              {
                senderKey: input.senderKey,
                module: "broadcasts",
                fromAddress: normalizedFrom,
                mailLane: "broadcast_bulk",
                providerKind: input.providerKind,
                transport: BULK_TRANSPORT,
                isRootDomain: false,
                dkimSelectors: input.dkimSelectors,
                dailyCap: input.dailyCap,
              },
              ctx,
            ),
          );

          const senderId = randomUUID();
          let apiKeyEncrypted: string | null = null;
          let webhookSecretEncrypted: string | null = null;
          if (input.apiKey !== undefined || input.webhookSecret !== undefined) {
            const encKey = getEncryptionKey(config);
            if (input.apiKey !== undefined) {
              apiKeyEncrypted = sealSenderSecret(
                input.apiKey,
                encKey,
                ctx.organizationId,
                senderId,
                1,
                "api_key",
              );
            }
            if (input.webhookSecret !== undefined) {
              webhookSecretEncrypted = sealSenderSecret(
                input.webhookSecret,
                encKey,
                ctx.organizationId,
                senderId,
                1,
                "webhook_secret",
              );
            }
          }

          const now = nowDate();
          const [created] = await ctx.tx
            .insert(broadcastSenders)
            .values({
              organizationId: ctx.organizationId,
              id: senderId,
              emailSenderId: coreSender.id,
              senderKey: coreSender.senderKey,
              label: input.label,
              providerKind: input.providerKind,
              fromAddress: coreSender.fromAddress,
              replyTo: input.replyTo ? normalizeEmail(input.replyTo) : null,
              domainNormalized: subCheck.domainNormalized,
              dkimSelectors: input.dkimSelectors,
              credentialVersion: 1,
              apiKeyEncrypted,
              webhookSecretEncrypted,
              status: coreSender.status,
              dailyCap: coreSender.dailyCap,
              version: 1,
              createdAt: now,
              updatedAt: now,
            })
            .returning();

          const view = presentSender(created!);
          await publish(
            "broadcasts.sender.changed",
            view.id,
            {
              senderId: view.id,
              emailSenderId: view.emailSenderId,
              status: view.status,
              version: view.version,
            },
            ctx,
          );
          return view;
        },
      });

      actions.register("broadcasts", {
        name: "broadcasts.sender.verifyDns",
        description:
          "Owners only: run SPF/DKIM/DMARC/MX DNS preflight for a registered broadcast sender outside DB transactions.",
        permission: "broadcasts:manage",
        mutation: true,
        riskTier: "admin",
        agentInvocable: false,
        personalAiCallable: false,
        input: VerifyBroadcastSenderDns,
        output: BroadcastSenderView,
        touches: (_, out) => [
          { module: "broadcasts", type: "broadcast_sender", id: out.id },
        ],
        prepareOutsideTx: async (input, { db, organizationId }) => {
          const [row] = await db
            .select({
              domainNormalized: broadcastSenders.domainNormalized,
              providerKind: broadcastSenders.providerKind,
              dkimSelectors: broadcastSenders.dkimSelectors,
            })
            .from(broadcastSenders)
            .where(
              and(
                eq(broadcastSenders.organizationId, organizationId),
                eq(broadcastSenders.id, input.id),
              ),
            )
            .limit(1);
          if (!row) return null;
          const selectors =
            input.dkimSelectors ?? row.dkimSelectors ?? [];
          return verifySenderDnsPreflight(row.domainNormalized, {
            providerKind: row.providerKind,
            ...(selectors.length > 0 ? { dkimSelectors: selectors } : {}),
          });
        },
        authorize: async (_, ctx) => requireOwnerUser(ctx),
        handler: async (input, ctx) => {
          const existing = await loadBroadcastSender(
            ctx.tx,
            ctx.organizationId,
            input.id,
            false,
          );
          if (
            input.expectedVersion !== undefined &&
            existing.version !== input.expectedVersion
          ) {
            throw new ActionError(
              "CONFLICT",
              "Broadcast sender changed; reload before continuing",
            );
          }

          // Canonical lock order: email_senders FIRST (via workspace.email.sender.verifyDns) -> broadcast_senders
          const coreSender = EmailSender.parse(
            await actions.invoke(
              "workspace.email.sender.verifyDns",
              {
                id: existing.emailSenderId,
                ...(input.dkimSelectors
                  ? { dkimSelectors: input.dkimSelectors }
                  : {}),
              },
              { ...ctx, prepared: ctx.prepared },
            ),
          );

          const locked = await loadBroadcastSender(
            ctx.tx,
            ctx.organizationId,
            input.id,
            true,
          );
          if (
            input.expectedVersion !== undefined &&
            locked.version !== input.expectedVersion
          ) {
            throw new ActionError(
              "CONFLICT",
              "Broadcast sender changed; reload before continuing",
            );
          }

          const preflight = DnsPreflightResult.nullable().parse(
            ctx.prepared ?? coreSender.dnsStatus ?? null,
          );
          const now = nowDate();
          const [updated] = await ctx.tx
            .update(broadcastSenders)
            .set({
              ...(input.dkimSelectors
                ? { dkimSelectors: input.dkimSelectors }
                : {}),
              status: coreSender.status,
              dnsCheckedAt: coreSender.dnsCheckedAt
                ? new Date(coreSender.dnsCheckedAt)
                : now,
              dnsStatusJson: preflight,
              dailyCap: coreSender.dailyCap,
              version: locked.version + 1,
              updatedAt: now,
            })
            .where(
              and(
                eq(broadcastSenders.organizationId, ctx.organizationId),
                eq(broadcastSenders.id, locked.id),
                eq(broadcastSenders.version, locked.version),
              ),
            )
            .returning();

          if (!updated) {
            throw new ActionError(
              "CONFLICT",
              "Broadcast sender changed; reload before continuing",
            );
          }

          const view = presentSender(updated);
          await publish(
            "broadcasts.sender.dns_verified",
            view.id,
            {
              senderId: view.id,
              domainNormalized: view.domainNormalized,
              ok: view.dnsStatus?.ok ?? false,
            },
            ctx,
          );
          await publish(
            "broadcasts.sender.changed",
            view.id,
            {
              senderId: view.id,
              emailSenderId: view.emailSenderId,
              status: view.status,
              version: view.version,
            },
            ctx,
          );
          return view;
        },
      });

      actions.register("broadcasts", {
        name: "broadcasts.sender.update",
        description:
          "Owners only: update sender label/secrets, enable/disable sender, or reset circuit breaker.",
        permission: "broadcasts:manage",
        mutation: true,
        riskTier: "admin",
        agentInvocable: false,
        personalAiCallable: false,
        automationCallable: false,
        governanceExcluded: true,
        input: UpdateBroadcastSender,
        output: BroadcastSenderView,
        touches: (_, out) => [
          { module: "broadcasts", type: "broadcast_sender", id: out.id },
        ],
        authorize: async (_, ctx) => requireOwnerUser(ctx),
        handler: async (input, ctx) => {
          const existing = await loadBroadcastSender(
            ctx.tx,
            ctx.organizationId,
            input.id,
            false,
          );
          if (
            input.expectedVersion !== undefined &&
            existing.version !== input.expectedVersion
          ) {
            throw new ActionError(
              "CONFLICT",
              "Broadcast sender changed; reload before continuing",
            );
          }

          let coreSender: EmailSender | null = null;
          if (input.status !== undefined || input.resetCircuitBreaker) {
            const targetStatus =
              input.status ??
              (existing.status === "disabled" ? "disabled" : "active");
            coreSender = EmailSender.parse(
              await actions.invoke(
                "workspace.email.sender.setStatus",
                {
                  id: existing.emailSenderId,
                  status: targetStatus,
                  ...(input.resetCircuitBreaker
                    ? { resetCircuitBreaker: true }
                    : {}),
                  ...(input.reason ? { reason: input.reason } : {}),
                },
                ctx,
              ),
            );
          }

          const locked = await loadBroadcastSender(
            ctx.tx,
            ctx.organizationId,
            input.id,
            true,
          );
          if (
            input.expectedVersion !== undefined &&
            locked.version !== input.expectedVersion
          ) {
            throw new ActionError(
              "CONFLICT",
              "Broadcast sender changed; reload before continuing",
            );
          }

          let nextCredentialVersion = locked.credentialVersion;
          let nextApiKeyEncrypted = locked.apiKeyEncrypted;
          let nextWebhookSecretEncrypted = locked.webhookSecretEncrypted;

          if (input.apiKey !== undefined || input.webhookSecret !== undefined) {
            const encKey = getEncryptionKey(config);
            nextCredentialVersion = locked.credentialVersion + 1;

            // Open untouched sibling secret under old credentialVersion and re-seal under nextCredentialVersion
            const plainApiKey =
              input.apiKey !== undefined
                ? input.apiKey
                : locked.apiKeyEncrypted
                  ? openSenderSecret(
                      locked.apiKeyEncrypted,
                      encKey,
                      ctx.organizationId,
                      locked.id,
                      locked.credentialVersion,
                      "api_key",
                    )
                  : null;
            const plainWebhookSecret =
              input.webhookSecret !== undefined
                ? input.webhookSecret
                : locked.webhookSecretEncrypted
                  ? openSenderSecret(
                      locked.webhookSecretEncrypted,
                      encKey,
                      ctx.organizationId,
                      locked.id,
                      locked.credentialVersion,
                      "webhook_secret",
                    )
                  : null;

            nextApiKeyEncrypted =
              plainApiKey !== null
                ? sealSenderSecret(
                    plainApiKey,
                    encKey,
                    ctx.organizationId,
                    locked.id,
                    nextCredentialVersion,
                    "api_key",
                  )
                : null;
            nextWebhookSecretEncrypted =
              plainWebhookSecret !== null
                ? sealSenderSecret(
                    plainWebhookSecret,
                    encKey,
                    ctx.organizationId,
                    locked.id,
                    nextCredentialVersion,
                    "webhook_secret",
                  )
                : null;
          }

          const now = nowDate();
          const resetCb = input.resetCircuitBreaker === true;
          const nextStatus = coreSender
            ? coreSender.status
            : locked.status;

          const [updated] = await ctx.tx
            .update(broadcastSenders)
            .set({
              ...(input.label !== undefined ? { label: input.label } : {}),
              ...(input.replyTo !== undefined
                ? {
                    replyTo: input.replyTo
                      ? normalizeEmail(input.replyTo)
                      : null,
                  }
                : {}),
              ...(input.dkimSelectors !== undefined
                ? { dkimSelectors: input.dkimSelectors }
                : {}),
              ...(input.dailyCap !== undefined
                ? { dailyCap: input.dailyCap }
                : {}),
              credentialVersion: nextCredentialVersion,
              apiKeyEncrypted: nextApiKeyEncrypted,
              webhookSecretEncrypted: nextWebhookSecretEncrypted,
              status: nextStatus,
              ...(resetCb
                ? {
                    circuitBreakerPaused: false,
                    circuitBreakerReason: null,
                    pausedAt: null,
                    cbResetAt: now,
                    cbResetSentTotal: locked.sentCountTotal,
                    cbResetBouncedTotal: locked.bouncedCountTotal,
                    cbResetComplainedTotal: locked.complainedCountTotal,
                  }
                : {}),
              version: locked.version + 1,
              updatedAt: now,
            })
            .where(
              and(
                eq(broadcastSenders.organizationId, ctx.organizationId),
                eq(broadcastSenders.id, locked.id),
                eq(broadcastSenders.version, locked.version),
              ),
            )
            .returning();

          if (!updated) {
            throw new ActionError(
              "CONFLICT",
              "Broadcast sender changed; reload before continuing",
            );
          }

          const view = presentSender(updated);
          await publish(
            "broadcasts.sender.changed",
            view.id,
            {
              senderId: view.id,
              emailSenderId: view.emailSenderId,
              status: view.status,
              version: view.version,
            },
            ctx,
          );
          return view;
        },
      });

      actions.register("broadcasts", {
        name: "broadcasts.sender.list",
        description: "List registered broadcast senders.",
        permission: "broadcasts:read",
        mutation: false,
        riskTier: "read",
        input: ListBroadcastSenders,
        output: BroadcastSenderPage,
        authorize: async (_, ctx) => requireMemberReader(ctx),
        handler: async (input, ctx) => {
          const conditions = [
            eq(broadcastSenders.organizationId, ctx.organizationId),
          ];
          if (input.status) {
            conditions.push(eq(broadcastSenders.status, input.status));
          }
          if (input.cursor) {
            const { at, id } = parseCursor(input.cursor);
            conditions.push(
              or(
                lt(broadcastSenders.createdAt, at),
                and(
                  eq(broadcastSenders.createdAt, at),
                  lt(broadcastSenders.id, id),
                ),
              )!,
            );
          }
          const rows = await ctx.tx
            .select()
            .from(broadcastSenders)
            .where(and(...conditions))
            .orderBy(
              desc(broadcastSenders.createdAt),
              desc(broadcastSenders.id),
            )
            .limit(input.limit + 1);
          const hasMore = rows.length > input.limit;
          const pageRows = hasMore ? rows.slice(0, input.limit) : rows;
          const tail = pageRows[pageRows.length - 1];
          return {
            rows: pageRows.map(presentSender),
            nextCursor:
              hasMore && tail ? `${tail.createdAt.toISOString()}~${tail.id}` : null,
          };
        },
      });

      /* ---- Segmented Audiences ---- */

      actions.register("broadcasts", {
        name: "broadcasts.audience.create",
        description:
          "Create a segmented broadcast audience backed by CRM lists/filters/geo/tags and topic DOI consent.",
        permission: "broadcasts:write",
        mutation: true,
        riskTier: "internal_write",
        agentInvocable: true,
        input: CreateBroadcastAudience,
        output: BroadcastAudienceView,
        touches: (_, out) => [
          { module: "broadcasts", type: "audience", id: out.id },
        ],
        authorize: async (_, ctx) => requireMemberWriter(ctx),
        handler: async (input, ctx) => {
          const now = nowDate();
          const [created] = await ctx.tx
            .insert(broadcastAudiences)
            .values({
              organizationId: ctx.organizationId,
              id: randomUUID(),
              name: input.name,
              slug: input.slug,
              description: input.description ?? null,
              topicKey: input.topicKey,
              crmListId: input.crmListId ?? null,
              crmFilterJson: input.crmFilter ?? null,
              geoFilterJson: input.geoFilter ?? null,
              tagFilterJson: input.tagFilter ?? null,
              captureFormSlugs: input.captureFormSlugs,
              requireDoubleOptIn: input.requireDoubleOptIn,
              estimatedCount: 0,
              version: 1,
              createdBy: ctx.actor.id,
              createdAt: now,
              updatedAt: now,
            })
            .returning()
            .catch((err: unknown) => {
              if (
                typeof err === "object" &&
                err !== null &&
                "code" in err &&
                (err as { code?: string }).code === "23505"
              ) {
                throw new ActionError(
                  "CONFLICT",
                  `Audience slug "${input.slug}" already exists`,
                );
              }
              throw err;
            });

          const view = presentAudience(created!);
          await publish(
            "broadcasts.audience.changed",
            view.id,
            {
              audienceId: view.id,
              slug: view.slug,
              topicKey: view.topicKey,
              version: view.version,
            },
            ctx,
          );
          return view;
        },
      });

      actions.register("broadcasts", {
        name: "broadcasts.audience.update",
        description:
          "Update a segmented broadcast audience definition with optimistic version check.",
        permission: "broadcasts:write",
        mutation: true,
        riskTier: "internal_write",
        agentInvocable: true,
        input: UpdateBroadcastAudience,
        output: BroadcastAudienceView,
        touches: (_, out) => [
          { module: "broadcasts", type: "audience", id: out.id },
        ],
        authorize: async (_, ctx) => requireMemberWriter(ctx),
        handler: async (input, ctx) => {
          const current = await loadAudience(
            ctx.tx,
            ctx.organizationId,
            input.id,
          );
          if (
            input.expectedVersion !== undefined &&
            current.version !== input.expectedVersion
          ) {
            throw new ActionError(
              "CONFLICT",
              "Broadcast audience changed; reload before continuing",
            );
          }

          const now = nowDate();
          const [updated] = await ctx.tx
            .update(broadcastAudiences)
            .set({
              ...(input.name !== undefined ? { name: input.name } : {}),
              ...(input.description !== undefined
                ? { description: input.description }
                : {}),
              ...(input.topicKey !== undefined
                ? { topicKey: input.topicKey }
                : {}),
              ...(input.crmListId !== undefined
                ? { crmListId: input.crmListId }
                : {}),
              ...(input.crmFilter !== undefined
                ? { crmFilterJson: input.crmFilter }
                : {}),
              ...(input.geoFilter !== undefined
                ? { geoFilterJson: input.geoFilter }
                : {}),
              ...(input.tagFilter !== undefined
                ? { tagFilterJson: input.tagFilter }
                : {}),
              ...(input.captureFormSlugs !== undefined
                ? { captureFormSlugs: input.captureFormSlugs }
                : {}),
              version: current.version + 1,
              updatedAt: now,
            })
            .where(
              and(
                eq(broadcastAudiences.organizationId, ctx.organizationId),
                eq(broadcastAudiences.id, current.id),
                eq(broadcastAudiences.version, current.version),
              ),
            )
            .returning();

          if (!updated) {
            throw new ActionError(
              "CONFLICT",
              "Broadcast audience changed; reload before continuing",
            );
          }

          const view = presentAudience(updated);
          await publish(
            "broadcasts.audience.changed",
            view.id,
            {
              audienceId: view.id,
              slug: view.slug,
              topicKey: view.topicKey,
              version: view.version,
            },
            ctx,
          );
          return view;
        },
      });

      actions.register("broadcasts", {
        name: "broadcasts.audience.list",
        description: "List segmented broadcast audiences.",
        permission: "broadcasts:read",
        mutation: false,
        riskTier: "read",
        input: ListBroadcastAudiences,
        output: BroadcastAudiencePage,
        authorize: async (_, ctx) => requireMemberReader(ctx),
        handler: async (input, ctx) => {
          const conditions = [
            eq(broadcastAudiences.organizationId, ctx.organizationId),
          ];
          if (input.topicKey) {
            conditions.push(eq(broadcastAudiences.topicKey, input.topicKey));
          }
          if (input.cursor) {
            const { at, id } = parseCursor(input.cursor);
            conditions.push(
              or(
                lt(broadcastAudiences.createdAt, at),
                and(
                  eq(broadcastAudiences.createdAt, at),
                  lt(broadcastAudiences.id, id),
                ),
              )!,
            );
          }
          const rows = await ctx.tx
            .select()
            .from(broadcastAudiences)
            .where(and(...conditions))
            .orderBy(
              desc(broadcastAudiences.createdAt),
              desc(broadcastAudiences.id),
            )
            .limit(input.limit + 1);
          const hasMore = rows.length > input.limit;
          const pageRows = hasMore ? rows.slice(0, input.limit) : rows;
          const tail = pageRows[pageRows.length - 1];
          return {
            rows: pageRows.map(presentAudience),
            nextCursor:
              hasMore && tail ? `${tail.createdAt.toISOString()}~${tail.id}` : null,
          };
        },
      });

      actions.register("broadcasts", {
        name: "broadcasts.audience.preview",
        description:
          "Evaluate CRM segmentation outside transactions and filter against live suppressions and DOI consent.",
        permission: "broadcasts:read",
        mutation: false,
        riskTier: "read",
        input: PreviewBroadcastSegmentedAudience,
        output: BroadcastAudienceSegmentedPreviewResult,
        prepareOutsideTx: async (input, { db, organizationId }) => {
          const [audience] = await db
            .select()
            .from(broadcastAudiences)
            .where(
              and(
                eq(broadcastAudiences.organizationId, organizationId),
                eq(broadcastAudiences.id, input.id),
              ),
            )
            .limit(1);
          if (!audience) return null;
          return prepareSegmentationSnapshot({
            execute,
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
        },
        authorize: async (_, ctx) => requireMemberReader(ctx),
        handler: async (input, ctx) => {
          const audience = await loadAudience(
            ctx.tx,
            ctx.organizationId,
            input.id,
          );
          const snapshot = ctx.prepared as SegmentationSnapshotResult | null;
          if (!snapshot) {
            throw new ActionError(
              "CONFLICT",
              "Audience segmentation snapshot missing",
            );
          }
          const resolved = await resolveSegmentedAudienceCandidatesInTx(
            ctx.tx,
            ctx.organizationId,
            audience,
            snapshot.candidates,
          );
          const eligibleEmailSet = new Set(
            resolved.eligible.map((r) => normalizeEmail(r.email)),
          );
          const sample = snapshot.candidates
            .filter((c) => eligibleEmailSet.has(normalizeEmail(c.emailNormalized)))
            .slice(0, input.limit);

          return {
            audienceId: audience.id,
            totalMatchedCrm: snapshot.totalMatchedCrm,
            eligibleCount: resolved.eligible.length,
            excludedMissingConsentCount: resolved.missingConsentCount,
            excludedSuppressedCount: resolved.suppressedCount,
            sample,
            evaluatedAt: snapshot.evaluatedAt,
          };
        },
      });

      /* ---- Consent Ledger ---- */

      actions.register("broadcasts", {
        name: "broadcasts.consent.record",
        description:
          "Record verified double-opt-in or import consent for an email address and topic.",
        permission: "broadcasts:write",
        mutation: true,
        riskTier: "internal_write",
        governanceCategories: ["compliance"],
        agentInvocable: true,
        alwaysRequireAgentApproval: true,
        input: RecordBroadcastConsent,
        output: BroadcastConsentRecordView,
        touches: (_, out) => [
          { module: "broadcasts", type: "consent_record", id: out.id },
        ],
        authorize: async (input, ctx) => {
          await requireMemberWriter(ctx);
          if (
            ctx.actor.kind !== "service" &&
            ((input.proofKind as string) === "capture_doi" ||
              input.sourceModule?.trim().toLowerCase() === "capture" ||
              input.consentSource.trim().toLowerCase().startsWith("capture:"))
          ) {
            throw new ActionError(
              "FORBIDDEN",
              "Only the capture sync service can record capture_doi consent",
            );
          }
        },
        approvalSummary: async (input) => ({
          record: null,
          fields: [
            { label: "Action", value: "Record broadcast consent" },
            { label: "Email", value: normalizeEmail(input.email).slice(0, 500) },
            { label: "Topic", value: input.topicKey.slice(0, 500) },
            { label: "Proof kind", value: input.proofKind },
            {
              label: "Consent source",
              value: input.consentSource.slice(0, 500),
            },
          ],
          excerpt: null,
          excerptCut: false,
          warning: null,
        }),
        handler: async (input, ctx) => {
          if (
            ctx.actor.kind !== "service" &&
            ((input.proofKind as string) === "capture_doi" ||
              input.sourceModule?.trim().toLowerCase() === "capture" ||
              input.consentSource.trim().toLowerCase().startsWith("capture:"))
          ) {
            throw new ActionError(
              "FORBIDDEN",
              "Only the capture sync service can record capture_doi consent",
            );
          }
          const now = nowDate();
          const email = normalizeEmail(input.email);
          const { row } = await upsertConsentRecordInTx(ctx.tx, bus, {
            organizationId: ctx.organizationId,
            email,
            topicKey: input.topicKey,
            proofKind: input.proofKind,
            consentSource: input.consentSource,
            sourceModule: input.sourceModule ?? null,
            sourceRecordId: input.sourceRecordId ?? null,
            verificationTokenHash: input.verificationTokenHash ?? null,
            confirmedAt: input.confirmedAt ? new Date(input.confirmedAt) : now,
            actor: ctx.actor,
            now,
          });
          return presentConsentRecord(row);
        },
      });

      actions.register("broadcasts", {
        name: "broadcasts.consent.revoke",
        description:
          "Revoke broadcast consent for an email address (optionally scoped to one topic).",
        permission: "broadcasts:write",
        mutation: true,
        riskTier: "internal_write",
        governanceCategories: ["compliance"],
        agentInvocable: true,
        input: RevokeBroadcastConsent,
        output: z.strictObject({ revokedCount: z.number().int().nonnegative() }),
        authorize: async (_, ctx) => requireMemberWriter(ctx),
        handler: async (input, ctx) => {
          const now = nowDate();
          const email = normalizeEmail(input.email);
          const { revokedCount } = await revokeConsentRecordsInTx(
            ctx.tx,
            bus,
            {
              organizationId: ctx.organizationId,
              matchKind: "address",
              target: email,
              ...(input.topicKey ? { topicKey: input.topicKey } : {}),
              reason: input.reason,
              actor: ctx.actor,
              now,
            },
          );
          return { revokedCount };
        },
      });

      actions.register("broadcasts", {
        name: "broadcasts.consent.list",
        description: "List consent records for the workspace.",
        permission: "broadcasts:read",
        mutation: false,
        riskTier: "read",
        input: ListBroadcastConsentRecords,
        output: BroadcastConsentRecordPage,
        authorize: async (_, ctx) => requireMemberReader(ctx),
        handler: async (input, ctx) => {
          const conditions = [
            eq(broadcastConsentRecords.organizationId, ctx.organizationId),
          ];
          if (input.email) {
            conditions.push(
              eq(
                broadcastConsentRecords.emailNormalized,
                normalizeEmail(input.email),
              ),
            );
          }
          if (input.topicKey) {
            conditions.push(
              eq(broadcastConsentRecords.topicKey, input.topicKey),
            );
          }
          if (input.status) {
            conditions.push(eq(broadcastConsentRecords.status, input.status));
          }
          if (input.cursor) {
            const { at, id } = parseCursor(input.cursor);
            conditions.push(
              or(
                lt(broadcastConsentRecords.createdAt, at),
                and(
                  eq(broadcastConsentRecords.createdAt, at),
                  lt(broadcastConsentRecords.id, id),
                ),
              )!,
            );
          }
          const rows = await ctx.tx
            .select()
            .from(broadcastConsentRecords)
            .where(and(...conditions))
            .orderBy(
              desc(broadcastConsentRecords.createdAt),
              desc(broadcastConsentRecords.id),
            )
            .limit(input.limit + 1);
          const hasMore = rows.length > input.limit;
          const pageRows = hasMore ? rows.slice(0, input.limit) : rows;
          const tail = pageRows[pageRows.length - 1];
          return {
            rows: pageRows.map(presentConsentRecord),
            nextCursor:
              hasMore && tail ? `${tail.createdAt.toISOString()}~${tail.id}` : null,
          };
        },
      });

      actions.register("broadcasts", {
        name: "broadcasts.consent.syncCapture",
        description:
          "Service-only outbox sync handler recording DOI consent when capture.submission.confirmed fires.",
        permission: "broadcasts:mail",
        mutation: true,
        riskTier: "admin",
        agentInvocable: false,
        personalAiCallable: false,
        input: SyncCaptureConfirmedInput,
        output: BroadcastConsentRecordView,
        touches: (_, out) => [
          { module: "broadcasts", type: "consent_record", id: out.id },
        ],
        authorize: async (_, ctx) => {
          if (
            ctx.actor.kind !== "service" ||
            ctx.actor.id !== BROADCASTS_CONSENT_SYNC_SERVICE
          ) {
            throw new ActionError(
              "FORBIDDEN",
              "Broadcast consent sync service required",
            );
          }
        },
        handler: async (input, ctx) => {
          const now = nowDate();
          const email = normalizeEmail(input.emailNormalized);
          const { row } = await upsertConsentRecordInTx(ctx.tx, bus, {
            organizationId: ctx.organizationId,
            email,
            topicKey: "*",
            proofKind: "capture_doi",
            consentSource: `capture:${input.formSlug}`,
            sourceModule: "capture",
            sourceRecordId: input.submissionId,
            confirmedAt: now,
            actor: ctx.actor,
            now,
          });
          return presentConsentRecord(row);
        },
      });

      actions.register("broadcasts", {
        name: "broadcasts.suppression.syncWorkspace",
        description:
          "Service-only outbox sync handler revoking consent and mirroring address suppressions from workspace core.",
        permission: "broadcasts:mail",
        mutation: true,
        riskTier: "admin",
        agentInvocable: false,
        personalAiCallable: false,
        input: SyncWorkspaceSuppressionInput,
        output: z.strictObject({
          revokedCount: z.number().int().nonnegative(),
          mirroredAddress: z.boolean(),
        }),
        authorize: async (_, ctx) => {
          if (
            ctx.actor.kind !== "service" ||
            ctx.actor.id !== BROADCASTS_CONSENT_SYNC_SERVICE
          ) {
            throw new ActionError(
              "FORBIDDEN",
              "Broadcast consent sync service required",
            );
          }
        },
        handler: async (input, ctx) => {
          let matchKind: "address" | "domain";
          let targetNormalized: string;
          let scope: "marketing_all" | "broadcast" | "outbound";
          let reason: string;

          if ("suppressionId" in input) {
            let suppression: z.infer<typeof ContactSuppression> | null = null;
            try {
              suppression = ContactSuppression.nullable().parse(
                await actions.invoke(
                  "workspace.suppression.get",
                  { id: input.suppressionId },
                  ctx,
                ),
              );
            } catch (err) {
              if (err instanceof ActionError && err.code === "NOT_FOUND") {
                return { revokedCount: 0, mirroredAddress: false };
              }
              throw err;
            }
            if (!suppression || suppression.revokedAt !== null) {
              return { revokedCount: 0, mirroredAddress: false };
            }
            if (
              suppression.scope !== "marketing_all" &&
              suppression.scope !== "broadcast"
            ) {
              return { revokedCount: 0, mirroredAddress: false };
            }
            matchKind = suppression.matchKind;
            targetNormalized = suppression.targetNormalized;
            scope = suppression.scope;
            reason = suppression.reason;
          } else {
            matchKind = input.matchKind;
            targetNormalized = input.targetNormalized;
            scope = input.scope;
            reason = input.reason;
          }

          const now = nowDate();
          await acquireEmailRecipientLock(
            ctx.tx,
            ctx.organizationId,
            targetNormalized,
          );
          const { revokedCount } = await revokeConsentRecordsInTx(
            ctx.tx,
            bus,
            {
              organizationId: ctx.organizationId,
              matchKind,
              target: targetNormalized,
              reason: `workspace_suppression_${reason}`,
              actor: ctx.actor,
              now,
              recordMarkerIfNone: matchKind === "address",
            },
          );

          let mirroredAddress = false;
          if (
            matchKind === "address" &&
            EmailAddress.safeParse(targetNormalized).success
          ) {
            const mappedReason =
              reason === "hard_bounce"
                ? ("hard_bounce" as const)
                : reason === "complaint"
                  ? ("complaint" as const)
                  : reason === "manual_dnc"
                    ? ("manual" as const)
                    : ("unsubscribe" as const);
            const { row, alreadyExisted } = await upsertBroadcastSuppressionInTx(
              ctx.tx,
              {
                organizationId: ctx.organizationId,
                email: targetNormalized,
                reason: mappedReason,
                source: `workspace_suppression:${scope}`,
                campaignId: null,
                createdBy: null,
                now,
              },
            );
            touchRecord(ctx, {
              module: "broadcasts",
              type: "suppression",
              id: row.id,
            });
            mirroredAddress = true;
            if (!alreadyExisted) {
              await publish(
                "broadcasts.suppression.added",
                row.id,
                {
                  id: row.id,
                  reason: row.reason,
                },
                ctx,
              );
            }
          }

          return {
            revokedCount,
            mirroredAddress,
          };
        },
      });

      /* ---- Campaigns ---- */

      actions.register("broadcasts", {
        name: "broadcasts.campaign.list",
        description:
          "List broadcast email campaigns ordered newest first, with optional status/sender filter.",
        permission: "broadcasts:read",
        mutation: false,
        riskTier: "read",
        agent: campaignsForAgents,
        input: ListBroadcastCampaigns,
        output: BroadcastCampaignPage,
        authorize: async (_, ctx) => requireMemberReader(ctx),
        handler: async (input, ctx) => {
          const conditions = [
            eq(broadcastCampaigns.organizationId, ctx.organizationId),
          ];
          if (input.status) {
            conditions.push(eq(broadcastCampaigns.status, input.status));
          }
          if (input.broadcastSenderId) {
            conditions.push(
              eq(
                broadcastCampaigns.broadcastSenderId,
                input.broadcastSenderId,
              ),
            );
          }
          if (input.cursor) {
            const { at, id } = parseCursor(input.cursor);
            conditions.push(
              or(
                lt(broadcastCampaigns.createdAt, at),
                and(
                  eq(broadcastCampaigns.createdAt, at),
                  lt(broadcastCampaigns.id, id),
                ),
              )!,
            );
          }

          const rows = await ctx.tx
            .select()
            .from(broadcastCampaigns)
            .where(and(...conditions))
            .orderBy(
              desc(broadcastCampaigns.createdAt),
              desc(broadcastCampaigns.id),
            )
            .limit(input.limit + 1);

          const hasMore = rows.length > input.limit;
          const pageRows = hasMore ? rows.slice(0, input.limit) : rows;
          const lastRow = pageRows[pageRows.length - 1];
          const nextCursor =
            hasMore && lastRow
              ? `${lastRow.createdAt.toISOString()}~${lastRow.id}`
              : null;

          return {
            rows: pageRows.map(presentCampaign),
            nextCursor,
          };
        },
      });

      actions.register("broadcasts", {
        name: "broadcasts.campaign.get",
        description: "Get one broadcast email campaign by ID.",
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
        editableApprovalFields: [
          "name",
          "subject",
          "bodyMarkdown",
          "bodyText",
          "bodyHtml",
          "previewText",
        ],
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

          let sender: SenderRow | null = null;
          if (input.broadcastSenderId) {
            sender = await loadBroadcastSender(
              ctx.tx,
              ctx.organizationId,
              input.broadcastSenderId,
            );
          }

          let audience: AudienceRow | null = null;
          if (input.audienceId) {
            audience = await loadAudience(
              ctx.tx,
              ctx.organizationId,
              input.audienceId,
            );
          }

          const fromName =
            input.fromName !== undefined
              ? input.fromName
              : settings.defaultFromName;
          const fromEmail =
            input.fromEmail !== undefined
              ? input.fromEmail
                ? normalizeEmail(input.fromEmail)
                : null
              : sender
                ? sender.fromAddress
                : null;
          const replyToEmail =
            input.replyToEmail !== undefined
              ? input.replyToEmail
                ? normalizeEmail(input.replyToEmail)
                : null
              : sender?.replyTo ?? null;

          const [created] = await ctx.tx
            .insert(broadcastCampaigns)
            .values({
              organizationId: ctx.organizationId,
              id: randomUUID(),
              name: input.name,
              subject: input.subject,
              previewText: input.previewText ?? null,
              bodyMarkdown: input.bodyMarkdown,
              bodyText: input.bodyText ?? null,
              bodyHtml: input.bodyHtml ?? null,
              broadcastSenderId: sender?.id ?? null,
              emailSenderId: sender?.emailSenderId ?? null,
              audienceId: audience?.id ?? null,
              topicKey: input.topicKey ?? audience?.topicKey ?? "*",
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
        editableApprovalFields: [
          "name",
          "subject",
          "bodyMarkdown",
          "bodyText",
          "bodyHtml",
          "previewText",
        ],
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

          let nextSenderPatch: {
            broadcastSenderId?: string | null;
            emailSenderId?: string | null;
            fromEmail?: string | null;
          } = {};
          if (input.broadcastSenderId !== undefined) {
            if (input.broadcastSenderId === null) {
              nextSenderPatch = {
                broadcastSenderId: null,
                emailSenderId: null,
              };
            } else {
              const sender = await loadBroadcastSender(
                ctx.tx,
                ctx.organizationId,
                input.broadcastSenderId,
              );
              nextSenderPatch = {
                broadcastSenderId: sender.id,
                emailSenderId: sender.emailSenderId,
                ...(input.fromEmail === undefined
                  ? { fromEmail: sender.fromAddress }
                  : {}),
              };
            }
          }

          let nextAudiencePatch: {
            audienceId?: string | null;
            topicKey?: string;
            audienceSnapshotJson?: null;
            frozenAudienceJson?: null;
          } = {};
          if (input.audienceId !== undefined) {
            if (input.audienceId === null) {
              nextAudiencePatch = {
                audienceId: null,
                audienceSnapshotJson: null,
                frozenAudienceJson: null,
              };
            } else {
              const audience = await loadAudience(
                ctx.tx,
                ctx.organizationId,
                input.audienceId,
              );
              nextAudiencePatch = {
                audienceId: audience.id,
                ...(input.topicKey === undefined
                  ? { topicKey: audience.topicKey }
                  : {}),
                audienceSnapshotJson: null,
                frozenAudienceJson: null,
              };
            }
          }

          const now = nowDate();
          const [updated] = await ctx.tx
            .update(broadcastCampaigns)
            .set({
              ...(input.name !== undefined ? { name: input.name } : {}),
              ...(input.subject !== undefined
                ? { subject: input.subject }
                : {}),
              ...(input.previewText !== undefined
                ? { previewText: input.previewText }
                : {}),
              ...(input.bodyMarkdown !== undefined
                ? { bodyMarkdown: input.bodyMarkdown }
                : {}),
              ...(input.bodyText !== undefined
                ? { bodyText: input.bodyText }
                : {}),
              ...(input.bodyHtml !== undefined
                ? { bodyHtml: input.bodyHtml }
                : {}),
              ...(input.topicKey !== undefined
                ? { topicKey: input.topicKey }
                : {}),
              ...(input.fromName !== undefined
                ? { fromName: input.fromName }
                : {}),
              ...nextSenderPatch,
              ...nextAudiencePatch,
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
          let filter = input.audienceFilter ?? {};
          let topicKey = "*";
          if (input.campaignId) {
            const campaign = await loadCampaign(ctx, input.campaignId);
            filter = input.audienceFilter ?? campaign.audienceFilter ?? {};
            topicKey = campaign.topicKey;
          }
          const result = await resolveCampaignAudience(
            ctx.tx,
            ctx.organizationId,
            filter,
            { topicKey },
          );
          return result.preview;
        },
      });

      actions.register("broadcasts", {
        name: "broadcasts.campaign.prepareAudience",
        description:
          "Run out-of-transaction CRM segmentation and store a frozen candidate snapshot on a draft campaign.",
        permission: "broadcasts:write",
        mutation: true,
        riskTier: "internal_write",
        agentInvocable: true,
        input: PrepareBroadcastCampaignAudience,
        output: BroadcastCampaignView,
        touches: (_, out) => [
          { module: "broadcasts", type: "campaign", id: out.id },
        ],
        prepareOutsideTx: async (input, { db, organizationId }) => {
          const [campaign] = await db
            .select()
            .from(broadcastCampaigns)
            .where(
              and(
                eq(broadcastCampaigns.organizationId, organizationId),
                eq(broadcastCampaigns.id, input.id),
              ),
            )
            .limit(1);
          if (!campaign || campaign.status !== "draft" || !campaign.audienceId) {
            return null;
          }
          const [audience] = await db
            .select()
            .from(broadcastAudiences)
            .where(
              and(
                eq(broadcastAudiences.organizationId, organizationId),
                eq(broadcastAudiences.id, campaign.audienceId),
              ),
            )
            .limit(1);
          if (!audience) return null;
          const snapshot = await prepareSegmentationSnapshot({
            execute,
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
          return {
            ...snapshot,
            audienceDefinitionHash: computeCampaignAudienceDefinitionHash({
              audienceId: campaign.audienceId,
              topicKey: campaign.topicKey,
              audienceConfig: audience,
              audienceFilter: campaign.audienceFilter ?? {},
            }),
          } satisfies PreparedSegmentationWithHash;
        },
        authorize: async (_, ctx) => requireMemberWriter(ctx),
        handler: async (input, ctx) => {
          const current = await loadCampaign(ctx, input.id, true);
          if (current.status !== "draft") {
            throw new ActionError(
              "CONFLICT",
              `Cannot prepare audience for campaign in status "${current.status}"`,
            );
          }
          if (!current.audienceId) {
            throw new ActionError(
              "INVALID_INPUT",
              "Campaign does not reference a segmented audienceId",
            );
          }
          const prepared = ctx.prepared as SegmentationSnapshotResult | null;
          if (!prepared) {
            throw new ActionError(
              "CONFLICT",
              "Audience snapshot preparation returned no data",
            );
          }
          const audience = await loadAudience(
            ctx.tx,
            ctx.organizationId,
            current.audienceId,
          );
          const resolved = await resolveSegmentedAudienceCandidatesInTx(
            ctx.tx,
            ctx.organizationId,
            audience,
            prepared.candidates,
          );
          const now = nowDate();
          const evaluatedAt = new Date(prepared.evaluatedAt);

          await ctx.tx
            .update(broadcastAudiences)
            .set({
              estimatedCount: resolved.eligible.length,
              lastEvaluatedAt: evaluatedAt,
              updatedAt: now,
            })
            .where(
              and(
                eq(broadcastAudiences.organizationId, ctx.organizationId),
                eq(broadcastAudiences.id, audience.id),
              ),
            );

          const [updated] = await ctx.tx
            .update(broadcastCampaigns)
            .set({
              audienceSnapshotJson: [...prepared.candidates],
              recipientCount: resolved.eligible.length,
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
        name: "broadcasts.campaign.saveAudienceSnapshot",
        description:
          "Worker-only action to persist out-of-tx segmentation snapshot and enqueue deliveries for sending campaigns.",
        permission: "broadcasts:mail",
        mutation: true,
        riskTier: "admin",
        agentInvocable: false,
        personalAiCallable: false,
        input: SaveAudienceSnapshotInput,
        output: BroadcastCampaignView,
        touches: (_, out) => [
          { module: "broadcasts", type: "campaign", id: out.id },
        ],
        authorize: async (_, ctx) => {
          if (ctx.actor.kind !== "service") {
            throw new ActionError("FORBIDDEN", "Service principal required");
          }
        },
        handler: async (input, ctx) => {
          const current = await loadCampaign(ctx, input.id, true);
          const now = nowDate();
          const evaluatedAt = new Date(input.evaluatedAt);

          const [saved] = await ctx.tx
            .update(broadcastCampaigns)
            .set({
              audienceSnapshotJson: input.candidates,
              updatedAt: now,
            })
            .where(
              and(
                eq(broadcastCampaigns.organizationId, ctx.organizationId),
                eq(broadcastCampaigns.id, current.id),
              ),
            )
            .returning();

          if (current.audienceId) {
            const audience = await resolveCampaignAudienceConfig(
              ctx.tx,
              ctx.organizationId,
              current,
            );
            if (audience) {
              const resolved = await resolveSegmentedAudienceCandidatesInTx(
                ctx.tx,
                ctx.organizationId,
                audience,
                input.candidates,
              );
              await ctx.tx
                .update(broadcastAudiences)
                .set({
                  estimatedCount: resolved.eligible.length,
                  lastEvaluatedAt: evaluatedAt,
                  updatedAt: now,
                })
                .where(
                  and(
                    eq(broadcastAudiences.organizationId, ctx.organizationId),
                    eq(broadcastAudiences.id, audience.id),
                  ),
                );
            }
          }

          const campaignAfterSave = saved!;
          if (campaignAfterSave.status === "sending") {
            const [existingCountRow] = await ctx.tx
              .select({ total: count() })
              .from(broadcastDeliveries)
              .where(
                and(
                  eq(broadcastDeliveries.organizationId, ctx.organizationId),
                  eq(broadcastDeliveries.campaignId, campaignAfterSave.id),
                ),
              );
            if (Number(existingCountRow?.total ?? 0) === 0) {
              const actor = {
                kind:
                  campaignAfterSave.sentByActorKind ??
                  campaignAfterSave.createdByActorKind ??
                  "user",
                id:
                  campaignAfterSave.sentByActorId ??
                  campaignAfterSave.createdByActorId ??
                  "system",
              };
              await snapshotCampaignDeliveriesInTx(
                ctx.tx,
                ctx.organizationId,
                campaignAfterSave,
                actor,
                now,
              );
            }
            const counts = await computeCampaignDeliveryCounts(
              ctx.tx,
              ctx.organizationId,
              campaignAfterSave.id,
            );
            const nextStatus =
              counts.queuedCount === 0 && counts.sendingCount === 0
                ? ("sent" as const)
                : ("sending" as const);
            const nextVersion =
              nextStatus === "sent"
                ? campaignAfterSave.version + 1
                : campaignAfterSave.version;
            const [finalRow] = await ctx.tx
              .update(broadcastCampaigns)
              .set({
                status: nextStatus,
                sentAt:
                  nextStatus === "sent"
                    ? (campaignAfterSave.sentAt ?? now)
                    : campaignAfterSave.sentAt,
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
                  eq(broadcastCampaigns.id, campaignAfterSave.id),
                ),
              )
              .returning();
            if (nextStatus === "sent") {
              await publish(
                "broadcasts.campaign.sent",
                campaignAfterSave.id,
                {
                  campaignId: campaignAfterSave.id,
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
            return presentCampaign(finalRow!);
          }

          return presentCampaign(campaignAfterSave);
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
        allowPolicyGrant: true,
        hasCircuitBreaker: true,
        agentInvocable: true,
        alwaysRequireAgentApproval: true,
        editableApprovalFields: ["scheduledAt"],
        input: ScheduleBroadcastCampaign,
        output: BroadcastCampaignView,
        touches: (_, out) => [
          { module: "broadcasts", type: "campaign", id: out.id },
        ],
        prepareOutsideTx: async (input, { db, organizationId }) => {
          const [campaign] = await db
            .select()
            .from(broadcastCampaigns)
            .where(
              and(
                eq(broadcastCampaigns.organizationId, organizationId),
                eq(broadcastCampaigns.id, input.id),
              ),
            )
            .limit(1);
          if (!campaign || !campaign.audienceId || campaign.audienceSnapshotJson) {
            return null;
          }
          const audience = await resolveCampaignAudienceConfig(
            db,
            organizationId,
            campaign,
          );
          if (!audience) {
            throw new ActionError(
              "CONFLICT",
              "Segmented audience snapshot could not be resolved for approval policy evaluation",
            );
          }
          const snapshot = await prepareSegmentationSnapshot({
            execute,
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
          return {
            ...snapshot,
            audienceDefinitionHash: computeCampaignAudienceDefinitionHash({
              audienceId: campaign.audienceId,
              topicKey: campaign.topicKey,
              audienceConfig: audience,
              audienceFilter: campaign.audienceFilter ?? {},
            }),
          } satisfies PreparedSegmentationWithHash;
        },
        authorize: async (input, ctx) => {
          await resolveSendActor(ctx, config.rolePermissions, {
            allowUnapprovedAutomation: true,
            ports: context.ports,
            actionName: "broadcasts.campaign.schedule",
            campaignId: input.id,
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
        approvalPolicyFacts: async (input, ctx) =>
          loadCampaignPolicyFacts(ctx, input.id, {
            scheduledForAt: input.scheduledAt,
          }),
        approvalSummary: async (input, ctx) => {
          const campaign = await loadCampaign(ctx, input.id);
          const prepared = (
            ctx as { prepared?: SegmentationSnapshotResult | null }
          ).prepared;
          let sendableText = "0";
          if (campaign.audienceId) {
            const audience = await resolveCampaignAudienceConfig(
              ctx.tx,
              ctx.organizationId,
              campaign,
            );
            const liveAudience = await loadAudience(
              ctx.tx,
              ctx.organizationId,
              campaign.audienceId,
            ).catch(() => null);
            const candidates =
              campaign.audienceSnapshotJson ?? prepared?.candidates ?? null;
            if (audience && candidates) {
              const resolved = await resolveSegmentedAudienceCandidatesInTx(
                ctx.tx,
                ctx.organizationId,
                audience,
                candidates,
              );
              sendableText = String(resolved.eligible.length);
            } else {
              sendableText = `~${liveAudience?.estimatedCount ?? 0} (segmented)`;
            }
          } else {
            const audience = await resolveCampaignAudience(
              ctx.tx,
              ctx.organizationId,
              campaign.audienceFilter ?? {},
              { topicKey: campaign.topicKey },
            );
            sendableText = String(audience.preview.sendableCount);
          }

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
                value: sendableText,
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
          const prepared = (
            ctx as { prepared?: SegmentationSnapshotResult | null }
          ).prepared;
          const settings = await broadcastsConfiguration(
            ctx.tx,
            ctx.organizationId,
          );
          let recipientSummary = "";
          if (campaign.audienceId) {
            const audience = await resolveCampaignAudienceConfig(
              ctx.tx,
              ctx.organizationId,
              campaign,
            );
            const liveAudience = await loadAudience(
              ctx.tx,
              ctx.organizationId,
              campaign.audienceId,
            ).catch(() => null);
            const candidates =
              campaign.audienceSnapshotJson ?? prepared?.candidates ?? null;
            if (audience && candidates) {
              const resolved = await resolveSegmentedAudienceCandidatesInTx(
                ctx.tx,
                ctx.organizationId,
                audience,
                candidates,
              );
              recipientSummary = `${resolved.eligible.length} sendable recipients (${resolved.suppressedCount} suppressed) · scheduled ${input.scheduledAt}`;
            } else {
              recipientSummary = `~${liveAudience?.estimatedCount ?? 0} segmented recipients · scheduled ${input.scheduledAt}`;
            }
          } else {
            const audience = await resolveCampaignAudience(
              ctx.tx,
              ctx.organizationId,
              campaign.audienceFilter ?? {},
              { topicKey: campaign.topicKey },
            );
            recipientSummary = `${audience.preview.sendableCount} sendable recipients (${audience.preview.suppressedCount} suppressed) · scheduled ${input.scheduledAt}`;
          }
          const fromEmail =
            campaign.fromEmail ??
            settings.defaultFromEmail ??
            "Unconfigured broadcasts sender";
          return {
            sender: fromEmail.slice(0, 320),
            recipient: recipientSummary.slice(0, 320),
            subject: campaign.subject.slice(0, 998),
            ...buildBroadcastApprovalPreviewContent(campaign),
            mailLane: "broadcast_bulk" as const,
          };
        },
        handler: async (input, ctx) => {
          const actor = await resolveSendActor(ctx, config.rolePermissions, {
            ports: context.ports,
            actionName: "broadcasts.campaign.schedule",
            campaignId: input.id,
          });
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
          const resolvedSender = await assertBroadcastSendPrerequisites(
            ctx,
            current,
            config,
          );

          const scheduledAt = new Date(input.scheduledAt);
          if (Number.isNaN(scheduledAt.getTime())) {
            throw new ActionError("INVALID_INPUT", "Invalid scheduledAt timestamp");
          }

          const prepared = ctx.prepared as PreparedSegmentationWithHash | null;
          let frozenAudiencePatch: {
            frozenAudienceJson?: FrozenBroadcastAudience;
            topicKey?: string;
          } = {};
          if (current.audienceId && !current.frozenAudienceJson) {
            const audience = await loadAudience(
              ctx.tx,
              ctx.organizationId,
              current.audienceId,
              "share",
            );
            const frozen = buildFrozenAudienceSnapshot(audience);
            if (prepared?.audienceDefinitionHash && !current.audienceSnapshotJson) {
              const liveHash = computeCampaignAudienceDefinitionHash({
                audienceId: current.audienceId,
                topicKey: current.topicKey,
                audienceConfig: frozen,
                audienceFilter: current.audienceFilter ?? {},
              });
              if (liveHash !== prepared.audienceDefinitionHash) {
                throw new ActionError(
                  "CONFLICT",
                  "Segmented audience changed before scheduling; retry",
                );
              }
            }
            frozenAudiencePatch = {
              frozenAudienceJson: frozen,
              topicKey: frozen.topicKey,
            };
          } else if (
            prepared?.audienceDefinitionHash &&
            current.audienceId &&
            !current.audienceSnapshotJson
          ) {
            const liveHash = computeCampaignAudienceDefinitionHash({
              audienceId: current.audienceId,
              topicKey: current.topicKey,
              audienceConfig: current.frozenAudienceJson,
              audienceFilter: current.audienceFilter ?? {},
            });
            if (liveHash !== prepared.audienceDefinitionHash) {
              throw new ActionError(
                "CONFLICT",
                "Segmented audience changed before scheduling; retry",
              );
            }
          }

          const effectiveCandidates = current.audienceId
            ? (current.audienceSnapshotJson ?? prepared?.candidates ?? null)
            : null;
          let reservedRecipientCount = current.recipientCount;
          if (current.audienceId) {
            const effectiveAudience =
              frozenAudiencePatch.frozenAudienceJson ??
              current.frozenAudienceJson ??
              (await resolveCampaignAudienceConfig(
                ctx.tx,
                ctx.organizationId,
                current,
                "share",
              ));
            if (effectiveAudience && effectiveCandidates) {
              const resolved = await resolveSegmentedAudienceCandidatesInTx(
                ctx.tx,
                ctx.organizationId,
                effectiveAudience,
                effectiveCandidates,
              );
              reservedRecipientCount = resolved.eligible.length;
            }
          } else {
            const resolvedLegacy = await resolveCampaignAudience(
              ctx.tx,
              ctx.organizationId,
              current.audienceFilter ?? {},
              { topicKey: current.topicKey },
            );
            reservedRecipientCount = resolvedLegacy.preview.sendableCount;
          }

          const finalBroadcastSenderId =
            current.broadcastSenderId ?? resolvedSender.broadcastSenderId;

          if (ctx.executionAuthorizationId) {
            const authPort = context.ports.get(ExecutionAuthorizationPort);
            if (!authPort) {
              throw new ActionError(
                "CONFLICT",
                "ExecutionAuthorizationPort is required when executionAuthorizationId is present",
              );
            }
            const auth = await authPort.verifyInTx(ctx.tx, {
              organizationId: ctx.organizationId,
              executionAuthorizationId: ctx.executionAuthorizationId,
              expectedActions: [
                "broadcasts.campaign.schedule",
                "broadcasts.campaign.send",
                "broadcasts.campaign.resume",
              ],
              expectedTargetRecordRef: {
                module: "broadcasts",
                type: "campaign",
                id: current.id,
              },
              ...(actor.kind === "user" && !ctx.approvedBy
                ? { expectedResponsibleMemberId: actor.id }
                : {}),
              requireUnpausedGrant: true,
            });
            if (!auth.ok) {
              throw new ActionError("CONFLICT", auth.reason);
            }
            if (
              auth.basis === "policy_grant" ||
              auth.basis === "veto_elapsed"
            ) {
              const authorizedRecipientCount = Number(
                auth.factsJson?.["recipientCount"] ?? 0,
              );
              if (reservedRecipientCount > authorizedRecipientCount) {
                throw new ActionError(
                  "CONFLICT",
                  "Campaign recipient count exceeded authorized Trust Grant budget",
                );
              }
              const authorizedSenderId = auth.factsJson?.["senderId"];
              if (
                typeof authorizedSenderId === "string" &&
                authorizedSenderId.length > 0 &&
                finalBroadcastSenderId !== authorizedSenderId
              ) {
                throw new ActionError(
                  "CONFLICT",
                  "Campaign sender changed after Trust Grant authorization",
                );
              }
            }
          }

          const now = nowDate();
          const [updated] = await ctx.tx
            .update(broadcastCampaigns)
            .set({
              status: "scheduled",
              scheduledAt,
              pausedAt: null,
              sentByActorKind: actor.kind,
              sentByActorId: actor.id,
              broadcastSenderId: finalBroadcastSenderId,
              fromEmail: current.fromEmail ?? resolvedSender.fromEmail,
              executionAuthorizationId: ctx.executionAuthorizationId ?? null,
              recipientCount: reservedRecipientCount,
              ...frozenAudiencePatch,
              ...(prepared && current.audienceId && !current.audienceSnapshotJson
                ? {
                    audienceSnapshotJson: [...prepared.candidates],
                  }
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
        prepareOutsideTx: async (input, { db, organizationId }) => {
          const [campaign] = await db
            .select()
            .from(broadcastCampaigns)
            .where(
              and(
                eq(broadcastCampaigns.organizationId, organizationId),
                eq(broadcastCampaigns.id, input.id),
              ),
            )
            .limit(1);
          if (!campaign || !campaign.audienceId || campaign.audienceSnapshotJson) {
            return null;
          }
          const audience = await resolveCampaignAudienceConfig(
            db,
            organizationId,
            campaign,
          );
          if (!audience) {
            throw new ActionError(
              "CONFLICT",
              "Segmented audience snapshot could not be resolved for approval policy evaluation",
            );
          }
          const snapshot = await prepareSegmentationSnapshot({
            execute,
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
          return {
            ...snapshot,
            audienceDefinitionHash: computeCampaignAudienceDefinitionHash({
              audienceId: campaign.audienceId,
              topicKey: campaign.topicKey,
              audienceConfig: audience,
              audienceFilter: campaign.audienceFilter ?? {},
            }),
          } satisfies PreparedSegmentationWithHash;
        },
        authorize: async (input, ctx) => {
          await resolveSendActor(ctx, config.rolePermissions, {
            allowUnapprovedAutomation: true,
            ports: context.ports,
            actionName: "broadcasts.campaign.send",
            campaignId: input.id,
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
            campaign.status !== "paused" &&
            campaign.status !== "paused_policy_revoked"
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
        approvalPolicyFacts: async (input, ctx) =>
          loadCampaignPolicyFacts(ctx, input.id),
        approvalSummary: async (input, ctx) => {
          const campaign = await loadCampaign(ctx, input.id);
          const prepared = (
            ctx as { prepared?: SegmentationSnapshotResult | null }
          ).prepared;
          let recipientsSummary = "0 sendable";
          if (campaign.audienceId) {
            const audience = await resolveCampaignAudienceConfig(
              ctx.tx,
              ctx.organizationId,
              campaign,
            );
            const liveAudience = await loadAudience(
              ctx.tx,
              ctx.organizationId,
              campaign.audienceId,
            ).catch(() => null);
            const candidates =
              campaign.audienceSnapshotJson ?? prepared?.candidates ?? null;
            if (audience && candidates) {
              const resolved = await resolveSegmentedAudienceCandidatesInTx(
                ctx.tx,
                ctx.organizationId,
                audience,
                candidates,
              );
              recipientsSummary = `${resolved.eligible.length} sendable (${resolved.suppressedCount} suppressed, ${resolved.missingConsentCount} unconfirmed)`;
            } else {
              recipientsSummary = `~${liveAudience?.estimatedCount ?? 0} segmented`;
            }
          } else {
            const audience = await resolveCampaignAudience(
              ctx.tx,
              ctx.organizationId,
              campaign.audienceFilter ?? {},
              { topicKey: campaign.topicKey },
            );
            recipientsSummary = `${audience.preview.sendableCount} sendable (${audience.preview.suppressedCount} suppressed)`;
          }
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
            campaign.status !== "paused" &&
            campaign.status !== "paused_policy_revoked"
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
                value: recipientsSummary,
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
          const prepared = (
            ctx as { prepared?: SegmentationSnapshotResult | null }
          ).prepared;
          const settings = await broadcastsConfiguration(
            ctx.tx,
            ctx.organizationId,
          );
          let recipientSummary = "";
          if (campaign.audienceId) {
            const audience = await resolveCampaignAudienceConfig(
              ctx.tx,
              ctx.organizationId,
              campaign,
            );
            const liveAudience = await loadAudience(
              ctx.tx,
              ctx.organizationId,
              campaign.audienceId,
            ).catch(() => null);
            const candidates =
              campaign.audienceSnapshotJson ?? prepared?.candidates ?? null;
            if (audience && candidates) {
              const resolved = await resolveSegmentedAudienceCandidatesInTx(
                ctx.tx,
                ctx.organizationId,
                audience,
                candidates,
              );
              recipientSummary = `${resolved.eligible.length} sendable recipients (${resolved.suppressedCount} suppressed)`;
            } else {
              recipientSummary = `~${liveAudience?.estimatedCount ?? 0} segmented recipients`;
            }
          } else {
            const audience = await resolveCampaignAudience(
              ctx.tx,
              ctx.organizationId,
              campaign.audienceFilter ?? {},
              { topicKey: campaign.topicKey },
            );
            recipientSummary = `${audience.preview.sendableCount} sendable recipients (${audience.preview.suppressedCount} suppressed)`;
          }
          const fromEmail =
            campaign.fromEmail ??
            settings.defaultFromEmail ??
            "Unconfigured broadcasts sender";
          return {
            sender: fromEmail.slice(0, 320),
            recipient: recipientSummary.slice(0, 320),
            subject: campaign.subject.slice(0, 998),
            ...buildBroadcastApprovalPreviewContent(campaign),
            mailLane: "broadcast_bulk" as const,
          };
        },
        handler: async (input, ctx) => {
          const actor = await resolveSendActor(ctx, config.rolePermissions, {
            ports: context.ports,
            actionName: "broadcasts.campaign.send",
            campaignId: input.id,
          });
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
            current.status !== "paused" &&
            current.status !== "paused_policy_revoked"
          ) {
            throw new ActionError(
              "CONFLICT",
              `Campaign in status "${current.status}" cannot be sent`,
            );
          }
          if (
            current.status === "paused_policy_revoked" &&
            !ctx.approvedBy &&
            (ctx.actor.kind !== "user" ||
              Boolean(ctx.actor.automation) ||
              Boolean(ctx.actor.personalAi))
          ) {
            throw new ActionError(
              "FORBIDDEN",
              "Resuming a policy-revoked campaign requires manual human approval",
            );
          }
          if (await isSendBarrierActive(ctx.tx, ctx.organizationId)) {
            throw new ActionError(
              "CONFLICT",
              "External sends paused pending suppression reconciliation",
            );
          }
          const resolvedSender = await assertBroadcastSendPrerequisites(
            ctx,
            current,
            config,
          );

          const now = nowDate();
          const prepared = ctx.prepared as PreparedSegmentationWithHash | null;
          let workingCampaign: CampaignRow = current;

          let frozenAudiencePatch: {
            frozenAudienceJson?: FrozenBroadcastAudience;
            topicKey?: string;
          } = {};
          if (current.audienceId && !current.frozenAudienceJson) {
            const audience = await loadAudience(
              ctx.tx,
              ctx.organizationId,
              current.audienceId,
              "share",
            );
            const frozen = buildFrozenAudienceSnapshot(audience);
            if (prepared?.audienceDefinitionHash && !current.audienceSnapshotJson) {
              const liveHash = computeCampaignAudienceDefinitionHash({
                audienceId: current.audienceId,
                topicKey: current.topicKey,
                audienceConfig: frozen,
                audienceFilter: current.audienceFilter ?? {},
              });
              if (liveHash !== prepared.audienceDefinitionHash) {
                throw new ActionError(
                  "CONFLICT",
                  "Segmented audience changed before sending; retry",
                );
              }
            }
            frozenAudiencePatch = {
              frozenAudienceJson: frozen,
              topicKey: frozen.topicKey,
            };
          } else if (
            prepared?.audienceDefinitionHash &&
            current.audienceId &&
            !current.audienceSnapshotJson
          ) {
            const liveHash = computeCampaignAudienceDefinitionHash({
              audienceId: current.audienceId,
              topicKey: current.topicKey,
              audienceConfig: current.frozenAudienceJson,
              audienceFilter: current.audienceFilter ?? {},
            });
            if (liveHash !== prepared.audienceDefinitionHash) {
              throw new ActionError(
                "CONFLICT",
                "Segmented audience changed before sending; retry",
              );
            }
          }

          const preSnapshotWorkingCampaign: CampaignRow = {
            ...current,
            ...(prepared &&
            current.audienceId &&
            !current.audienceSnapshotJson
              ? { audienceSnapshotJson: [...prepared.candidates] }
              : {}),
            ...frozenAudiencePatch,
          };
          const deferredWorkerSnapshot =
            preSnapshotWorkingCampaign.audienceId !== null &&
            preSnapshotWorkingCampaign.audienceSnapshotJson === null;

          const [existingDeliveryRow] = await ctx.tx
            .select({ id: broadcastDeliveries.id })
            .from(broadcastDeliveries)
            .where(
              and(
                eq(broadcastDeliveries.organizationId, ctx.organizationId),
                eq(broadcastDeliveries.campaignId, current.id),
              ),
            )
            .limit(1);
          const preserveExistingDeliveries =
            Boolean(existingDeliveryRow) &&
            (current.status === "paused" ||
              current.status === "paused_policy_revoked");

          const preResolvedRecipients =
            !deferredWorkerSnapshot && !preserveExistingDeliveries
              ? await resolveCampaignDeliveryRecipientsInTx(
                  ctx.tx,
                  ctx.organizationId,
                  preSnapshotWorkingCampaign,
                )
              : null;

          const sendFinalBroadcastSenderId =
            preSnapshotWorkingCampaign.broadcastSenderId ??
            resolvedSender.broadcastSenderId;

          if (ctx.executionAuthorizationId) {
            const authPort = context.ports.get(ExecutionAuthorizationPort);
            if (!authPort) {
              throw new ActionError(
                "CONFLICT",
                "ExecutionAuthorizationPort is required when executionAuthorizationId is present",
              );
            }
            const auth = await authPort.verifyInTx(ctx.tx, {
              organizationId: ctx.organizationId,
              executionAuthorizationId: ctx.executionAuthorizationId,
              expectedActions: [
                "broadcasts.campaign.schedule",
                "broadcasts.campaign.send",
                "broadcasts.campaign.resume",
              ],
              expectedTargetRecordRef: {
                module: "broadcasts",
                type: "campaign",
                id: current.id,
              },
              ...(actor.kind === "user" && !ctx.approvedBy
                ? { expectedResponsibleMemberId: actor.id }
                : {}),
              requireUnpausedGrant: true,
            });
            if (!auth.ok) {
              throw new ActionError("CONFLICT", auth.reason);
            }
            if (
              auth.basis === "policy_grant" ||
              auth.basis === "veto_elapsed"
            ) {
              const resolvedSendCount = preResolvedRecipients
                ? preResolvedRecipients.length
                : current.recipientCount;
              const authorizedRecipientCount = Number(
                auth.factsJson?.["recipientCount"] ?? 0,
              );
              if (resolvedSendCount > authorizedRecipientCount) {
                throw new ActionError(
                  "CONFLICT",
                  "Campaign recipient count exceeded authorized Trust Grant budget",
                );
              }
              const authorizedSenderId = auth.factsJson?.["senderId"];
              if (
                typeof authorizedSenderId === "string" &&
                authorizedSenderId.length > 0 &&
                sendFinalBroadcastSenderId !== authorizedSenderId
              ) {
                throw new ActionError(
                  "CONFLICT",
                  "Campaign sender changed after Trust Grant authorization",
                );
              }
            }
          }

          if (
            (prepared && current.audienceId && !current.audienceSnapshotJson) ||
            frozenAudiencePatch.frozenAudienceJson
          ) {
            const [withSnapshot] = await ctx.tx
              .update(broadcastCampaigns)
              .set({
                ...(prepared &&
                current.audienceId &&
                !current.audienceSnapshotJson
                  ? { audienceSnapshotJson: [...prepared.candidates] }
                  : {}),
                ...frozenAudiencePatch,
                updatedAt: now,
              })
              .where(
                and(
                  eq(broadcastCampaigns.organizationId, ctx.organizationId),
                  eq(broadcastCampaigns.id, current.id),
                ),
              )
              .returning();
            if (withSnapshot) workingCampaign = withSnapshot;
          }

          if (preResolvedRecipients) {
            await snapshotCampaignDeliveriesInTx(
              ctx.tx,
              ctx.organizationId,
              workingCampaign,
              actor,
              now,
              preResolvedRecipients,
            );
          }

          if (
            current.status === "paused" ||
            current.status === "paused_policy_revoked"
          ) {
            await ctx.tx
              .update(broadcastDeliveries)
              .set({
                nextAttemptAt: now,
                updatedAt: now,
              })
              .where(
                and(
                  eq(broadcastDeliveries.organizationId, ctx.organizationId),
                  eq(broadcastDeliveries.campaignId, current.id),
                  eq(broadcastDeliveries.status, "queued"),
                  inArray(broadcastDeliveries.errorCode, [
                    "campaign_paused",
                    "circuit_breaker",
                    "policy_revoked",
                  ]),
                ),
              );
          }

          const counts = await computeCampaignDeliveryCounts(
            ctx.tx,
            ctx.organizationId,
            current.id,
          );
          const nextStatus =
            !deferredWorkerSnapshot &&
            counts.queuedCount === 0 &&
            counts.sendingCount === 0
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
              broadcastSenderId:
                workingCampaign.broadcastSenderId ??
                resolvedSender.broadcastSenderId,
              fromEmail: workingCampaign.fromEmail ?? resolvedSender.fromEmail,
              executionAuthorizationId: ctx.executionAuthorizationId ?? null,
              recipientCount: counts.recipientCount,
              queuedCount: counts.queuedCount,
              sentCount: counts.sentCount,
              suppressedCount: counts.suppressedCount,
              bouncedCount: counts.bouncedCount,
              complainedCount: counts.complainedCount,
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
          if (nextStatus === "sending") {
            await publish(
              "broadcasts.campaign.sending",
              view.id,
              {
                campaignId: view.id,
                status: "sending",
                recipientCount: counts.recipientCount,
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
                recipientCount: counts.recipientCount,
                sentCount: counts.sentCount,
                suppressedCount: counts.suppressedCount,
                failedCount: counts.failedCount,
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
        name: "broadcasts.campaign.resume",
        description:
          "Resume a paused or circuit-breaker-paused broadcast campaign once sender health is restored.",
        permission: "broadcasts:send",
        mutation: true,
        riskTier: "external_effect",
        externalSend: true,
        agentInvocable: true,
        alwaysRequireAgentApproval: true,
        input: ResumeBroadcastCampaign,
        output: BroadcastCampaignView,
        touches: (_, out) => [
          { module: "broadcasts", type: "campaign", id: out.id },
        ],
        prepareOutsideTx: async (input, { db, organizationId }) => {
          const [campaign] = await db
            .select()
            .from(broadcastCampaigns)
            .where(
              and(
                eq(broadcastCampaigns.organizationId, organizationId),
                eq(broadcastCampaigns.id, input.id),
              ),
            )
            .limit(1);
          if (!campaign || !campaign.audienceId || campaign.audienceSnapshotJson) {
            return null;
          }
          const audience = await resolveCampaignAudienceConfig(
            db,
            organizationId,
            campaign,
          );
          if (!audience) {
            throw new ActionError(
              "CONFLICT",
              "Segmented audience snapshot could not be resolved for approval policy evaluation",
            );
          }
          const snapshot = await prepareSegmentationSnapshot({
            execute,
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
          return {
            ...snapshot,
            audienceDefinitionHash: computeCampaignAudienceDefinitionHash({
              audienceId: campaign.audienceId,
              topicKey: campaign.topicKey,
              audienceConfig: audience,
              audienceFilter: campaign.audienceFilter ?? {},
            }),
          } satisfies PreparedSegmentationWithHash;
        },
        authorize: async (input, ctx) => {
          await resolveSendActor(ctx, config.rolePermissions, {
            allowUnapprovedAutomation: true,
            ports: context.ports,
            actionName: "broadcasts.campaign.resume",
            campaignId: input.id,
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
            campaign.status !== "paused" &&
            campaign.status !== "paused_circuit_breaker" &&
            campaign.status !== "paused_policy_revoked"
          ) {
            throw new ActionError(
              "CONFLICT",
              "Only paused campaigns can be resumed",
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
        approvalPolicyFacts: async (input, ctx) =>
          loadCampaignPolicyFacts(ctx, input.id),
        approvalSummary: async (input, ctx) => {
          const campaign = await loadCampaign(ctx, input.id);
          return buildCampaignApprovalSummary(
            campaign,
            "Resume broadcast campaign",
            [
              { label: "Previous status", value: campaign.status },
              { label: "Queued", value: String(campaign.queuedCount) },
            ],
            null,
          );
        },
        handler: async (input, ctx) => {
          const actor = await resolveSendActor(ctx, config.rolePermissions, {
            ports: context.ports,
            actionName: "broadcasts.campaign.resume",
            campaignId: input.id,
          });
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
            current.status !== "paused" &&
            current.status !== "paused_circuit_breaker" &&
            current.status !== "paused_policy_revoked"
          ) {
            throw new ActionError(
              "CONFLICT",
              "Only paused campaigns can be resumed",
            );
          }
          if (
            current.status === "paused_policy_revoked" &&
            !ctx.approvedBy &&
            (ctx.actor.kind !== "user" ||
              Boolean(ctx.actor.automation) ||
              Boolean(ctx.actor.personalAi))
          ) {
            throw new ActionError(
              "FORBIDDEN",
              "Resuming a policy-revoked campaign requires manual human approval",
            );
          }
          if (await isSendBarrierActive(ctx.tx, ctx.organizationId)) {
            throw new ActionError(
              "CONFLICT",
              "External sends paused pending suppression reconciliation",
            );
          }
          const resolvedSender = await assertBroadcastSendPrerequisites(
            ctx,
            current,
            config,
          );

          const counts = await computeCampaignDeliveryCounts(
            ctx.tx,
            ctx.organizationId,
            current.id,
          );
          const now = nowDate();
          let nextStatus: "scheduled" | "sending" | "sent";
          if (counts.recipientCount === 0) {
            if (
              current.scheduledAt !== null &&
              current.scheduledAt > now &&
              current.startedAt === null
            ) {
              nextStatus = "scheduled";
            } else {
              nextStatus = "sending";
            }
          } else {
            const awaitingSnapshot =
              current.audienceId !== null &&
              current.audienceSnapshotJson === null;
            const allDone =
              !awaitingSnapshot &&
              counts.queuedCount === 0 &&
              counts.sendingCount === 0;
            nextStatus = allDone ? "sent" : "sending";
          }

          if (nextStatus === "sending") {
            await ctx.tx
              .update(broadcastDeliveries)
              .set({
                nextAttemptAt: now,
                updatedAt: now,
              })
              .where(
                and(
                  eq(broadcastDeliveries.organizationId, ctx.organizationId),
                  eq(broadcastDeliveries.campaignId, current.id),
                  eq(broadcastDeliveries.status, "queued"),
                  inArray(broadcastDeliveries.errorCode, [
                    "campaign_paused",
                    "circuit_breaker",
                    "policy_revoked",
                  ]),
                ),
              );
          }

          const prepared = ctx.prepared as PreparedSegmentationWithHash | null;
          let frozenAudiencePatch: {
            frozenAudienceJson?: FrozenBroadcastAudience;
            topicKey?: string;
          } = {};
          if (current.audienceId && !current.frozenAudienceJson) {
            const audience = await loadAudience(
              ctx.tx,
              ctx.organizationId,
              current.audienceId,
              "share",
            );
            const frozen = buildFrozenAudienceSnapshot(audience);
            if (prepared?.audienceDefinitionHash && !current.audienceSnapshotJson) {
              const liveHash = computeCampaignAudienceDefinitionHash({
                audienceId: current.audienceId,
                topicKey: current.topicKey,
                audienceConfig: frozen,
                audienceFilter: current.audienceFilter ?? {},
              });
              if (liveHash !== prepared.audienceDefinitionHash) {
                throw new ActionError(
                  "CONFLICT",
                  "Segmented audience changed before resuming; retry",
                );
              }
            }
            frozenAudiencePatch = {
              frozenAudienceJson: frozen,
              topicKey: frozen.topicKey,
            };
          }

          const nextExecutionAuthorizationId =
            current.status === "paused_policy_revoked" ||
            current.status === "paused_circuit_breaker"
              ? (ctx.executionAuthorizationId ?? null)
              : (current.executionAuthorizationId ??
                ctx.executionAuthorizationId ??
                null);

          const [updated] = await ctx.tx
            .update(broadcastCampaigns)
            .set({
              status: nextStatus,
              pausedAt: null,
              startedAt:
                nextStatus === "scheduled"
                  ? current.startedAt
                  : (current.startedAt ?? now),
              sentAt: nextStatus === "sent" ? (current.sentAt ?? now) : null,
              sentByActorKind: actor.kind,
              sentByActorId: actor.id,
              broadcastSenderId:
                current.broadcastSenderId ?? resolvedSender.broadcastSenderId,
              fromEmail: current.fromEmail ?? resolvedSender.fromEmail,
              executionAuthorizationId: nextExecutionAuthorizationId,
              ...frozenAudiencePatch,
              ...(prepared && current.audienceId && !current.audienceSnapshotJson
                ? {
                    audienceSnapshotJson: [...prepared.candidates],
                  }
                : {}),
              recipientCount:
                nextStatus === "scheduled"
                  ? current.recipientCount
                  : counts.recipientCount,
              queuedCount: counts.queuedCount,
              sentCount: counts.sentCount,
              suppressedCount: counts.suppressedCount,
              bouncedCount: counts.bouncedCount,
              complainedCount: counts.complainedCount,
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
          if (nextStatus === "scheduled") {
            await publish(
              "broadcasts.campaign.scheduled",
              view.id,
              {
                campaignId: view.id,
                status: "scheduled",
                scheduledAt: current.scheduledAt!.toISOString(),
                version: view.version,
              },
              ctx,
            );
          } else {
            await publish(
              nextStatus === "sent"
                ? "broadcasts.campaign.sent"
                : "broadcasts.campaign.sending",
              view.id,
              nextStatus === "sent"
                ? {
                    campaignId: view.id,
                    status: "sent",
                    recipientCount: counts.recipientCount,
                    sentCount: counts.sentCount,
                    suppressedCount: counts.suppressedCount,
                    failedCount: counts.failedCount,
                    version: view.version,
                  }
                : {
                    campaignId: view.id,
                    status: "sending",
                    recipientCount: counts.recipientCount,
                    version: view.version,
                  },
              ctx,
            );
          }
          return view;
        },
      });

      actions.register("broadcasts", {
        name: "broadcasts.campaign.cancel",
        description:
          "Cancel a draft, scheduled, sending, or paused broadcast campaign and block queued deliveries.",
        permission: "broadcasts:send",
        mutation: true,
        riskTier: "external_effect",
        governanceCategories: ["destructive"],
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
            warning = `Campaign is ${campaign.status} and cannot be cancelled.`;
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
              leaseToken: null,
              leaseExpiresAt: null,
              nextAttemptAt: null,
              errorCode: "campaign_cancelled",
              errorMessage: "Campaign was cancelled before delivery",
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
              complainedCount: counts.complainedCount,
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

      /* ---- Deliveries & Suppressions ---- */

      actions.register("broadcasts", {
        name: "broadcasts.delivery.list",
        description: "List per-recipient deliveries for a broadcast campaign.",
        permission: "broadcasts:read",
        mutation: false,
        riskTier: "read",
        agent: deliveriesForAgents,
        input: ListBroadcastDeliveries,
        output: BroadcastDeliveryPage,
        authorize: async (_, ctx) => requireMemberReader(ctx),
        handler: async (input, ctx) => {
          await loadCampaign(ctx, input.campaignId);
          const conditions = [
            eq(broadcastDeliveries.organizationId, ctx.organizationId),
            eq(broadcastDeliveries.campaignId, input.campaignId),
          ];
          if (input.status) {
            conditions.push(eq(broadcastDeliveries.status, input.status));
          }
          if (input.feedbackKind) {
            conditions.push(
              eq(broadcastDeliveries.feedbackKind, input.feedbackKind),
            );
          }
          if (input.cursor) {
            const { at, id } = parseCursor(input.cursor);
            conditions.push(
              or(
                lt(broadcastDeliveries.createdAt, at),
                and(
                  eq(broadcastDeliveries.createdAt, at),
                  lt(broadcastDeliveries.id, id),
                ),
              )!,
            );
          }
          const rows = await ctx.tx
            .select()
            .from(broadcastDeliveries)
            .where(and(...conditions))
            .orderBy(
              desc(broadcastDeliveries.createdAt),
              desc(broadcastDeliveries.id),
            )
            .limit(input.limit + 1);
          const hasMore = rows.length > input.limit;
          const pageRows = hasMore ? rows.slice(0, input.limit) : rows;
          const lastRow = pageRows[pageRows.length - 1];
          return {
            rows: pageRows.map(presentDelivery),
            nextCursor:
              hasMore && lastRow
                ? `${lastRow.createdAt.toISOString()}~${lastRow.id}`
                : null,
          };
        },
      });

      actions.register("broadcasts", {
        name: "broadcasts.suppression.list",
        description: "List suppressed email addresses for the workspace.",
        permission: "broadcasts:read",
        mutation: false,
        riskTier: "read",
        input: ListBroadcastSuppressions,
        output: BroadcastSuppressionPage,
        authorize: async (_, ctx) => requireMemberReader(ctx),
        handler: async (input, ctx) => {
          const conditions = [
            eq(broadcastSuppressions.organizationId, ctx.organizationId),
          ];
          if (input.reason) {
            conditions.push(eq(broadcastSuppressions.reason, input.reason));
          }
          if (input.cursor) {
            const { at, id } = parseCursor(input.cursor);
            conditions.push(
              or(
                lt(broadcastSuppressions.createdAt, at),
                and(
                  eq(broadcastSuppressions.createdAt, at),
                  lt(broadcastSuppressions.id, id),
                ),
              )!,
            );
          }
          const rows = await ctx.tx
            .select()
            .from(broadcastSuppressions)
            .where(and(...conditions))
            .orderBy(
              desc(broadcastSuppressions.createdAt),
              desc(broadcastSuppressions.id),
            )
            .limit(input.limit + 1);
          const hasMore = rows.length > input.limit;
          const pageRows = hasMore ? rows.slice(0, input.limit) : rows;
          const lastRow = pageRows[pageRows.length - 1];
          return {
            rows: pageRows.map(presentSuppression),
            nextCursor:
              hasMore && lastRow
                ? `${lastRow.createdAt.toISOString()}~${lastRow.id}`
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
        governanceCategories: ["compliance"],
        agentInvocable: true,
        input: AddBroadcastSuppression,
        output: BroadcastSuppressionView,
        touches: () => [{ module: "broadcasts", type: "suppression", id: "" }],
        authorize: async (_, ctx) => requireMemberManager(ctx),
        handler: async (input, ctx) => {
          const now = nowDate();
          const email = normalizeEmail(input.email);
          await acquireEmailRecipientLock(ctx.tx, ctx.organizationId, email);
          const { row } = await upsertBroadcastSuppressionInTx(ctx.tx, {
            organizationId: ctx.organizationId,
            email,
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
        governanceCategories: ["compliance"],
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
          "Service-only RFC 8058 public unsubscribe handler recording a verified suppression and revoking consent.",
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
            config.unsubscribeSecret ?? config.unsubscribeSecretEnv,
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
          await acquireEmailRecipientLock(
            ctx.tx,
            ctx.organizationId,
            verified.claims.sub,
          );

          await suppressContactInTx(ctx.tx, bus, {
            organizationId: ctx.organizationId,
            matchKind: "address",
            target: verified.claims.sub,
            scope: "marketing_all",
            reason: "unsubscribe",
            sourceEventId: null,
            createdAt: now,
            actor: { kind: "service", id: BROADCASTS_UNSUBSCRIBE_SERVICE },
          });

          await revokeConsentRecordsInTx(ctx.tx, bus, {
            organizationId: ctx.organizationId,
            matchKind: "address",
            target: verified.claims.sub,
            reason: "one_click_unsubscribe",
            actor: { kind: "service", id: BROADCASTS_UNSUBSCRIBE_SERVICE },
            now,
            recordMarkerIfNone: true,
          });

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

      /* ---- Webhooks & Circuit Breaker ---- */

      actions.register("broadcasts", {
        name: "broadcasts.webhook.ingest",
        description:
          "Idempotently ingest verified bounce/complaint webhook feedback, suppress recipients, revoke consent, and enforce circuit breakers.",
        permission: "broadcasts:ingest",
        mutation: true,
        riskTier: "admin",
        agentInvocable: false,
        personalAiCallable: false,
        input: BroadcastWebhookIngestInput,
        output: BroadcastWebhookIngestResult,
        touches: (_, out) =>
          out.webhookEventId
            ? [
                {
                  module: "broadcasts",
                  type: "webhook_event",
                  id: out.webhookEventId,
                },
              ]
            : [],
        authorize: async (_, ctx) => {
          if (ctx.actor.kind === "service") return;
          await requireOwnerUser(ctx);
        },
        handler: async (input, ctx) => {
          const now = nowDate();
          const recipientEmails = [
            ...new Set(input.recipientEmails.map(normalizeEmail)),
          ].sort((a, b) => a.localeCompare(b));

          // Fast path for ignored events (delivered/opened/soft bounces): dedupe in broadcast_webhook_events without heavy locks
          if (input.kind === "ignored") {
            const [insertedEvent] = await ctx.tx
              .insert(broadcastWebhookEvents)
              .values({
                organizationId: ctx.organizationId,
                id: randomUUID(),
                provider: input.provider,
                sourceEventId: input.sourceEventId,
                eventType: input.eventType,
                payloadHash: input.payloadHash,
                recipientEmails,
                providerMessageId: input.providerMessageId ?? null,
                outcome: "ignored",
                processedAt: now,
              })
              .onConflictDoNothing()
              .returning();

            if (!insertedEvent) {
              const [existing] = await ctx.tx
                .select({
                  id: broadcastWebhookEvents.id,
                  outcome: broadcastWebhookEvents.outcome,
                })
                .from(broadcastWebhookEvents)
                .where(
                  and(
                    eq(
                      broadcastWebhookEvents.organizationId,
                      ctx.organizationId,
                    ),
                    or(
                      and(
                        eq(broadcastWebhookEvents.provider, input.provider),
                        eq(
                          broadcastWebhookEvents.sourceEventId,
                          input.sourceEventId,
                        ),
                      ),
                      eq(broadcastWebhookEvents.payloadHash, input.payloadHash),
                    ),
                  ),
                )
                .limit(1);
              return {
                ok: true as const,
                duplicate: true,
                outcome: existing?.outcome ?? ("ignored" as const),
                webhookEventId: existing?.id ?? null,
                suppressedCount: 0,
                circuitBreakerTripped: false,
              };
            }

            await publish(
              "broadcasts.webhook.processed",
              insertedEvent.id,
              {
                webhookEventId: insertedEvent.id,
                provider: input.provider,
                sourceEventId: input.sourceEventId,
                outcome: "ignored",
              },
              ctx,
            );
            return {
              ok: true as const,
              duplicate: false,
              outcome: "ignored" as const,
              webhookEventId: insertedEvent.id,
              suppressedCount: 0,
              circuitBreakerTripped: false,
            };
          }

          // 1. Non-locking pre-reads to gather candidate deliveries & sender before acquiring locks
          const candidateDeliveries =
            input.providerMessageId && recipientEmails.length > 0
              ? await ctx.tx
                  .select({
                    id: broadcastDeliveries.id,
                    campaignId: broadcastDeliveries.campaignId,
                    email: broadcastDeliveries.email,
                  })
                  .from(broadcastDeliveries)
                  .where(
                    and(
                      eq(
                        broadcastDeliveries.organizationId,
                        ctx.organizationId,
                      ),
                      eq(
                        broadcastDeliveries.providerMessageId,
                        input.providerMessageId,
                      ),
                      inArray(broadcastDeliveries.email, recipientEmails),
                    ),
                  )
              : input.providerMessageId
                ? await ctx.tx
                    .select({
                      id: broadcastDeliveries.id,
                      campaignId: broadcastDeliveries.campaignId,
                      email: broadcastDeliveries.email,
                    })
                    .from(broadcastDeliveries)
                    .where(
                      and(
                        eq(
                          broadcastDeliveries.organizationId,
                          ctx.organizationId,
                        ),
                        eq(
                          broadcastDeliveries.providerMessageId,
                          input.providerMessageId,
                        ),
                      ),
                    )
                : [];

          // Always derive sender from delivery -> campaign first, falling back to input.senderId only if none exists
          let preSender: SenderRow | null = null;
          if (candidateDeliveries.length > 0) {
            const deliveryCampaignIds = [
              ...new Set(candidateDeliveries.map((d) => d.campaignId)),
            ].sort((a, b) => a.localeCompare(b));
            for (const campId of deliveryCampaignIds) {
              const [camp] = await ctx.tx
                .select({
                  broadcastSenderId: broadcastCampaigns.broadcastSenderId,
                  fromEmail: broadcastCampaigns.fromEmail,
                })
                .from(broadcastCampaigns)
                .where(
                  and(
                    eq(broadcastCampaigns.organizationId, ctx.organizationId),
                    eq(broadcastCampaigns.id, campId),
                  ),
                )
                .limit(1);
              if (camp?.broadcastSenderId) {
                const [s] = await ctx.tx
                  .select()
                  .from(broadcastSenders)
                  .where(
                    and(
                      eq(broadcastSenders.organizationId, ctx.organizationId),
                      eq(broadcastSenders.id, camp.broadcastSenderId),
                    ),
                  )
                  .limit(1);
                if (s) {
                  preSender = s;
                  break;
                }
              } else if (camp?.fromEmail) {
                const s = await findBroadcastSenderForCampaign(
                  ctx.tx,
                  ctx.organizationId,
                  {
                    broadcastSenderId: camp.broadcastSenderId,
                    fromEmail: camp.fromEmail,
                  },
                );
                if (s) {
                  preSender = s;
                  break;
                }
              }
            }
          }
          if (!preSender && input.senderId) {
            const [byId] = await ctx.tx
              .select()
              .from(broadcastSenders)
              .where(
                and(
                  eq(broadcastSenders.organizationId, ctx.organizationId),
                  or(
                    eq(broadcastSenders.id, input.senderId),
                    eq(broadcastSenders.emailSenderId, input.senderId),
                  ),
                ),
              )
              .limit(1);
            preSender = byId ?? null;
          }

          const preActiveSenderCampaigns = preSender
            ? await ctx.tx
                .select({ id: broadcastCampaigns.id })
                .from(broadcastCampaigns)
                .where(
                  and(
                    eq(broadcastCampaigns.organizationId, ctx.organizationId),
                    or(
                      eq(broadcastCampaigns.broadcastSenderId, preSender.id),
                      and(
                        isNull(broadcastCampaigns.broadcastSenderId),
                        sql`lower(${broadcastCampaigns.fromEmail}) = ${normalizeEmail(preSender.fromAddress)}`,
                      ),
                    ),
                    inArray(broadcastCampaigns.status, [
                      "sending",
                      "scheduled",
                    ]),
                  ),
                )
            : [];

          const allCampaignIdsToLock = [
            ...new Set([
              ...candidateDeliveries.map((d) => d.campaignId),
              ...preActiveSenderCampaigns.map((c) => c.id),
            ]),
          ].sort((a, b) => a.localeCompare(b));

          const deliveryIdsToLock = [
            ...new Set(candidateDeliveries.map((d) => d.id)),
          ].sort((a, b) => a.localeCompare(b));

          // 2. Advisory batch locks before row locks
          await acquireEmailBatchLocks(
            ctx.tx,
            ctx.organizationId,
            recipientEmails,
            preSender?.senderKey,
          );

          // 3. Strict canonical row lock order: email_senders -> broadcast_senders -> broadcast_campaigns (ORDER BY id) -> broadcast_deliveries (ORDER BY id)
          if (preSender) {
            await ctx.tx
              .select({ id: coreSchema.emailSenders.id })
              .from(coreSchema.emailSenders)
              .where(
                and(
                  eq(coreSchema.emailSenders.organizationId, ctx.organizationId),
                  eq(coreSchema.emailSenders.id, preSender.emailSenderId),
                ),
              )
              .for("update");
          }
          const lockedSender = preSender
            ? await loadBroadcastSender(
                ctx.tx,
                ctx.organizationId,
                preSender.id,
                true,
              )
            : null;

          const lockedCampaigns =
            allCampaignIdsToLock.length > 0
              ? await ctx.tx
                  .select()
                  .from(broadcastCampaigns)
                  .where(
                    and(
                      eq(
                        broadcastCampaigns.organizationId,
                        ctx.organizationId,
                      ),
                      inArray(broadcastCampaigns.id, allCampaignIdsToLock),
                    ),
                  )
                  .orderBy(asc(broadcastCampaigns.id))
                  .for("update")
              : [];

          const lockedDeliveries =
            deliveryIdsToLock.length > 0
              ? await ctx.tx
                  .select()
                  .from(broadcastDeliveries)
                  .where(
                    and(
                      eq(
                        broadcastDeliveries.organizationId,
                        ctx.organizationId,
                      ),
                      inArray(broadcastDeliveries.id, deliveryIdsToLock),
                    ),
                  )
                  .orderBy(asc(broadcastDeliveries.id))
                  .for("update")
              : [];

          // 4. Deduplicate webhook delivery atomically
          const [insertedEvent] = await ctx.tx
            .insert(broadcastWebhookEvents)
            .values({
              organizationId: ctx.organizationId,
              id: randomUUID(),
              provider: input.provider,
              sourceEventId: input.sourceEventId,
              eventType: input.eventType,
              payloadHash: input.payloadHash,
              recipientEmails,
              providerMessageId: input.providerMessageId ?? null,
              outcome: "processed",
              processedAt: now,
            })
            .onConflictDoNothing()
            .returning();

          if (!insertedEvent) {
            const [existing] = await ctx.tx
              .select({
                id: broadcastWebhookEvents.id,
                outcome: broadcastWebhookEvents.outcome,
              })
              .from(broadcastWebhookEvents)
              .where(
                and(
                  eq(
                    broadcastWebhookEvents.organizationId,
                    ctx.organizationId,
                  ),
                  or(
                    and(
                      eq(broadcastWebhookEvents.provider, input.provider),
                      eq(
                        broadcastWebhookEvents.sourceEventId,
                        input.sourceEventId,
                      ),
                    ),
                    eq(broadcastWebhookEvents.payloadHash, input.payloadHash),
                  ),
                ),
              )
              .limit(1);
            return {
              ok: true as const,
              duplicate: true,
              outcome: existing?.outcome ?? ("processed" as const),
              webhookEventId: existing?.id ?? null,
              suppressedCount: 0,
              circuitBreakerTripped: false,
            };
          }

          const feedbackKind = input.kind;
          const suppressionReason =
            feedbackKind === "complaint"
              ? ("complaint" as const)
              : ("hard_bounce" as const);
          const affectedCampaignIds = [
            ...new Set(lockedDeliveries.map((d) => d.campaignId)),
          ].sort((a, b) => a.localeCompare(b));

          const allDeliveriesAlreadyRecorded =
            lockedDeliveries.length > 0 &&
            lockedDeliveries.every((d) => d.feedbackKind !== null);
          const occurredAtDate = input.occurredAt
            ? new Date(input.occurredAt)
            : null;
          const hasValidOccurredAt =
            occurredAtDate !== null && !Number.isNaN(occurredAtDate.getTime());
          const isPreResetEvent =
            lockedSender?.cbResetAt != null &&
            (lockedDeliveries.length > 0
              ? lockedDeliveries.every(
                  (d) => (d.sentAt ?? d.createdAt) < lockedSender.cbResetAt!,
                )
              : hasValidOccurredAt
                ? occurredAtDate < lockedSender.cbResetAt
                : false);
          const isPostResetFeedback =
            !allDeliveriesAlreadyRecorded && !isPreResetEvent;

          let suppressedCount = 0;
          for (let i = 0; i < recipientEmails.length; i += 1) {
            const email = recipientEmails[i]!;
            const recipientSourceEventId = `${input.sourceEventId}:${i}:${createHash("sha256").update(email).digest("hex").slice(0, 12)}`;
            await suppressContactInTx(ctx.tx, bus, {
              organizationId: ctx.organizationId,
              matchKind: "address",
              target: email,
              scope: "marketing_all",
              reason: suppressionReason,
              sourceEventId: recipientSourceEventId,
              createdAt: now,
              actor: { kind: "service", id: BROADCASTS_WEBHOOK_SERVICE },
            });
            const { row } = await upsertBroadcastSuppressionInTx(ctx.tx, {
              organizationId: ctx.organizationId,
              email,
              reason: suppressionReason,
              source: `${input.provider}_webhook`,
              campaignId: affectedCampaignIds[0] ?? null,
              createdBy: null,
              now,
            });
            await revokeConsentRecordsInTx(ctx.tx, bus, {
              organizationId: ctx.organizationId,
              matchKind: "address",
              target: email,
              reason: `webhook_${suppressionReason}`,
              actor: { kind: "service", id: BROADCASTS_WEBHOOK_SERVICE },
              now,
              recordMarkerIfNone: true,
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
            suppressedCount += 1;
          }

          for (const delivery of lockedDeliveries) {
            const nextStatus =
              feedbackKind === "hard_bounce"
                ? ("bounced" as const)
                : delivery.status === "bounced"
                  ? ("bounced" as const)
                  : ("sent" as const);
            const deliveryFeedbackEventId =
              lockedDeliveries.length > 1
                ? `${input.sourceEventId}:${delivery.id}`
                : input.sourceEventId;
            await ctx.tx
              .update(broadcastDeliveries)
              .set({
                status: nextStatus,
                feedbackKind,
                feedbackEventId: deliveryFeedbackEventId,
                feedbackRecordedAt: now,
                errorCode: feedbackKind,
                updatedAt: now,
              })
              .where(
                and(
                  eq(broadcastDeliveries.organizationId, ctx.organizationId),
                  eq(broadcastDeliveries.id, delivery.id),
                ),
              );
          }

          for (const campId of affectedCampaignIds) {
            const counts = await computeCampaignDeliveryCounts(
              ctx.tx,
              ctx.organizationId,
              campId,
            );
            await ctx.tx
              .update(broadcastCampaigns)
              .set({
                recipientCount: counts.recipientCount,
                queuedCount: counts.queuedCount,
                sentCount: counts.sentCount,
                suppressedCount: counts.suppressedCount,
                bouncedCount: counts.bouncedCount,
                complainedCount: counts.complainedCount,
                failedCount: counts.failedCount,
                rejectedCount: counts.rejectedCount,
                blockedCount: counts.blockedCount,
                updatedAt: now,
              })
              .where(
                and(
                  eq(broadcastCampaigns.organizationId, ctx.organizationId),
                  eq(broadcastCampaigns.id, campId),
                ),
              );
          }

          let circuitBreakerTripped = false;
          if (lockedSender) {
            const deltaBounced = feedbackKind === "hard_bounce" ? 1 : 0;
            const deltaComplained = feedbackKind === "complaint" ? 1 : 0;

            if (!isPostResetFeedback) {
              if (isPreResetEvent && !allDeliveriesAlreadyRecorded) {
                await ctx.tx
                  .update(broadcastSenders)
                  .set({
                    bouncedCountTotal:
                      lockedSender.bouncedCountTotal + deltaBounced,
                    complainedCountTotal:
                      lockedSender.complainedCountTotal + deltaComplained,
                    cbResetBouncedTotal:
                      lockedSender.cbResetBouncedTotal + deltaBounced,
                    cbResetComplainedTotal:
                      lockedSender.cbResetComplainedTotal + deltaComplained,
                    updatedAt: now,
                  })
                  .where(
                    and(
                      eq(broadcastSenders.organizationId, ctx.organizationId),
                      eq(broadcastSenders.id, lockedSender.id),
                    ),
                  );
              }
            } else {
              const nextBouncedTotal =
                lockedSender.bouncedCountTotal + deltaBounced;
              const nextComplainedTotal =
                lockedSender.complainedCountTotal + deltaComplained;

              const coreFeedback = await recordEmailDeliveryFeedback(
                ctx.tx,
                bus,
                {
                  organizationId: ctx.organizationId,
                  senderId: lockedSender.emailSenderId,
                  kind: feedbackKind,
                  now,
                },
              );

              const normalizedSenderFrom = normalizeEmail(
                lockedSender.fromAddress,
              );
              const windowCutoff = computeRollingWindowCutoff(
                now,
                CIRCUIT_BREAKER_WINDOW_DAYS,
                lockedSender.cbResetAt,
              );
              const [rollingRow] = await ctx.tx
                .select({
                  sentCount: sql<number>`count(*) filter (where ${broadcastDeliveries.status} in ('sent', 'bounced'))`,
                  bouncedCount: sql<number>`count(*) filter (where ${broadcastDeliveries.status} = 'bounced' or ${broadcastDeliveries.feedbackKind} = 'hard_bounce')`,
                  complainedCount: sql<number>`count(*) filter (where ${broadcastDeliveries.feedbackKind} = 'complaint')`,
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
                    or(
                      eq(
                        broadcastCampaigns.broadcastSenderId,
                        lockedSender.id,
                      ),
                      and(
                        isNull(broadcastCampaigns.broadcastSenderId),
                        sql`lower(${broadcastCampaigns.fromEmail}) = ${normalizedSenderFrom}`,
                      ),
                    ),
                    sql`coalesce(${broadcastDeliveries.sentAt}, ${broadcastDeliveries.updatedAt}) >= ${windowCutoff.toISOString()}::timestamptz`,
                  ),
                );

              const rollingSent = Number(rollingRow?.sentCount ?? 0);
              const rollingBounced = Number(rollingRow?.bouncedCount ?? 0);
              const rollingComplained = Number(
                rollingRow?.complainedCount ?? 0,
              );

              const evalResult = evaluateBroadcastCircuitBreaker({
                sentCountTotal: Math.max(
                  lockedSender.sentCountTotal,
                  rollingSent,
                ),
                bouncedCountTotal: Math.max(nextBouncedTotal, rollingBounced),
                complainedCountTotal: Math.max(
                  nextComplainedTotal,
                  rollingComplained,
                ),
                cbResetSentTotal: lockedSender.cbResetSentTotal,
                cbResetBouncedTotal: lockedSender.cbResetBouncedTotal,
                cbResetComplainedTotal: lockedSender.cbResetComplainedTotal,
                rolling7dSent: rollingSent,
                rolling7dBounced: rollingBounced,
                rolling7dComplained: rollingComplained,
              });

              circuitBreakerTripped =
                coreFeedback.tripped || evalResult.tripped;

              const tripReason =
                evalResult.reason ??
                `Email sender circuit breaker tripped (${feedbackKind})`;

              if (circuitBreakerTripped && !coreFeedback.tripped) {
                await tripEmailSenderCircuitBreakerInTx(ctx.tx, bus, {
                  organizationId: ctx.organizationId,
                  senderId: lockedSender.emailSenderId,
                  reason: tripReason,
                  now,
                  bounceRate: Math.max(
                    coreFeedback.bounceRate,
                    evalResult.bounceRate,
                  ),
                  complaintRate: Math.max(
                    coreFeedback.complaintRate,
                    evalResult.complaintRate,
                  ),
                });
              }

              await ctx.tx
                .update(broadcastSenders)
                .set({
                  bouncedCountTotal: nextBouncedTotal,
                  complainedCountTotal: nextComplainedTotal,
                  ...(circuitBreakerTripped
                    ? {
                        status: "paused_circuit_breaker" as const,
                        circuitBreakerPaused: true,
                        circuitBreakerReason: tripReason,
                        pausedAt: lockedSender.pausedAt ?? now,
                        version: lockedSender.version + 1,
                      }
                    : {}),
                  updatedAt: now,
                })
                .where(
                  and(
                    eq(broadcastSenders.organizationId, ctx.organizationId),
                    eq(broadcastSenders.id, lockedSender.id),
                  ),
                );

              if (circuitBreakerTripped) {
                const authPort = context.ports.get(ExecutionAuthorizationPort);
                for (const camp of lockedCampaigns) {
                  const matchesSender =
                    camp.broadcastSenderId === lockedSender.id ||
                    (camp.broadcastSenderId === null &&
                      camp.fromEmail !== null &&
                      normalizeEmail(camp.fromEmail) === normalizedSenderFrom);
                  if (matchesSender && camp.executionAuthorizationId && authPort) {
                    await authPort.autoPauseGrantByBreakerInTx(ctx.tx, {
                      organizationId: ctx.organizationId,
                      executionAuthorizationId: camp.executionAuthorizationId,
                      reason: tripReason,
                    });
                  }
                  if (
                    matchesSender &&
                    (camp.status === "sending" || camp.status === "scheduled")
                  ) {
                    const nextCampVersion = camp.version + 1;
                    await ctx.tx
                      .update(broadcastCampaigns)
                      .set({
                        status: "paused_circuit_breaker",
                        pausedAt: now,
                        version: nextCampVersion,
                        updatedAt: now,
                      })
                      .where(
                        and(
                          eq(
                            broadcastCampaigns.organizationId,
                            ctx.organizationId,
                          ),
                          eq(broadcastCampaigns.id, camp.id),
                        ),
                      );
                    await publish(
                      "broadcasts.campaign.paused",
                      camp.id,
                      {
                        campaignId: camp.id,
                        status: "paused_circuit_breaker",
                        version: nextCampVersion,
                      },
                      ctx,
                    );
                  }
                }

                await publish(
                  "broadcasts.circuit_breaker.tripped",
                  lockedSender.id,
                  {
                    senderId: lockedSender.id,
                    emailSenderId: lockedSender.emailSenderId,
                    reason: tripReason,
                    bounceRate: Math.max(
                      coreFeedback.bounceRate,
                      evalResult.bounceRate,
                    ),
                    complaintRate: Math.max(
                      coreFeedback.complaintRate,
                      evalResult.complaintRate,
                    ),
                  },
                  ctx,
                );
              }
            }
          }

          await publish(
            "broadcasts.webhook.processed",
            insertedEvent.id,
            {
              webhookEventId: insertedEvent.id,
              provider: input.provider,
              sourceEventId: input.sourceEventId,
              outcome: "processed",
            },
            ctx,
          );

          return {
            ok: true as const,
            duplicate: false,
            outcome: "processed" as const,
            webhookEventId: insertedEvent.id,
            suppressedCount,
            circuitBreakerTripped,
          };
        },
      });

      actions.register("broadcasts", {
        name: "broadcasts.webhook.list",
        description: "List processed broadcast webhook events.",
        permission: "broadcasts:read",
        mutation: false,
        riskTier: "read",
        agentInvocable: false,
        input: ListBroadcastWebhookEvents,
        output: BroadcastWebhookEventPage,
        authorize: async (_, ctx) => requireMemberReader(ctx),
        handler: async (input, ctx) => {
          const conditions = [
            eq(broadcastWebhookEvents.organizationId, ctx.organizationId),
          ];
          if (input.provider) {
            conditions.push(
              eq(broadcastWebhookEvents.provider, input.provider),
            );
          }
          if (input.outcome) {
            conditions.push(eq(broadcastWebhookEvents.outcome, input.outcome));
          }
          if (input.cursor) {
            const { at, id } = parseCursor(input.cursor);
            conditions.push(
              or(
                lt(broadcastWebhookEvents.processedAt, at),
                and(
                  eq(broadcastWebhookEvents.processedAt, at),
                  lt(broadcastWebhookEvents.id, id),
                ),
              )!,
            );
          }
          const rows = await ctx.tx
            .select()
            .from(broadcastWebhookEvents)
            .where(and(...conditions))
            .orderBy(
              desc(broadcastWebhookEvents.processedAt),
              desc(broadcastWebhookEvents.id),
            )
            .limit(input.limit + 1);
          const hasMore = rows.length > input.limit;
          const pageRows = hasMore ? rows.slice(0, input.limit) : rows;
          const tail = pageRows[pageRows.length - 1];
          return {
            rows: pageRows.map(presentWebhookEvent),
            nextCursor:
              hasMore && tail
                ? `${tail.processedAt.toISOString()}~${tail.id}`
                : null,
          };
        },
      });

      /* ---- Outbox Event Subscribers ---- */

      bus.subscribe("capture.submission.confirmed", async (event) => {
        const parsed = CaptureConfirmedEventPayload.safeParse(event.payload);
        if (!parsed.success) return;
        try {
          await execute(
            "broadcasts.consent.syncCapture",
            {
              submissionId: parsed.data.submissionId,
              formId: parsed.data.formId,
              formSlug: parsed.data.formSlug,
              emailNormalized: parsed.data.emailNormalized,
            },
            {
              organizationId: event.organizationId,
              actor: {
                kind: "service",
                id: BROADCASTS_CONSENT_SYNC_SERVICE,
              },
              permissions: ["broadcasts:mail"],
            },
            `broadcasts:capture_doi:${event.id}`,
          );
        } catch (err) {
          if (isBroadcastDisabledError(err)) return;
          throw err;
        }
      });

      bus.subscribe("workspace.suppression.added", async (event) => {
        if (
          event.actor.id === BROADCASTS_UNSUBSCRIBE_SERVICE ||
          event.actor.id === BROADCASTS_WEBHOOK_SERVICE
        ) {
          return;
        }
        const parsed = WorkspaceSuppressionAddedPayload.safeParse(
          event.payload,
        );
        if (!parsed.success) return;
        if (
          parsed.data.scope !== "marketing_all" &&
          parsed.data.scope !== "broadcast"
        ) {
          return;
        }

        try {
          await execute(
            "broadcasts.suppression.syncWorkspace",
            {
              suppressionId: parsed.data.id,
              sourceEventId: event.id,
            },
            {
              organizationId: event.organizationId,
              actor: {
                kind: "service",
                id: BROADCASTS_CONSENT_SYNC_SERVICE,
              },
              permissions: ["broadcasts:mail", "email:read"],
            },
            `broadcasts:ws_sup:${event.id}`,
          );
        } catch (err) {
          if (isBroadcastDisabledError(err)) return;
          throw err;
        }
      });
    },
  };
}

export const serverPlugin: ServerPlugin = createBroadcastsServerPlugin();
