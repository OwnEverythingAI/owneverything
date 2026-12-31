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
  NODE_MANIFEST,
  NODE_VERSION,
  SUPPORTED_TARGETS,
  binaryFilenameForTarget,
  detectHostTarget,
  fetchAndInstallNode,
  inspectInstalledNode,
  parseShasums256,
  validateManifest,
} from "./fetch-node-runtime.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = path.join(__dirname, "fetch-node-runtime.mjs");

test("NODE_MANIFEST passes validateManifest for all 4 supported targets", () => {
  const result = validateManifest(NODE_MANIFEST);
  assert.equal(result.valid, true, result.errors.join("; "));
  assert.equal(result.errors.length, 0);
  for (const target of SUPPORTED_TARGETS) {
    assert.ok(NODE_MANIFEST[target]);
    assert.notEqual(NODE_MANIFEST[target].sha256, EMPTY_SHA256);
    assert.equal(NODE_MANIFEST[target].version, NODE_VERSION);
  }
});

test("validateManifest rejects empty-payload SHA-256 digest", () => {
  const badManifest = structuredClone(NODE_MANIFEST);
  badManifest["aarch64-apple-darwin"].sha256 = EMPTY_SHA256;
  const result = validateManifest(badManifest);
  assert.equal(result.valid, false);
  assert.ok(
    result.errors.some((e) => e.includes("Empty-payload SHA-256")),
    `Unexpected errors: ${result.errors.join("; ")}`,
  );
});

test("validateManifest rejects insecure http:// URLs", () => {
  const badManifest = structuredClone(NODE_MANIFEST);
  badManifest["x86_64-unknown-linux-gnu"].url = "http://example.com/node.tar.gz";
  const result = validateManifest(badManifest);
  assert.equal(result.valid, false);
  assert.ok(
    result.errors.some((e) => e.includes("Invalid HTTPS URL")),
    `Unexpected errors: ${result.errors.join("; ")}`,
  );

  const badShasums = structuredClone(NODE_MANIFEST);
  badShasums["x86_64-apple-darwin"].shasumsUrl = "http://example.com/SHASUMS256.txt";
  const shasumsResult = validateManifest(badShasums);
  assert.equal(shasumsResult.valid, false);
  assert.ok(
    shasumsResult.errors.some((e) => e.includes("Invalid HTTPS SHASUMS256 URL")),
    `Unexpected errors: ${shasumsResult.errors.join("; ")}`,
  );
});

test("parseShasums256 extracts matching digest and fails on missing filename", () => {
  const sample = [
    `${"a".repeat(64)}  node-${NODE_VERSION}-darwin-arm64.tar.gz`,
    `${"b".repeat(64)}  node-${NODE_VERSION}-linux-x64.tar.gz`,
  ].join("\n");
  assert.equal(
    parseShasums256(sample, `node-${NODE_VERSION}-darwin-arm64.tar.gz`),
    "a".repeat(64),
  );
  assert.throws(
    () => parseShasums256(sample, "missing.tar.gz"),
    /Missing SHA-256 entry/,
  );
});

