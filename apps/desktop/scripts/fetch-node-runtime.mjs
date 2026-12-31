#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DESKTOP_ROOT = path.resolve(__dirname, "..");
export const DEFAULT_OUTPUT_DIR = path.join(
  DESKTOP_ROOT,
  "src-tauri",
  "binaries",
);

export const NODE_MAJOR = 24;
export const NODE_VERSION = "v24.24.0";
export const SHASUMS256_URL = `https://nodejs.org/dist/${NODE_VERSION}/SHASUMS256.txt`;

export const SUPPORTED_TARGETS = [
  "aarch64-apple-darwin",
  "x86_64-apple-darwin",
  "x86_64-pc-windows-msvc",
  "x86_64-unknown-linux-gnu",
];

export const EMPTY_SHA256 =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

export const NODE_MANIFEST = {
  "aarch64-apple-darwin": {
    version: NODE_VERSION,
    filename: `node-${NODE_VERSION}-darwin-arm64.tar.gz`,
    url: `https://nodejs.org/dist/${NODE_VERSION}/node-${NODE_VERSION}-darwin-arm64.tar.gz`,
    shasumsUrl: SHASUMS256_URL,
    sha256: "a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14",
    archiveType: "tar.gz",
    exeSuffix: "",
  },
  "x86_64-apple-darwin": {
    version: NODE_VERSION,
    filename: `node-${NODE_VERSION}-darwin-x64.tar.gz`,
    url: `https://nodejs.org/dist/${NODE_VERSION}/node-${NODE_VERSION}-darwin-x64.tar.gz`,
    shasumsUrl: SHASUMS256_URL,
    sha256: "584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272",
    archiveType: "tar.gz",
    exeSuffix: "",
  },
  "x86_64-unknown-linux-gnu": {
    version: NODE_VERSION,
    filename: `node-${NODE_VERSION}-linux-x64.tar.gz`,
    url: `https://nodejs.org/dist/${NODE_VERSION}/node-${NODE_VERSION}-linux-x64.tar.gz`,
    shasumsUrl: SHASUMS256_URL,
    sha256: "dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937",
    archiveType: "tar.gz",
    exeSuffix: "",
  },
  "x86_64-pc-windows-msvc": {
    version: NODE_VERSION,
    filename: `node-${NODE_VERSION}-win-x64.zip`,
    url: `https://nodejs.org/dist/${NODE_VERSION}/node-${NODE_VERSION}-win-x64.zip`,
    shasumsUrl: SHASUMS256_URL,
    sha256: "97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc",
    archiveType: "zip",
    exeSuffix: ".exe",
  },
};

export function detectHostTarget(platform = process.platform, arch = process.arch) {
  if (platform === "darwin" && arch === "arm64") return "aarch64-apple-darwin";
  if (platform === "darwin" && arch === "x64") return "x86_64-apple-darwin";
  if (platform === "win32" && arch === "x64") return "x86_64-pc-windows-msvc";
  if (platform === "linux" && arch === "x64") return "x86_64-unknown-linux-gnu";
  throw new Error(`Unsupported host platform/arch: ${platform}/${arch}`);
}

function tryDetectHostTarget() {
  try {
    return detectHostTarget();
  } catch {
    return null;
  }
}

export function binaryFilenameForTarget(target, manifest = NODE_MANIFEST) {
  const entry = manifest[target];
  if (!entry) {
    throw new Error(
      `Unsupported target '${target}'. Supported: ${SUPPORTED_TARGETS.join(", ")}`,
    );
  }
  return `node-${target}${entry.exeSuffix}`;
}

