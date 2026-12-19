import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  lt,
  or,
  sql,
} from "drizzle-orm";
import { z } from "zod";
import {
  ApplyReplyClassificationInput,
  ApplyReplyClassificationResult,
  ApproveOutboundSequenceTemplate,
  CreateOutboundSequence,
  DeleteOutboundSequenceStep,
  EmailAddress,
  EnrollContactsInput,
  EnrollContactsResult,
  EnrollFromCrmListInput,
  EnrollmentActionInput,
  ExecutionAuthorizationPort,
  GetOutboundEnrollment,
  GetOutboundMailbox,
  GetOutboundSequence,
  IngestOutboundWebhookFeedbackInput,
  IngestOutboundWebhookFeedbackResult,
  LinkDeliveryApprovalInput,
  ListOutboundDeliveries,
  ListOutboundDomainHealth,
  ListOutboundEnrollments,
  ListOutboundMailboxes,
  ListOutboundReplyEvents,
  ListOutboundSequences,
  OutboundDelivery,
  OutboundDomainHealth,
  OutboundEnrollment,
  OutboundMailboxView,
  OutboundReplyEvent,
  OutboundSequence,
  OutboundSequenceStep,
  PendingApprovalOutcome,
  PrepareSequenceBatchInput,
  PrepareSequenceBatchResult,
  RecordDeliveryFeedbackInput,
  RecordDeliveryFeedbackResult,
  RegisterOutboundMailbox,
  ReplyIngestInput,
  ReplyIngestResult,
  ResetOutboundDomainCircuitBreaker,
  SetOutboundSequenceStatus,
  StepSendApprovalInput,
  StepSendApprovalResult,
  UpdateOutboundMailbox,
  UpdateOutboundSequence,
  UpsertOutboundSequenceStep,
  outboundEvents,
  type ApprovalSummary,
} from "@owneverything/contracts";
import {
  ActionError,
  BULK_PROVIDERS,
  acquireEmailBatchLocks,
  acquireEmailRecipientLock,
  describeEmailConnection,
  emailSenders,
  isConnectionInbox,
  findActiveSuppression,
  findDedicatedSecondaryDomainConflict,
  hasEmailOutboundPort,
  isApexOrRootDomain,
  isRootDomainAllowedForLane,
  isValidIanaTimeZone,
  recordEmailDeliveryFeedback,
  requireWorkspaceMember,
  suppressContactInTx,
  touchRecord,
  workspaceRole,
  type ActionContext,
  type DbExecutor,
  type DnsResolver,
  type EventBus,
  type ServerPlugin,
} from "@owneverything/core";
import { resolveOutboundEncryptionKey, sealMailboxApiKey } from "./credentials.ts";
import {
  OUTBOUND_BATCH_SERVICE,
  OUTBOUND_REPLY_INGEST_SERVICE,
  OUTBOUND_WEBHOOK_SERVICE,
  events,
  manifest,
} from "./index.ts";
import { migrateOutbound } from "./migrate.ts";
import {
  advanceToSendWindow,
  computeNextSendAt,
  evaluateCircuitBreaker,
  renderEmailTemplate,
  utcDayKey,
} from "./pacing.ts";
import {
  classifyReplySnippet,
  extractDomainFromAddress,
  matchReplyEnrollments,
  normalizeDomain,
  normalizeEmailAddress,
  resolveInboundSender,
  type ReplyMatchCandidate,
} from "./reply-matcher.ts";
import {
  outboundDeliveries,
  outboundDomainHealth,
  outboundDomainQuotas,
  outboundEnrollments,
  outboundMailboxes,
  outboundReplyEvents,
  outboundSequences,
  outboundSequenceSteps,
} from "./schema.ts";
import {
  prepareTargetsFromContactIds,
  prepareTargetsFromCrmList,
  type PreparedTargetingResult,
} from "./targeting.ts";
import {
  nextOutboundWakeAt,
  readOutboundAppConfig,
  runOutboundSequenceOnce,
} from "./worker.ts";

export { events, manifest } from "./index.ts";
export { migrateOutbound } from "./migrate.ts";
export { nextOutboundWakeAt, runOutboundSequenceOnce } from "./worker.ts";

export type OutboundRolePermissions = Readonly<
  Record<"owner" | "editor" | "viewer", readonly string[]>
>;

export interface OutboundServerPluginConfig {
  readonly rolePermissions?: OutboundRolePermissions;
  readonly encryptionKey?: string;
  readonly dnsResolver?: DnsResolver;
  readonly now?: () => Date;
  readonly rng?: () => number;
}

const BatchPreparedPayload = outboundEvents.find(
  (e) => e.type === "outbound.batch.prepared",
)!.payload;

const ApprovalResolvedPayload = z.object({
  approvalId: z.uuid(),
  action: z.string(),
  status: z.enum(["approved", "rejected"]),
  resolution: z
    .enum(["approved", "veto_elapsed", "rejected", "vetoed", "expired"])
    .optional(),
});

function toMailboxView(
  row: typeof outboundMailboxes.$inferSelect,
): OutboundMailboxView {
  return OutboundMailboxView.parse({
    id: row.id,
    emailSenderId: row.emailSenderId,
    inboxMailboxId: row.inboxMailboxId,
    label: row.label,
    providerKind: row.providerKind,
    fromAddress: row.fromAddress,
    domainNormalized: row.domainNormalized,
    providerInboxId: row.providerInboxId,
    hasApiKey: Boolean(row.apiKeyEncrypted),
    emailConnectionId: row.emailConnectionId,
    credentialVersion: row.credentialVersion,
    enabled: row.enabled,
    minSpacingSeconds: row.minSpacingSeconds,
    lastSentAt: row.lastSentAt ? row.lastSentAt.toISOString() : null,
    nextEligibleSendAt: row.nextEligibleSendAt
      ? row.nextEligibleSendAt.toISOString()
      : null,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  });
}

function toStepView(
  row: typeof outboundSequenceSteps.$inferSelect,
): OutboundSequenceStep {
  return OutboundSequenceStep.parse({
    id: row.id,
    sequenceId: row.sequenceId,
    stepOrder: row.stepOrder,
    delayDays: row.delayDays,
    delayHours: row.delayHours,
    subjectTemplate: row.subjectTemplate,
    bodyTemplate: row.bodyTemplate,
    replyInThread: row.replyInThread,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  });
}

function toSequenceView(
  row: typeof outboundSequences.$inferSelect,
  steps?: readonly (typeof outboundSequenceSteps.$inferSelect)[],
): OutboundSequence {
  return OutboundSequence.parse({
    id: row.id,
    name: row.name,
    description: row.description,
    status: row.status,
    senderMailboxIds: row.senderMailboxIds,
    targetCrmListId: row.targetCrmListId,
    approvalMode: row.approvalMode,
    templateApprovedBy: row.templateApprovedBy,
    templateApprovedAt: row.templateApprovedAt
      ? row.templateApprovedAt.toISOString()
      : null,
    templateApprovalId: row.templateApprovalId,
    templateVersion: row.templateVersion,
    stopOnReply: row.stopOnReply,
    stopOnDomainReply: row.stopOnDomainReply,
    minJitterSeconds: row.minJitterSeconds,
    maxJitterSeconds: row.maxJitterSeconds,
    sendWindowStartHour: row.sendWindowStartHour,
    sendWindowEndHour: row.sendWindowEndHour,
    sendWindowTz: row.sendWindowTz,
    version: row.version,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    ...(steps !== undefined ? { steps: steps.map(toStepView) } : {}),
  });
}

function toEnrollmentView(
  row: typeof outboundEnrollments.$inferSelect,
): OutboundEnrollment {
  return OutboundEnrollment.parse({
    id: row.id,
    sequenceId: row.sequenceId,
    crmContactId: row.crmContactId,
    crmCompanyId: row.crmCompanyId,
    recipientEmail: row.recipientEmail,
    recipientNormalized: row.recipientNormalized,
    recipientDomain: row.recipientDomain,
    assignedMailboxId: row.assignedMailboxId,
    variablesJson: row.variablesJson ?? {},
    currentStepOrder: row.currentStepOrder,
    status: row.status,
    haltReason: row.haltReason,
    haltedAt: row.haltedAt ? row.haltedAt.toISOString() : null,
    lastSentAt: row.lastSentAt ? row.lastSentAt.toISOString() : null,
    nextSendAt: row.nextSendAt ? row.nextSendAt.toISOString() : null,
    lastApprovalId: row.lastApprovalId,
    lastThreadId: row.lastThreadId,
    lastInternetMessageId: row.lastInternetMessageId,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  });
}

function toDeliveryView(
  row: typeof outboundDeliveries.$inferSelect,
): OutboundDelivery {
  return OutboundDelivery.parse({
    id: row.id,
    sequenceId: row.sequenceId,
    enrollmentId: row.enrollmentId,
    stepOrder: row.stepOrder,
    mailboxId: row.mailboxId,
    emailSenderId: row.emailSenderId,
    dispatchId: row.dispatchId,
    idempotencyKey: row.idempotencyKey,
    batchId: row.batchId,
    approvalId: row.approvalId,
    approvalContentVersion: row.approvalContentVersion,
    approvalFingerprint: row.approvalFingerprint,
    approvedBy: row.approvedBy,
    fromAddress: row.fromAddress,
    recipientNormalized: row.recipientNormalized,
    renderedSubject: row.renderedSubject,
    renderedBody: row.renderedBody,
    status: row.status,
    blockReason: row.blockReason,
    errorCode: row.errorCode,
    providerMessageId: row.providerMessageId,
    internetMessageId: row.internetMessageId,
    providerThreadId: row.providerThreadId,
    feedbackKind: row.feedbackKind,
    feedbackEventId: row.feedbackEventId,
    feedbackRecordedAt: row.feedbackRecordedAt
      ? row.feedbackRecordedAt.toISOString()
      : null,
    sentAt: row.sentAt ? row.sentAt.toISOString() : null,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  });
}

function toDomainHealthView(
  row: typeof outboundDomainHealth.$inferSelect,
): OutboundDomainHealth {
  return OutboundDomainHealth.parse({
    domainNormalized: row.domainNormalized,
    dailyCap: row.dailyCap,
    rampStage: row.rampStage,
    sentCountTotal: row.sentCountTotal,
    bouncedCountTotal: row.bouncedCountTotal,
    complainedCountTotal: row.complainedCountTotal,
    cbResetSentTotal: row.cbResetSentTotal,
    cbResetBouncedTotal: row.cbResetBouncedTotal,
    cbResetComplainedTotal: row.cbResetComplainedTotal,
    circuitBreakerPaused: row.circuitBreakerPaused,
    circuitBreakerReason: row.circuitBreakerReason,
    pausedAt: row.pausedAt ? row.pausedAt.toISOString() : null,
    cbResetAt: row.cbResetAt ? row.cbResetAt.toISOString() : null,
    lastSentAt: row.lastSentAt ? row.lastSentAt.toISOString() : null,
    version: row.version,
    updatedAt: row.updatedAt.toISOString(),
  });
}

const RawInboxMessagePayload = z.object({
  mailboxId: z.uuid(),
  threadId: z.uuid(),
  messageId: z.uuid(),
  from: z.string(),
  fromAddress: z.string().nullable().optional().default(null),
  fromDomain: z.string().nullable().optional().default(null),
  to: z.string(),
  subject: z.string(),
  inReplyTo: z.string().nullable().optional().default(null),
  references: z.array(z.string()).optional().default([]),
  providerThreadId: z.string().nullable().optional().default(null),
  snippet: z.string().optional(),
  emailConnectionId: z.uuid().nullable().optional().default(null),
  providerInboxId: z.string().max(320).nullable().optional().default(null),
});

function sanitizeSingleLineMessageId(
  raw: string | null | undefined,
): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n]/.test(trimmed)) return null;
  return trimmed.slice(0, 998);
}

const DSN_DELAY_OR_WARNING_SIGNALS = [
  "delayed",
  "delay notification",
  "delivery status notification (delay)",
  "warning",
  "mailbox full",
  "over quota",
  "temporarily deferred",
  "will retry",
  "retrying",
  "transient",
  "greylisted",
  "auto-reply",
  "out of office",
];

const DSN_PERMANENT_BOUNCE_SIGNALS = [
  "delivery status notification",
  "undelivered",
  "undeliverable",
  "mail delivery failed",
  "delivery failure",
  "returned mail",
  "returned to sender",
  "failure notice",
  "permanent failure",
  "user unknown",
  "no such user",
  "does not exist",
  "bad destination",
  "550",
  "5.1.",
];

function isDsnHardBounceEnvelope(input: {
  from: string;
  fromAddress: string | null;
  subject: string;
}): boolean {
  const addr = (input.fromAddress ?? "").trim().toLowerCase();
  const local = addr.split("@")[0] ?? "";
  const fromLower = input.from.toLowerCase();
  const subjectLower = input.subject.toLowerCase();
  if (DSN_DELAY_OR_WARNING_SIGNALS.some((s) => subjectLower.includes(s))) {
    return false;
  }
  const hasPermanentSignal = DSN_PERMANENT_BOUNCE_SIGNALS.some((s) =>
    subjectLower.includes(s),
  );
  if (!hasPermanentSignal) {
    return false;
  }
  const isDaemonSender =
    local === "mailer-daemon" ||
    local === "postmaster" ||
    local === "bounce" ||
    local === "bounces" ||
    local.startsWith("mailer-daemon+") ||
    local.startsWith("mailer-daemon-") ||
    local.startsWith("bounce+") ||
    local.startsWith("bounces+") ||
    fromLower.includes("mail delivery subsystem") ||
    fromLower.includes("mailer-daemon");
  return isDaemonSender || !addr;
}

function toReplyEventView(
  row: typeof outboundReplyEvents.$inferSelect,
): OutboundReplyEvent {
  return OutboundReplyEvent.parse({
    id: row.id,
    inboxMessageId: row.inboxMessageId,
    enrollmentId: row.enrollmentId,
    matchKind: row.matchKind,
    fromAddress: row.fromAddress,
    fromDomain: row.fromDomain,
    classification: row.classification,
    proposedApprovalId: row.proposedApprovalId,
    processedAt: row.processedAt.toISOString(),
  });
}

async function liveMember(_input: unknown, ctx: ActionContext) {
  if (ctx.actor.kind === "user") {
    await requireWorkspaceMember(ctx);
  }
}

async function liveWriter(_input: unknown, ctx: ActionContext) {
  if (ctx.actor.kind === "user") {
    const role = await requireWorkspaceMember(ctx);
    if (role === "viewer") {
      throw new ActionError("FORBIDDEN", "An owner or editor is required");
    }
    return;
  }
  if (ctx.actor.kind === "service") return;
  throw new ActionError("FORBIDDEN", "A workspace member is required");
}

async function liveOwnerOnly(_input: unknown, ctx: ActionContext) {
  if (ctx.actor.kind === "user") {
    const role = await workspaceRole(ctx.tx, ctx.organizationId, ctx.actor.id);
    if (role === "owner") return;
  }
  throw new ActionError("FORBIDDEN", "Only workspace owners can manage outbound settings");
}

async function liveOwnerOrService(_input: unknown, ctx: ActionContext) {
  if (ctx.actor.kind === "service") return;
  if (ctx.actor.kind === "user") {
    const role = await workspaceRole(ctx.tx, ctx.organizationId, ctx.actor.id);
    if (role === "owner") return;
  }
  throw new ActionError("FORBIDDEN", "Only workspace owners or trusted services may perform this action");
}

async function serviceOnly(_input: unknown, ctx: ActionContext) {
  if (ctx.actor.kind !== "service") {
    throw new ActionError("FORBIDDEN", "Internal service principal required");
  }
}

function senderAddressMatches(
  senderFromAddress: string,
  senderDomain: string,
  candidateFromAddress: string,
): boolean {
  const normalizedCandidate = normalizeEmailAddress(candidateFromAddress);
  const candidateDomain = extractDomainFromAddress(normalizedCandidate);
  const normalizedSenderDomain = normalizeDomain(senderDomain);
  if (!normalizedCandidate || !candidateDomain || !normalizedSenderDomain) {
    return false;
  }
  if (candidateDomain !== normalizedSenderDomain) {
    return false;
  }
  const normalizedSenderFrom = senderFromAddress.trim().toLowerCase();
  if (normalizedSenderFrom.startsWith("*@")) {
    return true;
  }
  return normalizedCandidate === normalizeEmailAddress(normalizedSenderFrom);
}

function assertValidOutboundSenderRow(
  sender: typeof emailSenders.$inferSelect,
  expectedProviderKind?: "agentmail" | "custom",
): void {
  if (sender.mailLane !== "outbound_1to1") {
    throw new ActionError(
      "INVALID_INPUT",
      `Email sender "${sender.senderKey}" must use outbound_1to1 mail lane`,
    );
  }
  const effectiveIsRoot =
    sender.isRootDomain || isApexOrRootDomain(sender.domain);
  if (
    !isRootDomainAllowedForLane({
      mailLane: sender.mailLane,
      isRootDomain: effectiveIsRoot,
      dedicatedSecondaryDomain: sender.dedicatedSecondaryDomain,
    })
  ) {
    throw new ActionError(
      "INVALID_INPUT",
      `Email sender "${sender.senderKey}" uses a root domain; dedicated subdomain or dedicated secondary outreach domain required`,
    );
  }
  if (
    BULK_PROVIDERS.has(sender.providerKind) ||
    !sender.transport.endsWith(".outbound")
  ) {
    throw new ActionError(
      "INVALID_INPUT",
      `Unsupported provider/transport "${sender.providerKind}" / "${sender.transport}" for outbound_1to1 sender "${sender.senderKey}"`,
    );
  }
  if (sender.providerKind !== "agentmail" && sender.providerKind !== "custom") {
    throw new ActionError(
      "INVALID_INPUT",
      `Provider "${sender.providerKind}" is not supported for outbound mailboxes`,
    );
  }
  if (
    expectedProviderKind &&
    sender.providerKind !== "custom" &&
    sender.providerKind !== expectedProviderKind
  ) {
    throw new ActionError(
      "INVALID_INPUT",
      `Mailbox providerKind "${expectedProviderKind}" does not match sender providerKind "${sender.providerKind}"`,
    );
  }
}

async function validateMailboxPoolInTx(
  tx: DbExecutor,
  organizationId: string,
  rawIds: readonly string[],
): Promise<string[]> {
  const uniqueIds = [...new Set(rawIds)];
  if (uniqueIds.length === 0) {
    throw new ActionError("INVALID_INPUT", "At least one sender mailbox is required");
  }
  const rows = await tx
    .select({
      mailbox: outboundMailboxes,
      sender: emailSenders,
    })
    .from(outboundMailboxes)
    .innerJoin(
      emailSenders,
      and(
        eq(emailSenders.organizationId, outboundMailboxes.organizationId),
        eq(emailSenders.id, outboundMailboxes.emailSenderId),
      ),
    )
    .where(
      and(
        eq(outboundMailboxes.organizationId, organizationId),
        inArray(outboundMailboxes.id, uniqueIds),
      ),
    );

  const byId = new Map(rows.map((r) => [r.mailbox.id, r]));
  for (const id of uniqueIds) {
    const found = byId.get(id);
    if (!found) {
      throw new ActionError(
        "INVALID_INPUT",
        `Outbound mailbox "${id}" not found`,
      );
    }
    if (!found.mailbox.enabled) {
      throw new ActionError(
        "INVALID_INPUT",
        `Outbound mailbox "${found.mailbox.label}" is disabled`,
      );
    }
    assertValidOutboundSenderRow(found.sender, found.mailbox.providerKind);
  }
  return uniqueIds;
}

