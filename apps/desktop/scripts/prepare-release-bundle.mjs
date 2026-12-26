#!/usr/bin/env node
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_OUTPUT_DIR as DEFAULT_PG_DIR,
  PG17_MANIFEST,
  detectHostTarget,
  fetchAndInstallPg17,
  inspectInstalledPg17,
} from "./fetch-postgres-17.mjs";
import {
  DEFAULT_OUTPUT_DIR as DEFAULT_NODE_DIR,
  NODE_MANIFEST,
  fetchAndInstallNode,
  inspectInstalledNode,
} from "./fetch-node-runtime.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DESKTOP_ROOT = path.resolve(__dirname, "..");
export const DEFAULT_RELEASE_CONFIG_PATH = path.join(
  DESKTOP_ROOT,
  "src-tauri",
  "tauri.release.conf.json",
);
export const DEFAULT_MANIFEST_PATH = path.join(
  DESKTOP_ROOT,
  "bundle-manifest.json",
);

export function findSymlinksRecursive(rootDir) {
  const symlinks = [];
  if (!fs.existsSync(rootDir)) return symlinks;

  const walk = (dir) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        symlinks.push(path.relative(rootDir, fullPath));
      } else if (entry.isDirectory()) {
        walk(fullPath);
      }
    }
  };
  walk(rootDir);
  return symlinks;
}

export function buildReleaseTauriConfig({
  updaterPubkey = "",
  updaterEndpoint = "",
  createUpdaterArtifacts = false,
  windowsSignScript = "",
  windowsSignCommand = "",
} = {}) {
  const config = {
    build: {
      // prepare-release-bundle already built dist/, dist-sidecar/, and dist-local-web/.
      // Clearing beforeBuildCommand prevents `tauri build` from rebuilding or clobbering assets.
      beforeBuildCommand: "",
    },
    bundle: {
      createUpdaterArtifacts: Boolean(createUpdaterArtifacts),
    },
  };

  if (windowsSignScript.trim()) {
    // Use Tauri 2's structured CommandWithOptions object notation so paths containing
    // spaces (such as `OwnEverything Desktop_0.9.0_x64-setup.exe`) are passed via argv
    // without shell-splitting or quoting bugs.
    config.bundle.windows = {
      signCommand: {
        cmd: "powershell.exe",
        args: [
          "-NoProfile",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          windowsSignScript.trim(),
          "%1",
        ],
      },
    };
  } else if (windowsSignCommand.trim()) {
    config.bundle.windows = {
      signCommand: windowsSignCommand.trim(),
    };
  }

  const pubkey = updaterPubkey.trim();
  if (pubkey) {
    const endpoint =
      updaterEndpoint.trim() ||
      `https://github.com/${process.env.GITHUB_REPOSITORY || "OwnEverythingAI/owneverything"}/releases/latest/download/latest.json`;
    config.plugins = {
      updater: {
        pubkey,
        endpoints: [endpoint],
      },
    };
  }

  return config;
}

function runPnpm(args) {
  const cmd = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
  execFileSync(cmd, args, {
    cwd: DESKTOP_ROOT,
    stdio: "inherit",
    env: process.env,
  });
}

function assertRequiredBundleFiles({ target }) {
  const required = [
    path.join(DESKTOP_ROOT, "dist", "index.html"),
    path.join(DESKTOP_ROOT, "dist-sidecar", "index.mjs"),
    path.join(DESKTOP_ROOT, "dist-sidecar", "sqlite-worker.mjs"),
    path.join(DESKTOP_ROOT, "dist-local-web", ".output", "server", "index.mjs"),
    path.join(DESKTOP_ROOT, "dist-local-web", ".output-migrate", "migrate.mjs"),
    path.join(
      DESKTOP_ROOT,
      "dist-local-web",
      ".output-migrate",
      "migrations",
      "core",
      "meta",
      "_journal.json",
    ),
  ];

  const missing = required
    .filter((p) => !fs.existsSync(p))
    .map((p) => path.relative(DESKTOP_ROOT, p));
  if (missing.length > 0) {
    throw new Error(
      `Missing required staged desktop bundle files for ${target}: ${missing.join(", ")}`,
    );
  }

  for (const dir of [
    path.join(DESKTOP_ROOT, "dist-local-web"),
    DEFAULT_PG_DIR,
  ]) {
    const symlinks = findSymlinksRecursive(dir);
    if (symlinks.length > 0) {
      throw new Error(
        `Unexpected symlink(s) found under ${path.relative(DESKTOP_ROOT, dir)}: ${symlinks.slice(0, 10).join(", ")}`,
      );
    }
  }
}

