import { z } from "zod";
import { definePort } from "./ports.ts";

/**
 * Shared object storage capability port (ADR 0102).
 *
 * Modules never import vendor SDKs directly. Each installation registers one
 * adapter for `ObjectStoragePort` — either the S3-compatible adapter (R2,
 * Tigris, AWS S3, MinIO/Garage) or the Local Filesystem adapter (Desktop Local
 * Mode / single-node development).
 */
export const ObjectStorageCapabilities = z.strictObject({
  /** True when the browser can reach presigned PUT/GET URLs directly. */
  browserPreviewReachable: z.boolean(),
  /** True when the OwnEverything server/worker can read bytes directly. */
  serverDirectRead: z.boolean(),
  /**
   * True when external cloud publishers (URL-pull APIs such as Buffer or Meta)
   * can fetch ephemeral presigned GET URLs over the public internet.
   * Always false for loopback local storage.
   */
  publicInternetPullReachable: z.boolean(),
});
export type ObjectStorageCapabilities = z.infer<
  typeof ObjectStorageCapabilities
>;

export interface PresignedPutInput {
  readonly key: string;
  readonly contentType: string;
  readonly contentLength: number;
  /** Standard base64-encoded 32-byte SHA-256 digest (`x-amz-checksum-sha256`). */
  readonly sha256Base64: string;
  readonly expiresInSeconds: number;
  /** When `"*"`, prevents overwriting an existing staging key on replay. */
  readonly ifNoneMatch?: "*";
}

export interface PresignedPutResult {
  readonly url: string;
  readonly method: "PUT";
  readonly headers: Readonly<Record<string, string>>;
  readonly expiresAt: string;
}

export interface FinalizeUploadInput {
  readonly stagingKey: string;
  readonly finalKey: string;
  readonly contentType: string;
  readonly expectedSha256Hex?: string;
  readonly expectedByteSize?: number;
  /** Optional ETag captured during server verification to pin `x-amz-copy-source-if-match`. */
  readonly expectedSourceEtag?: string | null;
  /**
   * When `false`, leaves `stagingKey` intact so the caller can delete it strictly
   * after its database transaction commits. Defaults to `true`.
   */
  readonly deleteStaging?: boolean;
}

export interface FinalizeUploadResult {
  readonly storageKey: string;
  readonly storageVersionId: string | null;
  readonly etag: string | null;
  readonly byteSize: number;
}

export interface PresignedGetInput {
  readonly key: string;
  readonly versionId?: string | null;
  readonly expiresInSeconds: number;
  readonly responseContentType?: string;
  readonly responseContentDisposition?: string;
}

export interface PresignedGetResult {
  readonly url: string;
  readonly expiresAt: string;
}

export interface ObjectByteRange {
  readonly start: number;
  readonly end?: number;
}

export interface ObjectReadStreamInput {
  readonly key: string;
  readonly versionId?: string | null;
  readonly range?: ObjectByteRange;
}

export interface ObjectReadStreamResult {
  readonly stream: ReadableStream<Uint8Array>;
  readonly byteSize: number | null;
  readonly contentType: string | null;
  readonly etag: string | null;
  readonly versionId: string | null;
}

export interface HeadObjectInput {
  readonly key: string;
  readonly versionId?: string | null;
}

export interface HeadObjectResult {
  readonly exists: boolean;
  readonly byteSize: number | null;
  readonly contentType: string | null;
  readonly etag: string | null;
  readonly versionId: string | null;
}

export interface DeleteObjectInput {
  readonly key: string;
  readonly versionId?: string | null;
}

export interface ObjectStorageAdapter {
  readonly id: string;
  readonly capabilities: ObjectStorageCapabilities;
  createPresignedPut(input: PresignedPutInput): Promise<PresignedPutResult>;
  finalizeUpload(input: FinalizeUploadInput): Promise<FinalizeUploadResult>;
  createPresignedGet(input: PresignedGetInput): Promise<PresignedGetResult>;
  openReadStream(input: ObjectReadStreamInput): Promise<ObjectReadStreamResult>;
  headObject(input: HeadObjectInput): Promise<HeadObjectResult>;
  deleteObject(input: DeleteObjectInput): Promise<void>;
}

export const ObjectStoragePort = definePort<ObjectStorageAdapter>(
  "core.object-storage",
  "experimental",
);

/**
 * Redacts S3v4 presigned query parameters and signed local storage route
 * tokens so ephemeral media transfer URLs never leak into logs, receipts,
 * approval summaries, or error messages.
 */
export function scrubStorageUrls(text: string): string {
  return text
    .replace(
      /([?&](?:X-Amz-Signature|X-Amz-Credential|X-Amz-Security-Token|X-Amz-SignedHeaders|X-Amz-Date|X-Amz-Expires)=)[^&\s"'<>]+/gi,
      "$1[REDACTED]",
    )
    .replace(
      /(\/api\/storage\/local\/)[A-Za-z0-9._~+/=-]{8,}/g,
      "$1[REDACTED]",
    );
}
