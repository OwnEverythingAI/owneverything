#!/usr/bin/env node
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isMachOBinary } from "./fetch-postgres-17.mjs";
import {
  DEFAULT_BUNDLE_ID,
  decodeProvisioningProfile,
  validateProvisioningProfileObject,
} from "./audit-macos-app.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DESKTOP_ROOT = path.resolve(__dirname, "..");
export const DEFAULT_NODE_ENTITLEMENTS = path.join(
  DESKTOP_ROOT,
  "src-tauri",
  "node-entitlements.plist",
);

function xmlEscape(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export function buildReleaseAppEntitlementsPlist({
  teamId = "",
  bundleId = DEFAULT_BUNDLE_ID,
  tier3 = false,
} = {}) {
  if (!tier3) {
    return [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0">',
      "<dict/>",
      "</plist>",
      "",
    ].join("\n");
  }

  const trimmedTeam = teamId.trim();
  const trimmedBundle = bundleId.trim();
  if (!/^[A-Z0-9]{10}$/.test(trimmedTeam)) {
    throw new Error(
      `Tier 3 entitlements require a 10-character Apple Team ID (got '${trimmedTeam}')`,
    );
  }
  const appId = `${trimmedTeam}.${trimmedBundle}`;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>com.apple.application-identifier</key>",
    `  <string>${xmlEscape(appId)}</string>`,
    "  <key>com.apple.developer.team-identifier</key>",
    `  <string>${xmlEscape(trimmedTeam)}</string>`,
    "  <key>keychain-access-groups</key>",
    "  <array>",
    `    <string>${xmlEscape(appId)}</string>`,
    "  </array>",
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

function collectNestedMachos(rootDir) {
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

function runCodesign(args) {
  execFileSync("codesign", args, { stdio: "inherit" });
}

export async function signMacosAppInsideOut({
  appPath,
  identity,
  teamId = process.env.APPLE_TEAM_ID || "",
  bundleId = DEFAULT_BUNDLE_ID,
  provisioningProfilePath = "",
  nodeEntitlementsPath = DEFAULT_NODE_ENTITLEMENTS,
  keychainPath = "",
} = {}) {
  const resolvedApp = path.resolve(appPath);
  if (!fs.existsSync(resolvedApp) || !fs.statSync(resolvedApp).isDirectory()) {
    throw new Error(`App bundle not found: ${resolvedApp}`);
  }
  if (!identity || !identity.trim()) {
    throw new Error("Signing identity (--identity or APPLE_SIGNING_IDENTITY) is required");
  }
  if (!fs.existsSync(nodeEntitlementsPath)) {
    throw new Error(`Node entitlements file not found: ${nodeEntitlementsPath}`);
  }

  const tier3 = Boolean(provisioningProfilePath.trim());
  if (tier3) {
    const resolvedProfile = path.resolve(provisioningProfilePath);
    if (!fs.existsSync(resolvedProfile)) {
      throw new Error(`Provisioning profile not found: ${resolvedProfile}`);
    }
    const decoded = decodeProvisioningProfile(resolvedProfile);
    const errors = validateProvisioningProfileObject(decoded, {
      teamId: teamId.trim(),
      bundleId,
    });
    if (errors.length > 0) {
      throw new Error(
        `Invalid macOS Developer ID provisioning profile:\n${errors.map((e) => `  - ${e}`).join("\n")}`,
      );
    }
    const embeddedDst = path.join(
      resolvedApp,
      "Contents",
      "embedded.provisionprofile",
    );
    await fsp.copyFile(resolvedProfile, embeddedDst);
    await fsp.chmod(embeddedDst, 0o644);
  }

  // Strip stray Finder/quarantine xattrs so codesign never fails on resource forks.
  execFileSync("xattr", ["-cr", resolvedApp], { stdio: "inherit" });

  const baseSignArgs = [
    "--force",
    "--sign",
    identity.trim(),
    "--options",
    "runtime",
    "--timestamp",
    ...(keychainPath.trim() ? ["--keychain", keychainPath.trim()] : []),
  ];

  // 1. Inside-out: sign every nested Mach-O under Contents/Resources, Frameworks, PlugIns (NO entitlements).
  const nestedDirs = [
    path.join(resolvedApp, "Contents", "Resources"),
    path.join(resolvedApp, "Contents", "Frameworks"),
    path.join(resolvedApp, "Contents", "PlugIns"),
  ];
  let signedNestedCount = 0;
  for (const dir of nestedDirs) {
    for (const macho of collectNestedMachos(dir)) {
      await fsp.chmod(macho, 0o755);
      runCodesign([...baseSignArgs, macho]);
      signedNestedCount += 1;
    }
  }

  // 2. Sign bundled Node runtime with V8 JIT entitlements ONLY (never keychain-access-groups).
  const nodeBin = path.join(resolvedApp, "Contents", "MacOS", "node");
  if (!fs.existsSync(nodeBin)) {
    throw new Error(`Bundled Node binary missing at ${nodeBin}`);
  }
  await fsp.chmod(nodeBin, 0o755);
  runCodesign([
    ...baseSignArgs,
    "--entitlements",
    nodeEntitlementsPath,
    nodeBin,
  ]);

  // 3. Sign main .app bundle (without --deep so Contents/MacOS/node retains its separate entitlements).
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "oe-macos-sign-"));
  try {
    const appEntitlementsPath = path.join(tmpDir, "app-entitlements.plist");
    const appEntitlementsXml = buildReleaseAppEntitlementsPlist({
      teamId,
      bundleId,
      tier3,
    });
    await fsp.writeFile(appEntitlementsPath, appEntitlementsXml, "utf8");
    runCodesign([
      ...baseSignArgs,
      "--entitlements",
      appEntitlementsPath,
      resolvedApp,
    ]);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }

  process.stdout.write(
    `Signed ${resolvedApp} inside-out (${signedNestedCount} nested Mach-O files, node, outer bundle; tier=${tier3 ? "3-dp-keychain" : "2-signed-keychain"})\n`,
  );
}

function parseArgs(argv) {
  const opts = {
    help: false,
    appPath: "",
    identity: process.env.APPLE_SIGNING_IDENTITY || "",
    teamId: process.env.APPLE_TEAM_ID || "",
    bundleId: DEFAULT_BUNDLE_ID,
    provisioningProfilePath: "",
    nodeEntitlementsPath: DEFAULT_NODE_ENTITLEMENTS,
    keychainPath: "",
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--app") {
      opts.appPath = argv[++i];
    } else if (arg.startsWith("--app=")) {
      opts.appPath = arg.slice("--app=".length);
    } else if (arg === "--identity") {
      opts.identity = argv[++i];
    } else if (arg.startsWith("--identity=")) {
      opts.identity = arg.slice("--identity=".length);
    } else if (arg === "--team-id") {
      opts.teamId = argv[++i];
    } else if (arg.startsWith("--team-id=")) {
      opts.teamId = arg.slice("--team-id=".length);
    } else if (arg === "--bundle-id") {
      opts.bundleId = argv[++i];
    } else if (arg.startsWith("--bundle-id=")) {
      opts.bundleId = arg.slice("--bundle-id=".length);
    } else if (arg === "--provisioning-profile") {
      opts.provisioningProfilePath = argv[++i];
    } else if (arg.startsWith("--provisioning-profile=")) {
      opts.provisioningProfilePath = arg.slice("--provisioning-profile=".length);
    } else if (arg === "--node-entitlements") {
      opts.nodeEntitlementsPath = path.resolve(argv[++i]);
    } else if (arg.startsWith("--node-entitlements=")) {
      opts.nodeEntitlementsPath = path.resolve(
        arg.slice("--node-entitlements=".length),
      );
    } else if (arg === "--keychain") {
      opts.keychainPath = argv[++i];
    } else if (arg.startsWith("--keychain=")) {
      opts.keychainPath = arg.slice("--keychain=".length);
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
        "Usage: node apps/desktop/scripts/sign-macos-app.mjs --app <App.app> [options]",
        "",
        "Signs a built macOS .app bundle inside-out with Hardened Runtime, secure",
        "timestamps, split Node/App entitlements, and optional ADR 0099 Tier 3",
        "Developer ID provisioning profile + Data Protection Keychain entitlements.",
        "",
        "Options:",
        "  --app <path>                    Path to .app bundle",
        "  --identity <name>               Developer ID Application identity (env: APPLE_SIGNING_IDENTITY)",
        "  --team-id <id>                  10-char Apple Team ID (env: APPLE_TEAM_ID)",
        "  --provisioning-profile <path>   Path to .provisionprofile (enables Tier 3)",
        "  --keychain <path>               Optional keychain path for codesign",
        "",
      ].join("\n"),
    );
    return;
  }

  await signMacosAppInsideOut(opts);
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
