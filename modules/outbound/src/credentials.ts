import {
  openSecret,
  resolveWorkspaceEncryptionKey,
  sealSecret,
} from "@owneverything/core";

export const OUTBOUND_ENCRYPTION_KEY_ENV = "OWNEVERYTHING_OUTBOUND_ENCRYPTION_KEY";
export const OUTBOUND_HKDF_INFO = "owneverything:outbound:mailbox-secrets:v1";

/**
 * Resolves a 32-byte AES-256-GCM key for outbound mailbox provider secrets
 * from an explicit key, `OWNEVERYTHING_OUTBOUND_ENCRYPTION_KEY`, or HKDF-SHA256
 * derived from `OWNEVERYTHING_AUTH_SECRET`.
 */
export function resolveOutboundEncryptionKey(explicitKey?: string): Buffer {
  return resolveWorkspaceEncryptionKey({
    ...(explicitKey !== undefined ? { explicitKey } : {}),
    envNames: [OUTBOUND_ENCRYPTION_KEY_ENV],
    hkdfInfo: OUTBOUND_HKDF_INFO,
    label: "Outbound",
  });
}

export function sealMailboxApiKey(
  apiKey: string,
  key: Buffer,
  organizationId: string,
  mailboxId: string,
  credentialVersion: number,
): string {
  return sealSecret(apiKey, key, [organizationId, mailboxId, credentialVersion]);
}

export function openMailboxApiKey(
  sealed: string,
  key: Buffer,
  organizationId: string,
  mailboxId: string,
  credentialVersion: number,
): string {
  return openSecret(
    sealed,
    key,
    [organizationId, mailboxId, credentialVersion],
    "Outbound mailbox credential unavailable",
  );
}
