import {
  type ChildProcessWithoutNullStreams,
  execFile,
  spawn,
} from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { promisify } from "node:util";
import {
  generateChildLedgerMarker,
  OE_LEDGER_MARKER,
  type ProcessLedger,
} from "../process-ledger.ts";
import type { SessionPool } from "./session-pool.ts";
import type {
  CapabilityProfile,
  DriverAuthStatus,
  DriverCapabilities,
  DriverErrorCode,
  DriverHealth,
  DriverInteractionResolution,
  DriverModelOption,
  DriverReasoningEffortOption,
  DriverSessionEvent,
  DriverTurnInput,
  EnvironmentKind,
  LocalApprovalMode,
  ProviderDiscoveryResult,
  ProviderDriver,
  ProviderSessionHandle,
  ProviderUsageSnapshot,
  ProviderUsageWindow,
  StartDriverSessionParams,
  ThreadAttachment,
} from "./types.ts";

const execFileAsync = promisify(execFile);

const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_DISCOVERY_TIMEOUT_MS = 8_000;
const DEFAULT_FIRST_RESPONSE_TIMEOUT_MS = 45_000;
const DEFAULT_INACTIVITY_TIMEOUT_MS = 120_000;
const DEFAULT_INTERRUPT_GRACE_MS = 5_000;
const DEFAULT_PROBE_TIMEOUT_MS = 4_000;
const PROCESS_KILL_GRACE_MS = 1_500;

const CODEX_EFFORT_LABELS: Readonly<Record<string, string>> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
};

function makeCodexEffortOptions(
  values: readonly string[],
  defaultValue: string | null = "medium",
): readonly DriverReasoningEffortOption[] {
  return values.map((value) => ({
    value,
    label: CODEX_EFFORT_LABELS[value] ?? value,
    ...(defaultValue === value ? { isDefault: true } : {}),
  }));
}

export const CODEX_DEFAULT_REASONING_EFFORTS: readonly DriverReasoningEffortOption[] =
  makeCodexEffortOptions(["low", "medium", "high", "xhigh"], "medium");

export const FALLBACK_CODEX_MODELS: readonly DriverModelOption[] = [
  {
    id: "gpt-5.4",
    provider: "codex",
    label: "GPT-5.4",
    ready: true,
    description: "Flagship Codex frontier coding and reasoning model",
    isDefault: true,
    supportsEffort: true,
    supportedReasoningEfforts: makeCodexEffortOptions(
      ["low", "medium", "high", "xhigh"],
      "medium",
    ),
    defaultReasoningEffort: "medium",
    source: "fallback",
  },
  {
    id: "gpt-5.3-codex",
    provider: "codex",
    label: "GPT-5.3 Codex",
    ready: true,
    description: "Dedicated agentic coding model",
    supportsEffort: true,
    supportedReasoningEfforts: makeCodexEffortOptions(
      ["low", "medium", "high", "xhigh"],
      "medium",
    ),
    defaultReasoningEffort: "medium",
    source: "fallback",
  },
  {
    id: "gpt-5.4-mini",
    provider: "codex",
    label: "GPT-5.4 Mini",
    ready: true,
    description: "Fast lightweight Codex model",
    supportsEffort: true,
    supportedReasoningEfforts: makeCodexEffortOptions(
      ["low", "medium", "high"],
      "medium",
    ),
    defaultReasoningEffort: "medium",
    source: "fallback",
  },
];

export function inspectCodexAuthJson(authJsonPath: string): {
  readonly authenticated: boolean;
  readonly authStatus: DriverAuthStatus;
  readonly authMessage: string | null;
} {
  try {
    if (!fs.existsSync(authJsonPath)) {
      return {
        authenticated: false,
        authStatus: "unauthenticated",
        authMessage:
          "Sign in to Codex with file auth storage (`codex login`) or configure ~/.codex/auth.json.",
      };
    }
    const raw = fs.readFileSync(authJsonPath, "utf8");
    const parsedRaw: unknown = JSON.parse(raw);
    if (!parsedRaw || typeof parsedRaw !== "object" || Array.isArray(parsedRaw)) {
      return {
        authenticated: false,
        authStatus: "unauthenticated",
        authMessage:
          "Sign in to Codex (`codex login`) or fix ~/.codex/auth.json.",
      };
    }
    const parsed = parsedRaw as Record<string, unknown>;
    const apiKey = parsed["OPENAI_API_KEY"];
    const tokens =
      parsed["tokens"] &&
      typeof parsed["tokens"] === "object" &&
      !Array.isArray(parsed["tokens"])
        ? (parsed["tokens"] as Record<string, unknown>)
        : null;
    const hasToken =
      (typeof apiKey === "string" && apiKey.trim().length > 0) ||
      (tokens !== null &&
        ((typeof tokens["access_token"] === "string" &&
          tokens["access_token"].trim().length > 0) ||
          (typeof tokens["refresh_token"] === "string" &&
            tokens["refresh_token"].trim().length > 0)));
    if (hasToken) {
      return {
        authenticated: true,
        authStatus: "authenticated",
        authMessage: null,
      };
    }
    return {
      authenticated: false,
      authStatus: "unauthenticated",
      authMessage:
        "Sign in to Codex (`codex login`) or add credentials to ~/.codex/auth.json.",
    };
  } catch {
    return {
      authenticated: false,
      authStatus: "unauthenticated",
      authMessage:
        "Sign in to Codex (`codex login`) or fix ~/.codex/auth.json.",
    };
  }
}

export const MIN_CODEX_VERSION = "0.177.0";
export const MAX_CODEX_VERSION_EXCLUSIVE = "0.178.0";

export interface SemverTuple {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
}

export function parseSemver(raw: string | null | undefined): SemverTuple | null {
  if (typeof raw !== "string") return null;
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(raw);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    return null;
  }
  return { major, minor, patch };
}

export function isSemverAtLeast(
  version: SemverTuple,
  minimum: SemverTuple,
): boolean {
  if (version.major !== minimum.major) return version.major > minimum.major;
  if (version.minor !== minimum.minor) return version.minor > minimum.minor;
  return version.patch >= minimum.patch;
}

const MIN_CODEX_SEMVER = parseSemver(MIN_CODEX_VERSION)!;
const MAX_CODEX_SEMVER_EXCLUSIVE = parseSemver(MAX_CODEX_VERSION_EXCLUSIVE)!;

export function isCodexVersionSupported(
  version: SemverTuple,
  allowUnverifiedVersion = false,
): boolean {
  if (!isSemverAtLeast(version, MIN_CODEX_SEMVER)) {
    return false;
  }
  if (!allowUnverifiedVersion && isSemverAtLeast(version, MAX_CODEX_SEMVER_EXCLUSIVE)) {
    return false;
  }
  return true;
}

const FORBIDDEN_BUSINESS_NATIVE_TOOLS = new Set([
  "shell",
  "shell_tool",
  "unified_exec",
  "read_file",
  "view_image",
  "bash",
  "terminal",
  "fs_read",
]);

function isPathInsideAny(candidatePath: string, roots: readonly string[]): boolean {
  for (const root of roots) {
    try {
      const realRoot = fs.existsSync(root) ? fs.realpathSync(root) : path.resolve(root);
      const realTarget = fs.existsSync(candidatePath)
        ? fs.realpathSync(candidatePath)
        : path.resolve(candidatePath);
      const prefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
      if (realTarget === realRoot || realTarget.startsWith(prefix)) {
        return true;
      }
    } catch {
      // Ignore unresolvable root.
    }
  }
  return false;
}

export function assertSafeCodexThreadResponse(
  resp: Record<string, unknown>,
  capabilityProfile: CapabilityProfile,
  codexHome: string,
  cwd: string,
): void {
  const respApprovalPolicy = resp["approvalPolicy"];
  if (
    typeof respApprovalPolicy === "string" &&
    respApprovalPolicy !== "on-request" &&
    !(capabilityProfile === "code-execution" && respApprovalPolicy === "untrusted")
  ) {
    throw makeDriverError(
      "PROTOCOL_ERROR",
      `Codex approvalPolicy '${respApprovalPolicy}' violates '${capabilityProfile}' isolation`,
    );
  }
  if (capabilityProfile === "business" || capabilityProfile === "folder-read") {
    const sandbox = resp["sandbox"];
    if (sandbox && typeof sandbox === "object" && !Array.isArray(sandbox)) {
      const sb = sandbox as Record<string, unknown>;
      if (typeof sb["type"] === "string" && sb["type"] !== "readOnly") {
        throw makeDriverError(
          "PROTOCOL_ERROR",
          `Codex sandbox '${sb["type"]}' violates '${capabilityProfile}' readOnly isolation`,
        );
      }
      if (sb["networkAccess"] === true) {
        throw makeDriverError(
          "PROTOCOL_ERROR",
          `Codex sandbox networkAccess=true violates '${capabilityProfile}' isolation`,
        );
      }
    }
  }

  if (capabilityProfile === "business") {
    const instructionSources = resp["instructionSources"];
    if (Array.isArray(instructionSources)) {
      for (const src of instructionSources) {
        if (typeof src === "string" && src.trim() && !isPathInsideAny(src, [codexHome, cwd])) {
          throw makeDriverError(
            "PROTOCOL_ERROR",
            `Unexpected ambient instruction source loaded in business mode: ${src}`,
          );
        }
      }
    }

    for (const key of ["tools", "availableTools", "nativeTools", "enabledFeatures"]) {
      const val = resp[key];
      if (!Array.isArray(val)) continue;
      for (const item of val) {
        const name =
          typeof item === "string"
            ? item
            : item && typeof item === "object" && typeof (item as Record<string, unknown>)["name"] === "string"
              ? String((item as Record<string, unknown>)["name"])
              : "";
        if (name && FORBIDDEN_BUSINESS_NATIVE_TOOLS.has(name.toLowerCase())) {
          throw makeDriverError(
            "PROTOCOL_ERROR",
            `Forbidden native tool '${name}' declared in business mode`,
          );
        }
      }
    }
  }
}

export interface CodexDriverOptions {
  readonly processLedger?: ProcessLedger;
  readonly sessionPool?: SessionPool;
  readonly workspaceConnectionId?: string;
  readonly sourceCodexHome?: string;
  readonly sourceHome?: string;
  readonly interruptGraceMs?: number;
  readonly requestTimeoutMs?: number;
  readonly firstResponseTimeoutMs?: number;
  readonly inactivityTimeoutMs?: number;
  readonly probeTimeoutMs?: number;
  readonly supportedProfiles?: readonly CapabilityProfile[];
  readonly allowUnverifiedVersion?: boolean;
  readonly onDiagnostic?: (message: string) => void;
}

export interface CodexRateLimitState {
  readonly limitId: string | null;
  readonly usedPercent: number | null;
  readonly resetsAt: string | null;
  readonly rateLimitReachedType: string | null;
}

export type StartCodexSessionParams = StartDriverSessionParams & {
  readonly fallbackHistorySummary?: string | null;
};

type CodexDriverErrorCode = DriverErrorCode | "RESUME_FAILED";

function resolveTargetViaNearestAncestor(
  targetPath: string,
  rootDir: string,
): {
  readonly resolvedRoot: string;
  readonly candidate: string;
  readonly ancestorReal: string;
  readonly resolvedTarget: string;
  readonly relBelowRoot: string;
} | null {
  const resolvedRoot = fs.realpathSync(rootDir);
  const candidate = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(resolvedRoot, targetPath);

  const tailSegments: string[] = [];
  let cursor = candidate;
  while (true) {
    let exists = false;
    try {
      fs.lstatSync(cursor);
      exists = true;
    } catch {
      exists = false;
    }
    if (exists) break;
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return null;
    }
    tailSegments.unshift(path.basename(cursor));
    cursor = parent;
  }

  const ancestorReal = fs.realpathSync(cursor);
  const relBelowRoot = path.relative(resolvedRoot, ancestorReal);
  const resolvedTarget =
    tailSegments.length > 0
      ? path.resolve(ancestorReal, ...tailSegments)
      : ancestorReal;
  return {
    resolvedRoot,
    candidate,
    ancestorReal,
    resolvedTarget,
    relBelowRoot,
  };
}

function hasDotGitSegment(relPath: string): boolean {
  if (!relPath || relPath.startsWith("..") || path.isAbsolute(relPath)) {
    return false;
  }
  return relPath
    .split(/[/\\]+/)
    .some((seg) => seg.trim().toLowerCase() === ".git");
}

export function isPathContainedWithin(targetPath: string, rootDir: string): boolean {
  if (
    typeof targetPath !== "string" ||
    !targetPath.trim() ||
    targetPath.includes("\0") ||
    targetPath.split(/[/\\]+/).some((seg) => seg === "..")
  ) {
    return false;
  }
  try {
    const resolved = resolveTargetViaNearestAncestor(targetPath, rootDir);
    if (!resolved) {
      return false;
    }
    const { resolvedRoot, ancestorReal, resolvedTarget, relBelowRoot } =
      resolved;
    const rootWithSep = resolvedRoot.endsWith(path.sep)
      ? resolvedRoot
      : `${resolvedRoot}${path.sep}`;
    if (
      ancestorReal !== resolvedRoot &&
      !ancestorReal.startsWith(rootWithSep)
    ) {
      return false;
    }

    if (relBelowRoot.startsWith("..") || path.isAbsolute(relBelowRoot)) {
      return false;
    }
    if (relBelowRoot) {
      let segCursor = resolvedRoot;
      for (const seg of relBelowRoot.split(path.sep)) {
        if (!seg || seg === "." || seg === "..") {
          return false;
        }
        segCursor = path.join(segCursor, seg);
        if (fs.lstatSync(segCursor).isSymbolicLink()) {
          return false;
        }
      }
    }

    return (
      resolvedTarget === resolvedRoot ||
      resolvedTarget.startsWith(rootWithSep)
    );
  } catch {
    return false;
  }
}

