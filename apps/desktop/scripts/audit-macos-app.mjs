#!/usr/bin/env node
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isMachOBinary } from "./fetch-postgres-17.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DESKTOP_ROOT = path.resolve(__dirname, "..");
export const DEFAULT_BUNDLE_ID = "com.owneverything.desktop";
export const DEFAULT_MIN_MACOS = "15.0";

const FORBIDDEN_MACHO_PREFIXES = [
  "/opt/homebrew/",
  "/usr/local/",
  "/Users/runner/",
  "/nix/store/",
];

const ALLOWED_SYSTEM_PREFIXES = [
  "/usr/lib/",
  "/System/Library/Frameworks/",
  "/System/Library/PrivateFrameworks/",
];

function execCombined(cmd, args, { input } = {}) {
  const result = spawnSync(cmd, args, {
    encoding: "utf8",
    input,
    stdio: [input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
  });
  if (result.error) {
    throw result.error;
  }
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function defaultExecCmd(cmd, args, opts) {
  const res = execCombined(cmd, args, opts);
  if (res.status !== 0) {
    throw new Error(
      `${cmd} ${args.join(" ")} failed (exit ${res.status}): ${(res.stderr || res.stdout).trim()}`,
    );
  }
  return res.stdout;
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

export function parseOtoolMinosAndRpaths(otoolLOutput) {
  const lines = otoolLOutput.split(/\r?\n/);
  let currentCmd = null;
  const minosVersions = [];
  const rpaths = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.startsWith("cmd ")) {
      currentCmd = line.slice(4).trim();
      continue;
    }
    if (currentCmd === "LC_BUILD_VERSION") {
      const m = /^minos\s+(\d+(?:\.\d+){0,2})$/.exec(line);
      if (m) minosVersions.push(m[1]);
    } else if (currentCmd === "LC_VERSION_MIN_MACOSX") {
      const m = /^version\s+(\d+(?:\.\d+){0,2})$/.exec(line);
      if (m) minosVersions.push(m[1]);
    } else if (currentCmd === "LC_RPATH") {
      const m = /^path\s+(.+?)\s+\(offset\s+\d+\)$/.exec(line);
      if (m) rpaths.push(m[1]);
    }
  }

  return { minosVersions, rpaths };
}

export function compareDotVersions(a, b) {
  const pa = String(a)
    .split(".")
    .map((n) => Number.parseInt(n, 10) || 0);
  const pb = String(b)
    .split(".")
    .map((n) => Number.parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const va = pa[i] ?? 0;
    const vb = pb[i] ?? 0;
    if (va !== vb) return va - vb;
  }
  return 0;
}

export function parseCodesignInfo(output) {
  const info = {
    authorities: [],
    teamIdentifier: null,
    timestamp: null,
    isAdhoc: false,
    hasHardenedRuntime: false,
    identifier: null,
  };
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("Authority=")) {
      info.authorities.push(line.slice("Authority=".length));
    } else if (line.startsWith("TeamIdentifier=")) {
      const value = line.slice("TeamIdentifier=".length).trim();
      info.teamIdentifier = value === "not set" ? null : value;
    } else if (line.startsWith("Timestamp=")) {
      info.timestamp = line.slice("Timestamp=".length).trim();
    } else if (line.startsWith("Signature=adhoc")) {
      info.isAdhoc = true;
    } else if (line.startsWith("Identifier=")) {
      info.identifier = line.slice("Identifier=".length).trim();
    } else if (line.startsWith("CodeDirectory ")) {
      if (/\bflags=0x[0-9a-f]+\([^)]*\bruntime\b[^)]*\)/i.test(line)) {
        info.hasHardenedRuntime = true;
      }
    }
  }
  return info;
}

