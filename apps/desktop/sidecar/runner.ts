import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import {
  ReportPairedScheduledRun,
  type AgentRun,
  type AgentRunRequest,
  type ClaimApprovalCheckpointResumeResult,
  type ClaimPairedScheduledRunsResult,
  type RequestApprovalCheckpointResult,
  type RunnerStepCheckpoint,
  type ScheduledJob,
  type ScheduledJobRun,
  type ScheduledScriptStep,
  type WorkspaceApproval,
} from "@owneverything/contracts";
import {
  EnvironmentValidationError,
  applyEnvironmentAuthorityOverride,
  assertLocalApprovalWithinEnvironmentCeiling,
  buildAutoRepoEnvironment,
  buildBuiltinWorkspaceOnlyEnvironment,
  clampUnattendedApprovalMode,
  extractRepoIdFromAutoEnvironmentId,
  isAutoRepoEnvironmentId,
  isAutomationSupportedEnvironment,
  isBuiltinEnvironmentId,
} from "./environments.ts";
import type { SemanticMcpGateway } from "./gateway/semantic-gateway.ts";
import {
  type PinnedDirectoryIdentity,
  PolicyError,
  type ValidatedScriptExecutionSpec,
  assertAllowedCliPreset,
  assertAllowedScriptSpec,
  assertGrantedWorkingDir,
  isPathContainedWithin,
  normalizeGrantMemberId,
  pinDirectoryIdentity,
  resolveScopedGrantedFolderPaths,
  scopedGrantMatches,
} from "./policy.ts";
import { OE_LEDGER_MARKER, type ProcessLedger } from "./process-ledger.ts";
import {
  CLAUDE_BUSINESS_DISALLOWED_TOOLS,
  CLAUDE_FOLDER_WRITE_DISALLOWED_TOOLS,
  sanitizeClaudeDiscoveryConfig,
} from "./providers/claude-driver.ts";
import { buildIsolatedCodexConfigToml } from "./providers/codex-driver.ts";
import type { ReferenceRepoRoot } from "./reference-tools.ts";
import type {
  CapabilityProfile,
  EnvironmentKind,
  ExecutionPolicy,
  RiskTier,
  WorkspaceAuthority,
} from "./providers/types.ts";
import type { ThreadStore } from "./store/thread-store.ts";
import type { ThreadHost } from "./thread-host.ts";
import {
  BUILTIN_WORKSPACE_ONLY_ENV_ID,
  DESKTOP_CLI_PRESETS,
  resolveEffectiveLocalApprovalMode,
  type ApprovalNotificationEvent,
  type ApprovalWithWorkspace,
  type CliProbeResult,
  type DesktopCliPreset,
  type DeviceExecutionGrant,
  type InvalidationHint,
  type PairedRunSummary,
  type PairedWorkspaceConfig,
  type PausedCheckpointEntry,
  type RunUpdateEvent,
  type ScheduledJobWithWorkspace,
  type ScopedGrantedFolder,
  type WorkspaceApprovalDecision,
  type WorkspaceEnvironment,
  type WorkspaceSyncState,
} from "./types.ts";
import { listRepositoryWorktrees } from "./worktree.ts";
import {
  WorkspaceActionError,
  WorkspaceClient,
  fetchWorkspaceApprovalsMerged,
  isActiveApprovalStatus,
  isTerminalFailureApprovalStatus,
  isUnsupportedActionError,
  normalizeWorkspaceApproval,
  normalizeWorkspaceOrigin,
  parsePendingApprovalOutcome,
} from "./workspace-client.ts";
import type { WorkspaceConnectionRegistry } from "./workspace-connection.ts";

export interface CliCommandOverride {
  readonly command: string;
  readonly args?: readonly string[] | undefined;
}

export type CliCommandOverrideMap = Partial<
  Record<DesktopCliPreset, CliCommandOverride>
>;

export interface PairedRunnerHooks {
  readonly onInvalidation?: (workspaceId: string, hint: InvalidationHint) => void;
  readonly onApprovalNotification?: (event: ApprovalNotificationEvent) => void;
  readonly onRunUpdate?: (event: RunUpdateEvent) => void;
  readonly onSyncState?: (state: WorkspaceSyncState) => void;
  readonly onDiagnostic?: (message: string) => void;
}

export type AllowedScriptSpec = ValidatedScriptExecutionSpec;

export interface DeviceExecutionGrantRequest {
  readonly workspaceId: string;
  readonly scheduleId: string;
  readonly workingDir: string;
  readonly commandIdentity: string;
  readonly configVersion: string;
  readonly spec: AllowedScriptSpec;
}

export type DeviceGrantVerifier = (
  req: DeviceExecutionGrantRequest,
) => Promise<boolean> | boolean;

export type DeviceGrantResolver = (
  req: DeviceExecutionGrantRequest,
) => Promise<DeviceExecutionGrant | boolean | null> | DeviceExecutionGrant | boolean | null;

interface ResolvedBoundExecutionEnvironment {
  readonly environment: WorkspaceEnvironment;
  readonly environmentId: string;
  readonly environmentKind: EnvironmentKind;
  readonly executionPolicy: ExecutionPolicy;
  readonly capabilityProfile: CapabilityProfile;
  readonly localApprovalMode: "standard" | "accept-edits";
  readonly workingDir: string;
  readonly primaryRootRealPaths?: readonly string[] | undefined;
  readonly scratchCwdRequired: boolean;
  readonly primaryRepositoryId: string | null;
  readonly referenceRepositoryIds: readonly string[];
  readonly referenceRoots: readonly ReferenceRepoRoot[];
  readonly zeroPrimary: boolean;
}

export interface PairedRunnerOptions {
  readonly fetchFn?: typeof fetch | undefined;
  readonly cliCommands?: CliCommandOverrideMap | undefined;
  readonly hooks?: PairedRunnerHooks | undefined;
  readonly tempRoot?: string | undefined;
  readonly minBackoffMs?: number | undefined;
  readonly maxBackoffMs?: number | undefined;
  readonly leaseSeconds?: number | undefined;
  readonly leaseRenewIntervalMs?: number | undefined;
  readonly processLedger?: ProcessLedger | undefined;
  readonly store?: ThreadStore | undefined;
  readonly threadHost?: ThreadHost | undefined;
  readonly gateway?: SemanticMcpGateway | undefined;
  readonly connectionRegistry?: WorkspaceConnectionRegistry | undefined;
  readonly verifyDeviceGrant?: DeviceGrantVerifier | undefined;
  readonly resolveDeviceGrant?: DeviceGrantResolver | undefined;
}

const UNATTENDED_AUTHORITY = {
  read: "allow",
  internal_write: "allow",
  external_effect: "deny",
  destructive: "deny",
  admin: "deny",
} as const;

const UNATTENDED_WORKSPACE_POLICY: ExecutionPolicy = {
  workspaceAuthority: UNATTENDED_AUTHORITY,
  capabilityProfile: "business",
};

const UNATTENDED_GRANTED_FOLDER_POLICY: ExecutionPolicy = {
  workspaceAuthority: UNATTENDED_AUTHORITY,
  capabilityProfile: "code-execution",
};

export function resolveScheduledProjectionThreadId(params: {
  readonly workspaceId: string;
  readonly memberId: string;
  readonly runId: string;
  readonly scheduleId?: string | null | undefined;
  readonly threadMode?: string | null | undefined;
  readonly threadKey?: string | null | undefined;
}): string {
  const mode = (params.threadMode ?? "fresh").trim().toLowerCase();
  const rawKey = params.threadKey?.trim() ?? "";
  const isPersistentMode =
    mode === "persistent" || mode === "keyed" || mode === "reuse";
  const effectiveKey =
    rawKey ||
    (isPersistentMode && params.scheduleId
      ? `schedule:${params.scheduleId}`
      : "");
  if (isPersistentMode && effectiveKey.length > 0) {
    const digest = createHash("sha256")
      .update(`${params.workspaceId}:${params.memberId}:${effectiveKey}`, "utf8")
      .digest("hex")
      .slice(0, 24);
    return `paired-schedule:${digest}`;
  }
  const runDigest = createHash("sha256")
    .update(`${params.workspaceId}:${params.memberId}:run:${params.runId}`, "utf8")
    .digest("hex")
    .slice(0, 24);
  return `paired-schedule-run:${runDigest}`;
}

interface WorkspaceRuntime {
  readonly config: PairedWorkspaceConfig;
  readonly client: WorkspaceClient;
  readonly seenApprovals: Set<string>;
  syncState: WorkspaceSyncState;
  queue: Promise<void>;
}

interface ClaimedAgentRunPayload {
  readonly run: AgentRun;
  readonly request: AgentRunRequest;
}

interface ClaimedAgentRunResult {
  readonly claim: ClaimedAgentRunPayload | null;
  readonly runToken?: string | undefined;
  readonly leaseToken?: string | undefined;
}

const SAFE_COMMAND_PATTERN = /^[a-zA-Z0-9._/@:-]+$/;
const MAX_CAPTURE_BYTES = 64 * 1024;
const MAX_AGENT_SUMMARY_CHARS = 20_000;
const MAX_SCHEDULE_STDOUT_CHARS = 100_000;
const MAX_REPORT_ERROR_CHARS = 4_000;
const MAX_SEQUENTIAL_SCHEDULE_CLAIMS = 10;

const FORBIDDEN_APPROVAL_READ_ACTIONS = new Set([
  "workspace_approval_list",
  "workspace_approval_get",
  "workspace_approval_count",
  "workspace_approval_policy_get",
]);

const FORBIDDEN_SCHEDULE_READ_ACTIONS = new Set([
  "automations_schedule_list",
  "automations_schedule_get",
  "automations_schedule_runs",
]);

const FORBIDDEN_PIPELINE_ACTION_PREFIXES = [
  "workspace_personaltoken_",
  "workspace_personal_token_",
  "workspace_app_",
  "automations_automation_publish",
  "agents_paired_",
  "external_apps_",
  "team_",
  "workspace_connection_",
  "workspace_agentcredential_",
  "workspace_agent_credential_",
  "agents_provider_",
  "agents_budget_",
] as const;

export function normalizePipelineActionName(actionName: string): string {
  return actionName.trim().toLowerCase().replaceAll(".", "_").replaceAll("-", "_");
}

export function isForbiddenPipelineAction(actionName: string): boolean {
  const normalized = normalizePipelineActionName(actionName);
  if (!normalized) return true;
  if (
    normalized === "workspace_approval" ||
    normalized.startsWith("workspace_approval_")
  ) {
    return !FORBIDDEN_APPROVAL_READ_ACTIONS.has(normalized);
  }
  if (
    normalized === "automations_schedule" ||
    normalized.startsWith("automations_schedule_")
  ) {
    return !FORBIDDEN_SCHEDULE_READ_ACTIONS.has(normalized);
  }
  return FORBIDDEN_PIPELINE_ACTION_PREFIXES.some(
    (prefix) =>
      normalized === prefix.replace(/_$/, "") || normalized.startsWith(prefix),
  );
}

export function truncateText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return value.slice(0, maxChars);
}

export function loadCliOverridesFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): CliCommandOverrideMap {
  const overrides: Partial<Record<DesktopCliPreset, CliCommandOverride>> = {};

  for (const preset of DESKTOP_CLI_PRESETS) {
    const envKey = `OWNEVERYTHING_CLI_COMMAND_${preset.toUpperCase()}`;
    const envCmd = env[envKey]?.trim();
    if (envCmd) {
      if (!SAFE_COMMAND_PATTERN.test(envCmd)) {
        throw new PolicyError(
          "INVALID_CLI_COMMAND",
          `Unsafe CLI executable override for ${preset}`,
        );
      }
      overrides[preset] = { command: envCmd };
    }
  }

  const rawProviderOverrides = env["OWNEVERYTHING_PROVIDER_OVERRIDES"]?.trim();
  if (rawProviderOverrides) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawProviderOverrides);
    } catch {
      throw new PolicyError(
        "INVALID_CLI_COMMAND",
        "Malformed OWNEVERYTHING_PROVIDER_OVERRIDES JSON",
      );
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new PolicyError(
        "INVALID_CLI_COMMAND",
        "OWNEVERYTHING_PROVIDER_OVERRIDES must be a JSON object",
      );
    }
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!(DESKTOP_CLI_PRESETS as readonly string[]).includes(key)) {
        continue;
      }
      if (typeof value !== "string" || !value.trim()) continue;
      const trimmed = value.trim();
      if (
        /[\x00-\x1f]/.test(trimmed) ||
        (!path.isAbsolute(trimmed) && !SAFE_COMMAND_PATTERN.test(trimmed))
      ) {
        throw new PolicyError(
          "INVALID_CLI_COMMAND",
          `Unsafe provider override executable for ${key}`,
        );
      }
      overrides[key as DesktopCliPreset] = { command: trimmed };
    }
  }

  return overrides;
}

function resolveCliCommand(
  preset: DesktopCliPreset,
  overrides?: CliCommandOverrideMap,
): CliCommandOverride {
  const custom = overrides?.[preset];
  if (custom) return custom;

  const envOverrides = loadCliOverridesFromEnv();
  const fromEnv = envOverrides[preset];
  if (fromEnv) return fromEnv;

  return { command: preset };
}

export function buildCliArgs(params: {
  readonly preset: DesktopCliPreset;
  readonly spec: CliCommandOverride;
  readonly prompt: string;
  readonly capabilityProfile: CapabilityProfile;
  readonly localApprovalMode: "standard" | "accept-edits";
  readonly hasBoundEnvironment?: boolean | undefined;
  readonly mcpConfigPath?: string | undefined;
  readonly mcpUrl?: string | undefined;
  readonly model?: string | undefined;
}): string[] {
  const {
    preset,
    spec,
    prompt,
    capabilityProfile,
    localApprovalMode,
    hasBoundEnvironment,
    mcpConfigPath,
    mcpUrl,
    model,
  } = params;
  const isConfined =
    Boolean(hasBoundEnvironment) ||
    capabilityProfile !== "code-execution" ||
    localApprovalMode === "standard";
  if ((preset === "ollama" || preset === "openclaw") && isConfined) {
    throw new PolicyError(
      "ENVIRONMENT_SCOPE_VIOLATION",
      `CLI preset "${preset}" cannot enforce unattended environment confinement (${capabilityProfile}/${localApprovalMode})`,
    );
  }
  if (preset === "gemini" && capabilityProfile === "business") {
    throw new PolicyError(
      "ENVIRONMENT_SCOPE_VIOLATION",
      'CLI preset "gemini" does not support business capability profile confinement',
    );
  }
  switch (preset) {
    case "claude": {
      const confinementArgs: string[] = ["--setting-sources", ""];
      if (capabilityProfile === "business") {
        confinementArgs.push(
          "--permission-mode",
          "default",
          "--tools",
          "",
          "--disallowedTools",
          CLAUDE_BUSINESS_DISALLOWED_TOOLS.join(","),
        );
      } else if (capabilityProfile === "folder-read") {
        confinementArgs.push(
          "--permission-mode",
          "default",
          "--tools",
          "Read,Glob,Grep",
          "--disallowedTools",
          [
            ...CLAUDE_FOLDER_WRITE_DISALLOWED_TOOLS,
            "Edit",
            "Write",
            "MultiEdit",
            "NotebookEdit",
          ].join(","),
        );
      } else if (capabilityProfile === "folder-write") {
        confinementArgs.push(
          "--permission-mode",
          localApprovalMode === "accept-edits" ? "acceptEdits" : "default",
          "--tools",
          "Read,Glob,Grep,Edit,Write,MultiEdit,NotebookEdit",
          "--disallowedTools",
          CLAUDE_FOLDER_WRITE_DISALLOWED_TOOLS.join(","),
        );
      } else {
        confinementArgs.push(
          "--permission-mode",
          localApprovalMode === "accept-edits" ? "acceptEdits" : "default",
        );
        if (localApprovalMode === "standard") {
          confinementArgs.push("--disallowedTools", "Bash,PowerShell");
        }
      }
      const strictMcpArgs = mcpConfigPath
        ? ["--mcp-config", mcpConfigPath, "--strict-mcp-config"]
        : ["--strict-mcp-config"];
      if (spec.args?.length) {
        if (isConfined) {
          return [
            ...spec.args,
            ...confinementArgs,
            ...strictMcpArgs,
            prompt,
          ];
        }
        return mcpConfigPath
          ? [...spec.args, "--mcp-config", mcpConfigPath, prompt]
          : [...spec.args, prompt];
      }
      return [
        "--print",
        ...confinementArgs,
        ...(isConfined
          ? strictMcpArgs
          : mcpConfigPath
            ? ["--mcp-config", mcpConfigPath, "--strict-mcp-config"]
            : []),
        prompt,
      ];
    }
    case "codex": {
      const sandboxMode =
        capabilityProfile === "business" ||
        capabilityProfile === "folder-read" ||
        localApprovalMode === "standard"
          ? "read-only"
          : "workspace-write";
      const fileStoreArgs = isConfined
        ? [
            "-c",
            'cli_auth_credentials_store="file"',
            "-c",
            'mcp_oauth_credentials_store="file"',
          ]
        : [];
      if (spec.args?.length) {
        if (isConfined) {
          return [
            ...spec.args,
            ...fileStoreArgs,
            "--sandbox",
            sandboxMode,
            ...(mcpConfigPath ? ["--mcp-config", mcpConfigPath] : []),
            prompt,
          ];
        }
        return mcpConfigPath
          ? [...spec.args, "--mcp-config", mcpConfigPath, prompt]
          : [...spec.args, prompt];
      }
      return mcpUrl
        ? [
            ...fileStoreArgs,
            "--sandbox",
            sandboxMode,
            "-c",
            `mcp_servers.owneverything.url=${JSON.stringify(mcpUrl)}`,
            "-c",
            'mcp_servers.owneverything.bearer_token_env_var="OWNEVERYTHING_RUN_TOKEN"',
            "exec",
            "--skip-git-repo-check",
            prompt,
          ]
        : [
            ...fileStoreArgs,
            "--sandbox",
            sandboxMode,
            "exec",
            "--skip-git-repo-check",
            prompt,
          ];
    }
    case "gemini": {
      // Unattended Gemini executions always require --sandbox regardless of profile/mode.
      if (spec.args?.length) {
        return [
          ...spec.args,
          "--sandbox",
          ...(mcpConfigPath ? ["--mcp-config", mcpConfigPath] : []),
          prompt,
        ];
      }
      return ["-p", prompt, "--output-format", "json", "--sandbox"];
    }
    case "ollama": {
      if (spec.args?.length) {
        return mcpConfigPath
          ? [...spec.args, "--mcp-config", mcpConfigPath, prompt]
          : [...spec.args, prompt];
      }
      return ["run", model?.trim() || "llama3.2", prompt];
    }
    case "openclaw": {
      if (spec.args?.length) {
        return mcpConfigPath
          ? [...spec.args, "--mcp-config", mcpConfigPath, prompt]
          : [...spec.args, prompt];
      }
      return mcpConfigPath
        ? ["run", "--mcp-config", mcpConfigPath, prompt]
        : ["run", prompt];
    }
  }
}

export function buildScrubbedEnv(params: {
  readonly tempDir: string;
  readonly isolatedHome?: string | undefined;
  readonly codexHome?: string | undefined;
  readonly geminiCliHome?: string | undefined;
  readonly geminiForceFileStorage?: boolean | undefined;
  readonly xdgBaseDir?: string | undefined;
  readonly preserveUserEnv?: boolean | undefined;
  readonly preset?: DesktopCliPreset | undefined;
  readonly capabilityProfile?: CapabilityProfile | undefined;
  readonly localApprovalMode?: "standard" | "accept-edits" | undefined;
  readonly mcpConfigPath?: string | undefined;
  readonly agentId?: string | undefined;
  readonly runId?: string | undefined;
  readonly runToken?: string | undefined;
}): NodeJS.ProcessEnv {
  return {
    PATH: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: params.isolatedHome ?? process.env["HOME"] ?? params.tempDir,
    LANG: process.env["LANG"] ?? "en_US.UTF-8",
    TERM: "dumb",
    TMPDIR: params.tempDir,
    ...(params.preserveUserEnv
      ? {
          ...(process.env["USER"] !== undefined
            ? { USER: process.env["USER"] }
            : {}),
          ...(process.env["LOGNAME"] !== undefined
            ? { LOGNAME: process.env["LOGNAME"] }
            : {}),
        }
      : {}),
    ...(params.xdgBaseDir
      ? {
          XDG_CONFIG_HOME: path.join(params.xdgBaseDir, ".config"),
          XDG_DATA_HOME: path.join(params.xdgBaseDir, ".local", "share"),
          XDG_STATE_HOME: path.join(params.xdgBaseDir, ".local", "state"),
          XDG_CACHE_HOME: path.join(params.xdgBaseDir, ".cache"),
        }
      : {}),
    ...(params.codexHome ? { CODEX_HOME: params.codexHome } : {}),
    ...(params.geminiCliHome ? { GEMINI_CLI_HOME: params.geminiCliHome } : {}),
    ...(params.geminiForceFileStorage
      ? { GEMINI_FORCE_FILE_STORAGE: "true" }
      : {}),
    ...(params.mcpConfigPath
      ? { OWNEVERYTHING_MCP_CONFIG: params.mcpConfigPath }
      : {}),
    ...(params.agentId ? { OWNEVERYTHING_AGENT_ID: params.agentId } : {}),
    ...(params.runId ? { OWNEVERYTHING_RUN_ID: params.runId } : {}),
    ...(params.preset ? { OWNEVERYTHING_CLI_PRESET: params.preset } : {}),
    ...(params.capabilityProfile
      ? { OWNEVERYTHING_CAPABILITY_PROFILE: params.capabilityProfile }
      : {}),
    ...(params.localApprovalMode
      ? { OWNEVERYTHING_LOCAL_APPROVAL_MODE: params.localApprovalMode }
      : {}),
    ...(params.preset === "codex" && params.runToken
      ? { OWNEVERYTHING_RUN_TOKEN: params.runToken }
      : {}),
  };
}

function scrubToken(text: string, secret?: string): string {
  if (!secret || !text) return text;
  return text.split(secret).join("[REDACTED]");
}

async function spawnScrubbedProcess(params: {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly stdinData?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly processLedger?: ProcessLedger | undefined;
  readonly processKind?: "script" | "cli" | undefined;
  readonly threadId?: string | null | undefined;
}): Promise<{
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly aborted: boolean;
}> {
  if (params.signal?.aborted) {
    return { code: null, stdout: "", stderr: "", timedOut: true, aborted: true };
  }

  const kind = params.processKind ?? "script";
  const startedAtMs = Date.now();
  const marker = `${kind}:${startedAtMs}:${randomUUID().slice(0, 8)}`;
  const child = spawn(params.command, [...params.args], {
    shell: false,
    cwd: params.cwd,
    env: {
      ...params.env,
      [OE_LEDGER_MARKER]: marker,
    },
    detached: process.platform !== "win32",
    stdio: [params.stdinData !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
  });
  const pid = child.pid ?? null;

  let stdout = "";
  let stderr = "";
  let timedOut = false;
  let aborted = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;

  const killGroup = (sig: NodeJS.Signals) => {
    if (process.platform !== "win32" && child.pid) {
      try {
        process.kill(-child.pid, sig);
        return;
      } catch {
        // Fall back to direct child signal.
      }
    }
    try {
      child.kill(sig);
    } catch {
      // ignore
    }
  };

  const terminate = () => {
    killGroup("SIGTERM");
    killTimer = setTimeout(() => {
      killGroup("SIGKILL");
    }, 1500);
    killTimer.unref?.();
  };

  const exitPromise = new Promise<number | null>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      params.signal?.removeEventListener("abort", onAbort);
      fn();
    };
    const onAbort = () => {
      timedOut = true;
      aborted = true;
      terminate();
    };
    params.signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, params.timeoutMs);
    timer.unref?.();

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_CAPTURE_BYTES) {
        stdout += chunk.toString("utf8", 0, MAX_CAPTURE_BYTES - stdout.length);
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_CAPTURE_BYTES) {
        stderr += chunk.toString("utf8", 0, MAX_CAPTURE_BYTES - stderr.length);
      }
    });

    if (child.stdin) {
      child.stdin.on("error", () => {});
      if (params.stdinData !== undefined) {
        child.stdin.write(params.stdinData);
      }
      child.stdin.end();
    }

    child.once("error", (err) => finish(() => reject(err)));
    child.once("close", (code) => finish(() => resolve(code)));
  });

  if (pid && params.processLedger) {
    try {
      await params.processLedger.registerChildProcess({
        pid,
        pgid: process.platform !== "win32" ? pid : null,
        startedAtMs,
        kind,
        commandName: path.basename(params.command),
        marker,
        threadId: params.threadId ?? null,
      });
    } catch (regErr) {
      terminate();
      await exitPromise.catch(() => {});
      throw regErr;
    }
  }

  try {
    const code = await exitPromise;
    return { code, stdout, stderr, timedOut, aborted };
  } finally {
    if (pid && params.processLedger) {
      await params.processLedger
        .markChildExited(pid, startedAtMs)
        .catch(() => {});
    }
  }
}

/**
 * Evaluates gatekeeper script output for silent-tick suppression:
 * - exit 0 + empty/whitespace stdout -> normalized `""` (silent_tick)
 * - exit 0 + JSON `{ silent: true }` or `{ wakeAgent: false }` -> `{ wakeAgent: false }` (silent_tick)
 */
export function normalizeGatekeeperStdout(
  exitCode: number,
  stdout: string,
): string {
  if (exitCode !== 0) return stdout;
  const trimmed = stdout.trim();
  if (trimmed.length === 0) return "";
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      if (record["silent"] === true || record["wakeAgent"] === false) {
        return JSON.stringify({ ...record, wakeAgent: false });
      }
    }
  } catch {
    // Plain-text output passes through.
  }
  return trimmed;
}

function buildCommandPreview(step: ScheduledScriptStep): string {
  const spec = step.spec;
  if (step.kind === "cli") {
    const preset = typeof spec["preset"] === "string" ? spec["preset"] : "claude";
    const prompt = typeof spec["prompt"] === "string" ? spec["prompt"] : "";
    return `${preset}: ${prompt.slice(0, 200)}`.trim();
  }
  if (step.kind === "action") {
    const action = typeof spec["action"] === "string" ? spec["action"] : "action";
    return `action ${action}`;
  }
  const cmd =
    typeof spec["command"] === "string"
      ? spec["command"]
      : typeof spec["scriptPath"] === "string"
        ? spec["scriptPath"]
        : "script";
  const args = Array.isArray(spec["args"])
    ? spec["args"].filter((a): a is string => typeof a === "string").join(" ")
    : "";
  return `${cmd} ${args}`.trim().slice(0, 2000) || "script";
}

function toMcpToolName(actionName: string): string {
  return actionName.replace(/[^A-Za-z0-9_-]/g, "_");
}

function isValidPipelineRiskTier(value: unknown): value is RiskTier {
  return (
    value === "read" ||
    value === "internal_write" ||
    value === "external_effect" ||
    value === "destructive" ||
    value === "admin"
  );
}

function extractActionsDescribeRiskTier(
  rawResult: unknown,
  actionName: string,
): RiskTier | null {
  if (!rawResult || typeof rawResult !== "object" || Array.isArray(rawResult)) {
    return null;
  }
  const r = rawResult as Record<string, unknown>;
  let payload: unknown = r["structuredContent"] ?? null;
  if (!payload && Array.isArray(r["content"])) {
    for (const part of r["content"]) {
      if (
        part &&
        typeof part === "object" &&
        (part as { type?: unknown }).type === "text" &&
        typeof (part as { text?: unknown }).text === "string"
      ) {
        try {
          payload = JSON.parse((part as { text: string }).text);
          break;
        } catch {
          // ignore non-JSON content part
        }
      }
    }
  }
  if (!payload) {
    payload = r;
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return null;
  }
  const pObj = payload as Record<string, unknown>;
  const candidates: Array<Record<string, unknown>> = [];
  if (Array.isArray(pObj["actions"])) {
    for (const item of pObj["actions"]) {
      if (item && typeof item === "object" && !Array.isArray(item)) {
        candidates.push(item as Record<string, unknown>);
      }
    }
  } else if (
    pObj["action"] &&
    typeof pObj["action"] === "object" &&
    !Array.isArray(pObj["action"])
  ) {
    candidates.push(pObj["action"] as Record<string, unknown>);
  } else {
    candidates.push(pObj);
  }
  const mcpAlias = toMcpToolName(actionName);
  const matched =
    candidates.find((c) => {
      const n = c["canonicalName"] ?? c["name"] ?? c["action"];
      return n === actionName || n === mcpAlias;
    }) ?? (candidates.length === 1 ? candidates[0] : undefined);
  if (!matched) {
    return null;
  }
  if (isValidPipelineRiskTier(matched["riskTier"])) {
    return matched["riskTier"];
  }
  if (matched["destructive"] === true) {
    return "destructive";
  }
  if (matched["external"] === true) {
    return "external_effect";
  }
  if (matched["kind"] === "read") {
    return "read";
  }
  return null;
}

