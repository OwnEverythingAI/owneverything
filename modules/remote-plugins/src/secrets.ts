import { randomBytes } from "node:crypto";
import { z } from "zod";
import {
  ActionError,
  openSecret,
  parseEncryptionKey,
  resolveAppEncryptionKey,
  sealSecret,
} from "@owneverything/core";

export const ExternalAppSecretBundle = z.strictObject({
  webhookSecret: z.string().optional(),
  setupSecrets: z.record(z.string(), z.string()).default({}),
});
export type ExternalAppSecretBundle = z.infer<typeof ExternalAppSecretBundle>;

/**
 * Resolve AES-256-GCM key in order:
 * explicit config -> OWNEVERYTHING_REMOTE_PLUGINS_ENCRYPTION_KEY ->
 * OWNEVERYTHING_APP_ENCRYPTION_KEY -> OWNEVERYTHING_AGENT_ENCRYPTION_KEY ->
 * resolveAppEncryptionKey() (OWNEVERYTHING_AUTH_SECRET HKDF fallback).
 */
export function resolveExternalAppEncryptionKey(explicitKey?: string): Buffer {
  const candidates = [
    explicitKey,
    process.env["OWNEVERYTHING_REMOTE_PLUGINS_ENCRYPTION_KEY"],
    process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"],
    process.env["OWNEVERYTHING_AGENT_ENCRYPTION_KEY"],
  ];
  for (const candidate of candidates) {
    const trimmed = candidate?.trim();
    if (trimmed) {
      return parseEncryptionKey(trimmed, "External app encryption");
    }
  }
  return resolveAppEncryptionKey();
}

export function generateWebhookSecret(): string {
  return `whsec_${randomBytes(32).toString("base64url")}`;
}

export function sealExternalAppSecrets(
  bundle: ExternalAppSecretBundle,
  key: Buffer,
  organizationId: string,
  appRowId: string,
  version: number,
): string {
  return sealSecret(JSON.stringify(bundle), key, [
    organizationId,
    appRowId,
    version,
  ]);
}

export function openExternalAppSecrets(
  sealed: string,
  key: Buffer,
  organizationId: string,
  appRowId: string,
  version: number,
): ExternalAppSecretBundle {
  const plaintext = openSecret(
    sealed,
    key,
    [organizationId, appRowId, version],
    "External app secrets could not be decrypted",
  );
  try {
    return ExternalAppSecretBundle.parse(JSON.parse(plaintext));
  } catch {
    throw new ActionError(
      "INVALID_INPUT",
      "External app secrets could not be decrypted",
    );
  }
}
