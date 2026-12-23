import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  PolicyError,
  assertGrantedNewChildPath,
  assertGrantedWorkingDir,
  isPathContainedWithin,
} from "./policy.ts";

export interface GitRepoInspection {
  readonly isGitRepo: boolean;
  readonly repoRoot: string | null;
  readonly currentBranch: string | null;
  readonly headSha: string | null;
  readonly isDetached: boolean;
  readonly dirtyFileCount: number;
  readonly branches: readonly string[];
}

export interface WorktreeListEntry {
  readonly path: string;
  readonly realPath: string;
  readonly head: string | null;
  readonly branchRef: string | null;
  readonly detached: boolean;
}

export interface WorktreeRequest {
  readonly repoDir: string;
  readonly worktreePath?: string | undefined;
  readonly authorizedWorktreePath?: string | undefined;
  readonly branchName?: string | undefined;
  readonly baseRef?: string | undefined;
  readonly appDataDir?: string | undefined;
  readonly threadId?: string | undefined;
  readonly repositoryId?: string | undefined;
  readonly grantedFolders: readonly string[];
}

export interface WorktreeResult {
  readonly repoRoot: string;
  readonly worktreePath: string;
  readonly branchName: string | null;
  readonly baseRef: string | null;
  readonly createdAt: string;
}

export interface UnmergedCommitSummary {
  readonly sha: string;
  readonly subject: string;
}

export interface WorktreeBundleMemberInspection {
  readonly memberId: string;
  readonly repositoryId: string | null;
  readonly memberDirName: string;
  readonly repoRoot: string | null;
  readonly worktreePath: string;
  readonly branchName: string | null;
  readonly owned: boolean;
  readonly exists: boolean;
  readonly dirtyCount: number;
  readonly untrackedCount: number;
  readonly unmergedCommitCount: number;
  readonly unmergedCommits: readonly UnmergedCommitSummary[];
  readonly safeToRemove: boolean;
  readonly inspectionFailed?: boolean;
  readonly warnings: readonly string[];
}

export interface WorktreeInspection {
  readonly owned: boolean;
  readonly exists: boolean;
  readonly repoRoot: string | null;
  readonly worktreePath: string;
  readonly branchName: string | null;
  readonly dirtyCount: number;
  readonly untrackedCount: number;
  readonly unmergedCommitCount: number;
  readonly unmergedCommits: readonly UnmergedCommitSummary[];
  readonly safeToRemove: boolean;
  readonly inspectionFailed?: boolean;
  readonly warnings: readonly string[];
  readonly bundleId?: string;
  readonly looseBundleFiles?: readonly string[];
  readonly members?: readonly WorktreeBundleMemberInspection[];
}

export interface InspectWorktreeRequest {
  readonly repoDir: string;
  readonly worktreePath: string;
  readonly authorizedWorktreePath?: string | undefined;
  readonly appDataDir?: string | undefined;
  readonly threadId?: string | undefined;
  readonly repositoryId?: string | undefined;
  readonly grantedFolders: readonly string[];
}

export interface RemoveWorktreeRequest extends InspectWorktreeRequest {
  readonly force?: boolean | undefined;
  readonly skipPrune?: boolean | undefined;
}

const SAFE_BRANCH_PATTERN = /^[a-zA-Z0-9._/-]{1,120}$/;
const SAFE_SEGMENT_PATTERN = /^[a-zA-Z0-9._:-]+$/;

export const HARDENED_GIT_FLAGS = [
  "--literal-pathspecs",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.autocrlf=false",
  "-c",
  "core.untrackedCache=false",
  "-c",
  "diff.external=",
  "-c",
  "filter.lfs.clean=",
  "-c",
  "filter.lfs.smudge=",
  "-c",
  "filter.lfs.process=",
  "-c",
  "filter.lfs.required=false",
] as const;

const MAX_INCLUDE_DEPTH = 10;

export interface DotGitContainmentStatus {
  readonly hasGitRepo: boolean;
  readonly outsideGrantParent: boolean;
}

function normalizeAllowedRoots(
  cwd: string,
  allowedRoots?: readonly string[],
): string[] {
  const candidates =
    allowedRoots !== undefined ? allowedRoots : [cwd];
  const resolved: string[] = [];
  for (const root of candidates) {
    if (typeof root !== "string" || !root.trim() || root.includes("\0")) {
      continue;
    }
    try {
      const real = fs.realpathSync(root);
      if (fs.statSync(real).isDirectory()) {
        resolved.push(real);
      }
    } catch {
      // ignore missing/unresolvable root
    }
  }
  return resolved;
}

function resolveContainedPath(
  candidatePath: string,
  realAllowedRoots: readonly string[],
): string | null {
  if (realAllowedRoots.length === 0) return null;
  try {
    const real = fs.realpathSync(candidatePath);
    return realAllowedRoots.some((root) => isPathContainedWithin(real, root))
      ? real
      : null;
  } catch {
    return null;
  }
}

function hasUnescapedTrailingBackslash(line: string): boolean {
  let count = 0;
  for (let i = line.length - 1; i >= 0 && line[i] === "\\"; i--) {
    count += 1;
  }
  return count % 2 === 1;
}