function assertPipelineActionAllowedByAuthority(params: {
  readonly actionName: string;
  readonly tier: RiskTier;
  readonly authority: WorkspaceAuthority;
  readonly environmentName: string;
}): void {
  const decision = params.authority[params.tier];
  if (decision !== "allow") {
    throw new PolicyError(
      "POLICY_DENIED",
      `Pipeline action "${params.actionName}" (${params.tier}) is blocked by environment '${params.environmentName}' authority policy (${decision})`,
    );
  }
}

function resolveRequestedWorkingDir(
  explicitWorkingDir: string | null | undefined,
  grantedFolders: readonly string[],
  expectedGrantPins?: ReadonlyMap<string, PinnedDirectoryIdentity | Error>,
): string {
  if (!explicitWorkingDir || explicitWorkingDir.trim().length === 0) {
    throw new PolicyError(
      "EXPLICIT_WORKING_DIR_REQUIRED",
      "Explicit workingDir is required for paired execution (implicit first-folder fallback is disabled)",
    );
  }
  return assertGrantedWorkingDir(
    explicitWorkingDir.trim(),
    grantedFolders,
    expectedGrantPins ? { expectedGrantPins } : undefined,
  );
}

function isExplicitResumeAfterApprovalFieldError(err: unknown): boolean {
  if (!(err instanceof WorkspaceActionError)) {
    return false;
  }
  return (
    (err.status === 400 ||
      err.status === 422 ||
      err.code === "INVALID_INPUT" ||
      err.code === "VALIDATION_ERROR") &&
    /resumeAfterApproval/i.test(err.message) &&
    /unrecognized|unexpected|unknown|invalid/i.test(err.message)
  );
}

function isExplicitRunIdFieldError(err: unknown): boolean {
  if (!(err instanceof WorkspaceActionError)) {
    return false;
  }
  return (
    (err.status === 400 ||
      err.status === 422 ||
      err.code === "INVALID_INPUT" ||
      err.code === "VALIDATION_ERROR") &&
    /\brunId\b/i.test(err.message) &&
    /unrecognized|unexpected|unknown|invalid/i.test(err.message)
  );
}

function isGenericZodBadRequestError(err: unknown): boolean {
  return (
    err instanceof WorkspaceActionError &&
    err.status === 400 &&
    !err.code &&
    err.message.trim() === "Check the submitted fields"
  );
}

function isTerminalLeaseReactivationError(err: unknown): boolean {
  if (!(err instanceof WorkspaceActionError)) {
    return false;
  }
  if (
    err.code === "UNKNOWN_ACTION" ||
    err.code === "NOT_IMPLEMENTED" ||
    err.status === 501 ||
    err.status === 408 ||
    err.status === 429
  ) {
    return false;
  }
  if (err.status === 404) {
    return (
      err.code === "NOT_FOUND" ||
      /scheduled run|not found|skipped_offline/i.test(err.message)
    );
  }
  if (err.status >= 400 && err.status < 500) {
    return true;
  }
  return (
    err.code === "CONFLICT" ||
    err.code === "FORBIDDEN" ||
    err.code === "NOT_FOUND" ||
    err.code === "INVALID_INPUT" ||
    err.code === "VALIDATION_ERROR"
  );
}

export class PairedRunner {
  readonly #fetchFn?: typeof fetch | undefined;
  #cliCommands?: CliCommandOverrideMap | undefined;
  readonly #hooks: PairedRunnerHooks;
  readonly #tempRoot?: string | undefined;
  readonly #minBackoffMs?: number | undefined;
  readonly #maxBackoffMs?: number | undefined;
  readonly #leaseSeconds: number;
  readonly #leaseRenewIntervalMs: number;
  #processLedger?: ProcessLedger | undefined;
  #store?: ThreadStore | undefined;
  #threadHost?: ThreadHost | undefined;
  #gateway?: SemanticMcpGateway | undefined;
  #connectionRegistry?: WorkspaceConnectionRegistry | undefined;
  #verifyDeviceGrant: DeviceGrantVerifier;
  #resolveDeviceGrant?: DeviceGrantResolver | undefined;
  readonly #workspaces = new Map<string, WorkspaceRuntime>();
  readonly #pausedCheckpoints = new Map<string, PausedCheckpointEntry>();
  readonly #activeLeaseRenewers = new Set<() => Promise<void>>();
  readonly #abortController = new AbortController();
  #localWorkspaceConfig: PairedWorkspaceConfig | null = null;
  #grantedFolders: string[] = [];
  #scopedGrantedFolders: ScopedGrantedFolder[] = [];
  #grantedFoldersByPrincipal = new Map<string, string[]>();
  #hasExplicitScopedGrants = false;
  #pinnedGlobalGrants = new Map<string, PinnedDirectoryIdentity | Error>();
  #pinnedGrantsByPrincipal = new Map<
    string,
    Map<string, PinnedDirectoryIdentity | Error>
  >();
  #pinHydrationPromise: Promise<void> = Promise.resolve();
  readonly #authoritativeCatalogCache = new WeakMap<
    WorkspaceClient,
    Promise<ReadonlyMap<string, RiskTier>>
  >();
  readonly #authoritativeDescribeCache = new WeakMap<
    WorkspaceClient,
    Map<string, RiskTier>
  >();
  #closed = false;

