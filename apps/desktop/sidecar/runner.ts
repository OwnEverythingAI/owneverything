import { spawn } from "node:child_process";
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
import {
  PolicyError,
  assertAllowedCliPreset,
  assertAllowedScriptSpec,
  assertGrantedWorkingDir,
} from "./policy.ts";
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
import { WorkspaceActionError, WorkspaceClient } from "./workspace-client.ts";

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

export interface PairedRunnerOptions {
  readonly fetchFn?: typeof fetch | undefined;
  readonly cliCommands?: CliCommandOverrideMap | undefined;
  readonly hooks?: PairedRunnerHooks | undefined;
  readonly tempRoot?: string | undefined;
  readonly minBackoffMs?: number | undefined;
  readonly maxBackoffMs?: number | undefined;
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

const FORBIDDEN_PIPELINE_ACTIONS = new Set([
  "workspace.approval.approve",
  "workspace.approval.reject",
  "workspace.approval.batchApprove",
  "workspace.approval.claimResume",
  "workspace.personalToken.issue",
  "workspace.personalToken.revoke",
  "agents.paired.claimRun",
  "agents.paired.reportRun",
  "automations.schedule.claimPaired",
  "automations.schedule.reportPaired",
]);

export function truncateText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return value.slice(0, maxChars);
}

