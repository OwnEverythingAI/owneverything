import {
  type ChildProcessWithoutNullStreams,
  execFile,
  spawn,
} from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  type CanUseTool,
  type Options as ClaudeSdkOptions,
  type McpServerConfig,
  type ModelInfo,
  type PermissionResult,
  type Query,
  type SDKMessage,
  type SDKRateLimitInfo,
  type SDKUserMessage,
  type SpawnOptions,
  type SpawnedProcess,
  query as sdkQuery,
} from "@anthropic-ai/claude-agent-sdk";
import {
  generateChildLedgerMarker,
  OE_LEDGER_MARKER,
  type ProcessLedger,
} from "../process-ledger.ts";
import {
  type SemverTuple,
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
const DEFAULT_DISCOVERY_TIMEOUT_MS = 8_000;
const DEFAULT_FIRST_RESPONSE_TIMEOUT_MS = 45_000;
const DEFAULT_INACTIVITY_TIMEOUT_MS = 120_000;
const PROCESS_KILL_GRACE_MS = 1_500;

export type ClaudeEffortLevel = "low" | "medium" | "high" | "xhigh" | "max";
type ClaudeFlagSettingsEffortArg = Parameters<Query["applyFlagSettings"]>[0];

export function normalizeClaudeEffort(
  raw: string | null | undefined,
): ClaudeEffortLevel | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  if (
    trimmed === "low" ||
    trimmed === "medium" ||
    trimmed === "high" ||
    trimmed === "xhigh" ||
    trimmed === "max"
  ) {
    return trimmed;
  }
  return null;
}

const EFFORT_LABELS: Readonly<Record<string, string>> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
};

function mapClaudeEffortOptions(
  levels: readonly string[],
  defaultEffort: string | null = null,
): readonly DriverReasoningEffortOption[] {
  return levels.map((v) => ({
    value: v,
    label: EFFORT_LABELS[v] ?? v,
    ...(defaultEffort === v ? { isDefault: true } : {}),
  }));
}

export const CLAUDE_DEFAULT_REASONING_EFFORTS: readonly DriverReasoningEffortOption[] =
  [
    { value: "low", label: "Low" },
    { value: "medium", label: "Medium", isDefault: true },
    { value: "high", label: "High" },
    { value: "xhigh", label: "Extra High" },
    { value: "max", label: "Max" },
  ];

// Keep the CLI alias as the selection ID so saved choices follow CLI updates.
export function claudeModelLabel(model: ModelInfo): string {
  const id = model.resolvedModel ?? model.value;
  const match =
    /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(\[1m\])?$/.exec(id);
  const is1m =
    Boolean(match?.[4]) ||
    /\[1m\]$/i.test(id) ||
    /\[1m\]$/i.test(model.value) ||
    /\b1m\b/i.test(model.displayName ?? "");
  let version: string | undefined;
  if (match) {
    const [, family = "", major, minor] = match;
    const name = family.charAt(0).toUpperCase() + family.slice(1);
    version = `${name} ${major}${minor ? "." + minor : ""}`;
  } else {
    // Older CLI builds may include the version only in the description.
    version = model.description?.match(
      /^(?:Use the default model \(currently )?([A-Z][a-z]+ \d+(?:\.\d+)?)\b/,
    )?.[1];
  }
  if (!version) return model.displayName || model.value;
  // Avoid nested parentheses in Default (...) so ModelPicker's tag splitter
  // keeps the full version tag intact.
  if (model.value === "default") {
    return `Default (${version}${is1m ? " 1M" : ""})`;
  }
  return `Claude ${version}${is1m ? " (1M)" : ""}`;
}

export const FALLBACK_CLAUDE_MODELS: readonly DriverModelOption[] = [
  {
    id: "claude-sonnet-4-6",
    provider: "claude",
    label: "Claude Sonnet 4.6",
    ready: true,
    description: "Balanced Claude model for daily coding and reasoning",
    isDefault: true,
    supportsEffort: true,
    supportedReasoningEfforts: mapClaudeEffortOptions(
      ["low", "medium", "high"],
      "medium",
    ),
    defaultReasoningEffort: "medium",
    source: "fallback",
  },
  {
    id: "claude-opus-4-6",
    provider: "claude",
    label: "Claude Opus 4.6",
    ready: true,
    description: "Highest-capability Claude model for complex engineering tasks",
    supportsEffort: true,
    supportedReasoningEfforts: mapClaudeEffortOptions(
      ["low", "medium", "high", "max"],
      "high",
    ),
    defaultReasoningEffort: "high",
    source: "fallback",
  },
  {
    id: "claude-haiku-4-5",
    provider: "claude",
    label: "Claude Haiku 4.5",
    ready: true,
    description: "Fast lightweight Claude model",
    supportsEffort: false,
    source: "fallback",
  },
];

export const MIN_CLAUDE_VERSION = "2.1.326";
export const MAX_CLAUDE_VERSION_EXCLUSIVE = "3.0.0";

const MIN_CLAUDE_SEMVER = parseSemver(MIN_CLAUDE_VERSION)!;
const MAX_CLAUDE_SEMVER_EXCLUSIVE = parseSemver(MAX_CLAUDE_VERSION_EXCLUSIVE)!;

export const CLAUDE_BUSINESS_DISALLOWED_TOOLS: readonly string[] = [
  "Bash",
  "PowerShell",
  "Read",
  "Edit",
  "Write",
  "MultiEdit",
  "Glob",
  "Grep",
  "WebFetch",
  "WebSearch",
  "Agent",
  "Task",
  "NotebookEdit",
  "TodoWrite",
];

export const CLAUDE_FOLDER_WRITE_DISALLOWED_TOOLS: readonly string[] = [
  "Bash",
  "PowerShell",
  "WebFetch",
  "WebSearch",
  "Agent",
  "Task",
];

export const CLAUDE_FOLDER_WRITE_TOOLS = new Set([
  "Edit",
  "Write",
  "MultiEdit",
  "NotebookEdit",
]);

/**
 * Empirically verified on Claude Code CLI 2.1.341 (`mcpServersDelivery: "initialize"`):
 * HTTP MCP servers delivered in the `initialize` control handshake carry
 * `options.mcpServer = { name: "owneverything", source: "dynamic" }`.
 */
export const VERIFIED_CLAUDE_INITIALIZE_MCP_SOURCE = "dynamic";

export function isClaudeVersionSupported(
  version: SemverTuple,
  allowUnverifiedVersion = false,
): boolean {
  if (!isSemverAtLeast(version, MIN_CLAUDE_SEMVER)) {
    return false;
  }
  const envAllow =
    process.env["OWNEVERYTHING_ALLOW_UNVERIFIED_CLAUDE"] === "1";
  if (
    !allowUnverifiedVersion &&
    !envAllow &&
    isSemverAtLeast(version, MAX_CLAUDE_SEMVER_EXCLUSIVE)
  ) {
    return false;
  }
  return true;
}

export type ClaudeQueryFn = (params: {
  prompt: string | AsyncIterable<SDKUserMessage>;
  options?: ClaudeSdkOptions;
}) => Query;

export interface ClaudeDriverOptions {
  readonly processLedger?: ProcessLedger;
  readonly sessionPool?: SessionPool;
  readonly workspaceConnectionId?: string;
  readonly sourceHome?: string;
  readonly appDataDir?: string;
  readonly platform?: NodeJS.Platform;
  readonly interruptGraceMs?: number;
  readonly probeTimeoutMs?: number;
  readonly firstResponseTimeoutMs?: number;
  readonly inactivityTimeoutMs?: number;
  readonly supportedProfiles?: readonly CapabilityProfile[];
  readonly allowUnverifiedVersion?: boolean;
  readonly queryFn?: ClaudeQueryFn;
}

function makeDriverError(
  code: DriverErrorCode,
  message: string,
): Error & { code: DriverErrorCode } {
  const err = new Error(message) as Error & { code: DriverErrorCode };
  err.code = code;
  return err;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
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

export function resolveClaudeBinary(
  resolvedPath: string,
  overridePath?: string,
): { readonly binaryPath: string } | { readonly error: string } {
  if (overridePath !== undefined && overridePath.trim() !== "") {
    const trimmed = overridePath.trim();
    if (trimmed.includes("\0")) {
      return { error: "Invalid claude binary override path: NUL byte" };
    }
    if (!path.isAbsolute(trimmed)) {
      return {
        error: `Claude binary override must be an absolute path: ${trimmed}`,
      };
    }
    if (trimmed.split(/[/\\]+/).some((seg) => seg === "..")) {
      return {
        error: `Claude binary override must not contain '..': ${trimmed}`,
      };
    }
    try {
      const canonical = fs.realpathSync(trimmed);
      if (!isExecutableFile(canonical)) {
        return {
          error: `Claude binary override is not executable: ${canonical}`,
        };
      }
      return { binaryPath: canonical };
    } catch (err) {
      return {
        error: `Claude binary override not found at '${trimmed}': ${
          err instanceof Error ? err.message : String(err)
        }`,
      };
    }
  }

  const binaryName = exeName("claude");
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

const CLAUDE_ENV_ALLOWED_PREFIXES = [
  "LC_",
  "XDG_",
  "CLAUDE_",
  "ANTHROPIC_",
];

const CLAUDE_ENV_ALLOWED_EXACT = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "TERM",
  "TMPDIR",
  "TEMP",
  "TMP",
  "NO_COLOR",
  "FORCE_COLOR",
  "COLORTERM",
  "SSH_AUTH_SOCK",
]);

const CLAUDE_ENV_FORBIDDEN_PREFIXES = [
  "OWNEVERYTHING_",
  "PG",
  "STRIPE_",
  "OPENAI_",
  "GEMINI_",
  "GOOGLE_",
  "AWS_SECRET",
  "AWS_SESSION",
  "DATABASE_URL",
];

export function scrubClaudeSpawnEnv(
  rawEnv: Readonly<Record<string, string | undefined>>,
  options: {
    readonly resolvedPath: string;
    readonly ledgerMarker: string;
    readonly sourceHome?: string | undefined;
    readonly capabilityProfile?: CapabilityProfile;
  },
): NodeJS.ProcessEnv {
  const scrubbed: NodeJS.ProcessEnv = {
    PATH: options.resolvedPath || rawEnv["PATH"] || "/usr/local/bin:/usr/bin:/bin",
    HOME: options.sourceHome ?? rawEnv["HOME"] ?? os.homedir(),
    LANG: rawEnv["LANG"] ?? "en_US.UTF-8",
    TERM: rawEnv["TERM"] ?? "xterm-256color",
    [OE_LEDGER_MARKER]: options.ledgerMarker,
  };

  for (const [key, val] of Object.entries(rawEnv)) {
    if (val === undefined) continue;
    if (key === OE_LEDGER_MARKER) continue;
    if (key === "SSH_AUTH_SOCK" && options.capabilityProfile === "business") {
      continue;
    }
    if (CLAUDE_ENV_FORBIDDEN_PREFIXES.some((prefix) => key.startsWith(prefix))) {
      continue;
    }
    if (
      CLAUDE_ENV_ALLOWED_EXACT.has(key) ||
      CLAUDE_ENV_ALLOWED_PREFIXES.some((prefix) => key.startsWith(prefix))
    ) {
      if (key === "PATH" || key === "HOME") continue;
      scrubbed[key] = val;
    }
  }

  return scrubbed;
}

const CLAUDE_DISCOVERY_ENV_EXACT = new Set([
  "LANG",
  "TERM",
  "TZ",
  "NO_COLOR",
  "FORCE_COLOR",
  "COLORTERM",
  "TMPDIR",
  "TEMP",
  "TMP",
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
]);

export function buildClaudeDiscoveryEnv(
  rawEnv: Readonly<Record<string, string | undefined>>,
  options: {
    readonly resolvedPath: string;
    readonly ledgerMarker: string;
    readonly isolatedTempHome: string;
    readonly isolatedClaudeDir?: string;
    readonly sourceHome?: string;
    readonly platform?: NodeJS.Platform;
  },
): NodeJS.ProcessEnv {
  const platform = options.platform ?? process.platform;
  const preserveHomeForMacKeychain = platform === "darwin";
  const isolatedTempHome = options.isolatedTempHome;
  const isolatedClaudeDir =
    options.isolatedClaudeDir ?? path.join(isolatedTempHome, ".claude");
  const realHome = options.sourceHome ?? rawEnv["HOME"] ?? os.homedir();

  // On macOS, Claude Code stores OAuth credentials in the macOS Keychain keyed by
  // default config dir; overriding HOME or CLAUDE_CONFIG_DIR breaks Keychain lookup
  // and can trigger "Keychain Not Found" modals. Mirror session HOME/USER/LOGNAME
  // while retaining strict discovery allowlisting and isolated XDG_* dirs (ADR 0099).
  const env: NodeJS.ProcessEnv = {
    PATH: options.resolvedPath || rawEnv["PATH"] || "/usr/local/bin:/usr/bin:/bin",
    HOME: preserveHomeForMacKeychain ? realHome : isolatedTempHome,
    LANG: rawEnv["LANG"] ?? "en_US.UTF-8",
    TERM: rawEnv["TERM"] ?? "xterm-256color",
    XDG_CONFIG_HOME: path.join(isolatedTempHome, ".config"),
    XDG_DATA_HOME: path.join(isolatedTempHome, ".local", "share"),
    XDG_STATE_HOME: path.join(isolatedTempHome, ".local", "state"),
    XDG_CACHE_HOME: path.join(isolatedTempHome, ".cache"),
    ...(preserveHomeForMacKeychain
      ? {
          ...(rawEnv["USER"] !== undefined ? { USER: rawEnv["USER"] } : {}),
          ...(rawEnv["LOGNAME"] !== undefined
            ? { LOGNAME: rawEnv["LOGNAME"] }
            : {}),
        }
      : { CLAUDE_CONFIG_DIR: isolatedClaudeDir }),
    [OE_LEDGER_MARKER]: options.ledgerMarker,
  };

  for (const [key, val] of Object.entries(rawEnv)) {
    if (val === undefined) continue;
    if (key === OE_LEDGER_MARKER) continue;
    if (
      key === "PATH" ||
      key === "HOME" ||
      key === "USER" ||
      key === "LOGNAME" ||
      key === "CLAUDE_CONFIG_DIR" ||
      key.startsWith("XDG_")
    ) {
      continue;
    }
    if (key.startsWith("LC_") || CLAUDE_DISCOVERY_ENV_EXACT.has(key)) {
      env[key] = val;
    }
  }

  return env;
}

const CLAUDE_DISCOVERY_SAFE_CONFIG_KEYS = [
  "oauthAccount",
  "userID",
  "hasCompletedOnboarding",
  "lastOnboardingVersion",
] as const;

export function sanitizeClaudeDiscoveryConfig(
  rawJson: string,
): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const src = parsed as Record<string, unknown>;
  const sanitized: Record<string, unknown> = {};
  for (const key of CLAUDE_DISCOVERY_SAFE_CONFIG_KEYS) {
    if (
      Object.prototype.hasOwnProperty.call(src, key) &&
      src[key] !== undefined
    ) {
      sanitized[key] = src[key];
    }
  }
  return sanitized;
}

