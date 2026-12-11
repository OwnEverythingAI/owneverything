import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Standard Webhooks signatures, the scheme Svix delivers with
 * (https://www.standardwebhooks.com, https://docs.svix.com/receiving/verifying-payloads/how-manual).
 *
 * The sender signs `<id>.<timestamp>.<raw body>` with HMAC-SHA256. The key is
 * the base64 text after the secret's `whsec_` prefix. The signature header is
 * a space-delimited list of `v1,<base64>` entries, so a sender can rotate
 * secrets; one match is enough. Verify against the exact bytes received,
 * before any parsing.
 */

/** How far a delivery timestamp may drift from this server's clock. */
export const STANDARD_WEBHOOK_TOLERANCE_SECONDS = 300;

const SECRET_PREFIX = "whsec_";
const ID = /^[\x21-\x7e]{1,256}$/;
const TIMESTAMP = /^\d{1,12}$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** The signing key bytes, or null when the secret is not usable base64. */
function keyOf(secret: string): Buffer | null {
  const text = secret.startsWith(SECRET_PREFIX)
    ? secret.slice(SECRET_PREFIX.length)
    : secret;
  if (!BASE64.test(text)) return null;
  const key = Buffer.from(text, "base64");
  return key.length > 0 ? key : null;
}

function digest(
  key: Buffer,
  id: string,
  timestampSeconds: string,
  rawBody: string | Uint8Array,
): Buffer {
  return createHmac("sha256", key)
    .update(`${id}.${timestampSeconds}.`)
    .update(rawBody)
    .digest();
}

/** The `v1,<base64>` signature a sender computes. Throws on an unusable secret. */
export function signStandardWebhook(
  secret: string,
  id: string,
  timestampSeconds: string,
  rawBody: string | Uint8Array,
): string {
  const key = keyOf(secret);
  if (!key) throw new Error("Webhook secret must be base64, optionally prefixed whsec_");
  return `v1,${digest(key, id, timestampSeconds, rawBody).toString("base64")}`;
}

export interface VerifyStandardWebhook {
  /** `whsec_` followed by base64, or the bare base64 key. */
  secret: string;
  /** The `svix-id` or `webhook-id` header as received. */
  id: string | null | undefined;
  /** The `svix-timestamp` or `webhook-timestamp` header: unix seconds. */
  timestamp: string | null | undefined;
  /** The `svix-signature` or `webhook-signature` header as received. */
  signature: string | null | undefined;
  rawBody: string | Uint8Array;
  nowMs?: number;
  toleranceSeconds?: number;
}

/**
 * True only when one `v1` signature in the header was made with `secret` over
 * this ID, timestamp and body, and the timestamp is inside the replay window.
 * A missing or malformed secret, header or timestamp never verifies. The
 * comparison is constant time.
 */
export function verifyStandardWebhook(input: VerifyStandardWebhook): boolean {
  const id = input.id ?? "";
  const timestamp = input.timestamp ?? "";
  const signature = input.signature ?? "";
  if (!ID.test(id) || !TIMESTAMP.test(timestamp) || !signature) return false;
  if (signature.length > 4096) return false;
  const key = keyOf(input.secret);
  if (!key) return false;
  const nowMs = input.nowMs ?? Date.now();
  const tolerance = input.toleranceSeconds ?? STANDARD_WEBHOOK_TOLERANCE_SECONDS;
  if (Math.abs(nowMs / 1000 - Number(timestamp)) > tolerance) return false;
  const expected = digest(key, id, timestamp, input.rawBody);
  let verified = false;
  for (const entry of signature.split(" ")) {
    const comma = entry.indexOf(",");
    if (comma <= 0 || entry.slice(0, comma) !== "v1") continue;
    const encoded = entry.slice(comma + 1);
    if (!BASE64.test(encoded)) continue;
    const candidate = Buffer.from(encoded, "base64");
    // Compare every candidate so timing does not reveal which entry matched.
    if (
      candidate.length === expected.length &&
      timingSafeEqual(candidate, expected)
    )
      verified = true;
  }
  return verified;
}