  constructor(options: PairedRunnerOptions = {}) {
    this.#fetchFn = options.fetchFn;
    this.#cliCommands = options.cliCommands;
    this.#hooks = options.hooks ?? {};
    this.#tempRoot = options.tempRoot;
    this.#minBackoffMs = options.minBackoffMs;
    this.#maxBackoffMs = options.maxBackoffMs;
    this.#leaseSeconds = Math.max(30, Math.min(3600, options.leaseSeconds ?? 300));
    this.#leaseRenewIntervalMs =
      options.leaseRenewIntervalMs ??
      Math.max(10_000, Math.floor(this.#leaseSeconds * 500));
    this.#processLedger = options.processLedger;
    this.#store = options.store;
    this.#threadHost = options.threadHost;
    this.#gateway = options.gateway;
    this.#connectionRegistry = options.connectionRegistry;
    this.#verifyDeviceGrant = options.verifyDeviceGrant ?? (() => false);
    this.#resolveDeviceGrant = options.resolveDeviceGrant;
  }

  setProcessLedger(processLedger: ProcessLedger | undefined): void {
    this.#processLedger = processLedger;
  }

  setThreadStore(store: ThreadStore | undefined): void {
    this.#store = store;
  }

  setThreadHost(threadHost: ThreadHost | undefined): void {
    this.#threadHost = threadHost;
  }

  setGateway(gateway: SemanticMcpGateway | undefined): void {
    this.#gateway = gateway;
  }

  setConnectionRegistry(
    registry: WorkspaceConnectionRegistry | undefined,
  ): void {
    this.#connectionRegistry = registry;
  }

  setVerifyDeviceGrant(verifier: DeviceGrantVerifier): void {
    this.#verifyDeviceGrant = verifier;
  }

  setResolveDeviceGrant(resolver: DeviceGrantResolver | undefined): void {
    this.#resolveDeviceGrant = resolver;
  }

  setCliCommands(cliCommands: CliCommandOverrideMap | undefined): void {
    this.#cliCommands = cliCommands;
  }

  restorePausedCheckpoints(entries: readonly PausedCheckpointEntry[]): number {
    for (const entry of entries) {
      this.#pausedCheckpoints.set(entry.approvalId, entry);
    }
    return entries.length;
  }

  async hydratePausedCheckpointsFromStore(): Promise<number> {
    if (!this.#store) return 0;
    try {
      const entries = await this.#store.listPausedCheckpoints();
      return this.restorePausedCheckpoints(entries);
    } catch (err) {
      this.#hooks.onDiagnostic?.(
        `Failed to hydrate paused checkpoints from store: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return 0;
    }
  }

  async #persistPausedCheckpoint(entry: PausedCheckpointEntry): Promise<void> {
    if (!this.#store) return;
    try {
      await this.#store.upsertPausedCheckpoint(entry);
    } catch (err) {
      this.#hooks.onDiagnostic?.(
        `Failed to persist paused checkpoint ${entry.approvalId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  async #removePersistedPausedCheckpoint(approvalId: string): Promise<void> {
    if (!this.#store) return;
    try {
      await this.#store.deletePausedCheckpoint(approvalId);
    } catch (err) {
      this.#hooks.onDiagnostic?.(
        `Failed to remove persisted paused checkpoint ${approvalId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  async #withLeaseRenewal<T>(
    rt: WorkspaceRuntime,
    kind: "schedule" | "agent",
    runId: string,
    leaseToken: string | null | undefined,
    fn: (leaseSignal: AbortSignal) => Promise<T>,
    options?: {
      readonly abortController?: AbortController | undefined;
      readonly onLeaseLost?: (() => Promise<void> | void) | undefined;
    },
  ): Promise<T> {
    const leaseAbortController = new AbortController();
    if (!leaseToken || this.#closed) {
      return fn(leaseAbortController.signal);
    }
    const action =
      kind === "schedule"
        ? "automations.schedule.renewPairedLease"
        : "agents.paired.renewRunLease";
    let disabledByMissingAction = false;
    let inFlight = false;
    let leaseLost = false;
    let leaseLossError: PolicyError | null = null;

    const renewOnce = async () => {
      if (this.#closed || disabledByMissingAction || inFlight || leaseLost) {
        return;
      }
      inFlight = true;
      try {
        await rt.client.callAction(
          action,
          { runId, leaseToken, leaseSeconds: this.#leaseSeconds },
          `renew-${kind}:${runId}:${Date.now()}`,
        );
      } catch (err) {
        if (err instanceof WorkspaceActionError) {
          const isUnknownAction =
            err.code === "UNKNOWN_ACTION" ||
            /unknown action/i.test(err.message);
          if (isUnknownAction) {
            disabledByMissingAction = true;
            return;
          }
          if (
            err.status === 409 ||
            err.status === 410 ||
            err.status === 404 ||
            err.code === "CONFLICT" ||
            err.code === "NOT_FOUND"
          ) {
            leaseLost = true;
            leaseLossError = new PolicyError(
              "LEASE_LOST",
              `Lease lost for ${kind} ${runId}: ${err.message}`,
            );
            leaseAbortController.abort();
            options?.abortController?.abort();
            try {
              await options?.onLeaseLost?.();
            } catch {
              // best effort cleanup
            }
            return;
          }
        }
        this.#hooks.onDiagnostic?.(
          `Lease renewal warning for ${kind} ${runId}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      } finally {
        inFlight = false;
      }
    };

    this.#activeLeaseRenewers.add(renewOnce);
    const timer = setInterval(() => {
      void renewOnce();
    }, this.#leaseRenewIntervalMs);
    timer.unref?.();
    try {
      const outcome = await fn(leaseAbortController.signal);
      if (leaseLost && leaseLossError) {
        throw leaseLossError;
      }
      return outcome;
    } finally {
      clearInterval(timer);
      this.#activeLeaseRenewers.delete(renewOnce);
    }
  }

  #getAuthoritativeCatalogRiskMap(
    client: WorkspaceClient,
    signal?: AbortSignal,
  ): Promise<ReadonlyMap<string, RiskTier>> {
    const existing = this.#authoritativeCatalogCache.get(client);
    if (existing) {
      return existing;
    }
    const promise = (async () => {
      const rpcResp = await client.callMcp<{
        result?: {
          tools?: Array<{
            name?: unknown;
            _meta?: Record<string, unknown>;
          }>;
        };
        error?: { message?: string };
      }>(
        {
          jsonrpc: "2.0",
          id: `catalog-${randomUUID()}`,
          method: "tools/list",
          params: {},
        },
        { tools: "all", meta: true, ...(signal ? { signal } : {}) },
      );
      if (rpcResp?.error) {
        throw new Error(
          rpcResp.error.message ?? "Upstream tools/list catalog fetch failed",
        );
      }
      const tools = rpcResp?.result?.tools;
      if (!Array.isArray(tools)) {
        throw new Error(
          "Upstream tools/list?tools=all&meta=1 returned invalid tools array",
        );
      }
      const map = new Map<string, RiskTier>();
      for (const tool of tools) {
        if (!tool || typeof tool !== "object") continue;
        const mcpName = typeof tool.name === "string" ? tool.name.trim() : "";
        const rawMeta = tool._meta?.["owneverything/action"];
        if (!rawMeta || typeof rawMeta !== "object" || Array.isArray(rawMeta)) {
          continue;
        }
        const metaObj = rawMeta as Record<string, unknown>;
        const canonicalName =
          typeof metaObj["canonicalName"] === "string"
            ? metaObj["canonicalName"].trim()
            : "";
        const riskTier = metaObj["riskTier"];
        if (!isValidPipelineRiskTier(riskTier)) {
          continue;
        }
        if (canonicalName) {
          map.set(canonicalName, riskTier);
          map.set(toMcpToolName(canonicalName), riskTier);
        }
        if (mcpName) {
          map.set(mcpName, riskTier);
        }
      }
      return map as ReadonlyMap<string, RiskTier>;
    })().catch((err) => {
      if (this.#authoritativeCatalogCache.get(client) === promise) {
        this.#authoritativeCatalogCache.delete(client);
      }
      throw err;
    });
    this.#authoritativeCatalogCache.set(client, promise);
    return promise;
  }

  async #resolveAuthoritativeActionRiskTier(
    client: WorkspaceClient,
    actionName: string,
    environmentName: string,
    signal?: AbortSignal,
  ): Promise<RiskTier> {
    try {
      const catalog = await this.#getAuthoritativeCatalogRiskMap(client, signal);
      const fromCatalog =
        catalog.get(actionName) ?? catalog.get(toMcpToolName(actionName));
      if (fromCatalog) {
        return fromCatalog;
      }
    } catch {
      // Fall through to actions_describe if tools/list?tools=all&meta=1 is unavailable or fails.
    }

    let descCache = this.#authoritativeDescribeCache.get(client);
    if (!descCache) {
      descCache = new Map<string, RiskTier>();
      this.#authoritativeDescribeCache.set(client, descCache);
    }
    const cachedDesc = descCache.get(actionName);
    if (cachedDesc) {
      return cachedDesc;
    }

    try {
      const descResp = await client.callMcp<{
        result?: unknown;
        error?: { message?: string };
      }>(
        {
          jsonrpc: "2.0",
          id: `describe-${randomUUID()}`,
          method: "tools/call",
          params: {
            name: "actions_describe",
            arguments: { actions: [actionName] },
          },
        },
        signal ? { signal } : {},
      );
      if (!descResp?.error && descResp?.result !== undefined) {
        const describedTier = extractActionsDescribeRiskTier(
          descResp.result,
          actionName,
        );
        if (describedTier) {
          descCache.set(actionName, describedTier);
          return describedTier;
        }
      }
    } catch {
      // Fail closed below.
    }

    throw new PolicyError(
      "POLICY_DENIED",
      `Pipeline action "${actionName}" lacks authoritative MCP risk classification under bound environment '${environmentName}'`,
    );
  }

  async #issueUnattendedGatewaySession(params: {
    readonly workspaceConnectionId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly triggerKind: "agent_run" | "scheduled";
    readonly prompt: string;
    readonly workingDir?: string | null | undefined;
    readonly upstreamClient?: WorkspaceClient | undefined;
    readonly actorKind?: "user" | "agent" | undefined;
    readonly agentId?: string | null | undefined;
    readonly runId?: string | null | undefined;
    readonly skipThreadTurnCreation?: boolean | undefined;
    readonly executionPolicy?: ExecutionPolicy | undefined;
    readonly environmentKind?: EnvironmentKind | undefined;
    readonly environmentConfig?: Record<string, unknown> | undefined;
    readonly referenceRoots?: readonly ReferenceRepoRoot[] | undefined;
    readonly referenceOnly?: boolean | undefined;
  }): Promise<{ readonly sessionId: string; readonly url: string; readonly token: string } | null> {
    if (!this.#gateway || !this.#connectionRegistry) {
      return null;
    }
    const conn = this.#connectionRegistry.getConnection(
      params.workspaceConnectionId,
    );
    if (!conn || conn.status !== "connected") {
      throw new PolicyError(
        "CONNECTION_UNAVAILABLE",
        `Workspace connection "${params.workspaceConnectionId}" is not active for unattended execution`,
      );
    }
    const trimmedDir = params.workingDir?.trim() || null;
    const executionPolicy =
      params.executionPolicy ??
      (trimmedDir
        ? UNATTENDED_GRANTED_FOLDER_POLICY
        : UNATTENDED_WORKSPACE_POLICY);
    const environmentKind: EnvironmentKind =
      params.environmentKind ??
      (trimmedDir ? "granted-folder" : "workspace-only");
    const environmentConfig: Record<string, unknown> =
      params.environmentConfig ?? (trimmedDir ? { cwd: trimmedDir } : {});

    if (!params.skipThreadTurnCreation && this.#store) {
      let existingThread = false;
      try {
        await this.#store.getThreadSnapshot(params.threadId);
        existingThread = true;
      } catch {
        existingThread = false;
      }
      if (existingThread) {
        const binding = await this.#store.getThreadWorkspaceBinding(
          params.threadId,
          conn.id,
        );
        if (
          !binding ||
          binding.installationId !== conn.installationId ||
          binding.memberId !== conn.memberId
        ) {
          throw new PolicyError(
            "PRINCIPAL_MISMATCH",
            `Thread "${params.threadId}" is bound to another workspace principal`,
          );
        }
      } else {
        await this.#store.createThread({
          id: params.threadId,
          title: `Unattended run ${params.turnId}`,
          workspaceConnectionId: conn.id,
          executionPolicy,
          environmentKind,
          environmentConfig,
          originKind: params.triggerKind === "agent_run" ? "agent_run" : "automation",
          originRef: params.turnId,
          agentRunId: params.runId ?? null,
          connection: conn,
        });
      }
      await this.#store.acceptTurn({
        threadId: params.threadId,
        turnId: params.turnId,
        userMessageId: `msg-${params.turnId}`,
        text: params.prompt,
        attachments: [],
        providerSessionId: null,
        principalKind: "automation",
        triggerKind: params.triggerKind,
      });
      await this.#store.updateTurnStatus({
        turnId: params.turnId,
        threadId: params.threadId,
        status: "running",
      });
    }
    return this.#gateway.issueSession({
      threadId: params.threadId,
      turnId: params.turnId,
      workspaceConnectionId: conn.id,
      memberId: conn.memberId,
      generation: conn.generation,
      executionPolicy,
      principalKind: "automation",
      triggerKind: params.triggerKind,
      actorKind:
        params.actorKind ??
        (params.triggerKind === "agent_run" ? "agent" : "user"),
      agentId: params.agentId ?? null,
      runId: params.runId ?? null,
      ...(params.referenceOnly ? {} : { upstreamClient: params.upstreamClient }),
      ...(params.referenceRoots && params.referenceRoots.length > 0
        ? {
            referenceRoots: params.referenceRoots,
            getGrantedFolders: () => this.#getGrantedFoldersForWorkspace(conn.id),
          }
        : {}),
      ...(params.referenceOnly ? { referenceOnly: true } : {}),
    });
  }

  async #projectScheduledThreadTurn(params: {
    readonly workspaceConnectionId: string;
    readonly scheduleId?: string | null | undefined;
    readonly scheduleName?: string | null | undefined;
    readonly runId: string;
    readonly threadMode?: string | null | undefined;
    readonly threadKey?: string | null | undefined;
    readonly workingDir?: string | null | undefined;
    readonly preset?: string | null | undefined;
    readonly turnId: string;
    readonly prompt: string;
    readonly resumeExistingTurn?: boolean | undefined;
    readonly executionPolicy?: ExecutionPolicy | undefined;
    readonly environmentKind?: EnvironmentKind | undefined;
    readonly environmentConfig?: Record<string, unknown> | undefined;
    readonly onInterrupt?: (() => Promise<void> | void) | undefined;
  }): Promise<{
    readonly threadId: string;
    readonly abortController: AbortController;
  } | null> {
    if (!this.#connectionRegistry) {
      return null;
    }
    const conn = this.#connectionRegistry.getConnection(
      params.workspaceConnectionId,
    );
    if (!conn || conn.status !== "connected") {
      return null;
    }
    const threadId = resolveScheduledProjectionThreadId({
      workspaceId: conn.id,
      memberId: conn.memberId,
      runId: params.runId,
      scheduleId: params.scheduleId,
      threadMode: params.threadMode,
      threadKey: params.threadKey,
    });
    const mode = (params.threadMode ?? "fresh").trim().toLowerCase();
    const isPersistent =
      mode === "persistent" || mode === "keyed" || mode === "reuse";
    const effectiveThreadKey =
      params.threadKey?.trim() ||
      (isPersistent && params.scheduleId
        ? `schedule:${params.scheduleId}`
        : null);
    const trimmedDir = params.workingDir?.trim() || null;
    const executionPolicy =
      params.executionPolicy ??
      (trimmedDir
        ? UNATTENDED_GRANTED_FOLDER_POLICY
        : UNATTENDED_WORKSPACE_POLICY);
    const environmentKind: EnvironmentKind =
      params.environmentKind ??
      (trimmedDir ? "granted-folder" : "workspace-only");
    const environmentConfig: Record<string, unknown> = {
      ...(trimmedDir ? { cwd: trimmedDir } : {}),
      ...(params.environmentConfig ?? {}),
      ...(params.preset ? { preset: params.preset, providerId: params.preset } : {}),
    };
    const title =
      params.scheduleName?.trim() ||
      `Scheduled run ${effectiveThreadKey || params.runId}`;

    if (this.#threadHost) {
      await this.#threadHost.ensureAutomationThread({
        threadId,
        title,
        workspaceConnectionId: conn.id,
        executionPolicy,
        environmentKind,
        environmentConfig,
        originKind: "automation",
        originRef: params.scheduleName?.trim() || effectiveThreadKey || params.runId,
        scheduleId: params.scheduleId ?? null,
        scheduleRunId: params.runId,
        threadKey: effectiveThreadKey,
      });
      if (params.resumeExistingTurn) {
        const { abortController } = await this.#threadHost.resumeProjectedTurn({
          threadId,
          turnId: params.turnId,
          onInterrupt: params.onInterrupt,
        });
        return { threadId, abortController };
      }
      const { abortController } = await this.#threadHost.beginProjectedTurn({
        threadId,
        turnId: params.turnId,
        prompt: params.prompt,
        principalKind: "automation",
        triggerKind: "scheduled",
        onInterrupt: params.onInterrupt,
      });
      return { threadId, abortController };
    }

    if (!this.#store) {
      return null;
    }

    let existingThread = false;
    try {
      await this.#store.getThreadSnapshot(threadId);
      existingThread = true;
    } catch {
      existingThread = false;
    }
    if (existingThread) {
      const binding = await this.#store.getThreadWorkspaceBinding(
        threadId,
        conn.id,
      );
      if (
        !binding ||
        binding.installationId !== conn.installationId ||
        binding.memberId !== conn.memberId
      ) {
        throw new PolicyError(
          "PRINCIPAL_MISMATCH",
          `Scheduled projection thread "${threadId}" does not match current workspace/member binding`,
        );
      }
      await this.#store
        .updateThreadRunMetadata({
          threadId,
          originKind: "automation",
          originRef:
            params.scheduleName?.trim() || effectiveThreadKey || params.runId,
          scheduleId: params.scheduleId ?? null,
          scheduleRunId: params.runId,
          threadKey: effectiveThreadKey,
        })
        .catch(() => {});
    } else {
      await this.#store.createThread({
        id: threadId,
        title,
        workspaceConnectionId: conn.id,
        executionPolicy,
        environmentKind,
        environmentConfig,
        originKind: "automation",
        originRef:
          params.scheduleName?.trim() || effectiveThreadKey || params.runId,
        scheduleId: params.scheduleId ?? null,
        scheduleRunId: params.runId,
        threadKey: effectiveThreadKey,
        connection: conn,
      });
    }
    if (!params.resumeExistingTurn) {
      await this.#store.acceptTurn({
        threadId,
        turnId: params.turnId,
        userMessageId: `msg-${params.turnId}`,
        text: params.prompt,
        attachments: [],
        providerSessionId: null,
        principalKind: "automation",
        triggerKind: "scheduled",
      });
    }
    await this.#store.updateTurnStatus({
      turnId: params.turnId,
      threadId,
      status: "running",
    });
    return { threadId, abortController: new AbortController() };
  }

  async #assertDeviceGrant(
    req: DeviceExecutionGrantRequest,
  ): Promise<DeviceExecutionGrant | null> {
    if (this.#resolveDeviceGrant) {
      const resolved = await this.#resolveDeviceGrant(req);
      if (!resolved) {
        throw new PolicyError(
          "DEVICE_EXECUTION_GRANT_REQUIRED",
          `DEVICE_EXECUTION_GRANT_REQUIRED: On-device execution grant required for schedule "${req.scheduleId}" in "${req.workingDir}"`,
        );
      }
      if (resolved === true) {
        return null;
      }
      if (resolved.status !== "active") {
        throw new PolicyError(
          "DEVICE_EXECUTION_GRANT_REQUIRED",
          `DEVICE_EXECUTION_GRANT_REQUIRED: On-device execution grant required for schedule "${req.scheduleId}" in "${req.workingDir}"`,
        );
      }
      return resolved;
    }
    const granted = await this.#verifyDeviceGrant(req);
    if (!granted) {
      throw new PolicyError(
        "DEVICE_EXECUTION_GRANT_REQUIRED",
        `DEVICE_EXECUTION_GRANT_REQUIRED: On-device execution grant required for schedule "${req.scheduleId}" in "${req.workingDir}"`,
      );
    }
    return this.#findMatchingStoreGrant(req);
  }

  async #tryResolveDeviceGrantOptional(
    req: DeviceExecutionGrantRequest,
  ): Promise<DeviceExecutionGrant | null> {
    if (this.#resolveDeviceGrant) {
      const resolved = await this.#resolveDeviceGrant(req);
      if (
        resolved &&
        typeof resolved === "object" &&
        resolved.status === "active"
      ) {
        return resolved;
      }
      return null;
    }
    return this.#findMatchingStoreGrant(req);
  }

  async #findMatchingStoreGrant(
    req: DeviceExecutionGrantRequest,
  ): Promise<DeviceExecutionGrant | null> {
    if (!this.#store || !this.#connectionRegistry) return null;
    const conn = this.#connectionRegistry.getConnection(req.workspaceId);
    if (!conn || conn.status !== "connected" || !conn.memberId) {
      return null;
    }
    const primary = await this.#store.findActiveDeviceExecutionGrant({
      workspaceId: conn.installationId || conn.id,
      memberId: conn.memberId,
      scheduleId: req.scheduleId,
      commandIdentity: req.commandIdentity,
      workingDir: req.workingDir,
      configVersion: req.configVersion,
    });
    if (primary && primary.status === "active") {
      return primary;
    }
    if (conn.installationId && conn.installationId !== conn.id) {
      const byConnId = await this.#store.findActiveDeviceExecutionGrant({
        workspaceId: conn.id,
        memberId: conn.memberId,
        scheduleId: req.scheduleId,
        commandIdentity: req.commandIdentity,
        workingDir: req.workingDir,
        configVersion: req.configVersion,
      });
      if (byConnId && byConnId.status === "active") {
        return byConnId;
      }
    }
    return null;
  }

  async #resolveUnifiedScheduleEnvironmentState(
    workspaceId: string,
    scheduleId: string,
    configVersion?: string,
  ): Promise<{
    readonly unifiedEnvironmentId: string | null;
    readonly grants: readonly DeviceExecutionGrant[];
  }> {
    if (!this.#store || !this.#connectionRegistry) {
      return { unifiedEnvironmentId: null, grants: [] };
    }
    const conn = this.#connectionRegistry.getConnection(workspaceId);
    if (!conn || conn.status !== "connected" || !conn.memberId) {
      return { unifiedEnvironmentId: null, grants: [] };
    }
    const primaryGrants =
      await this.#store.findAllActiveScheduleGrantsForConfig({
        workspaceId: conn.installationId || conn.id,
        memberId: conn.memberId,
        scheduleId,
        ...(configVersion !== undefined ? { configVersion } : {}),
      });
    const extraGrants =
      conn.installationId && conn.installationId !== conn.id
        ? await this.#store.findAllActiveScheduleGrantsForConfig({
            workspaceId: conn.id,
            memberId: conn.memberId,
            scheduleId,
            ...(configVersion !== undefined ? { configVersion } : {}),
          })
        : [];
    const byId = new Map<string, DeviceExecutionGrant>();
    for (const g of [...primaryGrants, ...extraGrants]) {
      if (g.status === "active" && !byId.has(g.id)) {
        byId.set(g.id, g);
      }
    }
    const grants = [...byId.values()];
    if (grants.length === 0) {
      return { unifiedEnvironmentId: null, grants };
    }
    const distinctEnvIds = new Set(grants.map((g) => g.environmentId ?? null));
    if (distinctEnvIds.size > 1) {
      throw new PolicyError(
        "ENVIRONMENT_SCOPE_VIOLATION",
        "Automation grants span multiple environments; re-authorize in a single environment.",
      );
    }
    return {
      unifiedEnvironmentId: grants[0]!.environmentId ?? null,
      grants,
    };
  }

  async #findActiveEnvironmentGrantForSchedule(
    workspaceId: string,
    scheduleId: string,
    configVersion?: string,
  ): Promise<DeviceExecutionGrant | null> {
    const { unifiedEnvironmentId, grants } =
      await this.#resolveUnifiedScheduleEnvironmentState(
        workspaceId,
        scheduleId,
        configVersion,
      );
    if (!unifiedEnvironmentId) {
      return null;
    }
    return (
      grants.find((g) => g.environmentId === unifiedEnvironmentId) ?? null
    );
  }

  #pinGrantPath(grantPath: string): PinnedDirectoryIdentity | Error {
    try {
      return pinDirectoryIdentity(grantPath);
    } catch (err) {
      return err instanceof Error ? err : new Error(String(err));
    }
  }

  async hydrateGrantPinsFromStore(): Promise<void> {
    if (!this.#store) return;
    const run = (async () => {
      if (!this.#store || this.#closed) return;
      let persistedRows: Awaited<
        ReturnType<ThreadStore["listPrincipalGrantPins"]>
      >;
      try {
        persistedRows = await this.#store.listPrincipalGrantPins();
      } catch (err) {
        if (
          this.#closed ||
          (err instanceof Error && /ThreadStore is closed/i.test(err.message))
        ) {
          return;
        }
        const poisoned =
          err instanceof PolicyError
            ? err
            : new PolicyError(
                "ROOT_CHANGED",
                `GRANT_PIN_HYDRATION_FAILED: ${err instanceof Error ? err.message : String(err)}`,
              );
        for (const grantPath of this.#grantedFolders) {
          this.#pinnedGlobalGrants.set(grantPath, poisoned);
        }
        for (const g of this.#scopedGrantedFolders) {
          const key = `${g.workspaceConnectionId}::${normalizeGrantMemberId(g.memberId)}`;
          let map = this.#pinnedGrantsByPrincipal.get(key);
          if (!map) {
            map = new Map<string, PinnedDirectoryIdentity | Error>();
            this.#pinnedGrantsByPrincipal.set(key, map);
          }
          map.set(g.path, poisoned);
        }
        return;
      }

      const persistedByPrincipal = new Map<
        string,
        Map<string, PinnedDirectoryIdentity | Error>
      >();
      for (const row of persistedRows) {
        let map = persistedByPrincipal.get(row.principalKey);
        if (!map) {
          map = new Map<string, PinnedDirectoryIdentity | Error>();
          persistedByPrincipal.set(row.principalKey, map);
        }
        map.set(
          row.grantPath,
          row.pinError
            ? new PolicyError("SYMLINK_ESCAPE", row.pinError)
            : {
                realPath: row.pinnedRealPath,
                dev: row.dev,
                ino: row.ino,
              },
        );
      }

      const globalPersisted = persistedByPrincipal.get("__global__");
      for (const grantPath of this.#grantedFolders) {
        const existingPin = globalPersisted?.get(grantPath);
        if (existingPin !== undefined) {
          this.#pinnedGlobalGrants.set(grantPath, existingPin);
        } else if (!this.#pinnedGlobalGrants.has(grantPath)) {
          this.#pinnedGlobalGrants.set(grantPath, this.#pinGrantPath(grantPath));
        }
      }

      for (const g of this.#scopedGrantedFolders) {
        const principalKey = `${g.workspaceConnectionId}::${normalizeGrantMemberId(g.memberId)}`;
        let memMap = this.#pinnedGrantsByPrincipal.get(principalKey);
        if (!memMap) {
          memMap = new Map<string, PinnedDirectoryIdentity | Error>();
          this.#pinnedGrantsByPrincipal.set(principalKey, memMap);
        }
        const existingPin = persistedByPrincipal.get(principalKey)?.get(g.path);
        if (existingPin !== undefined) {
          memMap.set(g.path, existingPin);
        } else if (!memMap.has(g.path)) {
          memMap.set(g.path, this.#pinGrantPath(g.path));
        }
      }
    })();
    this.#pinHydrationPromise = run;
    await run;
  }

  #getExpectedGrantPins(
    workspaceId?: string,
    explicitMemberId?: string | null,
  ): ReadonlyMap<string, PinnedDirectoryIdentity | Error> {
    if (!this.#hasExplicitScopedGrants || !workspaceId) {
      return this.#pinnedGlobalGrants;
    }
    const memberId =
      explicitMemberId !== undefined
        ? explicitMemberId
        : (this.#connectionRegistry?.getConnection(workspaceId)?.memberId ?? "");
    const normalizedMember = normalizeGrantMemberId(memberId);
    const out = new Map<string, PinnedDirectoryIdentity | Error>();
    for (const grant of this.#scopedGrantedFolders) {
      if (!scopedGrantMatches(grant, workspaceId, normalizedMember)) {
        continue;
      }
      const key = `${grant.workspaceConnectionId}::${grant.memberId}`;
      const pinMap = this.#pinnedGrantsByPrincipal.get(key);
      const pin = pinMap?.get(grant.path);
      if (pin !== undefined && !out.has(grant.path)) {
        out.set(grant.path, pin);
      }
    }
    return out;
  }

  async #resolveBoundExecutionEnvironment(params: {
    readonly workspaceId: string;
    readonly environmentId: string;
    readonly requestedWorkingDir?: string | null | undefined;
    readonly isRawScript?: boolean | undefined;
  }): Promise<ResolvedBoundExecutionEnvironment> {
    await this.#pinHydrationPromise;
    if (!this.#store || !this.#connectionRegistry) {
      throw new PolicyError(
        "ENVIRONMENT_ARCHIVED",
        "Environment store and connection registry are required to resolve bound automation environment",
      );
    }
    const conn = this.#connectionRegistry.getConnection(params.workspaceId);
    if (!conn || conn.status !== "connected" || !conn.memberId) {
      throw new PolicyError(
        "CONNECTION_UNAVAILABLE",
        `Workspace connection "${params.workspaceId}" is not active for environment resolution`,
      );
    }
    const wsGrantedFolders = this.#getGrantedFoldersForWorkspace(params.workspaceId);
    const expectedGrantPins = this.#getExpectedGrantPins(params.workspaceId);
    const trimmedRequestedDir = params.requestedWorkingDir?.trim() || "";

    if (params.environmentId === BUILTIN_WORKSPACE_ONLY_ENV_ID) {
      if (params.isRawScript || trimmedRequestedDir.length > 0) {
        throw new PolicyError(
          "ENVIRONMENT_SCOPE_VIOLATION",
          "Built-in 'Business data only' environment does not permit local script execution or workingDir access",
        );
      }
      const env = buildBuiltinWorkspaceOnlyEnvironment({
        workspaceConnectionId: conn.id,
        memberId: conn.memberId,
      });
      return {
        environment: env,
        environmentId: env.id,
        environmentKind: "workspace-only",
        executionPolicy: {
          workspaceAuthority: UNATTENDED_AUTHORITY,
          capabilityProfile: "business",
          localApprovalMode: "standard",
        },
        capabilityProfile: "business",
        localApprovalMode: "standard",
        workingDir: "",
        scratchCwdRequired: true,
        primaryRepositoryId: null,
        referenceRepositoryIds: [],
        referenceRoots: [],
        zeroPrimary: false,
      };
    }

    if (isBuiltinEnvironmentId(params.environmentId)) {
      throw new PolicyError(
        "ENVIRONMENT_ARCHIVED",
        `Bound environment '${params.environmentId}' is archived or unavailable. Choose an active environment to resume.`,
      );
    }

    const activeRepos = await this.#store.listWorkspaceRepositories(
      conn.id,
      conn.memberId,
      { includeArchived: false },
    );

    let env: WorkspaceEnvironment;
    if (isAutoRepoEnvironmentId(params.environmentId)) {
      const repoId = extractRepoIdFromAutoEnvironmentId(params.environmentId);
      const entry = repoId
        ? activeRepos.find((e) => e.repository.id === repoId)
        : undefined;
      if (!entry || entry.repository.archivedAt !== null) {
        throw new PolicyError(
          "ENVIRONMENT_ARCHIVED",
          `Bound environment '${params.environmentId}' is archived or deleted. Choose an active environment to resume.`,
        );
      }
      env = buildAutoRepoEnvironment({
        entry,
        memberId: conn.memberId,
      });
    } else {
      const custom = await this.#store.getWorkspaceEnvironment({
        workspaceConnectionId: conn.id,
        memberId: conn.memberId,
        environmentId: params.environmentId,
      });
      if (!custom || custom.archivedAt !== null) {
        throw new PolicyError(
          "ENVIRONMENT_ARCHIVED",
          `Bound environment '${custom?.name ?? params.environmentId}' is archived or deleted. Choose an active environment to resume.`,
        );
      }
      env = custom;
    }

    const activeRepoMap = new Map(
      activeRepos.map((e) => [e.repository.id, e.repository]),
    );
    const autoSupport = isAutomationSupportedEnvironment(env, activeRepoMap);
    if (!autoSupport.supported) {
      throw new PolicyError(
        "UNSUPPORTED_AUTOMATION_ENVIRONMENT",
        autoSupport.reason,
      );
    }

    let resolvedWorkingDir = "";
    let primaryRootRealPaths: string[] | undefined;
    let zeroPrimary = false;
    let scratchCwdRequired = false;

    if (env.primaryRepositoryId !== null) {
      const primaryEntry = activeRepos.find(
        (e) => e.repository.id === env.primaryRepositoryId,
      );
      if (!primaryEntry || primaryEntry.repository.archivedAt !== null) {
        throw new PolicyError(
          "ENVIRONMENT_ARCHIVED",
          `Primary repository for environment '${env.name}' is archived or deleted. Choose an active environment to resume.`,
        );
      }
      const primaryCheckout = primaryEntry.activeCheckout;
      if (
        !primaryCheckout ||
        primaryCheckout.validationState !== "valid" ||
        primaryCheckout.workspaceConnectionId !== conn.id ||
        primaryCheckout.memberId !== conn.memberId
      ) {
        throw new PolicyError(
          "CHECKOUT_UNAVAILABLE",
          `Primary repository '${primaryEntry.repository.name}' has no valid local checkout for environment '${env.name}'`,
        );
      }
      const realPrimaryCheckout = assertGrantedWorkingDir(
        primaryCheckout.canonicalPath,
        wsGrantedFolders,
        { expectedGrantPins },
      );
      pinDirectoryIdentity(realPrimaryCheckout);
      primaryRootRealPaths = [realPrimaryCheckout];
      if (
        env.runtimeKind === "git-worktree" &&
        primaryEntry.repository.kind === "git"
      ) {
        try {
          const worktrees = await listRepositoryWorktrees(
            realPrimaryCheckout,
            wsGrantedFolders,
          );
          for (const wt of worktrees) {
            try {
              const realWt = fs.realpathSync(wt.path);
              if (!primaryRootRealPaths.includes(realWt)) {
                primaryRootRealPaths.push(realWt);
              }
            } catch {
              // ignore unresolvable worktree entry
            }
          }
        } catch {
          // ignore worktree probe error
        }
      }

      if (trimmedRequestedDir.length > 0) {
        const realRequested = assertGrantedWorkingDir(
          trimmedRequestedDir,
          wsGrantedFolders,
          { expectedGrantPins },
        );
        const contained = primaryRootRealPaths.some((root) =>
          isPathContainedWithin(realRequested, root),
        );
        if (!contained) {
          throw new PolicyError(
            "ENVIRONMENT_SCOPE_VIOLATION",
            `Requested workingDir "${trimmedRequestedDir}" is outside bound environment '${env.name}' primary checkout`,
          );
        }
        resolvedWorkingDir = realRequested;
      } else {
        resolvedWorkingDir = realPrimaryCheckout;
      }
    } else if (env.runtimeKind === "scratch") {
      if (params.isRawScript || trimmedRequestedDir.length > 0) {
        throw new PolicyError(
          "ENVIRONMENT_SCOPE_VIOLATION",
          `Environment '${env.name}' does not permit local script execution or workingDir access`,
        );
      }
      scratchCwdRequired = true;
    } else {
      // 0-primary read-only environment
      if (env.referenceRepositoryIds.length === 0) {
        throw new PolicyError(
          "ENVIRONMENT_ARCHIVED",
          `Read-only environment '${env.name}' has no reference repositories configured`,
        );
      }
      if (params.isRawScript || trimmedRequestedDir.length > 0) {
        throw new PolicyError(
          "ENVIRONMENT_SCOPE_VIOLATION",
          `Read-only environment '${env.name}' does not permit raw script execution or writable workingDir access`,
        );
      }
      zeroPrimary = true;
      scratchCwdRequired = true;
    }

    const referenceRoots: ReferenceRepoRoot[] = [];
    for (const refRepoId of env.referenceRepositoryIds) {
      const refEntry = activeRepos.find((e) => e.repository.id === refRepoId);
      if (!refEntry || refEntry.repository.archivedAt !== null) {
        throw new PolicyError(
          "ENVIRONMENT_ARCHIVED",
          `Reference repository '${refRepoId}' for environment '${env.name}' is archived or deleted. Choose an active environment to resume.`,
        );
      }
      const refCheckout = refEntry.activeCheckout;
      if (
        !refCheckout ||
        refCheckout.validationState !== "valid" ||
        refCheckout.workspaceConnectionId !== conn.id ||
        refCheckout.memberId !== conn.memberId
      ) {
        throw new PolicyError(
          "CHECKOUT_UNAVAILABLE",
          `Reference repository '${refEntry.repository.name}' has no valid local checkout for environment '${env.name}'`,
        );
      }
      const realRefPath = assertGrantedWorkingDir(
        refCheckout.canonicalPath,
        wsGrantedFolders,
        { expectedGrantPins },
      );
      const pinnedIdentity = pinDirectoryIdentity(realRefPath);
      referenceRoots.push({
        repositoryId: refEntry.repository.id,
        shortTag: refEntry.repository.shortTag,
        name: refEntry.repository.name,
        rootPath: realRefPath,
        pinnedIdentity,
      });
    }

    const effectiveMaxMode =
      env.runtimeKind === "scratch" || zeroPrimary
        ? "standard"
        : env.maxLocalApprovalMode;
    const unattendedCeiling = clampUnattendedApprovalMode(effectiveMaxMode);
    try {
      assertLocalApprovalWithinEnvironmentCeiling(env, unattendedCeiling);
    } catch (err) {
      if (err instanceof EnvironmentValidationError) {
        throw new PolicyError(err.code, err.message);
      }
      throw err;
    }

    const environmentKind: EnvironmentKind =
      env.runtimeKind === "scratch"
        ? "workspace-only"
        : env.runtimeKind === "git-worktree"
          ? "git-worktree"
          : "granted-folder";
    const resolvedEffective = resolveEffectiveLocalApprovalMode(
      environmentKind,
      unattendedCeiling,
    );
    const tightenedAuthority = applyEnvironmentAuthorityOverride(
      UNATTENDED_AUTHORITY,
      env.workspaceAuthorityOverride,
    );
    const executionPolicy: ExecutionPolicy = {
      workspaceAuthority: tightenedAuthority,
      capabilityProfile: resolvedEffective.capabilityProfile,
      localApprovalMode: resolvedEffective.localApprovalMode,
    };

    return {
      environment: env,
      environmentId: env.id,
      environmentKind,
      executionPolicy,
      capabilityProfile: resolvedEffective.capabilityProfile,
      localApprovalMode: unattendedCeiling,
      workingDir: resolvedWorkingDir,
      ...(primaryRootRealPaths ? { primaryRootRealPaths } : {}),
      scratchCwdRequired,
      primaryRepositoryId: env.primaryRepositoryId,
      referenceRepositoryIds: [...env.referenceRepositoryIds],
      referenceRoots,
      zeroPrimary,
    };
  }

  get grantedFolders(): readonly string[] {
    return this.#grantedFolders;
  }

  get scopedGrantedFolders(): readonly ScopedGrantedFolder[] {
    return this.#scopedGrantedFolders;
  }

  getGrantedFoldersForPrincipal(
    workspaceId: string,
    memberId?: string | null,
  ): readonly string[] {
    if (!this.#hasExplicitScopedGrants) {
      return this.#grantedFolders;
    }
    if (memberId !== undefined) {
      return resolveScopedGrantedFolderPaths(
        this.#scopedGrantedFolders,
        workspaceId,
        memberId,
      );
    }
    return this.#getGrantedFoldersForWorkspace(workspaceId);
  }

  getExpectedGrantPinsForPrincipal(
    workspaceId?: string,
    memberId?: string | null,
  ): ReadonlyMap<string, PinnedDirectoryIdentity | Error> {
    return this.#getExpectedGrantPins(workspaceId, memberId);
  }

  #getGrantedFoldersForWorkspace(workspaceId: string): readonly string[] {
    if (!this.#hasExplicitScopedGrants) {
      return this.#grantedFolders;
    }
    const memberId =
      this.#connectionRegistry?.getConnection(workspaceId)?.memberId ?? "";
    const normalizedMember = normalizeGrantMemberId(memberId);
    const cacheKey = `${workspaceId}::${normalizedMember}`;
    return (
      this.#grantedFoldersByPrincipal.get(cacheKey) ??
      resolveScopedGrantedFolderPaths(
        this.#scopedGrantedFolders,
        workspaceId,
        memberId,
      )
    );
  }

  get pausedCheckpointCount(): number {
    return this.#pausedCheckpoints.size;
  }

  setGrantedFolders(
    folders: readonly string[],
    scopedFolders?: readonly ScopedGrantedFolder[],
  ): void {
    const prevGlobalPins = new Map(this.#pinnedGlobalGrants);
    const prevScopedPins = new Map<
      string,
      Map<string, PinnedDirectoryIdentity | Error>
    >();
    for (const [k, v] of this.#pinnedGrantsByPrincipal.entries()) {
      prevScopedPins.set(k, new Map(v));
    }

    this.#grantedFolders = folders
      .map((f) => f.trim())
      .filter((f) => f.length > 0);
    const nextGlobal = new Map<string, PinnedDirectoryIdentity | Error>();
    for (const grantPath of this.#grantedFolders) {
      const prior = prevGlobalPins.get(grantPath);
      nextGlobal.set(
        grantPath,
        prior !== undefined ? prior : this.#pinGrantPath(grantPath),
      );
    }
    this.#pinnedGlobalGrants = nextGlobal;

    if (scopedFolders !== undefined) {
      this.#hasExplicitScopedGrants = true;
      this.#scopedGrantedFolders = scopedFolders
        .filter(
          (g) =>
            g &&
            typeof g.workspaceConnectionId === "string" &&
            typeof g.path === "string" &&
            g.workspaceConnectionId.trim().length > 0 &&
            g.path.trim().length > 0,
        )
        .map((g) => ({
          workspaceConnectionId: g.workspaceConnectionId.trim(),
          memberId: normalizeGrantMemberId(g.memberId),
          path: g.path.trim(),
        }));
      this.#grantedFoldersByPrincipal.clear();
      const nextScoped = new Map<
        string,
        Map<string, PinnedDirectoryIdentity | Error>
      >();
      for (const grant of this.#scopedGrantedFolders) {
        const key = `${grant.workspaceConnectionId}::${grant.memberId}`;
        const list = this.#grantedFoldersByPrincipal.get(key);
        if (list) {
          if (!list.includes(grant.path)) list.push(grant.path);
        } else {
          this.#grantedFoldersByPrincipal.set(key, [grant.path]);
        }
        let pinMap = nextScoped.get(key);
        if (!pinMap) {
          pinMap = new Map<string, PinnedDirectoryIdentity | Error>();
          nextScoped.set(key, pinMap);
        }
        if (!pinMap.has(grant.path)) {
          const prior = prevScopedPins.get(key)?.get(grant.path);
          pinMap.set(
            grant.path,
            prior !== undefined ? prior : this.#pinGrantPath(grant.path),
          );
        }
      }
      this.#pinnedGrantsByPrincipal = nextScoped;
    } else {
      this.#hasExplicitScopedGrants = false;
      this.#scopedGrantedFolders = [];
      this.#grantedFoldersByPrincipal.clear();
      this.#pinnedGrantsByPrincipal.clear();
    }
    void this.hydrateGrantPinsFromStore();
  }

  setLocalWorkspace(config: PairedWorkspaceConfig | null): void {
    if (this.#closed) return;
    this.#localWorkspaceConfig = config;
    if (!config) {
      const existingLocal = this.#workspaces.get("local");
      if (existingLocal) {
        existingLocal.client.stopEventStream();
        this.#workspaces.delete("local");
        for (const [approvalId, cp] of this.#pausedCheckpoints.entries()) {
          if (cp.workspaceId === "local") {
            this.#pausedCheckpoints.delete(approvalId);
          }
        }
      }
      return;
    }
    this.#upsertWorkspaceRuntime(config);
  }

  async #rehydrateWorkspaceCheckpoints(workspaceId: string): Promise<void> {
    if (!this.#store) return;
    try {
      const entries = await this.#store.listPausedCheckpoints();
      for (const entry of entries) {
        if (entry.workspaceId === workspaceId) {
          this.#pausedCheckpoints.set(entry.approvalId, entry);
        }
      }
    } catch (err) {
      this.#hooks.onDiagnostic?.(
        `Failed to rehydrate paused checkpoints for ${workspaceId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  #upsertWorkspaceRuntime(ws: PairedWorkspaceConfig): void {
    const prev = this.#workspaces.get(ws.id);
    if (
      prev &&
      prev.config.baseUrl === ws.baseUrl &&
      prev.config.token === ws.token &&
      prev.config.name === ws.name
    ) {
      void this.wakeWorkspace(ws.id);
      return;
    }

    if (prev) {
      prev.client.stopEventStream();
    }

    const client = new WorkspaceClient({
      workspaceId: ws.id,
      baseUrl: ws.baseUrl,
      token: ws.token,
      ...(this.#fetchFn ? { fetchFn: this.#fetchFn } : {}),
      ...(this.#minBackoffMs !== undefined
        ? { minBackoffMs: this.#minBackoffMs }
        : {}),
      ...(this.#maxBackoffMs !== undefined
        ? { maxBackoffMs: this.#maxBackoffMs }
        : {}),
    });

    const runtime: WorkspaceRuntime = {
      config: ws,
      client,
      seenApprovals: new Set<string>(),
      syncState: {
        workspaceId: ws.id,
        connected: false,
        lastSyncAt: null,
        lastError: null,
      },
      queue: Promise.resolve(),
    };
    this.#workspaces.set(ws.id, runtime);

    if (!prev && ws.id === "local" && this.#store) {
      this.#enqueueWorkspaceWork(ws.id, async () => {
        await this.#rehydrateWorkspaceCheckpoints("local");
      });
    }

    client.startEventStream({
      onHint: (hint) => {
        this.#hooks.onInvalidation?.(ws.id, hint);
        this.#enqueueWorkspaceWork(ws.id, async () => {
          await this.#handleHint(runtime, hint);
        });
      },
      onStateChange: (connected, error) => {
        runtime.syncState = {
          workspaceId: ws.id,
          connected,
          lastSyncAt: connected
            ? new Date().toISOString()
            : runtime.syncState.lastSyncAt,
          lastError: error,
        };
        this.#hooks.onSyncState?.(runtime.syncState);
      },
    });

    void this.wakeWorkspace(ws.id);
  }

  async syncWorkspaces(
    workspaces: readonly PairedWorkspaceConfig[],
    grantedFolders: readonly string[],
    scopedGrantedFolders?: readonly ScopedGrantedFolder[],
  ): Promise<void> {
    if (this.#closed) return;
    this.setGrantedFolders(grantedFolders, scopedGrantedFolders);
    await this.hydrateGrantPinsFromStore();

    const incomingIds = new Set(workspaces.map((w) => w.id));
    for (const [id, existing] of this.#workspaces.entries()) {
      if (id === "local" && this.#localWorkspaceConfig) {
        continue;
      }
      if (!incomingIds.has(id)) {
        existing.client.stopEventStream();
        this.#workspaces.delete(id);
        for (const [approvalId, cp] of this.#pausedCheckpoints.entries()) {
          if (cp.workspaceId === id) {
            this.#pausedCheckpoints.delete(approvalId);
          }
        }
      }
    }

    for (const ws of workspaces) {
      this.#upsertWorkspaceRuntime(ws);
    }
  }

  async wakeAll(): Promise<void> {
    if (this.#closed) return;
    const runtimes = [...this.#workspaces.values()];
    for (const rt of runtimes) {
      rt.client.reconnectEventStream();
    }
    const renewers = [...this.#activeLeaseRenewers];
    if (renewers.length > 0) {
      await Promise.allSettled(renewers.map((fn) => fn()));
    }
    await Promise.allSettled(
      runtimes.map((rt) => this.wakeWorkspace(rt.config.id)),
    );
  }

  async wakeWorkspace(workspaceId: string): Promise<void> {
    const runtime = this.#workspaces.get(workspaceId);
    if (!runtime || this.#closed) return;
    await this.#enqueueWorkspaceWork(workspaceId, async () => {
      await this.#syncApprovalsAndCheckpoints(runtime);
      await this.#claimAndExecuteSchedules(runtime);
      await this.#claimAndExecutePairedAgentRun(runtime);
      runtime.syncState = {
        ...runtime.syncState,
        lastSyncAt: new Date().toISOString(),
        lastError: null,
      };
      this.#hooks.onSyncState?.(runtime.syncState);
    });
  }

  async probeCliPresets(): Promise<CliProbeResult[]> {
    const results: CliProbeResult[] = [];
    for (const preset of DESKTOP_CLI_PRESETS) {
      let spec: CliCommandOverride;
      try {
        spec = resolveCliCommand(preset, this.#cliCommands);
      } catch (err) {
        results.push({
          preset,
          available: false,
          version: null,
          command: preset,
          error: err instanceof Error ? err.message : "Invalid CLI command",
        });
        continue;
      }

      try {
        const res = await spawnScrubbedProcess({
          command: spec.command,
          args: ["--version"],
          cwd: tmpdir(),
          env: buildScrubbedEnv({ tempDir: tmpdir(), preset }),
          timeoutMs: 4_000,
          signal: this.#abortController.signal,
        });
        const line =
          res.stdout
            .split(/\r?\n/)
            .map((l) => l.trim())
            .find(Boolean) ?? null;
        results.push({
          preset,
          available: res.code === 0,
          version: res.code === 0 ? line : null,
          command: spec.command,
          error:
            res.code === 0
              ? null
              : res.stderr.trim() || `Exited with code ${res.code ?? "unknown"}`,
        });
      } catch (err) {
        results.push({
          preset,
          available: false,
          version: null,
          command: spec.command,
          error: err instanceof Error ? err.message : "CLI binary not found",
        });
      }
    }
    return results;
  }

  async listApprovals(workspaceId?: string): Promise<ApprovalWithWorkspace[]> {
    const targets = this.#selectWorkspaces(workspaceId);
    const settled = await Promise.allSettled(
      targets.map(async (rt) => {
        const approvals = await fetchWorkspaceApprovalsMerged(rt.client, 50);
        return approvals.map((approval) => ({
          workspaceId: rt.config.id,
          workspaceName: rt.config.name,
          approval,
        }));
      }),
    );
    const all: ApprovalWithWorkspace[] = [];
    for (let i = 0; i < settled.length; i++) {
      const res = settled[i]!;
      if (res.status === "fulfilled") {
        all.push(...res.value);
      } else if (workspaceId) {
        throw res.reason;
      } else {
        const rt = targets[i]!;
        const msg =
          res.reason instanceof Error ? res.reason.message : "Approval sync failed";
        rt.syncState = { ...rt.syncState, lastError: msg };
        this.#hooks.onSyncState?.(rt.syncState);
      }
    }
    return all;
  }

  async resolveApproval(params: {
    readonly workspaceId: string;
    readonly approvalId: string;
    readonly decision: WorkspaceApprovalDecision;
    readonly expectedVersion?: number | undefined;
    readonly note?: string | undefined;
  }): Promise<WorkspaceApproval> {
    const rt = this.#workspaces.get(params.workspaceId);
    if (!rt) {
      throw new Error(`Unknown workspace: ${params.workspaceId}`);
    }
    const action =
      params.decision === "approve"
        ? "workspace.approval.approve"
        : params.decision === "reject"
          ? "workspace.approval.reject"
          : params.decision === "veto"
            ? "workspace.approval.veto"
            : "workspace.approval.runNow";
    let resolved: WorkspaceApproval;
    try {
      resolved = await rt.client.callAction<WorkspaceApproval>(
        action,
        {
          id: params.approvalId,
          ...(params.expectedVersion !== undefined
            ? { expectedVersion: params.expectedVersion }
            : {}),
          ...(params.note ? { note: params.note } : {}),
        },
        `desktop-approval:${params.approvalId}:${params.decision}`,
      );
    } catch (err) {
      if (
        (params.decision === "veto" || params.decision === "run_now") &&
        isUnsupportedActionError(err)
      ) {
        throw new WorkspaceActionError(
          err instanceof WorkspaceActionError ? err.status : 404,
          `Workspace server does not support ${action}; open in the workspace app to manage this approval.`,
          "UNSUPPORTED_ACTION",
        );
      }
      throw err;
    }
    await this.#enqueueWorkspaceWork(params.workspaceId, async () => {
      await this.#checkPausedCheckpointsForWorkspace(rt);
    });
    return resolved;
  }

  async #findProjectedThreadId(
    workspaceId: string,
    criteria: {
      readonly scheduleId?: string;
      readonly threadKey?: string;
      readonly scheduleRunId?: string;
      readonly agentRunId?: string;
    },
  ): Promise<string | null> {
    if (this.#threadHost) {
      const hit = await this.#threadHost
        .findThreadByScheduleOrRun(workspaceId, criteria)
        .catch(() => null);
      return hit?.id ?? null;
    }
    if (!this.#store || !this.#connectionRegistry) {
      return null;
    }
    const conn = this.#connectionRegistry.getConnection(workspaceId);
    if (
      !conn ||
      conn.status === "revoked" ||
      !conn.installationId ||
      !conn.memberId
    ) {
      return null;
    }
    const hit = await this.#store
      .findThreadByScheduleOrRun(workspaceId, {
        ...criteria,
        installationId: conn.installationId,
        memberId: conn.memberId,
      })
      .catch(() => null);
    return hit?.id ?? null;
  }

  async triggerAutomation(params: {
    readonly workspaceId: string;
    readonly scheduleId: string;
  }): Promise<{ readonly run: ScheduledJobRun; readonly threadId: string | null }> {
    const rt = this.#workspaces.get(params.workspaceId);
    if (!rt) {
      throw new Error(`Unknown or disconnected workspace: ${params.workspaceId}`);
    }
    const run = await rt.client.callAction<ScheduledJobRun>(
      "automations.schedule.trigger",
      { id: params.scheduleId },
      `desktop-trigger:${params.scheduleId}:${Date.now()}`,
    );
    this.#hooks.onInvalidation?.(params.workspaceId, {
      organizationId: params.workspaceId,
      module: "automations",
      entity: "scheduled_run",
      id: run.id,
      kind: "created",
    });
    void this.wakeWorkspace(params.workspaceId);
    let threadId = await this.#findProjectedThreadId(params.workspaceId, {
      scheduleRunId: run.id,
    });
    if (!threadId) {
      const sched = await rt.client
        .callAction<ScheduledJob>("automations.schedule.get", {
          id: params.scheduleId,
        })
        .catch(() => null);
      if (sched) {
        if (sched.threadMode !== "fresh") {
          const effectiveKey =
            sched.threadKey?.trim() || `schedule:${params.scheduleId}`;
          threadId =
            (await this.#findProjectedThreadId(params.workspaceId, {
              threadKey: effectiveKey,
            })) ??
            (await this.#findProjectedThreadId(params.workspaceId, {
              scheduleId: params.scheduleId,
            }));
        }
      } else {
        threadId = await this.#findProjectedThreadId(params.workspaceId, {
          threadKey: `schedule:${params.scheduleId}`,
        });
      }
    }
    return { run, threadId };
  }

  async pauseAutomation(params: {
    readonly workspaceId: string;
    readonly scheduleId: string;
    readonly expectedVersion: number;
    readonly reason?: string;
  }): Promise<{ readonly schedule: ScheduledJob }> {
    const rt = this.#workspaces.get(params.workspaceId);
    if (!rt) {
      throw new Error(`Unknown or disconnected workspace: ${params.workspaceId}`);
    }
    const schedule = await rt.client.callAction<ScheduledJob>(
      "automations.schedule.pause",
      {
        id: params.scheduleId,
        expectedVersion: params.expectedVersion,
        ...(params.reason !== undefined ? { reason: params.reason } : {}),
      },
      `desktop-pause:${params.scheduleId}:${params.expectedVersion}`,
    );
    this.#hooks.onInvalidation?.(params.workspaceId, {
      organizationId: params.workspaceId,
      module: "automations",
      entity: "schedule",
      id: schedule.id,
      kind: "updated",
    });
    return { schedule };
  }

  async resumeAutomation(params: {
    readonly workspaceId: string;
    readonly scheduleId: string;
    readonly expectedVersion: number;
  }): Promise<{ readonly schedule: ScheduledJob }> {
    const rt = this.#workspaces.get(params.workspaceId);
    if (!rt) {
      throw new Error(`Unknown or disconnected workspace: ${params.workspaceId}`);
    }
    const schedule = await rt.client.callAction<ScheduledJob>(
      "automations.schedule.resume",
      {
        id: params.scheduleId,
        expectedVersion: params.expectedVersion,
      },
      `desktop-resume:${params.scheduleId}:${params.expectedVersion}`,
    );
    this.#hooks.onInvalidation?.(params.workspaceId, {
      organizationId: params.workspaceId,
      module: "automations",
      entity: "schedule",
      id: schedule.id,
      kind: "updated",
    });
    return { schedule };
  }

  async listAutomations(
    workspaceId?: string,
  ): Promise<ScheduledJobWithWorkspace[]> {
    const targets = this.#selectWorkspaces(workspaceId);
    const settled = await Promise.allSettled(
      targets.map(async (rt) => {
        const res = await rt.client.callAction<{ schedules: ScheduledJob[] }>(
          "automations.schedule.list",
          { limit: 50 },
        );
        const schedules = res.schedules ?? [];
        return Promise.all(
          schedules.map(async (schedule) => {
            const effectiveKey =
              schedule.threadMode === "persistent"
                ? schedule.threadKey?.trim() || `schedule:${schedule.id}`
                : undefined;
            const threadId = await this.#findProjectedThreadId(rt.config.id, {
              scheduleId: schedule.id,
              ...(effectiveKey ? { threadKey: effectiveKey } : {}),
            });
            return {
              workspaceId: rt.config.id,
              workspaceName: rt.config.name,
              schedule,
              threadId,
            };
          }),
        );
      }),
    );
    const all: ScheduledJobWithWorkspace[] = [];
    for (let i = 0; i < settled.length; i++) {
      const res = settled[i]!;
      if (res.status === "fulfilled") {
        all.push(...res.value);
      } else if (workspaceId) {
        throw res.reason;
      } else {
        const rt = targets[i]!;
        const msg =
          res.reason instanceof Error
            ? res.reason.message
            : "Automation sync failed";
        rt.syncState = { ...rt.syncState, lastError: msg };
        this.#hooks.onSyncState?.(rt.syncState);
      }
    }
    return all;
  }

  async #resolveRunEnvironmentAttribution(
    workspaceId: string,
    threadId: string | null,
    executionTarget?: string | null,
  ): Promise<{
    readonly environmentId?: string | null;
    readonly environmentName?: string | null;
  }> {
    if (threadId && this.#store) {
      const thread = await this.#store.getThread(threadId).catch(() => null);
      const rev = await this.#store
        .getActiveEnvironmentRevision(threadId)
        .catch(() => null);
      const cfg = thread?.environmentConfig ?? {};
      const cfgEnvId =
        typeof cfg["environmentId"] === "string" && cfg["environmentId"].trim()
          ? cfg["environmentId"].trim()
          : null;
      const cfgEnvName =
        typeof cfg["environmentName"] === "string" &&
        cfg["environmentName"].trim()
          ? cfg["environmentName"].trim()
          : null;
      const environmentId =
        rev?.environmentId ??
        cfgEnvId ??
        (thread?.environmentKind === "workspace-only"
          ? BUILTIN_WORKSPACE_ONLY_ENV_ID
          : null);
      if (environmentId) {
        let environmentName = cfgEnvName;
        if (!environmentName) {
          if (environmentId === BUILTIN_WORKSPACE_ONLY_ENV_ID) {
            environmentName = "Business data only";
          } else {
            const memberId =
              this.#connectionRegistry?.getConnection(workspaceId)?.memberId ??
              "";
            if (isAutoRepoEnvironmentId(environmentId)) {
              const repoId = extractRepoIdFromAutoEnvironmentId(environmentId);
              const repos = await this.#store
                .listWorkspaceRepositories(workspaceId, memberId, {
                  includeArchived: true,
                })
                .catch(() => []);
              const repo = repos.find((r) => r.repository.id === repoId);
              environmentName = repo?.repository.name ?? null;
            } else {
              const custom = await this.#store
                .getWorkspaceEnvironment({
                  workspaceConnectionId: workspaceId,
                  memberId,
                  environmentId,
                })
                .catch(() => null);
              environmentName = custom?.name ?? null;
            }
          }
        }
        return {
          environmentId,
          ...(environmentName ? { environmentName } : {}),
        };
      }
    }
    if (executionTarget === "cloud") {
      return {
        environmentId: BUILTIN_WORKSPACE_ONLY_ENV_ID,
        environmentName: "Business data only",
      };
    }
    return {};
  }

  async listRuns(
    workspaceId?: string,
    options?: {
      readonly scheduleId?: string | undefined;
      readonly limit?: number | undefined;
    },
  ): Promise<PairedRunSummary[]> {
    const targets = this.#selectWorkspaces(workspaceId);
    const limit = Math.max(1, Math.min(100, options?.limit ?? 25));
    const all: PairedRunSummary[] = [];
    for (const rt of targets) {
      const [schedRunsRes, agentRunsRes] = await Promise.allSettled([
        rt.client.callAction<{ runs: ScheduledJobRun[] }>(
          "automations.schedule.runs",
          {
            limit,
            ...(options?.scheduleId ? { scheduleId: options.scheduleId } : {}),
          },
        ),
        options?.scheduleId
          ? Promise.resolve([] as AgentRun[])
          : rt.client.callAction<AgentRun[]>("agents.run.list", { limit }),
      ]);

      if (schedRunsRes.status === "fulfilled") {
        for (const run of schedRunsRes.value.runs ?? []) {
          if (options?.scheduleId && run.scheduleId !== options.scheduleId) {
            continue;
          }
          const threadId = await this.#findProjectedThreadId(rt.config.id, {
            scheduleRunId: run.id,
          });
          const envAttr = await this.#resolveRunEnvironmentAttribution(
            rt.config.id,
            threadId,
            run.executionTarget,
          );
          all.push({
            workspaceId: rt.config.id,
            workspaceName: rt.config.name,
            kind: "scheduled",
            id: run.id,
            title: `Schedule ${run.scheduleId.slice(0, 8)} (${run.mode})`,
            status: run.status,
            target: run.executionTarget,
            updatedAt: run.updatedAt,
            summary: run.stdoutSummary,
            error: run.error,
            scheduledRun: run,
            scheduleId: run.scheduleId,
            threadId,
            ...envAttr,
          });
        }
      }
      if (agentRunsRes.status === "fulfilled") {
        for (const run of agentRunsRes.value ?? []) {
          const threadId = await this.#findProjectedThreadId(rt.config.id, {
            agentRunId: run.id,
          });
          const envAttr = await this.#resolveRunEnvironmentAttribution(
            rt.config.id,
            threadId,
            run.runnerKind,
          );
          all.push({
            workspaceId: rt.config.id,
            workspaceName: rt.config.name,
            kind: "agent",
            id: run.id,
            title: `${run.agentId} (${run.triggerKind})`,
            status: run.status,
            target: run.runnerKind,
            updatedAt: run.updatedAt,
            summary: run.summary,
            error: run.errorMessage,
            agentRun: run,
            scheduleId: null,
            threadId,
            ...envAttr,
          });
        }
      }
    }
    all.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return all.slice(0, options?.limit ? limit : all.length);
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#abortController.abort();
    const pendingQueues: Promise<void>[] = [];
    for (const rt of this.#workspaces.values()) {
      rt.client.stopEventStream();
      pendingQueues.push(rt.queue);
    }
    this.#workspaces.clear();
    this.#pausedCheckpoints.clear();
    await Promise.allSettled(pendingQueues);
  }

  #selectWorkspaces(workspaceId?: string): WorkspaceRuntime[] {
    if (workspaceId) {
      const rt = this.#workspaces.get(workspaceId);
      return rt ? [rt] : [];
    }
    return [...this.#workspaces.values()];
  }

  #enqueueWorkspaceWork(
    workspaceId: string,
    fn: () => Promise<void>,
  ): Promise<void> {
    const rt = this.#workspaces.get(workspaceId);
    if (!rt || this.#closed) return Promise.resolve();
    const next = rt.queue.then(async () => {
      if (this.#closed || !this.#workspaces.has(workspaceId)) return;
      try {
        await fn();
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Sidecar sync error";
        rt.syncState = { ...rt.syncState, lastError: msg };
        this.#hooks.onSyncState?.(rt.syncState);
        this.#hooks.onDiagnostic?.(`[${rt.config.name}] ${msg}`);
      }
    });
    rt.queue = next.catch(() => {});
    return next;
  }

  async #handleHint(
    rt: WorkspaceRuntime,
    hint: InvalidationHint,
  ): Promise<void> {
    if (hint.module === "approvals") {
      await this.#syncApprovalsAndCheckpoints(rt);
    } else if (hint.module === "automations") {
      await this.#claimAndExecuteSchedules(rt);
    } else if (hint.module === "agents") {
      await this.#claimAndExecutePairedAgentRun(rt);
    }
  }

  async #syncApprovalsAndCheckpoints(rt: WorkspaceRuntime): Promise<void> {
    try {
      const approvals = await fetchWorkspaceApprovalsMerged(rt.client, 50);
      for (const item of approvals) {
        if (!isActiveApprovalStatus(item.status)) {
          continue;
        }
        if (!rt.seenApprovals.has(item.id)) {
          rt.seenApprovals.add(item.id);
          this.#hooks.onApprovalNotification?.({
            workspaceId: rt.config.id,
            workspaceName: rt.config.name,
            approvalId: item.id,
            action: item.action,
            riskTier: item.riskTier,
            status: item.status,
            ...(item.vetoExpiresAt !== undefined
              ? { vetoExpiresAt: item.vetoExpiresAt }
              : {}),
            ...(item.checkpoint?.stepTitle
              ? { stepTitle: item.checkpoint.stepTitle }
              : {}),
          });
        }
      }
    } catch (err) {
      if (
        err instanceof WorkspaceActionError &&
        (err.status === 403 || err.status === 404)
      ) {
        // User may not have approval:read role permission or endpoint not mounted; continue checking checkpoints.
      } else {
        throw err;
      }
    }

    await this.#checkPausedCheckpointsForWorkspace(rt);
  }

  async #reactivatePausedScheduleLease(params: {
    readonly rt: WorkspaceRuntime;
    readonly entry: PausedCheckpointEntry;
    readonly pausedReportRejected: boolean;
  }): Promise<
    | { readonly outcome: "reactivated" | "unsupported" }
    | { readonly outcome: "terminal_failed" | "retry"; readonly error: string }
  > {
    const reportPayload = {
      runId: params.entry.scheduleRunId,
      leaseToken: params.entry.leaseToken,
      ...(params.pausedReportRejected
        ? {}
        : { approvalId: params.entry.approvalId }),
      resumeAfterApproval: true,
    };
    const parsedReportPayload = ReportPairedScheduledRun.safeParse(reportPayload);
    if (!parsedReportPayload.success) {
      const issueMsg = parsedReportPayload.error.issues
        .map(
          (issue) => `${issue.path.join(".") || "payload"}: ${issue.message}`,
        )
        .join("; ");
      return {
        outcome: "terminal_failed",
        error: `Invalid scheduled run resume payload for ${params.entry.scheduleRunId}: ${issueMsg}`,
      };
    }

    try {
      await params.rt.client.callAction(
        "automations.schedule.reportPaired",
        parsedReportPayload.data,
        `resume-after-approval:${params.entry.scheduleRunId}:${params.entry.approvalId}`,
      );
    } catch (err) {
      if (
        isExplicitResumeAfterApprovalFieldError(err) ||
        isGenericZodBadRequestError(err)
      ) {
        return { outcome: "unsupported" };
      }
      const message =
        err instanceof Error
          ? err.message
          : `Failed to reactivate scheduled run ${params.entry.scheduleRunId} after approval`;
      if (isTerminalLeaseReactivationError(err)) {
        return { outcome: "terminal_failed", error: message };
      }
      return { outcome: "retry", error: message };
    }

    if (!params.entry.leaseToken) {
      return { outcome: "reactivated" };
    }

    try {
      await params.rt.client.callAction(
        "automations.schedule.renewPairedLease",
        {
          runId: params.entry.scheduleRunId,
          leaseToken: params.entry.leaseToken,
          leaseSeconds: this.#leaseSeconds,
        },
        `renew-on-resume:${params.entry.scheduleRunId}:${Date.now()}`,
      );
      return { outcome: "reactivated" };
    } catch (renewErr) {
      const message =
        renewErr instanceof Error
          ? renewErr.message
          : `Failed to verify live lease for scheduled run ${params.entry.scheduleRunId} on resume`;
      if (isTerminalLeaseReactivationError(renewErr)) {
        return { outcome: "terminal_failed", error: message };
      }
      return { outcome: "retry", error: message };
    }
  }

  async #checkPausedCheckpointsForWorkspace(
    rt: WorkspaceRuntime,
  ): Promise<void> {
    const entries = [...this.#pausedCheckpoints.values()].filter(
      (cp) => cp.workspaceId === rt.config.id,
    );
    for (const entry of entries) {
      let rawApproval: unknown;
      try {
        rawApproval = await rt.client.callAction<WorkspaceApproval>(
          "workspace.approval.get",
          { id: entry.approvalId },
        );
      } catch {
        continue;
      }
      const approval = normalizeWorkspaceApproval(rawApproval);
      if (!approval) {
        continue;
      }

      const resumeCtx = entry.checkpoint.resumeContext ?? {};
      const isActionApproval = resumeCtx["suspensionKind"] === "action_approval";
      const pausedReportRejected = resumeCtx["reportPausedRejected"] === true;
      const suspendedStepIndex =
        typeof resumeCtx["suspendedStepIndex"] === "number"
          ? resumeCtx["suspendedStepIndex"]
          : entry.checkpoint.stepIndex;

      if (isActiveApprovalStatus(approval.status)) {
        if (
          typeof approval.version === "number" &&
          approval.version !== entry.expectedVersion
        ) {
          const refreshedEntry: PausedCheckpointEntry = {
            ...entry,
            expectedVersion: approval.version,
          };
          this.#pausedCheckpoints.set(entry.approvalId, refreshedEntry);
          await this.#persistPausedCheckpoint(refreshedEntry);
          await this.#threadHost
            ?.refreshWorkspaceApprovalLink({
              workspaceId: rt.config.id,
              workspaceName: rt.config.name,
              approval,
            })
            .catch(() => {});
        }
        continue;
      }

      const approvalStatusStr = String(approval.status);
      if (isTerminalFailureApprovalStatus(approvalStatusStr)) {
        const kindLabel = isActionApproval ? "Action approval" : "Checkpoint approval";
        const failReason =
          approvalStatusStr === "rejected"
            ? approval.resolutionNote
              ? `${kindLabel} rejected: ${approval.resolutionNote}`
              : `${kindLabel} rejected`
            : approvalStatusStr === "vetoed"
              ? approval.resolutionNote
                ? `${kindLabel} vetoed: ${approval.resolutionNote}`
                : `${kindLabel} vetoed`
              : `${kindLabel} ${approvalStatusStr}`;
        await rt.client
          .callAction(
            "automations.schedule.reportPaired",
            {
              runId: entry.scheduleRunId,
              leaseToken: entry.leaseToken,
              ...(pausedReportRejected ? {} : { approvalId: entry.approvalId }),
              exitCode: 1,
              error: truncateText(failReason, MAX_REPORT_ERROR_CHARS),
            },
            `reject:${entry.scheduleRunId}:${entry.approvalId}`,
          )
          .catch(() => {});

        if (this.#threadHost) {
          if (approvalStatusStr === "rejected" || approvalStatusStr === "vetoed") {
            await this.#threadHost
              .syncResolvedWorkspaceApproval({
                workspaceId: rt.config.id,
                approvalId: entry.approvalId,
                decision: approvalStatusStr === "vetoed" ? "veto" : "reject",
                ...(approval.resolutionNote
                  ? { note: approval.resolutionNote }
                  : {}),
              })
              .catch(() => {});
          } else {
            await this.#threadHost
              .refreshWorkspaceApprovalLink({
                workspaceId: rt.config.id,
                workspaceName: rt.config.name,
                approval,
              })
              .catch(() => {});
          }
          if (entry.threadId) {
            await this.#threadHost
              .finishProjectedTurn({
                threadId: entry.threadId,
                turnId: `turn-${entry.scheduleRunId}-s${suspendedStepIndex}`,
                status: "failed",
                errorMessage: failReason,
              })
              .catch(() => {});
          }
        }

        this.#pausedCheckpoints.delete(entry.approvalId);
        await this.#removePersistedPausedCheckpoint(entry.approvalId);
        this.#hooks.onRunUpdate?.({
          workspaceId: rt.config.id,
          kind: "scheduled_run",
          id: entry.scheduleRunId,
          status: "failed",
          error: failReason,
        });
        continue;
      }

      if (approvalStatusStr === "approved" && isActionApproval) {
        let serverRunBlockedReason: string | null = null;
        let serverRunCheckTransientErr: unknown = null;
        try {
          let serverRun: ScheduledJobRun | undefined;
          let fallbackNeeded = false;

          if (!ReportPairedScheduledRun.shape.runId.safeParse(entry.scheduleRunId).success) {
            serverRunBlockedReason = `Scheduled run ${entry.scheduleRunId} has invalid runId format; refusing to resume remaining steps`;
          } else {
            try {
              const byIdRes = await rt.client.callAction<{
                runs?: readonly ScheduledJobRun[];
              }>("automations.schedule.runs", {
                scheduleId: entry.scheduleId,
                runId: entry.scheduleRunId,
                limit: 1,
              });
              const byIdRuns = byIdRes.runs ?? [];
              const matched = byIdRuns.find((r) => r.id === entry.scheduleRunId);
              if (matched) {
                serverRun = matched;
              } else if (byIdRuns.length === 0) {
                serverRunBlockedReason = `Scheduled run ${entry.scheduleRunId} was not found in server schedule runs; refusing to resume remaining steps`;
              } else {
                // Server/mock returned runs for scheduleId without filtering by runId
                fallbackNeeded = true;
              }
            } catch (byIdErr) {
              if (
                isGenericZodBadRequestError(byIdErr) ||
                isExplicitRunIdFieldError(byIdErr)
              ) {
                fallbackNeeded = true;
              } else {
                throw byIdErr;
              }
            }
          }

          if (fallbackNeeded && !serverRun && !serverRunBlockedReason) {
            const pausedRes = await rt.client.callAction<{
              runs?: readonly ScheduledJobRun[];
            }>("automations.schedule.runs", {
              scheduleId: entry.scheduleId,
              status: "paused_approval",
              limit: 100,
            });
            const pausedRuns = pausedRes.runs ?? [];
            serverRun = pausedRuns.find((r) => r.id === entry.scheduleRunId);
            if (!serverRun) {
              const recentRes = await rt.client.callAction<{
                runs?: readonly ScheduledJobRun[];
              }>("automations.schedule.runs", {
                scheduleId: entry.scheduleId,
                limit: 100,
              });
              const recentRuns = recentRes.runs ?? [];
              serverRun = recentRuns.find((r) => r.id === entry.scheduleRunId);
              if (!serverRun) {
                if (pausedRuns.length < 100 && recentRuns.length < 100) {
                  serverRunBlockedReason = `Scheduled run ${entry.scheduleRunId} was not found in server schedule runs; refusing to resume remaining steps`;
                } else {
                  serverRunCheckTransientErr = new Error(
                    `Scheduled run ${entry.scheduleRunId} omitted from 100-run fallback pages; deferring resume`,
                  );
                }
              }
            }
          }

          if (!serverRunBlockedReason && !serverRunCheckTransientErr && serverRun) {
            if (
              serverRun.status !== "paused_approval" &&
              serverRun.status !== "running"
            ) {
              serverRunBlockedReason = `Scheduled run ${entry.scheduleRunId} is no longer active on server (status: ${serverRun.status}); refusing to resume remaining steps`;
            } else {
              const serverApprovalId = (
                serverRun as { approvalId?: unknown }
              ).approvalId;
              if (
                typeof serverApprovalId === "string" &&
                serverApprovalId.trim().length > 0 &&
                serverApprovalId !== entry.approvalId
              ) {
                serverRunBlockedReason = `Scheduled run ${entry.scheduleRunId} is bound to a different approval (${serverApprovalId}); refusing to resume remaining steps`;
              }
            }
          }
        } catch (runCheckErr) {
          if (isUnsupportedActionError(runCheckErr)) {
            if (pausedReportRejected) {
              serverRunBlockedReason = `Scheduled run ${entry.scheduleRunId} pause report was rejected and server run state cannot be verified; refusing to resume remaining steps`;
            }
          } else {
            serverRunCheckTransientErr = runCheckErr;
          }
        }

        if (serverRunCheckTransientErr) {
          this.#hooks.onDiagnostic?.(
            `Deferring action-approval resume for ${entry.scheduleRunId}: failed to verify server run status (${
              serverRunCheckTransientErr instanceof Error
                ? serverRunCheckTransientErr.message
                : String(serverRunCheckTransientErr)
            })`,
          );
          continue;
        }

        await this.#threadHost
          ?.syncResolvedWorkspaceApproval({
            workspaceId: rt.config.id,
            approvalId: entry.approvalId,
            decision: "approve",
            ...(approval.resolutionNote ? { note: approval.resolutionNote } : {}),
          })
          .catch(() => {});

        if (serverRunBlockedReason) {
          this.#hooks.onDiagnostic?.(serverRunBlockedReason);
          if (entry.threadId && this.#threadHost) {
            await this.#threadHost
              .finishProjectedTurn({
                threadId: entry.threadId,
                turnId: `turn-${entry.scheduleRunId}-s${suspendedStepIndex}`,
                status: "failed",
                errorMessage: serverRunBlockedReason,
              })
              .catch(() => {});
          }
          this.#pausedCheckpoints.delete(entry.approvalId);
          await this.#removePersistedPausedCheckpoint(entry.approvalId);
          this.#hooks.onRunUpdate?.({
            workspaceId: rt.config.id,
            kind: "scheduled_run",
            id: entry.scheduleRunId,
            status: "failed",
            error: serverRunBlockedReason,
          });
          continue;
        }

        const preReactivateConfigVersion =
          typeof resumeCtx["configVersion"] === "string" &&
          resumeCtx["configVersion"].trim()
            ? resumeCtx["configVersion"].trim()
            : undefined;
        const hasExplicitActionBoundEnv =
          Object.hasOwn(resumeCtx, "boundEnvironmentId") &&
          resumeCtx["boundEnvironmentId"] !== undefined;
        const checkpointActionEnvId: string | null | undefined =
          !hasExplicitActionBoundEnv
            ? undefined
            : typeof resumeCtx["boundEnvironmentId"] === "string" &&
                resumeCtx["boundEnvironmentId"].trim()
              ? resumeCtx["boundEnvironmentId"].trim()
              : null;
        let resolvedActionResumeEnvId: string | null | undefined =
          checkpointActionEnvId;
        try {
          const unifiedActionState =
            await this.#resolveUnifiedScheduleEnvironmentState(
              rt.config.id,
              entry.scheduleId,
              preReactivateConfigVersion,
            );
          const currentEnvId = unifiedActionState.unifiedEnvironmentId;
          if (hasExplicitActionBoundEnv) {
            if (checkpointActionEnvId !== null) {
              if (currentEnvId !== checkpointActionEnvId) {
                throw new PolicyError(
                  "DEVICE_EXECUTION_GRANT_REQUIRED",
                  `Active device execution grant for bound environment '${checkpointActionEnvId}' is missing or revoked on checkpoint resume`,
                );
              }
            } else if (
              unifiedActionState.grants.length > 0 &&
              currentEnvId !== null
            ) {
              throw new PolicyError(
                "ENVIRONMENT_SCOPE_VIOLATION",
                "Automation grants span multiple environments; re-authorize in a single environment.",
              );
            }
          } else {
            resolvedActionResumeEnvId = currentEnvId ?? undefined;
          }
          if (currentEnvId !== null) {
            await this.#resolveBoundExecutionEnvironment({
              workspaceId: rt.config.id,
              environmentId: currentEnvId,
              requestedWorkingDir: entry.checkpoint.workingDir,
              isRawScript: entry.checkpoint.remainingSteps.some(
                (s) => s.kind === "script",
              ),
            });
          }
        } catch (envErr) {
          const envFailMsg =
            envErr instanceof Error
              ? envErr.message
              : `Bound environment '${checkpointActionEnvId ?? ""}' is unavailable for checkpoint resume`;
          this.#hooks.onDiagnostic?.(envFailMsg);
          await rt.client
            .callAction(
              "automations.schedule.reportPaired",
              {
                runId: entry.scheduleRunId,
                leaseToken: entry.leaseToken,
                ...(pausedReportRejected
                  ? {}
                  : { approvalId: entry.approvalId }),
                exitCode: 1,
                error: truncateText(envFailMsg, MAX_REPORT_ERROR_CHARS),
              },
              `report-env-fail-action-resume:${entry.scheduleRunId}:${entry.approvalId}`,
            )
            .catch(() => {});
          if (entry.threadId && this.#threadHost) {
            await this.#threadHost
              .finishProjectedTurn({
                threadId: entry.threadId,
                turnId: `turn-${entry.scheduleRunId}-s${suspendedStepIndex}`,
                status: "failed",
                ...(envErr instanceof PolicyError
                  ? { errorCode: envErr.code }
                  : {}),
                errorMessage: envFailMsg,
              })
              .catch(() => {});
          }
          this.#pausedCheckpoints.delete(entry.approvalId);
          await this.#removePersistedPausedCheckpoint(entry.approvalId);
          this.#hooks.onRunUpdate?.({
            workspaceId: rt.config.id,
            kind: "scheduled_run",
            id: entry.scheduleRunId,
            status: "failed",
            error: envFailMsg,
          });
          continue;
        }

        const reactivateResult = await this.#reactivatePausedScheduleLease({
          rt,
          entry,
          pausedReportRejected,
        });
        if (reactivateResult.outcome === "retry") {
          this.#hooks.onDiagnostic?.(
            `Deferring action-approval resume for ${entry.scheduleRunId} (transient lease reactivation error): ${reactivateResult.error}`,
          );
          continue;
        }
        if (reactivateResult.outcome === "terminal_failed") {
          this.#hooks.onDiagnostic?.(reactivateResult.error);
          if (entry.threadId && this.#threadHost) {
            await this.#threadHost
              .finishProjectedTurn({
                threadId: entry.threadId,
                turnId: `turn-${entry.scheduleRunId}-s${suspendedStepIndex}`,
                status: "failed",
                errorMessage: reactivateResult.error,
              })
              .catch(() => {});
          }
          this.#pausedCheckpoints.delete(entry.approvalId);
          await this.#removePersistedPausedCheckpoint(entry.approvalId);
          this.#hooks.onRunUpdate?.({
            workspaceId: rt.config.id,
            kind: "scheduled_run",
            id: entry.scheduleRunId,
            status: "failed",
            error: reactivateResult.error,
          });
          continue;
        }

        const suspendedAction =
          typeof resumeCtx["suspendedAction"] === "string"
            ? resumeCtx["suspendedAction"]
            : approval.action;
        const resolutionTag =
          typeof (approval as { resolution?: unknown }).resolution === "string"
            ? (approval as { resolution?: string }).resolution
            : undefined;
        const stepSummaryText =
          resolutionTag === "veto_elapsed"
            ? `Action "${suspendedAction}" auto-executed after veto window elapsed`
            : `Action "${suspendedAction}" approved`;

        if (entry.threadId && this.#threadHost) {
          await this.#threadHost
            .appendProjectedOutput({
              threadId: entry.threadId,
              turnId: `turn-${entry.scheduleRunId}-s${suspendedStepIndex}`,
              toolSummary: {
                text: stepSummaryText,
                metadata: {
                  kind: "action",
                  stepIndex: suspendedStepIndex,
                  action: suspendedAction,
                  approvalId: entry.approvalId,
                },
              },
            })
            .catch(() => {});
          await this.#threadHost
            .finishProjectedTurn({
              threadId: entry.threadId,
              turnId: `turn-${entry.scheduleRunId}-s${suspendedStepIndex}`,
              status: "completed",
              finalText: stepSummaryText,
            })
            .catch(() => {});
        }

        this.#pausedCheckpoints.delete(entry.approvalId);
        await this.#removePersistedPausedCheckpoint(entry.approvalId);

        const resumedPriorOutputs = Array.isArray(resumeCtx["outputs"])
          ? (resumeCtx["outputs"] as unknown[]).filter(
              (v): v is string => typeof v === "string",
            )
          : entry.priorOutputs;
        const approvalStepOutput = JSON.stringify({
          approved: true,
          approvalId: entry.approvalId,
          ...(resolutionTag ? { resolution: resolutionTag } : {}),
          ...(approval.executionReceiptKey
            ? { executionReceiptKey: approval.executionReceiptKey }
            : {}),
        });
        const resumedConfigVersion =
          typeof resumeCtx["configVersion"] === "string" &&
          resumeCtx["configVersion"].trim()
            ? resumeCtx["configVersion"].trim()
            : undefined;
        const resumedThreadKey =
          typeof resumeCtx["threadKey"] === "string" &&
          resumeCtx["threadKey"].trim()
            ? resumeCtx["threadKey"].trim()
            : null;
        const resumedThreadMode =
          typeof resumeCtx["threadMode"] === "string" &&
          resumeCtx["threadMode"].trim()
            ? resumeCtx["threadMode"].trim()
            : "fresh";
        await this.#runPipelineWithLeaseRenewal({
          rt,
          scheduleId: entry.scheduleId,
          scheduleName:
            typeof resumeCtx["scheduleName"] === "string"
              ? resumeCtx["scheduleName"]
              : undefined,
          scheduleRunId: entry.scheduleRunId,
          leaseToken: entry.leaseToken,
          renewLeaseToken:
            reactivateResult.outcome === "unsupported"
              ? null
              : entry.leaseToken,
          configVersion: resumedConfigVersion,
          threadMode: resumedThreadMode,
          threadKey: resumedThreadKey,
          wakeAgentId: entry.wakeAgentId ?? null,
          steps: entry.checkpoint.remainingSteps.map((s) => ({
            stepIndex: s.stepIndex,
            title: s.title,
            kind: s.kind,
            spec: s.spec,
            requiresApproval: s.spec["requiresApproval"] === true,
          })),
          totalSteps: entry.checkpoint.totalSteps,
          defaultWorkingDir: entry.checkpoint.workingDir,
          ...(resolvedActionResumeEnvId !== undefined
            ? { boundEnvironmentId: resolvedActionResumeEnvId }
            : {}),
          ...(pausedReportRejected ? {} : { approvalId: entry.approvalId }),
          alreadyApprovedFirstStep: false,
          priorOutputs: [...resumedPriorOutputs, approvalStepOutput],
        });
        continue;
      }

      if (
        approvalStatusStr === "approved" &&
        (approval.checkpointState === "ready_to_resume" ||
          (approval.checkpointState === "resumed" &&
            (resumeCtx["checkpointClaimed"] === true ||
              typeof resumeCtx["claimAttemptVersion"] === "number")))
      ) {
        let currentEntry = entry;
        let currentResumeCtx = resumeCtx;
        const preClaimConfigVersion =
          typeof currentResumeCtx["configVersion"] === "string" &&
          currentResumeCtx["configVersion"].trim()
            ? currentResumeCtx["configVersion"].trim()
            : undefined;
        const hasExplicitResumeBoundEnv =
          Object.hasOwn(currentResumeCtx, "boundEnvironmentId") &&
          currentResumeCtx["boundEnvironmentId"] !== undefined;
        const checkpointResumeEnvId: string | null | undefined =
          !hasExplicitResumeBoundEnv
            ? undefined
            : typeof currentResumeCtx["boundEnvironmentId"] === "string" &&
                currentResumeCtx["boundEnvironmentId"].trim()
              ? currentResumeCtx["boundEnvironmentId"].trim()
              : null;
        let resolvedResumeEnvId: string | null | undefined =
          checkpointResumeEnvId;
        try {
          const unifiedResumeState =
            await this.#resolveUnifiedScheduleEnvironmentState(
              rt.config.id,
              currentEntry.scheduleId,
              preClaimConfigVersion,
            );
          const currentEnvId = unifiedResumeState.unifiedEnvironmentId;
          if (hasExplicitResumeBoundEnv) {
            if (checkpointResumeEnvId !== null) {
              if (currentEnvId !== checkpointResumeEnvId) {
                throw new PolicyError(
                  "DEVICE_EXECUTION_GRANT_REQUIRED",
                  `Active device execution grant for bound environment '${checkpointResumeEnvId}' is missing or revoked on checkpoint resume`,
                );
              }
            } else if (
              unifiedResumeState.grants.length > 0 &&
              currentEnvId !== null
            ) {
              throw new PolicyError(
                "ENVIRONMENT_SCOPE_VIOLATION",
                "Automation grants span multiple environments; re-authorize in a single environment.",
              );
            }
          } else {
            resolvedResumeEnvId = currentEnvId ?? undefined;
          }
          if (currentEnvId !== null) {
            await this.#resolveBoundExecutionEnvironment({
              workspaceId: rt.config.id,
              environmentId: currentEnvId,
              requestedWorkingDir: currentEntry.checkpoint.workingDir,
              isRawScript: currentEntry.checkpoint.remainingSteps.some(
                (s) => s.kind === "script",
              ),
            });
          }
        } catch (envErr) {
          const envFailMsg =
            envErr instanceof Error
              ? envErr.message
              : `Bound environment '${checkpointResumeEnvId ?? ""}' is unavailable for checkpoint resume`;
          this.#hooks.onDiagnostic?.(envFailMsg);
          await rt.client
            .callAction(
              "automations.schedule.reportPaired",
              {
                runId: currentEntry.scheduleRunId,
                leaseToken: currentEntry.leaseToken,
                ...(pausedReportRejected
                  ? {}
                  : { approvalId: currentEntry.approvalId }),
                exitCode: 1,
                error: truncateText(envFailMsg, MAX_REPORT_ERROR_CHARS),
              },
              `report-env-fail-resume:${currentEntry.scheduleRunId}:${currentEntry.approvalId}`,
            )
            .catch(() => {});
          if (currentEntry.threadId && this.#threadHost) {
            await this.#threadHost
              .finishProjectedTurn({
                threadId: currentEntry.threadId,
                turnId: `turn-${currentEntry.scheduleRunId}-s${suspendedStepIndex}`,
                status: "failed",
                ...(envErr instanceof PolicyError
                  ? { errorCode: envErr.code }
                  : {}),
                errorMessage: envFailMsg,
              })
              .catch(() => {});
          }
          this.#pausedCheckpoints.delete(currentEntry.approvalId);
          await this.#removePersistedPausedCheckpoint(currentEntry.approvalId);
          this.#hooks.onRunUpdate?.({
            workspaceId: rt.config.id,
            kind: "scheduled_run",
            id: currentEntry.scheduleRunId,
            status: "failed",
            error: envFailMsg,
          });
          continue;
        }
        let resumed: ClaimApprovalCheckpointResumeResult;
        if (currentResumeCtx["checkpointClaimed"] === true) {
          resumed = {
            approvalId: currentEntry.approvalId,
            version: approval.version ?? currentEntry.expectedVersion,
            checkpoint: currentEntry.checkpoint,
          };
        } else {
          const claimVersion =
            typeof currentResumeCtx["claimAttemptVersion"] === "number"
              ? currentResumeCtx["claimAttemptVersion"]
              : (approval.version ?? currentEntry.expectedVersion);
          if (typeof currentResumeCtx["claimAttemptVersion"] !== "number") {
            const nextResumeCtx: Record<string, unknown> = {
              ...currentResumeCtx,
              claimAttemptVersion: claimVersion,
            };
            currentEntry = {
              ...currentEntry,
              checkpoint: {
                ...currentEntry.checkpoint,
                resumeContext: nextResumeCtx,
              },
            };
            currentResumeCtx = nextResumeCtx;
            this.#pausedCheckpoints.set(currentEntry.approvalId, currentEntry);
            await this.#persistPausedCheckpoint(currentEntry);
          }
          try {
            resumed =
              await rt.client.callAction<ClaimApprovalCheckpointResumeResult>(
                "workspace.approval.claimResume",
                {
                  id: currentEntry.approvalId,
                  expectedVersion: claimVersion,
                },
                `claim-resume:${currentEntry.approvalId}`,
              );
          } catch (claimErr) {
            const claimMessage =
              claimErr instanceof Error
                ? claimErr.message
                : `Failed to claim checkpoint resume for ${currentEntry.approvalId}`;
            if (isTerminalLeaseReactivationError(claimErr)) {
              this.#hooks.onDiagnostic?.(claimMessage);
              if (currentEntry.threadId && this.#threadHost) {
                await this.#threadHost
                  .finishProjectedTurn({
                    threadId: currentEntry.threadId,
                    turnId: `turn-${currentEntry.scheduleRunId}-s${suspendedStepIndex}`,
                    status: "failed",
                    errorMessage: claimMessage,
                  })
                  .catch(() => {});
              }
              this.#pausedCheckpoints.delete(currentEntry.approvalId);
              await this.#removePersistedPausedCheckpoint(currentEntry.approvalId);
              this.#hooks.onRunUpdate?.({
                workspaceId: rt.config.id,
                kind: "scheduled_run",
                id: currentEntry.scheduleRunId,
                status: "failed",
                error: claimMessage,
              });
              continue;
            }
            this.#hooks.onDiagnostic?.(
              `Deferring checkpoint claimResume for ${currentEntry.scheduleRunId}: ${claimMessage}`,
            );
            continue;
          }
        }
        await this.#threadHost
          ?.syncResolvedWorkspaceApproval({
            workspaceId: rt.config.id,
            approvalId: currentEntry.approvalId,
            decision: "approve",
            ...(approval.resolutionNote
              ? { note: approval.resolutionNote }
              : {}),
          })
          .catch(() => {});

        const reactivateResult = await this.#reactivatePausedScheduleLease({
          rt,
          entry: currentEntry,
          pausedReportRejected,
        });
        if (reactivateResult.outcome === "retry") {
          if (currentResumeCtx["checkpointClaimed"] !== true) {
            const claimedCheckpoint: RunnerStepCheckpoint = {
              ...resumed.checkpoint,
              resumeContext: {
                ...(resumed.checkpoint.resumeContext ?? {}),
                ...(typeof currentResumeCtx["claimAttemptVersion"] === "number"
                  ? {
                      claimAttemptVersion:
                        currentResumeCtx["claimAttemptVersion"],
                    }
                  : {}),
                checkpointClaimed: true,
              },
            };
            const updatedEntry: PausedCheckpointEntry = {
              ...currentEntry,
              expectedVersion: resumed.version ?? approval.version,
              checkpoint: claimedCheckpoint,
            };
            this.#pausedCheckpoints.set(currentEntry.approvalId, updatedEntry);
            await this.#persistPausedCheckpoint(updatedEntry);
          }
          this.#hooks.onDiagnostic?.(
            `Deferring checkpoint resume for ${currentEntry.scheduleRunId} (transient lease reactivation error): ${reactivateResult.error}`,
          );
          continue;
        }
        if (reactivateResult.outcome === "terminal_failed") {
          this.#hooks.onDiagnostic?.(reactivateResult.error);
          if (currentEntry.threadId && this.#threadHost) {
            await this.#threadHost
              .finishProjectedTurn({
                threadId: currentEntry.threadId,
                turnId: `turn-${currentEntry.scheduleRunId}-s${suspendedStepIndex}`,
                status: "failed",
                errorMessage: reactivateResult.error,
              })
              .catch(() => {});
          }
          this.#pausedCheckpoints.delete(currentEntry.approvalId);
          await this.#removePersistedPausedCheckpoint(currentEntry.approvalId);
          this.#hooks.onRunUpdate?.({
            workspaceId: rt.config.id,
            kind: "scheduled_run",
            id: currentEntry.scheduleRunId,
            status: "failed",
            error: reactivateResult.error,
          });
          continue;
        }

        this.#pausedCheckpoints.delete(currentEntry.approvalId);
        await this.#removePersistedPausedCheckpoint(currentEntry.approvalId);
        const resumedPriorOutputs = Array.isArray(
          resumed.checkpoint.resumeContext?.["outputs"],
        )
          ? (resumed.checkpoint.resumeContext["outputs"] as unknown[]).filter(
              (v): v is string => typeof v === "string",
            )
          : entry.priorOutputs;
        const resumedConfigVersion =
          typeof resumed.checkpoint.resumeContext?.["configVersion"] ===
            "string" &&
          resumed.checkpoint.resumeContext["configVersion"].trim()
            ? resumed.checkpoint.resumeContext["configVersion"].trim()
            : typeof entry.checkpoint.resumeContext?.["configVersion"] ===
                  "string" &&
                entry.checkpoint.resumeContext["configVersion"].trim()
              ? entry.checkpoint.resumeContext["configVersion"].trim()
              : undefined;
        const resumedThreadKey =
          typeof resumed.checkpoint.resumeContext?.["threadKey"] === "string" &&
          resumed.checkpoint.resumeContext["threadKey"].trim()
            ? resumed.checkpoint.resumeContext["threadKey"].trim()
            : typeof entry.checkpoint.resumeContext?.["threadKey"] ===
                  "string" &&
                entry.checkpoint.resumeContext["threadKey"].trim()
              ? entry.checkpoint.resumeContext["threadKey"].trim()
              : null;
        const resumedThreadMode =
          typeof resumed.checkpoint.resumeContext?.["threadMode"] === "string" &&
          resumed.checkpoint.resumeContext["threadMode"].trim()
            ? resumed.checkpoint.resumeContext["threadMode"].trim()
            : typeof entry.checkpoint.resumeContext?.["threadMode"] ===
                  "string" &&
                entry.checkpoint.resumeContext["threadMode"].trim()
              ? entry.checkpoint.resumeContext["threadMode"].trim()
              : "fresh";
        await this.#runPipelineWithLeaseRenewal({
          rt,
          scheduleId: entry.scheduleId,
          scheduleName:
            typeof entry.checkpoint.resumeContext?.["scheduleName"] === "string"
              ? entry.checkpoint.resumeContext["scheduleName"]
              : undefined,
          scheduleRunId: entry.scheduleRunId,
          leaseToken: entry.leaseToken,
          renewLeaseToken:
            reactivateResult.outcome === "unsupported"
              ? null
              : entry.leaseToken,
          configVersion: resumedConfigVersion,
          threadMode: resumedThreadMode,
          threadKey: resumedThreadKey,
          wakeAgentId: entry.wakeAgentId ?? null,
          steps: resumed.checkpoint.remainingSteps.map((s) => ({
            stepIndex: s.stepIndex,
            title: s.title,
            kind: s.kind,
            spec: s.spec,
            requiresApproval: s.spec["requiresApproval"] === true,
          })),
          totalSteps: resumed.checkpoint.totalSteps,
          defaultWorkingDir: resumed.checkpoint.workingDir,
          ...(resolvedResumeEnvId !== undefined
            ? { boundEnvironmentId: resolvedResumeEnvId }
            : {}),
          approvalId: entry.approvalId,
          alreadyApprovedFirstStep: true,
          priorOutputs: resumedPriorOutputs,
        });
      }
    }
  }

  async #claimAndExecuteSchedules(rt: WorkspaceRuntime): Promise<void> {
    for (let claimIdx = 0; claimIdx < MAX_SEQUENTIAL_SCHEDULE_CLAIMS; claimIdx++) {
      if (this.#closed) return;
      let claimed: ClaimPairedScheduledRunsResult;
      try {
        claimed = await rt.client.callAction<ClaimPairedScheduledRunsResult>(
          "automations.schedule.claimPaired",
          { limit: 1, leaseSeconds: this.#leaseSeconds },
          `claim-paired:${rt.config.id}:${Date.now()}:${claimIdx}`,
        );
      } catch (err) {
        if (
          err instanceof WorkspaceActionError &&
          (err.status === 403 || err.status === 404)
        ) {
          return;
        }
        throw err;
      }

      const item = claimed.runs?.[0];
      if (!item) break;

      const { run, job } = item;
      const leaseToken = run.leaseToken;
      if (!leaseToken) continue;

      this.#hooks.onRunUpdate?.({
        workspaceId: rt.config.id,
        kind: "scheduled_run",
        id: run.id,
        status: "running",
      });

      const jobVersion =
        typeof (job as { version?: unknown }).version === "number"
          ? String((job as { version: number }).version)
          : "1";
      const jobThreadMode = job.threadMode ?? "fresh";
      const jobThreadKey = job.threadKey?.trim() || null;

      if (job.mode === "agent") {
        await this.#executeScheduledAgentJob(rt, job, run.id, leaseToken);
        continue;
      }

      const cfg = job.scriptConfig;
      if (cfg?.steps && cfg.steps.length > 0) {
        await this.#runPipelineWithLeaseRenewal({
          rt,
          scheduleId: job.id,
          scheduleName: job.name,
          scheduleRunId: run.id,
          leaseToken,
          configVersion: jobVersion,
          threadMode: jobThreadMode,
          threadKey: jobThreadKey,
          wakeAgentId: job.agentId ?? null,
          steps: cfg.steps,
          totalSteps: cfg.steps.length,
          defaultWorkingDir: cfg.workingDir,
          alreadyApprovedFirstStep: false,
        });
        continue;
      }

      // Single script execution
      const turnId = `turn-${run.id}`;
      let projectedThreadId: string | null = null;
      const scriptAbort = new AbortController();
      try {
        await this.#pinHydrationPromise;
        const wsGrantedFolders = this.#getGrantedFoldersForWorkspace(rt.config.id);
        const expectedGrantPins = this.#getExpectedGrantPins(rt.config.id);
        const rawWorkingDir = cfg?.workingDir?.trim() || "";
        let boundEnv: ResolvedBoundExecutionEnvironment | null = null;
        if (!rawWorkingDir) {
          const envGrant = await this.#findActiveEnvironmentGrantForSchedule(
            rt.config.id,
            job.id,
            jobVersion,
          );
          if (envGrant?.environmentId) {
            boundEnv = await this.#resolveBoundExecutionEnvironment({
              workspaceId: rt.config.id,
              environmentId: envGrant.environmentId,
              requestedWorkingDir: null,
              isRawScript: true,
            });
          }
        }
        const workingDir = resolveRequestedWorkingDir(
          rawWorkingDir || boundEnv?.workingDir,
          wsGrantedFolders,
          expectedGrantPins,
        );
        const spec = assertAllowedScriptSpec(
          {
            ...(cfg?.commandId ? { command: cfg.commandId } : {}),
            ...(cfg?.scriptPath ? { scriptPath: cfg.scriptPath } : {}),
            ...(cfg?.args ? { args: cfg.args } : {}),
            workingDir,
            shell: false,
            ...(cfg?.timeoutMs ? { timeoutMs: cfg.timeoutMs } : {}),
          },
          wsGrantedFolders,
        );
        if (cfg?.scriptPath) {
          const resolvedScriptTarget =
            spec.command === process.execPath ? spec.args[0]! : spec.command;
          assertGrantedWorkingDir(
            path.dirname(resolvedScriptTarget),
            wsGrantedFolders,
            { expectedGrantPins },
          );
        }
        const grant = await this.#assertDeviceGrant({
          workspaceId: rt.config.id,
          scheduleId: job.id,
          workingDir,
          commandIdentity: spec.command,
          configVersion: jobVersion,
          spec,
        });
        if (grant?.environmentId && !boundEnv) {
          boundEnv = await this.#resolveBoundExecutionEnvironment({
            workspaceId: rt.config.id,
            environmentId: grant.environmentId,
            requestedWorkingDir: workingDir,
            isRawScript: true,
          });
        }
        if (cfg?.scriptPath && boundEnv?.primaryRootRealPaths?.length) {
          const resolvedScriptTarget =
            spec.command === process.execPath ? spec.args[0]! : spec.command;
          let realScriptTarget: string;
          try {
            realScriptTarget = fs.realpathSync(resolvedScriptTarget);
          } catch (err) {
            throw new PolicyError(
              "ENVIRONMENT_SCOPE_VIOLATION",
              `Failed to resolve scriptPath "${resolvedScriptTarget}": ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          }
          const contained = boundEnv.primaryRootRealPaths.some((root) =>
            isPathContainedWithin(realScriptTarget, root),
          );
          if (!contained) {
            throw new PolicyError(
              "ENVIRONMENT_SCOPE_VIOLATION",
              `scriptPath "${resolvedScriptTarget}" resolves outside bound environment '${boundEnv.environment.name}' primary checkout`,
            );
          }
        }
        const scriptPrompt =
          job.prompt ||
          `Run script: ${[spec.command, ...spec.args].join(" ").trim()}`;
        const projected = await this.#projectScheduledThreadTurn({
          workspaceConnectionId: rt.config.id,
          scheduleId: job.id,
          scheduleName: job.name,
          runId: run.id,
          threadMode: jobThreadMode,
          threadKey: jobThreadKey,
          workingDir,
          preset: "script",
          turnId,
          prompt: scriptPrompt,
          ...(boundEnv
            ? {
                executionPolicy: boundEnv.executionPolicy,
                environmentKind: boundEnv.environmentKind,
                environmentConfig: {
                  cwd: workingDir,
                  environmentId: boundEnv.environmentId,
                  environmentName: boundEnv.environment.name,
                  ...(boundEnv.primaryRepositoryId
                    ? { repositoryId: boundEnv.primaryRepositoryId }
                    : {}),
                  ...(boundEnv.referenceRepositoryIds.length > 0
                    ? { referenceRepositoryIds: boundEnv.referenceRepositoryIds }
                    : {}),
                },
              }
            : {}),
          onInterrupt: () => {
            scriptAbort.abort();
          },
        });
        projectedThreadId = projected?.threadId ?? null;
        const turnSignal = projected?.abortController.signal;

        const result = await this.#withLeaseRenewal(
          rt,
          "schedule",
          run.id,
          leaseToken,
          (leaseSignal) =>
            spawnScrubbedProcess({
              command: spec.command,
              args: spec.args,
              cwd: spec.workingDir,
              env: buildScrubbedEnv({ tempDir: tmpdir() }),
              timeoutMs: spec.timeoutMs,
              signal: turnSignal
                ? AbortSignal.any([
                    this.#abortController.signal,
                    scriptAbort.signal,
                    turnSignal,
                    leaseSignal,
                  ])
                : AbortSignal.any([
                    this.#abortController.signal,
                    scriptAbort.signal,
                    leaseSignal,
                  ]),
              processLedger: this.#processLedger,
              processKind: "script",
              threadId: projectedThreadId,
            }),
          {
            abortController: scriptAbort,
            onLeaseLost: async () => {
              if (projectedThreadId && this.#threadHost) {
                await this.#threadHost
                  .finishProjectedTurn({
                    threadId: projectedThreadId,
                    turnId,
                    status: "failed",
                    errorCode: "LEASE_LOST",
                    errorMessage: "Paired lease expired before script completion",
                  })
                  .catch(() => {});
              }
            },
          },
        );

        const exitCode = result.timedOut ? 1 : (result.code ?? 1);
        const normalizedStdout = truncateText(
          normalizeGatekeeperStdout(exitCode, result.stdout),
          MAX_SCHEDULE_STDOUT_CHARS,
        );
        const errorMsg = result.aborted
          ? "Paired script aborted"
          : result.timedOut
            ? "Paired script timed out"
            : exitCode !== 0
              ? truncateText(
                  result.stderr.trim() || `Exited with code ${exitCode}`,
                  MAX_REPORT_ERROR_CHARS,
                )
              : undefined;

        if (projectedThreadId && this.#threadHost) {
          await this.#threadHost
            .appendProjectedOutput({
              threadId: projectedThreadId,
              turnId,
              toolSummary: {
                text: `${spec.command} (${workingDir}) exited ${exitCode}`,
                metadata: {
                  kind: "script",
                  command: spec.command,
                  workingDir,
                  exitCode,
                },
              },
            })
            .catch(() => {});
          await this.#threadHost
            .finishProjectedTurn({
              threadId: projectedThreadId,
              turnId,
              status: exitCode === 0 ? "completed" : "failed",
              ...(exitCode === 0
                ? { finalText: normalizedStdout || "Completed" }
                : { errorMessage: errorMsg ?? `Exited with code ${exitCode}` }),
            })
            .catch(() => {});
        } else if (projectedThreadId && this.#store) {
          await this.#store
            .updateTurnStatus({
              turnId,
              threadId: projectedThreadId,
              status: exitCode === 0 ? "completed" : "failed",
              ...(errorMsg ? { errorMessage: errorMsg } : {}),
            })
            .catch(() => {});
        }

        const reported = await rt.client.callAction<{ status: string }>(
          "automations.schedule.reportPaired",
          {
            runId: run.id,
            leaseToken,
            exitCode,
            stdout: normalizedStdout,
            ...(errorMsg ? { error: errorMsg } : {}),
          },
          `report-paired:${run.id}`,
        );
        this.#hooks.onRunUpdate?.({
          workspaceId: rt.config.id,
          kind: "scheduled_run",
          id: run.id,
          status: reported.status,
          summary: normalizedStdout || null,
          error: errorMsg ?? null,
        });
      } catch (err) {
        const errorMsg = truncateText(
          err instanceof Error ? err.message : "Paired script execution failed",
          MAX_REPORT_ERROR_CHARS,
        );
        if (projectedThreadId && this.#threadHost) {
          await this.#threadHost
            .finishProjectedTurn({
              threadId: projectedThreadId,
              turnId,
              status: "failed",
              ...(err instanceof PolicyError ? { errorCode: err.code } : {}),
              errorMessage: errorMsg,
            })
            .catch(() => {});
        } else if (projectedThreadId && this.#store) {
          await this.#store
            .updateTurnStatus({
              turnId,
              threadId: projectedThreadId,
              status: "failed",
              errorMessage: errorMsg,
            })
            .catch(() => {});
        }
        await rt.client
          .callAction(
            "automations.schedule.reportPaired",
            {
              runId: run.id,
              leaseToken,
              exitCode: 1,
              error: errorMsg,
            },
            `report-paired-err:${run.id}`,
          )
          .catch(() => {});
        this.#hooks.onRunUpdate?.({
          workspaceId: rt.config.id,
          kind: "scheduled_run",
          id: run.id,
          status: "failed",
          error: errorMsg,
        });
      }
    }
  }

  async #assertCliDeviceGrant(params: {
    readonly workspaceId: string;
    readonly scheduleId: string;
    readonly preset: string;
    readonly workingDir: string;
    readonly timeoutMs: number;
    readonly configVersion?: string | undefined;
  }): Promise<{
    readonly grant: DeviceExecutionGrant | null;
    readonly boundEnv: ResolvedBoundExecutionEnvironment | null;
    readonly workingDir: string;
  }> {
    if (!params.configVersion) {
      throw new PolicyError(
        "MISSING_CONFIG_VERSION",
        `Missing configVersion for device execution grant on schedule "${params.scheduleId}"`,
      );
    }
    await this.#pinHydrationPromise;
    const preset = assertAllowedCliPreset(params.preset);
    const cliSpec = resolveCliCommand(preset, this.#cliCommands);
    const wsGrantedFolders = this.#getGrantedFoldersForWorkspace(
      params.workspaceId,
    );
    const expectedGrantPins = this.#getExpectedGrantPins(params.workspaceId);
    const rawWorkingDir = params.workingDir.trim();

    if (!rawWorkingDir) {
      const probeSpec: AllowedScriptSpec = {
        command: cliSpec.command,
        args: cliSpec.args ?? [],
        workingDir: "",
        shell: false,
        timeoutMs: params.timeoutMs,
      };
      const earlyGrant = await this.#tryResolveDeviceGrantOptional({
        workspaceId: params.workspaceId,
        scheduleId: params.scheduleId,
        workingDir: "",
        commandIdentity: cliSpec.command,
        configVersion: params.configVersion,
        spec: probeSpec,
      });
      if (earlyGrant?.environmentId) {
        const boundEnv = await this.#resolveBoundExecutionEnvironment({
          workspaceId: params.workspaceId,
          environmentId: earlyGrant.environmentId,
          requestedWorkingDir: null,
          isRawScript: false,
        });
        const confirmedGrant = await this.#assertDeviceGrant({
          workspaceId: params.workspaceId,
          scheduleId: params.scheduleId,
          workingDir: boundEnv.workingDir,
          commandIdentity: cliSpec.command,
          configVersion: params.configVersion,
          spec: { ...probeSpec, workingDir: boundEnv.workingDir },
        });
        return {
          grant: confirmedGrant ?? earlyGrant,
          boundEnv,
          workingDir: boundEnv.workingDir,
        };
      }
      resolveRequestedWorkingDir(
        params.workingDir,
        wsGrantedFolders,
        expectedGrantPins,
      );
    }

    const cwd = resolveRequestedWorkingDir(
      rawWorkingDir,
      wsGrantedFolders,
      expectedGrantPins,
    );
    const spec: AllowedScriptSpec = {
      command: cliSpec.command,
      args: cliSpec.args ?? [],
      workingDir: cwd,
      shell: false,
      timeoutMs: params.timeoutMs,
    };
    const grant = await this.#assertDeviceGrant({
      workspaceId: params.workspaceId,
      scheduleId: params.scheduleId,
      workingDir: cwd,
      commandIdentity: spec.command,
      configVersion: params.configVersion,
      spec,
    });
    let boundEnv: ResolvedBoundExecutionEnvironment | null = null;
    if (grant?.environmentId) {
      boundEnv = await this.#resolveBoundExecutionEnvironment({
        workspaceId: params.workspaceId,
        environmentId: grant.environmentId,
        requestedWorkingDir: cwd,
        isRawScript: false,
      });
    }
    return {
      grant,
      boundEnv,
      workingDir: boundEnv ? boundEnv.workingDir : cwd,
    };
  }

  async #executeScheduledAgentJob(
    rt: WorkspaceRuntime,
    job: ScheduledJob,
    runId: string,
    leaseToken: string,
  ): Promise<void> {
    const jobVersion =
      typeof (job as { version?: unknown }).version === "number"
        ? String((job as { version: number }).version)
        : "1";
    const turnId = `turn-${runId}`;
    let projectedThreadId: string | null = null;
    let gwSession: {
      readonly sessionId: string;
      readonly url: string;
      readonly token: string;
    } | null = null;
    let scratchCwd: string | null = null;
    const jobAbort = new AbortController();

    try {
      const cfg = job.scriptConfig;
      const presetRaw = cfg?.commandId ?? "claude";
      const timeoutMs = cfg?.timeoutMs ?? 120_000;
      const { boundEnv, workingDir } = await this.#assertCliDeviceGrant({
        workspaceId: rt.config.id,
        scheduleId: job.id,
        preset: presetRaw,
        workingDir: cfg?.workingDir ?? "",
        timeoutMs,
        configVersion: jobVersion,
      });
      const prompt = job.prompt || `Scheduled run for ${job.name}`;
      const envConfigForTurn: Record<string, unknown> | undefined = boundEnv
        ? {
            ...(boundEnv.scratchCwdRequired ? {} : { cwd: workingDir }),
            environmentId: boundEnv.environmentId,
            environmentName: boundEnv.environment.name,
            ...(boundEnv.zeroPrimary ? { zeroPrimary: true } : {}),
            ...(boundEnv.primaryRepositoryId
              ? { repositoryId: boundEnv.primaryRepositoryId }
              : {}),
            ...(boundEnv.referenceRepositoryIds.length > 0
              ? { referenceRepositoryIds: boundEnv.referenceRepositoryIds }
              : {}),
          }
        : undefined;

      // Scheduled CLI/agent jobs without an oe_run_ token MUST NOT receive an oe_user_ gateway session.
      // When bound to an environment with referenceRepos, issue a referenceOnly gateway session (oe_ref_* only).
      const projected = await this.#projectScheduledThreadTurn({
        workspaceConnectionId: rt.config.id,
        scheduleId: job.id,
        scheduleName: job.name,
        runId,
        threadMode: job.threadMode,
        threadKey: job.threadKey,
        workingDir: boundEnv?.scratchCwdRequired ? null : workingDir,
        preset: presetRaw,
        turnId,
        prompt,
        ...(boundEnv
          ? {
              executionPolicy: boundEnv.executionPolicy,
              environmentKind: boundEnv.environmentKind,
              environmentConfig: envConfigForTurn,
            }
          : {}),
        onInterrupt: () => {
          jobAbort.abort();
          if (gwSession) {
            this.#gateway?.revokeSession(gwSession.sessionId);
          }
        },
      });
      projectedThreadId = projected?.threadId ?? null;
      const turnSignal = projected?.abortController.signal;

      if (boundEnv && boundEnv.referenceRoots.length > 0 && this.#gateway && this.#connectionRegistry) {
        const refThreadId = projectedThreadId ?? `paired-schedule-ref:${runId}`;
        gwSession = await this.#issueUnattendedGatewaySession({
          workspaceConnectionId: rt.config.id,
          threadId: refThreadId,
          turnId,
          triggerKind: "scheduled",
          prompt,
          workingDir: boundEnv.scratchCwdRequired ? null : workingDir,
          executionPolicy: boundEnv.executionPolicy,
          environmentKind: boundEnv.environmentKind,
          environmentConfig: envConfigForTurn,
          referenceRoots: boundEnv.referenceRoots,
          referenceOnly: true,
          skipThreadTurnCreation: Boolean(projectedThreadId),
        });
      }

      let effectiveCwd = workingDir;
      let skipCwdGrantCheck = false;
      if (boundEnv?.scratchCwdRequired) {
        scratchCwd = await mkdtemp(
          path.join(this.#tempRoot ?? tmpdir(), "oe-desktop-scratch-"),
        );
        await chmod(scratchCwd, 0o700);
        effectiveCwd = scratchCwd;
        skipCwdGrantCheck = true;
      }

      const outcome = await this.#withLeaseRenewal(
        rt,
        "schedule",
        runId,
        leaseToken,
        (leaseSignal) =>
          this.#runCliExecution({
            workspaceId: rt.config.id,
            preset: presetRaw,
            prompt,
            workingDir: effectiveCwd,
            skipCwdGrantCheck,
            capabilityProfile: boundEnv?.capabilityProfile ?? "code-execution",
            localApprovalMode: boundEnv?.localApprovalMode ?? "accept-edits",
            hasBoundEnvironment: Boolean(boundEnv),
            mcpUrl: gwSession?.url,
            runToken: gwSession?.token,
            timeoutMs,
            threadId: projectedThreadId,
            signal: turnSignal
              ? AbortSignal.any([
                  this.#abortController.signal,
                  jobAbort.signal,
                  turnSignal,
                  leaseSignal,
                ])
              : AbortSignal.any([
                  this.#abortController.signal,
                  jobAbort.signal,
                  leaseSignal,
                ]),
          }),
        {
          abortController: jobAbort,
          onLeaseLost: async () => {
            if (gwSession) {
              this.#gateway?.revokeSession(gwSession.sessionId);
            }
            if (projectedThreadId && this.#threadHost) {
              await this.#threadHost
                .finishProjectedTurn({
                  threadId: projectedThreadId,
                  turnId,
                  status: "failed",
                  errorCode: "LEASE_LOST",
                  errorMessage: "Paired lease expired before scheduled agent completion",
                })
                .catch(() => {});
            }
          },
        },
      );

      const safeStdout = truncateText(
        outcome.stdout,
        MAX_SCHEDULE_STDOUT_CHARS,
      );
      const safeError = outcome.error
        ? truncateText(outcome.error, MAX_REPORT_ERROR_CHARS)
        : undefined;

      if (projectedThreadId && this.#threadHost) {
        await this.#threadHost
          .finishProjectedTurn({
            threadId: projectedThreadId,
            turnId,
            status: outcome.exitCode === 0 ? "completed" : "failed",
            ...(outcome.exitCode === 0
              ? { finalText: safeStdout || "Completed" }
              : { errorMessage: safeError ?? `CLI exited with code ${outcome.exitCode}` }),
          })
          .catch(() => {});
      } else if (projectedThreadId && this.#store) {
        await this.#store
          .updateTurnStatus({
            turnId,
            threadId: projectedThreadId,
            status: outcome.exitCode === 0 ? "completed" : "failed",
            ...(safeError ? { errorMessage: safeError } : {}),
          })
          .catch(() => {});
      }

      const reported = await rt.client.callAction<{ status: string }>(
        "automations.schedule.reportPaired",
        {
          runId,
          leaseToken,
          exitCode: outcome.exitCode,
          stdout: safeStdout,
          ...(safeError ? { error: safeError } : {}),
        },
        `report-paired-agent:${runId}`,
      );
      this.#hooks.onRunUpdate?.({
        workspaceId: rt.config.id,
        kind: "scheduled_run",
        id: runId,
        status: reported.status,
        summary: safeStdout || null,
        error: safeError ?? null,
      });
    } catch (err) {
      const errorMsg = truncateText(
        err instanceof Error ? err.message : "Paired CLI execution failed",
        MAX_REPORT_ERROR_CHARS,
      );
      if (projectedThreadId && this.#threadHost) {
        await this.#threadHost
          .finishProjectedTurn({
            threadId: projectedThreadId,
            turnId,
            status: "failed",
            ...(err instanceof PolicyError ? { errorCode: err.code } : {}),
            errorMessage: errorMsg,
          })
          .catch(() => {});
      } else if (projectedThreadId && this.#store) {
        await this.#store
          .updateTurnStatus({
            turnId,
            threadId: projectedThreadId,
            status: "failed",
            errorMessage: errorMsg,
          })
          .catch(() => {});
      }
      await rt.client
        .callAction(
          "automations.schedule.reportPaired",
          {
            runId,
            leaseToken,
            exitCode: 1,
            error: errorMsg,
          },
          `report-paired-agent-err:${runId}`,
        )
        .catch(() => {});
      this.#hooks.onRunUpdate?.({
        workspaceId: rt.config.id,
        kind: "scheduled_run",
        id: runId,
        status: "failed",
        error: errorMsg,
      });
    } finally {
      if (gwSession) {
        this.#gateway?.revokeSession(gwSession.sessionId);
      }
      if (scratchCwd) {
        await rm(scratchCwd, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  async #runPipelineWithLeaseRenewal(params: {
    readonly rt: WorkspaceRuntime;
    readonly scheduleId: string;
    readonly scheduleName?: string | undefined;
    readonly scheduleRunId: string;
    readonly leaseToken: string;
    readonly renewLeaseToken?: string | null | undefined;
    readonly configVersion?: string | undefined;
    readonly threadMode?: string | null | undefined;
    readonly threadKey?: string | null | undefined;
    readonly wakeAgentId: string | null;
    readonly steps: readonly ScheduledScriptStep[];
    readonly totalSteps: number;
    readonly defaultWorkingDir?: string | null | undefined;
    readonly boundEnvironmentId?: string | null | undefined;
    readonly approvalId?: string | undefined;
    readonly alreadyApprovedFirstStep: boolean;
    readonly priorOutputs?: readonly string[] | undefined;
  }): Promise<void> {
    const pipelineAbort = new AbortController();
    let currentThreadId: string | null = null;
    let currentStepTurnId: string | null = null;
    const leaseState = { lost: false };
    try {
      await this.#withLeaseRenewal(
        params.rt,
        "schedule",
        params.scheduleRunId,
        params.renewLeaseToken === undefined
          ? params.leaseToken
          : params.renewLeaseToken,
        (leaseSignal) =>
          this.#executePipelineSteps({
            ...params,
            signal: AbortSignal.any([
              this.#abortController.signal,
              pipelineAbort.signal,
              leaseSignal,
            ]),
            leaseState,
            onStepProjected: (threadId, stepTurnId) => {
              currentThreadId = threadId;
              currentStepTurnId = stepTurnId;
            },
          }),
        {
          abortController: pipelineAbort,
          onLeaseLost: async () => {
            leaseState.lost = true;
            if (currentThreadId && currentStepTurnId && this.#threadHost) {
              await this.#threadHost
                .finishProjectedTurn({
                  threadId: currentThreadId,
                  turnId: currentStepTurnId,
                  status: "failed",
                  errorCode: "LEASE_LOST",
                  errorMessage: "Paired lease expired before pipeline completion",
                })
                .catch(() => {});
            }
          },
        },
      );
    } catch (err) {
      const errorMsg = truncateText(
        err instanceof Error ? err.message : "Paired pipeline execution failed",
        MAX_REPORT_ERROR_CHARS,
      );
      if (currentThreadId && currentStepTurnId && this.#threadHost) {
        await this.#threadHost
          .finishProjectedTurn({
            threadId: currentThreadId,
            turnId: currentStepTurnId,
            status: "failed",
            ...(err instanceof PolicyError ? { errorCode: err.code } : {}),
            errorMessage: errorMsg,
          })
          .catch(() => {});
      }
      await params.rt.client
        .callAction(
          "automations.schedule.reportPaired",
          {
            runId: params.scheduleRunId,
            leaseToken: params.leaseToken,
            ...(params.approvalId ? { approvalId: params.approvalId } : {}),
            exitCode: 1,
            error: errorMsg,
          },
          `report-pipeline-err:${params.scheduleRunId}`,
        )
        .catch(() => {});
      this.#hooks.onRunUpdate?.({
        workspaceId: params.rt.config.id,
        kind: "scheduled_run",
        id: params.scheduleRunId,
        status: "failed",
        error: errorMsg,
      });
    }
  }

  async #executePipelineSteps(params: {
    readonly rt: WorkspaceRuntime;
    readonly scheduleId: string;
    readonly scheduleName?: string | undefined;
    readonly scheduleRunId: string;
    readonly leaseToken: string;
    readonly configVersion?: string | undefined;
    readonly threadMode?: string | null | undefined;
    readonly threadKey?: string | null | undefined;
    readonly wakeAgentId: string | null;
    readonly steps: readonly ScheduledScriptStep[];
    readonly totalSteps: number;
    readonly defaultWorkingDir?: string | null | undefined;
    readonly boundEnvironmentId?: string | null | undefined;
    readonly approvalId?: string | undefined;
    readonly alreadyApprovedFirstStep: boolean;
    readonly priorOutputs?: readonly string[] | undefined;
    readonly signal?: AbortSignal | undefined;
    readonly leaseState?: { readonly lost: boolean } | undefined;
    readonly onStepProjected?: ((threadId: string, stepTurnId: string) => void) | undefined;
  }): Promise<void> {
    const outputs: string[] = [...(params.priorOutputs ?? [])];
    let lastExitCode = 0;
    const pipelineAbortController = new AbortController();
    const runSignal = params.signal
      ? AbortSignal.any([
          this.#abortController.signal,
          pipelineAbortController.signal,
          params.signal,
        ])
      : AbortSignal.any([
          this.#abortController.signal,
          pipelineAbortController.signal,
        ]);

    const conn = this.#connectionRegistry?.getConnection(params.rt.config.id);
    const pipelineThreadId =
      conn && conn.status === "connected"
        ? resolveScheduledProjectionThreadId({
            workspaceId: conn.id,
            memberId: conn.memberId,
            runId: params.scheduleRunId,
            scheduleId: params.scheduleId,
            threadMode: params.threadMode,
            threadKey: params.threadKey,
          })
        : null;
    const modeNormalized = (params.threadMode ?? "fresh").trim().toLowerCase();
    const isPersistentPipeline =
      modeNormalized === "persistent" ||
      modeNormalized === "keyed" ||
      modeNormalized === "reuse";
    const effectivePipelineKey =
      params.threadKey?.trim() ||
      (isPersistentPipeline ? `schedule:${params.scheduleId}` : null);
    const pipelineCwdCandidate =
      typeof params.defaultWorkingDir === "string" &&
      params.defaultWorkingDir.trim()
        ? params.defaultWorkingDir.trim()
        : typeof params.steps[0]?.spec["workingDir"] === "string" &&
            params.steps[0].spec["workingDir"].trim()
          ? params.steps[0].spec["workingDir"].trim()
          : null;
    await this.#pinHydrationPromise;
    const wsGrantedFoldersForPipeline = this.#getGrantedFoldersForWorkspace(
      params.rt.config.id,
    );
    const expectedGrantPinsForPipeline = this.#getExpectedGrantPins(
      params.rt.config.id,
    );
    const unifiedPipelineState =
      await this.#resolveUnifiedScheduleEnvironmentState(
        params.rt.config.id,
        params.scheduleId,
        params.configVersion,
      );
    const scheduleEnvGrant = unifiedPipelineState.unifiedEnvironmentId
      ? (unifiedPipelineState.grants.find(
          (g) => g.environmentId === unifiedPipelineState.unifiedEnvironmentId,
        ) ?? null)
      : null;
    if (
      params.boundEnvironmentId &&
      (!scheduleEnvGrant ||
        scheduleEnvGrant.environmentId !== params.boundEnvironmentId)
    ) {
      throw new PolicyError(
        "DEVICE_EXECUTION_GRANT_REQUIRED",
        `Active device execution grant for bound environment '${params.boundEnvironmentId}' is missing or revoked`,
      );
    }
    if (
      params.boundEnvironmentId !== undefined &&
      unifiedPipelineState.grants.length > 0 &&
      unifiedPipelineState.unifiedEnvironmentId !== params.boundEnvironmentId
    ) {
      throw new PolicyError(
        "ENVIRONMENT_SCOPE_VIOLATION",
        "Automation grants span multiple environments; re-authorize in a single environment.",
      );
    }
    const pipelineBoundEnvironmentId: string | null =
      params.boundEnvironmentId !== undefined
        ? (params.boundEnvironmentId ?? null)
        : unifiedPipelineState.unifiedEnvironmentId;
    let pipelineBoundEnv: ResolvedBoundExecutionEnvironment | null = null;
    if (scheduleEnvGrant?.environmentId) {
      pipelineBoundEnv = await this.#resolveBoundExecutionEnvironment({
        workspaceId: params.rt.config.id,
        environmentId: scheduleEnvGrant.environmentId,
        requestedWorkingDir: pipelineCwdCandidate,
        isRawScript: params.steps.some((s) => s.kind === "script"),
      });
    }
    let validatedPipelineCwd: string | null = pipelineBoundEnv
      ? pipelineBoundEnv.workingDir || null
      : null;
    if (!pipelineBoundEnv && pipelineCwdCandidate) {
      try {
        validatedPipelineCwd = assertGrantedWorkingDir(
          pipelineCwdCandidate,
          wsGrantedFoldersForPipeline,
          { expectedGrantPins: expectedGrantPinsForPipeline },
        );
      } catch {
        validatedPipelineCwd = null;
      }
    }
    if (pipelineThreadId && this.#threadHost) {
      await this.#threadHost
        .ensureAutomationThread({
          threadId: pipelineThreadId,
          title:
            params.scheduleName?.trim() ||
            `Pipeline ${effectivePipelineKey || params.scheduleRunId}`,
          workspaceConnectionId: params.rt.config.id,
          executionPolicy:
            pipelineBoundEnv?.executionPolicy ??
            (validatedPipelineCwd
              ? UNATTENDED_GRANTED_FOLDER_POLICY
              : UNATTENDED_WORKSPACE_POLICY),
          environmentKind:
            pipelineBoundEnv?.environmentKind ??
            (validatedPipelineCwd ? "granted-folder" : "workspace-only"),
          environmentConfig: {
            ...(validatedPipelineCwd ? { cwd: validatedPipelineCwd } : {}),
            ...(pipelineBoundEnv
              ? {
                  environmentId: pipelineBoundEnv.environmentId,
                  environmentName: pipelineBoundEnv.environment.name,
                  ...(pipelineBoundEnv.zeroPrimary
                    ? { zeroPrimary: true }
                    : {}),
                  ...(pipelineBoundEnv.primaryRepositoryId
                    ? { repositoryId: pipelineBoundEnv.primaryRepositoryId }
                    : {}),
                  ...(pipelineBoundEnv.referenceRepositoryIds.length > 0
                    ? {
                        referenceRepositoryIds:
                          pipelineBoundEnv.referenceRepositoryIds,
                      }
                    : {}),
                }
              : {}),
            preset: "script",
            providerId: "script",
          },
          originKind: "automation",
          originRef:
            params.scheduleName?.trim() ||
            effectivePipelineKey ||
            params.scheduleRunId,
          scheduleId: params.scheduleId,
          scheduleRunId: params.scheduleRunId,
          threadKey: effectivePipelineKey,
        })
        .catch(() => {});
    }

    for (let i = 0; i < params.steps.length; i++) {
      const step = params.steps[i]!;
      const stepIndex = step.stepIndex ?? i;
      const stepTurnId = `turn-${params.scheduleRunId}-s${stepIndex}`;

      if (runSignal.aborted) {
        const abortMsg = params.leaseState?.lost
          ? "Paired lease expired before step execution"
          : "Pipeline execution aborted";
        if (pipelineThreadId && this.#threadHost) {
          await this.#threadHost
            .finishProjectedTurn({
              threadId: pipelineThreadId,
              turnId: stepTurnId,
              status: "failed",
              ...(params.leaseState?.lost ? { errorCode: "LEASE_LOST" } : {}),
              errorMessage: abortMsg,
            })
            .catch(() => {});
        }
        await params.rt.client
          .callAction(
            "automations.schedule.reportPaired",
            {
              runId: params.scheduleRunId,
              leaseToken: params.leaseToken,
              ...(params.approvalId ? { approvalId: params.approvalId } : {}),
              exitCode: 1,
              error: abortMsg,
            },
            `report-step-abort:${params.scheduleRunId}:${stepIndex}`,
          )
          .catch(() => {});
        this.#hooks.onRunUpdate?.({
          workspaceId: params.rt.config.id,
          kind: "scheduled_run",
          id: params.scheduleRunId,
          status: "failed",
          error: abortMsg,
        });
        return;
      }

      const stepAbort = new AbortController();
      let stepTurnSignal: AbortSignal | undefined;
      let stepProjected = false;

      if (pipelineThreadId && this.#threadHost) {
        if (i === 0 && params.alreadyApprovedFirstStep) {
          let resumeErr: unknown = null;
          const resumed = await this.#threadHost
            .resumeProjectedTurn({
              threadId: pipelineThreadId,
              turnId: stepTurnId,
              onInterrupt: () => {
                stepAbort.abort();
                pipelineAbortController.abort();
              },
            })
            .catch((err) => {
              resumeErr = err;
              return null;
            });
          if (resumed?.resumed) {
            stepTurnSignal = resumed.abortController.signal;
            stepProjected = true;
            params.onStepProjected?.(pipelineThreadId, stepTurnId);
          } else {
            let snapErr: unknown = null;
            const snap = await this.#threadHost
              .getThreadSnapshot(pipelineThreadId)
              .catch((err) => {
                snapErr = err;
                return null;
              });
            if (resumeErr !== null || snapErr !== null || !snap) {
              const failMsg =
                "Unable to verify resumed pipeline turn state; failing closed";
              await params.rt.client
                .callAction(
                  "automations.schedule.reportPaired",
                  {
                    runId: params.scheduleRunId,
                    leaseToken: params.leaseToken,
                    ...(params.approvalId ? { approvalId: params.approvalId } : {}),
                    exitCode: 1,
                    error: failMsg,
                  },
                  `report-step-resume-err:${params.scheduleRunId}:${stepIndex}`,
                )
                .catch(() => {});
              this.#hooks.onRunUpdate?.({
                workspaceId: params.rt.config.id,
                kind: "scheduled_run",
                id: params.scheduleRunId,
                status: "failed",
                error: failMsg,
              });
              return;
            }
            const existingTurn = snap.turns.find((t) => t.id === stepTurnId);
            if (existingTurn) {
              const cancelMsg =
                existingTurn.status === "interrupted"
                  ? "Pipeline step was interrupted before approval resume"
                  : `Pipeline step cannot resume from status "${existingTurn.status}"`;
              await params.rt.client
                .callAction(
                  "automations.schedule.reportPaired",
                  {
                    runId: params.scheduleRunId,
                    leaseToken: params.leaseToken,
                    ...(params.approvalId ? { approvalId: params.approvalId } : {}),
                    exitCode: 1,
                    error: cancelMsg,
                  },
                  `report-step-interrupted:${params.scheduleRunId}:${stepIndex}`,
                )
                .catch(() => {});
              this.#hooks.onRunUpdate?.({
                workspaceId: params.rt.config.id,
                kind: "scheduled_run",
                id: params.scheduleRunId,
                status: "failed",
                error: cancelMsg,
              });
              return;
            }
            const started = await this.#threadHost
              .beginProjectedTurn({
                threadId: pipelineThreadId,
                turnId: stepTurnId,
                prompt: `Step ${stepIndex + 1}/${params.totalSteps}: ${step.title}`,
                principalKind: "automation",
                triggerKind: "scheduled",
                onInterrupt: () => {
                  stepAbort.abort();
                  pipelineAbortController.abort();
                },
              })
              .catch(() => null);
            if (started) {
              stepTurnSignal = started.abortController.signal;
              stepProjected = true;
              params.onStepProjected?.(pipelineThreadId, stepTurnId);
            }
          }
        } else {
          const started = await this.#threadHost
            .beginProjectedTurn({
              threadId: pipelineThreadId,
              turnId: stepTurnId,
              prompt: `Step ${stepIndex + 1}/${params.totalSteps}: ${step.title}`,
              principalKind: "automation",
              triggerKind: "scheduled",
              onInterrupt: () => {
                stepAbort.abort();
                pipelineAbortController.abort();
              },
            })
            .catch(() => null);
          if (started) {
            stepTurnSignal = started.abortController.signal;
            stepProjected = true;
            params.onStepProjected?.(pipelineThreadId, stepTurnId);
          }
        }
      }

      const needsApproval =
        !(i === 0 && params.alreadyApprovedFirstStep) &&
        (step.requiresApproval === true ||
          step.spec["requiresApproval"] === true);

      if (needsApproval) {
        const rawWd =
          typeof step.spec["workingDir"] === "string"
            ? step.spec["workingDir"]
            : params.defaultWorkingDir;
        let validatedWd: string | null = null;
        if (rawWd && rawWd.trim().length > 0) {
          validatedWd = assertGrantedWorkingDir(
            rawWd,
            this.#getGrantedFoldersForWorkspace(params.rt.config.id),
            { expectedGrantPins: expectedGrantPinsForPipeline },
          );
        }

        const checkpoint: RunnerStepCheckpoint = {
          pipelineId: `schedule:${params.scheduleId}:${params.scheduleRunId}`,
          scheduleId: params.scheduleId,
          scheduleRunId: params.scheduleRunId,
          stepIndex,
          totalSteps: params.totalSteps,
          stepTitle: step.title,
          commandPreview: buildCommandPreview(step),
          workingDir: validatedWd,
          remainingSteps: params.steps.slice(i).map((s, offset) => ({
            stepIndex: s.stepIndex ?? stepIndex + offset,
            title: s.title,
            kind: s.kind,
            spec: {
              ...s.spec,
              ...(s.requiresApproval === true ||
              s.spec["requiresApproval"] === true
                ? { requiresApproval: true }
                : {}),
            },
          })),
          resumeContext: {
            outputs,
            boundEnvironmentId: pipelineBoundEnvironmentId,
            ...(params.configVersion
              ? { configVersion: params.configVersion }
              : {}),
            ...(params.scheduleName ? { scheduleName: params.scheduleName } : {}),
            ...(params.threadMode ? { threadMode: params.threadMode } : {}),
            ...(params.threadKey ? { threadKey: params.threadKey } : {}),
          },
        };

        if (runSignal.aborted || stepAbort.signal.aborted) {
          const abortMsg = params.leaseState?.lost
            ? "Paired lease expired before checkpoint request"
            : "Pipeline aborted before checkpoint request";
          if (pipelineThreadId && this.#threadHost && stepProjected) {
            await this.#threadHost
              .finishProjectedTurn({
                threadId: pipelineThreadId,
                turnId: stepTurnId,
                status: "failed",
                ...(params.leaseState?.lost ? { errorCode: "LEASE_LOST" } : {}),
                errorMessage: abortMsg,
              })
              .catch(() => {});
          }
          await params.rt.client
            .callAction(
              "automations.schedule.reportPaired",
              {
                runId: params.scheduleRunId,
                leaseToken: params.leaseToken,
                ...(params.approvalId ? { approvalId: params.approvalId } : {}),
                exitCode: 1,
                error: abortMsg,
              },
              `report-cp-abort:${params.scheduleRunId}:${stepIndex}`,
            )
            .catch(() => {});
          this.#hooks.onRunUpdate?.({
            workspaceId: params.rt.config.id,
            kind: "scheduled_run",
            id: params.scheduleRunId,
            status: "failed",
            error: abortMsg,
          });
          return;
        }

        const pending =
          await params.rt.client.callAction<RequestApprovalCheckpointResult>(
            "workspace.approval.requestCheckpoint",
            {
              checkpoint,
              reason: `Approval required for step "${step.title}"`,
            },
            `checkpoint:${params.scheduleRunId}:${stepIndex}`,
          );

        const cpEntry: PausedCheckpointEntry = {
          workspaceId: params.rt.config.id,
          approvalId: pending.approvalId,
          expectedVersion: pending.version,
          scheduleId: params.scheduleId,
          scheduleRunId: params.scheduleRunId,
          leaseToken: params.leaseToken,
          wakeAgentId: params.wakeAgentId ?? null,
          ...(pipelineThreadId ? { threadId: pipelineThreadId } : {}),
          checkpoint,
          priorOutputs: outputs,
        };
        await this.#persistPausedCheckpoint(cpEntry);

        if (pipelineThreadId && this.#threadHost && stepProjected) {
          await this.#threadHost
            .attachWorkspaceApprovalLink({
              threadId: pipelineThreadId,
              sourceTurnId: stepTurnId,
              workspaceConnectionId: params.rt.config.id,
              workspaceName: params.rt.config.name,
              approvalId: pending.approvalId,
              canonicalAction: "runner.step.checkpoint",
              viaTool: "pipeline.checkpoint",
              riskTier: "external_effect",
              inputSummary: {
                stepTitle: step.title,
                commandPreview: checkpoint.commandPreview,
                ...(validatedWd ? { workingDir: validatedWd } : {}),
              },
              expectedVersion: pending.version,
            })
            .catch(() => {});
          await this.#threadHost
            .finishProjectedTurn({
              threadId: pipelineThreadId,
              turnId: stepTurnId,
              status: "waiting_interaction",
            })
            .catch(() => {});
        }

        await params.rt.client.callAction(
          "automations.schedule.reportPaired",
          {
            runId: params.scheduleRunId,
            leaseToken: params.leaseToken,
            approvalId: pending.approvalId,
            pausedForApproval: true,
          },
          `pause:${params.scheduleRunId}:${pending.approvalId}`,
        );
        this.#pausedCheckpoints.set(pending.approvalId, cpEntry);
        this.#hooks.onApprovalNotification?.({
          workspaceId: params.rt.config.id,
          workspaceName: params.rt.config.name,
          approvalId: pending.approvalId,
          action: "runner.step.checkpoint",
          riskTier: "external_effect",
          stepTitle: step.title,
          ...(pipelineThreadId ? { threadId: pipelineThreadId } : {}),
        });
        this.#hooks.onRunUpdate?.({
          workspaceId: params.rt.config.id,
          kind: "scheduled_run",
          id: params.scheduleRunId,
          status: "paused_approval",
        });
        return;
      }

      const stepComposedSignal = AbortSignal.any([
        runSignal,
        stepAbort.signal,
        ...(stepTurnSignal ? [stepTurnSignal] : []),
      ]);

      try {
        if (step.kind === "script") {
          const wsGrantedFolders = this.#getGrantedFoldersForWorkspace(
            params.rt.config.id,
          );
          const rawStepWorkingDir =
            (typeof step.spec["workingDir"] === "string"
              ? step.spec["workingDir"]
              : params.defaultWorkingDir
            )?.trim() || "";
          let stepBoundEnv = pipelineBoundEnv;
          if (!rawStepWorkingDir && stepBoundEnv) {
            stepBoundEnv = await this.#resolveBoundExecutionEnvironment({
              workspaceId: params.rt.config.id,
              environmentId: stepBoundEnv.environmentId,
              requestedWorkingDir: null,
              isRawScript: true,
            });
          }
          const workingDir = resolveRequestedWorkingDir(
            rawStepWorkingDir || stepBoundEnv?.workingDir,
            wsGrantedFolders,
            expectedGrantPinsForPipeline,
          );
          const rawScriptPath =
            typeof step.spec["scriptPath"] === "string"
              ? step.spec["scriptPath"]
              : undefined;
          const spec = assertAllowedScriptSpec(
            {
              command:
                typeof step.spec["command"] === "string"
                  ? step.spec["command"]
                  : undefined,
              scriptPath: rawScriptPath,
              args: Array.isArray(step.spec["args"])
                ? (step.spec["args"] as string[])
                : undefined,
              workingDir,
              shell:
                typeof step.spec["shell"] === "boolean"
                  ? step.spec["shell"]
                  : false,
              timeoutMs:
                typeof step.spec["timeoutMs"] === "number"
                  ? step.spec["timeoutMs"]
                  : undefined,
            },
            wsGrantedFolders,
          );
          if (rawScriptPath) {
            const resolvedScriptTarget =
              spec.command === process.execPath ? spec.args[0]! : spec.command;
            assertGrantedWorkingDir(
              path.dirname(resolvedScriptTarget),
              wsGrantedFolders,
              { expectedGrantPins: expectedGrantPinsForPipeline },
            );
          }
          if (!params.configVersion) {
            throw new PolicyError(
              "MISSING_CONFIG_VERSION",
              `Missing configVersion for device execution grant on schedule "${params.scheduleId}"`,
            );
          }
          const stepGrant = await this.#assertDeviceGrant({
            workspaceId: params.rt.config.id,
            scheduleId: params.scheduleId,
            workingDir,
            commandIdentity: spec.command,
            configVersion: params.configVersion,
            spec,
          });
          const stepUnifiedState =
            await this.#resolveUnifiedScheduleEnvironmentState(
              params.rt.config.id,
              params.scheduleId,
              params.configVersion,
            );
          if (
            (stepUnifiedState.grants.length > 0 ||
              pipelineBoundEnvironmentId !== null) &&
            (stepGrant?.environmentId ?? null) !== pipelineBoundEnvironmentId
          ) {
            throw new PolicyError(
              "ENVIRONMENT_SCOPE_VIOLATION",
              "Automation grants span multiple environments; re-authorize in a single environment.",
            );
          }
          if (stepGrant?.environmentId) {
            stepBoundEnv = await this.#resolveBoundExecutionEnvironment({
              workspaceId: params.rt.config.id,
              environmentId: stepGrant.environmentId,
              requestedWorkingDir: workingDir,
              isRawScript: true,
            });
          }
          if (rawScriptPath && stepBoundEnv?.primaryRootRealPaths?.length) {
            const resolvedScriptTarget =
              spec.command === process.execPath ? spec.args[0]! : spec.command;
            let realScriptTarget: string;
            try {
              realScriptTarget = fs.realpathSync(resolvedScriptTarget);
            } catch (err) {
              throw new PolicyError(
                "ENVIRONMENT_SCOPE_VIOLATION",
                `Failed to resolve scriptPath "${resolvedScriptTarget}": ${
                  err instanceof Error ? err.message : String(err)
                }`,
              );
            }
            const contained = stepBoundEnv.primaryRootRealPaths.some((root) =>
              isPathContainedWithin(realScriptTarget, root),
            );
            if (!contained) {
              throw new PolicyError(
                "ENVIRONMENT_SCOPE_VIOLATION",
                `scriptPath "${resolvedScriptTarget}" resolves outside bound environment '${stepBoundEnv.environment.name}' primary checkout`,
              );
            }
          }
          const res = await spawnScrubbedProcess({
            command: spec.command,
            args: spec.args,
            cwd: spec.workingDir,
            env: buildScrubbedEnv({ tempDir: tmpdir() }),
            timeoutMs: spec.timeoutMs,
            signal: stepComposedSignal,
            processLedger: this.#processLedger,
            processKind: "script",
            threadId: pipelineThreadId,
          });
          lastExitCode = res.timedOut ? 1 : (res.code ?? 1);
          if (pipelineThreadId && this.#threadHost && stepProjected) {
            await this.#threadHost
              .appendProjectedOutput({
                threadId: pipelineThreadId,
                turnId: stepTurnId,
                toolSummary: {
                  text: `Script step "${step.title}" (${spec.command}) exited ${lastExitCode}`,
                  metadata: {
                    kind: "script",
                    stepIndex,
                    command: spec.command,
                    workingDir,
                    exitCode: lastExitCode,
                  },
                },
              })
              .catch(() => {});
          }
          if (lastExitCode !== 0) {
            const errMsg = truncateText(
              res.aborted
                ? `Step "${step.title}" aborted`
                : res.timedOut
                  ? `Step "${step.title}" timed out`
                  : res.stderr.trim() || `Step "${step.title}" exited ${lastExitCode}`,
              MAX_REPORT_ERROR_CHARS,
            );
            if (pipelineThreadId && this.#threadHost && stepProjected) {
              await this.#threadHost
                .finishProjectedTurn({
                  threadId: pipelineThreadId,
                  turnId: stepTurnId,
                  status: "failed",
                  errorMessage: errMsg,
                })
                .catch(() => {});
            }
            await params.rt.client.callAction(
              "automations.schedule.reportPaired",
              {
                runId: params.scheduleRunId,
                leaseToken: params.leaseToken,
                ...(params.approvalId ? { approvalId: params.approvalId } : {}),
                exitCode: lastExitCode,
                error: errMsg,
              },
              `report-step-fail:${params.scheduleRunId}:${stepIndex}`,
            );
            this.#hooks.onRunUpdate?.({
              workspaceId: params.rt.config.id,
              kind: "scheduled_run",
              id: params.scheduleRunId,
              status: "failed",
              error: errMsg,
            });
            return;
          }
          if (runSignal.aborted || stepAbort.signal.aborted) {
            const abortMsg = params.leaseState?.lost
              ? "Paired lease expired during script step"
              : "Pipeline aborted during script step";
            if (pipelineThreadId && this.#threadHost && stepProjected) {
              await this.#threadHost
                .finishProjectedTurn({
                  threadId: pipelineThreadId,
                  turnId: stepTurnId,
                  status: "failed",
                  ...(params.leaseState?.lost ? { errorCode: "LEASE_LOST" } : {}),
                  errorMessage: abortMsg,
                })
                .catch(() => {});
            }
            await params.rt.client
              .callAction(
                "automations.schedule.reportPaired",
                {
                  runId: params.scheduleRunId,
                  leaseToken: params.leaseToken,
                  ...(params.approvalId ? { approvalId: params.approvalId } : {}),
                  exitCode: 1,
                  error: abortMsg,
                },
                `report-script-abort:${params.scheduleRunId}:${stepIndex}`,
              )
              .catch(() => {});
            this.#hooks.onRunUpdate?.({
              workspaceId: params.rt.config.id,
              kind: "scheduled_run",
              id: params.scheduleRunId,
              status: "failed",
              error: abortMsg,
            });
            return;
          }
          const stepOut = res.stdout.trim();
          if (stepOut) outputs.push(stepOut);
          if (pipelineThreadId && this.#threadHost && stepProjected) {
            await this.#threadHost
              .finishProjectedTurn({
                threadId: pipelineThreadId,
                turnId: stepTurnId,
                status: "completed",
                finalText: truncateText(
                  stepOut || `Step "${step.title}" succeeded`,
                  MAX_SCHEDULE_STDOUT_CHARS,
                ),
              })
              .catch(() => {});
          }
        } else if (step.kind === "cli") {
          const rawCliWorkingDir =
            typeof step.spec["workingDir"] === "string"
              ? step.spec["workingDir"]
              : (params.defaultWorkingDir ?? "");
          const preset =
            typeof step.spec["preset"] === "string"
              ? step.spec["preset"]
              : "claude";
          const timeoutMs =
            typeof step.spec["timeoutMs"] === "number"
              ? step.spec["timeoutMs"]
              : 120_000;
          const { boundEnv: stepBoundEnv, workingDir } =
            await this.#assertCliDeviceGrant({
              workspaceId: params.rt.config.id,
              scheduleId: params.scheduleId,
              preset,
              workingDir: rawCliWorkingDir,
              timeoutMs,
              configVersion: params.configVersion,
            });
          const stepCliUnifiedState =
            await this.#resolveUnifiedScheduleEnvironmentState(
              params.rt.config.id,
              params.scheduleId,
              params.configVersion,
            );
          if (
            (stepCliUnifiedState.grants.length > 0 ||
              pipelineBoundEnvironmentId !== null) &&
            (stepBoundEnv?.environmentId ?? null) !== pipelineBoundEnvironmentId
          ) {
            throw new PolicyError(
              "ENVIRONMENT_SCOPE_VIOLATION",
              "Automation grants span multiple environments; re-authorize in a single environment.",
            );
          }
          const stepPrompt =
            typeof step.spec["prompt"] === "string"
              ? step.spec["prompt"]
              : step.title;
          const stepEnvConfig: Record<string, unknown> | undefined = stepBoundEnv
            ? {
                ...(stepBoundEnv.scratchCwdRequired
                  ? {}
                  : { cwd: workingDir }),
                environmentId: stepBoundEnv.environmentId,
                environmentName: stepBoundEnv.environment.name,
                ...(stepBoundEnv.zeroPrimary ? { zeroPrimary: true } : {}),
                ...(stepBoundEnv.primaryRepositoryId
                  ? { repositoryId: stepBoundEnv.primaryRepositoryId }
                  : {}),
                ...(stepBoundEnv.referenceRepositoryIds.length > 0
                  ? {
                      referenceRepositoryIds:
                        stepBoundEnv.referenceRepositoryIds,
                    }
                  : {}),
              }
            : undefined;
          // Scheduled CLI steps without an oe_run_ token MUST NOT receive an oe_user_ gateway session.
          // When bound to an environment with referenceRepos, issue a referenceOnly gateway session (oe_ref_* only).
          let fallbackCliThreadId: string | null = pipelineThreadId;
          if (!stepProjected) {
            const legacyProjected = await this.#projectScheduledThreadTurn({
              workspaceConnectionId: params.rt.config.id,
              scheduleId: params.scheduleId,
              scheduleName: params.scheduleName,
              runId: params.scheduleRunId,
              threadMode: params.threadMode,
              threadKey: params.threadKey,
              workingDir: stepBoundEnv?.scratchCwdRequired ? null : workingDir,
              preset,
              turnId: stepTurnId,
              prompt: stepPrompt,
              ...(stepBoundEnv
                ? {
                    executionPolicy: stepBoundEnv.executionPolicy,
                    environmentKind: stepBoundEnv.environmentKind,
                    environmentConfig: stepEnvConfig,
                  }
                : {}),
            }).catch(() => null);
            fallbackCliThreadId = legacyProjected?.threadId ?? null;
          }
          let stepGwSession: {
            readonly sessionId: string;
            readonly url: string;
            readonly token: string;
          } | null = null;
          let stepScratchCwd: string | null = null;
          let outcome: {
            readonly exitCode: number;
            readonly stdout: string;
            readonly error?: string | undefined;
          };
          try {
            if (
              stepBoundEnv &&
              stepBoundEnv.referenceRoots.length > 0 &&
              this.#gateway &&
              this.#connectionRegistry
            ) {
              const refThreadId =
                fallbackCliThreadId ??
                `paired-schedule-ref:${params.scheduleRunId}-s${stepIndex}`;
              stepGwSession = await this.#issueUnattendedGatewaySession({
                workspaceConnectionId: params.rt.config.id,
                threadId: refThreadId,
                turnId: stepTurnId,
                triggerKind: "scheduled",
                prompt: stepPrompt,
                workingDir: stepBoundEnv.scratchCwdRequired
                  ? null
                  : workingDir,
                executionPolicy: stepBoundEnv.executionPolicy,
                environmentKind: stepBoundEnv.environmentKind,
                environmentConfig: stepEnvConfig,
                referenceRoots: stepBoundEnv.referenceRoots,
                referenceOnly: true,
                skipThreadTurnCreation: Boolean(fallbackCliThreadId),
              });
            }
            let effectiveCliCwd = workingDir;
            let skipCliGrantCheck = false;
            if (stepBoundEnv?.scratchCwdRequired) {
              stepScratchCwd = await mkdtemp(
                path.join(this.#tempRoot ?? tmpdir(), "oe-desktop-scratch-"),
              );
              await chmod(stepScratchCwd, 0o700);
              effectiveCliCwd = stepScratchCwd;
              skipCliGrantCheck = true;
            }
            outcome = await this.#runCliExecution({
              workspaceId: params.rt.config.id,
              preset,
              prompt: stepPrompt,
              workingDir: effectiveCliCwd,
              skipCwdGrantCheck: skipCliGrantCheck,
              capabilityProfile:
                stepBoundEnv?.capabilityProfile ?? "code-execution",
              localApprovalMode:
                stepBoundEnv?.localApprovalMode ?? "accept-edits",
              hasBoundEnvironment: Boolean(stepBoundEnv),
              mcpUrl: stepGwSession?.url,
              runToken: stepGwSession?.token,
              model:
                typeof step.spec["model"] === "string"
                  ? step.spec["model"]
                  : undefined,
              timeoutMs,
              signal: stepComposedSignal,
              threadId: fallbackCliThreadId,
            });
          } finally {
            if (stepGwSession) {
              this.#gateway?.revokeSession(stepGwSession.sessionId);
            }
            if (stepScratchCwd) {
              await rm(stepScratchCwd, { recursive: true, force: true }).catch(
                () => {},
              );
            }
          }
          if (fallbackCliThreadId && this.#threadHost && stepProjected) {
            await this.#threadHost
              .appendProjectedOutput({
                threadId: fallbackCliThreadId,
                turnId: stepTurnId,
                toolSummary: {
                  text: `CLI step "${step.title}" (${preset}) exited ${outcome.exitCode}`,
                  metadata: {
                    kind: "cli",
                    stepIndex,
                    preset,
                    workingDir,
                    exitCode: outcome.exitCode,
                  },
                },
              })
              .catch(() => {});
            await this.#threadHost
              .finishProjectedTurn({
                threadId: fallbackCliThreadId,
                turnId: stepTurnId,
                status: outcome.exitCode === 0 ? "completed" : "failed",
                ...(outcome.exitCode === 0
                  ? {
                      finalText: truncateText(
                        outcome.stdout || `CLI step "${step.title}" completed`,
                        MAX_SCHEDULE_STDOUT_CHARS,
                      ),
                    }
                  : {
                      errorMessage:
                        outcome.error ?? `CLI step "${step.title}" failed`,
                    }),
              })
              .catch(() => {});
          } else if (fallbackCliThreadId && this.#store) {
            await this.#store
              .updateTurnStatus({
                turnId: stepTurnId,
                threadId: fallbackCliThreadId,
                status: outcome.exitCode === 0 ? "completed" : "failed",
                ...(outcome.exitCode !== 0 && outcome.error
                  ? { errorMessage: outcome.error }
                  : {}),
              })
              .catch(() => {});
          }
          if (outcome.exitCode !== 0) {
            await params.rt.client.callAction(
              "automations.schedule.reportPaired",
              {
                runId: params.scheduleRunId,
                leaseToken: params.leaseToken,
                ...(params.approvalId ? { approvalId: params.approvalId } : {}),
                exitCode: outcome.exitCode,
                error: truncateText(
                  outcome.error ?? `CLI step "${step.title}" failed`,
                  MAX_REPORT_ERROR_CHARS,
                ),
              },
              `report-cli-fail:${params.scheduleRunId}:${stepIndex}`,
            );
            return;
          }
          if (runSignal.aborted || stepAbort.signal.aborted) {
            const abortMsg = params.leaseState?.lost
              ? "Paired lease expired during CLI step"
              : "Pipeline aborted during CLI step";
            await params.rt.client
              .callAction(
                "automations.schedule.reportPaired",
                {
                  runId: params.scheduleRunId,
                  leaseToken: params.leaseToken,
                  ...(params.approvalId ? { approvalId: params.approvalId } : {}),
                  exitCode: 1,
                  error: abortMsg,
                },
                `report-cli-abort:${params.scheduleRunId}:${stepIndex}`,
              )
              .catch(() => {});
            this.#hooks.onRunUpdate?.({
              workspaceId: params.rt.config.id,
              kind: "scheduled_run",
              id: params.scheduleRunId,
              status: "failed",
              error: abortMsg,
            });
            return;
          }
          if (outcome.stdout.trim()) outputs.push(outcome.stdout.trim());
        } else if (step.kind === "action") {
          const actionName =
            typeof step.spec["action"] === "string"
              ? step.spec["action"].trim()
              : "";
          if (!actionName) {
            throw new PolicyError("INVALID_ACTION_STEP", "Action step missing action name");
          }
          if (isForbiddenPipelineAction(actionName)) {
            throw new PolicyError(
              "FORBIDDEN_PIPELINE_ACTION",
              `Pipeline action "${actionName}" is not permitted in automated script steps`,
            );
          }
          const currentActionUnifiedState =
            await this.#resolveUnifiedScheduleEnvironmentState(
              params.rt.config.id,
              params.scheduleId,
              params.configVersion,
            );
          const currentEnvGrant = currentActionUnifiedState.unifiedEnvironmentId
            ? (currentActionUnifiedState.grants.find(
                (g) =>
                  g.environmentId ===
                  currentActionUnifiedState.unifiedEnvironmentId,
              ) ?? null)
            : null;
          if (
            (params.boundEnvironmentId || pipelineBoundEnv) &&
            (!currentEnvGrant ||
              (params.boundEnvironmentId &&
                currentEnvGrant.environmentId !== params.boundEnvironmentId))
          ) {
            throw new PolicyError(
              "DEVICE_EXECUTION_GRANT_REQUIRED",
              `Active device execution grant for bound environment '${
                params.boundEnvironmentId ?? pipelineBoundEnv?.environmentId ?? ""
              }' is missing or revoked before action step`,
            );
          }
          if (
            (currentActionUnifiedState.grants.length > 0 ||
              pipelineBoundEnvironmentId !== null) &&
            (currentEnvGrant?.environmentId ?? null) !==
              pipelineBoundEnvironmentId
          ) {
            throw new PolicyError(
              "ENVIRONMENT_SCOPE_VIOLATION",
              "Automation grants span multiple environments; re-authorize in a single environment.",
            );
          }
          let actionBoundEnv: ResolvedBoundExecutionEnvironment | null = null;
          if (currentEnvGrant?.environmentId) {
            actionBoundEnv = await this.#resolveBoundExecutionEnvironment({
              workspaceId: params.rt.config.id,
              environmentId: currentEnvGrant.environmentId,
              requestedWorkingDir: null,
              isRawScript: false,
            });
            const actionRiskTier =
              await this.#resolveAuthoritativeActionRiskTier(
                params.rt.client,
                actionName,
                actionBoundEnv.environment.name,
                stepComposedSignal,
              );
            assertPipelineActionAllowedByAuthority({
              actionName,
              tier: actionRiskTier,
              authority: actionBoundEnv.executionPolicy.workspaceAuthority,
              environmentName: actionBoundEnv.environment.name,
            });
          }
          const res = await params.rt.client.callAction(
            actionName,
            step.spec["input"] ?? {},
            `step-action:${params.scheduleRunId}:${stepIndex}`,
            stepComposedSignal,
            params.scheduleRunId && params.leaseToken
              ? {
                  pairedScheduleLease: {
                    scheduleRunId: params.scheduleRunId,
                    leaseToken: params.leaseToken,
                  },
                }
              : undefined,
          );
          if (runSignal.aborted || stepAbort.signal.aborted) {
            const abortMsg = params.leaseState?.lost
              ? "Paired lease expired during action step"
              : "Pipeline aborted during action step";
            if (pipelineThreadId && this.#threadHost && stepProjected) {
              await this.#threadHost
                .finishProjectedTurn({
                  threadId: pipelineThreadId,
                  turnId: stepTurnId,
                  status: "failed",
                  ...(params.leaseState?.lost ? { errorCode: "LEASE_LOST" } : {}),
                  errorMessage: abortMsg,
                })
                .catch(() => {});
            }
            await params.rt.client
              .callAction(
                "automations.schedule.reportPaired",
                {
                  runId: params.scheduleRunId,
                  leaseToken: params.leaseToken,
                  ...(params.approvalId ? { approvalId: params.approvalId } : {}),
                  exitCode: 1,
                  error: abortMsg,
                },
                `report-action-abort:${params.scheduleRunId}:${stepIndex}`,
              )
              .catch(() => {});
            this.#hooks.onRunUpdate?.({
              workspaceId: params.rt.config.id,
              kind: "scheduled_run",
              id: params.scheduleRunId,
              status: "failed",
              error: abortMsg,
            });
            return;
          }
          const pendingOutcome = parsePendingApprovalOutcome(res);
          if (pendingOutcome) {
            const rawApprovalDetails = await params.rt.client
              .callAction<WorkspaceApproval>("workspace.approval.get", {
                id: pendingOutcome.approvalId,
              })
              .catch(() => null);
            const approvalDetails = normalizeWorkspaceApproval(rawApprovalDetails);
            const expectedVersion =
              approvalDetails &&
              typeof approvalDetails.version === "number" &&
              Number.isInteger(approvalDetails.version) &&
              approvalDetails.version >= 1
                ? approvalDetails.version
                : 1;
            const remainingSteps = params.steps.slice(i + 1).map((s, offset) => ({
              stepIndex: s.stepIndex ?? stepIndex + 1 + offset,
              title: s.title,
              kind: s.kind,
              spec: {
                ...s.spec,
                ...(s.requiresApproval === true ||
                s.spec["requiresApproval"] === true
                  ? { requiresApproval: true }
                  : {}),
              },
            }));
            const baseResumeContext: Record<string, unknown> = {
              outputs: [...outputs],
              suspensionKind: "action_approval",
              suspendedStepIndex: stepIndex,
              suspendedStepTitle: step.title,
              suspendedAction: actionName,
              boundEnvironmentId:
                (actionBoundEnv ?? pipelineBoundEnv)?.environmentId ??
                pipelineBoundEnvironmentId,
              ...(pendingOutcome.autoRunsAt
                ? { autoRunsAt: pendingOutcome.autoRunsAt }
                : {}),
              ...(params.configVersion
                ? { configVersion: params.configVersion }
                : {}),
              ...(params.scheduleName ? { scheduleName: params.scheduleName } : {}),
              ...(params.threadMode ? { threadMode: params.threadMode } : {}),
              ...(params.threadKey ? { threadKey: params.threadKey } : {}),
            };
            let reportPausedAccepted = true;
            try {
              await params.rt.client.callAction(
                "automations.schedule.reportPaired",
                {
                  runId: params.scheduleRunId,
                  leaseToken: params.leaseToken,
                  approvalId: pendingOutcome.approvalId,
                  pausedForApproval: true,
                },
                `pause-action:${params.scheduleRunId}:${pendingOutcome.approvalId}`,
              );
            } catch (reportErr) {
              reportPausedAccepted = false;
              this.#hooks.onDiagnostic?.(
                `reportPaired pause for action approval ${pendingOutcome.approvalId} failed (suspending locally): ${
                  reportErr instanceof Error ? reportErr.message : String(reportErr)
                }`,
              );
            }
            const checkpoint: RunnerStepCheckpoint = {
              pipelineId: `schedule:${params.scheduleId}:${params.scheduleRunId}`,
              scheduleId: params.scheduleId,
              scheduleRunId: params.scheduleRunId,
              stepIndex,
              totalSteps: params.totalSteps,
              stepTitle: step.title,
              commandPreview: buildCommandPreview(step),
              workingDir: validatedPipelineCwd,
              remainingSteps,
              resumeContext: reportPausedAccepted
                ? baseResumeContext
                : { ...baseResumeContext, reportPausedRejected: true },
            };
            const cpEntry: PausedCheckpointEntry = {
              workspaceId: params.rt.config.id,
              approvalId: pendingOutcome.approvalId,
              expectedVersion,
              scheduleId: params.scheduleId,
              scheduleRunId: params.scheduleRunId,
              leaseToken: params.leaseToken,
              wakeAgentId: params.wakeAgentId ?? null,
              ...(pipelineThreadId ? { threadId: pipelineThreadId } : {}),
              checkpoint,
              priorOutputs: [...outputs],
            };
            await this.#persistPausedCheckpoint(cpEntry);

            if (pipelineThreadId && this.#threadHost && stepProjected) {
              const rawInputSummary =
                step.spec["input"] &&
                typeof step.spec["input"] === "object" &&
                !Array.isArray(step.spec["input"])
                  ? (step.spec["input"] as Record<string, unknown>)
                  : {};
              await this.#threadHost
                .attachWorkspaceApprovalLink({
                  threadId: pipelineThreadId,
                  sourceTurnId: stepTurnId,
                  workspaceConnectionId: params.rt.config.id,
                  workspaceName: params.rt.config.name,
                  approvalId: pendingOutcome.approvalId,
                  canonicalAction: actionName,
                  viaTool: "pipeline.action",
                  riskTier: approvalDetails?.riskTier ?? "external_effect",
                  inputSummary: {
                    stepTitle: step.title,
                    action: actionName,
                    ...rawInputSummary,
                  },
                  expectedVersion,
                  approvalStatus:
                    approvalDetails?.status ??
                    (pendingOutcome.autoRunsAt ? "pending_veto" : "pending"),
                  vetoExpiresAt:
                    approvalDetails?.vetoExpiresAt ??
                    pendingOutcome.autoRunsAt ??
                    null,
                  autoRunsAt: pendingOutcome.autoRunsAt ?? null,
                })
                .catch(() => {});
              await this.#threadHost
                .finishProjectedTurn({
                  threadId: pipelineThreadId,
                  turnId: stepTurnId,
                  status: "waiting_interaction",
                })
                .catch(() => {});
            }

            const effectiveStatus =
              approvalDetails?.status ??
              (pendingOutcome.autoRunsAt ? "pending_veto" : "pending");
            const effectiveVetoExpiresAt =
              approvalDetails?.vetoExpiresAt ?? pendingOutcome.autoRunsAt ?? null;
            this.#hooks.onApprovalNotification?.({
              workspaceId: params.rt.config.id,
              workspaceName: params.rt.config.name,
              approvalId: pendingOutcome.approvalId,
              action: actionName,
              riskTier: approvalDetails?.riskTier ?? "external_effect",
              stepTitle: step.title,
              ...(pipelineThreadId ? { threadId: pipelineThreadId } : {}),
              status: effectiveStatus,
              ...(effectiveVetoExpiresAt !== null
                ? { vetoExpiresAt: effectiveVetoExpiresAt }
                : {}),
              ...(pendingOutcome.autoRunsAt
                ? { autoRunsAt: pendingOutcome.autoRunsAt }
                : {}),
            });
            this.#hooks.onRunUpdate?.({
              workspaceId: params.rt.config.id,
              kind: "scheduled_run",
              id: params.scheduleRunId,
              status: "paused_approval",
            });
            this.#pausedCheckpoints.set(pendingOutcome.approvalId, cpEntry);
            return;
          }
          const jsonOut = JSON.stringify(res);
          outputs.push(jsonOut);
          if (pipelineThreadId && this.#threadHost && stepProjected) {
            await this.#threadHost
              .appendProjectedOutput({
                threadId: pipelineThreadId,
                turnId: stepTurnId,
                toolSummary: {
                  text: `Action step "${step.title}" (${actionName}) succeeded`,
                  metadata: { kind: "action", stepIndex, action: actionName },
                },
              })
              .catch(() => {});
            await this.#threadHost
              .finishProjectedTurn({
                threadId: pipelineThreadId,
                turnId: stepTurnId,
                status: "completed",
                finalText: truncateText(jsonOut, MAX_SCHEDULE_STDOUT_CHARS),
              })
              .catch(() => {});
          }
        }
      } catch (err) {
        const msg = truncateText(
          err instanceof Error ? err.message : "Pipeline step failed",
          MAX_REPORT_ERROR_CHARS,
        );
        if (pipelineThreadId && this.#threadHost && stepProjected) {
          await this.#threadHost
            .finishProjectedTurn({
              threadId: pipelineThreadId,
              turnId: stepTurnId,
              status: "failed",
              ...(err instanceof PolicyError ? { errorCode: err.code } : {}),
              errorMessage: msg,
            })
            .catch(() => {});
        }
        await params.rt.client.callAction(
          "automations.schedule.reportPaired",
          {
            runId: params.scheduleRunId,
            leaseToken: params.leaseToken,
            ...(params.approvalId ? { approvalId: params.approvalId } : {}),
            exitCode: 1,
            error: msg,
          },
          `report-step-err:${params.scheduleRunId}:${stepIndex}`,
        );
        this.#hooks.onRunUpdate?.({
          workspaceId: params.rt.config.id,
          kind: "scheduled_run",
          id: params.scheduleRunId,
          status: "failed",
          error: msg,
        });
        return;
      }
    }

    const combinedStdout = truncateText(
      normalizeGatekeeperStdout(lastExitCode, outputs.join("\n")),
      MAX_SCHEDULE_STDOUT_CHARS,
    );
    const reported = await params.rt.client.callAction<{ status: string }>(
      "automations.schedule.reportPaired",
      {
        runId: params.scheduleRunId,
        leaseToken: params.leaseToken,
        ...(params.approvalId ? { approvalId: params.approvalId } : {}),
        exitCode: 0,
        stdout: combinedStdout,
      },
      `report-pipeline-done:${params.scheduleRunId}`,
    );
    this.#hooks.onRunUpdate?.({
      workspaceId: params.rt.config.id,
      kind: "scheduled_run",
      id: params.scheduleRunId,
      status: reported.status,
      summary: combinedStdout || null,
    });
  }

  async #claimAndExecutePairedAgentRun(rt: WorkspaceRuntime): Promise<void> {
    let claimed: ClaimedAgentRunResult;
    try {
      claimed = await rt.client.callAction<ClaimedAgentRunResult>(
        "agents.paired.claimRun",
        {
          gatewayUrl: `${rt.client.origin}/api/mcp`,
          leaseSeconds: this.#leaseSeconds,
        },
        `claim-agent:${rt.config.id}:${Date.now()}`,
      );
    } catch (err) {
      if (err instanceof WorkspaceActionError && err.status === 403) {
        return;
      }
      if (err instanceof WorkspaceActionError && err.status === 404) {
        return;
      }
      throw err;
    }

    if (!claimed?.claim) return;
    const { run, request } = claimed.claim;
    const runToken = claimed.runToken;
    const leaseToken = claimed.leaseToken;

    this.#hooks.onRunUpdate?.({
      workspaceId: rt.config.id,
      kind: "agent_run",
      id: run.id,
      status: "running",
    });

    let gwSession: {
      readonly sessionId: string;
      readonly url: string;
      readonly token: string;
    } | null = null;
    let scratchCwd: string | null = null;
    const threadId = `paired-agent:${run.id}`;
    const turnId = `turn-${run.id}`;
    const runAbort = new AbortController();
    let projectedTurnAbort: AbortController | null = null;
    let threadProjected = false;

    try {
      const preset = request.cliPreset ?? "claude";
      const timeoutMs = request.cliTimeoutMs ?? 120_000;
      const { boundEnv, workingDir } = await this.#assertCliDeviceGrant({
        workspaceId: rt.config.id,
        scheduleId: `agent-run:${run.id}`,
        preset,
        workingDir: request.cliWorkingDir ?? "",
        timeoutMs,
        configVersion: String((run as { version?: number }).version ?? "1"),
      });
      const prompt = [
        request.instructions.trim(),
        `Trigger: ${request.trigger.kind}`,
        request.promptContext,
      ]
        .filter(Boolean)
        .join("\n\n");

      const effectiveExecutionPolicy =
        boundEnv?.executionPolicy ?? UNATTENDED_GRANTED_FOLDER_POLICY;
      const effectiveEnvKind: EnvironmentKind =
        boundEnv?.environmentKind ?? "granted-folder";
      const effectiveEnvConfig: Record<string, unknown> = {
        ...(boundEnv?.scratchCwdRequired ? {} : { cwd: workingDir }),
        ...(boundEnv
          ? {
              environmentId: boundEnv.environmentId,
              environmentName: boundEnv.environment.name,
              ...(boundEnv.zeroPrimary ? { zeroPrimary: true } : {}),
              ...(boundEnv.primaryRepositoryId
                ? { repositoryId: boundEnv.primaryRepositoryId }
                : {}),
              ...(boundEnv.referenceRepositoryIds.length > 0
                ? { referenceRepositoryIds: boundEnv.referenceRepositoryIds }
                : {}),
            }
          : {}),
        preset,
        providerId: preset,
      };

      if (this.#threadHost) {
        await this.#threadHost.ensureAutomationThread({
          threadId,
          title: `Agent run · ${request.agentId}`,
          workspaceConnectionId: rt.config.id,
          executionPolicy: effectiveExecutionPolicy,
          environmentKind: effectiveEnvKind,
          environmentConfig: effectiveEnvConfig,
          originKind: "agent_run",
          originRef: request.agentId,
          agentRunId: run.id,
        });
        const begun = await this.#threadHost.beginProjectedTurn({
          threadId,
          turnId,
          prompt,
          principalKind: "automation",
          triggerKind: "agent_run",
          onInterrupt: () => {
            runAbort.abort();
            if (gwSession) {
              this.#gateway?.revokeSession(gwSession.sessionId);
            }
          },
        });
        projectedTurnAbort = begun.abortController;
        threadProjected = true;
      }

      // Route CLI tool calls through SemanticMcpGateway using the run-scoped oe_run_
      // WorkspaceClient so server-side oe_run_ scopes AND desktop unattended policy both apply.
      if (this.#gateway && this.#connectionRegistry && runToken) {
        const scopedUpstreamClient = new WorkspaceClient({
          workspaceId: rt.config.id,
          baseUrl: rt.config.baseUrl,
          token: runToken,
          fetchFn: this.#fetchFn,
        });
        gwSession = await this.#issueUnattendedGatewaySession({
          workspaceConnectionId: rt.config.id,
          threadId,
          turnId,
          triggerKind: "agent_run",
          prompt,
          workingDir: boundEnv?.scratchCwdRequired ? null : workingDir,
          upstreamClient: scopedUpstreamClient,
          actorKind: "agent",
          agentId: request.agentId,
          runId: run.id,
          skipThreadTurnCreation: threadProjected,
          executionPolicy: effectiveExecutionPolicy,
          environmentKind: effectiveEnvKind,
          environmentConfig: effectiveEnvConfig,
          ...(boundEnv && boundEnv.referenceRoots.length > 0
            ? { referenceRoots: boundEnv.referenceRoots }
            : {}),
        });
      }

      let effectiveMcpUrl = gwSession?.url;
      let effectiveRunToken = gwSession?.token;
      if (!gwSession && request.mcpUrl && runToken) {
        if (this.#gateway && this.#connectionRegistry) {
          throw new PolicyError(
            "RUN_TOKEN_REQUIRED",
            "Paired agent run with MCP access requires an oe_run_ token when SemanticMcpGateway is active",
          );
        }
        const mcpOrigin = normalizeWorkspaceOrigin(request.mcpUrl);
        if (mcpOrigin !== rt.client.origin) {
          throw new PolicyError(
            "UNTRUSTED_MCP_ORIGIN",
            `Paired agent run mcpUrl origin "${mcpOrigin}" does not match workspace origin "${rt.client.origin}"`,
          );
        }
        effectiveMcpUrl = request.mcpUrl;
        effectiveRunToken = runToken;
      }

      let effectiveCwd = workingDir;
      let skipCwdGrantCheck = false;
      if (boundEnv?.scratchCwdRequired) {
        scratchCwd = await mkdtemp(
          path.join(this.#tempRoot ?? tmpdir(), "oe-desktop-scratch-"),
        );
        await chmod(scratchCwd, 0o700);
        effectiveCwd = scratchCwd;
        skipCwdGrantCheck = true;
      }

      const outcome = await this.#withLeaseRenewal(
        rt,
        "agent",
        run.id,
        leaseToken,
        (leaseSignal) =>
          this.#runCliExecution({
            workspaceId: rt.config.id,
            preset,
            prompt,
            workingDir: effectiveCwd,
            skipCwdGrantCheck,
            capabilityProfile: boundEnv?.capabilityProfile ?? "code-execution",
            localApprovalMode: boundEnv?.localApprovalMode ?? "accept-edits",
            hasBoundEnvironment: Boolean(boundEnv),
            mcpUrl: effectiveMcpUrl,
            runToken: effectiveRunToken,
            model: request.model,
            agentId: request.agentId,
            runId: request.runId,
            timeoutMs,
            threadId: threadProjected ? threadId : null,
            signal: projectedTurnAbort
              ? AbortSignal.any([
                  this.#abortController.signal,
                  runAbort.signal,
                  projectedTurnAbort.signal,
                  leaseSignal,
                ])
              : AbortSignal.any([
                  this.#abortController.signal,
                  runAbort.signal,
                  leaseSignal,
                ]),
          }),
        {
          abortController: runAbort,
          onLeaseLost: () => {
            if (gwSession) {
              this.#gateway?.revokeSession(gwSession.sessionId);
            }
          },
        },
      );

      const finalStatus = outcome.exitCode === 0 ? "completed" : "failed";
      const safeSummary =
        outcome.exitCode === 0
          ? truncateText(
              outcome.stdout || "Completed on paired desktop",
              MAX_AGENT_SUMMARY_CHARS,
            )
          : null;
      const safeError =
        outcome.exitCode !== 0
          ? truncateText(
              outcome.error || "CLI run failed",
              MAX_REPORT_ERROR_CHARS,
            )
          : null;

      if (threadProjected && this.#threadHost) {
        await this.#threadHost
          .finishProjectedTurn({
            threadId,
            turnId,
            status: finalStatus === "completed" ? "completed" : "failed",
            ...(safeSummary !== null ? { finalText: safeSummary } : {}),
            ...(safeError !== null ? { errorMessage: safeError } : {}),
          })
          .catch(() => {});
      } else if (gwSession && this.#store) {
        await this.#store
          .updateTurnStatus({
            turnId,
            threadId,
            status: finalStatus === "completed" ? "completed" : "failed",
            ...(finalStatus === "failed" && outcome.error
              ? { errorMessage: outcome.error }
              : {}),
          })
          .catch(() => {});
      }

      await rt.client.callAction(
        "agents.paired.reportRun",
        {
          runId: run.id,
          ...(leaseToken ? { leaseToken } : {}),
          status: finalStatus,
          ...(safeSummary !== null
            ? { summary: safeSummary }
            : { errorMessage: safeError! }),
        },
        `report-agent:${run.id}`,
      );
      this.#hooks.onRunUpdate?.({
        workspaceId: rt.config.id,
        kind: "agent_run",
        id: run.id,
        status: finalStatus,
        summary: safeSummary,
        error: safeError,
      });
    } catch (err) {
      const msg = truncateText(
        err instanceof Error ? err.message : "Paired agent execution failed",
        MAX_REPORT_ERROR_CHARS,
      );
      let projectedFinishStatus: "failed" | "unknown_outcome" = "failed";
      if (
        err instanceof PolicyError &&
        err.code === "LEASE_LOST" &&
        this.#store &&
        threadProjected
      ) {
        const snap = await this.#store.getThreadSnapshot(threadId).catch(() => null);
        if (
          snap?.toolExecutions.some(
            (te) =>
              te.turnId === turnId &&
              (te.status === "dispatched" || te.status === "unknown_outcome"),
          )
        ) {
          projectedFinishStatus = "unknown_outcome";
        }
      }
      if (threadProjected && this.#threadHost) {
        await this.#threadHost
          .finishProjectedTurn({
            threadId,
            turnId,
            status: projectedFinishStatus,
            ...(err instanceof PolicyError ? { errorCode: err.code } : {}),
            errorMessage: msg,
          })
          .catch(() => {});
      } else if (gwSession && this.#store) {
        await this.#store
          .updateTurnStatus({
            turnId,
            threadId,
            status: projectedFinishStatus,
            errorMessage: msg,
          })
          .catch(() => {});
      }
      await rt.client
        .callAction(
          "agents.paired.reportRun",
          {
            runId: run.id,
            ...(leaseToken ? { leaseToken } : {}),
            status: "failed",
            errorMessage: msg,
          },
          `report-agent-err:${run.id}`,
        )
        .catch(() => {});
      this.#hooks.onRunUpdate?.({
        workspaceId: rt.config.id,
        kind: "agent_run",
        id: run.id,
        status: "failed",
        error: msg,
      });
    } finally {
      if (gwSession) {
        this.#gateway?.revokeSession(gwSession.sessionId);
      }
      if (scratchCwd) {
        await rm(scratchCwd, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  async #runCliExecution(params: {
    readonly workspaceId?: string | undefined;
    readonly preset: string;
    readonly prompt: string;
    readonly workingDir: string;
    readonly skipCwdGrantCheck?: boolean | undefined;
    readonly capabilityProfile?: CapabilityProfile | undefined;
    readonly localApprovalMode?: "standard" | "accept-edits" | undefined;
    readonly hasBoundEnvironment?: boolean | undefined;
    readonly mcpUrl?: string | undefined;
    readonly runToken?: string | undefined;
    readonly model?: string | undefined;
    readonly agentId?: string | undefined;
    readonly runId?: string | undefined;
    readonly timeoutMs: number;
    readonly signal?: AbortSignal | undefined;
    readonly threadId?: string | null | undefined;
  }): Promise<{
    readonly exitCode: number;
    readonly stdout: string;
    readonly error?: string | undefined;
  }> {
    const preset = assertAllowedCliPreset(params.preset);
    const capabilityProfile = params.capabilityProfile ?? "code-execution";
    const localApprovalMode = clampUnattendedApprovalMode(
      params.localApprovalMode ?? "accept-edits",
    );
    const grantedFolders = params.workspaceId
      ? this.#getGrantedFoldersForWorkspace(params.workspaceId)
      : this.#grantedFolders;
    const expectedGrantPins = this.#getExpectedGrantPins(params.workspaceId);
    const cwd = params.skipCwdGrantCheck
      ? params.workingDir
      : assertGrantedWorkingDir(params.workingDir, grantedFolders, {
          expectedGrantPins,
        });
    const spec = resolveCliCommand(preset, this.#cliCommands);
    const tempDir = await mkdtemp(
      path.join(this.#tempRoot ?? tmpdir(), "oe-desktop-cli-"),
    );

    try {
      await chmod(tempDir, 0o700);
      const isConfined =
        Boolean(params.hasBoundEnvironment) ||
        capabilityProfile !== "code-execution" ||
        localApprovalMode === "standard";
      const realHome = process.env["HOME"] || homedir();
      const isDarwin = process.platform === "darwin";

      let isolatedHome: string | undefined;
      let codexHome: string | undefined;
      let geminiCliHome: string | undefined;
      let geminiForceFileStorage = false;
      let xdgBaseDir: string | undefined;
      let preserveUserEnv = false;

      if (preset === "codex" && isConfined) {
        codexHome = path.join(tempDir, "codex-home");
        await mkdir(codexHome, { recursive: true });
        await chmod(codexHome, 0o700);
        const sourceCodexAuth = path.join(realHome, ".codex", "auth.json");
        if (fs.existsSync(sourceCodexAuth)) {
          const targetAuth = path.join(codexHome, "auth.json");
          await copyFile(sourceCodexAuth, targetAuth);
          await chmod(targetAuth, 0o600);
        }
        const configPath = path.join(codexHome, "config.toml");
        await writeFile(
          configPath,
          buildIsolatedCodexConfigToml({
            capabilityProfile,
            gatewayUrl: params.mcpUrl ?? null,
            hasGatewayToken: Boolean(params.mcpUrl && params.runToken),
            bearerTokenEnvVar: "OWNEVERYTHING_RUN_TOKEN",
          }),
          { mode: 0o600 },
        );
        await chmod(configPath, 0o600);
        // Isolate HOME only for business/folder-read (matching CodexDriver) so
        // code-execution + standard approval retains git/ssh/toolchain HOME access.
        if (
          capabilityProfile === "business" ||
          capabilityProfile === "folder-read"
        ) {
          isolatedHome = codexHome;
        }
        xdgBaseDir = codexHome;
      } else if (preset === "claude" && isConfined) {
        const xdgDir = path.join(tempDir, "claude-xdg");
        await mkdir(xdgDir, { recursive: true });
        await chmod(xdgDir, 0o700);
        xdgBaseDir = xdgDir;
        if (isDarwin) {
          // Keep real HOME/USER/LOGNAME on macOS so Claude Code reads Keychain
          // credentials without triggering "Keychain Not Found" modals (ADR 0099).
          preserveUserEnv = true;
        } else if (
          params.skipCwdGrantCheck ||
          capabilityProfile === "business"
        ) {
          isolatedHome = path.join(tempDir, "home");
          const isolatedClaudeDir = path.join(isolatedHome, ".claude");
          await mkdir(isolatedClaudeDir, { recursive: true });
          await chmod(isolatedHome, 0o700);
          await chmod(isolatedClaudeDir, 0o700);
          const credsSrc = path.join(realHome, ".claude", ".credentials.json");
          if (fs.existsSync(credsSrc)) {
            const credsDst = path.join(isolatedClaudeDir, ".credentials.json");
            await copyFile(credsSrc, credsDst);
            await chmod(credsDst, 0o600);
          }
          const configSrc = path.join(realHome, ".claude.json");
          if (fs.existsSync(configSrc)) {
            try {
              const sanitized = sanitizeClaudeDiscoveryConfig(
                fs.readFileSync(configSrc, "utf8"),
              );
              if (sanitized !== null) {
                const configDst = path.join(isolatedHome, ".claude.json");
                await writeFile(configDst, JSON.stringify(sanitized), {
                  mode: 0o600,
                });
                await chmod(configDst, 0o600);
              }
            } catch {
              // Ignore unreadable .claude.json during isolated setup.
            }
          }
        }
      } else if (preset === "gemini" && isConfined) {
        geminiCliHome = path.join(tempDir, "gemini-home");
        const isolatedGeminiDir = path.join(geminiCliHome, ".gemini");
        await mkdir(isolatedGeminiDir, { recursive: true });
        await chmod(geminiCliHome, 0o700);
        await chmod(isolatedGeminiDir, 0o700);
        for (const authFile of ["oauth_creds.json", "google_accounts.json"]) {
          const src = path.join(realHome, ".gemini", authFile);
          if (fs.existsSync(src)) {
            const dst = path.join(isolatedGeminiDir, authFile);
            await copyFile(src, dst);
            await chmod(dst, 0o600);
          }
        }
        geminiForceFileStorage = true;
        xdgBaseDir = geminiCliHome;
        if (!isDarwin) {
          isolatedHome = geminiCliHome;
        }
      } else if (params.skipCwdGrantCheck) {
        isolatedHome = path.join(tempDir, "home");
        await mkdir(isolatedHome, { recursive: true });
        await chmod(isolatedHome, 0o700);
      }

      let mcpConfigPath: string | undefined;
      let envMcpConfigPath: string | undefined;
      if (params.mcpUrl && params.runToken) {
        mcpConfigPath = path.join(tempDir, "mcp-config.json");
        envMcpConfigPath = mcpConfigPath;
        await writeFile(
          mcpConfigPath,
          JSON.stringify(
            {
              mcpServers: {
                owneverything: {
                  type: "http",
                  url: params.mcpUrl,
                  headers: { Authorization: `Bearer ${params.runToken}` },
                },
              },
            },
            null,
            2,
          ),
          { mode: 0o600 },
        );
      } else if (preset === "claude" && isConfined) {
        // Supply an empty MCP config alongside --strict-mcp-config so ambient
        // ~/.claude.json MCP servers can never load in confined runs without
        // advertising an OwnEverything gateway via OWNEVERYTHING_MCP_CONFIG.
        mcpConfigPath = path.join(tempDir, "empty-mcp-config.json");
        await writeFile(
          mcpConfigPath,
          JSON.stringify({ mcpServers: {} }, null, 2),
          { mode: 0o600 },
        );
      }

      const args = buildCliArgs({
        preset,
        spec,
        prompt: params.prompt,
        capabilityProfile,
        localApprovalMode,
        hasBoundEnvironment: params.hasBoundEnvironment,
        mcpConfigPath,
        mcpUrl: params.mcpUrl,
        model: params.model,
      });
      const env = buildScrubbedEnv({
        tempDir,
        isolatedHome,
        codexHome,
        geminiCliHome,
        geminiForceFileStorage,
        xdgBaseDir,
        preserveUserEnv,
        preset,
        capabilityProfile,
        localApprovalMode,
        mcpConfigPath: envMcpConfigPath,
        agentId: params.agentId,
        runId: params.runId,
        runToken: params.runToken,
      });

      const res = await spawnScrubbedProcess({
        command: spec.command,
        args,
        cwd,
        env,
        timeoutMs: params.timeoutMs,
        stdinData: params.prompt,
        signal: params.signal ?? this.#abortController.signal,
        processLedger: this.#processLedger,
        processKind: "cli",
        threadId: params.threadId,
      });

      const cleanOut = scrubToken(res.stdout.trim(), params.runToken);
      const cleanErr = scrubToken(res.stderr.trim(), params.runToken);
      if (res.aborted) {
        return {
          exitCode: 1,
          stdout: cleanOut,
          error: "CLI subprocess aborted",
        };
      }
      if (res.timedOut) {
        return {
          exitCode: 1,
          stdout: cleanOut,
          error: "CLI subprocess timed out",
        };
      }
      const exitCode = res.code ?? 1;
      return {
        exitCode,
        stdout: cleanOut,
        ...(exitCode !== 0
          ? { error: cleanErr || cleanOut || `CLI exited with code ${exitCode}` }
          : {}),
      };
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  }
}
