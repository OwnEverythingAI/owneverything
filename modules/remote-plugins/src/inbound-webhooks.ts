import {
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { and, eq, inArray, isNull } from "drizzle-orm";
import {
  workspaceExternalLinks,
  type Db,
  type EventBus,
} from "@owneverything/core";
import {
  ExternalAppManifest,
  isIntegrationPackV2,
  resolveExternalAppBaseUrl,
  type ExternalInboundWebhookDefinition,
  type ExternalInboundWebhookEventDefinition,
  type ExternalInboundWebhookExtractField,
  type ExternalInboundWebhookService,
  type ExternalWebhookLinkUpdateSpec,
  type ExternalWebhookVerifier,
} from "@owneverything/contracts";
import { hashInboundHookToken } from "./external-apps.ts";
import { externalApps, inboundWebhookDeliveries } from "./schema.ts";
import {
  openExternalAppSecrets,
  resolveExternalAppEncryptionKey,
  type ExternalAppSecretBundle,
} from "./secrets.ts";

/** Maximum accepted inbound webhook raw body size (256 KiB). */
export const MAX_INBOUND_WEBHOOK_BYTES = 256 * 1024;
/** Default sliding-window rate limit per hook token (requests per window). */
export const DEFAULT_INBOUND_RATE_LIMIT_MAX = 60;
/** Default sliding-window rate limit duration (1 minute). */
export const DEFAULT_INBOUND_RATE_LIMIT_WINDOW_MS = 60_000;
/** Default short-TTL outbound echo suppression window (10 seconds, ADR 0072). */
export const DEFAULT_OUTBOUND_SUPPRESSION_TTL_MS = 10_000;
/** Maximum allowed cross-workspace/webhook hop count before loop suppression. */
export const MAX_INBOUND_WEBHOOK_HOPS = 2;

const MAX_DELIVERY_KEY_LENGTH = 200;
const MAX_PATH_SEGMENTS = 20;
const MAX_SUPPRESSION_ENTRIES = 10_000;
const MAX_RATE_LIMIT_BUCKETS = 10_000;
const FORBIDDEN_PATH_SEGMENTS = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

export interface WebhookVerificationResult {
  readonly ok: boolean;
  readonly reason?: string;
}

export interface ExternalInboundWebhookServiceOptions {
  readonly bus: EventBus;
  /** Optional 32-byte base64 AES-256-GCM key for opening external app secrets. */
  readonly encryptionKey?: string;
  /** Maximum raw request body size in bytes (default: 256 KiB). */
  readonly maxBodyBytes?: number;
  /** Sliding-window rate limit max requests per hook (default: 60). */
  readonly rateLimitMax?: number;
  /** Sliding-window rate limit window in ms (default: 60_000). */
  readonly rateLimitWindowMs?: number;
  /** Clock function for deterministic testing (default: Date.now). */
  readonly now?: () => number;
}

// ---------------------------------------------------------------------------
// Outbound loop-suppression cache (ADR 0072)
// ---------------------------------------------------------------------------

const outboundSuppressionCache = new Map<string, number>();

function suppressionKey(
  orgId: string,
  appId: string,
  externalType: string,
  externalId: string,
): string {
  return `${orgId}\0${appId}\0${externalType}\0${externalId}`;
}

function pruneExpiredSuppressions(nowMs: number): void {
  for (const [key, expiresAt] of outboundSuppressionCache) {
    if (nowMs >= expiresAt) {
      outboundSuppressionCache.delete(key);
    }
  }
}

/**
 * Records a short-TTL suppression fingerprint when OwnEverything performs an
 * outbound write to an external system so self-originated inbound webhook
 * echoes are deterministically dropped (ADR 0072).
 */
export function recordOutboundSuppression(
  orgId: string,
  appId: string,
  externalType: string,
  externalId: string,
  ttlMs = DEFAULT_OUTBOUND_SUPPRESSION_TTL_MS,
  nowMs = Date.now(),
): void {
  if (!orgId || !appId || !externalType || !externalId || ttlMs <= 0) {
    return;
  }
  if (outboundSuppressionCache.size >= MAX_SUPPRESSION_ENTRIES) {
    pruneExpiredSuppressions(nowMs);
    if (outboundSuppressionCache.size >= MAX_SUPPRESSION_ENTRIES) {
      const oldestKey = outboundSuppressionCache.keys().next().value;
      if (oldestKey !== undefined) {
        outboundSuppressionCache.delete(oldestKey);
      }
    }
  }
  outboundSuppressionCache.set(
    suppressionKey(orgId, appId, externalType, externalId),
    nowMs + ttlMs,
  );
}

/** Checks whether an inbound object change matches an active outbound write suppression entry. */
export function isOutboundSuppressed(
  orgId: string,
  appId: string,
  externalType: string,
  externalId: string,
  nowMs = Date.now(),
): boolean {
  const key = suppressionKey(orgId, appId, externalType, externalId);
  const expiresAt = outboundSuppressionCache.get(key);
  if (expiresAt === undefined) {
    return false;
  }
  if (nowMs >= expiresAt) {
    outboundSuppressionCache.delete(key);
    return false;
  }
  return true;
}

/** Clears the in-memory outbound suppression cache (intended for tests). */
export function clearOutboundSuppressionCache(): void {
  outboundSuppressionCache.clear();
}

// ---------------------------------------------------------------------------
// Per-hook sliding-window rate limiter
// ---------------------------------------------------------------------------

class SlidingWindowRateLimiter {
  readonly #buckets = new Map<string, number[]>();
  readonly #maxRequests: number;
  readonly #windowMs: number;

  constructor(maxRequests: number, windowMs: number) {
    this.#maxRequests = maxRequests;
    this.#windowMs = windowMs;
  }

  allow(bucketKey: string, nowMs: number): boolean {
    if (this.#maxRequests <= 0) {
      return false;
    }
    const cutoff = nowMs - this.#windowMs;
    const existing = this.#buckets.get(bucketKey);
    const active = existing
      ? existing.filter((timestamp) => timestamp > cutoff)
      : [];

    if (active.length >= this.#maxRequests) {
      this.#buckets.set(bucketKey, active);
      return false;
    }

    if (!existing && this.#buckets.size >= MAX_RATE_LIMIT_BUCKETS) {
      for (const [key, timestamps] of this.#buckets) {
        const recent = timestamps.filter((timestamp) => timestamp > cutoff);
        if (recent.length === 0) {
          this.#buckets.delete(key);
        } else {
          this.#buckets.set(key, recent);
        }
      }
      if (this.#buckets.size >= MAX_RATE_LIMIT_BUCKETS) {
        const oldestKey = this.#buckets.keys().next().value;
        if (oldestKey !== undefined) {
          this.#buckets.delete(oldestKey);
        }
      }
    }

    active.push(nowMs);
    this.#buckets.set(bucketKey, active);
    return true;
  }
}

// ---------------------------------------------------------------------------
// Timing-safe signature verification (5 presets)
// ---------------------------------------------------------------------------

function normalizeHeaders(
  headers: Record<string, string>,
): Record<string, string> {
  const normalized: Record<string, string> = Object.create(null);
  for (const [key, value] of Object.entries(headers)) {
    normalized[key.toLowerCase()] = value;
  }
  return normalized;
}

function timingSafeEqualHex(actualHex: string, expectedDigest: Buffer): boolean {
  if (!/^[0-9a-f]{64}$/i.test(actualHex)) {
    return false;
  }
  const actualBuf = Buffer.from(actualHex, "hex");
  if (actualBuf.length !== expectedDigest.length) {
    return false;
  }
  return timingSafeEqual(actualBuf, expectedDigest);
}

/**
 * Constant-time string comparison using an ephemeral per-call HMAC key so
 * differing secret lengths never leak via timing.
 */
function timingSafeEqualSecret(actual: string, expected: string): boolean {
  if (!actual || !expected) {
    return false;
  }
  const ephemeralKey = randomBytes(32);
  const actualDigest = createHmac("sha256", ephemeralKey)
    .update(actual, "utf8")
    .digest();
  const expectedDigest = createHmac("sha256", ephemeralKey)
    .update(expected, "utf8")
    .digest();
  return timingSafeEqual(actualDigest, expectedDigest);
}

function parseTimestampSeconds(raw: string | undefined): number | null {
  const trimmed = raw?.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) {
    return null;
  }
  const value = Number(trimmed);
  return Number.isSafeInteger(value) ? value : null;
}

