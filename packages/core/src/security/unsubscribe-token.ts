import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { SuppressionMatchKind, SuppressionScope } from "@owneverything/contracts";

const VERSION_ID_PATTERN = /^v[1-9]\d*$/;
const KEY_BYTES_PATTERN = /^[A-Za-z0-9_-]+={0,2}$/;
const TOKEN_PART_PATTERN = /^[A-Za-z0-9_-]+$/;

const EMAIL_LOCAL_PATTERN = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/;
const DOMAIN_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function isValidSuppressionDomain(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  if (normalized.length < 3 || normalized.length > 253) return false;
  if (normalized.includes("..") || !normalized.includes(".")) return false;
  const labels = normalized.split(".");
  if (labels.length < 2) return false;
  return labels.every((label) => DOMAIN_LABEL_PATTERN.test(label));
}

export function isValidSuppressionEmail(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  if (normalized.length < 3 || normalized.length > 320) return false;
  const atIndex = normalized.indexOf("@");
  if (atIndex <= 0 || atIndex !== normalized.lastIndexOf("@")) return false;
  const local = normalized.slice(0, atIndex);
  const domain = normalized.slice(atIndex + 1);
  if (local.length > 64 || !EMAIL_LOCAL_PATTERN.test(local)) return false;
  if (local.startsWith(".") || local.endsWith(".") || local.includes("..")) {
    return false;
  }
  return isValidSuppressionDomain(domain);
}

export function normalizeSuppressionTarget(
  target: string,
  kind: "address" | "domain",
): string | null {
  const trimmed = target.trim().toLowerCase();
  if (kind === "address") {
    return isValidSuppressionEmail(trimmed) ? trimmed : null;
  }
  const domain = trimmed.replace(/^\.+|\.+$/g, "");
  return isValidSuppressionDomain(domain) ? domain : null;
}

export const UnsubscribeTokenClaims = z
  .strictObject({
    v: z.literal(1),
    org: z.string().min(1).max(200),
    sub: z.string().min(1).max(320),
    kind: SuppressionMatchKind,
    scope: SuppressionScope,
    cid: z.string().min(1).max(200).optional(),
    iat: z.number().int().nonnegative(),
  })
  .superRefine((claims, ctx) => {
    const normalized = normalizeSuppressionTarget(claims.sub, claims.kind);
    if (!normalized || normalized !== claims.sub) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Invalid normalized suppression subject",
        path: ["sub"],
      });
    }
  });

export type UnsubscribeTokenClaims = z.infer<typeof UnsubscribeTokenClaims>;

export interface ParsedUnsubscribeSecretRing {
  readonly activeVersion: string;
  readonly activeKey: Buffer;
  readonly keysByVersion: ReadonlyMap<string, Buffer>;
}

/**
 * Parses `OWNEVERYTHING_UNSUBSCRIBE_SECRET` in `"v1:<b64url>"` or
 * `"v2:<new>,v1:<old>"` format. The first entry is the active signing key;
 * all entries are indexed by version for zero-downtime key rotation.
 */
export function parseUnsubscribeSecrets(
  raw: string | undefined,
): ParsedUnsubscribeSecretRing | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;

  const keysByVersion = new Map<string, Buffer>();
  let activeVersion: string | null = null;
  let activeKey: Buffer | null = null;

  for (const rawEntry of trimmed.split(",")) {
    const entry = rawEntry.trim();
    if (!entry) return null;
    const colon = entry.indexOf(":");
    if (colon <= 0) return null;
    const version = entry.slice(0, colon).trim();
    const encoded = entry.slice(colon + 1).trim();
    if (!VERSION_ID_PATTERN.test(version) || !KEY_BYTES_PATTERN.test(encoded)) {
      return null;
    }
    const key = Buffer.from(encoded, "base64url");
    if (key.length !== 32) return null;
    if (keysByVersion.has(version)) return null;
    keysByVersion.set(version, key);
    if (activeVersion === null) {
      activeVersion = version;
      activeKey = key;
    }
  }

  if (!activeVersion || !activeKey) return null;
  return {
    activeVersion,
    activeKey,
    keysByVersion,
  };
}

function computeUnsubscribeSignature(
  key: Buffer,
  version: string,
  payloadB64Url: string,
): Buffer {
  return createHmac("sha256", key)
    .update(`owneverything:unsubscribe:v1.${version}.${payloadB64Url}`)
    .digest();
}

