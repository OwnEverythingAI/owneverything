import { hkdfSync } from "node:crypto";
import {
  ActionError,
  openSecret,
  parseEncryptionKey,
  sealSecret,
} from "@owneverything/core";

export const BROADCASTS_ENCRYPTION_ENV =
  "OWNEVERYTHING_BROADCASTS_ENCRYPTION_KEY";
export const BROADCASTS_ENCRYPTION_HKDF_INFO =
  "owneverything:broadcasts:credentials:v1";

export type BroadcastSecretKind = "api_key" | "webhook_secret";

export { openSecret, sealSecret };

/** Validates and decodes an explicit 32-byte base64-encoded Broadcasts encryption key. */
export function parseBroadcastsEncryptionKey(value: string): Buffer {
  return parseEncryptionKey(value, "Broadcasts encryption");
}

function deriveHkdfKey(ikm: Buffer): Buffer {
  return Buffer.from(
    hkdfSync(
      "sha256",
      ikm,
      Buffer.alloc(0),
      Buffer.from(BROADCASTS_ENCRYPTION_HKDF_INFO, "utf8"),
      32,
    ),
  );
}

/**
 * Resolves the 32-byte AES-256-GCM key for Broadcasts sender credentials from
 * an explicit key, `OWNEVERYTHING_BROADCASTS_ENCRYPTION_KEY`, or HKDF-SHA256
 * derived from `OWNEVERYTHING_APP_ENCRYPTION_KEY` -> `OWNEVERYTHING_AUTH_SECRET`.
 */
export function resolveBroadcastsEncryptionKey(
  explicitKey?: string,
  env: NodeJS.ProcessEnv = process.env,
): Buffer {
  if (explicitKey !== undefined) {
    return parseBroadcastsEncryptionKey(explicitKey);
  }
  const explicitEnv = env[BROADCASTS_ENCRYPTION_ENV]?.trim();
  if (explicitEnv) {
    return parseBroadcastsEncryptionKey(explicitEnv);
  }
  const appKey = env["OWNEVERYTHING_APP_ENCRYPTION_KEY"]?.trim();
  if (appKey) {
    return deriveHkdfKey(parseEncryptionKey(appKey, "App encryption"));
  }
  const authSecret = env["OWNEVERYTHING_AUTH_SECRET"]?.trim();
  if (authSecret) {
    return deriveHkdfKey(Buffer.from(authSecret, "utf8"));
  }
  throw new ActionError(
    "INVALID_INPUT",
    "Broadcasts encryption is not configured",
  );
}

function buildSenderSecretAad(
  organizationId: string,
  senderId: string,
  credentialVersion: number,
  kind?: BroadcastSecretKind,
): readonly (string | number)[] {
  return kind
    ? [organizationId, senderId, credentialVersion, kind]
    : [organizationId, senderId, credentialVersion];
}

/** Seals a broadcast sender API key or webhook secret with tenant- and version-bound AAD. */
export function sealSenderSecret(
  plaintext: string,
  key: Buffer,
  organizationId: string,
  senderId: string,
  credentialVersion: number,
  kind?: BroadcastSecretKind,
): string {
  return sealSecret(
    plaintext,
    key,
    buildSenderSecretAad(organizationId, senderId, credentialVersion, kind),
  );
}

/** Opens a sealed broadcast sender API key or webhook secret, failing closed on AAD or tag mismatch. */
export function openSenderSecret(
  sealed: string,
  key: Buffer,
  organizationId: string,
  senderId: string,
  credentialVersion: number,
  kind?: BroadcastSecretKind,
): string {
  return openSecret(
    sealed,
    key,
    buildSenderSecretAad(organizationId, senderId, credentialVersion, kind),
    "Broadcast sender credential unavailable",
  );
}
