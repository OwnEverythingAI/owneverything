import { randomBytes } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  openSecret,
  parseEncryptionKey,
  resolveAppEncryptionKey,
  sealSecret,
  type DbExecutor,
} from "@owneverything/core";
import { sources } from "./schema.ts";
import type { StoredAlertSecrets } from "./webhook.ts";

/**
 * Resolve the AES-256-GCM key that seals alert source secrets (ADR 0079), in
 * order: an explicit key, `OWNEVERYTHING_OPS_ENCRYPTION_KEY`,
 * `OWNEVERYTHING_APP_ENCRYPTION_KEY`, then the key derived from
 * `OWNEVERYTHING_AUTH_SECRET`. Throws when none is configured.
 */
export function resolveOpsEncryptionKey(explicitKey?: string): Buffer {
  for (const candidate of [
    explicitKey,
    process.env["OWNEVERYTHING_OPS_ENCRYPTION_KEY"],
  ]) {
    const trimmed = candidate?.trim();
    if (trimmed) return parseEncryptionKey(trimmed, "Alert source encryption");
  }
  return resolveAppEncryptionKey();
}

/**
 * Whether this host can seal a secret at all. Lets `ops.source.create` register
 * a source without a stored secret on a composition that has no key, while a
 * malformed key still fails loudly in `resolveOpsEncryptionKey`.
 */
export function opsEncryptionConfigured(): boolean {
  return [
    "OWNEVERYTHING_OPS_ENCRYPTION_KEY",
    "OWNEVERYTHING_APP_ENCRYPTION_KEY",
    "OWNEVERYTHING_AUTH_SECRET",
  ].some((name) => Boolean(process.env[name]?.trim()));
}

/** A new signing secret: 32 random bytes, prefixed so secret scanners can recognize it. */
export function generateSourceSecret(): string {
  return `oeops_${randomBytes(32).toString("base64url")}`;
}

/**
 * The sealed value is bound to its workspace, source row and secret version,
 * so ciphertext copied onto another source, or kept from before a rotation,
 * does not open.
 */
const binding = (organizationId: string, sourceId: string, version: number) =>
  ["ops.source", organizationId, sourceId, version] as const;

export function sealSourceSecret(
  secret: string,
  key: Buffer,
  organizationId: string,
  sourceId: string,
  version: number,
): string {
  return sealSecret(secret, key, binding(organizationId, sourceId, version));
}

export function openSourceSecret(
  sealed: string,
  key: Buffer,
  organizationId: string,
  sourceId: string,
  version: number,
): string {
  return openSecret(
    sealed,
    key,
    binding(organizationId, sourceId, version),
    "Alert source secret could not be decrypted",
  );
}

/**
 * Stored signing secrets for one workspace, for the webhook adapter. It reads
 * the sealed column to verify a request and writes nothing (ADR 0023 rule 5).
 * The secret is returned to the caller only.
 *
 * `none` means the key is unknown or its source has no stored secret, and the
 * adapter may then consult host configuration. `unreadable` means a sealed
 * secret is present but did not open (the encryption key is missing or
 * changed, or the value was moved from another row). The adapter refuses
 * those deliveries and never consults host configuration for them.
 */
export function storedSourceSecrets(
  db: DbExecutor,
  organizationId: string,
  encryptionKey?: string,
): StoredAlertSecrets {
  return {
    organizationId,
    async secret(sourceKey) {
      const [row] = await db
        .select({
          id: sources.id,
          encryptedSecret: sources.encryptedSecret,
          secretVersion: sources.secretVersion,
        })
        .from(sources)
        .where(
          and(
            eq(sources.organizationId, organizationId),
            eq(sources.key, sourceKey),
          ),
        )
        .limit(1);
      if (!row?.encryptedSecret) return { status: "none" };
      try {
        return {
          status: "stored",
          secret: openSourceSecret(
            row.encryptedSecret,
            resolveOpsEncryptionKey(encryptionKey),
            organizationId,
            row.id,
            row.secretVersion,
          ),
        };
      } catch {
        return { status: "unreadable" };
      }
    },
  };
}
