import fs from "node:fs";
import path from "node:path";
import {
  DESKTOP_CLI_PRESETS,
  type DesktopCliPreset,
  type ScopedGrantedFolder,
} from "./types.ts";

export class PolicyError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "PolicyError";
    this.code = code;
  }
}

const DISALLOWED_SHELL_BASENAMES = new Set([
  // Shells
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "fish",
  "csh",
  "tcsh",
  "cmd",
  "cmd.exe",
  "powershell",
  "powershell.exe",
  "pwsh",
  "pwsh.exe",
  // Command trampolines & wrappers that can spawn arbitrary shells/binaries
  "env",
  "xargs",
  "nice",
  "nohup",
  "timeout",
  "stdbuf",
  "find",
  "script",
  "expect",
  "setsid",
  "time",
  "watch",
  "strace",
  "ltrace",
  "chroot",
  "sudo",
  "doas",
  "su",
  "pkexec",
  "exec",
]);

const SAFE_COMMAND_REGEX = /^[a-zA-Z0-9._/@:\\-]+$/;

function normalizeForComparison(resolvedPath: string): string {
  return process.platform === "win32"
    ? resolvedPath.toLowerCase()
    : resolvedPath;
}

function hasParentTraversalSegment(rawPath: string): boolean {
  return rawPath.split(/[/\\]+/).some((seg) => seg === "..");
}

export function isPathContainedWithin(
  candidateReal: string,
  grantReal: string,
): boolean {
  return isContainedWithin(candidateReal, grantReal);
}

function isContainedWithin(candidateReal: string, grantReal: string): boolean {
  const candidate = normalizeForComparison(candidateReal);
  const grant = normalizeForComparison(grantReal);
  if (candidate === grant) return true;
  const root = path.parse(grant).root;
  if (grant === root) {
    return candidate.startsWith(grant);
  }
  return candidate.startsWith(grant + path.sep);
}

/**
 * Validates that `workingDir` exists, is a directory, contains no `..` traversal
 * or NUL bytes, and after resolving all symlinks via `fs.realpathSync` resides
 * strictly within at least one directory in `grantedFolders`.
 */
export interface AssertGrantedWorkingDirOptions {
  readonly expectedGrantPins?: ReadonlyMap<string, PinnedDirectoryIdentity | Error>;
}

function isAllowedCanonicalRootSymlink(seg: string): boolean {
  if (process.platform === "darwin") {
    if (seg === "/tmp" || seg === "/var" || seg === "/etc") {
      try {
        return fs.realpathSync(seg) === `/private${seg}`;
      } catch {
        return false;
      }
    }
  }
  return false;
}

const MAX_ANCESTOR_TRAVERSAL_DEPTH = 4096;

function assertNoDisallowedSymlinkAncestors(dirPath: string): void {
  const resolved = path.resolve(dirPath);
  const root = path.parse(resolved).root;
  let cur = resolved;
  for (let steps = 0; steps < MAX_ANCESTOR_TRAVERSAL_DEPTH; steps += 1) {
    if (cur === root) {
      return;
    }
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cur);
    } catch {
      throw new PolicyError(
        "WORKING_DIR_NOT_FOUND",
        `Directory does not exist: ${dirPath}`,
      );
    }
    if (st.isSymbolicLink()) {
      if (cur === resolved || !isAllowedCanonicalRootSymlink(cur)) {
        throw new PolicyError(
          "SYMLINK_ESCAPE",
          cur === resolved
            ? `Directory "${dirPath}" must be a non-symlink directory`
            : `Ancestor directory "${cur}" of "${dirPath}" must not be a symlink`,
        );
      }
    } else if (cur === resolved && !st.isDirectory()) {
      throw new PolicyError(
        "SYMLINK_ESCAPE",
        `Directory "${dirPath}" must be a non-symlink directory`,
      );
    } else if (!st.isDirectory()) {
      throw new PolicyError(
        "INVALID_WORKING_DIR",
        `Ancestor path "${cur}" of "${dirPath}" is not a directory`,
      );
    }
    const parent = path.dirname(cur);
    if (parent === cur) {
      return;
    }
    cur = parent;
  }
  throw new PolicyError(
    "SYMLINK_ESCAPE",
    "Path exceeded maximum ancestor traversal depth",
  );
}