async function assignStickyMailboxInTx(
  tx: DbExecutor,
  organizationId: string,
  poolIds: readonly string[],
  now: Date,
): Promise<string> {
  const candidates = await tx
    .select({
      mailbox: outboundMailboxes,
      sender: emailSenders,
      domainHealth: outboundDomainHealth,
    })
    .from(outboundMailboxes)
    .innerJoin(
      emailSenders,
      and(
        eq(emailSenders.organizationId, outboundMailboxes.organizationId),
        eq(emailSenders.id, outboundMailboxes.emailSenderId),
      ),
    )
    .leftJoin(
      outboundDomainHealth,
      and(
        eq(outboundDomainHealth.organizationId, outboundMailboxes.organizationId),
        eq(outboundDomainHealth.domainNormalized, outboundMailboxes.domainNormalized),
      ),
    )
    .where(
      and(
        eq(outboundMailboxes.organizationId, organizationId),
        inArray(outboundMailboxes.id, [...poolIds]),
        eq(outboundMailboxes.enabled, true),
      ),
    );

  const dayKey = utcDayKey(now);
  const domainNames = [
    ...new Set(candidates.map((c) => c.mailbox.domainNormalized)),
  ];
  const quotaRows = domainNames.length
    ? await tx
        .select()
        .from(outboundDomainQuotas)
        .where(
          and(
            eq(outboundDomainQuotas.organizationId, organizationId),
            inArray(outboundDomainQuotas.domainNormalized, domainNames),
            eq(outboundDomainQuotas.windowDate, dayKey),
          ),
        )
    : [];
  const quotaByDomain = new Map(
    quotaRows.map((q) => [q.domainNormalized, q]),
  );

  const eligible = candidates.filter((c) => {
    if (
      c.sender.status === "paused_circuit_breaker" ||
      c.sender.status === "disabled" ||
      c.sender.circuitBreakerPaused
    ) {
      return false;
    }
    if (c.domainHealth?.circuitBreakerPaused) {
      return false;
    }
    const quota = quotaByDomain.get(c.mailbox.domainNormalized);
    const cap = c.domainHealth?.dailyCap ?? quota?.dailyCapSnapshot ?? 10;
    if (quota && quota.claimedCount >= cap) {
      return false;
    }
    return true;
  });

  if (eligible.length === 0) {
    throw new ActionError(
      "CONFLICT",
      "No eligible active mailbox available in sequence sender pool",
    );
  }

  const eligibleIds = eligible.map((e) => e.mailbox.id);
  const enrollmentCounts = await tx
    .select({
      mailboxId: outboundEnrollments.assignedMailboxId,
      count: sql<number>`count(*)::int`,
    })
    .from(outboundEnrollments)
    .where(
      and(
        eq(outboundEnrollments.organizationId, organizationId),
        inArray(outboundEnrollments.assignedMailboxId, eligibleIds),
        inArray(outboundEnrollments.status, ["pending_approval", "active"]),
      ),
    )
    .groupBy(outboundEnrollments.assignedMailboxId);

  const dayStart = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
  );
  const sentTodayCounts = await tx
    .select({
      mailboxId: outboundDeliveries.mailboxId,
      count: sql<number>`count(*)::int`,
    })
    .from(outboundDeliveries)
    .where(
      and(
        eq(outboundDeliveries.organizationId, organizationId),
        inArray(outboundDeliveries.mailboxId, eligibleIds),
        gte(outboundDeliveries.sentAt, dayStart),
      ),
    )
    .groupBy(outboundDeliveries.mailboxId);

  const loadByMailbox = new Map<string, number>();
  for (const row of enrollmentCounts) {
    if (row.mailboxId) {
      loadByMailbox.set(row.mailboxId, row.count);
    }
  }
  for (const row of sentTodayCounts) {
    loadByMailbox.set(
      row.mailboxId,
      (loadByMailbox.get(row.mailboxId) ?? 0) + row.count,
    );
  }

  eligible.sort((a, b) => {
    const loadA = loadByMailbox.get(a.mailbox.id) ?? 0;
    const loadB = loadByMailbox.get(b.mailbox.id) ?? 0;
    if (loadA !== loadB) return loadA - loadB;
    return a.mailbox.id.localeCompare(b.mailbox.id);
  });

  return eligible[0]!.mailbox.id;
}

async function publishEvent(
  bus: EventBus,
  ctx: ActionContext,
  type: (typeof outboundEvents)[number]["type"],
  aggregateId: string,
  payload: Record<string, unknown>,
  now = new Date(),
): Promise<void> {
  await bus.publish(
    {
      id: randomUUID(),
      type,
      aggregateId,
      organizationId: ctx.organizationId,
      actor: ctx.actor,
      occurredAt: now.toISOString(),
      payload,
    },
    { tx: ctx.tx },
  );
}