export interface SignUnsubscribeTokenInput {
  readonly organizationId: string;
  readonly subject: string;
  readonly kind?: "address" | "domain";
  readonly scope?: "marketing_all" | "broadcast" | "outbound";
  readonly campaignId?: string;
  readonly issuedAtSeconds?: number;
}

export function signUnsubscribeToken(
  input: SignUnsubscribeTokenInput,
  secretEnv: string | undefined = process.env["OWNEVERYTHING_UNSUBSCRIBE_SECRET"],
): string {
  const ring = parseUnsubscribeSecrets(secretEnv);
  if (!ring) {
    throw new Error("OWNEVERYTHING_UNSUBSCRIBE_SECRET is not configured");
  }
  const kind = input.kind ?? "address";
  const normalizedSubject = normalizeSuppressionTarget(input.subject, kind);
  if (!normalizedSubject) {
    throw new Error(`Invalid unsubscribe ${kind} subject`);
  }
  const claims = UnsubscribeTokenClaims.parse({
    v: 1,
    org: input.organizationId,
    sub: normalizedSubject,
    kind,
    scope: input.scope ?? "marketing_all",
    ...(input.campaignId ? { cid: input.campaignId } : {}),
    iat: input.issuedAtSeconds ?? Math.floor(Date.now() / 1000),
  });
  const payloadB64Url = Buffer.from(JSON.stringify(claims), "utf8").toString(
    "base64url",
  );
  const sigB64Url = computeUnsubscribeSignature(
    ring.activeKey,
    ring.activeVersion,
    payloadB64Url,
  ).toString("base64url");
  return `${ring.activeVersion}.${payloadB64Url}.${sigB64Url}`;
}

export type VerifyUnsubscribeTokenResult =
  | { readonly ok: true; readonly version: string; readonly claims: UnsubscribeTokenClaims }
  | { readonly ok: false; readonly reason: string };

export function verifyUnsubscribeToken(
  token: string,
  options: {
    readonly expectedOrganizationId: string;
    readonly secretEnv?: string | undefined;
  },
): VerifyUnsubscribeTokenResult {
  const ring = parseUnsubscribeSecrets(
    options.secretEnv ?? process.env["OWNEVERYTHING_UNSUBSCRIBE_SECRET"],
  );
  if (!ring) {
    return { ok: false, reason: "Unsubscribe secret is not configured" };
  }

  const parts = token.trim().split(".");
  if (parts.length !== 3) {
    return { ok: false, reason: "Malformed unsubscribe token" };
  }
  const [version, payloadB64Url, sigB64Url] = parts;
  if (
    !version ||
    !payloadB64Url ||
    !sigB64Url ||
    !VERSION_ID_PATTERN.test(version) ||
    !TOKEN_PART_PATTERN.test(payloadB64Url) ||
    !TOKEN_PART_PATTERN.test(sigB64Url)
  ) {
    return { ok: false, reason: "Malformed unsubscribe token" };
  }

  const key = ring.keysByVersion.get(version);
  if (!key) {
    return { ok: false, reason: "Unknown unsubscribe token key version" };
  }

  const actualSig = Buffer.from(sigB64Url, "base64url");
  if (actualSig.toString("base64url") !== sigB64Url) {
    return { ok: false, reason: "Malformed unsubscribe token" };
  }
  const expectedSig = computeUnsubscribeSignature(key, version, payloadB64Url);
  if (
    actualSig.length !== expectedSig.length ||
    !timingSafeEqual(actualSig, expectedSig)
  ) {
    return { ok: false, reason: "Invalid unsubscribe token signature" };
  }

  const payloadBytes = Buffer.from(payloadB64Url, "base64url");
  if (payloadBytes.toString("base64url") !== payloadB64Url) {
    return { ok: false, reason: "Malformed unsubscribe token" };
  }

  let rawJson: unknown;
  try {
    rawJson = JSON.parse(payloadBytes.toString("utf8"));
  } catch {
    return { ok: false, reason: "Invalid unsubscribe token payload" };
  }

  const parsed = UnsubscribeTokenClaims.safeParse(rawJson);
  if (!parsed.success) {
    return { ok: false, reason: "Invalid unsubscribe token claims" };
  }

  if (parsed.data.org !== options.expectedOrganizationId) {
    return { ok: false, reason: "Unsubscribe token tenant mismatch" };
  }

  return {
    ok: true,
    version,
    claims: parsed.data,
  };
}
