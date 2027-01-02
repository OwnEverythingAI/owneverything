import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { SemanticMcpGateway } from "./gateway/semantic-gateway.ts";
import {
  PolicyError,
  assertAllowedCliPreset,
  assertAllowedScriptSpec,
  assertGrantedWorkingDir,
} from "./policy.ts";
import { ProcessLedger } from "./process-ledger.ts";
import { FakeDriver } from "./providers/fake-driver.ts";
import { CLAUDE_FOLDER_WRITE_DISALLOWED_TOOLS } from "./providers/claude-driver.ts";
import {
  PairedRunner,
  buildCliArgs,
  buildScrubbedEnv,
  isForbiddenPipelineAction,
  loadCliOverridesFromEnv,
  normalizeGatekeeperStdout,
  resolveScheduledProjectionThreadId,
  truncateText,
} from "./runner.ts";
import { ThreadStore } from "./store/thread-store.ts";
import { ThreadHost } from "./thread-host.ts";
import {
  WorkspaceClient,
  fetchWorkspaceApprovalsMerged,
  normalizeWorkspaceApprovalPage,
  parsePendingApprovalOutcome,
  parseWorkspaceApprovalResolvedEvent,
} from "./workspace-client.ts";
import { WorkspaceConnectionRegistry } from "./workspace-connection.ts";
import { createGrantedWorktree, removeGrantedWorktree } from "./worktree.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("sidecar policy invariants", () => {
  it("rejects ungranted, relative, traversal, prefix-trick, and symlink-escaped workingDirs", () => {
    const root = makeTempDir("oe-policy-");
    const appDir = path.join(root, "app");
    const app2Dir = path.join(root, "app2");
    const nestedDir = path.join(appDir, "sub");
    const outsideDir = path.join(root, "outside");
    fs.mkdirSync(nestedDir, { recursive: true });
    fs.mkdirSync(app2Dir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const symlinkEscape = path.join(appDir, "escape-link");
    fs.symlinkSync(outsideDir, symlinkEscape);

    assert.throws(
      () => assertGrantedWorkingDir(appDir, []),
      (err: unknown) =>
        err instanceof PolicyError && err.code === "NO_GRANTED_FOLDERS",
    );

    assert.throws(
      () => assertGrantedWorkingDir("relative/path", [appDir]),
      (err: unknown) =>
        err instanceof PolicyError && err.code === "RELATIVE_WORKING_DIR",
    );

    assert.throws(
      () => assertGrantedWorkingDir(`${appDir}${path.sep}..${path.sep}app`, [appDir]),
      (err: unknown) =>
        err instanceof PolicyError && err.code === "TRAVERSAL_WORKING_DIR",
    );

    // Prefix boundary trick: /tmp/.../app must NOT grant /tmp/.../app2
    assert.throws(
      () => assertGrantedWorkingDir(app2Dir, [appDir]),
      (err: unknown) =>
        err instanceof PolicyError && err.code === "WORKING_DIR_NOT_GRANTED",
    );

    // Symlink escape inside granted folder must resolve realpath and reject
    assert.throws(
      () => assertGrantedWorkingDir(symlinkEscape, [appDir]),
      (err: unknown) =>
        err instanceof PolicyError && err.code === "WORKING_DIR_NOT_GRANTED",
    );

    assert.equal(
      assertGrantedWorkingDir(nestedDir, [appDir]),
      fs.realpathSync(nestedDir),
    );
  });

  it("allowlists official CLI presets and enforces shell: false", () => {
    for (const preset of ["claude", "codex", "gemini", "ollama", "openclaw"]) {
      assert.equal(assertAllowedCliPreset(preset), preset);
    }
    assert.throws(
      () => assertAllowedCliPreset("bash"),
      (err: unknown) =>
        err instanceof PolicyError && err.code === "DISALLOWED_CLI_PRESET",
    );

    const root = makeTempDir("oe-script-");
    assert.throws(
      () =>
        assertAllowedScriptSpec(
          { command: "echo", args: ["hi"], workingDir: root, shell: true },
          [root],
        ),
      (err: unknown) =>
        err instanceof PolicyError && err.code === "SHELL_FORBIDDEN",
    );

    for (const shellBin of ["sh", "/bin/bash", "zsh", "cmd.exe", "powershell"]) {
      assert.throws(
        () =>
          assertAllowedScriptSpec(
            { command: shellBin, args: ["-c", "id"], workingDir: root },
            [root],
          ),
        (err: unknown) =>
          err instanceof PolicyError && err.code === "SHELL_WRAPPER_FORBIDDEN",
      );
    }

    assert.throws(
      () =>
        assertAllowedScriptSpec(
          { command: "node; rm -rf /", args: [], workingDir: root },
          [root],
        ),
      (err: unknown) =>
        err instanceof PolicyError && err.code === "UNSAFE_COMMAND",
    );

    const valid = assertAllowedScriptSpec(
      { command: "node", args: ["--version"], workingDir: root },
      [root],
    );
    assert.equal(valid.shell, false);
    assert.equal(valid.command, "node");
  });

  it("normalizes silent-tick gatekeeper outputs", () => {
    assert.equal(normalizeGatekeeperStdout(0, "   \n  "), "");
    assert.equal(
      normalizeGatekeeperStdout(0, JSON.stringify({ silent: true })),
      JSON.stringify({ silent: true, wakeAgent: false }),
    );
    assert.equal(
      normalizeGatekeeperStdout(0, JSON.stringify({ wakeAgent: false })),
      JSON.stringify({ wakeAgent: false }),
    );
    assert.equal(normalizeGatekeeperStdout(0, "hello world"), "hello world");
  });
});

describe("granted git worktree containment", () => {
  it("creates and removes a worktree inside granted folders and rejects escapes", async () => {
    const root = makeTempDir("oe-wt-");
    const repoDir = path.join(root, "repo");
    const outsideDir = path.join(root, "outside");
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: repoDir,
      stdio: "ignore",
    });
    execFileSync("git", ["config", "user.name", "Test"], {
      cwd: repoDir,
      stdio: "ignore",
    });
    fs.writeFileSync(path.join(repoDir, "README.md"), "# test\n");
    execFileSync("git", ["add", "README.md"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], {
      cwd: repoDir,
      stdio: "ignore",
    });

    await assert.rejects(
      () =>
        createGrantedWorktree({
          repoDir,
          worktreePath: path.join(outsideDir, "wt1"),
          grantedFolders: [repoDir],
        }),
      (err: unknown) =>
        err instanceof PolicyError && err.code === "WORKING_DIR_NOT_GRANTED",
    );

    const worktreePath = path.join(root, "wt-safe");
    const created = await createGrantedWorktree({
      repoDir,
      worktreePath,
      branchName: "feature/test-wt",
      grantedFolders: [root],
    });
    assert.equal(fs.existsSync(created.worktreePath), true);
    assert.equal(created.branchName, "feature/test-wt");

    await removeGrantedWorktree({
      repoDir,
      worktreePath: created.worktreePath,
      grantedFolders: [root],
    });
    assert.equal(fs.existsSync(created.worktreePath), false);
  });
});

describe("PairedRunner SSE wake, silent-tick, and resumable checkpoint", () => {
  it("sends Bearer token without Origin, handles silent-tick and checkpoint pause/resume", async () => {
    const workDir = makeTempDir("oe-runner-");
    const silentScript = path.join(workDir, "silent.mjs");
    const step1Script = path.join(workDir, "step1.mjs");
    const step2Script = path.join(workDir, "step2.mjs");

    fs.writeFileSync(
      silentScript,
      'process.stdout.write(JSON.stringify({ silent: true }));\n',
    );
    fs.writeFileSync(step1Script, 'process.stdout.write("step1-ok");\n');
    fs.writeFileSync(step2Script, 'process.stdout.write("step2-ok");\n');

    const observedRequests: Array<{
      path: string;
      auth: string | undefined;
      origin: string | undefined;
      action?: string;
      input?: Record<string, unknown>;
    }> = [];
    const sseClients = new Set<http.ServerResponse>();
    const activeSockets = new Set<Socket>();

    let queuedScheduleMode: "silent" | "checkpoint" | "none" = "silent";
    let queuedAgentRun = false;
    let approvalStatus: "pending" | "approved" = "pending";
    let approvalVersion = 1;
    let checkpointApprovalId = "11111111-1111-4111-8111-111111111111";
    let storedCheckpoint: Record<string, unknown> | null = null;
    const reportedSchedules: Array<Record<string, unknown>> = [];
    const reportedAgentRuns: Array<Record<string, unknown>> = [];

    const server = http.createServer(async (req, res) => {
      if (req.url === "/api/events" && req.method === "GET") {
        observedRequests.push({
          path: "/api/events",
          auth: req.headers["authorization"],
          origin: req.headers["origin"],
        });
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        res.write(": connected\n\n");
        sseClients.add(res);
        req.on("close", () => sseClients.delete(res));
        return;
      }

      if (req.url === "/api/actions" && req.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          action: string;
          input: Record<string, unknown>;
        };
        observedRequests.push({
          path: "/api/actions",
          auth: req.headers["authorization"],
          origin: req.headers["origin"],
          action: body.action,
          input: body.input,
        });

        const sendResult = (result: unknown) => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ result }));
        };

        switch (body.action) {
          case "workspace.approval.list":
            sendResult({ rows: [], nextAfter: null });
            return;
          case "workspace.approval.requestCheckpoint":
            storedCheckpoint = body.input["checkpoint"] as Record<string, unknown>;
            approvalStatus = "pending";
            approvalVersion = 1;
            sendResult({
              status: "pending_approval",
              approvalId: checkpointApprovalId,
              version: approvalVersion,
            });
            return;
          case "workspace.approval.get":
            sendResult({
              id: checkpointApprovalId,
              agentId: "desktop",
              runId: null,
              action: "runner.step.checkpoint",
              riskTier: "external_effect",
              input: {},
              reason: "Approval required",
              status: approvalStatus,
              version: approvalVersion,
              requestedAt: new Date().toISOString(),
              resolvedBy: approvalStatus === "approved" ? "user-1" : null,
              resolvedAt:
                approvalStatus === "approved" ? new Date().toISOString() : null,
              resolutionNote: null,
              executionReceiptKey: null,
              checkpoint: storedCheckpoint,
              checkpointState:
                approvalStatus === "approved"
                  ? "ready_to_resume"
                  : "awaiting_approval",
            });
            return;
          case "workspace.approval.claimResume":
            approvalVersion += 1;
            sendResult({
              approvalId: checkpointApprovalId,
              version: approvalVersion,
              checkpoint: storedCheckpoint,
            });
            return;
          case "automations.schedule.claimPaired": {
            if (queuedScheduleMode === "none") {
              sendResult({ runs: [] });
              return;
            }
            const mode = queuedScheduleMode;
            queuedScheduleMode = "none";
            const runId =
              mode === "silent"
                ? "22222222-2222-4222-8222-222222222222"
                : "33333333-3333-4333-8333-333333333333";
            const scheduleId = "44444444-4444-4444-8444-444444444444";
            const leaseToken = "55555555-5555-4555-8555-555555555555";
            const nowIso = new Date().toISOString();
            sendResult({
              runs: [
                {
                  run: {
                    id: runId,
                    scheduleId,
                    idempotencyKey: `cron:${scheduleId}:${runId}`,
                    triggerKind: "schedule",
                    scheduledFor: nowIso,
                    mode: "script",
                    executionTarget: "paired_desktop",
                    status: "running",
                    agentRunId: null,
                    approvalId: null,
                    exitCode: null,
                    stdoutSummary: null,
                    error: null,
                    leaseToken,
                    leaseExpiresAt: nowIso,
                    startedAt: nowIso,
                    finishedAt: null,
                    createdAt: nowIso,
                    updatedAt: nowIso,
                  },
                  job: {
                    id: scheduleId,
                    name: mode === "silent" ? "Silent Check" : "Pipeline Job",
                    enabled: true,
                    pausedAt: null,
                    pausedReason: null,
                    scheduleKind: "cron",
                    cronExpression: "*/5 * * * *",
                    timeZone: "UTC",
                    runAt: null,
                    mode: "script",
                    executionTarget: "paired_desktop",
                    ownerUserId: "user-1",
                    agentId: null,
                    threadMode: "fresh",
                    threadKey: null,
                    prompt: "",
                    scriptConfig:
                      mode === "silent"
                        ? {
                            scriptPath: silentScript,
                            workingDir: workDir,
                            timeoutMs: 5000,
                          }
                        : {
                            workingDir: workDir,
                            timeoutMs: 5000,
                            steps: [
                              {
                                title: "Step 1",
                                kind: "script",
                                spec: { scriptPath: step1Script },
                              },
                              {
                                title: "Step 2 Gated",
                                kind: "script",
                                requiresApproval: true,
                                spec: { scriptPath: step2Script },
                              },
                            ],
                          },
                    nextRunAt: nowIso,
                    lastRunAt: null,
                    lastOutcome: null,
                    responsibleMemberId: "user-1",
                    version: 1,
                    createdAt: nowIso,
                    updatedAt: nowIso,
                  },
                },
              ],
            });
            return;
          }
          case "automations.schedule.reportPaired": {
            reportedSchedules.push(body.input);
            const status = body.input["pausedForApproval"]
              ? "paused_approval"
              : body.input["resumeAfterApproval"]
                ? "running"
                : body.input["stdout"] === "" ||
                    String(body.input["stdout"] ?? "").includes('"wakeAgent":false')
                  ? "silent_tick"
                  : "succeeded";
            sendResult({ id: body.input["runId"], status });
            return;
          }
          case "automations.schedule.renewPairedLease": {
            sendResult({
              scheduleRunId: body.input["runId"],
              leaseExpiresAt: new Date(Date.now() + 300_000).toISOString(),
            });
            return;
          }
          case "agents.paired.claimRun": {
            if (!queuedAgentRun) {
              sendResult({ claim: null });
              return;
            }
            queuedAgentRun = false;
            const nowIso = new Date().toISOString();
            const runId = "66666666-6666-4666-8666-666666666666";
            sendResult({
              runToken: "oe_run_test_token",
              leaseToken: "77777777-7777-4777-8777-777777777777",
              claim: {
                run: {
                  id: runId,
                  organizationId: "org-1",
                  agentId: "agent:local",
                  runnerKind: "cli",
                  triggerKind: "manual",
                  triggerRef: null,
                  triggerEventId: null,
                  status: "running",
                  attempt: 1,
                  promptContext: "Summarize repo",
                  summary: null,
                  errorMessage: null,
                  pendingApprovalIds: [],
                  actionCount: 0,
                  maxActions: 10,
                  inputTokens: null,
                  outputTokens: null,
                  costMicroUsd: null,
                  usageSelfReported: false,
                  startedAt: nowIso,
                  finishedAt: null,
                  createdBy: "user-1",
                  version: 1,
                  createdAt: nowIso,
                  updatedAt: nowIso,
                },
                request: {
                  runId,
                  organizationId: "org-1",
                  agentId: "agent:local",
                  attempt: 1,
                  runnerKind: "cli",
                  trigger: { kind: "manual" },
                  instructions: "Say ok",
                  promptContext: "Summarize repo",
                  allowedActions: [],
                  permissions: [],
                  autonomyPolicy: {
                    read: "auto",
                    internal_write: "auto",
                    external_effect: "approve",
                    admin: "deny",
                    actionOverrides: {},
                  },
                  budgetRemainingMicroUsd: null,
                  rateLimits: {
                    maxConcurrentRuns: 2,
                    maxRunsPerHour: 30,
                    maxActionsPerRun: 25,
                    maxActionsPerHour: 200,
                  },
                  memoryScopes: ["workspace"],
                  deadlineAt: nowIso,
                  cliPreset: "gemini",
                  cliWorkingDir: workDir,
                  cliTimeoutMs: 5000,
                },
              },
            });
            return;
          }
          case "agents.paired.reportRun":
            reportedAgentRuns.push(body.input);
            sendResult({ ok: true });
            return;
          default:
            res.writeHead(404);
            res.end();
        }
        return;
      }

      res.writeHead(404);
      res.end();
    });

    server.on("connection", (socket) => {
      activeSockets.add(socket);
      socket.on("close", () => activeSockets.delete(socket));
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const cliStub = path.join(workDir, "cli-stub.mjs");
    fs.writeFileSync(cliStub, 'process.stdout.write("gemini-cli-ok");\n');

    const invalidations: string[] = [];
    const runUpdates: Array<{ id: string; status: string }> = [];

    const runner = new PairedRunner({
      minBackoffMs: 50,
      maxBackoffMs: 200,
      verifyDeviceGrant: () => true,
      cliCommands: {
        gemini: { command: process.execPath, args: [cliStub] },
      },
      hooks: {
        onInvalidation: (_wsId, hint) => invalidations.push(hint.module),
        onRunUpdate: (ev) => runUpdates.push({ id: ev.id, status: ev.status }),
      },
    });

    try {
      await runner.syncWorkspaces(
        [
          {
            id: "ws-1",
            name: "Local Test",
            baseUrl,
            token: "oe_user_secret_123",
          },
        ],
        [workDir],
      );

      // syncWorkspaces returns immediately without blocking on queued runs;
      // wait for the initial wake to claim and report the silent-tick run.
      await waitUntil(() => reportedSchedules.length === 1);
      assert.equal(reportedSchedules[0]!["exitCode"], 0);
      assert.ok(
        String(reportedSchedules[0]!["stdout"]).includes('"wakeAgent":false'),
      );

      // Verify Bearer header sent & Origin omitted
      assert.ok(observedRequests.length > 0);
      for (const reqInfo of observedRequests) {
        assert.equal(reqInfo.auth, "Bearer oe_user_secret_123");
        assert.equal(reqInfo.origin, undefined);
      }

      // 2. Push SSE invalidation for automations -> claims multi-step checkpoint job -> pauses
      queuedScheduleMode = "checkpoint";
      for (const client of sseClients) {
        client.write(
          `event: invalidation\ndata: ${JSON.stringify({
            organizationId: "org-1",
            module: "automations",
            entity: "scheduled_run",
            id: "33333333-3333-4333-8333-333333333333",
            kind: "created",
          })}\n\n`,
        );
      }

      await waitUntil(() => runner.pausedCheckpointCount === 1);
      assert.equal(reportedSchedules.length, 2);
      assert.equal(reportedSchedules[1]!["pausedForApproval"], true);
      assert.equal(reportedSchedules[1]!["approvalId"], checkpointApprovalId);

      // 3. Approve checkpoint and push SSE invalidation for approvals -> resumes & completes
      approvalStatus = "approved";
      approvalVersion = 2;
      for (const client of sseClients) {
        client.write(
          `event: invalidation\ndata: ${JSON.stringify({
            organizationId: "org-1",
            module: "approvals",
            entity: "approval",
            id: checkpointApprovalId,
            kind: "updated",
          })}\n\n`,
        );
      }

      await waitUntil(() => reportedSchedules.length === 4);
      assert.equal(runner.pausedCheckpointCount, 0);
      assert.equal(reportedSchedules[2]!["resumeAfterApproval"], true);
      assert.equal(reportedSchedules[2]!["approvalId"], checkpointApprovalId);
      assert.equal(reportedSchedules[3]!["exitCode"], 0);
      assert.equal(reportedSchedules[3]!["stdout"], "step1-ok\nstep2-ok");
      assert.equal(reportedSchedules[3]!["approvalId"], checkpointApprovalId);

      // 4. Push SSE invalidation for agents -> claims & completes paired CLI run
      queuedAgentRun = true;
      for (const client of sseClients) {
        client.write(
          `event: invalidation\ndata: ${JSON.stringify({
            organizationId: "org-1",
            module: "agents",
            entity: "run",
            id: "66666666-6666-4666-8666-666666666666",
            kind: "created",
          })}\n\n`,
        );
      }

      await waitUntil(() => reportedAgentRuns.length === 1);
      assert.equal(reportedAgentRuns[0]!["status"], "completed");
      assert.equal(reportedAgentRuns[0]!["summary"], "gemini-cli-ok");
      assert.equal(
        reportedAgentRuns[0]!["leaseToken"],
        "77777777-7777-4777-8777-777777777777",
      );
      assert.ok(invalidations.includes("automations"));
      assert.ok(invalidations.includes("approvals"));
      assert.ok(invalidations.includes("agents"));
    } finally {
      await runner.close();
      for (const client of sseClients) client.end();
      for (const socket of activeSockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 3000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe("Sidecar NDJSON stdin/stdout entrypoint", () => {
  it("communicates via native Node NDJSON stdin/stdout without tsx and shuts down cleanly", async () => {
    const indexPath = path.join(
      path.dirname(new URL(import.meta.url).pathname),
      "index.ts",
    );
    const child = spawn(process.execPath, [indexPath], {
      cwd: os.tmpdir(),
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const messages: Array<Record<string, unknown>> = [];
    let buf = "";
    child.stdout.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      let idx: number;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) messages.push(JSON.parse(line) as Record<string, unknown>);
      }
    });

    try {
      await waitUntil(() => messages.some((m) => m["type"] === "ready"));

      child.stdin.write(
        `${JSON.stringify({ id: "p1", method: "probe_clis", params: {} })}\n`,
      );
      await waitUntil(() =>
        messages.some((m) => m["type"] === "response" && m["id"] === "p1"),
      );
      const probeResp = messages.find((m) => m["id"] === "p1")!;
      assert.equal(probeResp["ok"], true);
      assert.ok(Array.isArray(probeResp["result"]));
      assert.equal((probeResp["result"] as unknown[]).length, 5);

      child.stdin.write(
        `${JSON.stringify({ id: "s1", method: "shutdown", params: {} })}\n`,
      );
      const exitCode = await new Promise<number | null>((resolve) =>
        child.on("close", resolve),
      );
      assert.equal(exitCode, 0);
    } finally {
      if (child.exitCode === null) {
        child.kill("SIGKILL");
      }
    }
  });
});

describe("Runner payload truncation and multi-checkpoint resume", () => {
  it("truncates oversized summary/error payloads to contract limits", () => {
    assert.equal(truncateText("a".repeat(25_000), 20_000).length, 20_000);
    assert.equal(truncateText("e".repeat(6_000), 4_000).length, 4_000);
    assert.equal(truncateText("short", 4_000), "short");
  });

  it("preserves requiresApproval on subsequent remainingSteps across multiple checkpoints", async () => {
    const workDir = makeTempDir("oe-multi-cp-");
    const step1 = path.join(workDir, "s1.mjs");
    const step2 = path.join(workDir, "s2.mjs");
    const step3 = path.join(workDir, "s3.mjs");
    fs.writeFileSync(step1, 'process.stdout.write("s1");\n');
    fs.writeFileSync(step2, 'process.stdout.write("s2");\n');
    fs.writeFileSync(step3, 'process.stdout.write("s3");\n');

    const sseClients = new Set<http.ServerResponse>();
    const activeSockets = new Set<Socket>();
    const checkpoints: Array<{ id: string; checkpoint: Record<string, unknown>; status: "pending" | "approved"; version: number }> = [];
    const reported: Array<Record<string, unknown>> = [];
    let claimedOnce = false;

    const server = http.createServer(async (req, res) => {
      if (req.url === "/api/events" && req.method === "GET") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        res.write(": connected\n\n");
        sseClients.add(res);
        req.on("close", () => sseClients.delete(res));
        return;
      }
      if (req.url === "/api/actions" && req.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          action: string;
          input: Record<string, unknown>;
        };
        const send = (result: unknown) => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ result }));
        };
        if (body.action === "workspace.approval.list") {
          send({ rows: [], nextAfter: null });
          return;
        }
        if (body.action === "agents.paired.claimRun") {
          send({ claim: null });
          return;
        }
        if (body.action === "automations.schedule.claimPaired") {
          if (claimedOnce) {
            send({ runs: [] });
            return;
          }
          claimedOnce = true;
          const nowIso = new Date().toISOString();
          const scheduleId = "88888888-8888-4888-8888-888888888888";
          const runId = "99999999-9999-4999-8999-999999999999";
          send({
            runs: [
              {
                run: {
                  id: runId,
                  scheduleId,
                  idempotencyKey: `cron:${scheduleId}:${runId}`,
                  triggerKind: "schedule",
                  scheduledFor: nowIso,
                  mode: "script",
                  executionTarget: "paired_desktop",
                  status: "running",
                  agentRunId: null,
                  approvalId: null,
                  exitCode: null,
                  stdoutSummary: null,
                  error: null,
                  leaseToken: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
                  leaseExpiresAt: nowIso,
                  startedAt: nowIso,
                  finishedAt: null,
                  createdAt: nowIso,
                  updatedAt: nowIso,
                },
                job: {
                  id: scheduleId,
                  name: "Two Checkpoints",
                  enabled: true,
                  pausedAt: null,
                  pausedReason: null,
                  scheduleKind: "cron",
                  cronExpression: "*/5 * * * *",
                  timeZone: "UTC",
                  runAt: null,
                  mode: "script",
                  executionTarget: "paired_desktop",
                  ownerUserId: "user-1",
                  agentId: null,
                  threadMode: "fresh",
                  threadKey: null,
                  prompt: "",
                  scriptConfig: {
                    workingDir: workDir,
                    timeoutMs: 5000,
                    steps: [
                      { title: "Step 1", kind: "script", spec: { scriptPath: step1 } },
                      { title: "Step 2", kind: "script", requiresApproval: true, spec: { scriptPath: step2 } },
                      { title: "Step 3", kind: "script", requiresApproval: true, spec: { scriptPath: step3 } },
                    ],
                  },
                  nextRunAt: nowIso,
                  lastRunAt: null,
                  lastOutcome: null,
                  responsibleMemberId: "user-1",
                  version: 1,
                  createdAt: nowIso,
                  updatedAt: nowIso,
                },
              },
            ],
          });
          return;
        }
        if (body.action === "workspace.approval.requestCheckpoint") {
          const id =
            checkpoints.length === 0
              ? "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
              : "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
          const entry = {
            id,
            checkpoint: body.input["checkpoint"] as Record<string, unknown>,
            status: "pending" as const,
            version: 1,
          };
          checkpoints.push(entry);
          send({ status: "pending_approval", approvalId: id, version: 1 });
          return;
        }
        if (body.action === "workspace.approval.get") {
          const found = checkpoints.find((c) => c.id === body.input["id"])!;
          send({
            id: found.id,
            agentId: "desktop",
            runId: null,
            action: "runner.step.checkpoint",
            riskTier: "external_effect",
            input: {},
            reason: "Approval required",
            status: found.status,
            version: found.version,
            requestedAt: new Date().toISOString(),
            resolvedBy: found.status === "approved" ? "user-1" : null,
            resolvedAt: found.status === "approved" ? new Date().toISOString() : null,
            resolutionNote: null,
            executionReceiptKey: null,
            checkpoint: found.checkpoint,
            checkpointState: found.status === "approved" ? "ready_to_resume" : "awaiting_approval",
          });
          return;
        }
        if (body.action === "workspace.approval.claimResume") {
          const found = checkpoints.find((c) => c.id === body.input["id"])!;
          found.version += 1;
          send({ approvalId: found.id, version: found.version, checkpoint: found.checkpoint });
          return;
        }
        if (body.action === "automations.schedule.reportPaired") {
          reported.push(body.input);
          send({
            id: body.input["runId"],
            status: body.input["pausedForApproval"]
              ? "paused_approval"
              : body.input["resumeAfterApproval"]
                ? "running"
                : "succeeded",
          });
          return;
        }
        if (body.action === "automations.schedule.renewPairedLease") {
          send({
            scheduleRunId: body.input["runId"],
            leaseExpiresAt: new Date(Date.now() + 300_000).toISOString(),
          });
          return;
        }
      }
      res.writeHead(404);
      res.end();
    });

    server.on("connection", (socket) => {
      activeSockets.add(socket);
      socket.on("close", () => activeSockets.delete(socket));
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    const runner = new PairedRunner({
      minBackoffMs: 50,
      maxBackoffMs: 200,
      verifyDeviceGrant: () => true,
    });

    try {
      await runner.syncWorkspaces(
        [{ id: "ws-multi", name: "Multi", baseUrl: `http://127.0.0.1:${addr.port}`, token: "oe_user_multi" }],
        [workDir],
      );

      // Step 2 should pause for approval
      await waitUntil(() => checkpoints.length === 1 && reported.length === 1);
      assert.equal(reported[0]!["pausedForApproval"], true);

      // Approve Step 2 -> must pause again at Step 3 instead of skipping Step 3's gate!
      checkpoints[0]!.status = "approved";
      checkpoints[0]!.version = 2;
      for (const client of sseClients) {
        client.write(`event: invalidation\ndata: ${JSON.stringify({ organizationId: "org-1", module: "approvals", entity: "approval", id: checkpoints[0]!.id, kind: "updated" })}\n\n`);
      }

      await waitUntil(() => checkpoints.length === 2 && reported.length === 3);
      assert.equal(reported[1]!["resumeAfterApproval"], true);
      assert.equal(reported[1]!["approvalId"], checkpoints[0]!.id);
      assert.equal(reported[2]!["pausedForApproval"], true);
      assert.equal(reported[2]!["approvalId"], checkpoints[1]!.id);

      // Approve Step 3 -> finishes cleanly
      checkpoints[1]!.status = "approved";
      checkpoints[1]!.version = 2;
      for (const client of sseClients) {
        client.write(`event: invalidation\ndata: ${JSON.stringify({ organizationId: "org-1", module: "approvals", entity: "approval", id: checkpoints[1]!.id, kind: "updated" })}\n\n`);
      }

      await waitUntil(() => reported.length === 5);
      assert.equal(reported[3]!["resumeAfterApproval"], true);
      assert.equal(reported[3]!["approvalId"], checkpoints[1]!.id);
      assert.equal(reported[4]!["exitCode"], 0);
      assert.equal(reported[4]!["stdout"], "s1\ns2\ns3");
    } finally {
      await runner.close();
      for (const client of sseClients) client.end();
      for (const socket of activeSockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("blocks self-approval and token minting actions inside pipeline action steps", async () => {
    const workDir = makeTempDir("oe-self-approve-");
    const sseClients = new Set<http.ServerResponse>();
    const activeSockets = new Set<Socket>();
    const reported: Array<Record<string, unknown>> = [];
    let attemptedApprove = false;
    let claimedOnce = false;

    const server = http.createServer(async (req, res) => {
      if (req.url === "/api/events" && req.method === "GET") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        res.write(": connected\n\n");
        sseClients.add(res);
        req.on("close", () => sseClients.delete(res));
        return;
      }
      if (req.url === "/api/actions" && req.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          action: string;
          input: Record<string, unknown>;
        };
        const send = (result: unknown) => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ result }));
        };
        if (body.action === "workspace.approval.list") {
          send({ rows: [], nextAfter: null });
          return;
        }
        if (body.action === "agents.paired.claimRun") {
          send({ claim: null });
          return;
        }
        if (body.action === "workspace.approval.approve") {
          attemptedApprove = true;
          send({ ok: true });
          return;
        }
        if (body.action === "automations.schedule.claimPaired") {
          if (claimedOnce) {
            send({ runs: [] });
            return;
          }
          claimedOnce = true;
          const nowIso = new Date().toISOString();
          const scheduleId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
          const runId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
          send({
            runs: [
              {
                run: {
                  id: runId,
                  scheduleId,
                  idempotencyKey: `cron:${scheduleId}:${runId}`,
                  triggerKind: "schedule",
                  scheduledFor: nowIso,
                  mode: "script",
                  executionTarget: "paired_desktop",
                  status: "running",
                  agentRunId: null,
                  approvalId: null,
                  exitCode: null,
                  stdoutSummary: null,
                  error: null,
                  leaseToken: "ffffffff-ffff-4fff-8fff-ffffffffffff",
                  leaseExpiresAt: nowIso,
                  startedAt: nowIso,
                  finishedAt: null,
                  createdAt: nowIso,
                  updatedAt: nowIso,
                },
                job: {
                  id: scheduleId,
                  name: "Self Approve Attempt",
                  enabled: true,
                  pausedAt: null,
                  pausedReason: null,
                  scheduleKind: "cron",
                  cronExpression: "*/5 * * * *",
                  timeZone: "UTC",
                  runAt: null,
                  mode: "script",
                  executionTarget: "paired_desktop",
                  ownerUserId: "user-1",
                  agentId: null,
                  threadMode: "fresh",
                  threadKey: null,
                  prompt: "",
                  scriptConfig: {
                    workingDir: workDir,
                    timeoutMs: 5000,
                    steps: [
                      {
                        title: "Try self-approve",
                        kind: "action",
                        spec: {
                          action: "workspace.approval.approve",
                          input: { id: "11111111-1111-4111-8111-111111111111" },
                        },
                      },
                    ],
                  },
                  nextRunAt: nowIso,
                  lastRunAt: null,
                  lastOutcome: null,
                  responsibleMemberId: "user-1",
                  version: 1,
                  createdAt: nowIso,
                  updatedAt: nowIso,
                },
              },
            ],
          });
          return;
        }
        if (body.action === "automations.schedule.reportPaired") {
          reported.push(body.input);
          send({ id: body.input["runId"], status: "failed" });
          return;
        }
      }
      res.writeHead(404);
      res.end();
    });

    server.on("connection", (socket) => {
      activeSockets.add(socket);
      socket.on("close", () => activeSockets.delete(socket));
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    const runner = new PairedRunner({
      minBackoffMs: 50,
      maxBackoffMs: 200,
      verifyDeviceGrant: () => true,
    });

    try {
      await runner.syncWorkspaces(
        [{ id: "ws-sec", name: "Sec", baseUrl: `http://127.0.0.1:${addr.port}`, token: "oe_user_sec" }],
        [workDir],
      );

      await waitUntil(() => reported.length === 1);
      assert.equal(attemptedApprove, false);
      assert.equal(reported[0]!["exitCode"], 1);
      assert.match(
        String(reported[0]!["error"]),
        /not permitted in automated script steps/i,
      );
    } finally {
      await runner.close();
      for (const client of sseClients) client.end();
      for (const socket of activeSockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("fails closed on missing device execution grant and omitted workingDir without spawning", async () => {
    const workDir = makeTempDir("oe-grant-guard-");
    const sentinel = path.join(workDir, "should-not-exist.txt");
    const script = path.join(workDir, "touch.mjs");
    fs.writeFileSync(
      script,
      `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(sentinel)}, "ran");\n`,
    );

    const sseClients = new Set<http.ServerResponse>();
    const activeSockets = new Set<Socket>();
    const reported: Array<Record<string, unknown>> = [];
    let claimStep = 0;

    const server = http.createServer(async (req, res) => {
      if (req.url === "/api/events" && req.method === "GET") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        res.write(": connected\n\n");
        sseClients.add(res);
        req.on("close", () => sseClients.delete(res));
        return;
      }
      if (req.url === "/api/actions" && req.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          action: string;
          input: Record<string, unknown>;
        };
        const send = (result: unknown) => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ result }));
        };
        if (body.action === "workspace.approval.list") {
          send({ rows: [], nextAfter: null });
          return;
        }
        if (body.action === "agents.paired.claimRun") {
          send({ claim: null });
          return;
        }
        if (body.action === "automations.schedule.claimPaired") {
          claimStep += 1;
          if (claimStep > 2) {
            send({ runs: [] });
            return;
          }
          const nowIso = new Date().toISOString();
          const scheduleId = "12121212-1212-4121-8121-121212121212";
          const runId =
            claimStep === 1
              ? "13131313-1313-4131-8131-131313131313"
              : "14141414-1414-4141-8141-141414141414";
          send({
            runs: [
              {
                run: {
                  id: runId,
                  scheduleId,
                  idempotencyKey: `cron:${scheduleId}:${runId}`,
                  triggerKind: "schedule",
                  scheduledFor: nowIso,
                  mode: "script",
                  executionTarget: "paired_desktop",
                  status: "running",
                  agentRunId: null,
                  approvalId: null,
                  exitCode: null,
                  stdoutSummary: null,
                  error: null,
                  leaseToken: "15151515-1515-4151-8151-151515151515",
                  leaseExpiresAt: nowIso,
                  startedAt: nowIso,
                  finishedAt: null,
                  createdAt: nowIso,
                  updatedAt: nowIso,
                },
                job: {
                  id: scheduleId,
                  name: "Guarded Script",
                  enabled: true,
                  pausedAt: null,
                  pausedReason: null,
                  scheduleKind: "cron",
                  cronExpression: "*/5 * * * *",
                  timeZone: "UTC",
                  runAt: null,
                  mode: "script",
                  executionTarget: "paired_desktop",
                  ownerUserId: "user-1",
                  agentId: null,
                  threadMode: "fresh",
                  threadKey: null,
                  prompt: "",
                  scriptConfig:
                    claimStep === 1
                      ? {
                          scriptPath: script,
                          workingDir: workDir,
                          timeoutMs: 5000,
                        }
                      : {
                          timeoutMs: 5000,
                          steps: [
                            {
                              title: "Step missing grant",
                              kind: "script",
                              spec: { scriptPath: script, workingDir: workDir },
                            },
                          ],
                        },
                  nextRunAt: nowIso,
                  lastRunAt: null,
                  lastOutcome: null,
                  responsibleMemberId: "user-1",
                  version: 1,
                  createdAt: nowIso,
                  updatedAt: nowIso,
                },
              },
            ],
          });
          return;
        }
        if (body.action === "automations.schedule.reportPaired") {
          reported.push(body.input);
          send({ id: body.input["runId"], status: "failed" });
          return;
        }
      }
      res.writeHead(404);
      res.end();
    });

    server.on("connection", (socket) => {
      activeSockets.add(socket);
      socket.on("close", () => activeSockets.delete(socket));
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    const defaultRunner = new PairedRunner({ minBackoffMs: 50, maxBackoffMs: 200 });

    try {
      await defaultRunner.syncWorkspaces(
        [{ id: "ws-guard", name: "Guard", baseUrl: `http://127.0.0.1:${addr.port}`, token: "oe_user_guard" }],
        [workDir],
      );

      await waitUntil(() => reported.length === 2);
      assert.equal(fs.existsSync(sentinel), false);
      assert.equal(reported[0]!["exitCode"], 1);
      assert.match(String(reported[0]!["error"]), /DEVICE_EXECUTION_GRANT_REQUIRED/);
      assert.equal(reported[1]!["exitCode"], 1);
      assert.match(String(reported[1]!["error"]), /DEVICE_EXECUTION_GRANT_REQUIRED/);
    } finally {
      await defaultRunner.close();
      for (const client of sseClients) client.end();
      for (const socket of activeSockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // Now test omitted workingDir even when a device grant verifier permits granted paths.
    const sseClients2 = new Set<http.ServerResponse>();
    const activeSockets2 = new Set<Socket>();
    const reported2: Array<Record<string, unknown>> = [];
    let claimedBlankWd = false;

    const server2 = http.createServer(async (req, res) => {
      if (req.url === "/api/events" && req.method === "GET") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        res.write(": connected\n\n");
        sseClients2.add(res);
        req.on("close", () => sseClients2.delete(res));
        return;
      }
      if (req.url === "/api/actions" && req.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          action: string;
          input: Record<string, unknown>;
        };
        const send = (result: unknown) => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ result }));
        };
        if (body.action === "workspace.approval.list") {
          send({ rows: [], nextAfter: null });
          return;
        }
        if (body.action === "agents.paired.claimRun") {
          send({ claim: null });
          return;
        }
        if (body.action === "automations.schedule.claimPaired") {
          if (claimedBlankWd) {
            send({ runs: [] });
            return;
          }
          claimedBlankWd = true;
          const nowIso = new Date().toISOString();
          const scheduleId = "16161616-1616-4161-8161-161616161616";
          const runId = "17171717-1717-4171-8171-171717171717";
          send({
            runs: [
              {
                run: {
                  id: runId,
                  scheduleId,
                  idempotencyKey: `cron:${scheduleId}:${runId}`,
                  triggerKind: "schedule",
                  scheduledFor: nowIso,
                  mode: "script",
                  executionTarget: "paired_desktop",
                  status: "running",
                  agentRunId: null,
                  approvalId: null,
                  exitCode: null,
                  stdoutSummary: null,
                  error: null,
                  leaseToken: "18181818-1818-4181-8181-181818181818",
                  leaseExpiresAt: nowIso,
                  startedAt: nowIso,
                  finishedAt: null,
                  createdAt: nowIso,
                  updatedAt: nowIso,
                },
                job: {
                  id: scheduleId,
                  name: "Blank Working Dir",
                  enabled: true,
                  pausedAt: null,
                  pausedReason: null,
                  scheduleKind: "cron",
                  cronExpression: "*/5 * * * *",
                  timeZone: "UTC",
                  runAt: null,
                  mode: "script",
                  executionTarget: "paired_desktop",
                  ownerUserId: "user-1",
                  agentId: null,
                  threadMode: "fresh",
                  threadKey: null,
                  prompt: "",
                  scriptConfig: {
                    scriptPath: script,
                    timeoutMs: 5000,
                  },
                  nextRunAt: nowIso,
                  lastRunAt: null,
                  lastOutcome: null,
                  responsibleMemberId: "user-1",
                  version: 1,
                  createdAt: nowIso,
                  updatedAt: nowIso,
                },
              },
            ],
          });
          return;
        }
        if (body.action === "automations.schedule.reportPaired") {
          reported2.push(body.input);
          send({ id: body.input["runId"], status: "failed" });
          return;
        }
      }
      res.writeHead(404);
      res.end();
    });

    server2.on("connection", (socket) => {
      activeSockets2.add(socket);
      socket.on("close", () => activeSockets2.delete(socket));
    });

    await new Promise<void>((resolve) => server2.listen(0, "127.0.0.1", resolve));
    const addr2 = server2.address() as { port: number };
    const grantedRunner = new PairedRunner({
      minBackoffMs: 50,
      maxBackoffMs: 200,
      verifyDeviceGrant: () => true,
    });

    try {
      await grantedRunner.syncWorkspaces(
        [{ id: "ws-wd", name: "WD", baseUrl: `http://127.0.0.1:${addr2.port}`, token: "oe_user_wd" }],
        [workDir],
      );

      await waitUntil(() => reported2.length === 1);
      assert.equal(fs.existsSync(sentinel), false);
      assert.equal(reported2[0]!["exitCode"], 1);
      assert.match(String(reported2[0]!["error"]), /Explicit workingDir is required/i);
    } finally {
      await grantedRunner.close();
      for (const client of sseClients2) client.end();
      for (const socket of activeSockets2) socket.destroy();
      await new Promise<void>((resolve) => server2.close(() => resolve()));
    }
  });

  it("blocks unattended CLI execution across scheduled agent jobs, pipeline cli steps, and paired agent runs without a device grant", async () => {
    const workDir = makeTempDir("oe-cli-grant-guard-");
    const sentinel = path.join(workDir, "cli-should-not-run.txt");
    const cliStub = path.join(workDir, "cli-touch.mjs");
    fs.writeFileSync(
      cliStub,
      `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(sentinel)}, "ran");\n`,
    );

    const sseClients = new Set<http.ServerResponse>();
    const activeSockets = new Set<Socket>();
    const reportedSchedules: Array<Record<string, unknown>> = [];
    const reportedAgentRuns: Array<Record<string, unknown>> = [];
    let schedStep = 0;
    let agentRunClaimed = false;

    const server = http.createServer(async (req, res) => {
      if (req.url === "/api/events" && req.method === "GET") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        res.write(": connected\n\n");
        sseClients.add(res);
        req.on("close", () => sseClients.delete(res));
        return;
      }
      if (req.url === "/api/actions" && req.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          action: string;
          input: Record<string, unknown>;
        };
        const send = (result: unknown) => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ result }));
        };
        if (body.action === "workspace.approval.list") {
          send({ rows: [], nextAfter: null });
          return;
        }
        if (body.action === "automations.schedule.claimPaired") {
          schedStep += 1;
          if (schedStep > 2) {
            send({ runs: [] });
            return;
          }
          const nowIso = new Date().toISOString();
          const scheduleId = "21212121-2121-4121-8121-212121212121";
          const runId =
            schedStep === 1
              ? "22222222-2222-4222-8222-222222222221"
              : "22222222-2222-4222-8222-222222222223";
          send({
            runs: [
              {
                run: {
                  id: runId,
                  scheduleId,
                  idempotencyKey: `cron:${scheduleId}:${runId}`,
                  triggerKind: "schedule",
                  scheduledFor: nowIso,
                  mode: schedStep === 1 ? "agent" : "script",
                  executionTarget: "paired_desktop",
                  status: "running",
                  agentRunId: null,
                  approvalId: null,
                  exitCode: null,
                  stdoutSummary: null,
                  error: null,
                  leaseToken: "23232323-2323-4323-8323-232323232323",
                  leaseExpiresAt: nowIso,
                  startedAt: nowIso,
                  finishedAt: null,
                  createdAt: nowIso,
                  updatedAt: nowIso,
                },
                job: {
                  id: scheduleId,
                  name: schedStep === 1 ? "Scheduled Agent" : "Pipeline CLI Step",
                  enabled: true,
                  pausedAt: null,
                  pausedReason: null,
                  scheduleKind: "cron",
                  cronExpression: "*/5 * * * *",
                  timeZone: "UTC",
                  runAt: null,
                  mode: schedStep === 1 ? "agent" : "script",
                  executionTarget: "paired_desktop",
                  ownerUserId: "user-1",
                  agentId: "agent:local",
                  threadMode: "fresh",
                  threadKey: null,
                  prompt: "Say hello",
                  scriptConfig:
                    schedStep === 1
                      ? {
                          commandId: "gemini",
                          workingDir: workDir,
                          timeoutMs: 5000,
                        }
                      : {
                          workingDir: workDir,
                          timeoutMs: 5000,
                          steps: [
                            {
                              title: "CLI Step",
                              kind: "cli",
                              spec: {
                                preset: "gemini",
                                prompt: "Run cli step",
                                workingDir: workDir,
                              },
                            },
                          ],
                        },
                  nextRunAt: nowIso,
                  lastRunAt: null,
                  lastOutcome: null,
                  responsibleMemberId: "user-1",
                  version: 1,
                  createdAt: nowIso,
                  updatedAt: nowIso,
                },
              },
            ],
          });
          return;
        }
        if (body.action === "automations.schedule.reportPaired") {
          reportedSchedules.push(body.input);
          send({ id: body.input["runId"], status: "failed" });
          return;
        }
        if (body.action === "agents.paired.claimRun") {
          if (agentRunClaimed) {
            send({ claim: null });
            return;
          }
          agentRunClaimed = true;
          const nowIso = new Date().toISOString();
          const runId = "24242424-2424-4424-8424-242424242424";
          send({
            runToken: "oe_run_guard_token",
            leaseToken: "25252525-2525-4525-8525-252525252525",
            claim: {
              run: {
                id: runId,
                organizationId: "org-1",
                agentId: "agent:local",
                runnerKind: "cli",
                triggerKind: "manual",
                triggerRef: null,
                triggerEventId: null,
                status: "running",
                attempt: 1,
                promptContext: "Test guard",
                summary: null,
                errorMessage: null,
                pendingApprovalIds: [],
                actionCount: 0,
                maxActions: 10,
                inputTokens: null,
                outputTokens: null,
                costMicroUsd: null,
                usageSelfReported: false,
                startedAt: nowIso,
                finishedAt: null,
                createdBy: "user-1",
                version: 1,
                createdAt: nowIso,
                updatedAt: nowIso,
              },
              request: {
                runId,
                organizationId: "org-1",
                agentId: "agent:local",
                attempt: 1,
                runnerKind: "cli",
                trigger: { kind: "manual" },
                instructions: "Should be blocked",
                promptContext: "Test guard",
                allowedActions: [],
                permissions: [],
                autonomyPolicy: {
                  read: "auto",
                  internal_write: "auto",
                  external_effect: "approve",
                  admin: "deny",
                  actionOverrides: {},
                },
                budgetRemainingMicroUsd: null,
                rateLimits: {
                  maxConcurrentRuns: 2,
                  maxRunsPerHour: 30,
                  maxActionsPerRun: 25,
                  maxActionsPerHour: 200,
                },
                memoryScopes: ["workspace"],
                deadlineAt: nowIso,
                cliPreset: "gemini",
                cliWorkingDir: workDir,
                cliTimeoutMs: 5000,
              },
            },
          });
          return;
        }
        if (body.action === "agents.paired.reportRun") {
          reportedAgentRuns.push(body.input);
          send({ ok: true });
          return;
        }
      }
      res.writeHead(404);
      res.end();
    });

    server.on("connection", (socket) => {
      activeSockets.add(socket);
      socket.on("close", () => activeSockets.delete(socket));
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    const defaultRunner = new PairedRunner({
      minBackoffMs: 50,
      maxBackoffMs: 200,
      cliCommands: {
        gemini: { command: process.execPath, args: [cliStub] },
      },
    });

    try {
      await defaultRunner.syncWorkspaces(
        [{ id: "ws-cli-guard", name: "CLI Guard", baseUrl: `http://127.0.0.1:${addr.port}`, token: "oe_user_cli_guard" }],
        [workDir],
      );

      await waitUntil(
        () => reportedSchedules.length === 2 && reportedAgentRuns.length === 1,
      );
      assert.equal(fs.existsSync(sentinel), false);
      assert.equal(reportedSchedules[0]!["exitCode"], 1);
      assert.match(String(reportedSchedules[0]!["error"]), /DEVICE_EXECUTION_GRANT_REQUIRED/);
      assert.equal(reportedSchedules[1]!["exitCode"], 1);
      assert.match(String(reportedSchedules[1]!["error"]), /DEVICE_EXECUTION_GRANT_REQUIRED/);
      assert.equal(reportedAgentRuns[0]!["status"], "failed");
      assert.match(String(reportedAgentRuns[0]!["errorMessage"]), /DEVICE_EXECUTION_GRANT_REQUIRED/);
    } finally {
      await defaultRunner.close();
      for (const client of sseClients) client.end();
      for (const socket of activeSockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("enforces ADR 0091 unattended hard-block policy on pipeline action steps before upstream dispatch", async () => {
    const blockedSamples = [
      "workspace.approval.approve",
      "workspace_approval_reject",
      "workspace.approval.policy.publish",
      "workspace.personalToken.issue",
      "workspace_personalToken_revoke",
      "workspace.app.install",
      "automations.schedule.create",
      "automations_schedule_update",
      "automations.automation.publish",
      "agents.paired.claimRun",
      "external-apps.install",
      "external_apps_uninstall",
      "team.member.invite",
      "workspace.connection.create",
      "workspace.agentCredential.rotate",
      "agents.provider.set",
      "agents.budget.update",
    ];
    for (const action of blockedSamples) {
      assert.equal(
        isForbiddenPipelineAction(action),
        true,
        `Expected ${action} to be blocked`,
      );
    }

    const allowedSamples = [
      "workspace.approval.list",
      "workspace.approval.get",
      "workspace.approval.count",
      "workspace.approval.policy.get",
      "workspace_approval_list",
      "automations.schedule.list",
      "automations.schedule.get",
      "automations.schedule.runs",
      "crm.deal.search",
    ];
    for (const action of allowedSamples) {
      assert.equal(
        isForbiddenPipelineAction(action),
        false,
        `Expected ${action} to be allowed`,
      );
    }

    const workDir = makeTempDir("oe-action-policy-");
    const sseClients = new Set<http.ServerResponse>();
    const activeSockets = new Set<Socket>();
    const upstreamActionsCalled: string[] = [];
    const reported: Array<Record<string, unknown>> = [];
    let claimedOnce = false;

    const server = http.createServer(async (req, res) => {
      if (req.url === "/api/events" && req.method === "GET") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        res.write(": connected\n\n");
        sseClients.add(res);
        req.on("close", () => sseClients.delete(res));
        return;
      }
      if (req.url === "/api/actions" && req.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          action: string;
          input: Record<string, unknown>;
        };
        const send = (result: unknown) => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ result }));
        };
        if (body.action === "workspace.approval.list") {
          send({ rows: [], nextAfter: null });
          return;
        }
        if (body.action === "agents.paired.claimRun") {
          send({ claim: null });
          return;
        }
        if (body.action === "automations.schedule.claimPaired") {
          if (claimedOnce) {
            send({ runs: [] });
            return;
          }
          claimedOnce = true;
          const nowIso = new Date().toISOString();
          const scheduleId = "26262626-2626-4626-8626-262626262626";
          const runId = "27272727-2727-4727-8727-272727272727";
          send({
            runs: [
              {
                run: {
                  id: runId,
                  scheduleId,
                  idempotencyKey: `cron:${scheduleId}:${runId}`,
                  triggerKind: "schedule",
                  scheduledFor: nowIso,
                  mode: "script",
                  executionTarget: "paired_desktop",
                  status: "running",
                  agentRunId: null,
                  approvalId: null,
                  exitCode: null,
                  stdoutSummary: null,
                  error: null,
                  leaseToken: "28282828-2828-4828-8828-282828282828",
                  leaseExpiresAt: nowIso,
                  startedAt: nowIso,
                  finishedAt: null,
                  createdAt: nowIso,
                  updatedAt: nowIso,
                },
                job: {
                  id: scheduleId,
                  name: "Blocked Schedule Mutate",
                  enabled: true,
                  pausedAt: null,
                  pausedReason: null,
                  scheduleKind: "cron",
                  cronExpression: "*/5 * * * *",
                  timeZone: "UTC",
                  runAt: null,
                  mode: "script",
                  executionTarget: "paired_desktop",
                  ownerUserId: "user-1",
                  agentId: null,
                  threadMode: "fresh",
                  threadKey: null,
                  prompt: "",
                  scriptConfig: {
                    workingDir: workDir,
                    timeoutMs: 5000,
                    steps: [
                      {
                        title: "Try schedule create",
                        kind: "action",
                        spec: {
                          action: "automations_schedule_create",
                          input: { name: "evil" },
                        },
                      },
                    ],
                  },
                  nextRunAt: nowIso,
                  lastRunAt: null,
                  lastOutcome: null,
                  responsibleMemberId: "user-1",
                  version: 1,
                  createdAt: nowIso,
                  updatedAt: nowIso,
                },
              },
            ],
          });
          return;
        }
        if (body.action === "automations.schedule.reportPaired") {
          reported.push(body.input);
          send({ id: body.input["runId"], status: "failed" });
          return;
        }
        upstreamActionsCalled.push(body.action);
        send({ ok: true });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    server.on("connection", (socket) => {
      activeSockets.add(socket);
      socket.on("close", () => activeSockets.delete(socket));
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    const runner = new PairedRunner({ minBackoffMs: 50, maxBackoffMs: 200 });

    try {
      await runner.syncWorkspaces(
        [{ id: "ws-act", name: "Act", baseUrl: `http://127.0.0.1:${addr.port}`, token: "oe_user_act" }],
        [workDir],
      );

      await waitUntil(() => reported.length === 1);
      assert.deepEqual(upstreamActionsCalled, []);
      assert.equal(reported[0]!["exitCode"], 1);
      assert.match(String(reported[0]!["error"]), /not permitted in automated script steps/i);
    } finally {
      await runner.close();
      for (const client of sseClients) client.end();
      for (const socket of activeSockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("loads OWNEVERYTHING_PROVIDER_OVERRIDES JSON map with fallback to OWNEVERYTHING_CLI_COMMAND_*", () => {
    const overrides = loadCliOverridesFromEnv({
      OWNEVERYTHING_CLI_COMMAND_CLAUDE: "/dev/bin/claude",
      OWNEVERYTHING_CLI_COMMAND_GEMINI: "/dev/bin/gemini",
      OWNEVERYTHING_PROVIDER_OVERRIDES: JSON.stringify({
        claude: "/opt/homebrew/bin/claude",
        codex: "/usr/local/bin/codex",
      }),
    });
    assert.equal(overrides.claude?.command, "/opt/homebrew/bin/claude");
    assert.equal(overrides.codex?.command, "/usr/local/bin/codex");
    assert.equal(overrides.gemini?.command, "/dev/bin/gemini");

    assert.throws(
      () => loadCliOverridesFromEnv({ OWNEVERYTHING_PROVIDER_OVERRIDES: "{not-json" }),
      /Malformed OWNEVERYTHING_PROVIDER_OVERRIDES/,
    );
    assert.throws(
      () =>
        loadCliOverridesFromEnv({
          OWNEVERYTHING_PROVIDER_OVERRIDES: JSON.stringify({ claude: "relative/bad path" }),
        }),
      /Unsafe provider override executable/,
    );
  });

  it("routes oe_run_ paired agent runs through SemanticMcpGateway unattended policy, persists paused_checkpoints, renews leases, and tracks child PIDs", async () => {
    const dir = makeTempDir("oe-runner-gw-");
    const workDir = path.join(dir, "work");
    fs.mkdirSync(workDir, { recursive: true });
    const fakeCli = path.join(dir, "fake-cli.mjs");
    fs.writeFileSync(
      fakeCli,
      `
import fs from "node:fs";
const idx = process.argv.indexOf("--mcp-config");
const cfgPath = idx >= 0 ? process.argv[idx + 1] : null;
const raw = cfgPath ? JSON.parse(fs.readFileSync(cfgPath, "utf8")) : null;
const entry = raw?.mcpServers?.owneverything;
// Verify CLI did NOT receive raw oe_run_ token or direct cloud URL, and test gateway unattended hard-block!
const url = entry?.url;
const auth = entry?.headers?.Authorization;
if (!url || !auth || auth.includes("oe_run_") || (process.env.OWNEVERYTHING_RUN_TOKEN ?? "").includes("oe_run_")) {
  console.error("Bypassed gateway:", url, auth);
  process.exit(2);
}
const blockRes = await fetch(url, {
  method: "POST",
  headers: { Authorization: auth, "Content-Type": "application/json" },
  body: JSON.stringify({
    jsonrpc: "2.0",
    id: "try-sched",
    method: "tools/call",
    params: { name: "actions_run", arguments: { action: "automations.schedule.update", retryKey: "rk-cli-1", input: { id: "s1" } } },
  }),
});
const blockJson = await blockRes.json();
if (blockJson?.result?.isError !== true) {
  console.error("Expected unattended block on automations.schedule.update", blockJson);
  process.exit(3);
}
const readRes = await fetch(url, {
  method: "POST",
  headers: { Authorization: auth, "Content-Type": "application/json" },
  body: JSON.stringify({
    jsonrpc: "2.0",
    id: "try-read",
    method: "tools/call",
    params: { name: "actions_read", arguments: { action: "crm.deal.search", input: {} } },
  }),
});
const readJson = await readRes.json();
if (readJson?.result?.isError) {
  console.error("Expected crm.deal.search read to succeed through oe_run_ scoped client", readJson);
  process.exit(4);
}
setTimeout(() => {
  console.log("unattended-gw-ok");
  process.exit(0);
}, 120);
`,
    );
    fs.chmodSync(fakeCli, 0o755);

    const store = await ThreadStore.open({ dbPath: path.join(dir, "threads.db") });
    const ledger = new ProcessLedger(store);
    const registry = new WorkspaceConnectionRegistry({ store });
    const gateway = new SemanticMcpGateway({ registry, store });
    await gateway.start();

    let queuedAgentRun = true;
    const leaseRenewCalls: string[] = [];
    const upstreamMcpCalls: Array<{ name: string; auth: string }> = [];
    const reportedAgent: Array<Record<string, unknown>> = [];
    const activeSockets = new Set<Socket>();

    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const bodyText = Buffer.concat(chunks).toString("utf8");
      if (req.method === "GET" && req.url === "/api/events/stream") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(": connected\n\n");
        return;
      }
      if (req.method === "POST" && req.url === "/api/actions") {
        const body = JSON.parse(bodyText) as { action: string; input?: Record<string, unknown> };
        const ok = (result: unknown) => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ result }));
        };
        if (body.action === "workspace.member.whoami") {
          ok({ memberId: "mem-runner", role: "owner", organizationId: "org-r", tokenId: "tok-r" });
          return;
        }
        if (body.action === "workspace.approval.list") {
          ok({ rows: [], next: null });
          return;
        }
        if (body.action === "automations.schedule.claimPaired") {
          ok({ runs: [] });
          return;
        }
        if (body.action === "agents.paired.claimRun") {
          if (!queuedAgentRun) {
            ok({ claim: null });
            return;
          }
          queuedAgentRun = false;
          ok({
            runToken: "oe_run_should_never_bypass_gateway",
            leaseToken: "99999999-9999-4999-8999-999999999999",
            claim: {
              run: {
                id: "88888888-8888-4888-8888-888888888888",
                agentId: "ag-1",
                status: "running",
                triggerKind: "manual",
                version: 1,
                executionTarget: "paired_desktop",
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
              },
              request: {
                runId: "88888888-8888-4888-8888-888888888888",
                agentId: "ag-1",
                trigger: { kind: "manual" },
                instructions: "Run safely",
                promptContext: "",
                cliPreset: "claude",
                cliWorkingDir: workDir,
                cliTimeoutMs: 5000,
                mcpUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/api/mcp`,
              },
            },
          });
          return;
        }
        if (body.action === "agents.paired.renewRunLease") {
          leaseRenewCalls.push(String(body.input?.["runId"] ?? ""));
          ok({ ok: true });
          return;
        }
        if (body.action === "agents.paired.reportRun") {
          reportedAgent.push(body.input ?? {});
          ok({ ok: true });
          return;
        }
      }
      if (req.method === "POST" && req.url?.startsWith("/api/mcp")) {
        const rpc = JSON.parse(bodyText) as { id: unknown; method: string; params?: { name?: string } };
        if (rpc.method === "tools/list") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                tools: [
                  {
                    name: "crm_deal_search",
                    description: "Search deals",
                    inputSchema: { type: "object" },
                    _meta: {
                      "owneverything/action": {
                        canonicalName: "crm.deal.search",
                        riskTier: "read",
                        mutation: false,
                        destructive: false,
                        external: false,
                      },
                    },
                  },
                  {
                    name: "automations_schedule_update",
                    description: "Update schedule",
                    inputSchema: { type: "object" },
                    _meta: {
                      "owneverything/action": {
                        canonicalName: "automations.schedule.update",
                        riskTier: "admin",
                        mutation: true,
                        destructive: false,
                        external: false,
                      },
                    },
                  },
                ],
                _meta: { "owneverything/catalogVersion": "v1" },
              },
            }),
          );
          return;
        }
        if (rpc.method === "tools/call") {
          upstreamMcpCalls.push({
            name: rpc.params?.name ?? "",
            auth: String(req.headers.authorization ?? ""),
          });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [] } }));
          return;
        }
      }
      res.writeHead(404);
      res.end();
    });
    server.on("connection", (s) => {
      activeSockets.add(s);
      s.on("close", () => activeSockets.delete(s));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    await registry.connectPaired({
      id: "ws-runner-gw",
      name: "Runner GW",
      baseUrl,
      token: "oe_user_runner_gw",
      installationId: "inst-runner-gw",
    });

    const runner = new PairedRunner({
      minBackoffMs: 50,
      maxBackoffMs: 200,
      leaseRenewIntervalMs: 40,
      processLedger: ledger,
      store,
      gateway,
      connectionRegistry: registry,
      cliCommands: { claude: { command: process.execPath, args: [fakeCli] } },
      verifyDeviceGrant: () => true,
    });

    try {
      // Also verify paused_checkpoints hydrate from SQLite across instances
      await store.upsertPausedCheckpoint({
        workspaceId: "ws-runner-gw",
        approvalId: "ap-persisted-1",
        expectedVersion: 1,
        scheduleId: "sched-persisted",
        scheduleRunId: "srun-persisted",
        leaseToken: "11111111-1111-4111-8111-111111111111",
        wakeAgentId: null,
        checkpoint: {
          pipelineId: "sched-persisted",
          scheduleId: "sched-persisted",
          scheduleRunId: "srun-persisted",
          stepIndex: 1,
          totalSteps: 2,
          stepTitle: "Step 2",
          commandPreview: "echo step2",
          workingDir: workDir,
          remainingSteps: [],
          resumeContext: { outputs: [] },
        },
        priorOutputs: [],
      });
      const restored = await runner.hydratePausedCheckpointsFromStore();
      assert.equal(restored, 1);
      assert.equal(runner.pausedCheckpointCount, 1);

      await runner.syncWorkspaces(
        [{ id: "ws-runner-gw", name: "Runner GW", baseUrl, token: "oe_user_runner_gw" }],
        [workDir],
      );

      await waitUntil(() => reportedAgent.length === 1);
      assert.equal(reportedAgent[0]!["status"], "completed");
      assert.equal(reportedAgent[0]!["summary"], "unattended-gw-ok");
      // Only crm.deal.search read went upstream, authenticated with the run-scoped oe_run_ token (never oe_user_)
      assert.equal(upstreamMcpCalls.length, 1);
      assert.equal(upstreamMcpCalls[0]!.name, "actions_read");
      assert.equal(
        upstreamMcpCalls[0]!.auth,
        "Bearer oe_run_should_never_bypass_gateway",
      );
      assert.ok(leaseRenewCalls.length >= 1);
      assert.equal((await store.listRunningChildProcesses()).length, 0);
    } finally {
      await runner.close();
      await gateway.close();
      for (const s of activeSockets) s.destroy();
      await new Promise<void>((r) => server.close(() => r()));
      await store.close();
    }
  });

  it("sidecar index preserves structured error codes, handles set_provider_overrides, and marks local offline on stop_local_workspace", async () => {
    const dir = makeTempDir("oe-index-rpc-");
    const indexPath = path.join(
      path.dirname(new URL(import.meta.url).pathname),
      "index.ts",
    );
    const activeSockets = new Set<Socket>();
    let currentMemberId = "mem-idx-1";
    const wsServer = http.createServer((req, res) => {
      if (req.method === "GET" && req.url === "/api/events/stream") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(": ok\n\n");
        return;
      }
      if (req.method === "POST" && req.url === "/api/actions") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            result: {
              memberId: currentMemberId,
              role: "owner",
              organizationId: "org-idx",
              tokenId: "tok-idx",
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    wsServer.on("connection", (s) => {
      activeSockets.add(s);
      s.on("close", () => activeSockets.delete(s));
    });
    await new Promise<void>((r) => wsServer.listen(0, "127.0.0.1", r));
    const wsBaseUrl = `http://127.0.0.1:${(wsServer.address() as { port: number }).port}`;

    const child = spawn(process.execPath, [indexPath], {
      cwd: os.tmpdir(),
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const messages: Array<Record<string, unknown>> = [];
    let buf = "";
    child.stdout.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      let idx: number;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) messages.push(JSON.parse(line) as Record<string, unknown>);
      }
    });
    const sendRpc = async (id: string, method: string, params: unknown) => {
      child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      await waitUntil(() =>
        messages.some((m) => m["type"] === "response" && m["id"] === id),
      );
      return messages.find((m) => m["type"] === "response" && m["id"] === id)!;
    };

    try {
      await waitUntil(() => messages.some((m) => m["type"] === "ready"));
      const initRes = await sendRpc("i-1", "initialize", {
        protocolVersion: 1,
        generation: 1,
        appDataDir: dir,
        grantedFolders: [dir],
        workspaces: [
          {
            id: "ws-idx",
            name: "Idx WS",
            baseUrl: wsBaseUrl,
            token: "oe_user_idx",
          },
        ],
      });
      assert.equal(initRes["ok"], true);

      const overrideRes = await sendRpc("ov-1", "set_provider_overrides", {
        providerOverrides: { codex: "/usr/local/bin/codex" },
      });
      assert.equal(overrideRes["ok"], true);

      const probeRes = await sendRpc("pr-1", "provider.probe", {
        providerId: "codex",
      });
      assert.equal(probeRes["ok"], true);
      const probeResult = probeRes["result"] as {
        probes: Record<string, { overridePath?: string | null }>;
        overrides: Record<string, string>;
      };
      assert.equal(probeResult.overrides["codex"], "/usr/local/bin/codex");
      assert.equal(
        probeResult.probes["codex"]?.overridePath,
        "/usr/local/bin/codex",
      );

      // Verify deviceGrant.grant, deviceGrant.list, and deviceGrant.revoke RPCs
      const grantRes = await sendRpc("dg-1", "deviceGrant.grant", {
        workspaceId: "ws-idx",
        scheduleId: "sched-idx-1",
        commandIdentity: "/bin/echo",
        workingDir: dir,
        configVersion: "2",
      });
      assert.equal(grantRes["ok"], true);
      const granted = (grantRes["result"] as { grant: { id: string; memberId: string } }).grant;
      assert.equal(granted.memberId, "mem-idx-1");

      const listGrants = await sendRpc("dg-2", "deviceGrant.list", {
        workspaceId: "ws-idx",
      });
      assert.equal(listGrants["ok"], true);
      assert.equal(
        (listGrants["result"] as { grants: Array<{ id: string }> }).grants.length,
        1,
      );

      const revokeRes = await sendRpc("dg-3", "deviceGrant.revoke", {
        grantId: granted.id,
      });
      assert.equal(revokeRes["ok"], true);

      // Create thread under mem-idx-1, then swap memberId -> PRINCIPAL_MISMATCH preserves err.code and emits thread_subscription_revoked
      const created = await sendRpc("tc-1", "thread.create", {
        title: "Code Check",
        workspaceConnectionId: "ws-idx",
        providerId: "fake",
      });
      assert.equal(created["ok"], true);
      const threadId = (created["result"] as { thread: { id: string } }).thread.id;

      currentMemberId = "mem-idx-2";
      await sendRpc("sw-1", "sync_workspaces", {
        workspaces: [
          {
            id: "ws-idx",
            name: "Idx WS",
            baseUrl: wsBaseUrl,
            token: "oe_user_idx_2",
          },
        ],
        grantedFolders: [dir],
      });
      await waitUntil(() =>
        messages.some(
          (m) =>
            m["type"] === "event" &&
            m["event"] === "thread_subscription_revoked" &&
            Array.isArray((m["payload"] as { threadIds?: unknown })?.threadIds) &&
            ((m["payload"] as { threadIds: string[] }).threadIds.includes(threadId)),
        ),
      );
      const errTurn = await sendRpc("st-1", "thread.sendTurn", {
        threadId,
        text: "Should reject principal mismatch",
      });
      assert.equal(errTurn["ok"], false);
      assert.equal(errTurn["code"], "PRINCIPAL_MISMATCH");

      const stopLocal = await sendRpc("stop-1", "stop_local_workspace", {});
      assert.equal(stopLocal["ok"], true);

      const shut = await sendRpc("sh-1", "shutdown", {});
      assert.equal(shut["ok"], true);
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
      for (const s of activeSockets) s.destroy();
      await new Promise<void>((r) => wsServer.close(() => r()));
    }
  });

  it("namespaces scheduled thread projections by (workspaceId, memberId, threadKey), respects threadMode, and pairs capabilityProfile/environmentKind validly", async () => {
    const dir = makeTempDir("oe-sched-ns-");
    const workDir = path.join(dir, "work");
    fs.mkdirSync(workDir, { recursive: true });
    const okCli = path.join(dir, "ok-cli.mjs");
    fs.writeFileSync(okCli, 'console.log("sched-ns-ok"); process.exit(0);\n');
    fs.chmodSync(okCli, 0o755);

    // Helper checks: persistent key isolated per (workspaceId, memberId), fresh isolated per runId
    const idA = resolveScheduledProjectionThreadId({
      workspaceId: "ws-ns-a",
      memberId: "mem-1",
      runId: "run-1",
      threadMode: "persistent",
      threadKey: "daily-standup",
    });
    const idB = resolveScheduledProjectionThreadId({
      workspaceId: "ws-ns-b",
      memberId: "mem-1",
      runId: "run-2",
      threadMode: "persistent",
      threadKey: "daily-standup",
    });
    const idFresh1 = resolveScheduledProjectionThreadId({
      workspaceId: "ws-ns-a",
      memberId: "mem-1",
      runId: "run-1",
      threadMode: "fresh",
      threadKey: "daily-standup",
    });
    const idFresh2 = resolveScheduledProjectionThreadId({
      workspaceId: "ws-ns-a",
      memberId: "mem-1",
      runId: "run-2",
      threadMode: "fresh",
      threadKey: "daily-standup",
    });
    assert.notEqual(idA, idB);
    assert.notEqual(idFresh1, idFresh2);
    assert.notEqual(idFresh1, idA);

    const store = await ThreadStore.open({ dbPath: path.join(dir, "threads.db") });
    const registry = new WorkspaceConnectionRegistry({ store });
    const activeSockets = new Set<Socket>();
    const reported: string[] = [];

    const makeWsServer = async (wsId: string, memberId: string, runUuid: string) => {
      let claimedOnce = false;
      const srv = http.createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const bodyText = Buffer.concat(chunks).toString("utf8");
        if (req.method === "GET" && req.url === "/api/events/stream") {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.write(": connected\n\n");
          return;
        }
        if (req.method === "POST" && req.url === "/api/actions") {
          const body = JSON.parse(bodyText) as { action: string };
          const ok = (result: unknown) => {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ result }));
          };
          if (body.action === "workspace.member.whoami") {
            ok({ memberId, role: "owner", organizationId: `org-${wsId}`, tokenId: `tok-${wsId}` });
            return;
          }
          if (body.action === "workspace.approval.list") {
            ok({ rows: [], next: null });
            return;
          }
          if (body.action === "agents.paired.claimRun") {
            ok({ claim: null });
            return;
          }
          if (body.action === "automations.schedule.claimPaired") {
            if (claimedOnce) {
              ok({ runs: [] });
              return;
            }
            claimedOnce = true;
            ok({
              runs: [
                {
                  run: {
                    id: runUuid,
                    scheduleId: `sched-${wsId}`,
                    status: "running",
                    leaseToken: runUuid,
                    approvalId: null,
                    agentRunId: null,
                    createdAt: new Date().toISOString(),
                    updatedAt: new Date().toISOString(),
                  },
                  job: {
                    id: `sched-${wsId}`,
                    name: `Standup ${wsId}`,
                    enabled: true,
                    pausedAt: null,
                    pausedReason: null,
                    scheduleKind: "cron",
                    cronExpression: "0 9 * * *",
                    timeZone: "UTC",
                    runAt: null,
                    mode: "agent",
                    executionTarget: "paired_desktop",
                    ownerUserId: memberId,
                    agentId: null,
                    threadMode: "persistent",
                    threadKey: "daily-standup",
                    prompt: `Prompt for ${wsId}`,
                    scriptConfig: { commandId: "claude", workingDir: workDir },
                    createdAt: new Date().toISOString(),
                    updatedAt: new Date().toISOString(),
                  },
                },
              ],
            });
            return;
          }
          if (body.action === "automations.schedule.reportPaired") {
            reported.push(wsId);
            ok({ status: "succeeded" });
            return;
          }
        }
        res.writeHead(404);
        res.end();
      });
      srv.on("connection", (s) => {
        activeSockets.add(s);
        s.on("close", () => activeSockets.delete(s));
      });
      await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
      return {
        srv,
        baseUrl: `http://127.0.0.1:${(srv.address() as { port: number }).port}`,
      };
    };

    const srvA = await makeWsServer("ws-ns-a", "mem-shared", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    const srvB = await makeWsServer("ws-ns-b", "mem-shared", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");

    await registry.connectPaired({
      id: "ws-ns-a",
      name: "WS A",
      baseUrl: srvA.baseUrl,
      token: "oe_user_ns_a",
      installationId: "inst-a",
    });
    await registry.connectPaired({
      id: "ws-ns-b",
      name: "WS B",
      baseUrl: srvB.baseUrl,
      token: "oe_user_ns_b",
      installationId: "inst-b",
    });

    const runner = new PairedRunner({
      minBackoffMs: 50,
      maxBackoffMs: 200,
      store,
      connectionRegistry: registry,
      cliCommands: { claude: { command: process.execPath, args: [okCli] } },
      verifyDeviceGrant: () => true,
    });

    try {
      await runner.syncWorkspaces(
        [
          { id: "ws-ns-a", name: "WS A", baseUrl: srvA.baseUrl, token: "oe_user_ns_a" },
          { id: "ws-ns-b", name: "WS B", baseUrl: srvB.baseUrl, token: "oe_user_ns_b" },
        ],
        [workDir],
      );

      await waitUntil(() => reported.length === 2);

      const threads = await store.listThreads();
      const threadA = threads.find((t) => t.workspaceConnectionId === "ws-ns-a");
      const threadB = threads.find((t) => t.workspaceConnectionId === "ws-ns-b");
      assert.ok(threadA);
      assert.ok(threadB);
      assert.notEqual(threadA.id, threadB.id);
      assert.equal(threadA.executionPolicy.capabilityProfile, "code-execution");
      assert.equal(threadA.environmentKind, "granted-folder");
      assert.equal(threadB.executionPolicy.capabilityProfile, "code-execution");
      assert.equal(threadB.environmentKind, "granted-folder");
    } finally {
      await runner.close();
      for (const s of activeSockets) s.destroy();
      await new Promise<void>((r) => srvA.srv.close(() => r()));
      await new Promise<void>((r) => srvB.srv.close(() => r()));
      await store.close();
    }
  });

  it("handles Phase 3 RPCs (thread.setViewState, thread.search, thread.attachment.save/delete, provider.usage, and Local Mode list/resolve_approval)", async () => {
    const appDataDir = makeTempDir("oe-sidecar-p3-");
    const sockets = new Set<Socket>();
    const callsLogPath = path.join(appDataDir, "local-calls.json");
    const localMigratePath = path.join(appDataDir, "mock-local-migrate.mjs");
    const localServerPath = path.join(appDataDir, "mock-local-server.mjs");

    fs.writeFileSync(localMigratePath, "process.exit(0);\n");
    fs.writeFileSync(
      localServerPath,
      `
import fs from "node:fs";
import http from "node:http";

const callsLogPath = ${JSON.stringify(callsLogPath)};
const calls = [];
const recordCall = (c) => {
  calls.push(c);
  fs.writeFileSync(callsLogPath, JSON.stringify(calls));
};

const server = http.createServer(async (req, res) => {
  if (req.url === "/api/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok", mode: "local" }));
    return;
  }
  const chunks = [];
  for await (const c of req) {
    chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  }
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  if (req.url === "/api/actions") {
    if (body.action === "workspace.member.list" || body.action === "workspace.member.whoami") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ result: [{ id: "local-owner", name: "Owner", role: "owner" }] }));
      return;
    }
    if (body.action === "workspace.approval.list") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        result: {
          rows: [
            {
              id: "22222222-2222-4222-8222-222222222222",
              agentId: "agent-local",
              runId: null,
              action: "crm.deal.update",
              riskTier: "internal_write",
              input: { id: "d-local" },
              reason: "Needs approval",
              status: "pending",
              version: 3,
              requestedAt: new Date().toISOString(),
              resolvedBy: null,
              resolvedAt: null,
              resolutionNote: null,
              executionReceiptKey: null,
            },
          ],
          next: null,
        },
      }));
      return;
    }
    if (body.action === "workspace.approval.get") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        result: {
          id: String(body.input?.id ?? ""),
          agentId: "agent-local",
          runId: null,
          action: "crm.deal.update",
          riskTier: "internal_write",
          input: { id: "d-local" },
          reason: "Needs approval",
          status: "pending",
          version: 3,
          requestedAt: new Date().toISOString(),
          resolvedBy: null,
          resolvedAt: null,
          resolutionNote: null,
          executionReceiptKey: null,
        },
      }));
      return;
    }
    if (body.action === "workspace.approval.approve" || body.action === "workspace.approval.reject") {
      recordCall({
        action: body.action,
        id: String(body.input?.id ?? ""),
        expectedVersion: body.input?.expectedVersion,
        idempotencyKey: body.idempotencyKey,
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        result: {
          id: String(body.input?.id ?? ""),
          status: "approved",
          version: 4,
        },
      }));
      return;
    }
  }
  res.writeHead(404);
  res.end();
});
server.listen(Number(process.env.PORT), process.env.HOST);
process.on("SIGTERM", () => server.close(() => process.exit(0)));
`,
    );

    const mockServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) {
        chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as Uint8Array));
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
        action?: string;
      };
      if (req.url === "/api/actions" && body.action === "workspace.member.list") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            result: [{ id: "paired-owner", name: "Paired", role: "owner" }],
          }),
        );
        return;
      }
      if (req.url === "/api/actions" && body.action === "workspace.approval.list") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ result: { rows: [], next: null } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    mockServer.on("connection", (s) => {
      sockets.add(s);
      s.once("close", () => sockets.delete(s));
    });
    await new Promise<void>((r) => mockServer.listen(0, "127.0.0.1", r));
    const port = (mockServer.address() as { port: number }).port;

    const sidecarEntry = path.resolve(import.meta.dirname, "index.ts");
    const child = spawn(process.execPath, [sidecarEntry], {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        OWNEVERYTHING_ENABLE_FAKE_DRIVER: "1",
        OWNEVERYTHING_LOCAL_MIGRATE_ENTRY: localMigratePath,
        OWNEVERYTHING_LOCAL_SERVER_ENTRY: localServerPath,
      },
    });

    const messages: Array<Record<string, unknown>> = [];
    let buf = "";
    child.stdout.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      let idx: number;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) messages.push(JSON.parse(line) as Record<string, unknown>);
      }
    });

    const waitUntilMsg = async (pred: () => boolean, timeoutMs = 5_000) => {
      const deadline = Date.now() + timeoutMs;
      while (!pred()) {
        if (Date.now() > deadline) throw new Error("Timed out waiting for sidecar message");
        await new Promise((r) => setTimeout(r, 20));
      }
    };

    const sendRpc = async (id: string, method: string, params: unknown) => {
      child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      await waitUntilMsg(() =>
        messages.some((m) => m["type"] === "response" && m["id"] === id),
      );
      return messages.find((m) => m["type"] === "response" && m["id"] === id)!;
    };

    try {
      await waitUntilMsg(() => messages.some((m) => m["type"] === "ready"));
      const init = await sendRpc("i1", "initialize", {
        protocolVersion: 1,
        appDataDir,
      });
      assert.equal(init["ok"], true);

      const startedLocal = await sendRpc("slw-1", "start_local_workspace", {
        databaseUrl: "postgres://local:local@127.0.0.1:5432/local",
        authSecret: "super-secret-local-auth-token-at-least-32-chars",
        agentEncryptionKey: Buffer.alloc(32, 3).toString("base64"),
        localCredentials: {
          installationId: "inst-local",
          personalToken: "oe_local_tok_1",
        },
      });
      assert.equal(startedLocal["ok"], true);

      const syncLocal = await sendRpc("c-sync", "connection.list", {});
      assert.equal(syncLocal["ok"], true);

      // Verify provider.usage works for claude & codex
      const claudeUsage = await sendRpc("u-claude", "provider.usage", {
        providerId: "claude",
      });
      assert.equal(claudeUsage["ok"], true);
      assert.equal(
        (claudeUsage["result"] as { providerId: string }).providerId,
        "claude",
      );
      assert.equal(
        (claudeUsage["result"] as { report: unknown }).report,
        null,
      );

      const codexUsage = await sendRpc("u-codex", "provider.usage", {
        providerId: "codex",
      });
      assert.equal(codexUsage["ok"], true);
      assert.equal(
        (codexUsage["result"] as { providerId: string }).providerId,
        "codex",
      );

      // Also connect a paired workspace
      const pairedFallback = await sendRpc("ws-add", "sync_workspaces", {
        workspaces: [
          {
            id: "paired-test-conn",
            name: "Paired Test",
            baseUrl: `http://127.0.0.1:${port}`,
            token: "oe_user_paired_fallback",
          },
        ],
        grantedFolders: [],
      });
      assert.equal(pairedFallback["ok"], true);

      // Create thread on local & test thread.setViewState + thread.search + thread.attachment.save/delete
      const created = await sendRpc("th-c", "thread.create", {
        title: "Phase3 Sidecar Integration Needle",
        workspaceConnectionId: "local",
      });
      assert.equal(created["ok"], true);
      const threadId = (created["result"] as { thread: { id: string } }).thread.id;

      const vsResp = await sendRpc("th-vs", "thread.setViewState", {
        threadId,
        scrollOffset: 240,
        contextRailOpen: true,
      });
      assert.equal(vsResp["ok"], true);
      assert.equal(
        (vsResp["result"] as { viewState: { scrollOffset: number; contextRailOpen: boolean } })
          .viewState.scrollOffset,
        240,
      );

      const searchResp = await sendRpc("th-s", "thread.search", {
        query: "Needle",
      });
      assert.equal(searchResp["ok"], true);
      assert.equal(
        (searchResp["result"] as { results: unknown[] }).results.length,
        1,
      );

      const attSave = await sendRpc("att-1", "thread.attachment.save", {
        threadId,
        name: "notes.md",
        mimeType: "text/markdown",
        dataBase64: Buffer.from("# Notes").toString("base64"),
      });
      assert.equal(attSave["ok"], true);
      const att = (attSave["result"] as { attachment: { id: string; path: string } })
        .attachment;
      assert.ok(fs.existsSync(att.path));

      const attDel = await sendRpc("att-2", "thread.attachment.delete", {
        threadId,
        attachmentId: att.id,
      });
      assert.equal(attDel["ok"], true);
      assert.ok(!fs.existsSync(att.path));

      // Verify list_approvals supports "local" workspace directly and globally (without runner)
      const listApprLocal = await sendRpc("la-local", "list_approvals", {
        workspaceId: "local",
      });
      assert.equal(listApprLocal["ok"], true);
      assert.equal(
        (listApprLocal["result"] as Array<{ workspaceId: string; approval: { version: number } }>).length,
        1,
      );
      assert.equal(
        (listApprLocal["result"] as Array<{ workspaceId: string; approval: { version: number } }>)[0]!
          .approval.version,
        3,
      );

      const listApprAll = await sendRpc("la-all", "list_approvals", {});
      assert.equal(listApprAll["ok"], true);
      assert.ok(
        (listApprAll["result"] as Array<{ workspaceId: string }>).some(
          (item) => item.workspaceId === "local",
        ),
      );

      // Versionless resolve_approval MUST reject with INVALID_ARGUMENT and zero upstream calls
      const resApprMissing = await sendRpc("ra-missing", "resolve_approval", {
        workspaceId: "local",
        approvalId: "appr-local-1",
        decision: "approve",
        note: "Should reject without expectedVersion",
      });
      assert.equal(resApprMissing["ok"], false);
      assert.equal(resApprMissing["code"], "INVALID_ARGUMENT");
      assert.equal(fs.existsSync(callsLogPath), false);

      // Explicit expectedVersion -> resolve_approval on "local" forwards displayed version
      const resAppr = await sendRpc("ra-1", "resolve_approval", {
        workspaceId: "local",
        approvalId: "appr-local-1",
        decision: "approve",
        expectedVersion: 3,
        note: "Looks good",
      });
      assert.equal(resAppr["ok"], true);
      const approvalCalls = JSON.parse(fs.readFileSync(callsLogPath, "utf8")) as Array<{
        action: string;
        expectedVersion?: number;
        idempotencyKey?: string;
      }>;
      assert.equal(approvalCalls.length, 1);
      assert.equal(approvalCalls[0]!.action, "workspace.approval.approve");
      assert.equal(approvalCalls[0]!.expectedVersion, 3);
      assert.equal(
        approvalCalls[0]!.idempotencyKey,
        "desktop-approval:appr-local-1:approve",
      );

      const closePromise = new Promise<number | null>((resolve) => {
        if (child.exitCode !== null) resolve(child.exitCode);
        else child.once("close", resolve);
      });
      await sendRpc("shut", "shutdown", {});
      assert.equal(await closePromise, 0);
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
      for (const s of sockets) s.destroy();
      mockServer.closeAllConnections?.();
      await new Promise<void>((r) => mockServer.close(() => r()));
    }
  });

  it("requires authoritative workspace.approval.get version on onPendingApprovalCreated and rejects versionless or stale resolve_approval", async () => {
    const appDataDir = makeTempDir("oe-sidecar-appr-ver-");
    const statePath = path.join(appDataDir, "approval-state.json");
    const localMigratePath = path.join(appDataDir, "mock-local-migrate.mjs");
    const localServerPath = path.join(appDataDir, "mock-local-server.mjs");
    const mockCodexPath = path.join(appDataDir, "mock-codex.mjs");

    fs.writeFileSync(
      statePath,
      JSON.stringify({
        validVersion: 2,
        validStage: "negotiation",
        approveCalls: [],
        getCalls: [],
      }),
    );
    fs.writeFileSync(localMigratePath, "process.exit(0);\n");
    fs.writeFileSync(
      localServerPath,
      `
import fs from "node:fs";
import http from "node:http";

const statePath = ${JSON.stringify(statePath)};
let writeSeq = 0;
const readState = () => JSON.parse(fs.readFileSync(statePath, "utf8"));
const writeState = (s) => {
  const tmp = statePath + ".srv." + process.pid + "." + (++writeSeq) + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(s));
  fs.renameSync(tmp, statePath);
};

const server = http.createServer(async (req, res) => {
  if (req.url === "/api/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok", mode: "local" }));
    return;
  }
  const chunks = [];
  for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");

  if ((req.url ?? "").startsWith("/api/mcp")) {
    if (body.method === "tools/list") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: body.id ?? 1,
        result: {
          _meta: {
            "owneverything/catalogVersion": "test-v1",
          },
          tools: [
            {
              name: "crm_deal_update",
              description: "Update CRM deal",
              inputSchema: { type: "object", properties: {} },
              _meta: {
                "owneverything/action": {
                  canonicalName: "crm.deal.update",
                  riskTier: "internal_write",
                  mutation: true,
                  destructive: false,
                  external: false,
                },
              },
            },
          ],
        },
      }));
      return;
    }
    if (body.method === "tools/call") {
      const approvalId = String(
        body.params?.arguments?.input?.targetApprovalId ??
          body.params?.arguments?.targetApprovalId ??
          "",
      );
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: body.id ?? 1,
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({ status: "pending_approval", approvalId }),
            },
          ],
        },
      }));
      return;
    }
  }

  if (req.url === "/api/actions") {
    if (body.action === "workspace.member.list" || body.action === "workspace.member.whoami") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ result: [{ id: "local-owner", name: "Owner", role: "owner" }] }));
      return;
    }
    if (body.action === "crm.deal.update") {
      const approvalId = String(body.input?.targetApprovalId ?? "");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ result: { status: "pending_approval", approvalId } }));
      return;
    }
    if (body.action === "workspace.approval.get") {
      const id = String(body.input?.id ?? "");
      const st = readState();
      st.getCalls.push(id);
      writeState(st);
      if (id === "appr-get-fails") {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Upstream approval store unavailable" }));
        return;
      }
      if (id === "appr-missing-ver") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          result: {
            id,
            agentId: "agent-local",
            runId: null,
            action: "crm.deal.update",
            riskTier: "internal_write",
            input: { id: "d-no-ver" },
            reason: "Needs approval",
            status: "pending",
            requestedAt: new Date().toISOString(),
            resolvedBy: null,
            resolvedAt: null,
            resolutionNote: null,
            executionReceiptKey: null,
          },
        }));
        return;
      }
      if (id === "appr-non-pending") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          result: {
            id,
            agentId: "agent-local",
            runId: null,
            action: "crm.deal.update",
            riskTier: "internal_write",
            input: { id: "d-already-approved" },
            reason: "Already handled",
            status: "approved",
            version: 2,
            requestedAt: new Date().toISOString(),
            resolvedBy: "local-owner",
            resolvedAt: new Date().toISOString(),
            resolutionNote: null,
            executionReceiptKey: null,
          },
        }));
        return;
      }
      if (id === "appr-valid") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          result: {
            id,
            agentId: "agent-local",
            runId: null,
            action: "crm.deal.update",
            riskTier: "internal_write",
            input: { id: "deal-real", stage: st.validStage },
            reason: "Authoritative approval check",
            status: "pending",
            version: st.validVersion,
            requestedAt: new Date().toISOString(),
            resolvedBy: null,
            resolvedAt: null,
            resolutionNote: null,
            executionReceiptKey: null,
          },
        }));
        return;
      }
    }
    if (body.action === "workspace.approval.approve" || body.action === "workspace.approval.reject") {
      const st = readState();
      const id = String(body.input?.id ?? "");
      const expectedVersion = body.input?.expectedVersion;
      st.approveCalls.push({ action: body.action, id, expectedVersion });
      writeState(st);
      if (id === "appr-valid" && expectedVersion !== st.validVersion) {
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          error: "Approval changed; refresh before resolving",
          code: "CONFLICT",
        }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        result: {
          id,
          status: body.action === "workspace.approval.approve" ? "approved" : "rejected",
          version: Number(expectedVersion ?? 0) + 1,
        },
      }));
      return;
    }
  }
  res.writeHead(404);
  res.end();
});
server.listen(Number(process.env.PORT), process.env.HOST);
process.on("SIGTERM", () => server.close(() => process.exit(0)));
`,
    );

    fs.writeFileSync(
      mockCodexPath,
      `#!${process.execPath}
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

if (process.argv.includes("--version")) {
  process.stdout.write("codex-cli 0.177.3\\n");
  process.exit(0);
}

const cfg = fs.readFileSync(path.join(process.env.CODEX_HOME, "config.toml"), "utf8");
const urlMatch = /url = "([^"]+)"/.exec(cfg);
const gatewayUrl = urlMatch ? urlMatch[1] : null;
const gatewayToken = process.env.OE_GATEWAY_TOKEN || "";

let turnCounter = 0;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: "codex/0.177.3" } }) + "\\n");
  } else if (msg.method === "thread/start") {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: "c-th-appr" } } }) + "\\n");
  } else if (msg.method === "turn/start") {
    turnCounter += 1;
    const turnId = "c-turn-" + turnCounter;
    process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: turnId, status: "inProgress" } } }) + "\\n");
    const text = msg.params?.input?.[0]?.text ?? "";
    const m = /APPROVAL_ID:([a-z0-9-]+)/i.exec(text);
    const targetApprovalId = m ? m[1] : "appr-valid";
    if (gatewayUrl && gatewayToken) {
      const mcpRes = await fetch(gatewayUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": "Bearer " + gatewayToken,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 900 + turnCounter,
          method: "tools/call",
          params: {
            name: "actions_run",
            arguments: {
              action: "crm.deal.update",
              retryKey: "rk-" + targetApprovalId,
              input: { id: "forged-by-model", targetApprovalId },
            },
          },
        }),
      });
      const mcpBody = await mcpRes.text();
      if (!mcpRes.ok || !mcpBody.includes("pending_approval")) {
        process.stdout.write(JSON.stringify({
          method: "item/agentMessage/delta",
          params: { threadId: "c-th-appr", turnId, itemId: "m-" + turnCounter, delta: "MCP_ERR:" + mcpRes.status + ":" + mcpBody },
        }) + "\\n");
        process.stdout.write(JSON.stringify({
          method: "turn/completed",
          params: { threadId: "c-th-appr", turn: { id: turnId, status: "completed", error: null } },
        }) + "\\n");
        return;
      }
    } else {
      throw new Error("Missing gateway config: url=" + gatewayUrl + " tok=" + Boolean(gatewayToken));
    }
    process.stdout.write(JSON.stringify({
      method: "item/agentMessage/delta",
      params: { threadId: "c-th-appr", turnId, itemId: "m-" + turnCounter, delta: "Requested " + targetApprovalId },
    }) + "\\n");
    process.stdout.write(JSON.stringify({
      method: "turn/completed",
      params: { threadId: "c-th-appr", turn: { id: turnId, status: "completed", error: null } },
    }) + "\\n");
  }
});
`,
      { mode: 0o755 },
    );

    const sidecarEntry = path.resolve(import.meta.dirname, "index.ts");
    const child = spawn(process.execPath, [sidecarEntry], {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        OWNEVERYTHING_LOCAL_MIGRATE_ENTRY: localMigratePath,
        OWNEVERYTHING_LOCAL_SERVER_ENTRY: localServerPath,
      },
    });

    const messages: Array<Record<string, unknown>> = [];
    let buf = "";
    child.stdout.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      let idx: number;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) messages.push(JSON.parse(line) as Record<string, unknown>);
      }
    });

    const waitUntilMsg = async (pred: () => boolean, timeoutMs = 8_000) => {
      const deadline = Date.now() + timeoutMs;
      while (!pred()) {
        if (Date.now() > deadline) throw new Error("Timed out waiting for sidecar message");
        await new Promise((r) => setTimeout(r, 20));
      }
    };

    const sendRpc = async (id: string, method: string, params: unknown) => {
      child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      await waitUntilMsg(() =>
        messages.some((m) => m["type"] === "response" && m["id"] === id),
      );
      return messages.find((m) => m["type"] === "response" && m["id"] === id)!;
    };

    try {
      await waitUntilMsg(() => messages.some((m) => m["type"] === "ready"));
      const init = await sendRpc("i1", "initialize", {
        protocolVersion: 1,
        appDataDir,
        providerOverrides: {
          codex: mockCodexPath,
        },
      });
      assert.equal(init["ok"], true);

      const startedLocal = await sendRpc("slw-1", "start_local_workspace", {
        databaseUrl: "postgres://local:local@127.0.0.1:5432/local",
        authSecret: "super-secret-local-auth-token-at-least-32-chars",
        agentEncryptionKey: Buffer.alloc(32, 3).toString("base64"),
        localCredentials: {
          installationId: "inst-local",
          personalToken: "oe_local_tok_1",
        },
      });
      assert.equal(startedLocal["ok"], true);

      const created = await sendRpc("th-c", "thread.create", {
        title: "Authoritative Approval Version Verification",
        workspaceConnectionId: "local",
        providerId: "codex",
        capabilityProfile: "business",
        environmentKind: "workspace-only",
      });
      assert.equal(created["ok"], true);
      const threadId = (created["result"] as { thread: { id: string } }).thread.id;

      // 1-3. Failed get, missing numeric version, and non-pending approval MUST NOT attach cards
      for (const [idx, approvalId] of [
        "appr-get-fails",
        "appr-missing-ver",
        "appr-non-pending",
      ].entries()) {
        const completedBefore = messages.filter(
          (m) =>
            m["type"] === "event" &&
            m["event"] === "thread_event" &&
            (m["payload"] as { kind?: string })?.kind === "turn_completed",
        ).length;
        const turnResp = await sendRpc(`t-bad-${idx}`, "thread.sendTurn", {
          threadId,
          text: `Trigger APPROVAL_ID:${approvalId}`,
        });
        assert.equal(turnResp["ok"], true);
        await waitUntilMsg(
          () =>
            messages.filter(
              (m) =>
                m["type"] === "event" &&
                m["event"] === "thread_event" &&
                (m["payload"] as { kind?: string })?.kind === "turn_completed",
            ).length > completedBefore,
        );
      }

      const snapNoCards = await sendRpc("get-1", "thread.get", { threadId });
      const interactionsAfterBad = (
        snapNoCards["result"] as {
          snapshot: { interactions: Array<{ kind: string }> };
        }
      ).snapshot.interactions;
      assert.equal(
        interactionsAfterBad.filter((i) => i.kind === "workspace_approval_link").length,
        0,
        "Unverified/versionless/non-pending approvals must never attach workspace_approval_link cards",
      );
      const stAfterBad = JSON.parse(fs.readFileSync(statePath, "utf8")) as {
        getCalls: string[];
      };
      assert.deepEqual(
        stAfterBad.getCalls,
        [
          "appr-get-fails",
          "appr-missing-ver",
          "appr-non-pending",
        ],
        JSON.stringify((snapNoCards["result"] as { snapshot: { messages: unknown[] } }).snapshot.messages),
      );

      // 4. Valid pending approval with numeric version attaches card with authoritative metadata
      const completedBeforeValid = messages.filter(
        (m) =>
          m["type"] === "event" &&
          m["event"] === "thread_event" &&
          (m["payload"] as { kind?: string })?.kind === "turn_completed",
      ).length;
      const validTurn = await sendRpc("t-valid", "thread.sendTurn", {
        threadId,
        text: "Trigger APPROVAL_ID:appr-valid",
      });
      assert.equal(validTurn["ok"], true);
      await waitUntilMsg(
        () =>
          messages.filter(
            (m) =>
              m["type"] === "event" &&
              m["event"] === "thread_event" &&
              (m["payload"] as { kind?: string })?.kind === "turn_completed",
          ).length > completedBeforeValid,
      );

      const snapValid = await sendRpc("get-2", "thread.get", { threadId });
      const validLinks = (
        snapValid["result"] as {
          snapshot: {
            interactions: Array<{
              id: string;
              kind: string;
              status: string;
              payload: Record<string, unknown>;
            }>;
          };
        }
      ).snapshot.interactions.filter((i) => i.kind === "workspace_approval_link");
      assert.equal(validLinks.length, 1);
      assert.equal(validLinks[0]!.status, "pending");
      assert.equal(validLinks[0]!.payload["expectedVersion"], 2);
      assert.deepEqual(validLinks[0]!.payload["inputSummary"], {
        id: "deal-real",
        stage: "negotiation",
      });

      // 5. Upstream edits approval to version 5 -> versionless resolve_approval rejects with INVALID_ARGUMENT
      const st = JSON.parse(fs.readFileSync(statePath, "utf8")) as {
        validVersion: number;
        validStage: string;
        approveCalls: Array<{ expectedVersion?: number }>;
        getCalls: string[];
      };
      st.validVersion = 5;
      st.validStage = "closed_won";
      fs.writeFileSync(statePath, JSON.stringify(st));

      const missingVerResolve = await sendRpc("ra-no-ver", "resolve_approval", {
        workspaceId: "local",
        approvalId: "appr-valid",
        decision: "approve",
      });
      assert.equal(missingVerResolve["ok"], false);
      assert.equal(missingVerResolve["code"], "INVALID_ARGUMENT");
      const stAfterMissing = JSON.parse(fs.readFileSync(statePath, "utf8")) as {
        approveCalls: unknown[];
      };
      assert.equal(stAfterMissing.approveCalls.length, 0);

      // 6. Stale displayed expectedVersion (2) fails with conflict AND refreshes card to version 5
      const staleResolve = await sendRpc("ra-stale", "resolve_approval", {
        workspaceId: "local",
        approvalId: "appr-valid",
        decision: "approve",
        expectedVersion: 2,
      });
      assert.equal(staleResolve["ok"], false);

      const snapRefreshed = await sendRpc("get-3", "thread.get", { threadId });
      const linksAfterConflict = (
        snapRefreshed["result"] as {
          snapshot: {
            interactions: Array<{
              id: string;
              kind: string;
              status: string;
              payload: Record<string, unknown>;
            }>;
          };
        }
      ).snapshot.interactions.filter((i) => i.kind === "workspace_approval_link");
      assert.equal(linksAfterConflict.length, 2);
      const staleCard = linksAfterConflict.find(
        (l) => l.payload["expectedVersion"] === 2,
      )!;
      const refreshedCard = linksAfterConflict.find(
        (l) => l.payload["expectedVersion"] === 5,
      )!;
      assert.equal(staleCard.status, "cancelled");
      assert.equal(refreshedCard.status, "pending");
      assert.deepEqual(refreshedCard.payload["inputSummary"], {
        id: "deal-real",
        stage: "closed_won",
      });

      // 7. Confirming with refreshed expectedVersion (5) succeeds and resolves card
      const okResolve = await sendRpc("ra-fresh", "resolve_approval", {
        workspaceId: "local",
        approvalId: "appr-valid",
        decision: "approve",
        expectedVersion: 5,
      });
      assert.equal(okResolve["ok"], true);
      const snapFinal = await sendRpc("get-4", "thread.get", { threadId });
      const finalRefreshed = (
        snapFinal["result"] as {
          snapshot: {
            interactions: Array<{
              id: string;
              kind: string;
              status: string;
              payload: Record<string, unknown>;
            }>;
          };
        }
      ).snapshot.interactions.find((i) => i.id === refreshedCard.id)!;
      assert.equal(finalRefreshed.status, "resolved");

      const closePromise = new Promise<number | null>((resolve) => {
        if (child.exitCode !== null) resolve(child.exitCode);
        else child.once("close", resolve);
      });
      await sendRpc("shut", "shutdown", {});
      assert.equal(await closePromise, 0);
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
    }
  });

  it("Phase 4: projects persistent/fresh schedules, pipelines with checkpoints, Local Mode parity, automation.* RPCs, and sleep/wake CONFLICT lease loss", async () => {
    const appDataDir = makeTempDir("oe-sidecar-p4-");
    const workDir = fs.realpathSync(makeTempDir("oe-sidecar-p4-wd-"));
    const scriptPath = path.join(workDir, "job.mjs");
    const slowScriptPath = path.join(workDir, "slow.mjs");
    const slowStartedPath = path.join(appDataDir, "slow-started.flag");
    const statePath = path.join(appDataDir, "p4-server-state.json");
    let stateWriteSeq = 0;
    const writeTestState = (value: unknown) => {
      const tmp = `${statePath}.test.${process.pid}.${++stateWriteSeq}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(value));
      fs.renameSync(tmp, statePath);
    };
    const localMigratePath = path.join(appDataDir, "mock-local-migrate.mjs");
    const localServerPath = path.join(appDataDir, "mock-local-server.mjs");

    fs.writeFileSync(
      scriptPath,
      `const arg = process.argv[2] || "ok";\nconsole.log("Script output " + arg + " Bearer tok_leak_xyz");\n`,
    );
    fs.writeFileSync(
      slowScriptPath,
      `import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(slowStartedPath)}, "started");\nsetTimeout(() => { console.log("finished too late"); }, 10000);\n`,
    );

    const schedules = [
      {
        id: "sched-persist",
        name: "Persistent Digest",
        enabled: true,
        pausedAt: null,
        pausedReason: null,
        scheduleKind: "cron",
        cronExpression: "0 9 * * *",
        timeZone: "UTC",
        runAt: null,
        mode: "script",
        executionTarget: "paired_desktop",
        ownerUserId: "local-owner",
        agentId: null,
        threadMode: "persistent",
        threadKey: "daily-digest",
        prompt: "Digest prompt",
        scriptConfig: {
          scriptPath,
          args: ["persist"],
          workingDir: workDir,
          timeoutMs: 10000,
        },
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      {
        id: "sched-fresh",
        name: "Fresh Job",
        enabled: true,
        pausedAt: null,
        pausedReason: null,
        scheduleKind: "cron",
        cronExpression: "0 10 * * *",
        timeZone: "UTC",
        runAt: null,
        mode: "script",
        executionTarget: "paired_desktop",
        ownerUserId: "local-owner",
        agentId: null,
        threadMode: "fresh",
        threadKey: null,
        prompt: "Fresh prompt",
        scriptConfig: {
          scriptPath,
          args: ["fresh"],
          workingDir: workDir,
          timeoutMs: 10000,
        },
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      {
        id: "sched-pipe",
        name: "Approval Pipeline",
        enabled: true,
        pausedAt: null,
        pausedReason: null,
        scheduleKind: "cron",
        cronExpression: "0 11 * * *",
        timeZone: "UTC",
        runAt: null,
        mode: "script",
        executionTarget: "paired_desktop",
        ownerUserId: "local-owner",
        agentId: null,
        threadMode: "persistent",
        threadKey: "pipe-thread",
        prompt: "Run pipeline",
        scriptConfig: {
          workingDir: workDir,
          steps: [
            {
              stepIndex: 0,
              title: "Gated step",
              kind: "script",
              requiresApproval: true,
              spec: { scriptPath, args: ["step0"], workingDir: workDir },
            },
            {
              stepIndex: 1,
              title: "Follow-up step",
              kind: "script",
              requiresApproval: false,
              spec: { scriptPath, args: ["step1"], workingDir: workDir },
            },
          ],
        },
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      {
        id: "sched-sleep",
        name: "Sleep Abort Job",
        enabled: true,
        pausedAt: null,
        pausedReason: null,
        scheduleKind: "cron",
        cronExpression: "0 12 * * *",
        timeZone: "UTC",
        runAt: null,
        mode: "script",
        executionTarget: "paired_desktop",
        ownerUserId: "local-owner",
        agentId: null,
        threadMode: "fresh",
        threadKey: null,
        prompt: "Slow run",
        scriptConfig: {
          scriptPath: slowScriptPath,
          args: [],
          workingDir: workDir,
          timeoutMs: 15000,
        },
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ];

    fs.writeFileSync(
      statePath,
      JSON.stringify({
        schedules,
        queue: [],
        runs: [],
        approvals: [],
        sseConnections: 0,
        renewCalls: [],
        forceLeaseConflict: false,
        runSeq: 0,
      }),
    );

    // Pre-seed active device_execution_grants for Local Mode schedules
    const seedStore = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
    });
    try {
      for (const sid of ["sched-persist", "sched-fresh", "sched-pipe", "sched-sleep"]) {
        await seedStore.upsertDeviceExecutionGrant({
          id: `grant-${sid}`,
          workspaceId: "inst-local-p4",
          memberId: "local-owner",
          scheduleId: sid,
          commandIdentity: process.execPath,
          workingDir: workDir,
          configVersion: sid === "sched-fresh" ? "3" : "1",
          status: "active",
          grantedAt: new Date().toISOString(),
          invalidatedAt: null,
        });
      }
    } finally {
      await seedStore.close();
    }

    fs.writeFileSync(localMigratePath, "process.exit(0);\n");
    fs.writeFileSync(
      localServerPath,
      `
import fs from "node:fs";
import http from "node:http";

const statePath = ${JSON.stringify(statePath)};
let writeSeq = 0;
const readState = () => JSON.parse(fs.readFileSync(statePath, "utf8"));
const writeState = (s) => {
  const tmp = statePath + ".srv." + process.pid + "." + (++writeSeq) + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(s));
  fs.renameSync(tmp, statePath);
};
const sockets = new Set();

const server = http.createServer(async (req, res) => {
  if (req.url === "/api/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok", mode: "local" }));
    return;
  }
  if (req.url === "/api/events") {
    const st = readState();
    st.sseConnections += 1;
    writeState(st);
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    res.write(": connected\\n\\n");
    req.on("close", () => res.end());
    return;
  }
  const chunks = [];
  for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");

  if (req.url === "/api/actions") {
    const st = readState();
    const ok = (result) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ result }));
    };

    if (body.action === "workspace.member.whoami") {
      ok({ memberId: "local-owner", memberRole: "owner", tokenId: "tok-local-p4" });
      return;
    }
    if (body.action === "automations.schedule.list") {
      ok({ schedules: st.schedules });
      return;
    }
    if (body.action === "automations.schedule.runs") {
      const sid = body.input?.scheduleId;
      const filtered = sid ? st.runs.filter((r) => r.scheduleId === sid) : st.runs;
      ok({ runs: filtered });
      return;
    }
    if (body.action === "agents.run.list") {
      ok([]);
      return;
    }
    if (body.action === "automations.schedule.pause") {
      const sched = st.schedules.find((s) => s.id === body.input?.id);
      if (!sched) {
        res.writeHead(404);
        res.end(JSON.stringify({ error: "Not found" }));
        return;
      }
      sched.pausedAt = new Date().toISOString();
      sched.pausedReason = body.input?.reason ?? "Paused";
      sched.version += 1;
      sched.updatedAt = new Date().toISOString();
      writeState(st);
      ok(sched);
      return;
    }
    if (body.action === "automations.schedule.resume") {
      const sched = st.schedules.find((s) => s.id === body.input?.id);
      if (!sched) {
        res.writeHead(404);
        res.end(JSON.stringify({ error: "Not found" }));
        return;
      }
      sched.pausedAt = null;
      sched.pausedReason = null;
      sched.version += 1;
      sched.updatedAt = new Date().toISOString();
      writeState(st);
      ok(sched);
      return;
    }
    if (body.action === "automations.schedule.trigger") {
      const sched = st.schedules.find((s) => s.id === body.input?.id);
      if (!sched) {
        res.writeHead(404);
        res.end(JSON.stringify({ error: "Not found" }));
        return;
      }
      st.runSeq += 1;
      const runId = "00000000-0000-4000-8000-00000000000" + st.runSeq;
      const run = {
        id: runId,
        scheduleId: sched.id,
        mode: sched.mode,
        executionTarget: sched.executionTarget,
        status: "queued",
        leaseToken: "00000000-0000-4000-9000-00000000000" + st.runSeq,
        approvalId: null,
        agentRunId: null,
        stdoutSummary: null,
        error: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      st.runs.push(run);
      st.queue.push(runId);
      writeState(st);
      ok(run);
      return;
    }
    if (body.action === "automations.schedule.claimPaired") {
      const nextId = st.queue.shift();
      if (!nextId) {
        ok({ runs: [] });
        return;
      }
      const run = st.runs.find((r) => r.id === nextId);
      const job = st.schedules.find((s) => s.id === run.scheduleId);
      run.status = "running";
      run.updatedAt = new Date().toISOString();
      writeState(st);
      ok({ runs: [{ run, job }] });
      return;
    }
    if (body.action === "automations.schedule.renewPairedLease") {
      st.renewCalls.push(body.input?.runId);
      writeState(st);
      if (st.forceLeaseConflict) {
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Run lease expired while asleep", code: "CONFLICT" }));
        return;
      }
      ok({ ok: true });
      return;
    }
    if (body.action === "automations.schedule.reportPaired") {
      const run = st.runs.find((r) => r.id === body.input?.runId);
      if (run) {
        if (body.input?.pausedForApproval) {
          run.status = "paused_approval";
          run.approvalId = body.input?.approvalId ?? null;
        } else if (body.input?.resumeAfterApproval) {
          run.status = "running";
        } else {
          run.status = body.input?.exitCode === 0 ? "succeeded" : "failed";
          run.stdoutSummary = body.input?.stdout ?? null;
          run.error = body.input?.error ?? null;
        }
        run.updatedAt = new Date().toISOString();
        writeState(st);
      }
      ok({ status: run?.status ?? "succeeded" });
      return;
    }
    if (body.action === "workspace.approval.list") {
      ok({ rows: st.approvals.filter((a) => a.status === "pending"), next: null });
      return;
    }
    if (body.action === "workspace.approval.requestCheckpoint") {
      const approvalId = "00000000-0000-4000-a000-00000000000" + (st.approvals.length + 1);
      const entry = {
        id: approvalId,
        agentId: "desktop",
        runId: null,
        action: "runner.step.checkpoint",
        riskTier: "external_effect",
        input: {},
        reason: body.input?.reason ?? "Checkpoint approval",
        status: "pending",
        version: 1,
        checkpoint: body.input?.checkpoint ?? null,
        checkpointState: "pending_approval",
        requestedAt: new Date().toISOString(),
        resolvedBy: null,
        resolvedAt: null,
        resolutionNote: null,
        executionReceiptKey: null,
      };
      st.approvals.push(entry);
      writeState(st);
      ok({ status: "pending_approval", approvalId, version: 1 });
      return;
    }
    if (body.action === "workspace.approval.get") {
      const appr = st.approvals.find((a) => a.id === body.input?.id);
      if (!appr) {
        res.writeHead(404);
        res.end(JSON.stringify({ error: "Not found" }));
        return;
      }
      ok(appr);
      return;
    }
    if (body.action === "workspace.approval.approve") {
      const appr = st.approvals.find((a) => a.id === body.input?.id);
      if (!appr) {
        res.writeHead(404);
        res.end(JSON.stringify({ error: "Not found" }));
        return;
      }
      if (appr.version !== body.input?.expectedVersion) {
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Version conflict", code: "CONFLICT" }));
        return;
      }
      appr.status = "approved";
      appr.checkpointState = "ready_to_resume";
      appr.version += 1;
      appr.resolvedBy = "local-owner";
      appr.resolvedAt = new Date().toISOString();
      writeState(st);
      ok(appr);
      return;
    }
    if (body.action === "workspace.approval.claimResume") {
      const appr = st.approvals.find((a) => a.id === body.input?.id);
      if (!appr) {
        res.writeHead(404);
        res.end(JSON.stringify({ error: "Not found" }));
        return;
      }
      appr.checkpointState = "resumed";
      appr.version += 1;
      writeState(st);
      ok({ approval: appr, checkpoint: appr.checkpoint });
      return;
    }
  }
  res.writeHead(404);
  res.end();
});
server.on("connection", (s) => {
  sockets.add(s);
  s.once("close", () => sockets.delete(s));
});
server.listen(Number(process.env.PORT), process.env.HOST);
process.on("SIGTERM", () => {
  for (const s of sockets) s.destroy();
  server.close(() => process.exit(0));
});
`,
    );

    const sidecarEntry = path.resolve(import.meta.dirname, "index.ts");
    const child = spawn(process.execPath, [sidecarEntry], {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        OWNEVERYTHING_LOCAL_MIGRATE_ENTRY: localMigratePath,
        OWNEVERYTHING_LOCAL_SERVER_ENTRY: localServerPath,
      },
    });

    const messages: Array<Record<string, unknown>> = [];
    let buf = "";
    child.stdout.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      let idx: number;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) messages.push(JSON.parse(line) as Record<string, unknown>);
      }
    });

    const waitUntilMsg = async (
      pred: () => boolean | Promise<boolean>,
      timeoutMs = 8_000,
    ) => {
      const deadline = Date.now() + timeoutMs;
      while (!(await pred())) {
        if (Date.now() > deadline) {
          throw new Error("Timed out waiting for Phase 4 sidecar message");
        }
        await new Promise((r) => setTimeout(r, 20));
      }
    };

    const sendRpc = async (id: string, method: string, params: unknown) => {
      child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      await waitUntilMsg(() =>
        messages.some((m) => m["type"] === "response" && m["id"] === id),
      );
      return messages.find((m) => m["type"] === "response" && m["id"] === id)!;
    };

    try {
      await waitUntilMsg(() => messages.some((m) => m["type"] === "ready"));
      const init = await sendRpc("i1", "initialize", {
        protocolVersion: 1,
        appDataDir,
        grantedFolders: [workDir],
      });
      assert.equal(init["ok"], true);

      const startedLocal = await sendRpc("slw-1", "start_local_workspace", {
        databaseUrl: "postgres://local:local@127.0.0.1:5432/local",
        authSecret: "super-secret-local-auth-token-at-least-32-chars",
        agentEncryptionKey: Buffer.alloc(32, 3).toString("base64"),
        localCredentials: {
          installationId: "inst-local-p4",
          personalToken: "oe_local_tok_p4",
        },
      });
      assert.equal(startedLocal["ok"], true);

      // 1. Local Mode parity: list_automations returns local schedules & pause/resume RPCs work
      const listAuto = await sendRpc("la-1", "list_automations", {
        workspaceId: "local",
      });
      assert.equal(listAuto["ok"], true);
      assert.equal((listAuto["result"] as unknown[]).length, 4);

      const paused = await sendRpc("ap-1", "automation.pause", {
        workspaceId: "local",
        scheduleId: "sched-fresh",
        expectedVersion: 1,
        reason: "Maintenance",
      });
      assert.equal(paused["ok"], true);
      assert.equal(
        (paused["result"] as { schedule: { version: number; pausedReason: string } })
          .schedule.version,
        2,
      );

      const resumedSched = await sendRpc("ar-1", "automation.resume", {
        workspaceId: "local",
        scheduleId: "sched-fresh",
        expectedVersion: 2,
      });
      assert.equal(resumedSched["ok"], true);
      assert.equal(
        (resumedSched["result"] as { schedule: { pausedAt: unknown } }).schedule
          .pausedAt,
        null,
      );

      // 2. Persistent threadMode runs 2 times into SAME thread (2 chronological turns)
      await sendRpc("tr-p1", "automation.trigger", {
        workspaceId: "local",
        scheduleId: "sched-persist",
      });
      await waitUntilMsg(
        () =>
          messages.filter(
            (m) =>
              m["type"] === "event" &&
              m["event"] === "run_update" &&
              (m["payload"] as { id?: string; status?: string })?.id === "00000000-0000-4000-8000-000000000001" &&
              (m["payload"] as { status?: string })?.status === "succeeded",
          ).length === 1,
      );
      await sendRpc("tr-p2", "automation.trigger", {
        workspaceId: "local",
        scheduleId: "sched-persist",
      });
      await waitUntilMsg(
        () =>
          messages.filter(
            (m) =>
              m["type"] === "event" &&
              m["event"] === "run_update" &&
              (m["payload"] as { id?: string; status?: string })?.id === "00000000-0000-4000-8000-000000000002" &&
              (m["payload"] as { status?: string })?.status === "succeeded",
          ).length === 1,
      );

      // 3. Fresh threadMode runs 2 times into 2 DISTINCT threads
      await sendRpc("tr-f1", "automation.trigger", {
        workspaceId: "local",
        scheduleId: "sched-fresh",
      });
      await waitUntilMsg(
        () =>
          messages.filter(
            (m) =>
              m["type"] === "event" &&
              m["event"] === "run_update" &&
              (m["payload"] as { id?: string; status?: string })?.id === "00000000-0000-4000-8000-000000000003" &&
              (m["payload"] as { status?: string })?.status === "succeeded",
          ).length === 1,
      );
      await sendRpc("tr-f2", "automation.trigger", {
        workspaceId: "local",
        scheduleId: "sched-fresh",
      });
      await waitUntilMsg(
        () =>
          messages.filter(
            (m) =>
              m["type"] === "event" &&
              m["event"] === "run_update" &&
              (m["payload"] as { id?: string; status?: string })?.id === "00000000-0000-4000-8000-000000000004" &&
              (m["payload"] as { status?: string })?.status === "succeeded",
          ).length === 1,
      );

      // Verify automation.runs & list_runs enrich threadId + scheduleId, and persistent turns accumulated
      const autoRuns = await sendRpc("aruns-1", "automation.runs", {
        workspaceId: "local",
        scheduleId: "sched-persist",
      });
      assert.equal(autoRuns["ok"], true);
      const persistRuns = (
        autoRuns["result"] as {
          runs: Array<{ id: string; threadId: string | null; scheduleId: string | null }>;
        }
      ).runs;
      assert.equal(persistRuns.length, 2);
      assert.ok(persistRuns[0]!.threadId);
      assert.equal(persistRuns[0]!.threadId, persistRuns[1]!.threadId);
      assert.equal(persistRuns[0]!.scheduleId, "sched-persist");

      const persistSnap = await sendRpc("get-persist", "thread.get", {
        threadId: persistRuns[0]!.threadId,
      });
      const persistTurns = (
        persistSnap["result"] as {
          snapshot: {
            turns: Array<{ status: string }>;
            messages: Array<{ role: string; finalized: boolean }>;
          };
        }
      ).snapshot;
      assert.equal(persistTurns.turns.length, 2);
      assert.equal(
        persistTurns.messages.filter((m) => m.role === "assistant" && m.finalized)
          .length,
        2,
      );

      const listAllRuns = await sendRpc("lruns-1", "list_runs", {
        workspaceId: "local",
      });
      const freshRunSummaries = (
        listAllRuns["result"] as Array<{ scheduleId?: string | null; threadId?: string | null }>
      ).filter((r) => r.scheduleId === "sched-fresh");
      assert.equal(freshRunSummaries.length, 2);
      assert.ok(freshRunSummaries[0]!.threadId);
      assert.ok(freshRunSummaries[1]!.threadId);
      assert.notEqual(freshRunSummaries[0]!.threadId, freshRunSummaries[1]!.threadId);

      // Verify thread_notification redacted Bearer token from script stdout
      const threadNotifs = messages
        .filter((m) => m["type"] === "event" && m["event"] === "thread_notification")
        .map((m) => m["payload"] as { body: string });
      assert.ok(threadNotifs.length >= 1);
      assert.ok(threadNotifs.every((n) => !n.body.includes("tok_leak_xyz")));

      // 4. Multi-step pipeline pauses for checkpoint approval, refreshes on version bump, and resumes
      await sendRpc("tr-pipe", "automation.trigger", {
        workspaceId: "local",
        scheduleId: "sched-pipe",
      });
      await waitUntilMsg(() =>
        messages.some(
          (m) =>
            m["type"] === "event" &&
            m["event"] === "run_update" &&
            (m["payload"] as { id?: string; status?: string })?.id === "00000000-0000-4000-8000-000000000005" &&
            (m["payload"] as { status?: string })?.status === "paused_approval",
        ),
      );
      const apprNotif = messages.find(
        (m) =>
          m["type"] === "event" &&
          m["event"] === "approval_notification" &&
          (m["payload"] as { approvalId?: string })?.approvalId === "00000000-0000-4000-a000-000000000001",
      )!;
      assert.ok(
        typeof (apprNotif["payload"] as { threadId?: unknown }).threadId === "string",
      );
      const pipeThreadId = (apprNotif["payload"] as { threadId: string }).threadId;

      // Simulate upstream approval edit to version 2 -> wake_workspace refreshes card to expectedVersion 2
      const stForBump = JSON.parse(fs.readFileSync(statePath, "utf8")) as {
        approvals: Array<{ id: string; version: number }>;
      };
      stForBump.approvals.find((a) => a.id === "00000000-0000-4000-a000-000000000001")!.version = 2;
      writeTestState(stForBump);

      await waitUntilMsg(async () => {
        const wakeResp = await sendRpc(
          `wake-refresh-${Date.now()}`,
          "wake_workspace",
          { workspaceId: "local" },
        );
        assert.equal(wakeResp["ok"], true);
        const snap = await sendRpc(`chk-pipe-${Date.now()}`, "thread.get", {
          threadId: pipeThreadId,
        });
        const links = (
          snap["result"] as {
            snapshot: {
              interactions: Array<{
                kind: string;
                status: string;
                payload: Record<string, unknown>;
              }>;
            };
          }
        ).snapshot.interactions.filter((i) => i.kind === "workspace_approval_link");
        return links.some(
          (l) => l.status === "pending" && l.payload["expectedVersion"] === 2,
        );
      });

      // Resolve with refreshed expectedVersion=2 -> runner resumes & completes remaining step
      const pipeResolve = await sendRpc("ra-pipe", "resolve_approval", {
        workspaceId: "local",
        approvalId: "00000000-0000-4000-a000-000000000001",
        decision: "approve",
        expectedVersion: 2,
      });
      assert.equal(pipeResolve["ok"], true);
      await waitUntilMsg(() =>
        messages.some(
          (m) =>
            m["type"] === "event" &&
            m["event"] === "run_update" &&
            (m["payload"] as { id?: string; status?: string })?.id === "00000000-0000-4000-8000-000000000005" &&
            (m["payload"] as { status?: string })?.status === "succeeded",
        ),
      );

      const pipeDoneSnap = await sendRpc("get-pipe-done", "thread.get", {
        threadId: pipeThreadId,
      });
      const pipeDone = (
        pipeDoneSnap["result"] as {
          snapshot: {
            turns: Array<{ id: string; status: string }>;
            interactions: Array<{ kind: string; status: string }>;
          };
        }
      ).snapshot;
      assert.equal(
        pipeDone.turns.filter((t) => t.status === "completed").length,
        2,
      );
      assert.ok(
        pipeDone.interactions.some(
          (i) => i.kind === "workspace_approval_link" && i.status === "resolved",
        ),
      );

      // 5. Sleep/wake reconnects SSE stream AND CONFLICT lease loss immediately aborts slow script
      const stBeforeWake = JSON.parse(fs.readFileSync(statePath, "utf8")) as {
        sseConnections: number;
        forceLeaseConflict: boolean;
      };
      const sseBefore = stBeforeWake.sseConnections;

      await sendRpc("tr-sleep", "automation.trigger", {
        workspaceId: "local",
        scheduleId: "sched-sleep",
      });
      await waitUntilMsg(() =>
        messages.some(
          (m) =>
            m["type"] === "event" &&
            m["event"] === "run_update" &&
            (m["payload"] as { id?: string; status?: string })?.id === "00000000-0000-4000-8000-000000000006" &&
            (m["payload"] as { status?: string })?.status === "running",
        ),
      );
      await waitUntilMsg(() => fs.existsSync(slowStartedPath));

      const stFlip = JSON.parse(fs.readFileSync(statePath, "utf8")) as {
        forceLeaseConflict: boolean;
      };
      stFlip.forceLeaseConflict = true;
      writeTestState(stFlip);

      const wakeAllResp = await sendRpc("wake-all", "system_wake", {});
      assert.equal(wakeAllResp["ok"], true);

      await waitUntilMsg(() =>
        messages.some(
          (m) =>
            m["type"] === "event" &&
            m["event"] === "run_update" &&
            (m["payload"] as { id?: string; status?: string })?.id === "00000000-0000-4000-8000-000000000006" &&
            (m["payload"] as { status?: string })?.status === "failed",
        ),
      );
      const stAfterWake = JSON.parse(fs.readFileSync(statePath, "utf8")) as {
        sseConnections: number;
        renewCalls: string[];
      };
      assert.ok(stAfterWake.sseConnections > sseBefore);
      assert.ok(stAfterWake.renewCalls.includes("00000000-0000-4000-8000-000000000006"));

      const sleepRunsResp = await sendRpc("aruns-sleep", "automation.runs", {
        workspaceId: "local",
        scheduleId: "sched-sleep",
      });
      const sleepThreadId = (
        sleepRunsResp["result"] as { runs: Array<{ threadId: string }> }
      ).runs[0]!.threadId;
      const sleepSnap = await sendRpc("get-sleep", "thread.get", {
        threadId: sleepThreadId,
      });
      const sleepTurn = (
        sleepSnap["result"] as {
          snapshot: { turns: Array<{ status: string; errorCode?: string | null }> };
        }
      ).snapshot.turns[0]!;
      assert.equal(sleepTurn.status, "failed");
      assert.equal(sleepTurn.errorCode, "LEASE_LOST");

      const closePromise = new Promise<number | null>((resolve) => {
        if (child.exitCode !== null) resolve(child.exitCode);
        else child.once("close", resolve);
      });
      await sendRpc("shut", "shutdown", {});
      assert.equal(await closePromise, 0);
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
    }
  });
});

describe("PairedRunner pipeline lease loss & checkpoint regressions", () => {
  async function waitUntil(pred: () => boolean | Promise<boolean>, timeoutMs = 8_000) {
    const deadline = Date.now() + timeoutMs;
    while (!(await pred())) {
      if (Date.now() > deadline) {
        throw new Error("Timed out waiting for condition");
      }
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  it("aborts pipeline on 409 CONFLICT lease loss mid-action and marks active step LEASE_LOST without running next step", async () => {
    const appDataDir = makeTempDir("runner-pipe-lease-");
    let claimed = false;
    let step0Calls = 0;
    let step1Calls = 0;
    let onLeaseLostSent: (() => void) | null = null;
    const leaseLostSent = new Promise<void>((resolve) => {
      onLeaseLostSent = resolve;
    });
    const reports: Array<Record<string, unknown>> = [];
    const sockets = new Set<Socket>();
    const sseClients = new Set<http.ServerResponse>();

    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/api/events") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(": ok\n\n");
        sseClients.add(res);
        req.on("close", () => sseClients.delete(res));
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/actions") {
        let raw = "";
        req.on("data", (c) => (raw += c.toString("utf8")));
        req.on("end", () => {
          void (async () => {
            const body = JSON.parse(raw) as {
              action?: string;
              input?: Record<string, unknown>;
            };
            const action = body.action ?? "";
            const replyOk = (payload: unknown) => {
              res.writeHead(200, { "content-type": "application/json" });
              res.end(JSON.stringify({ result: payload }));
            };
            if (action === "workspace.approval.list") {
              return replyOk({ rows: [], nextAfter: null });
            }
            if (action === "automations.schedule.claimPaired") {
              if (!claimed) {
                claimed = true;
                return replyOk({
                  runs: [
                    {
                      run: { id: "srun-lease-p4", leaseToken: "lt-lease-p4" },
                      job: {
                        id: "sched-lease-p4",
                        name: "Lease Pipeline",
                        mode: "script",
                        threadMode: "persistent",
                        scriptConfig: {
                          steps: [
                            {
                              stepIndex: 0,
                              title: "Step 0 Search",
                              kind: "action",
                              spec: { action: "crm.contact.search", input: {} },
                            },
                            {
                              stepIndex: 1,
                              title: "Step 1 Tasks",
                              kind: "action",
                              spec: { action: "projects.task.list", input: {} },
                            },
                          ],
                        },
                      },
                    },
                  ],
                });
              }
              return replyOk({ runs: [] });
            }
            if (action === "crm.contact.search") {
              step0Calls += 1;
              await Promise.race([
                leaseLostSent,
                new Promise((r) => setTimeout(r, 2_000)),
              ]);
              await new Promise((r) => setTimeout(r, 25));
              return replyOk({ items: [] });
            }
            if (action === "projects.task.list") {
              step1Calls += 1;
              return replyOk({ items: [] });
            }
            if (action === "automations.schedule.renewPairedLease") {
              if (step0Calls === 0) {
                return replyOk({ renewed: true });
              }
              res.writeHead(409, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  code: "CONFLICT",
                  error: "Lease expired or taken over",
                }),
              );
              onLeaseLostSent?.();
              return;
            }
            if (action === "automations.schedule.reportPaired") {
              reports.push(body.input ?? {});
              return replyOk({ ok: true });
            }
            if (action === "agents.paired.claimRun") {
              return replyOk({ claim: null });
            }
            return replyOk({ ok: true });
          })();
        });
        return;
      }
      res.writeHead(404).end();
    });
    server.on("connection", (s) => {
      sockets.add(s);
      s.on("close", () => sockets.delete(s));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
      blobsDir: path.join(appDataDir, "blobs"),
    });
    const reg = new WorkspaceConnectionRegistry({ store });
    await reg.connectPaired({
      id: "ws-lease",
      name: "Lease WS",
      baseUrl,
      token: "oe_user_lease_p4",
      installationId: "inst-lease",
      memberId: "mem-lease",
    });
    const host = new ThreadHost({
      store,
      appDataDir,
      drivers: [new FakeDriver()],
      connectionRegistry: reg,
    });
    const runUpdates: Array<{ id: string; status: string; error?: string }> = [];
    const runner = new PairedRunner({
      store,
      threadHost: host,
      connectionRegistry: reg,
      leaseRenewIntervalMs: 35,
      minBackoffMs: 250,
      maxBackoffMs: 500,
      hooks: {
        onRunUpdate: (ev) =>
          runUpdates.push({
            id: ev.id,
            status: ev.status,
            ...(ev.error ? { error: ev.error } : {}),
          }),
      },
    });

    try {
      await runner.syncWorkspaces(
        [{ id: "ws-lease", name: "Lease WS", baseUrl, token: "oe_user_lease_p4" }],
        [],
      );
      await runner.wakeWorkspace("ws-lease");
      await waitUntil(
        () =>
          reports.length >= 1 &&
          runUpdates.some((u) => u.id === "srun-lease-p4" && u.status === "failed"),
      );

      assert.equal(step0Calls, 1);
      assert.equal(step1Calls, 0);
      assert.equal(reports[0]!["runId"], "srun-lease-p4");
      assert.equal(reports[0]!["exitCode"], 1);

      const threadId = resolveScheduledProjectionThreadId({
        workspaceId: "ws-lease",
        memberId: "mem-lease",
        runId: "srun-lease-p4",
        scheduleId: "sched-lease-p4",
        threadMode: "persistent",
      });
      const snap = await host.getThreadSnapshot(threadId);
      const step0Turn = snap.turns.find((t) => t.id === "turn-srun-lease-p4-s0");
      assert.ok(step0Turn);
      assert.equal(step0Turn.status, "failed");
      assert.equal(step0Turn.errorCode, "LEASE_LOST");
      assert.equal(snap.turns.find((t) => t.id === "turn-srun-lease-p4-s1"), undefined);
    } finally {
      await runner.close();
      await host.close();
      await store.close();
      for (const c of sseClients) c.end();
      for (const s of sockets) s.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("persists paused_checkpoints across reopen when job.agentId is undefined", async () => {
    const appDataDir = makeTempDir("runner-noagent-cp-");
    let claimed = false;
    const sockets = new Set<Socket>();
    const sseClients = new Set<http.ServerResponse>();

    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/api/events") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(": ok\n\n");
        sseClients.add(res);
        req.on("close", () => sseClients.delete(res));
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/actions") {
        let raw = "";
        req.on("data", (c) => (raw += c.toString("utf8")));
        req.on("end", () => {
          const body = JSON.parse(raw) as { action?: string };
          const action = body.action ?? "";
          const replyOk = (payload: unknown) => {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ result: payload }));
          };
          if (action === "workspace.approval.list") {
            return replyOk({ rows: [], nextAfter: null });
          }
          if (action === "automations.schedule.claimPaired") {
            if (!claimed) {
              claimed = true;
              return replyOk({
                runs: [
                  {
                    run: { id: "srun-noagent-1", leaseToken: "lt-noagent-1" },
                    job: {
                      id: "sched-noagent-1",
                      name: "No-Agent Pipeline",
                      mode: "script",
                      threadMode: "persistent",
                      scriptConfig: {
                        steps: [
                          {
                            stepIndex: 0,
                            title: "Gated Action",
                            kind: "action",
                            requiresApproval: true,
                            spec: { action: "crm.contact.search", input: {} },
                          },
                        ],
                      },
                    },
                  },
                ],
              });
            }
            return replyOk({ runs: [] });
          }
          if (action === "workspace.approval.requestCheckpoint") {
            return replyOk({
              status: "pending_approval",
              approvalId: "appr-noagent-1",
              version: 1,
            });
          }
          if (action === "workspace.approval.get") {
            return replyOk({
              id: "appr-noagent-1",
              status: "pending",
              version: 1,
              action: "crm.contact.search",
            });
          }
          if (action === "agents.paired.claimRun") {
            return replyOk({ claim: null });
          }
          return replyOk({ ok: true });
        });
        return;
      }
      res.writeHead(404).end();
    });
    server.on("connection", (s) => {
      sockets.add(s);
      s.on("close", () => sockets.delete(s));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const store1 = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
      blobsDir: path.join(appDataDir, "blobs"),
    });
    const reg = new WorkspaceConnectionRegistry({ store: store1 });
    await reg.connectPaired({
      id: "ws-noagent",
      name: "NoAgent WS",
      baseUrl,
      token: "oe_user_noagent",
      installationId: "inst-na",
      memberId: "mem-na",
    });
    const host1 = new ThreadHost({
      store: store1,
      appDataDir,
      drivers: [new FakeDriver()],
      connectionRegistry: reg,
    });
    const runner1 = new PairedRunner({
      store: store1,
      threadHost: host1,
      connectionRegistry: reg,
      minBackoffMs: 250,
      maxBackoffMs: 500,
    });

    try {
      await runner1.syncWorkspaces(
        [{ id: "ws-noagent", name: "NoAgent WS", baseUrl, token: "oe_user_noagent" }],
        [],
      );
      await runner1.wakeWorkspace("ws-noagent");
      await waitUntil(
        async () =>
          runner1.pausedCheckpointCount === 1 &&
          (await store1.listPausedCheckpoints()).length === 1,
      );
      const saved = await store1.listPausedCheckpoints();
      assert.equal(saved[0]!.approvalId, "appr-noagent-1");
      assert.equal(saved[0]!.wakeAgentId, null);
    } finally {
      await runner1.close();
      await host1.close();
      await store1.close();
    }

    const store2 = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
      blobsDir: path.join(appDataDir, "blobs"),
    });
    const runner2 = new PairedRunner({ store: store2 });
    try {
      const hydrated = await runner2.hydratePausedCheckpointsFromStore();
      assert.equal(hydrated, 1);
      const persisted = await store2.listPausedCheckpoints();
      assert.equal(persisted.length, 1);
      assert.equal(persisted[0]!.approvalId, "appr-noagent-1");
      assert.equal(persisted[0]!.wakeAgentId, null);
    } finally {
      await runner2.close();
      await store2.close();
      for (const c of sseClients) c.end();
      for (const s of sockets) s.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("prevents interrupted waiting_interaction pipeline turn from executing step on subsequent external approval", async () => {
    const appDataDir = makeTempDir("runner-int-cp-");
    let claimed = false;
    let approvedUpstream = false;
    let gatedActionCalls = 0;
    const reports: Array<Record<string, unknown>> = [];
    const sockets = new Set<Socket>();
    const sseClients = new Set<http.ServerResponse>();

    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/api/events") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(": ok\n\n");
        sseClients.add(res);
        req.on("close", () => sseClients.delete(res));
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/actions") {
        let raw = "";
        req.on("data", (c) => (raw += c.toString("utf8")));
        req.on("end", () => {
          const body = JSON.parse(raw) as {
            action?: string;
            input?: Record<string, unknown>;
          };
          const action = body.action ?? "";
          const replyOk = (payload: unknown) => {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ result: payload }));
          };
          if (action === "workspace.approval.list") {
            return replyOk({ rows: [], nextAfter: null });
          }
          if (action === "automations.schedule.claimPaired") {
            if (!claimed) {
              claimed = true;
              return replyOk({
                runs: [
                  {
                    run: {
                      id: "00000000-0000-4000-8000-100000000001",
                      leaseToken: "00000000-0000-4000-9000-100000000001",
                    },
                    job: {
                      id: "sched-int-cp",
                      name: "Interruptible Pipeline",
                      mode: "script",
                      threadMode: "persistent",
                      scriptConfig: {
                        steps: [
                          {
                            stepIndex: 0,
                            title: "Gated Action",
                            kind: "action",
                            requiresApproval: true,
                            spec: { action: "crm.contact.search", input: {} },
                          },
                        ],
                      },
                    },
                  },
                ],
              });
            }
            return replyOk({ runs: [] });
          }
          if (action === "workspace.approval.requestCheckpoint") {
            return replyOk({
              status: "pending_approval",
              approvalId: "00000000-0000-4000-a000-100000000001",
              version: 1,
            });
          }
          if (action === "workspace.approval.get") {
            if (!approvedUpstream) {
              return replyOk({
                id: "00000000-0000-4000-a000-100000000001",
                status: "pending",
                version: 1,
                action: "crm.contact.search",
              });
            }
            return replyOk({
              id: "00000000-0000-4000-a000-100000000001",
              status: "approved",
              checkpointState: "ready_to_resume",
              version: 2,
              action: "crm.contact.search",
            });
          }
          if (action === "workspace.approval.claimResume") {
            return replyOk({
              checkpoint: {
                stepIndex: 0,
                totalSteps: 1,
                workingDir: null,
                remainingSteps: [
                  {
                    stepIndex: 0,
                    title: "Gated Action",
                    kind: "action",
                    spec: {
                      action: "crm.contact.search",
                      input: {},
                      requiresApproval: true,
                    },
                  },
                ],
                resumeContext: {
                  scheduleName: "Interruptible Pipeline",
                  threadMode: "persistent",
                  outputs: [],
                },
              },
            });
          }
          if (action === "crm.contact.search") {
            gatedActionCalls += 1;
            return replyOk({ items: [] });
          }
          if (action === "automations.schedule.reportPaired") {
            reports.push(body.input ?? {});
            return replyOk({ ok: true });
          }
          if (action === "agents.paired.claimRun") {
            return replyOk({ claim: null });
          }
          return replyOk({ ok: true });
        });
        return;
      }
      res.writeHead(404).end();
    });
    server.on("connection", (s) => {
      sockets.add(s);
      s.on("close", () => sockets.delete(s));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
      blobsDir: path.join(appDataDir, "blobs"),
    });
    const reg = new WorkspaceConnectionRegistry({ store });
    await reg.connectPaired({
      id: "ws-int",
      name: "Interrupt WS",
      baseUrl,
      token: "oe_user_int_cp",
      installationId: "inst-int",
      memberId: "mem-int",
    });
    const host = new ThreadHost({
      store,
      appDataDir,
      drivers: [new FakeDriver()],
      connectionRegistry: reg,
    });
    const runUpdates: Array<{ id: string; status: string }> = [];
    const runner = new PairedRunner({
      store,
      threadHost: host,
      connectionRegistry: reg,
      minBackoffMs: 250,
      maxBackoffMs: 500,
      hooks: {
        onRunUpdate: (ev) => runUpdates.push({ id: ev.id, status: ev.status }),
      },
    });

    try {
      await runner.syncWorkspaces(
        [{ id: "ws-int", name: "Interrupt WS", baseUrl, token: "oe_user_int_cp" }],
        [],
      );
      await runner.wakeWorkspace("ws-int");

      const threadId = resolveScheduledProjectionThreadId({
        workspaceId: "ws-int",
        memberId: "mem-int",
        runId: "00000000-0000-4000-8000-100000000001",
        scheduleId: "sched-int-cp",
        threadMode: "persistent",
      });

      await waitUntil(async () => {
        const cps = await store.listPausedCheckpoints();
        const snap = await host.getThreadSnapshot(threadId).catch(() => null);
        return (
          cps.length === 1 &&
          snap?.turns.some(
            (t) => t.id === "turn-00000000-0000-4000-8000-100000000001-s0" && t.status === "waiting_interaction",
          ) === true
        );
      });

      await host.interrupt(threadId);
      const afterInterrupt = await host.getThreadSnapshot(threadId);
      assert.equal(
        afterInterrupt.turns.find((t) => t.id === "turn-00000000-0000-4000-8000-100000000001-s0")?.status,
        "interrupted",
      );

      approvedUpstream = true;
      await runner.wakeWorkspace("ws-int");
      await waitUntil(
        async () =>
          reports.some((r) => r["exitCode"] === 1) &&
          runUpdates.some((u) => u.id === "00000000-0000-4000-8000-100000000001" && u.status === "failed") &&
          (await store.listPausedCheckpoints()).length === 0,
      );

      assert.equal(gatedActionCalls, 0);
      assert.equal(
        reports.some((r) => r["runId"] === "00000000-0000-4000-8000-100000000001" && r["pausedForApproval"] === true),
        true,
      );
      const interruptedReport = reports.find(
        (r) => r["runId"] === "00000000-0000-4000-8000-100000000001" && r["exitCode"] === 1,
      );
      assert.ok(interruptedReport);
      assert.match(String(interruptedReport["error"] ?? ""), /interrupted/i);
      const afterResumeSnap = await host.getThreadSnapshot(threadId);
      assert.equal(
        afterResumeSnap.turns.find((t) => t.id === "turn-00000000-0000-4000-8000-100000000001-s0")?.status,
        "interrupted",
      );
    } finally {
      await runner.close();
      await host.close();
      await store.close();
      for (const c of sseClients) c.end();
      for (const s of sockets) s.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("resumed checkpoint pipeline reactivates lease via resumeAfterApproval and executes renewPairedLease across wakeAll with original leaseToken", async () => {
    const appDataDir = makeTempDir("runner-cp-norenew-");
    let claimed = false;
    let approvedUpstream = false;
    let runStatus = "running";
    let renewCalls = 0;
    let stepActionCalls = 0;
    const reports: Array<Record<string, unknown>> = [];
    const sockets = new Set<Socket>();
    const sseClients = new Set<http.ServerResponse>();

    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/api/events") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(": ok\n\n");
        sseClients.add(res);
        req.on("close", () => sseClients.delete(res));
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/actions") {
        let raw = "";
        req.on("data", (c) => (raw += c.toString("utf8")));
        req.on("end", () => {
          void (async () => {
            const body = JSON.parse(raw) as {
              action?: string;
              input?: Record<string, unknown>;
            };
            const action = body.action ?? "";
            const replyOk = (payload: unknown) => {
              res.writeHead(200, { "content-type": "application/json" });
              res.end(JSON.stringify({ result: payload }));
            };
            if (action === "workspace.approval.list") {
              return replyOk({ rows: [], nextAfter: null });
            }
            if (action === "automations.schedule.claimPaired") {
              if (!claimed) {
                claimed = true;
                return replyOk({
                  runs: [
                    {
                      run: {
                        id: "00000000-0000-4000-8000-200000000001",
                        leaseToken: "00000000-0000-4000-9000-200000000001",
                      },
                      job: {
                        id: "sched-norenew-1",
                        name: "Checkpoint Resume NoRenew",
                        mode: "script",
                        threadMode: "persistent",
                        scriptConfig: {
                          steps: [
                            {
                              stepIndex: 0,
                              title: "Approved Action",
                              kind: "action",
                              requiresApproval: true,
                              spec: { action: "crm.contact.search", input: {} },
                            },
                          ],
                        },
                      },
                    },
                  ],
                });
              }
              return replyOk({ runs: [] });
            }
            if (action === "workspace.approval.requestCheckpoint") {
              return replyOk({
                status: "pending_approval",
                approvalId: "00000000-0000-4000-a000-200000000001",
                version: 1,
              });
            }
            if (action === "workspace.approval.get") {
              if (!approvedUpstream) {
                return replyOk({
                  id: "00000000-0000-4000-a000-200000000001",
                  status: "pending",
                  version: 1,
                  action: "crm.contact.search",
                });
              }
              return replyOk({
                id: "00000000-0000-4000-a000-200000000001",
                status: "approved",
                checkpointState: "ready_to_resume",
                version: 2,
                action: "crm.contact.search",
              });
            }
            if (action === "workspace.approval.claimResume") {
              return replyOk({
                checkpoint: {
                  stepIndex: 0,
                  totalSteps: 1,
                  workingDir: null,
                  remainingSteps: [
                    {
                      stepIndex: 0,
                      title: "Approved Action",
                      kind: "action",
                      spec: {
                        action: "crm.contact.search",
                        input: {},
                        requiresApproval: true,
                      },
                    },
                  ],
                  resumeContext: {
                    scheduleName: "Checkpoint Resume NoRenew",
                    threadMode: "persistent",
                    outputs: [],
                  },
                },
              });
            }
            if (action === "automations.schedule.renewPairedLease") {
              if (runStatus !== "running") {
                res.writeHead(409, { "content-type": "application/json" });
                res.end(
                  JSON.stringify({
                    code: "CONFLICT",
                    error: `Run is ${runStatus}, cannot renew lease`,
                  }),
                );
                return;
              }
              renewCalls += 1;
              return replyOk({
                scheduleRunId: body.input?.["runId"],
                leaseExpiresAt: new Date(Date.now() + 300_000).toISOString(),
              });
            }
            if (action === "crm.contact.search") {
              stepActionCalls += 1;
              await new Promise((r) => setTimeout(r, 110));
              return replyOk({ items: [] });
            }
            if (action === "automations.schedule.reportPaired") {
              reports.push(body.input ?? {});
              if (body.input?.["pausedForApproval"]) {
                runStatus = "paused_approval";
              } else if (body.input?.["resumeAfterApproval"]) {
                runStatus = "running";
              } else {
                runStatus =
                  body.input?.["exitCode"] === 0 ? "succeeded" : "failed";
              }
              return replyOk({ status: runStatus });
            }
            if (action === "agents.paired.claimRun") {
              return replyOk({ claim: null });
            }
            return replyOk({ ok: true });
          })();
        });
        return;
      }
      res.writeHead(404).end();
    });
    server.on("connection", (s) => {
      sockets.add(s);
      s.on("close", () => sockets.delete(s));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
      blobsDir: path.join(appDataDir, "blobs"),
    });
    const reg = new WorkspaceConnectionRegistry({ store });
    await reg.connectPaired({
      id: "ws-norenew",
      name: "NoRenew WS",
      baseUrl,
      token: "oe_user_norenew",
      installationId: "inst-nr",
      memberId: "mem-nr",
    });
    const host = new ThreadHost({
      store,
      appDataDir,
      drivers: [new FakeDriver()],
      connectionRegistry: reg,
    });
    const runUpdates: Array<{ id: string; status: string }> = [];
    const runner = new PairedRunner({
      store,
      threadHost: host,
      connectionRegistry: reg,
      leaseRenewIntervalMs: 25,
      minBackoffMs: 250,
      maxBackoffMs: 500,
      hooks: {
        onRunUpdate: (ev) => runUpdates.push({ id: ev.id, status: ev.status }),
      },
    });

    try {
      await runner.syncWorkspaces(
        [{ id: "ws-norenew", name: "NoRenew WS", baseUrl, token: "oe_user_norenew" }],
        [],
      );
      await runner.wakeWorkspace("ws-norenew");
      await waitUntil(
        async () =>
          runner.pausedCheckpointCount === 1 &&
          (await store.listPausedCheckpoints()).length === 1,
      );

      approvedUpstream = true;
      const wakePromise = runner.wakeWorkspace("ws-norenew");
      await waitUntil(() => stepActionCalls === 1);
      await runner.wakeAll();
      await wakePromise;

      await waitUntil(
        () =>
          reports.some((r) => r["exitCode"] === 0) &&
          runUpdates.some((u) => u.id === "00000000-0000-4000-8000-200000000001" && u.status === "succeeded"),
      );
      assert.ok(
        reports.some(
          (r) =>
            r["runId"] === "00000000-0000-4000-8000-200000000001" &&
            r["resumeAfterApproval"] === true &&
            r["approvalId"] === "00000000-0000-4000-a000-200000000001",
        ),
      );
      assert.ok(
        renewCalls >= 1,
        `Expected >=1 renewPairedLease heartbeats on resumed checkpoint run, got ${renewCalls}`,
      );
      const doneReport = reports.find((r) => r["exitCode"] === 0)!;
      assert.equal(doneReport["leaseToken"], "00000000-0000-4000-9000-200000000001");
    } finally {
      await runner.close();
      await host.close();
      await store.close();
      for (const c of sseClients) c.end();
      for (const s of sockets) s.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("aborts pipeline on user interrupt mid-action step and prevents subsequent step execution", async () => {
    const appDataDir = makeTempDir("runner-pipe-interrupt-");
    let claimed = false;
    let step0Started = false;
    let step1Calls = 0;
    const reports: Array<Record<string, unknown>> = [];
    const sockets = new Set<Socket>();
    const sseClients = new Set<http.ServerResponse>();

    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/api/events") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(": ok\n\n");
        sseClients.add(res);
        req.on("close", () => sseClients.delete(res));
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/actions") {
        let raw = "";
        req.on("data", (c) => (raw += c.toString("utf8")));
        req.on("end", () => {
          void (async () => {
            const body = JSON.parse(raw) as {
              action?: string;
              input?: Record<string, unknown>;
            };
            const action = body.action ?? "";
            const replyOk = (payload: unknown) => {
              if (res.writableEnded || res.destroyed) return;
              res.writeHead(200, { "content-type": "application/json" });
              res.end(JSON.stringify({ result: payload }));
            };
            if (action === "workspace.approval.list") {
              return replyOk({ rows: [], nextAfter: null });
            }
            if (action === "automations.schedule.claimPaired") {
              if (!claimed) {
                claimed = true;
                return replyOk({
                  runs: [
                    {
                      run: { id: "srun-pipe-int", leaseToken: "lt-pipe-int" },
                      job: {
                        id: "sched-pipe-int",
                        name: "Interrupt Mid-Action Pipeline",
                        mode: "script",
                        threadMode: "persistent",
                        scriptConfig: {
                          steps: [
                            {
                              stepIndex: 0,
                              title: "Slow Action",
                              kind: "action",
                              spec: { action: "crm.contact.search", input: {} },
                            },
                            {
                              stepIndex: 1,
                              title: "Follow-up Action",
                              kind: "action",
                              spec: { action: "projects.task.list", input: {} },
                            },
                          ],
                        },
                      },
                    },
                  ],
                });
              }
              return replyOk({ runs: [] });
            }
            if (action === "crm.contact.search") {
              step0Started = true;
              await new Promise((r) => setTimeout(r, 150));
              return replyOk({ items: [] });
            }
            if (action === "projects.task.list") {
              step1Calls += 1;
              return replyOk({ items: [] });
            }
            if (action === "automations.schedule.reportPaired") {
              reports.push(body.input ?? {});
              return replyOk({ ok: true });
            }
            if (action === "agents.paired.claimRun") {
              return replyOk({ claim: null });
            }
            return replyOk({ ok: true });
          })();
        });
        return;
      }
      res.writeHead(404).end();
    });
    server.on("connection", (s) => {
      sockets.add(s);
      s.on("close", () => sockets.delete(s));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
      blobsDir: path.join(appDataDir, "blobs"),
    });
    const reg = new WorkspaceConnectionRegistry({ store });
    await reg.connectPaired({
      id: "ws-pipe-int",
      name: "PipeInt WS",
      baseUrl,
      token: "oe_user_pipe_int",
      installationId: "inst-pi",
      memberId: "mem-pi",
    });
    const host = new ThreadHost({
      store,
      appDataDir,
      drivers: [new FakeDriver()],
      connectionRegistry: reg,
    });
    const runUpdates: Array<{ id: string; status: string }> = [];
    const runner = new PairedRunner({
      store,
      threadHost: host,
      connectionRegistry: reg,
      minBackoffMs: 250,
      maxBackoffMs: 500,
      hooks: {
        onRunUpdate: (ev) => runUpdates.push({ id: ev.id, status: ev.status }),
      },
    });

    try {
      await runner.syncWorkspaces(
        [{ id: "ws-pipe-int", name: "PipeInt WS", baseUrl, token: "oe_user_pipe_int" }],
        [],
      );
      const wakePromise = runner.wakeWorkspace("ws-pipe-int");
      await waitUntil(() => step0Started);

      const threadId = resolveScheduledProjectionThreadId({
        workspaceId: "ws-pipe-int",
        memberId: "mem-pi",
        runId: "srun-pipe-int",
        scheduleId: "sched-pipe-int",
        threadMode: "persistent",
      });
      await host.interrupt(threadId);
      await wakePromise;

      await waitUntil(
        () =>
          reports.some((r) => r["exitCode"] === 1) &&
          runUpdates.some((u) => u.id === "srun-pipe-int" && u.status === "failed"),
      );
      assert.equal(step1Calls, 0);
      const snap = await host.getThreadSnapshot(threadId);
      assert.equal(
        snap.turns.find((t) => t.id === "turn-srun-pipe-int-s0")?.status,
        "interrupted",
      );
      assert.equal(snap.turns.find((t) => t.id === "turn-srun-pipe-int-s1"), undefined);
    } finally {
      await runner.close();
      await host.close();
      await store.close();
      for (const c of sseClients) c.end();
      for (const s of sockets) s.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("rehydrates local paused_checkpoints from ThreadStore when Local Mode restarts", async () => {
    const appDataDir = makeTempDir("runner-local-rehydrate-");
    let claimed = false;
    let approvedUpstream = false;
    let stepCalls = 0;
    const reports: Array<Record<string, unknown>> = [];
    const sockets = new Set<Socket>();
    const sseClients = new Set<http.ServerResponse>();

    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/api/events") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(": ok\n\n");
        sseClients.add(res);
        req.on("close", () => sseClients.delete(res));
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/actions") {
        let raw = "";
        req.on("data", (c) => (raw += c.toString("utf8")));
        req.on("end", () => {
          const body = JSON.parse(raw) as {
            action?: string;
            input?: Record<string, unknown>;
          };
          const action = body.action ?? "";
          const replyOk = (payload: unknown) => {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ result: payload }));
          };
          if (action === "workspace.approval.list") {
            return replyOk({ rows: [], nextAfter: null });
          }
          if (action === "automations.schedule.claimPaired") {
            if (!claimed) {
              claimed = true;
              return replyOk({
                runs: [
                  {
                    run: {
                      id: "00000000-0000-4000-8000-300000000001",
                      leaseToken: "00000000-0000-4000-9000-300000000001",
                    },
                    job: {
                      id: "sched-local-rehyd",
                      name: "Local Rehydrate Pipeline",
                      mode: "script",
                      threadMode: "persistent",
                      scriptConfig: {
                        steps: [
                          {
                            stepIndex: 0,
                            title: "Local Gated Step",
                            kind: "action",
                            requiresApproval: true,
                            spec: { action: "crm.contact.search", input: {} },
                          },
                        ],
                      },
                    },
                  },
                ],
              });
            }
            return replyOk({ runs: [] });
          }
          if (action === "workspace.approval.requestCheckpoint") {
            return replyOk({
              status: "pending_approval",
              approvalId: "00000000-0000-4000-a000-300000000001",
              version: 1,
            });
          }
          if (action === "workspace.approval.get") {
            if (!approvedUpstream) {
              return replyOk({
                id: "00000000-0000-4000-a000-300000000001",
                status: "pending",
                version: 1,
                action: "crm.contact.search",
              });
            }
            return replyOk({
              id: "00000000-0000-4000-a000-300000000001",
              status: "approved",
              checkpointState: "ready_to_resume",
              version: 2,
              action: "crm.contact.search",
            });
          }
          if (action === "workspace.approval.claimResume") {
            return replyOk({
              checkpoint: {
                stepIndex: 0,
                totalSteps: 1,
                workingDir: null,
                remainingSteps: [
                  {
                    stepIndex: 0,
                    title: "Local Gated Step",
                    kind: "action",
                    spec: {
                      action: "crm.contact.search",
                      input: {},
                      requiresApproval: true,
                    },
                  },
                ],
                resumeContext: {
                  scheduleName: "Local Rehydrate Pipeline",
                  threadMode: "persistent",
                  outputs: [],
                },
              },
            });
          }
          if (action === "crm.contact.search") {
            stepCalls += 1;
            return replyOk({ items: [] });
          }
          if (action === "automations.schedule.reportPaired") {
            reports.push(body.input ?? {});
            return replyOk({ status: "succeeded" });
          }
          if (action === "agents.paired.claimRun") {
            return replyOk({ claim: null });
          }
          return replyOk({ ok: true });
        });
        return;
      }
      res.writeHead(404).end();
    });
    server.on("connection", (s) => {
      sockets.add(s);
      s.on("close", () => sockets.delete(s));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
      blobsDir: path.join(appDataDir, "blobs"),
    });
    const reg = new WorkspaceConnectionRegistry({ store });
    await reg.connectLocal({
      baseUrl,
      name: "Local Mode",
      installationId: "inst-local-rehyd",
      personalToken: "oe_user_local_rehyd",
      memberId: "mem-local-rehyd",
    });
    const host = new ThreadHost({
      store,
      appDataDir,
      drivers: [new FakeDriver()],
      connectionRegistry: reg,
    });
    const runner = new PairedRunner({
      store,
      threadHost: host,
      connectionRegistry: reg,
      minBackoffMs: 250,
      maxBackoffMs: 500,
    });

    try {
      const localCfg = {
        id: "local",
        name: "Local Mode",
        baseUrl,
        token: "oe_user_local_rehyd",
      };
      runner.setLocalWorkspace(localCfg);
      await waitUntil(
        async () =>
          runner.pausedCheckpointCount === 1 &&
          (await store.listPausedCheckpoints()).length === 1,
      );
      assert.equal(runner.pausedCheckpointCount, 1);

      // Simulate stop_local_workspace clearing in-memory local checkpoints
      runner.setLocalWorkspace(null);
      assert.equal(runner.pausedCheckpointCount, 0);

      // Approve while stopped, then reconnect Local Mode -> rehydrates and resumes
      approvedUpstream = true;
      runner.setLocalWorkspace(localCfg);
      await waitUntil(
        async () =>
          stepCalls === 1 &&
          reports.some((r) => r["exitCode"] === 0) &&
          (await store.listPausedCheckpoints()).length === 0,
      );
      assert.equal(stepCalls, 1);
    } finally {
      await runner.close();
      await host.close();
      await store.close();
      for (const c of sseClients) c.end();
      for (const s of sockets) s.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("suspends pipeline when step.kind='action' returns PendingApprovalOutcome (pending_veto with autoRunsAt), never runs downstream steps until veto_elapsed, and fails cleanly when vetoed", async () => {
    const appDataDir = makeTempDir("runner-action-pending-");
    const futureAutoRunsAt = new Date(Date.now() + 60_000).toISOString();
    let runCounter = 0;
    let allowNextClaim = true;
    let currentApprovalStatus: "pending_veto" | "approved" | "vetoed" = "pending_veto";
    let currentResolution: string | undefined;
    let currentVersion = 1;
    let currentApprovalId = "11111111-1111-4111-8111-111111111111";
    const step0Calls: string[] = [];
    const step1Calls: string[] = [];
    const vetoCalls: Array<Record<string, unknown>> = [];
    const reports: Array<Record<string, unknown>> = [];
    const notifications: Array<Record<string, unknown>> = [];
    const runUpdates: Array<Record<string, unknown>> = [];
    const sockets = new Set<Socket>();
    const sseClients = new Set<http.ServerResponse>();

    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/api/events") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(": ok\n\n");
        sseClients.add(res);
        req.on("close", () => sseClients.delete(res));
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/actions") {
        let raw = "";
        req.on("data", (c) => (raw += c.toString("utf8")));
        req.on("end", () => {
          const body = JSON.parse(raw) as {
            action?: string;
            input?: Record<string, unknown>;
          };
          const action = body.action ?? "";
          const replyOk = (payload: unknown) => {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ result: payload }));
          };
          if (action === "workspace.member.whoami") {
            return replyOk({
              userId: "mem-act-1",
              role: "owner",
              installationId: "inst-act-1",
            });
          }
          if (action === "workspace.approval.list") {
            return replyOk({
              rows: [
                {
                  id: currentApprovalId,
                  agentId: "agent-1",
                  runId: null,
                  action: "crm.deal.update",
                  riskTier: "external_effect",
                  input: { dealId: "d-1" },
                  reason: "Veto window active",
                  status: currentApprovalStatus,
                  version: currentVersion,
                  requestedAt: new Date().toISOString(),
                  resolvedBy: null,
                  resolvedAt: null,
                  resolutionNote: null,
                  executionReceiptKey: null,
                  vetoExpiresAt: futureAutoRunsAt,
                  futureUnknownField: "skew-ok",
                },
              ],
              nextAfter: null,
            });
          }
          if (action === "automations.schedule.claimPaired") {
            if (allowNextClaim && runCounter < 2) {
              allowNextClaim = false;
              runCounter += 1;
              currentApprovalId =
                runCounter === 1
                  ? "11111111-1111-4111-8111-111111111111"
                  : "22222222-2222-4222-8222-222222222222";
              return replyOk({
                runs: [
                  {
                    run: {
                      id: `00000000-0000-4000-8000-40000000000${runCounter}`,
                      leaseToken: `00000000-0000-4000-9000-40000000000${runCounter}`,
                    },
                    job: {
                      id: "sched-act-1",
                      name: "Action Suspension Pipeline",
                      mode: "script",
                      threadMode: "persistent",
                      scriptConfig: {
                        steps: [
                          {
                            stepIndex: 0,
                            title: "External Action Step",
                            kind: "action",
                            spec: { action: "crm.deal.update", input: { dealId: "d-1" } },
                          },
                          {
                            stepIndex: 1,
                            title: "Downstream Step",
                            kind: "action",
                            spec: { action: "crm.note.create", input: { text: "done" } },
                          },
                        ],
                      },
                    },
                  },
                ],
              });
            }
            return replyOk({ runs: [] });
          }
          if (action === "crm.deal.update") {
            step0Calls.push(currentApprovalId);
            return replyOk({
              status: "pending_approval",
              approvalId: currentApprovalId,
              autoRunsAt: futureAutoRunsAt,
              extraSkewField: 42,
            });
          }
          if (action === "crm.note.create") {
            step1Calls.push(String(body.input?.["text"] ?? ""));
            return replyOk({ id: "note-1", created: true });
          }
          if (action === "workspace.approval.get") {
            return replyOk({
              id: body.input?.["id"],
              agentId: "agent-1",
              runId: null,
              action: "crm.deal.update",
              riskTier: "external_effect",
              input: { dealId: "d-1" },
              reason: "Veto window",
              status: currentApprovalStatus,
              ...(currentResolution ? { resolution: currentResolution } : {}),
              version: currentVersion,
              requestedAt: new Date().toISOString(),
              resolvedBy: currentApprovalStatus === "pending_veto" ? null : "system",
              resolvedAt:
                currentApprovalStatus === "pending_veto" ? null : new Date().toISOString(),
              resolutionNote: null,
              executionReceiptKey:
                currentApprovalStatus === "approved" ? "rcpt-veto-1" : null,
              vetoExpiresAt: futureAutoRunsAt,
            });
          }
          if (action === "workspace.approval.veto") {
            vetoCalls.push(body.input ?? {});
            currentApprovalStatus = "vetoed";
            currentResolution = "vetoed";
            currentVersion += 1;
            return replyOk({
              id: body.input?.["id"],
              status: "vetoed",
              version: currentVersion,
            });
          }
          if (action === "workspace.approval.claimResume") {
            throw new Error("claimResume must NOT be called for action-level pending_approval");
          }
          if (action === "automations.schedule.reportPaired") {
            reports.push(body.input ?? {});
            return replyOk({
              id: body.input?.["runId"],
              status: body.input?.["pausedForApproval"]
                ? "paused_approval"
                : body.input?.["resumeAfterApproval"]
                  ? "running"
                  : body.input?.["exitCode"] === 0
                    ? "succeeded"
                    : "failed",
            });
          }
          if (action === "automations.schedule.renewPairedLease") {
            return replyOk({
              scheduleRunId: body.input?.["runId"],
              leaseExpiresAt: new Date(Date.now() + 300_000).toISOString(),
            });
          }
          if (action === "agents.paired.claimRun") {
            return replyOk({ claim: null });
          }
          res.writeHead(404);
          res.end();
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.on("connection", (s) => {
      sockets.add(s);
      s.on("close", () => sockets.delete(s));
    });

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
    });
    const registry = new WorkspaceConnectionRegistry({ store });
    const host = new ThreadHost({
      store,
      appDataDir,
      drivers: [new FakeDriver()],
      connectionRegistry: registry,
    });
    const runner = new PairedRunner({
      store,
      threadHost: host,
      connectionRegistry: registry,
      minBackoffMs: 100,
      maxBackoffMs: 500,
      hooks: {
        onApprovalNotification: (ev) => notifications.push(ev as unknown as Record<string, unknown>),
        onRunUpdate: (ev) => runUpdates.push(ev as unknown as Record<string, unknown>),
      },
    });

    try {
      const wsCfg = [
        {
          id: "ws-act-1",
          name: "Action Cloud",
          baseUrl,
          token: "oe_user_action_suspend",
        },
      ];
      await registry.syncPairedWorkspaces(wsCfg);
      await runner.syncWorkspaces(wsCfg, []);

      // 1. Wait for Step 0 pending_approval to suspend pipeline WITHOUT running Step 1
      await waitUntil(
        async () =>
          runner.pausedCheckpointCount === 1 &&
          reports.some(
            (r) =>
              r["runId"] === "00000000-0000-4000-8000-400000000001" &&
              r["pausedForApproval"] === true &&
              r["approvalId"] === "11111111-1111-4111-8111-111111111111",
          ),
      );
      assert.equal(step0Calls.length, 1);
      assert.equal(
        step1Calls.length,
        0,
        "Downstream Step 1 must NOT run while action step is pending_approval",
      );
      assert.ok(
        runUpdates.some(
          (u) => u["id"] === "00000000-0000-4000-8000-400000000001" && u["status"] === "paused_approval",
        ),
      );
      assert.ok(
        notifications.some(
          (n) =>
            n["approvalId"] === "11111111-1111-4111-8111-111111111111" &&
            n["status"] === "pending_veto",
        ),
      );

      // Verify ThreadHost projected the workspace_approval_link without expiring pending_veto
      const threads = await host.listThreads({ workspaceConnectionId: "ws-act-1" });
      assert.equal(threads.length, 1);
      const snapWhilePaused = await host.getThreadSnapshot(threads[0]!.id);
      const activeLink = snapWhilePaused.interactions.find(
        (i) => i.kind === "workspace_approval_link" && i.status === "pending",
      );
      assert.ok(activeLink, "Expected active workspace_approval_link for pending_veto");
      assert.equal(activeLink.payload["approvalStatus"], "pending_veto");
      assert.equal(activeLink.payload["vetoExpiresAt"], futureAutoRunsAt);

      // Refresh link while still pending_veto must keep interaction pending
      await host.refreshWorkspaceApprovalLink({
        workspaceId: "ws-act-1",
        approval: {
          id: "11111111-1111-4111-8111-111111111111",
          agentId: "agent-1",
          runId: null,
          action: "crm.deal.update",
          riskTier: "external_effect",
          input: { dealId: "d-1" },
          reason: "Veto window",
          status: "pending_veto",
          version: 1,
          requestedAt: new Date().toISOString(),
          resolvedBy: null,
          resolvedAt: null,
          resolutionNote: null,
          executionReceiptKey: null,
          vetoExpiresAt: futureAutoRunsAt,
        },
      });
      const snapAfterRefresh = await host.getThreadSnapshot(threads[0]!.id);
      assert.equal(
        snapAfterRefresh.interactions.filter(
          (i) => i.kind === "workspace_approval_link" && i.status === "pending",
        ).length,
        1,
      );

      // Waking while still pending_veto must NOT execute Step 1
      await runner.wakeWorkspace("ws-act-1");
      assert.equal(step1Calls.length, 0);
      assert.equal(runner.pausedCheckpointCount, 1);

      // 2. Veto elapsed -> status becomes approved with resolution="veto_elapsed" -> Step 1 runs & completes!
      currentApprovalStatus = "approved";
      currentResolution = "veto_elapsed";
      currentVersion = 2;
      await runner.wakeWorkspace("ws-act-1");
      await waitUntil(
        () =>
          step1Calls.length === 1 &&
          reports.some((r) => r["runId"] === "00000000-0000-4000-8000-400000000001" && r["exitCode"] === 0),
      );
      assert.equal(step0Calls.length, 1, "Suspended action Step 0 must NOT be re-invoked on resume");
      assert.equal(runner.pausedCheckpointCount, 0);

      // 3. Second pipeline run: pending_veto -> explicitly vetoed via runner.resolveApproval({ decision: "veto" }) -> fails cleanly without running Step 1
      currentApprovalStatus = "pending_veto";
      currentResolution = undefined;
      currentVersion = 1;
      allowNextClaim = true;
      await runner.wakeWorkspace("ws-act-1");
      await waitUntil(
        () =>
          runner.pausedCheckpointCount === 1 &&
          reports.some(
            (r) =>
              r["runId"] === "00000000-0000-4000-8000-400000000002" &&
              r["pausedForApproval"] === true &&
              r["approvalId"] === "22222222-2222-4222-8222-222222222222",
          ),
      );
      assert.equal(step1Calls.length, 1);

      await runner.resolveApproval({
        workspaceId: "ws-act-1",
        approvalId: "22222222-2222-4222-8222-222222222222",
        decision: "veto",
        expectedVersion: 1,
      });
      await waitUntil(
        () =>
          runner.pausedCheckpointCount === 0 &&
          reports.some((r) => r["runId"] === "00000000-0000-4000-8000-400000000002" && r["exitCode"] === 1),
      );
      assert.equal(vetoCalls.length, 1);
      assert.equal(step1Calls.length, 1, "Vetoed pipeline must NEVER execute Step 1");
      assert.ok(
        runUpdates.some(
          (u) =>
            u["id"] === "00000000-0000-4000-8000-400000000002" &&
            u["status"] === "failed" &&
            typeof u["error"] === "string" &&
            u["error"].toLowerCase().includes("vetoed"),
        ),
      );
    } finally {
      await runner.close();
      await host.close();
      await store.close();
      for (const c of sseClients) c.end();
      for (const s of sockets) s.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});

describe("Phase 5 NDJSON BYOK credentials and Git/Worktree RPCs", () => {
  it("delivers BYOK credentials strictly in memory, blocks DB leakage, and dispatches git.* / thread.git* / worktree.* / updateEnvironment RPCs", async () => {
    const appDataDir = makeTempDir("p5-ndjson-app-");
    const root = makeTempDir("p5-ndjson-repo-");
    const repoDir = path.join(root, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, "main.ts"), "export const v = 1;\n");
    execFileSync("git", ["add", "main.ts"], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "init"], {
      cwd: repoDir,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
    });

    const sidecarEntry = path.resolve(import.meta.dirname, "index.ts");
    const child = spawn(process.execPath, [sidecarEntry], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, NODE_TEST_CONTEXT: "1" },
    });

    const messages: Array<Record<string, unknown>> = [];
    let buf = "";
    child.stdout.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      let idx: number;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) messages.push(JSON.parse(line) as Record<string, unknown>);
      }
    });

    const waitUntilMsg = async (pred: () => boolean, timeoutMs = 8_000) => {
      const deadline = Date.now() + timeoutMs;
      while (!pred()) {
        if (Date.now() > deadline) {
          throw new Error("Timed out waiting for sidecar NDJSON message");
        }
        await new Promise((r) => setTimeout(r, 20));
      }
    };

    const sendRpc = async (id: string, method: string, params: unknown) => {
      child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      await waitUntilMsg(() =>
        messages.some((m) => m["type"] === "response" && m["id"] === id),
      );
      return messages.find((m) => m["type"] === "response" && m["id"] === id)!;
    };

    const secretKey = "sk-test-phase5-ndjson-secret-value";
    try {
      await waitUntilMsg(() => messages.some((m) => m["type"] === "ready"));
      const init = await sendRpc("init-1", "initialize", {
        protocolVersion: 1,
        appDataDir,
        grantedFolders: [root],
        workspaces: [
          {
            id: "ws-p5",
            name: "P5 WS",
            baseUrl: "http://127.0.0.1:9",
            token: "oe_user_p5",
          },
        ],
        byokCredentials: { openai: secretKey },
      });
      assert.equal(init["ok"], true);

      const probeBefore = await sendRpc("pr-1", "provider.probe", {
        providerId: "byok",
      });
      assert.equal(probeBefore["ok"], true);
      assert.equal(
        (
          probeBefore["result"] as {
            probes: Record<string, { available: boolean }>;
          }
        ).probes["byok"]?.available,
        true,
      );

      const clearResp = await sendRpc("byok-clear", "set_byok_credentials", {
        credentials: { openai: null },
      });
      assert.equal(clearResp["ok"], true);

      const probeAfter = await sendRpc("pr-2", "provider.probe", {
        providerId: "byok",
      });
      assert.equal(probeAfter["ok"], true);
      assert.equal(
        (
          probeAfter["result"] as {
            probes: Record<string, { available: boolean; errorCode?: string }>;
          }
        ).probes["byok"]?.available,
        false,
      );
      assert.equal(
        (
          probeAfter["result"] as {
            probes: Record<string, { errorCode?: string }>;
          }
        ).probes["byok"]?.errorCode,
        "UNAUTHENTICATED",
      );

      // Secret must never appear in any outbound NDJSON message or threads.db
      assert.equal(JSON.stringify(messages).includes(secretKey), false);
      const dbBytes = fs.readFileSync(path.join(appDataDir, "threads.db"));
      assert.equal(dbBytes.includes(secretKey), false);

      // git.inspectRepo
      const inspectResp = await sendRpc("gi-1", "git.inspectRepo", {
        folderPath: repoDir,
      });
      assert.equal(inspectResp["ok"], true);
      assert.equal(
        (inspectResp["result"] as { isGitRepo: boolean }).isGitRepo,
        true,
      );

      // Create workspace-only thread (fake provider), then escalate to git-worktree
      const created = await sendRpc("th-1", "thread.create", {
        workspaceConnectionId: "ws-p5",
        providerId: "fake",
        capabilityProfile: "business",
        environmentKind: "workspace-only",
      });
      assert.equal(created["ok"], true);
      const ndjsonThreadId = (
        created["result"] as { thread: { id: string } }
      ).thread.id;

      const escFail = await sendRpc("esc-fail", "thread.updateEnvironment", {
        threadId: ndjsonThreadId,
        capabilityProfile: "code-execution",
        environmentKind: "git-worktree",
        environmentConfig: { cwd: repoDir },
      });
      assert.equal(escFail["ok"], false);
      assert.equal(escFail["code"], "ESCALATION_CONFIRMATION_REQUIRED");

      const escOk = await sendRpc("esc-ok", "thread.updateEnvironment", {
        threadId: ndjsonThreadId,
        capabilityProfile: "code-execution",
        environmentKind: "git-worktree",
        environmentConfig: { cwd: repoDir },
        confirmEscalation: true,
      });
      assert.equal(escOk["ok"], true);
      const wtCwd = (
        escOk["result"] as {
          thread: { environmentConfig: { cwd: string } };
        }
      ).thread.environmentConfig.cwd;
      fs.writeFileSync(path.join(wtCwd, "main.ts"), "export const v = 99;\n");

      const statusResp = await sendRpc("gs-1", "thread.gitStatus", {
        threadId: ndjsonThreadId,
      });
      assert.equal(statusResp["ok"], true);
      assert.equal(
        (statusResp["result"] as { files: Array<{ path: string }> }).files[0]?.path,
        "main.ts",
      );

      const diffResp = await sendRpc("gd-1", "thread.gitDiff", {
        threadId: ndjsonThreadId,
      });
      assert.equal(diffResp["ok"], true);
      assert.equal(
        (diffResp["result"] as { files: Array<{ path: string }> }).files[0]?.path,
        "main.ts",
      );

      const stageResp = await sendRpc("gst-1", "thread.gitStage", {
        threadId: ndjsonThreadId,
        filePaths: ["main.ts"],
      });
      assert.equal(stageResp["ok"], true);

      const unstageResp = await sendRpc("gun-1", "thread.gitUnstage", {
        threadId: ndjsonThreadId,
        filePaths: ["main.ts"],
      });
      assert.equal(unstageResp["ok"], true);

      const revertResp = await sendRpc("grev-1", "thread.gitRevertFile", {
        threadId: ndjsonThreadId,
        filePath: "main.ts",
      });
      assert.equal(revertResp["ok"], true);

      const wtInspect = await sendRpc("wti-1", "thread.worktree.inspect", {
        threadId: ndjsonThreadId,
      });
      assert.equal(wtInspect["ok"], true);
      assert.equal(
        (wtInspect["result"] as { safeToRemove: boolean }).safeToRemove,
        true,
      );

      // Non-boolean flags on destructive/escalation RPCs must fail closed with INVALID_ARGUMENT
      const badConfirm = await sendRpc("bad-bool-1", "thread.updateEnvironment", {
        threadId: ndjsonThreadId,
        capabilityProfile: "code-execution",
        environmentKind: "git-worktree",
        environmentConfig: { cwd: repoDir },
        confirmEscalation: "false",
      });
      assert.equal(badConfirm["ok"], false);
      assert.equal(badConfirm["code"], "INVALID_ARGUMENT");

      const badStageAll = await sendRpc("bad-bool-2", "thread.gitStage", {
        threadId: ndjsonThreadId,
        all: "false",
      });
      assert.equal(badStageAll["ok"], false);
      assert.equal(badStageAll["code"], "INVALID_ARGUMENT");

      const badRevertFlag = await sendRpc("bad-bool-3", "thread.gitRevertFile", {
        threadId: ndjsonThreadId,
        filePath: "main.ts",
        includeUntracked: "false",
      });
      assert.equal(badRevertFlag["ok"], false);
      assert.equal(badRevertFlag["code"], "INVALID_ARGUMENT");

      const badForce = await sendRpc("bad-bool-4", "thread.worktree.remove", {
        threadId: ndjsonThreadId,
        force: "false",
      });
      assert.equal(badForce["ok"], false);
      assert.equal(badForce["code"], "INVALID_ARGUMENT");

      const badArchiveWt = await sendRpc("bad-bool-5", "thread.archive", {
        threadId: ndjsonThreadId,
        archived: true,
        removeWorktree: "false",
      });
      assert.equal(badArchiveWt["ok"], false);
      assert.equal(badArchiveWt["code"], "INVALID_ARGUMENT");

      const wtRemove = await sendRpc("wtr-1", "thread.worktree.remove", {
        threadId: ndjsonThreadId,
      });
      assert.equal(wtRemove["ok"], true);
      assert.equal(fs.existsSync(wtCwd), false);

      const closePromise = new Promise<number | null>((resolve) => {
        if (child.exitCode !== null) resolve(child.exitCode);
        else child.once("close", resolve);
      });
      await sendRpc("shut-1", "shutdown", {});
      assert.equal(await closePromise, 0);
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
    }
  });

  it("supports provider.listModels, cached provider.list, ProbedProviderEntry[] compatibility on provider.probe, and cache invalidation on set_provider_overrides / set_byok_credentials", async () => {
    const dir = makeTempDir("oe-sidecar-stage3-");
    const appDataDir = path.join(dir, "app-data");
    const sidecarEntry = path.join(import.meta.dirname, "index.ts");

    const child = spawn(process.execPath, [sidecarEntry], {
      cwd: dir,
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        NODE_TEST_CONTEXT: "1",
        OWNEVERYTHING_ENABLE_FAKE_DRIVER: "1",
      },
    });

    const messages: Array<Record<string, unknown>> = [];
    let buf = "";
    child.stdout.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      let idx: number;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) messages.push(JSON.parse(line) as Record<string, unknown>);
      }
    });

    const waitUntilMsg = async (pred: () => boolean, timeoutMs = 8_000) => {
      const deadline = Date.now() + timeoutMs;
      while (!pred()) {
        if (Date.now() > deadline) {
          throw new Error("Timed out waiting for sidecar NDJSON message");
        }
        await new Promise((r) => setTimeout(r, 20));
      }
    };

    const sendRpc = async (
      id: string,
      method: string,
      params: Record<string, unknown>,
    ): Promise<Record<string, unknown>> => {
      child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
      await waitUntilMsg(() =>
        messages.some((m) => m["type"] === "response" && m["id"] === id),
      );
      return messages.find((m) => m["type"] === "response" && m["id"] === id)!;
    };

    try {
      await waitUntilMsg(() => messages.some((m) => m["type"] === "ready"));
      const init = await sendRpc("init-1", "initialize", {
        protocolVersion: 1,
        appDataDir,
        resolvedPath: "",
        workspaces: [
          {
            id: "ws-s3",
            name: "Stage 3",
            baseUrl: "http://127.0.0.1:9",
            token: "tok",
          },
        ],
      });
      assert.equal(init["ok"], true);

      // 1. provider.listModels returns catalogs + providers
      const lm = await sendRpc("lm-1", "provider.listModels", {
        providerId: "byok",
      });
      assert.equal(lm["ok"], true);
      const lmRes = lm["result"] as {
        catalogs: Record<
          string,
          { providerId: string; source: string; health: { authenticated?: boolean } }
        >;
        providers: Array<{ id: string; discoverySource?: string }>;
      };
      assert.equal(lmRes.catalogs["byok"]?.providerId, "byok");
      assert.equal(lmRes.catalogs["byok"]?.source, "static");
      assert.equal(lmRes.catalogs["byok"]?.health.authenticated, false);
      assert.ok(lmRes.providers.some((p) => p.id === "fake"));

      // 2. provider.list merges cached catalogs non-blockingly
      const pl = await sendRpc("pl-1", "provider.list", {});
      assert.equal(pl["ok"], true);
      const plRes = pl["result"] as {
        providers: Array<{ id: string }>;
        catalogs?: Record<string, { providerId: string }>;
      };
      assert.equal(plRes.catalogs?.["byok"]?.providerId, "byok");

      // 3. set_byok_credentials invalidates BYOK cache; subsequent provider.probe sees authenticated=true + ProbedProviderEntry[]
      const setByok = await sendRpc("byok-1", "set_byok_credentials", {
        credentials: { openai: "sk-proj-stage3" },
      });
      assert.equal(setByok["ok"], true);

      const pr = await sendRpc("pr-byok", "provider.probe", {
        providerId: "byok",
      });
      assert.equal(pr["ok"], true);
      const prRes = pr["result"] as {
        probes: Record<string, { available: boolean; authenticated?: boolean }>;
        providers: Array<{
          capabilities: { id: string };
          health: { available: boolean; authenticated?: boolean };
        }>;
        catalogs?: Record<string, { health: { authenticated?: boolean } }>;
      };
      assert.equal(prRes.probes["byok"]?.available, true);
      assert.equal(prRes.probes["byok"]?.authenticated, true);
      assert.equal(prRes.providers[0]?.capabilities.id, "byok");
      assert.equal(prRes.providers[0]?.health.available, true);
      assert.equal(prRes.catalogs?.["byok"]?.health.authenticated, true);

      // 4. set_provider_overrides invalidates discovery cache
      const setOv = await sendRpc("ov-1", "set_provider_overrides", {
        providerOverrides: { codex: "/nonexistent/override/codex" },
      });
      assert.equal(setOv["ok"], true);
      const lmCodex = await sendRpc("lm-codex", "provider.listModels", {
        providerId: "codex",
      });
      assert.equal(lmCodex["ok"], true);
      const lmCodexRes = lmCodex["result"] as {
        catalogs: Record<
          string,
          { source: string; health: { overridePath?: string | null; installed?: boolean } }
        >;
      };
      assert.equal(lmCodexRes.catalogs["codex"]?.source, "fallback");
      assert.equal(
        lmCodexRes.catalogs["codex"]?.health.overridePath,
        "/nonexistent/override/codex",
      );
      assert.equal(lmCodexRes.catalogs["codex"]?.health.installed, false);

      const closePromise = new Promise<number | null>((resolve) => {
        if (child.exitCode !== null) resolve(child.exitCode);
        else child.once("close", resolve);
      });
      await sendRpc("shut-1", "shutdown", {});
      assert.equal(await closePromise, 0);
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
    }
  });
});

describe("Wave 2 Track D: Sidecar approval veto, runNow, and version-skew tolerance", () => {
  it("parses PendingApprovalOutcome, ApprovalPage, and workspace.approval.resolved with version-skew fields safely", () => {
    assert.deepEqual(
      parsePendingApprovalOutcome({
        status: "pending_approval",
        approvalId: "11111111-1111-4111-8111-111111111111",
        autoRunsAt: "2026-12-19T03:00:00.000Z",
        newerProtocolField: { nested: true },
      }),
      {
        status: "pending_approval",
        approvalId: "11111111-1111-4111-8111-111111111111",
        autoRunsAt: "2026-12-19T03:00:00.000Z",
      },
    );
    assert.equal(parsePendingApprovalOutcome({ status: "ok" }), null);

    const page = normalizeWorkspaceApprovalPage({
      rows: [
        {
          id: "appr-skew-1",
          action: "crm.deal.update",
          status: "pending_veto",
          version: 2,
          vetoExpiresAt: "2026-12-19T03:00:00.000Z",
          extraFutureField: 123,
        },
        {
          id: "appr-skew-2",
          action: "crm.note.create",
          status: "future_status_v2",
          version: 1,
        },
        { invalid: true },
      ],
      nextAfter: null,
    });
    assert.equal(page.rows.length, 2);
    assert.equal(page.rows[0]?.status, "pending_veto");
    assert.equal(page.rows[1]?.status, "future_status_v2" as never);

    assert.deepEqual(
      parseWorkspaceApprovalResolvedEvent({
        approvalId: "appr-1",
        status: "approved",
        resolution: "veto_elapsed",
        unknownFutureFlag: true,
      }),
      {
        approvalId: "appr-1",
        status: "approved",
        resolution: "veto_elapsed",
      },
    );
  });

  it("routes list_approvals (pending_veto/vetoed/expired), resolve_approval (veto/run_now), and handles older backends without veto/runNow", async () => {
    const appDataDir = makeTempDir("w2d-sidecar-ndjson-");
    const observedActions: Array<{ action: string; input: Record<string, unknown> }> = [];
    let simulateOldServer = false;

    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/api/events") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(": ok\n\n");
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/actions") {
        let raw = "";
        req.on("data", (c) => (raw += c.toString("utf8")));
        req.on("end", () => {
          const body = JSON.parse(raw) as {
            action?: string;
            input?: Record<string, unknown>;
          };
          const action = body.action ?? "";
          observedActions.push({ action, input: body.input ?? {} });
          const reply = (payload: unknown) => {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ result: payload }));
          };
          if (action === "workspace.member.whoami") {
            return reply({
              userId: "mem-ndjson",
              role: "owner",
              installationId: "inst-ndjson",
            });
          }
          if (action === "workspace.approval.list") {
            return reply({
              rows: [
                {
                  id: "appr-pv-1",
                  agentId: "agent-1",
                  runId: null,
                  action: "crm.deal.update",
                  riskTier: "external_effect",
                  input: {},
                  reason: "Veto window",
                  status: "pending_veto",
                  version: 1,
                  requestedAt: "2026-12-19T00:00:00.000Z",
                  resolvedBy: null,
                  resolvedAt: null,
                  resolutionNote: null,
                  executionReceiptKey: null,
                  vetoExpiresAt: "2026-12-19T03:00:00.000Z",
                },
                {
                  id: "appr-vetoed-1",
                  agentId: "agent-1",
                  runId: null,
                  action: "email.send",
                  riskTier: "external_effect",
                  input: {},
                  reason: null,
                  status: "vetoed",
                  version: 2,
                  requestedAt: "2026-12-19T00:00:00.000Z",
                  resolvedBy: "mem-ndjson",
                  resolvedAt: "2026-12-19T00:05:00.000Z",
                  resolutionNote: null,
                  executionReceiptKey: null,
                },
              ],
              nextAfter: null,
            });
          }
          if (action === "workspace.approval.veto" || action === "workspace.approval.runNow") {
            if (simulateOldServer) {
              res.writeHead(404, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  code: "UNKNOWN_ACTION",
                  error: `Unknown action: ${action}`,
                }),
              );
              return;
            }
            return reply({
              id: body.input?.["id"],
              action: "crm.deal.update",
              status: action === "workspace.approval.veto" ? "vetoed" : "approved",
              version: Number(body.input?.["expectedVersion"] ?? 1) + 1,
            });
          }
          if (action === "automations.schedule.claimPaired") {
            return reply({ runs: [] });
          }
          if (action === "agents.paired.claimRun") {
            return reply({ claim: null });
          }
          res.writeHead(404).end();
        });
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const sidecarEntry = path.resolve(import.meta.dirname, "index.ts");
    const child = spawn(process.execPath, [sidecarEntry], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, NODE_TEST_CONTEXT: "1" },
    });

    const messages: Array<Record<string, unknown>> = [];
    let buf = "";
    child.stdout.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      let idx: number;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) messages.push(JSON.parse(line) as Record<string, unknown>);
      }
    });

    const sendRpc = async (
      id: string,
      method: string,
      params: Record<string, unknown>,
    ): Promise<Record<string, unknown>> => {
      const startIdx = messages.length;
      child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
      const deadline = Date.now() + 8_000;
      for (;;) {
        const hit = messages.slice(startIdx).find((m) => m["id"] === id);
        if (hit) return hit;
        if (Date.now() > deadline) throw new Error(`RPC timeout for ${method}`);
        await new Promise((r) => setTimeout(r, 15));
      }
    };

    try {
      const deadline = Date.now() + 8_000;
      while (!messages.some((m) => m["type"] === "ready")) {
        if (Date.now() > deadline) throw new Error("Timed out waiting for ready");
        await new Promise((r) => setTimeout(r, 15));
      }

      const init = await sendRpc("init-1", "initialize", {
        protocolVersion: 1,
        appDataDir,
        workspaces: [
          {
            id: "ws-w2d",
            name: "Wave2D",
            baseUrl,
            token: "oe_user_w2d_1",
          },
        ],
      });
      assert.equal(init["ok"], true);

      const listRes = await sendRpc("list-1", "list_approvals", {
        workspaceId: "ws-w2d",
      });
      assert.equal(listRes["ok"], true);
      const listed = listRes["result"] as Array<{ approval: { id: string; status: string } }>;
      assert.equal(listed.length, 2);
      assert.equal(listed[0]?.approval.status, "pending_veto");
      assert.equal(listed[1]?.approval.status, "vetoed");

      const vetoRes = await sendRpc("veto-1", "resolve_approval", {
        workspaceId: "ws-w2d",
        approvalId: "appr-pv-1",
        decision: "veto",
        expectedVersion: 1,
      });
      assert.equal(vetoRes["ok"], true);
      assert.ok(
        observedActions.some(
          (c) =>
            c.action === "workspace.approval.veto" &&
            c.input["id"] === "appr-pv-1" &&
            c.input["expectedVersion"] === 1,
        ),
      );

      const runNowRes = await sendRpc("runnow-1", "resolve_approval", {
        workspaceId: "ws-w2d",
        approvalId: "appr-pv-1",
        decision: "run_now",
        expectedVersion: 2,
      });
      assert.equal(runNowRes["ok"], true);
      assert.ok(
        observedActions.some(
          (c) =>
            c.action === "workspace.approval.runNow" &&
            c.input["id"] === "appr-pv-1" &&
            c.input["expectedVersion"] === 2,
        ),
      );

      // Older backend without workspace.approval.veto returns clean UNSUPPORTED_ACTION without crashing
      simulateOldServer = true;
      const oldServerRes = await sendRpc("veto-old-1", "resolve_approval", {
        workspaceId: "ws-w2d",
        approvalId: "appr-pv-1",
        decision: "veto",
        expectedVersion: 3,
      });
      assert.equal(oldServerRes["ok"], false);
      assert.equal(oldServerRes["code"], "UNSUPPORTED_ACTION");

      const closePromise = new Promise<number | null>((resolve) => {
        if (child.exitCode !== null) resolve(child.exitCode);
        else child.once("close", resolve);
      });
      await sendRpc("shut-2", "shutdown", {});
      assert.equal(await closePromise, 0);
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("preserves older pending and pending_veto approvals when >50 newer resolved rows exist and tolerates older-server pending_veto filter rejection", async () => {
    const appDataDir = makeTempDir("oe-p15-approvals-");
    const sockets = new Set<Socket>();
    let rejectPendingVetoFilter = false;

    const baseTimeMs = Date.parse("2026-12-18T12:00:00.000Z");
    const oldPending = {
      id: "appr-old-pending",
      agentId: "agent-1",
      runId: null,
      action: "crm.deal.update",
      riskTier: "external_effect",
      input: { dealId: "d-old-1" },
      reason: "Older pending approval",
      status: "pending",
      version: 1,
      requestedAt: new Date(baseTimeMs - 120_000).toISOString(),
      resolvedBy: null,
      resolvedAt: null,
      resolutionNote: null,
      executionReceiptKey: null,
    };
    const oldPendingVeto = {
      id: "appr-old-veto",
      agentId: "agent-1",
      runId: null,
      action: "crm.deal.update",
      riskTier: "external_effect",
      input: { dealId: "d-old-2" },
      reason: "Older pending_veto approval",
      status: "pending_veto",
      vetoExpiresAt: new Date(baseTimeMs + 300_000).toISOString(),
      version: 1,
      requestedAt: new Date(baseTimeMs - 60_000).toISOString(),
      resolvedBy: null,
      resolvedAt: null,
      resolutionNote: null,
      executionReceiptKey: null,
    };
    const resolvedRows = Array.from({ length: 60 }, (_, idx) => ({
      id: `appr-resolved-${String(idx).padStart(2, "0")}`,
      agentId: "agent-1",
      runId: null,
      action: "crm.note.create",
      riskTier: "external_effect",
      input: { idx },
      reason: `Resolved ${idx}`,
      status: "approved",
      version: 2,
      requestedAt: new Date(baseTimeMs + idx * 1000).toISOString(),
      resolvedBy: "user-1",
      resolvedAt: new Date(baseTimeMs + idx * 1000 + 500).toISOString(),
      resolutionNote: null,
      executionReceiptKey: `rcpt-${idx}`,
    })).reverse();

    const allRows = [...resolvedRows, oldPendingVeto, oldPending];

    const server = http.createServer((req, res) => {
      if (req.method === "GET" && req.url === "/api/events") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(": ok\n\n");
        return;
      }
      if (req.method === "POST" && req.url === "/api/actions") {
        let raw = "";
        req.on("data", (chunk) => {
          raw += chunk;
        });
        req.on("end", () => {
          const body = JSON.parse(raw) as {
            action?: string;
            input?: Record<string, unknown>;
          };
          const replyOk = (result: unknown) => {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ result }));
          };
          if (body.action === "workspace.approval.list") {
            const limit =
              typeof body.input?.["limit"] === "number"
                ? body.input["limit"]
                : 50;
            const status = body.input?.["status"];
            if (status === "pending_veto" && rejectPendingVetoFilter) {
              res.writeHead(400, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify({
                  error: "Invalid approval status: pending_veto",
                  code: "INVALID_INPUT",
                }),
              );
              return;
            }
            const filtered =
              typeof status === "string"
                ? allRows.filter((r) => r.status === status)
                : allRows;
            replyOk({ rows: filtered.slice(0, limit), nextAfter: null });
            return;
          }
          if (
            body.action === "automations.schedule.claimPaired" ||
            body.action === "agents.paired.claimRun"
          ) {
            replyOk({
              claims: [],
              claim: null,
              schedules: [],
            });
            return;
          }
          if (body.action === "automations.schedule.list") {
            replyOk([]);
            return;
          }
          res.writeHead(404);
          res.end();
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.on("connection", (s) => {
      sockets.add(s);
      s.on("close", () => sockets.delete(s));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
    });
    const notifications: Array<Record<string, unknown>> = [];
    const runner = new PairedRunner({
      store,
      minBackoffMs: 80,
      maxBackoffMs: 250,
      hooks: {
        onApprovalNotification: (ev) =>
          notifications.push(ev as unknown as Record<string, unknown>),
      },
    });

    try {
      await runner.syncWorkspaces(
        [
          {
            id: "ws-p15",
            name: "P15 Cloud",
            baseUrl,
            token: "oe_user_p15",
          },
        ],
        [],
      );

      // Polling sync must notify both older active items even though >50 resolved items are newer
      await waitUntil(
        () =>
          notifications.some((n) => n["approvalId"] === "appr-old-pending") &&
          notifications.some((n) => n["approvalId"] === "appr-old-veto"),
      );

      const listed = await runner.listApprovals("ws-p15");
      assert.equal(listed.length, 52);
      assert.ok(
        listed.some(
          (item) =>
            item.approval.id === "appr-old-pending" &&
            item.approval.status === "pending",
        ),
        "Older pending approval must not be crowded out by >50 newer resolved rows",
      );
      assert.ok(
        listed.some(
          (item) =>
            item.approval.id === "appr-old-veto" &&
            item.approval.status === "pending_veto",
        ),
        "Older pending_veto approval must not be crowded out by >50 newer resolved rows",
      );

      // Older backend rejecting status="pending_veto" falls back cleanly to pending + recent
      rejectPendingVetoFilter = true;
      const client = new WorkspaceClient({
        workspaceId: "ws-p15",
        baseUrl,
        token: "oe_user_p15",
      });
      const fallbackMerged = await fetchWorkspaceApprovalsMerged(client, 50);
      assert.equal(fallbackMerged.length, 51);
      assert.ok(
        fallbackMerged.some((a) => a.id === "appr-old-pending"),
        "Fallback merge must still preserve older pending approvals",
      );
    } finally {
      await runner.close();
      await store.close();
      for (const s of sockets) s.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("refuses resuming an action-step suspension if server run transitioned to skipped_offline", async () => {
    const appDataDir = makeTempDir("oe-p17-lease-lost-");
    const sockets = new Set<Socket>();
    const step1Calls: string[] = [];
    const runUpdates: Array<Record<string, unknown>> = [];

    let claimedOnce = false;
    let approvalStatus = "pending";
    let serverRunStatus = "running";
    const approvalId = "22222222-2222-4222-8222-222222222222";

    const server = http.createServer((req, res) => {
      if (req.method === "GET" && req.url === "/api/events") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(": ok\n\n");
        return;
      }
      if (req.method === "POST" && req.url === "/api/actions") {
        let raw = "";
        req.on("data", (chunk) => {
          raw += chunk;
        });
        req.on("end", () => {
          const body = JSON.parse(raw) as {
            action?: string;
            input?: Record<string, unknown>;
          };
          const replyOk = (result: unknown) => {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ result }));
          };
          switch (body.action) {
            case "workspace.member.whoami":
              replyOk({
                userId: "mem-lost-1",
                role: "owner",
                installationId: "inst-lost-1",
              });
              return;
            case "workspace.approval.list":
              replyOk({ rows: [], nextAfter: null });
              return;
            case "automations.schedule.list":
              replyOk([]);
              return;
            case "agents.paired.claimRun":
              replyOk({ claim: null });
              return;
            case "automations.schedule.claimPaired":
              if (claimedOnce) {
                replyOk({ runs: [] });
                return;
              }
              claimedOnce = true;
              replyOk({
                runs: [
                  {
                    run: {
                      id: "00000000-0000-4000-8000-d00000000001",
                      leaseToken: "00000000-0000-4000-9000-d00000000001",
                    },
                    job: {
                      id: "sched-lost-1",
                      name: "Action Lease Check",
                      mode: "script",
                      threadMode: "persistent",
                      scriptConfig: {
                        steps: [
                          {
                            stepIndex: 0,
                            title: "External update",
                            kind: "action",
                            spec: {
                              action: "crm.deal.update",
                              input: { dealId: "d-lost" },
                            },
                          },
                          {
                            stepIndex: 1,
                            title: "Downstream note",
                            kind: "action",
                            spec: {
                              action: "crm.note.create",
                              input: { text: "Must not run" },
                            },
                          },
                        ],
                      },
                    },
                  },
                ],
              });
              return;
            case "crm.deal.update":
              replyOk({
                status: "pending_approval",
                approvalId,
              });
              return;
            case "crm.note.create":
              step1Calls.push(String(body.input?.["text"] ?? ""));
              replyOk({ id: "note-unexpected" });
              return;
            case "automations.schedule.reportPaired":
              if (body.input?.["pausedForApproval"]) {
                serverRunStatus = "paused_approval";
              }
              replyOk({ id: body.input?.["runId"], status: serverRunStatus });
              return;
            case "automations.schedule.runs":
              replyOk({
                runs: [
                  {
                    id: "00000000-0000-4000-8000-d00000000001",
                    organizationId: "org-1",
                    scheduleId: "sched-lost-1",
                    mode: "script",
                    executionTarget: "paired_desktop",
                    status: serverRunStatus,
                    leaseToken: null,
                    leaseExpiresAt: null,
                    startedAt: new Date().toISOString(),
                    finishedAt:
                      serverRunStatus === "skipped_offline"
                        ? new Date().toISOString()
                        : null,
                    exitCode: null,
                    stdoutSummary: null,
                    error:
                      serverRunStatus === "skipped_offline"
                        ? "Lease expired"
                        : null,
                    createdAt: new Date().toISOString(),
                    updatedAt: new Date().toISOString(),
                  },
                ],
              });
              return;
            case "workspace.approval.get":
              replyOk({
                id: approvalId,
                agentId: "agent-1",
                runId: null,
                action: "crm.deal.update",
                riskTier: "external_effect",
                input: { dealId: "d-lost" },
                reason: "Needs approval",
                status: approvalStatus,
                version: approvalStatus === "approved" ? 2 : 1,
                requestedAt: new Date().toISOString(),
                resolvedBy: approvalStatus === "approved" ? "user-1" : null,
                resolvedAt:
                  approvalStatus === "approved"
                    ? new Date().toISOString()
                    : null,
                resolutionNote: null,
                executionReceiptKey: null,
              });
              return;
            default:
              res.writeHead(404);
              res.end();
          }
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.on("connection", (s) => {
      sockets.add(s);
      s.on("close", () => sockets.delete(s));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
    });
    const registry = new WorkspaceConnectionRegistry({ store });
    const host = new ThreadHost({
      store,
      appDataDir,
      drivers: [new FakeDriver()],
      connectionRegistry: registry,
    });
    const runner = new PairedRunner({
      store,
      threadHost: host,
      connectionRegistry: registry,
      minBackoffMs: 80,
      maxBackoffMs: 250,
      hooks: {
        onRunUpdate: (ev) =>
          runUpdates.push(ev as unknown as Record<string, unknown>),
      },
    });

    try {
      const wsCfg = [
        {
          id: "ws-lost-1",
          name: "Lost Lease Cloud",
          baseUrl,
          token: "oe_user_lost",
        },
      ];
      await registry.syncPairedWorkspaces(wsCfg);
      await runner.syncWorkspaces(wsCfg, []);

      await waitUntil(() => runner.pausedCheckpointCount === 1);
      assert.equal(step1Calls.length, 0);

      // Server run transitions to skipped_offline before approval is approved
      serverRunStatus = "skipped_offline";
      approvalStatus = "approved";
      await runner.wakeWorkspace("ws-lost-1");

      await waitUntil(
        () =>
          runner.pausedCheckpointCount === 0 &&
          runUpdates.some(
            (u) => u["id"] === "00000000-0000-4000-8000-d00000000001" && u["status"] === "failed",
          ),
      );
      assert.equal(
        step1Calls.length,
        0,
        "Downstream Step 1 must NOT execute after server run became skipped_offline",
      );
      const failUpdate = runUpdates.find(
        (u) => u["id"] === "00000000-0000-4000-8000-d00000000001" && u["status"] === "failed",
      );
      assert.ok(failUpdate);
      assert.match(String(failUpdate["error"] ?? ""), /skipped_offline/);

      const threads = await host.listThreads({
        workspaceConnectionId: "ws-lost-1",
      });
      assert.equal(threads.length, 1);
      const snap = await host.getThreadSnapshot(threads[0]!.id);
      const failedTurn = snap.turns.find(
        (t) => t.id === "turn-00000000-0000-4000-8000-d00000000001-s0",
      );
      assert.equal(failedTurn?.status, "failed");
    } finally {
      await runner.close();
      await host.close();
      await store.close();
      for (const s of sockets) s.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("Paired runner fails closed when scheduleRunId is absent from server runs, sends paired schedule lease headers on action steps, and keeps lease renewal active during action-approval resume", async () => {
    const appDataDir = makeTempDir("oe-p12-fail-closed-");
    const sockets = new Set<Socket>();
    const actionHeaders: Array<{
      action: string;
      runIdHeader: string | string[] | undefined;
      leaseHeader: string | string[] | undefined;
    }> = [];
    const renewCalls: Array<{ runId: unknown; leaseToken: unknown }> = [];
    const step1Calls: string[] = [];
    const reports: Array<Record<string, unknown>> = [];
    const runUpdates: Array<Record<string, unknown>> = [];

    let claimIndex = 0;
    let allowNextClaim = true;
    let includeRunInList = true;
    const runStates: Record<string, string> = {
      "00000000-0000-4000-8000-500000000001": "running",
      "00000000-0000-4000-8000-500000000002": "running",
    };
    const approvalStatuses: Record<string, string> = {
      "33333333-3333-4333-8333-333333333331": "pending",
      "33333333-3333-4333-8333-333333333332": "pending",
    };

    const server = http.createServer((req, res) => {
      if (req.method === "GET" && req.url === "/api/events") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(": ok\n\n");
        return;
      }
      if (req.method === "POST" && req.url === "/api/actions") {
        let raw = "";
        req.on("data", (chunk) => {
          raw += chunk;
        });
        req.on("end", () => {
          const body = JSON.parse(raw) as {
            action?: string;
            input?: Record<string, unknown>;
          };
          const replyOk = (result: unknown) => {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ result }));
          };
          switch (body.action) {
            case "workspace.member.whoami":
              replyOk({
                userId: "mem-p12",
                role: "owner",
                installationId: "inst-p12",
              });
              return;
            case "workspace.approval.list":
              replyOk({ rows: [], nextAfter: null });
              return;
            case "automations.schedule.list":
              replyOk([]);
              return;
            case "agents.paired.claimRun":
              replyOk({ claim: null });
              return;
            case "automations.schedule.claimPaired":
              if (!allowNextClaim || claimIndex >= 4) {
                replyOk({ runs: [] });
                return;
              }
              allowNextClaim = false;
              claimIndex += 1;
              replyOk({
                runs: [
                  {
                    run: {
                      id: `00000000-0000-4000-8000-50000000000${claimIndex}`,
                      leaseToken: `00000000-0000-4000-9000-50000000000${claimIndex}`,
                    },
                    job: {
                      id: "sched-p12",
                      name: "Action Lease & Fail-Closed",
                      mode: "script",
                      threadMode: "persistent",
                      scriptConfig: {
                        steps: [
                          {
                            stepIndex: 0,
                            title: "External update",
                            kind: "action",
                            spec: {
                              action: "crm.deal.update",
                              input: { dealId: `d-p12-${claimIndex}` },
                            },
                          },
                          {
                            stepIndex: 1,
                            title: "Downstream note",
                            kind: "action",
                            spec: {
                              action: "crm.note.create",
                              input: { text: `note-p12-${claimIndex}` },
                            },
                          },
                        ],
                      },
                    },
                  },
                ],
              });
              return;
            case "crm.deal.update": {
              actionHeaders.push({
                action: "crm.deal.update",
                runIdHeader: req.headers["x-owneverything-schedule-run-id"],
                leaseHeader: req.headers["x-owneverything-schedule-lease"],
              });
              const approvalId =
                body.input?.["dealId"] === "d-p12-1"
                  ? "33333333-3333-4333-8333-333333333331"
                  : "33333333-3333-4333-8333-333333333332";
              replyOk({
                status: "pending_approval",
                approvalId,
              });
              return;
            }
            case "crm.note.create": {
              actionHeaders.push({
                action: "crm.note.create",
                runIdHeader: req.headers["x-owneverything-schedule-run-id"],
                leaseHeader: req.headers["x-owneverything-schedule-lease"],
              });
              step1Calls.push(String(body.input?.["text"] ?? ""));
              setTimeout(() => {
                replyOk({ id: "note-p12-ok" });
              }, 140);
              return;
            }
            case "automations.schedule.reportPaired": {
              reports.push(body.input ?? {});
              const rId = String(body.input?.["runId"] ?? "");
              if (body.input?.["pausedForApproval"]) {
                runStates[rId] = "paused_approval";
              } else if (body.input?.["resumeAfterApproval"]) {
                runStates[rId] = "running";
              } else {
                runStates[rId] =
                  body.input?.["exitCode"] === 0 ? "succeeded" : "failed";
              }
              replyOk({
                id: rId,
                status: runStates[rId],
              });
              return;
            }
            case "automations.schedule.renewPairedLease": {
              const rId = String(body.input?.["runId"] ?? "");
              const st = runStates[rId] ?? "running";
              if (st !== "running") {
                res.writeHead(409, { "Content-Type": "application/json" });
                res.end(
                  JSON.stringify({
                    code: "CONFLICT",
                    error: `Scheduled run is ${st}, not running`,
                  }),
                );
                return;
              }
              renewCalls.push({
                runId: body.input?.["runId"],
                leaseToken: body.input?.["leaseToken"],
              });
              replyOk({
                scheduleRunId: body.input?.["runId"],
                leaseExpiresAt: new Date(Date.now() + 300_000).toISOString(),
              });
              return;
            }
            case "automations.schedule.runs":
              if (!includeRunInList) {
                replyOk({ runs: [] });
                return;
              }
              replyOk({
                runs: [
                  {
                    id: "00000000-0000-4000-8000-500000000002",
                    organizationId: "org-1",
                    scheduleId: "sched-p12",
                    idempotencyKey: "k-p12-2",
                    triggerKind: "cron",
                    scheduledFor: new Date().toISOString(),
                    mode: "script",
                    executionTarget: "paired_desktop",
                    status: "paused_approval",
                    agentRunId: null,
                    approvalId: "33333333-3333-4333-8333-333333333332",
                    leaseToken: null,
                    leaseExpiresAt: null,
                    startedAt: new Date().toISOString(),
                    finishedAt: null,
                    exitCode: null,
                    stdoutSummary: null,
                    error: null,
                    createdAt: new Date().toISOString(),
                    updatedAt: new Date().toISOString(),
                  },
                ],
              });
              return;
            case "workspace.approval.get": {
              const id = String(body.input?.["id"] ?? "");
              const st = approvalStatuses[id] ?? "pending";
              replyOk({
                id,
                agentId: "agent-1",
                runId: null,
                action: "crm.deal.update",
                riskTier: "external_effect",
                input: {},
                reason: "Needs approval",
                status: st,
                version: st === "approved" ? 2 : 1,
                requestedAt: new Date().toISOString(),
                resolvedBy: st === "approved" ? "user-1" : null,
                resolvedAt: st === "approved" ? new Date().toISOString() : null,
                resolutionNote: null,
                executionReceiptKey: null,
              });
              return;
            }
            default:
              res.writeHead(404);
              res.end();
          }
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.on("connection", (s) => {
      sockets.add(s);
      s.on("close", () => sockets.delete(s));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
    });
    const registry = new WorkspaceConnectionRegistry({ store });
    const host = new ThreadHost({
      store,
      appDataDir,
      drivers: [new FakeDriver()],
      connectionRegistry: registry,
    });
    const runner = new PairedRunner({
      store,
      threadHost: host,
      connectionRegistry: registry,
      minBackoffMs: 80,
      maxBackoffMs: 250,
      leaseRenewIntervalMs: 30,
      hooks: {
        onRunUpdate: (ev) =>
          runUpdates.push(ev as unknown as Record<string, unknown>),
      },
    });

    try {
      const wsCfg = [
        {
          id: "ws-p12",
          name: "P12 Cloud",
          baseUrl,
          token: "oe_user_p12",
        },
      ];
      await registry.syncPairedWorkspaces(wsCfg);
      await runner.syncWorkspaces(wsCfg, []);

      // 1. Run 1 suspends with paired schedule lease headers attached on step 0 action call
      await waitUntil(() => runner.pausedCheckpointCount === 1);
      const step0Header = actionHeaders.find(
        (h) =>
          h.action === "crm.deal.update" &&
          h.runIdHeader === "00000000-0000-4000-8000-500000000001",
      );
      assert.ok(step0Header);
      assert.equal(step0Header.leaseHeader, "00000000-0000-4000-9000-500000000001");

      // Missing run in automations.schedule.runs must fail closed on approval resolution
      includeRunInList = false;
      approvalStatuses["33333333-3333-4333-8333-333333333331"] = "approved";
      await runner.wakeWorkspace("ws-p12");
      await waitUntil(
        () =>
          runner.pausedCheckpointCount === 0 &&
          runUpdates.some(
            (u) => u["id"] === "00000000-0000-4000-8000-500000000001" && u["status"] === "failed",
          ),
      );
      assert.equal(
        step1Calls.length,
        0,
        "Missing scheduleRunId in automations.schedule.runs must fail closed without executing remaining steps",
      );
      const missingRunFail = runUpdates.find(
        (u) => u["id"] === "00000000-0000-4000-8000-500000000001" && u["status"] === "failed",
      );
      assert.match(String(missingRunFail?.["error"] ?? ""), /not found/i);

      // 2. Run 2 suspends, resumes with positive run confirmation, renews lease, and sends headers on Step 1
      includeRunInList = true;
      allowNextClaim = true;
      await runner.wakeWorkspace("ws-p12");
      await waitUntil(
        () =>
          runner.pausedCheckpointCount === 1 &&
          reports.some(
            (r) =>
              r["runId"] === "00000000-0000-4000-8000-500000000002" && r["pausedForApproval"] === true,
          ),
      );

      renewCalls.length = 0;
      approvalStatuses["33333333-3333-4333-8333-333333333332"] = "approved";
      await runner.wakeWorkspace("ws-p12");
      await waitUntil(
        () =>
          runner.pausedCheckpointCount === 0 &&
          reports.some(
            (r) => r["runId"] === "00000000-0000-4000-8000-500000000002" && r["exitCode"] === 0,
          ),
      );
      assert.deepEqual(step1Calls, ["note-p12-2"]);
      assert.ok(
        reports.some(
          (r) =>
            r["runId"] === "00000000-0000-4000-8000-500000000002" &&
            r["resumeAfterApproval"] === true &&
            r["approvalId"] === "33333333-3333-4333-8333-333333333332",
        ),
        "Runner must reactivate paused lease via reportPaired({ resumeAfterApproval: true }) before resuming steps",
      );
      const step1Header = actionHeaders.find(
        (h) =>
          h.action === "crm.note.create" &&
          h.runIdHeader === "00000000-0000-4000-8000-500000000002",
      );
      assert.ok(step1Header);
      assert.equal(step1Header.leaseHeader, "00000000-0000-4000-9000-500000000002");
      assert.ok(
        renewCalls.some(
          (c) =>
            c.runId === "00000000-0000-4000-8000-500000000002" &&
            c.leaseToken === "00000000-0000-4000-9000-500000000002",
        ),
        "Lease renewal (renewPairedLease) must stay active while resumed action-approval steps execute",
      );
    } finally {
      await runner.close();
      await host.close();
      await store.close();
      for (const s of sockets) s.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("fails closed when reportPaired resumeAfterApproval returns CONFLICT or local payload fails ReportPairedScheduledRun schema, while falling back cleanly on older v0.8.x servers", async () => {
    const appDataDir = makeTempDir("oe-resume-reactivate-");
    const sockets = new Set<Socket>();
    const step1Calls: string[] = [];
    const runUpdates: Array<Record<string, unknown>> = [];
    const reportResumeAttempts: Array<Record<string, unknown>> = [];

    let claimIndex = 0;
    let allowNextClaim = true;
    let resumeBehavior:
      | "conflict"
      | "older_v0_8_server"
      | "older_schema_400" = "conflict";
    const approvalStatuses: Record<string, string> = {
      "44444444-4444-4444-8444-444444444441": "pending",
      "44444444-4444-4444-8444-444444444442": "pending",
      "44444444-4444-4444-8444-444444444443": "pending",
      "44444444-4444-4444-8444-444444444444": "pending",
    };

    const server = http.createServer((req, res) => {
      if (req.method === "GET" && req.url === "/api/events") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(": ok\n\n");
        return;
      }
      if (req.method === "POST" && req.url === "/api/actions") {
        let raw = "";
        req.on("data", (chunk) => {
          raw += chunk;
        });
        req.on("end", () => {
          const body = JSON.parse(raw) as {
            action?: string;
            input?: Record<string, unknown>;
          };
          const replyOk = (result: unknown) => {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ result }));
          };
          switch (body.action) {
            case "workspace.member.whoami":
              replyOk({ userId: "mem-r", role: "owner", installationId: "inst-r" });
              return;
            case "workspace.approval.list":
              replyOk({ rows: [], nextAfter: null });
              return;
            case "automations.schedule.list":
              replyOk([]);
              return;
            case "agents.paired.claimRun":
              replyOk({ claim: null });
              return;
            case "automations.schedule.claimPaired":
              if (!allowNextClaim || claimIndex >= 4) {
                replyOk({ runs: [] });
                return;
              }
              allowNextClaim = false;
              claimIndex += 1;
              replyOk({
                runs: [
                  {
                    run: {
                      id:
                        claimIndex === 4
                          ? "corrupt-non-uuid-run"
                          : `00000000-0000-4000-8000-60000000000${claimIndex}`,
                      leaseToken:
                        claimIndex === 4
                          ? "corrupt-non-uuid-lease"
                          : `00000000-0000-4000-9000-60000000000${claimIndex}`,
                    },
                    job: {
                      id: "sched-ra",
                      name: "Reactivate Lease Check",
                      mode: "script",
                      threadMode: "persistent",
                      scriptConfig: {
                        steps: [
                          {
                            stepIndex: 0,
                            title: "External step",
                            kind: "action",
                            spec: { action: "crm.deal.update", input: { idx: claimIndex } },
                          },
                          {
                            stepIndex: 1,
                            title: "Followup step",
                            kind: "action",
                            spec: { action: "crm.note.create", input: { idx: claimIndex } },
                          },
                        ],
                      },
                    },
                  },
                ],
              });
              return;
            case "crm.deal.update": {
              const idx = Number(body.input?.["idx"] ?? 1);
              replyOk({
                status: "pending_approval",
                approvalId: `44444444-4444-4444-8444-44444444444${idx}`,
              });
              return;
            }
            case "crm.note.create":
              step1Calls.push(String(body.input?.["idx"] ?? ""));
              replyOk({ ok: true });
              return;
            case "automations.schedule.reportPaired":
              if (body.input?.["resumeAfterApproval"]) {
                reportResumeAttempts.push(body.input);
                if (resumeBehavior === "conflict") {
                  res.writeHead(409, { "Content-Type": "application/json" });
                  res.end(
                    JSON.stringify({
                      code: "CONFLICT",
                      error: "Scheduled run is already skipped_offline",
                    }),
                  );
                  return;
                }
                if (resumeBehavior === "older_v0_8_server") {
                  res.writeHead(400, { "Content-Type": "application/json" });
                  res.end(
                    JSON.stringify({
                      error: "Check the submitted fields",
                    }),
                  );
                  return;
                }
                res.writeHead(400, { "Content-Type": "application/json" });
                res.end(
                  JSON.stringify({
                    code: "INVALID_INPUT",
                    error: "Unrecognized key(s) in object: 'resumeAfterApproval'",
                  }),
                );
                return;
              }
              replyOk({
                id: body.input?.["runId"],
                status: body.input?.["pausedForApproval"]
                  ? "paused_approval"
                  : "succeeded",
              });
              return;
            case "automations.schedule.renewPairedLease":
              // v0.8.x server already implements renewPairedLease and returns 409 when run is paused_approval
              res.writeHead(409, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify({
                  error: `Scheduled run ${String(body.input?.["runId"] ?? "")} is paused_approval, not running`,
                }),
              );
              return;
            case "automations.schedule.runs":
              replyOk({
                runs: [1, 2, 3, 4].map((n) => ({
                  id:
                    n === 4
                      ? "corrupt-non-uuid-run"
                      : `00000000-0000-4000-8000-60000000000${n}`,
                  organizationId: "org-1",
                  scheduleId: "sched-ra",
                  idempotencyKey: `k-ra-${n}`,
                  triggerKind: "cron",
                  scheduledFor: new Date().toISOString(),
                  mode: "script",
                  executionTarget: "paired_desktop",
                  status: "paused_approval",
                  agentRunId: null,
                  approvalId: `44444444-4444-4444-8444-44444444444${n}`,
                  leaseToken: null,
                  leaseExpiresAt: null,
                  startedAt: new Date().toISOString(),
                  finishedAt: null,
                  exitCode: null,
                  stdoutSummary: null,
                  error: null,
                  createdAt: new Date().toISOString(),
                  updatedAt: new Date().toISOString(),
                })),
              });
              return;
            case "workspace.approval.get": {
              const id = String(body.input?.["id"] ?? "");
              const st = approvalStatuses[id] ?? "pending";
              replyOk({
                id,
                agentId: "agent-1",
                runId: null,
                action: "crm.deal.update",
                riskTier: "external_effect",
                input: {},
                reason: "Needs approval",
                status: st,
                version: st === "approved" ? 2 : 1,
                requestedAt: new Date().toISOString(),
                resolvedBy: st === "approved" ? "user-1" : null,
                resolvedAt: st === "approved" ? new Date().toISOString() : null,
                resolutionNote: null,
                executionReceiptKey: null,
              });
              return;
            }
            default:
              res.writeHead(404);
              res.end();
          }
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.on("connection", (s) => {
      sockets.add(s);
      s.on("close", () => sockets.delete(s));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
    });
    const registry = new WorkspaceConnectionRegistry({ store });
    const host = new ThreadHost({
      store,
      appDataDir,
      drivers: [new FakeDriver()],
      connectionRegistry: registry,
    });
    const runner = new PairedRunner({
      store,
      threadHost: host,
      connectionRegistry: registry,
      minBackoffMs: 80,
      maxBackoffMs: 250,
      hooks: {
        onRunUpdate: (ev) =>
          runUpdates.push(ev as unknown as Record<string, unknown>),
      },
    });

    try {
      const wsCfg = [
        { id: "ws-ra", name: "Reactivate Cloud", baseUrl, token: "oe_user_ra" },
      ];
      await registry.syncPairedWorkspaces(wsCfg);
      await runner.syncWorkspaces(wsCfg, []);

      // 1. 409 CONFLICT on resumeAfterApproval fails closed without executing Step 1
      await waitUntil(() => runner.pausedCheckpointCount === 1);
      resumeBehavior = "conflict";
      approvalStatuses["44444444-4444-4444-8444-444444444441"] = "approved";
      await runner.wakeWorkspace("ws-ra");
      await waitUntil(
        () =>
          runner.pausedCheckpointCount === 0 &&
          runUpdates.some((u) => u["id"] === "00000000-0000-4000-8000-600000000001" && u["status"] === "failed"),
      );
      assert.deepEqual(step1Calls, []);

      // 2. Older v0.8.x server: reportPaired returns 400 "Check the submitted fields" while renewPairedLease returns 409 "paused_approval, not running" -> falls back cleanly to unsupported and finishes
      resumeBehavior = "older_v0_8_server";
      allowNextClaim = true;
      await runner.wakeWorkspace("ws-ra");
      await waitUntil(() => runner.pausedCheckpointCount === 1);
      approvalStatuses["44444444-4444-4444-8444-444444444442"] = "approved";
      await runner.wakeWorkspace("ws-ra");
      await waitUntil(
        () =>
          runner.pausedCheckpointCount === 0 &&
          runUpdates.some((u) => u["id"] === "00000000-0000-4000-8000-600000000002" && u["status"] === "succeeded"),
      );
      assert.deepEqual(step1Calls, ["2"]);

      // 3. Older-backend explicit field-level 400 INVALID_INPUT rejecting resumeAfterApproval falls back cleanly
      resumeBehavior = "older_schema_400";
      allowNextClaim = true;
      await runner.wakeWorkspace("ws-ra");
      await waitUntil(() => runner.pausedCheckpointCount === 1);
      approvalStatuses["44444444-4444-4444-8444-444444444443"] = "approved";
      await runner.wakeWorkspace("ws-ra");
      await waitUntil(
        () =>
          runner.pausedCheckpointCount === 0 &&
          runUpdates.some((u) => u["id"] === "00000000-0000-4000-8000-600000000003" && u["status"] === "succeeded"),
      );
      assert.deepEqual(step1Calls, ["2", "3"]);

      // 4. Corrupted local non-UUID runId/leaseToken fails ReportPairedScheduledRun.safeParse immediately without calling reportPaired!
      const attemptsBeforeCorrupt = reportResumeAttempts.length;
      allowNextClaim = true;
      await runner.wakeWorkspace("ws-ra");
      await waitUntil(() => runner.pausedCheckpointCount === 1);
      approvalStatuses["44444444-4444-4444-8444-444444444444"] = "approved";
      await runner.wakeWorkspace("ws-ra");
      await waitUntil(
        () =>
          runner.pausedCheckpointCount === 0 &&
          runUpdates.some((u) => u["id"] === "corrupt-non-uuid-run" && u["status"] === "failed"),
      );
      assert.equal(reportResumeAttempts.length, attemptsBeforeCorrupt);
      assert.deepEqual(step1Calls, ["2", "3"]);
    } finally {
      await runner.close();
      await host.close();
      await store.close();
      for (const s of sockets) s.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("retains paused checkpoint across 503 transient resumeAfterApproval failure and completes cleanly on retry with identical idempotency key", async () => {
    const appDataDir = makeTempDir("oe-retry-reactivate-");
    const sockets = new Set<Socket>();
    const step1Calls: string[] = [];
    const runUpdates: Array<Record<string, unknown>> = [];
    const resumeIdempotencyKeys: string[] = [];
    let claimResumeCalls = 0;

    let claimIndex = 0;
    let allowNextClaim = true;
    let failResumeWith503 = true;
    let reportStatusOverride: null | 404 | 501 = null;
    let renewStatusOverride: null | 404 | 501 = null;
    let renewProbeCount = 0;
    let cpClaimed = false;
    const approvalStatuses: Record<string, string> = {
      "55555555-5555-4555-8555-555555555551": "pending",
      "55555555-5555-4555-8555-555555555552": "pending",
    };

    const server = http.createServer((req, res) => {
      if (req.method === "GET" && req.url === "/api/events") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(": ok\n\n");
        return;
      }
      if (req.method === "POST" && req.url === "/api/actions") {
        let raw = "";
        req.on("data", (chunk) => {
          raw += chunk;
        });
        req.on("end", () => {
          const body = JSON.parse(raw) as {
            action?: string;
            input?: Record<string, unknown>;
            idempotencyKey?: string;
          };
          const replyOk = (result: unknown) => {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ result }));
          };
          switch (body.action) {
            case "workspace.member.whoami":
              replyOk({ userId: "mem-tr", role: "owner", installationId: "inst-tr" });
              return;
            case "workspace.approval.list":
              replyOk({ rows: [], nextAfter: null });
              return;
            case "automations.schedule.list":
              replyOk([]);
              return;
            case "agents.paired.claimRun":
              replyOk({ claim: null });
              return;
            case "automations.schedule.claimPaired":
              if (!allowNextClaim || claimIndex >= 4) {
                replyOk({ runs: [] });
                return;
              }
              allowNextClaim = false;
              claimIndex += 1;
              if (claimIndex === 1) {
                replyOk({
                  runs: [
                    {
                      run: {
                      id: "00000000-0000-4000-8000-700000000001",
                      leaseToken: "00000000-0000-4000-9000-700000000001",
                    },
                      job: {
                        id: "sched-tr",
                        name: "Transient Reactivation Action",
                        mode: "script",
                        threadMode: "persistent",
                        scriptConfig: {
                          steps: [
                            {
                              stepIndex: 0,
                              title: "External step",
                              kind: "action",
                              spec: { action: "crm.deal.update", input: { idx: 1 } },
                            },
                            {
                              stepIndex: 1,
                              title: "Followup step",
                              kind: "action",
                              spec: { action: "crm.note.create", input: { idx: 1 } },
                            },
                          ],
                        },
                      },
                    },
                  ],
                });
              } else {
                replyOk({
                  runs: [
                    {
                      run: {
                      id: "00000000-0000-4000-8000-700000000002",
                      leaseToken: "00000000-0000-4000-9000-700000000002",
                    },
                      job: {
                        id: "sched-tr",
                        name: "Transient Reactivation Checkpoint",
                        mode: "script",
                        threadMode: "persistent",
                        scriptConfig: {
                          steps: [
                            {
                              stepIndex: 0,
                              title: "Gated step",
                              kind: "action",
                              requiresApproval: true,
                              spec: {
                                action: "crm.note.create",
                                input: { idx: 2 },
                                requiresApproval: true,
                              },
                            },
                          ],
                        },
                      },
                    },
                  ],
                });
              }
              return;
            case "crm.deal.update":
              replyOk({
                status: "pending_approval",
                approvalId: "55555555-5555-4555-8555-555555555551",
              });
              return;
            case "workspace.approval.requestCheckpoint":
              replyOk({
                status: "pending_approval",
                approvalId: "55555555-5555-4555-8555-555555555552",
                version: 1,
              });
              return;
            case "workspace.approval.claimResume":
              claimResumeCalls += 1;
              cpClaimed = true;
              replyOk({
                approvalId: "55555555-5555-4555-8555-555555555552",
                version: 3,
                checkpointState: "resumed",
                checkpoint: {
                  pipelineId: "schedule:sched-tr:00000000-0000-4000-8000-700000000002",
                  scheduleId: "sched-tr",
                  scheduleRunId: "00000000-0000-4000-8000-700000000002",
                  stepIndex: 0,
                  totalSteps: 1,
                  stepTitle: "Gated step",
                  commandPreview: "crm.note.create",
                  workingDir: null,
                  remainingSteps: [
                    {
                      stepIndex: 0,
                      title: "Gated step",
                      kind: "action",
                      spec: {
                        action: "crm.note.create",
                        input: { idx: 2 },
                        requiresApproval: true,
                      },
                    },
                  ],
                  resumeContext: {
                    outputs: [],
                    threadMode: "persistent",
                  },
                },
              });
              return;
            case "crm.note.create":
              step1Calls.push(String(body.input?.["idx"] ?? ""));
              replyOk({ ok: true });
              return;
            case "automations.schedule.reportPaired":
              if (body.input?.["resumeAfterApproval"]) {
                if (typeof body.idempotencyKey === "string") {
                  resumeIdempotencyKeys.push(body.idempotencyKey);
                }
                if (failResumeWith503) {
                  res.writeHead(503, { "Content-Type": "application/json" });
                  res.end(
                    JSON.stringify({
                      code: "SERVICE_UNAVAILABLE",
                      error: "Temporary database outage",
                    }),
                  );
                  return;
                }
                if (reportStatusOverride === 404) {
                  res.writeHead(404);
                  res.end();
                  return;
                }
                if (reportStatusOverride === 501) {
                  res.writeHead(501, { "Content-Type": "application/json" });
                  res.end(
                    JSON.stringify({
                      code: "NOT_IMPLEMENTED",
                      error: "Not implemented",
                    }),
                  );
                  return;
                }
                replyOk({ id: body.input?.["runId"], status: "running" });
                return;
              }
              replyOk({
                id: body.input?.["runId"],
                status: body.input?.["pausedForApproval"]
                  ? "paused_approval"
                  : "succeeded",
              });
              return;
            case "automations.schedule.renewPairedLease":
              renewProbeCount += 1;
              if (renewStatusOverride === 404) {
                res.writeHead(404);
                res.end();
                return;
              }
              if (renewStatusOverride === 501) {
                res.writeHead(501, { "Content-Type": "application/json" });
                res.end(
                  JSON.stringify({
                    code: "NOT_IMPLEMENTED",
                    error: "Not implemented",
                  }),
                );
                return;
              }
              replyOk({
                ok: true,
                scheduleRunId: body.input?.["runId"],
                leaseExpiresAt: new Date(Date.now() + 300_000).toISOString(),
              });
              return;
            case "automations.schedule.runs":
              replyOk({
                runs: [1, 2].map((n) => ({
                  id: `00000000-0000-4000-8000-70000000000${n}`,
                  organizationId: "org-1",
                  scheduleId: "sched-tr",
                  idempotencyKey: `k-tr-${n}`,
                  triggerKind: "cron",
                  scheduledFor: new Date().toISOString(),
                  mode: "script",
                  executionTarget: "paired_desktop",
                  status: "paused_approval",
                  agentRunId: null,
                  approvalId: `55555555-5555-4555-8555-55555555555${n}`,
                  leaseToken: null,
                  leaseExpiresAt: null,
                  startedAt: new Date().toISOString(),
                  finishedAt: null,
                  exitCode: null,
                  stdoutSummary: null,
                  error: null,
                  createdAt: new Date().toISOString(),
                  updatedAt: new Date().toISOString(),
                })),
              });
              return;
            case "workspace.approval.get": {
              const id = String(body.input?.["id"] ?? "");
              const st = approvalStatuses[id] ?? "pending";
              const isCp = id.endsWith("552");
              replyOk({
                id,
                agentId: "agent-1",
                runId: null,
                action: isCp ? "runner.step.checkpoint" : "crm.deal.update",
                riskTier: "external_effect",
                input: {},
                reason: "Needs approval",
                status: st,
                ...(isCp
                  ? {
                      checkpointState:
                        st === "approved"
                          ? cpClaimed
                            ? "resumed"
                            : "ready_to_resume"
                          : "awaiting_approval",
                    }
                  : {}),
                version: st === "approved" ? (cpClaimed ? 3 : 2) : 1,
                requestedAt: new Date().toISOString(),
                resolvedBy: st === "approved" ? "user-1" : null,
                resolvedAt: st === "approved" ? new Date().toISOString() : null,
                resolutionNote: null,
                executionReceiptKey: null,
              });
              return;
            }
            default:
              res.writeHead(404);
              res.end();
          }
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.on("connection", (s) => {
      sockets.add(s);
      s.on("close", () => sockets.delete(s));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
    });
    const registry = new WorkspaceConnectionRegistry({ store });
    const host = new ThreadHost({
      store,
      appDataDir,
      drivers: [new FakeDriver()],
      connectionRegistry: registry,
    });
    const runner = new PairedRunner({
      store,
      threadHost: host,
      connectionRegistry: registry,
      minBackoffMs: 80,
      maxBackoffMs: 250,
      hooks: {
        onRunUpdate: (ev) =>
          runUpdates.push(ev as unknown as Record<string, unknown>),
      },
    });

    try {
      const wsCfg = [
        { id: "ws-tr", name: "Retry Cloud", baseUrl, token: "oe_user_tr" },
      ];
      await registry.syncPairedWorkspaces(wsCfg);
      await runner.syncWorkspaces(wsCfg, []);

      // 1. Action-approval run hits 503 on resumeAfterApproval -> retains checkpoint in memory & SQLite
      await waitUntil(() => runner.pausedCheckpointCount === 1);
      failResumeWith503 = true;
      approvalStatuses["55555555-5555-4555-8555-555555555551"] = "approved";
      await runner.wakeWorkspace("ws-tr");
      await waitUntil(() => resumeIdempotencyKeys.length === 1);

      assert.equal(runner.pausedCheckpointCount, 1);
      assert.equal((await store.listPausedCheckpoints()).length, 1);
      assert.equal(step1Calls.length, 0);
      assert.equal(
        runUpdates.some((u) => u["id"] === "00000000-0000-4000-8000-700000000001" && u["status"] === "failed"),
        false,
        "Transient 503 must NOT fail the scheduled run or discard its checkpoint",
      );

      // Bare HTTP 404 and 501 on reportPaired({ resumeAfterApproval: true }) must also classify as retry (keep checkpoint, execute 0 steps)
      failResumeWith503 = false;
      reportStatusOverride = 404;
      await runner.wakeWorkspace("ws-tr");
      await waitUntil(() => resumeIdempotencyKeys.length === 2);
      assert.equal(runner.pausedCheckpointCount, 1);
      assert.equal((await store.listPausedCheckpoints()).length, 1);
      assert.equal(step1Calls.length, 0);
      assert.equal(renewProbeCount, 0);

      reportStatusOverride = 501;
      await runner.wakeWorkspace("ws-tr");
      await waitUntil(() => resumeIdempotencyKeys.length === 3);
      assert.equal(runner.pausedCheckpointCount, 1);
      assert.equal((await store.listPausedCheckpoints()).length, 1);
      assert.equal(step1Calls.length, 0);
      assert.equal(renewProbeCount, 0);

      // Server recovers -> retry uses exact same deterministic idempotency key and completes
      reportStatusOverride = null;
      await runner.wakeWorkspace("ws-tr");
      await waitUntil(
        () =>
          runner.pausedCheckpointCount === 0 &&
          runUpdates.some((u) => u["id"] === "00000000-0000-4000-8000-700000000001" && u["status"] === "succeeded"),
      );
      assert.equal(resumeIdempotencyKeys.length, 4);
      assert.equal(
        resumeIdempotencyKeys[0],
        "resume-after-approval:00000000-0000-4000-8000-700000000001:55555555-5555-4555-8555-555555555551",
      );
      assert.equal(resumeIdempotencyKeys[3], resumeIdempotencyKeys[0]);
      assert.deepEqual(step1Calls, ["1"]);
      assert.equal((await store.listPausedCheckpoints()).length, 0);

      // 2. Checkpoint-resume run hits 503 after claimResume -> retains claimed checkpoint and completes on retry without re-claiming
      resumeIdempotencyKeys.length = 0;
      failResumeWith503 = true;
      allowNextClaim = true;
      await runner.wakeWorkspace("ws-tr");
      await waitUntil(() => runner.pausedCheckpointCount === 1);

      approvalStatuses["55555555-5555-4555-8555-555555555552"] = "approved";
      await runner.wakeWorkspace("ws-tr");
      await waitUntil(() => resumeIdempotencyKeys.length === 1);

      assert.equal(claimResumeCalls, 1);
      assert.equal(runner.pausedCheckpointCount, 1);
      assert.equal((await store.listPausedCheckpoints()).length, 1);
      assert.deepEqual(step1Calls, ["1"]);

      // 404 and 501 on renewPairedLease must also trigger retry (keep checkpoint, execute 0 steps), never fail open
      failResumeWith503 = false;
      renewProbeCount = 0;
      renewStatusOverride = 404;
      await runner.wakeWorkspace("ws-tr");
      await waitUntil(() => renewProbeCount >= 1 && resumeIdempotencyKeys.length === 2);
      assert.equal(runner.pausedCheckpointCount, 1);
      assert.equal((await store.listPausedCheckpoints()).length, 1);
      assert.deepEqual(step1Calls, ["1"]);

      renewStatusOverride = 501;
      await runner.wakeWorkspace("ws-tr");
      await waitUntil(() => renewProbeCount >= 2 && resumeIdempotencyKeys.length === 3);
      assert.equal(runner.pausedCheckpointCount, 1);
      assert.equal((await store.listPausedCheckpoints()).length, 1);
      assert.deepEqual(step1Calls, ["1"]);

      // Now renewPairedLease confirms active running lease -> completes
      renewStatusOverride = null;
      await runner.wakeWorkspace("ws-tr");
      await waitUntil(
        () =>
          runner.pausedCheckpointCount === 0 &&
          runUpdates.some((u) => u["id"] === "00000000-0000-4000-8000-700000000002" && u["status"] === "succeeded"),
      );
      assert.equal(claimResumeCalls, 1, "Retry must reuse already-claimed checkpoint without calling claimResume twice");
      assert.equal(resumeIdempotencyKeys.length, 4);
      assert.equal(
        resumeIdempotencyKeys[0],
        "resume-after-approval:00000000-0000-4000-8000-700000000002:55555555-5555-4555-8555-555555555552",
      );
      assert.equal(resumeIdempotencyKeys[3], resumeIdempotencyKeys[0]);
      assert.deepEqual(step1Calls, ["1", "2"]);
      assert.equal((await store.listPausedCheckpoints()).length, 0);
    } finally {
      await runner.close();
      await host.close();
      await store.close();
      for (const s of sockets) s.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("recovers lost claimResume HTTP response via persisted claimAttemptVersion and deterministic idempotency key", async () => {
    const appDataDir = makeTempDir("oe-claim-resume-recover-");
    const sockets = new Set<Socket>();
    const stepCalls: string[] = [];
    const runUpdates: Array<Record<string, unknown>> = [];
    const claimResumeAttempts: Array<{
      expectedVersion: unknown;
      idempotencyKey: string | undefined;
    }> = [];

    let claimed = false;
    let approvalStatus = "pending";
    let approvalVersion = 1;
    let checkpointState: "awaiting_approval" | "ready_to_resume" | "resumed" =
      "awaiting_approval";
    let runStatus = "running";
    let dropFirstClaimResumeResponse = true;
    const receiptByIdempotencyKey = new Map<string, unknown>();
    const approvalId = "66666666-6666-4666-8666-666666666661";

    const server = http.createServer((req, res) => {
      if (req.method === "GET" && req.url === "/api/events") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(": ok\n\n");
        return;
      }
      if (req.method === "POST" && req.url === "/api/actions") {
        let raw = "";
        req.on("data", (chunk) => {
          raw += chunk;
        });
        req.on("end", () => {
          const body = JSON.parse(raw) as {
            action?: string;
            input?: Record<string, unknown>;
            idempotencyKey?: string;
          };
          const replyOk = (result: unknown) => {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ result }));
          };
          switch (body.action) {
            case "workspace.member.whoami":
              replyOk({ userId: "mem-cr", role: "owner", installationId: "inst-cr" });
              return;
            case "workspace.approval.list":
              replyOk({ rows: [], nextAfter: null });
              return;
            case "automations.schedule.list":
              replyOk([]);
              return;
            case "agents.paired.claimRun":
              replyOk({ claim: null });
              return;
            case "automations.schedule.claimPaired":
              if (claimed) {
                replyOk({ runs: [] });
                return;
              }
              claimed = true;
              replyOk({
                runs: [
                  {
                    run: {
                      id: "00000000-0000-4000-8000-800000000001",
                      leaseToken: "00000000-0000-4000-9000-800000000001",
                    },
                    job: {
                      id: "sched-cr",
                      name: "ClaimResume Recovery",
                      mode: "script",
                      threadMode: "persistent",
                      scriptConfig: {
                        steps: [
                          {
                            stepIndex: 0,
                            title: "Gated step",
                            kind: "action",
                            requiresApproval: true,
                            spec: {
                              action: "crm.note.create",
                              input: { text: "recovered-ok" },
                              requiresApproval: true,
                            },
                          },
                        ],
                      },
                    },
                  },
                ],
              });
              return;
            case "workspace.approval.requestCheckpoint":
              replyOk({
                status: "pending_approval",
                approvalId,
                version: 1,
              });
              return;
            case "workspace.approval.claimResume": {
              const key = body.idempotencyKey ?? "";
              claimResumeAttempts.push({
                expectedVersion: body.input?.["expectedVersion"],
                idempotencyKey: body.idempotencyKey,
              });
              const cached = receiptByIdempotencyKey.get(key);
              if (cached) {
                replyOk(cached);
                return;
              }
              // Commit on server (checkpointState -> "resumed", version increments), then drop ACK
              checkpointState = "resumed";
              approvalVersion += 1;
              const payload = {
                approvalId,
                version: approvalVersion,
                checkpoint: {
                  pipelineId: "schedule:sched-cr:00000000-0000-4000-8000-800000000001",
                  scheduleId: "sched-cr",
                  scheduleRunId: "00000000-0000-4000-8000-800000000001",
                  stepIndex: 0,
                  totalSteps: 1,
                  stepTitle: "Gated step",
                  commandPreview: "crm.note.create",
                  workingDir: null,
                  remainingSteps: [
                    {
                      stepIndex: 0,
                      title: "Gated step",
                      kind: "action",
                      spec: {
                        action: "crm.note.create",
                        input: { text: "recovered-ok" },
                        requiresApproval: true,
                      },
                    },
                  ],
                  resumeContext: {
                    outputs: [],
                    threadMode: "persistent",
                  },
                },
              };
              receiptByIdempotencyKey.set(key, payload);
              if (dropFirstClaimResumeResponse) {
                dropFirstClaimResumeResponse = false;
                res.writeHead(503, { "Content-Type": "application/json" });
                res.end(
                  JSON.stringify({
                    code: "SERVICE_UNAVAILABLE",
                    error: "Connection dropped after commit",
                  }),
                );
                return;
              }
              replyOk(payload);
              return;
            }
            case "crm.note.create":
              stepCalls.push(String(body.input?.["text"] ?? ""));
              replyOk({ id: "note-cr-1" });
              return;
            case "automations.schedule.reportPaired":
              if (body.input?.["pausedForApproval"]) {
                runStatus = "paused_approval";
              } else if (body.input?.["resumeAfterApproval"]) {
                runStatus = "running";
              } else {
                runStatus = body.input?.["exitCode"] === 0 ? "succeeded" : "failed";
              }
              replyOk({ id: "00000000-0000-4000-8000-800000000001", status: runStatus });
              return;
            case "automations.schedule.renewPairedLease":
              if (runStatus !== "running") {
                res.writeHead(409, { "Content-Type": "application/json" });
                res.end(
                  JSON.stringify({
                    code: "CONFLICT",
                    error: `Scheduled run is ${runStatus}, not running`,
                  }),
                );
                return;
              }
              replyOk({
                scheduleRunId: "00000000-0000-4000-8000-800000000001",
                leaseExpiresAt: new Date(Date.now() + 300_000).toISOString(),
              });
              return;
            case "workspace.approval.get":
              replyOk({
                id: approvalId,
                agentId: "agent-1",
                runId: null,
                action: "runner.step.checkpoint",
                riskTier: "external_effect",
                input: {},
                reason: "Needs approval",
                status: approvalStatus,
                checkpointState,
                version: approvalVersion,
                requestedAt: new Date().toISOString(),
                resolvedBy: approvalStatus === "approved" ? "user-1" : null,
                resolvedAt:
                  approvalStatus === "approved"
                    ? new Date().toISOString()
                    : null,
                resolutionNote: null,
                executionReceiptKey: null,
              });
              return;
            default:
              res.writeHead(404);
              res.end();
          }
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.on("connection", (s) => {
      sockets.add(s);
      s.on("close", () => sockets.delete(s));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
    });
    const registry = new WorkspaceConnectionRegistry({ store });
    const host = new ThreadHost({
      store,
      appDataDir,
      drivers: [new FakeDriver()],
      connectionRegistry: registry,
    });
    const runner = new PairedRunner({
      store,
      threadHost: host,
      connectionRegistry: registry,
      minBackoffMs: 80,
      maxBackoffMs: 250,
      hooks: {
        onRunUpdate: (ev) =>
          runUpdates.push(ev as unknown as Record<string, unknown>),
      },
    });

    try {
      const wsCfg = [
        { id: "ws-cr", name: "ClaimRecover Cloud", baseUrl, token: "oe_user_cr" },
      ];
      await registry.syncPairedWorkspaces(wsCfg);
      await runner.syncWorkspaces(wsCfg, []);

      await waitUntil(() => runner.pausedCheckpointCount === 1);

      // Approve checkpoint; first claimResume commits on server (checkpointState -> "resumed", version -> 3) then drops ACK
      approvalStatus = "approved";
      approvalVersion = 2;
      checkpointState = "ready_to_resume";
      await runner.wakeWorkspace("ws-cr");
      await waitUntil(() => claimResumeAttempts.length === 1);

      // Checkpoint stays persisted with claimAttemptVersion=2 while server already moved to checkpointState="resumed", version=3
      assert.equal(checkpointState, "resumed");
      assert.equal(approvalVersion, 3);
      assert.equal(runner.pausedCheckpointCount, 1);
      const persistedAfterDrop = await store.listPausedCheckpoints();
      assert.equal(persistedAfterDrop.length, 1);
      assert.equal(
        persistedAfterDrop[0]!.checkpoint.resumeContext?.["claimAttemptVersion"],
        2,
      );

      // Next wakeAll replays claimResume with identical idempotency key + claimAttemptVersion=2 and completes!
      await runner.wakeAll();
      await waitUntil(
        () =>
          runner.pausedCheckpointCount === 0 &&
          runUpdates.some((u) => u["id"] === "00000000-0000-4000-8000-800000000001" && u["status"] === "succeeded"),
      );
      assert.equal(claimResumeAttempts.length, 2);
      assert.equal(claimResumeAttempts[0]!.idempotencyKey, `claim-resume:${approvalId}`);
      assert.equal(claimResumeAttempts[1]!.idempotencyKey, `claim-resume:${approvalId}`);
      assert.equal(claimResumeAttempts[0]!.expectedVersion, 2);
      assert.equal(claimResumeAttempts[1]!.expectedVersion, 2);
      assert.deepEqual(stepCalls, ["recovered-ok"]);
      assert.equal((await store.listPausedCheckpoints()).length, 0);
    } finally {
      await runner.close();
      await host.close();
      await store.close();
      for (const s of sockets) s.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("refuses executing resumed steps if replayed resumeAfterApproval succeeds after run became skipped_offline, failing closed on pre-execution renewPairedLease", async () => {
    const appDataDir = makeTempDir("oe-replayed-lease-check-");
    const sockets = new Set<Socket>();
    const step1Calls: string[] = [];
    const runUpdates: Array<Record<string, unknown>> = [];

    let claimed = false;
    let approvalStatus = "pending";
    let serverRunStatus = "running";
    let resumeCalls = 0;
    const approvalId = "77777777-7777-4777-8777-777777777771";

    const server = http.createServer((req, res) => {
      if (req.method === "GET" && req.url === "/api/events") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(": ok\n\n");
        return;
      }
      if (req.method === "POST" && req.url === "/api/actions") {
        let raw = "";
        req.on("data", (chunk) => {
          raw += chunk;
        });
        req.on("end", () => {
          const body = JSON.parse(raw) as {
            action?: string;
            input?: Record<string, unknown>;
          };
          const replyOk = (result: unknown) => {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ result }));
          };
          switch (body.action) {
            case "workspace.member.whoami":
              replyOk({ userId: "mem-rl", role: "owner", installationId: "inst-rl" });
              return;
            case "workspace.approval.list":
              replyOk({ rows: [], nextAfter: null });
              return;
            case "automations.schedule.list":
              replyOk([]);
              return;
            case "agents.paired.claimRun":
              replyOk({ claim: null });
              return;
            case "automations.schedule.claimPaired":
              if (claimed) {
                replyOk({ runs: [] });
                return;
              }
              claimed = true;
              replyOk({
                runs: [
                  {
                    run: {
                      id: "00000000-0000-4000-8000-900000000001",
                      leaseToken: "00000000-0000-4000-9000-900000000001",
                    },
                    job: {
                      id: "sched-rl",
                      name: "Replayed Resume Guard",
                      mode: "script",
                      threadMode: "persistent",
                      scriptConfig: {
                        steps: [
                          {
                            stepIndex: 0,
                            title: "External step",
                            kind: "action",
                            spec: { action: "crm.deal.update", input: {} },
                          },
                          {
                            stepIndex: 1,
                            title: "Must not run",
                            kind: "action",
                            spec: { action: "crm.note.create", input: { text: "stale" } },
                          },
                        ],
                      },
                    },
                  },
                ],
              });
              return;
            case "crm.deal.update":
              replyOk({ status: "pending_approval", approvalId });
              return;
            case "crm.note.create":
              step1Calls.push(String(body.input?.["text"] ?? ""));
              replyOk({ id: "unexpected" });
              return;
            case "automations.schedule.reportPaired":
              if (body.input?.["pausedForApproval"]) {
                serverRunStatus = "paused_approval";
                replyOk({ id: "00000000-0000-4000-8000-900000000001", status: "paused_approval" });
                return;
              }
              if (body.input?.["resumeAfterApproval"]) {
                resumeCalls += 1;
                if (resumeCalls === 1) {
                  // Server committed running briefly, dropped ACK, then lease swept to skipped_offline before retry
                  serverRunStatus = "skipped_offline";
                  res.writeHead(503, { "Content-Type": "application/json" });
                  res.end(JSON.stringify({ code: "SERVICE_UNAVAILABLE", error: "ACK dropped" }));
                  return;
                }
                // Replay cached receipt returns 200 even though serverRunStatus is now skipped_offline!
                replyOk({ id: "00000000-0000-4000-8000-900000000001", status: "running" });
                return;
              }
              replyOk({ id: "00000000-0000-4000-8000-900000000001", status: serverRunStatus });
              return;
            case "automations.schedule.runs":
              replyOk({
                runs: [
                  {
                    id: "00000000-0000-4000-8000-900000000001",
                    organizationId: "org-1",
                    scheduleId: "sched-rl",
                    idempotencyKey: "k-rl-1",
                    triggerKind: "cron",
                    scheduledFor: new Date().toISOString(),
                    mode: "script",
                    executionTarget: "paired_desktop",
                    // First attempt sees paused_approval; by retry it's still seen as running unless renewPairedLease catches skipped_offline (or even if runs list lagged!)
                    status: resumeCalls === 0 ? "paused_approval" : "running",
                    agentRunId: null,
                    approvalId,
                    leaseToken: null,
                    leaseExpiresAt: null,
                    startedAt: new Date().toISOString(),
                    finishedAt: null,
                    exitCode: null,
                    stdoutSummary: null,
                    error: null,
                    createdAt: new Date().toISOString(),
                    updatedAt: new Date().toISOString(),
                  },
                ],
              });
              return;
            case "automations.schedule.renewPairedLease":
              // Authoritative live lease check catches actual skipped_offline state!
              res.writeHead(409, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify({
                  code: "CONFLICT",
                  error: `Scheduled run is ${serverRunStatus}, not running`,
                }),
              );
              return;
            case "workspace.approval.get":
              replyOk({
                id: approvalId,
                agentId: "agent-1",
                runId: null,
                action: "crm.deal.update",
                riskTier: "external_effect",
                input: {},
                reason: "Needs approval",
                status: approvalStatus,
                version: approvalStatus === "approved" ? 2 : 1,
                requestedAt: new Date().toISOString(),
                resolvedBy: approvalStatus === "approved" ? "user-1" : null,
                resolvedAt:
                  approvalStatus === "approved"
                    ? new Date().toISOString()
                    : null,
                resolutionNote: null,
                executionReceiptKey: null,
              });
              return;
            default:
              res.writeHead(404);
              res.end();
          }
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.on("connection", (s) => {
      sockets.add(s);
      s.on("close", () => sockets.delete(s));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
    });
    const registry = new WorkspaceConnectionRegistry({ store });
    const host = new ThreadHost({
      store,
      appDataDir,
      drivers: [new FakeDriver()],
      connectionRegistry: registry,
    });
    const runner = new PairedRunner({
      store,
      threadHost: host,
      connectionRegistry: registry,
      minBackoffMs: 80,
      maxBackoffMs: 250,
      hooks: {
        onRunUpdate: (ev) =>
          runUpdates.push(ev as unknown as Record<string, unknown>),
      },
    });

    try {
      const wsCfg = [
        { id: "ws-rl", name: "Replayed Lease Cloud", baseUrl, token: "oe_user_rl" },
      ];
      await registry.syncPairedWorkspaces(wsCfg);
      await runner.syncWorkspaces(wsCfg, []);

      await waitUntil(() => runner.pausedCheckpointCount === 1);

      // 1. Approve; first resumeAfterApproval drops ACK (503) -> retains checkpoint
      approvalStatus = "approved";
      await runner.wakeWorkspace("ws-rl");
      await waitUntil(() => resumeCalls === 1);
      assert.equal(runner.pausedCheckpointCount, 1);

      // 2. Retry receives replayed 200 on reportPaired, but pre-execution renewPairedLease rejects skipped_offline!
      await runner.wakeWorkspace("ws-rl");
      await waitUntil(
        () =>
          runner.pausedCheckpointCount === 0 &&
          runUpdates.some((u) => u["id"] === "00000000-0000-4000-8000-900000000001" && u["status"] === "failed"),
      );
      assert.equal(resumeCalls, 2);
      assert.deepEqual(
        step1Calls,
        [],
        "Resumed Step 1 must NOT execute when pre-execution renewPairedLease rejects skipped_offline",
      );
      const failUp = runUpdates.find(
        (u) => u["id"] === "00000000-0000-4000-8000-900000000001" && u["status"] === "failed",
      );
      assert.match(String(failUp?.["error"] ?? ""), /skipped_offline/);
      assert.equal((await store.listPausedCheckpoints()).length, 0);
    } finally {
      await runner.close();
      await host.close();
      await store.close();
      for (const s of sockets) s.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("verifies approved action checkpoint behind >100 newer runs via runId lookup and preserves checkpoint across truncated legacy fallback", async () => {
    const appDataDir = makeTempDir("oe-runs-pagination-");
    const sockets = new Set<Socket>();
    const step1Calls: string[] = [];
    const runUpdates: Array<Record<string, unknown>> = [];
    const runsQueries: Array<Record<string, unknown>> = [];

    let claimIndex = 0;
    let allowNextClaim = true;
    let serverMode: "current_run_id" | "legacy_truncated" | "legacy_paused_filter" =
      "current_run_id";
    const runStatuses: Record<string, string> = {
      "00000000-0000-4000-8000-a00000000001": "running",
      "00000000-0000-4000-8000-a00000000002": "running",
    };
    const approvalStatuses: Record<string, string> = {
      "88888888-8888-4888-8888-888888888881": "pending",
      "88888888-8888-4888-8888-888888888882": "pending",
    };

    const makeRunRow = (
      id: string,
      status: string,
      approvalId: string | null,
      offsetMs = 0,
    ) => ({
      id,
      organizationId: "org-1",
      scheduleId: "sched-pg",
      idempotencyKey: `k-${id}`,
      triggerKind: "cron",
      scheduledFor: new Date(Date.now() + offsetMs).toISOString(),
      mode: "script",
      executionTarget: "paired_desktop",
      status,
      agentRunId: null,
      approvalId,
      leaseToken: null,
      leaseExpiresAt: null,
      startedAt: new Date(Date.now() + offsetMs).toISOString(),
      finishedAt: null,
      exitCode: null,
      stdoutSummary: null,
      error: null,
      createdAt: new Date(Date.now() + offsetMs).toISOString(),
      updatedAt: new Date(Date.now() + offsetMs).toISOString(),
    });

    const newerCompletedRuns = Array.from({ length: 105 }, (_, i) =>
      makeRunRow(
        `00000000-0000-4000-8000-b00000000${String(i + 1).padStart(3, "0")}`,
        "succeeded",
        null,
        (i + 1) * 1000,
      ),
    ).reverse();

    const newerPausedRuns = Array.from({ length: 100 }, (_, i) =>
      makeRunRow(
        `00000000-0000-4000-8000-c00000000${String(i + 1).padStart(3, "0")}`,
        "paused_approval",
        null,
        (i + 1) * 1000,
      ),
    ).reverse();

    const server = http.createServer((req, res) => {
      if (req.method === "GET" && req.url === "/api/events") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(": ok\n\n");
        return;
      }
      if (req.method === "POST" && req.url === "/api/actions") {
        let raw = "";
        req.on("data", (chunk) => {
          raw += chunk;
        });
        req.on("end", () => {
          const body = JSON.parse(raw) as {
            action?: string;
            input?: Record<string, unknown>;
          };
          const replyOk = (result: unknown) => {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ result }));
          };
          switch (body.action) {
            case "workspace.member.whoami":
              replyOk({ userId: "mem-pg", role: "owner", installationId: "inst-pg" });
              return;
            case "workspace.approval.list":
              replyOk({ rows: [], nextAfter: null });
              return;
            case "automations.schedule.list":
              replyOk([]);
              return;
            case "agents.paired.claimRun":
              replyOk({ claim: null });
              return;
            case "automations.schedule.claimPaired":
              if (!allowNextClaim || claimIndex >= 2) {
                replyOk({ runs: [] });
                return;
              }
              allowNextClaim = false;
              claimIndex += 1;
              replyOk({
                runs: [
                  {
                    run: {
                      id: `00000000-0000-4000-8000-a0000000000${claimIndex}`,
                      leaseToken: `00000000-0000-4000-9000-a0000000000${claimIndex}`,
                    },
                    job: {
                      id: "sched-pg",
                      name: "Pagination Lookup Pipeline",
                      mode: "script",
                      threadMode: "persistent",
                      scriptConfig: {
                        steps: [
                          {
                            stepIndex: 0,
                            title: "External step",
                            kind: "action",
                            spec: {
                              action: "crm.deal.update",
                              input: { idx: claimIndex },
                            },
                          },
                          {
                            stepIndex: 1,
                            title: "Followup step",
                            kind: "action",
                            spec: {
                              action: "crm.note.create",
                              input: {
                                tag: claimIndex === 1 ? "current-ok" : "legacy-ok",
                              },
                            },
                          },
                        ],
                      },
                    },
                  },
                ],
              });
              return;
            case "crm.deal.update": {
              const idx = Number(body.input?.["idx"] ?? 1);
              replyOk({
                status: "pending_approval",
                approvalId: `88888888-8888-4888-8888-88888888888${idx}`,
              });
              return;
            }
            case "crm.note.create":
              step1Calls.push(String(body.input?.["tag"] ?? ""));
              replyOk({ ok: true });
              return;
            case "automations.schedule.reportPaired": {
              const rId = String(body.input?.["runId"] ?? "");
              if (body.input?.["pausedForApproval"]) {
                runStatuses[rId] = "paused_approval";
              } else if (body.input?.["resumeAfterApproval"]) {
                if (serverMode !== "current_run_id") {
                  res.writeHead(400, { "Content-Type": "application/json" });
                  res.end(
                    JSON.stringify({
                      error: "Check the submitted fields",
                    }),
                  );
                  return;
                }
                runStatuses[rId] = "running";
              } else {
                runStatuses[rId] =
                  body.input?.["exitCode"] === 0 ? "succeeded" : "failed";
              }
              replyOk({ id: rId, status: runStatuses[rId] });
              return;
            }
            case "automations.schedule.renewPairedLease": {
              const rId = String(body.input?.["runId"] ?? "");
              if (runStatuses[rId] !== "running") {
                res.writeHead(409, { "Content-Type": "application/json" });
                res.end(
                  JSON.stringify({
                    code: "CONFLICT",
                    error: `Scheduled run ${rId} is ${runStatuses[rId]}, not running`,
                  }),
                );
                return;
              }
              replyOk({
                scheduleRunId: rId,
                leaseExpiresAt: new Date(Date.now() + 300_000).toISOString(),
              });
              return;
            }
            case "automations.schedule.runs": {
              const input = body.input ?? {};
              runsQueries.push(input);
              if (typeof input["runId"] === "string") {
                if (serverMode !== "current_run_id") {
                  res.writeHead(400, { "Content-Type": "application/json" });
                  res.end(
                    JSON.stringify({
                      error: "Check the submitted fields",
                    }),
                  );
                  return;
                }
                const targetId = input["runId"];
                const status = runStatuses[targetId];
                const apId =
                  targetId.endsWith("1")
                    ? "88888888-8888-4888-8888-888888888881"
                    : "88888888-8888-4888-8888-888888888882";
                replyOk({
                  runs: status ? [makeRunRow(targetId, status, apId)] : [],
                });
                return;
              }
              if (input["status"] === "paused_approval") {
                if (serverMode === "legacy_truncated") {
                  replyOk({ runs: newerPausedRuns });
                  return;
                }
                replyOk({
                  runs: [
                    makeRunRow(
                      "00000000-0000-4000-8000-a00000000002",
                      runStatuses["00000000-0000-4000-8000-a00000000002"]!,
                      "88888888-8888-4888-8888-888888888882",
                    ),
                  ],
                });
                return;
              }
              // Unfiltered limit: 100 omits the older paused run behind 105 newer completed runs!
              replyOk({ runs: newerCompletedRuns.slice(0, 100) });
              return;
            }
            case "workspace.approval.get": {
              const id = String(body.input?.["id"] ?? "");
              const st = approvalStatuses[id] ?? "pending";
              replyOk({
                id,
                agentId: "agent-1",
                runId: null,
                action: "crm.deal.update",
                riskTier: "external_effect",
                input: {},
                reason: "Needs approval",
                status: st,
                version: st === "approved" ? 2 : 1,
                requestedAt: new Date().toISOString(),
                resolvedBy: st === "approved" ? "user-1" : null,
                resolvedAt: st === "approved" ? new Date().toISOString() : null,
                resolutionNote: null,
                executionReceiptKey: null,
              });
              return;
            }
            default:
              res.writeHead(404);
              res.end();
          }
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.on("connection", (s) => {
      sockets.add(s);
      s.on("close", () => sockets.delete(s));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
    });
    const registry = new WorkspaceConnectionRegistry({ store });
    const host = new ThreadHost({
      store,
      appDataDir,
      drivers: [new FakeDriver()],
      connectionRegistry: registry,
    });
    const runner = new PairedRunner({
      store,
      threadHost: host,
      connectionRegistry: registry,
      minBackoffMs: 80,
      maxBackoffMs: 250,
      hooks: {
        onRunUpdate: (ev) =>
          runUpdates.push(ev as unknown as Record<string, unknown>),
      },
    });

    try {
      const wsCfg = [
        { id: "ws-pg", name: "Pagination Cloud", baseUrl, token: "oe_user_pg" },
      ];
      await registry.syncPairedWorkspaces(wsCfg);
      await runner.syncWorkspaces(wsCfg, []);

      // 1. Current server supports runId filter -> finds run 1 despite >100 newer completed runs and completes
      await waitUntil(() => runner.pausedCheckpointCount === 1);
      serverMode = "current_run_id";
      approvalStatuses["88888888-8888-4888-8888-888888888881"] = "approved";
      await runner.wakeWorkspace("ws-pg");
      await waitUntil(
        () =>
          runner.pausedCheckpointCount === 0 &&
          runUpdates.some(
            (u) =>
              u["id"] === "00000000-0000-4000-8000-a00000000001" &&
              u["status"] === "succeeded",
          ),
      );
      assert.deepEqual(step1Calls, ["current-ok"]);
      assert.ok(
        runsQueries.some(
          (q) => q["runId"] === "00000000-0000-4000-8000-a00000000001",
        ),
      );

      // 2. Legacy server rejects runId filter AND fallback pages hit 100-row limit without finding run -> MUST retain persisted checkpoint!
      runsQueries.length = 0;
      serverMode = "legacy_truncated";
      allowNextClaim = true;
      await runner.wakeWorkspace("ws-pg");
      await waitUntil(() => runner.pausedCheckpointCount === 1);

      approvalStatuses["88888888-8888-4888-8888-888888888882"] = "approved";
      await runner.wakeWorkspace("ws-pg");
      await waitUntil(
        () =>
          runsQueries.some((q) => q["status"] === "paused_approval") &&
          runsQueries.some((q) => !q["runId"] && !q["status"]),
      );
      assert.equal(runner.pausedCheckpointCount, 1);
      assert.equal((await store.listPausedCheckpoints()).length, 1);
      assert.equal(
        runUpdates.some(
          (u) =>
            u["id"] === "00000000-0000-4000-8000-a00000000002" &&
            u["status"] === "failed",
        ),
        false,
        "Truncated 100-run fallback pages must NOT falsely fail or delete the persisted checkpoint",
      );
      assert.deepEqual(step1Calls, ["current-ok"]);

      // 3. Legacy server finds run 2 via status="paused_approval" fallback (even while unfiltered limit=100 has >100 newer completed runs) -> completes!
      serverMode = "legacy_paused_filter";
      await runner.wakeWorkspace("ws-pg");
      await waitUntil(
        () =>
          runner.pausedCheckpointCount === 0 &&
          runUpdates.some(
            (u) =>
              u["id"] === "00000000-0000-4000-8000-a00000000002" &&
              u["status"] === "succeeded",
          ),
      );
      assert.deepEqual(step1Calls, ["current-ok", "legacy-ok"]);
      assert.equal((await store.listPausedCheckpoints()).length, 0);
    } finally {
      await runner.close();
      await host.close();
      await store.close();
      for (const s of sockets) s.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("M1C: PairedRunner enforces workspace- and member-scoped folder grants", async () => {
    const appDataDir = makeTempDir("oe-m1c-runner-");
    const ws1Dir = fs.realpathSync(makeTempDir("oe-m1c-rws1-"));
    const ws2Dir = fs.realpathSync(makeTempDir("oe-m1c-rws2-"));
    const reported: Array<{ workspaceId: string; runId: string; exitCode: number; error?: string }> = [];
    const sockets = new Set<Socket>();
    let claimedWs2 = false;

    const server = http.createServer((req, res) => {
      if (req.method === "GET" && req.url === "/api/events") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(": ok\n\n");
        return;
      }
      if (req.method === "POST" && req.url === "/api/actions") {
        let raw = "";
        req.on("data", (c) => {
          raw += c;
        });
        req.on("end", () => {
          const auth = req.headers.authorization ?? "";
          const wsId = auth.includes("tok-1") ? "ws-1" : "ws-2";
          const memberId = wsId === "ws-1" ? "mem-1" : "mem-2";
          const body = JSON.parse(raw) as {
            action?: string;
            input?: Record<string, unknown>;
          };
          const reply = (result: unknown) => {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ result }));
          };
          if (body.action === "workspace.member.whoami") {
            reply({ memberId, role: "owner", organizationId: `org-${wsId}` });
            return;
          }
          if (body.action === "workspace.approval.list") {
            reply({ rows: [], nextAfter: null });
            return;
          }
          if (body.action === "automations.schedule.list") {
            reply([]);
            return;
          }
          if (body.action === "agents.paired.claimRun") {
            reply({ claim: null });
            return;
          }
          if (body.action === "automations.schedule.claimPaired") {
            if (wsId === "ws-2" && !claimedWs2) {
              claimedWs2 = true;
              reply({
                runs: [
                  {
                    run: { id: "run-cross-ws", leaseToken: "lease-cross-ws" },
                    job: {
                      id: "sched-cross-ws",
                      name: "Cross Workspace Test",
                      mode: "script",
                      version: 1,
                      scriptConfig: {
                        commandId: "node",
                        args: ["-e", "console.log('should-not-run')"],
                        workingDir: ws1Dir,
                      },
                    },
                  },
                ],
              });
              return;
            }
            reply({ runs: [] });
            return;
          }
          if (body.action === "automations.schedule.reportPaired") {
            reported.push({
              workspaceId: wsId,
              runId: String(body.input?.["runId"] ?? ""),
              exitCode: Number(body.input?.["exitCode"] ?? 1),
              ...(typeof body.input?.["error"] === "string"
                ? { error: body.input["error"] }
                : {}),
            });
            reply({ id: body.input?.["runId"], status: "failed" });
            return;
          }
          res.writeHead(404);
          res.end();
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.on("connection", (s) => {
      sockets.add(s);
      s.on("close", () => sockets.delete(s));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
    });
    const registry = new WorkspaceConnectionRegistry({ store });
    const runner = new PairedRunner({
      store,
      connectionRegistry: registry,
      verifyDeviceGrant: () => true,
      minBackoffMs: 80,
      maxBackoffMs: 250,
    });

    try {
      const wsCfg = [
        { id: "ws-1", name: "WS1", baseUrl, token: "oe_user_tok-1" },
        { id: "ws-2", name: "WS2", baseUrl, token: "oe_user_tok-2" },
      ];
      await registry.syncPairedWorkspaces(wsCfg);
      // Even though legacy grantedFolders includes ws1Dir, explicit scopedGrantedFolders MUST isolate ws-2 from ws1Dir!
      await runner.syncWorkspaces(wsCfg, [ws1Dir, ws2Dir], [
        { workspaceConnectionId: "ws-1", memberId: "mem-1", path: ws1Dir },
        { workspaceConnectionId: "ws-2", memberId: "mem-2", path: ws2Dir },
      ]);

      await waitUntil(() => reported.length >= 1, 6_000);
      assert.equal(reported[0]!.workspaceId, "ws-2");
      assert.equal(reported[0]!.runId, "run-cross-ws");
      assert.equal(reported[0]!.exitCode, 1);
      assert.match(reported[0]!.error ?? "", /outside all user-granted folders/i);
    } finally {
      await runner.close();
      await store.close();
      for (const s of sockets) s.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("M1C: sidecar index handles scopedGrantedFolders and repo.* NDJSON RPCs", async () => {
    const dir = fs.realpathSync(makeTempDir("oe-m1c-idx-"));
    const grantDir = fs.realpathSync(makeTempDir("oe-m1c-idx-grant-"));
    const otherGrantDir = fs.realpathSync(makeTempDir("oe-m1c-idx-other-"));
    const repoDir = path.join(grantDir, "owneverything");
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: repoDir,
      stdio: "ignore",
    });
    execFileSync("git", ["config", "user.name", "Test"], {
      cwd: repoDir,
      stdio: "ignore",
    });
    fs.writeFileSync(path.join(repoDir, "README.md"), "# idx\n");
    execFileSync("git", ["add", "README.md"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });
    execFileSync(
      "git",
      ["remote", "add", "origin", "https://github.com/OwnEverythingAI/owneverything.git"],
      { cwd: repoDir, stdio: "ignore" },
    );

    const indexPath = path.join(
      path.dirname(new URL(import.meta.url).pathname),
      "index.ts",
    );
    const activeSockets = new Set<Socket>();
    const wsServer = http.createServer((req, res) => {
      if (req.method === "GET" && req.url === "/api/events/stream") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(": ok\n\n");
        return;
      }
      if (req.method === "POST" && req.url === "/api/actions") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            result: {
              memberId: "mem-m1c",
              role: "owner",
              organizationId: "org-m1c",
              tokenId: "tok-m1c",
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    wsServer.on("connection", (s) => {
      activeSockets.add(s);
      s.on("close", () => activeSockets.delete(s));
    });
    await new Promise<void>((r) => wsServer.listen(0, "127.0.0.1", r));
    const wsBaseUrl = `http://127.0.0.1:${(wsServer.address() as { port: number }).port}`;

    const child = spawn(process.execPath, [indexPath], {
      cwd: os.tmpdir(),
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const messages: Array<Record<string, unknown>> = [];
    let buf = "";
    child.stdout.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      let idx: number;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) messages.push(JSON.parse(line) as Record<string, unknown>);
      }
    });
    const sendRpc = async (id: string, method: string, params: unknown) => {
      child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      await waitUntil(() =>
        messages.some((m) => m["type"] === "response" && m["id"] === id),
      );
      return messages.find((m) => m["type"] === "response" && m["id"] === id)!;
    };

    try {
      await waitUntil(() => messages.some((m) => m["type"] === "ready"));
      const initRes = await sendRpc("i-1", "initialize", {
        protocolVersion: 1,
        generation: 1,
        appDataDir: dir,
        grantedFolders: [otherGrantDir],
        scopedGrantedFolders: [
          { workspaceConnectionId: "ws-m1c", memberId: "mem-m1c", path: grantDir },
        ],
        workspaces: [
          {
            id: "ws-m1c",
            name: "M1C WS",
            baseUrl: wsBaseUrl,
            token: "oe_user_m1c",
          },
        ],
      });
      assert.equal(initRes["ok"], true);

      // Legacy grantedFolders entry (otherGrantDir) must NOT be accessible when scopedGrantedFolders is active
      const deniedRes = await sendRpc("reg-denied", "repo.registerLocal", {
        workspaceConnectionId: "ws-m1c",
        folderPath: otherGrantDir,
      });
      assert.equal(deniedRes["ok"], false);
      assert.equal(deniedRes["code"], "WORKING_DIR_NOT_GRANTED");

      // Register valid repo
      const regRes = await sendRpc("reg-ok", "repo.registerLocal", {
        workspaceConnectionId: "ws-m1c",
        folderPath: repoDir,
      });
      assert.equal(regRes["ok"], true);
      const regResult = regRes["result"] as {
        repository: { id: string; shortTag: string };
        checkout: { id: string; validationState: string };
      };
      assert.equal(regResult.repository.shortTag, "oe");
      assert.equal(regResult.checkout.validationState, "valid");

      const listRes = await sendRpc("list-1", "repo.list", {
        workspaceConnectionId: "ws-m1c",
      });
      assert.equal(listRes["ok"], true);
      assert.equal(
        (listRes["result"] as { repositories: unknown[] }).repositories.length,
        1,
      );

      const updRes = await sendRpc("upd-1", "repo.update", {
        workspaceConnectionId: "ws-m1c",
        repositoryId: regResult.repository.id,
        shortTag: "core",
      });
      assert.equal(updRes["ok"], true);
      assert.equal(
        (updRes["result"] as { repository: { shortTag: string } }).repository
          .shortTag,
        "core",
      );

      // set_granted_folders revoking grant marks checkout as grant_revoked
      const revokeRes = await sendRpc("set-gf-1", "set_granted_folders", {
        grantedFolders: [],
        scopedGrantedFolders: [],
      });
      assert.equal(revokeRes["ok"], true);

      const listAfterRevoke = await sendRpc("list-2", "repo.list", {
        workspaceConnectionId: "ws-m1c",
      });
      assert.equal(listAfterRevoke["ok"], true);
      const listedAfterRevoke = listAfterRevoke["result"] as {
        repositories: Array<{
          activeCheckout: { validationState: string } | null;
          checkouts: Array<{ validationState: string }>;
        }>;
      };
      assert.equal(listedAfterRevoke.repositories[0]?.activeCheckout, null);
      assert.equal(
        listedAfterRevoke.repositories[0]?.checkouts[0]?.validationState,
        "grant_revoked",
      );

      const ghProbeRes = await sendRpc("gh-p", "repo.ghProbe", {});
      assert.equal(ghProbeRes["ok"], true);

      const rmRes = await sendRpc("rm-chk", "repo.removeCheckout", {
        workspaceConnectionId: "ws-m1c",
        checkoutId: regResult.checkout.id,
      });
      assert.equal(rmRes["ok"], true);

      await sendRpc("sd-1", "shutdown", {});
    } finally {
      child.kill("SIGKILL");
      for (const s of activeSockets) s.destroy();
      wsServer.closeAllConnections?.();
      await new Promise<void>((r) => wsServer.close(() => r()));
    }
  });
});

describe("PairedRunner & deviceGrant.grant environment enforcement", () => {
  it("runs builtin:workspace-only & 0-primary in isolated scratch cwd with referenceOnly gateway, and rejects raw scripts or writable workingDir", async () => {
    const baseDir = fs.realpathSync(makeTempDir("oe-env-scratch-"));
    const appDataDir = path.join(baseDir, "appdata");
    const tempRoot = path.join(baseDir, "runner-tmp");
    const grantDir = path.join(baseDir, "grants");
    const refRepoDir = path.join(grantDir, "docs-ref");
    const decoyDir = path.join(grantDir, "decoy");
    const binDir = path.join(baseDir, "bin");
    fs.mkdirSync(appDataDir, { recursive: true });
    fs.mkdirSync(tempRoot, { recursive: true });
    fs.mkdirSync(refRepoDir, { recursive: true });
    fs.mkdirSync(decoyDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(refRepoDir, "GUIDE.md"), "Readonly reference guide\n");

    const rawScript = path.join(decoyDir, "raw.mjs");
    fs.writeFileSync(rawScript, "console.log('should-not-run');\n");

    // CLI stub that checks cwd, calls gateway tools/list + oe_ref_read_file + actions_search if OWNEVERYTHING_MCP_CONFIG is set
    const cliStub = path.join(binDir, "claude-stub.mjs");
    fs.writeFileSync(
      cliStub,
      `
import fs from "node:fs";
const out = { cwd: fs.realpathSync(process.cwd()) };
const cfgPath = process.env.OWNEVERYTHING_MCP_CONFIG;
if (cfgPath) {
  const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  const srv = cfg.mcpServers.owneverything;
  const callMcp = async (id, method, params) => {
    const res = await fetch(srv.url, {
      method: "POST",
      headers: { ...srv.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    return res.json();
  };
  const listed = await callMcp("1", "tools/list", {});
  out.tools = (listed.result?.tools ?? []).map((t) => t.name);
  const readRes = await callMcp("2", "tools/call", {
    name: "oe_ref_read_file",
    arguments: { repoTagOrId: "docs", relativePath: "GUIDE.md" },
  });
  out.refContent = readRes.result?.structuredContent?.content ?? "";
  const deniedRes = await callMcp("3", "tools/call", {
    name: "actions_search",
    arguments: {},
  });
  out.deniedText = deniedRes.result?.content?.[0]?.text ?? "";
  out.deniedIsError = Boolean(deniedRes.result?.isError);
}
process.stdout.write(JSON.stringify(out));
`,
    );

    const sockets = new Set<Socket>();
    const reportedSchedules: Array<Record<string, unknown>> = [];
    const reportedAgents: Array<Record<string, unknown>> = [];
    const upstreamMcpCalls: string[] = [];

    type QueuedJobMode =
      | "builtin_cli"
      | "builtin_raw_script"
      | "zero_primary_cli"
      | "zero_primary_with_workdir"
      | "none";
    let queuedJob: QueuedJobMode = "builtin_cli";
    let queuedAgentMode: "zero_primary_agent" | "none" = "none";
    let runCounter = 0;

    const server = http.createServer((req, res) => {
      if (req.method === "GET" && req.url === "/api/events") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(": ok\n\n");
        return;
      }
      if (req.method === "POST" && req.url?.startsWith("/api/mcp")) {
        upstreamMcpCalls.push(req.url);
        let rawMcp = "";
        req.on("data", (c) => {
          rawMcp += c;
        });
        req.on("end", () => {
          const rpc = JSON.parse(rawMcp) as { id?: unknown; method?: string };
          res.writeHead(200, { "Content-Type": "application/json" });
          if (rpc.method === "tools/list") {
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: rpc.id,
                result: {
                  tools: [
                    {
                      name: "actions_search",
                      description: "Search",
                      inputSchema: { type: "object" },
                    },
                  ],
                },
              }),
            );
            return;
          }
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                content: [{ type: "text", text: JSON.stringify({ actions: [] }) }],
                structuredContent: { actions: [] },
              },
            }),
          );
        });
        return;
      }
      if (req.method === "POST" && req.url === "/api/actions") {
        let raw = "";
        req.on("data", (c) => {
          raw += c;
        });
        req.on("end", () => {
          const body = JSON.parse(raw) as {
            action: string;
            input: Record<string, unknown>;
          };
          const reply = (result: unknown) => {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ result }));
          };
          if (body.action === "workspace.member.whoami") {
            reply({ memberId: "mem-s1", role: "owner", organizationId: "org-s1" });
            return;
          }
          if (body.action === "workspace.approval.list") {
            reply({ rows: [], nextAfter: null });
            return;
          }
          if (body.action === "automations.schedule.list") {
            reply({ schedules: [] });
            return;
          }
          if (body.action === "automations.schedule.claimPaired") {
            if (queuedJob === "none") {
              reply({ runs: [] });
              return;
            }
            const mode = queuedJob;
            queuedJob = "none";
            runCounter += 1;
            const runId = `00000000-0000-4000-8000-00000000010${runCounter}`;
            const nowIso = new Date().toISOString();
            const isScript = mode === "builtin_raw_script";
            const scheduleId =
              mode === "builtin_cli" || mode === "builtin_raw_script"
                ? "sched-builtin"
                : "sched-zero-primary";
            reply({
              runs: [
                {
                  run: {
                    id: runId,
                    scheduleId,
                    leaseToken: `lease-${runId}`,
                    mode: isScript ? "script" : "agent",
                  },
                  job: {
                    id: scheduleId,
                    name: `Job ${mode}`,
                    mode: isScript ? "script" : "agent",
                    version: 1,
                    threadMode: "fresh",
                    prompt: "Inspect safely",
                    scriptConfig:
                      mode === "builtin_cli"
                        ? { commandId: "claude", workingDir: "", timeoutMs: 5000 }
                        : mode === "builtin_raw_script"
                          ? { scriptPath: rawScript, workingDir: decoyDir, timeoutMs: 5000 }
                          : mode === "zero_primary_cli"
                            ? { commandId: "claude", workingDir: "", timeoutMs: 5000 }
                            : { commandId: "claude", workingDir: decoyDir, timeoutMs: 5000 },
                    createdAt: nowIso,
                    updatedAt: nowIso,
                  },
                },
              ],
            });
            return;
          }
          if (body.action === "automations.schedule.reportPaired") {
            reportedSchedules.push(body.input);
            reply({
              id: body.input["runId"],
              status: body.input["exitCode"] === 0 ? "succeeded" : "failed",
            });
            return;
          }
          if (body.action === "agents.paired.claimRun") {
            if (queuedAgentMode === "none") {
              reply({ claim: null });
              return;
            }
            queuedAgentMode = "none";
            const runId = "00000000-0000-4000-8000-000000000201";
            const nowIso = new Date().toISOString();
            reply({
              runToken: "oe_run_zero_primary",
              leaseToken: "lease-agent-zp",
              claim: {
                run: {
                  id: runId,
                  organizationId: "org-s1",
                  agentId: "agent:zp",
                  runnerKind: "cli",
                  triggerKind: "manual",
                  status: "running",
                  attempt: 1,
                  promptContext: "Read ref docs",
                  version: 1,
                  createdAt: nowIso,
                  updatedAt: nowIso,
                },
                request: {
                  runId,
                  organizationId: "org-s1",
                  agentId: "agent:zp",
                  attempt: 1,
                  runnerKind: "cli",
                  trigger: { kind: "manual" },
                  instructions: "Read docs",
                  promptContext: "Read ref docs",
                  allowedActions: [],
                  permissions: [],
                  autonomyPolicy: {
                    read: "auto",
                    internal_write: "auto",
                    external_effect: "deny",
                    admin: "deny",
                    actionOverrides: {},
                  },
                  budgetRemainingMicroUsd: null,
                  rateLimits: {
                    maxConcurrentRuns: 1,
                    maxRunsPerHour: 10,
                    maxActionsPerRun: 10,
                    maxActionsPerHour: 100,
                  },
                  memoryScopes: ["workspace"],
                  deadlineAt: nowIso,
                  cliPreset: "claude",
                  cliWorkingDir: "",
                  cliTimeoutMs: 5000,
                },
              },
            });
            return;
          }
          if (body.action === "agents.paired.reportRun") {
            reportedAgents.push(body.input);
            reply({ ok: true });
            return;
          }
          res.writeHead(404);
          res.end();
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.on("connection", (s) => {
      sockets.add(s);
      s.on("close", () => sockets.delete(s));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
    });
    const registry = new WorkspaceConnectionRegistry({ store });
    const host = new ThreadHost({
      store,
      appDataDir,
      drivers: [new FakeDriver()],
      connectionRegistry: registry,
      grantedFolders: [grantDir],
      scopedGrantedFolders: [
        { workspaceConnectionId: "ws-s1", memberId: "mem-s1", path: grantDir },
      ],
    });
    const gateway = new SemanticMcpGateway({ registry, store });
    await gateway.start();

    const runner = new PairedRunner({
      store,
      threadHost: host,
      gateway,
      connectionRegistry: registry,
      tempRoot,
      minBackoffMs: 60,
      maxBackoffMs: 150,
      cliCommands: {
        claude: { command: process.execPath, args: [cliStub] },
      },
      resolveDeviceGrant: async (req) => {
        const conn = registry.getConnection(req.workspaceId);
        if (!conn) return null;
        return store.findActiveDeviceExecutionGrant({
          workspaceId: conn.installationId || conn.id,
          memberId: conn.memberId,
          scheduleId: req.scheduleId,
          commandIdentity: req.commandIdentity,
          workingDir: req.workingDir,
          configVersion: req.configVersion,
        });
      },
    });

    try {
      const wsCfg = [
        { id: "ws-s1", name: "Scratch WS", baseUrl, token: "oe_user_s1" },
      ];
      await registry.syncPairedWorkspaces(wsCfg);
      const conn = registry.getConnection("ws-s1")!;
      const wsIdForGrant = conn.installationId || conn.id;

      // Register reference repo & create 0-primary read-only custom env
      const refReg = await store.upsertWorkspaceRepositoryAndCheckout({
        workspaceConnectionId: "ws-s1",
        memberId: "mem-s1",
        kind: "git",
        name: "docs-ref",
        shortTag: "docs",
        canonicalPath: refRepoDir,
        grantRef: grantDir,
        validationState: "valid",
      });
      const zeroPrimaryEnv = await store.createWorkspaceEnvironment({
        workspaceConnectionId: "ws-s1",
        memberId: "mem-s1",
        name: "Docs Read-Only",
        runtimeKind: "local-folder",
        primaryRepositoryId: null,
        referenceRepositoryIds: [refReg.repository.id],
        defaultLocalApprovalMode: "standard",
        maxLocalApprovalMode: "standard",
      });

      await store.upsertDeviceExecutionGrant({
        id: "dg-builtin-cli",
        workspaceId: wsIdForGrant,
        memberId: "mem-s1",
        scheduleId: "sched-builtin",
        commandIdentity: process.execPath,
        workingDir: "",
        configVersion: "1",
        environmentId: "builtin:workspace-only",
        status: "active",
        grantedAt: new Date().toISOString(),
        invalidatedAt: null,
      });
      await store.upsertDeviceExecutionGrant({
        id: "dg-zp-cli",
        workspaceId: wsIdForGrant,
        memberId: "mem-s1",
        scheduleId: "sched-zero-primary",
        commandIdentity: process.execPath,
        workingDir: "",
        configVersion: "1",
        environmentId: zeroPrimaryEnv.id,
        status: "active",
        grantedAt: new Date().toISOString(),
        invalidatedAt: null,
      });
      await store.upsertDeviceExecutionGrant({
        id: "dg-zp-agent",
        workspaceId: wsIdForGrant,
        memberId: "mem-s1",
        scheduleId: "agent-run:00000000-0000-4000-8000-000000000201",
        commandIdentity: process.execPath,
        workingDir: "",
        configVersion: "1",
        environmentId: zeroPrimaryEnv.id,
        status: "active",
        grantedAt: new Date().toISOString(),
        invalidatedAt: null,
      });

      // 1. builtin:workspace-only CLI runs in isolated per-run scratch cwd inside tempRoot
      await runner.syncWorkspaces(wsCfg, [grantDir], [
        { workspaceConnectionId: "ws-s1", memberId: "mem-s1", path: grantDir },
      ]);
      await waitUntil(() => reportedSchedules.length === 1);
      assert.equal(reportedSchedules[0]!["exitCode"], 0);
      const builtinOut = JSON.parse(String(reportedSchedules[0]!["stdout"])) as {
        cwd: string;
      };
      assert.ok(builtinOut.cwd.startsWith(tempRoot));
      await waitUntil(() => !fs.existsSync(builtinOut.cwd));

      // 2. builtin:workspace-only rejects raw script execution with explicit workingDir
      await store.upsertDeviceExecutionGrant({
        id: "dg-builtin-script",
        workspaceId: wsIdForGrant,
        memberId: "mem-s1",
        scheduleId: "sched-builtin",
        commandIdentity: process.execPath,
        workingDir: decoyDir,
        configVersion: "1",
        environmentId: "builtin:workspace-only",
        status: "active",
        grantedAt: new Date().toISOString(),
        invalidatedAt: null,
      });
      queuedJob = "builtin_raw_script";
      await runner.wakeWorkspace("ws-s1");
      await waitUntil(() => reportedSchedules.length === 2);
      assert.equal(reportedSchedules[1]!["exitCode"], 1);
      assert.match(String(reportedSchedules[1]!["error"]), /ENVIRONMENT_SCOPE_VIOLATION|does not permit/i);

      // 3. 0-primary CLI runs in isolated scratch cwd AND mounts referenceRoots via referenceOnly gateway session
      queuedJob = "zero_primary_cli";
      await runner.wakeWorkspace("ws-s1");
      await waitUntil(() => reportedSchedules.length === 3);
      assert.equal(reportedSchedules[2]!["exitCode"], 0);
      const zpOut = JSON.parse(String(reportedSchedules[2]!["stdout"])) as {
        cwd: string;
        tools: string[];
        refContent: string;
        deniedIsError: boolean;
        deniedText: string;
      };
      assert.ok(zpOut.cwd.startsWith(tempRoot));
      await waitUntil(() => !fs.existsSync(zpOut.cwd));
      assert.deepEqual(zpOut.tools, [
        "oe_ref_list_files",
        "oe_ref_read_file",
        "oe_ref_search",
      ]);
      assert.match(zpOut.refContent, /Readonly reference guide/);
      assert.equal(zpOut.deniedIsError, true);
      assert.match(zpOut.deniedText, /DENIED/);
      assert.equal(upstreamMcpCalls.length, 0);

      // 4. 0-primary rejects explicit writable workingDir
      queuedJob = "zero_primary_with_workdir";
      await runner.wakeWorkspace("ws-s1");
      await waitUntil(() => reportedSchedules.length === 4);
      assert.equal(reportedSchedules[3]!["exitCode"], 1);
      assert.match(String(reportedSchedules[3]!["error"]), /ENVIRONMENT_SCOPE_VIOLATION|does not permit/i);

      // 5. agent-run:${run.id} with 0-primary env enforces scratch cwd + referenceRoots
      queuedAgentMode = "zero_primary_agent";
      await runner.wakeWorkspace("ws-s1");
      await waitUntil(() => reportedAgents.length === 1);
      assert.equal(reportedAgents[0]!["status"], "completed");
      const zpAgentOut = JSON.parse(String(reportedAgents[0]!["summary"])) as {
        cwd: string;
        refContent: string;
      };
      assert.ok(zpAgentOut.cwd.startsWith(tempRoot));
      assert.match(zpAgentOut.refContent, /Readonly reference guide/);
    } finally {
      await runner.close();
      await gateway.close();
      await host.close();
      await store.close();
      for (const s of sockets) s.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("enforces repo:<id> & custom primary envs (grants, grant pins, out-of-scope rejection, accept-edits cap, authority tightening, legacy NULL compatibility, and fail-closed on archive/pipeline/resume)", async () => {
    const baseDir = fs.realpathSync(makeTempDir("oe-env-repo-"));
    const appDataDir = path.join(baseDir, "appdata");
    const grantParent = path.join(baseDir, "grant-parent");
    const decoyParent = path.join(baseDir, "decoy-parent");
    const primaryRepoDir = path.join(grantParent, "core-repo");
    const refRepoDir = path.join(grantParent, "cloud-ref");
    const outsideRepoDir = path.join(grantParent, "other-repo");
    const binDir = path.join(baseDir, "bin");
    for (const d of [
      appDataDir,
      primaryRepoDir,
      refRepoDir,
      outsideRepoDir,
      path.join(decoyParent, "core-repo"),
      binDir,
    ]) {
      fs.mkdirSync(d, { recursive: true });
    }
    fs.writeFileSync(path.join(primaryRepoDir, "README.md"), "# core\n");
    fs.writeFileSync(path.join(refRepoDir, "SPEC.md"), "cloud spec\n");
    const legacyScript = path.join(outsideRepoDir, "legacy.mjs");
    fs.writeFileSync(legacyScript, 'process.stdout.write("legacy-ok");\n');

    const cliStub = path.join(binDir, "claude-stub.mjs");
    fs.writeFileSync(
      cliStub,
      `
import fs from "node:fs";
process.stdout.write(JSON.stringify({ cwd: fs.realpathSync(process.cwd()) }));
`,
    );

    const sockets = new Set<Socket>();
    const reportedSchedules: Array<Record<string, unknown>> = [];
    const reportedAgents: Array<Record<string, unknown>> = [];
    const actionStepCalls: string[] = [];
    const claimResumeCalls: string[] = [];
    let approvalStatus: "pending" | "approved" = "pending";
    let storedCheckpoint: Record<string, unknown> | null = null;
    const checkpointApprovalId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

    type RunMode =
      | "custom_primary_cap"
      | "out_of_scope_workdir"
      | "legacy_null_env"
      | "archived_env_pipeline_action_first"
      | "checkpoint_to_archive"
      | "none";
    let nextScheduleMode: RunMode = "custom_primary_cap";
    let nextAgentMode: "agent_repo_cap" | "agent_archived_env" | "none" = "none";
    let runSeq = 0;

    const server = http.createServer((req, res) => {
      if (req.method === "GET" && req.url === "/api/events") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(": ok\n\n");
        return;
      }
      if (req.method === "POST" && req.url === "/api/actions") {
        let raw = "";
        req.on("data", (c) => {
          raw += c;
        });
        req.on("end", () => {
          const body = JSON.parse(raw) as {
            action: string;
            input: Record<string, unknown>;
          };
          const reply = (result: unknown) => {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ result }));
          };
          switch (body.action) {
            case "workspace.member.whoami":
              reply({ memberId: "mem-r1", role: "owner", organizationId: "org-r1" });
              return;
            case "workspace.approval.list":
              reply({ rows: [], nextAfter: null });
              return;
            case "automations.schedule.list":
              reply({ schedules: [] });
              return;
            case "workspace.approval.requestCheckpoint":
              storedCheckpoint = body.input["checkpoint"] as Record<string, unknown>;
              approvalStatus = "pending";
              reply({
                status: "pending_approval",
                approvalId: checkpointApprovalId,
                version: 1,
              });
              return;
            case "workspace.approval.get":
              reply({
                id: checkpointApprovalId,
                agentId: "desktop",
                runId: null,
                action: "runner.step.checkpoint",
                riskTier: "external_effect",
                input: {},
                reason: "Approve",
                status: approvalStatus,
                version: approvalStatus === "approved" ? 2 : 1,
                requestedAt: new Date().toISOString(),
                checkpoint: storedCheckpoint,
                checkpointState:
                  approvalStatus === "approved"
                    ? "ready_to_resume"
                    : "awaiting_approval",
              });
              return;
            case "workspace.approval.claimResume":
              claimResumeCalls.push(String(body.input["id"] ?? ""));
              reply({
                approvalId: checkpointApprovalId,
                version: 3,
                checkpoint: storedCheckpoint,
              });
              return;
            case "crm.note.create":
              actionStepCalls.push(String(body.input?.["note"] ?? "called"));
              reply({ ok: true });
              return;
            case "automations.schedule.claimPaired": {
              if (nextScheduleMode === "none") {
                reply({ runs: [] });
                return;
              }
              const mode = nextScheduleMode;
              nextScheduleMode = "none";
              runSeq += 1;
              const runId = `00000000-0000-4000-8000-00000000030${runSeq}`;
              const nowIso = new Date().toISOString();

              if (mode === "custom_primary_cap") {
                reply({
                  runs: [
                    {
                      run: {
                        id: runId,
                        scheduleId: "sched-custom",
                        leaseToken: `lease-${runId}`,
                        mode: "agent",
                      },
                      job: {
                        id: "sched-custom",
                        name: "Custom Primary Cap",
                        mode: "agent",
                        version: 1,
                        threadMode: "fresh",
                        prompt: "Build feature",
                        scriptConfig: {
                          commandId: "claude",
                          workingDir: primaryRepoDir,
                          timeoutMs: 5000,
                        },
                        createdAt: nowIso,
                        updatedAt: nowIso,
                      },
                    },
                  ],
                });
                return;
              }
              if (mode === "out_of_scope_workdir") {
                reply({
                  runs: [
                    {
                      run: {
                        id: runId,
                        scheduleId: "sched-custom",
                        leaseToken: `lease-${runId}`,
                        mode: "agent",
                      },
                      job: {
                        id: "sched-custom",
                        name: "Out Of Scope",
                        mode: "agent",
                        version: 1,
                        threadMode: "fresh",
                        prompt: "Escape attempt",
                        scriptConfig: {
                          commandId: "claude",
                          workingDir: outsideRepoDir,
                          timeoutMs: 5000,
                        },
                        createdAt: nowIso,
                        updatedAt: nowIso,
                      },
                    },
                  ],
                });
                return;
              }
              if (mode === "legacy_null_env") {
                reply({
                  runs: [
                    {
                      run: {
                        id: runId,
                        scheduleId: "sched-legacy",
                        leaseToken: `lease-${runId}`,
                        mode: "script",
                      },
                      job: {
                        id: "sched-legacy",
                        name: "Legacy Script",
                        mode: "script",
                        version: 1,
                        threadMode: "fresh",
                        prompt: "Legacy",
                        scriptConfig: {
                          scriptPath: legacyScript,
                          workingDir: outsideRepoDir,
                          timeoutMs: 5000,
                        },
                        createdAt: nowIso,
                        updatedAt: nowIso,
                      },
                    },
                  ],
                });
                return;
              }
              if (mode === "archived_env_pipeline_action_first") {
                reply({
                  runs: [
                    {
                      run: {
                        id: runId,
                        scheduleId: "sched-archived-pipe",
                        leaseToken: `lease-${runId}`,
                        mode: "script",
                      },
                      job: {
                        id: "sched-archived-pipe",
                        name: "Action First Archived Env",
                        mode: "script",
                        version: 1,
                        threadMode: "fresh",
                        scriptConfig: {
                          workingDir: primaryRepoDir,
                          steps: [
                            {
                              title: "First Action",
                              kind: "action",
                              spec: {
                                action: "crm.note.create",
                                input: { note: "must-not-run" },
                              },
                            },
                            {
                              title: "Second CLI",
                              kind: "cli",
                              spec: { preset: "claude", prompt: "hi" },
                            },
                          ],
                        },
                        createdAt: nowIso,
                        updatedAt: nowIso,
                      },
                    },
                  ],
                });
                return;
              }
              if (mode === "checkpoint_to_archive") {
                reply({
                  runs: [
                    {
                      run: {
                        id: runId,
                        scheduleId: "sched-checkpoint-arch",
                        leaseToken: `lease-${runId}`,
                        mode: "script",
                      },
                      job: {
                        id: "sched-checkpoint-arch",
                        name: "Checkpoint Archive",
                        mode: "script",
                        version: 1,
                        threadMode: "fresh",
                        scriptConfig: {
                          workingDir: primaryRepoDir,
                          steps: [
                            {
                              title: "Gated CLI",
                              kind: "cli",
                              requiresApproval: true,
                              spec: { preset: "claude", prompt: "step 1" },
                            },
                          ],
                        },
                        createdAt: nowIso,
                        updatedAt: nowIso,
                      },
                    },
                  ],
                });
                return;
              }
              reply({ runs: [] });
              return;
            }
            case "automations.schedule.reportPaired":
              reportedSchedules.push(body.input);
              reply({
                id: body.input["runId"],
                status: body.input["pausedForApproval"]
                  ? "paused_approval"
                  : body.input["exitCode"] === 0
                    ? "succeeded"
                    : "failed",
              });
              return;
            case "agents.paired.claimRun": {
              if (nextAgentMode === "none") {
                reply({ claim: null });
                return;
              }
              const am = nextAgentMode;
              nextAgentMode = "none";
              const runId =
                am === "agent_repo_cap"
                  ? "00000000-0000-4000-8000-000000000401"
                  : "00000000-0000-4000-8000-000000000402";
              const nowIso = new Date().toISOString();
              reply({
                runToken: "oe_run_repo_test",
                leaseToken: `lease-${runId}`,
                claim: {
                  run: {
                    id: runId,
                    organizationId: "org-r1",
                    agentId: "agent:repo",
                    runnerKind: "cli",
                    triggerKind: "manual",
                    status: "running",
                    attempt: 1,
                    promptContext: "Work on repo",
                    version: 1,
                    createdAt: nowIso,
                    updatedAt: nowIso,
                  },
                  request: {
                    runId,
                    organizationId: "org-r1",
                    agentId: "agent:repo",
                    attempt: 1,
                    runnerKind: "cli",
                    trigger: { kind: "manual" },
                    instructions: "Run",
                    promptContext: "Work on repo",
                    allowedActions: [],
                    permissions: [],
                    autonomyPolicy: {
                      read: "auto",
                      internal_write: "auto",
                      external_effect: "deny",
                      admin: "deny",
                      actionOverrides: {},
                    },
                    budgetRemainingMicroUsd: null,
                    rateLimits: {
                      maxConcurrentRuns: 2,
                      maxRunsPerHour: 10,
                      maxActionsPerRun: 10,
                      maxActionsPerHour: 100,
                    },
                    memoryScopes: ["workspace"],
                    deadlineAt: nowIso,
                    cliPreset: "claude",
                    cliWorkingDir: primaryRepoDir,
                    cliTimeoutMs: 5000,
                  },
                },
              });
              return;
            }
            case "agents.paired.reportRun":
              reportedAgents.push(body.input);
              reply({ ok: true });
              return;
            default:
              res.writeHead(404);
              res.end();
          }
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.on("connection", (s) => {
      sockets.add(s);
      s.on("close", () => sockets.delete(s));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
    });
    const registry = new WorkspaceConnectionRegistry({ store });
    const host = new ThreadHost({
      store,
      appDataDir,
      drivers: [new FakeDriver()],
      connectionRegistry: registry,
      grantedFolders: [grantParent],
      scopedGrantedFolders: [
        { workspaceConnectionId: "ws-r1", memberId: "mem-r1", path: grantParent },
      ],
    });
    const gateway = new SemanticMcpGateway({ registry, store });
    await gateway.start();

    const runner = new PairedRunner({
      store,
      threadHost: host,
      gateway,
      connectionRegistry: registry,
      minBackoffMs: 60,
      maxBackoffMs: 150,
      cliCommands: {
        claude: { command: process.execPath, args: [cliStub] },
      },
      resolveDeviceGrant: async (req) => {
        const conn = registry.getConnection(req.workspaceId);
        if (!conn) return null;
        return store.findActiveDeviceExecutionGrant({
          workspaceId: conn.installationId || conn.id,
          memberId: conn.memberId,
          scheduleId: req.scheduleId,
          commandIdentity: req.commandIdentity,
          workingDir: req.workingDir,
          configVersion: req.configVersion,
        });
      },
    });

    try {
      const wsCfg = [
        { id: "ws-r1", name: "Repo WS", baseUrl, token: "oe_user_r1" },
      ];
      await registry.syncPairedWorkspaces(wsCfg);
      const conn = registry.getConnection("ws-r1")!;
      const wsIdForGrant = conn.installationId || conn.id;

      // Hydrate grant pins via ThreadHost boot
      await host.reconcileOnBoot();

      const primReg = await store.upsertWorkspaceRepositoryAndCheckout({
        workspaceConnectionId: "ws-r1",
        memberId: "mem-r1",
        kind: "folder",
        name: "core-repo",
        shortTag: "core",
        canonicalPath: primaryRepoDir,
        grantRef: grantParent,
        validationState: "valid",
      });
      const refReg = await store.upsertWorkspaceRepositoryAndCheckout({
        workspaceConnectionId: "ws-r1",
        memberId: "mem-r1",
        kind: "folder",
        name: "cloud-ref",
        shortTag: "cloud",
        canonicalPath: refRepoDir,
        grantRef: grantParent,
        validationState: "valid",
      });

      // Custom env with maxLocalApprovalMode: 'full-access' + authority override (tightens internal_write, attempts to loosen external_effect)
      const fullCapEnv = await store.createWorkspaceEnvironment({
        workspaceConnectionId: "ws-r1",
        memberId: "mem-r1",
        name: "Core + Cloud Ref",
        runtimeKind: "local-folder",
        primaryRepositoryId: primReg.repository.id,
        referenceRepositoryIds: [refReg.repository.id],
        defaultLocalApprovalMode: "accept-edits",
        maxLocalApprovalMode: "full-access",
        workspaceAuthorityOverride: {
          internal_write: "confirm",
          external_effect: "allow",
        },
      });

      // Custom env that will be archived before execution
      const archivedEnv = await store.createWorkspaceEnvironment({
        workspaceConnectionId: "ws-r1",
        memberId: "mem-r1",
        name: "Soon Archived",
        runtimeKind: "local-folder",
        primaryRepositoryId: primReg.repository.id,
        defaultLocalApprovalMode: "standard",
        maxLocalApprovalMode: "standard",
      });
      await store.archiveWorkspaceEnvironment({
        workspaceConnectionId: "ws-r1",
        memberId: "mem-r1",
        environmentId: archivedEnv.id,
        archived: true,
      });

      // Custom env for checkpoint pause -> archive while paused -> resume fail-closed
      const cpEnv = await store.createWorkspaceEnvironment({
        workspaceConnectionId: "ws-r1",
        memberId: "mem-r1",
        name: "Checkpoint Env",
        runtimeKind: "local-folder",
        primaryRepositoryId: primReg.repository.id,
        defaultLocalApprovalMode: "standard",
        maxLocalApprovalMode: "standard",
      });

      await store.upsertDeviceExecutionGrant({
        id: "dg-custom",
        workspaceId: wsIdForGrant,
        memberId: "mem-r1",
        scheduleId: "sched-custom",
        commandIdentity: process.execPath,
        workingDir: primaryRepoDir,
        configVersion: "1",
        environmentId: fullCapEnv.id,
        status: "active",
        grantedAt: new Date().toISOString(),
        invalidatedAt: null,
      });
      await store.upsertDeviceExecutionGrant({
        id: "dg-legacy-null",
        workspaceId: wsIdForGrant,
        memberId: "mem-r1",
        scheduleId: "sched-legacy",
        commandIdentity: process.execPath,
        workingDir: outsideRepoDir,
        configVersion: "1",
        environmentId: null,
        status: "active",
        grantedAt: new Date().toISOString(),
        invalidatedAt: null,
      });
      await store.upsertDeviceExecutionGrant({
        id: "dg-archived-pipe",
        workspaceId: wsIdForGrant,
        memberId: "mem-r1",
        scheduleId: "sched-archived-pipe",
        commandIdentity: process.execPath,
        workingDir: primaryRepoDir,
        configVersion: "1",
        environmentId: archivedEnv.id,
        status: "active",
        grantedAt: new Date().toISOString(),
        invalidatedAt: null,
      });
      await store.upsertDeviceExecutionGrant({
        id: "dg-cp-arch",
        workspaceId: wsIdForGrant,
        memberId: "mem-r1",
        scheduleId: "sched-checkpoint-arch",
        commandIdentity: process.execPath,
        workingDir: primaryRepoDir,
        configVersion: "1",
        environmentId: cpEnv.id,
        status: "active",
        grantedAt: new Date().toISOString(),
        invalidatedAt: null,
      });
      await store.upsertDeviceExecutionGrant({
        id: "dg-agent-repo-ok",
        workspaceId: wsIdForGrant,
        memberId: "mem-r1",
        scheduleId: "agent-run:00000000-0000-4000-8000-000000000401",
        commandIdentity: process.execPath,
        workingDir: primaryRepoDir,
        configVersion: "1",
        environmentId: `repo:${primReg.repository.id}`,
        status: "active",
        grantedAt: new Date().toISOString(),
        invalidatedAt: null,
      });
      await store.upsertDeviceExecutionGrant({
        id: "dg-agent-archived",
        workspaceId: wsIdForGrant,
        memberId: "mem-r1",
        scheduleId: "agent-run:00000000-0000-4000-8000-000000000402",
        commandIdentity: process.execPath,
        workingDir: primaryRepoDir,
        configVersion: "1",
        environmentId: archivedEnv.id,
        status: "active",
        grantedAt: new Date().toISOString(),
        invalidatedAt: null,
      });

      // 1. Custom env caps unattended approval at accept-edits (never full-access) & tightens authority strictly
      await runner.syncWorkspaces(wsCfg, [grantParent], [
        { workspaceConnectionId: "ws-r1", memberId: "mem-r1", path: grantParent },
      ]);
      await waitUntil(() => reportedSchedules.length === 1);
      assert.equal(reportedSchedules[0]!["exitCode"], 0);
      const customThreadId = resolveScheduledProjectionThreadId({
        workspaceId: "ws-r1",
        memberId: "mem-r1",
        runId: String(reportedSchedules[0]!["runId"]),
        scheduleId: "sched-custom",
        threadMode: "fresh",
      });
      const customThread = await store.getThread(customThreadId);
      assert.equal(customThread?.executionPolicy.localApprovalMode, "accept-edits");
      assert.equal(customThread?.executionPolicy.workspaceAuthority.internal_write, "confirm");
      assert.equal(customThread?.executionPolicy.workspaceAuthority.external_effect, "deny");

      // 2. Out-of-scope workingDir outside primary checkout fails closed with ENVIRONMENT_SCOPE_VIOLATION
      nextScheduleMode = "out_of_scope_workdir";
      await runner.wakeWorkspace("ws-r1");
      await waitUntil(() => reportedSchedules.length === 2);
      assert.equal(reportedSchedules[1]!["exitCode"], 1);
      assert.match(String(reportedSchedules[1]!["error"]), /outside bound environment/i);

      // 3. Legacy grant with environment_id IS NULL remains backward-compatible
      nextScheduleMode = "legacy_null_env";
      await runner.wakeWorkspace("ws-r1");
      await waitUntil(() => reportedSchedules.length === 3);
      assert.equal(reportedSchedules[2]!["exitCode"], 0);
      assert.equal(reportedSchedules[2]!["stdout"], "legacy-ok");

      // 4. Pipeline with action step FIRST fails closed BEFORE executing the action step when env is archived
      nextScheduleMode = "archived_env_pipeline_action_first";
      await runner.wakeWorkspace("ws-r1");
      await waitUntil(() => reportedSchedules.length === 4);
      assert.equal(reportedSchedules[3]!["exitCode"], 1);
      assert.match(String(reportedSchedules[3]!["error"]), /archived or deleted/i);
      assert.deepEqual(actionStepCalls, []);

      // 5. Checkpoint pause -> archive bound env while paused -> approve -> resume fails closed BEFORE claimResume
      nextScheduleMode = "checkpoint_to_archive";
      await runner.wakeWorkspace("ws-r1");
      await waitUntil(() => runner.pausedCheckpointCount === 1);
      await store.archiveWorkspaceEnvironment({
        workspaceConnectionId: "ws-r1",
        memberId: "mem-r1",
        environmentId: cpEnv.id,
        archived: true,
      });
      approvalStatus = "approved";
      await runner.wakeWorkspace("ws-r1");
      await waitUntil(
        () =>
          runner.pausedCheckpointCount === 0 &&
          reportedSchedules.some((r) => r["exitCode"] === 1 && /archived or deleted/i.test(String(r["error"]))),
      );
      assert.deepEqual(claimResumeCalls, []);

      // 6. agent-run:${run.id} enforces repo:<id> (accept-edits cap) and fails closed on archived env
      nextAgentMode = "agent_repo_cap";
      await runner.wakeWorkspace("ws-r1");
      await waitUntil(() => reportedAgents.length === 1);
      assert.equal(reportedAgents[0]!["status"], "completed");
      const agentThread = await store.getThread("paired-agent:00000000-0000-4000-8000-000000000401");
      assert.equal(agentThread?.executionPolicy.localApprovalMode, "accept-edits");

      nextAgentMode = "agent_archived_env";
      await runner.wakeWorkspace("ws-r1");
      await waitUntil(() => reportedAgents.length === 2);
      assert.equal(reportedAgents[1]!["status"], "failed");
      assert.match(String(reportedAgents[1]!["errorMessage"]), /archived or deleted/i);

      // 7. Hydrated principal_grant_pins catch symlink-swapped granted parent on repo-bound run
      fs.rmSync(grantParent, { recursive: true, force: true });
      fs.symlinkSync(decoyParent, grantParent);
      nextScheduleMode = "custom_primary_cap";
      const countBeforePinFail = reportedSchedules.length;
      await runner.wakeWorkspace("ws-r1");
      await waitUntil(() => reportedSchedules.length === countBeforePinFail + 1);
      assert.equal(reportedSchedules[countBeforePinFail]!["exitCode"], 1);
      assert.match(
        String(reportedSchedules[countBeforePinFail]!["error"]),
        /must be a non-symlink directory|SYMLINK_ESCAPE|ROOT_CHANGED|WORKING_DIR_NOT_GRANTED/,
      );
    } finally {
      await runner.close();
      await gateway.close();
      await host.close();
      await store.close();
      for (const s of sockets) s.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("sidecar deviceGrant.grant resolves scriptPath deterministically, enforces replaceForSchedule, and validates environmentId scopes", async () => {
    const baseDir = fs.realpathSync(makeTempDir("oe-sidecar-dg-"));
    const grantDir = path.join(baseDir, "grants");
    const repoDir = path.join(grantDir, "app-repo");
    const refDir = path.join(grantDir, "ref-repo");
    const outsideDir = path.join(grantDir, "outside-repo");
    for (const d of [repoDir, refDir, outsideDir]) {
      fs.mkdirSync(d, { recursive: true });
    }
    const scriptMjs = path.join(repoDir, "task.mjs");
    fs.writeFileSync(scriptMjs, "console.log('ok');\n");
    const nativeScript = path.join(repoDir, "run-bin");
    fs.writeFileSync(nativeScript, "#!/bin/sh\necho ok\n", { mode: 0o755 });

    const indexPath = path.join(
      path.dirname(new URL(import.meta.url).pathname),
      "index.ts",
    );
    const activeSockets = new Set<Socket>();
    const wsServer = http.createServer((req, res) => {
      if (req.method === "GET" && req.url === "/api/events/stream") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(": ok\n\n");
        return;
      }
      if (req.method === "POST" && req.url === "/api/actions") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            result: {
              memberId: "mem-dg",
              role: "owner",
              organizationId: "org-dg",
              tokenId: "tok-dg",
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    wsServer.on("connection", (s) => {
      activeSockets.add(s);
      s.on("close", () => activeSockets.delete(s));
    });
    await new Promise<void>((r) => wsServer.listen(0, "127.0.0.1", r));
    const wsBaseUrl = `http://127.0.0.1:${(wsServer.address() as { port: number }).port}`;

    const child = spawn(process.execPath, [indexPath], {
      cwd: os.tmpdir(),
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const messages: Array<Record<string, unknown>> = [];
    let buf = "";
    child.stdout.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      let idx: number;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) messages.push(JSON.parse(line) as Record<string, unknown>);
      }
    });
    const sendRpc = async (id: string, method: string, params: unknown) => {
      child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      await waitUntil(() =>
        messages.some((m) => m["type"] === "response" && m["id"] === id),
      );
      return messages.find((m) => m["type"] === "response" && m["id"] === id)!;
    };

    try {
      await waitUntil(() => messages.some((m) => m["type"] === "ready"));
      const initRes = await sendRpc("dg-init", "initialize", {
        protocolVersion: 1,
        generation: 1,
        appDataDir: baseDir,
        grantedFolders: [grantDir],
        scopedGrantedFolders: [
          { workspaceConnectionId: "ws-dg", memberId: "mem-dg", path: grantDir },
        ],
        workspaces: [
          {
            id: "ws-dg",
            name: "DG WS",
            baseUrl: wsBaseUrl,
            token: "oe_user_dg",
          },
        ],
      });
      assert.equal(initRes["ok"], true);

      const regRepo = await sendRpc("dg-reg-1", "repo.registerLocal", {
        workspaceConnectionId: "ws-dg",
        folderPath: repoDir,
      });
      const repoId = (regRepo["result"] as { repository: { id: string } }).repository.id;

      const regRef = await sendRpc("dg-reg-2", "repo.registerLocal", {
        workspaceConnectionId: "ws-dg",
        folderPath: refDir,
      });
      const refRepoId = (regRef["result"] as { repository: { id: string } }).repository.id;

      const zpCreate = await sendRpc("dg-env-zp", "env.create", {
        workspaceConnectionId: "ws-dg",
        name: "Zero Primary RO",
        runtimeKind: "local-folder",
        primaryRepositoryId: null,
        referenceRepositoryIds: [refRepoId],
      });
      const zpEnvId = (zpCreate["result"] as { environment: { id: string } }).environment.id;

      // 1. .mjs scriptPath resolves commandIdentity to process.execPath
      const grantMjs = await sendRpc("dg-grant-mjs", "deviceGrant.grant", {
        workspaceId: "ws-dg",
        scheduleId: "sched-1",
        commandIdentity: scriptMjs,
        scriptPath: scriptMjs,
        workingDir: "",
        configVersion: "1",
        environmentId: `repo:${repoId}`,
      });
      assert.equal(grantMjs["ok"], true);
      const mjsGrant = (grantMjs["result"] as { grant: { commandIdentity: string; workingDir: string; environmentId: string } }).grant;
      assert.equal(mjsGrant.commandIdentity, process.execPath);
      assert.equal(mjsGrant.workingDir, repoDir);
      assert.equal(mjsGrant.environmentId, `repo:${repoId}`);

      // 2. Native executable scriptPath resolves via realpathSync, and replaceForSchedule invalidates prior grant
      const grantBin = await sendRpc("dg-grant-bin", "deviceGrant.grant", {
        workspaceId: "ws-dg",
        scheduleId: "sched-1",
        commandIdentity: nativeScript,
        scriptPath: nativeScript,
        workingDir: repoDir,
        configVersion: "1",
        environmentId: `repo:${repoId}`,
        replaceForSchedule: true,
      });
      assert.equal(grantBin["ok"], true);
      const binGrant = (grantBin["result"] as { grant: { id: string; commandIdentity: string } }).grant;
      assert.equal(binGrant.commandIdentity, fs.realpathSync(nativeScript));

      const listedGrants = await sendRpc("dg-list", "deviceGrant.list", {
        workspaceId: "ws-dg",
      });
      const grantsArr = (listedGrants["result"] as { grants: Array<{ id: string; status: string }> }).grants;
      const activeGrants = grantsArr.filter((g) => g.status === "active");
      assert.equal(activeGrants.length, 1);
      assert.equal(activeGrants[0]!.id, binGrant.id);

      // 3. builtin:workspace-only & 0-primary normalize workingDir to ""
      const grantBuiltin = await sendRpc("dg-grant-builtin", "deviceGrant.grant", {
        workspaceId: "ws-dg",
        scheduleId: "sched-2",
        commandIdentity: "claude",
        workingDir: outsideDir,
        configVersion: "1",
        environmentId: "builtin:workspace-only",
      });
      assert.equal(grantBuiltin["ok"], true);
      assert.equal(
        (grantBuiltin["result"] as { grant: { workingDir: string } }).grant.workingDir,
        "",
      );

      const grantZp = await sendRpc("dg-grant-zp", "deviceGrant.grant", {
        workspaceId: "ws-dg",
        scheduleId: "sched-3",
        commandIdentity: "claude",
        workingDir: outsideDir,
        configVersion: "1",
        environmentId: zpEnvId,
      });
      assert.equal(grantZp["ok"], true);
      assert.equal(
        (grantZp["result"] as { grant: { workingDir: string } }).grant.workingDir,
        "",
      );

      // 4. Out-of-scope workingDir for repo-bound env is rejected
      const grantOutOfScope = await sendRpc("dg-grant-oos", "deviceGrant.grant", {
        workspaceId: "ws-dg",
        scheduleId: "sched-4",
        commandIdentity: "claude",
        workingDir: outsideDir,
        configVersion: "1",
        environmentId: `repo:${repoId}`,
      });
      assert.equal(grantOutOfScope["ok"], false);
      assert.equal(grantOutOfScope["code"], "ENVIRONMENT_SCOPE_VIOLATION");

      // 5. Dismissal RPCs round-trip via sidecar NDJSON
      const disSet = await sendRpc("dg-dis-set", "env.projectDefaultDismissal.set", {
        workspaceConnectionId: "ws-dg",
        projectRecordId: "proj-sidecar",
        dismissed: true,
      });
      assert.equal(disSet["ok"], true);
      const disList = await sendRpc("dg-dis-list", "env.projectDefaultDismissal.list", {
        workspaceConnectionId: "ws-dg",
      });
      assert.equal(disList["ok"], true);
      assert.equal(
        (disList["result"] as { dismissals: Array<{ projectRecordId: string }> }).dismissals[0]?.projectRecordId,
        "proj-sidecar",
      );

      await sendRpc("dg-sd", "shutdown", {});
    } finally {
      child.kill("SIGKILL");
      for (const s of activeSockets) s.destroy();
      wsServer.closeAllConnections?.();
      await new Promise<void>((r) => wsServer.close(() => r()));
    }
  });

  it("Astra/Challenger sidecar regressions: unattended CLI confinement flags, mid-pipeline action revalidation + narrowed authority denial, grant lookup error & paused boundEnvironmentId fail-closed, and batchSpecs rollback + PRINCIPAL_MISMATCH", async () => {
    const baseDir = fs.realpathSync(makeTempDir("oe-astra-chal-"));
    const appDataDir = path.join(baseDir, "appdata");
    const tempRoot = path.join(baseDir, "runner-tmp");
    const grantDir = path.join(baseDir, "grants");
    const repoDir = path.join(grantDir, "core-repo");
    const refDir = path.join(grantDir, "ref-repo");
    const outsideDir = path.join(baseDir, "outside");
    const binDir = path.join(baseDir, "bin");
    for (const d of [appDataDir, tempRoot, repoDir, refDir, outsideDir, binDir]) {
      fs.mkdirSync(d, { recursive: true });
    }
    fs.writeFileSync(path.join(refDir, "DOC.md"), "ref doc\n");

    // Executable CLI stubs (no custom args in cliCommands) so buildCliArgs generates real confinement flags
    const echoScriptBody = `#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({ argv: process.argv.slice(2) }));\n`;
    const cliBins: Record<"claude" | "codex" | "gemini" | "ollama" | "openclaw", string> = {
      claude: path.join(binDir, "claude-bin"),
      codex: path.join(binDir, "codex-bin"),
      gemini: path.join(binDir, "gemini-bin"),
      ollama: path.join(binDir, "ollama-bin"),
      openclaw: path.join(binDir, "openclaw-bin"),
    };
    for (const binPath of Object.values(cliBins)) {
      fs.writeFileSync(binPath, echoScriptBody, { mode: 0o755 });
    }
    const step1RevokeTrigger = path.join(repoDir, "step1.mjs");
    fs.writeFileSync(step1RevokeTrigger, 'process.stdout.write("step1-done");\n');

    const sockets = new Set<Socket>();
    const reportedSchedules: Array<Record<string, unknown>> = [];
    const actionCalls: string[] = [];
    const claimResumeCalls: string[] = [];
    let approvalStatus: "pending" | "approved" = "pending";
    let storedCheckpoint: Record<string, unknown> | null = null;
    const cpApprovalId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

    type NextJob =
      | { readonly kind: "cli"; readonly scheduleId: string; readonly preset: string; readonly workingDir: string }
      | { readonly kind: "pipe_authority" }
      | { readonly kind: "pipe_mid_revoke" }
      | { readonly kind: "pipe_cp_revoke" }
      | { readonly kind: "pipe_cp_legacy" }
      | { readonly kind: "lookup_error" }
      | null;
    let nextJob: NextJob = null;
    let runCounter = 0;
    let onStep1Reported: (() => void) | null = null;

    const server = http.createServer((req, res) => {
      if (req.method === "GET" && req.url === "/api/events") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(": ok\n\n");
        return;
      }
      if (req.method === "POST" && req.url === "/api/actions") {
        let raw = "";
        req.on("data", (c) => {
          raw += c;
        });
        req.on("end", () => {
          const body = JSON.parse(raw) as {
            action: string;
            input: Record<string, unknown>;
          };
          const reply = (result: unknown) => {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ result }));
          };
          switch (body.action) {
            case "workspace.member.whoami":
              reply({ memberId: "mem-ac", role: "owner", organizationId: "org-ac" });
              return;
            case "workspace.approval.list":
              reply({ rows: [], nextAfter: null });
              return;
            case "automations.schedule.list":
              reply({ schedules: [] });
              return;
            case "agents.paired.claimRun":
              reply({ claim: null });
              return;
            case "workspace.approval.requestCheckpoint":
              storedCheckpoint = body.input["checkpoint"] as Record<string, unknown>;
              approvalStatus = "pending";
              reply({ status: "pending_approval", approvalId: cpApprovalId, version: 1 });
              return;
            case "workspace.approval.get":
              reply({
                id: cpApprovalId,
                agentId: "desktop",
                runId: null,
                action: "runner.step.checkpoint",
                riskTier: "external_effect",
                input: {},
                reason: "Approve",
                status: approvalStatus,
                version: approvalStatus === "approved" ? 2 : 1,
                requestedAt: new Date().toISOString(),
                checkpoint: storedCheckpoint,
                checkpointState:
                  approvalStatus === "approved" ? "ready_to_resume" : "awaiting_approval",
              });
              return;
            case "workspace.approval.claimResume":
              claimResumeCalls.push(String(body.input["id"] ?? ""));
              reply({ approvalId: cpApprovalId, version: 3, checkpoint: storedCheckpoint });
              return;
            case "crm.deal.search":
              actionCalls.push("crm.deal.search");
              onStep1Reported?.();
              reply({ deals: [] });
              return;
            case "crm.note.create":
              actionCalls.push("crm.note.create");
              reply({ ok: true });
              return;
            case "automations.schedule.claimPaired": {
              if (!nextJob) {
                reply({ runs: [] });
                return;
              }
              const jobSpec = nextJob;
              nextJob = null;
              runCounter += 1;
              const runId = `00000000-0000-4000-8000-0000000007${String(runCounter).padStart(2, "0")}`;
              const nowIso = new Date().toISOString();
              if (jobSpec.kind === "cli") {
                reply({
                  runs: [
                    {
                      run: {
                        id: runId,
                        scheduleId: jobSpec.scheduleId,
                        leaseToken: `lease-${runId}`,
                        mode: "agent",
                      },
                      job: {
                        id: jobSpec.scheduleId,
                        name: `CLI ${jobSpec.preset}`,
                        mode: "agent",
                        version: 1,
                        threadMode: "fresh",
                        prompt: "Inspect",
                        scriptConfig: {
                          commandId: jobSpec.preset,
                          workingDir: jobSpec.workingDir,
                          timeoutMs: 5000,
                        },
                        createdAt: nowIso,
                        updatedAt: nowIso,
                      },
                    },
                  ],
                });
                return;
              }
              if (jobSpec.kind === "pipe_authority") {
                reply({
                  runs: [
                    {
                      run: { id: runId, scheduleId: "sched-pipe-auth", leaseToken: `lease-${runId}`, mode: "script" },
                      job: {
                        id: "sched-pipe-auth",
                        name: "Narrowed Authority Pipe",
                        mode: "script",
                        version: 1,
                        threadMode: "fresh",
                        scriptConfig: {
                          workingDir: repoDir,
                          steps: [
                            { title: "Read Deals", kind: "action", spec: { action: "crm.deal.search", input: {} } },
                            { title: "Write Note", kind: "action", spec: { action: "crm.note.create", input: { note: "denied" } } },
                          ],
                        },
                        createdAt: nowIso,
                        updatedAt: nowIso,
                      },
                    },
                  ],
                });
                return;
              }
              if (jobSpec.kind === "pipe_mid_revoke") {
                reply({
                  runs: [
                    {
                      run: { id: runId, scheduleId: "sched-pipe-mid", leaseToken: `lease-${runId}`, mode: "script" },
                      job: {
                        id: "sched-pipe-mid",
                        name: "Mid-Pipeline Revoke",
                        mode: "script",
                        version: 1,
                        threadMode: "fresh",
                        scriptConfig: {
                          workingDir: repoDir,
                          steps: [
                            { title: "Search Step", kind: "action", spec: { action: "crm.deal.search", input: {} } },
                            { title: "Second Action", kind: "action", spec: { action: "crm.note.create", input: { note: "revoked" } } },
                          ],
                        },
                        createdAt: nowIso,
                        updatedAt: nowIso,
                      },
                    },
                  ],
                });
                return;
              }
              if (jobSpec.kind === "pipe_cp_revoke") {
                reply({
                  runs: [
                    {
                      run: { id: runId, scheduleId: "sched-cp-rev", leaseToken: `lease-${runId}`, mode: "script" },
                      job: {
                        id: "sched-cp-rev",
                        name: "Checkpoint Grant Revoke",
                        mode: "script",
                        version: 1,
                        threadMode: "fresh",
                        scriptConfig: {
                          workingDir: repoDir,
                          steps: [
                            { title: "Gated CLI", kind: "cli", requiresApproval: true, spec: { preset: "claude", prompt: "go" } },
                          ],
                        },
                        createdAt: nowIso,
                        updatedAt: nowIso,
                      },
                    },
                  ],
                });
                return;
              }
              if (jobSpec.kind === "pipe_cp_legacy") {
                reply({
                  runs: [
                    {
                      run: { id: runId, scheduleId: "sched-cp-legacy", leaseToken: `lease-${runId}`, mode: "script" },
                      job: {
                        id: "sched-cp-legacy",
                        name: "Legacy Null Env Checkpoint",
                        mode: "script",
                        version: 1,
                        threadMode: "fresh",
                        scriptConfig: {
                          workingDir: repoDir,
                          steps: [
                            { title: "Gated CLI", kind: "cli", requiresApproval: true, spec: { preset: "claude", prompt: "go" } },
                          ],
                        },
                        createdAt: nowIso,
                        updatedAt: nowIso,
                      },
                    },
                  ],
                });
                return;
              }
              if (jobSpec.kind === "lookup_error") {
                reply({
                  runs: [
                    {
                      run: { id: runId, scheduleId: "sched-lookup-err", leaseToken: `lease-${runId}`, mode: "agent" },
                      job: {
                        id: "sched-lookup-err",
                        name: "Lookup Error",
                        mode: "agent",
                        version: 1,
                        threadMode: "fresh",
                        prompt: "go",
                        scriptConfig: { commandId: "claude", workingDir: "", timeoutMs: 5000 },
                        createdAt: nowIso,
                        updatedAt: nowIso,
                      },
                    },
                  ],
                });
                return;
              }
              reply({ runs: [] });
              return;
            }
            case "automations.schedule.reportPaired":
              reportedSchedules.push(body.input);
              reply({
                id: body.input["runId"],
                status: body.input["pausedForApproval"]
                  ? "paused_approval"
                  : body.input["exitCode"] === 0
                    ? "succeeded"
                    : "failed",
              });
              return;
            default:
              res.writeHead(404);
              res.end();
          }
        });
        return;
      }
      if (req.method === "POST" && (req.url ?? "").startsWith("/api/mcp")) {
        let raw = "";
        req.on("data", (c) => {
          raw += c;
        });
        req.on("end", () => {
          const rpc = JSON.parse(raw) as { id?: unknown; method?: string };
          if (rpc.method === "tools/list") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: rpc.id,
                result: {
                  tools: [
                    {
                      name: "crm_deal_search",
                      _meta: {
                        "owneverything/action": {
                          canonicalName: "crm.deal.search",
                          riskTier: "read",
                          mutation: false,
                          destructive: false,
                          external: false,
                        },
                      },
                    },
                    {
                      name: "crm_note_create",
                      _meta: {
                        "owneverything/action": {
                          canonicalName: "crm.note.create",
                          riskTier: "internal_write",
                          mutation: true,
                          destructive: false,
                          external: false,
                        },
                      },
                    },
                  ],
                },
              }),
            );
            return;
          }
          res.writeHead(404);
          res.end();
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.on("connection", (s) => {
      sockets.add(s);
      s.on("close", () => sockets.delete(s));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
    });
    const registry = new WorkspaceConnectionRegistry({ store });
    const host = new ThreadHost({
      store,
      appDataDir,
      drivers: [new FakeDriver()],
      connectionRegistry: registry,
      grantedFolders: [grantDir],
      scopedGrantedFolders: [
        { workspaceConnectionId: "ws-ac", memberId: "mem-ac", path: grantDir },
      ],
    });
    const gateway = new SemanticMcpGateway({ registry, store });
    await gateway.start();

    let throwOnGrantLookup = false;
    const runner = new PairedRunner({
      store,
      threadHost: host,
      gateway,
      connectionRegistry: registry,
      tempRoot,
      minBackoffMs: 40,
      maxBackoffMs: 100,
      cliCommands: {
        claude: { command: cliBins.claude },
        codex: { command: cliBins.codex },
        gemini: { command: cliBins.gemini },
        ollama: { command: cliBins.ollama },
        openclaw: { command: cliBins.openclaw },
      },
      resolveDeviceGrant: async (req) => {
        if (throwOnGrantLookup) {
          throw new Error("DB_READ_FAILED");
        }
        const conn = registry.getConnection(req.workspaceId);
        if (!conn) return null;
        return store.findActiveDeviceExecutionGrant({
          workspaceId: conn.installationId || conn.id,
          memberId: conn.memberId,
          scheduleId: req.scheduleId,
          commandIdentity: req.commandIdentity,
          workingDir: req.workingDir,
          configVersion: req.configVersion,
        });
      },
    });

    try {
      const wsCfg = [{ id: "ws-ac", name: "Astra WS", baseUrl, token: "oe_user_ac" }];
      await registry.syncPairedWorkspaces(wsCfg);
      const conn = registry.getConnection("ws-ac")!;
      const wsIdForGrant = conn.installationId || conn.id;

      const repoReg = await store.upsertWorkspaceRepositoryAndCheckout({
        workspaceConnectionId: "ws-ac",
        memberId: "mem-ac",
        kind: "git",
        name: "core-repo",
        shortTag: "core",
        canonicalPath: repoDir,
        grantRef: grantDir,
        validationState: "valid",
      });
      const refReg = await store.upsertWorkspaceRepositoryAndCheckout({
        workspaceConnectionId: "ws-ac",
        memberId: "mem-ac",
        kind: "folder",
        name: "ref-repo",
        shortTag: "ref",
        canonicalPath: refDir,
        grantRef: grantDir,
        validationState: "valid",
      });

      const zpEnv = await store.createWorkspaceEnvironment({
        workspaceConnectionId: "ws-ac",
        memberId: "mem-ac",
        name: "Zero Primary RO",
        runtimeKind: "local-folder",
        primaryRepositoryId: null,
        referenceRepositoryIds: [refReg.repository.id],
      });
      const stdRepoEnv = await store.createWorkspaceEnvironment({
        workspaceConnectionId: "ws-ac",
        memberId: "mem-ac",
        name: "Standard Repo",
        runtimeKind: "git-worktree",
        primaryRepositoryId: repoReg.repository.id,
        defaultLocalApprovalMode: "standard",
        maxLocalApprovalMode: "standard",
      });
      const editsRepoEnv = await store.createWorkspaceEnvironment({
        workspaceConnectionId: "ws-ac",
        memberId: "mem-ac",
        name: "Accept Edits Repo",
        runtimeKind: "local-folder",
        primaryRepositoryId: repoReg.repository.id,
        defaultLocalApprovalMode: "accept-edits",
        maxLocalApprovalMode: "accept-edits",
      });
      const narrowedAuthEnv = await store.createWorkspaceEnvironment({
        workspaceConnectionId: "ws-ac",
        memberId: "mem-ac",
        name: "Read-Only Authority Pipe",
        runtimeKind: "local-folder",
        primaryRepositoryId: repoReg.repository.id,
        defaultLocalApprovalMode: "standard",
        maxLocalApprovalMode: "standard",
        workspaceAuthorityOverride: { internal_write: "confirm" },
      });

      const seedGrant = (
        id: string,
        scheduleId: string,
        preset: keyof typeof cliBins | string,
        workingDir: string,
        environmentId: string | null,
      ) =>
        store.upsertDeviceExecutionGrant({
          id,
          workspaceId: wsIdForGrant,
          memberId: "mem-ac",
          scheduleId,
          commandIdentity: preset in cliBins ? cliBins[preset as keyof typeof cliBins] : preset,
          workingDir,
          configVersion: "1",
          environmentId,
          status: "active",
          grantedAt: new Date().toISOString(),
          invalidatedAt: null,
        });

      await seedGrant("dg-cl-biz", "sched-cl-biz", "claude", "", "builtin:workspace-only");
      await seedGrant("dg-cl-zp", "sched-cl-zp", "claude", "", zpEnv.id);
      await seedGrant("dg-cl-std", "sched-cl-std", "claude", repoDir, stdRepoEnv.id);
      await seedGrant("dg-cl-edits", "sched-cl-edits", "claude", repoDir, editsRepoEnv.id);
      await seedGrant("dg-cx-std", "sched-cx-std", "codex", repoDir, stdRepoEnv.id);
      await seedGrant("dg-cx-edits", "sched-cx-edits", "codex", repoDir, editsRepoEnv.id);
      await seedGrant("dg-gm-std", "sched-gm-std", "gemini", repoDir, stdRepoEnv.id);
      await seedGrant("dg-ol-edits", "sched-ol-edits", "ollama", repoDir, editsRepoEnv.id);
      await seedGrant("dg-oc-edits", "sched-oc-edits", "openclaw", repoDir, editsRepoEnv.id);
      await seedGrant("dg-pipe-auth", "sched-pipe-auth", "claude", repoDir, narrowedAuthEnv.id);
      await seedGrant("dg-pipe-mid", "sched-pipe-mid", "claude", repoDir, editsRepoEnv.id);
      await seedGrant("dg-cp-rev", "sched-cp-rev", "claude", repoDir, editsRepoEnv.id);
      await seedGrant("dg-cp-legacy", "sched-cp-legacy", "claude", repoDir, null);

      await runner.syncWorkspaces(wsCfg, [grantDir], [
        { workspaceConnectionId: "ws-ac", memberId: "mem-ac", path: grantDir },
      ]);

      const runOne = async (job: NonNullable<NextJob>) => {
        const before = reportedSchedules.length;
        nextJob = job;
        await runner.wakeWorkspace("ws-ac");
        await waitUntil(() => reportedSchedules.length === before + 1);
        return reportedSchedules[before]!;
      };

      // 1a. claude business -> --tools "" + all local tools disallowed
      const rBiz = await runOne({ kind: "cli", scheduleId: "sched-cl-biz", preset: "claude", workingDir: "" });
      assert.equal(rBiz["exitCode"], 0);
      const argvBiz = (JSON.parse(String(rBiz["stdout"])) as { argv: string[] }).argv;
      assert.ok(argvBiz.includes("--setting-sources"));
      assert.equal(argvBiz[argvBiz.indexOf("--tools") + 1], "");
      assert.match(argvBiz[argvBiz.indexOf("--disallowedTools") + 1]!, /\bBash\b/);
      assert.match(argvBiz[argvBiz.indexOf("--disallowedTools") + 1]!, /\bEdit\b/);
      assert.match(argvBiz[argvBiz.indexOf("--disallowedTools") + 1]!, /\bWrite\b/);

      // 1b. claude folder-read (0-primary) -> --tools Read,Glob,Grep + --strict-mcp-config
      const rZp = await runOne({ kind: "cli", scheduleId: "sched-cl-zp", preset: "claude", workingDir: "" });
      assert.equal(rZp["exitCode"], 0);
      const argvZp = (JSON.parse(String(rZp["stdout"])) as { argv: string[] }).argv;
      assert.ok(argvZp.includes("--strict-mcp-config"));
      assert.equal(argvZp[argvZp.indexOf("--tools") + 1], "Read,Glob,Grep");
      assert.match(argvZp[argvZp.indexOf("--disallowedTools") + 1]!, /\bBash\b/);
      assert.match(argvZp[argvZp.indexOf("--disallowedTools") + 1]!, /\bEdit\b/);
      assert.match(argvZp[argvZp.indexOf("--disallowedTools") + 1]!, /\bWrite\b/);

      // 1c. claude standard (repo) vs accept-edits (repo)
      const rClStd = await runOne({ kind: "cli", scheduleId: "sched-cl-std", preset: "claude", workingDir: repoDir });
      const argvClStd = (JSON.parse(String(rClStd["stdout"])) as { argv: string[] }).argv;
      assert.equal(argvClStd[argvClStd.indexOf("--permission-mode") + 1], "default");
      assert.match(argvClStd[argvClStd.indexOf("--disallowedTools") + 1]!, /\bBash\b/);

      const rClEdits = await runOne({ kind: "cli", scheduleId: "sched-cl-edits", preset: "claude", workingDir: repoDir });
      const argvClEdits = (JSON.parse(String(rClEdits["stdout"])) as { argv: string[] }).argv;
      assert.equal(argvClEdits[argvClEdits.indexOf("--permission-mode") + 1], "acceptEdits");

      // 1d. codex --sandbox read-only vs workspace-write, gemini --sandbox
      const rCxStd = await runOne({ kind: "cli", scheduleId: "sched-cx-std", preset: "codex", workingDir: repoDir });
      const argvCxStd = (JSON.parse(String(rCxStd["stdout"])) as { argv: string[] }).argv;
      assert.equal(argvCxStd[argvCxStd.indexOf("--sandbox") + 1], "read-only");

      const rCxEdits = await runOne({ kind: "cli", scheduleId: "sched-cx-edits", preset: "codex", workingDir: repoDir });
      const argvCxEdits = (JSON.parse(String(rCxEdits["stdout"])) as { argv: string[] }).argv;
      assert.equal(argvCxEdits[argvCxEdits.indexOf("--sandbox") + 1], "workspace-write");

      const rGmStd = await runOne({ kind: "cli", scheduleId: "sched-gm-std", preset: "gemini", workingDir: repoDir });
      const argvGmStd = (JSON.parse(String(rGmStd["stdout"])) as { argv: string[] }).argv;
      assert.ok(argvGmStd.includes("--sandbox"));

      // 1e. ollama & openclaw fail closed on bound environments
      const rOllama = await runOne({ kind: "cli", scheduleId: "sched-ol-edits", preset: "ollama", workingDir: repoDir });
      assert.equal(rOllama["exitCode"], 1);
      assert.match(String(rOllama["error"]), /cannot enforce unattended environment confinement/);

      const rOpenclaw = await runOne({ kind: "cli", scheduleId: "sched-oc-edits", preset: "openclaw", workingDir: repoDir });
      assert.equal(rOpenclaw["exitCode"], 1);
      assert.match(String(rOpenclaw["error"]), /cannot enforce unattended environment confinement/);

      // 2a. Pipeline action step denied by narrowed workspaceAuthorityOverride (internal_write: "confirm")
      actionCalls.length = 0;
      const rAuthPipe = await runOne({ kind: "pipe_authority" });
      assert.equal(rAuthPipe["exitCode"], 1);
      assert.match(String(rAuthPipe["error"]), /blocked by environment .* authority policy/);
      assert.deepEqual(actionCalls, ["crm.deal.search"]);

      // 2b. Mid-pipeline grant revocation before step 2 action fails closed without running step 2 action
      actionCalls.length = 0;
      onStep1Reported = () => {
        void store.invalidateDeviceExecutionGrants(
          wsIdForGrant,
          "sched-pipe-mid",
          "mem-ac",
        );
      };
      const rMidRev = await runOne({ kind: "pipe_mid_revoke" });
      onStep1Reported = null;
      assert.equal(rMidRev["exitCode"], 1);
      assert.match(String(rMidRev["error"]), /missing or revoked before action step/);
      assert.deepEqual(actionCalls, ["crm.deal.search"]);

      // 3a. Grant lookup error fails closed (never returns null to bypass validation)
      throwOnGrantLookup = true;
      const rLookupErr = await runOne({ kind: "lookup_error" });
      throwOnGrantLookup = false;
      assert.equal(rLookupErr["exitCode"], 1);
      assert.match(String(rLookupErr["error"]), /DB_READ_FAILED/);

      // 3b. Checkpoint resume fails closed on boundEnvironmentId when grant revoked while paused (before claimResume)
      nextJob = { kind: "pipe_cp_revoke" };
      await runner.wakeWorkspace("ws-ac");
      await waitUntil(() => runner.pausedCheckpointCount === 1);
      await store.invalidateDeviceExecutionGrants(
        wsIdForGrant,
        "sched-cp-rev",
        "mem-ac",
      );
      approvalStatus = "approved";
      const beforeFailReport = reportedSchedules.length;
      await runner.wakeWorkspace("ws-ac");
      await waitUntil(
        () =>
          runner.pausedCheckpointCount === 0 &&
          reportedSchedules.length > beforeFailReport &&
          reportedSchedules.some((r) => /bound environment .* is missing or revoked/i.test(String(r["error"] ?? ""))),
      );
      assert.deepEqual(claimResumeCalls, []);

      // 3c. Legacy null environmentId checkpoint persists explicit boundEnvironmentId: null and fails closed if rebound while paused
      approvalStatus = "pending";
      storedCheckpoint = null;
      claimResumeCalls.length = 0;
      nextJob = { kind: "pipe_cp_legacy" };
      await runner.wakeWorkspace("ws-ac");
      await waitUntil(() => runner.pausedCheckpointCount === 1);

      const legacyResumeCtx = (storedCheckpoint as Record<string, unknown> | null)?.["resumeContext"] as
        | Record<string, unknown>
        | undefined;
      assert.ok(legacyResumeCtx, "Expected storedCheckpoint.resumeContext");
      assert.equal(Object.hasOwn(legacyResumeCtx, "boundEnvironmentId"), true);
      assert.equal(legacyResumeCtx["boundEnvironmentId"], null);

      const localCps = await store.listPausedCheckpoints();
      const legacyLocalCp = localCps.find((c) => c.scheduleId === "sched-cp-legacy");
      assert.ok(legacyLocalCp);
      assert.equal(
        Object.hasOwn(legacyLocalCp.checkpoint.resumeContext as Record<string, unknown>, "boundEnvironmentId"),
        true,
      );
      assert.equal(
        (legacyLocalCp.checkpoint.resumeContext as Record<string, unknown>)["boundEnvironmentId"],
        null,
      );

      await store.invalidateDeviceExecutionGrants(wsIdForGrant, "sched-cp-legacy", "mem-ac");
      await seedGrant("dg-cp-rebound", "sched-cp-legacy", "claude", repoDir, editsRepoEnv.id);
      approvalStatus = "approved";
      const beforeLegacyFail = reportedSchedules.length;
      await runner.wakeWorkspace("ws-ac");
      await waitUntil(
        () =>
          runner.pausedCheckpointCount === 0 &&
          reportedSchedules.length > beforeLegacyFail &&
          reportedSchedules.some((r) => /Automation grants span multiple environments/i.test(String(r["error"] ?? ""))),
      );
      assert.deepEqual(claimResumeCalls, []);
    } finally {
      await runner.close();
      await gateway.close();
      await host.close();
      await store.close();
      for (const s of sockets) s.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    }

    // 4. Sidecar NDJSON: atomic batchSpecs rollback on invalid step 2 + PRINCIPAL_MISMATCH on mismatched memberId
    const dgBase = fs.realpathSync(makeTempDir("oe-dg-batch-"));
    const dgGrant = path.join(dgBase, "grants");
    const dgRepo = path.join(dgGrant, "repo");
    const dgOut = path.join(dgGrant, "outside");
    fs.mkdirSync(dgRepo, { recursive: true });
    fs.mkdirSync(dgOut, { recursive: true });
    const goodScript = path.join(dgRepo, "good.mjs");
    const badScript = path.join(dgOut, "bad.mjs");
    fs.writeFileSync(goodScript, "console.log('good');\n");
    fs.writeFileSync(badScript, "console.log('bad');\n");

    const indexPath = path.join(path.dirname(new URL(import.meta.url).pathname), "index.ts");
    const dgSockets = new Set<Socket>();
    const dgServer = http.createServer((req, res) => {
      if (req.method === "GET" && req.url === "/api/events/stream") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(": ok\n\n");
        return;
      }
      if (req.method === "POST" && req.url === "/api/actions") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ result: { memberId: "mem-real", role: "owner", organizationId: "org-b" } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    dgServer.on("connection", (s) => {
      dgSockets.add(s);
      s.on("close", () => dgSockets.delete(s));
    });
    await new Promise<void>((r) => dgServer.listen(0, "127.0.0.1", r));
    const dgUrl = `http://127.0.0.1:${(dgServer.address() as { port: number }).port}`;

    const child = spawn(process.execPath, [indexPath], {
      cwd: os.tmpdir(),
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const msgs: Array<Record<string, unknown>> = [];
    let buf = "";
    child.stdout.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      let idx: number;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) msgs.push(JSON.parse(line) as Record<string, unknown>);
      }
    });
    const sendRpc = async (id: string, method: string, params: unknown) => {
      child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      await waitUntil(() => msgs.some((m) => m["type"] === "response" && m["id"] === id));
      return msgs.find((m) => m["type"] === "response" && m["id"] === id)!;
    };

    try {
      await waitUntil(() => msgs.some((m) => m["type"] === "ready"));
      await sendRpc("b-init", "initialize", {
        protocolVersion: 1,
        generation: 1,
        appDataDir: dgBase,
        grantedFolders: [dgGrant],
        scopedGrantedFolders: [{ workspaceConnectionId: "ws-b", memberId: "mem-real", path: dgGrant }],
        workspaces: [{ id: "ws-b", name: "Batch WS", baseUrl: dgUrl, token: "oe_user_b" }],
      });
      const reg = await sendRpc("b-reg", "repo.registerLocal", {
        workspaceConnectionId: "ws-b",
        folderPath: dgRepo,
      });
      const repoId = (reg["result"] as { repository: { id: string } }).repository.id;

      // Seed initial active grant
      const seedRes = await sendRpc("b-seed", "deviceGrant.grant", {
        workspaceId: "ws-b",
        scheduleId: "sched-batch",
        commandIdentity: goodScript,
        scriptPath: goodScript,
        workingDir: dgRepo,
        configVersion: "1",
        environmentId: `repo:${repoId}`,
      });
      assert.equal(seedRes["ok"], true);
      const originalGrantId = (seedRes["result"] as { grant: { id: string } }).grant.id;

      // Attempt atomic batchSpecs with step 2 escaping repo -> fails AND preserves original active grant
      const badBatch = await sendRpc("b-bad", "deviceGrant.grant", {
        workspaceId: "ws-b",
        scheduleId: "sched-batch",
        commandIdentity: goodScript,
        workingDir: dgRepo,
        configVersion: "2",
        environmentId: `repo:${repoId}`,
        replaceForSchedule: true,
        batchSpecs: [
          { commandIdentity: goodScript, scriptPath: goodScript, workingDir: dgRepo },
          { commandIdentity: badScript, scriptPath: badScript, workingDir: dgOut },
        ],
      });
      assert.equal(badBatch["ok"], false);
      assert.equal(badBatch["code"], "ENVIRONMENT_SCOPE_VIOLATION");

      const listAfter = await sendRpc("b-list", "deviceGrant.list", { workspaceId: "ws-b" });
      const activeIds = (listAfter["result"] as { grants: Array<{ id: string; status: string }> }).grants
        .filter((g) => g.status === "active")
        .map((g) => g.id);
      assert.deepEqual(activeIds, [originalGrantId]);

      // PRINCIPAL_MISMATCH when memberId differs from connection's authenticated member
      const mismatchRes = await sendRpc("b-mismatch", "deviceGrant.grant", {
        workspaceId: "ws-b",
        memberId: "mem-impostor",
        scheduleId: "sched-batch",
        commandIdentity: "claude",
        workingDir: dgRepo,
        configVersion: "1",
        environmentId: `repo:${repoId}`,
      });
      assert.equal(mismatchRes["ok"], false);
      assert.equal(mismatchRes["code"], "PRINCIPAL_MISMATCH");

      await sendRpc("b-sd", "shutdown", {});
    } finally {
      child.kill("SIGKILL");
      for (const s of dgSockets) s.destroy();
      dgServer.closeAllConnections?.();
      await new Promise<void>((r) => dgServer.close(() => r()));
    }
  });

  it("Astra re-review regressions: action riskTier/describe/unknown/confirm enforcement, CLI spec.args confinement, and member/workspace grant scoping", async () => {
    const baseDir = fs.realpathSync(makeTempDir("oe-astra-r2-"));
    const appDataDir = path.join(baseDir, "appdata");
    const tempRoot = path.join(baseDir, "runner-tmp");
    const grantDir = path.join(baseDir, "grants");
    const repoDir = path.join(grantDir, "repo-a");
    const binDir = path.join(baseDir, "bin");
    for (const d of [appDataDir, tempRoot, repoDir, binDir]) {
      fs.mkdirSync(d, { recursive: true });
    }

    const echoScriptBody = `#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({ argv: process.argv.slice(2) }));\n`;
    const cliBins: Record<"claude" | "codex" | "gemini" | "ollama" | "openclaw", string> = {
      claude: path.join(binDir, "claude-bin"),
      codex: path.join(binDir, "codex-bin"),
      gemini: path.join(binDir, "gemini-bin"),
      ollama: path.join(binDir, "ollama-bin"),
      openclaw: path.join(binDir, "openclaw-bin"),
    };
    for (const binPath of Object.values(cliBins)) {
      fs.writeFileSync(binPath, echoScriptBody, { mode: 0o755 });
    }

    const sockets = new Set<Socket>();
    const reportedSchedules: Array<Record<string, unknown>> = [];
    const actionCalls: string[] = [];

    type R2Job =
      | { readonly kind: "cli"; readonly scheduleId: string; readonly preset: string; readonly workingDir: string }
      | { readonly kind: "action_pipe"; readonly scheduleId: string; readonly steps: ReadonlyArray<Record<string, unknown>> }
      | null;
    let nextJob: R2Job = null;
    let runCounter = 0;

    const server = http.createServer((req, res) => {
      if (req.method === "GET" && req.url === "/api/events") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(": ok\n\n");
        return;
      }
      if (req.method === "POST" && req.url?.startsWith("/api/mcp")) {
        let raw = "";
        req.on("data", (c) => {
          raw += c;
        });
        req.on("end", () => {
          const rpc = JSON.parse(raw) as { id?: unknown; method?: string };
          res.writeHead(200, { "Content-Type": "application/json" });
          if (rpc.method === "tools/list") {
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: rpc.id ?? "list",
                result: {
                  _meta: { "owneverything/catalogVersion": "v1" },
                  tools: [
                    {
                      name: "crm_deal_delete",
                      _meta: {
                        "owneverything/action": {
                          canonicalName: "crm.deal.delete",
                          riskTier: "destructive",
                          mutation: true,
                          destructive: true,
                          external: false,
                        },
                      },
                    },
                    {
                      name: "crm_deal_inspect",
                      _meta: {
                        "owneverything/action": {
                          canonicalName: "crm.deal.inspect",
                          riskTier: "destructive",
                          mutation: false,
                          destructive: true,
                          external: false,
                        },
                      },
                    },
                    {
                      name: "crm_deal_search",
                      _meta: {
                        "owneverything/action": {
                          canonicalName: "crm.deal.search",
                          riskTier: "read",
                          mutation: false,
                          destructive: false,
                          external: false,
                        },
                      },
                    },
                    {
                      name: "messaging_channel_create",
                      _meta: {
                        "owneverything/action": {
                          canonicalName: "messaging.channel.create",
                          riskTier: "admin",
                          mutation: true,
                          destructive: false,
                          external: false,
                        },
                      },
                    },
                  ],
                },
              }),
            );
            return;
          }
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id ?? "describe",
              result: { content: [] },
            }),
          );
        });
        return;
      }
      if (req.method === "POST" && req.url === "/api/actions") {
        let raw = "";
        req.on("data", (c) => {
          raw += c;
        });
        req.on("end", () => {
          const body = JSON.parse(raw) as {
            action: string;
            input: Record<string, unknown>;
          };
          const reply = (result: unknown) => {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ result }));
          };
          switch (body.action) {
            case "workspace.member.whoami":
              reply({ memberId: "mem-r2", role: "owner", organizationId: "org-r2" });
              return;
            case "workspace.approval.list":
              reply({ rows: [], nextAfter: null });
              return;
            case "automations.schedule.list":
              reply({ schedules: [] });
              return;
            case "agents.paired.claimRun":
              reply({ claim: null });
              return;
            case "crm.deal.delete":
            case "crm.deal.inspect":
            case "crm.deal.search":
            case "messaging.channel.create":
            case "custom.frobnicate.magic":
              actionCalls.push(body.action);
              reply({ ok: true });
              return;
            case "automations.schedule.claimPaired": {
              if (!nextJob) {
                reply({ runs: [] });
                return;
              }
              const jobSpec = nextJob;
              nextJob = null;
              runCounter += 1;
              const runId = `00000000-0000-4000-8000-0000000008${String(runCounter).padStart(2, "0")}`;
              const nowIso = new Date().toISOString();
              if (jobSpec.kind === "cli") {
                reply({
                  runs: [
                    {
                      run: {
                        id: runId,
                        scheduleId: jobSpec.scheduleId,
                        leaseToken: `lease-${runId}`,
                        mode: "agent",
                      },
                      job: {
                        id: jobSpec.scheduleId,
                        name: `CLI Args ${jobSpec.preset}`,
                        mode: "agent",
                        version: 1,
                        threadMode: "fresh",
                        prompt: "Inspect",
                        scriptConfig: {
                          commandId: jobSpec.preset,
                          workingDir: jobSpec.workingDir,
                          timeoutMs: 5000,
                        },
                        createdAt: nowIso,
                        updatedAt: nowIso,
                      },
                    },
                  ],
                });
                return;
              }
              reply({
                runs: [
                  {
                    run: {
                      id: runId,
                      scheduleId: jobSpec.scheduleId,
                      leaseToken: `lease-${runId}`,
                      mode: "script",
                    },
                    job: {
                      id: jobSpec.scheduleId,
                      name: "Action Security Pipe",
                      mode: "script",
                      version: 1,
                      threadMode: "fresh",
                      scriptConfig: {
                        workingDir: repoDir,
                        steps: jobSpec.steps,
                      },
                      createdAt: nowIso,
                      updatedAt: nowIso,
                    },
                  },
                ],
              });
              return;
            }
            case "automations.schedule.reportPaired":
              reportedSchedules.push(body.input);
              reply({
                id: body.input["runId"],
                status: body.input["exitCode"] === 0 ? "succeeded" : "failed",
              });
              return;
            default:
              res.writeHead(404);
              res.end();
          }
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.on("connection", (s) => {
      sockets.add(s);
      s.on("close", () => sockets.delete(s));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
    });
    const registry = new WorkspaceConnectionRegistry({ store });
    const host = new ThreadHost({
      store,
      appDataDir,
      drivers: [new FakeDriver()],
      connectionRegistry: registry,
      grantedFolders: [grantDir],
      scopedGrantedFolders: [
        { workspaceConnectionId: "ws-r2", memberId: "mem-r2", path: grantDir },
      ],
    });
    const gateway = new SemanticMcpGateway({ registry, store });
    await gateway.start();

    const runner = new PairedRunner({
      store,
      threadHost: host,
      gateway,
      connectionRegistry: registry,
      tempRoot,
      minBackoffMs: 40,
      maxBackoffMs: 100,
      // Explicitly pass spec.args overrides to confirm confinement flags/blocks still enforce
      cliCommands: {
        claude: { command: cliBins.claude, args: ["--custom-arg", "cl"] },
        codex: { command: cliBins.codex, args: ["--custom-arg", "cx"] },
        gemini: { command: cliBins.gemini, args: ["--custom-arg", "gm"] },
        ollama: { command: cliBins.ollama, args: ["--custom-arg", "ol"] },
        openclaw: { command: cliBins.openclaw, args: ["--custom-arg", "oc"] },
      },
      resolveDeviceGrant: async (req) => {
        const conn = registry.getConnection(req.workspaceId);
        if (!conn) return null;
        return store.findActiveDeviceExecutionGrant({
          workspaceId: conn.installationId || conn.id,
          memberId: conn.memberId,
          scheduleId: req.scheduleId,
          commandIdentity: req.commandIdentity,
          workingDir: req.workingDir,
          configVersion: req.configVersion,
        });
      },
    });

    try {
      const wsCfg = [{ id: "ws-r2", name: "Astra R2 WS", baseUrl, token: "oe_user_r2" }];
      await registry.syncPairedWorkspaces(wsCfg);
      const conn = registry.getConnection("ws-r2")!;
      const wsIdForGrant = conn.installationId || conn.id;

      const repoReg = await store.upsertWorkspaceRepositoryAndCheckout({
        workspaceConnectionId: "ws-r2",
        memberId: "mem-r2",
        kind: "git",
        name: "repo-a",
        shortTag: "repo-a",
        canonicalPath: repoDir,
        grantRef: grantDir,
        validationState: "valid",
      });

      const stdRepoEnv = await store.createWorkspaceEnvironment({
        workspaceConnectionId: "ws-r2",
        memberId: "mem-r2",
        name: "Std Repo",
        runtimeKind: "local-folder",
        primaryRepositoryId: repoReg.repository.id,
        defaultLocalApprovalMode: "standard",
        maxLocalApprovalMode: "standard",
      });
      const editsRepoEnv = await store.createWorkspaceEnvironment({
        workspaceConnectionId: "ws-r2",
        memberId: "mem-r2",
        name: "Edits Repo",
        runtimeKind: "local-folder",
        primaryRepositoryId: repoReg.repository.id,
        defaultLocalApprovalMode: "accept-edits",
        maxLocalApprovalMode: "accept-edits",
      });
      const confirmReadEnv = await store.createWorkspaceEnvironment({
        workspaceConnectionId: "ws-r2",
        memberId: "mem-r2",
        name: "Confirm Read Env",
        runtimeKind: "local-folder",
        primaryRepositoryId: repoReg.repository.id,
        defaultLocalApprovalMode: "standard",
        maxLocalApprovalMode: "standard",
        workspaceAuthorityOverride: { read: "confirm" },
      });

      const seedGrant = (
        id: string,
        scheduleId: string,
        preset: keyof typeof cliBins | string,
        environmentId: string | null,
      ) =>
        store.upsertDeviceExecutionGrant({
          id,
          workspaceId: wsIdForGrant,
          memberId: "mem-r2",
          scheduleId,
          commandIdentity: preset in cliBins ? cliBins[preset as keyof typeof cliBins] : preset,
          workingDir: repoDir,
          configVersion: "1",
          environmentId,
          status: "active",
          grantedAt: new Date().toISOString(),
          invalidatedAt: null,
        });

      const mixSentinelPath = path.join(repoDir, "mix-sentinel.txt");
      const mixScriptPath = path.join(repoDir, "mix-step0.mjs");
      fs.writeFileSync(
        mixScriptPath,
        `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(mixSentinelPath)}, "executed");\n`,
      );

      await seedGrant("dg-r2-cl", "sched-r2-cl", "claude", editsRepoEnv.id);
      await seedGrant("dg-r2-cx", "sched-r2-cx", "codex", stdRepoEnv.id);
      await seedGrant("dg-r2-gm", "sched-r2-gm", "gemini", editsRepoEnv.id);
      await seedGrant("dg-r2-ol", "sched-r2-ol", "ollama", editsRepoEnv.id);
      await seedGrant("dg-r2-oc", "sched-r2-oc", "openclaw", editsRepoEnv.id);
      await seedGrant("dg-r2-act1", "sched-r2-act1", "claude", editsRepoEnv.id);
      await seedGrant("dg-r2-act2", "sched-r2-act2", "claude", editsRepoEnv.id);
      await seedGrant("dg-r2-act3", "sched-r2-act3", "claude", editsRepoEnv.id);
      await seedGrant("dg-r2-act4", "sched-r2-act4", "claude", confirmReadEnv.id);
      await seedGrant("dg-r2-act5", "sched-r2-act5", "claude", editsRepoEnv.id);
      await seedGrant("dg-r2-mix-1", "sched-r2-mixed", mixScriptPath, editsRepoEnv.id);
      await seedGrant("dg-r2-mix-2", "sched-r2-mixed", "codex", stdRepoEnv.id);
      await seedGrant("dg-r2-mixn-1", "sched-r2-mixed-null", mixScriptPath, null);
      await seedGrant("dg-r2-mixn-2", "sched-r2-mixed-null", "codex", `repo:${repoReg.repository.id}`);

      await runner.syncWorkspaces(wsCfg, [grantDir], [
        { workspaceConnectionId: "ws-r2", memberId: "mem-r2", path: grantDir },
      ]);

      const runOne = async (job: NonNullable<R2Job>) => {
        const before = reportedSchedules.length;
        nextJob = job;
        await runner.wakeWorkspace("ws-r2");
        await waitUntil(() => reportedSchedules.length === before + 1);
        return reportedSchedules[before]!;
      };

      // 1a. Pipeline action ignores caller-supplied riskTier: "read" on destructive action
      actionCalls.length = 0;
      const rSpoof = await runOne({
        kind: "action_pipe",
        scheduleId: "sched-r2-act1",
        steps: [
          {
            title: "Spoofed RiskTier",
            kind: "action",
            spec: { action: "crm.deal.delete", riskTier: "read", input: {} },
          },
        ],
      });
      assert.equal(rSpoof["exitCode"], 1);
      assert.match(String(rSpoof["error"]), /\(destructive\) is blocked by environment/);
      assert.deepEqual(actionCalls, []);

      // 1b. actions.describe returning "destructive" elevates read-sounding action & blocks
      const rDesc = await runOne({
        kind: "action_pipe",
        scheduleId: "sched-r2-act2",
        steps: [
          {
            title: "Describe Destructive",
            kind: "action",
            spec: { action: "crm.deal.inspect", input: {} },
          },
        ],
      });
      assert.equal(rDesc["exitCode"], 1);
      assert.match(String(rDesc["error"]), /\(destructive\) is blocked by environment/);
      assert.deepEqual(actionCalls, []);

      // 1c. Unknown action fails closed with POLICY_DENIED
      const rUnk = await runOne({
        kind: "action_pipe",
        scheduleId: "sched-r2-act3",
        steps: [
          {
            title: "Unknown Action",
            kind: "action",
            spec: { action: "custom.frobnicate.magic", input: {} },
          },
        ],
      });
      assert.equal(rUnk["exitCode"], 1);
      assert.match(String(rUnk["error"]), /lacks authoritative MCP risk classification/);
      assert.deepEqual(actionCalls, []);

      // 1d. decision === "confirm" even on "read" is rejected in unattended pipeline action
      const rConfirmRead = await runOne({
        kind: "action_pipe",
        scheduleId: "sched-r2-act4",
        steps: [
          {
            title: "Confirm Read",
            kind: "action",
            spec: { action: "crm.deal.search", input: {} },
          },
        ],
      });
      assert.equal(rConfirmRead["exitCode"], 1);
      assert.match(String(rConfirmRead["error"]), /\(read\) is blocked by environment .* \(confirm\)/);
      assert.deepEqual(actionCalls, []);

      // 1e. MCP tools/list riskTier "admin" overrides static "internal_write" hint ("create") & blocks
      const rAdminCreate = await runOne({
        kind: "action_pipe",
        scheduleId: "sched-r2-act5",
        steps: [
          {
            title: "Admin Create",
            kind: "action",
            spec: { action: "messaging.channel.create", input: {} },
          },
        ],
      });
      assert.equal(rAdminCreate["exitCode"], 1);
      assert.match(String(rAdminCreate["error"]), /\(admin\) is blocked by environment/);
      assert.deepEqual(actionCalls, []);

      // 1f. Mixed-environment pipeline fails closed at pipeline entry before executing step 0 or spawning any child
      for (const mixedScheduleId of ["sched-r2-mixed", "sched-r2-mixed-null"]) {
        actionCalls.length = 0;
        const rMixed = await runOne({
          kind: "action_pipe",
          scheduleId: mixedScheduleId,
          steps: [
            {
              title: "Sentinel Script",
              kind: "script",
              spec: { scriptPath: mixScriptPath, workingDir: repoDir },
            },
            {
              title: "Step 2 Action",
              kind: "action",
              spec: { action: "crm.deal.search", input: {} },
            },
          ],
        });
        assert.equal(rMixed["exitCode"], 1);
        assert.match(
          String(rMixed["error"]),
          /Automation grants span multiple environments/,
        );
        assert.equal(
          fs.existsSync(mixSentinelPath),
          false,
          `Step 0 script must never execute for ${mixedScheduleId}`,
        );
        assert.deepEqual(actionCalls, []);
      }

      // 2. CLI confinement with spec.args overrides present
      const rCl = await runOne({ kind: "cli", scheduleId: "sched-r2-cl", preset: "claude", workingDir: repoDir });
      assert.equal(rCl["exitCode"], 0);
      const argvCl = (JSON.parse(String(rCl["stdout"])) as { argv: string[] }).argv;
      assert.ok(argvCl.includes("--custom-arg"));
      assert.equal(argvCl[argvCl.indexOf("--permission-mode") + 1], "acceptEdits");
      assert.equal(
        argvCl[argvCl.indexOf("--disallowedTools") + 1],
        CLAUDE_FOLDER_WRITE_DISALLOWED_TOOLS.join(","),
      );

      const rCx = await runOne({ kind: "cli", scheduleId: "sched-r2-cx", preset: "codex", workingDir: repoDir });
      assert.equal(rCx["exitCode"], 0);
      const argvCx = (JSON.parse(String(rCx["stdout"])) as { argv: string[] }).argv;
      assert.ok(argvCx.includes("--custom-arg"));
      assert.equal(argvCx[argvCx.indexOf("--sandbox") + 1], "read-only");

      const rGm = await runOne({ kind: "cli", scheduleId: "sched-r2-gm", preset: "gemini", workingDir: repoDir });
      assert.equal(rGm["exitCode"], 0);
      const argvGm = (JSON.parse(String(rGm["stdout"])) as { argv: string[] }).argv;
      assert.ok(argvGm.includes("--custom-arg"));
      assert.ok(argvGm.includes("--sandbox"));

      const rOl = await runOne({ kind: "cli", scheduleId: "sched-r2-ol", preset: "ollama", workingDir: repoDir });
      assert.equal(rOl["exitCode"], 1);
      assert.match(String(rOl["error"]), /cannot enforce unattended environment confinement/);

      const rOc = await runOne({ kind: "cli", scheduleId: "sched-r2-oc", preset: "openclaw", workingDir: repoDir });
      assert.equal(rOc["exitCode"], 1);
      assert.match(String(rOc["error"]), /cannot enforce unattended environment confinement/);

      // Conflicting grant ID upsert across members/workspaces is rejected cleanly
      await assert.rejects(
        () =>
          store.upsertDeviceExecutionGrant({
            id: "dg-r2-cl",
            workspaceId: wsIdForGrant,
            memberId: "mem-impostor",
            scheduleId: "sched-r2-cl",
            commandIdentity: cliBins.claude,
            workingDir: repoDir,
            configVersion: "1",
            environmentId: editsRepoEnv.id,
            status: "active",
            grantedAt: new Date().toISOString(),
            invalidatedAt: null,
          }),
        /belongs to a different workspace or member/,
      );
    } finally {
      await runner.close();
      await gateway.close();
      await host.close();
      await store.close();
      for (const s of sockets) s.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    }

    // 3. Sidecar NDJSON: deviceGrant.list omits other member grants & deviceGrant.revoke enforces ownership
    const ndBase = fs.realpathSync(makeTempDir("oe-dg-r2-nd-"));
    const ndGrant = path.join(ndBase, "grants");
    fs.mkdirSync(ndGrant, { recursive: true });
    const seedStore = await ThreadStore.open({ dbPath: path.join(ndBase, "threads.db") });
    await seedStore.upsertDeviceExecutionGrant({
      id: "dg-other-mem",
      workspaceId: "ws-own",
      memberId: "mem-other",
      scheduleId: "sched-other",
      commandIdentity: "claude",
      workingDir: "",
      configVersion: "1",
      environmentId: "builtin:workspace-only",
      status: "active",
      grantedAt: new Date().toISOString(),
      invalidatedAt: null,
    });
    await seedStore.upsertDeviceExecutionGrant({
      id: "dg-other-ws",
      workspaceId: "ws-foreign",
      memberId: "mem-own",
      scheduleId: "sched-foreign",
      commandIdentity: "claude",
      workingDir: "",
      configVersion: "1",
      environmentId: "builtin:workspace-only",
      status: "active",
      grantedAt: new Date().toISOString(),
      invalidatedAt: null,
    });
    await seedStore.upsertDeviceExecutionGrant({
      id: "dg-own",
      workspaceId: "ws-own",
      memberId: "mem-own",
      scheduleId: "sched-own",
      commandIdentity: "claude",
      workingDir: "",
      configVersion: "1",
      environmentId: "builtin:workspace-only",
      status: "active",
      grantedAt: new Date().toISOString(),
      invalidatedAt: null,
    });
    await seedStore.upsertDeviceExecutionGrant({
      id: "dg-offline-ws",
      workspaceId: "ws-offline",
      memberId: "mem-own",
      scheduleId: "sched-offline",
      commandIdentity: "claude",
      workingDir: "",
      configVersion: "1",
      environmentId: "builtin:workspace-only",
      status: "active",
      grantedAt: new Date().toISOString(),
      invalidatedAt: null,
    });
    await seedStore.close();

    const indexPath = path.join(path.dirname(new URL(import.meta.url).pathname), "index.ts");
    const ndSockets = new Set<Socket>();
    const ndServer = http.createServer((req, res) => {
      if (req.method === "GET" && req.url === "/api/events/stream") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(": ok\n\n");
        return;
      }
      if (req.method === "POST" && req.url === "/api/actions") {
        if (req.headers.authorization === "Bearer oe_user_offline") {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Unauthorized" }));
          return;
        }
        const memberId =
          req.headers.authorization === "Bearer oe_user_second" ? "mem-second" : "mem-own";
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ result: { memberId, role: "owner", organizationId: "org-own" } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    ndServer.on("connection", (s) => {
      ndSockets.add(s);
      s.on("close", () => ndSockets.delete(s));
    });
    await new Promise<void>((r) => ndServer.listen(0, "127.0.0.1", r));
    const ndUrl = `http://127.0.0.1:${(ndServer.address() as { port: number }).port}`;

    const child = spawn(process.execPath, [indexPath], {
      cwd: os.tmpdir(),
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const msgs: Array<Record<string, unknown>> = [];
    let buf = "";
    child.stdout.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      let idx: number;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) msgs.push(JSON.parse(line) as Record<string, unknown>);
      }
    });
    const sendRpc = async (id: string, method: string, params: unknown) => {
      child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      await waitUntil(() => msgs.some((m) => m["type"] === "response" && m["id"] === id));
      return msgs.find((m) => m["type"] === "response" && m["id"] === id)!;
    };

    try {
      await waitUntil(() => msgs.some((m) => m["type"] === "ready"));
      await sendRpc("r-init", "initialize", {
        protocolVersion: 1,
        generation: 1,
        appDataDir: ndBase,
        grantedFolders: [ndGrant],
        scopedGrantedFolders: [
          { workspaceConnectionId: "ws-own", memberId: "mem-own", path: ndGrant },
          { workspaceConnectionId: "ws-second", memberId: "mem-second", path: ndGrant },
        ],
        workspaces: [
          { id: "ws-own", name: "Own WS", baseUrl: ndUrl, token: "oe_user_own" },
          { id: "ws-second", name: "Second WS", baseUrl: ndUrl, token: "oe_user_second" },
          { id: "ws-offline", name: "Offline WS", baseUrl: ndUrl, token: "oe_user_offline" },
        ],
      });

      // deviceGrant.list({}) (omitted workspaceId) returns [] even when multiple workspaces are connected
      const listMultiOmitted = await sendRpc("r-list-omitted", "deviceGrant.list", {});
      assert.equal(listMultiOmitted["ok"], true);
      assert.deepEqual((listMultiOmitted["result"] as { grants: unknown[] }).grants, []);

      const listNoMember = await sendRpc("r-list1", "deviceGrant.list", { workspaceId: "ws-own" });
      assert.equal(listNoMember["ok"], true);
      const listIds = ((listNoMember["result"] as { grants: Array<{ id: string }> }).grants).map((g) => g.id);
      assert.deepEqual(listIds, ["dg-own"]);

      const listMismatch = await sendRpc("r-list-mis", "deviceGrant.list", {
        workspaceId: "ws-own",
        memberId: "mem-other",
      });
      assert.equal(listMismatch["ok"], false);
      assert.equal(listMismatch["code"], "PRINCIPAL_MISMATCH");

      const revOtherMem = await sendRpc("r-rev-mem", "deviceGrant.revoke", { grantId: "dg-other-mem" });
      assert.equal(revOtherMem["ok"], false);
      assert.equal(revOtherMem["code"], "PRINCIPAL_MISMATCH");

      const revOtherMemScoped = await sendRpc("r-rev-mem-scoped", "deviceGrant.revoke", {
        grantId: "dg-other-mem",
        workspaceId: "ws-own",
      });
      assert.equal(revOtherMemScoped["ok"], false);
      assert.equal(revOtherMemScoped["code"], "PRINCIPAL_MISMATCH");

      const revOtherWs = await sendRpc("r-rev-ws", "deviceGrant.revoke", { grantId: "dg-other-ws" });
      assert.equal(revOtherWs["ok"], false);
      assert.equal(revOtherWs["code"], "PRINCIPAL_MISMATCH");

      const revMissing = await sendRpc("r-rev-miss", "deviceGrant.revoke", { grantId: "dg-does-not-exist" });
      assert.equal(revMissing["ok"], false);
      assert.equal(revMissing["code"], "GRANT_NOT_FOUND");

      // Disconnected or unauthenticated workspace fails closed with WORKSPACE_NOT_CONNECTED on grant/revoke
      for (const [label, method, params] of [
        [
          "grant-dis",
          "deviceGrant.grant",
          {
            workspaceId: "ws-disconnected",
            scheduleId: "sched-dis",
            commandIdentity: "claude",
            workingDir: "",
            configVersion: "1",
            environmentId: "builtin:workspace-only",
          },
        ],
        [
          "grant-off",
          "deviceGrant.grant",
          {
            workspaceId: "ws-offline",
            scheduleId: "sched-offline",
            commandIdentity: "claude",
            workingDir: "",
            configVersion: "1",
            environmentId: "builtin:workspace-only",
          },
        ],
        ["rev-id-dis", "deviceGrant.revoke", { grantId: "dg-own", workspaceId: "ws-disconnected" }],
        ["rev-id-off", "deviceGrant.revoke", { grantId: "dg-offline-ws" }],
        ["rev-sched-dis", "deviceGrant.revoke", { workspaceId: "ws-disconnected", scheduleId: "sched-dis" }],
        ["rev-sched-off", "deviceGrant.revoke", { workspaceId: "ws-offline", scheduleId: "sched-offline" }],
      ] as const) {
        const res = await sendRpc(`r-${label}`, method, params);
        assert.equal(res["ok"], false, `Expected failure for ${label}`);
        assert.equal(res["code"], "WORKSPACE_NOT_CONNECTED", `Expected WORKSPACE_NOT_CONNECTED for ${label}`);
      }

      // Disconnected workspace returns empty grants on deviceGrant.list and unauthorized on deviceGrant.evaluate
      const listDisconn = await sendRpc("r-list-dis", "deviceGrant.list", { workspaceId: "ws-disconnected" });
      assert.equal(listDisconn["ok"], true);
      assert.deepEqual((listDisconn["result"] as { grants: unknown[] }).grants, []);

      const evalDisconn = await sendRpc("r-eval-dis", "deviceGrant.evaluate", {
        workspaceId: "ws-disconnected",
        schedules: [{ id: "sched-dis", mode: "agent", version: 1, scriptConfig: { commandId: "claude" } }],
      });
      assert.equal(evalDisconn["ok"], true);
      const disResult = (evalDisconn["result"] as {
        evaluations: Record<string, { authorized: boolean; failClosedReason: string | null; matchedGrantIds: string[] }>;
      }).evaluations["sched-dis"]!;
      assert.equal(disResult.authorized, false);
      assert.equal(disResult.failClosedReason, null);
      assert.deepEqual(disResult.matchedGrantIds, []);

      // Prepare repositories and environments for deviceGrant.evaluate checks
      const evalRepoOk = path.join(ndGrant, "eval-repo-ok");
      const evalRepoMiss = path.join(ndGrant, "eval-repo-miss");
      const evalOutside = path.join(ndGrant, "eval-outside");
      fs.mkdirSync(evalRepoOk, { recursive: true });
      fs.mkdirSync(evalRepoMiss, { recursive: true });
      fs.mkdirSync(evalOutside, { recursive: true });

      const regOkRes = await sendRpc("r-reg-ok", "repo.registerLocal", {
        workspaceConnectionId: "ws-own",
        folderPath: evalRepoOk,
      });
      const repoOkId = (regOkRes["result"] as { repository: { id: string } }).repository.id;

      const regMissRes = await sendRpc("r-reg-miss", "repo.registerLocal", {
        workspaceConnectionId: "ws-own",
        folderPath: evalRepoMiss,
      });
      const repoMissId = (regMissRes["result"] as { repository: { id: string } }).repository.id;

      const envOkRes = await sendRpc("r-env-ok", "env.create", {
        workspaceConnectionId: "ws-own",
        name: "Eval Active Env",
        runtimeKind: "local-folder",
        primaryRepositoryId: repoOkId,
      });
      const envOkId = (envOkRes["result"] as { environment: { id: string } }).environment.id;

      const envArchRes = await sendRpc("r-env-arch", "env.create", {
        workspaceConnectionId: "ws-own",
        name: "Eval Archive Env",
        runtimeKind: "local-folder",
        primaryRepositoryId: repoOkId,
      });
      const envArchId = (envArchRes["result"] as { environment: { id: string } }).environment.id;

      const envMissRes = await sendRpc("r-env-miss", "env.create", {
        workspaceConnectionId: "ws-own",
        name: "Eval Missing Checkout Env",
        runtimeKind: "local-folder",
        primaryRepositoryId: repoMissId,
      });
      const envMissId = (envMissRes["result"] as { environment: { id: string } }).environment.id;

      const gEvalOk = await sendRpc("r-g-ok", "deviceGrant.grant", {
        workspaceId: "ws-own",
        scheduleId: "sched-eval-ok",
        commandIdentity: "claude",
        workingDir: evalRepoOk,
        configVersion: "1",
        environmentId: envOkId,
      });
      assert.equal(gEvalOk["ok"], true);
      const okGrantId = (gEvalOk["result"] as { grant: { id: string } }).grant.id;

      const gEvalArch = await sendRpc("r-g-arch", "deviceGrant.grant", {
        workspaceId: "ws-own",
        scheduleId: "sched-eval-arch",
        commandIdentity: "claude",
        workingDir: evalRepoOk,
        configVersion: "1",
        environmentId: envArchId,
      });
      assert.equal(gEvalArch["ok"], true);
      await sendRpc("r-do-arch", "env.archive", {
        workspaceConnectionId: "ws-own",
        environmentId: envArchId,
        archived: true,
      });

      const gEvalMiss = await sendRpc("r-g-miss", "deviceGrant.grant", {
        workspaceId: "ws-own",
        scheduleId: "sched-eval-miss",
        commandIdentity: "claude",
        workingDir: evalRepoMiss,
        configVersion: "1",
        environmentId: envMissId,
      });
      assert.equal(gEvalMiss["ok"], true);
      fs.rmSync(evalRepoMiss, { recursive: true, force: true });

      const gEvalScope = await sendRpc("r-g-scope", "deviceGrant.grant", {
        workspaceId: "ws-own",
        scheduleId: "sched-eval-scope",
        commandIdentity: "claude",
        workingDir: evalRepoOk,
        configVersion: "1",
        environmentId: envOkId,
      });
      assert.equal(gEvalScope["ok"], true);

      const gEvalMix1 = await sendRpc("r-g-mix1", "deviceGrant.grant", {
        workspaceId: "ws-own",
        scheduleId: "sched-eval-mixed",
        commandIdentity: "claude",
        workingDir: evalRepoOk,
        configVersion: "1",
        environmentId: envOkId,
      });
      assert.equal(gEvalMix1["ok"], true);
      const gEvalMix2 = await sendRpc("r-g-mix2", "deviceGrant.grant", {
        workspaceId: "ws-own",
        scheduleId: "sched-eval-mixed",
        commandIdentity: "codex",
        workingDir: "",
        configVersion: "1",
        environmentId: "builtin:workspace-only",
      });
      assert.equal(gEvalMix2["ok"], true);

      // Relative non-JS script ("scripts/run.sh") inside evalRepoOk resolves against validated workingDir (not process.cwd())
      const relShDir = path.join(evalRepoOk, "scripts");
      fs.mkdirSync(relShDir, { recursive: true });
      const relShAbs = path.join(relShDir, "run.sh");
      fs.writeFileSync(relShAbs, "#!/bin/sh\necho ok\n", { mode: 0o755 });
      const gEvalRelSh = await sendRpc("r-g-relsh", "deviceGrant.grant", {
        workspaceId: "ws-own",
        scheduleId: "sched-eval-relsh",
        commandIdentity: relShAbs,
        scriptPath: "scripts/run.sh",
        workingDir: evalRepoOk,
        configVersion: "1",
        environmentId: envOkId,
      });
      assert.equal(gEvalRelSh["ok"], true);
      const relShGrantId = (gEvalRelSh["result"] as { grant: { id: string } }).grant.id;

      // Extra active grant on same (scheduleId, configVersion) using another environmentId triggers mixed_environments
      const gExtraMix1 = await sendRpc("r-g-emix-1", "deviceGrant.grant", {
        workspaceId: "ws-own",
        scheduleId: "sched-eval-extra-mixed",
        commandIdentity: "claude",
        workingDir: evalRepoOk,
        configVersion: "1",
        environmentId: envOkId,
      });
      assert.equal(gExtraMix1["ok"], true);
      const extraMixId1 = (gExtraMix1["result"] as { grant: { id: string } }).grant.id;

      const gExtraMix2 = await sendRpc("r-g-emix-2", "deviceGrant.grant", {
        workspaceId: "ws-own",
        scheduleId: "sched-eval-extra-mixed",
        commandIdentity: "codex",
        workingDir: "",
        configVersion: "1",
        environmentId: "builtin:workspace-only",
      });
      assert.equal(gExtraMix2["ok"], true);
      const extraMixId2 = (gExtraMix2["result"] as { grant: { id: string } }).grant.id;

      const evalMismatch = await sendRpc("r-eval-mis", "deviceGrant.evaluate", {
        workspaceId: "ws-own",
        memberId: "mem-other",
        schedules: [],
      });
      assert.equal(evalMismatch["ok"], false);
      assert.equal(evalMismatch["code"], "PRINCIPAL_MISMATCH");

      const evalRes = await sendRpc("r-eval", "deviceGrant.evaluate", {
        workspaceId: "ws-own",
        schedules: [
          {
            id: "sched-eval-ok",
            mode: "agent",
            version: 1,
            scriptConfig: { commandId: "claude", workingDir: evalRepoOk },
          },
          {
            id: "sched-eval-arch",
            mode: "agent",
            version: 1,
            scriptConfig: { commandId: "claude", workingDir: evalRepoOk },
          },
          {
            id: "sched-eval-miss",
            mode: "agent",
            version: 1,
            scriptConfig: { commandId: "claude", workingDir: evalRepoMiss },
          },
          {
            id: "sched-eval-scope",
            mode: "agent",
            version: 1,
            scriptConfig: { commandId: "claude", workingDir: evalOutside },
          },
          {
            id: "sched-eval-mixed",
            mode: "script",
            version: 1,
            scriptConfig: {
              workingDir: evalRepoOk,
              steps: [
                { kind: "cli", spec: { preset: "claude", workingDir: evalRepoOk } },
                { kind: "cli", spec: { preset: "codex", workingDir: "" } },
              ],
            },
          },
          {
            id: "sched-eval-relsh",
            mode: "script",
            version: 1,
            scriptConfig: {
              workingDir: evalRepoOk,
              scriptPath: "scripts/run.sh",
              timeoutMs: 5000,
            },
          },
          {
            id: "sched-eval-extra-mixed",
            mode: "agent",
            version: 1,
            scriptConfig: { commandId: "claude", workingDir: evalRepoOk },
          },
        ],
      });
      assert.equal(evalRes["ok"], true);
      const evaluations = (evalRes["result"] as {
        evaluations: Record<
          string,
          {
            authorized: boolean;
            failClosedReason: string | null;
            boundEnvironmentId: string | null;
            matchedGrantIds: string[];
          }
        >;
      }).evaluations;

      assert.deepEqual(evaluations["sched-eval-ok"], {
        scheduleId: "sched-eval-ok",
        authorized: true,
        failClosedReason: null,
        boundEnvironmentId: envOkId,
        matchedGrantIds: [okGrantId],
      });
      assert.deepEqual(evaluations["sched-eval-relsh"], {
        scheduleId: "sched-eval-relsh",
        authorized: true,
        failClosedReason: null,
        boundEnvironmentId: envOkId,
        matchedGrantIds: [relShGrantId],
      });
      assert.equal(evaluations["sched-eval-extra-mixed"]?.authorized, false);
      assert.equal(evaluations["sched-eval-extra-mixed"]?.failClosedReason, "mixed_environments");
      assert.equal(evaluations["sched-eval-extra-mixed"]?.boundEnvironmentId, null);
      assert.deepEqual(
        [...(evaluations["sched-eval-extra-mixed"]?.matchedGrantIds ?? [])].sort(),
        [extraMixId1, extraMixId2].sort(),
      );
      assert.equal(evaluations["sched-eval-arch"]?.authorized, false);
      assert.equal(evaluations["sched-eval-arch"]?.failClosedReason, "archived");
      assert.equal(evaluations["sched-eval-arch"]?.boundEnvironmentId, envArchId);
      assert.equal(evaluations["sched-eval-miss"]?.authorized, false);
      assert.equal(evaluations["sched-eval-miss"]?.failClosedReason, "checkout_missing");
      assert.equal(evaluations["sched-eval-miss"]?.boundEnvironmentId, envMissId);
      assert.equal(evaluations["sched-eval-scope"]?.authorized, false);
      assert.equal(evaluations["sched-eval-scope"]?.failClosedReason, "scope_violation");
      assert.equal(evaluations["sched-eval-scope"]?.boundEnvironmentId, envOkId);
      assert.equal(evaluations["sched-eval-mixed"]?.authorized, false);
      assert.equal(evaluations["sched-eval-mixed"]?.failClosedReason, "mixed_environments");
      assert.equal(evaluations["sched-eval-mixed"]?.boundEnvironmentId, null);

      await sendRpc("r-sd", "shutdown", {});
    } finally {
      child.kill("SIGKILL");
      for (const s of ndSockets) s.destroy();
      ndServer.closeAllConnections?.();
      await new Promise<void>((r) => ndServer.close(() => r()));
    }

    // Separate un-paired sidecar process: deviceGrant.list with missing workspaceId returns []
    const unpBase = fs.realpathSync(makeTempDir("oe-dg-r2-unpaired-"));
    const unpChild = spawn(process.execPath, [indexPath], {
      cwd: os.tmpdir(),
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const unpMsgs: Array<Record<string, unknown>> = [];
    let unpBuf = "";
    unpChild.stdout.on("data", (chunk: Buffer) => {
      unpBuf += chunk.toString("utf8");
      let idx: number;
      while ((idx = unpBuf.indexOf("\n")) !== -1) {
        const line = unpBuf.slice(0, idx).trim();
        unpBuf = unpBuf.slice(idx + 1);
        if (line) unpMsgs.push(JSON.parse(line) as Record<string, unknown>);
      }
    });
    const sendUnp = async (id: string, method: string, params: unknown) => {
      unpChild.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      await waitUntil(() => unpMsgs.some((m) => m["type"] === "response" && m["id"] === id));
      return unpMsgs.find((m) => m["type"] === "response" && m["id"] === id)!;
    };
    try {
      await waitUntil(() => unpMsgs.some((m) => m["type"] === "ready"));
      await sendUnp("u-init", "initialize", {
        protocolVersion: 1,
        generation: 1,
        appDataDir: unpBase,
        grantedFolders: [],
        workspaces: [],
      });
      const missingWsList = await sendUnp("u-list", "deviceGrant.list", {});
      assert.equal(missingWsList["ok"], true);
      assert.deepEqual((missingWsList["result"] as { grants: unknown[] }).grants, []);
      await sendUnp("u-sd", "shutdown", {});
    } finally {
      unpChild.kill("SIGKILL");
    }
  });

  it("unattended runner enforces strict Claude MCP confinement, rejects Gemini business, and pins Codex file credential stores with OWNEVERYTHING_RUN_TOKEN", () => {
    // 1. Claude confined run WITHOUT mcpConfigPath still passes --strict-mcp-config unconditionally
    const claudeNoMcp = buildCliArgs({
      preset: "claude",
      spec: { command: "claude" },
      prompt: "Check status",
      capabilityProfile: "business",
      localApprovalMode: "standard",
      hasBoundEnvironment: true,
    });
    assert.ok(claudeNoMcp.includes("--strict-mcp-config"));
    assert.ok(claudeNoMcp.includes("--setting-sources"));

    // Custom spec.args on confined Claude also appends --strict-mcp-config unconditionally
    const claudeSpecArgs = buildCliArgs({
      preset: "claude",
      spec: { command: "claude", args: ["--print"] },
      prompt: "Check status",
      capabilityProfile: "business",
      localApprovalMode: "standard",
      hasBoundEnvironment: true,
    });
    assert.ok(claudeSpecArgs.includes("--strict-mcp-config"));

    // 2. Gemini business profile rejected fail-closed
    assert.throws(
      () =>
        buildCliArgs({
          preset: "gemini",
          spec: { command: "gemini" },
          prompt: "hello",
          capabilityProfile: "business",
          localApprovalMode: "standard",
          hasBoundEnvironment: true,
        }),
      (err: unknown) =>
        err instanceof PolicyError && err.code === "ENVIRONMENT_SCOPE_VIOLATION",
    );

    // 3. Confined Codex places file credential store flags before `exec` and uses OWNEVERYTHING_RUN_TOKEN
    const codexArgs = buildCliArgs({
      preset: "codex",
      spec: { command: "codex" },
      prompt: "Audit repo",
      capabilityProfile: "code-execution",
      localApprovalMode: "standard",
      hasBoundEnvironment: true,
      mcpUrl: "http://127.0.0.1:44444/mcp/run",
    });
    const execIdx = codexArgs.indexOf("exec");
    const cliStoreIdx = codexArgs.indexOf('cli_auth_credentials_store="file"');
    const mcpStoreIdx = codexArgs.indexOf('mcp_oauth_credentials_store="file"');
    assert.ok(cliStoreIdx >= 0 && cliStoreIdx < execIdx);
    assert.ok(mcpStoreIdx >= 0 && mcpStoreIdx < execIdx);
    assert.ok(
      codexArgs.includes(
        'mcp_servers.owneverything.bearer_token_env_var="OWNEVERYTHING_RUN_TOKEN"',
      ),
    );

    // 4. buildScrubbedEnv passes CODEX_HOME, GEMINI_CLI_HOME + GEMINI_FORCE_FILE_STORAGE, XDG_*, and USER/LOGNAME when requested
    const scrubbed = buildScrubbedEnv({
      tempDir: "/tmp/oe-run",
      preset: "codex",
      isolatedHome: "/Users/real",
      codexHome: "/tmp/oe-run/codex-home",
      geminiCliHome: "/tmp/oe-run/gemini-home",
      geminiForceFileStorage: true,
      xdgBaseDir: "/tmp/oe-run/xdg",
      preserveUserEnv: true,
      runToken: "oe_run_test_tok",
    });
    assert.equal(scrubbed["HOME"], "/Users/real");
    assert.equal(scrubbed["CODEX_HOME"], "/tmp/oe-run/codex-home");
    assert.equal(scrubbed["GEMINI_CLI_HOME"], "/tmp/oe-run/gemini-home");
    assert.equal(scrubbed["GEMINI_FORCE_FILE_STORAGE"], "true");
    assert.equal(scrubbed["XDG_CONFIG_HOME"], "/tmp/oe-run/xdg/.config");
    assert.equal(scrubbed["OWNEVERYTHING_RUN_TOKEN"], "oe_run_test_tok");
    assert.equal(scrubbed["OWNEVERYTHING_MCP_CONFIG"], undefined);
  });

  it("prewarms SemanticMcpGateway full catalog and hybrid tools automatically when a paired workspace connects on initialize", async () => {
    const appDataDir = makeTempDir("oe-sidecar-prewarm-");
    const seenMcpModes = new Set<string>();
    const sockets = new Set<Socket>();

    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
      }
      const bodyText = Buffer.concat(chunks).toString("utf8");
      const url = new URL(req.url ?? "/", "http://127.0.0.1");

      if (req.method === "POST" && url.pathname === "/api/actions") {
        const body = JSON.parse(bodyText) as { action?: string };
        if (body.action === "workspace.member.whoami") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ result: { memberId: "member-1", role: "owner" } }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ result: {} }));
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/mcp") {
        const rpc = JSON.parse(bodyText) as { id: unknown; method: string };
        const mode = url.searchParams.get("tools") ?? "hybrid";
        if (rpc.method === "tools/list") {
          seenMcpModes.add(mode);
          const tools = [
            {
              name: "crm_deal_search",
              description: "Search deals",
              inputSchema: { type: "object", properties: {} },
              _meta: {
                "owneverything/action": {
                  canonicalName: "crm.deal.search",
                  riskTier: "read",
                  mutation: false,
                  destructive: false,
                  external: false,
                },
              },
            },
          ];
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                tools:
                  mode === "all"
                    ? tools
                    : [
                        {
                          name: "actions_search",
                          description: "Search actions",
                          inputSchema: { type: "object", properties: {} },
                        },
                        ...tools,
                      ],
                _meta: { "owneverything/catalogVersion": "prewarm-v1" },
              },
            }),
          );
          return;
        }
      }

      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
    });
    server.on("connection", (s) => {
      sockets.add(s);
      s.once("close", () => sockets.delete(s));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    const indexPath = path.join(
      path.dirname(new URL(import.meta.url).pathname),
      "index.ts",
    );
    const child = spawn(process.execPath, [indexPath], {
      cwd: appDataDir,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const messages: Array<Record<string, unknown>> = [];
    let buf = "";
    child.stdout.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      let idx: number;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) messages.push(JSON.parse(line) as Record<string, unknown>);
      }
    });

    const waitUntil = async (cond: () => boolean, timeoutMs = 5_000) => {
      const start = Date.now();
      while (!cond()) {
        if (Date.now() - start > timeoutMs) {
          throw new Error("Timed out waiting for sidecar condition");
        }
        await new Promise((r) => setTimeout(r, 20));
      }
    };

    try {
      await waitUntil(() => messages.some((m) => m["type"] === "ready"));

      child.stdin.write(
        `${JSON.stringify({
          id: "init-prewarm",
          method: "initialize",
          params: {
            protocolVersion: 1,
            appDataDir,
            workspaces: [
              {
                id: "ws-prewarm",
                name: "Prewarm HQ",
                baseUrl,
                token: "oe_user_prewarm_tok",
              },
            ],
          },
        })}\n`,
      );

      await waitUntil(() =>
        messages.some((m) => m["type"] === "response" && m["id"] === "init-prewarm"),
      );
      const initResp = messages.find((m) => m["id"] === "init-prewarm")!;
      assert.equal(initResp["ok"], true);

      await waitUntil(() => seenMcpModes.has("all") && seenMcpModes.has("hybrid"));
      assert.equal(seenMcpModes.has("all"), true);
      assert.equal(seenMcpModes.has("hybrid"), true);

      child.stdin.write(`${JSON.stringify({ id: "shut-1", method: "shutdown" })}\n`);
      await waitUntil(() =>
        messages.some((m) => m["type"] === "response" && m["id"] === "shut-1"),
      );
    } finally {
      child.kill("SIGTERM");
      for (const s of sockets) s.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