/**
 * Verifies an inbound webhook request against one of the 5 ADR 0070 signature
 * presets using `crypto.timingSafeEqual`.
 */
export function verifyWebhookSignature(
  verifier: ExternalWebhookVerifier,
  headers: Record<string, string>,
  rawBody: Buffer,
  secret: string | undefined,
  nowMs = Date.now(),
): WebhookVerificationResult {
  if (!secret) {
    return { ok: false, reason: "missing_secret" };
  }
  const normalized = normalizeHeaders(headers);
  const nowSeconds = Math.floor(nowMs / 1000);

  switch (verifier.kind) {
    case "hmac_sha256_hex": {
      const rawHeader = normalized[verifier.headerName.toLowerCase()]?.trim();
      if (!rawHeader) {
        return { ok: false, reason: "missing_signature" };
      }
      let candidate = rawHeader;
      if (verifier.prefix) {
        if (!candidate.startsWith(verifier.prefix)) {
          return { ok: false, reason: "invalid_prefix" };
        }
        candidate = candidate.slice(verifier.prefix.length).trim();
      }
      const expected = createHmac("sha256", secret).update(rawBody).digest();
      return timingSafeEqualHex(candidate, expected)
        ? { ok: true }
        : { ok: false, reason: "signature_mismatch" };
    }

    case "standard_webhooks_svix": {
      const msgId = (normalized["webhook-id"] ?? normalized["svix-id"])?.trim();
      const timestampRaw = (
        normalized["webhook-timestamp"] ?? normalized["svix-timestamp"]
      )?.trim();
      const sigHeader = (
        normalized["webhook-signature"] ?? normalized["svix-signature"]
      )?.trim();
      if (!msgId || !timestampRaw || !sigHeader) {
        return { ok: false, reason: "missing_svix_headers" };
      }
      const timestampSec = parseTimestampSeconds(timestampRaw);
      if (timestampSec === null) {
        return { ok: false, reason: "invalid_timestamp" };
      }
      const tolerance = verifier.toleranceSeconds ?? 300;
      if (Math.abs(nowSeconds - timestampSec) > tolerance) {
        return { ok: false, reason: "timestamp_expired" };
      }
      const stripped = secret.startsWith("whsec_")
        ? secret.slice("whsec_".length)
        : secret;
      const keyBytes = Buffer.from(
        stripped.replace(/-/g, "+").replace(/_/g, "/"),
        "base64",
      );
      if (keyBytes.length === 0) {
        return { ok: false, reason: "invalid_secret" };
      }
      const signedContent = Buffer.concat([
        Buffer.from(`${msgId}.${timestampRaw}.`, "utf8"),
        rawBody,
      ]);
      const expectedB64 = createHmac("sha256", keyBytes)
        .update(signedContent)
        .digest("base64");

      for (const entry of sigHeader.split(/\s+/)) {
        const commaIndex = entry.indexOf(",");
        if (commaIndex <= 0) continue;
        const version = entry.slice(0, commaIndex);
        const candidate = entry.slice(commaIndex + 1);
        if (version !== "v1" || !candidate) continue;
        if (timingSafeEqualSecret(candidate, expectedB64)) {
          return { ok: true };
        }
      }
      return { ok: false, reason: "signature_mismatch" };
    }

    case "hmac_timestamp_v1": {
      const headerKey = verifier.headerName.toLowerCase();
      const sigHeader = normalized[headerKey]?.trim();
      if (!sigHeader) {
        return { ok: false, reason: "missing_signature" };
      }

      let timestampRaw: string | undefined;
      const signatures: string[] = [];

      if (sigHeader.includes("t=") && sigHeader.includes("v1=")) {
        for (const part of sigHeader.split(",")) {
          const eqIndex = part.indexOf("=");
          if (eqIndex <= 0) continue;
          const k = part.slice(0, eqIndex).trim();
          const v = part.slice(eqIndex + 1).trim();
          if (k === "t" && !timestampRaw) {
            timestampRaw = v;
          } else if (k === "v1" && v) {
            signatures.push(v);
          }
        }
      } else {
        timestampRaw = (
          normalized[`${headerKey}-timestamp`] ??
          normalized["x-webhook-timestamp"] ??
          normalized["webhook-timestamp"] ??
          normalized["x-signature-timestamp"] ??
          normalized["x-timestamp"]
        )?.trim();
        let candidate = sigHeader;
        if (candidate.startsWith("v1=")) {
          candidate = candidate.slice(3).trim();
        } else if (candidate.startsWith("sha256=")) {
          candidate = candidate.slice(7).trim();
        }
        if (candidate) {
          signatures.push(candidate);
        }
      }

      const timestampSec = parseTimestampSeconds(timestampRaw);
      if (timestampSec === null) {
        return { ok: false, reason: "invalid_timestamp" };
      }
      const tolerance = verifier.toleranceSeconds ?? 300;
      if (Math.abs(nowSeconds - timestampSec) > tolerance) {
        return { ok: false, reason: "timestamp_expired" };
      }
      if (signatures.length === 0) {
        return { ok: false, reason: "missing_signature" };
      }

      const signedContent = Buffer.concat([
        Buffer.from(`${timestampRaw!.trim()}.`, "utf8"),
        rawBody,
      ]);
      const expected = createHmac("sha256", secret)
        .update(signedContent)
        .digest();

      for (const candidate of signatures) {
        if (timingSafeEqualHex(candidate, expected)) {
          return { ok: true };
        }
      }
      return { ok: false, reason: "signature_mismatch" };
    }

    case "header_secret": {
      const actual = normalized[verifier.headerName.toLowerCase()]?.trim();
      if (!actual) {
        return { ok: false, reason: "missing_secret_header" };
      }
      return timingSafeEqualSecret(actual, secret)
        ? { ok: true }
        : { ok: false, reason: "secret_mismatch" };
    }

    case "bearer_token": {
      const authHeader = normalized["authorization"]?.trim();
      if (!authHeader) {
        return { ok: false, reason: "missing_authorization" };
      }
      const match = /^Bearer\s+(\S+)$/i.exec(authHeader);
      if (!match?.[1]) {
        return { ok: false, reason: "invalid_authorization_format" };
      }
      return timingSafeEqualSecret(match[1], secret)
        ? { ok: true }
        : { ok: false, reason: "token_mismatch" };
    }
  }
}

