import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { scrubStorageUrls } from "@owneverything/contracts";
import { scrubSecrets } from "../security/outbound.ts";
import {
  createLocalObjectStorageAdapter,
  createS3ObjectStorageAdapter,
} from "./index.ts";

async function readStreamToBuffer(
  stream: ReadableStream<Uint8Array>,
): Promise<Buffer> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

test("LocalObjectStorageAdapter: two-phase upload, staging guard, single-use PUT nonce, HEAD ignoring Range, symlink rejection, and tampered token rejection", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "oe-local-storage-"));
  const outsideFile = path.join(os.tmpdir(), `oe-outside-${Date.now()}.txt`);
  await writeFile(outsideFile, "secret-outside-root", "utf8");
  try {
    let nowMs = Date.parse("2026-12-23T12:00:00.000Z");
    const adapter = createLocalObjectStorageAdapter({
      rootDir: dir,
      publicBaseUrl: "http://127.0.0.1:4100",
      signingSecret: "test-local-signing-secret-32-bytes-ok",
      now: () => new Date(nowMs),
    });

    assert.equal(adapter.capabilities.browserPreviewReachable, true);
    assert.equal(adapter.capabilities.serverDirectRead, true);
    assert.equal(adapter.capabilities.publicInternetPullReachable, false);

    const payload = Buffer.from("0123456789abcdefghijklmnopqrstuvwxyz", "utf8");
    const sha256Hex = createHash("sha256").update(payload).digest("hex");
    const sha256Base64 = createHash("sha256").update(payload).digest("base64");

    // Staging namespace guard: presigned PUT outside uploads/ is rejected!
    await assert.rejects(
      () =>
        adapter.createPresignedPut({
          key: "assets/asset-1/v1",
          contentType: "video/mp4",
          contentLength: payload.byteLength,
          sha256Base64,
          expiresInSeconds: 300,
          ifNoneMatch: "*",
        }),
      /under uploads\//,
    );

    const presignedPut = await adapter.createPresignedPut({
      key: "uploads/up-1",
      contentType: "video/mp4",
      contentLength: payload.byteLength,
      sha256Base64,
      expiresInSeconds: 300,
      ifNoneMatch: "*",
    });
    const putToken = presignedPut.url.split("/api/storage/local/")[1]!;
    assert.ok(putToken.length > 20);

    // Wrong checksum fails and does not commit object.
    const badRes = await adapter.handleHttpRequest(
      new Request(presignedPut.url, {
        method: "PUT",
        headers: presignedPut.headers,
        body: Buffer.from("wrong-bytes-same-len-0123456789abcde", "utf8"),
      }),
      putToken,
    );
    assert.equal(badRes.status, 400);

    // Valid PUT succeeds.
    const okRes = await adapter.handleHttpRequest(
      new Request(presignedPut.url, {
        method: "PUT",
        headers: presignedPut.headers,
        body: payload,
      }),
      putToken,
    );
    assert.equal(okRes.status, 200);

    // Reusing PUT URL against existing staging key fails with 412.
    const replayRes = await adapter.handleHttpRequest(
      new Request(presignedPut.url, {
        method: "PUT",
        headers: presignedPut.headers,
        body: payload,
      }),
      putToken,
    );
    assert.equal(replayRes.status, 412);

    // Finalize moves staging -> immutable final key and removes staging.
    const finalized = await adapter.finalizeUpload({
      stagingKey: "uploads/up-1",
      finalKey: "assets/asset-1/v1",
      contentType: "video/mp4",
      expectedSha256Hex: sha256Hex,
      expectedByteSize: payload.byteLength,
    });
    assert.equal(finalized.byteSize, payload.byteLength);
    assert.ok(finalized.storageVersionId);
    assert.equal(
      (await adapter.headObject({ key: "uploads/up-1" })).exists,
      false,
    );

    // Replaying the consumed single-use PUT token even AFTER staging deletion fails with 412!
    const postDeleteReplay = await adapter.handleHttpRequest(
      new Request(presignedPut.url, {
        method: "PUT",
        headers: presignedPut.headers,
        body: payload,
      }),
      putToken,
    );
    assert.equal(postDeleteReplay.status, 412);

    // Finalizing again to the same immutable key fails (write-once).
    await assert.rejects(() =>
      adapter.finalizeUpload({
        stagingKey: "assets/asset-1/v1",
        finalKey: "assets/asset-1/v1",
        contentType: "video/mp4",
      }),
    );

    // Version ID mismatch rejected on headObject / openReadStream.
    assert.equal(
      (
        await adapter.headObject({
          key: finalized.storageKey,
          versionId: "wrong-version-id",
        })
      ).exists,
      false,
    );

    // Symlink inside rootDir pointing outside is rejected!
    await symlink(outsideFile, path.join(dir, "escape-link"));
    await assert.rejects(
      () => adapter.headObject({ key: "escape-link" }),
      /symbolic link/i,
    );

    // Direct server ranged read.
    const rangeRead = await adapter.openReadStream({
      key: finalized.storageKey,
      versionId: finalized.storageVersionId,
      range: { start: 10, end: 15 },
    });
    const sliceBuf = await readStreamToBuffer(rangeRead.stream);
    assert.equal(sliceBuf.toString("utf8"), "abcdef");

    // Signed GET with HTTP Range (206 Partial Content for <video> seeking).
    const presignedGet = await adapter.createPresignedGet({
      key: finalized.storageKey,
      versionId: finalized.storageVersionId,
      expiresInSeconds: 60,
      responseContentType: "video/mp4",
    });
    const getToken = presignedGet.url.split("/api/storage/local/")[1]!;
    const rangeRes = await adapter.handleHttpRequest(
      new Request(presignedGet.url, {
        method: "GET",
        headers: { Range: "bytes=0-9" },
      }),
      getToken,
    );
    assert.equal(rangeRes.status, 206);
    assert.equal(
      rangeRes.headers.get("content-range"),
      `bytes 0-9/${payload.byteLength}`,
    );
    assert.equal(rangeRes.headers.get("cache-control"), "private, no-store");
    assert.equal(await rangeRes.text(), "0123456789");

    // HEAD ignores Range per RFC 9110 §14.2 and returns 200 with full Content-Length!
    const headWithRange = await adapter.handleHttpRequest(
      new Request(presignedGet.url, {
        method: "HEAD",
        headers: { Range: "bytes=0-9" },
      }),
      getToken,
    );
    assert.equal(headWithRange.status, 200);
    assert.equal(
      headWithRange.headers.get("content-length"),
      String(payload.byteLength),
    );

    // Tampered token rejected.
    const tampered = await adapter.handleHttpRequest(
      new Request(presignedGet.url, { method: "GET" }),
      `${getToken}x`,
    );
    assert.equal(tampered.status, 403);

    // Expired token rejected.
    nowMs += 61_000;
    const expired = await adapter.handleHttpRequest(
      new Request(presignedGet.url, { method: "GET" }),
      getToken,
    );
    assert.equal(expired.status, 403);

    // Delete cleans up cleanly.
    await adapter.deleteObject({
      key: finalized.storageKey,
      versionId: finalized.storageVersionId,
    });
    assert.equal(
      (await adapter.headObject({ key: finalized.storageKey })).exists,
      false,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(outsideFile, { force: true });
  }
});

