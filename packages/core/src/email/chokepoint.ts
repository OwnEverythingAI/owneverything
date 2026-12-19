import { createHash, randomUUID } from "node:crypto";
import { and, eq, gte, inArray, lt, sql } from "drizzle-orm";
import {
  BulkEmailMessage,
  BulkRecipientOutcome,
  EmailBulkPort,
  EmailOutboundPort,
  EmailSendReceipt,
  ExecutionAuthorizationPort,
  OutboundEmail,
  type BulkEmailRecipient,
  type EmailOutbound,
  type EmailTransportKind,
  type MailLane,
  type OutboundEmailHeaders,
  type RecordReference,
  type RequesterKind,
  type SuppressionScope,
} from "@owneverything/contracts";
import type { Db, DbExecutor } from "../db/index.ts";
import type { EventBus } from "../events/bus.ts";
import { PostgresOutboxEventBus } from "../events/postgres-outbox.ts";
import type { PortRegistry } from "../plugins/ports.ts";
import { loadApprovalPolicyStrict } from "../workspace/approval-policy.ts";
import { workspaceApprovals } from "../workspace/approval-schema.ts";
import { verifyExecutionAuthorizationInTx } from "../workspace/approvals.ts";
import {
  emailDispatches,
  emailSenders,
} from "../workspace/email-dispatch-schema.ts";
import { isSendBarrierActive } from "./barrier.ts";
import { verifyRecipientMx, type DnsResolver } from "./dns-preflight.ts";
import {
  acquireEmailBatchLocks,
  acquireEmailRecipientLock,
  acquireEmailSenderLock,
  extractNormalizedEmailAddress,
  normalizeEmailOrDomain,
  normalizeSenderKey,
} from "./locks.ts";
import {
  BULK_PROVIDERS,
  domainsShareOrganizationalDomain,
  findDedicatedSecondaryDomainConflict,
  isApexOrRootDomain,
  isRootDomainAllowedForLane,
} from "./senders.ts";
import { findActiveSuppression } from "./suppressions.ts";

export const APPROVAL_POLICY_CONFIGURATION_KEY = "workspace.approval.policy";
export const DISPATCH_LEASE_MS = 120_000;

export function hasEmailOutboundPort(ports: PortRegistry): boolean {
  return Boolean(ports.get(EmailOutboundPort));
}

export function getEmailOutboundProvider(ports: PortRegistry): string | null {
  return ports.get(EmailOutboundPort)?.provider ?? null;
}

export function hasEmailBulkPort(ports: PortRegistry): boolean {
  return Boolean(ports.get(EmailBulkPort));
}

export function getEmailBulkProvider(ports: PortRegistry): string | null {
  return ports.get(EmailBulkPort)?.provider ?? null;
}

