import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SUITE_ROOT = path.resolve(__dirname, "..");

export function findRepoRoot(startDir = SUITE_ROOT) {
  const explicit = process.env["OWNEVERYTHING_REPO_ROOT"]?.trim();
  if (explicit) {
    const resolved = path.resolve(explicit);
    if (!fs.existsSync(path.join(resolved, "pnpm-workspace.yaml"))) {
      throw new Error(
        `OWNEVERYTHING_REPO_ROOT=${resolved} does not contain pnpm-workspace.yaml`,
      );
    }
    return resolved;
  }

  for (const base of [startDir, process.cwd()]) {
    let dir = path.resolve(base);
    for (let i = 0; i < 12; i += 1) {
      if (fs.existsSync(path.join(dir, "pnpm-workspace.yaml"))) {
        return dir;
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  throw new Error(
    "Unable to locate OwnEverything repository root (pnpm-workspace.yaml). Pass --repo <path> or set OWNEVERYTHING_REPO_ROOT.",
  );
}

function parseTierList(val) {
  const parts = val.split(",").map((v) => v.trim());
  if (parts.length === 0 || parts.some((p) => !p)) {
    throw new Error(`Invalid --tier value: ${val}`);
  }
  const tiers = [];
  for (const part of parts) {
    if (!/^[1-5]$/.test(part)) {
      throw new Error(`Invalid --tier value: ${part} (expected 1, 2, 3, 4, 5, or all)`);
    }
    const num = Number(part);
    if (!tiers.includes(num)) tiers.push(num);
  }
  return tiers;
}

export function parseCliArgs(argv = process.argv.slice(2)) {
  const opts = {
    tiers: null,
    tiersExplicit: false,
    features: null,
    list: false,
    json: false,
    dryRun: false,
    selfTest: false,
    baseUrl: process.env["OWNEVERYTHING_E2E_BASE_URL"]?.trim() || null,
    repo: null,
    skipBuild: process.env["OWNEVERYTHING_E2E_SKIP_BUILD"] === "1",
    keep: process.env["OWNEVERYTHING_E2E_KEEP"] === "1",
    headless: process.env["OWNEVERYTHING_E2E_HEADLESS"] !== "false",
    setupCode: process.env["OWNEVERYTHING_SETUP_CODE"]?.trim() || null,
    ownerEmail: process.env["OWNEVERYTHING_OWNER_EMAIL"]?.trim() || null,
    ownerPassword: process.env["OWNEVERYTHING_OWNER_PASSWORD"]?.trim() || null,
    timeoutMs: Number(process.env["OWNEVERYTHING_E2E_TIMEOUT_MS"] || 60_000),
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--list") {
      opts.list = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--dry-run") {
      opts.dryRun = true;
    } else if (arg === "--self-test") {
      opts.selfTest = true;
    } else if (arg === "--skip-build") {
      opts.skipBuild = true;
    } else if (arg === "--keep") {
      opts.keep = true;
    } else if (arg === "--tier") {
      const val = argv[++i];
      if (!val) throw new Error("--tier requires a value");
      opts.tiersExplicit = true;
      if (val !== "all") {
        opts.tiers = parseTierList(val);
      } else {
        opts.tiers = null;
      }
    } else if (arg.startsWith("--tier=")) {
      const val = arg.slice("--tier=".length);
      opts.tiersExplicit = true;
      if (val !== "all") {
        opts.tiers = parseTierList(val);
      } else {
        opts.tiers = null;
      }
    } else if (arg === "--feature") {
      const val = argv[++i];
      if (!val) throw new Error("--feature requires a value");
      opts.features = val
        .split(",")
        .map((v) => v.trim().toLowerCase())
        .filter(Boolean);
      if (opts.features.length === 0) throw new Error("--feature requires a non-empty value");
    } else if (arg.startsWith("--feature=")) {
      opts.features = arg
        .slice("--feature=".length)
        .split(",")
        .map((v) => v.trim().toLowerCase())
        .filter(Boolean);
      if (opts.features.length === 0) throw new Error("--feature requires a non-empty value");
    } else if (arg === "--base-url") {
      const val = argv[++i];
      if (!val) throw new Error("--base-url requires a value");
      opts.baseUrl = new URL(val).origin;
    } else if (arg.startsWith("--base-url=")) {
      opts.baseUrl = new URL(arg.slice("--base-url=".length)).origin;
    } else if (arg === "--repo") {
      const val = argv[++i];
      if (!val) throw new Error("--repo requires a value");
      opts.repo = path.resolve(val);
    } else if (arg.startsWith("--repo=")) {
      opts.repo = path.resolve(arg.slice("--repo=".length));
    } else if (arg === "--headless") {
      const val = argv[++i];
      if (val !== "true" && val !== "false") {
        throw new Error("--headless requires true or false");
      }
      opts.headless = val === "true";
    } else if (arg.startsWith("--headless=")) {
      const val = arg.slice("--headless=".length);
      if (val !== "true" && val !== "false") {
        throw new Error("--headless requires true or false");
      }
      opts.headless = val === "true";
    } else if (arg === "--setup-code") {
      opts.setupCode = argv[++i] ?? null;
    } else if (arg === "--owner-email") {
      opts.ownerEmail = argv[++i] ?? null;
    } else if (arg === "--owner-password") {
      opts.ownerPassword = argv[++i] ?? null;
    } else if (arg === "--timeout-ms") {
      opts.timeoutMs = Number(argv[++i]);
    } else {
      throw new Error(`Unknown CLI flag: ${arg}`);
    }
  }

  // Default run (without --tier or --feature) executes Tiers 1-4 (141 tests).
  // Use `--tier 5` for Tier 5 adversarial tests or `--tier all` for all 156.
  if (!opts.tiersExplicit && (!opts.features || opts.features.length === 0)) {
    opts.tiers = [1, 2, 3, 4];
  }

  return opts;
}

export function resolveRuntimeConfig(cliOpts) {
  const repoRoot = cliOpts.repo
    ? (() => {
        if (!fs.existsSync(path.join(cliOpts.repo, "pnpm-workspace.yaml"))) {
          throw new Error(
            `--repo ${cliOpts.repo} does not contain pnpm-workspace.yaml`,
          );
        }
        return cliOpts.repo;
      })()
    : findRepoRoot();

  const databaseUrl = process.env["DATABASE_URL"]?.trim() || null;
  const serverEntry = path.join(
    repoRoot,
    "apps/web/.output/server/index.mjs",
  );
  const composeFile = path.join(repoRoot, "deploy/docker-compose.yml");
  const pluginApiPath = path.join(repoRoot, "docs/api/plugin-api.json");

  return {
    ...cliOpts,
    suiteRoot: SUITE_ROOT,
    repoRoot,
    databaseUrl,
    serverEntry,
    composeFile,
    pluginApiPath,
    isolatedMode: !cliOpts.baseUrl,
  };
}