function parseArgs(argv) {
  const opts = {
    help: false,
    target: null,
    skipFetch: false,
    skipBuild: false,
    configOut: DEFAULT_RELEASE_CONFIG_PATH,
    manifestOut: DEFAULT_MANIFEST_PATH,
    updaterPubkey: process.env.TAURI_UPDATER_PUBKEY || "",
    updaterEndpoint: process.env.TAURI_UPDATER_ENDPOINT || "",
    createUpdaterArtifacts: false,
    windowsSignScript: process.env.WINDOWS_SIGN_SCRIPT || "",
    windowsSignCommand: process.env.WINDOWS_SIGN_COMMAND || "",
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--skip-fetch") {
      opts.skipFetch = true;
    } else if (arg === "--skip-build") {
      opts.skipBuild = true;
    } else if (arg === "--create-updater-artifacts") {
      opts.createUpdaterArtifacts = true;
    } else if (arg === "--target") {
      opts.target = argv[++i];
    } else if (arg.startsWith("--target=")) {
      opts.target = arg.slice("--target=".length);
    } else if (arg === "--config-out") {
      opts.configOut = path.resolve(argv[++i]);
    } else if (arg.startsWith("--config-out=")) {
      opts.configOut = path.resolve(arg.slice("--config-out=".length));
    } else if (arg === "--manifest-out") {
      opts.manifestOut = path.resolve(argv[++i]);
    } else if (arg.startsWith("--manifest-out=")) {
      opts.manifestOut = path.resolve(arg.slice("--manifest-out=".length));
    } else if (arg === "--updater-pubkey") {
      opts.updaterPubkey = argv[++i];
    } else if (arg.startsWith("--updater-pubkey=")) {
      opts.updaterPubkey = arg.slice("--updater-pubkey=".length);
    } else if (arg === "--updater-endpoint") {
      opts.updaterEndpoint = argv[++i];
    } else if (arg.startsWith("--updater-endpoint=")) {
      opts.updaterEndpoint = arg.slice("--updater-endpoint=".length);
    } else if (arg === "--windows-sign-script") {
      opts.windowsSignScript = path.resolve(argv[++i]);
    } else if (arg.startsWith("--windows-sign-script=")) {
      opts.windowsSignScript = path.resolve(
        arg.slice("--windows-sign-script=".length),
      );
    } else if (arg === "--windows-sign-command") {
      opts.windowsSignCommand = argv[++i];
    } else if (arg.startsWith("--windows-sign-command=")) {
      opts.windowsSignCommand = arg.slice("--windows-sign-command=".length);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(
      [
        "Usage: node apps/desktop/scripts/prepare-release-bundle.mjs [options]",
        "",
        "Stages PG17, Node 24, desktop frontend/sidecar, local web assets, and",
        "tauri.release.conf.json before running `tauri build`.",
        "",
        "Options:",
        "  --target <triple>             Target triple (default: host target)",
        "  --skip-fetch                  Reuse already-fetched PG17 and Node binaries",
        "  --skip-build                  Reuse already-built desktop/sidecar/local-web outputs",
        "  --create-updater-artifacts    Set bundle.createUpdaterArtifacts=true in release config",
        "  --updater-pubkey <pubkey>     Tauri Ed25519 updater public key (env: TAURI_UPDATER_PUBKEY)",
        "  --updater-endpoint <url>      Static updater manifest URL (env: TAURI_UPDATER_ENDPOINT)",
        "  --windows-sign-command <cmd>  Tauri bundle.windows.signCommand (env: WINDOWS_SIGN_COMMAND)",
        "  --config-out <path>           Output path for release Tauri config overlay",
        "  --manifest-out <path>         Output path for bundle-manifest.json",
        "",
      ].join("\n"),
    );
    return;
  }

  const target = opts.target ?? detectHostTarget();
  const pgEntry = PG17_MANIFEST[target];
  const nodeEntry = NODE_MANIFEST[target];
  if (!pgEntry || !nodeEntry) {
    throw new Error(`Unsupported target triple '${target}'`);
  }

  if (!opts.skipFetch) {
    await fetchAndInstallPg17({ target, outputDir: DEFAULT_PG_DIR });
    await fetchAndInstallNode({ target, outputDir: DEFAULT_NODE_DIR });
  }

  const pgState = await inspectInstalledPg17(DEFAULT_PG_DIR, pgEntry.exeSuffix, {
    verifyMacho: process.platform === "darwin" && target.endsWith("-apple-darwin"),
  });
  if (!pgState.installed) {
    throw new Error(
      `PostgreSQL 17 staging incomplete for ${target}: ${pgState.missing.join(", ")}`,
    );
  }

  const nodeState = await inspectInstalledNode({
    outputDir: DEFAULT_NODE_DIR,
    target,
    verifyExecutable: true,
  });
  if (!nodeState.installed) {
    throw new Error(
      `Node 24 staging incomplete for ${target}: ${nodeState.missing.join(", ")}`,
    );
  }

  if (!opts.skipBuild) {
    runPnpm(["run", "build"]);
    runPnpm(["run", "build:local-web"]);
  }

  assertRequiredBundleFiles({ target });

  const releaseConfig = buildReleaseTauriConfig({
    updaterPubkey: opts.updaterPubkey,
    updaterEndpoint: opts.updaterEndpoint,
    createUpdaterArtifacts: opts.createUpdaterArtifacts,
    windowsSignScript: opts.windowsSignScript,
    windowsSignCommand: opts.windowsSignCommand,
  });
  await fsp.writeFile(
    opts.configOut,
    `${JSON.stringify(releaseConfig, null, 2)}\n`,
    "utf8",
  );

  const manifest = {
    generatedAt: new Date().toISOString(),
    target,
    postgres: {
      version: pgEntry.version,
      sha256: pgEntry.sha256,
    },
    node: {
      version: nodeEntry.version,
      sha256: nodeEntry.sha256,
      binaryPath: path.relative(DESKTOP_ROOT, nodeState.binaryPath),
    },
    updaterConfigured: Boolean(opts.updaterPubkey.trim()),
    createUpdaterArtifacts: Boolean(opts.createUpdaterArtifacts),
    windowsSignCommandConfigured: Boolean(
      opts.windowsSignScript.trim() || opts.windowsSignCommand.trim(),
    ),
    releaseConfigPath: path.relative(DESKTOP_ROOT, opts.configOut),
  };
  await fsp.writeFile(
    opts.manifestOut,
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8",
  );

  process.stdout.write(
    `Prepared desktop release bundle for ${target} (config=${opts.configOut})\n`,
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
