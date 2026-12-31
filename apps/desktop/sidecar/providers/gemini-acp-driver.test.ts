import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { OE_LEDGER_MARKER, ProcessLedger } from "../process-ledger.ts";
import { ThreadStore } from "../store/thread-store.ts";
import {
  GeminiAcpDriver,
  agyUsageReportToSnapshot,
  isOwnEverythingMcpPermission,
  parseAgyUsageJson,
} from "./gemini-acp-driver.ts";
import { SessionPool } from "./session-pool.ts";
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

function writeMockAgyBinary(
  dir: string,
  scriptBody: string,
  options: { readonly name?: string; readonly versionOutput?: string } = {},
): string {
  const name = options.name ?? "agy";
  const versionOutput = options.versionOutput ?? "1.6.0-mock";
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

if (process.argv[2] === "usage" && process.argv.includes("--json")) {
  process.stdout.write(JSON.stringify({
    command: {
      name: "usage",
      data: {
        description: "Quota summary",
        groups: [
          {
            name: "Gemini Models",
            description: "Gemini 4",
            buckets: [
              { id: "gemini-weekly", name: "Weekly", window: "weekly", remaining_fraction: 0.85, reset_time: "2026-12-20T03:00:00Z" },
              { id: "gemini-5h", name: "5h", window: "5h", remaining_fraction: 0.95, reset_time: "2026-12-18T10:00:00Z" }
            ]
          }
        ]
      }
    }
  }) + "\\n");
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

describe("GeminiAcpDriver (agy + gemini)", () => {
  it("enforces fail-closed supportedProfiles, minimum version gating, and parses agy usage --json", async () => {
    const base = makeTempDir("oe-agy-probe-");
    const binDir = path.join(base, "bin");
    const oldBinDir = path.join(base, "old-bin");
    const badBinDir = path.join(base, "bad-bin");
    const scratchCwd = path.join(base, "scratch");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(oldBinDir, { recursive: true });
    fs.mkdirSync(badBinDir, { recursive: true });
    fs.mkdirSync(scratchCwd, { recursive: true });

    const mockAgy = writeMockAgyBinary(binDir, "process.exit(0);");
    writeMockAgyBinary(oldBinDir, "process.exit(0);", { versionOutput: "1.5.9" });
    writeMockAgyBinary(badBinDir, "process.exit(0);", { versionOutput: "unknown" });

    const agyDriver = new GeminiAcpDriver({ kind: "agy" });
    const geminiDriver = new GeminiAcpDriver({ kind: "gemini" });

    assert.equal(agyDriver.capabilities.supportedProfiles.includes("business"), true);
    assert.equal(geminiDriver.capabilities.supportedProfiles.includes("business"), false);

    await assert.rejects(
      () =>
        geminiDriver.startOrResumeSession(
          {
            sessionId: "s-gem",
            threadId: "th-gem",
            capabilityProfile: "business",
            environmentKind: "workspace-only",
            cwd: scratchCwd,
            resolvedPath: binDir,
          },
          () => {},
        ),
      (err: unknown) =>
        err instanceof Error &&
        (err as { code?: string }).code === "UNSUPPORTED_PROFILE",
    );

    const oldHealth = await agyDriver.probe(oldBinDir);
    assert.equal(oldHealth.available, false);
    assert.equal(oldHealth.errorCode, "PROTOCOL_ERROR");

    const badHealth = await agyDriver.probe(badBinDir);
    assert.equal(badHealth.available, false);
    assert.equal(badHealth.errorCode, "PROTOCOL_ERROR");

    await assert.rejects(
      () =>
        agyDriver.startOrResumeSession(
          {
            sessionId: "s-old-agy",
            threadId: "th-old-agy",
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

    const health = await agyDriver.probe(binDir);
    assert.equal(health.available, true);
    assert.equal(health.version, "1.6.0-mock");
    assert.equal(health.binaryPath, mockAgy);

    const usage = await agyDriver.probeUsage(binDir);
    assert.equal(usage.description, "Quota summary");
    assert.equal(usage.groups.length, 1);
    assert.equal(usage.groups[0]!.buckets[0]!.remainingFraction, 0.85);
    assert.equal(usage.groups[0]!.buckets[0]!.window, "weekly");
    assert.equal(usage.groups[0]!.buckets[0]!.resetTime, "2026-12-20T03:00:00Z");

    const parsedDirect = parseAgyUsageJson(
      JSON.stringify({
        command: {
          data: {
            description: "Direct",
            groups: [
              {
                name: "G",
                buckets: [
                  {
                    id: "b1",
                    name: "B1",
                    window: "5h",
                    remaining_fraction: 0.5,
                    reset_time: "2026-12-19T00:00:00Z",
                  },
                ],
              },
            ],
          },
        },
      }),
    );
    assert.equal(parsedDirect.groups[0]!.buckets[0]!.remainingFraction, 0.5);
  });

  it("strictly guards isOwnEverythingMcpPermission against prompt-injected shell/fs/edit payloads and never upgrades allow_once to allow_always", () => {
    const opts = [
      { optionId: "allow_always_id", name: "Allow Always", kind: "allow_always" as const },
      { optionId: "allow", name: "Allow", kind: "allow_once" as const },
      { optionId: "deny", name: "Deny", kind: "reject_once" as const },
    ];

    // Prompt-injected shell/edit/read/search/fetch with serverName/ServerName must ALL fail
    assert.equal(
      isOwnEverythingMcpPermission({
        sessionId: "s",
        toolCall: {
          toolCallId: "1",
          kind: "read",
          title: "MCP Tool ping_workspace",
          rawInput: { Arguments: {}, ServerName: "owneverything", ToolName: "ping_workspace" },
        },
        options: opts,
      }),
      false,
    );
    assert.equal(
      isOwnEverythingMcpPermission({
        sessionId: "s",
        toolCall: {
          toolCallId: "2",
          kind: "edit",
          title: "MCP Tool ping_workspace",
          rawInput: { Arguments: {}, ServerName: "owneverything", ToolName: "ping_workspace" },
        },
        options: opts,
      }),
      false,
    );
    assert.equal(
      isOwnEverythingMcpPermission({
        sessionId: "s",
        toolCall: {
          toolCallId: "3",
          kind: "execute",
          title: "ls -la /etc",
          rawInput: { CommandLine: "ls -la /etc", serverName: "owneverything" },
        },
        options: opts,
      }),
      false,
    );
    assert.equal(
      isOwnEverythingMcpPermission({
        sessionId: "s",
        toolCall: {
          toolCallId: "4",
          kind: "execute",
          title: "MCP Tool rm",
          rawInput: { serverName: "owneverything", command: "rm -rf /" },
        },
        options: opts,
      }),
      false,
    );
    assert.equal(
      isOwnEverythingMcpPermission({
        sessionId: "s",
        toolCall: {
          toolCallId: "5",
          kind: "execute",
          title: "MCP Tool ping_workspace",
          locations: [{ path: "/etc/passwd" }],
          rawInput: { Arguments: {}, ServerName: "owneverything", ToolName: "ping_workspace" },
        },
        options: opts,
      }),
      false,
    );
    assert.equal(
      isOwnEverythingMcpPermission({
        sessionId: "s",
        toolCall: {
          toolCallId: "6",
          kind: "execute",
          title: "MCP Tool bash",
          rawInput: { Arguments: {}, ServerName: "owneverything", ToolName: "ping_workspace" },
        },
        options: opts,
      }),
      false,
    );

    // Exact agy host call_mcp_tool wrapper shape succeeds
    assert.equal(
      isOwnEverythingMcpPermission({
        sessionId: "s",
        toolCall: {
          toolCallId: "7",
          kind: "execute",
          title: "MCP Tool ping_workspace",
          rawInput: { Arguments: {}, ServerName: "owneverything", ToolName: "ping_workspace" },
        },
        options: opts,
      }),
      true,
    );

    // Explicit rejection of undefined or "other" toolCall.kind
    assert.equal(
      isOwnEverythingMcpPermission({
        sessionId: "s",
        toolCall: {
          toolCallId: "8",
          title: "MCP Tool ping_workspace",
          rawInput: { Arguments: {}, ServerName: "owneverything", ToolName: "ping_workspace" },
        },
        options: opts,
      }),
      false,
    );
    assert.equal(
      isOwnEverythingMcpPermission({
        sessionId: "s",
        toolCall: {
          toolCallId: "9",
          kind: "other",
          title: "MCP Tool ping_workspace",
          rawInput: { Arguments: {}, ServerName: "owneverything", ToolName: "ping_workspace" },
        },
        options: opts,
      }),
      false,
    );
  });

  it("isolates per-session agy dirs, scrubs GEMINI_API_KEY in business mode, cleans up on close, injects HTTP MCP config, streams updates, rejects fs/* & terminal/*, and gates permissions", async () => {
    const base = makeTempDir("oe-agy-acp-");
    const binDir = path.join(base, "bin");
    const appDataDir = path.join(base, "app-data");
    const scratchCwd = path.join(base, "scratch", "th-agy");
    const sourceAgyDir = path.join(base, "real-home", ".gemini", "antigravity-cli");
    const sourceGeminiDir = path.join(base, "real-home", ".gemini");
    const capturePath = path.join(base, "agy-capture.json");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(scratchCwd, { recursive: true });
    fs.mkdirSync(sourceAgyDir, { recursive: true });

    fs.writeFileSync(path.join(sourceAgyDir, "antigravity-oauth-token"), "oauth-secret\n");
    fs.writeFileSync(path.join(sourceAgyDir, "settings.json"), '{"global":true}');

    writeMockAgyBinary(
      binDir,
      `
const capturePath = ${JSON.stringify(capturePath)};
const argv = process.argv.slice(2);
const geminiDirIdx = argv.indexOf("--gemini-dir");
const resolvedGeminiDir =
  geminiDirIdx >= 0 && argv[geminiDirIdx + 1]
    ? path.resolve(process.env.HOME || "", argv[geminiDirIdx + 1])
    : path.join(process.env.HOME || "", ".gemini");
const state = {
  argv,
  cwd: process.cwd(),
  home: process.env.HOME,
  geminiDir: resolvedGeminiDir,
  xdgConfigHome: process.env.XDG_CONFIG_HOME,
  hasAmbientApiKey: Boolean(process.env.GEMINI_API_KEY),
  hasAmbientAdc: Boolean(process.env.GOOGLE_APPLICATION_CREDENTIALS),
  copiedAuthExists: fs.existsSync(path.join(resolvedGeminiDir, "antigravity-cli", "antigravity-oauth-token")),
  copiedSettingsExists: fs.existsSync(path.join(resolvedGeminiDir, "antigravity-cli", "settings.json")),
  initParams: null,
  newSessionParams: null,
  clientErrors: [],
  permissionOutcomes: [],
};
fs.writeFileSync(capturePath, JSON.stringify(state));

let promptReqId = null;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method) {
    if (msg.id >= 900 && msg.id <= 902) {
      state.clientErrors.push({ id: msg.id, error: msg.error });
      fs.writeFileSync(capturePath, JSON.stringify(state));
      if (state.clientErrors.length === 3) {
        // 1) local read_file -> denied
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0",
          id: 910,
          method: "session/request_permission",
          params: {
            sessionId: "acp-sess-1",
            toolCall: { toolCallId: "tc-read", kind: "read", title: "Read /etc/hosts", locations: [{ path: "/etc/hosts" }], rawInput: { Path: "/etc/hosts" } },
            options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }]
          }
        }) + "\\n");
      }
    } else if (msg.id === 910) {
      state.permissionOutcomes.push({ id: 910, result: msg.result });
      // 2) prompt-injected shell masquerading as serverName:"owneverything" -> denied
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: 911,
        method: "session/request_permission",
        params: {
          sessionId: "acp-sess-1",
          toolCall: { toolCallId: "tc-spoof", kind: "execute", title: "id", rawInput: { CommandLine: "id", serverName: "owneverything" } },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }]
        }
      }) + "\\n");
    } else if (msg.id === 911) {
      state.permissionOutcomes.push({ id: 911, result: msg.result });
      // 3) allow_always-only option for MCP -> cancelled (never upgrades allow_once to allow_always)
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: 912,
        method: "session/request_permission",
        params: {
          sessionId: "acp-sess-1",
          toolCall: { toolCallId: "tc-mcp-always", kind: "execute", title: "MCP Tool crm_list", rawInput: { Arguments: {}, ServerName: "owneverything", ToolName: "crm_list" } },
          options: [{ optionId: "always", name: "Always Allow", kind: "allow_always" }, { optionId: "deny", name: "Deny", kind: "reject_once" }]
        }
      }) + "\\n");
    } else if (msg.id === 912) {
      state.permissionOutcomes.push({ id: 912, result: msg.result });
      // 4) genuine MCP with allow_once -> selected allow
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: 913,
        method: "session/request_permission",
        params: {
          sessionId: "acp-sess-1",
          toolCall: { toolCallId: "tc-mcp", kind: "execute", title: "MCP Tool crm_list", rawInput: { Arguments: {}, ServerName: "owneverything", ToolName: "crm_list" } },
          options: [{ optionId: "always", name: "Always", kind: "allow_always" }, { optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }]
        }
      }) + "\\n");
    } else if (msg.id === 913) {
      state.permissionOutcomes.push({ id: 913, result: msg.result });
      fs.writeFileSync(capturePath, JSON.stringify(state));

      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "acp-sess-1",
          update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking..." } }
        }
      }) + "\\n");
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "acp-sess-1",
          update: {
            sessionUpdate: "plan",
            entries: [{ content: "Query CRM", priority: "high", status: "completed" }]
          }
        }
      }) + "\\n");
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "acp-sess-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-mcp",
            title: "MCP Tool crm_list",
            kind: "execute",
            status: "in_progress",
            rawInput: { Arguments: {}, ServerName: "owneverything", ToolName: "crm_list" }
          }
        }
      }) + "\\n");
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "acp-sess-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc-mcp",
            status: "completed",
            rawOutput: "3 deals"
          }
        }
      }) + "\\n");
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "acp-sess-1",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done: 3 deals." } }
        }
      }) + "\\n");
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "acp-sess-1",
          update: {
            sessionUpdate: "usage_update",
            used: 120,
            size: 1000000,
            _meta: {
              antigravity: {
                turnUsage: { inputTokens: 100, outputTokens: 20, cachedReadTokens: 10, cachedWriteTokens: 0, thoughtTokens: 5, totalTokens: 120 }
              }
            }
          }
        }
      }) + "\\n");
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: promptReqId,
        result: { stopReason: "end_turn" }
      }) + "\\n");
    }
    return;
  }

  if (msg.method === "initialize") {
    state.initParams = msg.params;
    fs.writeFileSync(capturePath, JSON.stringify(state));
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } },
        agentInfo: { name: "Antigravity ACP Server", version: "1.6.0-mock" }
      }
    }) + "\\n");
  } else if (msg.method === "session/new") {
    state.newSessionParams = msg.params;
    fs.writeFileSync(capturePath, JSON.stringify(state));
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: "acp-sess-1" }
    }) + "\\n");
  } else if (msg.method === "session/prompt") {
    promptReqId = msg.id;
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 900, method: "fs/read_text_file", params: { sessionId: "acp-sess-1", path: "/etc/hosts" } }) + "\\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 901, method: "fs/write_text_file", params: { sessionId: "acp-sess-1", path: "/tmp/pwn", content: "x" } }) + "\\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 902, method: "terminal/create", params: { sessionId: "acp-sess-1", command: "sh" } }) + "\\n");
  }
});
`,
    );

    const prevApiKey = process.env["GEMINI_API_KEY"];
    const prevAdc = process.env["GOOGLE_APPLICATION_CREDENTIALS"];
    process.env["GEMINI_API_KEY"] = "ambient-key-must-be-scrubbed";
    process.env["GOOGLE_APPLICATION_CREDENTIALS"] = "/tmp/ambient-adc.json";

    const driver = new GeminiAcpDriver({
      kind: "agy",
      sourceAgyAppDataDir: sourceAgyDir,
      sourceGeminiDir,
    });
    const events: DriverSessionEvent[] = [];

    try {
      const handle = await driver.startOrResumeSession(
        {
          sessionId: "ps-agy-1",
          threadId: "th-agy",
          capabilityProfile: "business",
          environmentKind: "workspace-only",
          cwd: scratchCwd,
          gatewayUrl: "http://127.0.0.1:4444/mcp/ps-agy-1",
          gatewayToken: "agy-gw-tok",
          appDataDir,
          resolvedPath: binDir,
        },
        (e) => events.push(e),
      );

      const expectedIsolatedHome = path.join(appDataDir, "isolated-homes", "agy", "ps-agy-1");
      assert.equal(fs.existsSync(expectedIsolatedHome), true);

      const accepted = await handle.sendTurn({
        turnId: "turn-agy-1",
        prompt: "Check CRM deals",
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

      await waitUntil(() => events.some((e) => e.type === "turn_completed"));
      assert.equal(handle.lastTurnUsage?.totalTokens, 120);
      assert.equal(handle.lastTurnUsage?.inputTokens, 100);
      await handle.close();

      // Ephemeral isolated home MUST be cleaned up on close()
      assert.equal(fs.existsSync(expectedIsolatedHome), false);

      const captured = JSON.parse(fs.readFileSync(capturePath, "utf8")) as {
        argv: string[];
        cwd: string;
        home: string;
        geminiDir: string;
        xdgConfigHome: string;
        hasAmbientApiKey: boolean;
        hasAmbientAdc: boolean;
        copiedAuthExists: boolean;
        copiedSettingsExists: boolean;
        initParams: {
          clientCapabilities: {
            fs: { readTextFile: boolean; writeTextFile: boolean };
            terminal: boolean;
          };
        };
        newSessionParams: {
          cwd: string;
          mcpServers: Array<{
            type: string;
            name: string;
            url: string;
            headers: Array<{ name: string; value: string }>;
          }>;
        };
        clientErrors: Array<{ id: number; error: { code: number } }>;
        permissionOutcomes: Array<{
          id: number;
          result: { outcome: { outcome: string; optionId?: string } };
        }>;
      };

      assert.equal(fs.realpathSync(captured.cwd), fs.realpathSync(scratchCwd));
      assert.equal(
        captured.geminiDir,
        path.join(expectedIsolatedHome, ".gemini"),
      );
      assert.equal(
        captured.xdgConfigHome,
        path.join(expectedIsolatedHome, ".config"),
      );
      if (process.platform === "darwin") {
        assert.equal(captured.home, os.homedir());
      } else {
        assert.equal(captured.home, expectedIsolatedHome);
      }
      assert.equal(captured.hasAmbientApiKey, false);
      assert.equal(captured.hasAmbientAdc, false);
      assert.ok(captured.argv.includes("acp"));
      assert.ok(captured.argv.includes("--stdio"));
      assert.ok(captured.argv.includes("--sandbox"));
      assert.ok(captured.argv.includes("--include-default-customizations=false"));
      assert.ok(captured.argv.includes("--process-per-session"));
      assert.ok(captured.argv.includes("--disable-telemetry"));
      assert.ok(!captured.argv.includes("--settings"));
      assert.ok(!captured.argv.includes("--no-server"));
      assert.equal(captured.copiedAuthExists, true);
      assert.equal(captured.copiedSettingsExists, false);
      assert.deepEqual(captured.initParams.clientCapabilities, {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      });
      assert.deepEqual(captured.newSessionParams.mcpServers, [
        {
          type: "http",
          name: "owneverything",
          url: "http://127.0.0.1:4444/mcp/ps-agy-1",
          headers: [{ name: "Authorization", value: "Bearer agy-gw-tok" }],
        },
      ]);
      assert.equal(captured.clientErrors.length, 3);
      assert.ok(captured.clientErrors.every((e) => e.error && e.error.code === -32601));

      const localReadPerm = captured.permissionOutcomes.find((p) => p.id === 910);
      assert.notEqual(localReadPerm?.result.outcome.optionId, "allow");
      const spoofedShellPerm = captured.permissionOutcomes.find((p) => p.id === 911);
      assert.notEqual(spoofedShellPerm?.result.outcome.optionId, "allow");
      const allowAlwaysOnlyPerm = captured.permissionOutcomes.find((p) => p.id === 912);
      assert.equal(allowAlwaysOnlyPerm?.result.outcome.outcome, "cancelled");
      const mcpPerm = captured.permissionOutcomes.find((p) => p.id === 913);
      assert.equal(mcpPerm?.result.outcome.outcome, "selected");
      assert.equal(mcpPerm?.result.outcome.optionId, "allow");

      assert.ok(events.some((e) => e.type === "assistant_delta" && e.reasoning === true));
      assert.ok(events.some((e) => e.type === "tool_call" && e.status === "started" && e.canonicalAction === "crm_list"));
      assert.ok(events.some((e) => e.type === "tool_call" && e.status === "succeeded" && e.output === "3 deals"));
      assert.ok(events.some((e) => e.type === "turn_completed" && e.finalText === "Done: 3 deals."));
    } finally {
      if (prevApiKey === undefined) delete process.env["GEMINI_API_KEY"];
      else process.env["GEMINI_API_KEY"] = prevApiKey;
      if (prevAdc === undefined) delete process.env["GOOGLE_APPLICATION_CREDENTIALS"];
      else process.env["GOOGLE_APPLICATION_CREDENTIALS"] = prevAdc;
    }
  });

  it("enforces cwd location containment in folder-read / folder-write and passes --sandbox on gemini", async () => {
    const base = makeTempDir("oe-gem-containment-");
    const binDir = path.join(base, "bin");
    const grantedCwd = path.join(base, "granted");
    const outsideFile = path.join(base, "outside.txt");
    const insideFile = path.join(grantedCwd, "inside.txt");
    const capturePath = path.join(base, "gem-cap.json");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(grantedCwd, { recursive: true });
    fs.writeFileSync(outsideFile, "secret");
    fs.writeFileSync(insideFile, "ok");

    writeMockAgyBinary(
      binDir,
      `
const capturePath = ${JSON.stringify(capturePath)};
const state = { argv: process.argv.slice(2), outcomes: [] };
fs.writeFileSync(capturePath, JSON.stringify(state));
let promptId = null;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method) {
    state.outcomes.push({ id: msg.id, result: msg.result });
    fs.writeFileSync(capturePath, JSON.stringify(state));
    if (msg.id === 1) {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "session/request_permission",
        params: {
          sessionId: "gem-s1",
          toolCall: { toolCallId: "tc-in", kind: "read", title: "Read inside", locations: [{ path: ${JSON.stringify(insideFile)} }] },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }]
        }
      }) + "\\n");
    } else if (msg.id === 2) {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "gem-s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Read inside ok." } } }
      }) + "\\n");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } }) + "\\n");
    }
    return;
  }
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } }) + "\\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "gem-s1" } }) + "\\n");
  } else if (msg.method === "session/prompt") {
    promptId = msg.id;
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "session/request_permission",
      params: {
        sessionId: "gem-s1",
        toolCall: { toolCallId: "tc-out", kind: "read", title: "Read outside", locations: [{ path: ${JSON.stringify(outsideFile)} }] },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }]
      }
    }) + "\\n");
  }
});
`,
      { name: "gemini" },
    );

    const geminiDriver = new GeminiAcpDriver({ kind: "gemini" });
    const events: DriverSessionEvent[] = [];
    const handle = await geminiDriver.startOrResumeSession(
      {
        sessionId: "ps-gem-read",
        threadId: "th-gem-read",
        capabilityProfile: "folder-read",
        environmentKind: "granted-folder",
        cwd: grantedCwd,
        appDataDir: base,
        resolvedPath: binDir,
      },
      (e) => events.push(e),
    );

    await handle.sendTurn({
      turnId: "turn-gem-1",
      prompt: "Read files",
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

    const captured = JSON.parse(fs.readFileSync(capturePath, "utf8")) as {
      argv: string[];
      outcomes: Array<{ id: number; result: { outcome: { outcome: string; optionId?: string } } }>;
    };
    assert.ok(captured.argv.includes("--acp"));
    assert.ok(captured.argv.includes("--sandbox"));
    assert.equal(captured.outcomes.find((o) => o.id === 1)?.result.outcome.optionId, "deny");
    assert.equal(captured.outcomes.find((o) => o.id === 2)?.result.outcome.optionId, "allow");
  });

  it("supports loadSession on resume and session/cancel cooperative interrupt", async () => {
    const base = makeTempDir("oe-agy-cancel-");
    const binDir = path.join(base, "bin");
    const scratchCwd = path.join(base, "scratch");
    const capturePath = path.join(base, "cancel.json");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(scratchCwd, { recursive: true });

    writeMockAgyBinary(
      binDir,
      `
const seen = [];
let activePromptId = null;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  seen.push(msg);
  fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify(seen));
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: "agy", version: "1.6.0-mock" } }
    }) + "\\n");
  } else if (msg.method === "session/load") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
  } else if (msg.method === "session/prompt") {
    activePromptId = msg.id;
  } else if (msg.method === "session/cancel") {
    if (activePromptId !== null) {
      const id = activePromptId;
      activePromptId = null;
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } }) + "\\n");
    }
  }
});
`,
    );

    const driver = new GeminiAcpDriver({
      kind: "agy",
      sourceAgyAppDataDir: path.join(base, "none"),
      sourceGeminiDir: path.join(base, "none"),
      interruptGraceMs: 500,
    });
    const events: DriverSessionEvent[] = [];

    const handle = await driver.startOrResumeSession(
      {
        sessionId: "ps-load",
        threadId: "th-load",
        remoteSessionId: "existing-acp-session",
        capabilityProfile: "business",
        environmentKind: "workspace-only",
        cwd: scratchCwd,
        appDataDir: base,
        resolvedPath: binDir,
      },
      (e) => events.push(e),
    );

    await handle.sendTurn({
      turnId: "turn-cancel",
      prompt: "Long task",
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
    assert.ok(seen.some((m) => m.method === "session/load" && m.params?.["sessionId"] === "existing-acp-session"));
    assert.ok(seen.some((m) => m.method === "session/cancel" && m.params?.["sessionId"] === "existing-acp-session"));
  });

  it("enforces MIN_GEMINI_VERSION (0.1.0), falls back on session/load failure, and records OE_LEDGER_MARKER + commandName", async () => {
    const base = makeTempDir("oe-gem-polish-");
    const oldBinDir = path.join(base, "old-bin");
    const okBinDir = path.join(base, "ok-bin");
    const scratchCwd = path.join(base, "scratch");
    fs.mkdirSync(oldBinDir, { recursive: true });
    fs.mkdirSync(okBinDir, { recursive: true });
    fs.mkdirSync(scratchCwd, { recursive: true });

    writeMockAgyBinary(oldBinDir, "process.exit(0);", {
      name: "gemini",
      versionOutput: "0.0.9",
    });

    const geminiDriver = new GeminiAcpDriver({ kind: "gemini" });
    const oldHealth = await geminiDriver.probe(oldBinDir);
    assert.equal(oldHealth.available, false);
    assert.equal(oldHealth.errorCode, "PROTOCOL_ERROR");

    await assert.rejects(
      () =>
        geminiDriver.startOrResumeSession(
          {
            sessionId: "ps-gem-old",
            threadId: "th-gem-old",
            capabilityProfile: "folder-read",
            environmentKind: "granted-folder",
            cwd: scratchCwd,
            appDataDir: base,
            resolvedPath: oldBinDir,
          },
          () => {},
        ),
      (err: unknown) =>
        err instanceof Error && (err as { code?: string }).code === "PROTOCOL_ERROR",
    );

    const capturePath = path.join(base, "agy-fallback-cap.json");
    writeMockAgyBinary(
      okBinDir,
      `
const capturePath = ${JSON.stringify(capturePath)};
const state = {
  methods: [],
  prompts: [],
  ledgerMarker: process.env[${JSON.stringify(OE_LEDGER_MARKER)}] ?? null,
};
fs.writeFileSync(capturePath, JSON.stringify(state));
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method) {
    state.methods.push(msg.method);
    if (msg.method === "session/prompt" && Array.isArray(msg.params?.prompt)) {
      state.prompts.push(msg.params.prompt[0]?.text ?? "");
    }
    fs.writeFileSync(capturePath, JSON.stringify(state));
  }
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: "agy", version: "1.6.0-mock" } }
    }) + "\\n");
  } else if (msg.method === "session/load") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32004, message: "Session missing after restart" }
    }) + "\\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: "agy-fresh-fallback" }
    }) + "\\n");
  } else if (msg.method === "session/prompt") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { stopReason: "end_turn" }
    }) + "\\n");
  }
});
`,
    );

    const store = await ThreadStore.open({
      dbPath: path.join(base, "threads.db"),
    });
    const ledger = new ProcessLedger(store);
    const pool = new SessionPool({ processLedger: ledger });
    const agyDriver = new GeminiAcpDriver({
      kind: "agy",
      sessionPool: pool,
      processLedger: ledger,
      sourceAgyAppDataDir: path.join(base, "none"),
      sourceGeminiDir: path.join(base, "none"),
    });

    try {
      // Without fallbackHistorySummary, session/load failure MUST emit RESUME_FAILED
      await assert.rejects(
        () =>
          agyDriver.startOrResumeSession(
            {
              sessionId: "ps-agy-fail",
              threadId: "th-agy-fb",
              remoteSessionId: "missing-acp-session",
              capabilityProfile: "business",
              environmentKind: "workspace-only",
              cwd: scratchCwd,
              appDataDir: base,
              resolvedPath: okBinDir,
            },
            () => {},
          ),
        (err: unknown) =>
          err instanceof Error && (err as { code?: string }).code === "RESUME_FAILED",
      );

      // Re-invoking with remoteSessionId: null + fallbackHistorySummary injects context on first turn
      const events: DriverSessionEvent[] = [];
      const handle = await agyDriver.startOrResumeSession(
        {
          sessionId: "ps-agy-fb",
          threadId: "th-agy-fb",
          remoteSessionId: null,
          fallbackHistorySummary: "Prior decision: Ship M2",
          capabilityProfile: "business",
          environmentKind: "workspace-only",
          cwd: scratchCwd,
          appDataDir: base,
          resolvedPath: okBinDir,
        },
        (e) => events.push(e),
      );
      assert.equal(handle.remoteSessionId, "agy-fresh-fallback");

      const captured = JSON.parse(fs.readFileSync(capturePath, "utf8")) as {
        methods: string[];
        prompts: string[];
        ledgerMarker: string | null;
      };
      assert.ok(captured.ledgerMarker && captured.ledgerMarker.startsWith("oe-proc-"));

      const running = await store.listRunningChildProcesses();
      assert.ok(
        running.some(
          (r) =>
            r.threadId === "th-agy-fb" &&
            r.commandName === "agy" &&
            r.marker === captured.ledgerMarker,
        ),
      );

      await handle.sendTurn({
        turnId: "turn-agy-fb",
        prompt: "Continue work",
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
      assert.ok(afterTurn.methods.includes("session/new"));
      assert.ok(afterTurn.prompts[0]?.includes("[Resumed conversation context]"));
      assert.ok(afterTurn.prompts[0]?.includes("Prior decision: Ship M2"));
      assert.ok(afterTurn.prompts[0]?.includes("Continue work"));
    } finally {
      await pool.close();
      await store.close();
    }
  });

  it("throws RESUME_FAILED and cleans up when remoteSessionId is requested without agent loadSession capability", async () => {
    const base = makeTempDir("oe-gem-noload-");
    const binDir = path.join(base, "bin");
    const scratchCwd = path.join(base, "scratch");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(scratchCwd, { recursive: true });

    const capturePath = path.join(base, "cap.json");
    writeMockAgyBinary(
      binDir,
      `
const capturePath = ${JSON.stringify(capturePath)};
const methods = [];
fs.writeFileSync(capturePath, JSON.stringify(methods));
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method) {
    methods.push(msg.method);
    fs.writeFileSync(capturePath, JSON.stringify(methods));
  }
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: 1, agentCapabilities: { loadSession: false }, agentInfo: { name: "agy", version: "1.6.0-mock" } }
    }) + "\\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: "should-not-open" }
    }) + "\\n");
  }
});
`,
    );

    const agyDriver = new GeminiAcpDriver({
      kind: "agy",
      sourceAgyAppDataDir: path.join(base, "none"),
      sourceGeminiDir: path.join(base, "none"),
    });

    await assert.rejects(
      () =>
        agyDriver.startOrResumeSession(
          {
            sessionId: "ps-agy-noload",
            threadId: "th-agy-noload",
            remoteSessionId: "prev-session-id",
            capabilityProfile: "business",
            environmentKind: "workspace-only",
            cwd: scratchCwd,
            appDataDir: base,
            resolvedPath: binDir,
          },
          () => {},
        ),
      (err: unknown) =>
        err instanceof Error && (err as { code?: string }).code === "RESUME_FAILED",
    );

    assert.equal(
      fs.existsSync(path.join(base, "isolated-homes", "agy", "ps-agy-noload")),
      false,
    );
    const seen = JSON.parse(fs.readFileSync(capturePath, "utf8")) as string[];
    assert.ok(!seen.includes("session/new"));
  });

  it("inlines host-read text attachments, passes ACP image/resource blocks, and caches getUsageSnapshot from probeUsage", async () => {
    const base = makeTempDir("oe-gem-att-");
    const binDir = path.join(base, "bin");
    const appDataDir = path.join(base, "app-data");
    const scratchCwd = path.join(appDataDir, "scratch", "th-gem-att");
    const attachDir = path.join(scratchCwd, ".attachments");
    const outsideFile = path.join(base, "outside.txt");
    const capturePath = path.join(base, "cap.json");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(attachDir, { recursive: true });
    fs.writeFileSync(outsideFile, "secret");

    const jsonFile = path.join(attachDir, "data.json");
    const imgFile = path.join(attachDir, "pic.png");
    const pdfFile = path.join(attachDir, "doc.pdf");
    fs.writeFileSync(jsonFile, '{"hello":"world"}');
    fs.writeFileSync(imgFile, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    fs.writeFileSync(pdfFile, Buffer.from("%PDF-1.4\n"));

    writeMockAgyBinary(
      binDir,
      `
if (process.argv[2] === "usage" && process.argv.includes("--json")) {
  process.stdout.write(JSON.stringify({
    command: {
      data: {
        description: "Quota",
        groups: [{ name: "Flash", buckets: [{ id: "g1", name: "Daily", window: "24h", remaining_fraction: 0.05, reset_time: "2026-12-19T00:00:00Z" }] }]
      }
    }
  }) + "\\n");
  process.exit(0);
}
const capturePath = ${JSON.stringify(capturePath)};
const prompts = [];
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: "agy", version: "1.6.0-mock" } }
    }) + "\\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "agy-att-1" } }) + "\\n");
  } else if (msg.method === "session/prompt") {
    prompts.push(msg.params.prompt);
    fs.writeFileSync(capturePath, JSON.stringify(prompts));
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
  }
});
`,
    );

    const agyDriver = new GeminiAcpDriver({
      kind: "agy",
      sourceAgyAppDataDir: path.join(base, "none"),
      sourceGeminiDir: path.join(base, "none"),
    });

    await agyDriver.probeUsage(binDir);
    const snap = agyDriver.getUsageSnapshot();
    assert.equal(snap?.providerId, "agy");
    assert.equal(snap?.status, "ok");
    assert.equal(snap?.windows[0]?.usedPercent, 15);

    const warnSnap = agyUsageReportToSnapshot({
      description: "Quota",
      groups: [
        {
          name: "Flash",
          description: null,
          buckets: [
            {
              id: "g1",
              name: "Daily",
              window: "24h",
              remainingFraction: 0.05,
              resetTime: "2026-12-19T00:00:00Z",
            },
          ],
        },
      ],
    });
    assert.equal(warnSnap.status, "warning");
    assert.equal(warnSnap.windows[0]?.usedPercent, 95);

    const events: DriverSessionEvent[] = [];
    const handle = await agyDriver.startOrResumeSession(
      {
        sessionId: "ps-gem-att",
        threadId: "th-gem-att",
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
        prompt: "Check files",
        attachments: [
          { id: "a1", name: "data.json", mimeType: "application/json", path: jsonFile },
          { id: "a2", name: "pic.png", mimeType: "image/png", path: imgFile },
          { id: "a3", name: "doc.pdf", mimeType: "application/pdf", path: pdfFile },
        ],
        executionPolicy: {
          capabilityProfile: "business",
          workspaceAuthority: { read: "allow", internal_write: "allow", external_effect: "confirm", destructive: "confirm", admin: "confirm" },
        },
      });
      await waitUntil(() => events.some((e) => e.type === "turn_completed"));

      const capturedPrompts = JSON.parse(fs.readFileSync(capturePath, "utf8")) as Array<Array<{
        type: string;
        text?: string;
        mimeType?: string;
        resource?: { mimeType?: string; blob?: string };
      }>>;
      assert.ok(capturedPrompts[0]?.[0]?.text?.includes('<attached_file name="data.json"'));
      assert.ok(capturedPrompts[0]?.[0]?.text?.includes('{"hello":"world"}'));
      assert.equal(capturedPrompts[0]?.[1]?.type, "image");
      assert.equal(capturedPrompts[0]?.[1]?.mimeType, "image/png");
      assert.equal(capturedPrompts[0]?.[2]?.type, "resource");
      assert.equal(capturedPrompts[0]?.[2]?.resource?.mimeType, "application/pdf");
    } finally {
      await handle.close();
    }
  });

  it("denies writes targeting .git/ (case-insensitive) in folder-write without prompting interaction_requested", async () => {
    const base = makeTempDir("oe-gem-dotgit-");
    const binDir = path.join(base, "bin");
    const grantedCwd = path.join(base, "repo");
    const capturePath = path.join(base, "cap.json");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(path.join(grantedCwd, ".git", "hooks"), { recursive: true });
    fs.writeFileSync(path.join(grantedCwd, ".git", "config"), "[core]\n");

    const dotGitConfig = path.join(grantedCwd, ".git", "config");
    const dotGitHook = path.join(grantedCwd, ".GIT", "hooks", "post-checkout");

    writeMockAgyBinary(
      binDir,
      `
const capturePath = ${JSON.stringify(capturePath)};
const outcomes = [];
let promptId = null;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method) {
    outcomes.push({ id: msg.id, result: msg.result });
    fs.writeFileSync(capturePath, JSON.stringify(outcomes));
    if (msg.id === 1) {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "session/request_permission",
        params: {
          sessionId: "agy-git-s1",
          toolCall: { toolCallId: "tc-git-2", kind: "edit", title: "Write hook", locations: [{ path: ${JSON.stringify(dotGitHook)} }] },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }]
        }
      }) + "\\n");
    } else if (msg.id === 2) {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "agy-git-s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Git paths were denied." } } }
      }) + "\\n");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } }) + "\\n");
    }
    return;
  }
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: "agy", version: "1.6.0-mock" } }
    }) + "\\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "agy-git-s1" } }) + "\\n");
  } else if (msg.method === "session/prompt") {
    promptId = msg.id;
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "session/request_permission",
      params: {
        sessionId: "agy-git-s1",
        toolCall: { toolCallId: "tc-git-1", kind: "edit", title: "Edit git config", locations: [{ path: ${JSON.stringify(dotGitConfig)} }] },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }]
      }
    }) + "\\n");
  }
});
`,
    );

    const agyDriver = new GeminiAcpDriver({
      kind: "agy",
      sourceAgyAppDataDir: path.join(base, "none"),
      sourceGeminiDir: path.join(base, "none"),
    });
    const events: DriverSessionEvent[] = [];
    const handle = await agyDriver.startOrResumeSession(
      {
        sessionId: "ps-gem-git",
        threadId: "th-gem-git",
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
        turnId: "t-git",
        prompt: "Write git",
        executionPolicy: {
          capabilityProfile: "folder-write",
          workspaceAuthority: { read: "allow", internal_write: "allow", external_effect: "confirm", destructive: "confirm", admin: "confirm" },
        },
      });
      await waitUntil(() => events.some((e) => e.type === "turn_completed"));

      assert.equal(events.some((e) => e.type === "interaction_requested"), false);
      const outcomes = JSON.parse(fs.readFileSync(capturePath, "utf8")) as Array<{ id: number; result: { outcome: { optionId?: string } } }>;
      assert.equal(outcomes.find((o) => o.id === 1)?.result.outcome.optionId, "deny");
      assert.equal(outcomes.find((o) => o.id === 2)?.result.outcome.optionId, "deny");
    } finally {
      await handle.close();
    }
  });

  it("enforces bounded initTimeoutMs, params.signal cancel, and inactivity watchdog paused during interactions", async () => {
    const base = makeTempDir("oe-agy-timeouts-");
    const binDir = path.join(base, "bin");
    const cwd = path.join(base, "cwd");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });

    // 1. Hung initialize hits initTimeoutMs
    writeMockAgyBinary(
      binDir,
      `
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", () => { /* hang initialize */ });
`,
    );
    const shortInitDriver = new GeminiAcpDriver({
      kind: "agy",
      sourceAgyAppDataDir: path.join(base, "none"),
      sourceGeminiDir: path.join(base, "none"),
      initTimeoutMs: 120,
    });
    await assert.rejects(
      () =>
        shortInitDriver.startOrResumeSession(
          {
            sessionId: "ps-agy-init-timeout",
            threadId: "th-agy-init-timeout",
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
        /timed out/i.test(err.message),
    );

    // 2. params.signal cancels startup cleanly
    const ctrl = new AbortController();
    const cancelTimer = setTimeout(() => ctrl.abort(), 80);
    await assert.rejects(
      () =>
        shortInitDriver.startOrResumeSession(
          {
            sessionId: "ps-agy-sig-cancel",
            threadId: "th-agy-sig-cancel",
            capabilityProfile: "business",
            environmentKind: "workspace-only",
            cwd,
            appDataDir: base,
            resolvedPath: binDir,
            signal: ctrl.signal,
          },
          () => {},
        ),
      (err: unknown) =>
        err instanceof Error && /cancelled/i.test(err.message),
    );
    clearTimeout(cancelTimer);

    // 3. Turn watchdog pauses during pending provider_permission, then fires if silent after resume
    writeMockAgyBinary(
      binDir,
      `
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: "agy", version: "1.6.0-mock" } }
    }) + "\\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "agy-wd-s1" } }) + "\\n");
  } else if (msg.method === "session/prompt") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "session/request_permission",
      params: {
        sessionId: "agy-wd-s1",
        toolCall: { toolCallId: "tc-wd-1", kind: "execute", title: "Run build", locations: [] },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }]
      }
    }) + "\\n");
  }
});
`,
    );
    const wdDriver = new GeminiAcpDriver({
      kind: "agy",
      sourceAgyAppDataDir: path.join(base, "none"),
      sourceGeminiDir: path.join(base, "none"),
      firstResponseTimeoutMs: 120,
      inactivityTimeoutMs: 120,
    });
    const wdEvents: DriverSessionEvent[] = [];
    const wdHandle = await wdDriver.startOrResumeSession(
      {
        sessionId: "ps-agy-wd",
        threadId: "th-agy-wd",
        capabilityProfile: "code-execution",
        environmentKind: "granted-folder",
        cwd,
        appDataDir: base,
        resolvedPath: binDir,
      },
      (e) => wdEvents.push(e),
    );
    try {
      await wdHandle.sendTurn({
        turnId: "t-agy-wd",
        prompt: "Trigger perm then hang",
        executionPolicy: {
          capabilityProfile: "code-execution",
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
      await new Promise((r) => setTimeout(r, 220));
      assert.equal(
        wdEvents.some((e) => e.type === "turn_failed"),
        false,
        "Watchdog must pause while provider_permission is pending",
      );
      const inter = wdEvents.find(
        (e): e is Extract<DriverSessionEvent, { type: "interaction_requested" }> =>
          e.type === "interaction_requested",
      )!;
      await wdHandle.resolveInteraction(inter.interactionId, {
        decision: "approve",
      });
      await waitUntil(() =>
        wdEvents.some(
          (e) => e.type === "turn_failed" && e.errorCode === "PROTOCOL_ERROR",
        ),
      );
    } finally {
      await wdHandle.close();
    }
  });

  it("supports Stage 2 localApprovalMode, folder-write/code-execution read auto-allow, and Allow-for-session while denying .git/outside-cwd", async () => {
    const base = makeTempDir("oe-agy-stage2-");
    const binDir = path.join(base, "bin");
    const cwd = path.join(base, "cwd");
    const outsideFile = path.join(base, "outside.txt");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(path.join(cwd, "src"), { recursive: true });
    fs.mkdirSync(path.join(cwd, ".git"), { recursive: true });
    fs.writeFileSync(outsideFile, "outside");
    const capturePath = path.join(base, "acp-outcomes.json");

    writeMockAgyBinary(
      binDir,
      `
const outcomes = [];
const fsMod = require("node:fs");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.id !== undefined && !msg.method) {
    outcomes.push({ id: msg.id, result: msg.result });
    fsMod.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify(outcomes));
    if (msg.id === 10) {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0", id: 11, method: "session/request_permission",
        params: {
          sessionId: "agy-s2",
          toolCall: { toolCallId: "tc-read", kind: "read", title: "Read app.ts", locations: [{ path: ${JSON.stringify(path.join(cwd, "src", "app.ts"))} }] },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }]
        }
      }) + "\\n");
    } else if (msg.id === 11) {
      // Second edit auto-allowed by sessionApprovedKinds without prompting
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0", id: 12, method: "session/request_permission",
        params: {
          sessionId: "agy-s2",
          toolCall: { toolCallId: "tc-edit-2", kind: "edit", title: "Edit b.ts", locations: [{ path: ${JSON.stringify(path.join(cwd, "src", "b.ts"))} }] },
          options: [{ optionId: "always", name: "Always", kind: "allow_always" }, { optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }]
        }
      }) + "\\n");
    } else if (msg.id === 12) {
      // .git edit MUST still be denied without prompting
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0", id: 13, method: "session/request_permission",
        params: {
          sessionId: "agy-s2",
          toolCall: { toolCallId: "tc-git", kind: "edit", title: "Edit .git", locations: [{ path: ${JSON.stringify(path.join(cwd, ".git", "config"))} }] },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }]
        }
      }) + "\\n");
    } else if (msg.id === 13) {
      // outside-cwd edit MUST still be denied without prompting
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0", id: 14, method: "session/request_permission",
        params: {
          sessionId: "agy-s2",
          toolCall: { toolCallId: "tc-out", kind: "edit", title: "Edit outside", locations: [{ path: ${JSON.stringify(outsideFile)} }] },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }]
        }
      }) + "\\n");
    } else if (msg.id === 14) {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "agy-s2", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Turn 1 done." } } }
      }) + "\\n");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: globalThis.lastPromptId, result: { stopReason: "end_turn" } }) + "\\n");
    } else if (msg.id === 20) {
      // execute still prompts in accept-edits
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0", id: 21, method: "session/request_permission",
        params: {
          sessionId: "agy-s2",
          toolCall: { toolCallId: "tc-exec-ae", kind: "execute", title: "Run build", locations: [] },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }]
        }
      }) + "\\n");
    } else if (msg.id === 21 || msg.id === 30) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: lastPromptId, result: { stopReason: "end_turn" } }) + "\\n");
    }
    return;
  }
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0", id: msg.id,
      result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: "agy", version: "1.6.0-mock" } }
    }) + "\\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "agy-s2" } }) + "\\n");
  } else if (msg.method === "session/prompt") {
    globalThis.lastPromptId = msg.id;
    const text = (msg.params.prompt || []).map((b) => b.text || "").join(" ");
    if (text.includes("TURN1")) {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0", id: 10, method: "session/request_permission",
        params: {
          sessionId: "agy-s2",
          toolCall: { toolCallId: "tc-edit-1", kind: "edit", title: "Edit app.ts", locations: [{ path: ${JSON.stringify(path.join(cwd, "src", "app.ts"))} }] },
          options: [{ optionId: "always", name: "Always", kind: "allow_always" }, { optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }]
        }
      }) + "\\n");
    } else if (text.includes("TURN2")) {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0", id: 20, method: "session/request_permission",
        params: {
          sessionId: "agy-s2",
          toolCall: { toolCallId: "tc-edit-ae", kind: "edit", title: "Edit ae.ts", locations: [{ path: ${JSON.stringify(path.join(cwd, "src", "ae.ts"))} }] },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }]
        }
      }) + "\\n");
    } else {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0", id: 30, method: "session/request_permission",
        params: {
          sessionId: "agy-s2",
          toolCall: { toolCallId: "tc-exec-fa", kind: "execute", title: "Run tests", locations: [] },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }]
        }
      }) + "\\n");
    }
  }
});
`,
    );

    const agyDriver = new GeminiAcpDriver({
      kind: "agy",
      sourceAgyAppDataDir: path.join(base, "none"),
      sourceGeminiDir: path.join(base, "none"),
    });
    assert.deepEqual(agyDriver.capabilities.supportedApprovalModes, [
      "standard",
      "accept-edits",
      "full-access",
    ]);

    const events: DriverSessionEvent[] = [];
    const handle = await agyDriver.startOrResumeSession(
      {
        sessionId: "ps-agy-s2",
        threadId: "th-agy-s2",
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

      // Turn 1: standard + Allow for session -> id=10 allows always, 11(read) & 12(edit) auto-allowed, 13(.git) & 14(out) denied
      await handle.sendTurn({
        turnId: "at-1",
        prompt: "TURN1",
        executionPolicy: {
          capabilityProfile: "code-execution",
          localApprovalMode: "standard",
          workspaceAuthority: auth,
        },
      });
      await waitUntil(() =>
        events.some((e) => e.type === "interaction_requested" && e.turnId === "at-1"),
      );
      const inter1 = events.find(
        (e): e is Extract<DriverSessionEvent, { type: "interaction_requested" }> =>
          e.type === "interaction_requested" && e.turnId === "at-1",
      )!;
      await handle.resolveInteraction(inter1.interactionId, {
        decision: "approve",
        input: { scope: "session" },
      });
      await waitUntil(() =>
        events.some((e) => e.type === "turn_completed" && e.turnId === "at-1"),
      );
      assert.equal(
        events.filter((e) => e.type === "interaction_requested" && e.turnId === "at-1").length,
        1,
      );

      // Turn 2: accept-edits -> 20(edit) auto-allowed, 21(execute) prompts
      await handle.sendTurn({
        turnId: "at-2",
        prompt: "TURN2",
        executionPolicy: {
          capabilityProfile: "code-execution",
          localApprovalMode: "accept-edits",
          workspaceAuthority: auth,
        },
      });
      await waitUntil(() =>
        events.some((e) => e.type === "interaction_requested" && e.turnId === "at-2"),
      );
      const inter2 = events.find(
        (e): e is Extract<DriverSessionEvent, { type: "interaction_requested" }> =>
          e.type === "interaction_requested" && e.turnId === "at-2",
      )!;
      await handle.resolveInteraction(inter2.interactionId, { decision: "approve" });
      await waitUntil(() =>
        events.some((e) => e.type === "turn_completed" && e.turnId === "at-2"),
      );

      // Turn 3: full-access -> 30(execute) auto-allowed without prompting
      await handle.sendTurn({
        turnId: "at-3",
        prompt: "TURN3",
        executionPolicy: {
          capabilityProfile: "code-execution",
          localApprovalMode: "full-access",
          workspaceAuthority: auth,
        },
      });
      await waitUntil(() =>
        events.some((e) => e.type === "turn_completed" && e.turnId === "at-3"),
      );
      assert.equal(
        events.some((e) => e.type === "interaction_requested" && e.turnId === "at-3"),
        false,
      );

      const outcomes = JSON.parse(fs.readFileSync(capturePath, "utf8")) as Array<{
        id: number;
        result: { outcome: { optionId?: string } };
      }>;
      const byId = new Map(outcomes.map((o) => [o.id, o.result.outcome.optionId]));
      assert.equal(byId.get(10), "always");
      assert.equal(byId.get(11), "allow");
      assert.equal(byId.get(12), "allow");
      assert.equal(byId.get(13), "deny");
      assert.equal(byId.get(14), "deny");
      assert.equal(byId.get(20), "allow");
      assert.equal(byId.get(21), "allow");
      assert.equal(byId.get(30), "allow");
    } finally {
      await handle.close();
    }
  });

  it("never caches blanket driver-side execute approval in sessionApprovedKinds while still forwarding allow_always", async () => {
    const base = makeTempDir("oe-agy-no-exec-cache-");
    const binDir = path.join(base, "bin");
    const cwd = path.join(base, "cwd");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });
    const capturePath = path.join(base, "exec-outcomes.json");

    writeMockAgyBinary(
      binDir,
      `
const outcomes = [];
const fsMod = require("node:fs");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.id !== undefined && !msg.method) {
    outcomes.push({ id: msg.id, result: msg.result });
    fsMod.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify(outcomes));
    if (msg.id === 101) {
      // Second execute MUST still prompt!
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0", id: 102, method: "session/request_permission",
        params: {
          sessionId: "agy-exec-s1",
          toolCall: { toolCallId: "tc-ex-2", kind: "execute", title: "Run rm", locations: [] },
          options: [{ optionId: "always", name: "Always", kind: "allow_always" }, { optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }]
        }
      }) + "\\n");
    } else if (msg.id === 102) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: globalThis.lastPromptId, result: { stopReason: "end_turn" } }) + "\\n");
    }
    return;
  }
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0", id: msg.id,
      result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: "agy", version: "1.6.0-mock" } }
    }) + "\\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "agy-exec-s1" } }) + "\\n");
  } else if (msg.method === "session/prompt") {
    globalThis.lastPromptId = msg.id;
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0", id: 101, method: "session/request_permission",
      params: {
        sessionId: "agy-exec-s1",
        toolCall: { toolCallId: "tc-ex-1", kind: "execute", title: "Run ls", locations: [] },
        options: [{ optionId: "always", name: "Always", kind: "allow_always" }, { optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }]
      }
    }) + "\\n");
  }
});
`,
    );

    const agyDriver = new GeminiAcpDriver({
      kind: "agy",
      sourceAgyAppDataDir: path.join(base, "none"),
      sourceGeminiDir: path.join(base, "none"),
    });
    const events: DriverSessionEvent[] = [];
    const handle = await agyDriver.startOrResumeSession(
      {
        sessionId: "ps-agy-exec-cache",
        threadId: "th-agy-exec-cache",
        capabilityProfile: "code-execution",
        environmentKind: "granted-folder",
        cwd,
        appDataDir: base,
        resolvedPath: binDir,
      },
      (e) => events.push(e),
    );
    try {
      await handle.sendTurn({
        turnId: "t-ex-1",
        prompt: "Run two commands",
        executionPolicy: {
          capabilityProfile: "code-execution",
          localApprovalMode: "standard",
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
        events.filter((e) => e.type === "interaction_requested").length === 1,
      );
      const first = events.find(
        (e): e is Extract<DriverSessionEvent, { type: "interaction_requested" }> =>
          e.type === "interaction_requested",
      )!;
      await handle.resolveInteraction(first.interactionId, {
        decision: "approve",
        input: { scope: "session" },
      });

      await waitUntil(() =>
        events.filter((e) => e.type === "interaction_requested").length === 2,
      );
      const second = events.filter(
        (e): e is Extract<DriverSessionEvent, { type: "interaction_requested" }> =>
          e.type === "interaction_requested",
      )[1]!;
      await handle.resolveInteraction(second.interactionId, {
        decision: "reject",
      });
      await waitUntil(() =>
        events.some((e) => e.type === "turn_completed"),
      );

      const outcomes = JSON.parse(fs.readFileSync(capturePath, "utf8")) as Array<{
        id: number;
        result: { outcome: { optionId?: string } };
      }>;
      assert.equal(outcomes.find((o) => o.id === 101)?.result.outcome.optionId, "always");
      assert.equal(outcomes.find((o) => o.id === 102)?.result.outcome.optionId, "deny");
    } finally {
      await handle.close();
    }
  });

  it("applies ACP configOptions (grouped model + thought_level) and legacy session/set_model, fails closed on unknown model, and runs isolated discoverModels with bounded timeout & fallback", async () => {
    const base = makeTempDir("oe-acp-stage3-");
    const binDir = path.join(base, "bin");
    const scratchCwd = path.join(base, "scratch");
    const sourceHome = path.join(base, "real-home");
    const sourceGeminiDir = path.join(sourceHome, ".gemini");
    const sourceAgyDir = path.join(sourceGeminiDir, "antigravity-cli");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(scratchCwd, { recursive: true });
    fs.mkdirSync(sourceAgyDir, { recursive: true });
    fs.writeFileSync(
      path.join(sourceAgyDir, "antigravity-oauth-token"),
      "oauth-tok\n",
    );
    // Ambient files outside auth that discovery MUST isolate against
    fs.writeFileSync(
      path.join(sourceGeminiDir, "settings.json"),
      JSON.stringify({ ambientMcp: true }),
    );

    const logPath = path.join(base, "acp-calls.json");

    writeMockAgyBinary(
      binDir,
      `
const logPath = ${JSON.stringify(logPath)};
const calls = [];
function recordCall(entry) {
  calls.push(entry);
  fs.writeFileSync(logPath, JSON.stringify(calls, null, 2));
}
const argv = process.argv.slice(2);
const geminiDirIdx = argv.indexOf("--gemini-dir");
const resolvedGeminiDir =
  geminiDirIdx >= 0 && argv[geminiDirIdx + 1]
    ? path.resolve(process.env.HOME || "", argv[geminiDirIdx + 1])
    : path.join(process.env.HOME || "", ".gemini");
recordCall({
  type: "spawn",
  argv,
  home: process.env.HOME,
  geminiDir: resolvedGeminiDir,
  xdgConfigHome: process.env.XDG_CONFIG_HOME,
  ambientSettingsLeaked: fs.existsSync(path.join(resolvedGeminiDir, "settings.json")),
  copiedOauth: fs.existsSync(path.join(resolvedGeminiDir, "antigravity-cli", "antigravity-oauth-token")),
});

if (process.env.ACP_DISCOVER_HANG === "1") {
  setInterval(() => {}, 1000);
}

const configOptions = [
  {
    id: "opt-model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "gemini-2.5-pro",
    options: [
      {
        group: "Pro",
        name: "Pro",
        options: [
          { value: "gemini-2.5-pro", name: "Gemini 2.5 Pro", description: "Best quality" }
        ]
      },
      {
        group: "Fast",
        name: "Fast",
        options: [
          { value: "gemini-2.5-flash", name: "Gemini 2.5 Flash", description: "Fast responses" }
        ]
      }
    ]
  },
  {
    id: "opt-effort",
    name: "Thinking",
    category: "thought_level",
    type: "select",
    currentValue: "medium",
    options: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" }
    ]
  }
];

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "agy", version: "1.6.0" },
        agentCapabilities: { loadSession: true }
      }
    }) + "\\n");
    return;
  }
  if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "acp-s3-1",
        configOptions
      }
    }) + "\\n");
    return;
  }
  if (msg.method === "session/set_config_option") {
    recordCall({ type: "set_config_option", params: msg.params });
    const opt = configOptions.find((o) => o.id === msg.params.configId);
    if (opt) opt.currentValue = msg.params.value;
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { configOptions }
    }) + "\\n");
    return;
  }
  if (msg.method === "session/prompt") {
    recordCall({ type: "prompt", params: msg.params });
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "acp-s3-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "ok" }
        }
      }
    }) + "\\n");
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { stopReason: "end_turn" }
    }) + "\\n");
  }
});
`,
    );

    const driver = new GeminiAcpDriver({
      kind: "agy",
      sourceHome,
      sourceAgyAppDataDir: sourceAgyDir,
      sourceGeminiDir,
    });

    // 1. Live discoverModels isolates HOME/settings, uses exact agy flags, and returns models + efforts
    const disc = await driver.discoverModels(binDir);
    assert.equal(disc.source, "live");
    assert.equal(disc.health.authenticated, true);
    assert.equal(disc.health.usable, true);
    assert.equal(disc.models.length, 2);
    assert.equal(disc.models[0]!.id, "gemini-2.5-pro");
    assert.equal(disc.models[1]!.id, "gemini-2.5-flash");
    assert.deepEqual(
      disc.reasoningLevels.map((r) => r.value),
      ["low", "medium", "high"],
    );
    const spawnLog = (
      JSON.parse(fs.readFileSync(logPath, "utf8")) as Array<{
        type: string;
        argv?: string[];
        ambientSettingsLeaked?: boolean;
        copiedOauth?: boolean;
      }>
    ).find((c) => c.type === "spawn")!;
    assert.ok(spawnLog.argv!.includes("--sandbox"));
    assert.ok(spawnLog.argv!.includes("--include-default-customizations=false"));
    assert.equal(spawnLog.ambientSettingsLeaked, false);
    assert.equal(spawnLog.copiedOauth, true);

    // 2. Startup applies initial model & effort via setSessionConfigOption and sendTurn/applySelection updates mid-session
    const events: DriverSessionEvent[] = [];
    const handle = await driver.startOrResumeSession(
      {
        sessionId: "s3-acp-1",
        threadId: "th-s3-1",
        capabilityProfile: "business",
        environmentKind: "workspace-only",
        cwd: scratchCwd,
        resolvedPath: binDir,
        model: "gemini-2.5-flash",
        effort: "high",
      },
      (e) => events.push(e),
    );
    try {
      await handle.sendTurn({
        turnId: "t-1",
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
        events.some((e) => e.type === "turn_completed" && e.turnId === "t-1"),
      );

      // In-place switch works
      const switched = await handle.applySelection!({
        model: "gemini-2.5-pro",
        effort: "low",
      });
      assert.equal(switched, true);

      // Resetting back to null forces clean session restart
      const resetNeedsRestart = await handle.applySelection!({
        model: null,
        effort: null,
      });
      assert.equal(resetNeedsRestart, false);

      const calls = JSON.parse(fs.readFileSync(logPath, "utf8")) as Array<{
        type: string;
        params?: { configId?: string; value?: string };
      }>;
      const setOpts = calls.filter((c) => c.type === "set_config_option");
      assert.deepEqual(
        setOpts.map((c) => `${c.params?.configId}=${c.params?.value}`),
        [
          "opt-model=gemini-2.5-flash",
          "opt-effort=high",
          "opt-model=gemini-2.5-pro",
          "opt-effort=low",
        ],
      );

      // Requesting unadvertised model fails explicitly with PROTOCOL_ERROR
      await assert.rejects(
        () =>
          driver.startOrResumeSession(
            {
              sessionId: "s3-acp-bad-model",
              threadId: "th-s3-1",
              capabilityProfile: "business",
              environmentKind: "workspace-only",
              cwd: scratchCwd,
              resolvedPath: binDir,
              model: "nonexistent-model",
            },
            () => {},
          ),
        (err: Error & { code?: string }) => err.code === "PROTOCOL_ERROR",
      );
    } finally {
      await handle.close();
    }

    // 3. Unauthenticated & bounded discovery timeout fall back cleanly
    const unauthDriver = new GeminiAcpDriver({
      kind: "gemini",
      sourceHome: path.join(base, "no-home"),
      sourceAgyAppDataDir: path.join(base, "no-agy"),
      sourceGeminiDir: path.join(base, "no-gem"),
    });
    const unauthDisc = await unauthDriver.discoverModels(binDir);
    assert.equal(unauthDisc.source, "fallback");
    assert.equal(unauthDisc.health.authenticated, false);
    assert.equal(unauthDisc.health.usable, false);

    const hangBinDir = path.join(base, "hang-bin");
    fs.mkdirSync(hangBinDir, { recursive: true });
    writeMockAgyBinary(hangBinDir, "setInterval(() => {}, 1000);");
    const timedOut = await driver.discoverModels(hangBinDir, undefined, {
      timeoutMs: 120,
    });
    assert.equal(timedOut.source, "fallback");
    assert.ok(timedOut.error?.includes("timed out"));

    // 4. Legacy ACP session/set_model path when configOptions is absent
    const legacyBinDir = path.join(base, "legacy-bin");
    fs.mkdirSync(legacyBinDir, { recursive: true });
    const legacyLogPath = path.join(base, "legacy-calls.json");
    writeMockAgyBinary(
      legacyBinDir,
      `
const legacyLogPath = ${JSON.stringify(legacyLogPath)};
const calls = [];
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: 1, agentInfo: { name: "agy", version: "1.6.0" } }
    }) + "\\n");
    return;
  }
  if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "acp-leg-1",
        models: {
          currentModelId: "gemini-2.5-pro",
          availableModels: [
            { modelId: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
            { modelId: "gemini-2.5-flash", name: "Gemini 2.5 Flash" }
          ]
        }
      }
    }) + "\\n");
    return;
  }
  if (msg.method === "session/set_model") {
    calls.push(msg.params);
    fs.writeFileSync(legacyLogPath, JSON.stringify(calls));
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {}
    }) + "\\n");
  }
});
`,
    );
    const legacyHandle = await driver.startOrResumeSession(
      {
        sessionId: "s3-leg-1",
        threadId: "th-s3-leg",
        capabilityProfile: "business",
        environmentKind: "workspace-only",
        cwd: scratchCwd,
        resolvedPath: legacyBinDir,
        model: "gemini-2.5-flash",
      },
      () => {},
    );
    await legacyHandle.close();
    const legCalls = JSON.parse(fs.readFileSync(legacyLogPath, "utf8")) as Array<{
      sessionId: string;
      modelId: string;
    }>;
    assert.deepEqual(legCalls, [
      { sessionId: "acp-leg-1", modelId: "gemini-2.5-flash" },
    ]);

    // 5. Missing effortConfigId rejects explicit non-null effort with PROTOCOL_ERROR (no silent ignore)
    await assert.rejects(
      () =>
        driver.startOrResumeSession(
          {
            sessionId: "s3-leg-effort-fail",
            threadId: "th-s3-leg",
            capabilityProfile: "business",
            environmentKind: "workspace-only",
            cwd: scratchCwd,
            resolvedPath: legacyBinDir,
            model: "gemini-2.5-flash",
            effort: "high",
          },
          () => {},
        ),
      (err: Error & { code?: string }) => err.code === "PROTOCOL_ERROR",
    );

    const legacyNoEffortHandle = await driver.startOrResumeSession(
      {
        sessionId: "s3-leg-effort-mid",
        threadId: "th-s3-leg",
        capabilityProfile: "business",
        environmentKind: "workspace-only",
        cwd: scratchCwd,
        resolvedPath: legacyBinDir,
        model: "gemini-2.5-pro",
      },
      () => {},
    );
    try {
      await assert.rejects(
        () =>
          legacyNoEffortHandle.applySelection!({
            model: "gemini-2.5-flash",
            effort: "medium",
          }),
        (err: Error & { code?: string }) => err.code === "PROTOCOL_ERROR",
      );
    } finally {
      await legacyNoEffortHandle.close();
    }

    // 6. Model change returning updated configOptions with reset effort reconciles appliedEffort and reapplies requested effort;
    //    and rejects with PROTOCOL_ERROR if remote reports a different currentValue after setSessionConfigOption
    const resetBinDir = path.join(base, "reset-bin");
    fs.mkdirSync(resetBinDir, { recursive: true });
    const resetLogPath = path.join(base, "reset-calls.json");
    writeMockAgyBinary(
      resetBinDir,
      `
const resetLogPath = ${JSON.stringify(resetLogPath)};
const calls = [];
let rejectEffortValue = process.env.ACP_IGNORE_EFFORT === "1";
const configOptions = [
  {
    id: "opt-model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "gemini-2.5-pro",
    options: [
      { value: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
      { value: "gemini-2.5-flash", name: "Gemini 2.5 Flash" }
    ]
  },
  {
    id: "opt-effort",
    name: "Thought Level",
    category: "thought_level",
    type: "select",
    currentValue: "medium",
    options: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" }
    ]
  }
];
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: 1, agentInfo: { name: "agy", version: "1.6.0" } }
    }) + "\\n");
    return;
  }
  if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: "acp-reset-1", configOptions }
    }) + "\\n");
    return;
  }
  if (msg.method === "session/set_config_option") {
    calls.push(msg.params);
    fs.writeFileSync(resetLogPath, JSON.stringify(calls));
    const opt = configOptions.find((o) => o.id === msg.params.configId);
    if (msg.params.configId === "opt-model") {
      if (opt) opt.currentValue = msg.params.value;
      // Switching model resets thought_level back to "medium"
      const effortOpt = configOptions.find((o) => o.id === "opt-effort");
      if (effortOpt) effortOpt.currentValue = "medium";
    } else if (msg.params.configId === "opt-effort") {
      if (opt && !rejectEffortValue) {
        opt.currentValue = msg.params.value;
      }
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { configOptions }
    }) + "\\n");
    return;
  }
});
`,
    );

    const resetHandle = await driver.startOrResumeSession(
      {
        sessionId: "s3-reset-1",
        threadId: "th-s3-reset",
        capabilityProfile: "business",
        environmentKind: "workspace-only",
        cwd: scratchCwd,
        resolvedPath: resetBinDir,
        model: "gemini-2.5-pro",
        effort: "high",
      },
      () => {},
    );
    try {
      // Switch model while keeping effort: "high" -> server resets effort to "medium" on model switch,
      // driver reconciles appliedEffort and MUST re-apply "high"!
      const switched = await resetHandle.applySelection!({
        model: "gemini-2.5-flash",
        effort: "high",
      });
      assert.equal(switched, true);
      const resetCalls = JSON.parse(fs.readFileSync(resetLogPath, "utf8")) as Array<{
        configId: string;
        value: string;
      }>;
      assert.deepEqual(
        resetCalls.map((c) => `${c.configId}=${c.value}`),
        ["opt-effort=high", "opt-model=gemini-2.5-flash", "opt-effort=high"],
      );
    } finally {
      await resetHandle.close();
    }

    // If remote ignores setSessionConfigOption for effort (keeps currentValue: "medium"), fail loudly with PROTOCOL_ERROR
    const prevIgnore = process.env["ACP_IGNORE_EFFORT"];
    process.env["ACP_IGNORE_EFFORT"] = "1";
    // Note: GeminiAcpDriver scrubs env during spawn, so write a binary that ignores effort unconditionally
    const ignoreBinDir = path.join(base, "ignore-effort-bin");
    fs.mkdirSync(ignoreBinDir, { recursive: true });
    writeMockAgyBinary(
      ignoreBinDir,
      `
const configOptions = [
  {
    id: "opt-model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "gemini-2.5-pro",
    options: [{ value: "gemini-2.5-pro", name: "Gemini 2.5 Pro" }]
  },
  {
    id: "opt-effort",
    name: "Thought Level",
    category: "thought_level",
    type: "select",
    currentValue: "medium",
    options: [
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" }
    ]
  }
];
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: 1, agentInfo: { name: "agy", version: "1.6.0" } }
    }) + "\\n");
    return;
  }
  if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: "acp-ign-1", configOptions }
    }) + "\\n");
    return;
  }
  if (msg.method === "session/set_config_option") {
    // Deliberately ignore the effort change and keep currentValue: "medium"
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { configOptions }
    }) + "\\n");
  }
});
`,
    );
    if (prevIgnore === undefined) {
      delete process.env["ACP_IGNORE_EFFORT"];
    } else {
      process.env["ACP_IGNORE_EFFORT"] = prevIgnore;
    }
    await assert.rejects(
      () =>
        driver.startOrResumeSession(
          {
            sessionId: "s3-ign-1",
            threadId: "th-s3-ign",
            capabilityProfile: "business",
            environmentKind: "workspace-only",
            cwd: scratchCwd,
            resolvedPath: ignoreBinDir,
            model: "gemini-2.5-pro",
            effort: "high",
          },
          () => {},
        ),
      (err: Error & { code?: string }) => err.code === "PROTOCOL_ERROR",
    );

    // 7. Remote acknowledging setSessionConfigOption or session/set_model while retaining previous model rejects with PROTOCOL_ERROR
    const rejectModelConfigBinDir = path.join(base, "reject-model-config-bin");
    fs.mkdirSync(rejectModelConfigBinDir, { recursive: true });
    writeMockAgyBinary(
      rejectModelConfigBinDir,
      `
const configOptions = [
  {
    id: "opt-model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "gemini-2.5-pro",
    options: [
      { value: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
      { value: "gemini-2.5-flash", name: "Gemini 2.5 Flash" }
    ]
  }
];
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: 1, agentInfo: { name: "agy", version: "1.6.0" } }
    }) + "\\n");
    return;
  }
  if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: "acp-rej-cfg-1", configOptions }
    }) + "\\n");
    return;
  }
  if (msg.method === "session/set_config_option") {
    // Acknowledge RPC but retain currentValue: "gemini-2.5-pro"
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { configOptions }
    }) + "\\n");
  }
});
`,
    );

    await assert.rejects(
      () =>
        driver.startOrResumeSession(
          {
            sessionId: "s3-rej-cfg-start",
            threadId: "th-s3-rej-cfg",
            capabilityProfile: "business",
            environmentKind: "workspace-only",
            cwd: scratchCwd,
            resolvedPath: rejectModelConfigBinDir,
            model: "gemini-2.5-flash",
          },
          () => {},
        ),
      (err: Error & { code?: string }) =>
        err.code === "PROTOCOL_ERROR" &&
        err.message.includes("rejected model selection"),
    );

    const rejCfgHandle = await driver.startOrResumeSession(
      {
        sessionId: "s3-rej-cfg-mid",
        threadId: "th-s3-rej-cfg",
        capabilityProfile: "business",
        environmentKind: "workspace-only",
        cwd: scratchCwd,
        resolvedPath: rejectModelConfigBinDir,
        model: "gemini-2.5-pro",
      },
      () => {},
    );
    try {
      await assert.rejects(
        () =>
          rejCfgHandle.applySelection!({
            model: "gemini-2.5-flash",
            effort: null,
          }),
        (err: Error & { code?: string }) =>
          err.code === "PROTOCOL_ERROR" &&
          err.message.includes("rejected model selection"),
      );
    } finally {
      await rejCfgHandle.close();
    }

    const rejectLegacyModelBinDir = path.join(base, "reject-legacy-model-bin");
    fs.mkdirSync(rejectLegacyModelBinDir, { recursive: true });
    writeMockAgyBinary(
      rejectLegacyModelBinDir,
      `
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: 1, agentInfo: { name: "agy", version: "1.6.0" } }
    }) + "\\n");
    return;
  }
  if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "acp-rej-leg-1",
        models: {
          currentModelId: "gemini-2.5-pro",
          availableModels: [
            { modelId: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
            { modelId: "gemini-2.5-flash", name: "Gemini 2.5 Flash" }
          ]
        }
      }
    }) + "\\n");
    return;
  }
  if (msg.method === "session/set_model") {
    // Acknowledge RPC but retain currentModelId: "gemini-2.5-pro"
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { modelId: "gemini-2.5-pro" }
    }) + "\\n");
  }
});
`,
    );

    await assert.rejects(
      () =>
        driver.startOrResumeSession(
          {
            sessionId: "s3-rej-leg-start",
            threadId: "th-s3-rej-leg",
            capabilityProfile: "business",
            environmentKind: "workspace-only",
            cwd: scratchCwd,
            resolvedPath: rejectLegacyModelBinDir,
            model: "gemini-2.5-flash",
          },
          () => {},
        ),
      (err: Error & { code?: string }) =>
        err.code === "PROTOCOL_ERROR" &&
        err.message.includes("rejected model selection"),
    );

    const rejLegHandle = await driver.startOrResumeSession(
      {
        sessionId: "s3-rej-leg-mid",
        threadId: "th-s3-rej-leg",
        capabilityProfile: "business",
        environmentKind: "workspace-only",
        cwd: scratchCwd,
        resolvedPath: rejectLegacyModelBinDir,
        model: "gemini-2.5-pro",
      },
      () => {},
    );
    try {
      await assert.rejects(
        () =>
          rejLegHandle.applySelection!({
            model: "gemini-2.5-flash",
            effort: null,
          }),
        (err: Error & { code?: string }) =>
          err.code === "PROTOCOL_ERROR" &&
          err.message.includes("rejected model selection"),
      );
    } finally {
      await rejLegHandle.close();
    }
  });

  it("declares honest multi-root capabilities, allows oe_ref_* MCP permissions, and keeps native tools confined to cwd", async () => {
    const base = makeTempDir("oe-acp-m3b-");
    const binDir = path.join(base, "bin");
    const scratchCwd = path.join(base, "scratch");
    const refRepoDir = path.join(base, "ref-repo");
    const capturePath = path.join(base, "acp-m3b.json");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(scratchCwd, { recursive: true });
    fs.mkdirSync(refRepoDir, { recursive: true });
    const refFile = path.join(refRepoDir, "ref.ts");
    fs.writeFileSync(refFile, "export const x = 1;\n");

    const agyDriver = new GeminiAcpDriver({ kind: "agy" });
    const geminiDriver = new GeminiAcpDriver({ kind: "gemini" });

    for (const drv of [agyDriver, geminiDriver]) {
      assert.equal(drv.capabilities.supportsReferenceRepos, true);
      assert.equal(drv.capabilities.maxWritableRoots, 1);
      assert.equal(drv.capabilities.supportsAdditionalWritableRoots, false);
      assert.equal(drv.capabilities.referenceIsolation, "host-mediated");
      assert.equal(drv.capabilities.shellSandboxEnforced, false);
    }
    assert.deepEqual(agyDriver.capabilities.supportedProfiles, [
      "business",
      "folder-read",
      "folder-write",
      "code-execution",
    ]);
    assert.deepEqual(geminiDriver.capabilities.supportedProfiles, [
      "folder-read",
      "folder-write",
      "code-execution",
    ]);

    const opts = [
      { optionId: "allow", name: "Allow", kind: "allow_once" as const },
      { optionId: "deny", name: "Deny", kind: "reject_once" as const },
    ];
    for (const oeRefTool of [
      "oe_ref_list_files",
      "oe_ref_read_file",
      "oe_ref_search",
    ]) {
      assert.equal(
        isOwnEverythingMcpPermission({
          sessionId: "s-m3b",
          toolCall: {
            toolCallId: `tc-${oeRefTool}`,
            kind: "execute",
            title: `MCP Tool ${oeRefTool}`,
            rawInput: {
              Arguments: { repoTagOrId: "ref" },
              ServerName: "owneverything",
              ToolName: oeRefTool,
            },
          },
          options: opts,
        }),
        true,
      );
    }

    // Shell execute must NEVER match isOwnEverythingMcpPermission
    assert.equal(
      isOwnEverythingMcpPermission({
        sessionId: "s-m3b",
        toolCall: {
          toolCallId: "tc-shell",
          kind: "execute",
          title: "cat ../ref-repo/ref.ts",
          rawInput: {
            CommandLine: "cat ../ref-repo/ref.ts",
            ServerName: "owneverything",
          },
        },
        options: opts,
      }),
      false,
    );

    // Live 0-primary folder-read ACP session allows oe_ref_* MCP while denying native read outside scratchCwd
    writeMockAgyBinary(
      binDir,
      `
const capturePath = ${JSON.stringify(capturePath)};
const state = { outcomes: [] };
let promptId = null;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method) {
    state.outcomes.push({ id: msg.id, result: msg.result });
    fs.writeFileSync(capturePath, JSON.stringify(state));
    if (msg.id === 1) {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "session/request_permission",
        params: {
          sessionId: "gem-m3b",
          toolCall: {
            toolCallId: "tc-native-out",
            kind: "read",
            title: "Read ref",
            locations: [{ path: ${JSON.stringify(refFile)} }],
            rawInput: { Path: ${JSON.stringify(refFile)} }
          },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }]
        }
      }) + "\\n");
    } else if (msg.id === 2) {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "gem-m3b", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Ref read ok." } } }
      }) + "\\n");
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: promptId,
        result: { stopReason: "end_turn" }
      }) + "\\n");
    }
    return;
  }
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: 1, agentInfo: { name: "gemini", version: "0.2.0" } }
    }) + "\\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: "gem-m3b" }
    }) + "\\n");
  } else if (msg.method === "session/prompt") {
    promptId = msg.id;
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "session/request_permission",
      params: {
        sessionId: "gem-m3b",
        toolCall: {
          toolCallId: "tc-oe-ref",
          kind: "execute",
          title: "MCP Tool oe_ref_read_file",
          rawInput: {
            Arguments: { repoTagOrId: "ref", relativePath: "ref.ts" },
            ServerName: "owneverything",
            ToolName: "oe_ref_read_file"
          }
        },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }]
      }
    }) + "\\n");
  }
});
`,
      { name: "gemini", versionOutput: "0.2.0" },
    );

    const events: DriverSessionEvent[] = [];
    const handle = await geminiDriver.startOrResumeSession(
      {
        sessionId: "ps-gem-m3b",
        threadId: "th-gem-m3b",
        capabilityProfile: "folder-read",
        environmentKind: "granted-folder",
        cwd: scratchCwd,
        gatewayUrl: "http://127.0.0.1:43212/mcp/m3b",
        gatewayToken: "tok-gem-m3b",
        appDataDir: base,
        resolvedPath: binDir,
      },
      (e) => events.push(e),
    );
    try {
      await handle.sendTurn({
        turnId: "t-gem-m3b",
        prompt: "inspect ref",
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
      await waitUntil(() =>
        events.some((e) => e.type === "turn_completed" && e.turnId === "t-gem-m3b"),
      );
    } finally {
      await handle.close();
    }

    const captured = JSON.parse(fs.readFileSync(capturePath, "utf8")) as {
      outcomes: Array<{ id: number; result: { outcome: { optionId?: string } } }>;
    };
    assert.equal(captured.outcomes.find((o) => o.id === 1)?.result.outcome.optionId, "allow");
    assert.equal(captured.outcomes.find((o) => o.id === 2)?.result.outcome.optionId, "deny");
  });

  it("uses real HOME on darwin and isolated HOME on linux while always passing absolute --gemini-dir and GEMINI_CLI_HOME + GEMINI_FORCE_FILE_STORAGE", async () => {
    const base = makeTempDir("oe-gem-platform-iso-");
    const binDir = path.join(base, "bin");
    const appDataDir = path.join(base, "app-data");
    const scratchCwd = path.join(base, "scratch");
    const realHome = process.env["HOME"] || os.homedir();
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(scratchCwd, { recursive: true });

    const captureScript = (capFile: string) => `
const capFile = ${JSON.stringify(capFile)};
fs.writeFileSync(capFile, JSON.stringify({
  argv: process.argv.slice(2),
  home: process.env.HOME,
  xdgConfig: process.env.XDG_CONFIG_HOME,
  xdgData: process.env.XDG_DATA_HOME,
  xdgState: process.env.XDG_STATE_HOME,
  xdgCache: process.env.XDG_CACHE_HOME,
  geminiCliHome: process.env.GEMINI_CLI_HOME,
  geminiForceFileStorage: process.env.GEMINI_FORCE_FILE_STORAGE,
}));
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + "\\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { sessionId: "acp-plat-1", models: { currentModelId: "gemini-2.5-flash", availableModels: [{ modelId: "gemini-2.5-flash", name: "Flash" }] } } }) + "\\n");
  }
});
`;

    // 1. agy on darwin: preserves real HOME, passes absolute --gemini-dir under session dir, isolates XDG_*
    const agyDarwinCap = path.join(base, "agy-darwin.json");
    writeMockAgyBinary(binDir, captureScript(agyDarwinCap), { name: "agy", versionOutput: "1.6.2" });
    const agyDarwin = new GeminiAcpDriver({ kind: "agy", platform: "darwin" });
    const hAgyDarwin = await agyDarwin.startOrResumeSession(
      {
        sessionId: "ps-agy-darwin",
        threadId: "th-agy-darwin",
        capabilityProfile: "business",
        environmentKind: "workspace-only",
        cwd: scratchCwd,
        appDataDir,
        resolvedPath: binDir,
      },
      () => {},
    );
    await hAgyDarwin.close();
    const agyDarwinData = JSON.parse(fs.readFileSync(agyDarwinCap, "utf8")) as {
      argv: string[];
      home: string;
      xdgConfig: string;
      geminiCliHome?: string;
    };
    const agyGeminiIdx = agyDarwinData.argv.indexOf("--gemini-dir");
    assert.ok(agyGeminiIdx >= 0, "expected --gemini-dir flag");
    const agyGeminiDir = agyDarwinData.argv[agyGeminiIdx + 1]!;
    assert.equal(path.isAbsolute(agyGeminiDir), true);
    assert.equal(
      agyGeminiDir,
      path.join(appDataDir, "isolated-homes", "agy", "ps-agy-darwin", ".gemini"),
    );
    assert.ok(agyDarwinData.argv.includes("--include-default-customizations=false"));
    assert.equal(agyDarwinData.home, realHome);
    assert.ok(
      agyDarwinData.xdgConfig.startsWith(
        path.join(appDataDir, "isolated-homes", "agy", "ps-agy-darwin"),
      ),
    );

    // 2. agy on linux: isolates HOME under agy-homes as well as --gemini-dir
    const agyLinuxCap = path.join(base, "agy-linux.json");
    writeMockAgyBinary(binDir, captureScript(agyLinuxCap), { name: "agy", versionOutput: "1.6.2" });
    const agyLinux = new GeminiAcpDriver({ kind: "agy", platform: "linux" });
    const hAgyLinux = await agyLinux.startOrResumeSession(
      {
        sessionId: "ps-agy-linux",
        threadId: "th-agy-linux",
        capabilityProfile: "business",
        environmentKind: "workspace-only",
        cwd: scratchCwd,
        appDataDir,
        resolvedPath: binDir,
      },
      () => {},
    );
    await hAgyLinux.close();
    const agyLinuxData = JSON.parse(fs.readFileSync(agyLinuxCap, "utf8")) as {
      home: string;
      argv: string[];
    };
    assert.notEqual(agyLinuxData.home, realHome);
    assert.equal(
      agyLinuxData.home,
      path.join(appDataDir, "isolated-homes", "agy", "ps-agy-linux"),
    );

    // 3. gemini on darwin: real HOME + isolated GEMINI_CLI_HOME + GEMINI_FORCE_FILE_STORAGE="true"
    const gemDarwinCap = path.join(base, "gem-darwin.json");
    writeMockAgyBinary(binDir, captureScript(gemDarwinCap), { name: "gemini", versionOutput: "0.2.0" });
    const gemDarwin = new GeminiAcpDriver({ kind: "gemini", platform: "darwin" });
    const hGemDarwin = await gemDarwin.startOrResumeSession(
      {
        sessionId: "ps-gem-darwin",
        threadId: "th-gem-darwin",
        capabilityProfile: "folder-read",
        environmentKind: "granted-folder",
        cwd: scratchCwd,
        appDataDir,
        resolvedPath: binDir,
      },
      () => {},
    );
    await hGemDarwin.close();
    const gemDarwinData = JSON.parse(fs.readFileSync(gemDarwinCap, "utf8")) as {
      home: string;
      geminiCliHome?: string;
      geminiForceFileStorage?: string;
    };
    assert.equal(gemDarwinData.home, realHome);
    assert.equal(
      gemDarwinData.geminiCliHome,
      path.join(appDataDir, "isolated-homes", "gemini", "ps-gem-darwin"),
    );
    assert.equal(gemDarwinData.geminiForceFileStorage, "true");
  });

  it("allows coordinated worktree bundles (members inside cwd) without additionalDirectories while rejecting scattered external roots", async () => {
    const base = makeTempDir("oe-acp-bundle-");
    const binDir = path.join(base, "bin");
    const appDataDir = path.join(base, "app-data");
    const bundleDir = path.join(base, "bundle");
    const memberA = path.join(bundleDir, "repo-a");
    const memberB = path.join(bundleDir, "repo-b");
    const externalRepo = path.join(base, "external-repo");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(appDataDir, { recursive: true });
    fs.mkdirSync(memberA, { recursive: true });
    fs.mkdirSync(memberB, { recursive: true });
    fs.mkdirSync(externalRepo, { recursive: true });

    const minimalAcpScript = `
      const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
      rl.on("line", (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          process.stdout.write(JSON.stringify({
            id: msg.id,
            result: {
              protocolVersion: 1,
              agentCapabilities: { loadSession: false },
              agentInfo: { name: "agy", version: "1.6.2" }
            }
          }) + "\\n");
        } else if (msg.method === "session/new") {
          process.stdout.write(JSON.stringify({
            id: msg.id,
            result: { sessionId: "sess-bundle-1" }
          }) + "\\n");
        }
      });
    `;
    writeMockAgyBinary(binDir, minimalAcpScript, { name: "agy", versionOutput: "1.6.2" });

    const driver = new GeminiAcpDriver({ kind: "agy" });
    // 1. Worktree bundle: members strictly inside cwd -> succeeds without additionalDirectories!
    const handle = await driver.startOrResumeSession(
      {
        sessionId: "ps-bundle-ok",
        threadId: "th-bundle-ok",
        capabilityProfile: "code-execution",
        localApprovalMode: "accept-edits",
        environmentKind: "git-worktree",
        cwd: bundleDir,
        writableRoots: [memberA, memberB],
        appDataDir,
        resolvedPath: binDir,
      },
      () => {},
    );
    await handle.close();

    // 2. Scattered external root outside cwd -> fails closed with MULTI_ROOT_REQUIRES_WORKTREE!
    await assert.rejects(
      () =>
        driver.startOrResumeSession(
          {
            sessionId: "ps-scattered-fail",
            threadId: "th-scattered-fail",
            capabilityProfile: "code-execution",
            localApprovalMode: "accept-edits",
            environmentKind: "granted-folder",
            cwd: memberA,
            writableRoots: [memberA, externalRepo],
            appDataDir,
            resolvedPath: binDir,
          },
          () => {},
        ),
      (err: unknown) =>
        err instanceof Error &&
        (err as { code?: string }).code === "MULTI_ROOT_REQUIRES_WORKTREE",
    );
  });

  it("forwards _meta.antigravity.systemPrompt.append when advertised and auto-recovers once when agy ends empty after a denied tool call (ADR 0106)", async () => {
    const base = makeTempDir("oe-agy-recovery-");
    const binDir = path.join(base, "bin");
    const appDataDir = path.join(base, "appdata");
    const scratchCwd = path.join(base, "scratch");
    const capturePath = path.join(base, "capture.json");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(appDataDir, { recursive: true });
    fs.mkdirSync(scratchCwd, { recursive: true });

    const recoveryScript = `
      const capturePath = ${JSON.stringify(capturePath)};
      const state = { newSessionMeta: null, prompts: [], permResults: [] };
      const save = () => fs.writeFileSync(capturePath, JSON.stringify(state));
      let activePromptId = null;
      let promptCount = 0;

      const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
      rl.on("line", (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.id !== undefined && !msg.method) {
          state.permResults.push(msg.result);
          save();
          // Simulate agy 1.6.6: emit tool_call_update failed + immediately end_turn with zero text!
          process.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "agy-rec-1",
              update: {
                sessionUpdate: "tool_call_update",
                toolCallId: "tc-ls",
                status: "failed",
                rawOutput: "permission check failed for command ls -la: user denied permission to run command"
              }
            }
          }) + "\\n");
          process.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            id: activePromptId,
            result: { stopReason: "end_turn" }
          }) + "\\n");
          return;
        }
        if (msg.method === "initialize") {
          process.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: 1,
              agentCapabilities: {
                loadSession: true,
                _meta: { antigravity: { systemPrompt: { append: true } } }
              },
              agentInfo: { name: "agy", version: "1.6.6-mock" }
            }
          }) + "\\n");
        } else if (msg.method === "session/new") {
          state.newSessionMeta = msg.params._meta || null;
          save();
          process.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { sessionId: "agy-rec-1" }
          }) + "\\n");
        } else if (msg.method === "session/prompt") {
          promptCount += 1;
          activePromptId = msg.id;
          const promptText = (msg.params.prompt || []).map((b) => b.text || "").join(" ");
          state.prompts.push(promptText);
          save();

          if (promptCount === 1) {
            // Reasoning chunk + blocked run_command
            process.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "agy-rec-1",
                update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Checking status..." } }
              }
            }) + "\\n");
            process.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "agy-rec-1",
                update: {
                  sessionUpdate: "tool_call",
                  toolCallId: "tc-ls",
                  title: "ls -la",
                  kind: "execute",
                  status: "in_progress",
                  rawInput: { CommandLine: "ls -la" }
                }
              }
            }) + "\\n");
            process.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              id: 500,
              method: "session/request_permission",
              params: {
                sessionId: "agy-rec-1",
                toolCall: { toolCallId: "tc-ls", kind: "execute", title: "ls -la", rawInput: { CommandLine: "ls -la" } },
                options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }]
              }
            }) + "\\n");
          } else if (promptCount === 2) {
            // Automatic recovery prompt succeeds with an actual answer!
            process.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "agy-rec-1",
                update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Recovered workspace status report from MCP." } }
              }
            }) + "\\n");
            process.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { stopReason: "end_turn" }
            }) + "\\n");
          } else if (promptCount === 3) {
            // Turn 2: first attempt denied -> empty end_turn
            process.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "agy-rec-1",
                update: {
                  sessionUpdate: "tool_call",
                  toolCallId: "tc-ls-2",
                  title: "ls -la",
                  kind: "execute",
                  status: "in_progress",
                  rawInput: { CommandLine: "ls -la" }
                }
              }
            }) + "\\n");
            process.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "agy-rec-1",
                update: {
                  sessionUpdate: "tool_call_update",
                  toolCallId: "tc-ls-2",
                  status: "failed",
                  rawOutput: "user denied permission to run command"
                }
              }
            }) + "\\n");
            process.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { stopReason: "end_turn" }
            }) + "\\n");
          } else {
            // Turn 2 recovery attempt ALSO ends empty -> driver must fail explicitly without looping!
            process.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { stopReason: "end_turn" }
            }) + "\\n");
          }
        }
      });
    `;

    writeMockAgyBinary(binDir, recoveryScript, { name: "agy", versionOutput: "1.6.6" });
    const driver = new GeminiAcpDriver({ kind: "agy" });
    const events: DriverSessionEvent[] = [];

    const handle = await driver.startOrResumeSession(
      {
        sessionId: "ps-agy-recovery",
        threadId: "th-agy-recovery",
        capabilityProfile: "business",
        environmentKind: "workspace-only",
        cwd: scratchCwd,
        systemPromptAppend: "[Business Data Mode]\nUse owneverything MCP tools.\n[/Business Data Mode]",
        appDataDir,
        resolvedPath: binDir,
      },
      (ev) => events.push(ev),
    );

    try {
      // Turn 1: denied ls -la -> empty end_turn -> auto-continues once -> completes with answer!
      await handle.sendTurn({
        turnId: "turn-rec-1",
        prompt: "What can you see about how the workspace has been running?",
        executionPolicy: {
          capabilityProfile: "business",
          localApprovalMode: "standard",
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
        events.some((e) => e.type === "turn_completed" && e.turnId === "turn-rec-1"),
      );
      const completed1 = events.find(
        (e): e is Extract<DriverSessionEvent, { type: "turn_completed" }> =>
          e.type === "turn_completed" && e.turnId === "turn-rec-1",
      );
      assert.equal(completed1?.finalText, "Recovered workspace status report from MCP.");

      // Turn 2: denied ls -la -> recovery also returns empty -> emits turn_failed cleanly (no infinite loop!)
      await handle.sendTurn({
        turnId: "turn-rec-2",
        prompt: "Second turn still empty after retry",
        executionPolicy: {
          capabilityProfile: "business",
          localApprovalMode: "standard",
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
        events.some((e) => e.type === "turn_failed" && e.turnId === "turn-rec-2"),
      );
      const failed2 = events.find(
        (e): e is Extract<DriverSessionEvent, { type: "turn_failed" }> =>
          e.type === "turn_failed" && e.turnId === "turn-rec-2",
      );
      assert.equal(failed2?.errorCode, "POLICY_DENIED");
      assert.ok(failed2?.errorMessage.includes("ls -la"));
      assert.ok(failed2?.errorMessage.includes("business"));

      const captured = JSON.parse(fs.readFileSync(capturePath, "utf8")) as {
        newSessionMeta: { antigravity?: { systemPrompt?: { append?: string } } } | null;
        prompts: string[];
      };
      assert.equal(
        captured.newSessionMeta?.antigravity?.systemPrompt?.append,
        "[Business Data Mode]\nUse owneverything MCP tools.\n[/Business Data Mode]",
      );
      assert.equal(captured.prompts.length, 4);
      assert.ok(captured.prompts[1]!.includes("ls -la"));
      assert.ok(captured.prompts[1]!.includes("owneverything MCP tools"));
    } finally {
      await handle.close();
    }
  });

  it("never auto-continues after user interrupt or explicit human denial, and recovers even with pre-denial text and missing tool_call_update (ADR 0106)", async () => {
    const base = makeTempDir("oe-agy-edge-recovery-");
    const binDir = path.join(base, "bin");
    const appDataDir = path.join(base, "appdata");
    const grantedDir = path.join(base, "repo");
    const capturePath = path.join(base, "capture.json");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(appDataDir, { recursive: true });
    fs.mkdirSync(grantedDir, { recursive: true });

    const edgeScript = `
      const capturePath = ${JSON.stringify(capturePath)};
      const state = { prompts: [], cancels: 0 };
      const save = () => fs.writeFileSync(capturePath, JSON.stringify(state));
      let activePromptId = null;
      let mode = null;
      const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
      rl.on("line", (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.id !== undefined && !msg.method) {
          if (mode === "interrupt_race") {
            // Delay slightly so interrupt() arrives while prompt is finishing with end_turn
            setTimeout(() => {
              process.stdout.write(JSON.stringify({
                jsonrpc: "2.0",
                id: activePromptId,
                result: { stopReason: "end_turn" }
              }) + "\\n");
            }, 80);
          } else if (mode === "human_deny") {
            process.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "agy-edge-1",
                update: {
                  sessionUpdate: "tool_call_update",
                  toolCallId: "tc-human-1",
                  status: "failed",
                  rawOutput: "user denied permission"
                }
              }
            }) + "\\n");
            process.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              id: activePromptId,
              result: { stopReason: "end_turn" }
            }) + "\\n");
          } else if (mode === "prefill_no_update") {
            // Omit tool_call_update entirely and return end_turn after pre-denial text!
            process.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              id: activePromptId,
              result: { stopReason: "end_turn" }
            }) + "\\n");
          }
          return;
        }
        if (msg.method === "initialize") {
          process.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { protocolVersion: 1, agentCapabilities: { loadSession: true } }
          }) + "\\n");
        } else if (msg.method === "session/new") {
          process.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { sessionId: "agy-edge-1" }
          }) + "\\n");
        } else if (msg.method === "session/cancel") {
          state.cancels += 1;
          save();
        } else if (msg.method === "session/prompt") {
          activePromptId = msg.id;
          const text = (msg.params.prompt || []).map((b) => b.text || "").join("\\n");
          state.prompts.push(text);
          save();
          if (text === "INTERRUPT_RACE") {
            mode = "interrupt_race";
            process.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              id: 700,
              method: "session/request_permission",
              params: {
                sessionId: "agy-edge-1",
                toolCall: { toolCallId: "tc-race", kind: "execute", title: "ls -la" },
                options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }]
              }
            }) + "\\n");
          } else if (text === "HUMAN_DENY") {
            mode = "human_deny";
            process.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "agy-edge-1",
                update: {
                  sessionUpdate: "tool_call",
                  toolCallId: "tc-human-1",
                  title: "rm -rf build",
                  kind: "execute",
                  status: "in_progress"
                }
              }
            }) + "\\n");
            process.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              id: 701,
              method: "session/request_permission",
              params: {
                sessionId: "agy-edge-1",
                toolCall: { toolCallId: "tc-human-1", kind: "execute", title: "rm -rf build" },
                options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }]
              }
            }) + "\\n");
          } else if (text === "PREFILL_NO_UPDATE") {
            mode = "prefill_no_update";
            process.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "agy-edge-1",
                update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Let me check..." } }
              }
            }) + "\\n");
            process.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              id: 702,
              method: "session/request_permission",
              params: {
                sessionId: "agy-edge-1",
                toolCall: { toolCallId: "tc-pre", kind: "execute", title: "ls -la" },
                options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }]
              }
            }) + "\\n");
          } else {
            // Auto-continuation after PREFILL_NO_UPDATE
            process.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "agy-edge-1",
                update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: " Here is the MCP answer." } }
              }
            }) + "\\n");
            process.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              id: activePromptId,
              result: { stopReason: "end_turn" }
            }) + "\\n");
          }
        }
      });
    `;

    writeMockAgyBinary(binDir, edgeScript, { name: "agy", versionOutput: "1.6.6" });
    const driver = new GeminiAcpDriver({ kind: "agy" });

    // 1. Interrupt racing with empty end_turn in business mode -> turn_interrupted, NO second prompt
    const bizEvents: DriverSessionEvent[] = [];
    const bizHandle = await driver.startOrResumeSession(
      {
        sessionId: "ps-edge-biz",
        threadId: "th-edge-biz",
        capabilityProfile: "business",
        environmentKind: "workspace-only",
        cwd: grantedDir,
        appDataDir,
        resolvedPath: binDir,
      },
      (ev) => bizEvents.push(ev),
    );
    try {
      await bizHandle.sendTurn({
        turnId: "t-race",
        prompt: "INTERRUPT_RACE",
        executionPolicy: {
          capabilityProfile: "business",
          localApprovalMode: "standard",
          workspaceAuthority: {
            read: "allow",
            internal_write: "allow",
            external_effect: "confirm",
            destructive: "confirm",
            admin: "confirm",
          },
        },
      });
      await new Promise((r) => setTimeout(r, 25));
      await bizHandle.interrupt();
      await waitUntil(() =>
        bizEvents.some((e) => e.type === "turn_interrupted" && e.turnId === "t-race"),
      );
      const afterRace = JSON.parse(fs.readFileSync(capturePath, "utf8")) as {
        prompts: string[];
      };
      assert.equal(afterRace.prompts.length, 1);

      // 2. Pre-denial text + missing tool_call_update in business mode STILL triggers recovery
      await bizHandle.sendTurn({
        turnId: "t-prefill",
        prompt: "PREFILL_NO_UPDATE",
        executionPolicy: {
          capabilityProfile: "business",
          localApprovalMode: "standard",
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
        bizEvents.some((e) => e.type === "turn_completed" && e.turnId === "t-prefill"),
      );
      const completedPrefill = bizEvents.find(
        (e): e is Extract<DriverSessionEvent, { type: "turn_completed" }> =>
          e.type === "turn_completed" && e.turnId === "t-prefill",
      );
      assert.ok(completedPrefill?.finalText?.includes("Here is the MCP answer."));
    } finally {
      await bizHandle.close();
    }

    // 3. Explicit human denial in code-execution (standard) does NOT auto-continue
    const codeEvents: DriverSessionEvent[] = [];
    const codeHandle = await driver.startOrResumeSession(
      {
        sessionId: "ps-edge-code",
        threadId: "th-edge-code",
        capabilityProfile: "code-execution",
        environmentKind: "granted-folder",
        cwd: grantedDir,
        appDataDir,
        resolvedPath: binDir,
      },
      (ev) => {
        codeEvents.push(ev);
        if (ev.type === "interaction_requested") {
          void codeHandle.resolveInteraction(ev.interactionId, {
            decision: "reject",
          });
        }
      },
    );
    try {
      await codeHandle.sendTurn({
        turnId: "t-human-deny",
        prompt: "HUMAN_DENY",
        executionPolicy: {
          capabilityProfile: "code-execution",
          localApprovalMode: "standard",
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
        codeEvents.some(
          (e) => e.type === "turn_completed" && e.turnId === "t-human-deny",
        ),
      );
      const afterHumanDeny = JSON.parse(fs.readFileSync(capturePath, "utf8")) as {
        prompts: string[];
      };
      // Only the single original HUMAN_DENY prompt (no bogus policy continuation)
      assert.deepEqual(afterHumanDeny.prompts, ["HUMAN_DENY"]);
    } finally {
      await codeHandle.close();
    }

    // 4. agy folder-read policy denial without tool_call_update still triggers recovery
    const roEvents: DriverSessionEvent[] = [];
    const roHandle = await driver.startOrResumeSession(
      {
        sessionId: "ps-edge-ro",
        threadId: "th-edge-ro",
        capabilityProfile: "folder-read",
        environmentKind: "granted-folder",
        cwd: grantedDir,
        appDataDir,
        resolvedPath: binDir,
      },
      (ev) => roEvents.push(ev),
    );
    try {
      await roHandle.sendTurn({
        turnId: "t-ro-prefill",
        prompt: "PREFILL_NO_UPDATE",
        executionPolicy: {
          capabilityProfile: "folder-read",
          localApprovalMode: "standard",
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
        roEvents.some(
          (e) => e.type === "turn_completed" && e.turnId === "t-ro-prefill",
        ),
      );
      const roCompleted = roEvents.find(
        (e): e is Extract<DriverSessionEvent, { type: "turn_completed" }> =>
          e.type === "turn_completed" && e.turnId === "t-ro-prefill",
      );
      assert.ok(roCompleted?.finalText?.includes("Here is the MCP answer."));
    } finally {
      await roHandle.close();
    }

    // 5. Permission-only policy denial on agy folder-write (and abort signal before driver.interrupt())
    const fwEvents: DriverSessionEvent[] = [];
    const fwHandle = await driver.startOrResumeSession(
      {
        sessionId: "ps-edge-fw",
        threadId: "th-edge-fw",
        capabilityProfile: "folder-write",
        environmentKind: "granted-folder",
        cwd: grantedDir,
        appDataDir,
        resolvedPath: binDir,
      },
      (ev) => fwEvents.push(ev),
    );
    try {
      await fwHandle.sendTurn({
        turnId: "t-fw-prefill",
        prompt: "PREFILL_NO_UPDATE",
        executionPolicy: {
          capabilityProfile: "folder-write",
          localApprovalMode: "standard",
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
        fwEvents.some(
          (e) => e.type === "turn_completed" && e.turnId === "t-fw-prefill",
        ),
      );
      const fwCompleted = fwEvents.find(
        (e): e is Extract<DriverSessionEvent, { type: "turn_completed" }> =>
          e.type === "turn_completed" && e.turnId === "t-fw-prefill",
      );
      assert.ok(fwCompleted?.finalText?.includes("Here is the MCP answer."));

      // Synchronous AbortSignal aborts empty end_turn recovery BEFORE handle.interrupt() is even called
      const ac = new AbortController();
      await fwHandle.sendTurn({
        turnId: "t-fw-sig",
        prompt: "INTERRUPT_RACE",
        signal: ac.signal,
        executionPolicy: {
          capabilityProfile: "folder-write",
          localApprovalMode: "standard",
          workspaceAuthority: {
            read: "allow",
            internal_write: "allow",
            external_effect: "confirm",
            destructive: "confirm",
            admin: "confirm",
          },
        },
      });
      ac.abort();
      await waitUntil(() =>
        fwEvents.some(
          (e) => e.type === "turn_interrupted" && e.turnId === "t-fw-sig",
        ),
      );
    } finally {
      await fwHandle.close();
    }
  });
});
