#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, "../../..");

const SEMVER_RE =
  /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/;

export function parseSemver(raw) {
  const m = SEMVER_RE.exec(String(raw ?? "").trim());
  if (!m) return null;
  return {
    major: Number.parseInt(m[1], 10),
    minor: Number.parseInt(m[2], 10),
    patch: Number.parseInt(m[3], 10),
    prerelease: m[4] ? m[4].split(".") : [],
    raw: String(raw).trim(),
  };
}

export function isPrereleaseTag(tag) {
  const parsed = parseSemver(tag);
  return Boolean(parsed && parsed.prerelease.length > 0);
}

export function compareSemver(aRaw, bRaw) {
  const a = parseSemver(aRaw);
  const b = parseSemver(bRaw);
  if (!a || !b) {
    throw new Error(`Invalid SemVer comparison: '${aRaw}' vs '${bRaw}'`);
  }
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;

  const len = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i += 1) {
    const ai = a.prerelease[i];
    const bi = b.prerelease[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) {
      const diff = Number.parseInt(ai, 10) - Number.parseInt(bi, 10);
      if (diff !== 0) return diff;
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1;
    } else if (ai !== bi) {
      return ai < bi ? -1 : 1;
    }
  }
  return 0;
}

export function decideReleasePromotion({ tag, currentLatestTag = "" }) {
  const parsedTag = parseSemver(tag);
  if (!parsedTag) {
    throw new Error(`Release tag '${tag}' is not valid SemVer (expected vX.Y.Z)`);
  }
  if (parsedTag.prerelease.length > 0) {
    return {
      prerelease: true,
      promoteLatest: false,
      reason: "Prerelease tags are never promoted to latest",
    };
  }
  const trimmedLatest = String(currentLatestTag || "").trim();
  if (!trimmedLatest || !parseSemver(trimmedLatest)) {
    return {
      prerelease: false,
      promoteLatest: true,
      reason: "No prior stable latest release found",
    };
  }
  const cmp = compareSemver(tag, trimmedLatest);
  if (cmp >= 0) {
    return {
      prerelease: false,
      promoteLatest: true,
      reason: `${tag} >= current latest ${trimmedLatest}`,
    };
  }
  return {
    prerelease: false,
    promoteLatest: false,
    reason: `${tag} is older than current latest ${trimmedLatest} (maintenance/backport release)`,
  };
}

export function extractCargoPackageVersion(cargoTomlText) {
  let inPackage = false;
  for (const rawLine of cargoTomlText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("[")) {
      inPackage = line === "[package]";
      continue;
    }
    if (inPackage) {
      const m = /^version\s*=\s*"([^"]+)"/.exec(line);
      if (m) return m[1];
    }
  }
  return null;
}

export function extractCargoLockPackageVersion(cargoLockText, packageName) {
  const blocks = cargoLockText.split(/\r?\n\[\[package\]\]\r?\n/);
  for (const block of blocks) {
    const nameMatch = /^name\s*=\s*"([^"]+)"/m.exec(block);
    if (nameMatch?.[1] !== packageName) continue;
    const versionMatch = /^version\s*=\s*"([^"]+)"/m.exec(block);
    if (versionMatch?.[1]) return versionMatch[1];
  }
  return null;
}

export function verifyReleaseVersions({ tag, repoRoot = REPO_ROOT }) {
  const parsed = parseSemver(tag);
  if (!parsed || !String(tag).startsWith("v")) {
    return {
      ok: false,
      expectedVersion: null,
      versions: {},
      errors: [`Release tag '${tag}' must start with 'v' and be valid SemVer`],
    };
  }
  const expectedVersion = String(tag).slice(1);
  const errors = [];

  const rootPkg = JSON.parse(
    fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"),
  );
  const desktopPkg = JSON.parse(
    fs.readFileSync(path.join(repoRoot, "apps/desktop/package.json"), "utf8"),
  );
  const tauriConf = JSON.parse(
    fs.readFileSync(
      path.join(repoRoot, "apps/desktop/src-tauri/tauri.conf.json"),
      "utf8",
    ),
  );
  const cargoToml = fs.readFileSync(
    path.join(repoRoot, "apps/desktop/src-tauri/Cargo.toml"),
    "utf8",
  );
  const cargoLock = fs.readFileSync(
    path.join(repoRoot, "apps/desktop/src-tauri/Cargo.lock"),
    "utf8",
  );

  const versions = {
    "package.json": rootPkg.version ?? null,
    "apps/desktop/package.json": desktopPkg.version ?? null,
    "apps/desktop/src-tauri/tauri.conf.json": tauriConf.version ?? null,
    "apps/desktop/src-tauri/Cargo.toml": extractCargoPackageVersion(cargoToml),
    "apps/desktop/src-tauri/Cargo.lock": extractCargoLockPackageVersion(
      cargoLock,
      "owneverything-desktop",
    ),
  };

  for (const [file, actual] of Object.entries(versions)) {
    if (actual !== expectedVersion) {
      errors.push(
        `${file} has version '${actual ?? "(missing)"}', expected '${expectedVersion}' for tag ${tag}`,
      );
    }
  }

  return {
    ok: errors.length === 0,
    expectedVersion,
    versions,
    errors,
  };
}

function parseArgs(argv) {
  const opts = {
    help: false,
    tag: "",
    repoRoot: REPO_ROOT,
    decideLatest: false,
    currentLatest: "",
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--decide-latest") {
      opts.decideLatest = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--tag") {
      opts.tag = argv[++i];
    } else if (arg.startsWith("--tag=")) {
      opts.tag = arg.slice("--tag=".length);
    } else if (arg === "--current-latest") {
      opts.currentLatest = argv[++i] ?? "";
    } else if (arg.startsWith("--current-latest=")) {
      opts.currentLatest = arg.slice("--current-latest=".length);
    } else if (arg === "--repo-root") {
      opts.repoRoot = path.resolve(argv[++i]);
    } else if (arg.startsWith("--repo-root=")) {
      opts.repoRoot = path.resolve(arg.slice("--repo-root=".length));
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(
      [
        "Usage: node apps/desktop/scripts/verify-release-versions.mjs --tag vX.Y.Z [options]",
        "",
        "Verifies all monorepo + desktop Cargo/Tauri manifests match the release tag,",
        "or computes SemVer release promotion flags (--decide-latest).",
        "",
      ].join("\n"),
    );
    return;
  }
  if (!opts.tag) {
    throw new Error("--tag <vX.Y.Z> is required");
  }

  if (opts.decideLatest) {
    const decision = decideReleasePromotion({
      tag: opts.tag,
      currentLatestTag: opts.currentLatest,
    });
    process.stdout.write(`${JSON.stringify(decision)}\n`);
    return;
  }

  const report = verifyReleaseVersions({
    tag: opts.tag,
    repoRoot: opts.repoRoot,
  });
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else if (report.ok) {
    process.stdout.write(
      `Release version lockstep OK for ${opts.tag} (${Object.keys(report.versions).length} manifests verified)\n`,
    );
  } else {
    process.stderr.write(
      `Release version check FAILED for ${opts.tag}:\n${report.errors.map((e) => `  - ${e}`).join("\n")}\n`,
    );
  }
  if (!report.ok) {
    process.exitCode = 1;
  }
}

const isEntrypoint =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}