export function isPathInsideDotGit(targetPath: string, rootDir: string): boolean {
  if (typeof targetPath !== "string" || !targetPath.trim()) {
    return false;
  }
  if (
    targetPath
      .split(/[/\\]+/)
      .some((seg) => seg.trim().toLowerCase() === ".git")
  ) {
    return true;
  }
  try {
    const resolved = resolveTargetViaNearestAncestor(targetPath, rootDir);
    if (!resolved) {
      return false;
    }
    const relLexical = path.relative(resolved.resolvedRoot, resolved.candidate);
    if (hasDotGitSegment(relLexical)) {
      return true;
    }
    const relResolved = path.relative(
      resolved.resolvedRoot,
      resolved.resolvedTarget,
    );
    return hasDotGitSegment(relResolved);
  } catch {
    return false;
  }
}

/**
 * Resolve a target path EXACTLY ONCE against the session's execution `cwd`
 * (ADR 0101 §4), preventing relative-path symlink escapes when testing against
 * multiple authorized roots.
 */
export function resolveTargetAgainstExecutionCwd(
  targetPath: string,
  executionCwd: string,
): string | null {
  if (
    typeof targetPath !== "string" ||
    !targetPath.trim() ||
    targetPath.includes("\0") ||
    targetPath.split(/[/\\]+/).some((seg) => seg === "..")
  ) {
    return null;
  }
  if (path.isAbsolute(targetPath)) {
    return path.resolve(targetPath);
  }
  try {
    const realCwd = fs.realpathSync(executionCwd);
    return path.resolve(realCwd, targetPath);
  } catch {
    return null;
  }
}

export function isTargetContainedInAllowedRoots(
  targetPath: string,
  executionCwd: string,
  allowedRoots?: readonly string[],
): boolean {
  const absoluteTarget = resolveTargetAgainstExecutionCwd(
    targetPath,
    executionCwd,
  );
  if (!absoluteTarget) {
    return false;
  }
  const roots =
    allowedRoots && allowedRoots.length > 0 ? allowedRoots : [executionCwd];
  return roots.some((root) => isPathContainedWithin(absoluteTarget, root));
}

export function isTargetInsideAnyDotGit(
  targetPath: string,
  executionCwd: string,
  allowedRoots?: readonly string[],
): boolean {
  if (typeof targetPath !== "string" || !targetPath.trim()) {
    return false;
  }
  if (
    targetPath
      .split(/[/\\]+/)
      .some((seg) => seg.trim().toLowerCase() === ".git")
  ) {
    return true;
  }
  const absoluteTarget = resolveTargetAgainstExecutionCwd(
    targetPath,
    executionCwd,
  );
  if (!absoluteTarget) {
    return isPathInsideDotGit(targetPath, executionCwd);
  }
  const roots =
    allowedRoots && allowedRoots.length > 0 ? allowedRoots : [executionCwd];
  return roots.some((root) => isPathInsideDotGit(absoluteTarget, root));
}

function extractPathsFromUnifiedDiff(diffText: string): string[] {
  const out: string[] = [];
  const lines = diffText.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const gitDiffMatch = /^diff --git a\/(.+?)\s+b\/(.+)$/.exec(line);
    if (gitDiffMatch) {
      if (gitDiffMatch[1]) out.push(gitDiffMatch[1]);
      if (gitDiffMatch[2]) out.push(gitDiffMatch[2]);
      continue;
    }
    const plusMinusMatch = /^(?:\+\+\+|---)\s+(.+)$/.exec(line);
    if (plusMinusMatch && plusMinusMatch[1]) {
      let candidate = plusMinusMatch[1].trim().replace(/^"(.*)"$/, "$1");
      if (candidate === "/dev/null") continue;
      if (candidate.startsWith("a/") || candidate.startsWith("b/")) {
        candidate = candidate.slice(2);
      }
      if (candidate) out.push(candidate);
      continue;
    }
    const renameCopyMatch = /^(?:rename|copy)\s+(?:from|to)\s+(.+)$/.exec(line);
    if (renameCopyMatch && renameCopyMatch[1]) {
      const candidate = renameCopyMatch[1].trim().replace(/^"(.*)"$/, "$1");
      if (candidate) out.push(candidate);
      continue;
    }
    const applyPatchMatch =
      /^\*\*\*\s+(?:Update File|Add File|Delete File|Move to):\s*(.+)$/.exec(
        line,
      );
    if (applyPatchMatch && applyPatchMatch[1]) {
      const candidate = applyPatchMatch[1].trim();
      if (candidate) out.push(candidate);
    }
  }
  return out;
}

function collectPathsFromChangeValue(val: unknown, out: Set<string>): void {
  if (!val) return;
  if (typeof val === "string") {
    if (val.trim()) out.add(val.trim());
    return;
  }
  if (Array.isArray(val)) {
    for (const item of val) {
      collectPathsFromChangeValue(item, out);
    }
    return;
  }
  if (typeof val === "object") {
    const rec = val as Record<string, unknown>;
    for (const key of [
      "path",
      "filePath",
      "target_file",
      "targetPath",
      "move_path",
      "movePath",
      "new_path",
      "newPath",
      "old_path",
      "oldPath",
    ]) {
      if (typeof rec[key] === "string" && rec[key].trim()) {
        out.add(rec[key].trim());
      }
    }
    for (const diffKey of ["diff", "unified_diff", "unifiedDiff", "patch"]) {
      if (typeof rec[diffKey] === "string" && rec[diffKey].trim()) {
        for (const p of extractPathsFromUnifiedDiff(rec[diffKey])) {
          out.add(p);
        }
      }
    }
  }
}

function extractCodexFileApprovalPaths(
  reqParams: Record<string, unknown>,
  itemPaths?: readonly string[],
): string[] {
  const out = new Set<string>(itemPaths ?? []);
  for (const key of [
    "grantRoot",
    "filePath",
    "path",
    "target_file",
    "targetPath",
    "move_path",
    "movePath",
    "new_path",
    "old_path",
  ]) {
    const val = reqParams[key];
    if (typeof val === "string" && val.trim()) {
      out.add(val.trim());
    }
  }
  for (const listKey of ["paths", "files"]) {
    if (Array.isArray(reqParams[listKey])) {
      collectPathsFromChangeValue(reqParams[listKey], out);
    }
  }
  for (const mapOrListKey of ["changes", "fileChanges"]) {
    const raw = reqParams[mapOrListKey];
    if (Array.isArray(raw)) {
      collectPathsFromChangeValue(raw, out);
    } else if (raw && typeof raw === "object") {
      for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        if (k.trim()) out.add(k.trim());
        collectPathsFromChangeValue(v, out);
      }
    }
  }
  for (const diffKey of ["patch", "diff", "unified_diff", "unifiedDiff"]) {
    const raw = reqParams[diffKey];
    if (typeof raw === "string" && raw.trim()) {
      for (const p of extractPathsFromUnifiedDiff(raw)) {
        out.add(p);
      }
    }
  }
  return Array.from(out);
}

function isCodexFileWriteAllowedInFolderWrite(
  reqParams: Record<string, unknown>,
  cwd: string,
  itemPaths?: readonly string[],
  profile: CapabilityProfile = "folder-write",
  allowedRoots?: readonly string[],
): {
  readonly allowed: boolean;
  readonly missingPaths?: boolean;
  readonly reason?: string;
} {
  const targets = extractCodexFileApprovalPaths(reqParams, itemPaths);
  if (targets.length === 0) {
    return {
      allowed: false,
      missingPaths: true,
      reason: `File modification approval missing recognizable target paths in ${profile} profile`,
    };
  }
  const effectiveRoots =
    allowedRoots && allowedRoots.length > 0 ? allowedRoots : [cwd];
  for (const target of targets) {
    if (isTargetInsideAnyDotGit(target, cwd, effectiveRoots)) {
      return {
        allowed: false,
        reason: `Writes inside .git/ are not permitted in ${profile} profile`,
      };
    }
    if (!isTargetContainedInAllowedRoots(target, cwd, effectiveRoots)) {
      return {
        allowed: false,
        reason: `Writes outside granted folder are not permitted in ${profile} profile`,
      };
    }
  }
  return { allowed: true };
}

const MAX_HOST_ATTACHMENT_BYTES = 5 * 1024 * 1024;
const MAX_HOST_INLINE_TEXT_BYTES = 64 * 1024;
const MAX_HOST_ATTACHMENTS_PER_TURN = 8;

const TEXT_ATTACHMENT_MIMES = new Set([
  "text/plain",
  "text/markdown",
  "text/csv",
  "application/json",
]);

const IMAGE_ATTACHMENT_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

const EXT_TO_ATTACHMENT_MIME: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".csv": "text/csv",
  ".json": "application/json",
};

export interface HostReadBinaryAttachment {
  readonly kind: "image" | "document";
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
  readonly path: string;
  readonly base64: string;
  readonly byteLen: number;
}

export interface HostReadAttachmentBundle {
  readonly inlinedTextBlocks: readonly string[];
  readonly binaryAttachments: readonly HostReadBinaryAttachment[];
}

function escapeXmlAttr(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

export function resolveThreadAttachmentsRoot(params: {
  readonly appDataDir?: string | undefined;
  readonly threadId: string;
  readonly cwd: string;
  readonly environmentKind: EnvironmentKind;
}): string | null {
  if (params.appDataDir && params.appDataDir.trim()) {
    const safeThreadId = assertContainedSessionId(params.threadId, "threadId");
    return path.join(
      path.resolve(params.appDataDir),
      "scratch",
      safeThreadId,
      ".attachments",
    );
  }
  if (params.environmentKind === "workspace-only") {
    return path.join(path.resolve(params.cwd), ".attachments");
  }
  return null;
}

function assertNoSymlinkSegmentsWithin(rootDir: string, targetFile: string): void {
  const rootStat = fs.lstatSync(rootDir);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw makeDriverError(
      "PROTOCOL_ERROR",
      "Attachment root directory must be a non-symlink directory",
    );
  }
  const realRoot = fs.realpathSync(rootDir);
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetFile);
  let rel = path.relative(realRoot, resolvedTarget);
  let walkBase = realRoot;
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    // Handle OS parent-dir symlinks (e.g. macOS /var -> /private/var)
    const relFromResolved = path.relative(resolvedRoot, resolvedTarget);
    if (
      !relFromResolved ||
      relFromResolved.startsWith("..") ||
      path.isAbsolute(relFromResolved)
    ) {
      throw makeDriverError(
        "PROTOCOL_ERROR",
        "Attachment path escaped thread .attachments directory",
      );
    }
    rel = relFromResolved;
    walkBase = resolvedRoot;
  }
  let cursor = walkBase;
  for (const segment of rel.split(path.sep)) {
    if (!segment || segment === "." || segment === "..") {
      throw makeDriverError("PROTOCOL_ERROR", "Invalid attachment path segment");
    }
    cursor = path.join(cursor, segment);
    const stat = fs.lstatSync(cursor);
    if (stat.isSymbolicLink()) {
      throw makeDriverError(
        "PROTOCOL_ERROR",
        `Symlink segment rejected in attachment path: ${segment}`,
      );
    }
  }
  const realFile = fs.realpathSync(targetFile);
  const rootPrefix = realRoot.endsWith(path.sep)
    ? realRoot
    : `${realRoot}${path.sep}`;
  if (!realFile.startsWith(rootPrefix)) {
    throw makeDriverError(
      "PROTOCOL_ERROR",
      "Attachment realpath escaped thread .attachments directory",
    );
  }
}

export function prepareHostReadAttachments(
  attachments: readonly ThreadAttachment[] | undefined,
  attachmentsRoot: string | null,
): HostReadAttachmentBundle {
  if (!attachments || attachments.length === 0) {
    return { inlinedTextBlocks: [], binaryAttachments: [] };
  }
  if (attachments.length > MAX_HOST_ATTACHMENTS_PER_TURN) {
    throw makeDriverError(
      "PROTOCOL_ERROR",
      `Too many attachments (${attachments.length} > ${MAX_HOST_ATTACHMENTS_PER_TURN})`,
    );
  }
  if (!attachmentsRoot || !fs.existsSync(attachmentsRoot)) {
    throw makeDriverError(
      "PROTOCOL_ERROR",
      "Thread .attachments directory is missing or unavailable",
    );
  }

  const inlinedTextBlocks: string[] = [];
  const binaryAttachments: HostReadBinaryAttachment[] = [];

  for (const att of attachments) {
    const rawPath = att.path;
    if (
      typeof rawPath !== "string" ||
      !rawPath.trim() ||
      rawPath.includes("\0")
    ) {
      throw makeDriverError(
        "PROTOCOL_ERROR",
        `Attachment '${att.name}' is missing a valid path`,
      );
    }

    assertNoSymlinkSegmentsWithin(attachmentsRoot, rawPath);
    const realFile = fs.realpathSync(rawPath);
    const stat = fs.lstatSync(realFile);
    if (!stat.isFile()) {
      throw makeDriverError(
        "PROTOCOL_ERROR",
        `Attachment '${att.name}' is not a regular file`,
      );
    }
    if (stat.size > MAX_HOST_ATTACHMENT_BYTES) {
      throw makeDriverError(
        "PROTOCOL_ERROR",
        `Attachment '${att.name}' exceeds ${MAX_HOST_ATTACHMENT_BYTES} bytes`,
      );
    }

    const ext = path.extname(att.name || realFile).toLowerCase();
    const mimeType = (
      att.mimeType?.trim().toLowerCase() ||
      EXT_TO_ATTACHMENT_MIME[ext] ||
      ""
    ).split(";")[0]!.trim();

    const buf = fs.readFileSync(realFile);
    if (TEXT_ATTACHMENT_MIMES.has(mimeType)) {
      const truncated = buf.length > MAX_HOST_INLINE_TEXT_BYTES;
      const rawBody = (
        truncated ? buf.subarray(0, MAX_HOST_INLINE_TEXT_BYTES) : buf
      ).toString("utf8");
      const safeBody = rawBody.replace(/<\/attached_file/gi, "<\\/attached_file");
      const suffix = truncated ? "\n...[truncated to 64 KiB]" : "";
      inlinedTextBlocks.push(
        `<attached_file name="${escapeXmlAttr(att.name)}" mimeType="${escapeXmlAttr(mimeType)}">\n${safeBody}${suffix}\n</attached_file>`,
      );
    } else if (IMAGE_ATTACHMENT_MIMES.has(mimeType)) {
      binaryAttachments.push({
        kind: "image",
        id: att.id,
        name: att.name,
        mimeType,
        path: realFile,
        base64: buf.toString("base64"),
        byteLen: buf.length,
      });
    } else if (mimeType === "application/pdf") {
      binaryAttachments.push({
        kind: "document",
        id: att.id,
        name: att.name,
        mimeType,
        path: realFile,
        base64: buf.toString("base64"),
        byteLen: buf.length,
      });
    } else {
      throw makeDriverError(
        "PROTOCOL_ERROR",
        `Unsupported attachment MIME type '${mimeType || "unknown"}' for '${att.name}'`,
      );
    }
  }

  return { inlinedTextBlocks, binaryAttachments };
}