const TRACKING_PIXEL_PATTERN =
  /<img\b[^>]*(?:\b(?:width|height)\s*=\s*(?:"\s*[01](?:\s*px)?\s*"|'\s*[01](?:\s*px)?\s*'|[01](?:px)?(?=[\s/>]))|\b(?:width|height)\s*:\s*[01]\s*(?:px)?(?=\s*[;"']|$)|display\s*:\s*none|visibility\s*:\s*hidden)/i;

const CLICK_WRAPPER_PATTERN =
  /https?:\/\/[^\s"'<>]*(?:\/track\/click\b|\/click\?|[?&](?:redirect|url|target)=https?(?::|%3A))/i;

export function hasTrackingPixelOrClickWrapper(
  text: string,
  html?: string,
): boolean {
  for (const body of [text, html]) {
    if (!body) continue;
    if (TRACKING_PIXEL_PATTERN.test(body) || CLICK_WRAPPER_PATTERN.test(body)) {
      return true;
    }
  }
  return false;
}

export function hasValidRfc8058Headers(
  headers: OutboundEmailHeaders | undefined,
): boolean {
  if (!headers) return false;
  if (headers["List-Unsubscribe-Post"] !== "List-Unsubscribe=One-Click") {
    return false;
  }
  const unsub = headers["List-Unsubscribe"];
  if (!unsub) return false;
  return /<https:\/\/[^<>\s]+>/i.test(unsub);
}

function startOfUtcDay(now: Date): Date {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
  );
}

function sanitizedCode(error: unknown, fallback: string): string {
  if (error && typeof error === "object") {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && /^[a-zA-Z0-9_.-]{1,64}$/.test(code)) {
      return code;
    }
  }
  return fallback;
}

function suppressionScopesForLane(
  mailLane: MailLane,
  respectMarketingSuppression: boolean,
): SuppressionScope[] {
  if (mailLane === "outbound_1to1") {
    return ["marketing_all", "outbound"];
  }
  if (mailLane === "broadcast_bulk") {
    return ["marketing_all", "broadcast"];
  }
  if (respectMarketingSuppression) {
    return ["marketing_all", "outbound", "broadcast"];
  }
  return [];
}

export class PreClaimDispatchError extends Error {
  override readonly cause: unknown;
  constructor(cause: unknown, message = "Pre-claim dispatch check failed") {
    super(message);
    this.name = "PreClaimDispatchError";
    this.cause = cause;
  }
}

export type DispatchOutcome =
  | {
      status: "accepted";
      dispatchId: string;
      provider: string;
      providerMessageId: string;
      internetMessageId: string | null;
      providerThreadId: string | null;
      idempotentReplay?: boolean;
    }
  | {
      status: "rejected";
      dispatchId: string;
      code: string;
    }
  | {
      status: "uncertain";
      dispatchId: string;
      errorCode: string;
      idempotentReplay?: boolean;
    }
  | {
      status: "blocked";
      dispatchId: string;
      blockReason: string;
    };

export interface DispatchCommonOptions {
  db: Db;
  bus?: EventBus;
  ports: PortRegistry;
  organizationId: string;
  sourceModule: string;
  sourceRecordId?: string | null;
  senderId?: string | null;
  senderKey?: string | null;
  mailLaneHint?: MailLane;
  batchId?: string | null;
  approvalId?: string | null;
  approvalVersion?: number | null;
  approvalContentVersion?: number | null;
  approvalFingerprint?: string | null;
  executionAuthorizationId?: string | null;
  expectedAction?: string;
  expectedActions?: readonly string[];
  expectedContentFingerprint?: string;
  expectedTargetRecordRef?: RecordReference | null;
  requesterKind?: RequesterKind;
  requesterId?: string | null;
  approvedBy?: string | null;
  respectMarketingSuppression?: boolean;
  checkSuppressionScopes?: readonly SuppressionScope[];
  isColdOutbound?: boolean;
  beforeClaimCheck?: (
    tx: DbExecutor,
  ) => Promise<{ ok: true } | { ok: false; reason: string }>;
  signal?: AbortSignal;
  dnsResolver?: DnsResolver;
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
  leaseMs?: number;
}

type EmailClaimListener = (event: {
  organizationId: string;
  dispatchId: string;
  leaseExpiresAt: Date;
}) => void;

const emailClaimListeners = new Set<EmailClaimListener>();
const inFlightClaimsByOrg = new Map<string, Map<string, number>>();

export function subscribeEmailDispatchClaims(
  listener: EmailClaimListener,
): () => void {
  emailClaimListeners.add(listener);
  return () => {
    emailClaimListeners.delete(listener);
  };
}

export function earliestPendingInFlightClaim(
  organizationId: string,
): Date | null {
  const orgClaims = inFlightClaimsByOrg.get(organizationId);
  if (!orgClaims || orgClaims.size === 0) return null;
  let minMs = Number.POSITIVE_INFINITY;
  for (const ms of orgClaims.values()) {
    if (ms < minMs) minMs = ms;
  }
  return Number.isFinite(minMs) ? new Date(minMs) : null;
}

function notifyEmailDispatchClaimed(
  organizationId: string,
  dispatchId: string,
  leaseExpiresAt: Date,
): void {
  let orgClaims = inFlightClaimsByOrg.get(organizationId);
  if (!orgClaims) {
    orgClaims = new Map();
    inFlightClaimsByOrg.set(organizationId, orgClaims);
  }
  orgClaims.set(dispatchId, leaseExpiresAt.getTime());
  for (const listener of emailClaimListeners) {
    try {
      listener({ organizationId, dispatchId, leaseExpiresAt });
    } catch {
      // Best-effort wake signal.
    }
  }
}

function clearInFlightEmailClaim(
  organizationId: string,
  dispatchId: string,
): void {
  const orgClaims = inFlightClaimsByOrg.get(organizationId);
  if (!orgClaims) return;
  orgClaims.delete(dispatchId);
  if (orgClaims.size === 0) {
    inFlightClaimsByOrg.delete(organizationId);
  }
}

function canonicalPayloadValue(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalPayloadValue).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalPayloadValue(v)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function computeDispatchPayloadFingerprint(payload: {
  recipientNormalized: string;
  mailLane: MailLane;
  fromAddress: string;
  fromName?: string | null | undefined;
  subject: string;
  text?: string | undefined;
  html?: string | undefined;
  headers?: unknown;
  replyTo?: string | null | undefined;
  tags?: unknown;
  variables?: unknown;
}): string {
  return createHash("sha256")
    .update(
      canonicalPayloadValue({
        recipientNormalized: payload.recipientNormalized,
        mailLane: payload.mailLane,
        fromAddress: extractNormalizedEmailAddress(payload.fromAddress).address,
        ...(payload.fromName ? { fromName: payload.fromName } : {}),
        subject: payload.subject,
        text: payload.text ?? "",
        html: payload.html ?? null,
        headers: payload.headers ?? null,
        replyTo: payload.replyTo ?? null,
        tags: payload.tags ?? null,
        variables: payload.variables ?? null,
      }),
    )
    .digest("hex");
}

export interface DispatchOutboundEmailInput extends DispatchCommonOptions {
  credentials: Readonly<Record<string, string>>;
  message: OutboundEmail;
  /**
   * The address the message is sent from, when `message.from` is a provider's
   * own inbox ID and not an address. Sending policy, the sender match and the
   * dispatch ledger use it; the adapter still receives `message.from`. Without
   * it `message.from` is taken to be the address, as before.
   */
  senderAddress?: string;
  expectedProvider?: string;
  overrideAdapter?: EmailOutbound;
}

export interface DispatchTransportResult {
  status: "sent" | "rejected" | "blocked";
  providerMessageId?: string;
  internetMessageId?: string | null;
  providerThreadId?: string | null;
  code?: string;
}

export interface DispatchEmailWithTransportInput extends DispatchCommonOptions {
  transport: EmailTransportKind;
  provider: string;
  fromAddress: string;
  to: string;
  subject: string;
  text?: string;
  html?: string;
  idempotencyKey: string;
  sendTransport: () => Promise<DispatchTransportResult>;
}

async function resolveSenderInTx(
  tx: DbExecutor,
  organizationId: string,
  senderId?: string | null,
  senderKey?: string | null,
) {
  if (senderId) {
    const [byId] = await tx
      .select()
      .from(emailSenders)
      .where(
        and(
          eq(emailSenders.organizationId, organizationId),
          eq(emailSenders.id, senderId),
        ),
      )
      .limit(1);
    return byId ?? null;
  }
  if (senderKey) {
    const [byKey] = await tx
      .select()
      .from(emailSenders)
      .where(
        and(
          eq(emailSenders.organizationId, organizationId),
          eq(emailSenders.senderKey, senderKey),
        ),
      )
      .limit(1);
    return byKey ?? null;
  }
  return null;
}

async function countSenderDispatchesToday(
  tx: DbExecutor,
  organizationId: string,
  senderId: string,
  now: Date,
): Promise<number> {
  const dayStart = startOfUtcDay(now);
  const [counted] = await tx
    .select({ count: sql<number>`count(*)`.mapWith(Number) })
    .from(emailDispatches)
    .where(
      and(
        eq(emailDispatches.organizationId, organizationId),
        eq(emailDispatches.senderId, senderId),
        gte(emailDispatches.claimedAt, dayStart),
        inArray(emailDispatches.status, ["claimed", "accepted", "uncertain"]),
      ),
    );
  return counted?.count ?? 0;
}

async function checkApprovalGateInTx(
  tx: DbExecutor,
  options: {
    organizationId: string;
    ports?: PortRegistry;
    requesterKind?: RequesterKind;
    approvedBy?: string | null;
    approvalId?: string | null;
    approvalVersion?: number | null;
    approvalContentVersion?: number | null;
    approvalFingerprint?: string | null;
    executionAuthorizationId?: string | null;
    expectedAction?: string;
    expectedActions?: readonly string[];
    expectedContentFingerprint?: string;
    expectedTargetRecordRef?: RecordReference | null;
  },
): Promise<string | null> {
  if (options.executionAuthorizationId) {
    const hasActionBinding = Boolean(
      options.expectedAction ||
        (options.expectedActions && options.expectedActions.length > 0),
    );
    const hasScopeBinding = Boolean(
      options.expectedTargetRecordRef || options.expectedContentFingerprint,
    );
    if (!hasActionBinding || !hasScopeBinding) {
      return "authorization_invalid";
    }
    const verifier = options.ports?.get(ExecutionAuthorizationPort) ?? null;
    const verifyInput = {
      organizationId: options.organizationId,
      executionAuthorizationId: options.executionAuthorizationId,
      requireUnpausedGrant: true,
      requireBinding: true,
      ...(options.expectedAction ? { action: options.expectedAction } : {}),
      ...(options.expectedActions
        ? { expectedActions: options.expectedActions }
        : {}),
      ...(options.expectedContentFingerprint
        ? { expectedContentFingerprint: options.expectedContentFingerprint }
        : {}),
      ...(options.expectedTargetRecordRef !== undefined
        ? { expectedTargetRecordRef: options.expectedTargetRecordRef }
        : {}),
    };
    const verification = verifier
      ? await verifier.verifyInTx(tx, verifyInput)
      : await verifyExecutionAuthorizationInTx(tx, verifyInput);
    if (!verification.ok) {
      return verification.policyRevoked
        ? "authorization_revoked"
        : "authorization_invalid";
    }
  } else {
    const { content: policy } = await loadApprovalPolicyStrict(
      tx,
      options.organizationId,
    );
    if (
      options.requesterKind &&
      ["agent", "personal_ai", "automation"].includes(options.requesterKind) &&
      policy.humanConfirmationForAiSends &&
      !options.approvedBy
    ) {
      return "human_confirmation_required";
    }
  }

  if (options.approvalId) {
    const [approvalRow] = await tx
      .select()
      .from(workspaceApprovals)
      .where(
        and(
          eq(workspaceApprovals.organizationId, options.organizationId),
          eq(workspaceApprovals.id, options.approvalId),
        ),
      );
    if (!approvalRow || approvalRow.status !== "approved") {
      return "approval_not_approved";
    }
    if (
      options.approvalVersion !== undefined &&
      options.approvalVersion !== null &&
      approvalRow.version !== options.approvalVersion
    ) {
      return "approval_stale";
    }
    if (
      options.approvalContentVersion !== undefined &&
      options.approvalContentVersion !== null &&
      approvalRow.contentVersion !== options.approvalContentVersion
    ) {
      return "approval_stale";
    }
    const effectiveApprovalFingerprint =
      approvalRow.editFingerprint ?? approvalRow.fingerprint;
    if (
      options.approvalFingerprint !== undefined &&
      options.approvalFingerprint !== null &&
      effectiveApprovalFingerprint !== options.approvalFingerprint
    ) {
      return "approval_stale";
    }
  }
  return null;
}

const RAMP_STAGE_CAPS = [10, 20, 35, 50] as const;
const RAMP_ADVANCE_MIN_TOTAL = [0, 10, 30, 65] as const;

function utcDateKey(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function senderFromMatches(
  sender: typeof emailSenders.$inferSelect,
  rawFromAddress: string,
): boolean {
  const fromParsed = extractNormalizedEmailAddress(rawFromAddress);
  const senderFromParsed = extractNormalizedEmailAddress(sender.fromAddress);
  const senderDomain = sender.domain.trim().toLowerCase().replace(/\.+$/, "");
  if (!fromParsed.domain || fromParsed.domain !== senderDomain) {
    return false;
  }
  if (senderFromParsed.address.startsWith("*@")) {
    return true;
  }
  return fromParsed.address === senderFromParsed.address;
}

function validateSenderBinding(
  sender: typeof emailSenders.$inferSelect,
  params: {
    fromAddress: string;
    transport: EmailTransportKind;
    providerName: string | null;
  },
): string | null {
  if (!senderFromMatches(sender, params.fromAddress)) {
    return "sender_from_mismatch";
  }
  if (sender.transport !== params.transport) {
    return "sender_transport_mismatch";
  }
  const normalizedProvider = params.providerName?.trim().toLowerCase() ?? "";
  const expectedProvider = sender.providerKind.trim().toLowerCase();
  if (expectedProvider !== "custom" && normalizedProvider !== expectedProvider) {
    return "sender_provider_mismatch";
  }
  return null;
}

async function maybeAdvanceSenderRampInTx(
  tx: DbExecutor,
  organizationId: string,
  sender: typeof emailSenders.$inferSelect,
  now: Date,
): Promise<typeof emailSenders.$inferSelect> {
  if (
    sender.status !== "active" ||
    sender.circuitBreakerPaused ||
    sender.rampStage >= RAMP_STAGE_CAPS.length
  ) {
    return sender;
  }
  const currentCapForStage = RAMP_STAGE_CAPS[sender.rampStage - 1];
  const minTotalToAdvance = RAMP_ADVANCE_MIN_TOTAL[sender.rampStage];
  if (
    currentCapForStage === undefined ||
    minTotalToAdvance === undefined ||
    sender.dailyCap !== currentCapForStage ||
    sender.sentCountTotal < minTotalToAdvance
  ) {
    return sender;
  }
  if (utcDateKey(now) <= utcDateKey(sender.updatedAt)) {
    return sender;
  }
  const nextStage = sender.rampStage + 1;
  const nextCap = RAMP_STAGE_CAPS[nextStage - 1] ?? sender.dailyCap;
  const [updated] = await tx
    .update(emailSenders)
    .set({
      rampStage: nextStage,
      dailyCap: nextCap,
      updatedAt: now,
    })
    .where(
      and(
        eq(emailSenders.organizationId, organizationId),
        eq(emailSenders.id, sender.id),
      ),
    )
    .returning();
  return updated ?? sender;
}

function validateSingleLanePolicy(params: {
  sender: typeof emailSenders.$inferSelect | null;
  senderId?: string | null;
  sourceModule: string;
  transport: EmailTransportKind;
  fromAddress: string;
  providerName: string | null;
  mailLaneHint?: MailLane;
  hasHtml: boolean;
  text: string;
  html?: string;
  isColdOutbound?: boolean;
  env?: NodeJS.ProcessEnv;
}): { ok: true; mailLane: MailLane } | { ok: false; reason: string } {
  const { sender, senderId, sourceModule, transport, mailLaneHint } = params;
  const legacyAllowed =
    !sender &&
    !senderId &&
    (sourceModule === "support" || sourceModule === "inbox");
  const normalizedProvider = params.providerName?.trim().toLowerCase() ?? "";

  if (!sender) {
    if (!legacyAllowed) {
      return { ok: false, reason: "sender_not_configured" };
    }
    if (transport === "email.bulk") {
      return { ok: false, reason: "lane_policy_violation" };
    }
    if (mailLaneHint && mailLaneHint !== "transactional") {
      return { ok: false, reason: "lane_policy_violation" };
    }
    return { ok: true, mailLane: "transactional" };
  }

  const mailLane = sender.mailLane;
  if (mailLaneHint && mailLaneHint !== mailLane) {
    return { ok: false, reason: "lane_policy_violation" };
  }
  if (sender.status === "paused_circuit_breaker" || sender.circuitBreakerPaused) {
    return { ok: false, reason: "circuit_breaker" };
  }
  if (sender.status !== "active") {
    return { ok: false, reason: "sender_not_active" };
  }
  if (mailLane !== "transactional" && sender.dnsStatusJson?.ok !== true) {
    return { ok: false, reason: "dns_not_verified" };
  }
  if (mailLane === "broadcast_bulk") {
    return { ok: false, reason: "lane_policy_violation" };
  }
  if (transport === "email.bulk") {
    return { ok: false, reason: "lane_policy_violation" };
  }
  const bindingError = validateSenderBinding(sender, {
    fromAddress: params.fromAddress,
    transport,
    providerName: params.providerName,
  });
  if (bindingError) {
    return { ok: false, reason: bindingError };
  }

  if (mailLane === "outbound_1to1") {
    const effectiveIsRoot =
      sender.isRootDomain || isApexOrRootDomain(sender.domain, params.env);
    if (
      !isRootDomainAllowedForLane({
        mailLane,
        isRootDomain: effectiveIsRoot,
        dedicatedSecondaryDomain: sender.dedicatedSecondaryDomain,
      })
    ) {
      return { ok: false, reason: "root_domain_forbidden" };
    }
    if (
      BULK_PROVIDERS.has(sender.providerKind) ||
      BULK_PROVIDERS.has(normalizedProvider)
    ) {
      return { ok: false, reason: "lane_policy_violation" };
    }
    if (!["outbound", "inbox", "workspace"].includes(sourceModule)) {
      return { ok: false, reason: "lane_policy_violation" };
    }
    if (params.isColdOutbound !== false && params.hasHtml) {
      return { ok: false, reason: "cold_outbound_html_forbidden" };
    }
    if (hasTrackingPixelOrClickWrapper(params.text, params.html)) {
      return { ok: false, reason: "tracking_forbidden" };
    }
  } else if (mailLane === "transactional") {
    if (["outbound", "broadcasts"].includes(sourceModule)) {
      return { ok: false, reason: "lane_policy_violation" };
    }
  }

  return { ok: true, mailLane };
}

async function emitUncertainEvent(
  tx: DbExecutor,
  bus: EventBus,
  organizationId: string,
  dispatch: typeof emailDispatches.$inferSelect,
  now: Date,
): Promise<void> {
  await bus.publish(
    {
      id: randomUUID(),
      type: "workspace.email.dispatch.uncertain",
      aggregateId: dispatch.id,
      organizationId,
      actor: { kind: "service", id: "workspace.email.chokepoint" },
      occurredAt: now.toISOString(),
      payload: {
        dispatchId: dispatch.id,
        senderId: dispatch.senderId,
        sourceModule: dispatch.sourceModule,
        sourceRecordId: dispatch.sourceRecordId,
        errorCode: dispatch.errorCode,
      },
    },
    { tx },
  );
}

async function runSingleTwoTxDispatch(
  options: DispatchCommonOptions & {
    transport: EmailTransportKind;
    fromAddress: string;
    fromName?: string | null;
    to: string;
    subject: string;
    text: string;
    html?: string;
    headers?: OutboundEmailHeaders;
    replyTo?: string | null;
    tags?: readonly string[];
    idempotencyKey: string;
    providerName: string | null;
    adapterAvailable: boolean;
    executeExternalSend: () => Promise<
      | {
          status: "accepted";
          providerMessageId: string;
          internetMessageId: string | null;
          providerThreadId: string | null;
        }
      | { status: "rejected"; code: string }
      | { status: "blocked"; code: string }
      | { status: "uncertain"; code: string }
    >;
  },
): Promise<DispatchOutcome> {
  const nowFn = options.now ?? (() => new Date());
  const bus = options.bus ?? new PostgresOutboxEventBus(options.db);
  const { address: recipientNormalized, domain: recipientDomain } =
    normalizeEmailOrDomain(options.to);

  // Pre-Tx read + MX lookup strictly outside any DB transaction.
  let mxResult: { ok: boolean; detail: string | null } = {
    ok: true,
    detail: null,
  };
  try {
    const preSender = await resolveSenderInTx(
      options.db,
      options.organizationId,
      options.senderId,
      options.senderKey,
    );
    const preLane =
      preSender?.mailLane ?? options.mailLaneHint ?? "transactional";
    if (preLane === "outbound_1to1" || preLane === "broadcast_bulk") {
      mxResult = await verifyRecipientMx(recipientDomain, {
        ...(options.dnsResolver ? { resolver: options.dnsResolver } : {}),
        nowMs: nowFn().getTime(),
      });
    }
  } catch (error) {
    throw error instanceof PreClaimDispatchError
      ? error
      : new PreClaimDispatchError(error);
  }

  type Tx1Result =
    | { kind: "done"; outcome: DispatchOutcome }
    | {
        kind: "claimed";
        dispatchId: string;
        leaseToken: string;
        leaseExpiresAt: Date;
        senderId: string | null;
      };

  let tx1: Tx1Result;
  try {
    tx1 = await options.db.transaction(
      async (tx): Promise<Tx1Result> => {
      const now = nowFn();
      // 1. Resolve canonical senderKey first (plain SELECT, zero row locks)
      // so recipient + sender advisory locks are acquired in strict global order.
      const preLockSender = await resolveSenderInTx(
        tx,
        options.organizationId,
        options.senderId,
        options.senderKey,
      );
      const rawSenderKey =
        preLockSender?.senderKey ??
        options.senderKey ??
        (options.senderId ? `id:${options.senderId}` : undefined);
      const canonicalSenderKey = rawSenderKey
        ? normalizeSenderKey(rawSenderKey)
        : undefined;

      await acquireEmailRecipientLock(
        tx,
        options.organizationId,
        recipientNormalized,
        canonicalSenderKey ? { senderKey: canonicalSenderKey } : undefined,
      );

      // Re-read sender while holding the canonical sender advisory lock.
      const lockedSender = await resolveSenderInTx(
        tx,
        options.organizationId,
        options.senderId,
        options.senderKey,
      );
      const sender = lockedSender
        ? await maybeAdvanceSenderRampInTx(
            tx,
            options.organizationId,
            lockedSender,
            now,
          )
        : null;
      const effectiveLane =
        sender?.mailLane ?? options.mailLaneHint ?? "transactional";
      const payloadFingerprint = computeDispatchPayloadFingerprint({
        recipientNormalized,
        mailLane: effectiveLane,
        fromAddress: options.fromAddress,
        ...(options.fromName ? { fromName: options.fromName } : {}),
        subject: options.subject,
        text: options.text,
        ...(options.html !== undefined ? { html: options.html } : {}),
        ...(options.headers !== undefined ? { headers: options.headers } : {}),
        ...(options.replyTo !== undefined ? { replyTo: options.replyTo } : {}),
        ...(options.tags !== undefined ? { tags: options.tags } : {}),
      });

      // 2. Idempotency check on active/settled keys (with payload fingerprint).
      const [existing] = await tx
        .select()
        .from(emailDispatches)
        .where(
          and(
            eq(emailDispatches.organizationId, options.organizationId),
            eq(emailDispatches.idempotencyKey, options.idempotencyKey),
            inArray(emailDispatches.status, ["claimed", "accepted", "uncertain"]),
          ),
        )
        .limit(1);

      if (existing) {
        const storedFingerprint = existing.metadataJson?.payloadFingerprint;
        const samePayload = storedFingerprint
          ? storedFingerprint === payloadFingerprint
          : existing.recipientNormalized === recipientNormalized &&
            existing.mailLane === effectiveLane &&
            extractNormalizedEmailAddress(existing.fromAddress).address ===
              extractNormalizedEmailAddress(options.fromAddress).address &&
            existing.subject === options.subject;
        if (!samePayload) {
          return {
            kind: "done",
            outcome: {
              status: "rejected",
              dispatchId: existing.id,
              code: "idempotency_key_conflict",
            },
          };
        }
        if (existing.status === "accepted") {
          return {
            kind: "done",
            outcome: {
              status: "accepted",
              dispatchId: existing.id,
              provider: existing.provider ?? options.providerName ?? "unknown",
              providerMessageId: existing.providerMessageId ?? "",
              internetMessageId: existing.internetMessageId,
              providerThreadId: existing.providerThreadId,
              idempotentReplay: true,
            },
          };
        }
        return {
          kind: "done",
          outcome: {
            status: "uncertain",
            dispatchId: existing.id,
            errorCode:
              existing.status === "claimed"
                ? "already_claimed"
                : (existing.errorCode ?? "uncertain"),
            idempotentReplay: true,
          },
        };
      }

      const recordBlocked = async (
        blockReason: string,
        resolvedLane: MailLane = effectiveLane,
      ): Promise<Tx1Result> => {
        const dispatchId = randomUUID();
        await tx.insert(emailDispatches).values({
          organizationId: options.organizationId,
          id: dispatchId,
          idempotencyKey: options.idempotencyKey,
          batchId: options.batchId ?? null,
          senderId: sender?.id ?? null,
          sourceModule: options.sourceModule,
          sourceRecordId: options.sourceRecordId ?? null,
          mailLane: resolvedLane,
          transport: options.transport,
          fromAddress: options.fromAddress,
          recipientNormalized,
          recipientDomain,
          subject: options.subject,
          approvalId: options.approvalId ?? null,
          approvalVersion: options.approvalVersion ?? null,
          approvalContentVersion: options.approvalContentVersion ?? null,
          approvalFingerprint: options.approvalFingerprint ?? null,
          status: "blocked",
          blockReason,
          provider: options.providerName,
          claimedAt: now,
          completedAt: now,
        });
        return {
          kind: "done",
          outcome: { status: "blocked", dispatchId, blockReason },
        };
      };

      // 3. External Send Barrier.
      if (await isSendBarrierActive(tx, options.organizationId, options.env)) {
        return recordBlocked("send_barrier");
      }

      // 4. Sender & 3-Lane Policy.
      const laneCheck = validateSingleLanePolicy({
        sender,
        ...(options.senderId !== undefined ? { senderId: options.senderId } : {}),
        sourceModule: options.sourceModule,
        transport: options.transport,
        fromAddress: options.fromAddress,
        providerName: options.providerName,
        ...(options.mailLaneHint ? { mailLaneHint: options.mailLaneHint } : {}),
        hasHtml: options.html !== undefined,
        text: options.text,
        ...(options.html !== undefined ? { html: options.html } : {}),
        ...(options.isColdOutbound !== undefined
          ? { isColdOutbound: options.isColdOutbound }
          : {}),
        ...(options.env !== undefined ? { env: options.env } : {}),
      });
      if (!laneCheck.ok) {
        return recordBlocked(laneCheck.reason);
      }

      if (
        sender &&
        laneCheck.mailLane === "outbound_1to1" &&
        (sender.isRootDomain || isApexOrRootDomain(sender.domain, options.env)) &&
        sender.dedicatedSecondaryDomain
      ) {
        const domainConflict = await findDedicatedSecondaryDomainConflict(
          tx,
          options.organizationId,
          sender.domain,
          options.env,
        );
        if (domainConflict) {
          return recordBlocked("root_domain_forbidden", laneCheck.mailLane);
        }
      } else if (!sender && laneCheck.mailLane === "transactional") {
        // Legacy Support/Inbox transactional sends without a registered email_senders
        // row must not share an organizational domain with a dedicated secondary outreach root.
        const legacyDomain = extractNormalizedEmailAddress(
          options.fromAddress,
        ).domain;
        if (legacyDomain) {
          const secondaryOutbound = await tx
            .select({ domain: emailSenders.domain })
            .from(emailSenders)
            .where(
              and(
                eq(emailSenders.organizationId, options.organizationId),
                eq(emailSenders.mailLane, "outbound_1to1"),
                eq(emailSenders.isRootDomain, true),
                eq(emailSenders.dedicatedSecondaryDomain, true),
              ),
            );
          for (const out of secondaryOutbound) {
            if (domainsShareOrganizationalDomain(legacyDomain, out.domain)) {
              return recordBlocked("root_domain_forbidden", laneCheck.mailLane);
            }
          }
        }
      }

      // 5. Recipient MX check (computed pre-tx).
      if (laneCheck.mailLane === "outbound_1to1" && !mxResult.ok) {
        return recordBlocked("recipient_mx_missing", laneCheck.mailLane);
      }

      // 6. Daily Quota (legacy fallback exempt).
      if (sender) {
        const sentToday = await countSenderDispatchesToday(
          tx,
          options.organizationId,
          sender.id,
          now,
        );
        if (sentToday >= sender.dailyCap) {
          return recordBlocked("quota_exceeded", laneCheck.mailLane);
        }
      }

      // 7. Human Confirmation & Approval Integrity.
      const approvalBlock = await checkApprovalGateInTx(tx, {
        organizationId: options.organizationId,
        ports: options.ports,
        ...(options.requesterKind ? { requesterKind: options.requesterKind } : {}),
        ...(options.approvedBy !== undefined
          ? { approvedBy: options.approvedBy }
          : {}),
        ...(options.approvalId !== undefined
          ? { approvalId: options.approvalId }
          : {}),
        ...(options.approvalVersion !== undefined
          ? { approvalVersion: options.approvalVersion }
          : {}),
        ...(options.approvalContentVersion !== undefined
          ? { approvalContentVersion: options.approvalContentVersion }
          : {}),
        ...(options.approvalFingerprint !== undefined
          ? { approvalFingerprint: options.approvalFingerprint }
          : {}),
        ...(options.executionAuthorizationId !== undefined
          ? { executionAuthorizationId: options.executionAuthorizationId }
          : {}),
        ...(options.expectedAction ? { expectedAction: options.expectedAction } : {}),
        ...(options.expectedActions
          ? { expectedActions: options.expectedActions }
          : {}),
        ...(options.expectedContentFingerprint
          ? { expectedContentFingerprint: options.expectedContentFingerprint }
          : {}),
        ...(options.expectedTargetRecordRef !== undefined
          ? { expectedTargetRecordRef: options.expectedTargetRecordRef }
          : {}),
      });
      if (approvalBlock) {
        return recordBlocked(approvalBlock, laneCheck.mailLane);
      }

      // 8. Suppression check.
      const extraScopes = options.checkSuppressionScopes ?? [];
      const suppressionPolicy =
        laneCheck.mailLane === "outbound_1to1"
          ? [
              ...new Set<SuppressionScope>([
                "marketing_all",
                "outbound",
                ...extraScopes,
              ]),
            ]
          : laneCheck.mailLane === "broadcast_bulk"
            ? [
                ...new Set<SuppressionScope>([
                  "marketing_all",
                  "broadcast",
                  ...extraScopes,
                ]),
              ]
            : options.respectMarketingSuppression === true ||
                extraScopes.length > 0
              ? {
                  scopes: [
                    ...new Set<SuppressionScope>([
                      ...(options.respectMarketingSuppression === true
                        ? (["marketing_all", "outbound", "broadcast"] as const)
                        : []),
                      ...extraScopes,
                    ]),
                  ],
                  reasons: ["hard_bounce", "complaint"] as const,
                  matchMode: "any" as const,
                }
              : {
                  reasons: ["hard_bounce", "complaint"] as const,
                  matchMode: "all" as const,
                };
      const suppressed = await findActiveSuppression(
        tx,
        options.organizationId,
        recipientNormalized,
        suppressionPolicy,
      );
      if (suppressed) {
        return recordBlocked("suppressed", laneCheck.mailLane);
      }

      // 9. Adapter availability check.
      if (!options.adapterAvailable) {
        return recordBlocked("adapter_unavailable", laneCheck.mailLane);
      }

      // 10. Enrollment / caller cancellation check (runs AFTER recipient lock!).
      if (options.beforeClaimCheck) {
        const check = await options.beforeClaimCheck(tx);
        if (!check.ok) {
          return recordBlocked(check.reason, laneCheck.mailLane);
        }
      }

      // 11. Persist claimed row.
      const dispatchId = randomUUID();
      const leaseToken = randomUUID();
      const leaseMs = options.leaseMs ?? DISPATCH_LEASE_MS;
      const leaseExpiresAt = new Date(now.getTime() + leaseMs);
      await tx.insert(emailDispatches).values({
        organizationId: options.organizationId,
        id: dispatchId,
        idempotencyKey: options.idempotencyKey,
        batchId: options.batchId ?? null,
        senderId: sender?.id ?? null,
        sourceModule: options.sourceModule,
        sourceRecordId: options.sourceRecordId ?? null,
        mailLane: laneCheck.mailLane,
        transport: options.transport,
        fromAddress: options.fromAddress,
        recipientNormalized,
        recipientDomain,
        subject: options.subject,
        approvalId: options.approvalId ?? null,
        approvalVersion: options.approvalVersion ?? null,
        approvalContentVersion: options.approvalContentVersion ?? null,
        approvalFingerprint: options.approvalFingerprint ?? null,
        metadataJson: { payloadFingerprint },
        status: "claimed",
        provider: options.providerName,
        leaseToken,
        leaseExpiresAt,
        claimedAt: now,
      });

      return {
        kind: "claimed",
        dispatchId,
        leaseToken,
        leaseExpiresAt,
        senderId: sender?.id ?? null,
      };
    },
      { accessMode: "read write" },
    );
  } catch (error) {
    throw error instanceof PreClaimDispatchError
      ? error
      : new PreClaimDispatchError(error);
  }

  if (tx1.kind === "done") {
    return tx1.outcome;
  }

  notifyEmailDispatchClaimed(
    options.organizationId,
    tx1.dispatchId,
    tx1.leaseExpiresAt,
  );

  // Strictly outside any DB transaction: perform provider HTTP I/O.
  const externalResult = await options.executeExternalSend();

  // Tx 2: settle claimed row.
  const outcome = await options.db.transaction(
    async (tx): Promise<DispatchOutcome> => {
      const now = nowFn();
      const [claimedRow] = await tx
        .select()
        .from(emailDispatches)
        .where(
          and(
            eq(emailDispatches.organizationId, options.organizationId),
            eq(emailDispatches.id, tx1.dispatchId),
            eq(emailDispatches.leaseToken, tx1.leaseToken),
            eq(emailDispatches.status, "claimed"),
          ),
        )
        .for("update");

      if (!claimedRow) {
        if (externalResult.status === "accepted") {
          const [existingRow] = await tx
            .select()
            .from(emailDispatches)
            .where(
              and(
                eq(emailDispatches.organizationId, options.organizationId),
                eq(emailDispatches.id, tx1.dispatchId),
              ),
            )
            .for("update");
          if (
            existingRow &&
            (existingRow.status === "claimed" ||
              existingRow.status === "uncertain")
          ) {
            await tx
              .update(emailDispatches)
              .set({
                status: "accepted",
                providerMessageId: externalResult.providerMessageId,
                internetMessageId: externalResult.internetMessageId,
                providerThreadId: externalResult.providerThreadId,
                acceptedAt: now,
                completedAt: existingRow.completedAt ?? now,
                leaseToken: null,
                leaseExpiresAt: null,
              })
              .where(
                and(
                  eq(emailDispatches.organizationId, options.organizationId),
                  eq(emailDispatches.id, existingRow.id),
                ),
              );
            if (existingRow.senderId) {
              await tx
                .update(emailSenders)
                .set({
                  sentCountTotal: sql`${emailSenders.sentCountTotal} + 1`,
                  updatedAt: now,
                })
                .where(
                  and(
                    eq(emailSenders.organizationId, options.organizationId),
                    eq(emailSenders.id, existingRow.senderId),
                  ),
                );
            }
            return {
              status: "accepted",
              dispatchId: existingRow.id,
              provider:
                existingRow.provider ?? options.providerName ?? "unknown",
              providerMessageId: externalResult.providerMessageId,
              internetMessageId: externalResult.internetMessageId,
              providerThreadId: externalResult.providerThreadId,
            };
          }
        }
        return {
          status: "uncertain",
          dispatchId: tx1.dispatchId,
          errorCode: "lease_lost",
        };
      }

      if (externalResult.status === "accepted") {
        await tx
          .update(emailDispatches)
          .set({
            status: "accepted",
            providerMessageId: externalResult.providerMessageId,
            internetMessageId: externalResult.internetMessageId,
            providerThreadId: externalResult.providerThreadId,
            leaseToken: null,
            leaseExpiresAt: null,
            acceptedAt: now,
            completedAt: now,
          })
          .where(
            and(
              eq(emailDispatches.organizationId, options.organizationId),
              eq(emailDispatches.id, claimedRow.id),
            ),
          );
        if (claimedRow.senderId) {
          await tx
            .update(emailSenders)
            .set({
              sentCountTotal: sql`${emailSenders.sentCountTotal} + 1`,
              updatedAt: now,
            })
            .where(
              and(
                eq(emailSenders.organizationId, options.organizationId),
                eq(emailSenders.id, claimedRow.senderId),
              ),
            );
        }
        return {
          status: "accepted",
          dispatchId: claimedRow.id,
          provider: claimedRow.provider ?? options.providerName ?? "unknown",
          providerMessageId: externalResult.providerMessageId,
          internetMessageId: externalResult.internetMessageId,
          providerThreadId: externalResult.providerThreadId,
        };
      }

      if (externalResult.status === "rejected") {
        await tx
          .update(emailDispatches)
          .set({
            status: "rejected",
            errorCode: externalResult.code,
            leaseToken: null,
            leaseExpiresAt: null,
            completedAt: now,
          })
          .where(
            and(
              eq(emailDispatches.organizationId, options.organizationId),
              eq(emailDispatches.id, claimedRow.id),
            ),
          );
        return {
          status: "rejected",
          dispatchId: claimedRow.id,
          code: externalResult.code,
        };
      }

      if (externalResult.status === "blocked") {
        await tx
          .update(emailDispatches)
          .set({
            status: "blocked",
            blockReason: externalResult.code,
            leaseToken: null,
            leaseExpiresAt: null,
            completedAt: now,
          })
          .where(
            and(
              eq(emailDispatches.organizationId, options.organizationId),
              eq(emailDispatches.id, claimedRow.id),
            ),
          );
        return {
          status: "blocked",
          dispatchId: claimedRow.id,
          blockReason: externalResult.code,
        };
      }

      const [uncertainRow] = await tx
        .update(emailDispatches)
        .set({
          status: "uncertain",
          errorCode: externalResult.code,
          leaseToken: null,
          leaseExpiresAt: null,
          completedAt: now,
        })
        .where(
          and(
            eq(emailDispatches.organizationId, options.organizationId),
            eq(emailDispatches.id, claimedRow.id),
          ),
        )
        .returning();

      await emitUncertainEvent(
        tx,
        bus,
        options.organizationId,
        uncertainRow!,
        now,
      );

      return {
        status: "uncertain",
        dispatchId: claimedRow.id,
        errorCode: externalResult.code,
      };
    },
    { accessMode: "read write" },
  );
  clearInFlightEmailClaim(options.organizationId, tx1.dispatchId);
  return outcome;
}

export async function dispatchOutboundEmail(
  input: DispatchOutboundEmailInput,
): Promise<DispatchOutcome> {
  const parsed = OutboundEmail.safeParse(input.message);
  if (!parsed.success) {
    return {
      status: "rejected",
      dispatchId: randomUUID(),
      code: "invalid_request",
    };
  }
  const message = parsed.data;
  const adapter = input.overrideAdapter ?? input.ports.get(EmailOutboundPort);
  const adapterAvailable = Boolean(
    adapter &&
      (!input.expectedProvider || adapter.provider === input.expectedProvider),
  );

  return runSingleTwoTxDispatch({
    ...input,
    transport: "email.outbound",
    fromAddress: input.senderAddress ?? message.from,
    ...(message.fromName ? { fromName: message.fromName } : {}),
    to: message.to,
    subject: message.subject,
    text: message.text,
    ...(message.html !== undefined ? { html: message.html } : {}),
    ...(message.headers !== undefined ? { headers: message.headers } : {}),
    ...(message.replyTo !== undefined ? { replyTo: message.replyTo } : {}),
    idempotencyKey: message.idempotencyKey,
    providerName: adapter?.provider ?? null,
    adapterAvailable,
    executeExternalSend: async () => {
      if (!adapter || !adapterAvailable) {
        return { status: "blocked", code: "adapter_unavailable" };
      }
      try {
        const sent = await adapter.send({
          credentials: input.credentials,
          message,
          ...(input.signal ? { signal: input.signal } : {}),
        });
        if (sent.status === "sent") {
          const receipt = EmailSendReceipt.safeParse(sent);
          if (!receipt.success) {
            return { status: "uncertain", code: "invalid_response" };
          }
          return {
            status: "accepted",
            providerMessageId: receipt.data.providerMessageId,
            internetMessageId: receipt.data.internetMessageId,
            providerThreadId: receipt.data.providerThreadId,
          };
        }
        if (sent.status === "rejected") {
          return { status: "rejected", code: sent.code };
        }
        return { status: "uncertain", code: "invalid_response" };
      } catch (error) {
        return {
          status: "uncertain",
          code: sanitizedCode(error, "request_failed"),
        };
      }
    },
  });
}

export async function dispatchEmailWithTransport(
  input: DispatchEmailWithTransportInput,
): Promise<DispatchOutcome> {
  return runSingleTwoTxDispatch({
    ...input,
    text: input.text ?? "",
    ...(input.html !== undefined ? { html: input.html } : {}),
    providerName: input.provider,
    adapterAvailable: true,
    executeExternalSend: async () => {
      try {
        const result = await input.sendTransport();
        if (result.status === "sent") {
          if (!result.providerMessageId) {
            return { status: "uncertain", code: "invalid_response" };
          }
          return {
            status: "accepted",
            providerMessageId: result.providerMessageId,
            internetMessageId: result.internetMessageId ?? null,
            providerThreadId: result.providerThreadId ?? null,
          };
        }
        if (result.status === "rejected") {
          return { status: "rejected", code: result.code ?? "rejected" };
        }
        if (result.status === "blocked") {
          return {
            status: "blocked",
            code: result.code ?? "authorization_revoked",
          };
        }
        return { status: "uncertain", code: "invalid_response" };
      } catch (error) {
        return {
          status: "uncertain",
          code: sanitizedCode(error, "request_failed"),
        };
      }
    },
  });
}

export interface DispatchBulkEmailInput extends DispatchCommonOptions {
  credentials: Readonly<Record<string, string>>;
  message: BulkEmailMessage;
  expectedProvider?: string;
  beforeRecipientClaimCheck?: (
    tx: DbExecutor,
    recipient: BulkEmailRecipient,
  ) => Promise<{ ok: true } | { ok: false; reason: string }>;
}

export interface DispatchBulkEmailResult {
  results: Array<{
    to: string;
    idempotencyKey: string;
    outcome: DispatchOutcome;
  }>;
}

export async function dispatchBulkEmail(
  input: DispatchBulkEmailInput,
): Promise<DispatchBulkEmailResult> {
  const parsed = BulkEmailMessage.safeParse(input.message);
  if (!parsed.success) {
    return {
      results: input.message.recipients.map((r) => ({
        to: r.to,
        idempotencyKey: r.idempotencyKey,
        outcome: {
          status: "rejected",
          dispatchId: randomUUID(),
          code: "invalid_request",
        },
      })),
    };
  }
  const message = parsed.data;
  const nowFn = input.now ?? (() => new Date());
  const bus = input.bus ?? new PostgresOutboxEventBus(input.db);
  const bulkAdapter = input.ports.get(EmailBulkPort);
  const adapterAvailable = Boolean(
    bulkAdapter &&
      (!input.expectedProvider ||
        bulkAdapter.provider === input.expectedProvider),
  );

  interface ClaimedItem {
    index: number;
    dispatchId: string;
    leaseToken: string;
    leaseExpiresAt: Date;
    recipient: BulkEmailRecipient;
    recipientNormalized: string;
  }

  const batchLeaseToken = randomUUID();
  const settledOutcomes = new Map<number, DispatchOutcome>();
  const claimedItems: ClaimedItem[] = [];

  let tx1Committed = false;
  try {
    // Pre-Tx MX checks per unique recipient domain (strictly outside DB tx).
    const uniqueDomains = [
      ...new Set(
        message.recipients.map((r) => normalizeEmailOrDomain(r.to).domain),
      ),
    ];
    const mxByDomain = new Map<string, boolean>();
    for (const domain of uniqueDomains) {
      const res = await verifyRecipientMx(domain, {
        ...(input.dnsResolver ? { resolver: input.dnsResolver } : {}),
        nowMs: nowFn().getTime(),
      });
      mxByDomain.set(domain, res.ok);
    }

    await input.db.transaction(
    async (tx) => {
      const now = nowFn();
      const preLockSender = await resolveSenderInTx(
        tx,
        input.organizationId,
        input.senderId,
        input.senderKey,
      );
      const rawSenderKey =
        preLockSender?.senderKey ??
        input.senderKey ??
        (input.senderId ? `id:${input.senderId}` : undefined);
      const canonicalSenderKey = rawSenderKey
        ? normalizeSenderKey(rawSenderKey)
        : undefined;

      await acquireEmailBatchLocks(
        tx,
        input.organizationId,
        message.recipients.map((r) => r.to),
        canonicalSenderKey,
      );

      const lockedSender = await resolveSenderInTx(
        tx,
        input.organizationId,
        input.senderId,
        input.senderKey,
      );
      const sender = lockedSender
        ? await maybeAdvanceSenderRampInTx(
            tx,
            input.organizationId,
            lockedSender,
            now,
          )
        : null;

      const recordBulkBlocked = async (
        idx: number,
        r: BulkEmailRecipient,
        reason: string,
        mailLane: MailLane,
      ) => {
        const { address, domain } = normalizeEmailOrDomain(r.to);
        const dispatchId = randomUUID();
        await tx.insert(emailDispatches).values({
          organizationId: input.organizationId,
          id: dispatchId,
          idempotencyKey: r.idempotencyKey,
          batchId: input.batchId ?? null,
          senderId: sender?.id ?? null,
          sourceModule: input.sourceModule,
          sourceRecordId: input.sourceRecordId ?? null,
          mailLane,
          transport: "email.bulk",
          fromAddress: message.from,
          recipientNormalized: address,
          recipientDomain: domain,
          subject: message.subject,
          approvalId: input.approvalId ?? null,
          approvalVersion: input.approvalVersion ?? null,
          approvalContentVersion: input.approvalContentVersion ?? null,
          approvalFingerprint: input.approvalFingerprint ?? null,
          status: "blocked",
          blockReason: reason,
          provider: bulkAdapter?.provider ?? null,
          claimedAt: now,
          completedAt: now,
        });
        settledOutcomes.set(idx, {
          status: "blocked",
          dispatchId,
          blockReason: reason,
        });
      };

      const batchLane: MailLane =
        sender?.mailLane ?? input.mailLaneHint ?? "broadcast_bulk";

      // Check batch-level gates.
      let batchBlockReason: string | null = null;
      if (await isSendBarrierActive(tx, input.organizationId, input.env)) {
        batchBlockReason = "send_barrier";
      } else if (!sender) {
        batchBlockReason = "sender_not_configured";
      } else if (
        input.mailLaneHint &&
        input.mailLaneHint !== sender.mailLane
      ) {
        batchBlockReason = "lane_policy_violation";
      } else if (sender.mailLane !== "broadcast_bulk") {
        batchBlockReason = "lane_policy_violation";
      } else if (
        sender.isRootDomain ||
        isApexOrRootDomain(sender.domain, input.env)
      ) {
        batchBlockReason = "root_domain_forbidden";
      } else if (
        sender.status === "paused_circuit_breaker" ||
        sender.circuitBreakerPaused
      ) {
        batchBlockReason = "circuit_breaker";
      } else if (sender.status !== "active") {
        batchBlockReason = "sender_not_active";
      } else if (sender.dnsStatusJson?.ok !== true) {
        batchBlockReason = "dns_not_verified";
      } else if (sender.transport !== "email.bulk") {
        batchBlockReason = "sender_transport_mismatch";
      } else if (!["broadcasts", "workspace"].includes(input.sourceModule)) {
        batchBlockReason = "lane_policy_violation";
      } else if (!adapterAvailable) {
        batchBlockReason = "adapter_unavailable";
      } else {
        const bindingError = validateSenderBinding(sender, {
          fromAddress: message.from,
          transport: "email.bulk",
          providerName: bulkAdapter?.provider ?? null,
        });
        if (bindingError) {
          batchBlockReason = bindingError;
        }
      }

      if (!batchBlockReason) {
        batchBlockReason = await checkApprovalGateInTx(tx, {
          organizationId: input.organizationId,
          ports: input.ports,
          ...(input.requesterKind ? { requesterKind: input.requesterKind } : {}),
          ...(input.approvedBy !== undefined
            ? { approvedBy: input.approvedBy }
            : {}),
          ...(input.approvalId !== undefined
            ? { approvalId: input.approvalId }
            : {}),
          ...(input.approvalVersion !== undefined
            ? { approvalVersion: input.approvalVersion }
            : {}),
          ...(input.approvalContentVersion !== undefined
            ? { approvalContentVersion: input.approvalContentVersion }
            : {}),
          ...(input.approvalFingerprint !== undefined
            ? { approvalFingerprint: input.approvalFingerprint }
            : {}),
          ...(input.executionAuthorizationId !== undefined
            ? { executionAuthorizationId: input.executionAuthorizationId }
            : {}),
          ...(input.expectedAction ? { expectedAction: input.expectedAction } : {}),
          ...(input.expectedActions
            ? { expectedActions: input.expectedActions }
            : {}),
          ...(input.expectedContentFingerprint
            ? { expectedContentFingerprint: input.expectedContentFingerprint }
            : {}),
          ...(input.expectedTargetRecordRef !== undefined
            ? { expectedTargetRecordRef: input.expectedTargetRecordRef }
            : {}),
        });
      }

      if (!batchBlockReason && input.beforeClaimCheck) {
        const chk = await input.beforeClaimCheck(tx);
        if (!chk.ok) batchBlockReason = chk.reason;
      }

      let remainingQuota = sender
        ? Math.max(
            0,
            sender.dailyCap -
              (await countSenderDispatchesToday(
                tx,
                input.organizationId,
                sender.id,
                now,
              )),
          )
        : 0;

      const seenBatchKeys = new Set<string>();
      for (const [idx, r] of message.recipients.entries()) {
        if (seenBatchKeys.has(r.idempotencyKey)) {
          settledOutcomes.set(idx, {
            status: "rejected",
            dispatchId: randomUUID(),
            code: "idempotency_key_conflict",
          });
          continue;
        }
        seenBatchKeys.add(r.idempotencyKey);

        const { address: recipientAddr } = normalizeEmailOrDomain(r.to);
        const effectiveText = r.text ?? message.text;
        const effectiveHtml = r.html ?? message.html;
        const recipientPayloadFingerprint = computeDispatchPayloadFingerprint({
          recipientNormalized: recipientAddr,
          mailLane: batchLane,
          fromAddress: message.from,
          ...(message.fromName ? { fromName: message.fromName } : {}),
          subject: message.subject,
          text: effectiveText,
          ...(effectiveHtml !== undefined ? { html: effectiveHtml } : {}),
          ...(message.replyTo !== undefined && message.replyTo !== null
            ? { replyTo: message.replyTo }
            : {}),
          headers: r.headers,
          ...(r.variables !== undefined ? { variables: r.variables } : {}),
        });

        // Idempotency check per recipient.
        const [existing] = await tx
          .select()
          .from(emailDispatches)
          .where(
            and(
              eq(emailDispatches.organizationId, input.organizationId),
              eq(emailDispatches.idempotencyKey, r.idempotencyKey),
              inArray(emailDispatches.status, [
                "claimed",
                "accepted",
                "uncertain",
              ]),
            ),
          )
          .limit(1);
        if (existing) {
          const storedFingerprint = existing.metadataJson?.payloadFingerprint;
          const samePayload = storedFingerprint
            ? storedFingerprint === recipientPayloadFingerprint
            : existing.recipientNormalized === recipientAddr &&
              existing.mailLane === batchLane &&
              extractNormalizedEmailAddress(existing.fromAddress).address ===
                extractNormalizedEmailAddress(message.from).address &&
              existing.subject === message.subject;
          if (!samePayload) {
            settledOutcomes.set(idx, {
              status: "rejected",
              dispatchId: existing.id,
              code: "idempotency_key_conflict",
            });
            continue;
          }
          settledOutcomes.set(
            idx,
            existing.status === "accepted"
              ? {
                  status: "accepted",
                  dispatchId: existing.id,
                  provider:
                    existing.provider ?? bulkAdapter?.provider ?? "unknown",
                  providerMessageId: existing.providerMessageId ?? "",
                  internetMessageId: existing.internetMessageId,
                  providerThreadId: existing.providerThreadId,
                  idempotentReplay: true,
                }
              : {
                  status: "uncertain",
                  dispatchId: existing.id,
                  errorCode:
                    existing.status === "claimed"
                      ? "already_claimed"
                      : (existing.errorCode ?? "uncertain"),
                  idempotentReplay: true,
                },
          );
          continue;
        }

        if (batchBlockReason) {
          await recordBulkBlocked(idx, r, batchBlockReason, batchLane);
          continue;
        }

        if (!hasValidRfc8058Headers(r.headers)) {
          await recordBulkBlocked(
            idx,
            r,
            "missing_unsubscribe_headers",
            batchLane,
          );
          continue;
        }

        const { address, domain } = normalizeEmailOrDomain(r.to);
        if (!mxByDomain.get(domain)) {
          await recordBulkBlocked(idx, r, "recipient_mx_missing", batchLane);
          continue;
        }

        const suppressed = await findActiveSuppression(
          tx,
          input.organizationId,
          address,
          ["marketing_all", "broadcast"],
        );
        if (suppressed) {
          await recordBulkBlocked(idx, r, "suppressed", batchLane);
          continue;
        }

        if (input.beforeRecipientClaimCheck) {
          const recipientCheck = await input.beforeRecipientClaimCheck(tx, r);
          if (!recipientCheck.ok) {
            await recordBulkBlocked(idx, r, recipientCheck.reason, batchLane);
            continue;
          }
        }

        if (remainingQuota <= 0) {
          await recordBulkBlocked(idx, r, "quota_exceeded", batchLane);
          continue;
        }
        remainingQuota -= 1;

        const dispatchId = randomUUID();
        const leaseMs = input.leaseMs ?? DISPATCH_LEASE_MS;
        const leaseExpiresAt = new Date(now.getTime() + leaseMs);
        await tx.insert(emailDispatches).values({
          organizationId: input.organizationId,
          id: dispatchId,
          idempotencyKey: r.idempotencyKey,
          batchId: input.batchId ?? null,
          senderId: sender!.id,
          sourceModule: input.sourceModule,
          sourceRecordId: input.sourceRecordId ?? null,
          mailLane: "broadcast_bulk",
          transport: "email.bulk",
          fromAddress: message.from,
          recipientNormalized: address,
          recipientDomain: domain,
          subject: message.subject,
          approvalId: input.approvalId ?? null,
          approvalVersion: input.approvalVersion ?? null,
          approvalContentVersion: input.approvalContentVersion ?? null,
          approvalFingerprint: input.approvalFingerprint ?? null,
          metadataJson: { payloadFingerprint: recipientPayloadFingerprint },
          status: "claimed",
          provider: bulkAdapter!.provider,
          leaseToken: batchLeaseToken,
          leaseExpiresAt,
          claimedAt: now,
        });

        claimedItems.push({
          index: idx,
          dispatchId,
          leaseToken: batchLeaseToken,
          leaseExpiresAt,
          recipient: r,
          recipientNormalized: address,
        });
      }
    },
    { accessMode: "read write" },
  );
    tx1Committed = true;
  } catch (error) {
    if (!tx1Committed) {
      throw error instanceof PreClaimDispatchError
        ? error
        : new PreClaimDispatchError(error);
    }
    throw error;
  }

  for (const item of claimedItems) {
    notifyEmailDispatchClaimed(
      input.organizationId,
      item.dispatchId,
      item.leaseExpiresAt,
    );
  }

  if (claimedItems.length > 0 && bulkAdapter) {
    let rawResults: unknown[] | null = null;
    let transportErrorCode: string | null = null;

    try {
      const response = await bulkAdapter.sendBatch({
        credentials: input.credentials,
        message: {
          ...message,
          recipients: claimedItems.map((c) => c.recipient),
        },
        ...(input.signal ? { signal: input.signal } : {}),
      });
      if (response && Array.isArray(response.results)) {
        rawResults = response.results;
      } else {
        transportErrorCode = "invalid_response";
      }
    } catch (error) {
      transportErrorCode = sanitizedCode(error, "request_failed");
    }

    // Match returned outcomes strictly by (to.toLowerCase(), idempotencyKey);
    // count raw entries BEFORE schema parsing so a valid + malformed duplicate
    // pair is always flagged uncertain.
    const countsByKey = new Map<string, number>();
    const validByKey = new Map<string, BulkRecipientOutcome>();
    if (rawResults) {
      for (const rawItem of rawResults) {
        if (rawItem && typeof rawItem === "object") {
          const rawTo = (rawItem as { to?: unknown }).to;
          const rawKey = (rawItem as { idempotencyKey?: unknown })
            .idempotencyKey;
          if (typeof rawTo === "string" && typeof rawKey === "string") {
            const rawLookupKey = `${rawTo.trim().toLowerCase()}|${rawKey}`;
            countsByKey.set(
              rawLookupKey,
              (countsByKey.get(rawLookupKey) ?? 0) + 1,
            );
          }
        }
        const parsedOutcome = BulkRecipientOutcome.safeParse(rawItem);
        if (!parsedOutcome.success) continue;
        const k = `${parsedOutcome.data.to.trim().toLowerCase()}|${parsedOutcome.data.idempotencyKey}`;
        validByKey.set(k, parsedOutcome.data);
      }
    }

    await input.db.transaction(
      async (tx) => {
        const now = nowFn();
        let acceptedCount = 0;
        let senderIdForCount: string | null = null;

        for (const item of claimedItems) {
          const lookupKey = `${item.recipientNormalized}|${item.recipient.idempotencyKey}`;
          const matchedCount = countsByKey.get(lookupKey) ?? 0;
          const matchedOutcome =
            !transportErrorCode && matchedCount === 1
              ? validByKey.get(lookupKey)
              : undefined;

          const [row] = await tx
            .select()
            .from(emailDispatches)
            .where(
              and(
                eq(emailDispatches.organizationId, input.organizationId),
                eq(emailDispatches.id, item.dispatchId),
                eq(emailDispatches.leaseToken, item.leaseToken),
                eq(emailDispatches.status, "claimed"),
              ),
            )
            .for("update");
          if (!row) {
            if (matchedOutcome?.status === "accepted") {
              const [existingRow] = await tx
                .select()
                .from(emailDispatches)
                .where(
                  and(
                    eq(emailDispatches.organizationId, input.organizationId),
                    eq(emailDispatches.id, item.dispatchId),
                  ),
                )
                .for("update");
              if (
                existingRow &&
                (existingRow.status === "claimed" ||
                  existingRow.status === "uncertain")
              ) {
                if (existingRow.senderId) senderIdForCount = existingRow.senderId;
                acceptedCount += 1;
                await tx
                  .update(emailDispatches)
                  .set({
                    status: "accepted",
                    providerMessageId: matchedOutcome.providerMessageId,
                    internetMessageId: matchedOutcome.internetMessageId,
                    acceptedAt: now,
                    completedAt: existingRow.completedAt ?? now,
                    leaseToken: null,
                    leaseExpiresAt: null,
                  })
                  .where(
                    and(
                      eq(emailDispatches.organizationId, input.organizationId),
                      eq(emailDispatches.id, existingRow.id),
                    ),
                  );
                settledOutcomes.set(item.index, {
                  status: "accepted",
                  dispatchId: existingRow.id,
                  provider: existingRow.provider ?? bulkAdapter.provider,
                  providerMessageId: matchedOutcome.providerMessageId,
                  internetMessageId: matchedOutcome.internetMessageId,
                  providerThreadId: null,
                });
                continue;
              }
            }
            settledOutcomes.set(item.index, {
              status: "uncertain",
              dispatchId: item.dispatchId,
              errorCode: "lease_lost",
            });
            continue;
          }
          if (row.senderId) senderIdForCount = row.senderId;

          if (!matchedOutcome) {
            const code =
              transportErrorCode ?? "missing_or_malformed_result";
            const [updated] = await tx
              .update(emailDispatches)
              .set({
                status: "uncertain",
                errorCode: code,
                leaseToken: null,
                leaseExpiresAt: null,
                completedAt: now,
              })
              .where(
                and(
                  eq(emailDispatches.organizationId, input.organizationId),
                  eq(emailDispatches.id, row.id),
                ),
              )
              .returning();
            await emitUncertainEvent(
              tx,
              bus,
              input.organizationId,
              updated!,
              now,
            );
            settledOutcomes.set(item.index, {
              status: "uncertain",
              dispatchId: row.id,
              errorCode: code,
            });
            continue;
          }

          if (matchedOutcome.status === "accepted") {
            acceptedCount += 1;
            await tx
              .update(emailDispatches)
              .set({
                status: "accepted",
                providerMessageId: matchedOutcome.providerMessageId,
                internetMessageId: matchedOutcome.internetMessageId,
                leaseToken: null,
                leaseExpiresAt: null,
                acceptedAt: now,
                completedAt: now,
              })
              .where(
                and(
                  eq(emailDispatches.organizationId, input.organizationId),
                  eq(emailDispatches.id, row.id),
                ),
              );
            settledOutcomes.set(item.index, {
              status: "accepted",
              dispatchId: row.id,
              provider: row.provider ?? bulkAdapter.provider,
              providerMessageId: matchedOutcome.providerMessageId,
              internetMessageId: matchedOutcome.internetMessageId,
              providerThreadId: null,
            });
          } else if (matchedOutcome.status === "rejected") {
            await tx
              .update(emailDispatches)
              .set({
                status: "rejected",
                errorCode: matchedOutcome.code,
                leaseToken: null,
                leaseExpiresAt: null,
                completedAt: now,
              })
              .where(
                and(
                  eq(emailDispatches.organizationId, input.organizationId),
                  eq(emailDispatches.id, row.id),
                ),
              );
            settledOutcomes.set(item.index, {
              status: "rejected",
              dispatchId: row.id,
              code: matchedOutcome.code,
            });
          } else {
            const [updated] = await tx
              .update(emailDispatches)
              .set({
                status: "uncertain",
                errorCode: matchedOutcome.code,
                leaseToken: null,
                leaseExpiresAt: null,
                completedAt: now,
              })
              .where(
                and(
                  eq(emailDispatches.organizationId, input.organizationId),
                  eq(emailDispatches.id, row.id),
                ),
              )
              .returning();
            await emitUncertainEvent(
              tx,
              bus,
              input.organizationId,
              updated!,
              now,
            );
            settledOutcomes.set(item.index, {
              status: "uncertain",
              dispatchId: row.id,
              errorCode: matchedOutcome.code,
            });
          }
        }

        if (acceptedCount > 0 && senderIdForCount) {
          await tx
            .update(emailSenders)
            .set({
              sentCountTotal: sql`${emailSenders.sentCountTotal} + ${acceptedCount}`,
              updatedAt: now,
            })
            .where(
              and(
                eq(emailSenders.organizationId, input.organizationId),
                eq(emailSenders.id, senderIdForCount),
              ),
            );
        }
      },
      { accessMode: "read write" },
    );
    for (const item of claimedItems) {
      clearInFlightEmailClaim(input.organizationId, item.dispatchId);
    }
  }

  return {
    results: message.recipients.map((r, idx) => ({
      to: r.to,
      idempotencyKey: r.idempotencyKey,
      outcome: settledOutcomes.get(idx) ?? {
        status: "uncertain",
        dispatchId: randomUUID(),
        errorCode: "missing_outcome",
      },
    })),
  };
}



export async function recordEmailDeliveryFeedback(
  tx: DbExecutor,
  bus: EventBus,
  input: {
    organizationId: string;
    senderId: string;
    kind: "hard_bounce" | "complaint";
    now?: Date;
  },
): Promise<{ tripped: boolean; bounceRate: number; complaintRate: number }> {
  const [sender] = await tx
    .select()
    .from(emailSenders)
    .where(
      and(
        eq(emailSenders.organizationId, input.organizationId),
        eq(emailSenders.id, input.senderId),
      ),
    )
    .for("update");
  if (!sender) {
    return { tripped: false, bounceRate: 0, complaintRate: 0 };
  }

  const now = input.now ?? new Date();
  const nextBounced =
    sender.bouncedCountTotal + (input.kind === "hard_bounce" ? 1 : 0);
  const nextComplained =
    sender.complainedCountTotal + (input.kind === "complaint" ? 1 : 0);
  const sentSinceReset =
    sender.sentCountTotal >= sender.cbResetSentTotal
      ? sender.sentCountTotal - sender.cbResetSentTotal
      : sender.sentCountTotal;
  const bouncedSinceReset =
    nextBounced >= sender.cbResetBouncedTotal
      ? nextBounced - sender.cbResetBouncedTotal
      : nextBounced;
  const complainedSinceReset =
    nextComplained >= sender.cbResetComplainedTotal
      ? nextComplained - sender.cbResetComplainedTotal
      : nextComplained;
  const bounceRate = sentSinceReset > 0 ? bouncedSinceReset / sentSinceReset : 0;
  const complaintRate =
    sentSinceReset > 0 ? complainedSinceReset / sentSinceReset : 0;

  const shouldTrip =
    sentSinceReset >= 20 && (bounceRate > 0.03 || complaintRate > 0.001);
  const nextStatus =
    shouldTrip && sender.status !== "disabled"
      ? "paused_circuit_breaker"
      : sender.status;
  const nextPaused = shouldTrip ? true : sender.circuitBreakerPaused;
  const nextPausedAt = shouldTrip
    ? (sender.circuitBreakerPausedAt ?? now)
    : sender.circuitBreakerPausedAt;
  const reason = shouldTrip
    ? bounceRate > 0.03
      ? `Bounce rate ${(bounceRate * 100).toFixed(2)}% exceeded 3.0% threshold`
      : `Complaint rate ${(complaintRate * 100).toFixed(3)}% exceeded 0.1% threshold`
    : sender.circuitBreakerReason;

  await tx
    .update(emailSenders)
    .set({
      bouncedCountTotal: nextBounced,
      complainedCountTotal: nextComplained,
      status: nextStatus,
      circuitBreakerReason: reason,
      circuitBreakerPaused: nextPaused,
      circuitBreakerPausedAt: nextPausedAt,
      version: sender.version + 1,
      updatedAt: now,
    })
    .where(
      and(
        eq(emailSenders.organizationId, input.organizationId),
        eq(emailSenders.id, sender.id),
      ),
    );

  const trippedNow =
    shouldTrip &&
    sender.status !== "paused_circuit_breaker" &&
    !sender.circuitBreakerPaused;
  if (trippedNow) {
    await bus.publish(
      {
        id: randomUUID(),
        type: "workspace.email.sender.circuit_breaker_tripped",
        aggregateId: sender.id,
        organizationId: input.organizationId,
        actor: { kind: "service", id: "workspace.email.chokepoint" },
        occurredAt: now.toISOString(),
        payload: {
          senderId: sender.id,
          senderKey: sender.senderKey,
          bounceRate,
          complaintRate,
          reason,
        },
      },
      { tx },
    );
  }

  return { tripped: trippedNow, bounceRate, complaintRate };
}

export async function tripEmailSenderCircuitBreakerInTx(
  tx: DbExecutor,
  bus: EventBus,
  input: {
    organizationId: string;
    senderId: string;
    reason: string;
    now?: Date;
    bounceRate?: number;
    complaintRate?: number;
  },
): Promise<{ tripped: boolean }> {
  const [pre] = await tx
    .select({ senderKey: emailSenders.senderKey })
    .from(emailSenders)
    .where(
      and(
        eq(emailSenders.organizationId, input.organizationId),
        eq(emailSenders.id, input.senderId),
      ),
    )
    .limit(1);
  if (!pre) {
    return { tripped: false };
  }

  await acquireEmailSenderLock(
    tx,
    input.organizationId,
    normalizeSenderKey(pre.senderKey),
  );

  const [sender] = await tx
    .select()
    .from(emailSenders)
    .where(
      and(
        eq(emailSenders.organizationId, input.organizationId),
        eq(emailSenders.id, input.senderId),
      ),
    )
    .for("update");
  if (!sender || sender.status === "disabled") {
    return { tripped: false };
  }

  const now = input.now ?? new Date();
  const alreadyPaused =
    sender.status === "paused_circuit_breaker" && sender.circuitBreakerPaused;

  await tx
    .update(emailSenders)
    .set({
      status: "paused_circuit_breaker",
      circuitBreakerPaused: true,
      circuitBreakerPausedAt: sender.circuitBreakerPausedAt ?? now,
      circuitBreakerReason: input.reason,
      version: sender.version + 1,
      updatedAt: now,
    })
    .where(
      and(
        eq(emailSenders.organizationId, input.organizationId),
        eq(emailSenders.id, sender.id),
      ),
    );

  if (!alreadyPaused) {
    await bus.publish(
      {
        id: randomUUID(),
        type: "workspace.email.sender.circuit_breaker_tripped",
        aggregateId: sender.id,
        organizationId: input.organizationId,
        actor: { kind: "service", id: "workspace.email.chokepoint" },
        occurredAt: now.toISOString(),
        payload: {
          senderId: sender.id,
          senderKey: sender.senderKey,
          bounceRate: input.bounceRate ?? 0,
          complaintRate: input.complaintRate ?? 0,
          reason: input.reason,
        },
      },
      { tx },
    );
  }

  return { tripped: !alreadyPaused };
}

export async function reconcileExpiredEmailDispatches(
  db: Db,
  bus: EventBus,
  organizationId: string,
  options: { now?: () => Date; limit?: number } = {},
): Promise<number> {
  const now = options.now?.() ?? new Date();
  const limit = options.limit ?? 100;
  return db.transaction(
    async (tx) => {
      const expired = await tx
        .select()
        .from(emailDispatches)
        .where(
          and(
            eq(emailDispatches.organizationId, organizationId),
            eq(emailDispatches.status, "claimed"),
            lt(emailDispatches.leaseExpiresAt, now),
          ),
        )
        .limit(limit)
        .for("update", { skipLocked: true });

      for (const row of expired) {
        const [updated] = await tx
          .update(emailDispatches)
          .set({
            status: "uncertain",
            errorCode: "lease_expired",
            leaseToken: null,
            leaseExpiresAt: null,
            completedAt: now,
          })
          .where(
            and(
              eq(emailDispatches.organizationId, organizationId),
              eq(emailDispatches.id, row.id),
            ),
          )
          .returning();
        if (updated) {
          clearInFlightEmailClaim(organizationId, updated.id);
          await emitUncertainEvent(tx, bus, organizationId, updated, now);
        }
      }

      return expired.length;
    },
    { accessMode: "read write" },
  );
}
