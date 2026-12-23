import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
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
  if (!st.isFile()) {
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

async function hashLocalFile(
  filePath: string,
): Promise<{ sha256: string; byteSize: number }> {
  const hash = createHash("sha256");
  let byteSize = 0;
  for await (const chunk of createReadStream(filePath)) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    byteSize += buf.byteLength;
    hash.update(buf);
  }
  return { sha256: hash.digest("hex"), byteSize };
}

export function inferStudioArtifactMime(filePath: string): string | null {
  const ext = path.extname(filePath).toLowerCase();
  return EXT_TO_MIME[ext] ?? null;
}

/**
 * Paired Desktop artifact-upload bridge (ADR 0102 / ADR 0103).
 *
 * Streams rendered local media from a granted project folder straight to the
 * workspace's ObjectStoragePort using `studio.asset.requestUpload` -> direct
 * `PUT` -> `studio.asset.complete`, scrubbing signed URLs from all logs/errors
 * and returning only the finalized `assetId` metadata.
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

  const { sha256, byteSize } = await hashLocalFile(safePath);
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

  const fetcher = input.fetchFn ?? fetch;
  try {
    const bodyStream = Readable.toWeb(
      createReadStream(safePath),
    ) as ReadableStream<Uint8Array>;
    const putInit: RequestInit & { duplex?: "half" } = {
      method: "PUT",
      headers: {
        ...(uploadRes.uploadHeaders ?? {}),
        "Content-Type": mimeType,
        "Content-Length": String(byteSize),
      },
      body: bodyStream,
      duplex: "half",
    };
    const putRes = await fetcher(uploadRes.uploadUrl, putInit);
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
}