function splitConfigSectionHeader(trimmed: string): {
  readonly isHeader: boolean;
  readonly isIncludeSection: boolean;
  readonly remainder: string;
  readonly malformedIncludeHeader: boolean;
} {
  if (!trimmed.startsWith("[")) {
    return {
      isHeader: false,
      isIncludeSection: false,
      remainder: "",
      malformedIncludeHeader: false,
    };
  }
  let inQuote = false;
  let closeIdx = -1;
  for (let i = 1; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (inQuote) {
      if (ch === "\\" && i + 1 < trimmed.length) {
        i += 1;
        continue;
      }
      if (ch === '"') {
        inQuote = false;
      }
      continue;
    }
    if (ch === '"') {
      inQuote = true;
      continue;
    }
    if (ch === "]") {
      closeIdx = i;
      break;
    }
  }
  if (closeIdx === -1) {
    return {
      isHeader: false,
      isIncludeSection: false,
      remainder: "",
      malformedIncludeHeader: /^\[\s*(?:include|includeIf)(?=[\s."\\]|$)/i.test(trimmed),
    };
  }
  const header = trimmed.slice(0, closeIdx + 1);
  const remainder = trimmed.slice(closeIdx + 1).trim();
  const isIncludeSection = /^\[\s*(?:include|includeIf)(?=[\s."\]]|$)/i.test(header);
  return {
    isHeader: true,
    isIncludeSection,
    remainder,
    malformedIncludeHeader: false,
  };
}

function parseGitConfigStringValue(
  rhs: string,
): { readonly ok: true; readonly value: string } | { readonly ok: false; readonly reason: string } {
  let i = 0;
  while (i < rhs.length && (rhs[i] === " " || rhs[i] === "\t")) {
    i += 1;
  }
  let out = "";
  let lastNonSpaceLen = 0;
  let inQuotes = false;

  while (i < rhs.length) {
    const ch = rhs[i]!;
    if (inQuotes) {
      if (ch === '"') {
        inQuotes = false;
        lastNonSpaceLen = out.length;
        i += 1;
        continue;
      }
      if (ch === "\\") {
        if (i + 1 >= rhs.length) {
          return { ok: false, reason: "line continuation inside quoted value" };
        }
        const esc = rhs[i + 1]!;
        if (esc === '"') out += '"';
        else if (esc === "\\") out += "\\";
        else if (esc === "n") out += "\n";
        else if (esc === "t") out += "\t";
        else if (esc === "b") out += "\b";
        else {
          return { ok: false, reason: `unsupported escape \\${esc}` };
        }
        lastNonSpaceLen = out.length;
        i += 2;
        continue;
      }
      out += ch;
      lastNonSpaceLen = out.length;
      i += 1;
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
      lastNonSpaceLen = out.length;
      i += 1;
      continue;
    }
    if (ch === "#" || ch === ";") {
      break;
    }
    if (ch === "\\") {
      if (i + 1 >= rhs.length) {
        return { ok: false, reason: "line continuation on include path" };
      }
      out += ch;
      lastNonSpaceLen = out.length;
      i += 1;
      continue;
    }
    out += ch;
    if (ch !== " " && ch !== "\t") {
      lastNonSpaceLen = out.length;
    }
    i += 1;
  }

  if (inQuotes) {
    return { ok: false, reason: "unclosed quote in include value" };
  }
  const finalVal = out.slice(0, lastNonSpaceLen);
  if (!finalVal) {
    return { ok: false, reason: "empty include path" };
  }
  return { ok: true, value: finalVal };
}

function extractConfigIncludePaths(
  rawConfig: string,
  options?: { readonly includeSpecial?: boolean; readonly strict?: boolean },
): string[] {
  const strict = options?.strict === true;
  const includes: string[] = [];
  let inIncludeSection = false;
  let prevLineContinued = false;

  const failStrict = (reason: string): never => {
    throw new PolicyError(
      "WORKING_DIR_NOT_GRANTED",
      `Unsupported or uncontained Git config include (${reason})`,
    );
  };

  const parseIncludeEntry = (entry: string) => {
    const trimmedEntry = entry.trim();
    if (!trimmedEntry || trimmedEntry.startsWith("#") || trimmedEntry.startsWith(";")) {
      return;
    }
    if (trimmedEntry.startsWith("[")) {
      if (strict) failStrict("ambiguous section token on include line");
      return;
    }
    const eqIdx = trimmedEntry.indexOf("=");
    if (eqIdx === -1) {
      if (strict) failStrict("missing '=' in include entry");
      return;
    }
    const key = trimmedEntry.slice(0, eqIdx).trim().toLowerCase();
    if (key !== "path") {
      if (strict) failStrict(`unexpected key "${key}" in include section`);
      return;
    }
    const parsed = parseGitConfigStringValue(trimmedEntry.slice(eqIdx + 1));
    if (!parsed.ok) {
      if (strict) failStrict(parsed.reason);
      return;
    }
    const val = parsed.value;
    if (!options?.includeSpecial && (val.startsWith("~") || val.includes("\0"))) {
      return;
    }
    includes.push(val);
  };

  for (const rawLine of rawConfig.replace(/\r\n/g, "\n").split("\n")) {
    const lineNoCr = rawLine;
    const trimmed = lineNoCr.trim();

    if (prevLineContinued) {
      if (strict && (inIncludeSection || /\[\s*(?:include|includeIf)\b/i.test(trimmed))) {
        failStrict("line continuation near include section");
      }
      prevLineContinued = hasUnescapedTrailingBackslash(lineNoCr);
      continue;
    }

    const lineContinued = hasUnescapedTrailingBackslash(lineNoCr);

    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith(";")) {
      prevLineContinued = lineContinued;
      continue;
    }

    if (trimmed.startsWith("[")) {
      let segment = trimmed;
      let chainedSections = 0;
      while (segment.startsWith("[")) {
        const header = splitConfigSectionHeader(segment);
        if (header.malformedIncludeHeader) {
          if (strict) failStrict("malformed include section header");
          inIncludeSection = false;
          segment = "";
          break;
        }
        if (!header.isHeader) {
          break;
        }
        chainedSections += 1;
        inIncludeSection = header.isIncludeSection;
        const rem = header.remainder;
        if (!rem || rem.startsWith("#") || rem.startsWith(";")) {
          segment = "";
          break;
        }
        if (rem.startsWith("[")) {
          if (strict) {
            failStrict("chained section headers on single line");
          }
          segment = rem;
          continue;
        }
        if (strict && /\[\s*(?:include|includeIf)\b/i.test(rem)) {
          failStrict("ambiguous include section token on single line");
        }
        if (inIncludeSection) {
          if (lineContinued && strict) {
            failStrict("line continuation in include section");
          }
          parseIncludeEntry(rem);
        }
        segment = "";
        break;
      }
      if (chainedSections > 0) {
        if (inIncludeSection && lineContinued && strict) {
          failStrict("line continuation in include section");
        }
        prevLineContinued = lineContinued;
        continue;
      }
    }

    if (
      strict &&
      !inIncludeSection &&
      (/^(?:include|includeIf)\./i.test(trimmed) ||
        /\[\s*(?:include|includeIf)\b/i.test(trimmed))
    ) {
      failStrict("ambiguous include directive outside include section");
    }

    if (inIncludeSection) {
      if (lineContinued && strict) {
        failStrict("line continuation inside include section");
      }
      parseIncludeEntry(trimmed);
    }

    prevLineContinued = lineContinued;
  }
  return includes;
}

function resolveIncludeTargetContained(
  incVal: string,
  baseDir: string,
  realRoots: readonly string[],
): string | null {
  if (realRoots.length === 0 || !incVal || incVal.includes("\0")) {
    return null;
  }
  let candidate: string;
  if (incVal === "~" || incVal.startsWith("~/")) {
    const home = process.env["HOME"];
    if (!home) return null;
    candidate = incVal === "~" ? home : path.join(home, incVal.slice(2));
  } else if (incVal.startsWith("~")) {
    return null;
  } else {
    candidate = path.isAbsolute(incVal)
      ? incVal
      : path.resolve(baseDir, incVal);
  }

  const suffixSegments: string[] = [];
  let cur = path.resolve(candidate);
  while (true) {
    try {
      const realCur = fs.realpathSync(cur);
      const full =
        suffixSegments.length === 0
          ? realCur
          : path.join(realCur, ...[...suffixSegments].reverse());
      return realRoots.some((root) => isPathContainedWithin(full, root))
        ? full
        : null;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        return null;
      }
      const parent = path.dirname(cur);
      if (parent === cur) return null;
      suffixSegments.push(path.basename(cur));
      cur = parent;
    }
  }
}

function validateConfigIncludesContained(
  cfgPath: string,
  realRoots: readonly string[],
  depth = 0,
  seen = new Set<string>(),
): void {
  if (depth > MAX_INCLUDE_DEPTH) {
    throw new PolicyError(
      "WORKING_DIR_NOT_GRANTED",
      "Git config include nesting exceeds safe limit",
    );
  }
  let exists = true;
  try {
    fs.lstatSync(cfgPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      exists = false;
    } else {
      throw new PolicyError(
        "WORKING_DIR_NOT_GRANTED",
        "Unable to inspect git config file inside granted folders",
      );
    }
  }
  if (!exists) return;

  const real = resolveContainedPath(cfgPath, realRoots);
  if (!real) {
    throw new PolicyError(
      "WORKING_DIR_NOT_GRANTED",
      "Git config file escapes granted folders",
    );
  }
  if (seen.has(real)) return;
  seen.add(real);

  const st = fs.statSync(real);
  if (!st.isFile()) return;
  const raw = fs.readFileSync(real, "utf8");
  for (const incVal of extractConfigIncludePaths(raw, {
    includeSpecial: true,
    strict: true,
  })) {
    const containedTarget = resolveIncludeTargetContained(
      incVal,
      path.dirname(real),
      realRoots,
    );
    if (!containedTarget) {
      throw new PolicyError(
        "WORKING_DIR_NOT_GRANTED",
        "Git config include path escapes granted folders",
      );
    }
    validateConfigIncludesContained(containedTarget, realRoots, depth + 1, seen);
  }
}

export function assertDotGitContainedBeforeGitSpawn(
  cwd: string,
  allowedRoots?: readonly string[],
  options?: { readonly allowOutsideRepoAsNonGit?: boolean | undefined },
): DotGitContainmentStatus {
  const realRoots = normalizeAllowedRoots(cwd, allowedRoots);
  const realCwd = resolveContainedPath(cwd, realRoots);
  if (!realCwd) {
    throw new PolicyError(
      "WORKING_DIR_NOT_GRANTED",
      "Working directory is outside all user-granted folders",
    );
  }

  let cur = realCwd;
  for (let depth = 0; depth < 128; depth++) {
    const curInRoots = realRoots.some((root) => isPathContainedWithin(cur, root));
    const dotGit = path.join(cur, ".git");
    let dotGitExists = false;
    try {
      fs.lstatSync(dotGit);
      dotGitExists = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        throw new PolicyError(
          "WORKING_DIR_NOT_GRANTED",
          "Unable to inspect .git entry inside granted folders",
        );
      }
    }

    if (dotGitExists) {
      if (!curInRoots) {
        if (options?.allowOutsideRepoAsNonGit) {
          return { hasGitRepo: false, outsideGrantParent: true };
        }
        throw new PolicyError(
          "WORKING_DIR_NOT_GRANTED",
          "Git repository root is outside all user-granted folders",
        );
      }

      const realDotGit = resolveContainedPath(dotGit, realRoots);
      if (!realDotGit) {
        throw new PolicyError(
          "WORKING_DIR_NOT_GRANTED",
          ".git target escapes granted folders",
        );
      }
      const dotGitStat = fs.statSync(realDotGit);
      let realGitDir: string;
      if (dotGitStat.isDirectory()) {
        realGitDir = realDotGit;
      } else if (dotGitStat.isFile()) {
        const text = fs.readFileSync(realDotGit, "utf8");
        const match = /^gitdir:\s*(.+)$/im.exec(text);
        if (!match?.[1]) {
          throw new PolicyError(
            "WORKING_DIR_NOT_GRANTED",
            "Invalid .git gitdir pointer",
          );
        }
        const candidate = path.resolve(cur, match[1].trim());
        const realCandidate = resolveContainedPath(candidate, realRoots);
        if (!realCandidate) {
          throw new PolicyError(
            "WORKING_DIR_NOT_GRANTED",
            "gitdir target escapes granted folders",
          );
        }
        realGitDir = realCandidate;
      } else {
        throw new PolicyError(
          "WORKING_DIR_NOT_GRANTED",
          "Unsupported .git entry type",
        );
      }

      const commonFile = path.join(realGitDir, "commondir");
      let realCommonDir: string | null = null;
      let commonFileExists = false;
      try {
        fs.lstatSync(commonFile);
        commonFileExists = true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ENOTDIR") {
          throw new PolicyError(
            "WORKING_DIR_NOT_GRANTED",
            "Unable to inspect git commondir pointer",
          );
        }
      }
      if (commonFileExists) {
        const realCommonFile = resolveContainedPath(commonFile, realRoots);
        if (!realCommonFile) {
          throw new PolicyError(
            "WORKING_DIR_NOT_GRANTED",
            "commondir file escapes granted folders",
          );
        }
        const commonRel = fs.readFileSync(realCommonFile, "utf8").trim();
        if (commonRel) {
          const commonCandidate = path.resolve(realGitDir, commonRel);
          const resolvedCommon = resolveContainedPath(commonCandidate, realRoots);
          if (!resolvedCommon) {
            throw new PolicyError(
              "WORKING_DIR_NOT_GRANTED",
              "git common-dir escapes granted folders",
            );
          }
          realCommonDir = resolvedCommon;
        }
      }

      validateConfigIncludesContained(path.join(realGitDir, "config"), realRoots);
      validateConfigIncludesContained(
        path.join(realGitDir, "config.worktree"),
        realRoots,
      );
      if (realCommonDir && realCommonDir !== realGitDir) {
        validateConfigIncludesContained(
          path.join(realCommonDir, "config"),
          realRoots,
        );
      }

      return { hasGitRepo: true, outsideGrantParent: false };
    }

    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  return { hasGitRepo: false, outsideGrantParent: false };
}

function resolveRepoConfigFiles(
  cwd: string,
  allowedRoots?: readonly string[],
): Array<{ readonly path: string; readonly raw: string }> {
  const configs: Array<{ readonly path: string; readonly raw: string }> = [];
  const seen = new Set<string>();
  const realRoots = normalizeAllowedRoots(cwd, allowedRoots);
  if (realRoots.length === 0) return configs;

  const addConfig = (cfgPath: string, depth: number) => {
    if (depth > MAX_INCLUDE_DEPTH) return;
    const real = resolveContainedPath(cfgPath, realRoots);
    if (!real || seen.has(real)) return;
    try {
      const st = fs.statSync(real);
      if (!st.isFile()) return;
      seen.add(real);
      const raw = fs.readFileSync(real, "utf8");
      configs.push({ path: real, raw });
      if (depth < MAX_INCLUDE_DEPTH) {
        for (const incRel of extractConfigIncludePaths(raw)) {
          const incTarget = path.isAbsolute(incRel)
            ? incRel
            : path.resolve(path.dirname(real), incRel);
          addConfig(incTarget, depth + 1);
        }
      }
    } catch {
      // ignore unreadable config paths
    }
  };

  let cur = resolveContainedPath(cwd, realRoots);
  if (!cur) return configs;

  let gitDir: string | null = null;
  for (let depth = 0; depth < 64; depth++) {
    if (!resolveContainedPath(cur, realRoots)) break;
    const dotGit = path.join(cur, ".git");
    const realDotGit = resolveContainedPath(dotGit, realRoots);
    if (realDotGit) {
      try {
        const st = fs.statSync(realDotGit);
        if (st.isDirectory()) {
          gitDir = realDotGit;
          break;
        }
        if (st.isFile()) {
          const text = fs.readFileSync(realDotGit, "utf8");
          const match = /^gitdir:\s*(.+)$/im.exec(text);
          if (match?.[1]) {
            const candidate = path.resolve(cur, match[1].trim());
            const realCandidate = resolveContainedPath(candidate, realRoots);
            if (realCandidate) {
              gitDir = realCandidate;
              break;
            }
          }
          // Uncontained gitdir target: stop without touching out-of-scope files
          break;
        }
      } catch {
        break;
      }
    } else {
      // If .git exists at cur (e.g. symlink outside realRoots), do NOT walk higher or read it
      try {
        fs.lstatSync(dotGit);
        break;
      } catch {
        // ENOENT: keep walking parent within realRoots
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  if (!gitDir) return configs;
  addConfig(path.join(gitDir, "config"), 0);
  addConfig(path.join(gitDir, "config.worktree"), 0);

  const realCommonFile = resolveContainedPath(
    path.join(gitDir, "commondir"),
    realRoots,
  );
  if (realCommonFile) {
    try {
      const commonRel = fs.readFileSync(realCommonFile, "utf8").trim();
      if (commonRel) {
        const commonDir = path.resolve(gitDir, commonRel);
        const realCommonDir = resolveContainedPath(commonDir, realRoots);
        if (realCommonDir) {
          addConfig(path.join(realCommonDir, "config"), 0);
        }
      }
    } catch {
      // ignore
    }
  }
  return configs;
}

export function buildRepoDriverNeutralizationFlags(
  cwd: string,
  allowedRoots?: readonly string[],
): string[] {
  const filters = new Set<string>(["lfs"]);
  const diffs = new Set<string>();
  const sectionRe =
    /^\s*\[\s*(filter|diff)(?:\s+"([^"\r\n]+)"|\s+'([^'\r\n]+)'|\.([a-zA-Z0-9._-]+))\s*\]/gim;

  for (const cfg of resolveRepoConfigFiles(cwd, allowedRoots)) {
    for (const m of cfg.raw.matchAll(sectionRe)) {
      const sectionKind = m[1]!.toLowerCase();
      const name = (m[2] ?? m[3] ?? m[4] ?? "").trim();
      if (!name || /[\r\n\0=]/.test(name)) continue;
      if (sectionKind === "filter") {
        filters.add(name);
      } else {
        diffs.add(name);
      }
    }
  }

  const flags: string[] = [];
  for (const name of filters) {
    if (name === "lfs") continue;
    flags.push(
      "-c",
      `filter.${name}.clean=`,
      "-c",
      `filter.${name}.smudge=`,
      "-c",
      `filter.${name}.process=`,
      "-c",
      `filter.${name}.required=false`,
    );
  }
  for (const name of diffs) {
    flags.push("-c", `diff.${name}.textconv=`, "-c", `diff.${name}.command=`);
  }
  return flags;
}

export function buildHardenedGitArgs(
  cwd: string,
  args: readonly string[],
  allowedRoots?: readonly string[],
): string[] {
  return [
    ...HARDENED_GIT_FLAGS,
    ...buildRepoDriverNeutralizationFlags(cwd, allowedRoots),
    ...args,
  ];
}

export function buildHardenedGitEnv(cwd: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: process.env["HOME"] ?? cwd,
    LANG: process.env["LANG"] ?? "en_US.UTF-8",
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_LITERAL_PATHSPECS: "1",
  };
}

export function runGitCommand(
  cwd: string,
  args: readonly string[],
  timeoutOrOptions:
    | number
    | {
        readonly timeoutMs?: number | undefined;
        readonly allowedRoots?: readonly string[] | undefined;
      } = 30_000,
): Promise<{ code: number; stdout: string; stderr: string; truncated: boolean }> {
  const timeoutMs =
    typeof timeoutOrOptions === "number"
      ? timeoutOrOptions
      : (timeoutOrOptions.timeoutMs ?? 30_000);
  const allowedRoots =
    typeof timeoutOrOptions === "number"
      ? undefined
      : timeoutOrOptions.allowedRoots;
  const maxStdoutBytes = 262_144;
  return new Promise((resolve, reject) => {
    try {
      assertDotGitContainedBeforeGitSpawn(cwd, allowedRoots);
    } catch (err) {
      reject(err);
      return;
    }
    const child = childProcess.spawn("git", buildHardenedGitArgs(cwd, args, allowedRoots), {
      cwd,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      env: buildHardenedGitEnv(cwd),
    });
    let stdout = "";
    let stderr = "";
    let truncated = false;
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      reject(new PolicyError("GIT_TIMEOUT", "git operation timed out"));
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      if (stdout.length + text.length <= maxStdoutBytes) {
        stdout += text;
      } else {
        const remaining = maxStdoutBytes - stdout.length;
        if (remaining > 0) stdout += text.slice(0, remaining);
        truncated = true;
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 65_536) stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        code: code ?? 1,
        stdout: stdout.replace(/\r\n/g, "\n"),
        stderr: stderr.trim(),
        truncated,
      });
    });
  });
}

export function validateBranchOrRef(
  value: string,
  label = "branchName",
): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new PolicyError("INVALID_BRANCH_NAME", `${label} must not be empty`);
  }
  const ref = value;
  if (
    !SAFE_BRANCH_PATTERN.test(ref) ||
    ref.startsWith("-") ||
    ref.startsWith("/") ||
    ref.endsWith("/") ||
    ref.endsWith(".") ||
    ref.endsWith(".lock") ||
    ref.includes(".lock/") ||
    ref.includes("..") ||
    ref.includes("//") ||
    ref.includes("@{")
  ) {
    throw new PolicyError(
      "INVALID_BRANCH_NAME",
      `Invalid git ${label}: "${value}"`,
    );
  }
  return ref;
}

function assertSafeWorktreeSegment(
  segment: string,
  label = "threadId",
): string {
  if (
    typeof segment !== "string" ||
    segment.length === 0 ||
    segment === "." ||
    segment === ".." ||
    segment.includes("\0") ||
    segment.includes("/") ||
    segment.includes("\\") ||
    !SAFE_SEGMENT_PATTERN.test(segment)
  ) {
    throw new PolicyError(
      "INVALID_PATH",
      `Invalid ${label} for managed worktree: "${String(segment)}"`,
    );
  }
  return segment;
}

export function resolveManagedWorktreePath(
  appDataDir: string,
  threadId: string,
  customWorktreePath?: string,
  grantedFolders?: readonly string[],
  repositoryId?: string,
): string {
  if (customWorktreePath !== undefined && customWorktreePath.trim().length > 0) {
    return assertGrantedNewChildPath(
      customWorktreePath.trim(),
      grantedFolders ?? [],
    );
  }
  const safeThreadId = assertSafeWorktreeSegment(threadId, "threadId");
  const safeRepoId =
    repositoryId !== undefined && repositoryId.trim().length > 0
      ? assertSafeWorktreeSegment(repositoryId.trim(), "repositoryId")
      : null;
  if (typeof appDataDir !== "string" || !appDataDir.trim() || appDataDir.includes("\0")) {
    throw new PolicyError("INVALID_PATH", "appDataDir is required for managed worktree");
  }
  const realAppData = fs.realpathSync(path.resolve(appDataDir));
  const worktreesDir = path.join(realAppData, "worktrees");
  if (fs.existsSync(worktreesDir)) {
    const st = fs.lstatSync(worktreesDir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new PolicyError(
        "SYMLINK_ESCAPE",
        "Managed worktrees directory must be a non-symlink directory",
      );
    }
  } else {
    fs.mkdirSync(worktreesDir, { recursive: true, mode: 0o700 });
  }
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(worktreesDir, 0o700);
    } catch {
      // ignore if unsupported
    }
  }
  const realWorktreesDir = fs.realpathSync(worktreesDir);
  const threadWorktreeRoot = path.join(realWorktreesDir, safeThreadId);
  try {
    const rootStat = fs.lstatSync(threadWorktreeRoot);
    if (rootStat.isSymbolicLink()) {
      throw new PolicyError(
        "SYMLINK_ESCAPE",
        "Managed worktree path must not be a symlink",
      );
    }
  } catch (err) {
    if (err instanceof PolicyError) throw err;
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }
  if (
    path.dirname(threadWorktreeRoot) !== realWorktreesDir ||
    !isPathContainedWithin(threadWorktreeRoot, realWorktreesDir)
  ) {
    throw new PolicyError(
      "SYMLINK_ESCAPE",
      "Managed worktree path escapes worktrees root",
    );
  }

  if (!safeRepoId) {
    return threadWorktreeRoot;
  }

  if (fs.existsSync(threadWorktreeRoot)) {
    const st = fs.lstatSync(threadWorktreeRoot);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new PolicyError(
        "SYMLINK_ESCAPE",
        "Thread worktrees directory must be a non-symlink directory",
      );
    }
  } else {
    fs.mkdirSync(threadWorktreeRoot, { recursive: true, mode: 0o700 });
  }
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(threadWorktreeRoot, 0o700);
    } catch {
      // ignore if unsupported
    }
  }
  const realThreadWorktreeRoot = fs.realpathSync(threadWorktreeRoot);
  const repoCandidate = path.join(realThreadWorktreeRoot, safeRepoId);
  try {
    const targetStat = fs.lstatSync(repoCandidate);
    if (targetStat.isSymbolicLink()) {
      throw new PolicyError(
        "SYMLINK_ESCAPE",
        "Managed repo worktree path must not be a symlink",
      );
    }
  } catch (err) {
    if (err instanceof PolicyError) throw err;
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }
  if (
    path.dirname(repoCandidate) !== realThreadWorktreeRoot ||
    !isPathContainedWithin(repoCandidate, realThreadWorktreeRoot)
  ) {
    throw new PolicyError(
      "SYMLINK_ESCAPE",
      "Managed repo worktree path escapes thread worktrees root",
    );
  }
  return repoCandidate;
}