export function validateProvisioningProfileObject(
  profile,
  { teamId, bundleId = DEFAULT_BUNDLE_ID, now = new Date() } = {},
) {
  const errors = [];
  if (!profile || typeof profile !== "object") {
    return ["Provisioning profile payload is not a valid plist object"];
  }

  if (profile.ProvisionsAllDevices !== true) {
    errors.push(
      "Provisioning profile must have ProvisionsAllDevices=true (use a Developer ID Application Mac profile, not a Development profile)",
    );
  }

  const platforms = Array.isArray(profile.Platform) ? profile.Platform : [];
  if (platforms.length > 0 && !platforms.includes("OSX") && !platforms.includes("macOS")) {
    errors.push(
      `Provisioning profile Platform [${platforms.join(", ")}] does not include OSX/macOS`,
    );
  }

  if (profile.ExpirationDate) {
    const exp = new Date(profile.ExpirationDate);
    if (Number.isNaN(exp.getTime())) {
      errors.push(`Provisioning profile has invalid ExpirationDate: ${profile.ExpirationDate}`);
    } else if (exp.getTime() <= now.getTime()) {
      errors.push(`Provisioning profile expired on ${exp.toISOString()}`);
    }
  } else {
    errors.push("Provisioning profile is missing ExpirationDate");
  }

  const teamIds = Array.isArray(profile.TeamIdentifier)
    ? profile.TeamIdentifier
    : [];
  if (teamId && !teamIds.includes(teamId)) {
    errors.push(
      `Provisioning profile TeamIdentifier [${teamIds.join(", ")}] does not include ${teamId}`,
    );
  }

  const ent =
    profile.Entitlements && typeof profile.Entitlements === "object"
      ? profile.Entitlements
      : {};
  const expectedAppId = teamId ? `${teamId}.${bundleId}` : null;
  const actualAppId = ent["com.apple.application-identifier"];
  if (expectedAppId && actualAppId !== expectedAppId) {
    errors.push(
      `Provisioning profile com.apple.application-identifier is '${actualAppId ?? "(missing)"}', expected '${expectedAppId}'`,
    );
  }

  const keychainGroups = Array.isArray(ent["keychain-access-groups"])
    ? ent["keychain-access-groups"]
    : [];
  if (
    expectedAppId &&
    keychainGroups.length > 0 &&
    !keychainGroups.includes(expectedAppId) &&
    !keychainGroups.includes(`${teamId}.*`)
  ) {
    errors.push(
      `Provisioning profile keychain-access-groups [${keychainGroups.join(", ")}] does not authorize ${expectedAppId}`,
    );
  }

  return errors;
}

