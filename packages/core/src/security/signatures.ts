import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Timestamped HMAC-SHA256 request signatures of the form
 * `<scheme>=<hex>` over `<scheme>:<unix seconds>:<raw body>`.
 *
 * `v0` is the scheme Slack signs its requests with. `v1` is the scheme a
 * scheduler uses for `POST /api/internal/tick` (ADR 0063). Both are verified
 * against the exact bytes received, before any parsing.
 */
export type TimestampedHmacScheme = "v0" | "v1";

/** How far a request timestamp may drift from this server's clock. */
export const DEFAULT_SIGNATURE_SKEW_SECONDS = 300;

const SIGNATURE = /^(v0|v1)=[a-f0-9]{64}$/;
const V2_SIGNATURE = /^v2=[a-f0-9]{64}$/;
const TIMESTAMP = /^\d{10}$/;

export function signTimestampedHmac(
  scheme: TimestampedHmacScheme,
  secret: string,
  timestampSeconds: string,
  rawBody: string | Uint8Array,
): string {
  return `${scheme}=${createHmac("sha256", secret)
    .update(`${scheme}:${timestampSeconds}:`)
    .update(rawBody)
    .digest("hex")}`;
}

export function signContextTimestampedHmac(
  context: string,
  secret: string,
  timestampSeconds: string,
  rawBody: string | Uint8Array,
): string {
  return `v2=${createHmac("sha256", secret)
    .update(`v2:${context}:${timestampSeconds}:`)
    .update(rawBody)
    .digest("hex")}`;
}

export interface VerifyTimestampedHmac {
  scheme: TimestampedHmacScheme;
  secret: string;
  /** The timestamp header as received: ten decimal digits of unix seconds. */
  timestamp: string | null | undefined;
  /** The signature header as received. */
  signature: string | null | undefined;
  rawBody: string | Uint8Array;
  nowMs?: number;
  maxSkewSeconds?: number;
}

export interface VerifyContextTimestampedHmac {
  context: string;
  secret: string;
  timestamp: string | null | undefined;
  signature: string | null | undefined;
  rawBody: string | Uint8Array;
  nowMs?: number;
  maxSkewSeconds?: number;
}

/**
 * True only for a well-formed signature made with `secret` over a timestamp
 * inside the replay window. An empty secret never verifies. The comparison is
 * constant time.
 */
export function verifyTimestampedHmac(input: VerifyTimestampedHmac): boolean {
  const timestamp = input.timestamp ?? "";
  const signature = input.signature ?? "";
  if (!input.secret || !TIMESTAMP.test(timestamp) || !SIGNATURE.test(signature))
    return false;
  if (!signature.startsWith(`${input.scheme}=`)) return false;
  const nowMs = input.nowMs ?? Date.now();
  const maxSkew = input.maxSkewSeconds ?? DEFAULT_SIGNATURE_SKEW_SECONDS;
  if (Math.abs(nowMs / 1000 - Number(timestamp)) > maxSkew) return false;
  const expected = signTimestampedHmac(
    input.scheme,
    input.secret,
    timestamp,
    input.rawBody,
  );
  return timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
}

/**
 * Verifies a domain-separated `v2=<hex>` signature over
 * `v2:<context>:<unix seconds>:<raw body>`.
 */
export function verifyContextTimestampedHmac(
  input: VerifyContextTimestampedHmac,
): boolean {
  const timestamp = input.timestamp ?? "";
  const signature = input.signature ?? "";
  if (
    !input.context ||
    !input.secret ||
    !TIMESTAMP.test(timestamp) ||
    !V2_SIGNATURE.test(signature)
  ) {
    return false;
  }
  const nowMs = input.nowMs ?? Date.now();
  const maxSkew = input.maxSkewSeconds ?? DEFAULT_SIGNATURE_SKEW_SECONDS;
  if (Math.abs(nowMs / 1000 - Number(timestamp)) > maxSkew) return false;
  const expected = signContextTimestampedHmac(
    input.context,
    input.secret,
    timestamp,
    input.rawBody,
  );
  return timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
}