// ---------------------------------------------------------------------------
// Safe dot/index path extraction & flat payload coercion
// ---------------------------------------------------------------------------

function parseSafePath(rawPath: string): string[] | null {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    return null;
  }
  const normalized = trimmed
    .replace(/\[(\d+)\]/g, ".$1")
    .replace(/^\./, "");
  if (normalized.includes("[") || normalized.includes("]")) {
    return null;
  }
  const segments = normalized.split(".");
  if (segments.length === 0 || segments.length > MAX_PATH_SEGMENTS) {
    return null;
  }
  for (const segment of segments) {
    if (!segment || FORBIDDEN_PATH_SEGMENTS.has(segment)) {
      return null;
    }
  }
  return segments;
}

/**
 * Safely extracts a nested value by dot/index path (e.g. `payload.recipients[0].email`
 * or `payload.recipients.length`), blocking `__proto__`, `constructor`, and `prototype`.
 */
export function extractWebhookPath(root: unknown, path: string): unknown {
  const segments = parseSafePath(path);
  if (!segments) {
    return undefined;
  }
  let current: unknown = root;
  for (const segment of segments) {
    if (current === null || current === undefined || typeof current !== "object") {
      return undefined;
    }
    if (Array.isArray(current)) {
      if (segment === "length") {
        current = current.length;
        continue;
      }
      if (!/^\d+$/.test(segment)) {
        return undefined;
      }
      const index = Number(segment);
      if (!Number.isSafeInteger(index) || index < 0 || index >= current.length) {
        return undefined;
      }
      current = current[index];
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(current, segment)) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function coerceScalar(
  value: unknown,
  targetType: ExternalInboundWebhookExtractField["type"],
): string | number | boolean | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }
  switch (targetType) {
    case "string": {
      if (typeof value === "string") return value;
      if (typeof value === "number" && Number.isFinite(value)) {
        return String(value);
      }
      if (typeof value === "boolean") return String(value);
      return undefined;
    }
    case "number": {
      if (typeof value === "number" && Number.isFinite(value)) return value;
      if (typeof value === "string" && value.trim() !== "") {
        const parsed = Number(value);
        if (Number.isFinite(parsed)) return parsed;
      }
      return undefined;
    }
    case "boolean": {
      if (typeof value === "boolean") return value;
      if (typeof value === "string") {
        const lower = value.trim().toLowerCase();
        if (lower === "true") return true;
        if (lower === "false") return false;
      }
      if (typeof value === "number") {
        if (value === 1) return true;
        if (value === 0) return false;
      }
      return undefined;
    }
  }
}

