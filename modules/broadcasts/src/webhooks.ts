import { createHash } from "node:crypto";
import {
  BroadcastWebhookNormalizedEvent,
  type BroadcastWebhookNormalizedKind,
  type BroadcastWebhookOutcome,
  type BroadcastWebhookProvider,
} from "@owneverything/contracts";
import {
  isValidSuppressionEmail,
  verifyStandardWebhook,
} from "@owneverything/core";

export const MAX_BROADCAST_WEBHOOK_BYTES = 256 * 1024;
export const CIRCUIT_BREAKER_MIN_SENDS = 20;
export const CIRCUIT_BREAKER_MAX_BOUNCE_RATE = 0.03;
export const CIRCUIT_BREAKER_MAX_COMPLAINT_RATE = 0.001;
export const CIRCUIT_BREAKER_WINDOW_DAYS = 7;

const SOFT_BOUNCE_TYPES = new Set([
  "transient",
  "temporary",
  "soft",
  "soft_bounce",
  "softbounce",
]);

export type HeaderBag =
  | Headers
  | Readonly<Record<string, string | readonly string[] | undefined>>;

function readHeader(headers: HeaderBag, name: string): string | null {
  const target = name.toLowerCase();
  if (typeof (headers as Headers).get === "function") {
    const val = (headers as Headers).get(target);
    return val !== null && val.trim() !== "" ? val.trim() : null;
  }
  const record = headers as Readonly<
    Record<string, string | readonly string[] | undefined>
  >;
  for (const [k, v] of Object.entries(record)) {
    if (k.toLowerCase() !== target || v === undefined) continue;
    const first = Array.isArray(v) ? v[0] : v;
    if (typeof first === "string" && first.trim() !== "") {
      return first.trim();
    }
  }
  return null;
}

export interface ExtractedWebhookHeaders {
  readonly id: string | null;
  readonly timestamp: string | null;
  readonly signature: string | null;
  readonly workspaceHeaderId: string | null;
  readonly organizationHeaderId: string | null;
}