export function buildClaudeProfileSdkOptions(
  capabilityProfile: CapabilityProfile,
  _hasMcpServer: boolean,
): Pick<
  ClaudeSdkOptions,
  | "tools"
  | "disallowedTools"
  | "allowedTools"
  | "settingSources"
  | "strictMcpConfig"
  | "permissionMode"
  | "extraArgs"
> {
  switch (capabilityProfile) {
    case "business":
      return {
        tools: [],
        disallowedTools: [...CLAUDE_BUSINESS_DISALLOWED_TOOLS],
        allowedTools: [],
        settingSources: [],
        strictMcpConfig: true,
        permissionMode: "default",
        extraArgs: { restricted: null },
      };
    case "folder-read":
      return {
        tools: ["Read", "Glob", "Grep"],
        disallowedTools: [
          ...CLAUDE_FOLDER_WRITE_DISALLOWED_TOOLS,
          "Edit",
          "Write",
          "MultiEdit",
          "NotebookEdit",
        ],
        allowedTools: [],
        settingSources: [],
        strictMcpConfig: true,
        permissionMode: "default",
      };
    case "folder-write":
      return {
        tools: ["Read", "Glob", "Grep", "Edit", "Write", "MultiEdit", "NotebookEdit"],
        disallowedTools: [...CLAUDE_FOLDER_WRITE_DISALLOWED_TOOLS],
        allowedTools: [],
        settingSources: [],
        strictMcpConfig: true,
        permissionMode: "default",
      };
    case "code-execution":
      return {
        tools: { type: "preset", preset: "claude_code" },
        allowedTools: [],
        settingSources: [],
        strictMcpConfig: true,
        permissionMode: "default",
      };
  }
}

function isOwnEverythingMcpToolCall(
  toolName: string,
  options: Parameters<CanUseTool>[2],
  hasMcpServer = true,
): boolean {
  if (!hasMcpServer) {
    return false;
  }
  if (!toolName.startsWith("mcp__owneverything__")) {
    return false;
  }
  if (!options.mcpServer) {
    return false;
  }
  return (
    options.mcpServer.name === "owneverything" &&
    options.mcpServer.source === VERIFIED_CLAUDE_INITIALIZE_MCP_SOURCE
  );
}

function isPatternSafeForFolderScope(pattern: unknown): boolean {
  if (pattern === undefined || pattern === null) return true;
  if (typeof pattern !== "string") return false;
  if (pattern.includes("\0")) return false;
  if (pattern.startsWith("/") || pattern.startsWith("~")) return false;
  if (pattern.split(/[/\\]+/).some((seg) => seg === "..")) return false;
  return true;
}

function isReadOnlyFolderToolContained(
  toolName: string,
  input: Record<string, unknown>,
  options: Parameters<CanUseTool>[2],
  cwd: string,
  allowedReadRoots?: readonly string[],
): boolean {
  if (options.blockedPath) {
    return false;
  }
  const effectiveReadRoots =
    allowedReadRoots && allowedReadRoots.length > 0 ? allowedReadRoots : [cwd];
  if (toolName === "Read") {
    const target =
      typeof input["file_path"] === "string"
        ? input["file_path"]
        : typeof input["path"] === "string"
          ? input["path"]
          : null;
    if (!target) return false;
    return isTargetContainedInAllowedRoots(target, cwd, effectiveReadRoots);
  }
  if (toolName === "Glob" || toolName === "Grep") {
    if (!isPatternSafeForFolderScope(input["pattern"])) {
      return false;
    }
    const targetPath = input["path"];
    if (targetPath === undefined || targetPath === null || targetPath === "") {
      return true;
    }
    if (typeof targetPath !== "string") return false;
    return isTargetContainedInAllowedRoots(targetPath, cwd, effectiveReadRoots);
  }
  return false;
}

function extractToolFilePath(input: Record<string, unknown>): string | undefined {
  for (const key of ["file_path", "path", "notebook_path", "target_file"]) {
    const val = input[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val;
    }
  }
  return undefined;
}

function isWriteFolderToolContained(
  toolName: string,
  input: Record<string, unknown>,
  options: Parameters<CanUseTool>[2],
  cwd: string,
  allowedWriteRoots?: readonly string[],
): boolean {
  if (options.blockedPath || !CLAUDE_FOLDER_WRITE_TOOLS.has(toolName)) {
    return false;
  }
  const target = extractToolFilePath(input);
  if (!target) return false;
  const effectiveWriteRoots =
    allowedWriteRoots && allowedWriteRoots.length > 0
      ? allowedWriteRoots
      : [cwd];
  if (isTargetInsideAnyDotGit(target, cwd, effectiveWriteRoots)) {
    return false;
  }
  return isTargetContainedInAllowedRoots(target, cwd, effectiveWriteRoots);
}