function decodeXmlEntities(text) {
  return String(text).replace(
    /&(#x[0-9a-fA-F]+|#\d+|lt|gt|quot|apos|amp);/g,
    (match, entity) => {
      if (entity === "lt") return "<";
      if (entity === "gt") return ">";
      if (entity === "quot") return '"';
      if (entity === "apos") return "'";
      if (entity === "amp") return "&";
      if (entity.startsWith("#x")) {
        const code = Number.parseInt(entity.slice(2), 16);
        return Number.isNaN(code) ? match : String.fromCodePoint(code);
      }
      if (entity.startsWith("#")) {
        const code = Number.parseInt(entity.slice(1), 10);
        return Number.isNaN(code) ? match : String.fromCodePoint(code);
      }
      return match;
    },
  );
}

/**
 * Parses an Apple XML 1.0 property list (`<plist version="1.0">...</plist>`)
 * into plain JavaScript values, preserving `<date>` as ISO strings and `<data>`
 * as trimmed base64 strings. Unlike `plutil -convert json`, this supports
 * `<date>` and `<data>` elements present in Apple `.provisionprofile` CMS payloads.
 */
export function parseXmlPlist(xmlText) {
  const cleaned = String(xmlText ?? "")
    .replace(/^\uFEFF/, "")
    .replace(/<\?[\s\S]*?\?>/g, "")
    .replace(/<!DOCTYPE[\s\S]*?>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "");

  const plistIdx = cleaned.indexOf("<plist");
  if (plistIdx === -1) {
    throw new Error("XML plist is missing <plist> root element");
  }
  const xml = cleaned.slice(plistIdx);
  let pos = 0;

  const skipWs = () => {
    while (pos < xml.length && /\s/.test(xml[pos])) pos += 1;
  };

  const readTag = () => {
    skipWs();
    if (pos >= xml.length || xml[pos] !== "<") {
      throw new Error(`Expected '<' at offset ${pos} in XML plist`);
    }
    const end = xml.indexOf(">", pos + 1);
    if (end === -1) {
      throw new Error(`Unterminated XML tag starting at offset ${pos}`);
    }
    const raw = xml.slice(pos + 1, end).trim();
    pos = end + 1;
    if (raw.startsWith("/")) {
      return { kind: "close", name: raw.slice(1).trim() };
    }
    const selfClosing = raw.endsWith("/");
    const body = selfClosing ? raw.slice(0, -1).trim() : raw;
    const name = body.split(/\s+/)[0];
    return { kind: selfClosing ? "self" : "open", name };
  };

  const readRawUntilClose = (tagName) => {
    const closeToken = `</${tagName}>`;
    const end = xml.indexOf(closeToken, pos);
    if (end === -1) {
      throw new Error(`Missing closing </${tagName}> tag in XML plist`);
    }
    const content = xml.slice(pos, end);
    pos = end + closeToken.length;
    return content;
  };

  const parseValue = () => {
    const tag = readTag();
    if (tag.kind === "close") {
      throw new Error(`Unexpected closing </${tag.name}> tag in XML plist`);
    }
    if (tag.name === "true") {
      if (tag.kind === "open") readRawUntilClose("true");
      return true;
    }
    if (tag.name === "false") {
      if (tag.kind === "open") readRawUntilClose("false");
      return false;
    }
    if (tag.name === "string") {
      return tag.kind === "self"
        ? ""
        : decodeXmlEntities(readRawUntilClose("string"));
    }
    if (tag.name === "date") {
      return tag.kind === "self" ? "" : readRawUntilClose("date").trim();
    }
    if (tag.name === "data") {
      return tag.kind === "self"
        ? ""
        : readRawUntilClose("data").replace(/\s+/g, "");
    }
    if (tag.name === "integer") {
      const raw = tag.kind === "self" ? "" : readRawUntilClose("integer").trim();
      const num = Number.parseInt(raw, 10);
      if (Number.isNaN(num)) {
        throw new Error(`Invalid <integer> value '${raw}' in XML plist`);
      }
      return num;
    }
    if (tag.name === "real") {
      const raw = tag.kind === "self" ? "" : readRawUntilClose("real").trim();
      const num = Number.parseFloat(raw);
      if (Number.isNaN(num)) {
        throw new Error(`Invalid <real> value '${raw}' in XML plist`);
      }
      return num;
    }
    if (tag.name === "array") {
      if (tag.kind === "self") return [];
      const arr = [];
      while (true) {
        skipWs();
        if (xml.startsWith("</array>", pos)) {
          pos += "</array>".length;
          return arr;
        }
        arr.push(parseValue());
      }
    }
    if (tag.name === "dict") {
      if (tag.kind === "self") return {};
      const obj = {};
      while (true) {
        skipWs();
        if (xml.startsWith("</dict>", pos)) {
          pos += "</dict>".length;
          return obj;
        }
        const keyTag = readTag();
        if (keyTag.name !== "key") {
          throw new Error(`Expected <key> inside <dict>, got <${keyTag.name}>`);
        }
        const key =
          keyTag.kind === "self"
            ? ""
            : decodeXmlEntities(readRawUntilClose("key"));
        obj[key] = parseValue();
      }
    }
    throw new Error(`Unsupported XML plist tag <${tag.name}>`);
  };

  const root = readTag();
  if (root.name !== "plist") {
    throw new Error(`Expected <plist> root tag, got <${root.name}>`);
  }
  if (root.kind === "self") return null;
  skipWs();
  if (xml.startsWith("</plist>", pos)) {
    return null;
  }
  const value = parseValue();
  skipWs();
  if (!xml.startsWith("</plist>", pos)) {
    throw new Error("Expected closing </plist> tag");
  }
  return value;
}

export function readPlistJson(plistPathOrXml, { isXmlString = false } = {}) {
  if (isXmlString) {
    return parseXmlPlist(plistPathOrXml);
  }
  const xmlText = defaultExecCmd("plutil", [
    "-convert",
    "xml1",
    "-o",
    "-",
    plistPathOrXml,
  ]);
  return parseXmlPlist(xmlText);
}

export function decodeProvisioningProfile(profilePath) {
  const xml = defaultExecCmd("security", ["cms", "-D", "-i", profilePath]);
  return readPlistJson(xml, { isXmlString: true });
}

export function collectBundleMachoFiles(appPath) {
  const results = [];
  const brokenSymlinks = [];
  const resourceSymlinks = [];
  const resolvedApp = path.resolve(appPath);
  const pgRoot = path.join(resolvedApp, "Contents", "Resources", "postgres");
  const webRoot = path.join(resolvedApp, "Contents", "Resources", "web");

  const walk = (dir) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        if (
          fullPath.startsWith(`${pgRoot}${path.sep}`) ||
          fullPath.startsWith(`${webRoot}${path.sep}`)
        ) {
          resourceSymlinks.push(path.relative(resolvedApp, fullPath));
        }
        if (!fs.existsSync(fullPath)) {
          brokenSymlinks.push(path.relative(resolvedApp, fullPath));
        }
        continue;
      }
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && isMachOBinary(fullPath)) {
        results.push(fullPath);
      }
    }
  };

  walk(resolvedApp);
  return { machos: results, brokenSymlinks, resourceSymlinks };
}

