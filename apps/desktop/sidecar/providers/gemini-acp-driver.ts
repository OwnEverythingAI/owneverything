import {
  type ChildProcessWithoutNullStreams,
  execFile,
  spawn,
} from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { promisify } from "node:util";
import {
  type Client,
  ClientSideConnection,
  type ContentBlock,
  type McpServer,
  PROTOCOL_VERSION,
  RequestError,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
  ndJsonStream,
} from "@agentclientprotocol/sdk";
import {
  generateChildLedgerMarker,
  OE_LEDGER_MARKER,
  type ProcessLedger,
} from "../process-ledger.ts";
import {
  appendHostInlinedAttachmentsToPrompt,
  isPathContainedWithin,
  isPathInsideDotGit,
  isSemverAtLeast,
  isTargetContainedInAllowedRoots,
  isTargetInsideAnyDotGit,
  parseSemver,
  prepareHostReadAttachments,
  resolveThreadAttachmentsRoot,
} from "./codex-driver.ts";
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
  LocalApprovalMode,
  ProviderDiscoveryResult,
  ProviderDriver,
  ProviderSessionHandle,
  ProviderUsageSnapshot,
  ProviderUsageWindow,
  StartDriverSessionParams,
} from "./types.ts";

const execFileAsync = promisify(execFile);

const DEFAULT_INTERRUPT_GRACE_MS = 5_000;
const DEFAULT_PROBE_TIMEOUT_MS = 4_000;
const DEFAULT_USAGE_TIMEOUT_MS = 10_000;
const DEFAULT_INIT_TIMEOUT_MS = 15_000;
const DEFAULT_DISCOVERY_TIMEOUT_MS = 8_000;
const DEFAULT_FIRST_RESPONSE_TIMEOUT_MS = 45_000;
const DEFAULT_INACTIVITY_TIMEOUT_MS = 120_000;
const PROCESS_KILL_GRACE_MS = 1_500;

export const MIN_AGY_VERSION = "1.6.0";
export const MIN_GEMINI_VERSION = "0.1.0";
const MIN_AGY_SEMVER = parseSemver(MIN_AGY_VERSION)!;
const MIN_GEMINI_SEMVER = parseSemver(MIN_GEMINI_VERSION)!;

export const FALLBACK_AGY_MODELS: readonly DriverModelOption[] = [
  {
    id: "gemini-2.5-pro",
    provider: "agy",
    label: "Gemini 2.5 Pro",
    ready: true,
    description: "Flagship Gemini Pro model",
    isDefault: true,
    supportsEffort: false,
    source: "fallback",
  },
  {
    id: "gemini-2.5-flash",
    provider: "agy",
    label: "Gemini 2.5 Flash",
    ready: true,
    description: "Fast Gemini Flash model",
    supportsEffort: false,
    source: "fallback",
  },
];

export const FALLBACK_GEMINI_MODELS: readonly DriverModelOption[] = [
  {
    id: "gemini-2.5-pro",
    provider: "gemini",
    label: "Gemini 2.5 Pro",
    ready: true,
    description: "Flagship Gemini Pro model",
    isDefault: true,
    supportsEffort: false,
    source: "fallback",
  },
  {
    id: "gemini-2.5-flash",
    provider: "gemini",
    label: "Gemini 2.5 Flash",
    ready: true,
    description: "Fast Gemini Flash model",
    supportsEffort: false,
    source: "fallback",
  },
];

function fallbackModelsForAcpKind(
  kind: GeminiAcpBackendKind,
  ready = true,
): readonly DriverModelOption[] {
  const base = kind === "agy" ? FALLBACK_AGY_MODELS : FALLBACK_GEMINI_MODELS;
  return base.map((m) => ({
    ...m,
    ready,
    source: "fallback",
  }));
}

interface AcpSelectOptionFlat {
  readonly value: string;
  readonly name: string;
  readonly description: string | null;
}

interface AcpExtractedCatalog {
  readonly modelConfigId: string | null;
  readonly currentModel: string | null;
  readonly availableModels: readonly AcpSelectOptionFlat[];
  readonly effortConfigId: string | null;
  readonly currentEffort: string | null;
  readonly availableEfforts: readonly AcpSelectOptionFlat[];
  readonly hasLegacyModels: boolean;
  readonly hasExplicitModelList: boolean;
  readonly models: readonly DriverModelOption[];
  readonly reasoningLevels: readonly DriverReasoningEffortOption[];
}

function flattenAcpSelectOptions(rawOptions: unknown): AcpSelectOptionFlat[] {
  if (!Array.isArray(rawOptions)) return [];
  const out: AcpSelectOptionFlat[] = [];
  for (const item of rawOptions) {
    const rec = asRecord(item);
    if (Array.isArray(rec["options"])) {
      for (const nested of rec["options"]) {
        const n = asRecord(nested);
        if (typeof n["value"] === "string" && n["value"].trim()) {
          out.push({
            value: n["value"],
            name:
              typeof n["name"] === "string" && n["name"].trim()
                ? n["name"]
                : n["value"],
            description:
              typeof n["description"] === "string" ? n["description"] : null,
          });
        }
      }
    } else if (typeof rec["value"] === "string" && rec["value"].trim()) {
      out.push({
        value: rec["value"],
        name:
          typeof rec["name"] === "string" && rec["name"].trim()
            ? rec["name"]
            : rec["value"],
        description:
          typeof rec["description"] === "string" ? rec["description"] : null,
      });
    }
  }
  return out;
}

export function extractAcpSessionCatalog(
  rawSessionResponse: unknown,
  providerId: string,
  ready = true,
  source: "live" | "fallback" = "live",
): AcpExtractedCatalog {
  const resp = asRecord(rawSessionResponse);
  let modelConfigId: string | null = null;
  let currentModel: string | null = null;
  let availableModels: AcpSelectOptionFlat[] = [];
  let effortConfigId: string | null = null;
  let currentEffort: string | null = null;
  let availableEfforts: AcpSelectOptionFlat[] = [];

  if (Array.isArray(resp["configOptions"])) {
    for (const rawOpt of resp["configOptions"]) {
      const opt = asRecord(rawOpt);
      if (opt["type"] !== "select") continue;
      const category = opt["category"];
      const optId = typeof opt["id"] === "string" ? opt["id"] : null;
      const currentValue =
        typeof opt["currentValue"] === "string" && opt["currentValue"].trim()
          ? opt["currentValue"]
          : null;
      const flattened = flattenAcpSelectOptions(opt["options"]);
      if (category === "model" && optId) {
        modelConfigId = optId;
        currentModel = currentValue;
        availableModels = flattened;
      } else if (category === "thought_level" && optId) {
        effortConfigId = optId;
        currentEffort = currentValue;
        availableEfforts = flattened;
      }
    }
  }

  let hasLegacyModels = false;
  const legacy = asRecord(resp["models"]);
  const legacyAvailable = Array.isArray(legacy["availableModels"])
    ? legacy["availableModels"]
    : [];
  const legacyParsed: AcpSelectOptionFlat[] = [];
  for (const item of legacyAvailable) {
    const m = asRecord(item);
    const id =
      typeof m["modelId"] === "string"
        ? m["modelId"]
        : typeof m["id"] === "string"
          ? m["id"]
          : "";
    if (!id.trim()) continue;
    legacyParsed.push({
      value: id,
      name:
        typeof m["name"] === "string" && m["name"].trim() ? m["name"] : id,
      description:
        typeof m["description"] === "string" ? m["description"] : null,
    });
  }
  const legacyCurrent =
    typeof legacy["currentModelId"] === "string" &&
    legacy["currentModelId"].trim()
      ? legacy["currentModelId"]
      : null;

  if (legacyParsed.length > 0 || legacyCurrent !== null) {
    hasLegacyModels = true;
    if (currentModel === null && legacyCurrent !== null) {
      currentModel = legacyCurrent;
    }
    if (availableModels.length === 0 && legacyParsed.length > 0) {
      availableModels = legacyParsed;
    }
  }

  const reasoningLevels: DriverReasoningEffortOption[] = availableEfforts.map(
    (e) => ({
      value: e.value,
      label: e.name,
      ...(e.description !== null ? { description: e.description } : {}),
      ...(currentEffort === e.value ? { isDefault: true } : {}),
    }),
  );

  const models: DriverModelOption[] = availableModels.map((m) => ({
    id: m.value,
    provider: providerId,
    label: m.name,
    ready,
    ...(m.description !== null ? { description: m.description } : {}),
    ...(currentModel === m.value ? { isDefault: true } : {}),
    supportsEffort: reasoningLevels.length > 0,
    ...(reasoningLevels.length > 0
      ? {
          supportedReasoningEfforts: reasoningLevels,
          defaultReasoningEffort: currentEffort,
        }
      : {}),
    source,
  }));

  return {
    modelConfigId,
    currentModel,
    availableModels,
    effortConfigId,
    currentEffort,
    availableEfforts,
    hasLegacyModels,
    hasExplicitModelList: availableModels.length > 0,
    models,
    reasoningLevels,
  };
}

const DISALLOWED_MCP_TOOL_KINDS = new Set([
  "read",
  "edit",
  "delete",
  "move",
  "search",
  "fetch",
  "think",
  "switch_mode",
]);

const SAFE_MCP_TOOL_NAME_RE = /^[a-zA-Z0-9_.:-]+$/;

const RAW_INPUT_PATH_KEYS = [
  "Path",
  "path",
  "AbsolutePath",
  "TargetFile",
  "TargetDir",
  "Directory",
  "SearchDirectory",
  "filePath",
] as const;

export type GeminiAcpBackendKind = "agy" | "gemini";

export interface AgyUsageBucket {
  readonly id: string;
  readonly name: string;
  readonly window: string;
  readonly remainingFraction: number;
  readonly resetTime: string | null;
}

export interface AgyUsageGroup {
  readonly name: string;
  readonly description: string | null;
  readonly buckets: readonly AgyUsageBucket[];
}

export interface AgyUsageReport {
  readonly description: string | null;
  readonly groups: readonly AgyUsageGroup[];
}

export interface AntigravityTurnUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedReadTokens: number;
  readonly cachedWriteTokens: number;
  readonly thoughtTokens: number;
  readonly totalTokens: number;
}

export interface GeminiAcpDriverOptions {
  readonly kind?: GeminiAcpBackendKind;
  readonly supportedProfiles?: readonly CapabilityProfile[];
  readonly processLedger?: ProcessLedger;
  readonly sessionPool?: SessionPool;
  readonly workspaceConnectionId?: string;
  readonly sourceAgyAppDataDir?: string;
  readonly sourceGeminiDir?: string;
  readonly sourceHome?: string;
  readonly platform?: NodeJS.Platform;
  readonly byokGeminiApiKey?: string;
  readonly byokCredentialsPath?: string;
  readonly interruptGraceMs?: number;
  readonly probeTimeoutMs?: number;
  readonly usageTimeoutMs?: number;
  readonly initTimeoutMs?: number;
  readonly firstResponseTimeoutMs?: number;
  readonly inactivityTimeoutMs?: number;
}

