import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  assertPathInsideGrantedFolders,
  uploadStudioArtifactFromGrantedFolder,
} from "./studio-artifact-bridge.ts";

test("studio-artifact-bridge: blocks path traversal & symlink escape outside granted folders", async () => {
  const granted = await mkdtemp(path.join(os.tmpdir(), "oe-granted-"));
  const outside = await mkdtemp(path.join(os.tmpdir(), "oe-outside-"));
  try {
    const secretFile = path.join(outside, "secret.png");
    await writeFile(secretFile, Buffer.from("not-allowed"));
    const linkInside = path.join(granted, "sneaky.png");
    await symlink(secretFile, linkInside);

    await assert.rejects(
      () => assertPathInsideGrantedFolders(secretFile, [granted]),
      /outside the workspace's granted local folders/,
    );
    await assert.rejects(
      () => assertPathInsideGrantedFolders(linkInside, [granted]),
      /outside the workspace's granted local folders/,
    );
  } finally {
    await rm(granted, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("studio-artifact-bridge: uploads file from granted folder, returns only assetId, and scrubs signed URLs on error", async () => {
  const granted = await mkdtemp(path.join(os.tmpdir(), "oe-granted-upload-"));
  try {
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    ]);
    const filePath = path.join(granted, "thumb.png");
    await writeFile(filePath, pngBytes);
    const expectedSha = createHash("sha256").update(pngBytes).digest("hex");

    const assetId = randomUUID();
    const draftId = randomUUID();
    const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
    const signedUrl =
      "https://r2.example.test/bucket/uploads/u1?X-Amz-Signature=deadbeef123456&X-Amz-Security-Token=secret-token-999";

    const mockCallAction = async (
      action: string,
      input: Record<string, unknown>,
    ) => {
      calls.push({ action, input });
      const now = new Date().toISOString();
      if (action === "studio.asset.requestUpload") {
        return {
          asset: {
            id: assetId,
            kind: "image",
            filename: String(input["filename"]),
            mimeType: String(input["mimeType"]),
            byteSize: Number(input["byteSize"]),
            sha256: String(input["sha256"]),
            storageKey: "org/studio/uploads/u1",
            storageVersionId: null,
            etag: null,
            width: null,
            height: null,
            durationMs: null,
            codecSummary: null,
            status: "pending",
            expiresAt: now,
            version: 1,
            createdBy: "user_1",
            createdAt: now,
            updatedAt: now,
          },
          uploadUrl: signedUrl,
          uploadMethod: "PUT" as const,
          uploadHeaders: {
            "Content-Type": "image/png",
            "If-None-Match": "*",
          },
          expiresAt: now,
        };
      }
      if (action === "studio.asset.complete") {
        return {
          id: assetId,
          kind: "image",
          filename: "thumb.png",
          mimeType: "image/png",
          byteSize: pngBytes.byteLength,
          sha256: expectedSha,
          storageKey: `org/studio/assets/${assetId}/rev1`,
          storageVersionId: "v1",
          etag: "etag1",
          width: 100,
          height: 100,
          durationMs: null,
          codecSummary: null,
          status: "ready",
          expiresAt: null,
          version: 2,
          createdBy: "user_1",
          createdAt: now,
          updatedAt: now,
        };
      }
      return { ok: true };
    };

    let putBodyLen = 0;
    const result = await uploadStudioArtifactFromGrantedFolder({
      filePath,
      grantedFolders: [granted],
      draftId,
      role: "thumbnail",
      callAction: mockCallAction,
      fetchFn: async (_url, init) => {
        const body = init?.body as ReadableStream<Uint8Array>;
        const reader = body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          putBodyLen += value.byteLength;
        }
        return new Response(null, { status: 200 });
      },
    });

    assert.equal(putBodyLen, pngBytes.byteLength);
    assert.equal(result.assetId, assetId);
    assert.equal(result.attachedDraftId, draftId);
    assert.equal(result.sha256, expectedSha);
    assert.equal("uploadUrl" in result, false);
    assert.deepEqual(
      calls.map((c) => c.action),
      [
        "studio.asset.requestUpload",
        "studio.asset.complete",
        "studio.draft.asset.attach",
      ],
    );

    // Verify signed URLs are scrubbed if upload fetch fails.
    await assert.rejects(
      () =>
        uploadStudioArtifactFromGrantedFolder({
          filePath,
          grantedFolders: [granted],
          callAction: mockCallAction,
          fetchFn: async () => {
            throw new Error(`Network error PUT ${signedUrl}`);
          },
        }),
      (err: Error) => {
        assert.doesNotMatch(err.message, /deadbeef123456/);
        assert.doesNotMatch(err.message, /secret-token-999/);
        assert.match(err.message, /X-Amz-Signature=\[REDACTED\]/);
        return true;
      },
    );
  } finally {
    await rm(granted, { recursive: true, force: true });
  }
});