function resolveCliCommand(
  preset: DesktopCliPreset,
  overrides?: CliCommandOverrideMap,
): CliCommandOverride {
  const custom = overrides?.[preset];
  if (custom) return custom;

  const envKey = `OWNEVERYTHING_CLI_COMMAND_${preset.toUpperCase()}`;
  const envCmd = process.env[envKey]?.trim();
  if (envCmd) {
    if (!SAFE_COMMAND_PATTERN.test(envCmd)) {
      throw new PolicyError(
        "INVALID_CLI_COMMAND",
        `Unsafe CLI executable override for ${preset}`,
      );
    }
    return { command: envCmd };
  }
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
}): Promise<{
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}> {
  return new Promise((resolve, reject) => {
    if (params.signal?.aborted) {
      resolve({ code: null, stdout: "", stderr: "", timedOut: true });
      return;
    }

    const child = spawn(params.command, [...params.args], {
      shell: false,
      cwd: params.cwd,
      env: params.env,
      detached: process.platform !== "win32",
      stdio: [params.stdinData !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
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

    const finish = (cb: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      params.signal?.removeEventListener("abort", onAbort);
      cb();
    };

    const terminate = () => {
      killGroup("SIGTERM");
      killTimer = setTimeout(() => {
        killGroup("SIGKILL");
      }, 1500);
      killTimer.unref?.();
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

    child.on("error", (err) => finish(() => reject(err)));
    child.on("close", (code) =>
      finish(() => resolve({ code, stdout, stderr, timedOut })),
    );
  });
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
  if (explicitWorkingDir && explicitWorkingDir.trim().length > 0) {
    return assertGrantedWorkingDir(explicitWorkingDir.trim(), grantedFolders);
  }
  const firstGrant = grantedFolders.find((f) => f.trim().length > 0);
  if (!firstGrant) {
    throw new PolicyError(
      "NO_GRANTED_FOLDERS",
      "No granted folders are configured for local execution",
    );
  }
  return assertGrantedWorkingDir(firstGrant, grantedFolders);
}

export class PairedRunner {
  readonly #fetchFn?: typeof fetch | undefined;
  readonly #cliCommands?: CliCommandOverrideMap | undefined;
  readonly #hooks: PairedRunnerHooks;
  readonly #tempRoot?: string | undefined;
  readonly #minBackoffMs?: number | undefined;
  readonly #maxBackoffMs?: number | undefined;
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
        const resumedPriorOutputs = Array.isArray(
          resumed.checkpoint.resumeContext?.["outputs"],
        )
          ? (resumed.checkpoint.resumeContext["outputs"] as unknown[]).filter(
              (v): v is string => typeof v === "string",
            )
          : entry.priorOutputs;
        await this.#executePipelineSteps({
          rt,
          scheduleId: entry.scheduleId,
          scheduleRunId: entry.scheduleRunId,
          leaseToken: entry.leaseToken,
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
          { limit: 1, leaseSeconds: 300 },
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

      if (job.mode === "agent") {
        await this.#executeScheduledAgentJob(rt, job, run.id, leaseToken);
        continue;
      }

      const cfg = job.scriptConfig;
      if (cfg?.steps && cfg.steps.length > 0) {
        await this.#executePipelineSteps({
          rt,
          scheduleId: job.id,
          scheduleRunId: run.id,
          leaseToken,
          wakeAgentId: job.agentId,
          steps: cfg.steps,
          totalSteps: cfg.steps.length,
          defaultWorkingDir: cfg.workingDir,
          alreadyApprovedFirstStep: false,
        });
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
        const result = await spawnScrubbedProcess({
          command: spec.command,
          args: spec.args,
          cwd: spec.workingDir,
          env: buildScrubbedEnv({ tempDir: tmpdir() }),
          timeoutMs: spec.timeoutMs,
          signal: this.#abortController.signal,
        });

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

  async #executeScheduledAgentJob(
    rt: WorkspaceRuntime,
    job: ScheduledJob,
    runId: string,
    leaseToken: string,
  ): Promise<void> {
    try {
      const cfg = job.scriptConfig;
      const presetRaw = cfg?.commandId ?? "claude";
      const workingDir = resolveRequestedWorkingDir(
        cfg?.workingDir,
        this.#grantedFolders,
      );
      const outcome = await this.#runCliExecution({
        preset: presetRaw,
        prompt: job.prompt || `Scheduled run for ${job.name}`,
        workingDir,
        timeoutMs: cfg?.timeoutMs ?? 120_000,
      });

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
          resumeContext: { outputs },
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

        this.#pausedCheckpoints.set(pending.approvalId, {
          workspaceId: params.rt.config.id,
          approvalId: pending.approvalId,
          expectedVersion: pending.version,
          scheduleId: params.scheduleId,
          scheduleRunId: params.scheduleRunId,
          leaseToken: params.leaseToken,
          wakeAgentId: params.wakeAgentId,
          checkpoint,
          priorOutputs: outputs,
        });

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
          const res = await spawnScrubbedProcess({
            command: spec.command,
            args: spec.args,
            cwd: spec.workingDir,
            env: buildScrubbedEnv({ tempDir: tmpdir() }),
            timeoutMs: spec.timeoutMs,
            signal: this.#abortController.signal,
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
          const outcome = await this.#runCliExecution({
            preset:
              typeof step.spec["preset"] === "string"
                ? step.spec["preset"]
                : "claude",
            prompt:
              typeof step.spec["prompt"] === "string"
                ? step.spec["prompt"]
                : step.title,
            workingDir,
            model:
              typeof step.spec["model"] === "string"
                ? step.spec["model"]
                : undefined,
            timeoutMs:
              typeof step.spec["timeoutMs"] === "number"
                ? step.spec["timeoutMs"]
                : 120_000,
          });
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
          if (FORBIDDEN_PIPELINE_ACTIONS.has(actionName)) {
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
        { gatewayUrl: `${rt.client.origin}/api/mcp` },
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

    try {
      const workingDir = resolveRequestedWorkingDir(
        request.cliWorkingDir,
        this.#grantedFolders,
      );
      const prompt = [
        request.instructions.trim(),
        `Trigger: ${request.trigger.kind}`,
        request.promptContext,
      ]
        .filter(Boolean)
        .join("\n\n");

      const outcome = await this.#runCliExecution({
        preset: request.cliPreset ?? "claude",
        prompt,
        workingDir,
        mcpUrl: request.mcpUrl,
        runToken,
        model: request.model,
        agentId: request.agentId,
        runId: request.runId,
        timeoutMs: request.cliTimeoutMs ?? 120_000,
      });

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