export function parseWorktreeListPorcelain(
  stdout: string,
): WorktreeListEntry[] {
  const entries: WorktreeListEntry[] = [];
  const blocks = stdout
    .replace(/\r\n/g, "\n")
    .split(/\n{2,}/)
    .map((b) => b.trim())
    .filter(Boolean);

  for (const block of blocks) {
    let wtPath: string | null = null;
    let head: string | null = null;
    let branchRef: string | null = null;
    let detached = false;
    for (const line of block.split("\n")) {
      if (line.startsWith("worktree ")) {
        wtPath = line.slice("worktree ".length).trim();
      } else if (line.startsWith("HEAD ")) {
        head = line.slice("HEAD ".length).trim();
      } else if (line.startsWith("branch ")) {
        branchRef = line.slice("branch ".length).trim();
      } else if (line === "detached") {
        detached = true;
      }
    }
    if (!wtPath) continue;
    let realPath = path.resolve(wtPath);
    try {
      realPath = fs.realpathSync(wtPath);
    } catch {
      // keep resolved path if missing on disk
    }
    entries.push({ path: wtPath, realPath, head, branchRef, detached });
  }
  return entries;
}

export async function listRepositoryWorktrees(
  repoRoot: string,
  allowedRoots?: readonly string[],
): Promise<WorktreeListEntry[]> {
  const out = await runGitCommand(
    repoRoot,
    ["worktree", "list", "--porcelain"],
    { allowedRoots },
  );
  if (out.code !== 0) {
    throw new PolicyError(
      "GIT_WORKTREE_LIST_FAILED",
      out.stderr || out.stdout || "git worktree list failed",
    );
  }
  return parseWorktreeListPorcelain(out.stdout);
}

