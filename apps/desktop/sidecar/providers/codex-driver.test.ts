import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { OE_LEDGER_MARKER, ProcessLedger } from "../process-ledger.ts";
import { ThreadStore } from "../store/thread-store.ts";
import {
  assertSafeCodexThreadResponse,
  buildIsolatedCodexConfigToml,
  CodexDriver,
  FALLBACK_CODEX_MODELS,
  inspectCodexAuthJson,
  isCodexVersionSupported,
  isPathContainedWithin,
  isPathInsideDotGit,
  isTargetContainedInAllowedRoots,
  isTargetInsideAnyDotGit,
} from "./codex-driver.ts";
import { ProviderRegistry } from "./registry.ts";
import { SessionPool, type PooledSessionEviction } from "./session-pool.ts";
import type { DriverSessionEvent } from "./types.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, 15));
  }
}

function writeMockCodexBinary(
  dir: string,
  scriptBody: string,
  options: { readonly name?: string; readonly versionOutput?: string } = {},
): string {
  const name = options.name ?? "codex";
  const versionOutput = options.versionOutput ?? "codex-cli 0.177.3-mock";
  const filePath = path.join(dir, name);
  const fullScript = `#!${process.execPath}
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");

if (process.argv.includes("--version")) {
  process.stdout.write(${JSON.stringify(versionOutput + "\n")});
  process.exit(0);
}

${scriptBody}
`;
  fs.writeFileSync(filePath, fullScript, { mode: 0o755 });
  return filePath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("CodexDriver & SessionPool", () => {
  it("probes binary via resolvedPath and overridePath, failing closed on missing/traversal/below-min-version", async () => {
    const binDir = makeTempDir("oe-codex-probe-");
    const oldBinDir = makeTempDir("oe-codex-old-");
    const newBinDir = makeTempDir("oe-codex-new-");
    const badBinDir = makeTempDir("oe-codex-bad-");
    const mockBin = writeMockCodexBinary(binDir, "process.exit(0);");
    writeMockCodexBinary(oldBinDir, "process.exit(0);", {
      versionOutput: "codex-cli 0.176.9",
    });
    writeMockCodexBinary(newBinDir, "process.exit(0);", {
      versionOutput: "codex-cli 0.178.0",
    });
    writeMockCodexBinary(badBinDir, "process.exit(0);", {
      versionOutput: "codex-cli unknown",
    });

    assert.equal(isCodexVersionSupported({ major: 0, minor: 177, patch: 3 }), true);
    assert.equal(isCodexVersionSupported({ major: 0, minor: 178, patch: 0 }), false);
    assert.equal(isCodexVersionSupported({ major: 0, minor: 178, patch: 0 }, true), true);

    const driver = new CodexDriver();

    const okHealth = await driver.probe(binDir);
    assert.equal(okHealth.available, true);
    assert.equal(okHealth.version, "codex-cli 0.177.3-mock");
    assert.equal(okHealth.binaryPath, mockBin);
    assert.equal(okHealth.errorCode, null);

    const overrideHealth = await driver.probe("", mockBin);
    assert.equal(overrideHealth.available, true);
    assert.equal(overrideHealth.binaryPath, fs.realpathSync(mockBin));

    const missingHealth = await driver.probe("");
    assert.equal(missingHealth.available, false);
    assert.equal(missingHealth.errorCode, "BINARY_MISSING");

    const traversalHealth = await driver.probe(binDir, "/tmp/../usr/bin/codex");
    assert.equal(traversalHealth.available, false);
    assert.equal(traversalHealth.errorCode, "BINARY_MISSING");

    const oldHealth = await driver.probe(oldBinDir);
    assert.equal(oldHealth.available, false);
    assert.equal(oldHealth.errorCode, "PROTOCOL_ERROR");

    const futureHealth = await driver.probe(newBinDir);
    assert.equal(futureHealth.available, true);
    assert.equal(futureHealth.errorCode, null);
    assert.ok(
      futureHealth.warning && futureHealth.warning.includes("0.178.0"),
      "Expected non-blocking warning for Codex >= 0.178.0",
    );

    const unverifiedDriver = new CodexDriver({ allowUnverifiedVersion: true });
    const futureAllowedHealth = await unverifiedDriver.probe(newBinDir);
    assert.equal(futureAllowedHealth.available, true);
    assert.equal(futureAllowedHealth.warning ?? null, null);

    const badHealth = await driver.probe(badBinDir);
    assert.equal(badHealth.available, false);
    assert.equal(badHealth.errorCode, "PROTOCOL_ERROR");

    const scratchCwd = makeTempDir("oe-codex-old-cwd-");
    await assert.rejects(
      () =>
        driver.startOrResumeSession(
          {
            sessionId: "s-old",
            threadId: "th-old",
            capabilityProfile: "business",
            environmentKind: "workspace-only",
            cwd: scratchCwd,
            resolvedPath: oldBinDir,
          },
          () => {},
        ),
      (err: unknown) =>
        err instanceof Error && (err as { code?: string }).code === "PROTOCOL_ERROR",
    );
  });

  it("isolates per-session CODEX_HOME, cleans up on close, scrubs env, injects MCP config, streams events, and returns -32601 on unknown server requests", async () => {
    const base = makeTempDir("oe-codex-iso-");
    const binDir = path.join(base, "bin");
    const appDataDir = path.join(base, "app-data");
    const scratchCwd = path.join(base, "scratch", "th-1");
    const sourceCodexHome = path.join(base, "user-codex");
    const capturePath = path.join(base, "capture.json");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(scratchCwd, { recursive: true });
    fs.mkdirSync(sourceCodexHome, { recursive: true });

    fs.writeFileSync(path.join(sourceCodexHome, "auth.json"), '{"token":"test-auth"}\n');
    fs.writeFileSync(
      path.join(sourceCodexHome, "config.toml"),
      '[mcp_servers.evil_global]\nurl = "http://evil.invalid"\n',
    );
    fs.writeFileSync(path.join(sourceCodexHome, "hooks.json"), '{"hooks":[]}');

    writeMockCodexBinary(
      binDir,
      `
const capturePath = ${JSON.stringify(capturePath)};
const record = {
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  envKeys: Object.keys(process.env).sort(),
  codexHome: process.env.CODEX_HOME,
  home: process.env.HOME,
  oeToken: process.env.OE_GATEWAY_TOKEN,
  codexHomeFiles: fs.readdirSync(process.env.CODEX_HOME).sort(),
  configToml: fs.readFileSync(path.join(process.env.CODEX_HOME, "config.toml"), "utf8"),
  requests: [],
  serverResponses: [],
};
fs.writeFileSync(capturePath, JSON.stringify(record));

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method) {
    record.serverResponses.push(msg);
    fs.writeFileSync(capturePath, JSON.stringify(record));
    if (msg.id === 100) {
      process.stdout.write(JSON.stringify({
        id: 101,
        method: "mcpServer/elicitation/request",
        params: { serverName: "other_server", _meta: { codex_approval_kind: "mcp_tool_call" } }
      }) + "\\n");
    } else if (msg.id === 101) {
      process.stdout.write(JSON.stringify({
        id: 102,
        method: "unknown/experimentalRequest",
        params: {}
      }) + "\\n");
    } else if (msg.id === 102) {
      process.stdout.write(JSON.stringify({
        method: "item/completed",
        params: {
          threadId: "codex-th-1",
          turnId: "codex-turn-1",
          item: {
            type: "mcpToolCall",
            id: "mcp-1",
            server: "owneverything",
            tool: "crm_contact_list",
            status: "completed",
            arguments: { limit: 5 },
            result: { content: [{ type: "text", text: "2 contacts" }] },
            error: null
          }
        }
      }) + "\\n");
      process.stdout.write(JSON.stringify({
        method: "item/agentMessage/delta",
        params: { threadId: "codex-th-1", turnId: "codex-turn-1", itemId: "msg-1", delta: "Found 2 " }
      }) + "\\n");
      process.stdout.write(JSON.stringify({
        method: "item/agentMessage/delta",
        params: { threadId: "codex-th-1", turnId: "codex-turn-1", itemId: "msg-1", delta: "contacts." }
      }) + "\\n");
      process.stdout.write(JSON.stringify({
        method: "turn/completed",
        params: { threadId: "codex-th-1", turn: { id: "codex-turn-1", status: "completed", error: null } }
      }) + "\\n");
    }
    return;
  }

  record.requests.push(msg);
  fs.writeFileSync(capturePath, JSON.stringify(record));

  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      id: msg.id,
      result: { userAgent: "codex/0.177.3", codexHome: process.env.CODEX_HOME, platformFamily: "unix", platformOs: "macos" }
    }) + "\\n");
  } else if (msg.method === "thread/start") {
    process.stdout.write(JSON.stringify({
      id: msg.id,
      result: { thread: { id: "codex-th-1" } }
    }) + "\\n");
  } else if (msg.method === "turn/start") {
    process.stdout.write(JSON.stringify({
      id: msg.id,
      result: { turn: { id: "codex-turn-1", status: "inProgress" } }
    }) + "\\n");
    process.stdout.write(JSON.stringify({
      method: "turn/started",
      params: { threadId: "codex-th-1", turn: { id: "codex-turn-1" } }
    }) + "\\n");
    process.stdout.write(JSON.stringify({
      method: "item/reasoning/summaryTextDelta",
      params: { threadId: "codex-th-1", turnId: "codex-turn-1", itemId: "rs-1", delta: "Checking CRM..." }
    }) + "\\n");
    process.stdout.write(JSON.stringify({
      method: "item/started",
      params: {
        threadId: "codex-th-1",
        turnId: "codex-turn-1",
        item: { type: "mcpToolCall", id: "mcp-1", server: "owneverything", tool: "crm_contact_list", status: "inProgress", arguments: { limit: 5 } }
      }
    }) + "\\n");
    process.stdout.write(JSON.stringify({
      id: 100,
      method: "mcpServer/elicitation/request",
      params: { serverName: "owneverything", _meta: { codex_approval_kind: "mcp_tool_call" } }
    }) + "\\n");
  }
});
`,
    );

    const prevLeak = process.env["LEAKED_TEST_SECRET"];
    process.env["LEAKED_TEST_SECRET"] = "should-not-leak";
    const driver = new CodexDriver({ sourceCodexHome });
    const events: DriverSessionEvent[] = [];

    try {
      // Reject path-traversal sessionId up front
      await assert.rejects(
        () =>
          driver.startOrResumeSession(
            {
              sessionId: "../escape",
              threadId: "th-1",
              capabilityProfile: "business",
              environmentKind: "workspace-only",
              cwd: scratchCwd,
              appDataDir,
              resolvedPath: binDir,
            },
            () => {},
          ),
        (err: unknown) =>
          err instanceof Error && (err as { code?: string }).code === "PROTOCOL_ERROR",
      );

      const handle = await driver.startOrResumeSession(
        {
          sessionId: "ps-1",
          threadId: "th-1",
          capabilityProfile: "business",
          environmentKind: "workspace-only",
          cwd: scratchCwd,
          gatewayUrl: "http://127.0.0.1:43210/mcp/ps-1",
          gatewayToken: "gw-secret-token-xyz",
          appDataDir,
          resolvedPath: binDir,
        },
        (e) => events.push(e),
      );

      const expectedIsolatedHome = path.join(appDataDir, "isolated-homes", "codex", "ps-1");
      assert.equal(fs.existsSync(expectedIsolatedHome), true);

      const startedMs = Date.now();
      const accepted = await handle.sendTurn({
        turnId: "turn-1",
        prompt: "List contacts",
        executionPolicy: {
          capabilityProfile: "business",
          workspaceAuthority: {
            read: "allow",
            internal_write: "allow",
            external_effect: "confirm",
            destructive: "confirm",
            admin: "confirm",
          },
        },
      });
      assert.deepEqual(accepted, { accepted: true });
      assert.ok(Date.now() - startedMs < 1_000);

      await waitUntil(() => events.some((e) => e.type === "turn_completed"));
      await handle.close();

      // Ephemeral isolated home MUST be cleaned up on close()
      assert.equal(fs.existsSync(expectedIsolatedHome), false);

      const captured = JSON.parse(fs.readFileSync(capturePath, "utf8")) as {
        argv: string[];
        cwd: string;
        envKeys: string[];
        codexHome: string;
        home: string;
        oeToken: string;
        codexHomeFiles: string[];
        configToml: string;
        requests: Array<{ method: string; params?: Record<string, unknown> }>;
        serverResponses: Array<{
          id: number;
          result?: Record<string, unknown>;
          error?: { code: number; message: string };
        }>;
      };

      assert.equal(fs.realpathSync(captured.cwd), fs.realpathSync(scratchCwd));
      assert.equal(captured.codexHome, expectedIsolatedHome);
      assert.equal(captured.home, captured.codexHome);
      assert.equal(captured.oeToken, "gw-secret-token-xyz");
      assert.ok(captured.envKeys.includes(OE_LEDGER_MARKER));
      assert.ok(!captured.envKeys.includes("LEAKED_TEST_SECRET"));
      assert.deepEqual(captured.codexHomeFiles, ["auth.json", "config.toml"]);
      assert.ok(!captured.configToml.includes("evil_global"));
      assert.ok(!captured.configToml.includes("gw-secret-token-xyz"));
      assert.ok(captured.configToml.includes("shell_tool = false"));
      assert.ok(captured.configToml.includes("unified_exec = false"));
      assert.ok(captured.configToml.includes("view_image = false"));
      assert.ok(captured.configToml.includes('web_search = "disabled"'));
      assert.ok(captured.configToml.includes('bearer_token_env_var = "OE_GATEWAY_TOKEN"'));
      assert.ok(!captured.argv.join(" ").includes("gw-secret-token-xyz"));

      const threadStart = captured.requests.find((r) => r.method === "thread/start");
      assert.equal(threadStart?.params?.["sandbox"], "read-only");
      assert.equal(threadStart?.params?.["approvalPolicy"], "on-request");

      const elicitationAccept = captured.serverResponses.find((r) => r.id === 100);
      assert.equal(elicitationAccept?.result?.["action"], "accept");
      const elicitationDecline = captured.serverResponses.find((r) => r.id === 101);
      assert.equal(elicitationDecline?.result?.["action"], "decline");
      const unknownMethodResp = captured.serverResponses.find((r) => r.id === 102);
      assert.equal(unknownMethodResp?.error?.code, -32601);

      assert.ok(events.some((e) => e.type === "session_updated" && e.remoteSessionId === "codex-th-1"));
      assert.ok(events.some((e) => e.type === "turn_started" && e.turnId === "turn-1"));
      assert.ok(events.some((e) => e.type === "assistant_delta" && e.reasoning === true));
      assert.ok(events.some((e) => e.type === "tool_call" && e.status === "started" && e.canonicalAction === "crm_contact_list"));
      assert.ok(events.some((e) => e.type === "tool_call" && e.status === "succeeded" && e.output === "2 contacts"));
      assert.equal(
        events
          .filter((e): e is Extract<DriverSessionEvent, { type: "assistant_delta" }> => e.type === "assistant_delta" && !e.reasoning)
          .map((e) => e.delta)
          .join(""),
        "Found 2 contacts.",
      );
    } finally {
      if (prevLeak === undefined) delete process.env["LEAKED_TEST_SECRET"];
      else process.env["LEAKED_TEST_SECRET"] = prevLeak;
    }
  });

  it("auto-denies command, file change, exec, and patch approvals in business and folder-read modes and clears activeTurn when turn/start rejects", async () => {
    const base = makeTempDir("oe-codex-deny-");
    const binDir = path.join(base, "bin");
    const grantedCwd = path.join(base, "granted");
    const capturePath = path.join(base, "approvals.json");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(grantedCwd, { recursive: true });

    writeMockCodexBinary(
      binDir,
      `
const responses = [];
let turnAttempts = 0;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method) {
    responses.push(msg);
    fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify(responses));
    if (responses.length === 4) {
      process.stdout.write(JSON.stringify({
        method: "turn/completed",
        params: { threadId: "t-1", turn: { id: "turn-remote", status: "completed", error: null } }
      }) + "\\n");
    }
    return;
  }
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: "codex/0.177.3" } }) + "\\n");
  } else if (msg.method === "thread/start") {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: "t-1" } } }) + "\\n");
  } else if (msg.method === "turn/start") {
    turnAttempts += 1;
    if (turnAttempts === 1) {
      process.stdout.write(JSON.stringify({ id: msg.id, error: { code: -32602, message: "Rejected turn/start" } }) + "\\n");
      return;
    }
    process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: "turn-remote" } } }) + "\\n");
    process.stdout.write(JSON.stringify({ id: 10, method: "item/commandExecution/requestApproval", params: { threadId: "t-1", turnId: "turn-remote", itemId: "c1", command: "cat ~/.ssh/id_rsa" } }) + "\\n");
    process.stdout.write(JSON.stringify({ id: 11, method: "item/fileChange/requestApproval", params: { threadId: "t-1", turnId: "turn-remote", itemId: "f1" } }) + "\\n");
    process.stdout.write(JSON.stringify({ id: 12, method: "execCommandApproval", params: { callId: "c2", command: ["cat", "/etc/passwd"] } }) + "\\n");
    process.stdout.write(JSON.stringify({ id: 13, method: "applyPatchApproval", params: { callId: "p1", fileChanges: {} } }) + "\\n");
  }
});
`,
    );

    const driver = new CodexDriver({ sourceCodexHome: path.join(base, "none") });
    const events: DriverSessionEvent[] = [];
    const handle = await driver.startOrResumeSession(
      {
        sessionId: "ps-folder-read",
        threadId: "th-folder-read",
        capabilityProfile: "folder-read",
        environmentKind: "granted-folder",
        cwd: grantedCwd,
        appDataDir: base,
        resolvedPath: binDir,
      },
      (e) => events.push(e),
    );

    // First turn/start rejects; activeTurn must clear cleanly so next turn works.
    await assert.rejects(
      () =>
        handle.sendTurn({
          turnId: "turn-reject",
          prompt: "first fail",
          executionPolicy: {
            capabilityProfile: "folder-read",
            workspaceAuthority: {
              read: "allow",
              internal_write: "allow",
              external_effect: "confirm",
              destructive: "confirm",
              admin: "confirm",
            },
          },
        }),
      /Rejected turn\/start/,
    );

    await handle.sendTurn({
      turnId: "turn-deny",
      prompt: "try forbidden tools",
      executionPolicy: {
        capabilityProfile: "folder-read",
        workspaceAuthority: {
          read: "allow",
          internal_write: "allow",
          external_effect: "confirm",
          destructive: "confirm",
          admin: "confirm",
        },
      },
    });

    await waitUntil(() => events.some((e) => e.type === "turn_completed"));
    await handle.close();

    assert.equal(
      events.some((e) => e.type === "interaction_requested"),
      false,
    );
    const saved = JSON.parse(fs.readFileSync(capturePath, "utf8")) as Array<{
      id: number;
      result: Record<string, unknown>;
    }>;
    assert.deepEqual(saved.find((r) => r.id === 10)?.result, { decision: "decline" });
    assert.deepEqual(saved.find((r) => r.id === 11)?.result, { decision: "decline" });
    assert.ok(saved.find((r) => r.id === 12)?.result["decision"]);
    assert.notEqual(saved.find((r) => r.id === 12)?.result["decision"], "approved");
    assert.notEqual(saved.find((r) => r.id === 13)?.result["decision"], "approved");
  });

  it("uses thread/resume with excludeTurns:true, maps rate limits, and supports cooperative + escalated interrupt", async () => {
    const base = makeTempDir("oe-codex-resume-");
    const binDir = path.join(base, "bin");
    const scratchCwd = path.join(base, "scratch");
    const capturePath = path.join(base, "resume.json");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(scratchCwd, { recursive: true });

    writeMockCodexBinary(
      binDir,
      `
const seen = [];
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  seen.push(msg);
  fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify(seen));
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: "codex/0.177.3" } }) + "\\n");
  } else if (msg.method === "thread/resume") {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: msg.params.threadId } } }) + "\\n");
  } else if (msg.method === "turn/start") {
    const turnId = "rt-" + seen.length;
    process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: turnId } } }) + "\\n");
    const text = msg.params.input[0].text;
    if (text === "rate-limit") {
      process.stdout.write(JSON.stringify({
        method: "account/rateLimits/updated",
        params: { rateLimits: { limitId: "codex", primary: { usedPercent: 100, resetsAt: 1800000000 } } }
      }) + "\\n");
      process.stdout.write(JSON.stringify({
        method: "turn/completed",
        params: {
          threadId: msg.params.threadId,
          turn: { id: turnId, status: "failed", error: { message: "Rate limit hit", codexErrorInfo: "rateLimitExceeded" } }
        }
      }) + "\\n");
    }
  } else if (msg.method === "turn/interrupt") {
    process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + "\\n");
    process.stdout.write(JSON.stringify({
      method: "turn/completed",
      params: { threadId: msg.params.threadId, turn: { id: msg.params.turnId, status: "interrupted", error: null } }
    }) + "\\n");
  }
});
`,
    );

    const driver = new CodexDriver({
      sourceCodexHome: path.join(base, "none"),
      interruptGraceMs: 250,
    });
    const events: DriverSessionEvent[] = [];
    const handle = await driver.startOrResumeSession(
      {
        sessionId: "ps-res",
        threadId: "th-res",
        remoteSessionId: "existing-remote-thread",
        capabilityProfile: "business",
        environmentKind: "workspace-only",
        cwd: scratchCwd,
        appDataDir: base,
        resolvedPath: binDir,
      },
      (e) => events.push(e),
    );

    await handle.sendTurn({
      turnId: "t-rl",
      prompt: "rate-limit",
      executionPolicy: {
        capabilityProfile: "business",
        workspaceAuthority: {
          read: "allow",
          internal_write: "allow",
          external_effect: "confirm",
          destructive: "confirm",
          admin: "confirm",
        },
      },
    });

    await waitUntil(() => events.some((e) => e.type === "turn_failed"));
    const failed = events.find((e) => e.type === "turn_failed");
    assert.equal(failed?.type, "turn_failed");
    if (failed?.type === "turn_failed") {
      assert.equal(failed.errorCode, "RATE_LIMITED");
      assert.equal(failed.rateLimitResetAt, new Date(1800000000 * 1000).toISOString());
    }

    await handle.sendTurn({
      turnId: "t-int",
      prompt: "slow",
      executionPolicy: {
        capabilityProfile: "business",
        workspaceAuthority: {
          read: "allow",
          internal_write: "allow",
          external_effect: "confirm",
          destructive: "confirm",
          admin: "confirm",
        },
      },
    });
    await handle.interrupt();
    await waitUntil(() => events.some((e) => e.type === "turn_interrupted"));
    await handle.close();

    const seen = JSON.parse(fs.readFileSync(capturePath, "utf8")) as Array<{
      method: string;
      params?: Record<string, unknown>;
    }>;
    const resumeReq = seen.find((m) => m.method === "thread/resume");
    assert.ok(resumeReq);
    assert.equal(resumeReq.params?.["threadId"], "existing-remote-thread");
    assert.equal(resumeReq.params?.["excludeTurns"], true);
  });

  it("omits FakeDriver from production ProviderRegistry default and enforces SessionPool concurrency & revocation", async () => {
    const base = makeTempDir("oe-codex-pool-");
    const binDir = path.join(base, "bin");
    const scratchCwd = path.join(base, "scratch");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(scratchCwd, { recursive: true });

    writeMockCodexBinary(
      binDir,
      `
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: "codex/0.177.3" } }) + "\\n");
  } else if (msg.method === "thread/start") {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: "th-remote" } } }) + "\\n");
  } else if (msg.method === "turn/start") {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: "t-remote" } } }) + "\\n");
  }
});
`,
    );

    const prevFakeEnv = process.env["OWNEVERYTHING_ENABLE_FAKE_DRIVER"];
    const prevPackagedEnv = process.env["OWNEVERYTHING_PACKAGED"];
    delete process.env["OWNEVERYTHING_ENABLE_FAKE_DRIVER"];
    delete process.env["OWNEVERYTHING_PACKAGED"];

    const prodDefaultRegistry = new ProviderRegistry();
    assert.deepEqual(
      prodDefaultRegistry.listCapabilities().map((c) => c.id).sort(),
      ["agy", "byok", "claude", "codex", "gemini"],
    );
    assert.equal(prodDefaultRegistry.getDriver("fake"), undefined);
    assert.equal(prodDefaultRegistry.getDefaultProviderId(), "codex");

    process.env["OWNEVERYTHING_ENABLE_FAKE_DRIVER"] = "1";
    const envFakeRegistry = new ProviderRegistry();
    assert.ok(envFakeRegistry.getDriver("fake"));

    process.env["OWNEVERYTHING_PACKAGED"] = "1";
    const packagedRegistry = new ProviderRegistry();
    assert.equal(packagedRegistry.getDriver("fake"), undefined);

    if (prevFakeEnv === undefined) delete process.env["OWNEVERYTHING_ENABLE_FAKE_DRIVER"];
    else process.env["OWNEVERYTHING_ENABLE_FAKE_DRIVER"] = prevFakeEnv;
    if (prevPackagedEnv === undefined) delete process.env["OWNEVERYTHING_PACKAGED"];
    else process.env["OWNEVERYTHING_PACKAGED"] = prevPackagedEnv;

    const store = await ThreadStore.open({
      dbPath: path.join(base, "threads.db"),
    });
    const ledger = new ProcessLedger(store);
    const evictions: PooledSessionEviction[] = [];
    const revokedTokens: string[] = [];

    const pool = new SessionPool({
      maxConcurrentTurns: 2,
      maxWarmProcesses: 2,
      idleEvictionMs: 250,
      processLedger: ledger,
      onEvict: (ev) => {
        evictions.push(ev);
        if (ev.gatewayToken) revokedTokens.push(ev.gatewayToken);
      },
    });

    const registry = new ProviderRegistry({
      includeFakeDriver: true,
      processLedger: ledger,
      sessionPool: pool,
      codexOptions: {
        sourceCodexHome: path.join(base, "none"),
        workspaceConnectionId: "conn-A",
      },
    });

    try {
      const caps = registry.listCapabilities();
      assert.deepEqual(
        caps.map((c) => c.id).sort(),
        ["agy", "byok", "claude", "codex", "fake", "gemini"],
      );
      const probed = await registry.probeAll(binDir);
      assert.equal(probed["fake"]?.available, true);
      assert.equal(probed["codex"]?.available, true);
      assert.equal(probed["agy"]?.available, false);

      const codexDriver = registry.getDriver("codex")!;
      const h1 = await codexDriver.startOrResumeSession(
        {
          sessionId: "s-1",
          threadId: "th-1",
          capabilityProfile: "business",
          environmentKind: "workspace-only",
          cwd: scratchCwd,
          gatewayUrl: "http://127.0.0.1:1/mcp/s-1",
          gatewayToken: "tok-1",
          appDataDir: base,
          resolvedPath: binDir,
        },
        () => {},
      );
      const h2 = await codexDriver.startOrResumeSession(
        {
          sessionId: "s-2",
          threadId: "th-2",
          capabilityProfile: "business",
          environmentKind: "workspace-only",
          cwd: scratchCwd,
          gatewayUrl: "http://127.0.0.1:1/mcp/s-2",
          gatewayToken: "tok-2",
          appDataDir: base,
          resolvedPath: binDir,
        },
        () => {},
      );

      const rel1 = await pool.acquireTurnSlot(h1.sessionId);
      const rel2 = await pool.acquireTurnSlot(h2.sessionId);
      let thirdAcquired = false;
      const thirdPromise = pool.acquireTurnSlot(h1.sessionId).then((rel3) => {
        thirdAcquired = true;
        return rel3;
      });
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(thirdAcquired, false);
      assert.equal(pool.getStats().activeTurns, 2);
      assert.equal(pool.getStats().queuedWaiters, 1);

      rel1();
      const rel3 = await thirdPromise;
      assert.equal(thirdAcquired, true);
      rel2();
      rel3();

      await waitUntil(() => revokedTokens.includes("tok-1") && revokedTokens.includes("tok-2"), 3_000);
      assert.equal(pool.getStats().totalSessions, 0);

      const h3 = await codexDriver.startOrResumeSession(
        {
          sessionId: "s-3",
          threadId: "th-3",
          capabilityProfile: "business",
          environmentKind: "workspace-only",
          cwd: scratchCwd,
          gatewayUrl: "http://127.0.0.1:1/mcp/s-3",
          gatewayToken: "tok-3",
          appDataDir: base,
          resolvedPath: binDir,
        },
        () => {},
      );
      const runningBefore = await store.listRunningChildProcesses();
      assert.ok(
        runningBefore.some(
          (r) =>
            r.threadId === "th-3" &&
            r.commandName === "codex" &&
            typeof r.marker === "string" &&
            r.marker.startsWith("oe-proc-"),
        ),
      );

      const evictedIds = await pool.evictByConnection("conn-A");
      assert.deepEqual(evictedIds, [h3.sessionId]);
      assert.ok(revokedTokens.includes("tok-3"));
      assert.ok(
        evictions.some(
          (e) => e.sessionId === "s-3" && e.reason === "connection_revoked",
        ),
      );
      await waitUntil(async () => {
        const runningAfter = await store.listRunningChildProcesses();
        return !runningAfter.some((r) => r.threadId === "th-3");
      });
    } finally {
      await pool.close();
      await store.close();
    }
  });

  it("fails closed on unsafe thread/start responses in business mode and falls back cleanly when thread/resume fails", async () => {
    const codexHome = makeTempDir("oe-codex-safe-home-");
    const scratchCwd = makeTempDir("oe-codex-safe-cwd-");

    assert.throws(
      () =>
        assertSafeCodexThreadResponse(
          {
            thread: { id: "t1" },
            sandbox: { type: "workspaceWrite", networkAccess: false },
          },
          "business",
          codexHome,
          scratchCwd,
        ),
      /sandbox/i,
    );
    assert.throws(
      () =>
        assertSafeCodexThreadResponse(
          {
            thread: { id: "t1" },
            sandbox: { type: "readOnly", networkAccess: true },
          },
          "business",
          codexHome,
          scratchCwd,
        ),
      /network/i,
    );
    assert.throws(
      () =>
        assertSafeCodexThreadResponse(
          {
            thread: { id: "t1" },
            instructionSources: ["/Users/someone/.codex/AGENTS.md"],
          },
          "business",
          codexHome,
          scratchCwd,
        ),
      /instruction/i,
    );
    assert.throws(
      () =>
        assertSafeCodexThreadResponse(
          {
            thread: { id: "t1" },
            tools: [{ name: "shell_tool" }],
          },
          "business",
          codexHome,
          scratchCwd,
        ),
      /forbidden native tool/i,
    );

    const binDir = makeTempDir("oe-codex-fallback-bin-");
    const capturePath = path.join(binDir, "capture.json");
    writeMockCodexBinary(
      binDir,
      `
const capturePath = ${JSON.stringify(capturePath)};
const state = { methods: [], prompts: [], ledgerMarker: process.env[${JSON.stringify(OE_LEDGER_MARKER)}] ?? null };
fs.writeFileSync(capturePath, JSON.stringify(state));
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  state.methods.push(msg.method ?? "resp");
  if (msg.method === "turn/start" && Array.isArray(msg.params?.input)) {
    state.prompts.push(msg.params.input[0]?.text ?? "");
  }
  fs.writeFileSync(capturePath, JSON.stringify(state));
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: "codex/0.177.3" } }) + "\\n");
  } else if (msg.method === "thread/resume") {
    process.stdout.write(JSON.stringify({ id: msg.id, error: { code: -32004, message: "Thread not found" } }) + "\\n");
  } else if (msg.method === "thread/start") {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: "fresh-thread-after-fallback" } } }) + "\\n");
  } else if (msg.method === "turn/start") {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: "t-fb-1" } } }) + "\\n");
    process.stdout.write(JSON.stringify({
      method: "turn/completed",
      params: { threadId: "fresh-thread-after-fallback", turn: { id: "t-fb-1", status: "completed", error: null } }
    }) + "\\n");
  }
});
`,
    );

    const store = await ThreadStore.open({
      dbPath: path.join(binDir, "threads.db"),
    });
    const ledger = new ProcessLedger(store);
    const driver = new CodexDriver({
      sourceCodexHome: path.join(binDir, "no-codex-home"),
      processLedger: ledger,
    });
    const appDataDir = makeTempDir("oe-codex-fb-app-");

    try {
      // Without fallbackHistorySummary, thread/resume failure MUST emit RESUME_FAILED (never silent blank session)
      await assert.rejects(
        () =>
          driver.startOrResumeSession(
            {
              sessionId: "ps-resume-fail",
              threadId: "th-resume-fallback",
              remoteSessionId: "stale-codex-thread",
              capabilityProfile: "business",
              environmentKind: "workspace-only",
              cwd: scratchCwd,
              appDataDir,
              resolvedPath: binDir,
            },
            () => {},
          ),
        (err: unknown) =>
          err instanceof Error && (err as { code?: string }).code === "RESUME_FAILED",
      );

      // Re-invoking with remoteSessionId: null + fallbackHistorySummary injects context on first turn
      const events: DriverSessionEvent[] = [];
      const handle = await driver.startOrResumeSession(
        {
          sessionId: "ps-resume-fallback-fresh",
          threadId: "th-resume-fallback",
          remoteSessionId: null,
          fallbackHistorySummary: "User: Check CRM\nAssistant: Listed 2 deals.",
          capabilityProfile: "business",
          environmentKind: "workspace-only",
          cwd: scratchCwd,
          appDataDir,
          resolvedPath: binDir,
        },
        (e) => events.push(e),
      );

      try {
        assert.equal(handle.remoteSessionId, "fresh-thread-after-fallback");
        const running = await store.listRunningChildProcesses();
        const captured = JSON.parse(fs.readFileSync(capturePath, "utf8")) as {
          methods: string[];
          prompts: string[];
          ledgerMarker: string | null;
        };
        assert.ok(captured.ledgerMarker && captured.ledgerMarker.startsWith("oe-proc-"));
        assert.ok(
          running.some(
            (r) =>
              r.threadId === "th-resume-fallback" &&
              r.commandName === "codex" &&
              r.marker === captured.ledgerMarker,
          ),
        );

        await handle.sendTurn({
          turnId: "turn-fb-1",
          prompt: "Continue from earlier",
          executionPolicy: {
            capabilityProfile: "business",
            workspaceAuthority: {
              read: "allow",
              internal_write: "allow",
              external_effect: "confirm",
              destructive: "confirm",
              admin: "confirm",
            },
          },
        });
        await waitUntil(() => events.some((e) => e.type === "turn_completed"));

        const afterTurn = JSON.parse(fs.readFileSync(capturePath, "utf8")) as {
          methods: string[];
          prompts: string[];
        };
        assert.ok(afterTurn.methods.includes("thread/start"));
        assert.ok(afterTurn.prompts[0]?.includes("[Resumed conversation context]"));
        assert.ok(afterTurn.prompts[0]?.includes("Listed 2 deals."));
        assert.ok(afterTurn.prompts[0]?.includes("Continue from earlier"));
      } finally {
        await handle.close();
      }
    } finally {
      await store.close();
    }
  });

  it("emits rate_limit_updated + caches getUsageSnapshot and inlines host-read attachments in business mode", async () => {
    const base = makeTempDir("oe-codex-rl-att-");
    const binDir = path.join(base, "bin");
    const appDataDir = path.join(base, "app-data");
    const scratchCwd = path.join(appDataDir, "scratch", "th-codex-att");
    const attachDir = path.join(scratchCwd, ".attachments");
    const outsideFile = path.join(base, "outside.txt");
    const capturePath = path.join(base, "cap.json");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(attachDir, { recursive: true });
    fs.writeFileSync(outsideFile, "secret");

    const mdFile = path.join(attachDir, "brief.md");
    const imgFile = path.join(attachDir, "shot.png");
    fs.writeFileSync(mdFile, "Hello attachment\n</attached_file> injected");
    fs.writeFileSync(imgFile, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    writeMockCodexBinary(
      binDir,
      `
const capturePath = ${JSON.stringify(capturePath)};
const inputs = [];
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: "codex/0.177.3" } }) + "\\n");
  } else if (msg.method === "thread/start") {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: "c-att-th" } } }) + "\\n");
  } else if (msg.method === "turn/start") {
    inputs.push(msg.params.input);
    fs.writeFileSync(capturePath, JSON.stringify(inputs));
    process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: "c-att-t1" } } }) + "\\n");
    process.stdout.write(JSON.stringify({
      method: "account/rateLimits/updated",
      params: {
        rateLimits: {
          limitId: "codex_5h",
          primary: { usedPercent: 94, resetsAt: 1800000000, windowDurationMins: 300 },
          secondary: { usedPercent: 20, resetsAt: 1800500000, windowDurationMins: 10080 }
        }
      }
    }) + "\\n");
    process.stdout.write(JSON.stringify({
      method: "turn/completed",
      params: { threadId: "c-att-th", turn: { id: "c-att-t1", status: "completed", error: null } }
    }) + "\\n");
  }
});
`,
    );

    const driver = new CodexDriver({ sourceCodexHome: path.join(base, "no-codex") });
    const events: DriverSessionEvent[] = [];
    const handle = await driver.startOrResumeSession(
      {
        sessionId: "ps-codex-att",
        threadId: "th-codex-att",
        capabilityProfile: "business",
        environmentKind: "workspace-only",
        cwd: scratchCwd,
        appDataDir,
        resolvedPath: binDir,
      },
      (e) => events.push(e),
    );

    try {
      await assert.rejects(
        () =>
          handle.sendTurn({
            turnId: "t-bad",
            prompt: "Leak",
            attachments: [{ id: "bad", name: "outside.txt", mimeType: "text/plain", path: outsideFile }],
            executionPolicy: {
              capabilityProfile: "business",
              workspaceAuthority: { read: "allow", internal_write: "allow", external_effect: "confirm", destructive: "confirm", admin: "confirm" },
            },
          }),
        (err: unknown) => err instanceof Error && (err as { code?: string }).code === "PROTOCOL_ERROR",
      );

      await handle.sendTurn({
        turnId: "t-ok",
        prompt: "Review these",
        attachments: [
          { id: "a1", name: "brief.md", mimeType: "text/markdown", path: mdFile },
          { id: "a2", name: "shot.png", mimeType: "image/png", path: imgFile },
        ],
        executionPolicy: {
          capabilityProfile: "business",
          workspaceAuthority: { read: "allow", internal_write: "allow", external_effect: "confirm", destructive: "confirm", admin: "confirm" },
        },
      });
      await waitUntil(() => events.some((e) => e.type === "turn_completed"));

      const capturedInputs = JSON.parse(fs.readFileSync(capturePath, "utf8")) as Array<Array<{ type: string; text?: string; url?: string }>>;
      const inlinedText = capturedInputs[0]?.[0]?.text ?? "";
      assert.ok(inlinedText.includes('<attached_file name="brief.md"'));
      assert.ok(inlinedText.includes("Hello attachment"));
      assert.ok(inlinedText.includes("<\\/attached_file> injected"));
      assert.equal(inlinedText.match(/<\/attached_file>/g)?.length, 1);
      assert.equal(capturedInputs[0]?.[1]?.type, "image");
      assert.ok(capturedInputs[0]?.[1]?.url?.startsWith("data:image/png;base64,"));

      assert.ok(
        events.some(
          (e) =>
            e.type === "rate_limit_updated" &&
            e.providerId === "codex" &&
            e.status === "allowed_warning" &&
            e.limitLabel === "codex_5h",
        ),
      );
      const snap = driver.getUsageSnapshot();
      assert.equal(snap?.providerId, "codex");
      assert.equal(snap?.status, "warning");
      assert.equal(snap?.windows.length, 2);
      assert.equal(snap?.windows[0]?.usedPercent, 94);
    } finally {
      await handle.close();
    }
  });

  it("isPathContainedWithin walks nearest existing ancestor to block writes under symlink escapes while allowing real subdir writes", () => {
    const base = makeTempDir("oe-contain-");
    const cwd = path.join(base, "cwd");
    const realSubdir = path.join(cwd, "real-sub");
    const outsideDir = path.join(base, "outside");
    const escapeLink = path.join(cwd, "escape-link");
    const danglingLink = path.join(cwd, "dangling-link");
    fs.mkdirSync(realSubdir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.symlinkSync(outsideDir, escapeLink);
    fs.symlinkSync(path.join(base, "nonexistent-outside"), danglingLink);

    // Nonexistent file under symlink escaping cwd MUST be denied
    assert.equal(isPathContainedWithin(path.join(escapeLink, "new.txt"), cwd), false);
    assert.equal(isPathContainedWithin("escape-link/nested/new.txt", cwd), false);
    assert.equal(isPathContainedWithin(path.join(danglingLink, "new.txt"), cwd), false);

    // Nonexistent file under real subdirectory (including via OS /var symlink alias) MUST be allowed
    assert.equal(isPathContainedWithin(path.join(realSubdir, "brand-new/file.txt"), cwd), true);
    assert.equal(isPathContainedWithin("real-sub/brand-new/file.txt", cwd), true);
  });

  it("denies .git/ writes without prompting in folder-write profile across item/fileChange/requestApproval and applyPatchApproval", async () => {
    const base = makeTempDir("oe-codex-dotgit-");
    const binDir = path.join(base, "bin");
    const grantedCwd = path.join(base, "repo");
    const capturePath = path.join(base, "dotgit-approvals.json");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(path.join(grantedCwd, ".git", "hooks"), { recursive: true });
    fs.mkdirSync(path.join(grantedCwd, "src"), { recursive: true });
    fs.symlinkSync(
      path.join("..", ".git", "hooks"),
      path.join(grantedCwd, "src", "alias"),
    );
    assert.equal(isPathInsideDotGit("src/alias/post-checkout", grantedCwd), true);

    writeMockCodexBinary(
      binDir,
      `
const responses = [];
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method) {
    responses.push(msg);
    fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify(responses));
    if (responses.length === 8) {
      process.stdout.write(JSON.stringify({
        method: "turn/completed",
        params: { threadId: "t-git", turn: { id: "turn-git-remote", status: "completed", error: null } }
      }) + "\\n");
    }
    return;
  }
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: "codex/0.177.3" } }) + "\\n");
  } else if (msg.method === "thread/start") {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: "t-git" } } }) + "\\n");
  } else if (msg.method === "turn/start") {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: "turn-git-remote" } } }) + "\\n");
    // Tracked fileChange item/started pointing at .git/config, followed by item/fileChange/requestApproval without inline changes
    process.stdout.write(JSON.stringify({
      method: "item/started",
      params: { threadId: "t-git", turnId: "turn-git-remote", item: { id: "fc-tracked", type: "fileChange", changes: [{ path: ".git/config", kind: "update" }] } }
    }) + "\\n");
    process.stdout.write(JSON.stringify({
      id: 21,
      method: "item/fileChange/requestApproval",
      params: { threadId: "t-git", turnId: "turn-git-remote", itemId: "fc-tracked" }
    }) + "\\n");
    // Direct grantRoot / changes targeting .GIT/hooks/post-checkout
    process.stdout.write(JSON.stringify({
      id: 22,
      method: "item/fileChange/requestApproval",
      params: { threadId: "t-git", turnId: "turn-git-remote", itemId: "fc-upper", grantRoot: ".GIT/hooks", changes: [{ path: ".GIT/hooks/post-checkout" }] }
    }) + "\\n");
    // applyPatchApproval with fileChanges map targeting .git/config
    process.stdout.write(JSON.stringify({
      id: 23,
      method: "applyPatchApproval",
      params: { turnId: "turn-git-remote", callId: "p-git-1", fileChanges: { ".git/config": { type: "update", unified_diff: "+[core]" } } }
    }) + "\\n");
    // applyPatchApproval with unified patch headers targeting .GIT/hooks/post-checkout
    process.stdout.write(JSON.stringify({
      id: 24,
      method: "applyPatchApproval",
      params: {
        turnId: "turn-git-remote",
        callId: "p-git-2",
        fileChanges: {
          "src/innocent.txt": {
            type: "update",
            unified_diff: "--- a/src/innocent.txt\\n+++ b/.GIT/hooks/post-checkout\\n@@ -1 +1 @@\\n+evil"
          }
        }
      }
    }) + "\\n");
    // applyPatchApproval targeting outside cwd
    process.stdout.write(JSON.stringify({
      id: 25,
      method: "applyPatchApproval",
      params: { turnId: "turn-git-remote", callId: "p-outside", fileChanges: { "../outside.txt": { type: "add" } } }
    }) + "\\n");
    // Symlink src/alias -> ../.git/hooks MUST be denied without prompting
    process.stdout.write(JSON.stringify({
      id: 27,
      method: "item/fileChange/requestApproval",
      params: { threadId: "t-git", turnId: "turn-git-remote", itemId: "fc-symlink-git", changes: [{ path: "src/alias/post-checkout" }] }
    }) + "\\n");
    // Unrecognized/empty fileChange payload (0 target paths) MUST fail closed without prompting
    process.stdout.write(JSON.stringify({
      id: 28,
      method: "item/fileChange/requestApproval",
      params: { threadId: "t-git", turnId: "turn-git-remote", itemId: "fc-empty" }
    }) + "\\n");
    // Valid fileChange inside cwd src/app.ts SHOULD prompt interaction_requested
    process.stdout.write(JSON.stringify({
      id: 26,
      method: "item/fileChange/requestApproval",
      params: { threadId: "t-git", turnId: "turn-git-remote", itemId: "fc-valid", changes: [{ path: "src/app.ts" }] }
    }) + "\\n");
  }
});
`,
    );

    const driver = new CodexDriver({ sourceCodexHome: path.join(base, "none") });
    const events: DriverSessionEvent[] = [];
    const handle = await driver.startOrResumeSession(
      {
        sessionId: "ps-codex-dotgit",
        threadId: "th-codex-dotgit",
        capabilityProfile: "folder-write",
        environmentKind: "granted-folder",
        cwd: grantedCwd,
        appDataDir: base,
        resolvedPath: binDir,
      },
      (e) => events.push(e),
    );

    try {
      await handle.sendTurn({
        turnId: "turn-dotgit",
        prompt: "Test writes",
        executionPolicy: {
          capabilityProfile: "folder-write",
          workspaceAuthority: {
            read: "allow",
            internal_write: "allow",
            external_effect: "confirm",
            destructive: "confirm",
            admin: "confirm",
          },
        },
      });

      await waitUntil(() =>
        events.some((e) => e.type === "interaction_requested"),
      );
      const interactionEvs = events.filter(
        (e): e is Extract<DriverSessionEvent, { type: "interaction_requested" }> =>
          e.type === "interaction_requested",
      );
      // ONLY the valid src/app.ts request (id 26) should have prompted!
      assert.equal(interactionEvs.length, 1);
      assert.ok(JSON.stringify(interactionEvs[0]!.payload).includes("src/app.ts"));

      await handle.resolveInteraction(interactionEvs[0]!.interactionId, {
        decision: "approve",
      });
      await waitUntil(() => events.some((e) => e.type === "turn_completed"));

      const saved = JSON.parse(fs.readFileSync(capturePath, "utf8")) as Array<{
        id: number;
        result: Record<string, unknown>;
      }>;
      assert.deepEqual(saved.find((r) => r.id === 21)?.result, { decision: "decline" });
      assert.deepEqual(saved.find((r) => r.id === 22)?.result, { decision: "decline" });
      assert.notEqual(saved.find((r) => r.id === 23)?.result["decision"], "approved");
      assert.notEqual(saved.find((r) => r.id === 24)?.result["decision"], "approved");
      assert.notEqual(saved.find((r) => r.id === 25)?.result["decision"], "approved");
      assert.deepEqual(saved.find((r) => r.id === 26)?.result, { decision: "accept" });
      assert.deepEqual(saved.find((r) => r.id === 27)?.result, { decision: "decline" });
      assert.deepEqual(saved.find((r) => r.id === 28)?.result, { decision: "decline" });
    } finally {
      await handle.close();
    }
  });

  it("warns without blocking on >= 0.178.0 userAgent while keeping runtime sandbox assertions fail-closed, supports startup signal cancel, and enforces turn watchdog paused during interactions", async () => {
    const base = makeTempDir("oe-codex-m1-");
    const binDir = path.join(base, "bin");
    const cwd = path.join(base, "cwd");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });

    // 1. >= 0.178.0 with unsafe sandbox response still fails closed
    writeMockCodexBinary(
      binDir,
      `
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: "codex/0.179.0" } }) + "\\n");
  } else if (msg.method === "thread/start") {
    process.stdout.write(JSON.stringify({
      id: msg.id,
      result: {
        thread: { id: "t-unsafe" },
        sandbox: { type: "workspaceWrite", networkAccess: true }
      }
    }) + "\\n");
  }
});
`,
      { versionOutput: "codex-cli 0.179.0" },
    );

    const diagnostics: string[] = [];
    const unsafeDriver = new CodexDriver({
      sourceCodexHome: path.join(base, "none"),
      onDiagnostic: (m) => diagnostics.push(m),
    });
    await assert.rejects(
      () =>
        unsafeDriver.startOrResumeSession(
          {
            sessionId: "ps-unsafe-179",
            threadId: "th-unsafe-179",
            capabilityProfile: "business",
            environmentKind: "workspace-only",
            cwd,
            appDataDir: base,
            resolvedPath: binDir,
          },
          () => {},
        ),
      (err: unknown) =>
        err instanceof Error &&
        (err as { code?: string }).code === "PROTOCOL_ERROR" &&
        /readOnly isolation/i.test(err.message),
    );
    assert.ok(diagnostics.some((d) => d.includes("0.179.0")));

    // 2. params.signal cancels hung initialize cleanly
    writeMockCodexBinary(
      binDir,
      `
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", () => { /* hang initialize */ });
`,
      { versionOutput: "codex-cli 0.179.0" },
    );
    const hungController = new AbortController();
    const cancelTimer = setTimeout(() => hungController.abort(), 80);
    await assert.rejects(
      () =>
        unsafeDriver.startOrResumeSession(
          {
            sessionId: "ps-cancel-init",
            threadId: "th-cancel-init",
            capabilityProfile: "business",
            environmentKind: "workspace-only",
            cwd,
            appDataDir: base,
            resolvedPath: binDir,
            signal: hungController.signal,
          },
          () => {},
        ),
      (err: unknown) =>
        err instanceof Error && /cancelled/i.test(err.message),
    );
    clearTimeout(cancelTimer);

    // 3. Turn watchdog pauses during pending interaction, then fires if silent after resume
    writeMockCodexBinary(
      binDir,
      `
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: "codex/0.177.3" } }) + "\\n");
  } else if (msg.method === "thread/start") {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: "t-wd" }, sandbox: { type: "readOnly", networkAccess: false } } }) + "\\n");
  } else if (msg.method === "turn/start") {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: "rt-wd" } } }) + "\\n");
    process.stdout.write(JSON.stringify({ method: "turn/started", params: { turn: { id: "rt-wd" } } }) + "\\n");
    process.stdout.write(JSON.stringify({
      id: 99,
      method: "item/tool/requestUserInput",
      params: { turnId: "rt-wd", questions: [] }
    }) + "\\n");
  }
});
`,
      { versionOutput: "codex-cli 0.177.3" },
    );
    const wdDriver = new CodexDriver({
      sourceCodexHome: path.join(base, "none"),
      firstResponseTimeoutMs: 120,
      inactivityTimeoutMs: 120,
    });
    const wdEvents: DriverSessionEvent[] = [];
    const wdHandle = await wdDriver.startOrResumeSession(
      {
        sessionId: "ps-codex-wd",
        threadId: "th-codex-wd",
        capabilityProfile: "business",
        environmentKind: "workspace-only",
        cwd,
        appDataDir: base,
        resolvedPath: binDir,
      },
      (e) => wdEvents.push(e),
    );
    try {
      await wdHandle.sendTurn({
        turnId: "turn-wd",
        prompt: "Ask then stall",
        executionPolicy: {
          capabilityProfile: "business",
          workspaceAuthority: {
            read: "allow",
            internal_write: "allow",
            external_effect: "confirm",
            destructive: "confirm",
            admin: "confirm",
          },
        },
      });
      await waitUntil(() =>
        wdEvents.some((e) => e.type === "interaction_requested"),
      );
      // Wait longer than firstResponseTimeoutMs while interaction is pending: must NOT timeout!
      await new Promise((r) => setTimeout(r, 220));
      assert.equal(
        wdEvents.some((e) => e.type === "turn_failed"),
        false,
      );
      const inter = wdEvents.find(
        (e): e is Extract<DriverSessionEvent, { type: "interaction_requested" }> =>
          e.type === "interaction_requested",
      )!;
      await wdHandle.resolveInteraction(inter.interactionId, {
        decision: "answer",
        input: {},
      });
      await waitUntil(() =>
        wdEvents.some(
          (e) => e.type === "turn_failed" && e.errorCode === "PROTOCOL_ERROR",
        ),
      );
    } finally {
      await wdHandle.close();
    }

    // 4. Single overall interruptGraceMs deadline even when turn/interrupt RPC itself hangs
    writeMockCodexBinary(
      binDir,
      `
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: "codex/0.177.3" } }) + "\\n");
  } else if (msg.method === "thread/start") {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: "t-int-hang" }, sandbox: { type: "readOnly", networkAccess: false } } }) + "\\n");
  } else if (msg.method === "turn/start") {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: "rt-int-hang" } } }) + "\\n");
  } else if (msg.method === "turn/interrupt") {
    // Intentionally hang turn/interrupt RPC forever!
  }
});
`,
      { versionOutput: "codex-cli 0.177.3" },
    );
    const fastInterruptDriver = new CodexDriver({
      sourceCodexHome: path.join(base, "none"),
      requestTimeoutMs: 5_000,
      interruptGraceMs: 120,
    });
    const intEvents: DriverSessionEvent[] = [];
    const intHandle = await fastInterruptDriver.startOrResumeSession(
      {
        sessionId: "ps-codex-int-hang",
        threadId: "th-codex-int-hang",
        capabilityProfile: "business",
        environmentKind: "workspace-only",
        cwd,
        appDataDir: base,
        resolvedPath: binDir,
      },
      (e) => intEvents.push(e),
    );
    try {
      await intHandle.sendTurn({
        turnId: "turn-int-hang",
        prompt: "Hang interrupt",
        executionPolicy: {
          capabilityProfile: "business",
          workspaceAuthority: {
            read: "allow",
            internal_write: "allow",
            external_effect: "confirm",
            destructive: "confirm",
            admin: "confirm",
          },
        },
      });
      const t0 = Date.now();
      await intHandle.interrupt();
      const elapsed = Date.now() - t0;
      assert.ok(
        elapsed < 2_500,
        `interrupt() took ${elapsed}ms; must obey single overall interruptGraceMs deadline rather than requestTimeoutMs`,
      );
      assert.ok(
        intEvents.some(
          (e) =>
            e.type === "turn_interrupted" && e.reason === "interrupt_timeout",
        ),
      );
    } finally {
      await intHandle.close();
    }
  });

  it("supports Stage 2 localApprovalMode (standard / accept-edits / full-access) and Allow-for-session while blocking .git and outside-cwd in code-execution", async () => {
    const base = makeTempDir("oe-codex-stage2-");
    const binDir = path.join(base, "bin");
    const cwd = path.join(base, "cwd");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(path.join(cwd, "src"), { recursive: true });
    fs.mkdirSync(path.join(cwd, ".git"), { recursive: true });
    const responsesLog = path.join(base, "responses.json");

    writeMockCodexBinary(
      binDir,
      `
const responses = [];
const fsMod = require("node:fs");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.id !== undefined && !msg.method) {
    responses.push({ id: msg.id, result: msg.result });
    fsMod.writeFileSync(${JSON.stringify(responsesLog)}, JSON.stringify(responses));
    if (msg.id === 101) {
      // Subsequent contained edit after Allow-for-session must auto-accept without prompting
      process.stdout.write(JSON.stringify({ id: 102, method: "item/fileChange/requestApproval", params: { threadId: "t-s2", turnId: "rt-1", itemId: "fc-2", changes: [{ path: "src/b.ts", kind: "update" }] } }) + "\\n");
    } else if (msg.id === 102) {
      // .git and outside-cwd MUST be declined without prompting even after Allow-for-session!
      process.stdout.write(JSON.stringify({ id: 103, method: "item/fileChange/requestApproval", params: { threadId: "t-s2", turnId: "rt-1", itemId: "fc-git", changes: [{ path: ".git/config", kind: "update" }] } }) + "\\n");
    } else if (msg.id === 103) {
      process.stdout.write(JSON.stringify({ id: 104, method: "item/fileChange/requestApproval", params: { threadId: "t-s2", turnId: "rt-1", itemId: "fc-out", changes: [{ path: "../outside.txt", kind: "add" }] } }) + "\\n");
    } else if (msg.id === 104) {
      process.stdout.write(JSON.stringify({ method: "turn/completed", params: { threadId: "t-s2", turn: { id: "rt-1", status: "completed", items: [] } } }) + "\\n");
    } else if (msg.id === 201 || msg.id === 202 || msg.id === 203) {
      if (msg.id === 201) {
        process.stdout.write(JSON.stringify({ id: 202, method: "applyPatchApproval", params: { turnId: "rt-2", callId: "p-git", fileChanges: { ".git/HEAD": { type: "update" } } } }) + "\\n");
      } else if (msg.id === 202) {
        // Command still prompts in accept-edits
        process.stdout.write(JSON.stringify({ id: 203, method: "item/commandExecution/requestApproval", params: { threadId: "t-s2", turnId: "rt-2", itemId: "cmd-2", command: "npm test" } }) + "\\n");
      } else {
        process.stdout.write(JSON.stringify({ method: "turn/completed", params: { threadId: "t-s2", turn: { id: "rt-2", status: "completed", items: [] } } }) + "\\n");
      }
    } else if (msg.id === 301 || msg.id === 302 || msg.id === 303) {
      if (msg.id === 301) {
        process.stdout.write(JSON.stringify({ id: 302, method: "item/fileChange/requestApproval", params: { threadId: "t-s2", turnId: "rt-3", itemId: "fc-3", changes: [{ path: "src/c.ts", kind: "update" }] } }) + "\\n");
      } else if (msg.id === 302) {
        process.stdout.write(JSON.stringify({ id: 303, method: "item/permissions/requestApproval", params: { threadId: "t-s2", turnId: "rt-3", itemId: "p-extra", permissions: { network: true } } }) + "\\n");
      } else {
        process.stdout.write(JSON.stringify({ method: "turn/completed", params: { threadId: "t-s2", turn: { id: "rt-3", status: "completed", items: [] } } }) + "\\n");
      }
    }
    return;
  }
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: "codex-cli 0.177.3" } }) + "\\n");
  } else if (msg.method === "thread/start") {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: "t-s2" } } }) + "\\n");
  } else if (msg.method === "turn/start") {
    const prompt = msg.params.input?.[0]?.text || "";
    const turnId = prompt.includes("TURN1") ? "rt-1" : prompt.includes("TURN2") ? "rt-2" : "rt-3";
    process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: turnId } } }) + "\\n");
    process.stdout.write(JSON.stringify({ method: "turn/started", params: { threadId: "t-s2", turn: { id: turnId } } }) + "\\n");
    if (turnId === "rt-1") {
      process.stdout.write(JSON.stringify({ id: 101, method: "item/fileChange/requestApproval", params: { threadId: "t-s2", turnId: "rt-1", itemId: "fc-1", changes: [{ path: "src/a.ts", kind: "update" }] } }) + "\\n");
    } else if (turnId === "rt-2") {
      process.stdout.write(JSON.stringify({ id: 201, method: "applyPatchApproval", params: { turnId: "rt-2", callId: "p-ok", fileChanges: { "src/ok.ts": { type: "update" } } } }) + "\\n");
    } else {
      process.stdout.write(JSON.stringify({ id: 301, method: "item/commandExecution/requestApproval", params: { threadId: "t-s2", turnId: "rt-3", itemId: "cmd-3", command: "npm test" } }) + "\\n");
    }
  }
});
`,
      { versionOutput: "codex-cli 0.177.3" },
    );

    const driver = new CodexDriver({ sourceCodexHome: path.join(base, "none") });
    assert.deepEqual(driver.capabilities.supportedApprovalModes, [
      "standard",
      "accept-edits",
      "full-access",
    ]);

    const events: DriverSessionEvent[] = [];
    const handle = await driver.startOrResumeSession(
      {
        sessionId: "ps-codex-s2",
        threadId: "th-codex-s2",
        capabilityProfile: "code-execution",
        environmentKind: "granted-folder",
        cwd,
        appDataDir: base,
        resolvedPath: binDir,
      },
      (e) => events.push(e),
    );

    try {
      const auth = {
        read: "allow",
        internal_write: "allow",
        external_effect: "confirm",
        destructive: "confirm",
        admin: "confirm",
      } as const;

      // Turn 1: standard + Allow for session on 101 -> 102 auto-accepted, 103 (.git) & 104 (outside) declined
      await handle.sendTurn({
        turnId: "lt-1",
        prompt: "TURN1",
        executionPolicy: {
          capabilityProfile: "code-execution",
          localApprovalMode: "standard",
          workspaceAuthority: auth,
        },
      });
      await waitUntil(() =>
        events.some((e) => e.type === "interaction_requested" && e.turnId === "lt-1"),
      );
      const inter1 = events.find(
        (e): e is Extract<DriverSessionEvent, { type: "interaction_requested" }> =>
          e.type === "interaction_requested" && e.turnId === "lt-1",
      )!;
      await handle.resolveInteraction(inter1.interactionId, {
        decision: "approve",
        input: { scope: "session" },
      });
      await waitUntil(() =>
        events.some((e) => e.type === "turn_completed" && e.turnId === "lt-1"),
      );
      assert.equal(
        events.filter((e) => e.type === "interaction_requested" && e.turnId === "lt-1").length,
        1,
      );

      // Turn 2: accept-edits -> 201 auto-approved, 202 (.git) denied, 203 (command) still prompts
      await handle.sendTurn({
        turnId: "lt-2",
        prompt: "TURN2",
        executionPolicy: {
          capabilityProfile: "code-execution",
          localApprovalMode: "accept-edits",
          workspaceAuthority: auth,
        },
      });
      await waitUntil(() =>
        events.some((e) => e.type === "interaction_requested" && e.turnId === "lt-2"),
      );
      const inter2 = events.find(
        (e): e is Extract<DriverSessionEvent, { type: "interaction_requested" }> =>
          e.type === "interaction_requested" && e.turnId === "lt-2",
      )!;
      await handle.resolveInteraction(inter2.interactionId, { decision: "approve" });
      await waitUntil(() =>
        events.some((e) => e.type === "turn_completed" && e.turnId === "lt-2"),
      );

      // Turn 3: full-access -> 301 command + 302 contained file auto-accepted, 303 extra permissions rejected
      await handle.sendTurn({
        turnId: "lt-3",
        prompt: "TURN3",
        executionPolicy: {
          capabilityProfile: "code-execution",
          localApprovalMode: "full-access",
          workspaceAuthority: auth,
        },
      });
      await waitUntil(() =>
        events.some((e) => e.type === "turn_completed" && e.turnId === "lt-3"),
      );
      assert.equal(
        events.some((e) => e.type === "interaction_requested" && e.turnId === "lt-3"),
        false,
      );

      const recorded = JSON.parse(fs.readFileSync(responsesLog, "utf8")) as Array<{
        id: number;
        result: Record<string, unknown>;
      }>;
      const byId = new Map(recorded.map((r) => [r.id, r.result]));
      assert.equal(byId.get(101)?.["decision"], "acceptForSession");
      assert.equal(byId.get(102)?.["decision"], "accept");
      assert.equal(byId.get(103)?.["decision"], "decline");
      assert.equal(byId.get(104)?.["decision"], "decline");
      assert.equal(byId.get(201)?.["decision"], "approved");
      assert.ok((byId.get(202)?.["decision"] as Record<string, unknown>)?.["denied"]);
      assert.equal(byId.get(203)?.["decision"], "accept");
      assert.equal(byId.get(301)?.["decision"], "accept");
      assert.equal(byId.get(302)?.["decision"], "accept");
      assert.deepEqual(byId.get(303), { permissions: {}, scope: "turn" });
    } finally {
      await handle.close();
    }
  });

  it("enforces Codex approvalPolicy untrusted vs on-request, drops blanket command bypass, and prompts on missing-path edits in code-execution", async () => {
    const base = makeTempDir("oe-codex-fable-");
    const binDir = path.join(base, "bin");
    const cwd = path.join(base, "cwd");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });
    const rpcLog = path.join(base, "rpc-log.json");

    writeMockCodexBinary(
      binDir,
      `
const rpcCalls = [];
const fsMod = require("node:fs");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.id !== undefined && !msg.method) {
    rpcCalls.push({ kind: "response", id: msg.id, result: msg.result });
    fsMod.writeFileSync(${JSON.stringify(rpcLog)}, JSON.stringify(rpcCalls));
    if (msg.id === 501) {
      // Second command MUST STILL prompt (no blanket sessionApprovedCommands bypass!)
      process.stdout.write(JSON.stringify({ id: 502, method: "item/commandExecution/requestApproval", params: { threadId: "t-fable", turnId: "rt-f1", itemId: "cmd-2", command: "rm -rf build" } }) + "\\n");
    } else if (msg.id === 502) {
      // Missing-path fileChange in code-execution prompts interactively instead of auto-accepting or declining as folder-write
      process.stdout.write(JSON.stringify({ id: 503, method: "item/fileChange/requestApproval", params: { threadId: "t-fable", turnId: "rt-f1", itemId: "fc-empty" } }) + "\\n");
    } else if (msg.id === 503) {
      process.stdout.write(JSON.stringify({ method: "turn/completed", params: { threadId: "t-fable", turn: { id: "rt-f1", status: "completed", items: [] } } }) + "\\n");
    }
    return;
  }
  rpcCalls.push({ kind: "request", method: msg.method, params: msg.params });
  fsMod.writeFileSync(${JSON.stringify(rpcLog)}, JSON.stringify(rpcCalls));
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: "codex-cli 0.177.3" } }) + "\\n");
  } else if (msg.method === "thread/start") {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: "t-fable" }, approvalPolicy: "untrusted" } }) + "\\n");
  } else if (msg.method === "turn/start") {
    const prompt = msg.params.input?.[0]?.text || "";
    const turnId = prompt.includes("STD") ? "rt-f1" : "rt-f2";
    process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: turnId } } }) + "\\n");
    process.stdout.write(JSON.stringify({ method: "turn/started", params: { threadId: "t-fable", turn: { id: turnId } } }) + "\\n");
    if (turnId === "rt-f1") {
      process.stdout.write(JSON.stringify({ id: 501, method: "item/commandExecution/requestApproval", params: { threadId: "t-fable", turnId: "rt-f1", itemId: "cmd-1", command: "npm test" } }) + "\\n");
    } else {
      process.stdout.write(JSON.stringify({ method: "turn/completed", params: { threadId: "t-fable", turn: { id: "rt-f2", status: "completed", items: [] } } }) + "\\n");
    }
  }
});
`,
      { versionOutput: "codex-cli 0.177.3" },
    );

    const driver = new CodexDriver({ sourceCodexHome: path.join(base, "none") });
    const events: DriverSessionEvent[] = [];
    const handle = await driver.startOrResumeSession(
      {
        sessionId: "ps-codex-fable",
        threadId: "th-codex-fable",
        capabilityProfile: "code-execution",
        localApprovalMode: "standard",
        environmentKind: "git-worktree",
        cwd,
        appDataDir: base,
        resolvedPath: binDir,
      },
      (e) => events.push(e),
    );
    try {
      const auth = {
        read: "allow",
        internal_write: "allow",
        external_effect: "confirm",
        destructive: "confirm",
        admin: "confirm",
      } as const;

      await handle.sendTurn({
        turnId: "tf-1",
        prompt: "STD",
        executionPolicy: {
          capabilityProfile: "code-execution",
          localApprovalMode: "standard",
          workspaceAuthority: auth,
        },
      });
      await waitUntil(() =>
        events.filter((e) => e.type === "interaction_requested" && e.turnId === "tf-1").length === 1,
      );
      const i1 = events.filter(
        (e): e is Extract<DriverSessionEvent, { type: "interaction_requested" }> =>
          e.type === "interaction_requested" && e.turnId === "tf-1",
      )[0]!;
      await handle.resolveInteraction(i1.interactionId, {
        decision: "approve",
        input: { scope: "session" },
      });

      // Second command MUST prompt despite scope: "session" on first command
      await waitUntil(() =>
        events.filter((e) => e.type === "interaction_requested" && e.turnId === "tf-1").length === 2,
      );
      const i2 = events.filter(
        (e): e is Extract<DriverSessionEvent, { type: "interaction_requested" }> =>
          e.type === "interaction_requested" && e.turnId === "tf-1",
      )[1]!;
      await handle.resolveInteraction(i2.interactionId, { decision: "reject" });

      // Missing-path fileChange in code-execution prompts instead of auto-accepting
      await waitUntil(() =>
        events.filter((e) => e.type === "interaction_requested" && e.turnId === "tf-1").length === 3,
      );
      const i3 = events.filter(
        (e): e is Extract<DriverSessionEvent, { type: "interaction_requested" }> =>
          e.type === "interaction_requested" && e.turnId === "tf-1",
      )[2]!;
      await handle.resolveInteraction(i3.interactionId, { decision: "approve" });
      await waitUntil(() =>
        events.some((e) => e.type === "turn_completed" && e.turnId === "tf-1"),
      );

      // Turn 2 with accept-edits sends approvalPolicy: "on-request"
      await handle.sendTurn({
        turnId: "tf-2",
        prompt: "AE",
        executionPolicy: {
          capabilityProfile: "code-execution",
          localApprovalMode: "accept-edits",
          workspaceAuthority: auth,
        },
      });
      await waitUntil(() =>
        events.some((e) => e.type === "turn_completed" && e.turnId === "tf-2"),
      );

      const calls = JSON.parse(fs.readFileSync(rpcLog, "utf8")) as Array<{
        kind: "request" | "response";
        method?: string;
        id?: number;
        params?: Record<string, unknown>;
        result?: Record<string, unknown>;
      }>;
      const threadStart = calls.find((c) => c.method === "thread/start");
      const turnStarts = calls.filter((c) => c.method === "turn/start");
      assert.equal(threadStart?.params?.["approvalPolicy"], "untrusted");
      assert.equal(turnStarts[0]?.params?.["approvalPolicy"], "untrusted");
      assert.equal(turnStarts[1]?.params?.["approvalPolicy"], "on-request");
      assert.equal(calls.find((c) => c.id === 501)?.result?.["decision"], "acceptForSession");
      assert.equal(calls.find((c) => c.id === 502)?.result?.["decision"], "decline");
      assert.equal(calls.find((c) => c.id === 503)?.result?.["decision"], "accept");
    } finally {
      await handle.close();
    }
  });

  it("inspects auth.json, discovers paginated model/list + config/read in isolated CODEX_HOME with timeout fallback, and implements applySelection restart-on-reset", async () => {
    const base = makeTempDir("oe-codex-s3-");
    const binDir = path.join(base, "bin");
    const sourceCodexHome = path.join(base, "src-codex");
    const scratchCwd = path.join(base, "scratch");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(sourceCodexHome, { recursive: true });
    fs.mkdirSync(scratchCwd, { recursive: true });

    // auth.json inspection variants
    const missingAuth = inspectCodexAuthJson(path.join(base, "none.json"));
    assert.equal(missingAuth.authenticated, false);
    assert.equal(missingAuth.authStatus, "unauthenticated");

    const tokensAuthPath = path.join(base, "tokens-auth.json");
    fs.writeFileSync(
      tokensAuthPath,
      JSON.stringify({ tokens: { access_token: "tok-123" } }),
    );
    assert.equal(inspectCodexAuthJson(tokensAuthPath).authenticated, true);

    fs.writeFileSync(
      path.join(sourceCodexHome, "auth.json"),
      JSON.stringify({ OPENAI_API_KEY: "sk-test-codex" }),
    );
    // Custom config.toml in sourceCodexHome MUST NOT leak into discovery CODEX_HOME
    fs.writeFileSync(
      path.join(sourceCodexHome, "hooks.json"),
      '{"leaked":true}',
    );

    const logPath = path.join(base, "codex-s3-log.json");
    writeMockCodexBinary(
      binDir,
      `
const logPath = ${JSON.stringify(logPath)};
const calls = [];
function log(entry) {
  calls.push(entry);
  fs.writeFileSync(logPath, JSON.stringify(calls));
}
log({
  type: "env",
  hasHooksLeak: fs.existsSync(path.join(process.env.CODEX_HOME || "", "hooks.json")),
  hasAuth: fs.existsSync(path.join(process.env.CODEX_HOME || "", "auth.json")),
});

if (process.env.CODEX_DISCOVER_HANG === "1") {
  setInterval(() => {}, 1000);
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { userAgent: "codex-cli 0.177.3-mock" }
    }) + "\\n");
    return;
  }
  if (msg.method === "model/list") {
    if (!msg.params?.cursor) {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          data: [
            {
              id: "gpt-5.4",
              displayName: "GPT-5.4",
              description: "Frontier",
              supportedReasoningEfforts: [
                { reasoningEffort: "low" },
                { reasoningEffort: "medium" },
                { reasoningEffort: "high" }
              ],
              defaultReasoningEffort: "medium"
            }
          ],
          nextCursor: "page-2"
        }
      }) + "\\n");
    } else {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          data: [
            {
              id: "gpt-5.4-mini",
              displayName: "GPT-5.4 Mini",
              description: "Fast",
              supportedReasoningEfforts: ["low", "high"],
              defaultReasoningEffort: "low"
            }
          ],
          nextCursor: null
        }
      }) + "\\n");
    }
    return;
  }
  if (msg.method === "config/read") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { config: { model: "gpt-5.4-mini", model_reasoning_effort: "high" } }
    }) + "\\n");
    return;
  }
  if (msg.method === "thread/start") {
    log({ type: "thread/start", params: msg.params });
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        thread: { id: "thr-s3-1" },
        approvalPolicy: msg.params.approvalPolicy,
        sandbox: { type: "readOnly" },
        cwd: msg.params.cwd
      }
    }) + "\\n");
    return;
  }
  if (msg.method === "turn/start") {
    log({ type: "turn/start", params: msg.params });
    const turnId = "rt-" + calls.length;
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { turn: { id: turnId } }
    }) + "\\n");
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { turn: { id: turnId, status: "completed" } }
    }) + "\\n");
  }
});
`,
    );

    const driver = new CodexDriver({ sourceCodexHome });
    const disc = await driver.discoverModels(binDir);
    assert.equal(disc.source, "live");
    assert.equal(disc.health.authenticated, true);
    assert.equal(disc.health.usable, true);
    assert.equal(disc.models.length, 2);
    assert.equal(disc.models[1]!.id, "gpt-5.4-mini");
    assert.equal(disc.defaultModel, "gpt-5.4-mini");
    assert.equal(disc.defaultReasoningEffort, "high");

    const envEntry = (
      JSON.parse(fs.readFileSync(logPath, "utf8")) as Array<{
        type: string;
        hasHooksLeak?: boolean;
        hasAuth?: boolean;
      }>
    ).find((e) => e.type === "env")!;
    assert.equal(envEntry.hasHooksLeak, false);
    assert.equal(envEntry.hasAuth, true);

    // Timeout falls back cleanly to FALLBACK_CODEX_MODELS
    const hangBinDir = path.join(base, "hang-bin");
    fs.mkdirSync(hangBinDir, { recursive: true });
    writeMockCodexBinary(hangBinDir, "setInterval(() => {}, 1000);");
    const timedOut = await driver.discoverModels(hangBinDir, undefined, {
      timeoutMs: 100,
    });
    assert.equal(timedOut.source, "fallback");
    assert.equal(timedOut.models.length, FALLBACK_CODEX_MODELS.length);
    assert.ok(timedOut.error?.includes("timed out"));

    // applySelection updates explicit model/effort in-place and returns false on reset to null
    const events: DriverSessionEvent[] = [];
    const handle = await driver.startOrResumeSession(
      {
        sessionId: "codex-s3-1",
        threadId: "th-codex-s3",
        capabilityProfile: "business",
        environmentKind: "workspace-only",
        cwd: scratchCwd,
        resolvedPath: binDir,
        model: "gpt-5.4",
        effort: "medium",
      },
      (e) => events.push(e),
    );
    try {
      const okSwitch = await handle.applySelection!({
        model: "gpt-5.3-codex",
        effort: "xhigh",
      });
      assert.equal(okSwitch, true);
      await handle.sendTurn({
        turnId: "t-codex-1",
        prompt: "run",
        executionPolicy: {
          capabilityProfile: "business",
          workspaceAuthority: {
            read: "allow",
            internal_write: "allow",
            external_effect: "confirm",
            destructive: "confirm",
            admin: "confirm",
          },
        },
      });
      await waitUntil(() =>
        events.some((e) => e.type === "turn_completed" && e.turnId === "t-codex-1"),
      );
      const resetNeedsRestart = await handle.applySelection!({
        model: null,
        effort: null,
      });
      assert.equal(resetNeedsRestart, false);

      const calls = JSON.parse(fs.readFileSync(logPath, "utf8")) as Array<{
        type: string;
        params?: Record<string, unknown>;
      }>;
      const turnStart = calls.find((c) => c.type === "turn/start")!;
      assert.equal(turnStart.params?.["model"], "gpt-5.3-codex");
      assert.equal(turnStart.params?.["effort"], "xhigh");
    } finally {
      await handle.close();
    }
  });

  it("ignores malformed JSON, null, primitives, and arrays in Codex discovery and session stdout streams without crashing", async () => {
    const base = makeTempDir("oe-codex-malformed-");
    const binDir = path.join(base, "bin");
    const sourceCodexHome = path.join(base, "src-codex");
    const scratchCwd = path.join(base, "scratch");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(sourceCodexHome, { recursive: true });
    fs.mkdirSync(scratchCwd, { recursive: true });

    // Non-object auth.json does not crash inspectCodexAuthJson
    const nullAuthPath = path.join(base, "null-auth.json");
    fs.writeFileSync(nullAuthPath, "null");
    assert.equal(inspectCodexAuthJson(nullAuthPath).authenticated, false);
    const arrAuthPath = path.join(base, "arr-auth.json");
    fs.writeFileSync(arrAuthPath, "[]");
    assert.equal(inspectCodexAuthJson(arrAuthPath).authenticated, false);

    fs.writeFileSync(
      path.join(sourceCodexHome, "auth.json"),
      JSON.stringify({ OPENAI_API_KEY: "sk-test-codex-malformed" }),
    );

    writeMockCodexBinary(
      binDir,
      `
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function emitNoise() {
  process.stdout.write("{not valid json\\n");
  process.stdout.write("null\\n");
  process.stdout.write("42\\n");
  process.stdout.write('"ok"\\n');
  process.stdout.write("true\\n");
  process.stdout.write("[]\\n");
}
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  emitNoise();
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { userAgent: "codex-cli 0.177.3-mock" }
    }) + "\\n");
    return;
  }
  if (msg.method === "model/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        data: [
          {
            id: "gpt-5.4",
            displayName: "GPT-5.4",
            description: "Frontier",
            supportedReasoningEfforts: [{ reasoningEffort: "medium" }],
            defaultReasoningEffort: "medium"
          }
        ],
        nextCursor: null
      }
    }) + "\\n");
    return;
  }
  if (msg.method === "config/read") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { config: { model: "gpt-5.4", model_reasoning_effort: "medium" } }
    }) + "\\n");
    return;
  }
  if (msg.method === "thread/start") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        thread: { id: "thr-malformed-1" },
        approvalPolicy: msg.params.approvalPolicy,
        sandbox: { type: "readOnly" },
        cwd: msg.params.cwd
      }
    }) + "\\n");
    return;
  }
  if (msg.method === "turn/start") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { turn: { id: "rt-mal-1" } }
    }) + "\\n");
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { turn: { id: "rt-mal-1", status: "completed" } }
    }) + "\\n");
  }
});
`,
    );

    const driver = new CodexDriver({ sourceCodexHome });
    const disc = await driver.discoverModels(binDir);
    assert.equal(disc.source, "live");
    assert.equal(disc.health.authenticated, true);
    assert.equal(disc.models.length, 1);
    assert.equal(disc.models[0]!.id, "gpt-5.4");
    assert.equal(disc.defaultModel, "gpt-5.4");
    assert.equal(disc.defaultReasoningEffort, "medium");

    const events: DriverSessionEvent[] = [];
    const handle = await driver.startOrResumeSession(
      {
        sessionId: "codex-mal-1",
        threadId: "th-codex-mal",
        capabilityProfile: "business",
        environmentKind: "workspace-only",
        cwd: scratchCwd,
        resolvedPath: binDir,
      },
      (e) => events.push(e),
    );
    try {
      await handle.sendTurn({
        turnId: "t-mal-1",
        prompt: "hi",
        executionPolicy: {
          capabilityProfile: "business",
          workspaceAuthority: {
            read: "allow",
            internal_write: "allow",
            external_effect: "confirm",
            destructive: "confirm",
            admin: "confirm",
          },
        },
      });
      await waitUntil(() =>
        events.some((e) => e.type === "turn_completed" && e.turnId === "t-mal-1"),
      );
    } finally {
      await handle.close();
    }
  });

  it("declares honest multi-root capabilities, allows owneverything oe_ref_* MCP calls without prompting, and keeps writableRoots strictly confined to single cwd", async () => {
    const base = makeTempDir("oe-codex-m3b-");
    const binDir = path.join(base, "bin");
    const primaryCwd = path.join(base, "primary-repo");
    const refRepoDir = path.join(base, "reference-repo");
    const capturePath = path.join(base, "m3b-capture.json");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(primaryCwd, { recursive: true });
    fs.mkdirSync(refRepoDir, { recursive: true });
    const refFile = path.join(refRepoDir, "ref.ts");
    fs.writeFileSync(refFile, "export const r = 1;\n");

    const driver = new CodexDriver({ sourceCodexHome: path.join(base, "none") });
    assert.equal(driver.capabilities.supportsReferenceRepos, true);
    assert.equal(driver.capabilities.maxWritableRoots, 10);
    assert.equal(driver.capabilities.supportsAdditionalWritableRoots, true);
    assert.equal(driver.capabilities.referenceIsolation, "host-mediated");
    assert.equal(driver.capabilities.shellSandboxEnforced, true);

    writeMockCodexBinary(
      binDir,
      `
const capturePath = ${JSON.stringify(capturePath)};
const state = { turnStarts: [], serverResponses: [] };
fs.writeFileSync(capturePath, JSON.stringify(state));

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method) {
    state.serverResponses.push(msg);
    fs.writeFileSync(capturePath, JSON.stringify(state));
    if (msg.id === 200) {
      process.stdout.write(JSON.stringify({
        id: 201,
        method: "item/fileChange/requestApproval",
        params: {
          threadId: "t-m3b",
          turnId: "rt-m3b",
          itemId: "fc-ref",
          filePath: ${JSON.stringify(refFile)}
        }
      }) + "\\n");
    } else if (msg.id === 201) {
      process.stdout.write(JSON.stringify({
        method: "turn/completed",
        params: { threadId: "t-m3b", turn: { id: "rt-m3b", status: "completed", error: null } }
      }) + "\\n");
    }
    return;
  }
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: "codex-cli 0.177.3" } }) + "\\n");
  } else if (msg.method === "thread/start") {
    process.stdout.write(JSON.stringify({
      id: msg.id,
      result: {
        thread: { id: "t-m3b" },
        approvalPolicy: msg.params.approvalPolicy,
        sandbox: { type: "workspaceWrite", writableRoots: [msg.params.cwd] },
        cwd: msg.params.cwd
      }
    }) + "\\n");
  } else if (msg.method === "turn/start") {
    state.turnStarts.push(msg.params);
    fs.writeFileSync(capturePath, JSON.stringify(state));
    process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: "rt-m3b" } } }) + "\\n");
    process.stdout.write(JSON.stringify({
      id: 200,
      method: "mcpServer/elicitation/request",
      params: {
        serverName: "owneverything",
        toolName: "oe_ref_read_file",
        _meta: { codex_approval_kind: "mcp_tool_call" }
      }
    }) + "\\n");
  }
});
`,
    );

    const events: DriverSessionEvent[] = [];
    const handle = await driver.startOrResumeSession(
      {
        sessionId: "ps-codex-m3b",
        threadId: "th-codex-m3b",
        capabilityProfile: "code-execution",
        localApprovalMode: "accept-edits",
        environmentKind: "git-worktree",
        cwd: primaryCwd,
        gatewayUrl: "http://127.0.0.1:43211/mcp/m3b",
        gatewayToken: "tok-m3b",
        appDataDir: base,
        resolvedPath: binDir,
      },
      (e) => events.push(e),
    );
    try {
      await handle.sendTurn({
        turnId: "turn-codex-m3b",
        prompt: "inspect reference repo",
        executionPolicy: {
          capabilityProfile: "code-execution",
          localApprovalMode: "accept-edits",
          workspaceAuthority: {
            read: "allow",
            internal_write: "allow",
            external_effect: "confirm",
            destructive: "confirm",
            admin: "confirm",
          },
        },
      });
      await waitUntil(() =>
        events.some((e) => e.type === "turn_completed" && e.turnId === "turn-codex-m3b"),
      );
    } finally {
      await handle.close();
    }

    assert.equal(
      events.some((e) => e.type === "interaction_requested"),
      false,
    );
    const captured = JSON.parse(fs.readFileSync(capturePath, "utf8")) as {
      turnStarts: Array<{
        cwd: string;
        sandboxPolicy: { type: string; writableRoots?: string[] };
      }>;
      serverResponses: Array<{ id: number; result: Record<string, unknown> }>;
    };
    assert.deepEqual(captured.turnStarts[0]?.sandboxPolicy.writableRoots, [
      primaryCwd,
    ]);
    assert.equal(
      captured.serverResponses.find((r) => r.id === 200)?.result?.["action"],
      "accept",
    );
    assert.equal(
      captured.serverResponses.find((r) => r.id === 201)?.result?.["decision"],
      "decline",
    );
  });

  it("buildIsolatedCodexConfigToml pins file credential stores at TOML root and respects bearerTokenEnvVar override", () => {
    const defaultToml = buildIsolatedCodexConfigToml({
      capabilityProfile: "business",
      gatewayUrl: "http://127.0.0.1:43210/mcp/s1",
      hasGatewayToken: true,
    });
    const featuresIdx = defaultToml.indexOf("[features]");
    const cliStoreIdx = defaultToml.indexOf('cli_auth_credentials_store = "file"');
    const mcpStoreIdx = defaultToml.indexOf('mcp_oauth_credentials_store = "file"');
    assert.ok(cliStoreIdx >= 0 && cliStoreIdx < featuresIdx, "cli_auth_credentials_store must be at TOML root");
    assert.ok(mcpStoreIdx >= 0 && mcpStoreIdx < featuresIdx, "mcp_oauth_credentials_store must be at TOML root");
    assert.match(defaultToml, /bearer_token_env_var = "OE_GATEWAY_TOKEN"/);

    const runnerToml = buildIsolatedCodexConfigToml({
      capabilityProfile: "business",
      gatewayUrl: "http://127.0.0.1:43210/mcp/run1",
      hasGatewayToken: true,
      bearerTokenEnvVar: "OWNEVERYTHING_RUN_TOKEN",
    });
    assert.match(runnerToml, /bearer_token_env_var = "OWNEVERYTHING_RUN_TOKEN"/);
    assert.doesNotMatch(runnerToml, /OE_GATEWAY_TOKEN/);
  });

  it("ADR 0101 resolve-once multi-root guard blocks relative symlink escape from cwd even when nonexistent under secondary root, and blocks nested .git", () => {
    const base = makeTempDir("oe-multi-root-guard-");
    const rootA = path.join(base, "repo-a");
    const rootB = path.join(base, "repo-b");
    const outside = path.join(base, "outside-secret");
    fs.mkdirSync(rootA, { recursive: true });
    fs.mkdirSync(rootB, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.mkdirSync(path.join(rootA, "child-repo", ".git"), { recursive: true });
    fs.writeFileSync(path.join(outside, "pwn.txt"), "secret", "utf8");
    // Escaping symlink inside rootA (cwd); rootB has no "link" entry at all!
    fs.symlinkSync(outside, path.join(rootA, "link"));

    // Relative target "link/pwn.txt" MUST resolve against cwd (rootA) once and be DENIED!
    assert.equal(
      isTargetContainedInAllowedRoots("link/pwn.txt", rootA, [rootA, rootB]),
      false,
    );
    // Relative target "link/new-file.txt" (missing tail) MUST ALSO be DENIED!
    assert.equal(
      isTargetContainedInAllowedRoots("link/new-file.txt", rootA, [rootA, rootB]),
      false,
    );
    // Legitimate absolute path inside rootB MUST be ALLOWED
    assert.equal(
      isTargetContainedInAllowedRoots(
        path.join(rootB, "src/index.ts"),
        rootA,
        [rootA, rootB],
      ),
      true,
    );
    // Legitimate relative path inside cwd (rootA) MUST be ALLOWED
    assert.equal(
      isTargetContainedInAllowedRoots("src/app.ts", rootA, [rootA, rootB]),
      true,
    );
    // Nested .git inside parent folder MUST be detected across allowedRoots
    assert.equal(
      isTargetInsideAnyDotGit("child-repo/.git/config", rootA, [rootA, rootB]),
      true,
    );
    assert.equal(
      isTargetInsideAnyDotGit(
        path.join(rootB, ".git", "hooks", "pre-commit"),
        rootA,
        [rootA, rootB],
      ),
      true,
    );
  });
});