test("S3ObjectStorageAdapter: SigV4 presigned PUT/GET, CopyObject <Error> rejection, If-Match pinning, and URL scrubbing", async () => {
  const objects = new Map<
    string,
    { body: Buffer; contentType: string; etag: string; versionId: string }
  >();
  let lastAuthHeader = "";
  let lastSecurityToken = "";
  let lastCopySourceIfMatch = "";
  let forceCopyXmlError = false;

  const server = http.createServer(async (req, res) => {
    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
    const objectKey = decodeURIComponent(parsed.pathname.replace(/^\/+/, ""));
    lastAuthHeader = String(req.headers["authorization"] ?? "");
    lastSecurityToken = String(req.headers["x-amz-security-token"] ?? "");

    if (req.method === "PUT") {
      const copySource = req.headers["x-amz-copy-source"];
      if (typeof copySource === "string") {
        lastCopySourceIfMatch = String(
          req.headers["x-amz-copy-source-if-match"] ?? "",
        );
        if (forceCopyXmlError) {
          // Simulate S3 HTTP 200 response carrying an XML <Error> body!
          res.writeHead(200, { "content-type": "application/xml" });
          res.end(
            `<Error><Code>InternalError</Code><Message>Simulated mid-stream copy error</Message></Error>`,
          );
          return;
        }
        if (req.headers["if-none-match"] === "*" && objects.has(objectKey)) {
          res.writeHead(412).end();
          return;
        }
        const srcKey = decodeURIComponent(copySource.replace(/^\/+/, ""));
        const src = objects.get(srcKey);
        if (!src) {
          res.writeHead(404).end();
          return;
        }
        if (
          lastCopySourceIfMatch &&
          lastCopySourceIfMatch.replace(/^"|"$/g, "") !== src.etag
        ) {
          res.writeHead(412).end();
          return;
        }
        const versionId = "v-copy-1";
        objects.set(objectKey, {
          body: Buffer.from(src.body),
          contentType: String(req.headers["content-type"] ?? src.contentType),
          etag: src.etag,
          versionId,
        });
        res.writeHead(200, {
          "content-type": "application/xml",
          "x-amz-version-id": versionId,
          etag: `"${src.etag}"`,
        });
        res.end(`<CopyObjectResult><ETag>"${src.etag}"</ETag></CopyObjectResult>`);
        return;
      }

      if (req.headers["if-none-match"] === "*" && objects.has(objectKey)) {
        res.writeHead(412).end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const body = Buffer.concat(chunks);
      const etag = createHash("sha256").update(body).digest("hex").slice(0, 32);
      const versionId = "v-put-1";
      objects.set(objectKey, {
        body,
        contentType: String(req.headers["content-type"] ?? "application/octet-stream"),
        etag,
        versionId,
      });
      res.writeHead(200, { etag: `"${etag}"`, "x-amz-version-id": versionId }).end();
      return;
    }

    if (req.method === "HEAD") {
      const item = objects.get(objectKey);
      if (!item) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, {
        "content-length": String(item.body.byteLength),
        "content-type": item.contentType,
        etag: `"${item.etag}"`,
        "x-amz-version-id": item.versionId,
      }).end();
      return;
    }

    if (req.method === "GET") {
      const item = objects.get(objectKey);
      if (!item) {
        res.writeHead(404).end();
        return;
      }
      const rangeHeader = req.headers["range"];
      if (typeof rangeHeader === "string") {
        const m = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader);
        if (m) {
          const start = Number(m[1]);
          const end = m[2] ? Number(m[2]) : item.body.byteLength - 1;
          const slice = item.body.subarray(start, end + 1);
          res.writeHead(206, {
            "content-length": String(slice.byteLength),
            "content-type": item.contentType,
            etag: `"${item.etag}"`,
            "x-amz-version-id": item.versionId,
          });
          res.end(slice);
          return;
        }
      }
      res.writeHead(200, {
        "content-length": String(item.body.byteLength),
        "content-type": item.contentType,
        etag: `"${item.etag}"`,
        "x-amz-version-id": item.versionId,
      });
      res.end(item.body);
      return;
    }

    if (req.method === "DELETE") {
      objects.delete(objectKey);
      res.writeHead(204).end();
      return;
    }

    res.writeHead(405).end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const endpoint = `http://127.0.0.1:${addr.port}`;

  try {
    const adapter = createS3ObjectStorageAdapter({
      endpoint,
      bucket: "test-media",
      region: "auto",
      getCredentials: () => ({
        accessKeyId: "AKIA_TEST_KEY",
        secretAccessKey: "super-secret-s3-key-value",
        sessionToken: "temp-r2-session-token-123",
      }),
      allowLoopbackHttp: true,
      allowHttp: true,
    });

    // Loopback S3 endpoint is automatically detected as not publicly reachable.
    assert.equal(adapter.capabilities.publicInternetPullReachable, false);

    const data = Buffer.from("hello-s3-studio-video-bytes", "utf8");
    const sha256Base64 = createHash("sha256").update(data).digest("base64");

    const presignedPut = await adapter.createPresignedPut({
      key: "uploads/up-42",
      contentType: "image/png",
      contentLength: data.byteLength,
      sha256Base64,
      expiresInSeconds: 300,
      ifNoneMatch: "*",
    });
    assert.match(presignedPut.url, /X-Amz-Algorithm=AWS4-HMAC-SHA256/);
    assert.match(presignedPut.url, /X-Amz-Security-Token=temp-r2-session-token-123/);
    assert.match(presignedPut.url, /X-Amz-Signature=[a-f0-9]{64}/);

    // Scrubbing removes S3 query signatures & security tokens.
    const scrubbed = scrubSecrets(`Upload failed at ${presignedPut.url}`);
    assert.doesNotMatch(scrubbed, /temp-r2-session-token-123/);
    assert.match(scrubbed, /X-Amz-Signature=\[REDACTED\]/);
    assert.match(
      scrubStorageUrls("/api/storage/local/eyJvcCI6ImdldCJ9.abc123456789"),
      /\/api\/storage\/local\/\[REDACTED\]/,
    );

    // Execute presigned PUT directly against mock S3.
    const putRes = await fetch(presignedPut.url, {
      method: "PUT",
      headers: presignedPut.headers,
      body: data,
    });
    assert.equal(putRes.status, 200);
    const stagingHead = await adapter.headObject({ key: "uploads/up-42" });
    assert.equal(stagingHead.exists, true);

    // HTTP 200 <Error> CopyObject body MUST fail and preserve staging bytes!
    forceCopyXmlError = true;
    await assert.rejects(
      () =>
        adapter.finalizeUpload({
          stagingKey: "uploads/up-42",
          finalKey: "assets/asset-42/v1",
          contentType: "image/png",
          expectedByteSize: data.byteLength,
          expectedSourceEtag: stagingHead.etag,
        }),
      /CopyObject returned an error/,
    );
    assert.equal(
      (await adapter.headObject({ key: "uploads/up-42" })).exists,
      true,
      "Staging object must NOT be deleted when CopyObject returns HTTP 200 <Error>",
    );
    forceCopyXmlError = false;

    // Finalize via SigV4 CopyObject with ETag pinning -> deletes staging.
    const fin = await adapter.finalizeUpload({
      stagingKey: "uploads/up-42",
      finalKey: "assets/asset-42/v1",
      contentType: "image/png",
      expectedByteSize: data.byteLength,
      expectedSourceEtag: stagingHead.etag,
    });
    assert.equal(fin.storageVersionId, "v-copy-1");
    assert.equal(fin.byteSize, data.byteLength);
    assert.ok(lastCopySourceIfMatch.length > 0);
    assert.match(lastAuthHeader, /^AWS4-HMAC-SHA256 Credential=AKIA_TEST_KEY\//);
    assert.equal(lastSecurityToken, "temp-r2-session-token-123");
    assert.equal(
      (await adapter.headObject({ key: "uploads/up-42" })).exists,
      false,
    );

    // Ranged read works.
    const ranged = await adapter.openReadStream({
      key: fin.storageKey,
      range: { start: 6, end: 14 },
    });
    assert.equal(
      (await readStreamToBuffer(ranged.stream)).toString("utf8"),
      "s3-studio",
    );

    // Presigned GET carries response headers & versionId.
    const getSigned = await adapter.createPresignedGet({
      key: fin.storageKey,
      versionId: fin.storageVersionId,
      expiresInSeconds: 120,
      responseContentType: "image/png",
    });
    assert.match(getSigned.url, /versionId=v-copy-1/);
    const getRes = await fetch(getSigned.url);
    assert.equal(getRes.status, 200);
    assert.equal(await getRes.text(), data.toString("utf8"));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