function expandPathToken(rawPath, machoPath, macosDir) {
  if (rawPath.startsWith("@loader_path/")) {
    return path.resolve(path.dirname(machoPath), rawPath.slice("@loader_path/".length));
  }
  if (rawPath.startsWith("@executable_path/")) {
    return path.resolve(macosDir, rawPath.slice("@executable_path/".length));
  }
  return rawPath;
}

function resolveMachoDependency(dep, machoPath, appPath, rpaths) {
  const resolvedApp = path.resolve(appPath);
  const macosDir = path.join(resolvedApp, "Contents", "MacOS");
  const isInApp = (p) =>
    p === resolvedApp || p.startsWith(`${resolvedApp}${path.sep}`);

  if (ALLOWED_SYSTEM_PREFIXES.some((prefix) => dep.startsWith(prefix))) {
    return { ok: true };
  }
  if (FORBIDDEN_MACHO_PREFIXES.some((prefix) => dep.startsWith(prefix))) {
    return { ok: false, reason: `forbidden absolute dependency ${dep}` };
  }
  if (dep.startsWith("@loader_path/")) {
    const target = expandPathToken(dep, machoPath, macosDir);
    if (!isInApp(target) || !fs.existsSync(target)) {
      return { ok: false, reason: `unresolved bundle dependency ${dep}` };
    }
    return { ok: true };
  }
  if (dep.startsWith("@executable_path/")) {
    const suffix = dep.slice("@executable_path/".length);
    // Standalone executables inside Contents/Resources (such as postgres/17/bin/psql)
    // resolve @executable_path relative to their own directory when spawned directly,
    // while libraries loaded by the main app resolve it relative to Contents/MacOS.
    const candidates = [
      path.resolve(path.dirname(machoPath), suffix),
      path.resolve(macosDir, suffix),
    ];
    if (candidates.some((c) => isInApp(c) && fs.existsSync(c))) {
      return { ok: true };
    }
    return { ok: false, reason: `unresolved bundle dependency ${dep}` };
  }
  if (dep.startsWith("@rpath/")) {
    const suffix = dep.slice("@rpath/".length);
    for (const rpathEntry of rpaths) {
      const bases = rpathEntry.startsWith("@executable_path/")
        ? [
            path.resolve(
              path.dirname(machoPath),
              rpathEntry.slice("@executable_path/".length),
            ),
            path.resolve(macosDir, rpathEntry.slice("@executable_path/".length)),
          ]
        : [expandPathToken(rpathEntry, machoPath, macosDir)];
      for (const base of bases) {
        const candidate = path.resolve(base, suffix);
        if (isInApp(candidate) && fs.existsSync(candidate)) {
          return { ok: true };
        }
      }
    }
    return { ok: false, reason: `unresolved @rpath dependency ${dep}` };
  }
  return { ok: false, reason: `unexpected non-system dependency ${dep}` };
}