test("fetchAndInstallNode rejects tampered archive bytes before extracting", async () => {
  const target = "aarch64-apple-darwin";
  const entry = NODE_MANIFEST[target];
  const shasumsBody = `${entry.sha256}  ${entry.filename}\n`;

  const server = http.createServer((req, res) => {
    if (req.url === "/SHASUMS256.txt") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(shasumsBody);
      return;
    }
    res.writeHead(200, { "content-type": "application/gzip" });
    res.end(Buffer.from("tampered-not-a-valid-node-archive"));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");

  const tmpOut = await fsp.mkdtemp(path.join(os.tmpdir(), "oe-fetch-node-test-"));
  try {
    await assert.rejects(
      () =>
        fetchAndInstallNode({
          target,
          outputDir: tmpOut,
          manifest: NODE_MANIFEST,
          verifyHostBinary: false,
          fetcher: (url) => {
            const pathname = url.endsWith("SHASUMS256.txt")
              ? "/SHASUMS256.txt"
              : "/node.tar.gz";
            return fetch(`http://127.0.0.1:${addr.port}${pathname}`);
          },
        }),
      /SHA-256 mismatch/,
    );
    assert.equal(
      fs.existsSync(path.join(tmpOut, binaryFilenameForTarget(target))),
      false,
    );
  } finally {
    await fsp.rm(tmpOut, { recursive: true, force: true });
    await new Promise((resolve) => server.close(resolve));
  }
});

test("fetchAndInstallNode rejects when SHASUMS256.txt disagrees with pinned manifest digest", async () => {
  const target = "aarch64-apple-darwin";
  const entry = NODE_MANIFEST[target];
  const wrongDigest = "c".repeat(64);
  const shasumsBody = `${wrongDigest}  ${entry.filename}\n`;

  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(shasumsBody);
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");

  const tmpOut = await fsp.mkdtemp(path.join(os.tmpdir(), "oe-fetch-node-sums-"));
  try {
    await assert.rejects(
      () =>
        fetchAndInstallNode({
          target,
          outputDir: tmpOut,
          manifest: NODE_MANIFEST,
          verifyHostBinary: false,
          fetcher: () => fetch(`http://127.0.0.1:${addr.port}/SHASUMS256.txt`),
        }),
      /SHASUMS256\.txt mismatch/,
    );
  } finally {
    await fsp.rm(tmpOut, { recursive: true, force: true });
    await new Promise((resolve) => server.close(resolve));
  }
});

test("fetchAndInstallNode extracts bin/node to node-<target>, sets 0755, and verifies host binary", async () => {
  const hostTarget = detectHostTarget();
  const tmpWork = await fsp.mkdtemp(path.join(os.tmpdir(), "oe-fetch-node-extract-"));
  const archiveRoot = path.join(tmpWork, "src", `node-${NODE_VERSION}-host`);
  const archivePath = path.join(tmpWork, "node.tar.gz");
  const outputDir = path.join(tmpWork, "binaries");

  try {
    await fsp.mkdir(path.join(archiveRoot, "bin"), { recursive: true });
    const binFile = path.join(archiveRoot, "bin", "node");
    await fsp.writeFile(
      binFile,
      `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "${NODE_VERSION}"; fi\nexit 0\n`,
    );
    await fsp.chmod(binFile, 0o755);
    await fsp.writeFile(path.join(outputDir, ".gitkeep"), "").catch(async () => {
      await fsp.mkdir(outputDir, { recursive: true });
      await fsp.writeFile(path.join(outputDir, ".gitkeep"), "");
    });

    execFileSync("tar", ["-czf", archivePath, "-C", path.join(tmpWork, "src"), "."], {
      stdio: "pipe",
    });
    const archiveBytes = await fsp.readFile(archivePath);
    const sha256 = crypto.createHash("sha256").update(archiveBytes).digest("hex");

    const customManifest = structuredClone(NODE_MANIFEST);
    customManifest[hostTarget].sha256 = sha256;
    customManifest[hostTarget].archiveType = "tar.gz";
    customManifest[hostTarget].exeSuffix = "";
    const shasumsBody = `${sha256}  ${customManifest[hostTarget].filename}\n`;

    const server = http.createServer((req, res) => {
      if (req.url === "/SHASUMS256.txt") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end(shasumsBody);
        return;
      }
      res.writeHead(200, { "content-type": "application/gzip" });
      res.end(archiveBytes);
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");

    try {
      const canExecShellStub = process.platform !== "win32";
      const result = await fetchAndInstallNode({
        target: hostTarget,
        outputDir,
        manifest: customManifest,
        verifyHostBinary: canExecShellStub,
        fetcher: (url) => {
          const pathname = url.endsWith("SHASUMS256.txt")
            ? "/SHASUMS256.txt"
            : "/node.tar.gz";
          return fetch(`http://127.0.0.1:${addr.port}${pathname}`);
        },
      });

      assert.equal(result.installed, true, result.missing.join(", "));
      if (canExecShellStub) {
        assert.equal(result.version, NODE_VERSION);
      }
      assert.equal(fs.existsSync(path.join(outputDir, ".gitkeep")), true);

      const expectedBinary = path.join(outputDir, `node-${hostTarget}`);
      assert.equal(fs.existsSync(expectedBinary), true);
      if (process.platform !== "win32") {
        const mode = fs.statSync(expectedBinary).mode & 0o777;
        assert.equal(mode, 0o755);
      }

      const inspected = await inspectInstalledNode({
        outputDir,
        target: hostTarget,
        manifest: customManifest,
        verifyExecutable: canExecShellStub,
      });
      assert.equal(inspected.installed, true);
      if (canExecShellStub) {
        assert.equal(inspected.version, NODE_VERSION);
      }
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    await fsp.rm(tmpWork, { recursive: true, force: true });
  }
});

test("CLI --check --require-installed rejects absent or wrong-version binary and exits 0 for exact NODE_VERSION", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "oe-node-cli-"));
  const hostTarget = detectHostTarget();
  try {
    let exitCode = 0;
    try {
      execFileSync(
        process.execPath,
        [SCRIPT_PATH, "--check", "--require-installed", "--output-dir", tmpDir],
        { stdio: "pipe" },
      );
    } catch (err) {
      exitCode = err.status ?? 1;
    }
    assert.equal(exitCode, 1);

    // Wrong version binary must fail --check --require-installed
    const binPath = path.join(tmpDir, binaryFilenameForTarget(hostTarget));
    await fsp.writeFile(binPath, "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo \"v22.0.0\"; fi\nexit 0\n");
    if (process.platform !== "win32") {
      await fsp.chmod(binPath, 0o755);
    }
    let wrongVerCode = 0;
    try {
      execFileSync(
        process.execPath,
        [SCRIPT_PATH, "--check", "--require-installed", "--output-dir", tmpDir],
        { stdio: "pipe" },
      );
    } catch (err) {
      wrongVerCode = err.status ?? 1;
    }
    assert.equal(wrongVerCode, 1);

    // Exact NODE_VERSION + working node:sqlite passes --check --require-installed
    // (POSIX shell stub test; on Windows, Node binary execution is verified against the real fetched node.exe in CI).
    if (process.platform !== "win32") {
      await fsp.writeFile(
        binPath,
        `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "${NODE_VERSION}"; exit 0; fi\nexec "${process.execPath}" "$@"\n`,
      );
      await fsp.chmod(binPath, 0o755);

      const out = execFileSync(
        process.execPath,
        [
          SCRIPT_PATH,
          "--check",
          "--require-installed",
          "--json",
          "--output-dir",
          tmpDir,
        ],
        { encoding: "utf8" },
      );
      const report = JSON.parse(out);
      assert.equal(report.ok, true);
      assert.equal(report.installed, true);
      assert.equal(report.target, hostTarget);
      assert.equal(report.verifiedVersion, NODE_VERSION);
    }
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});