/**
 * Flattens a webhook JSON payload using the manifest's `extract` specification
 * into a clean flat scalar record (`string | number | boolean`).
 */
export function flattenWebhookPayload(
  payload: unknown,
  extractSpec: Record<string, ExternalInboundWebhookExtractField>,
): Record<string, string | number | boolean> {
  const flat: Record<string, string | number | boolean> = {};
  for (const [fieldName, spec] of Object.entries(extractSpec)) {
    if (FORBIDDEN_PATH_SEGMENTS.has(fieldName)) {
      continue;
    }
    const raw = extractWebhookPath(payload, spec.path);
    const coerced = coerceScalar(raw, spec.type);
    if (coerced !== undefined) {
      flat[fieldName] = coerced;
    }
  }
  return flat;
}

function interpolateWebhookTemplate(
  template: string,
  payload: unknown,
  extracted: Record<string, string | number | boolean>,
): string {
  return template.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_match, expr: string) => {
    let val = extractWebhookPath(payload, expr);
    if (val === undefined && expr.startsWith("body.")) {
      val = extractWebhookPath(payload, expr.slice("body.".length));
    }
    if (val === undefined && expr.startsWith("extract.")) {
      const key = expr.slice("extract.".length);
      if (
        !FORBIDDEN_PATH_SEGMENTS.has(key) &&
        Object.prototype.hasOwnProperty.call(extracted, key)
      ) {
        val = extracted[key];
      }
    }
    if (
      val === undefined &&
      !FORBIDDEN_PATH_SEGMENTS.has(expr) &&
      Object.prototype.hasOwnProperty.call(extracted, expr)
    ) {
      val = extracted[expr];
    }
    if (
      typeof val === "string" ||
      (typeof val === "number" && Number.isFinite(val)) ||
      typeof val === "boolean"
    ) {
      return String(val);
    }
    return "";
  });
}

