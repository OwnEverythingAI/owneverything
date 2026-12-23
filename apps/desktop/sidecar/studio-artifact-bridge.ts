import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import {
  RequestStudioAssetUploadResult,
  StudioAssetRecord,
  scrubStorageUrls,
  type StudioDraftAssetRole,
} from "@owneverything/contracts";

const EXT_TO_MIME: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".pdf": "application/pdf",
  ".vtt": "text/vtt",
  ".srt": "application/x-subrip",
};

export interface StudioArtifactBridgeInput {
  readonly filePath: string;
  readonly grantedFolders: readonly string[];
  readonly mimeType?: string | undefined;
  readonly filename?: string | undefined;
  readonly draftId?: string | undefined;
  readonly role?: StudioDraftAssetRole | undefined;
  readonly altText?: string | undefined;
  readonly callAction: (
    action: string,
    input: Record<string, unknown>,
    idempotencyKey?: string,
  ) => Promise<unknown>;
  readonly fetchFn?: typeof fetch | undefined;
}

export interface StudioArtifactBridgeResult {
  readonly assetId: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly byteSize: number;
  readonly sha256: string;
  readonly status: string;
  readonly version: number;
  readonly attachedDraftId: string | null;
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return (
    lower === "localhost" ||
    lower.endsWith(".localhost") ||
    lower === "::1" ||
    /^127(?:\.\d{1,3}){3}$/.test(lower)
  );
}

function validateUploadTransferUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Workspace returned an invalid upload URL");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Upload URL must not contain embedded credentials");
  }
  if (parsed.protocol === "https:") return parsed;
  if (parsed.protocol === "http:" && isLoopbackHost(parsed.hostname)) {
    return parsed;
  }
  throw new Error("Upload URL must use HTTPS or a loopback local storage endpoint");
}

/**
 * Verifies that `candidateFile` resolves (following symlinks via `realpath`)
 * to a regular file strictly contained inside at least one granted folder.
 */
export async function assertPathInsideGrantedFolders(
  candidateFile: string,
  grantedFolders: readonly string[],
): Promise<string> {
  if (grantedFolders.length === 0) {
    throw new Error("No granted folders configured for artifact upload");
  }
  const resolvedCandidate = await realpath(path.resolve(candidateFile));
  const st = await lstat(resolvedCandidate);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error("Artifact upload target must be a regular file");
  }

  for (const folder of grantedFolders) {
    let resolvedRoot: string;
    try {
      resolvedRoot = await realpath(path.resolve(folder));
    } catch {
      continue;
    }
    const rel = path.relative(resolvedRoot, resolvedCandidate);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      return resolvedCandidate;
    }
  }
  throw new Error(
    "Artifact path is outside the workspace's granted local folders",
  );
}

async function hashOpenHandle(
  handle: FileHandle,
): Promise<{ sha256: string; byteSize: number }> {
  const hash = createHash("sha256");
  const chunkBuf = Buffer.allocUnsafe(64 * 1024);
  let offset = 0;
  for (;;) {
    const { bytesRead } = await handle.read(
      chunkBuf,
      0,
      chunkBuf.byteLength,
      offset,
    );
    if (bytesRead === 0) break;
    hash.update(chunkBuf.subarray(0, bytesRead));
    offset += bytesRead;
  }
  return { sha256: hash.digest("hex"), byteSize: offset };
}

function streamOpenHandleFromStart(
  handle: FileHandle,
  expectedByteSize: number,
): ReadableStream<Uint8Array> {
  const chunkSize = 64 * 1024;
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (offset >= expectedByteSize) {
        controller.close();
        return;
      }
      const toRead = Math.min(chunkSize, expectedByteSize - offset);
      const buf = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await handle.read(buf, 0, toRead, offset);
      if (bytesRead === 0) {
        controller.close();
        return;
      }
      offset += bytesRead;
      controller.enqueue(new Uint8Array(buf.buffer, buf.byteOffset, bytesRead));
    },
  });
}