export async function inspectGitRepository(
  repoDir: string,
  grantedFolders: readonly string[],
  options?: {
    readonly allowOutsideRepoAsNonGit?: boolean | undefined;
    readonly includeStatus?: boolean | undefined;
  },
): Promise<GitRepoInspection> {
  const realDir = assertGrantedWorkingDir(repoDir, grantedFolders);
  const preflight = assertDotGitContainedBeforeGitSpawn(realDir, grantedFolders, {
    allowOutsideRepoAsNonGit: options?.allowOutsideRepoAsNonGit,
  });
  if (!preflight.hasGitRepo) {
    return {
      isGitRepo: false,
      repoRoot: null,
      currentBranch: null,
      headSha: null,
      isDetached: false,
      dirtyFileCount: 0,
      branches: [],
    };
  }
  const [topOut, gitDirOut, commonDirOut] = await Promise.all([
    runGitCommand(realDir, ["rev-parse", "--show-toplevel"], {
      allowedRoots: grantedFolders,
    }),
    runGitCommand(realDir, ["rev-parse", "--git-dir"], {
      allowedRoots: grantedFolders,
    }),
    runGitCommand(realDir, ["rev-parse", "--git-common-dir"], {
      allowedRoots: grantedFolders,
    }),
  ]);
  const rawTop = topOut.stdout.trim();
  if (topOut.code !== 0 || !rawTop) {
    return {
      isGitRepo: false,
      repoRoot: null,
      currentBranch: null,
      headSha: null,
      isDetached: false,
      dirtyFileCount: 0,
      branches: [],
    };
  }

  let realToplevel: string;
  try {
    realToplevel = assertGrantedWorkingDir(rawTop, grantedFolders);
  } catch (err) {
    if (options?.allowOutsideRepoAsNonGit) {
      return {
        isGitRepo: false,
        repoRoot: null,
        currentBranch: null,
        headSha: null,
        isDetached: false,
        dirtyFileCount: 0,
        branches: [],
      };
    }
    throw err;
  }

  const rawGitDir = gitDirOut.stdout.trim();
  const rawCommonDir = commonDirOut.stdout.trim();
  if (gitDirOut.code !== 0 || !rawGitDir || commonDirOut.code !== 0 || !rawCommonDir) {
    throw new PolicyError(
      "WORKING_DIR_NOT_GRANTED",
      "Unable to verify git metadata directory containment inside granted folders",
    );
  }
  const resolvedGitDir = path.isAbsolute(rawGitDir)
    ? rawGitDir
    : path.resolve(realDir, rawGitDir);
  const resolvedCommonDir = path.isAbsolute(rawCommonDir)
    ? rawCommonDir
    : path.resolve(realDir, rawCommonDir);
  try {
    assertGrantedWorkingDir(resolvedGitDir, grantedFolders);
    assertGrantedWorkingDir(resolvedCommonDir, grantedFolders);
  } catch (err) {
    if (options?.allowOutsideRepoAsNonGit && realToplevel !== realDir) {
      return {
        isGitRepo: false,
        repoRoot: null,
        currentBranch: null,
        headSha: null,
        isDetached: false,
        dirtyFileCount: 0,
        branches: [],
      };
    }
    throw err;
  }

  const includeStatus = options?.includeStatus !== false;
  const [headOut, branchOut, branchesOut, statusOut] = await Promise.all([
    runGitCommand(realToplevel, ["rev-parse", "--verify", "-q", "HEAD"], {
      allowedRoots: grantedFolders,
    }),
    runGitCommand(realToplevel, ["symbolic-ref", "--short", "-q", "HEAD"], {
      allowedRoots: grantedFolders,
    }),
    runGitCommand(
      realToplevel,
      ["for-each-ref", "--format=%(refname:short)", "refs/heads"],
      { allowedRoots: grantedFolders },
    ),
    includeStatus
      ? runGitCommand(realToplevel, ["status", "--porcelain"], {
          allowedRoots: grantedFolders,
        })
      : Promise.resolve({ code: 0, stdout: "", stderr: "", truncated: false }),
  ]);

  const headSha =
    headOut.code === 0 && headOut.stdout.trim() ? headOut.stdout.trim() : null;
  const currentBranch =
    branchOut.code === 0 && branchOut.stdout.trim()
      ? branchOut.stdout.trim()
      : null;
  const isDetached = headSha !== null && currentBranch === null;
  const branches =
    branchesOut.code === 0
      ? branchesOut.stdout
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean)
      : [];
  const dirtyFileCount =
    statusOut.code === 0
      ? statusOut.stdout.split("\n").filter((l) => l.length > 0).length
      : 0;

  return {
    isGitRepo: true,
    repoRoot: realToplevel,
    currentBranch,
    headSha,
    isDetached,
    dirtyFileCount,
    branches,
  };
}

