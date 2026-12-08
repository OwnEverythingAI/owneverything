import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
} from "node:crypto";
import { z } from "zod";
import { ActionError } from "../actions/registry.ts";

/** Validates and decodes a 32-byte base64-encoded AES-256-GCM encryption key. */
export function parseEncryptionKey(
  value: string,
  label = "Encryption",
): Buffer {
  if (!/^[A-Za-z0-9+/]{43}=$/.test(value)) {
    throw new ActionError(
      "INVALID_INPUT",
      `${label} key must be 32 base64-encoded bytes`,
    );
  }
  const key = Buffer.from(value, "base64");
  if (key.length !== 32) {
    throw new ActionError(
      "INVALID_INPUT",
      `${label} key must be 32 base64-encoded bytes`,
    );
  }
  return key;
}

/**
 * Resolves a 32-byte AES-256-GCM key from an explicit value, an ordered list
 * of environment variables, or HKDF-SHA256 derived from `OWNEVERYTHING_AUTH_SECRET`.
 */
export function resolveWorkspaceEncryptionKey(options: {
  explicitKey?: string;
  envNames?: readonly string[];
  hkdfInfo: string;
  label?: string;
}): Buffer {
  const label = options.label ?? "Secret";
  if (options.explicitKey !== undefined) {
    return parseEncryptionKey(options.explicitKey, `${label} encryption`);
  }
  for (const envName of options.envNames ?? []) {
    const candidate = process.env[envName]?.trim();
    if (candidate) {
      return parseEncryptionKey(candidate, `${label} encryption`);
    }
  }
  const authSecret = process.env["OWNEVERYTHING_AUTH_SECRET"];
  if (authSecret && authSecret.trim().length > 0) {
    return Buffer.from(
      hkdfSync(
        "sha256",
        Buffer.from(authSecret, "utf8"),
        Buffer.alloc(0),
        Buffer.from(options.hkdfInfo, "utf8"),
        32,
      ),
    );
  }
  throw new ActionError(
    "INVALID_INPUT",
    `${label} encryption is not configured`,
  );
}

/** Seals a UTF-8 plaintext secret using AES-256-GCM with JSON-encoded AAD. */
export function sealSecret(
  plaintext: string,
  key: Buffer,
  aadParts: readonly (string | number)[],
): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(JSON.stringify(aadParts)));
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  return [iv, cipher.getAuthTag(), ciphertext]
    .map((part) => part.toString("base64"))
    .join(".");
}

/** Decrypts and authenticates an AES-256-GCM sealed payload (`iv.tag.ciphertext`). */
export function openSecret(
  sealed: string,
  key: Buffer,
  aadParts: readonly (string | number)[],
  errorMessage = "Credential unavailable",
): string {
  const parts = sealed.split(".");
  if (parts.length !== 3) {
    throw new ActionError("INVALID_INPUT", errorMessage);
  }
  const [ivB64, tagB64, ciphertextB64] = parts;
  if (!ivB64 || !tagB64 || !ciphertextB64) {
    throw new ActionError("INVALID_INPUT", errorMessage);
  }
  const iv = Buffer.from(ivB64, "base64");
  const tag = Buffer.from(tagB64, "base64");
  const ciphertext = Buffer.from(ciphertextB64, "base64");
  if (iv.length !== 12 || tag.length !== 16) {
    throw new ActionError("INVALID_INPUT", errorMessage);
  }
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    decipher.setAAD(Buffer.from(JSON.stringify(aadParts)));
    return Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    throw new ActionError("INVALID_INPUT", errorMessage);
  }
}

/** Seals a string-valued secret record using AES-256-GCM with JSON-encoded AAD. */
export function sealSecretRecord(
  secrets: Readonly<Record<string, string>>,
  key: Buffer,
  aadParts: readonly (string | number)[],
): string {
  return sealSecret(JSON.stringify(secrets), key, aadParts);
}

/** Decrypts and validates a string-valued secret record sealed with `sealSecretRecord`. */
export function openSecretRecord(
  sealed: string,
  key: Buffer,
  aadParts: readonly (string | number)[],
  errorMessage = "Secrets could not be decrypted",
): Record<string, string> {
  const plaintext = openSecret(sealed, key, aadParts, errorMessage);
  try {
    return z.record(z.string(), z.string()).parse(JSON.parse(plaintext));
  } catch {
    throw new ActionError("INVALID_INPUT", errorMessage);
  }
}