function resolveSafeDeepLinkUrl(
  rawUrl: string | undefined,
  baseUrl: string | null,
): string | undefined {
  const trimmed = rawUrl?.trim();
  if (!trimmed) {
    return undefined;
  }
  try {
    let resolved: URL;
    if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
      if (!baseUrl) return undefined;
      const base = new URL(baseUrl);
      resolved = new URL(trimmed, base);
      if (resolved.origin !== base.origin) {
        return undefined;
      }
    } else {
      resolved = new URL(trimmed);
    }
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") {
      return undefined;
    }
    const serialized = resolved.toString();
    return serialized.length <= 1000 ? serialized : undefined;
  } catch {
    return undefined;
  }
}

interface ResolvedLinkUpdate {
  readonly externalType: string;
  readonly externalId: string;
  readonly title?: string;
  readonly status?: string;
  readonly badgeTone?: ExternalWebhookLinkUpdateSpec["badgeTone"];
  readonly deepLinkUrl?: string;
  /** Statuses the link must currently be in for the update to apply. */
  readonly whenStatusIn?: readonly string[];
}

function resolveWebhookLinkUpdate(
  spec: ExternalWebhookLinkUpdateSpec,
  payload: unknown,
  extracted: Record<string, string | number | boolean>,
  baseUrl: string | null,
): ResolvedLinkUpdate | null {
  const externalType = interpolateWebhookTemplate(
    spec.externalType,
    payload,
    extracted,
  ).trim();
  const externalId = interpolateWebhookTemplate(
    spec.externalId,
    payload,
    extracted,
  ).trim();
  if (!externalType || !externalId) {
    return null;
  }
  const title =
    spec.title !== undefined
      ? interpolateWebhookTemplate(spec.title, payload, extracted).trim()
      : undefined;
  const status =
    spec.status !== undefined
      ? interpolateWebhookTemplate(spec.status, payload, extracted).trim()
      : undefined;
  const deepLinkUrl =
    spec.deepLinkUrl !== undefined
      ? resolveSafeDeepLinkUrl(
          interpolateWebhookTemplate(spec.deepLinkUrl, payload, extracted),
          baseUrl,
        )
      : undefined;

  return {
    externalType: externalType.slice(0, 100),
    externalId: externalId.slice(0, 200),
    ...(title ? { title: title.slice(0, 300) } : {}),
    ...(status !== undefined && status.length > 0
      ? { status: status.slice(0, 100) }
      : {}),
    ...(spec.badgeTone ? { badgeTone: spec.badgeTone } : {}),
    ...(deepLinkUrl ? { deepLinkUrl } : {}),
    ...(spec.whenStatusIn ? { whenStatusIn: spec.whenStatusIn } : {}),
  };
}

function resolveVerifierSecret(
  verifier: ExternalWebhookVerifier,
  bundle: ExternalAppSecretBundle,
): string | undefined {
  if (verifier.secretKey) {
    const fromSetup = bundle.setupSecrets[verifier.secretKey];
    if (fromSetup) return fromSetup;
    if (verifier.secretKey === "webhookSecret" && bundle.webhookSecret) {
      return bundle.webhookSecret;
    }
    return undefined;
  }
  return bundle.webhookSecret ?? bundle.setupSecrets["webhookSecret"];
}