export function appendHostInlinedAttachmentsToPrompt(
  prompt: string,
  bundle: HostReadAttachmentBundle,
  options: { readonly includeBinaryMetadataForDocuments?: boolean } = {},
): string {
  const extraBlocks = [...bundle.inlinedTextBlocks];
  if (options.includeBinaryMetadataForDocuments) {
    for (const bin of bundle.binaryAttachments) {
      if (bin.kind === "document") {
        extraBlocks.push(
          `<attached_file name="${escapeXmlAttr(bin.name)}" mimeType="${escapeXmlAttr(bin.mimeType)}" bytes="${bin.byteLen}">PDF document attached (${bin.byteLen} bytes, verified on host).</attached_file>`,
        );
      }
    }
  }
  if (extraBlocks.length === 0) return prompt;
  const joined = extraBlocks.join("\n\n");
  return prompt.trim() ? `${prompt}\n\n${joined}` : joined;
}

function makeDriverError(
  code: CodexDriverErrorCode,
  message: string,
): Error & { code: CodexDriverErrorCode } {
  const err = new Error(message) as Error & { code: CodexDriverErrorCode };
  err.code = code;
  return err;
}

function assertContainedSessionId(rawId: string, label: string): string {
  const trimmed = rawId.trim();
  if (
    !trimmed ||
    trimmed.includes("\0") ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("..")
  ) {
    throw makeDriverError(
      "PROTOCOL_ERROR",
      `Invalid ${label} for isolated home confinement`,
    );
  }
  const safe = trimmed.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120);
  if (!safe || safe === "." || safe === "..") {
    throw makeDriverError(
      "PROTOCOL_ERROR",
      `Invalid ${label} for isolated home confinement`,
    );
  }
  return safe;
}

function resolveContainedSubdir(rootDir: string, segment: string): string {
  const resolvedRoot = path.resolve(rootDir);
  const candidate = path.resolve(resolvedRoot, segment);
  const rootPrefix = resolvedRoot.endsWith(path.sep)
    ? resolvedRoot
    : `${resolvedRoot}${path.sep}`;
  if (!candidate.startsWith(rootPrefix)) {
    throw makeDriverError(
      "PROTOCOL_ERROR",
      "Isolated home path escaped containment root",
    );
  }
  return candidate;
}

function isExecutableFile(candidate: string): boolean {
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) return false;
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function exeName(base: string): string {
  return process.platform === "win32" ? `${base}.exe` : base;
}

export function resolveCodexBinary(
  resolvedPath: string,
  overridePath?: string,
): { readonly binaryPath: string } | { readonly error: string } {
  if (overridePath !== undefined && overridePath.trim() !== "") {
    const trimmed = overridePath.trim();
    if (trimmed.includes("\0")) {
      return { error: "Invalid codex binary override path: NUL byte" };
    }
    if (!path.isAbsolute(trimmed)) {
      return { error: `Codex binary override must be an absolute path: ${trimmed}` };
    }
    if (trimmed.split(/[/\\]+/).some((seg) => seg === "..")) {
      return { error: `Codex binary override must not contain '..': ${trimmed}` };
    }
    try {
      const canonical = fs.realpathSync(trimmed);
      if (!isExecutableFile(canonical)) {
        return { error: `Codex binary override is not executable: ${canonical}` };
      }
      return { binaryPath: canonical };
    } catch (err) {
      return {
        error: `Codex binary override not found at '${trimmed}': ${
          err instanceof Error ? err.message : String(err)
        }`,
      };
    }
  }

  const binaryName = exeName("codex");
  for (const dir of resolvedPath.split(path.delimiter)) {
    const trimmedDir = dir.trim();
    if (!trimmedDir) continue;
    const candidate = path.join(trimmedDir, binaryName);
    if (isExecutableFile(candidate)) {
      return { binaryPath: candidate };
    }
  }

  return {
    error: `Codex binary '${binaryName}' was not found on PATH`,
  };
}

function buildCodexSandboxSettings(
  profile: CapabilityProfile,
  localApprovalMode?: LocalApprovalMode,
): {
  readonly sandbox: "read-only" | "workspace-write";
  readonly approvalPolicy: "on-request" | "untrusted";
  readonly sandboxPolicy:
    | { readonly type: "readOnly"; readonly networkAccess: false }
    | {
        readonly type: "workspaceWrite";
        readonly writableRoots: string[];
        readonly networkAccess: false;
        readonly excludeTmpdirEnvVar: boolean;
        readonly excludeSlashTmp: boolean;
      };
  readonly cwdForPolicy: (
    cwd: string,
    writableRoots?: readonly string[],
  ) => {
    readonly type: "readOnly" | "workspaceWrite";
    readonly writableRoots?: string[];
    readonly networkAccess: false;
    readonly excludeTmpdirEnvVar?: boolean;
    readonly excludeSlashTmp?: boolean;
  };
} {
  const normalizeRoots = (
    cwd: string,
    writableRoots?: readonly string[],
  ): string[] => {
    if (writableRoots && writableRoots.length > 0) {
      return Array.from(
        new Set(writableRoots.filter((r) => typeof r === "string" && r.trim().length > 0)),
      );
    }
    return [cwd];
  };
  switch (profile) {
    case "business":
    case "folder-read":
      return {
        sandbox: "read-only",
        approvalPolicy: "on-request",
        sandboxPolicy: { type: "readOnly", networkAccess: false },
        cwdForPolicy: () => ({ type: "readOnly", networkAccess: false }),
      };
    case "folder-write":
      return {
        sandbox: "workspace-write",
        approvalPolicy: "on-request",
        sandboxPolicy: {
          type: "workspaceWrite",
          writableRoots: [],
          networkAccess: false,
          excludeTmpdirEnvVar: true,
          excludeSlashTmp: true,
        },
        cwdForPolicy: (cwd: string, writableRoots?: readonly string[]) => ({
          type: "workspaceWrite",
          writableRoots: normalizeRoots(cwd, writableRoots),
          networkAccess: false,
          excludeTmpdirEnvVar: true,
          excludeSlashTmp: true,
        }),
      };
    case "code-execution":
      return {
        sandbox: "workspace-write",
        approvalPolicy:
          (localApprovalMode ?? "standard") === "standard"
            ? "untrusted"
            : "on-request",
        sandboxPolicy: {
          type: "workspaceWrite",
          writableRoots: [],
          networkAccess: false,
          excludeTmpdirEnvVar: false,
          excludeSlashTmp: false,
        },
        cwdForPolicy: (cwd: string, writableRoots?: readonly string[]) => ({
          type: "workspaceWrite",
          writableRoots: normalizeRoots(cwd, writableRoots),
          networkAccess: false,
          excludeTmpdirEnvVar: false,
          excludeSlashTmp: false,
        }),
      };
  }
}

export function buildIsolatedCodexConfigToml(params: {
  readonly capabilityProfile: CapabilityProfile;
  readonly gatewayUrl?: string | null;
  readonly hasGatewayToken: boolean;
  readonly bearerTokenEnvVar?: string;
}): string {
  const bearerTokenEnvVar = params.bearerTokenEnvVar ?? "OE_GATEWAY_TOKEN";
  const lines: string[] = [
    // Keep both CLI auth and MCP OAuth strictly file-backed inside CODEX_HOME so
    // isolated HOME environments never invoke macOS Keychain (ADR 0099).
    'cli_auth_credentials_store = "file"',
    'mcp_oauth_credentials_store = "file"',
    "",
  ];

  if (
    params.capabilityProfile === "business" ||
    params.capabilityProfile === "folder-read"
  ) {
    lines.push('web_search = "disabled"', "");
  }

  lines.push("[features]");
  if (params.capabilityProfile === "business") {
    lines.push(
      "shell_tool = false",
      "unified_exec = false",
      "view_image = false",
      "apps = false",
      "plugins = false",
      "hooks = false",
      "browser_use = false",
      "computer_use = false",
      "image_generation = false",
      "multi_agent = false",
      "multi_agent_v2 = false",
    );
  } else if (
    params.capabilityProfile === "folder-read" ||
    params.capabilityProfile === "folder-write"
  ) {
    lines.push(
      "shell_tool = false",
      "unified_exec = false",
      "apps = false",
      "plugins = false",
      "hooks = false",
      "multi_agent = false",
      "multi_agent_v2 = false",
    );
  } else {
    lines.push("apps = false", "plugins = false", "hooks = false");
  }

  if (
    params.capabilityProfile === "business" ||
    params.capabilityProfile === "folder-read"
  ) {
    lines.push("", "[agents]", "enabled = false");
  }

  if (params.gatewayUrl && params.hasGatewayToken) {
    lines.push(
      "",
      "[mcp_servers.owneverything]",
      `url = ${JSON.stringify(params.gatewayUrl)}`,
      `bearer_token_env_var = ${JSON.stringify(bearerTokenEnvVar)}`,
    );
  }

  lines.push("");
  return lines.join("\n");
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function mapCodexErrorCode(info: unknown, message?: string): DriverErrorCode {
  if (typeof info === "string") {
    switch (info) {
      case "rateLimitExceeded":
      case "usageLimitExceeded":
      case "sessionBudgetExceeded":
      case "apiKeySpendLimitExceeded":
      case "projectSpendLimitExceeded":
      case "organizationSpendLimitExceeded":
        return "RATE_LIMITED";
      case "serverOverloaded":
      case "flexUnavailable":
      case "policyCapacityUnavailable":
        return "OVERLOADED";
      case "unauthorized":
        return "UNAUTHENTICATED";
      default:
        return "PROTOCOL_ERROR";
    }
  }
  const lower = (message ?? "").toLowerCase();
  if (lower.includes("rate limit") || lower.includes("429")) {
    return "RATE_LIMITED";
  }
  if (lower.includes("unauthorized") || lower.includes("auth") || lower.includes("login")) {
    return "UNAUTHENTICATED";
  }
  if (lower.includes("overloaded") || lower.includes("503")) {
    return "OVERLOADED";
  }
  return "PROTOCOL_ERROR";
}

function extractMcpResultText(result: unknown): string | undefined {
  const rec = asRecord(result);
  const content = rec["content"];
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const entry of content) {
    const item = asRecord(entry);
    if (item["type"] === "text" && typeof item["text"] === "string") {
      parts.push(item["text"]);
    }
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
}

function parseCodexVersionFromUserAgent(userAgent: unknown): string | null {
  if (typeof userAgent !== "string" || !userAgent.trim()) return null;
  const match = /\/(\d+\.\d+\.\d+[^\s)]*)/.exec(userAgent);
  return match?.[1] ?? userAgent.trim();
}

function signalProcessGroup(
  child: ChildProcessWithoutNullStreams,
  signal: NodeJS.Signals,
): void {
  if (process.platform !== "win32" && child.pid) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Fall back to direct child kill if group is gone.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Already exited.
  }
}

export class CodexDriver implements ProviderDriver {
  readonly capabilities: DriverCapabilities;
  readonly #processLedger?: ProcessLedger | undefined;
  readonly #sessionPool?: SessionPool | undefined;
  readonly #workspaceConnectionId: string;
  readonly #sourceCodexHome: string;
  readonly #sourceHome?: string | undefined;
  readonly #interruptGraceMs: number;
  readonly #requestTimeoutMs: number;
  readonly #firstResponseTimeoutMs: number;
  readonly #inactivityTimeoutMs: number;
  readonly #probeTimeoutMs: number;
  readonly #allowUnverifiedVersion: boolean;
  readonly #onDiagnostic?: ((message: string) => void) | undefined;
  #latestUsageSnapshot: ProviderUsageSnapshot | null = null;