export function extractStandardWebhookHeaders(
  headers: HeaderBag,
): ExtractedWebhookHeaders {
  return {
    id: readHeader(headers, "svix-id") ?? readHeader(headers, "webhook-id"),
    timestamp:
      readHeader(headers, "svix-timestamp") ??
      readHeader(headers, "webhook-timestamp"),
    signature:
      readHeader(headers, "svix-signature") ??
      readHeader(headers, "webhook-signature"),
    workspaceHeaderId: readHeader(headers, "x-owneverything-workspace-id"),
    organizationHeaderId: readHeader(headers, "x-owneverything-organization-id"),
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

const TENANT_TAG_KEYS = new Set([
  "organizationid",
  "organization_id",
  "orgid",
  "org_id",
  "workspaceid",
  "workspace_id",
  "x-owneverything-organization-id",
  "x-owneverything-workspace-id",
]);

function collectTenantValuesFromContainer(
  container: unknown,
  found: Set<string>,
): void {
  if (!container) return;
  if (Array.isArray(container)) {
    for (const item of container) {
      const rec = asRecord(item);
      if (!rec) continue;
      const name = asNonEmptyString(rec["name"] ?? rec["key"] ?? rec["Name"]);
      if (name && TENANT_TAG_KEYS.has(name.toLowerCase())) {
        const val = asNonEmptyString(rec["value"] ?? rec["Value"]);
        if (val) found.add(val);
      }
    }
    return;
  }
  const rec = asRecord(container);
  if (!rec) return;
  for (const [k, v] of Object.entries(rec)) {
    if (!TENANT_TAG_KEYS.has(k.toLowerCase())) continue;
    if (Array.isArray(v)) {
      for (const entry of v) {
        const str = asNonEmptyString(entry);
        if (str) found.add(str);
      }
    } else {
      const str = asNonEmptyString(v);
      if (str) found.add(str);
    }
  }
}

export type SignedTenantAttributionResult =
  | { readonly ok: true; readonly organizationId: string | null }
  | { readonly ok: false; readonly reason: string };

/**
 * Extracts tenant `organizationId` strictly from signed webhook payload/tags.
 * Rejects payloads with conflicting tenant attributions across fields.
 */
export function extractSignedPayloadOrganizationId(
  payload: unknown,
): SignedTenantAttributionResult {
  const root = asRecord(payload);
  if (!root) {
    return { ok: true, organizationId: null };
  }
  const found = new Set<string>();
  const data = asRecord(root["data"]);
  const mail = asRecord(root["mail"]);

  for (const key of [
    "organizationId",
    "organization_id",
    "workspaceId",
    "workspace_id",
  ]) {
    const rootVal = asNonEmptyString(root[key]);
    if (rootVal) found.add(rootVal);
    if (data) {
      const dataVal = asNonEmptyString(data[key]);
      if (dataVal) found.add(dataVal);
    }
  }

  collectTenantValuesFromContainer(root["tags"], found);
  collectTenantValuesFromContainer(root["headers"], found);
  collectTenantValuesFromContainer(root["Metadata"], found);
  collectTenantValuesFromContainer(root["metadata"], found);
  if (data) {
    collectTenantValuesFromContainer(data["tags"], found);
    collectTenantValuesFromContainer(data["headers"], found);
    collectTenantValuesFromContainer(data["metadata"], found);
  }
  if (mail) {
    collectTenantValuesFromContainer(mail["tags"], found);
    collectTenantValuesFromContainer(mail["headers"], found);
  }

  if (found.size > 1) {
    return {
      ok: false,
      reason: "Webhook payload contains conflicting tenant attributions",
    };
  }
  const [only] = found;
  return { ok: true, organizationId: only ?? null };
}

export interface WebhookSecretCandidate {
  readonly secret: string;
  readonly scope: "sender" | "workspace" | "global";
  readonly organizationId?: string | undefined;
  readonly senderId?: string | undefined;
}

/** Splits comma-separated rotated secret strings (e.g. `whsec_new,whsec_old`) into individual entries. */
export function expandWebhookSecretCandidates(
  candidates: readonly WebhookSecretCandidate[],
): WebhookSecretCandidate[] {
  const expanded: WebhookSecretCandidate[] = [];
  for (const candidate of candidates) {
    for (const part of candidate.secret.split(",")) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      expanded.push({
        ...candidate,
        secret: trimmed,
      });
    }
  }
  return expanded;
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function normalizeEmailList(values: readonly unknown[]): string[] {
  const result = new Set<string>();
  for (const val of values) {
    if (typeof val === "string") {
      const normalized = val.trim().toLowerCase();
      if (isValidSuppressionEmail(normalized)) {
        result.add(normalized);
      }
      continue;
    }
    const rec = asRecord(val);
    if (rec) {
      const nested = asNonEmptyString(
        rec["emailAddress"] ?? rec["email"] ?? rec["address"],
      );
      if (nested) {
        const normalized = nested.toLowerCase();
        if (isValidSuppressionEmail(normalized)) {
          result.add(normalized);
        }
      }
    }
  }
  return [...result];
}

function detectProvider(
  payload: Record<string, unknown>,
  hint?: BroadcastWebhookProvider,
): BroadcastWebhookProvider {
  if (hint) return hint;
  if (typeof payload["RecordType"] === "string") return "postmark";
  if (
    typeof payload["notificationType"] === "string" ||
    (typeof payload["eventType"] === "string" && asRecord(payload["mail"]))
  ) {
    return "ses";
  }
  const typeStr = asNonEmptyString(payload["type"]);
  if (typeStr && typeStr.startsWith("email.") && asRecord(payload["data"])) {
    return "resend";
  }
  return "standard_webhook";
}

function extractIsoTimestamp(value: unknown): string | null {
  const raw = asNonEmptyString(value);
  if (!raw) return null;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString();
}

export interface NormalizeWebhookEventInput {
  readonly payload: unknown;
  readonly rawBody: string | Uint8Array;
  readonly webhookId?: string | null | undefined;
  readonly organizationId?: string | null | undefined;
  readonly providerHint?: BroadcastWebhookProvider | undefined;
}

export function normalizeBroadcastWebhookEvent(
  input: NormalizeWebhookEventInput,
): BroadcastWebhookNormalizedEvent {
  const root = asRecord(input.payload);
  if (!root) {
    throw new Error("Webhook payload must be a JSON object");
  }
  const data = asRecord(root["data"]);
  const mail = asRecord(root["mail"]);
  const provider = detectProvider(root, input.providerHint);
  const payloadHash = sha256Hex(input.rawBody);

  const eventType =
    asNonEmptyString(root["type"]) ??
    asNonEmptyString(root["eventType"]) ??
    asNonEmptyString(root["notificationType"]) ??
    asNonEmptyString(root["RecordType"]) ??
    asNonEmptyString(root["event"]) ??
    "unknown";

  const normalizedType = eventType.toLowerCase();

  const bounceObj =
    asRecord(data?.["bounce"]) ?? asRecord(root["bounce"]) ?? null;
  const complaintObj =
    asRecord(data?.["complaint"]) ?? asRecord(root["complaint"]) ?? null;

  const bounceTypeRaw =
    asNonEmptyString(bounceObj?.["type"]) ??
    asNonEmptyString(bounceObj?.["bounceType"]) ??
    asNonEmptyString(data?.["bounce_type"]) ??
    asNonEmptyString(data?.["bounceType"]) ??
    asNonEmptyString(root["bounceType"]) ??
    asNonEmptyString(root["Type"]);

  const bounceType = bounceTypeRaw ? bounceTypeRaw.toLowerCase() : null;

  let kind: BroadcastWebhookNormalizedKind = "ignored";
  if (
    normalizedType === "email.complained" ||
    normalizedType === "complaint" ||
    normalizedType === "spam_complaint" ||
    normalizedType === "spamcomplaint"
  ) {
    kind = "complaint";
  } else if (
    normalizedType === "email.bounced" ||
    normalizedType === "hard_bounce" ||
    normalizedType === "bounce.hard" ||
    normalizedType === "bounce"
  ) {
    if (bounceType && SOFT_BOUNCE_TYPES.has(bounceType)) {
      kind = "ignored";
    } else {
      kind = "hard_bounce";
    }
  }

  const rawRecipients: unknown[] = [];
  if (data) {
    if (Array.isArray(data["to"])) rawRecipients.push(...data["to"]);
    else if (data["to"] !== undefined) rawRecipients.push(data["to"]);
    if (data["email"] !== undefined) rawRecipients.push(data["email"]);
    if (data["recipient"] !== undefined) rawRecipients.push(data["recipient"]);
  }
  if (bounceObj && Array.isArray(bounceObj["bouncedRecipients"])) {
    rawRecipients.push(...bounceObj["bouncedRecipients"]);
  }
  if (complaintObj && Array.isArray(complaintObj["complainedRecipients"])) {
    rawRecipients.push(...complaintObj["complainedRecipients"]);
  }
  if (Array.isArray(root["to"])) rawRecipients.push(...root["to"]);
  if (root["Email"] !== undefined) rawRecipients.push(root["Email"]);
  if (root["email"] !== undefined) rawRecipients.push(root["email"]);
  if (root["recipient"] !== undefined) rawRecipients.push(root["recipient"]);

  const recipientEmails = normalizeEmailList(rawRecipients);

  const providerMessageId =
    asNonEmptyString(data?.["email_id"]) ??
    asNonEmptyString(data?.["message_id"]) ??
    asNonEmptyString(data?.["messageId"]) ??
    asNonEmptyString(root["MessageID"]) ??
    asNonEmptyString(root["messageId"]) ??
    asNonEmptyString(mail?.["messageId"]) ??
    null;

  const sourceEventIdRaw =
    asNonEmptyString(input.webhookId) ??
    asNonEmptyString(root["id"]) ??
    asNonEmptyString(root["eventId"]) ??
    asNonEmptyString(root["event_id"]) ??
    (root["RecordID"] !== undefined && root["RecordID"] !== null
      ? String(root["RecordID"])
      : null) ??
    providerMessageId ??
    payloadHash;

  const sourceEventId = sourceEventIdRaw.slice(0, 300);
  const eventHash = sha256Hex(`${provider}:${sourceEventId}:${payloadHash}`);

  const occurredAt =
    extractIsoTimestamp(root["created_at"]) ??
    extractIsoTimestamp(data?.["created_at"]) ??
    extractIsoTimestamp(root["BouncedAt"]) ??
    extractIsoTimestamp(root["ComplainedAt"]) ??
    extractIsoTimestamp(bounceObj?.["timestamp"]) ??
    extractIsoTimestamp(complaintObj?.["timestamp"]) ??
    null;

  const outcome: BroadcastWebhookOutcome =
    kind === "ignored" ? "ignored" : "processed";

  return BroadcastWebhookNormalizedEvent.parse({
    provider,
    kind,
    outcome,
    sourceEventId,
    eventType: eventType.slice(0, 120),
    eventHash,
    payloadHash,
    organizationId: input.organizationId ?? null,
    recipientEmail: recipientEmails[0] ?? null,
    recipientEmails,
    providerMessageId: providerMessageId ? providerMessageId.slice(0, 998) : null,
    occurredAt,
    bounceType,
  });
}

export interface VerifyBroadcastWebhookInput {
  readonly rawBody: string | Uint8Array;
  readonly headers: HeaderBag;
  readonly candidateSecrets: readonly WebhookSecretCandidate[];
  readonly nowMs?: number | undefined;
  readonly toleranceSeconds?: number | undefined;
  readonly providerHint?: BroadcastWebhookProvider | undefined;
}

export type VerifyBroadcastWebhookResult =
  | {
      readonly ok: true;
      readonly organizationId: string;
      readonly senderId: string | null;
      readonly matchedScope: "sender" | "workspace" | "global";
      readonly event: BroadcastWebhookNormalizedEvent;
    }
  | {
      readonly ok: false;
      readonly status: 400 | 401 | 403 | 503;
      readonly code: string;
      readonly message: string;
    };

export function verifyAndNormalizeBroadcastWebhook(
  input: VerifyBroadcastWebhookInput,
): VerifyBroadcastWebhookResult {
  const usableSecrets = expandWebhookSecretCandidates(input.candidateSecrets);
  if (usableSecrets.length === 0) {
    return {
      ok: false,
      status: 503,
      code: "WEBHOOK_SECRET_NOT_CONFIGURED",
      message: "Broadcast webhook signing secret is not configured",
    };
  }

  const hdrs = extractStandardWebhookHeaders(input.headers);
  if (!hdrs.id || !hdrs.timestamp || !hdrs.signature) {
    return {
      ok: false,
      status: 401,
      code: "MISSING_SIGNATURE",
      message: "Missing Standard Webhooks signature headers",
    };
  }

  const matches: WebhookSecretCandidate[] = [];
  for (const candidate of usableSecrets) {
    const valid = verifyStandardWebhook({
      secret: candidate.secret,
      id: hdrs.id,
      timestamp: hdrs.timestamp,
      signature: hdrs.signature,
      rawBody: input.rawBody,
      ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
      ...(input.toleranceSeconds !== undefined
        ? { toleranceSeconds: input.toleranceSeconds }
        : {}),
    });
    if (valid) matches.push(candidate);
  }

  if (matches.length === 0) {
    return {
      ok: false,
      status: 401,
      code: "INVALID_SIGNATURE",
      message: "Invalid or expired Standard Webhooks signature",
    };
  }

  const senderMatches = matches.filter((m) => m.scope === "sender");
  const matchedSenderIds = [
    ...new Set(
      senderMatches
        .map((m) => m.senderId)
        .filter((id): id is string => typeof id === "string" && id.length > 0),
    ),
  ];
  const attributedSenderId =
    matchedSenderIds.length === 1 ? matchedSenderIds[0]! : null;

  const scopedMatch =
    senderMatches[0] ??
    matches.find((m) => m.scope === "workspace") ??
    matches[0]!;

  let parsedPayload: unknown;
  try {
    const text =
      typeof input.rawBody === "string"
        ? input.rawBody
        : Buffer.from(input.rawBody).toString("utf8");
    parsedPayload = JSON.parse(text);
  } catch {
    return {
      ok: false,
      status: 400,
      code: "INVALID_PAYLOAD",
      message: "Webhook body must be valid JSON",
    };
  }

  if (!asRecord(parsedPayload)) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_PAYLOAD",
      message: "Webhook payload must be a JSON object",
    };
  }

  const signedAttribution = extractSignedPayloadOrganizationId(parsedPayload);
  if (!signedAttribution.ok) {
    return {
      ok: false,
      status: 403,
      code: "CONFLICTING_TENANT_ATTRIBUTION",
      message: signedAttribution.reason,
    };
  }

  let resolvedOrganizationId: string | null = null;
  if (scopedMatch.scope === "global") {
    if (!signedAttribution.organizationId) {
      return {
        ok: false,
        status: 403,
        code: "MISSING_SIGNED_TENANT_ATTRIBUTION",
        message:
          "Global webhook secret requires signed payload/tag organizationId attribution",
      };
    }
    resolvedOrganizationId = signedAttribution.organizationId;
  } else {
    if (!scopedMatch.organizationId) {
      return {
        ok: false,
        status: 403,
        code: "MISSING_SCOPED_TENANT",
        message: "Scoped webhook secret is missing organizationId",
      };
    }
    if (
      signedAttribution.organizationId !== null &&
      signedAttribution.organizationId !== scopedMatch.organizationId
    ) {
      return {
        ok: false,
        status: 403,
        code: "TENANT_MISMATCH",
        message: "Signed payload organizationId does not match sender tenant",
      };
    }
    resolvedOrganizationId = scopedMatch.organizationId;
  }

  if (
    hdrs.workspaceHeaderId &&
    hdrs.organizationHeaderId &&
    hdrs.workspaceHeaderId !== hdrs.organizationHeaderId
  ) {
    return {
      ok: false,
      status: 403,
      code: "TENANT_HEADER_MISMATCH",
      message: "Conflicting tenant headers",
    };
  }
  const headerTenant = hdrs.organizationHeaderId ?? hdrs.workspaceHeaderId;
  if (headerTenant !== null && headerTenant !== resolvedOrganizationId) {
    return {
      ok: false,
      status: 403,
      code: "TENANT_HEADER_MISMATCH",
      message: "Tenant header does not match signed webhook attribution",
    };
  }

  const event = normalizeBroadcastWebhookEvent({
    payload: parsedPayload,
    rawBody: input.rawBody,
    webhookId: hdrs.id,
    organizationId: resolvedOrganizationId,
    providerHint: input.providerHint,
  });

  return {
    ok: true,
    organizationId: resolvedOrganizationId,
    senderId: attributedSenderId,
    matchedScope: scopedMatch.scope,
    event,
  };
}