export function validateManifest(manifest = NODE_MANIFEST) {
  const errors = [];
  for (const target of SUPPORTED_TARGETS) {
    const entry = manifest[target];
    if (!entry) {
      errors.push(`Missing manifest entry for target ${target}`);
      continue;
    }
    if (typeof entry.url !== "string" || !entry.url.startsWith("https://")) {
      errors.push(`Invalid HTTPS URL for target ${target}`);
    }
    if (
      typeof entry.shasumsUrl !== "string" ||
      !entry.shasumsUrl.startsWith("https://")
    ) {
      errors.push(`Invalid HTTPS SHASUMS256 URL for target ${target}`);
    }
    if (typeof entry.filename !== "string" || !entry.filename.trim()) {
      errors.push(`Missing filename for target ${target}`);
    }
    if (typeof entry.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(entry.sha256)) {
      errors.push(`Invalid SHA-256 digest format for target ${target}`);
    } else if (entry.sha256 === EMPTY_SHA256) {
      errors.push(`Empty-payload SHA-256 digest is forbidden for target ${target}`);
    }
    if (entry.archiveType !== "tar.gz" && entry.archiveType !== "zip") {
      errors.push(`Unsupported archiveType for target ${target}`);
    }
  }
  return { valid: errors.length === 0, errors };
}

export function verifySha256Buffer(buffer, expectedSha256) {
  const actual = crypto.createHash("sha256").update(buffer).digest("hex");
  if (actual !== expectedSha256.toLowerCase()) {
    throw new Error(
      `SHA-256 mismatch: expected ${expectedSha256.toLowerCase()}, got ${actual}`,
    );
  }
  return actual;
}

export function parseShasums256(shasumsText, filename) {
  for (const rawLine of shasumsText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line);
    if (!match) continue;
    const [, digest, file] = match;
    if (file.trim() === filename) {
      return digest.toLowerCase();
    }
  }
  throw new Error(`Missing SHA-256 entry for ${filename} in SHASUMS256.txt`);
}

