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
  "resources",
  "postgres",
  "17",
);

export const POSTGRES_MAJOR = 17;
export const POSTGRES_VERSION = "17.4.0";

export const SUPPORTED_TARGETS = [
  "aarch64-apple-darwin",
  "x86_64-apple-darwin",
  "x86_64-pc-windows-msvc",
  "x86_64-unknown-linux-gnu",
];

export const REQUIRED_BINARIES = [
  "initdb",
  "pg_ctl",
  "postgres",
  "psql",
  "pg_dump",
  "pg_restore",
  "pg_isready",
];

export const EMPTY_SHA256 =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

export const FORBIDDEN_MACHO_PREFIXES = [
  "/opt/homebrew/",
  "/usr/local/",
  "/Users/runner/",
  "/nix/store/",
];

const PRUNED_LIB_DIRS = new Set(["pgxs", "pkgconfig", "bitcode"]);
const PRUNED_LIB_EXTENSIONS = new Set([".a", ".la", ".lib"]);
const PRUNED_SHARE_DIRS = new Set(["doc", "man"]);

const OPENSSL_LIB_DIRS = [
  "/opt/homebrew/opt/openssl@3/lib",
  "/usr/local/opt/openssl@3/lib",
];

export const PG17_MANIFEST = {
  "aarch64-apple-darwin": {
    version: POSTGRES_VERSION,
    url: `https://github.com/theseus-rs/postgresql-binaries/releases/download/${POSTGRES_VERSION}/postgresql-${POSTGRES_VERSION}-aarch64-apple-darwin.tar.gz`,
    sha256: "f2b529d10e21651077f0e5d51c6f7b019a74b229dcb3d5335e5e04f27d5cb229",
    archiveType: "tar.gz",
    exeSuffix: "",
  },
  "x86_64-apple-darwin": {
    version: POSTGRES_VERSION,
    url: `https://github.com/theseus-rs/postgresql-binaries/releases/download/${POSTGRES_VERSION}/postgresql-${POSTGRES_VERSION}-x86_64-apple-darwin.tar.gz`,
    sha256: "820a8eb4f5f8f0c31e39a046c774cc4b270b8e3a9fa96fa37a076f111ab71c0a",
    archiveType: "tar.gz",
    exeSuffix: "",
  },
  "x86_64-pc-windows-msvc": {
    version: POSTGRES_VERSION,
    url: `https://github.com/theseus-rs/postgresql-binaries/releases/download/${POSTGRES_VERSION}/postgresql-${POSTGRES_VERSION}-x86_64-pc-windows-msvc.tar.gz`,
    sha256: "5ccf555b7189152b729d41ff3e2169a325fb93480515ab72eb3e66916874f97d",
    archiveType: "tar.gz",
    exeSuffix: ".exe",
  },
  "x86_64-unknown-linux-gnu": {
    version: POSTGRES_VERSION,
    url: `https://github.com/theseus-rs/postgresql-binaries/releases/download/${POSTGRES_VERSION}/postgresql-${POSTGRES_VERSION}-x86_64-unknown-linux-gnu.tar.gz`,
    sha256: "945de95d7e391a9010908fb4b66d7f89058efacd84bbd8572e044286bc626087",
    archiveType: "tar.gz",
    exeSuffix: "",
  },
};

export function detectHostTarget(platform = process.platform, arch = process.arch) {
  if (platform === "darwin" && arch === "arm64") return "aarch64-apple-darwin";
  if (platform === "darwin" && arch === "x64") return "x86_64-apple-darwin";
  if (platform === "win32" && arch === "x64") return "x86_64-pc-windows-msvc";
  if (platform === "linux" && arch === "x64") return "x86_64-unknown-linux-gnu";
  throw new Error(`Unsupported host platform/arch: ${platform}/${arch}`);
}

