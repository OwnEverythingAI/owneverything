import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  EMPTY_SHA256,
  PG17_MANIFEST,
  REQUIRED_BINARIES,
  SUPPORTED_TARGETS,
  fetchAndInstallPg17,
  inspectInstalledPg17,
  validateManifest,
} from "./fetch-postgres-17.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = path.join(__dirname, "fetch-postgres-17.mjs");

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

test("fetchAndInstallPg17 extracts share/postgres.bki directly under outputDir/share/", async () => {
  const tmpWork = await fsp.mkdtemp(path.join(os.tmpdir(), "oe-fetch-pg17-extract-"));
  const archiveSrc = path.join(tmpWork, "src");
  const archivePath = path.join(tmpWork, "pg17.tar.gz");
  const outputDir = path.join(tmpWork, "out");

  try {
    await fsp.mkdir(path.join(archiveSrc, "bin"), { recursive: true });
    await fsp.mkdir(path.join(archiveSrc, "lib"), { recursive: true });
    await fsp.mkdir(path.join(archiveSrc, "share"), { recursive: true });

    for (const bin of REQUIRED_BINARIES) {
      const binFile = path.join(archiveSrc, "bin", bin);
      await fsp.writeFile(binFile, "#!/bin/sh\nexit 0\n");
      await fsp.chmod(binFile, 0o755);
    }
    await fsp.writeFile(path.join(archiveSrc, "lib", "libpq.dylib"), "mock-lib");
    await fsp.writeFile(
      path.join(archiveSrc, "share", "postgres.bki"),
      "# mock postgres.bki",
    );

    execFileSync("tar", ["-czf", archivePath, "-C", archiveSrc, "."], {
      stdio: "pipe",
    });
    const archiveBytes = await fsp.readFile(archivePath);
    const sha256 = crypto.createHash("sha256").update(archiveBytes).digest("hex");

    const customManifest = structuredClone(PG17_MANIFEST);
    customManifest["aarch64-apple-darwin"].sha256 = sha256;

    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/gzip" });
      res.end(archiveBytes);
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");

    try {
      const result = await fetchAndInstallPg17({
        target: "aarch64-apple-darwin",
        outputDir,
        manifest: customManifest,
        fetcher: () => fetch(`http://127.0.0.1:${addr.port}/pg17.tar.gz`),
      });

      assert.equal(result.installed, true, result.missing.join(", "));
      assert.equal(
        fs.existsSync(path.join(outputDir, "share", "postgres.bki")),
        true,
      );
      assert.equal(
        fs.existsSync(path.join(outputDir, "share", "postgresql", "postgres.bki")),
        false,
      );
      const inspected = await inspectInstalledPg17(outputDir);
      assert.equal(inspected.installed, true);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    await fsp.rm(tmpWork, { recursive: true, force: true });
  }
});

test("CLI --check --require-installed exits 1 when PG17 binaries are absent", async () => {
  const emptyDir = await fsp.mkdtemp(path.join(os.tmpdir(), "oe-pg17-empty-"));
  try {
    let exitCode = 0;
    try {
      execFileSync(
        process.execPath,
        [SCRIPT_PATH, "--check", "--require-installed", "--output-dir", emptyDir],
        { stdio: "pipe" },
      );
    } catch (err) {
      exitCode = err.status ?? 1;
    }
    assert.equal(exitCode, 1);
  } finally {
    await fsp.rm(emptyDir, { recursive: true, force: true });
  }
});
