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
 * A source without a stored secret, an unknown key, a missing encryption key
 * and a value that does not open all return null: the adapter answers each the
 * same way as a bad signature. The secret is returned to the caller only.
 */
export function storedSourceSecrets(
  db: DbExecutor,
  organizationId: string,
  encryptionKey?: string,
) {
  return {
    organizationId,
    async secret(sourceKey: string): Promise<string | null> {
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
      if (!row?.encryptedSecret) return null;
      try {
        return openSourceSecret(
          row.encryptedSecret,
          resolveOpsEncryptionKey(encryptionKey),
          organizationId,
          row.id,
          row.secretVersion,
        );
      } catch {
        return null;
      }
    },
  };
}