function resolveDeliveryKey(
  webhook: ExternalInboundWebhookDefinition,
  normalizedHeaders: Record<string, string>,
  payload: unknown,
  rawBody: Buffer,
): string {
  const candidates: (string | undefined)[] = [];

  if (webhook.deliveryIdHeader) {
    candidates.push(normalizedHeaders[webhook.deliveryIdHeader.toLowerCase()]);
  }

  const fromPath = extractWebhookPath(payload, webhook.deliveryIdPath);
  if (
    typeof fromPath === "string" ||
    (typeof fromPath === "number" && Number.isFinite(fromPath))
  ) {
    candidates.push(String(fromPath));
  }

  if (webhook.verifier.kind === "standard_webhooks_svix") {
    candidates.push(
      normalizedHeaders["webhook-id"] ?? normalizedHeaders["svix-id"],
    );
  }

  for (const candidate of candidates) {
    const trimmed = candidate?.trim();
    if (trimmed) {
      if (trimmed.length <= MAX_DELIVERY_KEY_LENGTH) {
        return trimmed;
      }
      return createHash("sha256").update(trimmed).digest("hex");
    }
  }

  return createHash("sha256").update(rawBody).digest("hex");
}

function collectSuppressionTargets(
  matchedEvent: ExternalInboundWebhookEventDefinition,
  extracted: Record<string, string | number | boolean>,
  linkUpdate: ResolvedLinkUpdate | null,
): Array<{ externalType: string; externalId: string }> {
  const targets: Array<{ externalType: string; externalId: string }> = [];
  if (linkUpdate) {
    targets.push({
      externalType: linkUpdate.externalType,
      externalId: linkUpdate.externalId,
    });
  }
  const extType = extracted["externalType"];
  const extId = extracted["externalId"];
  if (
    typeof extType === "string" &&
    extType.trim() &&
    (typeof extId === "string" || typeof extId === "number") &&
    String(extId).trim()
  ) {
    targets.push({
      externalType: extType.trim(),
      externalId: String(extId).trim(),
    });
  }
  const slugPrefix = matchedEvent.eventSlug.split(".")[0];
  const extractedId = extracted["id"];
  if (
    slugPrefix &&
    (typeof extractedId === "string" || typeof extractedId === "number") &&
    String(extractedId).trim()
  ) {
    targets.push({
      externalType: slugPrefix,
      externalId: String(extractedId).trim(),
    });
  }
  return targets;
}

// ---------------------------------------------------------------------------
// ExternalInboundWebhookPort service implementation
// ---------------------------------------------------------------------------

/**
 * Creates the generic inbound webhook service (`ExternalInboundWebhookPort`)
 * backing `POST /api/hooks/<hookToken>` (ADR 0070 + ADR 0072).
 */