export function validateManifest(manifest = PG17_MANIFEST) {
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

export function isMachOBinary(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(4);
    const bytesRead = fs.readSync(fd, buf, 0, 4, 0);
    if (bytesRead < 4) return false;
    const magicBE = buf.readUInt32BE(0);
    return (
      magicBE === 0xfeedface ||
      magicBE === 0xcefaedfe ||
      magicBE === 0xfeedfacf ||
      magicBE === 0xcffaedfe ||
      magicBE === 0xcafebabe ||
      magicBE === 0xbebafeca
    );
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function parseOtoolDeps(otoolOutput) {
  const lines = otoolOutput.split(/\r?\n/);
  const deps = [];
  for (let i = 1; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    const match = /^(.+?)\s+\(compatibility version /.exec(trimmed);
    if (match) {
      deps.push(match[1]);
    } else {
      deps.push(trimmed.split(/\s+/)[0]);
    }
  }
  return deps;
}

export function parseOtoolId(otoolDOutput) {
  const lines = otoolDOutput
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2) return null;
  return lines[1];
}

export function isForbiddenMachoRef(ref) {
  return FORBIDDEN_MACHO_PREFIXES.some((prefix) => ref.startsWith(prefix));
}

function defaultExecCmd(cmd, args) {
  return execFileSync(cmd, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function resolveOpenSslDylibSource(dylibName, referencedPath) {
  if (referencedPath && fs.existsSync(referencedPath)) {
    return referencedPath;
  }
  for (const dir of OPENSSL_LIB_DIRS) {
    const candidate = path.join(dir, dylibName);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function collectMachoFilesRecursive(rootDir) {
  const results = [];
  if (!fs.existsSync(rootDir)) return results;

  const walk = (dir) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && isMachOBinary(fullPath)) {
        results.push(fullPath);
      }
    }
  };
  walk(rootDir);
  return results;
}

function relativeLoaderPath(fromMachoPath, toTargetPath) {
  const rel = path
    .relative(path.dirname(fromMachoPath), toTargetPath)
    .split(path.sep)
    .join("/");
  return `@loader_path/${rel}`;
}

export async function relocateDarwinPostgresDylibs(
  outputDir,
  { execCmd = defaultExecCmd, adhocSign = true } = {},
) {
  const binDir = path.join(outputDir, "bin");
  const libDir = path.join(outputDir, "lib");

  const collectMachoTargets = () => {
    const files = [];
    for (const full of collectMachoFilesRecursive(binDir)) {
      files.push({ path: full, inBin: true });
    }
    for (const full of collectMachoFilesRecursive(libDir)) {
      files.push({ path: full, inBin: false });
    }
    return files;
  };

  // Ensure OpenSSL 3 dylibs referenced by postgres/libpq are copied into lib/ (and transitively libssl -> libcrypto).
  const processedOpenSsl = new Set();
  let copiedNewDylib = true;
  while (copiedNewDylib) {
    copiedNewDylib = false;
    for (const target of collectMachoTargets()) {
      const deps = parseOtoolDeps(execCmd("otool", ["-L", target.path]));
      for (const dep of deps) {
        const base = path.basename(dep);
        if (
          (base === "libssl.3.dylib" || base === "libcrypto.3.dylib") &&
          !processedOpenSsl.has(base)
        ) {
          processedOpenSsl.add(base);
          const dst = path.join(libDir, base);
          if (!fs.existsSync(dst)) {
            const src = resolveOpenSslDylibSource(base, isForbiddenMachoRef(dep) ? dep : null);
            if (!src) {
              throw new Error(
                `Unable to locate ${base} (referenced by ${path.basename(target.path)} as ${dep})`,
              );
            }
            const realSrc = fs.realpathSync(src);
            await fsp.copyFile(realSrc, dst);
            await fsp.chmod(dst, 0o755);
            copiedNewDylib = true;
          }
        }
      }
    }
  }

  for (const target of collectMachoTargets()) {
    await fsp.chmod(target.path, 0o755);
    let modified = false;
    const baseName = path.basename(target.path);

    if (!target.inBin) {
      const currentId = parseOtoolId(execCmd("otool", ["-D", target.path]));
      const desiredId = `@loader_path/${baseName}`;
      if (
        currentId &&
        currentId !== desiredId &&
        (isForbiddenMachoRef(currentId) ||
          baseName === "libpq.5.dylib" ||
          baseName === "libssl.3.dylib" ||
          baseName === "libcrypto.3.dylib")
      ) {
        execCmd("install_name_tool", ["-id", desiredId, target.path]);
        modified = true;
      }
    }

    const deps = parseOtoolDeps(execCmd("otool", ["-L", target.path]));
    for (const dep of deps) {
      if (!isForbiddenMachoRef(dep)) continue;
      const depBase = path.basename(dep);
      const replacement = relativeLoaderPath(target.path, path.join(libDir, depBase));
      execCmd("install_name_tool", ["-change", dep, replacement, target.path]);
      modified = true;
    }

    if (modified && adhocSign) {
      execCmd("codesign", ["--force", "--sign", "-", target.path]);
    }
  }

  const violations = auditDarwinPostgresMacho(outputDir, { execCmd });
  if (violations.length > 0) {
    throw new Error(
      `PostgreSQL Mach-O relocation audit failed:\n${violations.join("\n")}`,
    );
  }
}

export function auditDarwinPostgresMacho(
  outputDir,
  { execCmd = defaultExecCmd } = {},
) {
  const violations = [];
  const resolvedRoot = path.resolve(outputDir);
  const scanDirs = [path.join(outputDir, "bin"), path.join(outputDir, "lib")];
  for (const dir of scanDirs) {
    for (const fullPath of collectMachoFilesRecursive(dir)) {
      const rel = path.relative(outputDir, fullPath);
      const deps = parseOtoolDeps(execCmd("otool", ["-L", fullPath]));
      const selfId = parseOtoolId(execCmd("otool", ["-D", fullPath]));
      if (selfId && isForbiddenMachoRef(selfId)) {
        violations.push(`${rel}: forbidden install name ${selfId}`);
      }
      for (const dep of deps) {
        if (dep === selfId) continue;
        if (isForbiddenMachoRef(dep)) {
          violations.push(`${rel}: forbidden dependency ${dep}`);
        } else if (dep.startsWith("@loader_path/")) {
          const suffix = dep.slice("@loader_path/".length);
          const resolvedDep = path.resolve(path.dirname(fullPath), suffix);
          const withinRoot =
            resolvedDep === resolvedRoot ||
            resolvedDep.startsWith(`${resolvedRoot}${path.sep}`);
          if (!withinRoot || !fs.existsSync(resolvedDep)) {
            violations.push(`${rel}: unresolved @loader_path dependency ${dep}`);
          }
        }
      }
    }
  }
  return violations;
}

export async function inspectInstalledPg17(
  outputDir = DEFAULT_OUTPUT_DIR,
  exeSuffix = "",
  { verifyMacho = false } = {},
) {
  const binDir = path.join(outputDir, "bin");
  const libDir = path.join(outputDir, "lib");
  const shareBki = path.join(outputDir, "share", "postgres.bki");

  const missing = [];
  for (const bin of REQUIRED_BINARIES) {
    const candidate = path.join(binDir, `${bin}${exeSuffix}`);
    if (!fs.existsSync(candidate)) {
      missing.push(path.relative(outputDir, candidate));
    }
  }
  if (exeSuffix === ".exe" && fs.existsSync(binDir)) {
    const binEntries = fs.readdirSync(binDir);
    const dlls = binEntries.filter((name) => name.toLowerCase().endsWith(".dll"));
    if (dlls.length === 0) {
      missing.push("bin/*.dll");
    } else if (!dlls.some((name) => name.toLowerCase() === "libpq.dll")) {
      missing.push("bin/libpq.dll");
    }
  }
  if (!fs.existsSync(libDir)) {
    missing.push("lib/");
  }
  if (!fs.existsSync(shareBki)) {
    missing.push("share/postgres.bki");
  }
  if (missing.length === 0 && verifyMacho && process.platform === "darwin" && !exeSuffix) {
    const machoViolations = auditDarwinPostgresMacho(outputDir);
    missing.push(...machoViolations);
  }
  return {
    outputDir,
    installed: missing.length === 0,
    missing,
  };
}

function findExtractedRoot(stagingDir) {
  if (fs.existsSync(path.join(stagingDir, "bin"))) {
    return stagingDir;
  }
  const entries = fs.readdirSync(stagingDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory()) {
      const candidate = path.join(stagingDir, entry.name);
      if (fs.existsSync(path.join(candidate, "bin"))) {
        return candidate;
      }
    }
  }
  throw new Error("Extracted PostgreSQL archive does not contain a bin/ directory");
}

async function copyPrunedLibTree(srcLib, targetLib) {
  const copyDir = async (srcDir, dstDir) => {
    await fsp.mkdir(dstDir, { recursive: true });
    const entries = fs.readdirSync(srcDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (srcDir === srcLib && PRUNED_LIB_DIRS.has(entry.name)) {
        continue;
      }
      const srcPath = path.join(srcDir, entry.name);
      const dstPath = path.join(dstDir, entry.name);
      const ext = path.extname(entry.name).toLowerCase();
      if (PRUNED_LIB_EXTENSIONS.has(ext)) {
        continue;
      }

      if (entry.isSymbolicLink()) {
        // Skip unversioned linker aliases (e.g. libpq.dylib -> libpq.5.dylib) whose real target
        // lives in the same directory so we don't ship duplicate Mach-O dylibs or stray symlinks.
        let resolved;
        try {
          resolved = fs.realpathSync(srcPath);
        } catch {
          continue;
        }
        if (
          path.dirname(resolved) === fs.realpathSync(srcDir) &&
          path.basename(resolved) !== entry.name &&
          (ext === ".dylib" || ext === ".so")
        ) {
          continue;
        }
        const resolvedStat = fs.statSync(resolved);
        if (resolvedStat.isDirectory()) {
          await copyDir(resolved, dstPath);
        } else if (resolvedStat.isFile()) {
          await fsp.copyFile(resolved, dstPath);
          await fsp.chmod(dstPath, resolvedStat.mode & 0o777);
        }
        continue;
      }

      if (entry.isDirectory()) {
        await copyDir(srcPath, dstPath);
      } else if (entry.isFile()) {
        const st = fs.statSync(srcPath);
        await fsp.copyFile(srcPath, dstPath);
        await fsp.chmod(dstPath, st.mode & 0o777);
      }
    }
  };

  await copyDir(srcLib, targetLib);
}

async function copyPrunedShareTree(srcShare, targetShare) {
  const entries = fs.readdirSync(srcShare, { withFileTypes: true });
  for (const entry of entries) {
    if (PRUNED_SHARE_DIRS.has(entry.name)) continue;
    await fsp.cp(path.join(srcShare, entry.name), path.join(targetShare, entry.name), {
      recursive: true,
      dereference: true,
    });
  }
}

async function copyFilteredPostgresTree(extractedRoot, outputDir, exeSuffix) {
  const targetBin = path.join(outputDir, "bin");
  const targetLib = path.join(outputDir, "lib");
  const targetShare = path.join(outputDir, "share");

  await fsp.rm(outputDir, { recursive: true, force: true });
  await fsp.mkdir(targetBin, { recursive: true });
  await fsp.mkdir(targetLib, { recursive: true });
  await fsp.mkdir(targetShare, { recursive: true });

  const extractedBinDir = path.join(extractedRoot, "bin");
  for (const bin of REQUIRED_BINARIES) {
    const fileName = `${bin}${exeSuffix}`;
    const src = path.join(extractedBinDir, fileName);
    if (!fs.existsSync(src)) {
      throw new Error(`Required PostgreSQL binary missing from archive: bin/${fileName}`);
    }
    const dst = path.join(targetBin, fileName);
    await fsp.copyFile(src, dst);
    if (!exeSuffix) {
      await fsp.chmod(dst, 0o755);
    }
  }

  // On Windows, PostgreSQL executables load required runtime DLLs (libpq.dll, OpenSSL,
  // ICU, zlib, libxml2, etc.) from the same bin/ directory.
  if (exeSuffix === ".exe" && fs.existsSync(extractedBinDir)) {
    for (const entry of fs.readdirSync(extractedBinDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      if (!entry.name.toLowerCase().endsWith(".dll")) continue;
      await fsp.copyFile(
        path.join(extractedBinDir, entry.name),
        path.join(targetBin, entry.name),
      );
    }
  }

  const srcLib = path.join(extractedRoot, "lib");
  if (!fs.existsSync(srcLib)) {
    throw new Error("Required PostgreSQL lib/ directory missing from archive");
  }
  await copyPrunedLibTree(srcLib, targetLib);

  const srcShareDirect = path.join(extractedRoot, "share");
  const srcSharePg = path.join(extractedRoot, "share", "postgresql");
  if (fs.existsSync(path.join(srcShareDirect, "postgres.bki"))) {
    await copyPrunedShareTree(srcShareDirect, targetShare);
  } else if (fs.existsSync(path.join(srcSharePg, "postgres.bki"))) {
    await copyPrunedShareTree(srcSharePg, targetShare);
  } else if (fs.existsSync(srcShareDirect)) {
    await copyPrunedShareTree(srcShareDirect, targetShare);
  } else {
    throw new Error("Required PostgreSQL share/ directory missing from archive");
  }
}

export async function fetchAndInstallPg17({
  target,
  outputDir = DEFAULT_OUTPUT_DIR,
  manifest = PG17_MANIFEST,
  fetcher = fetch,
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
  const response = await fetcher(entry.url);
  if (!response.ok) {
    throw new Error(
      `Failed to download PostgreSQL ${entry.version} for ${target}: HTTP ${response.status}`,
    );
  }
  const archiveBytes = Buffer.from(await response.arrayBuffer());
  verifySha256Buffer(archiveBytes, entry.sha256);

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "oe-pg17-"));
  try {
    const archivePath = path.join(tmpDir, `postgres.${entry.archiveType}`);
    const stagingDir = path.join(tmpDir, "extract");
    await fsp.mkdir(stagingDir, { recursive: true });
    await fsp.writeFile(archivePath, archiveBytes);

    if (entry.archiveType === "tar.gz") {
      execFileSync("tar", ["-xzf", archivePath, "-C", stagingDir], {
        stdio: "pipe",
      });
    } else {
      throw new Error(`Unsupported archive type: ${entry.archiveType}`);
    }

    const extractedRoot = findExtractedRoot(stagingDir);
    await copyFilteredPostgresTree(extractedRoot, outputDir, entry.exeSuffix);
    if (process.platform === "darwin" && target.endsWith("-apple-darwin")) {
      await relocateDarwinPostgresDylibs(outputDir);
    }
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }

  return inspectInstalledPg17(outputDir, entry.exeSuffix, {
    verifyMacho: process.platform === "darwin" && target.endsWith("-apple-darwin"),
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
      "Usage: node apps/desktop/scripts/fetch-postgres-17.mjs [options]",
      "",
      "Fetch and verify embedded PostgreSQL 17 binaries for OwnEverything Desktop.",
      "",
      "Options:",
      "  --target <triple>       Target triple (default: auto-detected host)",
      "  --check                 Offline manifest & extracted-binary verification (no network)",
      "  --require-installed     With --check, exit non-zero if binaries are not yet extracted",
      "  --output-dir <dir>      Destination directory (default: apps/desktop/src-tauri/resources/postgres/17)",
      "  --json                  Emit JSON status output in --check mode",
      "  -h, --help              Show this help message",
      "",
      `Supported targets: ${SUPPORTED_TARGETS.join(", ")}`,
      `Required binaries: ${REQUIRED_BINARIES.join(", ")}`,
      `PostgreSQL version: ${POSTGRES_VERSION}`,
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
    const manifestValidation = validateManifest(PG17_MANIFEST);
    if (!manifestValidation.valid) {
      throw new Error(`Manifest validation failed: ${manifestValidation.errors.join("; ")}`);
    }
    const entry = PG17_MANIFEST[target];
    const installState = await inspectInstalledPg17(opts.outputDir, entry.exeSuffix, {
      verifyMacho:
        opts.requireInstalled &&
        process.platform === "darwin" &&
        target.endsWith("-apple-darwin"),
    });
    const report = {
      ok: opts.requireInstalled ? installState.installed : true,
      postgresMajor: POSTGRES_MAJOR,
      postgresVersion: entry.version,
      target,
      supportedTargets: SUPPORTED_TARGETS,
      requiredBinaries: REQUIRED_BINARIES,
      manifestValid: manifestValidation.valid,
      sha256: entry.sha256,
      installed: installState.installed,
      outputDir: installState.outputDir,
      missing: installState.missing,
    };
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      process.stdout.write(
        `PostgreSQL ${entry.version} manifest OK for ${target} (installed=${installState.installed})\n`,
      );
      if (!installState.installed) {
        process.stdout.write(`Missing bundled artifacts: ${installState.missing.join(", ")}\n`);
      }
    }
    if (opts.requireInstalled && !installState.installed) {
      process.exitCode = 1;
    }
    return;
  }

  const result = await fetchAndInstallPg17({
    target,
    outputDir: opts.outputDir,
  });
  process.stdout.write(
    `Installed PostgreSQL ${POSTGRES_VERSION} for ${target} into ${result.outputDir}\n`,
  );
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main().catch((err) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