export async function evaluateClaudeCanUseTool(params: {
  readonly capabilityProfile: CapabilityProfile;
  readonly localApprovalMode?: LocalApprovalMode;
  readonly cwd: string;
  readonly writableRoots?: readonly string[];
  readonly readableRoots?: readonly string[];
  readonly toolName: string;
  readonly input: Record<string, unknown>;
  readonly options: Parameters<CanUseTool>[2];
  readonly hasMcpServer?: boolean;
  readonly sessionApprovedEditTools?: Set<string>;
  readonly requestInteraction?: (
    req: {
      readonly toolName: string;
      readonly title: string;
      readonly payload: Record<string, unknown>;
      readonly signal: AbortSignal;
    },
  ) => Promise<DriverInteractionResolution>;
}): Promise<PermissionResult> {
  const { capabilityProfile, cwd, toolName, input, options } = params;
  const allowedWriteRoots =
    params.writableRoots && params.writableRoots.length > 0
      ? params.writableRoots
      : [cwd];
  const allowedReadRoots =
    params.readableRoots && params.readableRoots.length > 0
      ? Array.from(new Set([...allowedWriteRoots, ...params.readableRoots]))
      : allowedWriteRoots;
  const hasMcpServer = params.hasMcpServer ?? true;
  const mode = params.localApprovalMode ?? "standard";

  if (isOwnEverythingMcpToolCall(toolName, options, hasMcpServer)) {
    return { behavior: "allow", toolUseID: options.toolUseID };
  }

  if (capabilityProfile === "business") {
    return {
      behavior: "deny",
      message: "Built-in and external tools are disabled in business profile",
      toolUseID: options.toolUseID,
    };
  }

  if (capabilityProfile === "folder-read") {
    if (
      isReadOnlyFolderToolContained(
        toolName,
        input,
        options,
        cwd,
        allowedReadRoots,
      )
    ) {
      return { behavior: "allow", toolUseID: options.toolUseID };
    }
    return {
      behavior: "deny",
      message: `Tool '${toolName}' or out-of-scope path is denied in folder-read profile`,
      toolUseID: options.toolUseID,
    };
  }

  if (
    isReadOnlyFolderToolContained(
      toolName,
      input,
      options,
      cwd,
      allowedReadRoots,
    )
  ) {
    return { behavior: "allow", toolUseID: options.toolUseID };
  }

  if (
    capabilityProfile === "folder-write" &&
    !isWriteFolderToolContained(
      toolName,
      input,
      options,
      cwd,
      allowedWriteRoots,
    )
  ) {
    return {
      behavior: "deny",
      message: `Tool '${toolName}' or out-of-folder path is denied in folder-write profile`,
      toolUseID: options.toolUseID,
    };
  }

  if (
    capabilityProfile === "code-execution" &&
    (toolName === "Read" || toolName === "Glob" || toolName === "Grep")
  ) {
    return {
      behavior: "deny",
      message: `Tool '${toolName}' targeting out-of-folder path is denied`,
      toolUseID: options.toolUseID,
    };
  }

  if (
    capabilityProfile === "code-execution" &&
    CLAUDE_FOLDER_WRITE_TOOLS.has(toolName) &&
    !isWriteFolderToolContained(
      toolName,
      input,
      options,
      cwd,
      allowedWriteRoots,
    )
  ) {
    return {
      behavior: "deny",
      message: `Tool '${toolName}' targeting .git/ or out-of-folder path is denied`,
      toolUseID: options.toolUseID,
    };
  }

  if (
    CLAUDE_FOLDER_WRITE_TOOLS.has(toolName) &&
    isWriteFolderToolContained(
      toolName,
      input,
      options,
      cwd,
      allowedWriteRoots,
    ) &&
    (mode === "accept-edits" ||
      (capabilityProfile === "code-execution" && mode === "full-access") ||
      params.sessionApprovedEditTools?.has(toolName))
  ) {
    return { behavior: "allow", toolUseID: options.toolUseID };
  }

  if (
    capabilityProfile === "code-execution" &&
    mode === "full-access" &&
    (toolName === "Bash" || toolName === "PowerShell")
  ) {
    return { behavior: "allow", toolUseID: options.toolUseID };
  }

  if (!params.requestInteraction) {
    return {
      behavior: "deny",
      message: `Interactive confirmation required for '${toolName}'`,
      toolUseID: options.toolUseID,
    };
  }

  const filePath = extractToolFilePath(input);
  const command =
    (toolName === "Bash" || toolName === "PowerShell") &&
    typeof input["command"] === "string"
      ? input["command"].slice(0, 500)
      : undefined;
  const pattern =
    typeof input["pattern"] === "string" ? input["pattern"] : undefined;
  const reason = options.decisionReason ?? options.title;
  const title =
    options.title ??
    (command
      ? `Run ${toolName}: ${command.slice(0, 120)}`
      : filePath
        ? `${toolName} ${filePath}`
        : pattern
          ? `${toolName} (${pattern})`
          : `Allow ${toolName}`);

  const res = await params.requestInteraction({
    toolName,
    title,
    payload: {
      toolName,
      cwd,
      ...(command !== undefined ? { command } : {}),
      ...(filePath !== undefined ? { filePath } : {}),
      ...(pattern !== undefined ? { pattern } : {}),
      ...(reason !== undefined ? { reason, summary: reason } : {}),
      ...(options.blockedPath ? { blockedPath: options.blockedPath } : {}),
      ...(options.decisionReason
        ? { decisionReason: options.decisionReason }
        : {}),
      ...(options.displayName ? { displayName: options.displayName } : {}),
      inputSummary: input,
      input,
    },
    signal: options.signal,
  });

  if (res.decision === "approve") {
    if (res.input?.["scope"] === "session") {
      if (
        CLAUDE_FOLDER_WRITE_TOOLS.has(toolName) &&
        isWriteFolderToolContained(
          toolName,
          input,
          options,
          cwd,
          allowedWriteRoots,
        )
      ) {
        params.sessionApprovedEditTools?.add(toolName);
      }
      if (options.suggestions && !options.suppressAlwaysAllowRule) {
        const sessionScopedPermissions = options.suggestions.map((suggestion) => ({
          ...suggestion,
          destination: "session" as const,
        }));
        return {
          behavior: "allow",
          updatedPermissions: sessionScopedPermissions,
          toolUseID: options.toolUseID,
        };
      }
    }
    return { behavior: "allow", toolUseID: options.toolUseID };
  }

  return {
    behavior: "deny",
    message: res.note ?? "Denied by user",
    toolUseID: options.toolUseID,
  };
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

function normalizeEpochTimestampIso(raw: number | undefined): string | null {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
    return null;
  }
  const ms = raw < 1_000_000_000_000 ? raw * 1000 : raw;
  return new Date(ms).toISOString();
}

function formatRateLimitLabel(rateLimitType: string | undefined): string {
  switch (rateLimitType) {
    case "five_hour":
      return "5-hour window";
    case "seven_day":
      return "7-day window";
    case "seven_day_opus":
      return "7-day Opus";
    case "seven_day_sonnet":
      return "7-day Sonnet";
    case "seven_day_overage_included":
      return "7-day included overage";
    case "overage":
      return "Overage";
    default:
      return rateLimitType ? rateLimitType : "Usage limit";
  }
}

function classifyClaudeError(params: {
  readonly messages: readonly string[];
  readonly apiErrorStatus?: number | null;
  readonly lastRateLimitStatus?: SDKRateLimitInfo["status"] | null;
  readonly authError?: string | null;
  readonly assistantError?: string | null;
  readonly attemptingResume: boolean;
  readonly hadOutput: boolean;
  readonly unexpectedProcessExit?: boolean;
}): { readonly errorCode: DriverErrorCode; readonly errorMessage: string } {
  const combined = [
    ...(params.authError ? [params.authError] : []),
    ...(params.assistantError ? [params.assistantError] : []),
    ...params.messages,
  ]
    .filter((s) => typeof s === "string" && s.trim().length > 0)
    .join(" | ");
  const lower = combined.toLowerCase();

  if (
    params.assistantError === "authentication_failed" ||
    params.apiErrorStatus === 401 ||
    lower.includes("authentication_failed") ||
    lower.includes("not logged in") ||
    lower.includes("unauthorized") ||
    lower.includes("invalid api key") ||
    lower.includes("please run /login") ||
    Boolean(params.authError)
  ) {
    return {
      errorCode: "UNAUTHENTICATED",
      errorMessage:
        combined ||
        "Sign in to Claude Code (run 'claude auth login') or configure an API key.",
    };
  }

  if (
    params.apiErrorStatus === 429 ||
    params.assistantError === "rate_limit" ||
    params.lastRateLimitStatus === "rejected" ||
    lower.includes("rate limit") ||
    lower.includes("rate_limit") ||
    lower.includes("429") ||
    lower.includes("credits_required") ||
    lower.includes("usage limit")
  ) {
    return {
      errorCode: "RATE_LIMITED",
      errorMessage: combined || "Claude rate limit exceeded",
    };
  }

  if (
    params.apiErrorStatus === 503 ||
    params.apiErrorStatus === 529 ||
    params.assistantError === "server_error" ||
    lower.includes("overloaded") ||
    lower.includes("529")
  ) {
    return {
      errorCode: "OVERLOADED",
      errorMessage: combined || "Claude service temporarily overloaded",
    };
  }

  if (
    params.attemptingResume &&
    !params.hadOutput &&
    (lower.includes("no conversation found") ||
      lower.includes("session not found") ||
      lower.includes("session_not_found") ||
      lower.includes("could not resume") ||
      lower.includes("invalid session") ||
      lower.includes("invalid resume") ||
      lower.includes("session does not exist"))
  ) {
    return {
      errorCode: "RESUME_FAILED",
      errorMessage: combined || "Failed to resume Claude session",
    };
  }

  if (params.unexpectedProcessExit) {
    return {
      errorCode: "PROCESS_EXITED",
      errorMessage: combined || "Claude Code process exited unexpectedly",
    };
  }

  return {
    errorCode: "PROTOCOL_ERROR",
    errorMessage: combined || "Claude Code turn failed",
  };
}

class AsyncUserMessageQueue implements AsyncIterable<SDKUserMessage> {
  readonly #buffer: SDKUserMessage[] = [];
  readonly #waiters: Array<(res: IteratorResult<SDKUserMessage>) => void> = [];
  #ended = false;

