import {
  openSecret,
  parseEncryptionKey,
  sealSecret,
} from "@owneverything/core";

/** One deployment key, supplied explicitly by the host; never stored alongside ciphertext. */
export function credentialKey(value: string): Buffer {
  return parseEncryptionKey(value, "Agent encryption");
}

export function sealCredential(
  value: string,
  key: Buffer,
  organizationId: string,
  id: string,
  version: number,
): string {
  return sealSecret(value, key, [organizationId, id, version]);
}

export function openCredential(
  value: string,
  key: Buffer,
  organizationId: string,
  id: string,
  version: number,
): string {
  return openSecret(
    value,
    key,
    [organizationId, id, version],
    "Agent credential unavailable",
  );
}
