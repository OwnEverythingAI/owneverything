import {
  openSecret,
  openSecretRecord,
  resolveWorkspaceEncryptionKey,
  sealSecret,
  sealSecretRecord,
} from "@owneverything/core";

const STUDIO_CREDENTIALS_HKDF_INFO = "owneverything:studio:credentials:v1";

export function resolveStudioEncryptionKey(explicitKey?: string): Buffer {
  return resolveWorkspaceEncryptionKey({
    ...(explicitKey !== undefined ? { explicitKey } : {}),
    envNames: [
      "OWNEVERYTHING_STUDIO_ENCRYPTION_KEY",
      "OWNEVERYTHING_APP_ENCRYPTION_KEY",
    ],
    hkdfInfo: STUDIO_CREDENTIALS_HKDF_INFO,
    label: "Studio",
  });
}

export function sealStudioConnectionCredentials(
  credentials: Readonly<Record<string, string>>,
  key: Buffer,
  aad: {
    readonly organizationId: string;
    readonly connectionId: string;
    readonly secretVersion: number;
  },
): string {
  return sealSecretRecord(credentials, key, [
    "studio-connection",
    aad.organizationId,
    aad.connectionId,
    aad.secretVersion,
  ]);
}

export function openStudioConnectionCredentials(
  sealed: string,
  key: Buffer,
  aad: {
    readonly organizationId: string;
    readonly connectionId: string;
    readonly secretVersion: number;
  },
): Record<string, string> {
  return openSecretRecord(
    sealed,
    key,
    [
      "studio-connection",
      aad.organizationId,
      aad.connectionId,
      aad.secretVersion,
    ],
    "Studio publisher credentials could not be decrypted",
  );
}

export function sealStudioAttemptCheckpoint(
  checkpoint: Readonly<Record<string, unknown>>,
  key: Buffer,
  aad: {
    readonly organizationId: string;
    readonly publicationId: string;
    readonly attemptId: string;
  },
): string {
  return sealSecret(JSON.stringify(checkpoint), key, [
    "studio-attempt-checkpoint",
    aad.organizationId,
    aad.publicationId,
    aad.attemptId,
  ]);
}

export function openStudioAttemptCheckpoint(
  sealed: string,
  key: Buffer,
  aad: {
    readonly organizationId: string;
    readonly publicationId: string;
    readonly attemptId: string;
  },
): Record<string, unknown> {
  const raw = openSecret(
    sealed,
    key,
    [
      "studio-attempt-checkpoint",
      aad.organizationId,
      aad.publicationId,
      aad.attemptId,
    ],
    "Studio publication attempt checkpoint could not be decrypted",
  );
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {};
  }
  return parsed as Record<string, unknown>;
}
