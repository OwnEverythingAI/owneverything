import assert from "node:assert/strict";
import fs from "node:fs";
import http, { type Server } from "node:http";
import type { Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { SemanticMcpGateway } from "./gateway/semantic-gateway.ts";
import { FakeDriver } from "./providers/fake-driver.ts";
import { SessionPool } from "./providers/session-pool.ts";
import type {
  ProviderDriver,
  ProviderSessionHandle,
  StartDriverSessionParams,
} from "./providers/types.ts";
import { ThreadStore } from "./store/thread-store.ts";
import { DEFAULT_WORKSPACE_AUTHORITY, ThreadHost } from "./thread-host.ts";
import { WorkspaceConnectionRegistry } from "./workspace-connection.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function startUpstreamStub(bigTextBytes = 0) {
  const sockets = new Set<Socket>();
  const upstreamToolCalls: Array<{ name: string; args: Record<string, unknown> }> = [];

  const allTools = [
    {
      name: "crm_deal_search",
      description: "Search CRM deals",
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
      name: "crm_deal_update",
      description: "Update CRM deal",
      inputSchema: { type: "object" },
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
    {
      name: "workspace_approval_approve",
      description: "Approve workspace approval",
      inputSchema: { type: "object" },
      _meta: {
        "owneverything/action": {
          canonicalName: "workspace.approval.approve",
          riskTier: "external_effect",
          mutation: true,
          destructive: true,
          external: false,
        },
      },
    },
  ];

  const server: Server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) {
      chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as Uint8Array));
    }
    const bodyText = Buffer.concat(chunks).toString("utf8");

    if (req.method === "POST" && req.url === "/api/actions") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ result: [{ id: "user-1", role: "owner" }] }));
      return;
    }

    if (req.method === "POST" && req.url?.startsWith("/api/mcp")) {
      const rpc = JSON.parse(bodyText) as {
        id: unknown;
        method: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      if (rpc.method === "tools/list") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              tools: allTools,
              _meta: { "owneverything/catalogVersion": "v1" },
            },
          }),
        );
        return;
      }
      if (rpc.method === "tools/call") {
        const name = rpc.params?.name ?? "";
        const args = rpc.params?.arguments ?? {};
        upstreamToolCalls.push({ name, args });

        if (name === "actions_describe") {
          const actions = Array.isArray(args["actions"])
            ? (args["actions"] as string[])
            : [];
          const payload = {
            actions: actions.map((a) => ({
              name: a,
              canonicalName: a,
              kind: "write",
            })),
          };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                content: [{ type: "text", text: JSON.stringify(payload) }],
                structuredContent: payload,
              },
            }),
          );
          return;
        }

        const payload =
          bigTextBytes > 0
            ? { ok: true, data: "X".repeat(bigTextBytes) }
            : { ok: true };
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              content: [{ type: "text", text: JSON.stringify(payload) }],
              structuredContent: payload,
            },
          }),
        );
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
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    upstreamToolCalls,
    close: async () => {
      for (const s of sockets) s.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

describe("Gateway & Spill Regressions", () => {
  it("blocks separator-obfuscated hard-blocked actions in actions_describe before upstream dispatch", async () => {
    const appDataDir = makeTempDir("oe-chal-desc-");
    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
    });
    const upstream = await startUpstreamStub();
    const registry = new WorkspaceConnectionRegistry({ store });
    const gateway = new SemanticMcpGateway({ registry, store });

    try {
      await gateway.start();
      const conn = await registry.connectPaired({
        id: "ws-chal-1",
        name: "Chal",
        baseUrl: upstream.baseUrl,
        token: "oe_user_chal",
        installationId: "inst-chal-1",
      });
      await store.createThread({
        id: "th-chal-1",
        title: "Chal",
        workspaceConnectionId: conn.id,
        executionPolicy: {
          workspaceAuthority: DEFAULT_WORKSPACE_AUTHORITY,
          capabilityProfile: "business",
        },
        environmentKind: "workspace-only",
        environmentConfig: {},
        originKind: "user",
        originRef: null,
        connection: conn,
      });
      await store.acceptTurn({
        threadId: "th-chal-1",
        turnId: "turn-chal-1",
        userMessageId: "msg-chal-1",
        text: "describe",
        attachments: [],
        providerSessionId: null,
        principalKind: "human",
        triggerKind: "user_message",
      });

      const session = gateway.issueSession({
        threadId: "th-chal-1",
        turnId: "turn-chal-1",
        workspaceConnectionId: conn.id,
        memberId: conn.memberId,
        generation: conn.generation,
        executionPolicy: {
          workspaceAuthority: DEFAULT_WORKSPACE_AUTHORITY,
          capabilityProfile: "business",
        },
        principalKind: "human",
        triggerKind: "user_message",
      });

      const callsBefore = upstream.upstreamToolCalls.length;
      const res = await fetch(session.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${session.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "desc-slash",
          method: "tools/call",
          params: {
            name: "actions_describe",
            arguments: {
              actions: ["workspace.approval/approve", "workspace.approval@approve"],
            },
          },
        }),
      });
      const json = (await res.json()) as {
        result: {
          structuredContent: {
            actions: Array<{ name: string }>;
            notFound?: string[];
          };
        };
      };

      assert.equal(
        upstream.upstreamToolCalls.length,
        callsBefore,
        "Separator-obfuscated blocked actions must not reach upstream actions_describe",
      );
      assert.equal(json.result.structuredContent.actions.length, 0);
      assert.deepEqual(json.result.structuredContent.notFound, [
        "workspace.approval/approve",
        "workspace.approval@approve",
      ]);
    } finally {
      await gateway.close();
      await upstream.close();
      await store.close();
    }
  });

  it("spills >64 KiB MCP tool execution receipts without retaining full untruncated result in SQLite", async () => {
    const appDataDir = makeTempDir("oe-chal-blob-");
    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
    });
    const upstream = await startUpstreamStub(80 * 1024);
    const registry = new WorkspaceConnectionRegistry({ store });
    const gateway = new SemanticMcpGateway({ registry, store });

    try {
      await gateway.start();
      const conn = await registry.connectPaired({
        id: "ws-chal-2",
        name: "Chal 2",
        baseUrl: upstream.baseUrl,
        token: "oe_user_chal2",
        installationId: "inst-chal-2",
      });
      await store.createThread({
        id: "th-chal-2",
        title: "Blob Receipt",
        workspaceConnectionId: conn.id,
        executionPolicy: {
          workspaceAuthority: DEFAULT_WORKSPACE_AUTHORITY,
          capabilityProfile: "business",
        },
        environmentKind: "workspace-only",
        environmentConfig: {},
        originKind: "user",
        originRef: null,
        connection: conn,
      });
      await store.acceptTurn({
        threadId: "th-chal-2",
        turnId: "turn-chal-2",
        userMessageId: "msg-chal-2",
        text: "run big tool",
        attachments: [],
        providerSessionId: null,
        principalKind: "human",
        triggerKind: "user_message",
      });

      const session = gateway.issueSession({
        threadId: "th-chal-2",
        turnId: "turn-chal-2",
        workspaceConnectionId: conn.id,
        memberId: conn.memberId,
        generation: conn.generation,
        executionPolicy: {
          workspaceAuthority: DEFAULT_WORKSPACE_AUTHORITY,
          capabilityProfile: "business",
        },
        principalKind: "human",
        triggerKind: "user_message",
      });

      const res = await fetch(session.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${session.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "big-receipt",
          method: "tools/call",
          params: {
            name: "actions_run",
            arguments: {
              action: "crm.deal.update",
              retryKey: "rk-chal-big",
              input: {},
            },
          },
        }),
      });
      assert.equal(res.status, 200);

      const snap = await store.getThreadSnapshot("th-chal-2");
      const exec = snap.toolExecutions.find((e) => e.retryKey === "rk-chal-big");
      assert.ok(exec?.receipt);
      assert.equal(exec.receipt["truncated"], true);
      assert.equal(typeof exec.receipt["blobPath"], "string");
      const serializedBytes = Buffer.byteLength(JSON.stringify(exec.receipt), "utf8");
      assert.ok(
        serializedBytes <= 16 * 1024,
        `Expected spilled receipt_json in SQLite to be bounded (<=16 KiB), got ${serializedBytes} bytes`,
      );
    } finally {
      await gateway.close();
      await upstream.close();
      await store.close();
    }
  });

  it("spills >64 KiB tool_call output on ThreadHost events instead of storing inline in thread_events", async () => {
    const appDataDir = makeTempDir("oe-chal-evblob-");
    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
    });
    const host = new ThreadHost({
      store,
      appDataDir,
      drivers: [
        new FakeDriver({
          toolInvoker: async () => ({
            status: "succeeded",
            output: "Y".repeat(80 * 1024),
          }),
        }),
      ],
    });

    try {
      const { thread } = await host.createThread({
        title: "Big Tool Event",
        workspaceConnectionId: "local",
      });
      await host.sendTurn({ threadId: thread.id, text: "[script:tool]" });

      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        const snap = await host.getThreadSnapshot(thread.id);
        if (snap.turns.length > 0 && snap.turns.every((t) => t.status === "completed")) {
          break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }

      const evRes = await store.listThreadEventsAfter(thread.id, 0);
      const toolEv = evRes.events.find(
        (e) => e.kind === "tool_call" && e.payload["status"] === "succeeded",
      );
      assert.ok(toolEv);
      const payloadBytes = Buffer.byteLength(JSON.stringify(toolEv.payload), "utf8");
      assert.ok(
        payloadBytes <= 16 * 1024,
        `Expected tool_call event payload in SQLite to be bounded (<=16 KiB) with blob spill, got ${payloadBytes} bytes`,
      );
    } finally {
      await host.close();
      await store.close();
    }
  });
});