  constructor(options: CodexDriverOptions = {}) {
    this.capabilities = {
      id: "codex",
      displayName: "Codex",
      supportedProfiles: options.supportedProfiles ?? [
        "business",
        "folder-read",
        "folder-write",
        "code-execution",
      ],
      supportedApprovalModes: ["standard", "accept-edits", "full-access"],
      supportsReferenceRepos: true,
      maxWritableRoots: 10,
      supportsAdditionalWritableRoots: true,
      referenceIsolation: "host-mediated",
      shellSandboxEnforced: true,
      streaming: true,
      durableResume: true,
      cooperativeInterrupt: true,
      steerWhileRunning: true,
      compaction: true,
      supportsMcpHttp: true,
      supportsEffort: true,
      defaultModel: "gpt-5.4",
      defaultReasoningEffort: "medium",
      supportedReasoningEfforts: CODEX_DEFAULT_REASONING_EFFORTS,
      discoverySource: "fallback",
      models: FALLBACK_CODEX_MODELS,
    };
    this.#processLedger = options.processLedger;
    this.#sessionPool = options.sessionPool;
    this.#workspaceConnectionId = options.workspaceConnectionId ?? "local";
    this.#sourceCodexHome =
      options.sourceCodexHome ?? path.join(os.homedir(), ".codex");
    this.#sourceHome = options.sourceHome;
    this.#interruptGraceMs =
      options.interruptGraceMs ?? DEFAULT_INTERRUPT_GRACE_MS;
    this.#requestTimeoutMs =
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.#firstResponseTimeoutMs =
      options.firstResponseTimeoutMs ?? DEFAULT_FIRST_RESPONSE_TIMEOUT_MS;
    this.#inactivityTimeoutMs =
      options.inactivityTimeoutMs ?? DEFAULT_INACTIVITY_TIMEOUT_MS;
    this.#probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    this.#allowUnverifiedVersion = options.allowUnverifiedVersion ?? false;
    this.#onDiagnostic = options.onDiagnostic;
  }

  getUsageSnapshot(): ProviderUsageSnapshot | null {
    return this.#latestUsageSnapshot;
  }