function readBinaryEntitlements(binaryPath) {
  const res = execCombined("codesign", [
    "-d",
    "--entitlements",
    "-",
    "--xml",
    binaryPath,
  ]);
  if (res.status !== 0) {
    throw new Error(
      `Failed to read entitlements from ${binaryPath}: ${res.stderr.trim()}`,
    );
  }
  const xml = res.stdout.trim();
  if (!xml) return {};
  return readPlistJson(xml, { isXmlString: true });
}

export function auditMacosApp({
  appPath,
  unsigned = false,
  tier3 = false,
  checkNotarized = false,
  teamId = process.env.APPLE_TEAM_ID || "",
  bundleId = DEFAULT_BUNDLE_ID,
  expectedArch = "",
  maxMinos = "",
} = {}) {
  const resolvedApp = path.resolve(appPath);
  if (!fs.existsSync(resolvedApp) || !fs.statSync(resolvedApp).isDirectory()) {
    throw new Error(`App bundle not found: ${resolvedApp}`);
  }

  const violations = [];
  const infoPlistPath = path.join(resolvedApp, "Contents", "Info.plist");
  if (!fs.existsSync(infoPlistPath)) {
    violations.push("Contents/Info.plist is missing");
  }
  const infoPlist = fs.existsSync(infoPlistPath)
    ? readPlistJson(infoPlistPath)
    : {};
  const effectiveMaxMinos =
    maxMinos.trim() ||
    String(infoPlist.LSMinimumSystemVersion || DEFAULT_MIN_MACOS);
  const mainExecutableName =
    String(infoPlist.CFBundleExecutable || "owneverything-desktop");
  const mainExecutablePath = path.join(
    resolvedApp,
    "Contents",
    "MacOS",
    mainExecutableName,
  );
  const nodeBinaryPath = path.join(resolvedApp, "Contents", "MacOS", "node");

  if (!fs.existsSync(mainExecutablePath)) {
    violations.push(
      `Main executable missing: Contents/MacOS/${mainExecutableName}`,
    );
  }
  if (!fs.existsSync(nodeBinaryPath)) {
    violations.push("Bundled Node sidecar missing: Contents/MacOS/node");
  }

  const { machos, brokenSymlinks, resourceSymlinks } =
    collectBundleMachoFiles(resolvedApp);
  if (machos.length === 0) {
    violations.push("No Mach-O binaries discovered inside app bundle");
  }
  for (const sym of brokenSymlinks) {
    violations.push(`Broken symlink in app bundle: ${sym}`);
  }
  for (const sym of resourceSymlinks) {
    violations.push(`Unexpected symlink in bundled resources: ${sym}`);
  }

  for (const macho of machos) {
    const rel = path.relative(resolvedApp, macho);
    const otoolL = defaultExecCmd("otool", ["-L", macho]);
    const otoolD = defaultExecCmd("otool", ["-D", macho]);
    const otoolLoad = defaultExecCmd("otool", ["-l", macho]);

    const deps = parseOtoolDeps(otoolL);
    const selfId = parseOtoolId(otoolD);
    const { minosVersions, rpaths } = parseOtoolMinosAndRpaths(otoolLoad);

    if (selfId && FORBIDDEN_MACHO_PREFIXES.some((p) => selfId.startsWith(p))) {
      violations.push(`${rel}: forbidden install name ${selfId}`);
    }

    for (const dep of deps) {
      if (dep === selfId) continue;
      const check = resolveMachoDependency(dep, macho, resolvedApp, rpaths);
      if (!check.ok) {
        violations.push(`${rel}: ${check.reason}`);
      }
    }

    for (const minos of minosVersions) {
      if (compareDotVersions(minos, effectiveMaxMinos) > 0) {
        violations.push(
          `${rel}: deployment target minos ${minos} exceeds bundle minimumSystemVersion ${effectiveMaxMinos}`,
        );
      }
    }

    if (expectedArch) {
      const archs = defaultExecCmd("lipo", ["-archs", macho])
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      if (!archs.includes(expectedArch)) {
        violations.push(
          `${rel}: architecture [${archs.join(", ")}] does not contain expected ${expectedArch}`,
        );
      }
    }

    if (!unsigned) {
      const cs = execCombined("codesign", ["-dvv", macho]);
      if (cs.status !== 0) {
        violations.push(
          `${rel}: codesign -dvv failed (${(cs.stderr || cs.stdout).trim()})`,
        );
        continue;
      }
      const parsed = parseCodesignInfo(`${cs.stdout}\n${cs.stderr}`);
      if (parsed.isAdhoc) {
        violations.push(`${rel}: ad-hoc signature is forbidden in signed releases`);
      }
      if (
        !parsed.authorities.some((a) =>
          a.startsWith("Developer ID Application:"),
        )
      ) {
        violations.push(
          `${rel}: missing Developer ID Application authority (got [${parsed.authorities.join(", ")}])`,
        );
      }
      if (!parsed.teamIdentifier) {
        violations.push(`${rel}: missing TeamIdentifier`);
      } else if (teamId && parsed.teamIdentifier !== teamId) {
        violations.push(
          `${rel}: TeamIdentifier=${parsed.teamIdentifier} does not match expected ${teamId}`,
        );
      }
      if (!parsed.hasHardenedRuntime) {
        violations.push(`${rel}: missing Hardened Runtime flag`);
      }
      if (!parsed.timestamp) {
        violations.push(`${rel}: missing secure Timestamp`);
      }
    }
  }

  if (!unsigned) {
    // Verify split entitlements: Node gets V8 JIT and NEVER keychain-access-groups;
    // main app binary never gets unnecessary JIT / disable-library-validation.
    if (fs.existsSync(nodeBinaryPath)) {
      const nodeEnt = readBinaryEntitlements(nodeBinaryPath);
      if (nodeEnt["com.apple.security.cs.allow-jit"] !== true) {
        violations.push(
          "Contents/MacOS/node: missing com.apple.security.cs.allow-jit entitlement",
        );
      }
      if (nodeEnt["keychain-access-groups"] !== undefined) {
        violations.push(
          "Contents/MacOS/node: must not carry keychain-access-groups entitlement",
        );
      }
      if (nodeEnt["com.apple.application-identifier"] !== undefined) {
        violations.push(
          "Contents/MacOS/node: must not carry com.apple.application-identifier entitlement",
        );
      }
    }

    if (fs.existsSync(mainExecutablePath)) {
      const appEnt = readBinaryEntitlements(mainExecutablePath);
      if (appEnt["com.apple.security.cs.allow-jit"] === true) {
        violations.push(
          `Contents/MacOS/${mainExecutableName}: main binary should not carry allow-jit entitlement`,
        );
      }
      if (appEnt["com.apple.security.cs.disable-library-validation"] === true) {
        violations.push(
          `Contents/MacOS/${mainExecutableName}: main binary should not carry disable-library-validation entitlement`,
        );
      }

      if (tier3) {
        if (!teamId) {
          violations.push(
            "--tier3 audit requires --team-id (or APPLE_TEAM_ID env var)",
          );
        } else {
          const expectedGroup = `${teamId}.${bundleId}`;
          const groups = Array.isArray(appEnt["keychain-access-groups"])
            ? appEnt["keychain-access-groups"]
            : [];
          if (!groups.includes(expectedGroup)) {
            violations.push(
              `Contents/MacOS/${mainExecutableName}: keychain-access-groups missing '${expectedGroup}' (got [${groups.join(", ")}])`,
            );
          }
          if (appEnt["com.apple.application-identifier"] !== expectedGroup) {
            violations.push(
              `Contents/MacOS/${mainExecutableName}: com.apple.application-identifier must be '${expectedGroup}'`,
            );
          }
          if (appEnt["com.apple.developer.team-identifier"] !== teamId) {
            violations.push(
              `Contents/MacOS/${mainExecutableName}: com.apple.developer.team-identifier must be '${teamId}'`,
            );
          }
        }

        const profilePath = path.join(
          resolvedApp,
          "Contents",
          "embedded.provisionprofile",
        );
        if (!fs.existsSync(profilePath)) {
          violations.push(
            "Contents/embedded.provisionprofile is missing (required for ADR 0099 Tier 3)",
          );
        } else {
          try {
            const profileObj = decodeProvisioningProfile(profilePath);
            violations.push(
              ...validateProvisioningProfileObject(profileObj, {
                teamId,
                bundleId,
              }),
            );
          } catch (err) {
            violations.push(
              `Contents/embedded.provisionprofile failed CMS decode: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
      }
    }

    const verify = execCombined("codesign", [
      "--verify",
      "--deep",
      "--strict",
      "--verbose=2",
      resolvedApp,
    ]);
    if (verify.status !== 0) {
      violations.push(
        `codesign --verify --deep --strict failed: ${(verify.stderr || verify.stdout).trim()}`,
      );
    }

    if (checkNotarized) {
      const spctl = execCombined("spctl", [
        "--assess",
        "--type",
        "execute",
        "--verbose=4",
        resolvedApp,
      ]);
      if (spctl.status !== 0) {
        violations.push(
          `spctl --assess failed: ${(spctl.stderr || spctl.stdout).trim()}`,
        );
      }
    }
  }

  return {
    ok: violations.length === 0,
    appPath: resolvedApp,
    machoCount: machos.length,
    maxMinos: effectiveMaxMinos,
    violations,
  };
}

function parseArgs(argv) {
  const opts = {
    help: false,
    appPath: "",
    unsigned: false,
    tier3: false,
    checkNotarized: false,
    teamId: process.env.APPLE_TEAM_ID || "",
    bundleId: DEFAULT_BUNDLE_ID,
    expectedArch: "",
    maxMinos: "",
    json: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--unsigned") {
      opts.unsigned = true;
    } else if (arg === "--tier3") {
      opts.tier3 = true;
    } else if (arg === "--check-notarized") {
      opts.checkNotarized = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--app") {
      opts.appPath = argv[++i];
    } else if (arg.startsWith("--app=")) {
      opts.appPath = arg.slice("--app=".length);
    } else if (arg === "--team-id") {
      opts.teamId = argv[++i];
    } else if (arg.startsWith("--team-id=")) {
      opts.teamId = arg.slice("--team-id=".length);
    } else if (arg === "--bundle-id") {
      opts.bundleId = argv[++i];
    } else if (arg.startsWith("--bundle-id=")) {
      opts.bundleId = arg.slice("--bundle-id=".length);
    } else if (arg === "--arch") {
      opts.expectedArch = argv[++i];
    } else if (arg.startsWith("--arch=")) {
      opts.expectedArch = arg.slice("--arch=".length);
    } else if (arg === "--max-minos") {
      opts.maxMinos = argv[++i];
    } else if (arg.startsWith("--max-minos=")) {
      opts.maxMinos = arg.slice("--max-minos=".length);
    } else if (!arg.startsWith("-") && !opts.appPath) {
      opts.appPath = arg;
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
        "Usage: node apps/desktop/scripts/audit-macos-app.mjs --app <path/to/App.app> [options]",
        "",
        "Audits every Mach-O binary inside a built macOS .app bundle for dependency",
        "closure, deployment target, code signature, hardened runtime, split entitlements,",
        "and (in --tier3 mode) Data Protection Keychain provisioning profile validity.",
        "",
        "Options:",
        "  --app <path>         Path to .app bundle",
        "  --unsigned           Skip codesign/notarization checks (PR smoke mode)",
        "  --tier3              Assert ADR 0099 Tier 3 provisioning profile & keychain entitlement",
        "  --check-notarized    Run spctl --assess --type execute",
        "  --team-id <id>       Expected Apple Team ID (env: APPLE_TEAM_ID)",
        "  --arch <arch>        Expected Mach-O arch (arm64 or x86_64)",
        "  --max-minos <ver>    Override max deployment target (default: Info.plist LSMinimumSystemVersion)",
        "  --json               Print JSON report",
        "",
      ].join("\n"),
    );
    return;
  }

  if (!opts.appPath) {
    throw new Error("--app <path/to/App.app> is required");
  }

  const report = auditMacosApp(opts);
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else if (report.ok) {
    process.stdout.write(
      `macOS .app audit PASSED (${report.machoCount} Mach-O binaries audited, maxMinos=${report.maxMinos})\n`,
    );
  } else {
    process.stderr.write(
      `macOS .app audit FAILED with ${report.violations.length} violation(s):\n${report.violations.map((v) => `  - ${v}`).join("\n")}\n`,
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