export async function createGrantedWorktree(
  req: WorktreeRequest,
): Promise<WorktreeResult> {
  const repoInfo = await inspectGitRepository(req.repoDir, req.grantedFolders);
  if (!repoInfo.isGitRepo || !repoInfo.repoRoot) {
    throw new PolicyError(
      "NOT_A_GIT_REPO",
      "Selected folder is not inside a Git repository",
    );
  }
  if (!repoInfo.headSha) {
    throw new PolicyError(
      "GIT_NO_HEAD",
      "Git repository has no initial commit (HEAD not found)",
    );
  }

  let safeWorktreePath: string;
  if (req.worktreePath && req.worktreePath.trim().length > 0) {
    const trimmed = req.worktreePath.trim();
    if (
      req.authorizedWorktreePath &&
      req.appDataDir &&
      req.threadId &&
      isAuthorizedBundleMemberPath(
        trimmed,
        req.authorizedWorktreePath,
        req.appDataDir,
        req.threadId,
      )
    ) {
      safeWorktreePath = path.resolve(trimmed);
    } else if (req.appDataDir && req.threadId) {
      const managed = resolveManagedWorktreePath(
        req.appDataDir,
        req.threadId,
        undefined,
        undefined,
        req.repositoryId,
      );
      const resolvedCandidate = path.resolve(trimmed);
      if (resolvedCandidate === managed) {
        safeWorktreePath = managed;
      } else {
        safeWorktreePath = assertGrantedNewChildPath(trimmed, req.grantedFolders);
      }
    } else {
      safeWorktreePath = assertGrantedNewChildPath(trimmed, req.grantedFolders);
    }
  } else if (req.appDataDir && req.threadId) {
    safeWorktreePath = resolveManagedWorktreePath(
      req.appDataDir,
      req.threadId,
      undefined,
      undefined,
      req.repositoryId,
    );
  } else {
    throw new PolicyError(
      "INVALID_PATH",
      "worktreePath or appDataDir + threadId is required",
    );
  }

  if (fs.existsSync(safeWorktreePath)) {
    throw new PolicyError(
      "CONFLICT",
      `Worktree path already exists: ${safeWorktreePath}`,
    );
  }

  let branchName: string | null = null;
  let baseRef: string | null = null;
  const gitArgs = ["worktree", "add"];

  if (req.branchName !== undefined && req.branchName.trim().length > 0) {
    branchName = validateBranchOrRef(req.branchName, "branchName");
    gitArgs.push("-b", branchName);
  } else {
    gitArgs.push("--detach");
  }

  if (req.baseRef !== undefined && req.baseRef.trim().length > 0) {
    baseRef = validateBranchOrRef(req.baseRef, "baseRef");
  }

  gitArgs.push("--", safeWorktreePath);
  if (baseRef) {
    gitArgs.push(baseRef);
  }

  const out = await runGitCommand(repoInfo.repoRoot, gitArgs, {
    allowedRoots: req.grantedFolders,
  });
  if (out.code !== 0) {
    const detail = out.stderr || out.stdout || `git worktree add failed (${out.code})`;
    if (/already exists|already used by worktree|already checked out/i.test(detail)) {
      throw new PolicyError("CONFLICT", detail);
    }
    throw new PolicyError("GIT_WORKTREE_FAILED", detail);
  }

  const realCreatedPath = fs.existsSync(safeWorktreePath)
    ? fs.realpathSync(safeWorktreePath)
    : safeWorktreePath;

  return {
    repoRoot: repoInfo.repoRoot,
    worktreePath: realCreatedPath,
    branchName,
    baseRef,
    createdAt: new Date().toISOString(),
  };
}

function isAuthorizedWorktreeTarget(
  worktreePath: string,
  grantedFolders: readonly string[],
  appDataDir?: string,
  threadId?: string,
  repositoryId?: string,
  authorizedWorktreePath?: string,
): { authorized: boolean; exists: boolean; resolvedPath: string } {
  if (typeof worktreePath !== "string" || !worktreePath.trim() || worktreePath.includes("\0")) {
    return { authorized: false, exists: false, resolvedPath: "" };
  }
  const exists = fs.existsSync(worktreePath);
  let resolvedPath = path.resolve(worktreePath);
  if (exists) {
    try {
      const lstat = fs.lstatSync(worktreePath);
      if (lstat.isSymbolicLink() || !lstat.isDirectory()) {
        return { authorized: false, exists: true, resolvedPath };
      }
      resolvedPath = fs.realpathSync(worktreePath);
    } catch {
      return { authorized: false, exists: false, resolvedPath };
    }
  }

  // Check granted folders
  try {
    if (exists) {
      assertGrantedWorkingDir(resolvedPath, grantedFolders);
      return { authorized: true, exists: true, resolvedPath };
    }
    const childChecked = assertGrantedNewChildPath(resolvedPath, grantedFolders);
    return { authorized: true, exists: false, resolvedPath: childChecked };
  } catch {
    // Check exact managed worktree path or registered bundle member path if supplied
  }

  if (
    authorizedWorktreePath &&
    appDataDir &&
    threadId &&
    isAuthorizedBundleMemberPath(
      resolvedPath,
      authorizedWorktreePath,
      appDataDir,
      threadId,
    )
  ) {
    return { authorized: true, exists, resolvedPath };
  }

  if (appDataDir && threadId) {
    try {
      const managedPath = resolveManagedWorktreePath(
        appDataDir,
        threadId,
        undefined,
        undefined,
        repositoryId,
      );
      if (resolvedPath === managedPath) {
        return { authorized: true, exists, resolvedPath: managedPath };
      }
    } catch {
      return { authorized: false, exists, resolvedPath };
    }
  }

  return { authorized: false, exists, resolvedPath };
}