async function enrollResolvedTargetsInTx(
  ctx: ActionContext,
  bus: EventBus,
  sequence: typeof outboundSequences.$inferSelect,
  prepared: PreparedTargetingResult,
  now: Date,
): Promise<EnrollContactsResult> {
  const enrollmentIds: string[] = [];
  let skippedCount = prepared.skippedCount;

  for (const target of prepared.targets) {
    const suppressed = await findActiveSuppression(
      ctx.tx,
      ctx.organizationId,
      target.recipientNormalized,
      ["marketing_all", "outbound"],
    );
    if (suppressed) {
      skippedCount++;
      continue;
    }

    const [existingByContact] = await ctx.tx
      .select({ id: outboundEnrollments.id })
      .from(outboundEnrollments)
      .where(
        and(
          eq(outboundEnrollments.organizationId, ctx.organizationId),
          eq(outboundEnrollments.sequenceId, sequence.id),
          eq(outboundEnrollments.crmContactId, target.crmContactId),
        ),
      )
      .limit(1);
    if (existingByContact) {
      skippedCount++;
      continue;
    }

    const [existingByAddress] = await ctx.tx
      .select({ id: outboundEnrollments.id })
      .from(outboundEnrollments)
      .where(
        and(
          eq(outboundEnrollments.organizationId, ctx.organizationId),
          eq(outboundEnrollments.sequenceId, sequence.id),
          eq(outboundEnrollments.recipientNormalized, target.recipientNormalized),
          inArray(outboundEnrollments.status, [
            "pending_approval",
            "active",
            "paused",
          ]),
        ),
      )
      .limit(1);
    if (existingByAddress) {
      skippedCount++;
      continue;
    }

    const assignedMailboxId = await assignStickyMailboxInTx(
      ctx.tx,
      ctx.organizationId,
      sequence.senderMailboxIds,
      now,
    );

    const enrollmentId = randomUUID();
    const inserted = await ctx.tx
      .insert(outboundEnrollments)
      .values({
        organizationId: ctx.organizationId,
        id: enrollmentId,
        sequenceId: sequence.id,
        crmContactId: target.crmContactId,
        crmCompanyId: target.crmCompanyId,
        recipientEmail: target.recipientEmail,
        recipientNormalized: target.recipientNormalized,
        recipientDomain: target.recipientDomain,
        assignedMailboxId,
        variablesJson: target.variables,
        currentStepOrder: 0,
        status: "pending_approval",
        version: 1,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing()
      .returning({ id: outboundEnrollments.id });

    if (inserted.length === 0) {
      skippedCount++;
      continue;
    }

    enrollmentIds.push(enrollmentId);
    touchRecord(ctx, {
      module: "outbound",
      type: "enrollment",
      id: enrollmentId,
    });
    await publishEvent(
      bus,
      ctx,
      "outbound.enrollment.changed",
      enrollmentId,
      {
        id: enrollmentId,
        sequenceId: sequence.id,
        status: "pending_approval",
        currentStepOrder: 0,
        version: 1,
      },
      now,
    );
  }

  return EnrollContactsResult.parse({
    sequenceId: sequence.id,
    enrolledCount: enrollmentIds.length,
    skippedCount,
    enrollmentIds,
  });
}

/**
 * A workspace email connection (ADR 0089) a mailbox may send with: connected,
 * for the mailbox's provider, and with the provider inbox named, because a
 * connection's key can see many inboxes. The inbox must be the one the
 * address belongs to: sending policy judges the address while the provider is
 * addressed by the inbox ID, and the two may not point at different inboxes.
 */
async function assertLinkableConnection(
  ctx: ActionContext,
  emailConnectionId: string,
  providerKind: string,
  providerInboxId: string | null,
  fromAddress: string,
): Promise<void> {
  const connection = await describeEmailConnection(
    ctx.tx,
    ctx.organizationId,
    emailConnectionId,
  );
  if (!connection?.usable || connection.provider !== providerKind) {
    throw new ActionError(
      "INVALID_INPUT",
      "That email connection is not available for this mailbox",
    );
  }
  if (!providerInboxId) {
    throw new ActionError(
      "INVALID_INPUT",
      "providerInboxId is required when a mailbox sends with an email connection",
    );
  }
  if (!isConnectionInbox(connection, providerInboxId, fromAddress)) {
    throw new ActionError(
      "INVALID_INPUT",
      "That provider inbox is not the inbox of this mailbox's address on the connection. Refresh the connection's inbox list and choose the inbox again.",
    );
  }
}

export function createOutboundServerPlugin(
  config: OutboundServerPluginConfig = {},
): ServerPlugin {
  const nowFn = config.now ?? (() => new Date());
  const rng = config.rng ?? Math.random;

  return {
    manifest,
    migrate: migrateOutbound,
    migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)),
    install(context) {
      const { actions, bus, execute } = context;

      context.workers?.register(manifest.name, {
        id: "sequence-dispatch",
        description:
          "Dispatch due 1:1 outbound sequence steps with persisted per-mailbox pacing and core chokepoint enforcement.",
        idleIntervalMs: 2000,
        busyIntervalMs: 250,
        requiresSendBarrierClear: true,
        wakeActions: [
          "workspace.suppression.reconcile",
          "workspace.email.barrier.clear",
          "workspace.email.sender.setStatus",
          "workspace.email.sender.verifyDns",
          "workspace.email.sender.update",
          "workspace.approval.approve",
          "workspace.approval.batchApprove",
          "outbound.step.send",
          "outbound.sequence.prepareBatch",
          "outbound.sequence.setStatus",
          "outbound.enrollment.resume",
          "outbound.domainHealth.resetCircuitBreaker",
          "outbound.mailbox.update",
        ],
        readiness({ ports }) {
          if (!hasEmailOutboundPort(ports)) {
            return {
              ready: false,
              reason: "No outbound email adapter is composed",
            };
          }
          return { ready: true };
        },
        nextWakeAt: ({ db, organizationId, ports }) =>
          nextOutboundWakeAt({ db, organizationId, ports, now: nowFn }),
        runOnce: ({ db, runtime, ports, organizationId, signal, workerId }) =>
          runOutboundSequenceOnce({ db, runtime, ports, bus }, organizationId, {
            ...(config.encryptionKey !== undefined
              ? { encryptionKey: config.encryptionKey }
              : {}),
            ...(config.dnsResolver !== undefined
              ? { dnsResolver: config.dnsResolver }
              : {}),
            now: nowFn,
            rng,
            signal,
            ...(workerId !== undefined ? { workerId } : {}),
          }),
      });

      /* -------------------------------------------------------------------- */
      /* Mailboxes                                                            */
      /* -------------------------------------------------------------------- */

      actions.register("outbound", {
        name: "outbound.mailbox.register",
        description:
          "Owners only: register a 1:1 outbound mailbox linked to an active or pending outbound_1to1 email sender.",
        permission: "outbound:manage",
        mutation: true,
        riskTier: "admin",
        agentInvocable: false,
        personalAiCallable: false,
        automationCallable: false,
        governanceExcluded: true,
        input: RegisterOutboundMailbox,
        output: OutboundMailboxView,
        touches: (_, out) => [
          { module: "outbound", type: "mailbox", id: out.id },
        ],
        authorize: liveOwnerOnly,
        handler: async (input, ctx) => {
          const [sender] = await ctx.tx
            .select()
            .from(emailSenders)
            .where(
              and(
                eq(emailSenders.organizationId, ctx.organizationId),
                eq(emailSenders.id, input.emailSenderId),
              ),
            )
            .limit(1);
          if (!sender) {
            throw new ActionError("NOT_FOUND", "Email sender not found");
          }
          assertValidOutboundSenderRow(sender, input.providerKind);
          if (
            (sender.isRootDomain || isApexOrRootDomain(sender.domain)) &&
            sender.dedicatedSecondaryDomain
          ) {
            const conflict = await findDedicatedSecondaryDomainConflict(
              ctx.tx,
              ctx.organizationId,
              sender.domain,
            );
            if (conflict) {
              throw new ActionError("INVALID_INPUT", conflict);
            }
          }

          const fromAddress = normalizeEmailAddress(input.fromAddress);
          if (!fromAddress) {
            throw new ActionError("INVALID_INPUT", "Invalid fromAddress");
          }
          if (!senderAddressMatches(sender.fromAddress, sender.domain, fromAddress)) {
            throw new ActionError(
              "INVALID_INPUT",
              `fromAddress "${fromAddress}" does not match sender "${sender.fromAddress}"`,
            );
          }
          const domainNormalized = extractDomainFromAddress(fromAddress);
          if (!domainNormalized) {
            throw new ActionError("INVALID_INPUT", "Invalid sender domain");
          }

          const [existing] = await ctx.tx
            .select({ id: outboundMailboxes.id })
            .from(outboundMailboxes)
            .where(
              and(
                eq(outboundMailboxes.organizationId, ctx.organizationId),
                eq(outboundMailboxes.emailSenderId, input.emailSenderId),
              ),
            )
            .limit(1);
          if (existing) {
            throw new ActionError(
              "CONFLICT",
              "An outbound mailbox is already registered for this email sender",
            );
          }
          const [existingAddr] = await ctx.tx
            .select({ id: outboundMailboxes.id })
            .from(outboundMailboxes)
            .where(
              and(
                eq(outboundMailboxes.organizationId, ctx.organizationId),
                eq(outboundMailboxes.fromAddress, fromAddress),
              ),
            )
            .limit(1);
          if (existingAddr) {
            throw new ActionError(
              "CONFLICT",
              `Outbound mailbox for "${fromAddress}" already exists`,
            );
          }

          if (input.emailConnectionId !== undefined) {
            if (input.apiKey !== undefined) {
              throw new ActionError(
                "INVALID_INPUT",
                "Use an email connection or an API key, not both",
              );
            }
            await assertLinkableConnection(
              ctx,
              input.emailConnectionId,
              input.providerKind,
              input.providerInboxId ?? null,
              fromAddress,
            );
          }

          const id = randomUUID();
          const now = nowFn();
          let apiKeyEncrypted: string | null = null;
          if (input.apiKey !== undefined) {
            const key = resolveOutboundEncryptionKey(config.encryptionKey);
            apiKeyEncrypted = sealMailboxApiKey(
              input.apiKey,
              key,
              ctx.organizationId,
              id,
              1,
            );
          }

          const appConfig = await readOutboundAppConfig(
            ctx.tx,
            ctx.organizationId,
          );
          await ctx.tx
            .insert(outboundDomainHealth)
            .values({
              organizationId: ctx.organizationId,
              domainNormalized,
              dailyCap: appConfig.defaultDomainDailyCap,
              rampStage: 1,
              sentCountTotal: 0,
              bouncedCountTotal: 0,
              complainedCountTotal: 0,
              cbResetSentTotal: 0,
              cbResetBouncedTotal: 0,
              cbResetComplainedTotal: 0,
              circuitBreakerPaused: false,
              version: 1,
              updatedAt: now,
            })
            .onConflictDoNothing({
              target: [
                outboundDomainHealth.organizationId,
                outboundDomainHealth.domainNormalized,
              ],
            });

          const [created] = await ctx.tx
            .insert(outboundMailboxes)
            .values({
              organizationId: ctx.organizationId,
              id,
              emailSenderId: input.emailSenderId,
              inboxMailboxId: input.inboxMailboxId ?? null,
              label: input.label,
              providerKind: input.providerKind,
              fromAddress,
              domainNormalized,
              providerInboxId: input.providerInboxId ?? null,
              apiKeyEncrypted,
              emailConnectionId: input.emailConnectionId ?? null,
              credentialVersion: 1,
              enabled: input.enabled,
              minSpacingSeconds: input.minSpacingSeconds,
              version: 1,
              createdAt: now,
              updatedAt: now,
            })
            .returning();

          return toMailboxView(created!);
        },
      });

      actions.register("outbound", {
        name: "outbound.mailbox.update",
        description: "Owners only: update an outbound mailbox configuration.",
        permission: "outbound:manage",
        mutation: true,
        riskTier: "admin",
        agentInvocable: false,
        personalAiCallable: false,
        automationCallable: false,
        governanceExcluded: true,
        input: UpdateOutboundMailbox,
        output: OutboundMailboxView,
        touches: (_, out) => [
          { module: "outbound", type: "mailbox", id: out.id },
        ],
        authorize: liveOwnerOnly,
        handler: async (input, ctx) => {
          const [row] = await ctx.tx
            .select()
            .from(outboundMailboxes)
            .where(
              and(
                eq(outboundMailboxes.organizationId, ctx.organizationId),
                eq(outboundMailboxes.id, input.id),
              ),
            )
            .for("update");
          if (!row) {
            throw new ActionError("NOT_FOUND", "Outbound mailbox not found");
          }
          if (row.version !== input.expectedVersion) {
            throw new ActionError(
              "CONFLICT",
              "Outbound mailbox changed; refresh before updating",
            );
          }

          let nextCredentialVersion = row.credentialVersion;
          let nextApiKeyEncrypted = row.apiKeyEncrypted;
          let nextEmailConnectionId = row.emailConnectionId;
          if (input.emailConnectionId !== undefined) {
            if (typeof input.apiKey === "string") {
              throw new ActionError(
                "INVALID_INPUT",
                "Use an email connection or an API key, not both",
              );
            }
            if (input.emailConnectionId !== null) {
              await assertLinkableConnection(
                ctx,
                input.emailConnectionId,
                row.providerKind,
                input.providerInboxId !== undefined
                  ? input.providerInboxId
                  : row.providerInboxId,
                row.fromAddress,
              );
              // One source for the key: linking erases the mailbox's own.
              nextApiKeyEncrypted = null;
            }
            if (input.emailConnectionId !== row.emailConnectionId) {
              nextEmailConnectionId = input.emailConnectionId;
              nextCredentialVersion = row.credentialVersion + 1;
            }
          } else if (typeof input.apiKey === "string" && row.emailConnectionId) {
            throw new ActionError(
              "INVALID_INPUT",
              "This mailbox sends with an email connection. Unlink it before storing a key.",
            );
          }
          if (input.apiKey !== undefined && input.emailConnectionId == null) {
            if (input.apiKey === null) {
              nextCredentialVersion = row.credentialVersion + 1;
              nextApiKeyEncrypted = null;
            } else {
              nextCredentialVersion = row.credentialVersion + 1;
              const key = resolveOutboundEncryptionKey(config.encryptionKey);
              nextApiKeyEncrypted = sealMailboxApiKey(
                input.apiKey,
                key,
                ctx.organizationId,
                row.id,
                nextCredentialVersion,
              );
            }
          }

          // The provider inbox of a linked mailbox is part of where its mail
          // leaves from: changing it alone is checked like linking, and is a
          // change of credential for anything already prepared.
          if (
            nextEmailConnectionId &&
            input.providerInboxId !== undefined &&
            (input.providerInboxId ?? "").toLowerCase() !==
              (row.providerInboxId ?? "").toLowerCase()
          ) {
            if (input.emailConnectionId === undefined) {
              await assertLinkableConnection(
                ctx,
                nextEmailConnectionId,
                row.providerKind,
                input.providerInboxId,
                row.fromAddress,
              );
            }
            if (nextCredentialVersion === row.credentialVersion) {
              nextCredentialVersion = row.credentialVersion + 1;
            }
          }

          const now = nowFn();
          const [updated] = await ctx.tx
            .update(outboundMailboxes)
            .set({
              ...(input.label !== undefined ? { label: input.label } : {}),
              ...(input.inboxMailboxId !== undefined
                ? { inboxMailboxId: input.inboxMailboxId }
                : {}),
              ...(input.providerInboxId !== undefined
                ? { providerInboxId: input.providerInboxId }
                : {}),
              ...(input.minSpacingSeconds !== undefined
                ? { minSpacingSeconds: input.minSpacingSeconds }
                : {}),
              ...(input.enabled !== undefined
                ? { enabled: input.enabled }
                : {}),
              credentialVersion: nextCredentialVersion,
              apiKeyEncrypted: nextApiKeyEncrypted,
              emailConnectionId: nextEmailConnectionId,
              version: row.version + 1,
              updatedAt: now,
            })
            .where(
              and(
                eq(outboundMailboxes.organizationId, ctx.organizationId),
                eq(outboundMailboxes.id, row.id),
              ),
            )
            .returning();

          return toMailboxView(updated!);
        },
      });

      actions.register("outbound", {
        name: "outbound.mailbox.get",
        description: "Get one outbound mailbox by ID.",
        permission: "outbound:read",
        mutation: false,
        riskTier: "read",
        input: GetOutboundMailbox,
        output: OutboundMailboxView,
        authorize: liveMember,
        handler: async (input, ctx) => {
          const [row] = await ctx.tx
            .select()
            .from(outboundMailboxes)
            .where(
              and(
                eq(outboundMailboxes.organizationId, ctx.organizationId),
                eq(outboundMailboxes.id, input.id),
              ),
            )
            .limit(1);
          if (!row) {
            throw new ActionError("NOT_FOUND", "Outbound mailbox not found");
          }
          return toMailboxView(row);
        },
      });

      actions.register("outbound", {
        name: "outbound.mailbox.list",
        description: "List outbound mailboxes.",
        permission: "outbound:read",
        mutation: false,
        riskTier: "read",
        input: ListOutboundMailboxes,
        output: z.array(OutboundMailboxView),
        authorize: liveMember,
        handler: async (input, ctx) => {
          const rows = await ctx.tx
            .select()
            .from(outboundMailboxes)
            .where(
              and(
                eq(outboundMailboxes.organizationId, ctx.organizationId),
                input.enabledOnly
                  ? eq(outboundMailboxes.enabled, true)
                  : undefined,
              ),
            )
            .orderBy(asc(outboundMailboxes.createdAt), asc(outboundMailboxes.id));
          return rows.map(toMailboxView);
        },
      });

      /* -------------------------------------------------------------------- */
      /* Sequences & Steps                                                    */
      /* -------------------------------------------------------------------- */

      actions.register("outbound", {
        name: "outbound.sequence.create",
        description: "Create a linear outbound email sequence.",
        permission: "outbound:write",
        mutation: true,
        riskTier: "internal_write",
        agentInvocable: false,
        input: CreateOutboundSequence,
        output: OutboundSequence,
        touches: (_, out) => [
          { module: "outbound", type: "sequence", id: out.id },
        ],
        authorize: liveWriter,
        handler: async (input, ctx) => {
          if (!isValidIanaTimeZone(input.sendWindowTz)) {
            throw new ActionError(
              "INVALID_INPUT",
              `Invalid sendWindowTz: "${input.sendWindowTz}"`,
            );
          }
          const appConfig = await readOutboundAppConfig(
            ctx.tx,
            ctx.organizationId,
          );
          if (
            input.approvalMode === "template_approved" &&
            !appConfig.allowTemplateApprovedSequences
          ) {
            throw new ActionError(
              "FORBIDDEN",
              "Template-approved outbound sequences are disabled by workspace configuration",
            );
          }
          const senderMailboxIds = await validateMailboxPoolInTx(
            ctx.tx,
            ctx.organizationId,
            input.senderMailboxIds,
          );

          const id = randomUUID();
          const now = nowFn();
          const [created] = await ctx.tx
            .insert(outboundSequences)
            .values({
              organizationId: ctx.organizationId,
              id,
              name: input.name,
              description: input.description ?? null,
              status: "draft",
              senderMailboxIds,
              targetCrmListId: input.targetCrmListId ?? null,
              approvalMode: input.approvalMode,
              templateApprovedBy: null,
              templateApprovedAt: null,
              templateApprovalId: null,
              templateVersion: 1,
              stopOnReply: input.stopOnReply,
              stopOnDomainReply: input.stopOnDomainReply,
              minJitterSeconds: input.minJitterSeconds,
              maxJitterSeconds: input.maxJitterSeconds,
              sendWindowStartHour: input.sendWindowStartHour,
              sendWindowEndHour: input.sendWindowEndHour,
              sendWindowTz: input.sendWindowTz,
              version: 1,
              createdBy: ctx.actor.id,
              createdAt: now,
              updatedAt: now,
            })
            .returning();

          await publishEvent(
            bus,
            ctx,
            "outbound.sequence.changed",
            id,
            { id, status: "draft", version: 1 },
            now,
          );

          return toSequenceView(created!, []);
        },
      });

      actions.register("outbound", {
        name: "outbound.sequence.update",
        description:
          "Update an outbound sequence. Pool or approval mode edits revoke prior template approval.",
        permission: "outbound:write",
        mutation: true,
        riskTier: "internal_write",
        agentInvocable: false,
        input: UpdateOutboundSequence,
        output: OutboundSequence,
        touches: (_, out) => [
          { module: "outbound", type: "sequence", id: out.id },
        ],
        authorize: liveWriter,
        handler: async (input, ctx) => {
          const [row] = await ctx.tx
            .select()
            .from(outboundSequences)
            .where(
              and(
                eq(outboundSequences.organizationId, ctx.organizationId),
                eq(outboundSequences.id, input.id),
              ),
            )
            .for("update");
          if (!row) {
            throw new ActionError("NOT_FOUND", "Outbound sequence not found");
          }
          if (row.version !== input.expectedVersion) {
            throw new ActionError(
              "CONFLICT",
              "Outbound sequence changed; refresh before updating",
            );
          }

          const nextMinJitter = input.minJitterSeconds ?? row.minJitterSeconds;
          const nextMaxJitter = input.maxJitterSeconds ?? row.maxJitterSeconds;
          if (nextMaxJitter < nextMinJitter) {
            throw new ActionError(
              "INVALID_INPUT",
              "maxJitterSeconds must be >= minJitterSeconds",
            );
          }
          const nextStartHour =
            input.sendWindowStartHour ?? row.sendWindowStartHour;
          const nextEndHour = input.sendWindowEndHour ?? row.sendWindowEndHour;
          if (nextEndHour <= nextStartHour) {
            throw new ActionError(
              "INVALID_INPUT",
              "sendWindowEndHour must be > sendWindowStartHour",
            );
          }
          const nextTz = input.sendWindowTz ?? row.sendWindowTz;
          if (!isValidIanaTimeZone(nextTz)) {
            throw new ActionError("INVALID_INPUT", `Invalid sendWindowTz: "${nextTz}"`);
          }

          const nextApprovalMode = input.approvalMode ?? row.approvalMode;
          const appConfig = await readOutboundAppConfig(
            ctx.tx,
            ctx.organizationId,
          );
          if (
            nextApprovalMode === "template_approved" &&
            !appConfig.allowTemplateApprovedSequences
          ) {
            throw new ActionError(
              "FORBIDDEN",
              "Template-approved outbound sequences are disabled by workspace configuration",
            );
          }

          const nextMailboxIds = input.senderMailboxIds
            ? await validateMailboxPoolInTx(
                ctx.tx,
                ctx.organizationId,
                input.senderMailboxIds,
              )
            : row.senderMailboxIds;

          const invalidatesTemplateApproval =
            input.senderMailboxIds !== undefined ||
            input.approvalMode !== undefined;

          const now = nowFn();
          const nextVersion = row.version + 1;
          const [updated] = await ctx.tx
            .update(outboundSequences)
            .set({
              ...(input.name !== undefined ? { name: input.name } : {}),
              ...(input.description !== undefined
                ? { description: input.description }
                : {}),
              senderMailboxIds: nextMailboxIds,
              ...(input.targetCrmListId !== undefined
                ? { targetCrmListId: input.targetCrmListId }
                : {}),
              approvalMode: nextApprovalMode,
              ...(invalidatesTemplateApproval
                ? {
                    templateApprovedBy: null,
                    templateApprovedAt: null,
                    templateApprovalId: null,
                    templateVersion: row.templateVersion + 1,
                  }
                : {}),
              ...(input.stopOnReply !== undefined
                ? { stopOnReply: input.stopOnReply }
                : {}),
              ...(input.stopOnDomainReply !== undefined
                ? { stopOnDomainReply: input.stopOnDomainReply }
                : {}),
              minJitterSeconds: nextMinJitter,
              maxJitterSeconds: nextMaxJitter,
              sendWindowStartHour: nextStartHour,
              sendWindowEndHour: nextEndHour,
              sendWindowTz: nextTz,
              version: nextVersion,
              updatedAt: now,
            })
            .where(
              and(
                eq(outboundSequences.organizationId, ctx.organizationId),
                eq(outboundSequences.id, row.id),
              ),
            )
            .returning();

          const steps = await ctx.tx
            .select()
            .from(outboundSequenceSteps)
            .where(
              and(
                eq(outboundSequenceSteps.organizationId, ctx.organizationId),
                eq(outboundSequenceSteps.sequenceId, row.id),
              ),
            )
            .orderBy(asc(outboundSequenceSteps.stepOrder));

          await publishEvent(
            bus,
            ctx,
            "outbound.sequence.changed",
            row.id,
            { id: row.id, status: updated!.status, version: nextVersion },
            now,
          );

          return toSequenceView(updated!, steps);
        },
      });

      actions.register("outbound", {
        name: "outbound.sequence.setStatus",
        description: "Activate, pause, or archive an outbound sequence.",
        permission: "outbound:write",
        mutation: true,
        riskTier: "internal_write",
        agentInvocable: false,
        input: SetOutboundSequenceStatus,
        output: OutboundSequence,
        touches: (_, out) => [
          { module: "outbound", type: "sequence", id: out.id },
        ],
        authorize: liveWriter,
        handler: async (input, ctx) => {
          const [row] = await ctx.tx
            .select()
            .from(outboundSequences)
            .where(
              and(
                eq(outboundSequences.organizationId, ctx.organizationId),
                eq(outboundSequences.id, input.id),
              ),
            )
            .for("update");
          if (!row) {
            throw new ActionError("NOT_FOUND", "Outbound sequence not found");
          }
          if (row.version !== input.expectedVersion) {
            throw new ActionError(
              "CONFLICT",
              "Outbound sequence changed; refresh before updating status",
            );
          }

          const steps = await ctx.tx
            .select()
            .from(outboundSequenceSteps)
            .where(
              and(
                eq(outboundSequenceSteps.organizationId, ctx.organizationId),
                eq(outboundSequenceSteps.sequenceId, row.id),
              ),
            )
            .orderBy(asc(outboundSequenceSteps.stepOrder));

          if (input.status === "active") {
            if (steps.length === 0) {
              throw new ActionError(
                "CONFLICT",
                "Add at least one step before activating this sequence",
              );
            }
            for (const [idx, s] of steps.entries()) {
              if (s.stepOrder !== idx + 1) {
                throw new ActionError(
                  "CONFLICT",
                  "Sequence steps must be contiguous starting at step 1",
                );
              }
            }
            await validateMailboxPoolInTx(
              ctx.tx,
              ctx.organizationId,
              row.senderMailboxIds,
            );
            if (row.approvalMode === "template_approved") {
              const appConfig = await readOutboundAppConfig(
                ctx.tx,
                ctx.organizationId,
              );
              if (
                !appConfig.allowTemplateApprovedSequences ||
                row.templateApprovedBy === null
              ) {
                throw new ActionError(
                  "CONFLICT",
                  "Template-approved sequences require owner template approval and allowTemplateApprovedSequences enabled",
                );
              }
            }
          }

          const now = nowFn();
          const nextVersion = row.version + 1;
          const [updated] = await ctx.tx
            .update(outboundSequences)
            .set({
              status: input.status,
              version: nextVersion,
              updatedAt: now,
            })
            .where(
              and(
                eq(outboundSequences.organizationId, ctx.organizationId),
                eq(outboundSequences.id, row.id),
              ),
            )
            .returning();

          await publishEvent(
            bus,
            ctx,
            "outbound.sequence.changed",
            row.id,
            { id: row.id, status: input.status, version: nextVersion },
            now,
          );

          return toSequenceView(updated!, steps);
        },
      });

      actions.register("outbound", {
        name: "outbound.sequence.get",
        description: "Get an outbound sequence with its ordered steps.",
        permission: "outbound:read",
        mutation: false,
        riskTier: "read",
        input: GetOutboundSequence,
        output: OutboundSequence,
        authorize: liveMember,
        handler: async (input, ctx) => {
          const [row] = await ctx.tx
            .select()
            .from(outboundSequences)
            .where(
              and(
                eq(outboundSequences.organizationId, ctx.organizationId),
                eq(outboundSequences.id, input.id),
              ),
            )
            .limit(1);
          if (!row) {
            throw new ActionError("NOT_FOUND", "Outbound sequence not found");
          }
          const steps = await ctx.tx
            .select()
            .from(outboundSequenceSteps)
            .where(
              and(
                eq(outboundSequenceSteps.organizationId, ctx.organizationId),
                eq(outboundSequenceSteps.sequenceId, row.id),
              ),
            )
            .orderBy(asc(outboundSequenceSteps.stepOrder));
          return toSequenceView(row, steps);
        },
      });

      actions.register("outbound", {
        name: "outbound.sequence.list",
        description: "List outbound sequences with their ordered steps.",
        permission: "outbound:read",
        mutation: false,
        riskTier: "read",
        input: ListOutboundSequences,
        output: z.array(OutboundSequence),
        authorize: liveMember,
        handler: async (input, ctx) => {
          let cursorFilter;
          if (input.after) {
            const [cursorRow] = await ctx.tx
              .select({
                createdAt: outboundSequences.createdAt,
                id: outboundSequences.id,
              })
              .from(outboundSequences)
              .where(
                and(
                  eq(outboundSequences.organizationId, ctx.organizationId),
                  eq(outboundSequences.id, input.after),
                ),
              )
              .limit(1);
            if (!cursorRow) {
              return [];
            }
            cursorFilter = or(
              lt(outboundSequences.createdAt, cursorRow.createdAt),
              and(
                eq(outboundSequences.createdAt, cursorRow.createdAt),
                lt(outboundSequences.id, cursorRow.id),
              ),
            );
          }

          const rows = await ctx.tx
            .select()
            .from(outboundSequences)
            .where(
              and(
                eq(outboundSequences.organizationId, ctx.organizationId),
                input.status
                  ? eq(outboundSequences.status, input.status)
                  : undefined,
                cursorFilter,
              ),
            )
            .orderBy(desc(outboundSequences.createdAt), desc(outboundSequences.id))
            .limit(input.limit);

          if (rows.length === 0) return [];

          const allSteps = await ctx.tx
            .select()
            .from(outboundSequenceSteps)
            .where(
              and(
                eq(outboundSequenceSteps.organizationId, ctx.organizationId),
                inArray(
                  outboundSequenceSteps.sequenceId,
                  rows.map((r) => r.id),
                ),
              ),
            )
            .orderBy(asc(outboundSequenceSteps.stepOrder));

          const stepsBySeq = new Map<
            string,
            (typeof outboundSequenceSteps.$inferSelect)[]
          >();
          for (const step of allSteps) {
            const list = stepsBySeq.get(step.sequenceId) ?? [];
            list.push(step);
            stepsBySeq.set(step.sequenceId, list);
          }

          return rows.map((r) => toSequenceView(r, stepsBySeq.get(r.id) ?? []));
        },
      });

      actions.register("outbound", {
        name: "outbound.sequence.step.upsert",
        description:
          "Create or update a linear sequence step. Editing a step clears any prior template approval.",
        permission: "outbound:write",
        mutation: true,
        riskTier: "internal_write",
        agentInvocable: false,
        input: UpsertOutboundSequenceStep,
        output: OutboundSequenceStep,
        touches: (_, out) => [
          { module: "outbound", type: "sequence", id: out.sequenceId },
        ],
        authorize: liveWriter,
        handler: async (input, ctx) => {
          const [sequence] = await ctx.tx
            .select()
            .from(outboundSequences)
            .where(
              and(
                eq(outboundSequences.organizationId, ctx.organizationId),
                eq(outboundSequences.id, input.sequenceId),
              ),
            )
            .for("update");
          if (!sequence) {
            throw new ActionError("NOT_FOUND", "Outbound sequence not found");
          }

          const existingSteps = await ctx.tx
            .select()
            .from(outboundSequenceSteps)
            .where(
              and(
                eq(outboundSequenceSteps.organizationId, ctx.organizationId),
                eq(outboundSequenceSteps.sequenceId, sequence.id),
              ),
            )
            .orderBy(asc(outboundSequenceSteps.stepOrder));

          const existing = existingSteps.find(
            (s) => s.stepOrder === input.stepOrder,
          );
          const now = nowFn();
          let savedStep: typeof outboundSequenceSteps.$inferSelect;

          if (existing) {
            if (
              input.expectedVersion !== undefined &&
              existing.version !== input.expectedVersion
            ) {
              throw new ActionError(
                "CONFLICT",
                "Sequence step changed; refresh before updating",
              );
            }
            const [updated] = await ctx.tx
              .update(outboundSequenceSteps)
              .set({
                delayDays: input.delayDays,
                delayHours: input.delayHours,
                subjectTemplate: input.subjectTemplate,
                bodyTemplate: input.bodyTemplate,
                replyInThread: input.replyInThread,
                version: existing.version + 1,
                updatedAt: now,
              })
              .where(
                and(
                  eq(outboundSequenceSteps.organizationId, ctx.organizationId),
                  eq(outboundSequenceSteps.id, existing.id),
                ),
              )
              .returning();
            savedStep = updated!;
          } else {
            const expectedNextOrder = existingSteps.length + 1;
            if (input.stepOrder !== expectedNextOrder) {
              throw new ActionError(
                "INVALID_INPUT",
                `Steps must be added contiguously; expected stepOrder ${expectedNextOrder}`,
              );
            }
            const [inserted] = await ctx.tx
              .insert(outboundSequenceSteps)
              .values({
                organizationId: ctx.organizationId,
                id: randomUUID(),
                sequenceId: sequence.id,
                stepOrder: input.stepOrder,
                delayDays: input.delayDays,
                delayHours: input.delayHours,
                subjectTemplate: input.subjectTemplate,
                bodyTemplate: input.bodyTemplate,
                replyInThread: input.replyInThread,
                version: 1,
                createdAt: now,
                updatedAt: now,
              })
              .returning();
            savedStep = inserted!;
          }

          const nextSeqVersion = sequence.version + 1;
          await ctx.tx
            .update(outboundSequences)
            .set({
              templateApprovedBy: null,
              templateApprovedAt: null,
              templateApprovalId: null,
              templateVersion: sequence.templateVersion + 1,
              version: nextSeqVersion,
              updatedAt: now,
            })
            .where(
              and(
                eq(outboundSequences.organizationId, ctx.organizationId),
                eq(outboundSequences.id, sequence.id),
              ),
            );

          await publishEvent(
            bus,
            ctx,
            "outbound.sequence.changed",
            sequence.id,
            { id: sequence.id, status: sequence.status, version: nextSeqVersion },
            now,
          );

          return toStepView(savedStep);
        },
      });

      actions.register("outbound", {
        name: "outbound.sequence.step.delete",
        description:
          "Delete the last step of an outbound sequence and revoke any template approval.",
        permission: "outbound:write",
        mutation: true,
        riskTier: "internal_write",
        agentInvocable: false,
        input: DeleteOutboundSequenceStep,
        output: z.strictObject({
          sequenceId: z.uuid(),
          deletedStepOrder: z.number().int().min(1),
        }),
        authorize: liveWriter,
        handler: async (input, ctx) => {
          const [sequence] = await ctx.tx
            .select()
            .from(outboundSequences)
            .where(
              and(
                eq(outboundSequences.organizationId, ctx.organizationId),
                eq(outboundSequences.id, input.sequenceId),
              ),
            )
            .for("update");
          if (!sequence) {
            throw new ActionError("NOT_FOUND", "Outbound sequence not found");
          }
          const steps = await ctx.tx
            .select()
            .from(outboundSequenceSteps)
            .where(
              and(
                eq(outboundSequenceSteps.organizationId, ctx.organizationId),
                eq(outboundSequenceSteps.sequenceId, sequence.id),
              ),
            )
            .orderBy(asc(outboundSequenceSteps.stepOrder));
          const target = steps.find((s) => s.stepOrder === input.stepOrder);
          if (!target) {
            throw new ActionError("NOT_FOUND", "Sequence step not found");
          }
          const maxStepOrder = steps.at(-1)?.stepOrder ?? 0;
          if (target.stepOrder !== maxStepOrder) {
            throw new ActionError(
              "CONFLICT",
              "Only the final step in a linear sequence can be deleted",
            );
          }

          await ctx.tx
            .delete(outboundSequenceSteps)
            .where(
              and(
                eq(outboundSequenceSteps.organizationId, ctx.organizationId),
                eq(outboundSequenceSteps.id, target.id),
              ),
            );

          const now = nowFn();
          const nextSeqVersion = sequence.version + 1;
          await ctx.tx
            .update(outboundSequences)
            .set({
              templateApprovedBy: null,
              templateApprovedAt: null,
              templateApprovalId: null,
              templateVersion: sequence.templateVersion + 1,
              version: nextSeqVersion,
              updatedAt: now,
            })
            .where(
              and(
                eq(outboundSequences.organizationId, ctx.organizationId),
                eq(outboundSequences.id, sequence.id),
              ),
            );

          await publishEvent(
            bus,
            ctx,
            "outbound.sequence.changed",
            sequence.id,
            { id: sequence.id, status: sequence.status, version: nextSeqVersion },
            now,
          );

          return { sequenceId: sequence.id, deletedStepOrder: input.stepOrder };
        },
      });

      actions.register("outbound", {
        name: "outbound.sequence.approveTemplate",
        description:
          "Owners only: approve a template_approved sequence when allowTemplateApprovedSequences is enabled.",
        permission: "outbound:manage",
        mutation: true,
        riskTier: "admin",
        agentInvocable: false,
        personalAiCallable: false,
        input: ApproveOutboundSequenceTemplate,
        output: OutboundSequence,
        touches: (_, out) => [
          { module: "outbound", type: "sequence", id: out.id },
        ],
        authorize: liveOwnerOnly,
        handler: async (input, ctx) => {
          const appConfig = await readOutboundAppConfig(
            ctx.tx,
            ctx.organizationId,
          );
          if (!appConfig.allowTemplateApprovedSequences) {
            throw new ActionError(
              "FORBIDDEN",
              "Template-approved outbound sequences are disabled in workspace settings",
            );
          }

          const [sequence] = await ctx.tx
            .select()
            .from(outboundSequences)
            .where(
              and(
                eq(outboundSequences.organizationId, ctx.organizationId),
                eq(outboundSequences.id, input.id),
              ),
            )
            .for("update");
          if (!sequence) {
            throw new ActionError("NOT_FOUND", "Outbound sequence not found");
          }
          if (sequence.version !== input.expectedVersion) {
            throw new ActionError(
              "CONFLICT",
              "Outbound sequence changed; refresh before approving template",
            );
          }
          if (sequence.approvalMode !== "template_approved") {
            throw new ActionError(
              "CONFLICT",
              "Only template_approved sequences can be template-approved",
            );
          }

          const steps = await ctx.tx
            .select()
            .from(outboundSequenceSteps)
            .where(
              and(
                eq(outboundSequenceSteps.organizationId, ctx.organizationId),
                eq(outboundSequenceSteps.sequenceId, sequence.id),
              ),
            )
            .orderBy(asc(outboundSequenceSteps.stepOrder));
          if (steps.length === 0) {
            throw new ActionError(
              "CONFLICT",
              "Sequence must have at least one step before template approval",
            );
          }

          await validateMailboxPoolInTx(
            ctx.tx,
            ctx.organizationId,
            sequence.senderMailboxIds,
          );

          const now = nowFn();
          const nextVersion = sequence.version + 1;
          const [updated] = await ctx.tx
            .update(outboundSequences)
            .set({
              templateApprovedBy: ctx.actor.id,
              templateApprovedAt: now,
              version: nextVersion,
              updatedAt: now,
            })
            .where(
              and(
                eq(outboundSequences.organizationId, ctx.organizationId),
                eq(outboundSequences.id, sequence.id),
              ),
            )
            .returning();

          await publishEvent(
            bus,
            ctx,
            "outbound.sequence.changed",
            sequence.id,
            { id: sequence.id, status: updated!.status, version: nextVersion },
            now,
          );

          return toSequenceView(updated!, steps);
        },
      });

      /* -------------------------------------------------------------------- */
      /* Targeting & Enrollments                                              */
      /* -------------------------------------------------------------------- */

      actions.register("outbound", {
        name: "outbound.sequence.enrollFromList",
        description:
          "Paginate a CRM contact list outside any DB transaction and enroll eligible contacts into a sequence.",
        permission: "outbound:write",
        mutation: true,
        riskTier: "internal_write",
        agentInvocable: false,
        input: EnrollFromCrmListInput,
        output: EnrollContactsResult,
        touches: (input) => [
          { module: "outbound", type: "sequence", id: input.sequenceId },
        ],
        authorize: liveWriter,
        prepareOutsideTx: (input, { organizationId }) =>
          prepareTargetsFromCrmList({
            execute,
            organizationId,
            listId: input.listId,
            limit: input.limit,
          }),
        handler: async (input, ctx) => {
          const [sequence] = await ctx.tx
            .select()
            .from(outboundSequences)
            .where(
              and(
                eq(outboundSequences.organizationId, ctx.organizationId),
                eq(outboundSequences.id, input.sequenceId),
              ),
            )
            .for("update");
          if (!sequence) {
            throw new ActionError("NOT_FOUND", "Outbound sequence not found");
          }
          if (sequence.status === "archived") {
            throw new ActionError(
              "CONFLICT",
              "Cannot enroll contacts into an archived sequence",
            );
          }
          const prepared = ctx.prepared as PreparedTargetingResult | undefined;
          if (!prepared) {
            throw new ActionError(
              "CONFLICT",
              "CRM list targets were not prepared before transaction",
            );
          }
          return enrollResolvedTargetsInTx(
            ctx,
            bus,
            sequence,
            prepared,
            nowFn(),
          );
        },
      });

      actions.register("outbound", {
        name: "outbound.sequence.enrollContacts",
        description:
          "Resolve explicit CRM contacts outside any DB transaction and enroll eligible contacts into a sequence.",
        permission: "outbound:write",
        mutation: true,
        riskTier: "internal_write",
        agentInvocable: false,
        input: EnrollContactsInput,
        output: EnrollContactsResult,
        touches: (input) => [
          { module: "outbound", type: "sequence", id: input.sequenceId },
        ],
        authorize: liveWriter,
        prepareOutsideTx: (input, { organizationId }) =>
          prepareTargetsFromContactIds({
            execute,
            organizationId,
            contactIds: input.contactIds,
          }),
        handler: async (input, ctx) => {
          const [sequence] = await ctx.tx
            .select()
            .from(outboundSequences)
            .where(
              and(
                eq(outboundSequences.organizationId, ctx.organizationId),
                eq(outboundSequences.id, input.sequenceId),
              ),
            )
            .for("update");
          if (!sequence) {
            throw new ActionError("NOT_FOUND", "Outbound sequence not found");
          }
          if (sequence.status === "archived") {
            throw new ActionError(
              "CONFLICT",
              "Cannot enroll contacts into an archived sequence",
            );
          }
          const prepared = ctx.prepared as PreparedTargetingResult | undefined;
          if (!prepared) {
            throw new ActionError(
              "CONFLICT",
              "CRM contact targets were not prepared before transaction",
            );
          }
          return enrollResolvedTargetsInTx(
            ctx,
            bus,
            sequence,
            prepared,
            nowFn(),
          );
        },
      });

      actions.register("outbound", {
        name: "outbound.enrollment.list",
        description: "List outbound enrollments.",
        permission: "outbound:read",
        mutation: false,
        riskTier: "read",
        input: ListOutboundEnrollments,
        output: z.array(OutboundEnrollment),
        authorize: liveMember,
        handler: async (input, ctx) => {
          let cursorFilter;
          if (input.after) {
            const [cursorRow] = await ctx.tx
              .select({
                createdAt: outboundEnrollments.createdAt,
                id: outboundEnrollments.id,
              })
              .from(outboundEnrollments)
              .where(
                and(
                  eq(outboundEnrollments.organizationId, ctx.organizationId),
                  eq(outboundEnrollments.id, input.after),
                ),
              )
              .limit(1);
            if (!cursorRow) {
              return [];
            }
            cursorFilter = or(
              lt(outboundEnrollments.createdAt, cursorRow.createdAt),
              and(
                eq(outboundEnrollments.createdAt, cursorRow.createdAt),
                lt(outboundEnrollments.id, cursorRow.id),
              ),
            );
          }

          const rows = await ctx.tx
            .select()
            .from(outboundEnrollments)
            .where(
              and(
                eq(outboundEnrollments.organizationId, ctx.organizationId),
                input.sequenceId
                  ? eq(outboundEnrollments.sequenceId, input.sequenceId)
                  : undefined,
                input.status
                  ? eq(outboundEnrollments.status, input.status)
                  : undefined,
                cursorFilter,
              ),
            )
            .orderBy(
              desc(outboundEnrollments.createdAt),
              desc(outboundEnrollments.id),
            )
            .limit(input.limit);
          return rows.map(toEnrollmentView);
        },
      });

      actions.register("outbound", {
        name: "outbound.enrollment.get",
        description: "Get a single outbound enrollment by ID.",
        permission: "outbound:read",
        mutation: false,
        riskTier: "read",
        input: GetOutboundEnrollment,
        output: OutboundEnrollment,
        authorize: liveMember,
        handler: async (input, ctx) => {
          const [row] = await ctx.tx
            .select()
            .from(outboundEnrollments)
            .where(
              and(
                eq(outboundEnrollments.organizationId, ctx.organizationId),
                eq(outboundEnrollments.id, input.id),
              ),
            )
            .limit(1);
          if (!row) {
            throw new ActionError("NOT_FOUND", "Outbound enrollment not found");
          }
          return toEnrollmentView(row);
        },
      });

      actions.register("outbound", {
        name: "outbound.enrollment.pause",
        description: "Pause an active or pending outbound enrollment.",
        permission: "outbound:write",
        mutation: true,
        riskTier: "internal_write",
        agentInvocable: false,
        input: EnrollmentActionInput,
        output: OutboundEnrollment,
        touches: (_, out) => [
          { module: "outbound", type: "enrollment", id: out.id },
        ],
        authorize: liveWriter,
        handler: async (input, ctx) => {
          const [row] = await ctx.tx
            .select()
            .from(outboundEnrollments)
            .where(
              and(
                eq(outboundEnrollments.organizationId, ctx.organizationId),
                eq(outboundEnrollments.id, input.id),
              ),
            )
            .for("update");
          if (!row) {
            throw new ActionError("NOT_FOUND", "Outbound enrollment not found");
          }
          if (row.version !== input.expectedVersion) {
            throw new ActionError(
              "CONFLICT",
              "Outbound enrollment changed; refresh",
            );
          }
          if (row.status !== "active" && row.status !== "pending_approval") {
            throw new ActionError(
              "CONFLICT",
              `Cannot pause enrollment in status "${row.status}"`,
            );
          }
          const now = nowFn();
          const nextVersion = row.version + 1;
          const [updated] = await ctx.tx
            .update(outboundEnrollments)
            .set({
              status: "paused",
              haltReason: input.reason ?? row.haltReason,
              leaseToken: null,
              leaseExpiresAt: null,
              version: nextVersion,
              updatedAt: now,
            })
            .where(
              and(
                eq(outboundEnrollments.organizationId, ctx.organizationId),
                eq(outboundEnrollments.id, row.id),
              ),
            )
            .returning();

          await publishEvent(
            bus,
            ctx,
            "outbound.enrollment.changed",
            row.id,
            {
              id: row.id,
              sequenceId: row.sequenceId,
              status: "paused",
              currentStepOrder: row.currentStepOrder,
              version: nextVersion,
            },
            now,
          );
          return toEnrollmentView(updated!);
        },
      });

      actions.register("outbound", {
        name: "outbound.enrollment.resume",
        description: "Resume a paused outbound enrollment.",
        permission: "outbound:write",
        mutation: true,
        riskTier: "internal_write",
        agentInvocable: false,
        input: EnrollmentActionInput,
        output: OutboundEnrollment,
        touches: (_, out) => [
          { module: "outbound", type: "enrollment", id: out.id },
        ],
        authorize: liveWriter,
        handler: async (input, ctx) => {
          const [row] = await ctx.tx
            .select()
            .from(outboundEnrollments)
            .where(
              and(
                eq(outboundEnrollments.organizationId, ctx.organizationId),
                eq(outboundEnrollments.id, input.id),
              ),
            )
            .for("update");
          if (!row) {
            throw new ActionError("NOT_FOUND", "Outbound enrollment not found");
          }
          if (row.version !== input.expectedVersion) {
            throw new ActionError(
              "CONFLICT",
              "Outbound enrollment changed; refresh",
            );
          }
          if (row.status !== "paused") {
            throw new ActionError(
              "CONFLICT",
              `Cannot resume enrollment in status "${row.status}"`,
            );
          }

          const [sequence] = await ctx.tx
            .select()
            .from(outboundSequences)
            .where(
              and(
                eq(outboundSequences.organizationId, ctx.organizationId),
                eq(outboundSequences.id, row.sequenceId),
              ),
            )
            .limit(1);
          if (!sequence) {
            throw new ActionError("NOT_FOUND", "Outbound sequence not found");
          }

          const [nextDelivery] = await ctx.tx
            .select()
            .from(outboundDeliveries)
            .where(
              and(
                eq(outboundDeliveries.organizationId, ctx.organizationId),
                eq(outboundDeliveries.enrollmentId, row.id),
                eq(outboundDeliveries.stepOrder, row.currentStepOrder + 1),
              ),
            )
            .limit(1)
            .for("update");

          const appConfig = await readOutboundAppConfig(
            ctx.tx,
            ctx.organizationId,
          );
          const templateReady =
            sequence.approvalMode === "template_approved" &&
            appConfig.allowTemplateApprovedSequences &&
            sequence.templateApprovedBy !== null;

          const now = nowFn();
          const nextDeliveryStatus = nextDelivery?.status ?? null;
          if (
            templateReady &&
            nextDelivery &&
            (nextDelivery.status === "blocked" ||
              nextDelivery.status === "rejected")
          ) {
            await ctx.tx
              .delete(outboundDeliveries)
              .where(
                and(
                  eq(outboundDeliveries.organizationId, ctx.organizationId),
                  eq(outboundDeliveries.id, nextDelivery.id),
                ),
              );
          }

          const canActivate =
            templateReady || nextDeliveryStatus === "approved_queued";

          const nextStatus = canActivate ? "active" : "pending_approval";
          const rawNextSendAt =
            row.nextSendAt && row.nextSendAt.getTime() > now.getTime()
              ? row.nextSendAt
              : now;
          const nextSendAt = canActivate
            ? advanceToSendWindow(
                rawNextSendAt,
                sequence.sendWindowStartHour,
                sequence.sendWindowEndHour,
                sequence.sendWindowTz,
              )
            : row.nextSendAt;
          const nextVersion = row.version + 1;

          const [updated] = await ctx.tx
            .update(outboundEnrollments)
            .set({
              status: nextStatus,
              haltReason: null,
              nextSendAt,
              version: nextVersion,
              updatedAt: now,
            })
            .where(
              and(
                eq(outboundEnrollments.organizationId, ctx.organizationId),
                eq(outboundEnrollments.id, row.id),
              ),
            )
            .returning();

          await publishEvent(
            bus,
            ctx,
            "outbound.enrollment.changed",
            row.id,
            {
              id: row.id,
              sequenceId: row.sequenceId,
              status: nextStatus,
              currentStepOrder: row.currentStepOrder,
              version: nextVersion,
            },
            now,
          );
          return toEnrollmentView(updated!);
        },
      });

      actions.register("outbound", {
        name: "outbound.enrollment.halt",
        description:
          "Manually halt an enrollment and cancel its unsent deliveries.",
        permission: "outbound:write",
        mutation: true,
        riskTier: "internal_write",
        agentInvocable: false,
        input: EnrollmentActionInput,
        output: OutboundEnrollment,
        touches: (_, out) => [
          { module: "outbound", type: "enrollment", id: out.id },
        ],
        authorize: liveWriter,
        handler: async (input, ctx) => {
          const [row] = await ctx.tx
            .select()
            .from(outboundEnrollments)
            .where(
              and(
                eq(outboundEnrollments.organizationId, ctx.organizationId),
                eq(outboundEnrollments.id, input.id),
              ),
            )
            .for("update");
          if (!row) {
            throw new ActionError("NOT_FOUND", "Outbound enrollment not found");
          }
          if (row.version !== input.expectedVersion) {
            throw new ActionError(
              "CONFLICT",
              "Outbound enrollment changed; refresh",
            );
          }
          if (
            row.status !== "pending_approval" &&
            row.status !== "active" &&
            row.status !== "paused"
          ) {
            throw new ActionError(
              "CONFLICT",
              `Cannot halt enrollment in status "${row.status}"`,
            );
          }

          const now = nowFn();
          const haltReason = input.reason ?? "manual_halt";
          const nextVersion = row.version + 1;
          const [updated] = await ctx.tx
            .update(outboundEnrollments)
            .set({
              status: "halted_manual",
              haltReason,
              haltedAt: now,
              nextSendAt: null,
              leaseToken: null,
              leaseExpiresAt: null,
              version: nextVersion,
              updatedAt: now,
            })
            .where(
              and(
                eq(outboundEnrollments.organizationId, ctx.organizationId),
                eq(outboundEnrollments.id, row.id),
              ),
            )
            .returning();

          await ctx.tx
            .update(outboundDeliveries)
            .set({
              status: "blocked",
              blockReason: "halted_manual",
              updatedAt: now,
            })
            .where(
              and(
                eq(outboundDeliveries.organizationId, ctx.organizationId),
                eq(outboundDeliveries.enrollmentId, row.id),
                inArray(outboundDeliveries.status, [
                  "pending_approval",
                  "approved_queued",
                ]),
              ),
            );

          await publishEvent(
            bus,
            ctx,
            "outbound.enrollment.halted",
            row.id,
            {
              id: row.id,
              sequenceId: row.sequenceId,
              status: "halted_manual",
              haltReason,
              matchKind: "none",
            },
            now,
          );
          return toEnrollmentView(updated!);
        },
      });

      /* -------------------------------------------------------------------- */
      /* Batch Prepare, Approval-Gated Send & Deliveries                      */
      /* -------------------------------------------------------------------- */

      actions.register("outbound", {
        name: "outbound.sequence.prepareBatch",
        description:
          "Prepare pending_approval deliveries for a sequence batch (or activate template_approved enrollments).",
        permission: "outbound:send",
        mutation: true,
        riskTier: "internal_write",
        agentInvocable: false,
        input: PrepareSequenceBatchInput,
        output: PrepareSequenceBatchResult,
        touches: (_, out) => [
          { module: "outbound", type: "sequence", id: out.sequenceId },
        ],
        authorize: liveWriter,
        handler: async (input, ctx) => {
          const [sequence] = await ctx.tx
            .select()
            .from(outboundSequences)
            .where(
              and(
                eq(outboundSequences.organizationId, ctx.organizationId),
                eq(outboundSequences.id, input.sequenceId),
              ),
            )
            .for("update");
          if (!sequence) {
            throw new ActionError("NOT_FOUND", "Outbound sequence not found");
          }
          if (sequence.status === "archived") {
            throw new ActionError(
              "CONFLICT",
              "Cannot prepare batches for an archived sequence",
            );
          }

          const steps = await ctx.tx
            .select()
            .from(outboundSequenceSteps)
            .where(
              and(
                eq(outboundSequenceSteps.organizationId, ctx.organizationId),
                eq(outboundSequenceSteps.sequenceId, sequence.id),
              ),
            )
            .orderBy(asc(outboundSequenceSteps.stepOrder));
          if (steps.length === 0) {
            throw new ActionError(
              "CONFLICT",
              "Sequence has no steps to prepare",
            );
          }
          const stepByOrder = new Map(steps.map((s) => [s.stepOrder, s]));
          const now = nowFn();

          if (sequence.approvalMode === "template_approved") {
            const appConfig = await readOutboundAppConfig(
              ctx.tx,
              ctx.organizationId,
            );
            if (!appConfig.allowTemplateApprovedSequences) {
              throw new ActionError(
                "FORBIDDEN",
                "Template-approved outbound sequences are disabled in workspace settings",
              );
            }
            if (sequence.templateApprovedBy === null) {
              throw new ActionError(
                "CONFLICT",
                "Template-approved sequence must be approved by an owner first",
              );
            }

            const enrollments = await ctx.tx
              .select()
              .from(outboundEnrollments)
              .where(
                and(
                  eq(outboundEnrollments.organizationId, ctx.organizationId),
                  eq(outboundEnrollments.sequenceId, sequence.id),
                  or(
                    and(
                      eq(outboundEnrollments.status, "pending_approval"),
                      sql`NOT EXISTS (
                        SELECT 1
                        FROM outbound_deliveries d
                        WHERE d.organization_id = ${outboundEnrollments.organizationId}
                          AND d.enrollment_id = ${outboundEnrollments.id}
                          AND d.step_order = ${outboundEnrollments.currentStepOrder} + 1
                          AND d.status NOT IN ('blocked', 'rejected')
                      )`,
                    ),
                    and(
                      eq(outboundEnrollments.status, "paused"),
                      sql`EXISTS (
                        SELECT 1
                        FROM outbound_deliveries d
                        WHERE d.organization_id = ${outboundEnrollments.organizationId}
                          AND d.enrollment_id = ${outboundEnrollments.id}
                          AND d.step_order = ${outboundEnrollments.currentStepOrder} + 1
                          AND d.status IN ('blocked', 'rejected')
                      )`,
                    ),
                  ),
                  input.stepOrder !== undefined
                    ? eq(outboundEnrollments.currentStepOrder, input.stepOrder - 1)
                    : undefined,
                ),
              )
              .orderBy(asc(outboundEnrollments.id))
              .limit(input.limit)
              .for("update");

            let preparedCount = 0;
            let skippedSuppressedCount = 0;
            for (const enrollment of enrollments) {
              const targetStepOrder = enrollment.currentStepOrder + 1;
              const step = stepByOrder.get(targetStepOrder);
              if (!step) continue;

              const [existingDelivery] = await ctx.tx
                .select()
                .from(outboundDeliveries)
                .where(
                  and(
                    eq(outboundDeliveries.organizationId, ctx.organizationId),
                    eq(outboundDeliveries.enrollmentId, enrollment.id),
                    eq(outboundDeliveries.stepOrder, targetStepOrder),
                  ),
                )
                .limit(1)
                .for("update");

              const hasBlockedOrRejected =
                existingDelivery?.status === "blocked" ||
                existingDelivery?.status === "rejected";
              if (enrollment.status === "paused" && !hasBlockedOrRejected) {
                continue;
              }
              if (existingDelivery && !hasBlockedOrRejected) {
                continue;
              }

              const suppressed = await findActiveSuppression(
                ctx.tx,
                ctx.organizationId,
                enrollment.recipientNormalized,
                ["marketing_all", "outbound"],
              );
              if (suppressed) {
                const nextVersion = enrollment.version + 1;
                await ctx.tx
                  .update(outboundEnrollments)
                  .set({
                    status: "halted_suppressed",
                    haltReason: "suppressed",
                    haltedAt: now,
                    nextSendAt: null,
                    version: nextVersion,
                    updatedAt: now,
                  })
                  .where(
                    and(
                      eq(outboundEnrollments.organizationId, ctx.organizationId),
                      eq(outboundEnrollments.id, enrollment.id),
                    ),
                  );
                await publishEvent(
                  bus,
                  ctx,
                  "outbound.enrollment.changed",
                  enrollment.id,
                  {
                    id: enrollment.id,
                    sequenceId: sequence.id,
                    status: "halted_suppressed",
                    currentStepOrder: enrollment.currentStepOrder,
                    version: nextVersion,
                  },
                  now,
                );
                skippedSuppressedCount++;
                continue;
              }

              if (existingDelivery && hasBlockedOrRejected) {
                await ctx.tx
                  .delete(outboundDeliveries)
                  .where(
                    and(
                      eq(outboundDeliveries.organizationId, ctx.organizationId),
                      eq(outboundDeliveries.id, existingDelivery.id),
                    ),
                  );
              }

              const nextSendAt = computeNextSendAt({
                baseTime: enrollment.lastSentAt ?? now,
                delayDays: step.delayDays,
                delayHours: step.delayHours,
                minJitterSeconds: sequence.minJitterSeconds,
                maxJitterSeconds: sequence.maxJitterSeconds,
                sendWindowStartHour: sequence.sendWindowStartHour,
                sendWindowEndHour: sequence.sendWindowEndHour,
                sendWindowTz: sequence.sendWindowTz,
                rng,
              });
              const nextVersion = enrollment.version + 1;
              await ctx.tx
                .update(outboundEnrollments)
                .set({
                  status: "active",
                  haltReason: null,
                  nextSendAt,
                  version: nextVersion,
                  updatedAt: now,
                })
                .where(
                  and(
                    eq(outboundEnrollments.organizationId, ctx.organizationId),
                    eq(outboundEnrollments.id, enrollment.id),
                  ),
                );
              await publishEvent(
                bus,
                ctx,
                "outbound.enrollment.changed",
                enrollment.id,
                {
                  id: enrollment.id,
                  sequenceId: sequence.id,
                  status: "active",
                  currentStepOrder: enrollment.currentStepOrder,
                  version: nextVersion,
                },
                now,
              );
              preparedCount++;
            }

            return PrepareSequenceBatchResult.parse({
              sequenceId: sequence.id,
              approvalMode: "template_approved",
              batchId: null,
              preparedCount,
              skippedSuppressedCount,
              deliveryIds: [],
            });
          }

          // full_batch mode: create pending_approval deliveries and emit outbound.batch.prepared.
          const candidateEnrollments = await ctx.tx
            .select()
            .from(outboundEnrollments)
            .where(
              and(
                eq(outboundEnrollments.organizationId, ctx.organizationId),
                eq(outboundEnrollments.sequenceId, sequence.id),
                or(
                  and(
                    inArray(outboundEnrollments.status, [
                      "pending_approval",
                      "active",
                    ]),
                    sql`NOT EXISTS (
                      SELECT 1
                      FROM outbound_deliveries d
                      WHERE d.organization_id = ${outboundEnrollments.organizationId}
                        AND d.enrollment_id = ${outboundEnrollments.id}
                        AND d.step_order = ${outboundEnrollments.currentStepOrder} + 1
                        AND d.status NOT IN ('blocked', 'rejected')
                        AND NOT (d.status = 'pending_approval' AND d.approval_id IS NULL)
                    )`,
                  ),
                  and(
                    eq(outboundEnrollments.status, "paused"),
                    sql`EXISTS (
                      SELECT 1
                      FROM outbound_deliveries d
                      WHERE d.organization_id = ${outboundEnrollments.organizationId}
                        AND d.enrollment_id = ${outboundEnrollments.id}
                        AND d.step_order = ${outboundEnrollments.currentStepOrder} + 1
                        AND d.status IN ('blocked', 'rejected')
                    )`,
                  ),
                ),
                input.stepOrder !== undefined
                  ? eq(outboundEnrollments.currentStepOrder, input.stepOrder - 1)
                  : undefined,
              ),
            )
            .orderBy(asc(outboundEnrollments.id))
            .limit(input.limit)
            .for("update");

          const mailboxes = await ctx.tx
            .select()
            .from(outboundMailboxes)
            .where(eq(outboundMailboxes.organizationId, ctx.organizationId));
          const mailboxById = new Map(mailboxes.map((m) => [m.id, m]));

          const batchId = randomUUID();
          const deliveryIds: string[] = [];
          let skippedSuppressedCount = 0;
          let firstStepOrder: number | null = null;

          for (const enrollment of candidateEnrollments) {
            const targetStepOrder = enrollment.currentStepOrder + 1;
            const step = stepByOrder.get(targetStepOrder);
            if (!step) continue;

            const [existingDelivery] = await ctx.tx
              .select()
              .from(outboundDeliveries)
              .where(
                and(
                  eq(outboundDeliveries.organizationId, ctx.organizationId),
                  eq(outboundDeliveries.enrollmentId, enrollment.id),
                  eq(outboundDeliveries.stepOrder, targetStepOrder),
                ),
              )
              .limit(1)
              .for("update");
            const hasBlockedOrRejected =
              existingDelivery?.status === "blocked" ||
              existingDelivery?.status === "rejected";
            const hasSupersedable =
              hasBlockedOrRejected ||
              (existingDelivery?.status === "pending_approval" &&
                existingDelivery.approvalId === null);
            if (enrollment.status === "paused" && !hasBlockedOrRejected) {
              continue;
            }
            if (existingDelivery && !hasSupersedable) {
              continue;
            }

            const suppressed = await findActiveSuppression(
              ctx.tx,
              ctx.organizationId,
              enrollment.recipientNormalized,
              ["marketing_all", "outbound"],
            );
            if (suppressed) {
              const nextVersion = enrollment.version + 1;
              await ctx.tx
                .update(outboundEnrollments)
                .set({
                  status: "halted_suppressed",
                  haltReason: "suppressed",
                  haltedAt: now,
                  nextSendAt: null,
                  version: nextVersion,
                  updatedAt: now,
                })
                .where(
                  and(
                    eq(outboundEnrollments.organizationId, ctx.organizationId),
                    eq(outboundEnrollments.id, enrollment.id),
                  ),
                );
              await publishEvent(
                bus,
                ctx,
                "outbound.enrollment.changed",
                enrollment.id,
                {
                  id: enrollment.id,
                  sequenceId: sequence.id,
                  status: "halted_suppressed",
                  currentStepOrder: enrollment.currentStepOrder,
                  version: nextVersion,
                },
                now,
              );
              skippedSuppressedCount++;
              continue;
            }

            const mailbox = enrollment.assignedMailboxId
              ? mailboxById.get(enrollment.assignedMailboxId)
              : undefined;
            if (!mailbox || !mailbox.enabled) {
              throw new ActionError(
                "CONFLICT",
                `Assigned mailbox missing or disabled for enrollment "${enrollment.id}"`,
              );
            }

            let rendered: { subject: string; body: string };
            try {
              rendered = renderEmailTemplate({
                subjectTemplate: step.subjectTemplate,
                bodyTemplate: step.bodyTemplate,
                variables: enrollment.variablesJson ?? {},
              });
            } catch (error) {
              throw new ActionError(
                "INVALID_INPUT",
                error instanceof Error
                  ? error.message
                  : "Invalid rendered template",
              );
            }

            let deliveryId: string;
            if (existingDelivery && hasSupersedable) {
              deliveryId = existingDelivery.id;
              const nextDelivVersion = existingDelivery.version + 1;
              await ctx.tx
                .update(outboundDeliveries)
                .set({
                  mailboxId: mailbox.id,
                  emailSenderId: mailbox.emailSenderId,
                  // Prepared again for the mailbox as it is linked now.
                  emailConnectionId: mailbox.emailConnectionId,
                  providerInboxId: mailbox.emailConnectionId
                    ? mailbox.providerInboxId
                    : null,
                  idempotencyKey: `outbound:${enrollment.id}:step:${step.stepOrder}:v${nextDelivVersion}`,
                  batchId,
                  approvalId: null,
                  approvalContentVersion: null,
                  approvalFingerprint: null,
                  approvedBy: null,
                  executionAuthorizationId: null,
                  dispatchId: null,
                  blockReason: null,
                  errorCode: null,
                  fromAddress: mailbox.fromAddress,
                  recipientNormalized: enrollment.recipientNormalized,
                  renderedSubject: rendered.subject,
                  renderedBody: rendered.body,
                  status: "pending_approval",
                  version: nextDelivVersion,
                  updatedAt: now,
                })
                .where(
                  and(
                    eq(outboundDeliveries.organizationId, ctx.organizationId),
                    eq(outboundDeliveries.id, existingDelivery.id),
                  ),
                );
              if (enrollment.status === "paused") {
                const nextEnrVersion = enrollment.version + 1;
                await ctx.tx
                  .update(outboundEnrollments)
                  .set({
                    status: "pending_approval",
                    haltReason: null,
                    version: nextEnrVersion,
                    updatedAt: now,
                  })
                  .where(
                    and(
                      eq(outboundEnrollments.organizationId, ctx.organizationId),
                      eq(outboundEnrollments.id, enrollment.id),
                    ),
                  );
                await publishEvent(
                  bus,
                  ctx,
                  "outbound.enrollment.changed",
                  enrollment.id,
                  {
                    id: enrollment.id,
                    sequenceId: sequence.id,
                    status: "pending_approval",
                    currentStepOrder: enrollment.currentStepOrder,
                    version: nextEnrVersion,
                  },
                  now,
                );
              }
            } else {
              deliveryId = randomUUID();
              await ctx.tx.insert(outboundDeliveries).values({
                organizationId: ctx.organizationId,
                id: deliveryId,
                sequenceId: sequence.id,
                enrollmentId: enrollment.id,
                stepOrder: step.stepOrder,
                mailboxId: mailbox.id,
                emailSenderId: mailbox.emailSenderId,
                emailConnectionId: mailbox.emailConnectionId,
                providerInboxId: mailbox.emailConnectionId
                  ? mailbox.providerInboxId
                  : null,
                idempotencyKey: `outbound:${enrollment.id}:step:${step.stepOrder}:v1`,
                batchId,
                fromAddress: mailbox.fromAddress,
                recipientNormalized: enrollment.recipientNormalized,
                renderedSubject: rendered.subject,
                renderedBody: rendered.body,
                status: "pending_approval",
                version: 1,
                createdAt: now,
                updatedAt: now,
              });
            }

            if (firstStepOrder === null) {
              firstStepOrder = step.stepOrder;
            }
            deliveryIds.push(deliveryId);
            await publishEvent(
              bus,
              ctx,
              "outbound.delivery.changed",
              deliveryId,
              {
                id: deliveryId,
                sequenceId: sequence.id,
                enrollmentId: enrollment.id,
                stepOrder: step.stepOrder,
                status: "pending_approval",
              },
              now,
            );
          }

          if (deliveryIds.length > 0 && firstStepOrder !== null) {
            const batchLabel =
              `Outbound: ${sequence.name} (Step ${firstStepOrder})`.slice(
                0,
                200,
              );
            await publishEvent(
              bus,
              ctx,
              "outbound.batch.prepared",
              batchId,
              {
                batchId,
                batchLabel,
                sequenceId: sequence.id,
                stepOrder: firstStepOrder,
                deliveryIds,
                requesterActor: ctx.actor,
                permissions: [...ctx.permissions],
              },
              now,
            );
          }

          return PrepareSequenceBatchResult.parse({
            sequenceId: sequence.id,
            approvalMode: "full_batch",
            batchId: deliveryIds.length > 0 ? batchId : null,
            preparedCount: deliveryIds.length,
            skippedSuppressedCount,
            deliveryIds,
          });
        },
      });

      actions.register("outbound", {
        name: "outbound.step.send",
        description:
          "Approval-gated step queue action: approves exact plain-text message content for worker dispatch.",
        permission: "outbound:send",
        mutation: true,
        riskTier: "external_effect",
        externalSend: true,
        allowPolicyGrant: true,
        hasCircuitBreaker: true,
        agentInvocable: true,
        alwaysRequireAgentApproval: true,
        editableApprovalFields: ["subject", "body", "fromAddress"],
        input: StepSendApprovalInput,
        output: StepSendApprovalResult,
        touches: (input) => [
          { module: "outbound", type: "delivery", id: input.deliveryId },
          { module: "outbound", type: "enrollment", id: input.enrollmentId },
        ],
        authorize: async (_input, ctx) => {
          if (ctx.approvedBy) {
            const approverRole = await workspaceRole(
              ctx.tx,
              ctx.organizationId,
              ctx.approvedBy,
            );
            if (approverRole !== "owner" && approverRole !== "editor") {
              throw new ActionError(
                "FORBIDDEN",
                "An owner or editor must approve outbound sends",
              );
            }
            if (
              config.rolePermissions &&
              !config.rolePermissions[approverRole].includes("outbound:send")
            ) {
              throw new ActionError(
                "FORBIDDEN",
                "Approver lacks outbound:send permission",
              );
            }
            return;
          }
          if (ctx.actor.kind === "user") {
            const role = await requireWorkspaceMember(ctx);
            if (role === "viewer") {
              throw new ActionError(
                "FORBIDDEN",
                "An owner or editor is required",
              );
            }
            return;
          }
          if (ctx.actor.kind === "service" || ctx.actor.kind === "agent") {
            return;
          }
          throw new ActionError("FORBIDDEN", "Unauthorized actor");
        },
        bindApprovalInput: async (input, ctx) => {
          const [delivery] = await ctx.tx
            .select({ version: outboundDeliveries.version })
            .from(outboundDeliveries)
            .where(
              and(
                eq(outboundDeliveries.organizationId, ctx.organizationId),
                eq(outboundDeliveries.id, input.deliveryId),
              ),
            )
            .limit(1);
          if (!delivery || delivery.version === input.expectedVersion) {
            return input;
          }
          return { ...input, expectedVersion: delivery.version };
        },
        approvalPolicyFacts: async (input, ctx) => {
          const [delivery] = await ctx.tx
            .select({
              id: outboundDeliveries.id,
              sequenceId: outboundDeliveries.sequenceId,
              mailboxId: outboundDeliveries.mailboxId,
              recipientNormalized: outboundDeliveries.recipientNormalized,
            })
            .from(outboundDeliveries)
            .where(
              and(
                eq(outboundDeliveries.organizationId, ctx.organizationId),
                eq(outboundDeliveries.id, input.deliveryId),
              ),
            )
            .limit(1)
            .for("update");
          if (!delivery) return {};
          return {
            externalSend: true,
            recipientCount: 1,
            recipientEmail: delivery.recipientNormalized,
            senderId: delivery.mailboxId,
            sequenceId: delivery.sequenceId,
            targetRecordRef: {
              module: "outbound",
              type: "delivery",
              id: delivery.id,
            },
          };
        },
        approvalPreview: async (input, ctx) => {
          const [delivery] = await ctx.tx
            .select()
            .from(outboundDeliveries)
            .where(
              and(
                eq(outboundDeliveries.organizationId, ctx.organizationId),
                eq(outboundDeliveries.id, input.deliveryId),
              ),
            )
            .limit(1);
          const [enrollment] = await ctx.tx
            .select({ recipientNormalized: outboundEnrollments.recipientNormalized })
            .from(outboundEnrollments)
            .where(
              and(
                eq(outboundEnrollments.organizationId, ctx.organizationId),
                eq(outboundEnrollments.id, input.enrollmentId),
              ),
            )
            .limit(1);
          return {
            sender: (
              input.fromAddress ??
              delivery?.fromAddress ??
              "outbound"
            ).slice(0, 320),
            recipient: (
              delivery?.recipientNormalized ??
              enrollment?.recipientNormalized ??
              "recipient"
            ).slice(0, 320),
            subject: input.subject.slice(0, 998),
            body: input.body.slice(0, 110000),
            bodyFormat: "text" as const,
            mailLane: "outbound_1to1" as const,
          };
        },
        approvalSummary: async (input, ctx): Promise<ApprovalSummary | null> => {
          const [delivery] = await ctx.tx
            .select()
            .from(outboundDeliveries)
            .where(
              and(
                eq(outboundDeliveries.organizationId, ctx.organizationId),
                eq(outboundDeliveries.id, input.deliveryId),
              ),
            )
            .limit(1);
          const [enrollment] = await ctx.tx
            .select()
            .from(outboundEnrollments)
            .where(
              and(
                eq(outboundEnrollments.organizationId, ctx.organizationId),
                eq(outboundEnrollments.id, input.enrollmentId),
              ),
            )
            .limit(1);
          const [sequence] = enrollment
            ? await ctx.tx
                .select({ name: outboundSequences.name })
                .from(outboundSequences)
                .where(
                  and(
                    eq(outboundSequences.organizationId, ctx.organizationId),
                    eq(outboundSequences.id, enrollment.sequenceId),
                  ),
                )
                .limit(1)
            : [undefined];

          let warning: string | null = null;
          if (!delivery || !enrollment) {
            warning = "Delivery or enrollment record no longer exists.";
          } else if (delivery.status !== "pending_approval") {
            warning = `Delivery is "${delivery.status}" and can no longer be approved.`;
          } else if (delivery.version !== input.expectedVersion) {
            warning = "Delivery version changed since approval was requested.";
          }

          return {
            record: { module: "outbound", type: "delivery", id: input.deliveryId },
            fields: [
              {
                label: "Sequence",
                value: (sequence?.name ?? "Outbound sequence").slice(0, 500),
              },
              {
                label: "Step",
                value: delivery ? String(delivery.stepOrder) : "1",
              },
              {
                label: "To",
                value: (
                  delivery?.recipientNormalized ??
                  enrollment?.recipientNormalized ??
                  ""
                ).slice(0, 500),
              },
              {
                label: "From",
                value: (
                  input.fromAddress ??
                  delivery?.fromAddress ??
                  ""
                ).slice(0, 500),
              },
              {
                label: "Subject",
                value: input.subject.slice(0, 500),
              },
            ],
            excerpt: input.body.slice(0, 1500),
            excerptCut: input.body.length > 1500,
            warning: warning ? warning.slice(0, 300) : null,
          };
        },
        handler: async (input, ctx) => {
          if (!ctx.approvedBy && !ctx.executionAuthorizationId) {
            throw new ActionError(
              "FORBIDDEN",
              "Outbound step sends require human approval",
            );
          }

          const [enrollment] = await ctx.tx
            .select()
            .from(outboundEnrollments)
            .where(
              and(
                eq(outboundEnrollments.organizationId, ctx.organizationId),
                eq(outboundEnrollments.id, input.enrollmentId),
              ),
            )
            .for("update");
          if (!enrollment) {
            throw new ActionError("NOT_FOUND", "Outbound enrollment not found");
          }

          const [delivery] = await ctx.tx
            .select()
            .from(outboundDeliveries)
            .where(
              and(
                eq(outboundDeliveries.organizationId, ctx.organizationId),
                eq(outboundDeliveries.id, input.deliveryId),
              ),
            )
            .for("update");
          if (!delivery || delivery.enrollmentId !== enrollment.id) {
            throw new ActionError("NOT_FOUND", "Outbound delivery not found");
          }
          if (delivery.batchId === null) {
            throw new ActionError(
              "CONFLICT",
              "Outbound delivery must belong to a prepared approval batch",
            );
          }
          if (delivery.status !== "pending_approval") {
            throw new ActionError(
              "CONFLICT",
              `Outbound delivery is "${delivery.status}", expected "pending_approval"`,
            );
          }
          if (delivery.version !== input.expectedVersion) {
            throw new ActionError(
              "CONFLICT",
              "Outbound delivery changed; refresh before approving",
            );
          }
          if (
            enrollment.status !== "pending_approval" &&
            enrollment.status !== "active"
          ) {
            throw new ActionError(
              "CONFLICT",
              `Enrollment is "${enrollment.status}" and cannot send`,
            );
          }

          const nextFrom = input.fromAddress
            ? normalizeEmailAddress(input.fromAddress)
            : delivery.fromAddress;
          if (!nextFrom) {
            throw new ActionError("INVALID_INPUT", "Invalid fromAddress");
          }
          if (nextFrom !== delivery.fromAddress) {
            const [mailbox] = await ctx.tx
              .select({ fromAddress: outboundMailboxes.fromAddress })
              .from(outboundMailboxes)
              .where(
                and(
                  eq(outboundMailboxes.organizationId, ctx.organizationId),
                  eq(outboundMailboxes.id, delivery.mailboxId),
                ),
              )
              .limit(1);
            if (!mailbox || mailbox.fromAddress !== nextFrom) {
              throw new ActionError(
                "INVALID_INPUT",
                "fromAddress must match the assigned outbound mailbox",
              );
            }
          }

          if (ctx.executionAuthorizationId) {
            const authPort = context.ports.get(ExecutionAuthorizationPort);
            if (!authPort) {
              throw new ActionError(
                "CONFLICT",
                "Execution authorization service unavailable",
              );
            }
            const authRes = await authPort.verifyInTx(ctx.tx, {
              organizationId: ctx.organizationId,
              executionAuthorizationId: ctx.executionAuthorizationId,
              action: "outbound.step.send",
              expectedTargetRecordRef: {
                module: "outbound",
                type: "delivery",
                id: delivery.id,
              },
              ...(ctx.actor.kind === "user" && !ctx.approvedBy
                ? { expectedResponsibleMemberId: ctx.actor.id }
                : {}),
              requireUnpausedGrant: true,
            });
            if (!authRes.ok) {
              throw new ActionError("CONFLICT", authRes.reason);
            }
            if (!ctx.approvedBy && authRes.basis === "direct_human") {
              throw new ActionError(
                "FORBIDDEN",
                "Outbound step sends require human approval",
              );
            }
            if (authRes.factsJson != null) {
              const authRecipient = authRes.factsJson["recipientEmail"];
              if (
                authRecipient != null &&
                delivery.recipientNormalized.trim().toLowerCase() !==
                  String(authRecipient).trim().toLowerCase()
              ) {
                throw new ActionError(
                  "CONFLICT",
                  "Outbound delivery recipient changed after authorization",
                );
              }
              const authSender = authRes.factsJson["senderId"];
              if (
                authSender != null &&
                delivery.mailboxId !== String(authSender)
              ) {
                throw new ActionError(
                  "CONFLICT",
                  "Outbound delivery mailbox changed after authorization",
                );
              }
              const authSequence = authRes.factsJson["sequenceId"];
              if (
                authSequence != null &&
                delivery.sequenceId !== String(authSequence)
              ) {
                throw new ActionError(
                  "CONFLICT",
                  "Outbound delivery sequence changed after authorization",
                );
              }
            }
          }

          const now = nowFn();
          const nextDeliveryVersion = delivery.version + 1;
          const nextIdempotencyKey = `outbound:${enrollment.id}:step:${delivery.stepOrder}:v${nextDeliveryVersion}`;
          const approvalId =
            ctx.approvalContext?.approvalId ??
            (ctx.approvedBy ? delivery.approvalId : null);

          await ctx.tx
            .update(outboundDeliveries)
            .set({
              status: "approved_queued",
              renderedSubject: input.subject,
              renderedBody: input.body,
              fromAddress: nextFrom,
              idempotencyKey: nextIdempotencyKey,
              approvedBy: ctx.approvedBy ?? null,
              executionAuthorizationId: ctx.executionAuthorizationId ?? null,
              approvalId,
              approvalContentVersion: ctx.approvalContext?.contentVersion ?? 1,
              approvalFingerprint: ctx.approvalContext?.fingerprint ?? null,
              version: nextDeliveryVersion,
              updatedAt: now,
            })
            .where(
              and(
                eq(outboundDeliveries.organizationId, ctx.organizationId),
                eq(outboundDeliveries.id, delivery.id),
              ),
            );

          const [sequence] = await ctx.tx
            .select()
            .from(outboundSequences)
            .where(
              and(
                eq(outboundSequences.organizationId, ctx.organizationId),
                eq(outboundSequences.id, enrollment.sequenceId),
              ),
            )
            .limit(1);
          const [step] = await ctx.tx
            .select()
            .from(outboundSequenceSteps)
            .where(
              and(
                eq(outboundSequenceSteps.organizationId, ctx.organizationId),
                eq(outboundSequenceSteps.sequenceId, enrollment.sequenceId),
                eq(outboundSequenceSteps.stepOrder, delivery.stepOrder),
              ),
            )
            .limit(1);

          let nextSendAt = enrollment.nextSendAt;
          if (!nextSendAt || nextSendAt.getTime() < now.getTime()) {
            if (sequence && step) {
              const computed = computeNextSendAt({
                baseTime: enrollment.lastSentAt ?? now,
                delayDays: step.delayDays,
                delayHours: step.delayHours,
                minJitterSeconds: sequence.minJitterSeconds,
                maxJitterSeconds: sequence.maxJitterSeconds,
                sendWindowStartHour: sequence.sendWindowStartHour,
                sendWindowEndHour: sequence.sendWindowEndHour,
                sendWindowTz: sequence.sendWindowTz,
                rng,
              });
              const candidate =
                computed.getTime() > now.getTime() ? computed : now;
              nextSendAt = advanceToSendWindow(
                candidate,
                sequence.sendWindowStartHour,
                sequence.sendWindowEndHour,
                sequence.sendWindowTz,
              );
            } else {
              nextSendAt = now;
            }
          } else if (sequence) {
            nextSendAt = advanceToSendWindow(
              nextSendAt,
              sequence.sendWindowStartHour,
              sequence.sendWindowEndHour,
              sequence.sendWindowTz,
            );
          }

          const nextEnrollmentVersion = enrollment.version + 1;
          await ctx.tx
            .update(outboundEnrollments)
            .set({
              status: "active",
              nextSendAt,
              lastApprovalId: approvalId,
              version: nextEnrollmentVersion,
              updatedAt: now,
            })
            .where(
              and(
                eq(outboundEnrollments.organizationId, ctx.organizationId),
                eq(outboundEnrollments.id, enrollment.id),
              ),
            );

          await publishEvent(
            bus,
            ctx,
            "outbound.delivery.changed",
            delivery.id,
            {
              id: delivery.id,
              sequenceId: delivery.sequenceId,
              enrollmentId: enrollment.id,
              stepOrder: delivery.stepOrder,
              status: "approved_queued",
            },
            now,
          );
          await publishEvent(
            bus,
            ctx,
            "outbound.enrollment.changed",
            enrollment.id,
            {
              id: enrollment.id,
              sequenceId: enrollment.sequenceId,
              status: "active",
              currentStepOrder: enrollment.currentStepOrder,
              version: nextEnrollmentVersion,
            },
            now,
          );

          return StepSendApprovalResult.parse({
            deliveryId: delivery.id,
            enrollmentId: enrollment.id,
            status: "approved_queued",
            version: nextDeliveryVersion,
          });
        },
      });

      actions.register("outbound", {
        name: "outbound.delivery.linkApproval",
        description:
          "Internal service action linking a pending workspace approval back to a prepared delivery.",
        permission: "outbound:run",
        mutation: true,
        riskTier: "internal_write",
        agentInvocable: false,
        personalAiCallable: false,
        input: LinkDeliveryApprovalInput,
        output: z.strictObject({
          deliveryId: z.uuid(),
          approvalId: z.uuid(),
          linked: z.boolean(),
        }),
        authorize: serviceOnly,
        handler: async (input, ctx) => {
          const [meta] = await ctx.tx
            .select({ enrollmentId: outboundDeliveries.enrollmentId })
            .from(outboundDeliveries)
            .where(
              and(
                eq(outboundDeliveries.organizationId, ctx.organizationId),
                eq(outboundDeliveries.id, input.deliveryId),
              ),
            )
            .limit(1);
          if (!meta) {
            throw new ActionError("NOT_FOUND", "Outbound delivery not found");
          }

          await ctx.tx
            .select({ id: outboundEnrollments.id })
            .from(outboundEnrollments)
            .where(
              and(
                eq(outboundEnrollments.organizationId, ctx.organizationId),
                eq(outboundEnrollments.id, meta.enrollmentId),
              ),
            )
            .for("update");

          const [delivery] = await ctx.tx
            .select()
            .from(outboundDeliveries)
            .where(
              and(
                eq(outboundDeliveries.organizationId, ctx.organizationId),
                eq(outboundDeliveries.id, input.deliveryId),
              ),
            )
            .for("update");
          if (!delivery) {
            throw new ActionError("NOT_FOUND", "Outbound delivery not found");
          }
          if (delivery.approvalId === input.approvalId) {
            return {
              deliveryId: delivery.id,
              approvalId: input.approvalId,
              linked: true,
            };
          }
          if (delivery.status !== "pending_approval" || delivery.approvalId !== null) {
            return {
              deliveryId: delivery.id,
              approvalId: input.approvalId,
              linked: false,
            };
          }

          const now = nowFn();
          await ctx.tx
            .update(outboundDeliveries)
            .set({
              approvalId: input.approvalId,
              updatedAt: now,
            })
            .where(
              and(
                eq(outboundDeliveries.organizationId, ctx.organizationId),
                eq(outboundDeliveries.id, delivery.id),
              ),
            );
          await ctx.tx
            .update(outboundEnrollments)
            .set({
              lastApprovalId: input.approvalId,
              updatedAt: now,
            })
            .where(
              and(
                eq(outboundEnrollments.organizationId, ctx.organizationId),
                eq(outboundEnrollments.id, delivery.enrollmentId),
              ),
            );
          return {
            deliveryId: delivery.id,
            approvalId: input.approvalId,
            linked: true,
          };
        },
      });

      actions.register("outbound", {
        name: "outbound.delivery.rejectApproval",
        description:
          "Internal service action marking a pending delivery blocked when its approval is rejected.",
        permission: "outbound:run",
        mutation: true,
        riskTier: "internal_write",
        agentInvocable: false,
        personalAiCallable: false,
        input: z.strictObject({
          approvalId: z.uuid(),
        }),
        output: z.strictObject({
          approvalId: z.uuid(),
          rejectedCount: z.number().int().nonnegative(),
        }),
        authorize: serviceOnly,
        handler: async (input, ctx) => {
          const rows = await ctx.tx
            .select()
            .from(outboundDeliveries)
            .where(
              and(
                eq(outboundDeliveries.organizationId, ctx.organizationId),
                eq(outboundDeliveries.approvalId, input.approvalId),
                eq(outboundDeliveries.status, "pending_approval"),
              ),
            )
            .for("update");
          if (rows.length === 0) {
            return { approvalId: input.approvalId, rejectedCount: 0 };
          }
          const now = nowFn();
          for (const row of rows) {
            await ctx.tx
              .update(outboundDeliveries)
              .set({
                status: "blocked",
                blockReason: "approval_rejected",
                version: row.version + 1,
                updatedAt: now,
              })
              .where(
                and(
                  eq(outboundDeliveries.organizationId, ctx.organizationId),
                  eq(outboundDeliveries.id, row.id),
                ),
              );
            await publishEvent(
              bus,
              ctx,
              "outbound.delivery.changed",
              row.id,
              {
                id: row.id,
                sequenceId: row.sequenceId,
                enrollmentId: row.enrollmentId,
                stepOrder: row.stepOrder,
                status: "blocked",
              },
              now,
            );
          }
          return { approvalId: input.approvalId, rejectedCount: rows.length };
        },
      });

      actions.register("outbound", {
        name: "outbound.delivery.list",
        description: "List outbound deliveries.",
        permission: "outbound:read",
        mutation: false,
        riskTier: "read",
        input: ListOutboundDeliveries,
        output: z.array(OutboundDelivery),
        authorize: liveMember,
        handler: async (input, ctx) => {
          let cursorFilter;
          if (input.after) {
            const [cursorRow] = await ctx.tx
              .select({
                createdAt: outboundDeliveries.createdAt,
                id: outboundDeliveries.id,
              })
              .from(outboundDeliveries)
              .where(
                and(
                  eq(outboundDeliveries.organizationId, ctx.organizationId),
                  eq(outboundDeliveries.id, input.after),
                ),
              )
              .limit(1);
            if (!cursorRow) {
              return [];
            }
            cursorFilter = or(
              lt(outboundDeliveries.createdAt, cursorRow.createdAt),
              and(
                eq(outboundDeliveries.createdAt, cursorRow.createdAt),
                lt(outboundDeliveries.id, cursorRow.id),
              ),
            );
          }

          const rows = await ctx.tx
            .select()
            .from(outboundDeliveries)
            .where(
              and(
                eq(outboundDeliveries.organizationId, ctx.organizationId),
                input.sequenceId
                  ? eq(outboundDeliveries.sequenceId, input.sequenceId)
                  : undefined,
                input.enrollmentId
                  ? eq(outboundDeliveries.enrollmentId, input.enrollmentId)
                  : undefined,
                input.batchId
                  ? eq(outboundDeliveries.batchId, input.batchId)
                  : undefined,
                input.ids && input.ids.length > 0
                  ? inArray(outboundDeliveries.id, input.ids)
                  : undefined,
                input.status
                  ? eq(outboundDeliveries.status, input.status)
                  : undefined,
                cursorFilter,
              ),
            )
            .orderBy(
              desc(outboundDeliveries.createdAt),
              desc(outboundDeliveries.id),
            )
            .limit(input.limit);
          return rows.map(toDeliveryView);
        },
      });

      async function recordDeliveryFeedbackInTx(
        ctx: ActionContext,
        input: {
          deliveryId: string;
          kind: "hard_bounce" | "complaint";
          sourceEventId?: string | null;
        },
      ): Promise<RecordDeliveryFeedbackResult> {
        const [meta] = await ctx.tx
          .select({
            id: outboundDeliveries.id,
            recipientNormalized: outboundDeliveries.recipientNormalized,
            emailSenderId: outboundDeliveries.emailSenderId,
            mailboxId: outboundDeliveries.mailboxId,
            enrollmentId: outboundDeliveries.enrollmentId,
          })
          .from(outboundDeliveries)
          .where(
            and(
              eq(outboundDeliveries.organizationId, ctx.organizationId),
              eq(outboundDeliveries.id, input.deliveryId),
            ),
          )
          .limit(1);
        if (!meta) {
          throw new ActionError("NOT_FOUND", "Outbound delivery not found");
        }

        const [senderMeta] = await ctx.tx
          .select({ senderKey: emailSenders.senderKey })
          .from(emailSenders)
          .where(
            and(
              eq(emailSenders.organizationId, ctx.organizationId),
              eq(emailSenders.id, meta.emailSenderId),
            ),
          )
          .limit(1);

        const [mailboxMeta] = await ctx.tx
          .select({ domainNormalized: outboundMailboxes.domainNormalized })
          .from(outboundMailboxes)
          .where(
            and(
              eq(outboundMailboxes.organizationId, ctx.organizationId),
              eq(outboundMailboxes.id, meta.mailboxId),
            ),
          )
          .limit(1);

        // Canonical Lock Order:
        // acquireEmailRecipientLock -> email_senders -> outbound_domain_health -> outbound_enrollments -> outbound_deliveries
        await acquireEmailRecipientLock(
          ctx.tx,
          ctx.organizationId,
          meta.recipientNormalized,
          {
            senderKey: senderMeta?.senderKey ?? `id:${meta.emailSenderId}`,
          },
        );

        await ctx.tx
          .select({ id: emailSenders.id })
          .from(emailSenders)
          .where(
            and(
              eq(emailSenders.organizationId, ctx.organizationId),
              eq(emailSenders.id, meta.emailSenderId),
            ),
          )
          .for("update");

        const domainNormalized = mailboxMeta?.domainNormalized ?? null;
        const [lockedHealth] = domainNormalized
          ? await ctx.tx
              .select()
              .from(outboundDomainHealth)
              .where(
                and(
                  eq(outboundDomainHealth.organizationId, ctx.organizationId),
                  eq(outboundDomainHealth.domainNormalized, domainNormalized),
                ),
              )
              .for("update")
          : [undefined];

        const [lockedEnrollment] = await ctx.tx
          .select()
          .from(outboundEnrollments)
          .where(
            and(
              eq(outboundEnrollments.organizationId, ctx.organizationId),
              eq(outboundEnrollments.id, meta.enrollmentId),
            ),
          )
          .for("update");

        const [delivery] = await ctx.tx
          .select()
          .from(outboundDeliveries)
          .where(
            and(
              eq(outboundDeliveries.organizationId, ctx.organizationId),
              eq(outboundDeliveries.id, meta.id),
            ),
          )
          .for("update");

        if (!delivery) {
          throw new ActionError("NOT_FOUND", "Outbound delivery not found");
        }

        if (delivery.feedbackKind !== null) {
          return RecordDeliveryFeedbackResult.parse({
            deliveryId: delivery.id,
            recorded: false,
            duplicate: true,
            circuitBreakerTripped: false,
          });
        }

        if (input.sourceEventId) {
          const [dupEvent] = await ctx.tx
            .select({ id: outboundDeliveries.id })
            .from(outboundDeliveries)
            .where(
              and(
                eq(outboundDeliveries.organizationId, ctx.organizationId),
                eq(outboundDeliveries.feedbackEventId, input.sourceEventId),
              ),
            )
            .limit(1);
          if (dupEvent) {
            return RecordDeliveryFeedbackResult.parse({
              deliveryId: delivery.id,
              recorded: false,
              duplicate: true,
              circuitBreakerTripped: false,
            });
          }
        }

        const now = nowFn();
        await ctx.tx
          .update(outboundDeliveries)
          .set({
            feedbackKind: input.kind,
            feedbackEventId: input.sourceEventId ?? null,
            feedbackRecordedAt: now,
            version: delivery.version + 1,
            updatedAt: now,
          })
          .where(
            and(
              eq(outboundDeliveries.organizationId, ctx.organizationId),
              eq(outboundDeliveries.id, delivery.id),
            ),
          );

        await suppressContactInTx(ctx.tx, bus, {
          organizationId: ctx.organizationId,
          matchKind: "address",
          target: delivery.recipientNormalized,
          scope: "marketing_all",
          reason: input.kind,
          sourceEventId: input.sourceEventId ?? null,
          createdAt: now,
          actor: ctx.actor,
        });

        const senderFeedback = await recordEmailDeliveryFeedback(ctx.tx, bus, {
          organizationId: ctx.organizationId,
          senderId: delivery.emailSenderId,
          kind: input.kind,
          now,
        });

        let domainTripped = false;
        const appConfig = await readOutboundAppConfig(
          ctx.tx,
          ctx.organizationId,
        );

        if (domainNormalized) {
          const health =
            lockedHealth ??
            (
              await ctx.tx
                .insert(outboundDomainHealth)
                .values({
                  organizationId: ctx.organizationId,
                  domainNormalized,
                  dailyCap: appConfig.defaultDomainDailyCap,
                  rampStage: 1,
                  sentCountTotal: 0,
                  bouncedCountTotal: 0,
                  complainedCountTotal: 0,
                  cbResetSentTotal: 0,
                  cbResetBouncedTotal: 0,
                  cbResetComplainedTotal: 0,
                  circuitBreakerPaused: false,
                  version: 1,
                  updatedAt: now,
                })
                .onConflictDoNothing()
                .returning()
            )[0];

          if (health) {
            const nextBounced =
              health.bouncedCountTotal +
              (input.kind === "hard_bounce" ? 1 : 0);
            const nextComplained =
              health.complainedCountTotal +
              (input.kind === "complaint" ? 1 : 0);

            const sevenDaysAgo = new Date(
              now.getTime() - 7 * 24 * 60 * 60 * 1000,
            );
            const rollingWindowStart =
              health.cbResetAt &&
              health.cbResetAt.getTime() > sevenDaysAgo.getTime()
                ? health.cbResetAt
                : sevenDaysAgo;

            const domainMailboxes = await ctx.tx
              .select({ id: outboundMailboxes.id })
              .from(outboundMailboxes)
              .where(
                and(
                  eq(outboundMailboxes.organizationId, ctx.organizationId),
                  eq(outboundMailboxes.domainNormalized, domainNormalized),
                ),
              );
            const domainMailboxIds = domainMailboxes.map((m) => m.id);

            let rolling7d = { sends: 0, bounces: 0, complaints: 0 };
            if (domainMailboxIds.length > 0) {
              const [windowRow] = await ctx.tx
                .select({
                  sends: sql<number>`count(*) filter (where ${outboundDeliveries.status} in ('accepted', 'uncertain'))::int`,
                  bounces: sql<number>`count(*) filter (where ${outboundDeliveries.status} in ('accepted', 'uncertain') and ${outboundDeliveries.feedbackKind} = 'hard_bounce')::int`,
                  complaints: sql<number>`count(*) filter (where ${outboundDeliveries.status} in ('accepted', 'uncertain') and ${outboundDeliveries.feedbackKind} = 'complaint')::int`,
                })
                .from(outboundDeliveries)
                .where(
                  and(
                    eq(outboundDeliveries.organizationId, ctx.organizationId),
                    inArray(outboundDeliveries.mailboxId, domainMailboxIds),
                    gte(outboundDeliveries.sentAt, rollingWindowStart),
                  ),
                );
              rolling7d = {
                sends: windowRow?.sends ?? 0,
                bounces: windowRow?.bounces ?? 0,
                complaints: windowRow?.complaints ?? 0,
              };
            }

            const sinceReset = {
              sends: Math.max(
                0,
                health.sentCountTotal - health.cbResetSentTotal,
              ),
              bounces: Math.max(0, nextBounced - health.cbResetBouncedTotal),
              complaints: Math.max(
                0,
                nextComplained - health.cbResetComplainedTotal,
              ),
            };

            const evalResult = evaluateCircuitBreaker({
              sinceReset,
              rolling7d,
              thresholds: {
                maxBounceRate: appConfig.dailyBounceLimitRate,
                maxComplaintRate: appConfig.dailyComplaintLimitRate,
              },
            });

            const shouldPauseDomain =
              evalResult.tripped && !health.circuitBreakerPaused;
            domainTripped = shouldPauseDomain;

            await ctx.tx
              .update(outboundDomainHealth)
              .set({
                bouncedCountTotal: nextBounced,
                complainedCountTotal: nextComplained,
                ...(evalResult.tripped
                  ? {
                      circuitBreakerPaused: true,
                      circuitBreakerReason: evalResult.reason,
                      pausedAt: health.pausedAt ?? now,
                    }
                  : {}),
                version: health.version + 1,
                updatedAt: now,
              })
              .where(
                and(
                  eq(outboundDomainHealth.organizationId, ctx.organizationId),
                  eq(outboundDomainHealth.domainNormalized, domainNormalized),
                ),
              );

            if (shouldPauseDomain) {
              await publishEvent(
                bus,
                ctx,
                "outbound.circuit_breaker.tripped",
                domainNormalized,
                {
                  scope: "domain",
                  target: domainNormalized,
                  bounceRate: evalResult.bounceRate,
                  complaintRate: evalResult.complaintRate,
                  reason: evalResult.reason ?? "circuit_breaker_tripped",
                },
                now,
              );
            }
          }
        }

        if (senderFeedback.tripped) {
          await publishEvent(
            bus,
            ctx,
            "outbound.circuit_breaker.tripped",
            delivery.mailboxId,
            {
              scope: "mailbox",
              target: delivery.mailboxId,
              bounceRate: senderFeedback.bounceRate,
              complaintRate: senderFeedback.complaintRate,
              reason: `${input.kind}_threshold_exceeded`,
            },
            now,
          );
        }

        const circuitBreakerTripped = domainTripped || senderFeedback.tripped;

        // Pause active sequences whose entire mailbox pool is now paused/unavailable.
        if (circuitBreakerTripped) {
          if (delivery.executionAuthorizationId) {
            await context.ports
              .get(ExecutionAuthorizationPort)
              ?.autoPauseGrantByBreakerInTx(ctx.tx, {
                organizationId: ctx.organizationId,
                executionAuthorizationId: delivery.executionAuthorizationId,
                reason: `outbound_${input.kind}_circuit_breaker`,
              });
          }
          const activeSequences = await ctx.tx
            .select()
            .from(outboundSequences)
            .where(
              and(
                eq(outboundSequences.organizationId, ctx.organizationId),
                eq(outboundSequences.status, "active"),
              ),
            );

          if (activeSequences.length > 0) {
            const poolBoxes = await ctx.tx
              .select({
                mailbox: outboundMailboxes,
                sender: emailSenders,
                domainHealth: outboundDomainHealth,
              })
              .from(outboundMailboxes)
              .innerJoin(
                emailSenders,
                and(
                  eq(emailSenders.organizationId, outboundMailboxes.organizationId),
                  eq(emailSenders.id, outboundMailboxes.emailSenderId),
                ),
              )
              .leftJoin(
                outboundDomainHealth,
                and(
                  eq(
                    outboundDomainHealth.organizationId,
                    outboundMailboxes.organizationId,
                  ),
                  eq(
                    outboundDomainHealth.domainNormalized,
                    outboundMailboxes.domainNormalized,
                  ),
                ),
              )
              .where(eq(outboundMailboxes.organizationId, ctx.organizationId));

            const availableIds = new Set(
              poolBoxes
                .filter(
                  (b) =>
                    b.mailbox.enabled &&
                    b.sender.status === "active" &&
                    !b.sender.circuitBreakerPaused &&
                    !b.domainHealth?.circuitBreakerPaused,
                )
                .map((b) => b.mailbox.id),
            );

            for (const seq of activeSequences) {
              const hasAvailable = seq.senderMailboxIds.some((id) =>
                availableIds.has(id),
              );
              if (!hasAvailable) {
                const nextSeqVersion = seq.version + 1;
                await ctx.tx
                  .update(outboundSequences)
                  .set({
                    status: "paused",
                    version: nextSeqVersion,
                    updatedAt: now,
                  })
                  .where(
                    and(
                      eq(outboundSequences.organizationId, ctx.organizationId),
                      eq(outboundSequences.id, seq.id),
                    ),
                  );
                await publishEvent(
                  bus,
                  ctx,
                  "outbound.sequence.changed",
                  seq.id,
                  { id: seq.id, status: "paused", version: nextSeqVersion },
                  now,
                );
              }
            }
          }
        }

        if (
          lockedEnrollment &&
          (lockedEnrollment.status === "pending_approval" ||
            lockedEnrollment.status === "active" ||
            lockedEnrollment.status === "paused")
        ) {
          const haltStatus =
            input.kind === "hard_bounce"
              ? "halted_bounced"
              : "halted_suppressed";
          const nextEnrollmentVersion = lockedEnrollment.version + 1;
          await ctx.tx
            .update(outboundEnrollments)
            .set({
              status: haltStatus,
              haltReason: input.kind,
              haltedAt: now,
              nextSendAt: null,
              leaseToken: null,
              leaseExpiresAt: null,
              version: nextEnrollmentVersion,
              updatedAt: now,
            })
            .where(
              and(
                eq(outboundEnrollments.organizationId, ctx.organizationId),
                eq(outboundEnrollments.id, lockedEnrollment.id),
              ),
            );
          await publishEvent(
            bus,
            ctx,
            "outbound.enrollment.halted",
            lockedEnrollment.id,
            {
              id: lockedEnrollment.id,
              sequenceId: lockedEnrollment.sequenceId,
              status: haltStatus,
              haltReason: input.kind,
              matchKind: "none",
            },
            now,
          );
        }

        return RecordDeliveryFeedbackResult.parse({
          deliveryId: delivery.id,
          recorded: true,
          duplicate: false,
          circuitBreakerTripped,
        });
      }

      actions.register("outbound", {
        name: "outbound.delivery.recordFeedback",
        description:
          "Idempotently record a hard bounce or complaint for an outbound delivery, update core suppression & sender feedback, and evaluate bounded-window domain circuit breakers.",
        permission: "outbound:manage",
        mutation: true,
        riskTier: "admin",
        agentInvocable: false,
        personalAiCallable: false,
        input: RecordDeliveryFeedbackInput,
        output: RecordDeliveryFeedbackResult,
        touches: (input) => [
          { module: "outbound", type: "delivery", id: input.deliveryId },
        ],
        authorize: liveOwnerOrService,
        handler: async (input, ctx) =>
          recordDeliveryFeedbackInTx(ctx, {
            deliveryId: input.deliveryId,
            kind: input.kind,
            sourceEventId: input.sourceEventId ?? null,
          }),
      });

      actions.register("outbound", {
        name: "outbound.webhook.ingest",
        description:
          "Service-only idempotent intake for verified outbound email bounce/complaint webhooks and DSNs.",
        permission: "outbound:run",
        mutation: true,
        riskTier: "internal_write",
        agentInvocable: false,
        personalAiCallable: false,
        input: IngestOutboundWebhookFeedbackInput,
        output: IngestOutboundWebhookFeedbackResult,
        authorize: serviceOnly,
        handler: async (input, ctx) => {
          const [dupByEvent] = await ctx.tx
            .select({ id: outboundDeliveries.id })
            .from(outboundDeliveries)
            .where(
              and(
                eq(outboundDeliveries.organizationId, ctx.organizationId),
                eq(outboundDeliveries.feedbackEventId, input.sourceEventId),
              ),
            )
            .limit(1);
          if (dupByEvent) {
            return IngestOutboundWebhookFeedbackResult.parse({
              matched: true,
              deliveryId: dupByEvent.id,
              recorded: false,
              duplicate: true,
              circuitBreakerTripped: false,
            });
          }

          // An event that arrived on a connection's own webhook speaks only
          // for mail that connection sent, from the inbox it names. Each
          // lookup is constrained to what the delivery recorded when it was
          // sent, never to how its mailbox is linked now, and an event that
          // does not name its inbox matches nothing.
          const unmatched = () =>
            IngestOutboundWebhookFeedbackResult.parse({
              matched: false,
              deliveryId: null,
              recorded: false,
              duplicate: false,
              circuitBreakerTripped: false,
            });
          if (
            (input.emailConnectionId === undefined) !==
            (input.providerInboxId === undefined)
          ) {
            return unmatched();
          }
          const origin =
            input.emailConnectionId !== undefined &&
            input.providerInboxId !== undefined
              ? and(
                  eq(
                    outboundDeliveries.emailConnectionId,
                    input.emailConnectionId,
                  ),
                  sql`lower(${outboundDeliveries.providerInboxId}) = ${input.providerInboxId.toLowerCase()}`,
                )
              : undefined;

          let matchedDeliveryId: string | null = null;
          if (input.dispatchId) {
            const [row] = await ctx.tx
              .select({ id: outboundDeliveries.id })
              .from(outboundDeliveries)
              .where(
                and(
                  eq(outboundDeliveries.organizationId, ctx.organizationId),
                  origin,
                  eq(outboundDeliveries.dispatchId, input.dispatchId),
                ),
              )
              .limit(1);
            if (row) matchedDeliveryId = row.id;
          }
          if (!matchedDeliveryId && input.providerMessageId) {
            const [row] = await ctx.tx
              .select({ id: outboundDeliveries.id })
              .from(outboundDeliveries)
              .where(
                and(
                  eq(outboundDeliveries.organizationId, ctx.organizationId),
                  origin,
                  eq(
                    outboundDeliveries.providerMessageId,
                    input.providerMessageId,
                  ),
                ),
              )
              .limit(1);
            if (row) matchedDeliveryId = row.id;
          }
          if (!matchedDeliveryId && input.internetMessageId) {
            const [row] = await ctx.tx
              .select({ id: outboundDeliveries.id })
              .from(outboundDeliveries)
              .where(
                and(
                  eq(outboundDeliveries.organizationId, ctx.organizationId),
                  origin,
                  eq(
                    outboundDeliveries.internetMessageId,
                    input.internetMessageId,
                  ),
                ),
              )
              .limit(1);
            if (row) matchedDeliveryId = row.id;
          }
          if (!matchedDeliveryId && input.messageIds && input.messageIds.length > 0) {
            const [row] = await ctx.tx
              .select({ id: outboundDeliveries.id })
              .from(outboundDeliveries)
              .where(
                and(
                  eq(outboundDeliveries.organizationId, ctx.organizationId),
                  origin,
                  or(
                    inArray(
                      outboundDeliveries.internetMessageId,
                      input.messageIds,
                    ),
                    inArray(
                      outboundDeliveries.providerMessageId,
                      input.messageIds,
                    ),
                  ),
                ),
              )
              .orderBy(
                desc(outboundDeliveries.sentAt),
                desc(outboundDeliveries.createdAt),
              )
              .limit(1);
            if (row) matchedDeliveryId = row.id;
          }

          if (!matchedDeliveryId) {
            return IngestOutboundWebhookFeedbackResult.parse({
              matched: false,
              deliveryId: null,
              recorded: false,
              duplicate: false,
              circuitBreakerTripped: false,
            });
          }

          const res = await recordDeliveryFeedbackInTx(ctx, {
            deliveryId: matchedDeliveryId,
            kind: input.kind,
            sourceEventId: input.sourceEventId,
          });
          return IngestOutboundWebhookFeedbackResult.parse({
            matched: true,
            deliveryId: res.deliveryId,
            recorded: res.recorded,
            duplicate: res.duplicate,
            circuitBreakerTripped: res.circuitBreakerTripped,
          });
        },
      });

      /* -------------------------------------------------------------------- */
      /* Domain Health & Circuit Breaker Reset                                */
      /* -------------------------------------------------------------------- */

      actions.register("outbound", {
        name: "outbound.domainHealth.list",
        description: "List outbound domain ramp and circuit-breaker health.",
        permission: "outbound:read",
        mutation: false,
        riskTier: "read",
        input: ListOutboundDomainHealth,
        output: z.array(OutboundDomainHealth),
        authorize: liveMember,
        handler: async (input, ctx) => {
          const rows = await ctx.tx
            .select()
            .from(outboundDomainHealth)
            .where(
              and(
                eq(outboundDomainHealth.organizationId, ctx.organizationId),
                input.pausedOnly
                  ? eq(outboundDomainHealth.circuitBreakerPaused, true)
                  : undefined,
              ),
            )
            .orderBy(asc(outboundDomainHealth.domainNormalized));
          return rows.map(toDomainHealthView);
        },
      });

      actions.register("outbound", {
        name: "outbound.domainHealth.resetCircuitBreaker",
        description:
          "Owners only: reset a tripped domain circuit breaker and baseline counters.",
        permission: "outbound:manage",
        mutation: true,
        riskTier: "admin",
        agentInvocable: false,
        personalAiCallable: false,
        input: ResetOutboundDomainCircuitBreaker,
        output: OutboundDomainHealth,
        authorize: liveOwnerOnly,
        handler: async (input, ctx) => {
          const domainNormalized = normalizeDomain(input.domainNormalized);
          if (!domainNormalized) {
            throw new ActionError("INVALID_INPUT", "Invalid domainNormalized");
          }
          const [row] = await ctx.tx
            .select()
            .from(outboundDomainHealth)
            .where(
              and(
                eq(outboundDomainHealth.organizationId, ctx.organizationId),
                eq(outboundDomainHealth.domainNormalized, domainNormalized),
              ),
            )
            .for("update");
          if (!row) {
            throw new ActionError("NOT_FOUND", "Outbound domain health not found");
          }
          if (row.version !== input.expectedVersion) {
            throw new ActionError(
              "CONFLICT",
              "Domain health changed; refresh before resetting",
            );
          }
          const now = nowFn();
          const [updated] = await ctx.tx
            .update(outboundDomainHealth)
            .set({
              circuitBreakerPaused: false,
              circuitBreakerReason: null,
              pausedAt: null,
              cbResetAt: now,
              cbResetSentTotal: row.sentCountTotal,
              cbResetBouncedTotal: row.bouncedCountTotal,
              cbResetComplainedTotal: row.complainedCountTotal,
              version: row.version + 1,
              updatedAt: now,
            })
            .where(
              and(
                eq(outboundDomainHealth.organizationId, ctx.organizationId),
                eq(outboundDomainHealth.domainNormalized, domainNormalized),
              ),
            )
            .returning();
          return toDomainHealthView(updated!);
        },
      });

      /* -------------------------------------------------------------------- */
      /* Reply Ingestion & Classification                                     */
      /* -------------------------------------------------------------------- */

      actions.register("outbound", {
        name: "outbound.reply.list",
        description: "List outbound reply ingestion events.",
        permission: "outbound:read",
        mutation: false,
        riskTier: "read",
        input: ListOutboundReplyEvents,
        output: z.array(OutboundReplyEvent),
        authorize: liveMember,
        handler: async (input, ctx) => {
          const rows = await ctx.tx
            .select()
            .from(outboundReplyEvents)
            .where(
              and(
                eq(outboundReplyEvents.organizationId, ctx.organizationId),
                input.enrollmentId
                  ? eq(outboundReplyEvents.enrollmentId, input.enrollmentId)
                  : undefined,
              ),
            )
            .orderBy(desc(outboundReplyEvents.processedAt))
            .limit(input.limit);
          return rows.map(toReplyEventView);
        },
      });

      actions.register("outbound", {
        name: "outbound.reply.ingest",
        description:
          "Service-only deterministic row-locked stop-on-reply ingestion from inbox.message.received.",
        permission: "outbound:run",
        mutation: true,
        riskTier: "internal_write",
        agentInvocable: false,
        personalAiCallable: false,
        input: ReplyIngestInput,
        output: ReplyIngestResult,
        authorize: serviceOnly,
        handler: async (input, ctx) => {
          const [existing] = await ctx.tx
            .select()
            .from(outboundReplyEvents)
            .where(
              and(
                eq(outboundReplyEvents.organizationId, ctx.organizationId),
                eq(outboundReplyEvents.inboxMessageId, input.messageId),
              ),
            )
            .limit(1);
          if (existing) {
            return ReplyIngestResult.parse({
              replyEventId: existing.id,
              duplicate: true,
              matchKind: existing.matchKind,
              haltedEnrollmentIds: existing.enrollmentId
                ? [existing.enrollmentId]
                : [],
              classification: existing.classification,
            });
          }

          const { fromAddress, fromDomain } = resolveInboundSender(input);
          const ownMailboxes = await ctx.tx
            .select({ fromAddress: outboundMailboxes.fromAddress })
            .from(outboundMailboxes)
            .where(eq(outboundMailboxes.organizationId, ctx.organizationId));
          const ownMailboxAddresses = ownMailboxes.map((m) => m.fromAddress);

          const headerMessageIds = [
            ...new Set(
              [input.inReplyTo, ...input.references].filter(
                (v): v is string => typeof v === "string" && v.length > 0,
              ),
            ),
          ];

          const candidateEnrollmentIdSet = new Set<string>();
          if (headerMessageIds.length > 0) {
            const headerDeliveries = await ctx.tx
              .select({ enrollmentId: outboundDeliveries.enrollmentId })
              .from(outboundDeliveries)
              .where(
                and(
                  eq(outboundDeliveries.organizationId, ctx.organizationId),
                  or(
                    inArray(
                      outboundDeliveries.internetMessageId,
                      headerMessageIds,
                    ),
                    inArray(
                      outboundDeliveries.providerMessageId,
                      headerMessageIds,
                    ),
                  ),
                ),
              );
            for (const row of headerDeliveries) {
              candidateEnrollmentIdSet.add(row.enrollmentId);
            }
            const headerEnrollments = await ctx.tx
              .select({ id: outboundEnrollments.id })
              .from(outboundEnrollments)
              .where(
                and(
                  eq(outboundEnrollments.organizationId, ctx.organizationId),
                  inArray(outboundEnrollments.status, [
                    "pending_approval",
                    "active",
                    "paused",
                  ]),
                  inArray(
                    outboundEnrollments.lastInternetMessageId,
                    headerMessageIds,
                  ),
                ),
              );
            for (const row of headerEnrollments) {
              candidateEnrollmentIdSet.add(row.id);
            }
          }

          if (input.providerThreadId) {
            const threadDeliveries = await ctx.tx
              .select({ enrollmentId: outboundDeliveries.enrollmentId })
              .from(outboundDeliveries)
              .where(
                and(
                  eq(outboundDeliveries.organizationId, ctx.organizationId),
                  eq(
                    outboundDeliveries.providerThreadId,
                    input.providerThreadId,
                  ),
                ),
              );
            for (const row of threadDeliveries) {
              candidateEnrollmentIdSet.add(row.enrollmentId);
            }
            const threadEnrollments = await ctx.tx
              .select({ id: outboundEnrollments.id })
              .from(outboundEnrollments)
              .where(
                and(
                  eq(outboundEnrollments.organizationId, ctx.organizationId),
                  inArray(outboundEnrollments.status, [
                    "pending_approval",
                    "active",
                    "paused",
                  ]),
                  eq(outboundEnrollments.lastThreadId, input.providerThreadId),
                ),
              );
            for (const row of threadEnrollments) {
              candidateEnrollmentIdSet.add(row.id);
            }
          }

          if (fromAddress) {
            const emailEnrollments = await ctx.tx
              .select({ id: outboundEnrollments.id })
              .from(outboundEnrollments)
              .where(
                and(
                  eq(outboundEnrollments.organizationId, ctx.organizationId),
                  inArray(outboundEnrollments.status, [
                    "pending_approval",
                    "active",
                    "paused",
                  ]),
                  eq(outboundEnrollments.recipientNormalized, fromAddress),
                ),
              );
            for (const row of emailEnrollments) {
              candidateEnrollmentIdSet.add(row.id);
            }
          }

          if (fromDomain) {
            const domainEnrollments = await ctx.tx
              .select({ id: outboundEnrollments.id })
              .from(outboundEnrollments)
              .where(
                and(
                  eq(outboundEnrollments.organizationId, ctx.organizationId),
                  inArray(outboundEnrollments.status, [
                    "pending_approval",
                    "active",
                    "paused",
                  ]),
                  eq(outboundEnrollments.recipientDomain, fromDomain),
                ),
              );
            for (const row of domainEnrollments) {
              candidateEnrollmentIdSet.add(row.id);
            }
          }

          const candidateIds = [...candidateEnrollmentIdSet];
          const activeEnrollments = candidateIds.length
            ? await ctx.tx
                .select({
                  enrollment: outboundEnrollments,
                  stopOnReply: outboundSequences.stopOnReply,
                  stopOnDomainReply: outboundSequences.stopOnDomainReply,
                })
                .from(outboundEnrollments)
                .innerJoin(
                  outboundSequences,
                  and(
                    eq(
                      outboundSequences.organizationId,
                      outboundEnrollments.organizationId,
                    ),
                    eq(outboundSequences.id, outboundEnrollments.sequenceId),
                  ),
                )
                .where(
                  and(
                    eq(outboundEnrollments.organizationId, ctx.organizationId),
                    inArray(outboundEnrollments.id, candidateIds),
                    inArray(outboundEnrollments.status, [
                      "pending_approval",
                      "active",
                      "paused",
                    ]),
                  ),
                )
            : [];

          const activeIds = activeEnrollments.map((e) => e.enrollment.id);
          const candidateDeliveries = activeIds.length
            ? await ctx.tx
                .select({
                  enrollmentId: outboundDeliveries.enrollmentId,
                  internetMessageId: outboundDeliveries.internetMessageId,
                  providerMessageId: outboundDeliveries.providerMessageId,
                  providerThreadId: outboundDeliveries.providerThreadId,
                })
                .from(outboundDeliveries)
                .where(
                  and(
                    eq(outboundDeliveries.organizationId, ctx.organizationId),
                    inArray(outboundDeliveries.enrollmentId, activeIds),
                  ),
                )
            : [];

          const deliveriesByEnrollment = new Map<
            string,
            { internetIds: string[]; threadIds: string[] }
          >();
          for (const d of candidateDeliveries) {
            const entry = deliveriesByEnrollment.get(d.enrollmentId) ?? {
              internetIds: [],
              threadIds: [],
            };
            if (d.internetMessageId) entry.internetIds.push(d.internetMessageId);
            if (d.providerMessageId) entry.internetIds.push(d.providerMessageId);
            if (d.providerThreadId) entry.threadIds.push(d.providerThreadId);
            deliveriesByEnrollment.set(d.enrollmentId, entry);
          }

          const candidates: ReplyMatchCandidate[] = activeEnrollments.map(
            (row) => {
              const delivMeta = deliveriesByEnrollment.get(row.enrollment.id);
              const internetIds = [
                ...(delivMeta?.internetIds ?? []),
                ...(row.enrollment.lastInternetMessageId
                  ? [row.enrollment.lastInternetMessageId]
                  : []),
              ];
              const threadIds = [
                ...(delivMeta?.threadIds ?? []),
                ...(row.enrollment.lastThreadId
                  ? [row.enrollment.lastThreadId]
                  : []),
              ];
              return {
                enrollmentId: row.enrollment.id,
                sequenceId: row.enrollment.sequenceId,
                recipientNormalized: row.enrollment.recipientNormalized,
                recipientDomain: row.enrollment.recipientDomain,
                stopOnReply: row.stopOnReply,
                stopOnDomainReply: row.stopOnDomainReply,
                knownInternetMessageIds: internetIds,
                knownProviderThreadIds: threadIds,
              };
            },
          );

          const matchResult = matchReplyEnrollments(
            {
              from: input.from,
              fromAddress,
              fromDomain,
              inReplyTo: input.inReplyTo,
              references: input.references,
              providerThreadId: input.providerThreadId,
              ownMailboxAddresses,
            },
            candidates,
          );

          const classification = classifyReplySnippet(
            input.subject,
            input.snippet,
          );

          if (matchResult.matchKind === "none") {
            return ReplyIngestResult.parse({
              replyEventId: null,
              duplicate: false,
              matchKind: "none",
              haltedEnrollmentIds: [],
              classification,
            });
          }

          const now = nowFn();
          const haltedEnrollmentIds: string[] = [];

          if (matchResult.matchedEnrollmentIds.length > 0) {
            const matchedSet = new Set(matchResult.matchedEnrollmentIds);
            const sortedAddresses = [
              ...new Set(
                activeEnrollments
                  .filter((e) => matchedSet.has(e.enrollment.id))
                  .map((e) => e.enrollment.recipientNormalized),
              ),
            ].sort();

            if (sortedAddresses.length > 0) {
              await acquireEmailBatchLocks(
                ctx.tx,
                ctx.organizationId,
                sortedAddresses,
              );
            }

            const lockedEnrollments = await ctx.tx
              .select()
              .from(outboundEnrollments)
              .where(
                and(
                  eq(outboundEnrollments.organizationId, ctx.organizationId),
                  inArray(outboundEnrollments.id, [
                    ...matchResult.matchedEnrollmentIds,
                  ]),
                ),
              )
              .orderBy(asc(outboundEnrollments.id))
              .for("update");

            const lockedDeliveries = await ctx.tx
              .select()
              .from(outboundDeliveries)
              .where(
                and(
                  eq(outboundDeliveries.organizationId, ctx.organizationId),
                  inArray(outboundDeliveries.enrollmentId, [
                    ...matchResult.matchedEnrollmentIds,
                  ]),
                  inArray(outboundDeliveries.status, [
                    "pending_approval",
                    "approved_queued",
                  ]),
                ),
              )
              .orderBy(asc(outboundDeliveries.id))
              .for("update");

            for (const enrollment of lockedEnrollments) {
              if (
                enrollment.status !== "pending_approval" &&
                enrollment.status !== "active" &&
                enrollment.status !== "paused"
              ) {
                continue;
              }
              const nextVersion = enrollment.version + 1;
              await ctx.tx
                .update(outboundEnrollments)
                .set({
                  status: "halted_reply",
                  haltReason: matchResult.matchKind,
                  haltedAt: now,
                  nextSendAt: null,
                  leaseToken: null,
                  leaseExpiresAt: null,
                  version: nextVersion,
                  updatedAt: now,
                })
                .where(
                  and(
                    eq(outboundEnrollments.organizationId, ctx.organizationId),
                    eq(outboundEnrollments.id, enrollment.id),
                  ),
                );
              haltedEnrollmentIds.push(enrollment.id);
              await publishEvent(
                bus,
                ctx,
                "outbound.enrollment.halted",
                enrollment.id,
                {
                  id: enrollment.id,
                  sequenceId: enrollment.sequenceId,
                  status: "halted_reply",
                  haltReason: matchResult.matchKind,
                  matchKind: matchResult.matchKind,
                },
                now,
              );
            }

            for (const delivery of lockedDeliveries) {
              await ctx.tx
                .update(outboundDeliveries)
                .set({
                  status: "blocked",
                  blockReason: "halted_reply",
                  version: delivery.version + 1,
                  updatedAt: now,
                })
                .where(
                  and(
                    eq(outboundDeliveries.organizationId, ctx.organizationId),
                    eq(outboundDeliveries.id, delivery.id),
                  ),
                );
              await publishEvent(
                bus,
                ctx,
                "outbound.delivery.changed",
                delivery.id,
                {
                  id: delivery.id,
                  sequenceId: delivery.sequenceId,
                  enrollmentId: delivery.enrollmentId,
                  stepOrder: delivery.stepOrder,
                  status: "blocked",
                },
                now,
              );
            }
          }

          const replyEventId = randomUUID();
          await ctx.tx
            .insert(outboundReplyEvents)
            .values({
              organizationId: ctx.organizationId,
              id: replyEventId,
              inboxMessageId: input.messageId,
              enrollmentId: haltedEnrollmentIds[0] ?? null,
              matchKind: matchResult.matchKind,
              fromAddress: matchResult.fromAddress,
              fromDomain: matchResult.fromDomain,
              classification,
              proposedApprovalId: null,
              processedAt: now,
            })
            .onConflictDoNothing({
              target: [
                outboundReplyEvents.organizationId,
                outboundReplyEvents.inboxMessageId,
              ],
            });

          return ReplyIngestResult.parse({
            replyEventId,
            duplicate: false,
            matchKind: matchResult.matchKind,
            haltedEnrollmentIds,
            classification,
          });
        },
      });

      actions.register("outbound", {
        name: "outbound.reply.applyClassification",
        description:
          "Apply an approved reply classification (and optional unsubscribe suppression) after human approval.",
        permission: "outbound:write",
        mutation: true,
        riskTier: "external_effect",
        agentInvocable: true,
        alwaysRequireAgentApproval: true,
        editableApprovalFields: [
          "classification",
          "summary",
          "suggestedFollowUp",
        ],
        input: ApplyReplyClassificationInput,
        output: ApplyReplyClassificationResult,
        touches: (input) => [
          { module: "outbound", type: "reply_event", id: input.replyEventId },
          ...(input.enrollmentId
            ? [
                {
                  module: "outbound",
                  type: "enrollment",
                  id: input.enrollmentId,
                },
              ]
            : []),
        ],
        authorize: async (_input, ctx) => {
          if (ctx.approvedBy) {
            const role = await workspaceRole(
              ctx.tx,
              ctx.organizationId,
              ctx.approvedBy,
            );
            if (role !== "owner" && role !== "editor") {
              throw new ActionError(
                "FORBIDDEN",
                "An owner or editor must approve reply classifications",
              );
            }
            return;
          }
          if (ctx.actor.kind === "user") {
            const role = await requireWorkspaceMember(ctx);
            if (role === "viewer") {
              throw new ActionError("FORBIDDEN", "An owner or editor is required");
            }
            return;
          }
          if (ctx.actor.kind === "service" || ctx.actor.kind === "agent") {
            return;
          }
          throw new ActionError("FORBIDDEN", "Unauthorized actor");
        },
        approvalSummary: async (input) => ({
          record: {
            module: "outbound",
            type: "reply_event",
            id: input.replyEventId,
          },
          fields: [
            { label: "Classification", value: input.classification },
            { label: "Summary", value: input.summary.slice(0, 500) },
          ],
          excerpt: input.suggestedFollowUp?.slice(0, 1500) ?? null,
          excerptCut: Boolean(
            input.suggestedFollowUp && input.suggestedFollowUp.length > 1500,
          ),
          warning: null,
        }),
        handler: async (input, ctx) => {
          if (!ctx.approvedBy && ctx.actor.kind !== "user") {
            throw new ActionError(
              "FORBIDDEN",
              "Reply classification actions require human approval",
            );
          }

          const [replyEvent] = await ctx.tx
            .select()
            .from(outboundReplyEvents)
            .where(
              and(
                eq(outboundReplyEvents.organizationId, ctx.organizationId),
                eq(outboundReplyEvents.id, input.replyEventId),
              ),
            )
            .for("update");
          if (!replyEvent) {
            throw new ActionError("NOT_FOUND", "Outbound reply event not found");
          }

          const now = nowFn();
          await ctx.tx
            .update(outboundReplyEvents)
            .set({
              classification: input.classification,
              proposedApprovalId:
                ctx.approvalContext?.approvalId ?? replyEvent.proposedApprovalId,
            })
            .where(
              and(
                eq(outboundReplyEvents.organizationId, ctx.organizationId),
                eq(outboundReplyEvents.id, replyEvent.id),
              ),
            );

          if (
            input.classification === "unsubscribe_request" &&
            replyEvent.fromAddress
          ) {
            await acquireEmailRecipientLock(
              ctx.tx,
              ctx.organizationId,
              replyEvent.fromAddress,
            );
            await suppressContactInTx(ctx.tx, bus, {
              organizationId: ctx.organizationId,
              matchKind: "address",
              target: replyEvent.fromAddress,
              scope: "marketing_all",
              reason: "unsubscribe",
              sourceEventId: `reply:${replyEvent.id}`,
              createdAt: now,
              actor: ctx.actor,
            });
          }

          return ApplyReplyClassificationResult.parse({
            replyEventId: replyEvent.id,
            classification: input.classification,
            recorded: true,
          });
        },
      });

      /* -------------------------------------------------------------------- */
      /* Event Subscribers                                                    */
      /* -------------------------------------------------------------------- */

      bus.subscribe("inbox.message.received", async (event) => {
        const parsed = RawInboxMessagePayload.safeParse(event.payload);
        if (!parsed.success) return;
        const p = parsed.data;

        const sanitizedFrom = p.from.slice(0, 1000);
        const sanitizedFromAddress =
          p.fromAddress && EmailAddress.safeParse(p.fromAddress.trim()).success
            ? p.fromAddress.trim()
            : null;
        const sanitizedFromDomain = p.fromDomain
          ? p.fromDomain.trim().toLowerCase().slice(0, 253) || null
          : null;
        const sanitizedTo = p.to.slice(0, 4000);
        const sanitizedSubject = p.subject
          .replace(/[\r\n]+/g, " ")
          .trim()
          .slice(0, 998);
        const sanitizedInReplyTo = sanitizeSingleLineMessageId(p.inReplyTo);
        const sanitizedReferences = p.references
          .map(sanitizeSingleLineMessageId)
          .filter((v): v is string => v !== null)
          .slice(0, 100);
        const sanitizedProviderThreadId = p.providerThreadId
          ? p.providerThreadId.replace(/[\r\n]+/g, " ").trim().slice(0, 998) ||
            null
          : null;
        const sanitizedSnippet =
          typeof p.snippet === "string" && p.snippet.length > 0
            ? p.snippet.slice(0, 4000)
            : undefined;

        if (
          isDsnHardBounceEnvelope({
            from: sanitizedFrom,
            fromAddress: sanitizedFromAddress,
            subject: sanitizedSubject,
          })
        ) {
          const candidateMessageIds = [
            ...new Set(
              [sanitizedInReplyTo, ...sanitizedReferences].filter(
                (v): v is string => typeof v === "string" && v.length > 0,
              ),
            ),
          ];
          if (candidateMessageIds.length > 0) {
            const bounceResult = IngestOutboundWebhookFeedbackResult.parse(
              await execute(
                "outbound.webhook.ingest",
                {
                  messageIds: candidateMessageIds.slice(0, 101),
                  kind: "hard_bounce",
                  sourceEventId: `dsn:${p.messageId}`,
                  // A bounce notice that arrived through a connection's
                  // webhook is evidence only about mail that connection
                  // sent from the inbox it arrived at.
                  ...(p.emailConnectionId && p.providerInboxId
                    ? {
                        emailConnectionId: p.emailConnectionId,
                        providerInboxId: p.providerInboxId,
                      }
                    : {}),
                },
                {
                  organizationId: event.organizationId,
                  actor: { kind: "service", id: OUTBOUND_WEBHOOK_SERVICE },
                  permissions: ["outbound:run"],
                },
                `outbound.dsn.bounce:${event.organizationId}:${p.messageId}`,
              ),
            );
            if (bounceResult.matched) {
              return;
            }
          }
        }

        const ingestResult = ReplyIngestResult.parse(
          await execute(
            "outbound.reply.ingest",
            {
              mailboxId: p.mailboxId,
              threadId: p.threadId,
              messageId: p.messageId,
              from: sanitizedFrom,
              fromAddress: sanitizedFromAddress,
              fromDomain: sanitizedFromDomain,
              to: sanitizedTo,
              subject: sanitizedSubject,
              inReplyTo: sanitizedInReplyTo,
              references: sanitizedReferences,
              providerThreadId: sanitizedProviderThreadId,
              ...(sanitizedSnippet ? { snippet: sanitizedSnippet } : {}),
            },
            {
              organizationId: event.organizationId,
              actor: { kind: "service", id: OUTBOUND_REPLY_INGEST_SERVICE },
              permissions: ["outbound:run"],
            },
            `outbound.reply.ingest:${event.organizationId}:${p.messageId}`,
          ),
        );

        if (
          !ingestResult.duplicate &&
          ingestResult.haltedEnrollmentIds.length > 0 &&
          ingestResult.replyEventId &&
          ingestResult.classification !== "unknown"
        ) {
          const outcome = await execute(
            "outbound.reply.applyClassification",
            {
              replyEventId: ingestResult.replyEventId,
              inboxMessageId: p.messageId,
              enrollmentId: ingestResult.haltedEnrollmentIds[0] ?? null,
              classification: ingestResult.classification,
              summary: `Inbound reply classified as ${ingestResult.classification}`,
            },
            {
              organizationId: event.organizationId,
              actor: { kind: "agent", id: OUTBOUND_REPLY_INGEST_SERVICE },
              permissions: ["outbound:write"],
              forceApproval: true,
              approvalReason: `Proposed classification for outbound reply (${ingestResult.classification})`,
            },
            `outbound.reply.classify:${event.organizationId}:${p.messageId}`,
          );
          PendingApprovalOutcome.safeParse(outcome);
        }
      });

      bus.subscribe("outbound.batch.prepared", async (event) => {
        const parsed = BatchPreparedPayload.safeParse(event.payload);
        if (!parsed.success) return;
        const p = parsed.data;

        // Read pending deliveries for this batch in bounded chunks via read action.
        const deliveries: OutboundDelivery[] = [];
        for (let i = 0; i < p.deliveryIds.length; i += 100) {
          const chunkIds = p.deliveryIds.slice(i, i + 100);
          const chunk = z.array(OutboundDelivery).parse(
            await execute(
              "outbound.delivery.list",
              {
                sequenceId: p.sequenceId,
                batchId: p.batchId,
                ids: chunkIds,
                status: "pending_approval",
                limit: 100,
              },
              {
                organizationId: event.organizationId,
                actor: { kind: "service", id: OUTBOUND_BATCH_SERVICE },
                permissions: ["outbound:read"],
              },
            ),
          );
          deliveries.push(...chunk);
        }
        const byId = new Map(deliveries.map((d) => [d.id, d]));

        for (const deliveryId of p.deliveryIds) {
          const delivery = byId.get(deliveryId);
          if (!delivery || delivery.status !== "pending_approval") continue;

          const approvalActor =
            p.requesterActor.kind === "service"
              ? ({ kind: "agent", id: p.requesterActor.id } as const)
              : p.requesterActor;
          const outcome = await execute(
            "outbound.step.send",
            {
              deliveryId: delivery.id,
              enrollmentId: delivery.enrollmentId,
              expectedVersion: delivery.version,
              subject: delivery.renderedSubject,
              body: delivery.renderedBody,
              fromAddress: delivery.fromAddress,
            },
            {
              organizationId: event.organizationId,
              actor: approvalActor,
              permissions: p.permissions,
              forceApproval: true,
              approvalBatch: { id: p.batchId, label: p.batchLabel },
            },
            `outbound.batch.step:${delivery.id}:v${delivery.version}`,
          );

          const pending = PendingApprovalOutcome.safeParse(outcome);
          if (pending.success) {
            await execute(
              "outbound.delivery.linkApproval",
              {
                deliveryId: delivery.id,
                approvalId: pending.data.approvalId,
              },
              {
                organizationId: event.organizationId,
                actor: { kind: "service", id: OUTBOUND_BATCH_SERVICE },
                permissions: ["outbound:run"],
              },
              `outbound.link.approval:${delivery.id}:${pending.data.approvalId}`,
            );
          }
        }
      });

      bus.subscribe("workspace.approval.resolved", async (event) => {
        const parsed = ApprovalResolvedPayload.safeParse(event.payload);
        if (!parsed.success) return;
        const isRejected =
          parsed.data.status === "rejected" ||
          parsed.data.resolution === "rejected" ||
          parsed.data.resolution === "vetoed" ||
          parsed.data.resolution === "expired";
        if (parsed.data.action !== "outbound.step.send" || !isRejected) {
          return;
        }
        await execute(
          "outbound.delivery.rejectApproval",
          { approvalId: parsed.data.approvalId },
          {
            organizationId: event.organizationId,
            actor: { kind: "service", id: OUTBOUND_BATCH_SERVICE },
            permissions: ["outbound:run"],
          },
          `outbound.reject.approval:${parsed.data.approvalId}`,
        );
      });
    },
  };
}

export const serverPlugin: ServerPlugin = createOutboundServerPlugin();