  async probe(
    resolvedPath: string,
    overridePath?: string,
  ): Promise<DriverHealth> {
    const auth = inspectCodexAuthJson(
      path.join(this.#sourceCodexHome, "auth.json"),
    );
    const resolved = resolveCodexBinary(resolvedPath, overridePath);
    if ("error" in resolved) {
      return {
        available: false,
        version: null,
        binaryPath: overridePath ?? null,
        errorCode: "BINARY_MISSING",
        error: resolved.error,
        installed: false,
        protocolCompatible: false,
        authenticated: auth.authenticated,
        usable: false,
        authStatus: auth.authStatus,
        authMessage: auth.authMessage,
        discoveryStatus: "unavailable",
      };
    }

    try {
      const { stdout } = await execFileAsync(resolved.binaryPath, ["--version"], {
        timeout: this.#probeTimeoutMs,
        env: {
          PATH: resolvedPath || process.env["PATH"] || "/usr/bin:/bin",
          LANG: process.env["LANG"] ?? "en_US.UTF-8",
          HOME: this.#sourceHome ?? os.homedir(),
        },
      });
      const versionLine =
        stdout
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find(Boolean) ?? null;
      const parsed = parseSemver(versionLine);
      if (!parsed || !isSemverAtLeast(parsed, MIN_CODEX_SEMVER)) {
        return {
          available: false,
          version: versionLine,
          binaryPath: resolved.binaryPath,
          errorCode: "PROTOCOL_ERROR",
          error: `Codex CLI version '${versionLine ?? "unknown"}' is below minimum supported version (>= ${MIN_CODEX_VERSION})`,
          installed: true,
          protocolCompatible: false,
          authenticated: auth.authenticated,
          usable: false,
          authStatus: auth.authStatus,
          authMessage: auth.authMessage,
          discoveryStatus: "unavailable",
        };
      }
      const warning =
        !this.#allowUnverifiedVersion &&
        isSemverAtLeast(parsed, MAX_CODEX_SEMVER_EXCLUSIVE)
          ? `Codex CLI version '${versionLine ?? "unknown"}' is newer than verified range (< ${MAX_CODEX_VERSION_EXCLUSIVE}); runtime sandbox checks remain enforced`
          : null;
      return {
        available: true,
        version: versionLine,
        binaryPath: resolved.binaryPath,
        errorCode: null,
        error: null,
        warning,
        installed: true,
        protocolCompatible: true,
        authenticated: auth.authenticated,
        usable: auth.authenticated,
        authStatus: auth.authStatus,
        authMessage: auth.authMessage,
      };
    } catch (err) {
      return {
        available: false,
        version: null,
        binaryPath: resolved.binaryPath,
        errorCode: "PROCESS_EXITED",
        error: err instanceof Error ? err.message : String(err),
        installed: false,
        protocolCompatible: false,
        authenticated: auth.authenticated,
        usable: false,
        authStatus: auth.authStatus,
        authMessage: auth.authMessage,
        discoveryStatus: "unavailable",
      };
    }
  }

  async discoverModels(
    resolvedPath: string,
    overridePath?: string,
    options?: {
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<ProviderDiscoveryResult> {
    const health = await this.probe(resolvedPath, overridePath);
    const makeFallback = (
      error: string | null,
      overrideHealth?: Partial<DriverHealth>,
    ): ProviderDiscoveryResult => {
      const mergedHealth: DriverHealth = {
        ...health,
        ...overrideHealth,
        discoveryStatus: "fallback",
        ...(error ? { discoveryError: error } : {}),
      };
      const ready = mergedHealth.usable === true;
      return {
        health: mergedHealth,
        models: FALLBACK_CODEX_MODELS.map((m) => ({
          ...m,
          ready,
          source: "fallback",
        })),
        defaultModel: "gpt-5.4",
        reasoningLevels: CODEX_DEFAULT_REASONING_EFFORTS,
        defaultReasoningEffort: "medium",
        source: "fallback",
        error,
      };
    };

    if (
      !health.installed ||
      !health.protocolCompatible ||
      !health.binaryPath ||
      health.authenticated === false
    ) {
      return makeFallback(health.error ?? health.authMessage ?? null);
    }

    if (options?.signal?.aborted) {
      return makeFallback("Codex model discovery cancelled");
    }

    const timeoutMs = options?.timeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS;
    const tempBase = fs.mkdtempSync(
      path.join(os.tmpdir(), "oe-codex-discover-"),
    );
    const codexHome = path.join(tempBase, "codex-home");
    const scratchCwd = path.join(tempBase, "cwd");
    let child: ChildProcessWithoutNullStreams | null = null;
    let rl: readline.Interface | null = null;

    const cleanupProbe = async (): Promise<void> => {
      rl?.close();
      if (child && child.exitCode === null && !child.killed) {
        await new Promise<void>((resolve) => {
          const c = child!;
          const onExit = () => {
            clearTimeout(killTimer);
            resolve();
          };
          c.once("exit", onExit);
          signalProcessGroup(c, "SIGTERM");
          const killTimer = setTimeout(() => {
            if (c.exitCode === null) {
              signalProcessGroup(c, "SIGKILL");
            }
            c.removeListener("exit", onExit);
            resolve();
          }, PROCESS_KILL_GRACE_MS);
          killTimer.unref?.();
        });
      }
      try {
        fs.rmSync(tempBase, { recursive: true, force: true });
      } catch {
        // Ignore temp cleanup failures.
      }
    };

    try {
      fs.mkdirSync(codexHome, { recursive: true, mode: 0o700 });
      fs.mkdirSync(scratchCwd, { recursive: true, mode: 0o700 });
      fs.chmodSync(tempBase, 0o700);
      fs.chmodSync(codexHome, 0o700);
      fs.chmodSync(scratchCwd, 0o700);

      const sourceAuth = path.join(this.#sourceCodexHome, "auth.json");
      if (fs.existsSync(sourceAuth)) {
        const targetAuth = path.join(codexHome, "auth.json");
        fs.copyFileSync(sourceAuth, targetAuth);
        fs.chmodSync(targetAuth, 0o600);
      }
      const configPath = path.join(codexHome, "config.toml");
      fs.writeFileSync(
        configPath,
        buildIsolatedCodexConfigToml({
          capabilityProfile: "folder-read",
          gatewayUrl: null,
          hasGatewayToken: false,
        }),
        { mode: 0o600 },
      );
      fs.chmodSync(configPath, 0o600);

      const scrubbedEnv: NodeJS.ProcessEnv = {
        CODEX_HOME: codexHome,
        HOME: codexHome,
        PATH: resolvedPath || "/usr/local/bin:/usr/bin:/bin",
        LANG: process.env["LANG"] ?? "en_US.UTF-8",
        TERM: process.env["TERM"] ?? "xterm-256color",
      };

      const spawnChild = spawn(
        health.binaryPath,
        ["app-server", "--listen", "stdio://"],
        {
          cwd: scratchCwd,
          env: scrubbedEnv,
          shell: false,
          detached: process.platform !== "win32",
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
      child = spawnChild;
      spawnChild.stdin.on("error", () => {});

      const pendingRpc = new Map<
        number,
        { resolve: (v: unknown) => void; reject: (e: Error) => void }
      >();
      let nextId = 1;
      let processEnded = false;

      const failAllRpc = (err: Error) => {
        if (processEnded) return;
        processEnded = true;
        for (const [id, p] of pendingRpc.entries()) {
          pendingRpc.delete(id);
          p.reject(err);
        }
      };

      spawnChild.on("error", (err) => {
        failAllRpc(err instanceof Error ? err : new Error(String(err)));
      });
      spawnChild.on("close", (code, sig) => {
        failAllRpc(
          new Error(
            `Codex discovery exited (code=${code ?? "null"}, signal=${sig ?? "null"})`,
          ),
        );
      });

      rl = readline.createInterface({ input: spawnChild.stdout });
      rl.on("line", (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          return;
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return;
        }
        const msg = parsed as Record<string, unknown>;
        if (typeof msg["id"] === "number" && !msg["method"]) {
          const pending = pendingRpc.get(msg["id"]);
          if (!pending) return;
          pendingRpc.delete(msg["id"]);
          if (msg["error"]) {
            const e = asRecord(msg["error"]);
            pending.reject(
              new Error(
                typeof e["message"] === "string"
                  ? e["message"]
                  : "Codex app-server RPC error",
              ),
            );
          } else {
            pending.resolve(msg["result"]);
          }
        }
      });

      const sendDiscoveryRpc = <T = unknown>(
        method: string,
        rpcParams?: Record<string, unknown>,
      ): Promise<T> => {
        if (processEnded) {
          return Promise.reject(new Error("Codex discovery process exited"));
        }
        const id = nextId++;
        return new Promise<T>((resolve, reject) => {
          pendingRpc.set(id, {
            resolve: (v) => resolve(v as T),
            reject,
          });
          const payload =
            rpcParams !== undefined
              ? { jsonrpc: "2.0", id, method, params: rpcParams }
              : { jsonrpc: "2.0", id, method };
          spawnChild.stdin.write(`${JSON.stringify(payload)}\n`);
        });
      };

      const runDiscovery = async (): Promise<ProviderDiscoveryResult> => {
        await sendDiscoveryRpc("initialize", {
          clientInfo: {
            name: "owneverything-desktop",
            title: "OwnEverything Desktop",
            version: "0.10.2",
          },
          capabilities: { experimentalApi: true },
        });
        spawnChild.stdin.write(
          `${JSON.stringify({ jsonrpc: "2.0", method: "initialized" })}\n`,
        );

        const rawModels: Array<Record<string, unknown>> = [];
        let cursor: string | null = null;
        for (let page = 0; page < 5; page++) {
          const resp: Record<string, unknown> =
            await sendDiscoveryRpc<Record<string, unknown>>(
              "model/list",
              cursor ? { cursor } : {},
            );
          const list = Array.isArray(resp?.["data"])
            ? resp["data"]
            : Array.isArray(resp?.["models"])
              ? resp["models"]
              : [];
          for (const item of list) {
            if (item && typeof item === "object" && !Array.isArray(item)) {
              rawModels.push(item as Record<string, unknown>);
            }
          }
          const nextCursor: string | null =
            typeof resp?.["nextCursor"] === "string" && resp["nextCursor"].trim()
              ? resp["nextCursor"]
              : null;
          if (!nextCursor) break;
          cursor = nextCursor;
        }

        let configDefaultModel: string | null = null;
        let configDefaultEffort: string | null = null;
        try {
          const cfgResp = await sendDiscoveryRpc<Record<string, unknown>>(
            "config/read",
            { includeLayers: false },
          );
          const cfg = asRecord(cfgResp?.["config"]);
          if (typeof cfg["model"] === "string" && cfg["model"].trim()) {
            configDefaultModel = cfg["model"];
          }
          if (
            typeof cfg["model_reasoning_effort"] === "string" &&
            cfg["model_reasoning_effort"].trim()
          ) {
            configDefaultEffort = cfg["model_reasoning_effort"];
          } else if (
            typeof cfg["reasoningEffort"] === "string" &&
            cfg["reasoningEffort"].trim()
          ) {
            configDefaultEffort = cfg["reasoningEffort"];
          }
        } catch {
          // config/read is best-effort only.
        }

        if (rawModels.length === 0) {
          return makeFallback("Codex model/list returned no models");
        }

        const unionEffortValues = new Set<string>();
        const hasAnyExplicitDefault = rawModels.some(
          (m) => m["isDefault"] === true || m["is_default"] === true,
        );
        const mappedModels: DriverModelOption[] = [];
        for (let idx = 0; idx < rawModels.length; idx++) {
          const m = rawModels[idx]!;
          const idRaw = m["id"] ?? m["model"];
          if (typeof idRaw !== "string" || !idRaw.trim()) continue;
          const id = idRaw.trim();
          const label =
            typeof m["displayName"] === "string" && m["displayName"].trim()
              ? m["displayName"]
              : id;
          const description =
            typeof m["description"] === "string" ? m["description"] : null;
          const rawEfforts = Array.isArray(m["supportedReasoningEfforts"])
            ? m["supportedReasoningEfforts"]
            : [];
          const effortOptions: DriverReasoningEffortOption[] = [];
          const defEffort =
            typeof m["defaultReasoningEffort"] === "string"
              ? m["defaultReasoningEffort"]
              : configDefaultEffort;
          for (const eItem of rawEfforts) {
            if (typeof eItem === "string" && eItem.trim()) {
              unionEffortValues.add(eItem);
              effortOptions.push({
                value: eItem,
                label: CODEX_EFFORT_LABELS[eItem] ?? eItem,
                ...(defEffort === eItem ? { isDefault: true } : {}),
              });
            } else if (eItem && typeof eItem === "object") {
              const er = eItem as Record<string, unknown>;
              const val = er["reasoningEffort"] ?? er["effort"] ?? er["value"];
              if (typeof val === "string" && val.trim()) {
                unionEffortValues.add(val);
                effortOptions.push({
                  value: val,
                  label:
                    typeof er["label"] === "string" && er["label"].trim()
                      ? er["label"]
                      : CODEX_EFFORT_LABELS[val] ?? val,
                  ...(typeof er["description"] === "string"
                    ? { description: er["description"] }
                    : {}),
                  ...(defEffort === val ? { isDefault: true } : {}),
                });
              }
            }
          }
          const isDefault =
            m["isDefault"] === true ||
            m["is_default"] === true ||
            (!hasAnyExplicitDefault &&
              (configDefaultModel
                ? id === configDefaultModel
                : idx === 0));
          mappedModels.push({
            id,
            provider: "codex",
            label,
            ready: health.usable !== false,
            ...(description !== null ? { description } : {}),
            ...(isDefault ? { isDefault: true } : {}),
            supportsEffort: effortOptions.length > 0,
            ...(effortOptions.length > 0
              ? {
                  supportedReasoningEfforts: effortOptions,
                  defaultReasoningEffort: defEffort,
                }
              : {}),
            source: "live",
          });
        }

        if (mappedModels.length === 0) {
          return makeFallback("Codex model/list contained no valid model ids");
        }

        const reasoningLevels: readonly DriverReasoningEffortOption[] =
          unionEffortValues.size > 0
            ? makeCodexEffortOptions(
                Array.from(unionEffortValues),
                configDefaultEffort ?? "medium",
              )
            : CODEX_DEFAULT_REASONING_EFFORTS;
        const defaultModel =
          mappedModels.find((m) => m.isDefault)?.id ??
          configDefaultModel ??
          mappedModels[0]!.id;
        const defaultReasoningEffort =
          configDefaultEffort ??
          mappedModels.find((m) => m.id === defaultModel)
            ?.defaultReasoningEffort ??
          reasoningLevels.find((e) => e.isDefault)?.value ??
          null;

        return {
          health: {
            ...health,
            discoveryStatus: "live",
          },
          models: mappedModels,
          defaultModel,
          reasoningLevels,
          defaultReasoningEffort,
          source: "live",
          error: null,
        };
      };

      const discoveryPromise = runDiscovery();
      const guarded = await new Promise<ProviderDiscoveryResult>(
        (resolve, reject) => {
          let settled = false;
          const finishReject = (err: Error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (onAbort) {
              options?.signal?.removeEventListener("abort", onAbort);
            }
            reject(err);
          };
          const onAbort = () => {
            finishReject(new Error("Codex model discovery cancelled"));
          };
          if (options?.signal) {
            if (options.signal.aborted) {
              onAbort();
              return;
            }
            options.signal.addEventListener("abort", onAbort, { once: true });
          }
          // Keep the discovery timeout ref'd until clearTimeout() runs on settlement.
          const timer = setTimeout(() => {
            finishReject(
              new Error(`Codex model discovery timed out after ${timeoutMs}ms`),
            );
          }, timeoutMs);

          discoveryPromise.then(
            (res) => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              if (onAbort) {
                options?.signal?.removeEventListener("abort", onAbort);
              }
              resolve(res);
            },
            (err) => {
              finishReject(err instanceof Error ? err : new Error(String(err)));
            },
          );
        },
      );

      return guarded;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isAuthErr = mapCodexErrorCode(undefined, msg) === "UNAUTHENTICATED";
      return makeFallback(
        msg,
        isAuthErr
          ? {
              authenticated: false,
              usable: false,
              authStatus: "unauthenticated",
              authMessage: msg,
            }
          : undefined,
      );
    } finally {
      await cleanupProbe();
    }
  }

  async startOrResumeSession(
    params: StartCodexSessionParams,
    emit: (event: DriverSessionEvent) => void,
  ): Promise<ProviderSessionHandle> {
    if (params.signal?.aborted) {
      throw makeDriverError("PROTOCOL_ERROR", "Codex session startup cancelled");
    }
    if (
      !this.capabilities.supportedProfiles.includes(params.capabilityProfile)
    ) {
      throw makeDriverError(
        "UNSUPPORTED_PROFILE",
        `Driver '${this.capabilities.id}' does not support capability profile '${params.capabilityProfile}'`,
      );
    }

    const resolvedPath = params.resolvedPath ?? process.env["PATH"] ?? "";
    const health = await this.probe(resolvedPath, params.overridePath);
    if (!health.available || !health.binaryPath) {
      throw makeDriverError(
        health.errorCode ?? "BINARY_MISSING",
        health.error ?? "Codex binary is unavailable",
      );
    }

    const safeSessionId = assertContainedSessionId(params.sessionId, "sessionId");
    const ownedTempBase = params.appDataDir
      ? null
      : fs.mkdtempSync(path.join(os.tmpdir(), "oe-codex-session-"));
    const appDataBase = params.appDataDir
      ? path.resolve(params.appDataDir)
      : ownedTempBase!;

    const isolatedHomesRoot = path.join(appDataBase, "isolated-homes", "codex");
    fs.mkdirSync(isolatedHomesRoot, { recursive: true, mode: 0o700 });
    fs.chmodSync(isolatedHomesRoot, 0o700);

    const codexHome = resolveContainedSubdir(isolatedHomesRoot, safeSessionId);
    fs.mkdirSync(codexHome, { recursive: true, mode: 0o700 });
    fs.chmodSync(codexHome, 0o700);

    const cleanupIsolatedHome = () => {
      try {
        fs.rmSync(codexHome, { recursive: true, force: true });
      } catch {
        // Ignore cleanup failures.
      }
      if (ownedTempBase) {
        try {
          fs.rmSync(ownedTempBase, { recursive: true, force: true });
        } catch {
          // Ignore temp cleanup failures.
        }
      }
    };

    try {
      // Copy only auth.json from source CODEX_HOME if present; never load global config/hooks/MCPs.
      const sourceAuth = path.join(this.#sourceCodexHome, "auth.json");
      const targetAuth = path.join(codexHome, "auth.json");
      if (fs.existsSync(sourceAuth)) {
        fs.copyFileSync(sourceAuth, targetAuth);
        fs.chmodSync(targetAuth, 0o600);
      }

      const hasGatewayToken = Boolean(
        params.gatewayUrl && params.gatewayToken && params.gatewayToken.trim(),
      );
      const configToml = buildIsolatedCodexConfigToml({
        capabilityProfile: params.capabilityProfile,
        gatewayUrl: params.gatewayUrl ?? null,
        hasGatewayToken,
      });
      const configPath = path.join(codexHome, "config.toml");
      fs.writeFileSync(configPath, configToml, { mode: 0o600 });
      fs.chmodSync(configPath, 0o600);

      const isolateHomeEnv =
        params.capabilityProfile === "business" ||
        params.capabilityProfile === "folder-read";

      const ledgerMarker = generateChildLedgerMarker();
      const scrubbedEnv: NodeJS.ProcessEnv = {
        CODEX_HOME: codexHome,
        HOME: isolateHomeEnv
          ? codexHome
          : (this.#sourceHome ?? process.env["HOME"] ?? codexHome),
        PATH: resolvedPath || "/usr/local/bin:/usr/bin:/bin",
        LANG: process.env["LANG"] ?? "en_US.UTF-8",
        TERM: process.env["TERM"] ?? "xterm-256color",
        [OE_LEDGER_MARKER]: ledgerMarker,
        ...(hasGatewayToken ? { OE_GATEWAY_TOKEN: params.gatewayToken! } : {}),
      };

      const startedAtMs = Date.now();
      const child = spawn(health.binaryPath, ["app-server", "--listen", "stdio://"], {
        cwd: params.cwd,
        env: scrubbedEnv,
        shell: false,
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
      });

      let nextRequestId = 1;
      let closed = false;
      let childExited = false;
      let remoteThreadId: string | null = params.remoteSessionId ?? null;
      let providerVersion: string | null = health.version;
      let currentModel: string | null = params.model ?? null;
      let currentEffort: string | null = params.effort ?? null;
      let activeTurn: {
        localTurnId: string;
        remoteTurnId: string | null;
        localApprovalMode: LocalApprovalMode;
        startedEmitted: boolean;
        terminated: boolean;
        hadDelta: boolean;
        receivedFirstResponse: boolean;
        accumulatedText: string;
        watchdogTimer: ReturnType<typeof setTimeout> | null;
        resolveWaiter?: (() => void) | undefined;
      } | null = null;
      let latestRateLimitResetAt: string | null = null;
      let sessionApprovedFileChanges = false;
      let rl: readline.Interface | null = null;

      const remoteToLocalTurnId = new Map<string, string>();
      const externalWaitingTurns = new Set<string>();
      const pendingFileChangePathsByItemId = new Map<string, string[]>();
      const pendingRpc = new Map<
        number,
        {
          resolve: (result: unknown) => void;
          reject: (err: Error) => void;
          timer: ReturnType<typeof setTimeout>;
        }
      >();
      const pendingInteractions = new Map<
        string,
        {
          rpcId: number | string;
          method: string;
          resolve: (res: DriverInteractionResolution) => void;
          reject: (err: Error) => void;
        }
      >();
      const stderrLines: string[] = [];

      const clearTurnWatchdog = (
        turn: NonNullable<typeof activeTurn> | null = activeTurn,
      ): void => {
        if (turn?.watchdogTimer) {
          clearTimeout(turn.watchdogTimer);
          turn.watchdogTimer = null;
        }
      };

      const finalizeChildExit = (
        code: number | null,
        signal: string | null,
        spawnErr?: Error,
      ): void => {
        if (childExited) return;
        childExited = true;
        clearTurnWatchdog();
        rl?.close();
        if (child.pid && this.#processLedger) {
          void this.#processLedger.markChildExited(child.pid, startedAtMs).catch(() => {});
        }
        for (const [id, pending] of pendingRpc.entries()) {
          pendingRpc.delete(id);
          clearTimeout(pending.timer);
          pending.reject(
            makeDriverError(
              "PROCESS_EXITED",
              spawnErr
                ? `Codex app-server spawn error: ${spawnErr.message}`
                : `Codex app-server exited (code=${code ?? "null"}, signal=${signal ?? "null"})`,
            ),
          );
        }
        for (const [id, waiter] of pendingInteractions.entries()) {
          pendingInteractions.delete(id);
          waiter.reject(spawnErr ?? new Error("Codex app-server exited"));
        }
        if (!closed) {
          emit({ type: "process_exited", code, signal });
          if (activeTurn && !activeTurn.terminated) {
            const t = activeTurn;
            activeTurn.terminated = true;
            activeTurn.resolveWaiter?.();
            activeTurn = null;
            const stderrMsg = stderrLines.join(" | ");
            const errorCode = mapCodexErrorCode(undefined, stderrMsg);
            emit({
              type: "turn_failed",
              turnId: t.localTurnId,
              errorCode: errorCode === "PROTOCOL_ERROR" ? "PROCESS_EXITED" : errorCode,
              errorMessage:
                spawnErr?.message ||
                stderrMsg ||
                `Codex app-server exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "null"})`,
            });
          }
        }
        cleanupIsolatedHome();
      };

      child.stdin.on("error", () => {});
      child.on("error", (err) => {
        finalizeChildExit(
          null,
          null,
          err instanceof Error ? err : new Error(String(err)),
        );
      });
      child.on("close", (code, signal) => {
        finalizeChildExit(code, signal);
      });

      const binaryCommandName = path.basename(health.binaryPath);
      if (child.pid && this.#processLedger) {
        try {
          await this.#processLedger.registerChildProcess({
            pid: child.pid,
            pgid: process.platform !== "win32" ? child.pid : null,
            startedAtMs,
            kind: "codex",
            commandName: binaryCommandName,
            marker: ledgerMarker,
            threadId: params.threadId,
          });
        } catch (regErr) {
          signalProcessGroup(child, "SIGTERM");
          cleanupIsolatedHome();
          throw regErr;
        }
      }
      if (childExited || params.signal?.aborted) {
        signalProcessGroup(child, "SIGTERM");
        cleanupIsolatedHome();
        throw makeDriverError(
          childExited ? "PROCESS_EXITED" : "PROTOCOL_ERROR",
          childExited
            ? "Codex app-server exited during startup"
            : "Codex session startup cancelled",
        );
      }

      const writeMessage = (payload: Record<string, unknown>): void => {
        if (closed || childExited || !child.stdin.writable) {
          throw makeDriverError("PROCESS_EXITED", "Codex app-server stdin is closed");
        }
        child.stdin.write(`${JSON.stringify(payload)}\n`);
      };

      const sendRequest = <TResult = unknown>(
        method: string,
        reqParams: Record<string, unknown>,
        signal?: AbortSignal,
      ): Promise<TResult> => {
        const id = nextRequestId++;
        return new Promise<TResult>((resolve, reject) => {
          if (signal?.aborted) {
            reject(makeDriverError("PROTOCOL_ERROR", `Codex RPC '${method}' cancelled`));
            return;
          }
          if (closed || childExited) {
            reject(makeDriverError("PROCESS_EXITED", "Codex app-server is not running"));
            return;
          }
          const onAbort = () => {
            const entry = pendingRpc.get(id);
            if (!entry) return;
            pendingRpc.delete(id);
            clearTimeout(entry.timer);
            reject(makeDriverError("PROTOCOL_ERROR", `Codex RPC '${method}' cancelled`));
          };
          signal?.addEventListener("abort", onAbort, { once: true });
          const timer = setTimeout(() => {
            pendingRpc.delete(id);
            signal?.removeEventListener("abort", onAbort);
            reject(
              makeDriverError(
                "PROTOCOL_ERROR",
                `Codex RPC '${method}' timed out after ${this.#requestTimeoutMs}ms`,
              ),
            );
          }, this.#requestTimeoutMs);
          timer.unref?.();
          pendingRpc.set(id, {
            resolve: (v) => {
              signal?.removeEventListener("abort", onAbort);
              resolve(v as TResult);
            },
            reject: (err) => {
              signal?.removeEventListener("abort", onAbort);
              reject(err);
            },
            timer,
          });
          try {
            writeMessage({ id, method, params: reqParams });
          } catch (err) {
            clearTimeout(timer);
            signal?.removeEventListener("abort", onAbort);
            pendingRpc.delete(id);
            reject(err instanceof Error ? err : new Error(String(err)));
          }
        });
      };

      const sendNotification = (
        method: string,
        notifParams?: Record<string, unknown>,
      ): void => {
        writeMessage(
          notifParams !== undefined ? { method, params: notifParams } : { method },
        );
      };

      const sendServerResponse = (
        id: number | string,
        result: unknown,
      ): void => {
        writeMessage({ id, result });
      };

      const sendServerError = (
        id: number | string,
        code: number,
        message: string,
      ): void => {
        writeMessage({ id, error: { code, message } });
      };

      const resolveLocalTurnId = (remoteTurnId: unknown): string | null => {
        if (typeof remoteTurnId === "string") {
          const mapped = remoteToLocalTurnId.get(remoteTurnId);
          if (mapped) return mapped;
        }
        if (activeTurn && !activeTurn.terminated) {
          if (typeof remoteTurnId === "string" && !activeTurn.remoteTurnId) {
            activeTurn.remoteTurnId = remoteTurnId;
            remoteToLocalTurnId.set(remoteTurnId, activeTurn.localTurnId);
          }
          return activeTurn.localTurnId;
        }
        return null;
      };

      const awaitInteraction = (
        rpcId: number | string,
        method: string,
        interactionId: string,
        turnId: string,
        kind: "provider_permission" | "user_question",
        title: string,
        payload: Record<string, unknown>,
      ): Promise<DriverInteractionResolution> => {
        clearTurnWatchdog();
        return new Promise<DriverInteractionResolution>((resolve, reject) => {
          pendingInteractions.set(interactionId, {
            rpcId,
            method,
            resolve,
            reject,
          });
          emit({
            type: "interaction_requested",
            turnId,
            interactionId,
            kind,
            title,
            payload,
          });
        });
      };

      const handleServerRequest = async (msg: {
        id: number | string;
        method: string;
        params?: unknown;
      }): Promise<void> => {
        const reqParams = asRecord(msg.params);
        const profile = params.capabilityProfile;

        switch (msg.method) {
          case "item/commandExecution/requestApproval": {
            if (profile !== "code-execution") {
              sendServerResponse(msg.id, { decision: "decline" });
              return;
            }
            const localTurnId = resolveLocalTurnId(reqParams["turnId"]);
            if (!localTurnId) {
              sendServerResponse(msg.id, { decision: "decline" });
              return;
            }
            const mode =
              activeTurn?.localTurnId === localTurnId
                ? activeTurn.localApprovalMode
                : "standard";
            if (mode === "full-access") {
              sendServerResponse(msg.id, { decision: "accept" });
              return;
            }
            const interactionId = `codex-cmd-${randomUUID()}`;
            const res = await awaitInteraction(
              msg.id,
              msg.method,
              interactionId,
              localTurnId,
              "provider_permission",
              `Run command: ${String(reqParams["command"] ?? "shell command")}`,
              reqParams,
            ).catch(() => null);
            if (res?.decision === "approve") {
              const forSession = res.input?.["scope"] === "session";
              sendServerResponse(msg.id, {
                decision: forSession ? "acceptForSession" : "accept",
              });
            } else {
              sendServerResponse(msg.id, { decision: "decline" });
            }
            return;
          }

          case "execCommandApproval": {
            if (profile !== "code-execution") {
              sendServerResponse(msg.id, {
                decision: {
                  denied: {
                    rejection: `Command execution disabled in '${profile}' profile`,
                  },
                },
              });
              return;
            }
            const localTurnId = resolveLocalTurnId(reqParams["turnId"]);
            if (!localTurnId) {
              sendServerResponse(msg.id, { decision: "abort" });
              return;
            }
            const mode =
              activeTurn?.localTurnId === localTurnId
                ? activeTurn.localApprovalMode
                : "standard";
            if (mode === "full-access") {
              sendServerResponse(msg.id, { decision: "approved" });
              return;
            }
            const interactionId = `codex-exec-${randomUUID()}`;
            const res = await awaitInteraction(
              msg.id,
              msg.method,
              interactionId,
              localTurnId,
              "provider_permission",
              `Execute command: ${JSON.stringify(reqParams["command"] ?? [])}`,
              reqParams,
            ).catch(() => null);
            if (res?.decision === "approve") {
              const forSession = res.input?.["scope"] === "session";
              sendServerResponse(msg.id, {
                decision: forSession ? "approved_for_session" : "approved",
              });
            } else {
              sendServerResponse(msg.id, {
                decision: {
                  denied: { rejection: res?.note ?? "User denied command" },
                },
              });
            }
            return;
          }

          case "item/fileChange/requestApproval": {
            if (profile === "business" || profile === "folder-read") {
              sendServerResponse(msg.id, { decision: "decline" });
              return;
            }
            const itemId =
              typeof reqParams["itemId"] === "string"
                ? reqParams["itemId"]
                : "";
            const trackedPaths = itemId
              ? pendingFileChangePathsByItemId.get(itemId)
              : undefined;
            const check = isCodexFileWriteAllowedInFolderWrite(
              reqParams,
              params.cwd,
              trackedPaths,
              profile,
              params.writableRoots,
            );
            if (!check.allowed && !(profile === "code-execution" && check.missingPaths)) {
              sendServerResponse(msg.id, { decision: "decline" });
              return;
            }
            const localTurnId = resolveLocalTurnId(reqParams["turnId"]);
            if (!localTurnId) {
              sendServerResponse(msg.id, { decision: "decline" });
              return;
            }
            const mode =
              activeTurn?.localTurnId === localTurnId
                ? activeTurn.localApprovalMode
                : "standard";
            const autoAcceptFileChange =
              check.allowed &&
              (sessionApprovedFileChanges ||
                mode === "accept-edits" ||
                (profile === "code-execution" && mode === "full-access"));
            if (autoAcceptFileChange) {
              sendServerResponse(msg.id, { decision: "accept" });
              return;
            }
            const interactionId = `codex-file-${randomUUID()}`;
            const res = await awaitInteraction(
              msg.id,
              msg.method,
              interactionId,
              localTurnId,
              "provider_permission",
              `Approve file changes${reqParams["grantRoot"] ? ` under ${String(reqParams["grantRoot"])}` : ""}`,
              reqParams,
            ).catch(() => null);
            if (res?.decision === "approve") {
              const forSession = check.allowed && res.input?.["scope"] === "session";
              if (forSession) {
                sessionApprovedFileChanges = true;
              }
              sendServerResponse(msg.id, {
                decision: forSession ? "acceptForSession" : "accept",
              });
            } else {
              sendServerResponse(msg.id, { decision: "decline" });
            }
            return;
          }

          case "applyPatchApproval": {
            if (profile === "business" || profile === "folder-read") {
              sendServerResponse(msg.id, {
                decision: {
                  denied: {
                    rejection: `File modifications disabled in '${profile}' profile`,
                  },
                },
              });
              return;
            }
            const itemId =
              typeof reqParams["itemId"] === "string"
                ? reqParams["itemId"]
                : typeof reqParams["callId"] === "string"
                  ? reqParams["callId"]
                  : "";
            const trackedPaths = itemId
              ? pendingFileChangePathsByItemId.get(itemId)
              : undefined;
            const check = isCodexFileWriteAllowedInFolderWrite(
              reqParams,
              params.cwd,
              trackedPaths,
              profile,
              params.writableRoots,
            );
            if (!check.allowed && !(profile === "code-execution" && check.missingPaths)) {
              sendServerResponse(msg.id, {
                decision: {
                  denied: {
                    rejection:
                      check.reason ??
                      "File patch rejected by folder confinement policy",
                  },
                },
              });
              return;
            }
            const localTurnId = resolveLocalTurnId(reqParams["turnId"]);
            if (!localTurnId) {
              sendServerResponse(msg.id, { decision: "abort" });
              return;
            }
            const mode =
              activeTurn?.localTurnId === localTurnId
                ? activeTurn.localApprovalMode
                : "standard";
            const autoAcceptPatch =
              check.allowed &&
              (sessionApprovedFileChanges ||
                mode === "accept-edits" ||
                (profile === "code-execution" && mode === "full-access"));
            if (autoAcceptPatch) {
              sendServerResponse(msg.id, { decision: "approved" });
              return;
            }
            const interactionId = `codex-patch-${randomUUID()}`;
            const res = await awaitInteraction(
              msg.id,
              msg.method,
              interactionId,
              localTurnId,
              "provider_permission",
              "Approve file patch",
              reqParams,
            ).catch(() => null);
            if (res?.decision === "approve") {
              const forSession = check.allowed && res.input?.["scope"] === "session";
              if (forSession) {
                sessionApprovedFileChanges = true;
              }
              sendServerResponse(msg.id, {
                decision: forSession ? "approved_for_session" : "approved",
              });
            } else {
              sendServerResponse(msg.id, {
                decision: {
                  denied: { rejection: res?.note ?? "User denied patch" },
                },
              });
            }
            return;
          }

          case "item/permissions/requestApproval": {
            sendServerResponse(msg.id, { permissions: {}, scope: "turn" });
            return;
          }

          case "mcpServer/elicitation/request": {
            const meta = asRecord(reqParams["_meta"]);
            if (
              reqParams["serverName"] === "owneverything" &&
              meta["codex_approval_kind"] === "mcp_tool_call"
            ) {
              // SemanticMcpGateway enforces ExecutionPolicy.workspaceAuthority & confirmations.
              sendServerResponse(msg.id, {
                action: "accept",
                content: {},
                _meta: null,
              });
              return;
            }
            sendServerResponse(msg.id, {
              action: "decline",
              content: null,
              _meta: null,
            });
            return;
          }

          case "item/tool/requestUserInput": {
            const localTurnId = resolveLocalTurnId(reqParams["turnId"]);
            if (!localTurnId) {
              sendServerResponse(msg.id, { answers: {} });
              return;
            }
            const interactionId = `codex-input-${randomUUID()}`;
            const res = await awaitInteraction(
              msg.id,
              msg.method,
              interactionId,
              localTurnId,
              "user_question",
              "Codex requested user input",
              reqParams,
            ).catch(() => null);
            sendServerResponse(msg.id, {
              answers: res?.input ?? {},
            });
            return;
          }

          default: {
            sendServerError(
              msg.id,
              -32601,
              `Method not found: ${msg.method}`,
            );
          }
        }
      };

      const handleNotification = (method: string, rawParams: unknown): void => {
        const p = asRecord(rawParams);

        switch (method) {
          case "account/rateLimits/updated": {
            const rateLimits = asRecord(p["rateLimits"]);
            const primary = asRecord(rateLimits["primary"]);
            const secondary = asRecord(rateLimits["secondary"]);
            const resetsAtSec =
              typeof primary["resetsAt"] === "number"
                ? primary["resetsAt"]
                : typeof secondary["resetsAt"] === "number"
                  ? secondary["resetsAt"]
                  : null;
            if (resetsAtSec !== null && Number.isFinite(resetsAtSec)) {
              latestRateLimitResetAt = new Date(resetsAtSec * 1000).toISOString();
            }

            const windows: ProviderUsageWindow[] = [];
            const buildWindow = (
              id: string,
              label: string,
              win: Record<string, unknown>,
            ) => {
              const usedPercent =
                typeof win["usedPercent"] === "number" && Number.isFinite(win["usedPercent"])
                  ? win["usedPercent"]
                  : null;
              const mins =
                typeof win["windowDurationMins"] === "number" &&
                Number.isFinite(win["windowDurationMins"])
                  ? win["windowDurationMins"]
                  : null;
              const resetSec =
                typeof win["resetsAt"] === "number" && Number.isFinite(win["resetsAt"])
                  ? win["resetsAt"]
                  : null;
              if (usedPercent !== null || resetSec !== null || mins !== null) {
                windows.push({
                  id,
                  label,
                  window: mins !== null ? `${mins}m` : id,
                  remainingFraction:
                    usedPercent !== null
                      ? Math.max(0, Math.min(1, (100 - usedPercent) / 100))
                      : null,
                  usedPercent,
                  resetAt:
                    resetSec !== null
                      ? new Date(resetSec * 1000).toISOString()
                      : null,
                });
              }
            };
            buildWindow("primary", "Primary window", primary);
            buildWindow("secondary", "Secondary window", secondary);

            const maxUsedPercent = windows.reduce<number | null>((acc, w) => {
              if (w.usedPercent === null) return acc;
              return acc === null ? w.usedPercent : Math.max(acc, w.usedPercent);
            }, null);
            const reachedType =
              typeof rateLimits["rateLimitReachedType"] === "string" &&
              rateLimits["rateLimitReachedType"].trim()
                ? rateLimits["rateLimitReachedType"].trim()
                : typeof rateLimits["limitId"] === "string" &&
                    rateLimits["limitId"].trim()
                  ? rateLimits["limitId"].trim()
                  : null;
            const limitStatus: "allowed" | "allowed_warning" | "rejected" =
              typeof rateLimits["rateLimitReachedType"] === "string" &&
              rateLimits["rateLimitReachedType"].trim()
                ? "rejected"
                : maxUsedPercent !== null && maxUsedPercent >= 100
                  ? "rejected"
                  : maxUsedPercent !== null && maxUsedPercent >= 90
                    ? "allowed_warning"
                    : "allowed";

            this.#latestUsageSnapshot = {
              providerId: "codex",
              status:
                limitStatus === "rejected"
                  ? "rate_limited"
                  : limitStatus === "allowed_warning"
                    ? "warning"
                    : "ok",
              windows,
              note: reachedType,
              updatedAt: new Date().toISOString(),
            };

            if (
              limitStatus === "allowed_warning" ||
              limitStatus === "rejected"
            ) {
              emit({
                type: "rate_limit_updated",
                ...(activeTurn ? { turnId: activeTurn.localTurnId } : {}),
                providerId: "codex",
                status: limitStatus,
                rateLimitResetAt: latestRateLimitResetAt,
                utilization:
                  maxUsedPercent !== null
                    ? Math.max(0, Math.min(1, maxUsedPercent / 100))
                    : null,
                limitLabel: reachedType,
              });
            }
            return;
          }

          case "turn/started": {
            const turn = asRecord(p["turn"]);
            const localTurnId = resolveLocalTurnId(turn["id"]);
            if (localTurnId && activeTurn && !activeTurn.startedEmitted) {
              activeTurn.startedEmitted = true;
              emit({ type: "turn_started", turnId: localTurnId });
              armTurnWatchdog(activeTurn);
            }
            return;
          }

          case "item/agentMessage/delta": {
            const localTurnId = resolveLocalTurnId(p["turnId"]);
            const delta = typeof p["delta"] === "string" ? p["delta"] : "";
            if (localTurnId && delta) {
              if (activeTurn && activeTurn.localTurnId === localTurnId) {
                activeTurn.hadDelta = true;
                activeTurn.receivedFirstResponse = true;
                activeTurn.accumulatedText += delta;
                armTurnWatchdog(activeTurn);
              }
              emit({ type: "assistant_delta", turnId: localTurnId, delta });
            }
            return;
          }

          case "item/reasoning/summaryTextDelta":
          case "item/reasoning/textDelta": {
            const localTurnId = resolveLocalTurnId(p["turnId"]);
            const delta = typeof p["delta"] === "string" ? p["delta"] : "";
            if (localTurnId && delta) {
              if (activeTurn && activeTurn.localTurnId === localTurnId) {
                activeTurn.receivedFirstResponse = true;
                armTurnWatchdog(activeTurn);
              }
              emit({
                type: "assistant_delta",
                turnId: localTurnId,
                delta,
                reasoning: true,
              });
            }
            return;
          }

          case "item/started": {
            const localTurnId = resolveLocalTurnId(p["turnId"]);
            if (!localTurnId) return;
            if (activeTurn && activeTurn.localTurnId === localTurnId) {
              activeTurn.receivedFirstResponse = true;
              armTurnWatchdog(activeTurn);
            }
            const item = asRecord(p["item"]);
            const itemType = item["type"];
            const itemId = typeof item["id"] === "string" ? item["id"] : randomUUID();

            if (itemType === "mcpToolCall") {
              const server = String(item["server"] ?? "mcp");
              const tool = String(item["tool"] ?? "tool");
              emit({
                type: "tool_call",
                turnId: localTurnId,
                toolCallId: itemId,
                toolName: `${server}_${tool}`,
                canonicalAction: tool,
                inputSummary: asRecord(item["arguments"]),
                status: "started",
              });
            } else if (itemType === "commandExecution") {
              emit({
                type: "tool_call",
                turnId: localTurnId,
                toolCallId: itemId,
                toolName: "command_execution",
                inputSummary: {
                  command: item["command"] ?? "",
                  cwd: item["cwd"] ?? "",
                },
                status: "started",
              });
            } else if (itemType === "fileChange") {
              const tracked = extractCodexFileApprovalPaths(item);
              if (tracked.length > 0) {
                pendingFileChangePathsByItemId.set(itemId, tracked);
              }
              emit({
                type: "tool_call",
                turnId: localTurnId,
                toolCallId: itemId,
                toolName: "file_change",
                inputSummary: {
                  changes: Array.isArray(item["changes"]) ? item["changes"] : [],
                },
                status: "started",
              });
            } else if (itemType === "dynamicToolCall") {
              emit({
                type: "tool_call",
                turnId: localTurnId,
                toolCallId: itemId,
                toolName: String(item["tool"] ?? "dynamic_tool"),
                inputSummary: asRecord(item["arguments"]),
                status: "started",
              });
            }
            return;
          }

          case "item/completed": {
            const localTurnId = resolveLocalTurnId(p["turnId"]);
            if (!localTurnId) return;
            if (activeTurn && activeTurn.localTurnId === localTurnId) {
              activeTurn.receivedFirstResponse = true;
              armTurnWatchdog(activeTurn);
            }
            const item = asRecord(p["item"]);
            const itemType = item["type"];
            const itemId = typeof item["id"] === "string" ? item["id"] : randomUUID();

            if (itemType === "agentMessage") {
              const text = typeof item["text"] === "string" ? item["text"] : "";
              const phase = item["phase"];
              if (
                text &&
                phase !== "commentary" &&
                activeTurn &&
                activeTurn.localTurnId === localTurnId &&
                !activeTurn.hadDelta
              ) {
                activeTurn.accumulatedText = text;
              }
            } else if (itemType === "mcpToolCall") {
              const server = String(item["server"] ?? "mcp");
              const tool = String(item["tool"] ?? "tool");
              const errObj = item["error"] ? asRecord(item["error"]) : null;
              const failed = item["status"] === "failed" || errObj !== null;
              const output = extractMcpResultText(item["result"]);
              emit({
                type: "tool_call",
                turnId: localTurnId,
                toolCallId: itemId,
                toolName: `${server}_${tool}`,
                canonicalAction: tool,
                inputSummary: asRecord(item["arguments"]),
                status: failed ? "failed" : "succeeded",
                ...(output !== undefined ? { output } : {}),
                ...(failed
                  ? {
                      error:
                        typeof errObj?.["message"] === "string"
                          ? errObj["message"]
                          : "MCP tool call failed",
                    }
                  : {}),
              });
            } else if (itemType === "commandExecution") {
              const statusRaw = item["status"];
              const status =
                statusRaw === "declined"
                  ? "denied"
                  : statusRaw === "failed"
                    ? "failed"
                    : "succeeded";
              const output =
                typeof item["aggregatedOutput"] === "string"
                  ? item["aggregatedOutput"]
                  : undefined;
              emit({
                type: "tool_call",
                turnId: localTurnId,
                toolCallId: itemId,
                toolName: "command_execution",
                inputSummary: {
                  command: item["command"] ?? "",
                  cwd: item["cwd"] ?? "",
                },
                status,
                ...(output !== undefined ? { output } : {}),
                ...(status === "denied"
                  ? { error: "Command execution declined" }
                  : status === "failed"
                    ? { error: output || "Command execution failed" }
                    : {}),
              });
            } else if (itemType === "fileChange") {
              pendingFileChangePathsByItemId.delete(itemId);
              const statusRaw = item["status"];
              const status =
                statusRaw === "declined"
                  ? "denied"
                  : statusRaw === "failed"
                    ? "failed"
                    : "succeeded";
              emit({
                type: "tool_call",
                turnId: localTurnId,
                toolCallId: itemId,
                toolName: "file_change",
                inputSummary: {
                  changes: Array.isArray(item["changes"]) ? item["changes"] : [],
                },
                status,
                ...(status === "denied"
                  ? { error: "File change declined" }
                  : status === "failed"
                    ? { error: "File change failed" }
                    : {}),
              });
            }
            return;
          }

          case "turn/completed": {
            const turn = asRecord(p["turn"]);
            const localTurnId = resolveLocalTurnId(turn["id"]);
            if (!localTurnId) return;
            const status = turn["status"];

            if (activeTurn && activeTurn.localTurnId === localTurnId) {
              clearTurnWatchdog(activeTurn);
              activeTurn.terminated = true;
              activeTurn.resolveWaiter?.();
            }

            if (status === "interrupted") {
              const errObj = asRecord(turn["error"]);
              emit({
                type: "turn_interrupted",
                turnId: localTurnId,
                reason:
                  typeof errObj["message"] === "string"
                    ? errObj["message"]
                    : "interrupted",
              });
            } else if (status === "failed") {
              const errObj = asRecord(turn["error"]);
              const errMsg =
                typeof errObj["message"] === "string"
                  ? errObj["message"]
                  : "Codex turn failed";
              const errorCode = mapCodexErrorCode(errObj["codexErrorInfo"], errMsg);
              emit({
                type: "turn_failed",
                turnId: localTurnId,
                errorCode,
                errorMessage: errMsg,
                ...(errorCode === "RATE_LIMITED" && latestRateLimitResetAt
                  ? { rateLimitResetAt: latestRateLimitResetAt }
                  : {}),
              });
            } else {
              const finalText =
                activeTurn &&
                activeTurn.localTurnId === localTurnId &&
                !activeTurn.hadDelta &&
                activeTurn.accumulatedText
                  ? activeTurn.accumulatedText
                  : undefined;
              emit({
                type: "turn_completed",
                turnId: localTurnId,
                ...(finalText !== undefined ? { finalText } : {}),
              });
            }

            if (activeTurn && activeTurn.localTurnId === localTurnId) {
              activeTurn = null;
            }
            pendingFileChangePathsByItemId.clear();
            return;
          }

          case "error": {
            const willRetry = p["willRetry"] === true;
            if (willRetry) return;
            const localTurnId = resolveLocalTurnId(p["turnId"]);
            if (!localTurnId) return;
            const errObj = asRecord(p["error"]);
            const errMsg =
              typeof errObj["message"] === "string"
                ? errObj["message"]
                : "Codex error";
            const errorCode = mapCodexErrorCode(errObj["codexErrorInfo"], errMsg);
            if (activeTurn && activeTurn.localTurnId === localTurnId) {
              clearTurnWatchdog(activeTurn);
              activeTurn.terminated = true;
              activeTurn.resolveWaiter?.();
              activeTurn = null;
            }
            emit({
              type: "turn_failed",
              turnId: localTurnId,
              errorCode,
              errorMessage: errMsg,
              ...(errorCode === "RATE_LIMITED" && latestRateLimitResetAt
                ? { rateLimitResetAt: latestRateLimitResetAt }
                : {}),
            });
            return;
          }
        }
      };

      rl = readline.createInterface({
        input: child.stdout,
        crlfDelay: Infinity,
      });

      rl.on("line", (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          return;
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return;
        }
        const msg = parsed as Record<string, unknown>;

        const hasId = msg["id"] !== undefined && msg["id"] !== null;
        const hasMethod = typeof msg["method"] === "string";

        if (hasId && !hasMethod) {
          const id = Number(msg["id"]);
          const pending = pendingRpc.get(id);
          if (!pending) return;
          pendingRpc.delete(id);
          clearTimeout(pending.timer);
          if (msg["error"]) {
            const errObj = asRecord(msg["error"]);
            const errMsg =
              typeof errObj["message"] === "string"
                ? errObj["message"]
                : JSON.stringify(msg["error"]);
            pending.reject(
              makeDriverError(mapCodexErrorCode(undefined, errMsg), errMsg),
            );
          } else {
            pending.resolve(msg["result"]);
          }
          return;
        }

        if (hasId && hasMethod) {
          void handleServerRequest({
            id: msg["id"] as number | string,
            method: msg["method"] as string,
            params: msg["params"],
          });
          return;
        }

        if (hasMethod) {
          handleNotification(msg["method"] as string, msg["params"]);
        }
      });

      child.stderr.on("data", (chunk: Buffer) => {
        const text = chunk.toString("utf8").trim();
        if (text) {
          stderrLines.push(text.slice(0, 500));
          if (stderrLines.length > 20) stderrLines.shift();
        }
      });

      const terminateProcess = async (): Promise<void> => {
        if (childExited) return;
        await new Promise<void>((resolve) => {
          const onClose = () => {
            clearTimeout(killTimer);
            resolve();
          };
          child.once("close", onClose);
          signalProcessGroup(child, "SIGTERM");
          const killTimer = setTimeout(() => {
            if (!childExited) {
              signalProcessGroup(child, "SIGKILL");
            }
            child.removeListener("close", onClose);
            resolve();
          }, PROCESS_KILL_GRACE_MS);
          killTimer.unref?.();
        });
      };

      const armTurnWatchdog = (turn: NonNullable<typeof activeTurn>): void => {
        clearTurnWatchdog(turn);
        if (
          turn.terminated ||
          pendingInteractions.size > 0 ||
          externalWaitingTurns.has(turn.localTurnId) ||
          closed ||
          childExited
        ) {
          return;
        }
        const timeoutMs = turn.receivedFirstResponse
          ? this.#inactivityTimeoutMs
          : this.#firstResponseTimeoutMs;
        if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return;
        const kindLabel = turn.receivedFirstResponse
          ? `inactivity (${timeoutMs}ms)`
          : `first response (${timeoutMs}ms)`;
        turn.watchdogTimer = setTimeout(() => {
          turn.watchdogTimer = null;
          if (
            turn.terminated ||
            pendingInteractions.size > 0 ||
            externalWaitingTurns.has(turn.localTurnId) ||
            closed ||
            childExited
          ) {
            return;
          }
          turn.terminated = true;
          turn.resolveWaiter?.();
          if (activeTurn === turn) {
            activeTurn = null;
          }
          emit({
            type: "turn_failed",
            turnId: turn.localTurnId,
            errorCode: "PROTOCOL_ERROR",
            errorMessage: `Codex turn timed out waiting for ${kindLabel}`,
          });
          if (remoteThreadId && turn.remoteTurnId) {
            void sendRequest("turn/interrupt", {
              threadId: remoteThreadId,
              turnId: turn.remoteTurnId,
            })
              .catch(() => {})
              .finally(() => {
                void terminateProcess();
              });
          } else {
            void terminateProcess();
          }
        }, timeoutMs);
        turn.watchdogTimer.unref?.();
      };

      const fallbackSummary =
        typeof params.fallbackHistorySummary === "string" &&
        params.fallbackHistorySummary.trim().length > 0
          ? params.fallbackHistorySummary.trim()
          : null;
      let pendingFallbackHistorySummary: string | null = fallbackSummary;

      try {
        const initResult = await sendRequest<{
          userAgent?: string;
          codexHome?: string;
        }>(
          "initialize",
          {
            clientInfo: {
              name: "owneverything-desktop",
              title: "OwnEverything Desktop",
              version: "0.10.2",
            },
            capabilities: { experimentalApi: true },
          },
          params.signal,
        );
        const parsedUa = parseCodexVersionFromUserAgent(initResult?.userAgent);
        if (parsedUa) {
          const semver = parseSemver(parsedUa);
          if (semver && !isSemverAtLeast(semver, MIN_CODEX_SEMVER)) {
            throw makeDriverError(
              "PROTOCOL_ERROR",
              `Codex app-server version '${parsedUa}' is below minimum supported version (>= ${MIN_CODEX_VERSION})`,
            );
          }
          if (
            semver &&
            !this.#allowUnverifiedVersion &&
            isSemverAtLeast(semver, MAX_CODEX_SEMVER_EXCLUSIVE)
          ) {
            const warnMsg = `Codex app-server version '${parsedUa}' is newer than verified range (< ${MAX_CODEX_VERSION_EXCLUSIVE}); runtime sandbox checks remain enforced`;
            if (this.#onDiagnostic) {
              this.#onDiagnostic(warnMsg);
            } else {
              process.stderr.write(`[oe-codex-driver] ${warnMsg}\n`);
            }
          }
          providerVersion = parsedUa;
        }
        sendNotification("initialized");

        const policySettings = buildCodexSandboxSettings(
          params.capabilityProfile,
          params.localApprovalMode,
        );

        const trimmedDeveloperInstructions =
          typeof params.systemPromptAppend === "string" &&
          params.systemPromptAppend.trim().length > 0
            ? params.systemPromptAppend.trim()
            : null;
        const developerInstructionsField = trimmedDeveloperInstructions
          ? { developerInstructions: trimmedDeveloperInstructions }
          : {};

        let threadResp: { thread: { id: string } } & Record<string, unknown>;
        if (params.remoteSessionId) {
          try {
            threadResp = await sendRequest<{ thread: { id: string } } & Record<string, unknown>>(
              "thread/resume",
              {
                threadId: params.remoteSessionId,
                cwd: params.cwd,
                model: params.model ?? null,
                approvalPolicy: policySettings.approvalPolicy,
                sandbox: policySettings.sandbox,
                excludeTurns: true,
                ...developerInstructionsField,
              },
              params.signal,
            );
          } catch (resumeErr) {
            if (params.signal?.aborted) {
              throw resumeErr;
            }
            if (!fallbackSummary) {
              throw makeDriverError(
                "RESUME_FAILED",
                `Codex thread/resume failed for '${params.remoteSessionId}': ${
                  resumeErr instanceof Error ? resumeErr.message : String(resumeErr)
                }`,
              );
            }
            threadResp = await sendRequest<{ thread: { id: string } } & Record<string, unknown>>(
              "thread/start",
              {
                cwd: params.cwd,
                model: params.model ?? null,
                approvalPolicy: policySettings.approvalPolicy,
                sandbox: policySettings.sandbox,
                ...developerInstructionsField,
              },
              params.signal,
            );
          }
        } else {
          threadResp = await sendRequest<{ thread: { id: string } } & Record<string, unknown>>(
            "thread/start",
            {
              cwd: params.cwd,
              model: params.model ?? null,
              approvalPolicy: policySettings.approvalPolicy,
              sandbox: policySettings.sandbox,
              ...developerInstructionsField,
            },
            params.signal,
          );
        }

        assertSafeCodexThreadResponse(
          threadResp,
          params.capabilityProfile,
          codexHome,
          params.cwd,
        );

        remoteThreadId = threadResp.thread.id;
        emit({
          type: "session_updated",
          remoteSessionId: remoteThreadId,
          providerVersion,
        });
      } catch (err) {
        closed = true;
        await terminateProcess();
        cleanupIsolatedHome();
        throw err;
      }

      const handle: ProviderSessionHandle = {
        sessionId: params.sessionId,
        get remoteSessionId() {
          return remoteThreadId;
        },
        get providerVersion() {
          return providerVersion;
        },
        sendTurn: async (input: DriverTurnInput) => {
          if (closed || childExited || !remoteThreadId) {
            throw makeDriverError(
              "PROCESS_EXITED",
              "Codex session is closed or not initialized",
            );
          }

          const profileSettings = buildCodexSandboxSettings(
            input.executionPolicy.capabilityProfile,
            input.executionPolicy.localApprovalMode,
          );
          const turnState = {
            localTurnId: input.turnId,
            remoteTurnId: null as string | null,
            localApprovalMode:
              input.executionPolicy.localApprovalMode ?? "standard",
            startedEmitted: false,
            terminated: false,
            hadDelta: false,
            receivedFirstResponse: false,
            accumulatedText: "",
            watchdogTimer: null as ReturnType<typeof setTimeout> | null,
            resolveWaiter: undefined as (() => void) | undefined,
          };
          activeTurn = turnState;

          let effectivePrompt = input.prompt;
          if (
            pendingFallbackHistorySummary &&
            !effectivePrompt.startsWith("[Resumed conversation context]")
          ) {
            effectivePrompt = `[Resumed conversation context]\n${pendingFallbackHistorySummary}\n\n[Current message]\n${effectivePrompt}`;
          }

          const attachmentsRoot = resolveThreadAttachmentsRoot({
            appDataDir: params.appDataDir,
            threadId: params.threadId,
            cwd: params.cwd,
            environmentKind: params.environmentKind,
          });
          const attachmentBundle = prepareHostReadAttachments(
            input.attachments,
            attachmentsRoot,
          );
          effectivePrompt = appendHostInlinedAttachmentsToPrompt(
            effectivePrompt,
            attachmentBundle,
            { includeBinaryMetadataForDocuments: true },
          );
          const turnInputItems: Array<Record<string, unknown>> = [
            { type: "text", text: effectivePrompt },
          ];
          for (const bin of attachmentBundle.binaryAttachments) {
            if (bin.kind === "image") {
              turnInputItems.push({
                type: "image",
                url: `data:${bin.mimeType};base64,${bin.base64}`,
              });
            }
          }

          const effectiveModel =
            input.model !== undefined ? input.model : currentModel;
          const effectiveEffort =
            input.effort !== undefined ? input.effort : currentEffort;
          currentModel = effectiveModel ?? null;
          currentEffort = effectiveEffort ?? null;

          let resp: { turn: { id: string } };
          try {
            resp = await sendRequest<{ turn: { id: string } }>("turn/start", {
              threadId: remoteThreadId,
              cwd: params.cwd,
              approvalPolicy: profileSettings.approvalPolicy,
              sandboxPolicy: profileSettings.cwdForPolicy(
                params.cwd,
                params.writableRoots,
              ),
              ...(input.model !== undefined || currentModel !== null
                ? { model: effectiveModel }
                : {}),
              ...(input.effort !== undefined || currentEffort !== null
                ? { effort: effectiveEffort }
                : {}),
              input: turnInputItems,
            });
            pendingFallbackHistorySummary = null;
          } catch (err) {
            if (activeTurn === turnState) {
              activeTurn = null;
            }
            throw err;
          }

          turnState.remoteTurnId = resp.turn.id;
          remoteToLocalTurnId.set(resp.turn.id, input.turnId);
          if (!turnState.startedEmitted) {
            turnState.startedEmitted = true;
            emit({ type: "turn_started", turnId: input.turnId });
          }
          armTurnWatchdog(turnState);

          return { accepted: true as const };
        },

        interrupt: async () => {
          const current = activeTurn;
          if (!current || current.terminated || !remoteThreadId) return;
          clearTurnWatchdog(current);
          externalWaitingTurns.delete(current.localTurnId);

          const settled = new Promise<void>((resolve) => {
            if (current.terminated) {
              resolve();
              return;
            }
            current.resolveWaiter = resolve;
          });

          let graceTimer: ReturnType<typeof setTimeout> | undefined;
          const deadlinePromise = new Promise<boolean>((resolve) => {
            graceTimer = setTimeout(() => resolve(true), this.#interruptGraceMs);
            graceTimer.unref?.();
          });

          if (current.remoteTurnId) {
            void sendRequest("turn/interrupt", {
              threadId: remoteThreadId,
              turnId: current.remoteTurnId,
            }).catch(() => {});
          }

          const timedOut = await Promise.race([
            settled.then(() => false),
            deadlinePromise,
          ]);
          if (graceTimer) clearTimeout(graceTimer);

          if (timedOut && !current.terminated) {
            current.terminated = true;
            emit({
              type: "turn_interrupted",
              turnId: current.localTurnId,
              reason: "interrupt_timeout",
            });
            if (activeTurn === current) {
              activeTurn = null;
            }
            await terminateProcess();
          }
        },

        setExternalInteractionWaiting: (turnId: string, waiting: boolean) => {
          if (waiting) {
            externalWaitingTurns.add(turnId);
            if (activeTurn && activeTurn.localTurnId === turnId) {
              clearTurnWatchdog(activeTurn);
            }
          } else {
            externalWaitingTurns.delete(turnId);
            if (
              activeTurn &&
              activeTurn.localTurnId === turnId &&
              !activeTurn.terminated &&
              pendingInteractions.size === 0
            ) {
              armTurnWatchdog(activeTurn);
            }
          }
        },

        resolveInteraction: async (
          interactionId: string,
          resolution: DriverInteractionResolution,
        ) => {
          const waiter = pendingInteractions.get(interactionId);
          if (!waiter) {
            throw new Error(
              `No pending Codex interaction found: ${interactionId}`,
            );
          }
          pendingInteractions.delete(interactionId);
          waiter.resolve(resolution);
          if (pendingInteractions.size === 0 && activeTurn && !activeTurn.terminated) {
            armTurnWatchdog(activeTurn);
          }
        },

        applySelection: async (selection: {
          model: string | null;
          effort: string | null;
        }) => {
          if (closed || childExited || !remoteThreadId) {
            return false;
          }
          if (currentModel !== null && selection.model === null) {
            return false;
          }
          currentModel = selection.model ?? null;
          currentEffort = selection.effort ?? null;
          return true;
        },

        close: async () => {
          if (closed) return;
          closed = true;
          clearTurnWatchdog();
          for (const [id, waiter] of pendingInteractions.entries()) {
            pendingInteractions.delete(id);
            waiter.reject(new Error("Codex session closed"));
          }
          await terminateProcess();
          if (this.#sessionPool) {
            await this.#sessionPool.markChildExited(params.sessionId).catch(() => {});
          }
          cleanupIsolatedHome();
        },
      };

      if (params.signal?.aborted || closed || childExited) {
        await handle.close().catch(() => {});
        throw makeDriverError(
          childExited ? "PROCESS_EXITED" : "PROTOCOL_ERROR",
          childExited
            ? "Codex app-server exited before session registration"
            : "Codex session startup cancelled",
        );
      }

      if (this.#sessionPool) {
        await this.#sessionPool.registerSession({
          sessionId: params.sessionId,
          threadId: params.threadId,
          providerId: this.capabilities.id,
          workspaceConnectionId:
            params.workspaceConnectionId?.trim() || this.#workspaceConnectionId,
          handle,
          gatewayToken: params.gatewayToken ?? null,
          childProcess: child.pid
            ? {
                pid: child.pid,
                pgid: process.platform !== "win32" ? child.pid : null,
                startedAtMs,
                kind: "codex",
                commandName: binaryCommandName,
                marker: ledgerMarker,
              }
            : null,
        });
      }

      return handle;
    } catch (err) {
      cleanupIsolatedHome();
      throw err;
    }
  }
}