export async function inspectGrantedWorktree(
  req: InspectWorktreeRequest,
): Promise<WorktreeInspection> {
  const repoInfo = await inspectGitRepository(req.repoDir, req.grantedFolders);
  if (!repoInfo.isGitRepo || !repoInfo.repoRoot) {
    throw new PolicyError(
      "NOT_A_GIT_REPO",
      "Selected folder is not inside a Git repository",
    );
  }

  const target = isAuthorizedWorktreeTarget(
    req.worktreePath,
    req.grantedFolders,
    req.appDataDir,
    req.threadId,
    req.repositoryId,
    req.authorizedWorktreePath,
  );
  if (!target.authorized) {
    return {
      owned: false,
      exists: target.exists,
      repoRoot: repoInfo.repoRoot,
      worktreePath: target.resolvedPath || req.worktreePath,
      branchName: null,
      dirtyCount: 0,
      untrackedCount: 0,
      unmergedCommitCount: 0,
      unmergedCommits: [],
      safeToRemove: false,
      warnings: ["Worktree path is not owned by this thread or granted folders"],
    };
  }

  // Never allow removing the repository root itself as a linked worktree
  if (target.resolvedPath === repoInfo.repoRoot) {
    return {
      owned: false,
      exists: target.exists,
      repoRoot: repoInfo.repoRoot,
      worktreePath: target.resolvedPath,
      branchName: repoInfo.currentBranch,
      dirtyCount: 0,
      untrackedCount: 0,
      unmergedCommitCount: 0,
      unmergedCommits: [],
      safeToRemove: false,
      warnings: ["Cannot treat the main repository root as a removable worktree"],
    };
  }

  const inspectionRoots = [
    ...req.grantedFolders,
    ...(target.exists ? [target.resolvedPath] : []),
  ];
  const registered = await listRepositoryWorktrees(
    repoInfo.repoRoot,
    req.grantedFolders,
  );
  const matchingEntry = registered.find(
    (entry) => entry.realPath === target.resolvedPath,
  );
  if (!matchingEntry) {
    return {
      owned: false,
      exists: target.exists,
      repoRoot: repoInfo.repoRoot,
      worktreePath: target.resolvedPath,
      branchName: null,
      dirtyCount: 0,
      untrackedCount: 0,
      unmergedCommitCount: 0,
      unmergedCommits: [],
      safeToRemove: false,
      warnings: ["Target directory is not registered as a worktree of this repository"],
    };
  }

  if (target.exists) {
    const ptrCheck = verifyWorktreeDotGitPointer(
      req.worktreePath,
      repoInfo.repoRoot,
    );
    if (!ptrCheck.ok) {
      return {
        owned: false,
        exists: true,
        repoRoot: repoInfo.repoRoot,
        worktreePath: target.resolvedPath,
        branchName: null,
        dirtyCount: 0,
        untrackedCount: 0,
        unmergedCommitCount: 0,
        unmergedCommits: [],
        safeToRemove: false,
        warnings: [ptrCheck.reason],
      };
    }
  }

  if (!target.exists) {
    return {
      owned: true,
      exists: false,
      repoRoot: repoInfo.repoRoot,
      worktreePath: target.resolvedPath,
      branchName: matchingEntry.branchRef?.replace(/^refs\/heads\//, "") ?? null,
      dirtyCount: 0,
      untrackedCount: 0,
      unmergedCommitCount: 0,
      unmergedCommits: [],
      safeToRemove: true,
      warnings: ["Worktree directory is already missing from disk; stale git registration can be pruned"],
    };
  }

  const [statusOut, branchOut, allHeadsOut] = await Promise.all([
    runGitCommand(target.resolvedPath, ["status", "--porcelain"], {
      allowedRoots: inspectionRoots,
    }),
    runGitCommand(target.resolvedPath, ["symbolic-ref", "--short", "-q", "HEAD"], {
      allowedRoots: inspectionRoots,
    }),
    runGitCommand(
      repoInfo.repoRoot,
      ["for-each-ref", "--format=%(refname)", "refs/heads"],
      { allowedRoots: inspectionRoots },
    ),
  ]);

  let dirtyCount = 0;
  let untrackedCount = 0;
  let inspectionFailed = false;
  const warnings: string[] = [];

  if (statusOut.code !== 0 || statusOut.truncated) {
    inspectionFailed = true;
    warnings.push("Failed to inspect worktree dirty status completely");
  } else {
    for (const line of statusOut.stdout.split("\n")) {
      if (line.length === 0) continue;
      if (line.startsWith("?? ")) {
        untrackedCount += 1;
      } else {
        dirtyCount += 1;
      }
    }
  }

  const branchName =
    branchOut.code === 0 && branchOut.stdout.trim()
      ? branchOut.stdout.trim()
      : matchingEntry.branchRef?.replace(/^refs\/heads\//, "") ?? null;

  if (allHeadsOut.code !== 0 || allHeadsOut.truncated) {
    inspectionFailed = true;
    warnings.push("Failed to enumerate local repository branches completely");
  }

  const currentBranchFullRef = branchName ? `refs/heads/${branchName}` : null;
  const otherBranchRefs =
    allHeadsOut.code === 0
      ? allHeadsOut.stdout
          .split("\n")
          .map((l) => l.trim())
          .filter((ref) => ref.length > 0 && ref !== currentBranchFullRef)
      : [];

  const logArgs = [
    "log",
    "HEAD",
    "--not",
    "--remotes",
    "--tags",
    ...otherBranchRefs,
    "--format=%H%x09%s",
  ];
  const unmergedOut = await runGitCommand(target.resolvedPath, logArgs, {
    allowedRoots: inspectionRoots,
  });
  const unmergedCommits: UnmergedCommitSummary[] = [];
  if (unmergedOut.code !== 0 || unmergedOut.truncated) {
    inspectionFailed = true;
    warnings.push("Failed to verify unmerged commits in worktree");
  } else {
    for (const line of unmergedOut.stdout.split("\n")) {
      if (!line.trim()) continue;
      const tabIdx = line.indexOf("\t");
      if (tabIdx === -1) continue;
      unmergedCommits.push({
        sha: line.slice(0, tabIdx).trim(),
        subject: line.slice(tabIdx + 1).trim(),
      });
    }
  }

  if (dirtyCount > 0) {
    warnings.push(`${dirtyCount} uncommitted modified/staged change(s)`);
  }
  if (untrackedCount > 0) {
    warnings.push(`${untrackedCount} untracked file(s)`);
  }
  if (unmergedCommits.length > 0) {
    warnings.push(
      `${unmergedCommits.length} commit(s) not merged into any other branch, tag, or remote`,
    );
  }

  const safeToRemove =
    !inspectionFailed &&
    dirtyCount === 0 &&
    untrackedCount === 0 &&
    unmergedCommits.length === 0;

  return {
    owned: true,
    exists: true,
    repoRoot: repoInfo.repoRoot,
    worktreePath: target.resolvedPath,
    branchName,
    dirtyCount,
    untrackedCount,
    unmergedCommitCount: unmergedCommits.length,
    unmergedCommits,
    safeToRemove,
    ...(inspectionFailed ? { inspectionFailed: true } : {}),
    warnings,
  };
}

export async function removeGrantedWorktree(
  req: RemoveWorktreeRequest,
): Promise<WorktreeInspection> {
  if (req.force !== undefined && typeof req.force !== "boolean") {
    throw new PolicyError("INVALID_ARGUMENT", "force must be a boolean");
  }
  const force = req.force === true;
  const inspection = await inspectGrantedWorktree(req);
  if (!inspection.owned || !inspection.repoRoot) {
    throw new PolicyError(
      "WORKTREE_NOT_OWNED",
      inspection.warnings[0] ??
        "Worktree path is not owned by this thread or repository",
    );
  }

  if (inspection.inspectionFailed && !force) {
    throw new PolicyError(
      "WORKTREE_INSPECTION_FAILED",
      inspection.warnings[0] ??
        "Unable to verify worktree safety before removal without force=true",
    );
  }

  if (
    (!inspection.safeToRemove ||
      inspection.dirtyCount > 0 ||
      inspection.untrackedCount > 0 ||
      inspection.unmergedCommitCount > 0) &&
    !force
  ) {
    throw new PolicyError(
      "WORKTREE_UNSAFE_REMOVE",
      `Refusing to remove worktree with dirtyCount=${inspection.dirtyCount}, untrackedCount=${inspection.untrackedCount}, unmergedCommitCount=${inspection.unmergedCommitCount} without force=true`,
    );
  }

  if (inspection.exists) {
    const args = ["worktree", "remove"];
    if (force) {
      args.push("--force");
    }
    args.push("--", inspection.worktreePath);
    const out = await runGitCommand(inspection.repoRoot, args, {
      allowedRoots: req.grantedFolders,
    });
    if (out.code !== 0) {
      throw new PolicyError(
        "GIT_WORKTREE_REMOVE_FAILED",
        out.stderr || out.stdout || `git worktree remove failed (${out.code})`,
      );
    }
  } else if (req.skipPrune) {
    // Missing directory with skipPrune: deregister ONLY this specific worktree
    // without running repository-wide `git worktree prune --expire=now`.
    await runGitCommand(
      inspection.repoRoot,
      ["worktree", "remove", "--force", "--", inspection.worktreePath],
      { allowedRoots: req.grantedFolders },
    ).catch(() => undefined);
  }

  if (!req.skipPrune) {
    await runGitCommand(
      inspection.repoRoot,
      ["worktree", "prune", "--expire=now"],
      { allowedRoots: req.grantedFolders },
    ).catch(() => undefined);
  }

  if (req.appDataDir && req.threadId) {
    try {
      const managedPath = resolveManagedWorktreePath(
        req.appDataDir,
        req.threadId,
        undefined,
        undefined,
        req.repositoryId,
      );
      if (
        managedPath === inspection.worktreePath &&
        fs.existsSync(managedPath)
      ) {
        const remaining = fs.readdirSync(managedPath);
        if (remaining.length === 0) {
          fs.rmdirSync(managedPath);
        }
      }
      if (req.repositoryId) {
        const threadRoot = resolveManagedWorktreePath(req.appDataDir, req.threadId);
        if (fs.existsSync(threadRoot) && fs.readdirSync(threadRoot).length === 0) {
          fs.rmdirSync(threadRoot);
        }
      }
    } catch {
      // ignore empty residue cleanup error
    }
  }

  return inspection;
}

/**
 * Atomically deletes `refs/heads/<branchName>` ONLY if the branch is not checked
 * out in any registered worktree AND its current ref value matches `expectedSha`.
 * Uses `git update-ref -d <ref> <oldoid>` so a concurrent commit cannot be lost.
 */
export async function deleteBranchIfAtSha(params: {
  readonly repoDir: string;
  readonly branchName: string;
  readonly expectedSha: string;
  readonly grantedFolders: readonly string[];
}): Promise<{ readonly deleted: boolean; readonly reason?: string }> {
  const safeBranch = validateBranchOrRef(params.branchName, "branchName");
  const expectedSha = params.expectedSha.trim();
  if (!/^[0-9a-f]{40}$/i.test(expectedSha)) {
    return { deleted: false, reason: "invalid_expected_sha" };
  }
  const fullRef = `refs/heads/${safeBranch}`;
  let registered: Awaited<ReturnType<typeof listRepositoryWorktrees>>;
  try {
    registered = await listRepositoryWorktrees(
      params.repoDir,
      params.grantedFolders,
    );
  } catch (err) {
    return {
      deleted: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
  if (registered.some((entry) => entry.branchRef === fullRef)) {
    return { deleted: false, reason: "branch_still_checked_out" };
  }
  const out = await runGitCommand(
    params.repoDir,
    ["update-ref", "-d", fullRef, expectedSha],
    { allowedRoots: params.grantedFolders },
  );
  if (out.code !== 0) {
    return {
      deleted: false,
      reason: out.stderr.trim() || out.stdout.trim() || `update-ref failed (${out.code})`,
    };
  }
  return { deleted: true };
}

function resolveSourceRepoCommonGitDir(
  realRepoRoot: string,
): { readonly ok: true; readonly commonGitDir: string } | { readonly ok: false; readonly reason: string } {
  const repoDotGit = path.join(realRepoRoot, ".git");
  let st: fs.Stats;
  try {
    st = fs.lstatSync(repoDotGit);
  } catch {
    return { ok: false, reason: "Source repository .git entry is missing" };
  }
  if (st.isSymbolicLink()) {
    return { ok: false, reason: "Source repository .git must not be a symlink" };
  }
  if (st.isDirectory()) {
    try {
      return { ok: true, commonGitDir: fs.realpathSync(repoDotGit) };
    } catch {
      return { ok: false, reason: "Unable to resolve source repository .git directory" };
    }
  }
  if (st.isFile()) {
    // Support source repositories that are themselves linked worktrees or submodules.
    let raw: string;
    try {
      raw = fs.readFileSync(repoDotGit, "utf8");
    } catch (err) {
      return {
        ok: false,
        reason: `Unable to read source repository .git file: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    const match = /^\s*gitdir:\s*(.+?)\s*$/im.exec(raw);
    if (!match || !match[1]) {
      return { ok: false, reason: "Malformed source repository .git pointer file" };
    }
    let realSourceGitDir: string;
    try {
      realSourceGitDir = fs.realpathSync(path.resolve(realRepoRoot, match[1]));
    } catch {
      return { ok: false, reason: "Source repository .git pointer target does not exist" };
    }
    const commondirFile = path.join(realSourceGitDir, "commondir");
    try {
      const commondirStat = fs.lstatSync(commondirFile);
      if (commondirStat.isSymbolicLink()) {
        return { ok: false, reason: "Source repository commondir must not be a symlink" };
      }
      if (commondirStat.isFile()) {
        const relCommon = fs.readFileSync(commondirFile, "utf8").trim();
        if (!relCommon) {
          return { ok: false, reason: "Empty commondir file in source repository metadata" };
        }
        return {
          ok: true,
          commonGitDir: fs.realpathSync(path.resolve(realSourceGitDir, relCommon)),
        };
      }
    } catch {
      // No commondir file -> sourceGitDir itself is the common git directory (e.g., submodule)
    }
    return { ok: true, commonGitDir: realSourceGitDir };
  }
  return { ok: false, reason: "Unsupported source repository .git file type" };
}

/**
 * Verifies that a linked worktree directory is a non-symlink directory whose `.git`
 * pointer is a regular (non-symlink) file pointing strictly inside the source
 * repository's `<commonGitDir>/worktrees/` AND whose metadata `gitdir` backlink
 * resolves strictly back to this exact worktree's `.git` file (ADR 0101 §4).
 */
export function verifyWorktreeDotGitPointer(
  worktreePath: string,
  repoRootPath: string,
): { readonly ok: true; readonly gitDir: string } | { readonly ok: false; readonly reason: string } {
  let wtStat: fs.Stats;
  try {
    wtStat = fs.lstatSync(worktreePath);
  } catch (err) {
    return {
      ok: false,
      reason: `Worktree directory is missing or unreadable: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (wtStat.isSymbolicLink() || !wtStat.isDirectory()) {
    return {
      ok: false,
      reason: "Worktree directory must be a non-symlink directory",
    };
  }

  let realWorktree: string;
  let realRepoRoot: string;
  try {
    realWorktree = fs.realpathSync(worktreePath);
    realRepoRoot = fs.realpathSync(repoRootPath);
  } catch (err) {
    return {
      ok: false,
      reason: `Failed to resolve worktree or repository path: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const dotGitPath = path.join(realWorktree, ".git");
  let st: fs.Stats;
  try {
    st = fs.lstatSync(dotGitPath);
  } catch {
    return { ok: false, reason: "Worktree .git pointer file is missing" };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return {
      ok: false,
      reason: "Worktree .git must be a regular pointer file, not a symlink or directory",
    };
  }
  let raw: string;
  try {
    raw = fs.readFileSync(dotGitPath, "utf8");
  } catch (err) {
    return {
      ok: false,
      reason: `Unable to read worktree .git pointer: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const match = /^\s*gitdir:\s*(.+?)\s*$/im.exec(raw);
  if (!match || !match[1]) {
    return { ok: false, reason: "Malformed worktree .git pointer file" };
  }
  const candidateGitDir = path.resolve(realWorktree, match[1]);
  let realGitDir: string;
  try {
    realGitDir = fs.realpathSync(candidateGitDir);
  } catch {
    return { ok: false, reason: "Worktree .git pointer target does not exist" };
  }

  const commonGitRes = resolveSourceRepoCommonGitDir(realRepoRoot);
  if (!commonGitRes.ok) {
    return commonGitRes;
  }

  const expectedWorktreesDir = path.join(commonGitRes.commonGitDir, "worktrees");
  let realExpectedWorktreesDir: string;
  try {
    realExpectedWorktreesDir = fs.realpathSync(expectedWorktreesDir);
  } catch {
    return { ok: false, reason: "Repository .git/worktrees metadata directory is missing" };
  }
  if (
    realGitDir === realExpectedWorktreesDir ||
    !isPathContainedWithin(realGitDir, realExpectedWorktreesDir)
  ) {
    return {
      ok: false,
      reason: "Worktree .git pointer escapes the source repository's .git/worktrees directory",
    };
  }

  // Verify the metadata directory's reverse `gitdir` backlink resolves strictly
  // back to this exact worktree's `.git` pointer file so one worktree cannot
  // redirect host Git operations to another worktree's index/metadata.
  const backlinkFile = path.join(realGitDir, "gitdir");
  let backlinkStat: fs.Stats;
  try {
    backlinkStat = fs.lstatSync(backlinkFile);
  } catch {
    return { ok: false, reason: "Worktree metadata gitdir backlink file is missing" };
  }
  if (backlinkStat.isSymbolicLink() || !backlinkStat.isFile()) {
    return { ok: false, reason: "Worktree metadata gitdir backlink must be a regular file" };
  }
  let backlinkRaw: string;
  try {
    backlinkRaw = fs.readFileSync(backlinkFile, "utf8").trim();
  } catch (err) {
    return {
      ok: false,
      reason: `Unable to read worktree metadata gitdir backlink: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!backlinkRaw) {
    return { ok: false, reason: "Worktree metadata gitdir backlink is empty" };
  }
  let realBacklink: string;
  let realDotGit: string;
  try {
    realBacklink = fs.realpathSync(path.resolve(realGitDir, backlinkRaw));
    realDotGit = fs.realpathSync(dotGitPath);
  } catch {
    return { ok: false, reason: "Worktree metadata gitdir backlink target does not exist" };
  }
  if (realBacklink !== realDotGit) {
    return {
      ok: false,
      reason: "Worktree .git pointer redirects to metadata belonging to a different worktree",
    };
  }

  return { ok: true, gitDir: realGitDir };
}

const RESERVED_BUNDLE_MEMBER_NAMES = new Set([
  ".",
  "..",
  ".git",
  "con",
  "prn",
  "aux",
  "nul",
  "com1",
  "com2",
  "com3",
  "com4",
  "com5",
  "com6",
  "com7",
  "com8",
  "com9",
  "lpt1",
  "lpt2",
  "lpt3",
  "lpt4",
  "lpt5",
  "lpt6",
  "lpt7",
  "lpt8",
  "lpt9",
]);

const SAFE_BUNDLE_MEMBER_PATTERN = /^[a-zA-Z0-9._-]+$/;
const MAX_BUNDLE_MEMBER_DIR_LEN = 64;

export function assertSafeBundleMemberDirName(name: string): string {
  if (
    typeof name !== "string" ||
    name.length === 0 ||
    name.length > MAX_BUNDLE_MEMBER_DIR_LEN ||
    name.includes("\0") ||
    name.includes("/") ||
    name.includes("\\") ||
    name.startsWith(".") ||
    RESERVED_BUNDLE_MEMBER_NAMES.has(name.toLowerCase()) ||
    !SAFE_BUNDLE_MEMBER_PATTERN.test(name)
  ) {
    throw new PolicyError(
      "INVALID_PATH",
      `Invalid worktree bundle member directory name: "${String(name)}"`,
    );
  }
  return name;
}

/**
 * Resolves and ensures `<realAppDataDir>/worktree-bundles`, strictly separate
 * from legacy `<realAppDataDir>/worktrees/<threadId>` checkouts (ADR 0101 §1).
 */
export function resolveManagedWorktreeBundlesRoot(
  appDataDir: string,
  createIfMissing = true,
): string {
  if (
    typeof appDataDir !== "string" ||
    !appDataDir.trim() ||
    appDataDir.includes("\0")
  ) {
    throw new PolicyError(
      "INVALID_PATH",
      "appDataDir is required for managed worktree bundles",
    );
  }
  const realAppData = fs.realpathSync(path.resolve(appDataDir));
  const bundlesRoot = path.join(realAppData, "worktree-bundles");
  if (fs.existsSync(bundlesRoot)) {
    const st = fs.lstatSync(bundlesRoot);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new PolicyError(
        "SYMLINK_ESCAPE",
        "Managed worktree-bundles directory must be a non-symlink directory",
      );
    }
  } else if (createIfMissing) {
    fs.mkdirSync(bundlesRoot, { recursive: true, mode: 0o700 });
  } else {
    return bundlesRoot;
  }
  if (createIfMissing && process.platform !== "win32") {
    try {
      fs.chmodSync(bundlesRoot, 0o700);
    } catch {
      // ignore if unsupported
    }
  }
  return fs.realpathSync(bundlesRoot);
}

/**
 * Resolves `<realAppDataDir>/worktree-bundles/<safeThreadId>/<safeBundleId>`.
 */
export function resolveManagedWorktreeBundleDir(
  appDataDir: string,
  threadId: string,
  bundleId: string,
  createParentIfMissing = true,
): string {
  const safeThreadId = assertSafeWorktreeSegment(threadId, "threadId");
  const safeBundleId = assertSafeWorktreeSegment(bundleId, "bundleId");
  const bundlesRoot = resolveManagedWorktreeBundlesRoot(
    appDataDir,
    createParentIfMissing,
  );
  const threadDir = path.join(bundlesRoot, safeThreadId);
  if (fs.existsSync(threadDir)) {
    const st = fs.lstatSync(threadDir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new PolicyError(
        "SYMLINK_ESCAPE",
        "Thread worktree-bundles directory must be a non-symlink directory",
      );
    }
  } else if (createParentIfMissing) {
    fs.mkdirSync(threadDir, { recursive: true, mode: 0o700 });
  }
  const realThreadDir = fs.existsSync(threadDir)
    ? fs.realpathSync(threadDir)
    : threadDir;
  const bundleDir = path.join(realThreadDir, safeBundleId);
  if (
    path.dirname(bundleDir) !== realThreadDir ||
    !isPathContainedWithin(bundleDir, bundlesRoot)
  ) {
    throw new PolicyError(
      "SYMLINK_ESCAPE",
      "Managed worktree bundle path escapes worktree-bundles root",
    );
  }
  if (fs.existsSync(bundleDir)) {
    const st = fs.lstatSync(bundleDir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new PolicyError(
        "SYMLINK_ESCAPE",
        "Managed worktree bundle directory must be a non-symlink directory",
      );
    }
  }
  return bundleDir;
}

export function resolveManagedBundleMemberPath(
  bundleDir: string,
  memberDirName: string,
): string {
  const safeMember = assertSafeBundleMemberDirName(memberDirName);
  const memberPath = path.join(bundleDir, safeMember);
  if (path.dirname(memberPath) !== bundleDir) {
    throw new PolicyError(
      "SYMLINK_ESCAPE",
      "Bundle member path escapes bundle directory",
    );
  }
  return memberPath;
}

export function isAuthorizedBundleMemberPath(
  candidatePath: string,
  authorizedPath: string,
  appDataDir: string,
  threadId: string,
): boolean {
  try {
    const safeThreadId = assertSafeWorktreeSegment(threadId, "threadId");
    const bundlesRoot = resolveManagedWorktreeBundlesRoot(appDataDir, false);
    const expectedThreadBundlesPrefix = path.join(bundlesRoot, safeThreadId);
    const resolvedCandidate = fs.existsSync(candidatePath)
      ? fs.realpathSync(candidatePath)
      : path.resolve(candidatePath);
    const resolvedAuthorized = fs.existsSync(authorizedPath)
      ? fs.realpathSync(authorizedPath)
      : path.resolve(authorizedPath);
    if (resolvedCandidate !== resolvedAuthorized) {
      return false;
    }
    if (!isPathContainedWithin(resolvedCandidate, expectedThreadBundlesPrefix)) {
      return false;
    }
    // Must be at depth 2 below <bundlesRoot>/<threadId>: <bundleId>/<memberDirName>
    const rel = path.relative(expectedThreadBundlesPrefix, resolvedCandidate);
    const parts = rel.split(path.sep).filter(Boolean);
    if (parts.length !== 2) {
      return false;
    }
    assertSafeWorktreeSegment(parts[0]!, "bundleId");
    assertSafeBundleMemberDirName(parts[1]!);
    return true;
  } catch {
    return false;
  }
}

/**
 * Derives collision-free, case-insensitively unique member directory names from
 * each checkout's on-disk directory basename (preserving relative `../sibling`
 * paths across repositories in a coordinated bundle).
 */
export function deriveBundleMemberDirNames(
  members: readonly {
    readonly checkoutId: string;
    readonly canonicalPath: string;
  }[],
): Map<string, string> {
  const sanitizeBase = (rawPath: string): string => {
    const rawBase = path.basename(rawPath).trim();
    const cleaned = rawBase
      .replace(/[^a-zA-Z0-9._-]+/g, "-")
      .replace(/^\.+/, "")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "");
    const candidate = cleaned.slice(0, MAX_BUNDLE_MEMBER_DIR_LEN);
    if (
      !candidate ||
      RESERVED_BUNDLE_MEMBER_NAMES.has(candidate.toLowerCase())
    ) {
      return "repo";
    }
    return candidate;
  };

  const baseCounts = new Map<string, number>();
  const initialBases = members.map((m) => {
    const base = sanitizeBase(m.canonicalPath);
    const lower = base.toLowerCase();
    baseCounts.set(lower, (baseCounts.get(lower) ?? 0) + 1);
    return { checkoutId: m.checkoutId, base, lower };
  });

  const usedLower = new Set<string>();
  const out = new Map<string, string>();
  for (const item of initialBases) {
    let chosen = item.base;
    if ((baseCounts.get(item.lower) ?? 0) > 1 || usedLower.has(item.lower)) {
      const shortId = item.checkoutId
        .replace(/[^a-zA-Z0-9]/g, "")
        .slice(-6)
        .toLowerCase() || "1";
      const maxBaseLen = MAX_BUNDLE_MEMBER_DIR_LEN - shortId.length - 1;
      const truncated = item.base.slice(0, Math.max(1, maxBaseLen)).replace(/-+$/, "");
      chosen = `${truncated}-${shortId}`;
      let suffix = 2;
      while (usedLower.has(chosen.toLowerCase())) {
        const extra = `-${suffix}`;
        chosen = `${truncated.slice(0, Math.max(1, maxBaseLen - extra.length))}-${shortId}${extra}`;
        suffix += 1;
      }
    }
    assertSafeBundleMemberDirName(chosen);
    usedLower.add(chosen.toLowerCase());
    out.set(item.checkoutId, chosen);
  }
  return out;
}

/**
 * Inspects `<bundleDir>` for any loose files or directories sitting outside
 * the known managed worktree member directories, returning explicit failure
 * when the directory is a symlink, wrong type, or unreadable.
 */
export function inspectBundleLooseFilesDetailed(
  bundleDir: string,
  memberDirNames: readonly string[],
):
  | { readonly ok: true; readonly files: string[] }
  | { readonly ok: false; readonly reason: string } {
  if (!fs.existsSync(bundleDir)) {
    return { ok: true, files: [] };
  }
  try {
    const st = fs.lstatSync(bundleDir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return {
        ok: false,
        reason: "Managed worktree bundle directory is a symlink or not a directory",
      };
    }
    const isCaseInsensitiveFs =
      process.platform === "darwin" || process.platform === "win32";
    const expectedExact = new Set(memberDirNames);
    const expectedLower = new Set(memberDirNames.map((n) => n.toLowerCase()));
    const entries = fs.readdirSync(bundleDir);
    const files = entries
      .filter((name) =>
        isCaseInsensitiveFs
          ? !expectedLower.has(name.toLowerCase())
          : !expectedExact.has(name),
      )
      .sort((a, b) => a.localeCompare(b));
    return { ok: true, files };
  } catch (err) {
    return {
      ok: false,
      reason: `Unable to inspect bundle root directory: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function inspectBundleLooseFiles(
  bundleDir: string,
  memberDirNames: readonly string[],
): string[] {
  const res = inspectBundleLooseFilesDetailed(bundleDir, memberDirNames);
  return res.ok ? res.files : [];
}

const BRANCH_STOP_WORDS = new Set([
  "a",
  "an",
  "the",
  "and",
  "or",
  "for",
  "to",
  "of",
  "in",
  "on",
  "at",
  "by",
  "with",
  "from",
  "into",
  "this",
  "that",
  "please",
  "can",
  "you",
  "help",
  "me",
  "we",
  "need",
  "want",
  "make",
  "let",
  "lets",
  "using",
]);

function looksSecretLikeToken(raw: string): boolean {
  if (raw.length >= 20) return true;
  if (/^(sk-|pk_|ghp_|gho_|ghu_|ghs_|github_pat_|oe_|xox[baprs]-|akia|eyj)/i.test(raw)) {
    return true;
  }
  if (/^[0-9a-f]{12,}$/i.test(raw)) return true;
  if (raw.includes("://") || raw.includes("@") || raw.includes("=")) return true;
  const hasUpper = /[A-Z]/.test(raw);
  const hasLower = /[a-z]/.test(raw);
  const hasDigit = /[0-9]/.test(raw);
  if (raw.length >= 10 && hasUpper && hasLower && hasDigit) return true;
  return false;
}

/**
 * Derives a readable, secret-safe Git branch name from prompt/title text with
 * a stable hash suffix of the full threadId, validated through `validateBranchOrRef`.
 * Falls back to `oe/<threadId>` when no prompt or custom title is given so
 * existing callers that create bare threads keep deterministic names.
 */
export function deriveReadableWorktreeBranchName(params: {
  readonly threadId: string;
  readonly promptText?: string | null | undefined;
  readonly title?: string | null | undefined;
}): string {
  const source =
    (typeof params.promptText === "string" && params.promptText.trim()) ||
    (typeof params.title === "string" &&
      params.title.trim() &&
      params.title.trim().toLowerCase() !== "new thread" &&
      params.title.trim()) ||
    "";
  if (!source) {
    const legacyCandidate = `oe/${params.threadId}`;
    try {
      return validateBranchOrRef(legacyCandidate, "branchName");
    } catch {
      const hash = createHash("sha256")
        .update(params.threadId)
        .digest("hex")
        .slice(0, 8);
      return validateBranchOrRef(`oe/thread-${hash}`, "branchName");
    }
  }

  const rawTokens = source
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`]*`/g, " ")
    .replace(/[a-zA-Z][a-zA-Z0-9+.-]*:\/\/\S+/g, " ")
    .split(/\s+/)
    .filter(Boolean);

  const words: string[] = [];
  for (const rawTok of rawTokens) {
    if (looksSecretLikeToken(rawTok)) continue;
    for (const part of rawTok.split(/[/\\,;:()[\]{}"'<>|!?]+/).filter(Boolean)) {
      if (looksSecretLikeToken(part)) continue;
      const cleaned = part.toLowerCase().replace(/[^a-z0-9]+/g, "");
      if (cleaned.length < 2 || cleaned.length > 16) continue;
      if (BRANCH_STOP_WORDS.has(cleaned)) continue;
      words.push(cleaned);
      if (words.length >= 4) break;
    }
    if (words.length >= 4) break;
  }

  const hashSuffix = createHash("sha256")
    .update(params.threadId)
    .digest("hex")
    .slice(0, 6);
  const rawSlug = words.join("-").slice(0, 36).replace(/-+$/g, "");
  const candidate = rawSlug
    ? `oe/${rawSlug}-${hashSuffix}`
    : `oe/work-${hashSuffix}`;
  return validateBranchOrRef(candidate, "branchName");
}

export async function resolveGitCommitSha(
  repoRoot: string,
  ref: string,
  allowedRoots: readonly string[],
): Promise<string | null> {
  const out = await runGitCommand(
    repoRoot,
    ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
    { allowedRoots },
  );
  if (out.code !== 0) return null;
  const sha = out.stdout.trim();
  return sha || null;
}

export async function resolveGitBranchHeadSha(
  repoRoot: string,
  branchName: string,
  allowedRoots: readonly string[],
): Promise<string | null> {
  const out = await runGitCommand(
    repoRoot,
    ["rev-parse", "--verify", "--quiet", `refs/heads/${branchName}`],
    { allowedRoots },
  );
  if (out.code !== 0) return null;
  const sha = out.stdout.trim();
  return sha || null;
}

/**
 * Checks whether `branchName` collides with any existing local branch OR any
 * ref-prefix (`foo` vs `foo/bar`) in a repository.
 */
async function branchCollidesInRepo(
  repoRoot: string,
  branchName: string,
  allowedRoots: readonly string[],
): Promise<boolean> {
  const out = await runGitCommand(
    repoRoot,
    ["for-each-ref", "--format=%(refname:short)", "refs/heads"],
    { allowedRoots },
  );
  if (out.code !== 0) return false;
  const existing = out.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  for (const ref of existing) {
    if (
      ref === branchName ||
      ref.startsWith(`${branchName}/`) ||
      branchName.startsWith(`${ref}/`)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Resolves a branch name free of exact or ref-prefix collisions across ALL
 * repositories in a coordinated worktree bundle.
 */
export async function resolveAvailableBranchNameAcrossRepos(params: {
  readonly repoRoots: readonly string[];
  readonly preferredBranch: string;
  readonly allowedRoots: readonly string[];
}): Promise<string> {
  const base = validateBranchOrRef(params.preferredBranch, "branchName");
  for (let attempt = 0; attempt < 25; attempt += 1) {
    const candidate =
      attempt === 0
        ? base
        : validateBranchOrRef(`${base}-${attempt + 1}`, "branchName");
    let collided = false;
    for (const repoRoot of params.repoRoots) {
      if (await branchCollidesInRepo(repoRoot, candidate, params.allowedRoots)) {
        collided = true;
        break;
      }
    }
    if (!collided) {
      return candidate;
    }
  }
  throw new PolicyError(
    "CONFLICT",
    `Unable to find an unused branch name derived from "${base}" across bundle repositories`,
  );
}
