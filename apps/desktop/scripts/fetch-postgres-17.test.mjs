import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  EMPTY_SHA256,
  PG17_MANIFEST,
  SUPPORTED_TARGETS,
  fetchAndInstallPg17,
  validateManifest,
} from "./fetch-postgres-17.mjs";

test("PG17_MANIFEST passes validateManifest for all 4 supported targets", () => {
  const result = validateManifest(PG17_MANIFEST);
  assert.equal(result.valid, true, result.errors.join("; "));
  assert.equal(result.errors.length, 0);
  for (const target of SUPPORTED_TARGETS) {
    assert.ok(PG17_MANIFEST[target]);
    assert.notEqual(PG17_MANIFEST[target].sha256, EMPTY_SHA256);
  }
});

test("validateManifest rejects empty-payload SHA-256 digest", () => {
  const badManifest = structuredClone(PG17_MANIFEST);
  badManifest["aarch64-apple-darwin"].sha256 = EMPTY_SHA256;
  const result = validateManifest(badManifest);
  assert.equal(result.valid, false);
  assert.ok(
    result.errors.some((e) => e.includes("Empty-payload SHA-256")),
    `Unexpected errors: ${result.errors.join("; ")}`,
  );
});

test("validateManifest rejects insecure http:// URLs", () => {
  const badManifest = structuredClone(PG17_MANIFEST);
  badManifest["x86_64-unknown-linux-gnu"].url =
    "http://example.com/postgres.tar.gz";
  const result = validateManifest(badManifest);
  assert.equal(result.valid, false);
  assert.ok(
    result.errors.some((e) => e.includes("Invalid HTTPS URL")),
    `Unexpected errors: ${result.errors.join("; ")}`,
  );
});

test("fetchAndInstallPg17 rejects tampered archive bytes before extracting", async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/gzip" });
    res.end(Buffer.from("tampered-not-a-valid-pg17-archive"));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");

  const tmpOut = await fsp.mkdtemp(path.join(os.tmpdir(), "oe-fetch-pg17-test-"));
  try {
    await assert.rejects(
      () =>
        fetchAndInstallPg17({
          target: "aarch64-apple-darwin",
          outputDir: tmpOut,
          manifest: PG17_MANIFEST,
          fetcher: () =>
            fetch(`http://127.0.0.1:${addr.port}/postgresql-17.4.0.tar.gz`),
        }),
      /SHA-256 mismatch/,
    );
    assert.equal(fs.existsSync(path.join(tmpOut, "bin")), false);
  } finally {
    await fsp.rm(tmpOut, { recursive: true, force: true });
    await new Promise((resolve) => server.close(resolve));
  }
});