describe("Stage 1 Challenger Regressions", () => {
  it("evicts fenced session from SessionPool when startOrResumeSession is interrupted mid-flight", async () => {
    const appDataDir = makeTempDir("oe-chal-pool-fence-");
    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
      blobsDir: path.join(appDataDir, "blobs"),
    });
    const pool = new SessionPool({
      maxConcurrentTurns: 2,
      maxWarmProcesses: 4,
    });

    let releaseStart!: () => void;
    let handleClosed = false;
    const driver: ProviderDriver = {
      capabilities: {
        id: "codex",
        displayName: "Codex",
        supportedProfiles: ["business"],
        streaming: true,
        durableResume: true,
        cooperativeInterrupt: true,
        steerWhileRunning: false,
        compaction: false,
        supportsMcpHttp: false,
      },
      probe: async () => ({
        available: true,
        version: "0.177.0",
        binaryPath: "/bin/true",
        errorCode: null,
        error: null,
      }),
      startOrResumeSession: async (params: StartDriverSessionParams) => {
        const handle: ProviderSessionHandle = {
          sessionId: params.sessionId,
          remoteSessionId: "rem-fenced",
          providerVersion: "0.177.0",
          sendTurn: async () => ({ accepted: true }),
          interrupt: async () => {},
          resolveInteraction: async () => {},
          close: async () => {
            handleClosed = true;
            await pool.markChildExited(params.sessionId);
          },
        };
        await new Promise<void>((resolve) => {
          releaseStart = resolve;
        });
        // Real CLI drivers register into sessionPool before returning handle.
        await pool.registerSession({
          sessionId: params.sessionId,
          threadId: params.threadId,
          providerId: "codex",
          workspaceConnectionId: "local",
          handle,
        });
        return handle;
      },
    };

    const host = new ThreadHost({
      store,
      appDataDir,
      drivers: new Map([["codex", driver]]),
      sessionPool: pool,
      defaultProviderId: "codex",
    });

    try {
      const { thread } = await host.createThread({
        title: "Fenced SessionPool Leak",
        workspaceConnectionId: "local",
        providerId: "codex",
      });

      await host.sendTurn({ threadId: thread.id, text: "Start hung session" });
      for (let i = 0; i < 40 && !releaseStart; i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.ok(releaseStart, "Expected driver startOrResumeSession to be in flight");

      const intRes = await host.interrupt(thread.id);
      assert.equal(intRes.interrupted, true);

      // Let hung startOrResumeSession resolve after interrupt
      releaseStart();
      for (let i = 0; i < 40 && !handleClosed; i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(handleClosed, true);
      assert.equal(
        pool.getStats().totalSessions,
        0,
        "Fenced session must be evicted from SessionPool and not leaked",
      );
    } finally {
      await host.close();
      await pool.close();
      await store.close();
    }
  });

  it("escalates turn to unknown_outcome and does not auto-drain queued inputs when driver emits turn_interrupted after an unknown_outcome tool execution", async () => {
    const appDataDir = makeTempDir("oe-chal-unknown-int-");
    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
      blobsDir: path.join(appDataDir, "blobs"),
    });
    const registry = new WorkspaceConnectionRegistry({ store });

    const sockets = new Set<Socket>();
    const server: Server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) {
        chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as Uint8Array));
      }
      const bodyText = Buffer.concat(chunks).toString("utf8");
      if (req.method === "POST" && req.url === "/api/actions") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            result: { id: "user-1", memberId: "user-1", role: "owner" },
          }),
        );
        return;
      }
      if (req.method === "POST" && req.url?.startsWith("/api/mcp")) {
        const rpc = JSON.parse(bodyText) as { id: unknown; method: string };
        if (rpc.method === "tools/list") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                _meta: { "owneverything/catalogVersion": "v1" },
                tools: [
                  {
                    name: "crm_deal_update",
                    description: "Update CRM deal",
                    inputSchema: { type: "object" },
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
            }),
          );
          return;
        }
        if (rpc.method === "tools/call") {
          res.writeHead(503, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Upstream 503" }));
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
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const gateway = new SemanticMcpGateway({ registry, store });
    let turnStarts = 0;
    const driver: ProviderDriver = {
      capabilities: {
        id: "codex",
        displayName: "Codex",
        supportedProfiles: ["business"],
        streaming: true,
        durableResume: true,
        cooperativeInterrupt: true,
        steerWhileRunning: false,
        compaction: false,
        supportsMcpHttp: true,
      },
      probe: async () => ({
        available: true,
        version: "0.177.0",
        binaryPath: "/bin/true",
        errorCode: null,
        error: null,
      }),
      startOrResumeSession: async (params, emit) => {
        const savedUrl = params.gatewayUrl;
        const savedToken = params.gatewayToken;
        return {
          sessionId: params.sessionId,
          remoteSessionId: "rem-unknown-int",
          providerVersion: "0.177.0",
          sendTurn: async (input) => {
            turnStarts += 1;
            const mcpRes = await fetch(input.gatewayUrl ?? savedUrl!, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${input.gatewayToken ?? savedToken}`,
              },
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: { name: "crm_deal_update", arguments: { id: "d-1" } },
              }),
            });
            await mcpRes.json();
            emit({
              type: "turn_interrupted",
              turnId: input.turnId,
              reason: "cancelled_after_uncertain_tool",
            });
            return { accepted: true };
          },
          interrupt: async () => {},
          resolveInteraction: async () => {},
          close: async () => {},
        };
      },
    };

    const host = new ThreadHost({
      store,
      appDataDir,
      drivers: new Map([["codex", driver]]),
      gateway,
      connectionRegistry: registry,
      defaultProviderId: "codex",
    });

    try {
      await gateway.start();
      await registry.connectPaired({
        id: "ws-chal-unk",
        name: "Chal Unk",
        baseUrl,
        token: "oe_user_chal_unk",
        installationId: "inst-chal-unk",
      });
      const { thread } = await host.createThread({
        title: "Unknown Outcome Interrupt",
        workspaceConnectionId: "ws-chal-unk",
        providerId: "codex",
      });

      await host.sendTurn({ threadId: thread.id, text: "Run uncertain tool" });
      await host.enqueueFollowUp({
        threadId: thread.id,
        text: "Queued follow-up must stay queued",
      });

      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        const snap = await host.getThreadSnapshot(thread.id);
        if (
          snap.turns.length > 0 &&
          snap.turns[0]!.status !== "accepted" &&
          snap.turns[0]!.status !== "running"
        ) {
          break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      await new Promise((r) => setTimeout(r, 80));

      const snap = await host.getThreadSnapshot(thread.id);
      assert.equal(snap.turns[0]?.status, "unknown_outcome");
      assert.equal(snap.thread.status, "unknown_outcome");
      assert.equal(
        turnStarts,
        1,
        "Queued follow-up must NOT auto-drain after unknown_outcome",
      );
      assert.equal(snap.queuedInputs.length, 1);
    } finally {
      await host.close();
      await gateway.close();
      for (const s of sockets) s.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
      await store.close();
    }
  });
});