function assertNoSymlinkBetweenGrantAndTarget(
  grantRoot: string,
  targetPath: string,
  realGrant: string,
): void {
  assertNoDisallowedSymlinkAncestors(grantRoot);
  assertNoDisallowedSymlinkAncestors(targetPath);
  const grantResolved = path.resolve(grantRoot);

  let cur = path.resolve(targetPath);
  for (let steps = 0; steps < MAX_ANCESTOR_TRAVERSAL_DEPTH; steps += 1) {
    if (cur === grantResolved || cur === realGrant) {
      return;
    }
    const st = fs.lstatSync(cur);
    if (st.isSymbolicLink()) {
      throw new PolicyError(
        "SYMLINK_ESCAPE",
        `Path segment "${cur}" inside granted folder must not be a symlink`,
      );
    }
    let resolvedCur: string | null = null;
    try {
      resolvedCur = fs.realpathSync(cur);
    } catch {
      resolvedCur = null;
    }
    if (resolvedCur === realGrant) {
      const realGrantStat = fs.lstatSync(realGrant);
      if (
        Number(st.dev) === Number(realGrantStat.dev) &&
        Number(st.ino) === Number(realGrantStat.ino)
      ) {
        return;
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) {
      break;
    }
    cur = parent;
  }
  throw new PolicyError(
    "SYMLINK_ESCAPE",
    "Path exceeded maximum ancestor traversal depth",
  );
}

export function assertGrantedWorkingDir(
  workingDir: string,
  grantedFolders: readonly string[],
  options?: AssertGrantedWorkingDirOptions,
): string {
  if (!Array.isArray(grantedFolders) || grantedFolders.length === 0) {
    throw new PolicyError(
      "NO_GRANTED_FOLDERS",
      "No granted folders are configured for local execution",
    );
  }
  if (typeof workingDir !== "string" || workingDir.trim().length === 0) {
    throw new PolicyError(
      "INVALID_WORKING_DIR",
      "workingDir is required for local execution",
    );
  }
  if (workingDir.includes("\0")) {
    throw new PolicyError(
      "INVALID_WORKING_DIR",
      "workingDir contains invalid NUL byte",
    );
  }
  if (!path.isAbsolute(workingDir)) {
    throw new PolicyError(
      "RELATIVE_WORKING_DIR",
      "workingDir must be an absolute path inside a granted folder",
    );
  }
  if (hasParentTraversalSegment(workingDir)) {
    throw new PolicyError(
      "TRAVERSAL_WORKING_DIR",
      "workingDir may not contain parent traversal segments (..)",
    );
  }

  let realTarget: string;
  try {
    realTarget = fs.realpathSync(workingDir);
    if (!fs.statSync(realTarget).isDirectory()) {
      throw new PolicyError(
        "INVALID_WORKING_DIR",
        "workingDir must resolve to an existing directory",
      );
    }
  } catch (err) {
    if (err instanceof PolicyError) throw err;
    throw new PolicyError(
      "WORKING_DIR_NOT_FOUND",
      `workingDir does not exist or cannot be resolved: ${workingDir}`,
    );
  }

  const expectedPins = options?.expectedGrantPins;
  let capturedPolicyError: PolicyError | null = null;

  for (const grant of grantedFolders) {
    if (typeof grant !== "string" || !grant.trim() || grant.includes("\0")) {
      continue;
    }
    if (!path.isAbsolute(grant) || hasParentTraversalSegment(grant)) {
      continue;
    }
    try {
      const realGrant = fs.realpathSync(grant);
      if (!fs.statSync(realGrant).isDirectory()) continue;
      if (isContainedWithin(realTarget, realGrant)) {
        const pin = expectedPins?.get(grant);
        if (pin instanceof Error) {
          throw pin instanceof PolicyError
            ? pin
            : new PolicyError("SYMLINK_ESCAPE", pin.message);
        }
        if (pin) {
          verifyPinnedDirectoryIdentity(grant, pin);
        }
        assertNoSymlinkBetweenGrantAndTarget(grant, workingDir, realGrant);
        return realTarget;
      }
    } catch (err) {
      if (err instanceof PolicyError && capturedPolicyError === null) {
        capturedPolicyError = err;
      }
      // Ignore stale or missing unrelated grants; preserve policy violation if no valid grant matches.
    }
  }

  if (capturedPolicyError) {
    throw capturedPolicyError;
  }

  throw new PolicyError(
    "WORKING_DIR_NOT_GRANTED",
    `workingDir "${workingDir}" is outside all user-granted folders`,
  );
}

/**
 * Validates a not-yet-created path (such as a new git worktree directory)
 * whose parent directory must already exist inside `grantedFolders`.
 */
export function assertGrantedNewChildPath(
  targetPath: string,
  grantedFolders: readonly string[],
): string {
  if (typeof targetPath !== "string" || !targetPath.trim() || targetPath.includes("\0")) {
    throw new PolicyError("INVALID_PATH", "Target path must be a non-empty string");
  }
  if (!path.isAbsolute(targetPath)) {
    throw new PolicyError("INVALID_PATH", "Target path must be absolute");
  }
  if (hasParentTraversalSegment(targetPath)) {
    throw new PolicyError(
      "TRAVERSAL_PATH",
      "Target path may not contain parent traversal segments (..)",
    );
  }
  const base = path.basename(targetPath);
  if (!base || base === "." || base === "..") {
    throw new PolicyError("INVALID_PATH", "Target path must have a valid leaf name");
  }
  const parentReal = assertGrantedWorkingDir(
    path.dirname(targetPath),
    grantedFolders,
  );
  try {
    const stat = fs.lstatSync(targetPath);
    if (stat.isSymbolicLink()) {
      throw new PolicyError(
        "SYMLINK_ESCAPE",
        "Target path must not be a symlink",
      );
    }
  } catch (err) {
    if (err instanceof PolicyError) throw err;
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }
  return path.join(parentReal, base);
}

export function assertAllowedCliPreset(preset: string): DesktopCliPreset {
  if ((DESKTOP_CLI_PRESETS as readonly string[]).includes(preset)) {
    return preset as DesktopCliPreset;
  }
  throw new PolicyError(
    "DISALLOWED_CLI_PRESET",
    `CLI preset "${preset}" is not in the desktop allowlist (${DESKTOP_CLI_PRESETS.join(", ")})`,
  );
}

export interface ScriptExecutionSpecInput {
  readonly command?: string | undefined;
  readonly scriptPath?: string | undefined;
  readonly args?: readonly string[] | undefined;
  readonly workingDir: string;
  readonly shell?: boolean | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface ValidatedScriptExecutionSpec {
  readonly command: string;
  readonly args: readonly string[];
  readonly workingDir: string;
  readonly shell: false;
  readonly timeoutMs: number;
}

/**
 * Validates script execution parameters:
 * - Enforces `shell: false` (explicitly rejecting `shell: true`)
 * - Blocks raw shell wrappers (`sh`, `bash`, `zsh`, `cmd`, `powershell`, etc.)
 * - Validates `workingDir` (and any `scriptPath`) against `grantedFolders` via realpath
 */
export function assertAllowedScriptSpec(
  spec: ScriptExecutionSpecInput,
  grantedFolders: readonly string[],
): ValidatedScriptExecutionSpec {
  if (spec.shell === true) {
    throw new PolicyError(
      "SHELL_FORBIDDEN",
      "Shell execution (shell: true) is forbidden; provide executable and args array",
    );
  }

  const realWorkingDir = assertGrantedWorkingDir(spec.workingDir, grantedFolders);
  const rawArgs = spec.args ?? [];
  if (!Array.isArray(rawArgs)) {
    throw new PolicyError("INVALID_SCRIPT_ARGS", "args must be an array of strings");
  }
  const args: string[] = [];
  for (const arg of rawArgs) {
    if (typeof arg !== "string" || arg.includes("\0")) {
      throw new PolicyError(
        "INVALID_SCRIPT_ARGS",
        "Each script argument must be a string without NUL bytes",
      );
    }
    args.push(arg);
  }

  const timeoutMs =
    typeof spec.timeoutMs === "number" &&
    Number.isFinite(spec.timeoutMs) &&
    spec.timeoutMs >= 1000 &&
    spec.timeoutMs <= 3_600_000
      ? Math.floor(spec.timeoutMs)
      : 60_000;

  if (spec.scriptPath !== undefined) {
    const rawScript = spec.scriptPath.trim();
    if (!rawScript || rawScript.includes("\0") || hasParentTraversalSegment(rawScript)) {
      throw new PolicyError(
        "INVALID_SCRIPT_PATH",
        "scriptPath must be a clean path inside a granted folder",
      );
    }
    const candidatePath = path.isAbsolute(rawScript)
      ? rawScript
      : path.join(realWorkingDir, rawScript);
    let realScriptPath: string;
    try {
      realScriptPath = fs.realpathSync(candidatePath);
      if (!fs.statSync(realScriptPath).isFile()) {
        throw new PolicyError("INVALID_SCRIPT_PATH", "scriptPath is not a file");
      }
    } catch (err) {
      if (err instanceof PolicyError) throw err;
      throw new PolicyError(
        "SCRIPT_NOT_FOUND",
        `scriptPath does not exist: ${rawScript}`,
      );
    }
    assertGrantedWorkingDir(path.dirname(realScriptPath), grantedFolders);

    const scriptBase = path.basename(realScriptPath).toLowerCase();
    if (DISALLOWED_SHELL_BASENAMES.has(scriptBase)) {
      throw new PolicyError(
        "SHELL_WRAPPER_FORBIDDEN",
        `Shell interpreter "${scriptBase}" is not permitted; invoke the target executable directly with shell: false`,
      );
    }

    const ext = path.extname(realScriptPath).toLowerCase();
    if (ext === ".js" || ext === ".mjs" || ext === ".cjs") {
      return {
        command: process.execPath,
        args: [realScriptPath, ...args],
        workingDir: realWorkingDir,
        shell: false,
        timeoutMs,
      };
    }
    return {
      command: realScriptPath,
      args,
      workingDir: realWorkingDir,
      shell: false,
      timeoutMs,
    };
  }

  const cmd = spec.command?.trim() ?? "";
  if (!cmd || cmd.includes("\0") || /[\r\n]/.test(cmd)) {
    throw new PolicyError(
      "INVALID_COMMAND",
      "command must be a non-empty single-line executable name or path",
    );
  }
  if (!SAFE_COMMAND_REGEX.test(cmd)) {
    throw new PolicyError(
      "UNSAFE_COMMAND",
      `command "${cmd}" contains unsupported or shell-like characters`,
    );
  }
  const base = path.basename(cmd).toLowerCase();
  if (DISALLOWED_SHELL_BASENAMES.has(base)) {
    throw new PolicyError(
      "SHELL_WRAPPER_FORBIDDEN",
      `Shell interpreter "${base}" is not permitted; invoke the target executable directly with shell: false`,
    );
  }
  if (path.isAbsolute(cmd) && hasParentTraversalSegment(cmd)) {
    throw new PolicyError(
      "TRAVERSAL_COMMAND",
      "Absolute command path may not contain ..",
    );
  }

  if (
    path.isAbsolute(cmd) ||
    cmd.includes("/") ||
    cmd.includes("\\") ||
    cmd.startsWith(".")
  ) {
    if (hasParentTraversalSegment(cmd)) {
      throw new PolicyError(
        "TRAVERSAL_COMMAND",
        "Command path may not contain ..",
      );
    }
    const candidateCmd = path.isAbsolute(cmd)
      ? cmd
      : path.resolve(realWorkingDir, cmd);
    try {
      const realCmd = fs.realpathSync(candidateCmd);
      const realBase = path.basename(realCmd).toLowerCase();
      if (DISALLOWED_SHELL_BASENAMES.has(realBase)) {
        throw new PolicyError(
          "SHELL_WRAPPER_FORBIDDEN",
          `Command "${cmd}" resolves to disallowed executable "${realBase}"`,
        );
      }
    } catch (err) {
      if (err instanceof PolicyError) throw err;
      // Non-existent path will fail cleanly on spawn; symlink targets that exist are verified above.
    }
  }

  return {
    command: cmd,
    args,
    workingDir: realWorkingDir,
    shell: false,
    timeoutMs,
  };
}

export function normalizeGrantMemberId(memberId?: string | null): string {
  const trimmed = typeof memberId === "string" ? memberId.trim() : "";
  if (!trimmed || trimmed === "paired-member") {
    return "";
  }
  return trimmed;
}

export function scopedGrantMatches(
  grant: ScopedGrantedFolder,
  workspaceConnectionId: string,
  memberId?: string | null,
): boolean {
  const ws =
    typeof workspaceConnectionId === "string"
      ? workspaceConnectionId.trim()
      : "";
  if (!ws || grant.workspaceConnectionId.trim() !== ws) {
    return false;
  }
  const grantMember = normalizeGrantMemberId(grant.memberId);
  const queryMember = normalizeGrantMemberId(memberId);
  return grantMember === queryMember;
}

export interface PinnedDirectoryIdentity {
  readonly realPath: string;
  readonly dev: number;
  readonly ino: number;
}

export function pinDirectoryIdentity(dirPath: string): PinnedDirectoryIdentity {
  if (typeof dirPath !== "string" || !dirPath.trim() || dirPath.includes("\0")) {
    throw new PolicyError("INVALID_WORKING_DIR", "Directory path must be non-empty");
  }
  assertNoDisallowedSymlinkAncestors(dirPath);
  const realPath = fs.realpathSync(dirPath);
  const realStat = fs.lstatSync(realPath);
  if (realStat.isSymbolicLink() || !realStat.isDirectory()) {
    throw new PolicyError(
      "SYMLINK_ESCAPE",
      `Resolved directory "${realPath}" must be a non-symlink directory`,
    );
  }
  return {
    realPath,
    dev: Number(realStat.dev),
    ino: Number(realStat.ino),
  };
}

export function verifyPinnedDirectoryIdentity(
  dirPath: string,
  pinned: PinnedDirectoryIdentity,
): PinnedDirectoryIdentity {
  const current = pinDirectoryIdentity(dirPath);
  if (
    current.realPath !== pinned.realPath ||
    current.dev !== pinned.dev ||
    current.ino !== pinned.ino
  ) {
    throw new PolicyError(
      "ROOT_CHANGED",
      `Directory identity changed for "${dirPath}"`,
    );
  }
  return current;
}

export function resolveScopedGrantedFolderPaths(
  grants: readonly ScopedGrantedFolder[],
  workspaceConnectionId: string,
  memberId?: string | null,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const grant of grants) {
    if (!grant || typeof grant.path !== "string") continue;
    const trimmedPath = grant.path.trim();
    if (!trimmedPath) continue;
    if (scopedGrantMatches(grant, workspaceConnectionId, memberId)) {
      if (!seen.has(trimmedPath)) {
        seen.add(trimmedPath);
        out.push(trimmedPath);
      }
    }
  }
  return out;
}

export function findMatchingGrantRef(
  targetPath: string,
  grantedFolders: readonly string[],
): string | null {
  if (
    !Array.isArray(grantedFolders) ||
    grantedFolders.length === 0 ||
    typeof targetPath !== "string" ||
    !targetPath.trim() ||
    targetPath.includes("\0") ||
    !path.isAbsolute(targetPath) ||
    hasParentTraversalSegment(targetPath)
  ) {
    return null;
  }
  let realTarget: string;
  try {
    realTarget = fs.realpathSync(targetPath);
    if (!fs.statSync(realTarget).isDirectory()) {
      return null;
    }
  } catch {
    return null;
  }

  let bestMatch: string | null = null;
  for (const grant of grantedFolders) {
    if (typeof grant !== "string" || !grant.trim() || grant.includes("\0")) {
      continue;
    }
    if (!path.isAbsolute(grant) || hasParentTraversalSegment(grant)) {
      continue;
    }
    try {
      const realGrant = fs.realpathSync(grant);
      if (!fs.statSync(realGrant).isDirectory()) continue;
      if (isContainedWithin(realTarget, realGrant)) {
        if (bestMatch === null || realGrant.length > bestMatch.length) {
          bestMatch = realGrant;
        }
      }
    } catch {
      // Ignore stale or missing granted folder entries.
    }
  }
  return bestMatch;
}
