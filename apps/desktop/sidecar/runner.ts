import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  AgentRun,
  AgentRunRequest,
  ClaimApprovalCheckpointResumeResult,
  ClaimPairedScheduledRunsResult,
  RequestApprovalCheckpointResult,
  RunnerStepCheckpoint,
  ScheduledJob,
  ScheduledScriptStep,
  WorkspaceApproval,
  WorkspaceApprovalPage,
} from "@owneverything/contracts";
import type { SemanticMcpGateway } from "./gateway/semantic-gateway.ts";
import {
  PolicyError,
  type ValidatedScriptExecutionSpec,
  assertAllowedCliPreset,
  assertAllowedScriptSpec,
  assertGrantedWorkingDir,
} from "./policy.ts";
import { OE_LEDGER_MARKER, type ProcessLedger } from "./process-ledger.ts";
import type { ExecutionPolicy } from "./providers/types.ts";
import type { ThreadStore } from "./store/thread-store.ts";
import {
  DESKTOP_CLI_PRESETS,
  type ApprovalNotificationEvent,
  type ApprovalWithWorkspace,
  type CliProbeResult,
  type DesktopCliPreset,
  type InvalidationHint,
  type PairedRunSummary,
  type PairedWorkspaceConfig,
  type PausedCheckpointEntry,
  type RunUpdateEvent,
  type ScheduledJobWithWorkspace,
  type WorkspaceSyncState,
} from "./types.ts";
import {
  WorkspaceActionError,
  WorkspaceClient,
  normalizeWorkspaceOrigin,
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
  readonly gateway?: SemanticMcpGateway | undefined;
  readonly connectionRegistry?: WorkspaceConnectionRegistry | undefined;
  readonly verifyDeviceGrant?: DeviceGrantVerifier | undefined;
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
  readonly threadMode?: string | null | undefined;
  readonly threadKey?: string | null | undefined;
}): string {
  const mode = (params.threadMode ?? "fresh").trim().toLowerCase();
  const key = params.threadKey?.trim() ?? "";
  const isKeyedMode =
    (mode === "persistent" || mode === "keyed" || mode === "reuse") &&
    key.length > 0;
  if (isKeyedMode) {
    const digest = createHash("sha256")
      .update(`${params.workspaceId}:${params.memberId}:${key}`, "utf8")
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

function buildCliArgs(params: {
  readonly preset: DesktopCliPreset;
  readonly spec: CliCommandOverride;
  readonly prompt: string;
  readonly mcpConfigPath?: string | undefined;
  readonly mcpUrl?: string | undefined;
  readonly model?: string | undefined;
}): string[] {
  const { preset, spec, prompt, mcpConfigPath, mcpUrl, model } = params;
  if (spec.args?.length) {
    return mcpConfigPath
      ? [...spec.args, "--mcp-config", mcpConfigPath, prompt]
      : [...spec.args, prompt];
  }
  switch (preset) {
    case "claude":
      return mcpConfigPath
        ? ["--print", "--mcp-config", mcpConfigPath, "--strict-mcp-config", prompt]
        : ["--print", prompt];
    case "codex":
      return mcpUrl
        ? [
            "-c",
            `mcp_servers.owneverything.url=${JSON.stringify(mcpUrl)}`,
            "-c",
            'mcp_servers.owneverything.bearer_token_env_var="OWNEVERYTHING_RUN_TOKEN"',
            "exec",
            "--skip-git-repo-check",
            prompt,
          ]
        : ["exec", "--skip-git-repo-check", prompt];
    case "gemini":
      return ["-p", prompt, "--output-format", "json"];
    case "ollama":
      return ["run", model?.trim() || "llama3.2", prompt];
    case "openclaw":
      return mcpConfigPath
        ? ["run", "--mcp-config", mcpConfigPath, prompt]
        : ["run", prompt];
  }
}

function buildScrubbedEnv(params: {
  readonly tempDir: string;
  readonly preset?: DesktopCliPreset | undefined;
  readonly mcpConfigPath?: string | undefined;
  readonly agentId?: string | undefined;
  readonly runId?: string | undefined;
  readonly runToken?: string | undefined;
}): NodeJS.ProcessEnv {
  return {
    PATH: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: process.env["HOME"] ?? params.tempDir,
    LANG: process.env["LANG"] ?? "en_US.UTF-8",
    TERM: "dumb",
    TMPDIR: params.tempDir,
    ...(params.mcpConfigPath
      ? { OWNEVERYTHING_MCP_CONFIG: params.mcpConfigPath }
      : {}),
    ...(params.agentId ? { OWNEVERYTHING_AGENT_ID: params.agentId } : {}),
    ...(params.runId ? { OWNEVERYTHING_RUN_ID: params.runId } : {}),
    ...(params.preset ? { OWNEVERYTHING_CLI_PRESET: params.preset } : {}),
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
}): Promise<{
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}> {
  if (params.signal?.aborted) {
    return { code: null, stdout: "", stderr: "", timedOut: true };
  }

  const kind = params.processKind ?? "script";
  const startedAtMs = Date.now();
  const marker = `${kind}:${startedAtMs}`;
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
        threadId: null,
      });
    } catch (regErr) {
      terminate();
      await exitPromise.catch(() => {});
      throw regErr;
    }
  }

  try {
    const code = await exitPromise;
    return { code, stdout, stderr, timedOut };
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

function resolveRequestedWorkingDir(
  explicitWorkingDir: string | null | undefined,
  grantedFolders: readonly string[],
): string {
  if (!explicitWorkingDir || explicitWorkingDir.trim().length === 0) {
    throw new PolicyError(
      "EXPLICIT_WORKING_DIR_REQUIRED",
      "Explicit workingDir is required for paired execution (implicit first-folder fallback is disabled)",
    );
  }
  return assertGrantedWorkingDir(explicitWorkingDir.trim(), grantedFolders);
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
  #gateway?: SemanticMcpGateway | undefined;
  #connectionRegistry?: WorkspaceConnectionRegistry | undefined;
  #verifyDeviceGrant: DeviceGrantVerifier;
  readonly #workspaces = new Map<string, WorkspaceRuntime>();
  readonly #pausedCheckpoints = new Map<string, PausedCheckpointEntry>();
  readonly #abortController = new AbortController();
  #grantedFolders: string[] = [];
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
    this.#gateway = options.gateway;
    this.#connectionRegistry = options.connectionRegistry;
    this.#verifyDeviceGrant = options.verifyDeviceGrant ?? (() => false);
  }

  setProcessLedger(processLedger: ProcessLedger | undefined): void {
    this.#processLedger = processLedger;
  }

  setThreadStore(store: ThreadStore | undefined): void {
    this.#store = store;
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
    leaseToken: string | undefined,
    fn: () => Promise<T>,
  ): Promise<T> {
    if (!leaseToken || this.#closed) {
      return fn();
    }
    const action =
      kind === "schedule"
        ? "automations.schedule.renewPairedLease"
        : "agents.paired.renewRunLease";
    let disabledByMissingAction = false;
    let inFlight = false;
    const timer = setInterval(() => {
      if (this.#closed || disabledByMissingAction || inFlight) return;
      inFlight = true;
      void rt.client
        .callAction(
          action,
          { runId, leaseToken, leaseSeconds: this.#leaseSeconds },
          `renew-${kind}:${runId}:${Date.now()}`,
        )
        .catch((err) => {
          if (
            err instanceof WorkspaceActionError &&
            (err.status === 404 || err.code === "UNKNOWN_ACTION")
          ) {
            disabledByMissingAction = true;
            return;
          }
          this.#hooks.onDiagnostic?.(
            `Lease renewal warning for ${kind} ${runId}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        })
        .finally(() => {
          inFlight = false;
        });
    }, this.#leaseRenewIntervalMs);
    timer.unref?.();
    try {
      return await fn();
    } finally {
      clearInterval(timer);
    }
  }

  async #issueUnattendedGatewaySession(params: {
    readonly workspaceConnectionId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly triggerKind: "agent_run" | "scheduled";
    readonly prompt: string;
    readonly workingDir?: string | null | undefined;
    readonly upstreamClient: WorkspaceClient;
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
    const executionPolicy = trimmedDir
      ? UNATTENDED_GRANTED_FOLDER_POLICY
      : UNATTENDED_WORKSPACE_POLICY;
    const environmentKind = trimmedDir ? "granted-folder" : "workspace-only";
    const environmentConfig = trimmedDir ? { cwd: trimmedDir } : {};

    if (this.#store) {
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
          originKind: params.triggerKind === "agent_run" ? "agent_run" : "schedule",
          originRef: params.turnId,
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
      upstreamClient: params.upstreamClient,
    });
  }

  async #projectScheduledThreadTurn(params: {
    readonly workspaceConnectionId: string;
    readonly runId: string;
    readonly threadMode?: string | null | undefined;
    readonly threadKey?: string | null | undefined;
    readonly workingDir?: string | null | undefined;
    readonly turnId: string;
    readonly prompt: string;
  }): Promise<{ readonly threadId: string } | null> {
    if (!this.#store || !this.#connectionRegistry) {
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
      threadMode: params.threadMode,
      threadKey: params.threadKey,
    });
    const trimmedDir = params.workingDir?.trim() || null;
    const executionPolicy = trimmedDir
      ? UNATTENDED_GRANTED_FOLDER_POLICY
      : UNATTENDED_WORKSPACE_POLICY;
    const environmentKind = trimmedDir ? "granted-folder" : "workspace-only";
    const environmentConfig = trimmedDir ? { cwd: trimmedDir } : {};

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
    } else {
      await this.#store.createThread({
        id: threadId,
        title: `Scheduled run ${params.threadKey?.trim() || params.runId}`,
        workspaceConnectionId: conn.id,
        executionPolicy,
        environmentKind,
        environmentConfig,
        originKind: "schedule",
        originRef: params.threadKey?.trim() || params.runId,
        connection: conn,
      });
    }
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
    await this.#store.updateTurnStatus({
      turnId: params.turnId,
      threadId,
      status: "running",
    });
    return { threadId };
  }

  async #assertDeviceGrant(req: DeviceExecutionGrantRequest): Promise<void> {
    const granted = await this.#verifyDeviceGrant(req);
    if (!granted) {
      throw new PolicyError(
        "DEVICE_EXECUTION_GRANT_REQUIRED",
        `DEVICE_EXECUTION_GRANT_REQUIRED: On-device execution grant required for schedule "${req.scheduleId}" in "${req.workingDir}"`,
      );
    }
  }

  get grantedFolders(): readonly string[] {
    return this.#grantedFolders;
  }

  get pausedCheckpointCount(): number {
    return this.#pausedCheckpoints.size;
  }

  setGrantedFolders(folders: readonly string[]): void {
    this.#grantedFolders = folders
      .map((f) => f.trim())
      .filter((f) => f.length > 0);
  }

  async syncWorkspaces(
    workspaces: readonly PairedWorkspaceConfig[],
    grantedFolders: readonly string[],
  ): Promise<void> {
    if (this.#closed) return;
    this.setGrantedFolders(grantedFolders);

    const incomingIds = new Set(workspaces.map((w) => w.id));
    for (const [id, existing] of this.#workspaces.entries()) {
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
      const prev = this.#workspaces.get(ws.id);
      if (
        prev &&
        prev.config.baseUrl === ws.baseUrl &&
        prev.config.token === ws.token &&
        prev.config.name === ws.name
      ) {
        void this.wakeWorkspace(ws.id);
        continue;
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
        const page = await rt.client.callAction<WorkspaceApprovalPage>(
          "workspace.approval.list",
          { status: "pending", limit: 50 },
        );
        return page.rows.map((approval) => ({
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
    readonly decision: "approve" | "reject";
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
        : "workspace.approval.reject";
    const resolved = await rt.client.callAction<WorkspaceApproval>(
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
    await this.#enqueueWorkspaceWork(params.workspaceId, async () => {
      await this.#checkPausedCheckpointsForWorkspace(rt);
    });
    return resolved;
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
        return (res.schedules ?? []).map((schedule) => ({
          workspaceId: rt.config.id,
          workspaceName: rt.config.name,
          schedule,
        }));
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

  async listRuns(workspaceId?: string): Promise<PairedRunSummary[]> {
    const targets = this.#selectWorkspaces(workspaceId);
    const all: PairedRunSummary[] = [];
    for (const rt of targets) {
      const [schedRunsRes, agentRunsRes] = await Promise.allSettled([
        rt.client.callAction<{ runs: import("@owneverything/contracts").ScheduledJobRun[] }>(
          "automations.schedule.runs",
          { limit: 25 },
        ),
        rt.client.callAction<AgentRun[]>("agents.run.list", { limit: 25 }),
      ]);

      if (schedRunsRes.status === "fulfilled") {
        for (const run of schedRunsRes.value.runs ?? []) {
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
          });
        }
      }
      if (agentRunsRes.status === "fulfilled") {
        for (const run of agentRunsRes.value ?? []) {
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
          });
        }
      }
    }
    all.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return all;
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
      const page = await rt.client.callAction<WorkspaceApprovalPage>(
        "workspace.approval.list",
        { status: "pending", limit: 50 },
      );
      for (const item of page.rows) {
        if (!rt.seenApprovals.has(item.id)) {
          rt.seenApprovals.add(item.id);
          this.#hooks.onApprovalNotification?.({
            workspaceId: rt.config.id,
            workspaceName: rt.config.name,
            approvalId: item.id,
            action: item.action,
            riskTier: item.riskTier,
            ...(item.checkpoint?.stepTitle
              ? { stepTitle: item.checkpoint.stepTitle }
              : {}),
          });
        }
      }
    } catch (err) {
      if (err instanceof WorkspaceActionError && err.status === 403) {
        // User may not have approval:read role permission; continue checking checkpoints.
      } else {
        throw err;
      }
    }

    await this.#checkPausedCheckpointsForWorkspace(rt);
  }

  async #checkPausedCheckpointsForWorkspace(
    rt: WorkspaceRuntime,
  ): Promise<void> {
    const entries = [...this.#pausedCheckpoints.values()].filter(
      (cp) => cp.workspaceId === rt.config.id,
    );
    for (const entry of entries) {
      let approval: WorkspaceApproval;
      try {
        approval = await rt.client.callAction<WorkspaceApproval>(
          "workspace.approval.get",
          { id: entry.approvalId },
        );
      } catch {
        continue;
      }

      if (approval.status === "pending") continue;

      if (approval.status === "rejected") {
        await rt.client.callAction(
          "automations.schedule.reportPaired",
          {
            runId: entry.scheduleRunId,
            leaseToken: entry.leaseToken,
            approvalId: entry.approvalId,
            exitCode: 1,
            error: truncateText(
              approval.resolutionNote
                ? `Checkpoint approval rejected: ${approval.resolutionNote}`
                : "Checkpoint approval rejected",
              MAX_REPORT_ERROR_CHARS,
            ),
          },
          `reject:${entry.scheduleRunId}:${entry.approvalId}`,
        );
        this.#pausedCheckpoints.delete(entry.approvalId);
        await this.#removePersistedPausedCheckpoint(entry.approvalId);
        this.#hooks.onRunUpdate?.({
          workspaceId: rt.config.id,
          kind: "scheduled_run",
          id: entry.scheduleRunId,
          status: "failed",
          error: "Checkpoint approval rejected",
        });
        continue;
      }

      if (
        approval.status === "approved" &&
        approval.checkpointState === "ready_to_resume"
      ) {
        const resumed =
          await rt.client.callAction<ClaimApprovalCheckpointResumeResult>(
            "workspace.approval.claimResume",
            {
              id: entry.approvalId,
              expectedVersion: approval.version,
            },
            `claim-resume:${entry.approvalId}:${approval.version}`,
          );
        this.#pausedCheckpoints.delete(entry.approvalId);
        await this.#removePersistedPausedCheckpoint(entry.approvalId);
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
        await this.#executePipelineSteps({
          rt,
          scheduleId: entry.scheduleId,
          scheduleRunId: entry.scheduleRunId,
          leaseToken: entry.leaseToken,
          configVersion: resumedConfigVersion,
          threadMode: resumedThreadMode,
          threadKey: resumedThreadKey,
          wakeAgentId: entry.wakeAgentId,
          steps: resumed.checkpoint.remainingSteps.map((s) => ({
            stepIndex: s.stepIndex,
            title: s.title,
            kind: s.kind,
            spec: s.spec,
            requiresApproval: s.spec["requiresApproval"] === true,
          })),
          totalSteps: resumed.checkpoint.totalSteps,
          defaultWorkingDir: resumed.checkpoint.workingDir,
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
        if (err instanceof WorkspaceActionError && err.status === 403) {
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
        await this.#withLeaseRenewal(
          rt,
          "schedule",
          run.id,
          leaseToken,
          () =>
            this.#executePipelineSteps({
              rt,
              scheduleId: job.id,
              scheduleRunId: run.id,
              leaseToken,
              configVersion: jobVersion,
              threadMode: jobThreadMode,
              threadKey: jobThreadKey,
              wakeAgentId: job.agentId,
              steps: cfg.steps!,
              totalSteps: cfg.steps!.length,
              defaultWorkingDir: cfg.workingDir,
              alreadyApprovedFirstStep: false,
            }),
        );
        continue;
      }

      // Single script execution
      try {
        const workingDir = resolveRequestedWorkingDir(
          cfg?.workingDir,
          this.#grantedFolders,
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
          this.#grantedFolders,
        );
        await this.#assertDeviceGrant({
          workspaceId: rt.config.id,
          scheduleId: job.id,
          workingDir,
          commandIdentity: spec.command,
          configVersion: jobVersion,
          spec,
        });
        const result = await this.#withLeaseRenewal(
          rt,
          "schedule",
          run.id,
          leaseToken,
          () =>
            spawnScrubbedProcess({
              command: spec.command,
              args: spec.args,
              cwd: spec.workingDir,
              env: buildScrubbedEnv({ tempDir: tmpdir() }),
              timeoutMs: spec.timeoutMs,
              signal: this.#abortController.signal,
              processLedger: this.#processLedger,
              processKind: "script",
            }),
        );

        const exitCode = result.timedOut ? 1 : (result.code ?? 1);
        const normalizedStdout = truncateText(
          normalizeGatekeeperStdout(exitCode, result.stdout),
          MAX_SCHEDULE_STDOUT_CHARS,
        );
        const errorMsg = result.timedOut
          ? "Paired script timed out"
          : exitCode !== 0
            ? truncateText(
                result.stderr.trim() || `Exited with code ${exitCode}`,
                MAX_REPORT_ERROR_CHARS,
              )
            : undefined;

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
        await rt.client.callAction(
          "automations.schedule.reportPaired",
          {
            runId: run.id,
            leaseToken,
            exitCode: 1,
            error: errorMsg,
          },
          `report-paired-err:${run.id}`,
        );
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
  }): Promise<void> {
    if (!params.configVersion) {
      throw new PolicyError(
        "MISSING_CONFIG_VERSION",
        `Missing configVersion for device execution grant on schedule "${params.scheduleId}"`,
      );
    }
    const preset = assertAllowedCliPreset(params.preset);
    const cwd = assertGrantedWorkingDir(params.workingDir, this.#grantedFolders);
    const cliSpec = resolveCliCommand(preset, this.#cliCommands);
    const spec: AllowedScriptSpec = {
      command: cliSpec.command,
      args: cliSpec.args ?? [],
      workingDir: cwd,
      shell: false,
      timeoutMs: params.timeoutMs,
    };
    await this.#assertDeviceGrant({
      workspaceId: params.workspaceId,
      scheduleId: params.scheduleId,
      workingDir: cwd,
      commandIdentity: spec.command,
      configVersion: params.configVersion,
      spec,
    });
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

    try {
      const cfg = job.scriptConfig;
      const presetRaw = cfg?.commandId ?? "claude";
      const workingDir = resolveRequestedWorkingDir(
        cfg?.workingDir,
        this.#grantedFolders,
      );
      const timeoutMs = cfg?.timeoutMs ?? 120_000;
      await this.#assertCliDeviceGrant({
        workspaceId: rt.config.id,
        scheduleId: job.id,
        preset: presetRaw,
        workingDir,
        timeoutMs,
        configVersion: jobVersion,
      });
      const prompt = job.prompt || `Scheduled run for ${job.name}`;
      // Scheduled CLI/agent jobs without an oe_run_ token MUST NOT receive an oe_user_ gateway session.
      const projected = await this.#projectScheduledThreadTurn({
        workspaceConnectionId: rt.config.id,
        runId,
        threadMode: job.threadMode,
        threadKey: job.threadKey,
        workingDir,
        turnId,
        prompt,
      });
      projectedThreadId = projected?.threadId ?? null;

      const outcome = await this.#withLeaseRenewal(
        rt,
        "schedule",
        runId,
        leaseToken,
        () =>
          this.#runCliExecution({
            preset: presetRaw,
            prompt,
            workingDir,
            timeoutMs,
          }),
      );
      if (projectedThreadId && this.#store) {
        await this.#store
          .updateTurnStatus({
            turnId,
            threadId: projectedThreadId,
            status: outcome.exitCode === 0 ? "completed" : "failed",
            ...(outcome.exitCode !== 0 && outcome.error
              ? { errorMessage: outcome.error }
              : {}),
          })
          .catch(() => {});
      }

      const safeStdout = truncateText(
        outcome.stdout,
        MAX_SCHEDULE_STDOUT_CHARS,
      );
      const safeError = outcome.error
        ? truncateText(outcome.error, MAX_REPORT_ERROR_CHARS)
        : undefined;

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
      if (projectedThreadId && this.#store) {
        await this.#store
          .updateTurnStatus({
            turnId,
            threadId: projectedThreadId,
            status: "failed",
            errorMessage:
              err instanceof Error ? err.message : "Paired CLI execution failed",
          })
          .catch(() => {});
      }
      const errorMsg = truncateText(
        err instanceof Error ? err.message : "Paired CLI execution failed",
        MAX_REPORT_ERROR_CHARS,
      );
      await rt.client.callAction(
        "automations.schedule.reportPaired",
        {
          runId,
          leaseToken,
          exitCode: 1,
          error: errorMsg,
        },
        `report-paired-agent-err:${runId}`,
      );
      this.#hooks.onRunUpdate?.({
        workspaceId: rt.config.id,
        kind: "scheduled_run",
        id: runId,
        status: "failed",
        error: errorMsg,
      });
    }
  }

  async #executePipelineSteps(params: {
    readonly rt: WorkspaceRuntime;
    readonly scheduleId: string;
    readonly scheduleRunId: string;
    readonly leaseToken: string;
    readonly configVersion?: string | undefined;
    readonly threadMode?: string | null | undefined;
    readonly threadKey?: string | null | undefined;
    readonly wakeAgentId: string | null;
    readonly steps: readonly ScheduledScriptStep[];
    readonly totalSteps: number;
    readonly defaultWorkingDir?: string | null | undefined;
    readonly approvalId?: string | undefined;
    readonly alreadyApprovedFirstStep: boolean;
    readonly priorOutputs?: readonly string[] | undefined;
  }): Promise<void> {
    const outputs: string[] = [...(params.priorOutputs ?? [])];
    let lastExitCode = 0;

    for (let i = 0; i < params.steps.length; i++) {
      const step = params.steps[i]!;
      const stepIndex = step.stepIndex ?? i;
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
          validatedWd = assertGrantedWorkingDir(rawWd, this.#grantedFolders);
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
            ...(params.configVersion
              ? { configVersion: params.configVersion }
              : {}),
            ...(params.threadMode ? { threadMode: params.threadMode } : {}),
            ...(params.threadKey ? { threadKey: params.threadKey } : {}),
          },
        };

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
          wakeAgentId: params.wakeAgentId,
          checkpoint,
          priorOutputs: outputs,
        };
        await this.#persistPausedCheckpoint(cpEntry);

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
        this.#hooks.onRunUpdate?.({
          workspaceId: params.rt.config.id,
          kind: "scheduled_run",
          id: params.scheduleRunId,
          status: "paused_approval",
        });
        return;
      }

      try {
        if (step.kind === "script") {
          const workingDir = resolveRequestedWorkingDir(
            typeof step.spec["workingDir"] === "string"
              ? step.spec["workingDir"]
              : params.defaultWorkingDir,
            this.#grantedFolders,
          );
          const spec = assertAllowedScriptSpec(
            {
              command:
                typeof step.spec["command"] === "string"
                  ? step.spec["command"]
                  : undefined,
              scriptPath:
                typeof step.spec["scriptPath"] === "string"
                  ? step.spec["scriptPath"]
                  : undefined,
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
            this.#grantedFolders,
          );
          if (!params.configVersion) {
            throw new PolicyError(
              "MISSING_CONFIG_VERSION",
              `Missing configVersion for device execution grant on schedule "${params.scheduleId}"`,
            );
          }
          await this.#assertDeviceGrant({
            workspaceId: params.rt.config.id,
            scheduleId: params.scheduleId,
            workingDir,
            commandIdentity: spec.command,
            configVersion: params.configVersion,
            spec,
          });
          const res = await spawnScrubbedProcess({
            command: spec.command,
            args: spec.args,
            cwd: spec.workingDir,
            env: buildScrubbedEnv({ tempDir: tmpdir() }),
            timeoutMs: spec.timeoutMs,
            signal: this.#abortController.signal,
            processLedger: this.#processLedger,
            processKind: "script",
          });
          lastExitCode = res.timedOut ? 1 : (res.code ?? 1);
          if (lastExitCode !== 0) {
            const errMsg = truncateText(
              res.timedOut
                ? `Step "${step.title}" timed out`
                : res.stderr.trim() || `Step "${step.title}" exited ${lastExitCode}`,
              MAX_REPORT_ERROR_CHARS,
            );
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
          if (res.stdout.trim()) outputs.push(res.stdout.trim());
        } else if (step.kind === "cli") {
          const workingDir = resolveRequestedWorkingDir(
            typeof step.spec["workingDir"] === "string"
              ? step.spec["workingDir"]
              : params.defaultWorkingDir,
            this.#grantedFolders,
          );
          const preset =
            typeof step.spec["preset"] === "string"
              ? step.spec["preset"]
              : "claude";
          const timeoutMs =
            typeof step.spec["timeoutMs"] === "number"
              ? step.spec["timeoutMs"]
              : 120_000;
          await this.#assertCliDeviceGrant({
            workspaceId: params.rt.config.id,
            scheduleId: params.scheduleId,
            preset,
            workingDir,
            timeoutMs,
            configVersion: params.configVersion,
          });
          const stepPrompt =
            typeof step.spec["prompt"] === "string"
              ? step.spec["prompt"]
              : step.title;
          const stepTurnId = `turn-${params.scheduleRunId}-s${stepIndex}`;
          // Scheduled CLI steps without an oe_run_ token MUST NOT receive an oe_user_ gateway session.
          const projectedStep = await this.#projectScheduledThreadTurn({
            workspaceConnectionId: params.rt.config.id,
            runId: params.scheduleRunId,
            threadMode: params.threadMode,
            threadKey: params.threadKey,
            workingDir,
            turnId: stepTurnId,
            prompt: stepPrompt,
          });
          const outcome = await this.#runCliExecution({
            preset,
            prompt: stepPrompt,
            workingDir,
            model:
              typeof step.spec["model"] === "string"
                ? step.spec["model"]
                : undefined,
            timeoutMs,
          });
          if (projectedStep && this.#store) {
            await this.#store
              .updateTurnStatus({
                turnId: stepTurnId,
                threadId: projectedStep.threadId,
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
          const res = await params.rt.client.callAction(
            actionName,
            step.spec["input"] ?? {},
            `step-action:${params.scheduleRunId}:${stepIndex}`,
          );
          outputs.push(JSON.stringify(res));
        }
      } catch (err) {
        const msg = truncateText(
          err instanceof Error ? err.message : "Pipeline step failed",
          MAX_REPORT_ERROR_CHARS,
        );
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
    const threadId = `paired-agent:${run.id}`;
    const turnId = `turn-${run.id}`;

    try {
      const workingDir = resolveRequestedWorkingDir(
        request.cliWorkingDir,
        this.#grantedFolders,
      );
      const preset = request.cliPreset ?? "claude";
      const timeoutMs = request.cliTimeoutMs ?? 120_000;
      await this.#assertCliDeviceGrant({
        workspaceId: rt.config.id,
        scheduleId: `agent-run:${run.id}`,
        preset,
        workingDir,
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
          workingDir,
          upstreamClient: scopedUpstreamClient,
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

      const outcome = await this.#withLeaseRenewal(
        rt,
        "agent",
        run.id,
        leaseToken,
        () =>
          this.#runCliExecution({
            preset,
            prompt,
            workingDir,
            mcpUrl: effectiveMcpUrl,
            runToken: effectiveRunToken,
            model: request.model,
            agentId: request.agentId,
            runId: request.runId,
            timeoutMs,
          }),
      );

      const finalStatus = outcome.exitCode === 0 ? "completed" : "failed";
      if (gwSession && this.#store) {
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
      if (gwSession && this.#store) {
        await this.#store
          .updateTurnStatus({
            turnId,
            threadId,
            status: "failed",
            errorMessage:
              err instanceof Error ? err.message : "Paired agent execution failed",
          })
          .catch(() => {});
      }
      const msg = truncateText(
        err instanceof Error ? err.message : "Paired agent execution failed",
        MAX_REPORT_ERROR_CHARS,
      );
      await rt.client.callAction(
        "agents.paired.reportRun",
        {
          runId: run.id,
          ...(leaseToken ? { leaseToken } : {}),
          status: "failed",
          errorMessage: msg,
        },
        `report-agent-err:${run.id}`,
      );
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
    }
  }

  async #runCliExecution(params: {
    readonly preset: string;
    readonly prompt: string;
    readonly workingDir: string;
    readonly mcpUrl?: string | undefined;
    readonly runToken?: string | undefined;
    readonly model?: string | undefined;
    readonly agentId?: string | undefined;
    readonly runId?: string | undefined;
    readonly timeoutMs: number;
  }): Promise<{
    readonly exitCode: number;
    readonly stdout: string;
    readonly error?: string | undefined;
  }> {
    const preset = assertAllowedCliPreset(params.preset);
    const cwd = assertGrantedWorkingDir(params.workingDir, this.#grantedFolders);
    const spec = resolveCliCommand(preset, this.#cliCommands);
    const tempDir = await mkdtemp(
      path.join(this.#tempRoot ?? tmpdir(), "oe-desktop-cli-"),
    );

    try {
      await chmod(tempDir, 0o700);
      let mcpConfigPath: string | undefined;
      if (params.mcpUrl && params.runToken) {
        mcpConfigPath = path.join(tempDir, "mcp-config.json");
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
      }

      const args = buildCliArgs({
        preset,
        spec,
        prompt: params.prompt,
        mcpConfigPath,
        mcpUrl: params.mcpUrl,
        model: params.model,
      });
      const env = buildScrubbedEnv({
        tempDir,
        preset,
        mcpConfigPath,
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
        signal: this.#abortController.signal,
        processLedger: this.#processLedger,
        processKind: "cli",
      });

      const cleanOut = scrubToken(res.stdout.trim(), params.runToken);
      const cleanErr = scrubToken(res.stderr.trim(), params.runToken);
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