export interface GeminiAcpSessionHandle extends ProviderSessionHandle {
  readonly lastTurnUsage: AntigravityTurnUsage | null;
}

export type StartGeminiAcpSessionParams = StartDriverSessionParams & {
  readonly fallbackHistorySummary?: string | null;
};

type AcpDriverErrorCode =
  | DriverErrorCode
  | "RESUME_FAILED"
  | "MULTI_ROOT_REQUIRES_WORKTREE";

function makeDriverError(
  code: AcpDriverErrorCode,
  message: string,
): Error & { code: AcpDriverErrorCode } {
  const err = new Error(message) as Error & { code: AcpDriverErrorCode };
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

export function resolveAcpBinary(
  kind: GeminiAcpBackendKind,
  resolvedPath: string,
  overridePath?: string,
): { readonly binaryPath: string } | { readonly error: string } {
  if (overridePath !== undefined && overridePath.trim() !== "") {
    const trimmed = overridePath.trim();
    if (trimmed.includes("\0")) {
      return { error: `Invalid ${kind} binary override path: NUL byte` };
    }
    if (!path.isAbsolute(trimmed)) {
      return { error: `${kind} binary override must be an absolute path: ${trimmed}` };
    }
    if (trimmed.split(/[/\\]+/).some((seg) => seg === "..")) {
      return { error: `${kind} binary override must not contain '..': ${trimmed}` };
    }
    try {
      const canonical = fs.realpathSync(trimmed);
      if (!isExecutableFile(canonical)) {
        return { error: `${kind} binary override is not executable: ${canonical}` };
      }
      return { binaryPath: canonical };
    } catch (err) {
      return {
        error: `${kind} binary override not found at '${trimmed}': ${
          err instanceof Error ? err.message : String(err)
        }`,
      };
    }
  }

  const binaryName = exeName(kind);
  for (const dir of resolvedPath.split(path.delimiter)) {
    const trimmedDir = dir.trim();
    if (!trimmedDir) continue;
    const candidate = path.join(trimmedDir, binaryName);
    if (isExecutableFile(candidate)) {
      return { binaryPath: candidate };
    }
  }

  return {
    error: `Binary '${binaryName}' was not found on PATH`,
  };
}

export function parseAgyUsageJson(rawStdout: string): AgyUsageReport {
  const parsed = JSON.parse(rawStdout) as Record<string, unknown>;
  const command = asRecord(parsed["command"]);
  const data = asRecord(command["data"]);
  const rawGroups = Array.isArray(data["groups"]) ? data["groups"] : [];

  const groups: AgyUsageGroup[] = rawGroups.map((g) => {
    const groupRec = asRecord(g);
    const rawBuckets = Array.isArray(groupRec["buckets"])
      ? groupRec["buckets"]
      : [];
    const buckets: AgyUsageBucket[] = rawBuckets.map((b) => {
      const bRec = asRecord(b);
      return {
        id: typeof bRec["id"] === "string" ? bRec["id"] : "",
        name: typeof bRec["name"] === "string" ? bRec["name"] : "",
        window: typeof bRec["window"] === "string" ? bRec["window"] : "",
        remainingFraction:
          typeof bRec["remaining_fraction"] === "number"
            ? bRec["remaining_fraction"]
            : 0,
        resetTime:
          typeof bRec["reset_time"] === "string" ? bRec["reset_time"] : null,
      };
    });
    return {
      name: typeof groupRec["name"] === "string" ? groupRec["name"] : "",
      description:
        typeof groupRec["description"] === "string"
          ? groupRec["description"]
          : null,
      buckets,
    };
  });

  return {
    description:
      typeof data["description"] === "string" ? data["description"] : null,
    groups,
  };
}

export function agyUsageReportToSnapshot(
  report: AgyUsageReport,
  providerId = "agy",
): ProviderUsageSnapshot {
  const windows: ProviderUsageWindow[] = [];
  for (const group of report.groups) {
    for (const bucket of group.buckets) {
      const remainingFraction = Number.isFinite(bucket.remainingFraction)
        ? Math.max(0, Math.min(1, bucket.remainingFraction))
        : null;
      const usedPercent =
        remainingFraction !== null
          ? Math.round((1 - remainingFraction) * 1000) / 10
          : null;
      windows.push({
        id: bucket.id || `${group.name}:${bucket.name}`,
        label: bucket.name || group.name,
        window: bucket.window || "quota",
        remainingFraction,
        usedPercent,
        resetAt: bucket.resetTime,
      });
    }
  }
  const maxUsed = windows.reduce<number | null>((acc, w) => {
    if (w.usedPercent === null) return acc;
    return acc === null ? w.usedPercent : Math.max(acc, w.usedPercent);
  }, null);
  const status: ProviderUsageSnapshot["status"] =
    windows.length === 0
      ? "unavailable"
      : maxUsed !== null && maxUsed >= 100
        ? "rate_limited"
        : maxUsed !== null && maxUsed >= 90
          ? "warning"
          : "ok";
  return {
    providerId,
    status,
    windows,
    note: report.description,
    updatedAt: new Date().toISOString(),
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function areToolLocationsContained(
  req: RequestPermissionRequest,
  cwd: string,
  allowedRoots?: readonly string[],
): boolean {
  const locations = req.toolCall?.locations ?? [];
  if (locations.length === 0) {
    return false;
  }
  const effectiveRoots =
    allowedRoots && allowedRoots.length > 0 ? allowedRoots : [cwd];
  for (const loc of locations) {
    if (
      typeof loc.path !== "string" ||
      !isTargetContainedInAllowedRoots(loc.path, cwd, effectiveRoots)
    ) {
      return false;
    }
  }
  const rawInput = asRecord(req.toolCall?.rawInput);
  for (const key of RAW_INPUT_PATH_KEYS) {
    const val = rawInput[key];
    if (
      typeof val === "string" &&
      !isTargetContainedInAllowedRoots(val, cwd, effectiveRoots)
    ) {
      return false;
    }
  }
  return true;
}

function hasDotGitToolLocation(
  req: RequestPermissionRequest,
  cwd: string,
  allowedRoots?: readonly string[],
): boolean {
  const effectiveRoots =
    allowedRoots && allowedRoots.length > 0 ? allowedRoots : [cwd];
  const locations = req.toolCall?.locations ?? [];
  for (const loc of locations) {
    if (
      typeof loc.path === "string" &&
      isTargetInsideAnyDotGit(loc.path, cwd, effectiveRoots)
    ) {
      return true;
    }
  }
  const rawInput = asRecord(req.toolCall?.rawInput);
  for (const key of RAW_INPUT_PATH_KEYS) {
    const val = rawInput[key];
    if (
      typeof val === "string" &&
      isTargetInsideAnyDotGit(val, cwd, effectiveRoots)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Strictly identifies an ACP permission prompt for the registered `owneverything`
 * MCP server.
 *
 * Security invariants:
 * - Never matches filesystem/search/fetch/think tool kinds (`read`, `edit`,
 *   `delete`, `move`, `search`, `fetch`, `think`, `switch_mode`), nor any call
 *   carrying filesystem `locations`.
 * - Note on `agy 1.6.0` empirical wire behavior: `agy`'s `call_mcp_tool` emits
 *   `kind: "execute"` with host-constructed `title: "MCP Tool <ToolName>"` and
 *   exact 3-key `rawInput: { Arguments, ServerName, ToolName }` (whereas shell
 *   `run_command` emits `rawInput.CommandLine` and command title). We therefore
 *   require exact key-set equality `["Arguments", "ServerName", "ToolName"]`
 *   plus exact `title === "MCP Tool " + ToolName` so no shell/command or
 *   lowercase model-injected `serverName` can match.
 */
export function isOwnEverythingMcpPermission(
  req: RequestPermissionRequest,
): boolean {
  const tc = req.toolCall;
  if (!tc) return false;

  if (typeof tc.kind !== "string" || DISALLOWED_MCP_TOOL_KINDS.has(tc.kind) || tc.kind !== "execute") {
    return false;
  }

  if (Array.isArray(tc.locations) && tc.locations.length > 0) {
    return false;
  }

  const raw = tc.rawInput;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return false;
  }
  const rawRec = raw as Record<string, unknown>;
  const keys = Object.keys(rawRec).sort();
  if (
    keys.length !== 3 ||
    keys[0] !== "Arguments" ||
    keys[1] !== "ServerName" ||
    keys[2] !== "ToolName"
  ) {
    return false;
  }

  if (rawRec["ServerName"] !== "owneverything") {
    return false;
  }
  const toolName = rawRec["ToolName"];
  if (typeof toolName !== "string" || !SAFE_MCP_TOOL_NAME_RE.test(toolName)) {
    return false;
  }
  const args = rawRec["Arguments"];
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return false;
  }
  if (tc.title !== `MCP Tool ${toolName}`) {
    return false;
  }

  return true;
}

function selectAllowOnceOption(
  req: RequestPermissionRequest,
): RequestPermissionResponse {
  const allowOnce = req.options.find(
    (o) =>
      o.kind === "allow_once" ||
      (o.optionId === "allow" && o.kind !== "allow_always"),
  );
  if (allowOnce) {
    return { outcome: { outcome: "selected", optionId: allowOnce.optionId } };
  }
  return { outcome: { outcome: "cancelled" } };
}

function selectAllowOption(
  req: RequestPermissionRequest,
  allowAlways = false,
): RequestPermissionResponse {
  if (allowAlways) {
    const alwaysOpt = req.options.find((o) => o.kind === "allow_always");
    if (alwaysOpt) {
      return { outcome: { outcome: "selected", optionId: alwaysOpt.optionId } };
    }
  }
  return selectAllowOnceOption(req);
}

function selectDenyOption(
  req: RequestPermissionRequest,
): RequestPermissionResponse {
  const rejectOpt = req.options.find(
    (o) => o.kind === "reject_once" || o.optionId === "deny",
  );
  if (rejectOpt) {
    return { outcome: { outcome: "selected", optionId: rejectOpt.optionId } };
  }
  return { outcome: { outcome: "cancelled" } };
}

function mapAcpErrorCode(err: unknown): DriverErrorCode {
  if (err instanceof RequestError) {
    if (err.code === -32000) return "UNAUTHENTICATED";
    const lower = err.message.toLowerCase();
    if (lower.includes("auth") || lower.includes("login")) return "UNAUTHENTICATED";
    if (lower.includes("rate limit") || lower.includes("quota") || lower.includes("429")) {
      return "RATE_LIMITED";
    }
    if (lower.includes("overloaded") || lower.includes("503")) {
      return "OVERLOADED";
    }
    return "PROTOCOL_ERROR";
  }
  const msg = err instanceof Error ? err.message : String(err);
  const lower = msg.toLowerCase();
  if (lower.includes("auth_required") || lower.includes("unauthenticated")) {
    return "UNAUTHENTICATED";
  }
  if (lower.includes("rate limit") || lower.includes("429") || lower.includes("quota")) {
    return "RATE_LIMITED";
  }
  if (lower.includes("overloaded") || lower.includes("503")) {
    return "OVERLOADED";
  }
  return "PROTOCOL_ERROR";
}

function extractToolText(update: {
  readonly rawOutput?: unknown;
  readonly content?: unknown;
}): string | undefined {
  if (typeof update.rawOutput === "string" && update.rawOutput.trim()) {
    return update.rawOutput;
  }
  if (
    update.rawOutput &&
    typeof update.rawOutput === "object" &&
    !Array.isArray(update.rawOutput)
  ) {
    const rec = update.rawOutput as Record<string, unknown>;
    if (typeof rec["output"] === "string") {
      return rec["output"];
    }
  }
  if (Array.isArray(update.content)) {
    const parts: string[] = [];
    for (const entry of update.content) {
      const e = asRecord(entry);
      const inner = asRecord(e["content"]);
      if (inner["type"] === "text" && typeof inner["text"] === "string") {
        parts.push(inner["text"]);
      }
    }
    if (parts.length > 0) return parts.join("\n");
  }
  return undefined;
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
      // Fall back to direct kill.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Already exited.
  }
}

export class GeminiAcpDriver implements ProviderDriver {
  #capabilities: DriverCapabilities;
  readonly #kind: GeminiAcpBackendKind;
  readonly #processLedger?: ProcessLedger | undefined;
  readonly #sessionPool?: SessionPool | undefined;
  readonly #workspaceConnectionId: string;
  readonly #sourceAgyAppDataDir: string;
  readonly #sourceGeminiDir: string;
  readonly #sourceHome?: string | undefined;
  readonly #platform: NodeJS.Platform;
  readonly #byokGeminiApiKey?: string | undefined;
  readonly #byokCredentialsPath?: string | undefined;
  readonly #interruptGraceMs: number;
  readonly #probeTimeoutMs: number;
  readonly #usageTimeoutMs: number;
  readonly #initTimeoutMs: number;
  readonly #firstResponseTimeoutMs: number;
  readonly #inactivityTimeoutMs: number;
  #latestUsageSnapshot: ProviderUsageSnapshot | null = null;

  constructor(options: GeminiAcpDriverOptions = {}) {
    const kind: GeminiAcpBackendKind = options.kind ?? "agy";
    this.#kind = kind;
    this.#capabilities = {
      id: kind,
      displayName: kind === "agy" ? "Antigravity (agy)" : "Gemini CLI",
      // Fail-closed per ADR 0092 & ADR 0099:
      // - `agy >= 1.6.0` enables `--sandbox` (terminal restrictions) and
      //   `--include-default-customizations=false`, isolates `.gemini` via absolute
      //   `--gemini-dir` plus isolated `XDG_*` dirs (and isolated `HOME` on non-macOS;
      //   on macOS real `HOME` is preserved so Security.framework finds Login Keychain
      //   without triggering "Keychain Not Found"), disables ACP fs/terminal
      //   capabilities, and auto-denies `session/request_permission` (except strict
      //   OwnEverything MCP).
      // - `gemini` binary is absent from the verified runtime environment, so `"business"`
      //   is omitted fail-closed for `gemini` unless explicitly overridden after verification.
      supportedProfiles:
        options.supportedProfiles ??
        (kind === "agy"
          ? ["business", "folder-read", "folder-write", "code-execution"]
          : ["folder-read", "folder-write", "code-execution"]),
      supportedApprovalModes: ["standard", "accept-edits", "full-access"],
      supportsReferenceRepos: true,
      maxWritableRoots: 1,
      supportsAdditionalWritableRoots: false,
      referenceIsolation: "host-mediated",
      shellSandboxEnforced: false,
      streaming: true,
      durableResume: true,
      cooperativeInterrupt: true,
      steerWhileRunning: false,
      compaction: false,
      supportsMcpHttp: true,
      supportsEffort: false,
      defaultModel: "gemini-2.5-pro",
      defaultReasoningEffort: null,
      supportedReasoningEfforts: [],
      discoverySource: "fallback",
      models: fallbackModelsForAcpKind(kind),
    };
    this.#processLedger = options.processLedger;
    this.#sessionPool = options.sessionPool;
    this.#workspaceConnectionId = options.workspaceConnectionId ?? "local";
    this.#sourceAgyAppDataDir =
      options.sourceAgyAppDataDir ??
      path.join(os.homedir(), ".gemini", "antigravity-cli");
    this.#sourceGeminiDir =
      options.sourceGeminiDir ?? path.join(os.homedir(), ".gemini");
    this.#sourceHome = options.sourceHome;
    this.#platform = options.platform ?? process.platform;
    this.#byokGeminiApiKey = options.byokGeminiApiKey;
    this.#byokCredentialsPath = options.byokCredentialsPath;
    this.#interruptGraceMs =
      options.interruptGraceMs ?? DEFAULT_INTERRUPT_GRACE_MS;
    this.#probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    this.#usageTimeoutMs = options.usageTimeoutMs ?? DEFAULT_USAGE_TIMEOUT_MS;
    this.#initTimeoutMs = options.initTimeoutMs ?? DEFAULT_INIT_TIMEOUT_MS;
    this.#firstResponseTimeoutMs =
      options.firstResponseTimeoutMs ?? DEFAULT_FIRST_RESPONSE_TIMEOUT_MS;
    this.#inactivityTimeoutMs =
      options.inactivityTimeoutMs ?? DEFAULT_INACTIVITY_TIMEOUT_MS;
  }

  get capabilities(): DriverCapabilities {
    return this.#capabilities;
  }

  #syncAdditionalDirectoriesCapability(supported: boolean): void {
    const nextMax = supported ? 10 : 1;
    if (
      this.#capabilities.supportsAdditionalWritableRoots === supported &&
      this.#capabilities.maxWritableRoots === nextMax
    ) {
      return;
    }
    this.#capabilities = {
      ...this.#capabilities,
      supportsAdditionalWritableRoots: supported,
      maxWritableRoots: nextMax,
    };
  }

  getUsageSnapshot(): ProviderUsageSnapshot | null {
    return this.#latestUsageSnapshot;
  }

  #inspectAuth(): {
    readonly authenticated: boolean;
    readonly authStatus: DriverAuthStatus;
    readonly authMessage: string | null;
  } {
    const hasTokenFile = fs.existsSync(
      path.join(this.#sourceAgyAppDataDir, "antigravity-oauth-token"),
    );
    const hasOauthCreds = fs.existsSync(
      path.join(this.#sourceGeminiDir, "oauth_creds.json"),
    );
    const hasGoogleAccounts = fs.existsSync(
      path.join(this.#sourceGeminiDir, "google_accounts.json"),
    );
    const hasApiKey = Boolean(
      this.#byokGeminiApiKey || process.env["GEMINI_API_KEY"],
    );
    const hasAdc = Boolean(
      this.#byokCredentialsPath ||
        process.env["GOOGLE_APPLICATION_CREDENTIALS"],
    );
    const authenticated =
      hasTokenFile || hasOauthCreds || hasGoogleAccounts || hasApiKey || hasAdc;
    if (authenticated) {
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
        this.#kind === "agy"
          ? "Sign in to Antigravity (agy) or configure a Gemini API key."
          : "Sign in to Gemini CLI or configure a Gemini API key.",
    };
  }

  #copyAuthFilesToIsolated(
    isolatedAgyAppDataDir: string,
    isolatedGeminiDir: string,
  ): void {
    const authFiles: ReadonlyArray<{ src: string; dst: string }> = [
      {
        src: path.join(this.#sourceAgyAppDataDir, "antigravity-oauth-token"),
        dst: path.join(isolatedAgyAppDataDir, "antigravity-oauth-token"),
      },
      {
        src: path.join(this.#sourceGeminiDir, "oauth_creds.json"),
        dst: path.join(isolatedGeminiDir, "oauth_creds.json"),
      },
      {
        src: path.join(this.#sourceGeminiDir, "google_accounts.json"),
        dst: path.join(isolatedGeminiDir, "google_accounts.json"),
      },
    ];
    for (const { src, dst } of authFiles) {
      if (fs.existsSync(src)) {
        fs.copyFileSync(src, dst);
        fs.chmodSync(dst, 0o600);
      }
    }
  }

  #buildAcpSpawnArgs(
    capabilityProfile: CapabilityProfile,
    isolatedGeminiDir?: string,
  ): string[] {
    return this.#kind === "agy"
      ? [
          "acp",
          "--stdio",
          ...(capabilityProfile !== "code-execution" ? ["--sandbox"] : []),
          "--include-default-customizations=false",
          "--app-data-dir",
          "antigravity-cli",
          "--gemini-dir",
          isolatedGeminiDir ?? ".gemini",
          "--process-per-session",
          "--disable-telemetry",
        ]
      : [
          "--acp",
          ...(capabilityProfile !== "code-execution" ? ["--sandbox"] : []),
        ];
  }

  #buildIsolatedAcpEnv(params: {
    readonly isolatedHome: string;
    readonly resolvedPath: string;
    readonly apiKey?: string | undefined;
    readonly adcPath?: string | undefined;
    readonly ledgerMarker?: string | undefined;
  }): NodeJS.ProcessEnv {
    const realHome = this.#sourceHome ?? process.env["HOME"] ?? os.homedir();
    // On macOS, overriding HOME to a directory without Library/Keychains causes
    // Security.framework to display a modal "Keychain Not Found / Reset To Defaults"
    // dialog when agy/gemini touches Keychain. Keep real HOME on darwin and isolate
    // state via --gemini-dir (agy) / GEMINI_CLI_HOME + GEMINI_FORCE_FILE_STORAGE
    // (gemini) and XDG_* directories (ADR 0099).
    const preserveHomeForMacKeychain = this.#platform === "darwin";
    return {
      HOME: preserveHomeForMacKeychain ? realHome : params.isolatedHome,
      PATH: params.resolvedPath || "/usr/local/bin:/usr/bin:/bin",
      LANG: process.env["LANG"] ?? "en_US.UTF-8",
      TERM: process.env["TERM"] ?? "xterm-256color",
      XDG_CONFIG_HOME: path.join(params.isolatedHome, ".config"),
      XDG_DATA_HOME: path.join(params.isolatedHome, ".local", "share"),
      XDG_STATE_HOME: path.join(params.isolatedHome, ".local", "state"),
      XDG_CACHE_HOME: path.join(params.isolatedHome, ".cache"),
      ...(this.#kind === "gemini"
        ? {
            GEMINI_CLI_HOME: params.isolatedHome,
            GEMINI_FORCE_FILE_STORAGE: "true",
          }
        : {}),
      ...(params.ledgerMarker ? { [OE_LEDGER_MARKER]: params.ledgerMarker } : {}),
      ...(params.apiKey ? { GEMINI_API_KEY: params.apiKey } : {}),
      ...(params.adcPath ? { GOOGLE_APPLICATION_CREDENTIALS: params.adcPath } : {}),
    };
  }

  async probe(
    resolvedPath: string,
    overridePath?: string,
  ): Promise<DriverHealth> {
    const auth = this.#inspectAuth();
    const resolved = resolveAcpBinary(this.#kind, resolvedPath, overridePath);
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

      const minSemver = this.#kind === "agy" ? MIN_AGY_SEMVER : MIN_GEMINI_SEMVER;
      const minVersion = this.#kind === "agy" ? MIN_AGY_VERSION : MIN_GEMINI_VERSION;
      const parsed = parseSemver(versionLine);
      if (!parsed || !isSemverAtLeast(parsed, minSemver)) {
        return {
          available: false,
          version: versionLine,
          binaryPath: resolved.binaryPath,
          errorCode: "PROTOCOL_ERROR",
          error: `${this.#kind} CLI version '${versionLine ?? "unknown"}' does not meet minimum supported version >= ${minVersion}`,
          installed: true,
          protocolCompatible: false,
          authenticated: auth.authenticated,
          usable: false,
          authStatus: auth.authStatus,
          authMessage: auth.authMessage,
          discoveryStatus: "unavailable",
        };
      }

      return {
        available: true,
        version: versionLine,
        binaryPath: resolved.binaryPath,
        errorCode: null,
        error: null,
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
    if (
      !health.installed ||
      !health.protocolCompatible ||
      !health.binaryPath ||
      health.authenticated === false
    ) {
      return {
        health: {
          ...health,
          discoveryStatus: "fallback",
        },
        models: fallbackModelsForAcpKind(this.#kind, false),
        defaultModel: "gemini-2.5-pro",
        reasoningLevels: [],
        defaultReasoningEffort: null,
        source: "fallback",
        error: health.error ?? health.authMessage ?? null,
      };
    }

    if (options?.signal?.aborted) {
      return {
        health: { ...health, discoveryStatus: "fallback" },
        models: fallbackModelsForAcpKind(this.#kind, health.usable !== false),
        defaultModel: "gemini-2.5-pro",
        reasoningLevels: [],
        defaultReasoningEffort: null,
        source: "fallback",
        error: `${this.#kind} model discovery cancelled`,
      };
    }

    const timeoutMs = options?.timeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS;
    const tempBase = fs.mkdtempSync(
      path.join(os.tmpdir(), `oe-${this.#kind}-discover-`),
    );
    const isolatedHome = path.join(tempBase, "home");
    const isolatedGeminiDir = path.join(isolatedHome, ".gemini");
    const isolatedAgyAppDataDir = path.join(
      isolatedGeminiDir,
      "antigravity-cli",
    );
    const tempScratchCwd = path.join(tempBase, "cwd");
    let child: ChildProcessWithoutNullStreams | null = null;

    const cleanupProbe = async (): Promise<void> => {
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
        // Ignore temp cleanup errors.
      }
    };

    try {
      fs.mkdirSync(isolatedAgyAppDataDir, { recursive: true, mode: 0o700 });
      fs.mkdirSync(tempScratchCwd, { recursive: true, mode: 0o700 });
      fs.chmodSync(tempBase, 0o700);
      fs.chmodSync(isolatedHome, 0o700);
      fs.chmodSync(isolatedGeminiDir, 0o700);
      fs.chmodSync(isolatedAgyAppDataDir, 0o700);
      fs.chmodSync(tempScratchCwd, 0o700);

      this.#copyAuthFilesToIsolated(isolatedAgyAppDataDir, isolatedGeminiDir);
      const spawnArgs = this.#buildAcpSpawnArgs("folder-read", isolatedGeminiDir);
      const apiKey =
        this.#byokGeminiApiKey ?? process.env["GEMINI_API_KEY"];
      const adcPath =
        this.#byokCredentialsPath ??
        process.env["GOOGLE_APPLICATION_CREDENTIALS"];

      const scrubbedEnv = this.#buildIsolatedAcpEnv({
        isolatedHome,
        resolvedPath,
        apiKey,
        adcPath,
      });

      const spawnChild = spawn(health.binaryPath, spawnArgs, {
        cwd: tempScratchCwd,
        env: scrubbedEnv,
        shell: false,
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
      });
      child = spawnChild;
      spawnChild.stdin.on("error", () => {});

      let failEarly: ((err: Error) => void) | null = null;
      spawnChild.on("error", (err) => {
        failEarly?.(err instanceof Error ? err : new Error(String(err)));
      });
      spawnChild.on("close", (code, sig) => {
        failEarly?.(
          new Error(
            `${this.#kind} ACP discovery process exited (code=${code ?? "null"}, signal=${sig ?? "null"})`,
          ),
        );
      });

      const acpInput = Writable.toWeb(
        spawnChild.stdin,
      ) as unknown as WritableStream<Uint8Array>;
      const acpOutput = Readable.toWeb(
        spawnChild.stdout,
      ) as unknown as ReadableStream<Uint8Array>;
      const stream = ndJsonStream(acpInput, acpOutput);

      const client: Client = {
        requestPermission: async (req) => selectDenyOption(req),
        sessionUpdate: async () => {},
        readTextFile: async () => {
          throw RequestError.methodNotFound("fs/read_text_file");
        },
        writeTextFile: async () => {
          throw RequestError.methodNotFound("fs/write_text_file");
        },
        createTerminal: async () => {
          throw RequestError.methodNotFound("terminal/create");
        },
      };
      const connection = new ClientSideConnection(() => client, stream);

      const sessionResp = await new Promise<unknown>((resolve, reject) => {
        let settled = false;
        const finishReject = (err: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (onAbort) options?.signal?.removeEventListener("abort", onAbort);
          reject(err);
        };
        failEarly = finishReject;
        const onAbort = () => {
          finishReject(new Error(`${this.#kind} discovery cancelled`));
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
            new Error(
              `${this.#kind} ACP model discovery timed out after ${timeoutMs}ms`,
            ),
          );
        }, timeoutMs);

        (async () => {
          const initRes = await connection.initialize({
            protocolVersion: PROTOCOL_VERSION,
            clientInfo: { name: "owneverything-desktop", version: "0.10.0" },
            clientCapabilities: {
              fs: { readTextFile: false, writeTextFile: false },
              terminal: false,
            },
          });
          const advertisedAdditionalDirs = Boolean(
            (
              initRes.agentCapabilities as
                | {
                    readonly sessionCapabilities?: {
                      readonly additionalDirectories?: unknown;
                    };
                  }
                | undefined
            )?.sessionCapabilities?.additionalDirectories,
          );
          this.#syncAdditionalDirectoriesCapability(advertisedAdditionalDirs);
          const created = await connection.newSession({
            cwd: tempScratchCwd,
            mcpServers: [],
          });
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            if (onAbort) {
              options?.signal?.removeEventListener("abort", onAbort);
            }
            resolve(created);
          }
        })().catch((err) => {
          finishReject(err instanceof Error ? err : new Error(String(err)));
        });
      });

      const catalog = extractAcpSessionCatalog(
        sessionResp,
        this.#kind,
        health.usable !== false,
        "live",
      );
      if (catalog.models.length === 0) {
        return {
          health: { ...health, discoveryStatus: "fallback" },
          models: fallbackModelsForAcpKind(this.#kind, health.usable !== false),
          defaultModel: catalog.currentModel ?? "gemini-2.5-pro",
          reasoningLevels: catalog.reasoningLevels,
          defaultReasoningEffort: catalog.currentEffort,
          source: "fallback",
          error: `${this.#kind} ACP session returned no advertised models`,
        };
      }

      return {
        health: {
          ...health,
          discoveryStatus: "live",
        },
        models: catalog.models,
        defaultModel: catalog.currentModel ?? catalog.models[0]!.id,
        reasoningLevels: catalog.reasoningLevels,
        defaultReasoningEffort: catalog.currentEffort,
        source: "live",
        error: null,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isAuthErr = mapAcpErrorCode(err) === "UNAUTHENTICATED";
      return {
        health: {
          ...health,
          ...(isAuthErr
            ? {
                available: health.available,
                authenticated: false,
                usable: false,
                authStatus: "unauthenticated" as const,
                authMessage: msg,
              }
            : {}),
          discoveryStatus: "fallback",
          discoveryError: msg,
        },
        models: fallbackModelsForAcpKind(
          this.#kind,
          !isAuthErr && health.usable !== false,
        ),
        defaultModel: "gemini-2.5-pro",
        reasoningLevels: [],
        defaultReasoningEffort: null,
        source: "fallback",
        error: msg,
      };
    } finally {
      await cleanupProbe();
    }
  }

  async probeUsage(
    resolvedPath: string,
    overridePath?: string,
  ): Promise<AgyUsageReport> {
    if (this.#kind !== "agy") {
      throw makeDriverError(
        "PROTOCOL_ERROR",
        `probeUsage is only supported for 'agy' (current driver: '${this.#kind}')`,
      );
    }
    const health = await this.probe(resolvedPath, overridePath);
    if (!health.available || !health.binaryPath) {
      throw makeDriverError(
        health.errorCode ?? "BINARY_MISSING",
        health.error ?? "agy binary is unavailable",
      );
    }

    const { stdout } = await execFileAsync(
      health.binaryPath,
      ["usage", "--json"],
      {
        timeout: this.#usageTimeoutMs,
        env: {
          PATH: resolvedPath || process.env["PATH"] || "/usr/bin:/bin",
          LANG: process.env["LANG"] ?? "en_US.UTF-8",
          HOME: this.#sourceHome ?? os.homedir(),
        },
      },
    );
    const report = parseAgyUsageJson(stdout);
    this.#latestUsageSnapshot = agyUsageReportToSnapshot(report, this.#kind);
    return report;
  }

  async startOrResumeSession(
    params: StartGeminiAcpSessionParams,
    emit: (event: DriverSessionEvent) => void,
  ): Promise<GeminiAcpSessionHandle> {
    if (params.signal?.aborted) {
      throw makeDriverError("PROTOCOL_ERROR", `${this.#kind} session startup cancelled`);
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
        health.error ?? `${this.#kind} binary is unavailable`,
      );
    }

    const safeSessionId = assertContainedSessionId(params.sessionId, "sessionId");
    const ownedTempBase = params.appDataDir
      ? null
      : fs.mkdtempSync(path.join(os.tmpdir(), `oe-${this.#kind}-session-`));
    const appDataBase = params.appDataDir
      ? path.resolve(params.appDataDir)
      : ownedTempBase!;

    const isolatedHomesRoot = path.join(appDataBase, "isolated-homes", this.#kind);
    fs.mkdirSync(isolatedHomesRoot, { recursive: true, mode: 0o700 });
    fs.chmodSync(isolatedHomesRoot, 0o700);

    const isolatedHome = resolveContainedSubdir(isolatedHomesRoot, safeSessionId);
    const isolatedGeminiDir = path.join(isolatedHome, ".gemini");
    const isolatedAgyAppDataDir = path.join(isolatedGeminiDir, "antigravity-cli");
    fs.mkdirSync(isolatedAgyAppDataDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(isolatedHome, 0o700);
    fs.chmodSync(isolatedGeminiDir, 0o700);
    fs.chmodSync(isolatedAgyAppDataDir, 0o700);

    const cleanupIsolatedHome = () => {
      try {
        fs.rmSync(isolatedHome, { recursive: true, force: true });
      } catch {
        // Ignore cleanup errors.
      }
      if (ownedTempBase) {
        try {
          fs.rmSync(ownedTempBase, { recursive: true, force: true });
        } catch {
          // Ignore cleanup errors.
        }
      }
    };

    try {
      // Copy ONLY auth credential files; never copy global settings.json, MCPs, hooks, or plugins.
      this.#copyAuthFilesToIsolated(isolatedAgyAppDataDir, isolatedGeminiDir);

      const spawnArgs = this.#buildAcpSpawnArgs(
        params.capabilityProfile,
        isolatedGeminiDir,
      );

      // Scrub ambient GEMINI_API_KEY / GOOGLE_APPLICATION_CREDENTIALS in business mode
      // unless explicitly configured via BYOK options.
      const isBusiness = params.capabilityProfile === "business";
      const apiKey = isBusiness
        ? this.#byokGeminiApiKey
        : (this.#byokGeminiApiKey ?? process.env["GEMINI_API_KEY"]);
      const adcPath = isBusiness
        ? this.#byokCredentialsPath
        : (this.#byokCredentialsPath ??
          process.env["GOOGLE_APPLICATION_CREDENTIALS"]);

      const ledgerMarker = generateChildLedgerMarker();
      const scrubbedEnv = this.#buildIsolatedAcpEnv({
        isolatedHome,
        resolvedPath,
        apiKey,
        adcPath,
        ledgerMarker,
      });

      const startedAtMs = Date.now();
      const child = spawn(health.binaryPath, spawnArgs, {
        cwd: params.cwd,
        env: scrubbedEnv,
        shell: false,
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
      });

      let closed = false;
      let childExited = false;
      let remoteSessionId: string | null = params.remoteSessionId ?? null;
      let providerVersion: string | null = health.version;
      let lastTurnUsage: AntigravityTurnUsage | null = null;
      let startupReject: ((err: Error) => void) | null = null;

      let activeTurn: {
        localTurnId: string;
        localApprovalMode: LocalApprovalMode;
        terminated: boolean;
        interruptRequested: boolean;
        hadDelta: boolean;
        receivedFirstResponse: boolean;
        accumulatedText: string;
        answerCharsSincePolicyDenial: number;
        hadExplicitHumanDenial: boolean;
        policyDeniedToolCallIds: Set<string>;
        policyDeniedToolNames: string[];
        autoContinuationAttempted: boolean;
        toolStates: Map<
          string,
          {
            toolName: string;
            canonicalAction?: string;
            inputSummary: Record<string, unknown>;
            startedEmitted: boolean;
            terminalEmitted: boolean;
          }
        >;
        watchdogTimer: ReturnType<typeof setTimeout> | null;
        resolveWaiter?: (() => void) | undefined;
      } | null = null;

      const sessionApprovedKinds = new Set<string>();
      const externalWaitingTurns = new Set<string>();
      const pendingInteractions = new Map<
        string,
        {
          req: RequestPermissionRequest;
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
        if (child.pid && this.#processLedger) {
          void this.#processLedger.markChildExited(child.pid, startedAtMs).catch(() => {});
        }
        for (const [id, waiter] of pendingInteractions.entries()) {
          pendingInteractions.delete(id);
          waiter.reject(
            spawnErr ?? new Error(`${this.#kind} ACP process exited`),
          );
        }
        if (startupReject) {
          const rejectFn = startupReject;
          startupReject = null;
          rejectFn(
            makeDriverError(
              "PROCESS_EXITED",
              spawnErr
                ? `${this.#kind} ACP process spawn error: ${spawnErr.message}`
                : `${this.#kind} ACP process exited during startup (code=${code ?? "null"}, signal=${signal ?? "null"})`,
            ),
          );
        }
        if (!closed) {
          emit({ type: "process_exited", code, signal });
          if (activeTurn && !activeTurn.terminated) {
            const t = activeTurn;
            activeTurn.terminated = true;
            activeTurn.resolveWaiter?.();
            activeTurn = null;
            const stderrMsg = stderrLines.join(" | ");
            emit({
              type: "turn_failed",
              turnId: t.localTurnId,
              errorCode: "PROCESS_EXITED",
              errorMessage:
                spawnErr?.message ||
                stderrMsg ||
                `${this.#kind} ACP process exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "null"})`,
            });
          }
        }
        cleanupIsolatedHome();
      };

      child.stdin.on("error", () => {});
      child.on("error", (err) => {
        finalizeChildExit(null, null, err instanceof Error ? err : new Error(String(err)));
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
            kind: this.#kind,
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
            ? `${this.#kind} ACP process exited during startup`
            : `${this.#kind} session startup cancelled`,
        );
      }

      child.stderr.on("data", (chunk: Buffer) => {
        const text = chunk.toString("utf8").trim();
        if (text) {
          stderrLines.push(text.slice(0, 500));
          if (stderrLines.length > 20) stderrLines.shift();
        }
      });

      let acpCatalog: AcpExtractedCatalog = extractAcpSessionCatalog(
        null,
        this.#kind,
      );
      let appliedModel: string | null = null;
      let appliedEffort: string | null = null;

      const handleSessionUpdate = (notification: SessionNotification): void => {
        const u = notification.update;
        const turn = activeTurn;

        if (u.sessionUpdate === "config_option_update") {
          const uRec = asRecord(u);
          if (Array.isArray(uRec["configOptions"])) {
            acpCatalog = extractAcpSessionCatalog(
              { configOptions: uRec["configOptions"] },
              this.#kind,
            );
            if (acpCatalog.currentModel !== null) {
              appliedModel = acpCatalog.currentModel;
            }
            if (acpCatalog.currentEffort !== null) {
              appliedEffort = acpCatalog.currentEffort;
            }
          }
          return;
        }

        if (u.sessionUpdate === "usage_update") {
          const meta = asRecord(u._meta);
          const agyMeta = asRecord(meta["antigravity"]);
          const turnUsage = asRecord(agyMeta["turnUsage"]);
          if (typeof turnUsage["totalTokens"] === "number") {
            lastTurnUsage = {
              inputTokens:
                typeof turnUsage["inputTokens"] === "number"
                  ? turnUsage["inputTokens"]
                  : 0,
              outputTokens:
                typeof turnUsage["outputTokens"] === "number"
                  ? turnUsage["outputTokens"]
                  : 0,
              cachedReadTokens:
                typeof turnUsage["cachedReadTokens"] === "number"
                  ? turnUsage["cachedReadTokens"]
                  : 0,
              cachedWriteTokens:
                typeof turnUsage["cachedWriteTokens"] === "number"
                  ? turnUsage["cachedWriteTokens"]
                  : 0,
              thoughtTokens:
                typeof turnUsage["thoughtTokens"] === "number"
                  ? turnUsage["thoughtTokens"]
                  : 0,
              totalTokens: turnUsage["totalTokens"],
            };
          }
          return;
        }

        if (!turn || turn.terminated) return;

        switch (u.sessionUpdate) {
          case "agent_message_chunk": {
            turn.receivedFirstResponse = true;
            armTurnWatchdog(turn);
            if (u.content.type === "text" && u.content.text) {
              turn.hadDelta = true;
              turn.accumulatedText += u.content.text;
              turn.answerCharsSincePolicyDenial += u.content.text.trim().length;
              emit({
                type: "assistant_delta",
                turnId: turn.localTurnId,
                delta: u.content.text,
              });
            }
            return;
          }

          case "agent_thought_chunk": {
            turn.receivedFirstResponse = true;
            armTurnWatchdog(turn);
            if (u.content.type === "text" && u.content.text) {
              emit({
                type: "assistant_delta",
                turnId: turn.localTurnId,
                delta: u.content.text,
                reasoning: true,
              });
            }
            return;
          }

          case "plan": {
            turn.receivedFirstResponse = true;
            armTurnWatchdog(turn);
            if (Array.isArray(u.entries) && u.entries.length > 0) {
              const summary = u.entries
                .map((entry) => `[${entry.status}] ${entry.content}`)
                .join("\n");
              emit({
                type: "assistant_delta",
                turnId: turn.localTurnId,
                delta: `${summary}\n`,
                reasoning: true,
              });
            }
            return;
          }

          case "tool_call":
          case "tool_call_update": {
            turn.receivedFirstResponse = true;
            armTurnWatchdog(turn);
            const toolCallId = u.toolCallId;
            const rawInput = asRecord(u.rawInput);
            const serverName =
              typeof rawInput["ServerName"] === "string"
                ? rawInput["ServerName"]
                : typeof rawInput["serverName"] === "string"
                  ? rawInput["serverName"]
                  : null;
            const rawToolName =
              typeof rawInput["ToolName"] === "string"
                ? rawInput["ToolName"]
                : typeof rawInput["toolName"] === "string"
                  ? rawInput["toolName"]
                  : null;

            let state = turn.toolStates.get(toolCallId);
            if (!state) {
              const toolName = rawToolName
                ? serverName
                  ? `${serverName}_${rawToolName}`
                  : rawToolName
                : u.title || "tool";
              state = {
                toolName,
                ...(serverName === "owneverything" && rawToolName
                  ? { canonicalAction: rawToolName }
                  : {}),
                inputSummary:
                  Object.keys(rawInput).length > 0
                    ? rawInput
                    : u.title
                      ? { title: u.title }
                      : {},
                startedEmitted: false,
                terminalEmitted: false,
              };
              turn.toolStates.set(toolCallId, state);
            }

            const acpStatus = u.status;
            if (
              (acpStatus === "pending" || acpStatus === "in_progress" || !acpStatus) &&
              !state.startedEmitted
            ) {
              state.startedEmitted = true;
              emit({
                type: "tool_call",
                turnId: turn.localTurnId,
                toolCallId,
                toolName: state.toolName,
                ...(state.canonicalAction
                  ? { canonicalAction: state.canonicalAction }
                  : {}),
                inputSummary: state.inputSummary,
                status: "started",
              });
            } else if (
              (acpStatus === "completed" || acpStatus === "failed") &&
              !state.terminalEmitted
            ) {
              state.terminalEmitted = true;
              const text = extractToolText(u);
              const isPolicyDenied =
                acpStatus === "failed" &&
                turn.policyDeniedToolCallIds.has(toolCallId);
              const isDenied =
                acpStatus === "failed" &&
                (isPolicyDenied ||
                  (typeof text === "string" &&
                    (text.toLowerCase().includes("user denied permission") ||
                      text.toLowerCase().includes("permission check failed"))));
              // Track policy denials for automatic empty-turn recovery; do NOT treat explicit
              // human rejections as mode restrictions (unless the turn is in business profile
              // where no human prompt occurs and the error text indicates permission denial).
              const shouldRecordPolicyDenial =
                isPolicyDenied ||
                (isDenied && params.capabilityProfile === "business");
              if (
                shouldRecordPolicyDenial &&
                turn.policyDeniedToolNames.length < 10 &&
                !turn.policyDeniedToolNames.includes(state.toolName)
              ) {
                turn.policyDeniedToolNames.push(state.toolName);
              }
              if (shouldRecordPolicyDenial) {
                turn.answerCharsSincePolicyDenial = 0;
              }
              emit({
                type: "tool_call",
                turnId: turn.localTurnId,
                toolCallId,
                toolName: state.toolName,
                ...(state.canonicalAction
                  ? { canonicalAction: state.canonicalAction }
                  : {}),
                inputSummary: state.inputSummary,
                status:
                  acpStatus === "completed"
                    ? "succeeded"
                    : isDenied
                      ? "denied"
                      : "failed",
                ...(acpStatus === "completed" && text !== undefined
                  ? { output: text }
                  : {}),
                ...(acpStatus === "failed"
                  ? { error: text ?? "Tool execution failed" }
                  : {}),
              });
            }
            return;
          }
        }
      };

      const allowedWriteRoots =
        params.writableRoots && params.writableRoots.length > 0
          ? params.writableRoots
          : [params.cwd];
      const allowedReadRoots =
        params.readableRoots && params.readableRoots.length > 0
          ? Array.from(new Set([...allowedWriteRoots, ...params.readableRoots]))
          : allowedWriteRoots;

      const policyDenyPermissionForTurn = (
        req: RequestPermissionRequest,
      ): RequestPermissionResponse => {
        const tcId = req.toolCall?.toolCallId;
        if (activeTurn && !activeTurn.terminated) {
          if (typeof tcId === "string" && tcId.trim()) {
            activeTurn.policyDeniedToolCallIds.add(tcId);
          }
          // Always record the policy-denied tool name immediately so empty-turn
          // recovery still triggers even when the provider omits tool_call or
          // tool_call_update notifications before returning stopReason="end_turn".
          const existingTool =
            typeof tcId === "string" && tcId.trim()
              ? activeTurn.toolStates.get(tcId)
              : undefined;
          const name =
            existingTool?.toolName ||
            req.toolCall?.title ||
            req.toolCall?.kind ||
            (typeof tcId === "string" && tcId.trim() ? tcId : "local_tool");
          if (
            activeTurn.policyDeniedToolNames.length < 10 &&
            !activeTurn.policyDeniedToolNames.includes(name)
          ) {
            activeTurn.policyDeniedToolNames.push(name);
          }
          activeTurn.answerCharsSincePolicyDenial = 0;
        }
        return selectDenyOption(req);
      };

      const handlePermissionRequest = async (
        req: RequestPermissionRequest,
      ): Promise<RequestPermissionResponse> => {
        const profile = params.capabilityProfile;
        const kind = req.toolCall?.kind;

        if (profile === "business") {
          if (isOwnEverythingMcpPermission(req)) {
            return selectAllowOnceOption(req);
          }
          return policyDenyPermissionForTurn(req);
        }

        if (profile === "folder-read") {
          if (isOwnEverythingMcpPermission(req)) {
            return selectAllowOnceOption(req);
          }
          if (
            (kind === "read" || kind === "search") &&
            areToolLocationsContained(req, params.cwd, allowedReadRoots)
          ) {
            return selectAllowOnceOption(req);
          }
          return policyDenyPermissionForTurn(req);
        }

        if (profile === "folder-write") {
          if (isOwnEverythingMcpPermission(req)) {
            return selectAllowOnceOption(req);
          }
          if (kind === "execute" || kind === "fetch") {
            return policyDenyPermissionForTurn(req);
          }
          if (kind === "read" || kind === "search") {
            return areToolLocationsContained(req, params.cwd, allowedReadRoots)
              ? selectAllowOnceOption(req)
              : policyDenyPermissionForTurn(req);
          }
          if (!areToolLocationsContained(req, params.cwd, allowedWriteRoots)) {
            return policyDenyPermissionForTurn(req);
          }
          if (hasDotGitToolLocation(req, params.cwd, allowedWriteRoots)) {
            return policyDenyPermissionForTurn(req);
          }
          const currentTurn = activeTurn;
          if (!currentTurn || currentTurn.terminated) {
            return policyDenyPermissionForTurn(req);
          }
          if (
            currentTurn.localApprovalMode === "accept-edits" ||
            (typeof kind === "string" && sessionApprovedKinds.has(kind))
          ) {
            return selectAllowOnceOption(req);
          }
        } else {
          // code-execution
          if (isOwnEverythingMcpPermission(req)) {
            return selectAllowOnceOption(req);
          }
          if (
            (kind === "read" || kind === "search") &&
            areToolLocationsContained(req, params.cwd, allowedReadRoots)
          ) {
            return selectAllowOnceOption(req);
          }
          const isNonExecuteFsTool =
            kind !== "execute" &&
            kind !== "fetch" &&
            (kind === "edit" ||
              kind === "delete" ||
              kind === "move" ||
              (req.toolCall?.locations?.length ?? 0) > 0);
          if (isNonExecuteFsTool) {
            const fsContainedNonGit =
              areToolLocationsContained(req, params.cwd, allowedWriteRoots) &&
              !hasDotGitToolLocation(req, params.cwd, allowedWriteRoots);
            if (!fsContainedNonGit) {
              return policyDenyPermissionForTurn(req);
            }
            const currentTurn = activeTurn;
            if (!currentTurn || currentTurn.terminated) {
              return policyDenyPermissionForTurn(req);
            }
            if (
              currentTurn.localApprovalMode === "accept-edits" ||
              currentTurn.localApprovalMode === "full-access" ||
              (typeof kind === "string" && sessionApprovedKinds.has(kind))
            ) {
              return selectAllowOnceOption(req);
            }
          } else {
            const currentTurn = activeTurn;
            if (!currentTurn || currentTurn.terminated) {
              return policyDenyPermissionForTurn(req);
            }
            if (kind === "execute" && currentTurn.localApprovalMode === "full-access") {
              return selectAllowOnceOption(req);
            }
          }
        }

        const turn = activeTurn;
        if (!turn || turn.terminated) {
          return selectDenyOption(req);
        }

        const interactionId = `acp-perm-${randomUUID()}`;
        const resolution = await new Promise<DriverInteractionResolution>(
          (resolve, reject) => {
            pendingInteractions.set(interactionId, { req, resolve, reject });
            clearTurnWatchdog(turn);
            emit({
              type: "interaction_requested",
              turnId: turn.localTurnId,
              interactionId,
              kind: "provider_permission",
              title: req.toolCall?.title || "Allow provider action?",
              payload: {
                sessionId: req.sessionId,
                toolCall: req.toolCall,
                options: req.options,
              },
            });
          },
        ).catch(() => null);
        if (pendingInteractions.size === 0 && activeTurn === turn && !turn.terminated) {
          armTurnWatchdog(turn);
        }

        if (resolution?.decision === "approve") {
          const scope = resolution.input?.["scope"];
          const allowAlways = scope === "session" || scope === "always";
          if (
            allowAlways &&
            kind &&
            kind !== "execute" &&
            kind !== "other" &&
            !isOwnEverythingMcpPermission(req)
          ) {
            sessionApprovedKinds.add(kind);
          }
          return selectAllowOption(req, allowAlways);
        }
        // Explicit user denial: do NOT record as a policy/mode restriction,
        // and suppress policy auto-continuation for this turn.
        if (activeTurn && !activeTurn.terminated) {
          activeTurn.hadExplicitHumanDenial = true;
        }
        return selectDenyOption(req);
      };

      const rejectDisabledCapability = (method: string): never => {
        throw RequestError.methodNotFound(method);
      };

      const clientImpl: Client = {
        requestPermission: handlePermissionRequest,
        sessionUpdate: async (notification) => {
          handleSessionUpdate(notification);
        },
        readTextFile: async () => rejectDisabledCapability("fs/read_text_file"),
        writeTextFile: async () => rejectDisabledCapability("fs/write_text_file"),
        createTerminal: async () => rejectDisabledCapability("terminal/create"),
        terminalOutput: async () => rejectDisabledCapability("terminal/output"),
        releaseTerminal: async () => rejectDisabledCapability("terminal/release"),
        waitForTerminalExit: async () =>
          rejectDisabledCapability("terminal/wait_for_exit"),
        killTerminal: async () => rejectDisabledCapability("terminal/kill"),
      };

      const stream = ndJsonStream(
        Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
        Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
      );
      const connection = new ClientSideConnection(() => clientImpl, stream);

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
            errorMessage: `${this.#kind} ACP turn timed out waiting for ${kindLabel}`,
          });
          if (remoteSessionId) {
            void connection
              .cancel({ sessionId: remoteSessionId })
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

      const withStartupDeadline = async <T>(
        op: Promise<T>,
        label: string,
      ): Promise<T> => {
        if (params.signal?.aborted) {
          throw makeDriverError(
            "PROTOCOL_ERROR",
            `${this.#kind} session startup cancelled`,
          );
        }
        if (childExited) {
          throw makeDriverError(
            "PROCESS_EXITED",
            `${this.#kind} ACP process exited during ${label}`,
          );
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        let onAbort: (() => void) | undefined;
        try {
          return await new Promise<T>((resolve, reject) => {
            startupReject = reject;
            onAbort = () => {
              reject(
                makeDriverError(
                  "PROTOCOL_ERROR",
                  `${this.#kind} session startup cancelled`,
                ),
              );
            };
            params.signal?.addEventListener("abort", onAbort, { once: true });
            timer = setTimeout(() => {
              reject(
                makeDriverError(
                  "PROTOCOL_ERROR",
                  `${this.#kind} ACP ${label} timed out after ${this.#initTimeoutMs}ms`,
                ),
              );
            }, this.#initTimeoutMs);
            timer.unref?.();
            op.then(resolve, reject);
          });
        } finally {
          startupReject = null;
          if (timer) clearTimeout(timer);
          if (onAbort) params.signal?.removeEventListener("abort", onAbort);
        }
      };

      const fallbackSummary =
        typeof params.fallbackHistorySummary === "string" &&
        params.fallbackHistorySummary.trim().length > 0
          ? params.fallbackHistorySummary.trim()
          : null;
      let pendingFallbackHistorySummary: string | null = fallbackSummary;

      const applyModelAndEffort = async (
        targetModel: string | null,
        targetEffort: string | null,
      ): Promise<void> => {
        if (!remoteSessionId) return;

        if (targetModel && targetModel !== appliedModel) {
          if (
            acpCatalog.hasExplicitModelList &&
            !acpCatalog.availableModels.some((m) => m.value === targetModel)
          ) {
            throw makeDriverError(
              "PROTOCOL_ERROR",
              `${this.#kind} ACP does not advertise requested model '${targetModel}'`,
            );
          }
          if (acpCatalog.modelConfigId) {
            try {
              const optRes = await connection.setSessionConfigOption({
                sessionId: remoteSessionId,
                configId: acpCatalog.modelConfigId,
                value: targetModel,
              });
              const updatedRec = asRecord(optRes);
              if (Array.isArray(updatedRec["configOptions"])) {
                acpCatalog = extractAcpSessionCatalog(
                  { configOptions: updatedRec["configOptions"] },
                  this.#kind,
                );
                if (
                  acpCatalog.currentModel !== null &&
                  acpCatalog.currentModel !== targetModel
                ) {
                  throw makeDriverError(
                    "PROTOCOL_ERROR",
                    `${this.#kind} ACP rejected model selection '${targetModel}' (retained '${acpCatalog.currentModel}')`,
                  );
                }
                appliedModel = acpCatalog.currentModel ?? targetModel;
                appliedEffort = acpCatalog.currentEffort ?? null;
              } else {
                appliedModel = targetModel;
                appliedEffort = null;
              }
            } catch (optErr) {
              if (
                optErr &&
                typeof optErr === "object" &&
                (optErr as { code?: unknown }).code === "PROTOCOL_ERROR"
              ) {
                throw optErr;
              }
              throw makeDriverError(
                "PROTOCOL_ERROR",
                `${this.#kind} ACP setSessionConfigOption failed for model '${targetModel}': ${
                  optErr instanceof Error ? optErr.message : String(optErr)
                }`,
              );
            }
          } else {
            try {
              const setRes = await connection.request("session/set_model", {
                sessionId: remoteSessionId,
                modelId: targetModel,
              });
              const updatedRec = asRecord(setRes);
              if (Array.isArray(updatedRec["configOptions"])) {
                acpCatalog = extractAcpSessionCatalog(
                  { configOptions: updatedRec["configOptions"] },
                  this.#kind,
                );
                if (
                  acpCatalog.currentModel !== null &&
                  acpCatalog.currentModel !== targetModel
                ) {
                  throw makeDriverError(
                    "PROTOCOL_ERROR",
                    `${this.#kind} ACP rejected model selection '${targetModel}' (retained '${acpCatalog.currentModel}')`,
                  );
                }
                appliedModel = acpCatalog.currentModel ?? targetModel;
                appliedEffort = acpCatalog.currentEffort ?? null;
              } else {
                const modelsRec = asRecord(updatedRec["models"]);
                const reportedModelId =
                  typeof updatedRec["modelId"] === "string" &&
                  updatedRec["modelId"].trim()
                    ? updatedRec["modelId"]
                    : typeof updatedRec["currentModelId"] === "string" &&
                        updatedRec["currentModelId"].trim()
                      ? updatedRec["currentModelId"]
                      : typeof modelsRec["currentModelId"] === "string" &&
                          modelsRec["currentModelId"].trim()
                        ? modelsRec["currentModelId"]
                        : null;
                if (reportedModelId !== null && reportedModelId !== targetModel) {
                  throw makeDriverError(
                    "PROTOCOL_ERROR",
                    `${this.#kind} ACP rejected model selection '${targetModel}' (retained '${reportedModelId}')`,
                  );
                }
                appliedModel = targetModel;
                appliedEffort = null;
              }
            } catch (setErr) {
              if (
                setErr &&
                typeof setErr === "object" &&
                (setErr as { code?: unknown }).code === "PROTOCOL_ERROR"
              ) {
                throw setErr;
              }
              throw makeDriverError(
                "PROTOCOL_ERROR",
                `${this.#kind} ACP session/set_model failed for model '${targetModel}': ${
                  setErr instanceof Error ? setErr.message : String(setErr)
                }`,
              );
            }
          }
        }

        if (targetEffort) {
          if (!acpCatalog.effortConfigId) {
            throw makeDriverError(
              "PROTOCOL_ERROR",
              `${this.#kind} ACP does not support reasoning effort selection (requested '${targetEffort}')`,
            );
          }
          const normalized = targetEffort.toLowerCase();
          const matched = acpCatalog.availableEfforts.find(
            (e) =>
              e.value === targetEffort ||
              e.value.toLowerCase() === normalized ||
              e.name.toLowerCase() === normalized,
          );
          if (!matched) {
            throw makeDriverError(
              "PROTOCOL_ERROR",
              `${this.#kind} ACP does not advertise requested reasoning effort '${targetEffort}'`,
            );
          }
          if (matched.value !== appliedEffort) {
            try {
              const optRes = await connection.setSessionConfigOption({
                sessionId: remoteSessionId,
                configId: acpCatalog.effortConfigId,
                value: matched.value,
              });
              const updatedRec = asRecord(optRes);
              if (Array.isArray(updatedRec["configOptions"])) {
                acpCatalog = extractAcpSessionCatalog(
                  { configOptions: updatedRec["configOptions"] },
                  this.#kind,
                );
                if (
                  acpCatalog.currentEffort !== null &&
                  acpCatalog.currentEffort !== matched.value &&
                  acpCatalog.currentEffort.toLowerCase() !==
                    matched.value.toLowerCase()
                ) {
                  throw makeDriverError(
                    "PROTOCOL_ERROR",
                    `${this.#kind} ACP did not apply requested reasoning effort '${matched.value}' (reported '${acpCatalog.currentEffort}')`,
                  );
                }
                appliedEffort = acpCatalog.currentEffort ?? matched.value;
              } else {
                appliedEffort = matched.value;
              }
            } catch (optErr) {
              if (
                optErr &&
                typeof optErr === "object" &&
                (optErr as { code?: unknown }).code === "PROTOCOL_ERROR"
              ) {
                throw optErr;
              }
              throw makeDriverError(
                "PROTOCOL_ERROR",
                `${this.#kind} ACP setSessionConfigOption failed for effort '${targetEffort}': ${
                  optErr instanceof Error ? optErr.message : String(optErr)
                }`,
              );
            }
          }
        }
      };

      try {
        const initRes = await withStartupDeadline(
          connection.initialize({
            protocolVersion: PROTOCOL_VERSION,
            clientInfo: { name: "owneverything-desktop", version: "0.10.0" },
            clientCapabilities: {
              fs: { readTextFile: false, writeTextFile: false },
              terminal: false,
            },
          }),
          "initialize",
        );
        if (initRes.agentInfo?.version) {
          const minSemver = this.#kind === "agy" ? MIN_AGY_SEMVER : MIN_GEMINI_SEMVER;
          const minVersion = this.#kind === "agy" ? MIN_AGY_VERSION : MIN_GEMINI_VERSION;
          const semver = parseSemver(initRes.agentInfo.version);
          if (semver && !isSemverAtLeast(semver, minSemver)) {
            throw makeDriverError(
              "PROTOCOL_ERROR",
              `${this.#kind} ACP server version '${initRes.agentInfo.version}' is below minimum ${minVersion}`,
            );
          }
          providerVersion = initRes.agentInfo.version;
        }

        const mcpServers: McpServer[] =
          params.gatewayUrl && params.gatewayToken && params.gatewayToken.trim()
            ? [
                {
                  type: "http",
                  name: "owneverything",
                  url: params.gatewayUrl,
                  headers: [
                    {
                      name: "Authorization",
                      value: `Bearer ${params.gatewayToken}`,
                    },
                  ],
                },
              ]
            : [];

        const resolvedCwd = path.resolve(params.cwd);
        const extraAcpDirs = Array.from(
          new Set([
            ...(params.writableRoots ?? []),
            ...(params.readableRoots ?? []),
          ]),
        ).filter(
          (r) =>
            typeof r === "string" &&
            r.trim().length > 0 &&
            !isPathContainedWithin(path.resolve(r), resolvedCwd),
        );
        const supportsAdditionalDirs = Boolean(
          (
            initRes.agentCapabilities as
              | {
                  readonly sessionCapabilities?: {
                    readonly additionalDirectories?: unknown;
                  };
                }
              | undefined
          )?.sessionCapabilities?.additionalDirectories,
        );
        this.#syncAdditionalDirectoriesCapability(supportsAdditionalDirs);
        if (extraAcpDirs.length > 0 && !supportsAdditionalDirs) {
          throw makeDriverError(
            "MULTI_ROOT_REQUIRES_WORKTREE",
            `${this.#kind} ACP agent does not advertise sessionCapabilities.additionalDirectories for scattered multi-root checkouts; switch to isolated Git worktrees`,
          );
        }
        const supportsAgySystemPromptAppend = Boolean(
          asRecord(
            asRecord(asRecord(initRes.agentCapabilities)["_meta"])["antigravity"],
          )["systemPrompt"] &&
            asRecord(
              asRecord(
                asRecord(asRecord(initRes.agentCapabilities)["_meta"])[
                  "antigravity"
                ],
              )["systemPrompt"],
            )["append"],
        );
        const trimmedSystemPromptAppend =
          typeof params.systemPromptAppend === "string" &&
          params.systemPromptAppend.trim().length > 0
            ? params.systemPromptAppend.trim()
            : null;
        const extraSessionFields = {
          ...(extraAcpDirs.length > 0 && supportsAdditionalDirs
            ? { additionalDirectories: extraAcpDirs }
            : {}),
          ...(supportsAgySystemPromptAppend && trimmedSystemPromptAppend
            ? {
                _meta: {
                  antigravity: {
                    systemPrompt: { append: trimmedSystemPromptAppend },
                  },
                },
              }
            : {}),
        };

        let initialSessionResp: unknown = null;
        if (params.remoteSessionId) {
          if (initRes.agentCapabilities?.loadSession) {
            try {
              initialSessionResp = await withStartupDeadline(
                connection.loadSession({
                  sessionId: params.remoteSessionId,
                  cwd: params.cwd,
                  mcpServers,
                  ...extraSessionFields,
                }),
                "loadSession",
              );
              remoteSessionId = params.remoteSessionId;
            } catch (resumeErr) {
              if (params.signal?.aborted) {
                throw resumeErr;
              }
              if (!fallbackSummary) {
                throw makeDriverError(
                  "RESUME_FAILED",
                  `${this.#kind} ACP loadSession failed for '${params.remoteSessionId}': ${
                    resumeErr instanceof Error ? resumeErr.message : String(resumeErr)
                  }`,
                );
              }
              const created = await withStartupDeadline(
                connection.newSession({
                  cwd: params.cwd,
                  mcpServers,
                  ...extraSessionFields,
                }),
                "newSession",
              );
              initialSessionResp = created;
              remoteSessionId = created.sessionId;
            }
          } else if (!fallbackSummary) {
            throw makeDriverError(
              "RESUME_FAILED",
              `${this.#kind} ACP agent does not advertise loadSession capability for resuming '${params.remoteSessionId}'`,
            );
          } else {
            const created = await withStartupDeadline(
              connection.newSession({
                cwd: params.cwd,
                mcpServers,
                ...extraSessionFields,
              }),
              "newSession",
            );
            initialSessionResp = created;
            remoteSessionId = created.sessionId;
          }
        } else {
          const created = await withStartupDeadline(
            connection.newSession({
              cwd: params.cwd,
              mcpServers,
              ...extraSessionFields,
            }),
            "newSession",
          );
          initialSessionResp = created;
          remoteSessionId = created.sessionId;
        }

        acpCatalog = extractAcpSessionCatalog(initialSessionResp, this.#kind);
        appliedModel = acpCatalog.currentModel;
        appliedEffort = acpCatalog.currentEffort;

        await withStartupDeadline(
          applyModelAndEffort(params.model ?? null, params.effort ?? null),
          "applyModelAndEffort",
        );

        emit({
          type: "session_updated",
          remoteSessionId,
          providerVersion,
        });
      } catch (err) {
        closed = true;
        await terminateProcess();
        cleanupIsolatedHome();
        const mappedCode =
          err &&
          typeof err === "object" &&
          typeof (err as { code?: unknown }).code === "string"
            ? ((err as { code: AcpDriverErrorCode }).code)
            : mapAcpErrorCode(err);
        throw makeDriverError(
          mappedCode,
          err instanceof Error ? err.message : String(err),
        );
      }

      const handle: GeminiAcpSessionHandle = {
        sessionId: params.sessionId,
        get remoteSessionId() {
          return remoteSessionId;
        },
        get providerVersion() {
          return providerVersion;
        },
        get lastTurnUsage() {
          return lastTurnUsage;
        },
        sendTurn: async (input: DriverTurnInput) => {
          if (closed || childExited || !remoteSessionId) {
            throw makeDriverError(
              "PROCESS_EXITED",
              `${this.#kind} ACP session is closed or not initialized`,
            );
          }

          const desiredModel =
            input.model !== undefined ? input.model : appliedModel;
          const desiredEffort =
            input.effort !== undefined ? input.effort : appliedEffort;
          if (input.signal?.aborted) {
            emit({
              type: "turn_interrupted",
              turnId: input.turnId,
              reason: "cancelled",
            });
            return { accepted: true as const };
          }
          await applyModelAndEffort(desiredModel, desiredEffort);
          if (input.signal?.aborted) {
            emit({
              type: "turn_interrupted",
              turnId: input.turnId,
              reason: "cancelled",
            });
            return { accepted: true as const };
          }

          const turnState = {
            localTurnId: input.turnId,
            localApprovalMode:
              input.executionPolicy.localApprovalMode ?? "standard",
            terminated: false,
            interruptRequested: Boolean(input.signal?.aborted),
            hadDelta: false,
            receivedFirstResponse: false,
            accumulatedText: "",
            answerCharsSincePolicyDenial: 0,
            hadExplicitHumanDenial: false,
            policyDeniedToolCallIds: new Set<string>(),
            policyDeniedToolNames: [] as string[],
            autoContinuationAttempted: false,
            toolStates: new Map(),
            watchdogTimer: null as ReturnType<typeof setTimeout> | null,
            resolveWaiter: undefined as (() => void) | undefined,
          };
          const onTurnSignalAbort = () => {
            turnState.interruptRequested = true;
          };
          if (input.signal && !input.signal.aborted) {
            input.signal.addEventListener("abort", onTurnSignalAbort, {
              once: true,
            });
          }
          const cleanupTurnSignal = () => {
            input.signal?.removeEventListener("abort", onTurnSignalAbort);
          };
          activeTurn = turnState;
          emit({ type: "turn_started", turnId: input.turnId });
          armTurnWatchdog(turnState);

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
          );
          const promptBlocks: ContentBlock[] = [
            { type: "text", text: effectivePrompt },
          ];
          for (const bin of attachmentBundle.binaryAttachments) {
            if (bin.kind === "image") {
              promptBlocks.push({
                type: "image",
                data: bin.base64,
                mimeType: bin.mimeType,
              });
            } else {
              promptBlocks.push({
                type: "resource",
                resource: {
                  uri: `attachment://${encodeURIComponent(bin.id)}/${encodeURIComponent(bin.name)}`,
                  mimeType: bin.mimeType,
                  blob: bin.base64,
                },
              });
            }
          }
          pendingFallbackHistorySummary = null;

          const runPromptAttempt = (blocks: ContentBlock[]): void => {
            if (!remoteSessionId) return;
            if (turnState.interruptRequested || input.signal?.aborted) {
              clearTurnWatchdog(turnState);
              cleanupTurnSignal();
              if (!turnState.terminated) {
                turnState.terminated = true;
                turnState.resolveWaiter?.();
                if (activeTurn === turnState) {
                  activeTurn = null;
                }
                emit({
                  type: "turn_interrupted",
                  turnId: input.turnId,
                  reason: "cancelled",
                });
              }
              return;
            }
            void connection
              .prompt({
                sessionId: remoteSessionId,
                prompt: blocks,
              })
              .then((promptRes) => {
                clearTurnWatchdog(turnState);
                if (turnState.terminated) return;

                if (
                  promptRes.stopReason === "cancelled" ||
                  turnState.interruptRequested ||
                  Boolean(input.signal?.aborted)
                ) {
                  cleanupTurnSignal();
                  turnState.terminated = true;
                  turnState.resolveWaiter?.();
                  if (activeTurn === turnState) {
                    activeTurn = null;
                  }
                  emit({
                    type: "turn_interrupted",
                    turnId: input.turnId,
                    reason: "cancelled",
                  });
                  return;
                }

                // agy 1.6.x terminates session/prompt immediately with stopReason="end_turn"
                // and empty output when any tool permission request is denied (reject_once).
                // Automatically issue at most one continuation nudge on the same session for
                // policy-blocked tools so the model can answer using allowed tools (such as
                // owneverything MCP). Never auto-continue after an interrupt or explicit human deny.
                const hasEmptyAnswerAfterPolicyDenial =
                  !turnState.hadExplicitHumanDenial &&
                  turnState.policyDeniedToolNames.length > 0 &&
                  turnState.answerCharsSincePolicyDenial === 0;
                if (
                  hasEmptyAnswerAfterPolicyDenial &&
                  !turnState.autoContinuationAttempted &&
                  !turnState.interruptRequested &&
                  !input.signal?.aborted &&
                  !closed &&
                  !childExited &&
                  remoteSessionId
                ) {
                  turnState.autoContinuationAttempted = true;
                  const blockedSummary = turnState.policyDeniedToolNames
                    .slice(0, 3)
                    .map((name) => `"${name.slice(0, 80)}"`)
                    .join(", ");
                  const continuationText =
                    `Your previous local tool call (${blockedSummary}) was blocked because this thread is running in "${params.capabilityProfile}" mode. ` +
                    `Do not retry local shell commands or disallowed local filesystem tools. ` +
                    `Continue directly and answer the user's request using the allowed tools (such as the owneverything MCP tools) and any results already gathered.`;
                  armTurnWatchdog(turnState);
                  runPromptAttempt([{ type: "text", text: continuationText }]);
                  return;
                }

                cleanupTurnSignal();
                turnState.terminated = true;
                turnState.resolveWaiter?.();
                if (activeTurn === turnState) {
                  activeTurn = null;
                }

                if (hasEmptyAnswerAfterPolicyDenial) {
                  const blockedSummary = turnState.policyDeniedToolNames
                    .slice(0, 3)
                    .join(", ");
                  emit({
                    type: "turn_failed",
                    turnId: input.turnId,
                    errorCode: "POLICY_DENIED",
                    errorMessage: `The agent stopped without replying after local tool execution (${blockedSummary}) was blocked in ${params.capabilityProfile} mode.`,
                  });
                  return;
                }

                emit({
                  type: "turn_completed",
                  turnId: input.turnId,
                  ...(turnState.accumulatedText
                    ? { finalText: turnState.accumulatedText }
                    : {}),
                });
              })
              .catch((err) => {
                clearTurnWatchdog(turnState);
                cleanupTurnSignal();
                if (turnState.terminated) return;
                turnState.terminated = true;
                turnState.resolveWaiter?.();
                if (activeTurn === turnState) {
                  activeTurn = null;
                }
                emit({
                  type: "turn_failed",
                  turnId: input.turnId,
                  errorCode: mapAcpErrorCode(err),
                  errorMessage: err instanceof Error ? err.message : String(err),
                });
              });
          };

          runPromptAttempt(promptBlocks);

          return { accepted: true as const };
        },

        interrupt: async () => {
          const current = activeTurn;
          if (!current || current.terminated || !remoteSessionId) return;
          current.interruptRequested = true;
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

          void connection
            .cancel({ sessionId: remoteSessionId })
            .catch(() => {});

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
              `No pending ${this.#kind} ACP interaction found: ${interactionId}`,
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
          if (closed || childExited || !remoteSessionId) {
            return false;
          }
          if (
            (selection.model === null && appliedModel !== null) ||
            (selection.effort === null && appliedEffort !== null)
          ) {
            return false;
          }
          await applyModelAndEffort(selection.model, selection.effort);
          return true;
        },

        close: async () => {
          if (closed) return;
          closed = true;
          clearTurnWatchdog();
          for (const [id, waiter] of pendingInteractions.entries()) {
            pendingInteractions.delete(id);
            waiter.reject(new Error(`${this.#kind} ACP session closed`));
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
            ? `${this.#kind} ACP process exited before session registration`
            : `${this.#kind} session startup cancelled`,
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
                kind: this.#kind,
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
