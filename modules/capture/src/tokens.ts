import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { CaptureTokenString } from "@owneverything/contracts";

export const DEFAULT_DOI_TTL_SECONDS = 86_400;

export function truncateToWholeSecond(ms: number): {
  expiresUnix: number;
  expiresAt: Date;
} {
  const expiresUnix = Math.floor(ms / 1000);
  return {
    expiresUnix,
    expiresAt: new Date(expiresUnix * 1000),
  };
}

export function hashDoiToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function signDoiToken(params: {
  tokenSecret: string;
  organizationId: string;
  formSlug: string;
  tokenId: string;
  expiresUnix: number;
}): string {
  const payload = `${params.organizationId}:${params.formSlug}:${params.tokenId}:${params.expiresUnix}`;
  const sig = createHmac("sha256", params.tokenSecret)
    .update(payload)
    .digest("hex");
  return `v1.${params.tokenId}.${params.expiresUnix}.${sig}`;
}

export function parseAndVerifyDoiToken(params: {
  tokenSecret: string;
  organizationId: string;
  formSlug: string;
  token: string;
}): { tokenId: string; expiresUnix: number; tokenHash: string } | null {
  const parsed = CaptureTokenString.safeParse(params.token);
  if (!parsed.success) return null;
  const parts = parsed.data.split(".");
  if (parts.length !== 4) return null;
  const [, tokenId, expiresUnixRaw, sigHex] = parts;
  if (!tokenId || !expiresUnixRaw || !sigHex) return null;
  const expiresUnix = Number.parseInt(expiresUnixRaw, 10);
  if (!Number.isSafeInteger(expiresUnix) || expiresUnix <= 0) return null;

  const expectedToken = signDoiToken({
    tokenSecret: params.tokenSecret,
    organizationId: params.organizationId,
    formSlug: params.formSlug,
    tokenId,
    expiresUnix,
  });
  const expectedSigHex = expectedToken.split(".")[3]!;
  const providedBuf = Buffer.from(sigHex, "hex");
  const expectedBuf = Buffer.from(expectedSigHex, "hex");
  if (
    providedBuf.length !== expectedBuf.length ||
    !timingSafeEqual(providedBuf, expectedBuf)
  ) {
    return null;
  }

  return {
    tokenId,
    expiresUnix,
    tokenHash: hashDoiToken(parsed.data),
  };
}