  push(msg: SDKUserMessage): void {
    if (this.#ended) {
      throw makeDriverError("PROCESS_EXITED", "Claude message stream ended");
    }
    const waiter = this.#waiters.shift();
    if (waiter) {
      waiter({ value: msg, done: false });
    } else {
      this.#buffer.push(msg);
    }
  }

  end(): void {
    if (this.#ended) return;
    this.#ended = true;
    while (this.#waiters.length > 0) {
      const waiter = this.#waiters.shift()!;
      waiter({ value: undefined, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        if (this.#buffer.length > 0) {
          return Promise.resolve({ value: this.#buffer.shift()!, done: false });
        }
        if (this.#ended) {
          return Promise.resolve({ value: undefined, done: true });
        }
        return new Promise<IteratorResult<SDKUserMessage>>((resolve) => {
          this.#waiters.push(resolve);
        });
      },
    };
  }
}

export class ClaudeCodeDriver implements ProviderDriver {
  readonly capabilities: DriverCapabilities;
  readonly #processLedger?: ProcessLedger | undefined;
  readonly #sessionPool?: SessionPool | undefined;
  readonly #workspaceConnectionId: string;
  readonly #sourceHome?: string | undefined;
  readonly #appDataDir?: string | undefined;
  readonly #platform: NodeJS.Platform;
  readonly #interruptGraceMs: number;
  readonly #probeTimeoutMs: number;
  readonly #firstResponseTimeoutMs: number;
  readonly #inactivityTimeoutMs: number;
  readonly #allowUnverifiedVersion: boolean;
  readonly #queryFn: ClaudeQueryFn;
  #latestUsageSnapshot: ProviderUsageSnapshot | null = null;
  readonly #rateLimitWindows = new Map<string, ProviderUsageWindow>();

  constructor(options: ClaudeDriverOptions = {}) {
    this.capabilities = {
      id: "claude",
      displayName: "Claude Code",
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
      shellSandboxEnforced: false,
      streaming: true,
      durableResume: true,
      cooperativeInterrupt: true,
      steerWhileRunning: false,
      compaction: false,
      supportsMcpHttp: true,
      supportsEffort: true,
      defaultModel: "claude-sonnet-4-6",
      defaultReasoningEffort: "medium",
      supportedReasoningEfforts: CLAUDE_DEFAULT_REASONING_EFFORTS,
      discoverySource: "fallback",
      models: FALLBACK_CLAUDE_MODELS,
    };
    this.#processLedger = options.processLedger;
    this.#sessionPool = options.sessionPool;
    this.#workspaceConnectionId = options.workspaceConnectionId ?? "local";
    this.#sourceHome = options.sourceHome;
    this.#appDataDir = options.appDataDir;
    this.#platform = options.platform ?? process.platform;
    this.#interruptGraceMs =
      options.interruptGraceMs ?? DEFAULT_INTERRUPT_GRACE_MS;
    this.#probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    this.#firstResponseTimeoutMs =
      options.firstResponseTimeoutMs ?? DEFAULT_FIRST_RESPONSE_TIMEOUT_MS;
    this.#inactivityTimeoutMs =
      options.inactivityTimeoutMs ?? DEFAULT_INACTIVITY_TIMEOUT_MS;
    this.#allowUnverifiedVersion = options.allowUnverifiedVersion ?? false;
    this.#queryFn = options.queryFn ?? sdkQuery;
  }

  getUsageSnapshot(): ProviderUsageSnapshot | null {
    return this.#latestUsageSnapshot;
  }

  #inspectLocalAuthHints(): {
    readonly hasApiKey: boolean;
    readonly hasCredentialsFile: boolean;
    readonly hasConfigJson: boolean;
    readonly authenticated: boolean;
    readonly authStatus: DriverAuthStatus;
    readonly authMessage: string | null;
  } {
    const home = this.#sourceHome ?? os.homedir();
    const hasApiKey = Boolean(
      process.env["ANTHROPIC_API_KEY"] &&
        process.env["ANTHROPIC_API_KEY"].trim(),
    );
    const hasCredentialsFile = fs.existsSync(
      path.join(home, ".claude", ".credentials.json"),
    );
    const hasConfigJson = fs.existsSync(path.join(home, ".claude.json"));
    const authenticated = hasApiKey || hasCredentialsFile || hasConfigJson;
    return {
      hasApiKey,
      hasCredentialsFile,
      hasConfigJson,
      authenticated,
      authStatus: authenticated ? "authenticated" : "unknown",
      authMessage: authenticated
        ? null
        : "Sign in with Claude Code (`claude auth login`) or set ANTHROPIC_API_KEY.",
    };
  }

  async probe(
    resolvedPath: string,
    overridePath?: string,
  ): Promise<DriverHealth> {
    const localAuth = this.#inspectLocalAuthHints();
    const resolved = resolveClaudeBinary(resolvedPath, overridePath);
    if ("error" in resolved) {
      return {
        available: false,
        version: null,
        binaryPath: overridePath ?? null,
        errorCode: "BINARY_MISSING",
        error: resolved.error,
        installed: false,
        protocolCompatible: false,
        authenticated: localAuth.authenticated,
        usable: false,
        authStatus: localAuth.authenticated ? "unknown" : "unauthenticated",
        authMessage: localAuth.authMessage,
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
      if (!parsed || !isClaudeVersionSupported(parsed, this.#allowUnverifiedVersion)) {
        return {
          available: false,
          version: versionLine,
          binaryPath: resolved.binaryPath,
          errorCode: "PROTOCOL_ERROR",
          error: `Claude Code version '${versionLine ?? "unknown"}' is outside supported range (>= ${MIN_CLAUDE_VERSION}, < ${MAX_CLAUDE_VERSION_EXCLUSIVE})`,
          installed: true,
          protocolCompatible: false,
          authenticated: localAuth.authenticated,
          usable: false,
          authStatus: localAuth.authStatus,
          authMessage: localAuth.authMessage,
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
        authenticated: localAuth.authenticated,
        usable: localAuth.authenticated,
        authStatus: localAuth.authStatus,
        authMessage: localAuth.authMessage,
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
        authenticated: localAuth.authenticated,
        usable: false,
        authStatus: localAuth.authStatus,
        authMessage: localAuth.authMessage,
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
    const localAuth = this.#inspectLocalAuthHints();
    if (!health.installed || !health.protocolCompatible || !health.binaryPath) {
      return {
        health: {
          ...health,
          discoveryStatus: "fallback",
        },
        models: FALLBACK_CLAUDE_MODELS.map((m) => ({
          ...m,
          ready: false,
          source: "fallback",
        })),
        defaultModel: "claude-sonnet-4-6",
        reasoningLevels: CLAUDE_DEFAULT_REASONING_EFFORTS,
        defaultReasoningEffort: "medium",
        source: "fallback",
        error: health.error ?? null,
      };
    }

    if (options?.signal?.aborted) {
      return {
        health: { ...health, discoveryStatus: "fallback" },
        models: FALLBACK_CLAUDE_MODELS,
        defaultModel: "claude-sonnet-4-6",
        reasoningLevels: CLAUDE_DEFAULT_REASONING_EFFORTS,
        defaultReasoningEffort: "medium",
        source: "fallback",
        error: "Claude Code model discovery cancelled",
      };
    }

    const timeoutMs = options?.timeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS;
    const tempBase = fs.mkdtempSync(
      path.join(os.tmpdir(), "oe-claude-discover-"),
    );
    const isolatedTempHome = path.join(tempBase, "home");
    const preserveHomeForMacKeychain = this.#platform === "darwin";
    // On macOS (real HOME), use a stable empty discovery cwd under appDataDir so
    // Claude Code does not accumulate unbounded per-cwd entries in ~/.claude.json.
    const discoveryCwd =
      preserveHomeForMacKeychain && this.#appDataDir
        ? path.join(path.resolve(this.#appDataDir), "discovery", "claude-cwd")
        : path.join(tempBase, "cwd");
    const spawnedChildren = new Set<ChildProcessWithoutNullStreams>();
    const queue = new AsyncUserMessageQueue();
    const abortController = new AbortController();
    let probeQuery: Query | null = null;

    const cleanupProbe = async (): Promise<void> => {
      queue.end();
      abortController.abort();
      try {
        probeQuery?.close();
      } catch {
        // Ignore close errors.
      }
      for (const child of Array.from(spawnedChildren)) {
        if (child.exitCode === null && !child.killed) {
          await new Promise<void>((resolve) => {
            const onExit = () => {
              clearTimeout(killTimer);
              resolve();
            };
            child.once("exit", onExit);
            signalProcessGroup(child, "SIGTERM");
            const killTimer = setTimeout(() => {
              if (child.exitCode === null) {
                signalProcessGroup(child, "SIGKILL");
              }
              child.removeListener("exit", onExit);
              resolve();
            }, PROCESS_KILL_GRACE_MS);
            killTimer.unref?.();
          });
        }
      }
      spawnedChildren.clear();
      try {
        fs.rmSync(tempBase, { recursive: true, force: true });
      } catch {
        // Ignore temp cleanup errors.
      }
    };

    try {
      const isolatedClaudeDir = path.join(isolatedTempHome, ".claude");
      fs.mkdirSync(isolatedClaudeDir, { recursive: true, mode: 0o700 });
      fs.mkdirSync(discoveryCwd, { recursive: true, mode: 0o700 });
      fs.chmodSync(tempBase, 0o700);
      fs.chmodSync(isolatedTempHome, 0o700);
      fs.chmodSync(isolatedClaudeDir, 0o700);
      fs.chmodSync(discoveryCwd, 0o700);

      // Copy ONLY auth credential files per ADR 0092 when using an isolated home
      // (non-macOS); exclude hooks, MCPs, plugins, and ambient settings.
      const sourceHome = this.#sourceHome ?? os.homedir();
      if (!preserveHomeForMacKeychain) {
        const credsSrc = path.join(sourceHome, ".claude", ".credentials.json");
        if (fs.existsSync(credsSrc)) {
          const credsDst = path.join(isolatedClaudeDir, ".credentials.json");
          fs.copyFileSync(credsSrc, credsDst);
          fs.chmodSync(credsDst, 0o600);
        }
        const configSrc = path.join(sourceHome, ".claude.json");
        if (fs.existsSync(configSrc)) {
          try {
            const rawConfig = fs.readFileSync(configSrc, "utf8");
            const sanitizedConfig = sanitizeClaudeDiscoveryConfig(rawConfig);
            if (sanitizedConfig !== null) {
              const configDst = path.join(isolatedTempHome, ".claude.json");
              fs.writeFileSync(configDst, JSON.stringify(sanitizedConfig), {
                encoding: "utf8",
                mode: 0o600,
              });
              fs.chmodSync(configDst, 0o600);
            }
          } catch {
            // Ignore unreadable .claude.json during isolated discovery.
          }
        }
      }

      const spawnClaudeCodeProcess = (
        spawnOpts: SpawnOptions,
      ): SpawnedProcess => {
        const ledgerMarker = generateChildLedgerMarker();
        const env = buildClaudeDiscoveryEnv(spawnOpts.env, {
          resolvedPath,
          ledgerMarker,
          isolatedTempHome,
          isolatedClaudeDir,
          sourceHome,
          platform: this.#platform,
        });
        const child = spawn(spawnOpts.command, spawnOpts.args, {
          cwd: discoveryCwd,
          env,
          shell: false,
          detached: process.platform !== "win32",
          stdio: ["pipe", "pipe", "pipe"],
        });
        spawnedChildren.add(child);
        child.stdin.on("error", () => {});
        const onAbort = () => {
          signalProcessGroup(child, "SIGTERM");
        };
        spawnOpts.signal.addEventListener("abort", onAbort, { once: true });
        child.once("exit", () => {
          spawnOpts.signal.removeEventListener("abort", onAbort);
        });
        return child as unknown as SpawnedProcess;
      };

      const q = this.#queryFn({
        prompt: queue,
        options: {
          cwd: discoveryCwd,
          pathToClaudeCodeExecutable: health.binaryPath,
          tools: [],
          permissionMode: "plan",
          settingSources: [],
          persistSession: false,
          strictMcpConfig: true,
          extraArgs: { restricted: null },
          abortController,
          canUseTool: async () => ({
            behavior: "deny",
            message: "Claude discovery probe is read-only",
          }),
          spawnClaudeCodeProcess,
        },
      });
      probeQuery = q;

      const [initResult, supportedModels] = await new Promise<
        Awaited<
          ReturnType<
            typeof Promise.all<[ReturnType<Query["initializationResult"]>, ReturnType<Query["supportedModels"]>]>
          >
        >
      >((resolve, reject) => {
        let settled = false;
        const finishReject = (err: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (onAbort) options?.signal?.removeEventListener("abort", onAbort);
          reject(err);
        };
        const onAbort = () => {
          finishReject(new Error("Claude Code model discovery cancelled"));
        };
        if (options?.signal) {
          if (options.signal.aborted) {
            onAbort();
            return;
          }
          options.signal.addEventListener("abort", onAbort, { once: true });
        }
        // Keep the discovery timeout ref'd until clearTimeout() runs on settlement
        // so Node 22 does not drain the event loop when an injected queryFn holds no handles.
        const timer = setTimeout(() => {
          finishReject(
            new Error(
              `Claude Code model discovery timed out after ${timeoutMs}ms`,
            ),
          );
        }, timeoutMs);

        Promise.all([q.initializationResult(), q.supportedModels()]).then(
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
      });

      const account = initResult?.account;
      const hasAccountAuth = Boolean(
        account &&
          (account.email ||
            account.organization ||
            account.subscriptionType ||
            account.tokenSource ||
            account.apiKeySource ||
            account.apiProvider),
      );
      const authenticated =
        hasAccountAuth ||
        localAuth.hasApiKey ||
        localAuth.hasCredentialsFile;
      const authStatus: DriverAuthStatus = authenticated
        ? "authenticated"
        : "unauthenticated";
      const authMessage = authenticated
        ? null
        : "Sign in with Claude Code (`claude auth login`) or set ANTHROPIC_API_KEY.";

      if (!authenticated && (!supportedModels || supportedModels.length === 0)) {
        return {
          health: {
            ...health,
            available: true,
            authenticated: false,
            usable: false,
            authStatus: "unauthenticated",
            authMessage,
            discoveryStatus: "fallback",
          },
          models: FALLBACK_CLAUDE_MODELS.map((m) => ({
            ...m,
            ready: false,
            source: "fallback",
          })),
          defaultModel: "claude-sonnet-4-6",
          reasoningLevels: CLAUDE_DEFAULT_REASONING_EFFORTS,
          defaultReasoningEffort: "medium",
          source: "fallback",
          error: authMessage,
        };
      }

      const effortValuesSet = new Set<string>();
      const mappedModels: DriverModelOption[] = (supportedModels ?? []).map(
        (m, idx) => {
          const levels = Array.isArray(m.supportedEffortLevels)
            ? m.supportedEffortLevels
            : [];
          for (const lv of levels) {
            effortValuesSet.add(lv);
          }
          const supportsEffort = Boolean(m.supportsEffort || levels.length > 0);
          return {
            id: m.value,
            provider: "claude",
            label: claudeModelLabel(m),
            ready: authenticated,
            ...(m.description ? { description: m.description } : {}),
            ...(idx === 0 ? { isDefault: true } : {}),
            supportsEffort,
            ...(levels.length > 0
              ? {
                  supportedReasoningEfforts: mapClaudeEffortOptions(levels),
                  defaultReasoningEffort: levels.includes("medium")
                    ? "medium"
                    : levels[0] ?? null,
                }
              : {}),
            source: "live",
          };
        },
      );

      if (mappedModels.length === 0) {
        return {
          health: {
            ...health,
            authenticated,
            usable: authenticated,
            authStatus,
            authMessage,
            discoveryStatus: "fallback",
          },
          models: FALLBACK_CLAUDE_MODELS.map((m) => ({
            ...m,
            ready: authenticated,
            source: "fallback",
          })),
          defaultModel: "claude-sonnet-4-6",
          reasoningLevels: CLAUDE_DEFAULT_REASONING_EFFORTS,
          defaultReasoningEffort: "medium",
          source: "fallback",
          error: "Claude Code returned an empty model catalog",
        };
      }

      const reasoningLevels =
        effortValuesSet.size > 0
          ? mapClaudeEffortOptions(
              ["low", "medium", "high", "xhigh", "max"].filter((v) =>
                effortValuesSet.has(v),
              ),
              effortValuesSet.has("medium") ? "medium" : null,
            )
          : mappedModels.some((m) => m.supportsEffort)
            ? CLAUDE_DEFAULT_REASONING_EFFORTS
            : [];

      return {
        health: {
          ...health,
          authenticated,
          usable: authenticated,
          authStatus,
          authMessage,
          discoveryStatus: "live",
        },
        models: mappedModels,
        defaultModel: mappedModels[0]?.id ?? "claude-sonnet-4-6",
        reasoningLevels,
        defaultReasoningEffort:
          reasoningLevels.find((r) => r.isDefault)?.value ?? null,
        source: "live",
        error: null,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const lower = msg.toLowerCase();
      const isAuthErr =
        lower.includes("unauthenticated") ||
        lower.includes("login") ||
        lower.includes("auth");
      const authenticated = isAuthErr ? false : localAuth.authenticated;
      return {
        health: {
          ...health,
          authenticated,
          usable: authenticated,
          authStatus: isAuthErr
            ? "unauthenticated"
            : localAuth.authStatus,
          authMessage: isAuthErr ? msg : localAuth.authMessage,
          discoveryStatus: "fallback",
          discoveryError: msg,
        },
        models: FALLBACK_CLAUDE_MODELS.map((m) => ({
          ...m,
          ready: authenticated,
          source: "fallback",
        })),
        defaultModel: "claude-sonnet-4-6",
        reasoningLevels: CLAUDE_DEFAULT_REASONING_EFFORTS,
        defaultReasoningEffort: "medium",
        source: "fallback",
        error: msg,
      };
    } finally {
      await cleanupProbe();
    }
  }

  async startOrResumeSession(
    params: StartDriverSessionParams,
    emit: (event: DriverSessionEvent) => void,
  ): Promise<ProviderSessionHandle> {
    if (params.signal?.aborted) {
      throw makeDriverError("PROTOCOL_ERROR", "Claude Code session startup cancelled");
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
    if (params.signal?.aborted) {
      throw makeDriverError("PROTOCOL_ERROR", "Claude Code session startup cancelled");
    }
    if (!health.available || !health.binaryPath) {
      throw makeDriverError(
        health.errorCode ?? "BINARY_MISSING",
        health.error ?? "Claude Code binary is unavailable",
      );
    }

    const binaryPath = health.binaryPath;
    const binaryCommandName = path.basename(binaryPath);

    const workspaceConnectionId =
      params.workspaceConnectionId?.trim() || this.#workspaceConnectionId;
    let closed = false;
    let closingIntentionally = false;
    let recreatingQuery = false;
    let unexpectedExitInfo: {
      readonly code: number | null;
      readonly signal: string | null;
    } | null = null;
    let processExitedEmitted = false;
    let remoteSessionId: string | null = params.remoteSessionId ?? null;
    let providerVersion: string | null = health.version;
    let activeModel: string | null = params.model ?? null;
    let activeEffort: ClaudeEffortLevel | null = normalizeClaudeEffort(
      params.effort,
    );
    let pendingFallbackHistorySummary: string | null =
      typeof params.fallbackHistorySummary === "string" &&
      params.fallbackHistorySummary.trim().length > 0
        ? params.fallbackHistorySummary.trim()
        : null;

    let activeQuery: Query | null = null;
    let activeMessageQueue: AsyncUserMessageQueue | null = null;
    let activeAbortController: AbortController | null = null;
    let activeChild: {
      readonly child: ChildProcessWithoutNullStreams;
      readonly pid: number;
      readonly startedAtMs: number;
      readonly registrationPromise: Promise<void>;
    } | null = null;
    let queryLoopPromise: Promise<void> | null = null;
    let latestRateLimitResetAt: string | null = null;
    let lastRateLimitStatus: SDKRateLimitInfo["status"] | null = null;
    let authError: string | null = null;

    let activeTurn: {
      readonly turnId: string;
      readonly localApprovalMode: LocalApprovalMode;
      attemptingResume: boolean;
      hadOutput: boolean;
      receivedFirstResponse: boolean;
      terminated: boolean;
      accumulatedText: string;
      assistantError: string | null;
      readonly emittedToolIds: Set<string>;
      watchdogTimer: ReturnType<typeof setTimeout> | null;
      resolveWaiter?: (() => void) | undefined;
    } | null = null;

    const sessionApprovedEditTools = new Set<string>();
    const externalWaitingTurns = new Set<string>();
    const pendingInteractions = new Map<
      string,
      {
        resolve: (res: DriverInteractionResolution) => void;
        reject: (err: Error) => void;
      }
    >();

    const clearTurnWatchdog = (
      turn: NonNullable<typeof activeTurn> | null = activeTurn,
    ): void => {
      if (turn?.watchdogTimer) {
        clearTimeout(turn.watchdogTimer);
        turn.watchdogTimer = null;
      }
    };

    const armTurnWatchdog = (turn: NonNullable<typeof activeTurn>): void => {
      clearTurnWatchdog(turn);
      if (
        turn.terminated ||
        pendingInteractions.size > 0 ||
        externalWaitingTurns.has(turn.turnId) ||
        closed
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
          externalWaitingTurns.has(turn.turnId) ||
          closed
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
          turnId: turn.turnId,
          errorCode: "PROTOCOL_ERROR",
          errorMessage: `Claude Code turn timed out waiting for ${kindLabel}`,
        });
        activeAbortController?.abort();
        activeMessageQueue?.end();
        activeQuery?.close();
        void terminateActiveChild();
      }, timeoutMs);
      turn.watchdogTimer.unref?.();
    };

    const terminateActiveChild = async (): Promise<void> => {
      const current = activeChild;
      if (!current) return;
      const child = current.child;
      if (child.exitCode === null && !child.killed) {
        await new Promise<void>((resolve) => {
          const onExit = () => {
            clearTimeout(killTimer);
            resolve();
          };
          child.once("exit", onExit);
          signalProcessGroup(child, "SIGTERM");
          const killTimer = setTimeout(() => {
            if (child.exitCode === null) {
              signalProcessGroup(child, "SIGKILL");
            }
            child.removeListener("exit", onExit);
            resolve();
          }, PROCESS_KILL_GRACE_MS);
          killTimer.unref?.();
        });
      }
      await current.registrationPromise.catch(() => {});
      activeChild = null;
    };

    const spawnClaudeCodeProcess = (spawnOpts: SpawnOptions): SpawnedProcess => {
      const ledgerMarker = generateChildLedgerMarker();
      const env = scrubClaudeSpawnEnv(spawnOpts.env, {
        resolvedPath,
        ledgerMarker,
        sourceHome: this.#sourceHome,
        capabilityProfile: params.capabilityProfile,
      });

      const startedAtMs = Date.now();
      const child = spawn(spawnOpts.command, spawnOpts.args, {
        cwd: spawnOpts.cwd ?? params.cwd,
        env,
        shell: false,
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
      });

      child.stdin.on("error", () => {});

      let childDone = false;
      const pid = child.pid;
      const pgid = process.platform !== "win32" && pid ? pid : null;

      let registrationPromise: Promise<void> = Promise.resolve();
      const handleChildDone = (
        code: number | null,
        signal: string | null,
        spawnErr?: Error,
      ): void => {
        if (childDone) return;
        childDone = true;
        spawnOpts.signal.removeEventListener("abort", onSignalAbort);
        if (activeChild?.child === child) {
          activeChild = null;
        }
        if (pid) {
          void registrationPromise.finally(() => {
            if (this.#processLedger) {
              void this.#processLedger
                .markChildExited(pid, startedAtMs)
                .catch(() => {});
            }
            if (this.#sessionPool) {
              void this.#sessionPool
                .markChildExited(params.sessionId)
                .catch(() => {});
            }
          });
        }
        if (!closingIntentionally && !recreatingQuery && !closed) {
          unexpectedExitInfo = { code, signal };
          if (spawnErr) {
            if (activeTurn && !activeTurn.terminated) {
              const t = activeTurn;
              clearTurnWatchdog(t);
              t.terminated = true;
              t.resolveWaiter?.();
              activeTurn = null;
              emit({
                type: "turn_failed",
                turnId: t.turnId,
                errorCode: "PROCESS_EXITED",
                errorMessage: `Claude Code spawn error: ${spawnErr.message}`,
              });
            }
            activeAbortController?.abort();
            activeMessageQueue?.end();
            activeQuery?.close();
            if (!processExitedEmitted) {
              processExitedEmitted = true;
              emit({ type: "process_exited", code, signal });
            }
          } else if (!activeQuery && !processExitedEmitted) {
            processExitedEmitted = true;
            emit({ type: "process_exited", code, signal });
          }
        }
      };

      const onSignalAbort = () => {
        if (child.exitCode !== null) return;
        signalProcessGroup(child, "SIGTERM");
        const killTimer = setTimeout(() => {
          if (child.exitCode === null) {
            signalProcessGroup(child, "SIGKILL");
          }
        }, PROCESS_KILL_GRACE_MS);
        killTimer.unref?.();
      };

      child.on("error", (err) => {
        handleChildDone(
          null,
          null,
          err instanceof Error ? err : new Error(String(err)),
        );
      });
      child.once("exit", (code, signal) => {
        handleChildDone(code, signal);
      });

      registrationPromise = pid
        ? (async () => {
            try {
              if (this.#processLedger) {
                await this.#processLedger.registerChildProcess({
                  pid,
                  pgid,
                  startedAtMs,
                  kind: "claude",
                  commandName: binaryCommandName,
                  marker: ledgerMarker,
                  threadId: params.threadId,
                });
              }
              if (this.#sessionPool) {
                await this.#sessionPool.trackChildProcess(params.sessionId, {
                  pid,
                  pgid,
                  startedAtMs,
                  kind: "claude",
                  commandName: binaryCommandName,
                  marker: ledgerMarker,
                });
              }
            } catch {
              signalProcessGroup(child, "SIGTERM");
            }
          })()
        : Promise.resolve();
      if (pid) {
        activeChild = { child, pid, startedAtMs, registrationPromise };
      }

      if (spawnOpts.signal.aborted) {
        onSignalAbort();
      } else {
        spawnOpts.signal.addEventListener("abort", onSignalAbort, { once: true });
      }

      return child;
    };

    const requestInteraction = async (req: {
      readonly toolName: string;
      readonly title: string;
      readonly payload: Record<string, unknown>;
      readonly signal: AbortSignal;
    }): Promise<DriverInteractionResolution> => {
      const turn = activeTurn;
      if (!turn || turn.terminated || closed) {
        return { decision: "reject", note: "No active turn" };
      }
      const interactionId = `claude-perm-${randomUUID()}`;
      return new Promise<DriverInteractionResolution>((resolve) => {
        const onAbort = () => {
          pendingInteractions.delete(interactionId);
          resolve({ decision: "reject", note: "Turn aborted" });
        };
        if (req.signal.aborted) {
          resolve({ decision: "reject", note: "Turn aborted" });
          return;
        }
        req.signal.addEventListener("abort", onAbort, { once: true });
        pendingInteractions.set(interactionId, {
          resolve: (res) => {
            req.signal.removeEventListener("abort", onAbort);
            resolve(res);
          },
          reject: (err) => {
            req.signal.removeEventListener("abort", onAbort);
            resolve({ decision: "reject", note: err.message });
          },
        });
        clearTurnWatchdog(turn);
        emit({
          type: "interaction_requested",
          turnId: turn.turnId,
          interactionId,
          kind: "provider_permission",
          title: req.title,
          payload: req.payload,
        });
      });
    };

    let sessionHasMcpServer = Boolean(
      params.gatewayUrl && params.gatewayToken && params.gatewayToken.trim(),
    );

    const canUseTool: CanUseTool = async (toolName, input, options) => {
      return evaluateClaudeCanUseTool({
        capabilityProfile: params.capabilityProfile,
        localApprovalMode: activeTurn?.localApprovalMode ?? "standard",
        cwd: params.cwd,
        ...(params.writableRoots ? { writableRoots: params.writableRoots } : {}),
        ...(params.readableRoots ? { readableRoots: params.readableRoots } : {}),
        toolName,
        input,
        options,
        hasMcpServer: sessionHasMcpServer,
        sessionApprovedEditTools,
        requestInteraction,
      });
    };

    const handleSdkMessage = (msg: SDKMessage): void => {
      const current = activeTurn;

      if (msg.type === "system" && msg.subtype === "init") {
        if (typeof msg.session_id === "string" && msg.session_id.trim()) {
          remoteSessionId = msg.session_id;
        }
        if (
          typeof msg.claude_code_version === "string" &&
          msg.claude_code_version.trim()
        ) {
          providerVersion = msg.claude_code_version;
        }
        emit({
          type: "session_updated",
          remoteSessionId,
          providerVersion,
        });
        return;
      }

      if (msg.type === "auth_status") {
        if (typeof msg.error === "string" && msg.error.trim()) {
          authError = msg.error.trim();
        }
        return;
      }

      if (msg.type === "rate_limit_event") {
        const info = msg.rate_limit_info;
        lastRateLimitStatus = info.status;
        const resetIso = normalizeEpochTimestampIso(info.resetsAt);
        if (resetIso) {
          latestRateLimitResetAt = resetIso;
        }
        const util =
          typeof info.utilization === "number" && Number.isFinite(info.utilization)
            ? Math.max(0, Math.min(1, info.utilization))
            : null;
        const key = info.rateLimitType ?? "rate_limit";
        const label = formatRateLimitLabel(info.rateLimitType);
        this.#rateLimitWindows.set(key, {
          id: key,
          label,
          window: info.rateLimitType ?? "limit",
          remainingFraction: util !== null ? Math.max(0, 1 - util) : null,
          usedPercent: util !== null ? Math.round(util * 1000) / 10 : null,
          resetAt: resetIso,
        });
        this.#latestUsageSnapshot = {
          providerId: "claude",
          status:
            info.status === "rejected"
              ? "rate_limited"
              : info.status === "allowed_warning"
                ? "warning"
                : "ok",
          windows: Array.from(this.#rateLimitWindows.values()),
          note: info.overageDisabledReason ?? null,
          updatedAt: new Date().toISOString(),
        };
        if (info.status === "allowed_warning" || info.status === "rejected") {
          emit({
            type: "rate_limit_updated",
            ...(current ? { turnId: current.turnId } : {}),
            providerId: "claude",
            status: info.status,
            rateLimitResetAt: resetIso,
            utilization: util,
            limitLabel: info.rateLimitType ?? null,
          });
        }
        return;
      }

      if (!current || current.terminated) {
        return;
      }

      if (msg.type === "stream_event") {
        current.receivedFirstResponse = true;
        armTurnWatchdog(current);
        const ev = asRecord(msg.event);
        if (ev["type"] === "content_block_delta") {
          const delta = asRecord(ev["delta"]);
          if (
            delta["type"] === "text_delta" &&
            typeof delta["text"] === "string" &&
            delta["text"].length > 0
          ) {
            current.hadOutput = true;
            current.accumulatedText += delta["text"];
            emit({
              type: "assistant_delta",
              turnId: current.turnId,
              delta: delta["text"],
            });
          } else if (
            delta["type"] === "thinking_delta" &&
            typeof delta["thinking"] === "string" &&
            delta["thinking"].length > 0
          ) {
            current.hadOutput = true;
            emit({
              type: "assistant_delta",
              turnId: current.turnId,
              delta: delta["thinking"],
              reasoning: true,
            });
          }
        }
        return;
      }

      if (msg.type === "assistant") {
        current.receivedFirstResponse = true;
        armTurnWatchdog(current);
        if (typeof msg.error === "string") {
          current.assistantError = msg.error;
        }
        const content = msg.message?.content;
        if (Array.isArray(content)) {
          for (const rawBlock of content) {
            const block = asRecord(rawBlock);
            if (block["type"] === "tool_use") {
              const toolCallId =
                typeof block["id"] === "string" ? block["id"] : randomUUID();
              if (!current.emittedToolIds.has(toolCallId)) {
                current.emittedToolIds.add(toolCallId);
                current.hadOutput = true;
                emit({
                  type: "tool_call",
                  turnId: current.turnId,
                  toolCallId,
                  toolName:
                    typeof block["name"] === "string" ? block["name"] : "unknown",
                  inputSummary: asRecord(block["input"]),
                  status: "started",
                });
              }
            }
          }
        }
        return;
      }

      if (msg.type === "user") {
        current.receivedFirstResponse = true;
        armTurnWatchdog(current);
        const content = msg.message?.content;
        if (Array.isArray(content)) {
          for (const rawBlock of content) {
            const block = asRecord(rawBlock);
            if (block["type"] === "tool_result") {
              const toolCallId =
                typeof block["tool_use_id"] === "string"
                  ? block["tool_use_id"]
                  : randomUUID();
              const isError = block["is_error"] === true;
              const rawContent = block["content"];
              let textOut = "";
              if (typeof rawContent === "string") {
                textOut = rawContent;
              } else if (Array.isArray(rawContent)) {
                textOut = rawContent
                  .map((c) => {
                    const rec = asRecord(c);
                    return typeof rec["text"] === "string" ? rec["text"] : "";
                  })
                  .filter(Boolean)
                  .join("\n");
              }
              emit({
                type: "tool_call",
                turnId: current.turnId,
                toolCallId,
                toolName: "tool_result",
                inputSummary: {},
                status: isError ? "failed" : "succeeded",
                ...(isError
                  ? { error: textOut || "Tool failed" }
                  : textOut
                    ? { output: textOut }
                    : {}),
              });
            }
          }
        }
        return;
      }

      if (msg.type === "result") {
        clearTurnWatchdog(current);
        if (typeof msg.session_id === "string" && msg.session_id.trim()) {
          remoteSessionId = msg.session_id;
        }
        current.terminated = true;
        current.resolveWaiter?.();
        if (activeTurn === current) {
          activeTurn = null;
        }

        if (msg.subtype === "success" && !msg.is_error) {
          const finalText =
            typeof msg.result === "string" && msg.result.length > 0
              ? msg.result
              : current.accumulatedText || undefined;
          const rawUsage = asRecord(
            (msg as unknown as Record<string, unknown>)["usage"],
          );
          const inputTokens =
            typeof rawUsage["input_tokens"] === "number"
              ? rawUsage["input_tokens"]
              : null;
          const outputTokens =
            typeof rawUsage["output_tokens"] === "number"
              ? rawUsage["output_tokens"]
              : null;
          const cachedInputTokens =
            typeof rawUsage["cache_read_input_tokens"] === "number"
              ? rawUsage["cache_read_input_tokens"]
              : undefined;
          emit({
            type: "turn_completed",
            turnId: current.turnId,
            ...(finalText !== undefined ? { finalText } : {}),
            ...(inputTokens !== null && outputTokens !== null
              ? {
                  usage: {
                    inputTokens,
                    outputTokens,
                    ...(cachedInputTokens !== undefined
                      ? { cachedInputTokens }
                      : {}),
                  },
                }
              : {}),
          });
        } else {
          const msgRec = msg as unknown as Record<string, unknown>;
          const errorsArr = Array.isArray(msgRec["errors"])
            ? (msgRec["errors"] as string[])
            : [];
          const resultStr =
            typeof msgRec["result"] === "string" ? [msgRec["result"]] : [];
          const apiStatus =
            typeof msgRec["api_error_status"] === "number"
              ? msgRec["api_error_status"]
              : null;
          const classified = classifyClaudeError({
            messages: [...errorsArr, ...resultStr],
            apiErrorStatus: apiStatus,
            lastRateLimitStatus,
            authError,
            assistantError: current.assistantError,
            attemptingResume: current.attemptingResume,
            hadOutput: current.hadOutput,
          });
          emit({
            type: "turn_failed",
            turnId: current.turnId,
            errorCode: classified.errorCode,
            errorMessage: classified.errorMessage,
            ...(classified.errorCode === "RATE_LIMITED" &&
            latestRateLimitResetAt
              ? { rateLimitResetAt: latestRateLimitResetAt }
              : {}),
          });
        }
      }
    };

    const teardownActiveQueryForRecreate = async (): Promise<void> => {
      recreatingQuery = true;
      try {
        activeMessageQueue?.end();
        activeAbortController?.abort();
        activeQuery?.close();
        await terminateActiveChild();
        await queryLoopPromise?.catch(() => {});
      } finally {
        activeQuery = null;
        activeMessageQueue = null;
        activeAbortController = null;
        queryLoopPromise = null;
        unexpectedExitInfo = null;
        processExitedEmitted = false;
        recreatingQuery = false;
      }
    };

    const tryLiveApplySelection = async (
      desiredModel: string | null,
      desiredEffort: ClaudeEffortLevel | null,
    ): Promise<boolean> => {
      if (!activeQuery || !activeMessageQueue) {
        activeModel = desiredModel;
        activeEffort = desiredEffort;
        return true;
      }

      if (desiredModel !== activeModel) {
        if (typeof activeQuery.setModel !== "function") {
          return false;
        }
        try {
          await activeQuery.setModel(desiredModel ?? undefined);
          activeModel = desiredModel;
        } catch {
          return false;
        }
      }

      if (desiredEffort !== activeEffort) {
        if (typeof activeQuery.applyFlagSettings !== "function") {
          return false;
        }
        try {
          const settingsOverlay: ClaudeFlagSettingsEffortArg = {
            effortLevel: (desiredEffort ?? null) as NonNullable<
              ClaudeFlagSettingsEffortArg["effortLevel"]
            > | null,
          };
          await activeQuery.applyFlagSettings(settingsOverlay);
          activeEffort = desiredEffort;
        } catch {
          return false;
        }
      }

      return true;
    };

    const ensureActiveQueryLoop = (input: DriverTurnInput): void => {
      if (activeQuery && activeMessageQueue) {
        return;
      }

      const desiredModel =
        input.model !== undefined ? input.model : activeModel;
      const desiredEffort =
        input.effort !== undefined
          ? normalizeClaudeEffort(input.effort)
          : activeEffort;
      activeModel = desiredModel ?? null;
      activeEffort = desiredEffort ?? null;

      const queue = new AsyncUserMessageQueue();
      const abortController = new AbortController();
      const gwUrl = input.gatewayUrl ?? params.gatewayUrl;
      const gwToken = input.gatewayToken ?? params.gatewayToken;
      const hasMcpServer = Boolean(gwUrl && gwToken && gwToken.trim());
      sessionHasMcpServer = hasMcpServer;
      const mcpServers: Record<string, McpServerConfig> | undefined = hasMcpServer
        ? {
            owneverything: {
              type: "http",
              url: gwUrl!,
              headers: {
                Authorization: `Bearer ${gwToken!}`,
              },
            },
          }
        : undefined;

      const profileOpts = buildClaudeProfileSdkOptions(
        params.capabilityProfile,
        hasMcpServer,
      );

      const resolvedCwd = path.resolve(params.cwd);
      const extraClaudeDirs = Array.from(
        new Set([
          ...(params.writableRoots ?? []),
          ...(params.readableRoots ?? []),
        ]),
      ).filter(
        (dir) =>
          typeof dir === "string" &&
          dir.trim().length > 0 &&
          !isPathContainedWithin(path.resolve(dir), resolvedCwd),
      );

      const trimmedSystemPromptAppend =
        typeof params.systemPromptAppend === "string" &&
        params.systemPromptAppend.trim().length > 0
          ? params.systemPromptAppend.trim()
          : null;

      const sdkOptions: ClaudeSdkOptions = {
        cwd: params.cwd,
        ...(extraClaudeDirs.length > 0
          ? { additionalDirectories: extraClaudeDirs }
          : {}),
        pathToClaudeCodeExecutable: binaryPath,
        ...profileOpts,
        systemPrompt: trimmedSystemPromptAppend
          ? {
              type: "preset" as const,
              preset: "claude_code" as const,
              append: trimmedSystemPromptAppend,
            }
          : {
              type: "preset" as const,
              preset: "claude_code" as const,
            },
        ...(remoteSessionId ? { resume: remoteSessionId } : {}),
        ...(activeModel ? { model: activeModel } : {}),
        ...(activeEffort ? { effort: activeEffort } : {}),
        ...(mcpServers
          ? { mcpServers, mcpServersDelivery: "initialize" as const }
          : {}),
        includePartialMessages: true,
        abortController,
        canUseTool,
        spawnClaudeCodeProcess,
      };

      const q = this.#queryFn({
        prompt: queue,
        options: sdkOptions,
      });

      activeMessageQueue = queue;
      activeAbortController = abortController;
      activeQuery = q;

      queryLoopPromise = (async () => {
        try {
          for await (const msg of q) {
            handleSdkMessage(msg);
          }
        } catch (err) {
          const current = activeTurn;
          if (current && !current.terminated) {
            current.terminated = true;
            current.resolveWaiter?.();
            activeTurn = null;
            if (
              (closingIntentionally ||
                recreatingQuery ||
                abortController.signal.aborted) &&
              !unexpectedExitInfo
            ) {
              if (!recreatingQuery) {
                emit({
                  type: "turn_interrupted",
                  turnId: current.turnId,
                  reason: "interrupted",
                });
              }
            } else {
              const errMsg = err instanceof Error ? err.message : String(err);
              const classified = classifyClaudeError({
                messages: [errMsg],
                lastRateLimitStatus,
                authError,
                assistantError: current.assistantError,
                attemptingResume: current.attemptingResume,
                hadOutput: current.hadOutput,
                unexpectedProcessExit: Boolean(unexpectedExitInfo),
              });
              emit({
                type: "turn_failed",
                turnId: current.turnId,
                errorCode: classified.errorCode,
                errorMessage: classified.errorMessage,
                ...(classified.errorCode === "RATE_LIMITED" &&
                latestRateLimitResetAt
                  ? { rateLimitResetAt: latestRateLimitResetAt }
                  : {}),
              });
            }
          }
        } finally {
          if (activeQuery === q) {
            activeQuery = null;
            activeMessageQueue = null;
            activeAbortController = null;
          }
          const leftover = activeTurn;
          if (leftover && !leftover.terminated) {
            leftover.terminated = true;
            leftover.resolveWaiter?.();
            activeTurn = null;
            if (
              (closingIntentionally ||
                recreatingQuery ||
                abortController.signal.aborted) &&
              !unexpectedExitInfo
            ) {
              if (!recreatingQuery) {
                emit({
                  type: "turn_interrupted",
                  turnId: leftover.turnId,
                  reason: "interrupted",
                });
              }
            } else {
              const classified = classifyClaudeError({
                messages: [
                  "Claude Code process exited before completing turn",
                ],
                lastRateLimitStatus,
                authError,
                assistantError: leftover.assistantError,
                attemptingResume: leftover.attemptingResume,
                hadOutput: leftover.hadOutput,
                unexpectedProcessExit: true,
              });
              emit({
                type: "turn_failed",
                turnId: leftover.turnId,
                errorCode: classified.errorCode,
                errorMessage: classified.errorMessage,
              });
            }
          }
          if (unexpectedExitInfo && !processExitedEmitted && !recreatingQuery) {
            processExitedEmitted = true;
            emit({
              type: "process_exited",
              code: unexpectedExitInfo.code,
              signal: unexpectedExitInfo.signal,
            });
          }
        }
      })();
    };

    emit({
      type: "session_updated",
      remoteSessionId,
      providerVersion,
    });

    const handle: ProviderSessionHandle = {
      sessionId: params.sessionId,
      get remoteSessionId() {
        return remoteSessionId;
      },
      get providerVersion() {
        return providerVersion;
      },
      sendTurn: async (input: DriverTurnInput) => {
        if (closed) {
          throw makeDriverError(
            "PROCESS_EXITED",
            "Claude Code session is closed",
          );
        }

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
        const bundle = prepareHostReadAttachments(
          input.attachments,
          attachmentsRoot,
        );
        effectivePrompt = appendHostInlinedAttachmentsToPrompt(
          effectivePrompt,
          bundle,
        );

        const contentBlocks: Array<Record<string, unknown>> = [
          { type: "text", text: effectivePrompt },
        ];
        for (const bin of bundle.binaryAttachments) {
          if (bin.kind === "image") {
            contentBlocks.push({
              type: "image",
              source: {
                type: "base64",
                media_type: bin.mimeType,
                data: bin.base64,
              },
            });
          } else if (bin.kind === "document") {
            contentBlocks.push({
              type: "document",
              source: {
                type: "base64",
                media_type: "application/pdf",
                data: bin.base64,
              },
            });
          }
        }

        const messageContent =
          bundle.binaryAttachments.length === 0
            ? effectivePrompt
            : (contentBlocks as unknown as SDKUserMessage["message"]["content"]);

        const attemptingResume = Boolean(
          remoteSessionId && !pendingFallbackHistorySummary,
        );
        authError = null;
        lastRateLimitStatus = null;

        const desiredModel =
          input.model !== undefined ? input.model : activeModel;
        const desiredEffort =
          input.effort !== undefined
            ? normalizeClaudeEffort(input.effort)
            : activeEffort;

        if (activeQuery && activeMessageQueue) {
          const appliedLive = await tryLiveApplySelection(
            desiredModel ?? null,
            desiredEffort ?? null,
          );
          if (!appliedLive) {
            await teardownActiveQueryForRecreate();
            activeModel = desiredModel ?? null;
            activeEffort = desiredEffort ?? null;
          }
        } else {
          activeModel = desiredModel ?? null;
          activeEffort = desiredEffort ?? null;
        }

        activeTurn = {
          turnId: input.turnId,
          localApprovalMode:
            input.executionPolicy.localApprovalMode ?? "standard",
          attemptingResume,
          hadOutput: false,
          receivedFirstResponse: false,
          terminated: false,
          accumulatedText: "",
          assistantError: null,
          emittedToolIds: new Set(),
          watchdogTimer: null,
          resolveWaiter: undefined,
        };

        ensureActiveQueryLoop(input);
        emit({ type: "turn_started", turnId: input.turnId });
        armTurnWatchdog(activeTurn);

        activeMessageQueue!.push({
          type: "user",
          message: {
            role: "user",
            content: messageContent,
          },
          parent_tool_use_id: null,
          session_id: remoteSessionId ?? "",
        });
        pendingFallbackHistorySummary = null;

        return { accepted: true as const };
      },

      interrupt: async () => {
        const current = activeTurn;
        if (!current || current.terminated) return;
        clearTurnWatchdog(current);
        externalWaitingTurns.delete(current.turnId);

        for (const [id, waiter] of pendingInteractions.entries()) {
          pendingInteractions.delete(id);
          waiter.reject(new Error("Turn interrupted"));
        }

        const settled = new Promise<void>((resolve) => {
          if (current.terminated) {
            resolve();
            return;
          }
          current.resolveWaiter = resolve;
        });

        let graceTimer: ReturnType<typeof setTimeout> | undefined;
        const deadlinePromise = new Promise<boolean>((resolve) => {
          graceTimer = setTimeout(
            () => resolve(true),
            this.#interruptGraceMs,
          );
          graceTimer.unref?.();
        });

        void activeQuery?.interrupt().catch(() => {});

        const timedOut = await Promise.race([
          settled.then(() => false),
          deadlinePromise,
        ]);
        if (graceTimer) clearTimeout(graceTimer);

        if (timedOut && !current.terminated) {
          current.terminated = true;
          activeAbortController?.abort();
          activeMessageQueue?.end();
          activeQuery?.close();
          await terminateActiveChild();
          if (activeTurn === current) {
            activeTurn = null;
          }
          emit({
            type: "turn_interrupted",
            turnId: current.turnId,
            reason: "interrupt_timeout",
          });
        }
      },

      setExternalInteractionWaiting: (turnId: string, waiting: boolean) => {
        if (waiting) {
          externalWaitingTurns.add(turnId);
          if (activeTurn && activeTurn.turnId === turnId) {
            clearTurnWatchdog(activeTurn);
          }
        } else {
          externalWaitingTurns.delete(turnId);
          if (
            activeTurn &&
            activeTurn.turnId === turnId &&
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
            `No pending Claude Code interaction found: ${interactionId}`,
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
        if (closed) return false;
        const desiredModel = selection.model ?? null;
        const desiredEffort = normalizeClaudeEffort(selection.effort);
        if (!activeQuery || !activeMessageQueue) {
          activeModel = desiredModel;
          activeEffort = desiredEffort;
          return true;
        }
        return tryLiveApplySelection(desiredModel, desiredEffort);
      },

      close: async () => {
        if (closed) return;
        closed = true;
        clearTurnWatchdog();
        if (!unexpectedExitInfo) {
          closingIntentionally = true;
        }
        for (const [id, waiter] of pendingInteractions.entries()) {
          pendingInteractions.delete(id);
          waiter.reject(new Error("Claude Code session closed"));
        }
        activeMessageQueue?.end();
        activeAbortController?.abort();
        activeQuery?.close();
        await terminateActiveChild();
        await queryLoopPromise?.catch(() => {});
        if (this.#sessionPool) {
          await this.#sessionPool.markChildExited(params.sessionId).catch(() => {});
        }
      },
    };

    if (params.signal?.aborted || closed) {
      await handle.close().catch(() => {});
      throw makeDriverError("PROTOCOL_ERROR", "Claude Code session startup cancelled");
    }
    if (this.#sessionPool) {
      await this.#sessionPool.registerSession({
        sessionId: params.sessionId,
        threadId: params.threadId,
        providerId: this.capabilities.id,
        workspaceConnectionId,
        handle,
        gatewayToken: params.gatewayToken ?? null,
      });
    }

    return handle;
  }
}
