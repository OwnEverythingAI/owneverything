import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  PolicyError,
  assertAllowedCliPreset,
  assertAllowedScriptSpec,
  assertGrantedWorkingDir,
} from "./policy.ts";
import { PairedRunner, normalizeGatekeeperStdout, truncateText } from "./runner.ts";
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
              : body.input["stdout"] === "" ||
                  String(body.input["stdout"] ?? "").includes('"wakeAgent":false')
                ? "silent_tick"
                : "succeeded";
            sendResult({ id: body.input["runId"], status });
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

      await waitUntil(() => reportedSchedules.length === 3);
      assert.equal(runner.pausedCheckpointCount, 0);
      assert.equal(reportedSchedules[2]!["exitCode"], 0);
      assert.equal(reportedSchedules[2]!["stdout"], "step1-ok\nstep2-ok");
      assert.equal(reportedSchedules[2]!["approvalId"], checkpointApprovalId);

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
          send({ id: body.input["runId"], status: body.input["pausedForApproval"] ? "paused_approval" : "succeeded" });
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
    const runner = new PairedRunner({ minBackoffMs: 50, maxBackoffMs: 200 });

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

      await waitUntil(() => checkpoints.length === 2 && reported.length === 2);
      assert.equal(reported[1]!["pausedForApproval"], true);
      assert.equal(reported[1]!["approvalId"], checkpoints[1]!.id);

      // Approve Step 3 -> finishes cleanly
      checkpoints[1]!.status = "approved";
      checkpoints[1]!.version = 2;
      for (const client of sseClients) {
        client.write(`event: invalidation\ndata: ${JSON.stringify({ organizationId: "org-1", module: "approvals", entity: "approval", id: checkpoints[1]!.id, kind: "updated" })}\n\n`);
      }

      await waitUntil(() => reported.length === 3);
      assert.equal(reported[2]!["exitCode"], 0);
      assert.equal(reported[2]!["stdout"], "s1\ns2\ns3");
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
    const runner = new PairedRunner({ minBackoffMs: 50, maxBackoffMs: 200 });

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
});