export function inferStudioArtifactMime(filePath: string): string | null {
  const ext = path.extname(filePath).toLowerCase();
  return EXT_TO_MIME[ext] ?? null;
}

/**
 * Paired Desktop artifact-upload bridge (ADR 0102 / ADR 0103).
 *
 * Opens a single O_NOFOLLOW file handle after granted-folder containment
 * validation so hashing and streaming upload read the exact same inode without
 * TOCTOU reopen races. Scrubs signed URLs from every error and returns only
 * finalized `assetId` metadata.
 */
export async function uploadStudioArtifactFromGrantedFolder(
  input: StudioArtifactBridgeInput,
): Promise<StudioArtifactBridgeResult> {
  const safePath = await assertPathInsideGrantedFolders(
    input.filePath,
    input.grantedFolders,
  );
  const filename = input.filename?.trim() || path.basename(safePath);
  const mimeType = input.mimeType?.trim() || inferStudioArtifactMime(safePath);
  if (!mimeType) {
    throw new Error(
      `Cannot infer supported Studio MIME type for "${filename}"; specify mimeType explicitly`,
    );
  }

  const openFlags =
    fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  const handle = await open(safePath, openFlags);
  try {
    const statBefore = await handle.stat();
    if (!statBefore.isFile()) {
      throw new Error("Artifact upload target must be a regular file");
    }

    const { sha256, byteSize } = await hashOpenHandle(handle);
    if (byteSize <= 0) {
      throw new Error("Cannot upload empty artifact file");
    }

    const uploadRes = RequestStudioAssetUploadResult.parse(
      await input.callAction(
        "studio.asset.requestUpload",
        { filename, mimeType, byteSize, sha256 },
        randomUUID(),
      ),
    );
    if (!uploadRes.uploadUrl) {
      throw new Error("Workspace did not return a signed upload URL");
    }
    const validatedUrl = validateUploadTransferUrl(uploadRes.uploadUrl);

    // Re-check file size on the same handle before streaming bytes out.
    const statBeforePut = await handle.stat();
    if (statBeforePut.size !== byteSize) {
      throw new Error(
        "Artifact file changed on disk while preparing upload; retry after rendering completes",
      );
    }

    const fetcher = input.fetchFn ?? fetch;
    try {
      const bodyStream = streamOpenHandleFromStart(handle, byteSize);
      const putInit: RequestInit & { duplex?: "half" } = {
        method: "PUT",
        redirect: "error",
        headers: {
          ...(uploadRes.uploadHeaders ?? {}),
          "Content-Type": mimeType,
          "Content-Length": String(byteSize),
        },
        body: bodyStream,
        duplex: "half",
      };
      const putRes = await fetcher(validatedUrl.toString(), putInit);
      if (!putRes.ok) {
        throw new Error(
          `Artifact upload transfer failed with HTTP ${putRes.status}`,
        );
      }
    } catch (err) {
      const rawMsg =
        err instanceof Error ? err.message : "Artifact upload transfer failed";
      throw new Error(scrubStorageUrls(rawMsg));
    }

    const completed = StudioAssetRecord.parse(
      await input.callAction(
        "studio.asset.complete",
        {
          assetId: uploadRes.asset.id,
          expectedVersion: uploadRes.asset.version,
        },
        randomUUID(),
      ),
    );

    let attachedDraftId: string | null = null;
    if (input.draftId) {
      await input.callAction(
        "studio.draft.asset.attach",
        {
          draftId: input.draftId,
          assetId: completed.id,
          role: input.role ?? "primary",
          ...(input.altText ? { altText: input.altText } : {}),
        },
        randomUUID(),
      );
      attachedDraftId = input.draftId;
    }

    return {
      assetId: completed.id,
      filename: completed.filename,
      mimeType: completed.mimeType,
      byteSize: completed.byteSize,
      sha256: completed.sha256,
      status: completed.status,
      version: completed.version,
      attachedDraftId,
    };
  } finally {
    await handle.close();
  }
}

// Keep Readable referenced cleanly if needed by future callers.
export { Readable };