export interface CircuitBreakerMetricsInput {
  readonly sentCountTotal: number;
  readonly bouncedCountTotal: number;
  readonly complainedCountTotal: number;
  readonly cbResetSentTotal: number;
  readonly cbResetBouncedTotal: number;
  readonly cbResetComplainedTotal: number;
  readonly rolling7dSent: number;
  readonly rolling7dBounced: number;
  readonly rolling7dComplained: number;
}

export interface CircuitBreakerScopeStats {
  readonly sent: number;
  readonly bounced: number;
  readonly complained: number;
  readonly bounceRate: number;
  readonly complaintRate: number;
  readonly bounceExceeded: boolean;
  readonly complaintExceeded: boolean;
}

export interface CircuitBreakerEvaluation {
  readonly tripped: boolean;
  readonly triggeredBy: "since_reset" | "rolling_7d" | null;
  readonly reason: string | null;
  readonly bounceRate: number;
  readonly complaintRate: number;
  readonly sinceReset: CircuitBreakerScopeStats;
  readonly rolling7d: CircuitBreakerScopeStats;
}

function evaluateScopeStats(
  sent: number,
  bounced: number,
  complained: number,
): CircuitBreakerScopeStats {
  const safeSent = Math.max(0, sent);
  const safeBounced = Math.max(0, bounced);
  const safeComplained = Math.max(0, complained);
  const bounceRate = safeSent > 0 ? safeBounced / safeSent : 0;
  const complaintRate = safeSent > 0 ? safeComplained / safeSent : 0;
  const eligible = safeSent >= CIRCUIT_BREAKER_MIN_SENDS;
  return {
    sent: safeSent,
    bounced: safeBounced,
    complained: safeComplained,
    bounceRate,
    complaintRate,
    bounceExceeded: eligible && bounceRate > CIRCUIT_BREAKER_MAX_BOUNCE_RATE,
    complaintExceeded:
      eligible && complaintRate > CIRCUIT_BREAKER_MAX_COMPLAINT_RATE,
  };
}