export function verifyNodeBinary(binaryPath, expectedVersion = NODE_VERSION) {
  const normalizedExpected = expectedVersion.startsWith("v")
    ? expectedVersion
    : `v${expectedVersion}`;
  const versionOutput = execFileSync(binaryPath, ["--version"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  if (versionOutput !== normalizedExpected) {
    throw new Error(
      `Node binary ${binaryPath} returned unexpected --version output: expected ${normalizedExpected}, got ${versionOutput}`,
    );
  }
  execFileSync(
    binaryPath,
    [
      "-e",
      "import('node:sqlite').then((m) => { if (!m?.DatabaseSync) process.exit(1); })",
    ],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  return { version: versionOutput };
}

export async function inspectInstalledNode({
  outputDir = DEFAULT_OUTPUT_DIR,
  target = detectHostTarget(),
  manifest = NODE_MANIFEST,
  verifyExecutable = false,
} = {}) {
  const fileName = binaryFilenameForTarget(target, manifest);
  const binaryPath = path.join(outputDir, fileName);
  const missing = [];
  let version = null;

  if (!fs.existsSync(binaryPath)) {
    missing.push(fileName);
  } else {
    const stat = fs.statSync(binaryPath);
    if (!stat.isFile() || stat.size === 0) {
      missing.push(`${fileName} (empty or non-file)`);
    } else if (process.platform !== "win32" && (stat.mode & 0o111) === 0) {
      missing.push(`${fileName} (not executable)`);
    } else if (verifyExecutable && tryDetectHostTarget() === target) {
      try {
        version = verifyNodeBinary(binaryPath, manifest[target].version).version;
      } catch (err) {
        missing.push(
          `${fileName} (verification failed: ${err instanceof Error ? err.message : String(err)})`,
        );
      }
    }
  }

  return {
    outputDir,
    binaryPath,
    target,
    installed: missing.length === 0,
    missing,
    version,
  };
}

function findExtractedNodeBinary(stagingDir, exeSuffix) {
  const expectedRel = exeSuffix
    ? "node.exe"
    : path.join("bin", "node");

  const direct = path.join(stagingDir, expectedRel);
  if (fs.existsSync(direct) && fs.statSync(direct).isFile()) {
    return direct;
  }

  const entries = fs.readdirSync(stagingDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const candidate = path.join(stagingDir, entry.name, expectedRel);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }

  throw new Error(
    `Extracted Node archive does not contain ${expectedRel}`,
  );
}

function assertHttpsResponse(response, fetcher) {
  if (fetcher === fetch && response.url && !response.url.startsWith("https://")) {
    throw new Error(`Refusing insecure non-HTTPS response URL: ${response.url}`);
  }
}

export async function fetchAndInstallNode({
  target,
  outputDir = DEFAULT_OUTPUT_DIR,
  manifest = NODE_MANIFEST,
  fetcher = fetch,
  verifyHostBinary = true,
}) {
  if (!SUPPORTED_TARGETS.includes(target)) {
    throw new Error(
      `Unsupported target '${target}'. Supported: ${SUPPORTED_TARGETS.join(", ")}`,
    );
  }
  const validation = validateManifest(manifest);
  if (!validation.valid) {
    throw new Error(`Invalid manifest: ${validation.errors.join("; ")}`);
  }

  const entry = manifest[target];
  const shasumsResponse = await fetcher(entry.shasumsUrl);
  assertHttpsResponse(shasumsResponse, fetcher);
  if (!shasumsResponse.ok) {
    throw new Error(
      `Failed to download Node ${entry.version} SHASUMS256.txt: HTTP ${shasumsResponse.status}`,
    );
  }
  const shasumsText = await shasumsResponse.text();
  const shasumsDigest = parseShasums256(shasumsText, entry.filename);
  if (shasumsDigest !== entry.sha256.toLowerCase()) {
    throw new Error(
      `SHASUMS256.txt mismatch for ${entry.filename}: manifest has ${entry.sha256.toLowerCase()}, SHASUMS256.txt has ${shasumsDigest}`,
    );
  }

  const response = await fetcher(entry.url);
  assertHttpsResponse(response, fetcher);
  if (!response.ok) {
    throw new Error(
      `Failed to download Node ${entry.version} for ${target}: HTTP ${response.status}`,
    );
  }
  const archiveBytes = Buffer.from(await response.arrayBuffer());
  verifySha256Buffer(archiveBytes, entry.sha256);
  verifySha256Buffer(archiveBytes, shasumsDigest);

  const binaryFilename = binaryFilenameForTarget(target, manifest);
  const destinationPath = path.join(outputDir, binaryFilename);
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "oe-node24-"));

  try {
    const archivePath = path.join(tmpDir, `node.${entry.archiveType}`);
    const stagingDir = path.join(tmpDir, "extract");
    await fsp.mkdir(stagingDir, { recursive: true });
    await fsp.writeFile(archivePath, archiveBytes);

    if (entry.archiveType === "tar.gz") {
      execFileSync("tar", ["-xzf", archivePath, "-C", stagingDir], {
        stdio: "pipe",
      });
    } else if (entry.archiveType === "zip") {
      if (process.platform === "win32") {
        // Extract only node.exe directly via .NET ZipFile instead of Expand-Archive,
        // avoiding Windows MAX_PATH failures on deep node_modules/npm paths inside the zip.
        const escapedArchive = archivePath.replace(/'/g, "''");
        const escapedDest = path.join(stagingDir, "node.exe").replace(/'/g, "''");
        const psScript = [
          "$ErrorActionPreference = 'Stop'",
          "Add-Type -AssemblyName System.IO.Compression.FileSystem",
          `$zip = [System.IO.Compression.ZipFile]::OpenRead('${escapedArchive}')`,
          "try {",
          "  $entry = $zip.Entries | Where-Object { $_.FullName -match '(^|/)node\\.exe$' } | Select-Object -First 1",
          "  if (-not $entry) { throw 'node.exe not found inside Node zip archive' }",
          `  [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, '${escapedDest}', $true)`,
          "} finally { $zip.Dispose() }",
        ].join("; ");
        execFileSync("powershell.exe", ["-NoProfile", "-Command", psScript], {
          stdio: "pipe",
        });
      } else {
        execFileSync("unzip", ["-q", archivePath, "-d", stagingDir], {
          stdio: "pipe",
        });
      }
    } else {
      throw new Error(`Unsupported archive type: ${entry.archiveType}`);
    }

    const extractedBinary = findExtractedNodeBinary(stagingDir, entry.exeSuffix);
    await fsp.mkdir(outputDir, { recursive: true });
    const tempOut = path.join(outputDir, `.${binaryFilename}.tmp-${process.pid}`);
    await fsp.copyFile(extractedBinary, tempOut);
    if (!entry.exeSuffix) {
      await fsp.chmod(tempOut, 0o755);
    }
    await fsp.rename(tempOut, destinationPath);
    if (!entry.exeSuffix) {
      await fsp.chmod(destinationPath, 0o755);
    }

    if (verifyHostBinary && tryDetectHostTarget() === target) {
      verifyNodeBinary(destinationPath, entry.version);
    }
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }

  return inspectInstalledNode({
    outputDir,
    target,
    manifest,
    verifyExecutable: verifyHostBinary,
  });
}

function parseArgs(argv) {
  const opts = {
    help: false,
    check: false,
    requireInstalled: false,
    json: false,
    target: null,
    outputDir: DEFAULT_OUTPUT_DIR,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--check") {
      opts.check = true;
    } else if (arg === "--require-installed") {
      opts.requireInstalled = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--target") {
      const next = argv[++i];
      if (!next) throw new Error("--target requires a value");
      opts.target = next;
    } else if (arg.startsWith("--target=")) {
      opts.target = arg.slice("--target=".length);
    } else if (arg === "--output-dir") {
      const next = argv[++i];
      if (!next) throw new Error("--output-dir requires a value");
      opts.outputDir = path.resolve(next);
    } else if (arg.startsWith("--output-dir=")) {
      opts.outputDir = path.resolve(arg.slice("--output-dir=".length));
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

function printHelp() {
  process.stdout.write(
    [
      "Usage: node apps/desktop/scripts/fetch-node-runtime.mjs [options]",
      "",
      "Fetch and verify bundled Node 24 LTS runtime binary for OwnEverything Desktop.",
      "",
      "Options:",
      "  --target <triple>       Target triple (default: auto-detected host)",
      "  --check                 Offline manifest & extracted-binary verification (no network)",
      "  --require-installed     With --check, exit non-zero if binary is missing or invalid",
      "  --output-dir <dir>      Destination directory (default: apps/desktop/src-tauri/binaries)",
      "  --json                  Emit JSON status output in --check mode",
      "  -h, --help              Show this help message",
      "",
      `Supported targets: ${SUPPORTED_TARGETS.join(", ")}`,
      `Node version: ${NODE_VERSION}`,
      "",
    ].join("\n"),
  );
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const target = opts.target ?? detectHostTarget();
  if (!SUPPORTED_TARGETS.includes(target)) {
    throw new Error(
      `Unsupported target '${target}'. Supported: ${SUPPORTED_TARGETS.join(", ")}`,
    );
  }

  if (opts.check) {
    const manifestValidation = validateManifest(NODE_MANIFEST);
    if (!manifestValidation.valid) {
      throw new Error(
        `Manifest validation failed: ${manifestValidation.errors.join("; ")}`,
      );
    }
    const entry = NODE_MANIFEST[target];
    const installState = await inspectInstalledNode({
      outputDir: opts.outputDir,
      target,
      manifest: NODE_MANIFEST,
      verifyExecutable: opts.requireInstalled,
    });
    const report = {
      ok: opts.requireInstalled ? installState.installed : true,
      nodeMajor: NODE_MAJOR,
      nodeVersion: entry.version,
      target,
      supportedTargets: SUPPORTED_TARGETS,
      manifestValid: manifestValidation.valid,
      sha256: entry.sha256,
      installed: installState.installed,
      binaryPath: installState.binaryPath,
      outputDir: installState.outputDir,
      missing: installState.missing,
      verifiedVersion: installState.version,
    };
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      process.stdout.write(
        `Node ${entry.version} manifest OK for ${target} (installed=${installState.installed})\n`,
      );
      if (!installState.installed) {
        process.stdout.write(
          `Missing bundled artifacts: ${installState.missing.join(", ")}\n`,
        );
      }
    }
    if (opts.requireInstalled && !installState.installed) {
      process.exitCode = 1;
    }
    return;
  }

  const result = await fetchAndInstallNode({
    target,
    outputDir: opts.outputDir,
  });
  process.stdout.write(
    `Installed Node ${NODE_VERSION} for ${target} at ${result.binaryPath}\n`,
  );
}

const isEntrypoint =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main().catch((err) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