export function createExternalInboundWebhookService(
  options: ExternalInboundWebhookServiceOptions,
): ExternalInboundWebhookService {
  const {
    bus,
    encryptionKey,
    maxBodyBytes = MAX_INBOUND_WEBHOOK_BYTES,
    rateLimitMax = DEFAULT_INBOUND_RATE_LIMIT_MAX,
    rateLimitWindowMs = DEFAULT_INBOUND_RATE_LIMIT_WINDOW_MS,
    now = Date.now,
  } = options;

  const rateLimiter = new SlidingWindowRateLimiter(
    rateLimitMax,
    rateLimitWindowMs,
  );

  return {
    async receiveWebhook(db, input) {
      if (input.rawBody.byteLength > maxBodyBytes) {
        return {
          status: 413,
          body: { status: "error", error: "Payload too large" },
        };
      }

      const trimmedToken = input.hookToken.trim();
      if (!trimmedToken || trimmedToken.length > 256) {
        return {
          status: 404,
          body: { status: "error", error: "Webhook endpoint not found" },
        };
      }

      const tokenHash = hashInboundHookToken(trimmedToken);
      const database = db as Db;

      const [appRow] = await database
        .select()
        .from(externalApps)
        .where(
          and(
            eq(externalApps.inboundHookTokenHash, tokenHash),
            isNull(externalApps.removedAt),
            eq(externalApps.state, "enabled"),
          ),
        )
        .limit(1);

      if (!appRow) {
        return {
          status: 404,
          body: { status: "error", error: "Webhook endpoint not found" },
        };
      }

      const nowMs = now();
      if (!rateLimiter.allow(tokenHash, nowMs)) {
        return {
          status: 429,
          body: { status: "error", error: "Rate limit exceeded" },
        };
      }

      const parsedManifest = ExternalAppManifest.safeParse(appRow.manifest);
      if (!parsedManifest.success || !isIntegrationPackV2(parsedManifest.data)) {
        return {
          status: 404,
          body: { status: "error", error: "Webhook endpoint not found" },
        };
      }
      const manifest = parsedManifest.data;
      const webhooks = manifest.inbound?.webhooks;
      if (!webhooks || webhooks.length === 0) {
        return {
          status: 404,
          body: { status: "error", error: "Webhook endpoint not found" },
        };
      }

      if (!appRow.encryptedSecrets) {
        return {
          status: 401,
          body: { status: "error", error: "Invalid webhook signature" },
        };
      }

      let secretBundle: ExternalAppSecretBundle;
      try {
        const key = resolveExternalAppEncryptionKey(encryptionKey);
        secretBundle = openExternalAppSecrets(
          appRow.encryptedSecrets,
          key,
          appRow.organizationId,
          appRow.id,
          appRow.secretsVersion,
        );
      } catch {
        return {
          status: 401,
          body: { status: "error", error: "Invalid webhook signature" },
        };
      }

      const normalizedHeaders = normalizeHeaders(input.headers);
      const verifiedWebhooks: ExternalInboundWebhookDefinition[] = [];
      for (const webhook of webhooks) {
        const secret = resolveVerifierSecret(webhook.verifier, secretBundle);
        const verification = verifyWebhookSignature(
          webhook.verifier,
          normalizedHeaders,
          input.rawBody,
          secret,
          nowMs,
        );
        if (verification.ok) {
          verifiedWebhooks.push(webhook);
        }
      }

      if (verifiedWebhooks.length === 0) {
        return {
          status: 401,
          body: { status: "error", error: "Invalid webhook signature" },
        };
      }

      let parsedBody: unknown;
      try {
        parsedBody = JSON.parse(input.rawBody.toString("utf8"));
      } catch {
        return {
          status: 400,
          body: { status: "error", error: "Invalid JSON payload" },
        };
      }
      if (
        parsedBody === null ||
        typeof parsedBody !== "object" ||
        Array.isArray(parsedBody)
      ) {
        return {
          status: 400,
          body: { status: "error", error: "Webhook body must be a JSON object" },
        };
      }

      let matchedWebhook: ExternalInboundWebhookDefinition | undefined;
      let matchedEvent: ExternalInboundWebhookEventDefinition | undefined;
      for (const webhook of verifiedWebhooks) {
        const rawEventType = extractWebhookPath(
          parsedBody,
          webhook.eventTypePath,
        );
        if (typeof rawEventType !== "string" || !rawEventType.trim()) {
          continue;
        }
        const eventTypeStr = rawEventType.trim();
        const foundEvent = webhook.events.find(
          (eventDef) => eventDef.externalEvent === eventTypeStr,
        );
        if (foundEvent) {
          matchedWebhook = webhook;
          matchedEvent = foundEvent;
          break;
        }
      }

      if (!matchedWebhook || !matchedEvent) {
        return {
          status: 202,
          body: { status: "ignored", reason: "unknown_event" },
        };
      }

      const outboxEventType = `ext.${appRow.slug}.${matchedEvent.eventSlug}`;

      // ADR 0072: Opt-in inbound webhook event allowlist.
      const enabledEvents = new Set(appRow.enabledWebhookEvents ?? []);
      const isEventEnabled =
        enabledEvents.has(matchedEvent.eventSlug) ||
        enabledEvents.has(matchedEvent.externalEvent) ||
        enabledEvents.has(outboxEventType);
      if (!isEventEnabled) {
        return {
          status: 202,
          body: { status: "ignored", reason: "event_not_enabled" },
        };
      }

      const deliveryKey = resolveDeliveryKey(
        matchedWebhook,
        normalizedHeaders,
        parsedBody,
        input.rawBody,
      );
      const extractedPayload = flattenWebhookPayload(
        parsedBody,
        matchedEvent.extract ?? {},
      );
      const baseUrl = resolveExternalAppBaseUrl(
        manifest,
        appRow.baseUrlOverride,
      );
      const linkUpdate = matchedEvent.updateLink
        ? resolveWebhookLinkUpdate(
            matchedEvent.updateLink,
            parsedBody,
            extractedPayload,
            baseUrl,
          )
        : null;

      // ADR 0072: Deterministic loop suppression.
      const originWorkspace =
        normalizedHeaders["x-owneverything-origin-workspace"]?.trim();
      const rawHopCount = normalizedHeaders["x-owneverything-hop-count"]?.trim();
      const parsedHopCount =
        rawHopCount !== undefined && rawHopCount !== ""
          ? Number(rawHopCount)
          : 0;
      const suppressionTargets = collectSuppressionTargets(
        matchedEvent,
        extractedPayload,
        linkUpdate,
      );

      let suppressionReason: string | null = null;
      if (originWorkspace && originWorkspace === appRow.organizationId) {
        suppressionReason = "origin_workspace";
      } else if (
        Number.isFinite(parsedHopCount) &&
        parsedHopCount >= MAX_INBOUND_WEBHOOK_HOPS
      ) {
        suppressionReason = "max_hops_exceeded";
      } else if (
        suppressionTargets.some((target) =>
          isOutboundSuppressed(
            appRow.organizationId,
            appRow.id,
            target.externalType,
            target.externalId,
            nowMs,
          ),
        )
      ) {
        suppressionReason = "outbound_echo";
      }

      if (suppressionReason) {
        await database.transaction(async (tx) => {
          await tx
            .insert(inboundWebhookDeliveries)
            .values({
              organizationId: appRow.organizationId,
              id: randomUUID(),
              appId: appRow.id,
              webhookId: matchedWebhook.id ?? null,
              deliveryKey,
              eventType: outboxEventType,
              status: "suppressed",
              receivedAt: new Date(nowMs),
            })
            .onConflictDoNothing({
              target: [
                inboundWebhookDeliveries.organizationId,
                inboundWebhookDeliveries.appId,
                inboundWebhookDeliveries.deliveryKey,
              ],
            });
        });
        return {
          status: 202,
          body: {
            status: "suppressed",
            reason: suppressionReason,
            deliveryKey,
          },
        };
      }

      // Idempotent deduplication + optional external link update + outbox publication in one transaction.
      const txResult = await database.transaction(async (tx) => {
        const inserted = await tx
          .insert(inboundWebhookDeliveries)
          .values({
            organizationId: appRow.organizationId,
            id: randomUUID(),
            appId: appRow.id,
            webhookId: matchedWebhook.id ?? null,
            deliveryKey,
            eventType: outboxEventType,
            status: "accepted",
            receivedAt: new Date(nowMs),
          })
          .onConflictDoNothing({
            target: [
              inboundWebhookDeliveries.organizationId,
              inboundWebhookDeliveries.appId,
              inboundWebhookDeliveries.deliveryKey,
            ],
          })
          .returning({ id: inboundWebhookDeliveries.id });

        if (inserted.length === 0) {
          return { duplicate: true as const };
        }

        if (linkUpdate) {
          const updateFields: Partial<typeof workspaceExternalLinks.$inferInsert> =
            {
              updatedAt: new Date(nowMs),
              ...(linkUpdate.title ? { title: linkUpdate.title } : {}),
              ...(linkUpdate.status !== undefined
                ? { status: linkUpdate.status }
                : {}),
              ...(linkUpdate.badgeTone
                ? { badgeTone: linkUpdate.badgeTone }
                : {}),
              ...(linkUpdate.deepLinkUrl
                ? { deepLinkUrl: linkUpdate.deepLinkUrl }
                : {}),
            };
          await tx
            .update(workspaceExternalLinks)
            .set(updateFields)
            .where(
              and(
                eq(
                  workspaceExternalLinks.organizationId,
                  appRow.organizationId,
                ),
                eq(workspaceExternalLinks.externalAppId, appRow.id),
                eq(
                  workspaceExternalLinks.externalType,
                  linkUpdate.externalType,
                ),
                eq(workspaceExternalLinks.externalId, linkUpdate.externalId),
                // A conditional update leaves a link in any other status alone.
                ...(linkUpdate.whenStatusIn
                  ? [
                      inArray(workspaceExternalLinks.status, [
                        ...linkUpdate.whenStatusIn,
                      ]),
                    ]
                  : []),
              ),
            );
        }

        await bus.publish(
          {
            id: randomUUID(),
            type: outboxEventType,
            aggregateId: deliveryKey,
            organizationId: appRow.organizationId,
            actor: {
              kind: "service",
              id: `remote-plugins.webhook:${appRow.slug}`,
            },
            occurredAt: new Date(nowMs).toISOString(),
            payload: extractedPayload,
          },
          { tx },
        );

        return { duplicate: false as const };
      });

      if (txResult.duplicate) {
        return {
          status: 200,
          body: { status: "duplicate", deliveryKey },
        };
      }

      return {
        status: 202,
        body: {
          status: "accepted",
          eventType: outboxEventType,
          deliveryKey,
        },
      };
    },
  };
}