/**
 * Computes the inclusive lower bound for the bounded 7-day rolling window
 * circuit breaker query (`sentAt >= max(now - 7d, cbResetAt)`).
 */
export function computeRollingWindowCutoff(
  now: Date = new Date(),
  windowDays = CIRCUIT_BREAKER_WINDOW_DAYS,
  cbResetAt?: Date | null,
): Date {
  const windowStart = new Date(
    now.getTime() - windowDays * 24 * 60 * 60 * 1000,
  );
  if (cbResetAt && cbResetAt.getTime() > windowStart.getTime()) {
    return cbResetAt;
  }
  return windowStart;
}

export function evaluateBroadcastCircuitBreaker(
  metrics: CircuitBreakerMetricsInput,
): CircuitBreakerEvaluation {
  const sinceReset = evaluateScopeStats(
    metrics.sentCountTotal - metrics.cbResetSentTotal,
    metrics.bouncedCountTotal - metrics.cbResetBouncedTotal,
    metrics.complainedCountTotal - metrics.cbResetComplainedTotal,
  );
  const rolling7d = evaluateScopeStats(
    metrics.rolling7dSent,
    metrics.rolling7dBounced,
    metrics.rolling7dComplained,
  );

  const sinceResetTripped =
    sinceReset.bounceExceeded || sinceReset.complaintExceeded;
  const rollingTripped =
    rolling7d.bounceExceeded || rolling7d.complaintExceeded;

  if (!sinceResetTripped && !rollingTripped) {
    return {
      tripped: false,
      triggeredBy: null,
      reason: null,
      bounceRate: Math.max(sinceReset.bounceRate, rolling7d.bounceRate),
      complaintRate: Math.max(sinceReset.complaintRate, rolling7d.complaintRate),
      sinceReset,
      rolling7d,
    };
  }

  const triggeredBy = rollingTripped ? "rolling_7d" : "since_reset";
  const scope = rollingTripped ? rolling7d : sinceReset;
  const label = rollingTripped ? "7-day rolling" : "since-reset cumulative";
  const parts: string[] = [];
  if (scope.bounceExceeded) {
    parts.push(
      `hard bounce rate ${(scope.bounceRate * 100).toFixed(2)}% exceeded 3.00% (${scope.bounced}/${scope.sent})`,
    );
  }
  if (scope.complaintExceeded) {
    parts.push(
      `complaint rate ${(scope.complaintRate * 100).toFixed(3)}% exceeded 0.100% (${scope.complained}/${scope.sent})`,
    );
  }

  return {
    tripped: true,
    triggeredBy,
    reason: `Broadcast circuit breaker tripped (${label}): ${parts.join("; ")}`,
    bounceRate: scope.bounceRate,
    complaintRate: scope.complaintRate,
    sinceReset,
    rolling7d,
  };
}
