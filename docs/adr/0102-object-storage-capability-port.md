# 0102. Shared object storage capability port (`core.object-storage`)

- **Status:** Accepted
- **Date:** 2026-12-23
- **Extends:** ADR 0001 (Apache 2.0), ADR 0002 (Module isolation), ADR 0023 (Capability ports), ADR 0024 (Explicit provider adapters), ADR 0082 (Always-on Fly Machines and idle-sleeping Neon), ADR 0099 (Desktop secret storage)

## Context

OwnEverything modules increasingly need durable binary media and file storage—beginning with Content Studio images, carousels, thumbnails, and videos, and extending naturally to document attachments, support email attachments, and generated invoice files. Storing multi-hundred-megabyte videos inside Postgres rows breaks backup ergonomics, inflates memory usage on small containers, and prevents direct browser or desktop uploads.

At the same time, OwnEverything deploys in three distinct environments that must share one capability contract:

1. **Managed cloud and S3-compatible self-hosting:** Cloudflare R2, Tigris, AWS S3, or self-hosted MinIO/Garage using S3v4 signing (both static credentials and short-lived session-token credentials).
2. **Zero-Docker desktop local mode and lightweight self-hosting:** Local filesystem storage under the workspace data directory with authenticated loopback streaming, requiring no external object-storage daemon.
3. **Minimal two-container self-hosting without storage configured:** Clean, fail-closed degradation to text-only workflows when no storage adapter is registered.

Allowing callers to receive presigned `PUT` URLs targeting finalized object keys creates a post-approval object-swap vulnerability: a caller could replace bytes after review without changing the stored asset ID.

## Options considered

1. **Direct vendor S3 SDK calls inside `modules/studio`.** Couples Studio to one vendor SDK, prevents Documents/Support/Billing reuse, leaks S3 credentials into module code, and breaks Desktop Local Mode.
2. **Single-phase presigned `PUT` directly to final keys.** Simpler upload flow, but allows callers holding a valid PUT URL to overwrite approved media bytes after approval or spoof MIME types and digests.
3. **Core `ObjectStoragePort` (`core.object-storage`) with two-phase immutable upload finalization, presigned URL scrubbing, and dual S3v4 + Local Disk adapters (chosen).** Keeps storage vendor-neutral, isolates untrusted upload bytes in a staging prefix until server verification, works identically across Cloud, self-hosted, and Desktop Local Mode, and preserves zero-storage text-only fallback.

## Decision

Option 3.

### 1. Capability contract (`packages/contracts/src/storage.ts`)

Define `ObjectStoragePort = definePort<ObjectStorageAdapter>("core.object-storage", "experimental")` in `@owneverything/contracts`:

- **Explicit capability flags (`ObjectStorageCapabilities`):** `browserPreviewReachable`, `serverDirectRead`, `publicInternetPullReachable`, `verifiedDomainDelivery`, `supportsChecksumSha256`, `supportsConditionalPut`, `maxSinglePutBytes` (default `536_870_912` bytes / 512 MiB).
- **Operations:**
  - `createPresignedPut({ key, contentType, contentLength, sha256Base64, ifNoneMatch: "*", expiresInSeconds })` — issues a short-lived upload URL (5–15 min) targeting only the staging namespace.
  - `finalizeUpload({ sourceKey, destinationKey, expectedChecksumSha256?, expectedSourceVersionId? })` — server-only immutable copy/promote from staging into the finalized namespace followed by staging deletion, returning finalized `{ etag, versionId, byteSize }`.
  - `createPresignedGet({ key, versionId?, expiresInSeconds, responseContentDisposition? })` — short-lived download/preview URL (10–15 min).
  - `openReadStream({ key, versionId?, range?: { start, end }, signal })` — bounded server-side ranged reads for container magic-byte verification, SHA-256 hashing, and chunked outbound transfers without buffering large files in memory.
  - `headObject({ key, versionId? })` and `deleteObject({ key, versionId? })`.

### 2. Two-phase immutable upload lifecycle and opaque namespaces

- Object keys are module-agnostic and opaque, never exposing `organizationId` or original user filenames in storage paths (original filenames travel only via `Content-Disposition` headers):
  - **Staging namespace (client-writable via presigned PUT only):** `uploads/{uploadId}`
  - **Finalized namespace (server-write-only, immutable):** `assets/{assetId}/{revisionId}`
- Clients never receive a `PUT` URL for `assets/*`.
- Server completion (`prepareOutsideTx`) inspects the staged object via `headObject` and `openReadStream`, verifies container magic bytes and SHA-256 digest independently of caller assertions, promotes the verified bytes to `assets/{assetId}/{revisionId}`, deletes `uploads/{uploadId}`, and records finalized metadata (`etag`, `versionId`, verified `sha256`, `byteSize`).

### 3. Presigned URL hygiene

- Presigned `PUT` and `GET` URLs are minted ephemerally per request or worker step, returned only in `secretResultFields` (never persisted in `action_receipts`), and never stored in `workspace_approvals`, outbox events, Business Memory, desktop transcripts, or error summaries.
- Shared error and URL sanitization scrubs `X-Amz-Signature`, `X-Amz-Credential`, `X-Amz-Security-Token`, and local signed-token query parameters before logging or persisting any diagnostic summary.

### 4. Dual adapters (`@owneverything/core/storage-s3` and `@owneverything/core/storage-local`)

- **S3v4 adapter (`s3ObjectStoragePlugin`):** Zero-dependency Node `node:crypto` AWS Signature Version 4 client over `fetch()` supporting Cloudflare R2, Tigris, AWS S3, MinIO, and Garage. Supports both static credentials (`OWNEVERYTHING_S3_*`) and short-lived `sessionToken` credentials (including a pluggable dynamic credential provider for managed single-tenant temporary credentials). Honors `OWNEVERYTHING_ALLOWED_PRIVATE_HOSTS` for self-hosted sibling MinIO/Garage containers while enforcing outbound SSRF rules.
- **Local Disk adapter (`localObjectStoragePlugin`):** Persists `uploads/` and `assets/` under an operator-configured local workspace data directory (`OWNEVERYTHING_LOCAL_STORAGE_DIR`) with atomic rename promotion and HMAC-signed short-lived loopback transfer URLs (`/api/storage/local/$token`) for Desktop Local Mode and zero-Docker previews. Advertises `browserPreviewReachable: true` and `publicInternetPullReachable: false`.
- **Self-host portability & graceful fallback:** When neither adapter is configured, the platform boots cleanly without object storage and media-capable modules degrade to text-only workflows.

## Consequences

- Media storage is shared across all modules through one capability port without violating ADR 0002 module isolation.
- Desktop Local Mode supports full media upload, video playback, and carousel preview with zero external services, while Cloud and S3 self-hosted deployments share the identical two-phase verification and presigned URL contract.
- Future modules (Documents files, Support attachments, Billing PDFs) can adopt `ObjectStoragePort` directly without redefining upload security or storage namespaces.
