import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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

async function waitUntilAstra(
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

describe("Astra PR #50 P1/P2 Sidecar Regressions", () => {
  it("P1 #1: held MCP mutation + interrupt settles unknown_outcome with 0 follow-up dispatches, restart equivalence, and boot propagation onto terminal turn", async () => {
    const appDataDir = makeTempDir("oe-astra-p1-1-");
    const dbPath = path.join(appDataDir, "threads.db");
    const blobsDir = path.join(appDataDir, "blobs");

    let holdCall = true;
    let releaseCall: (() => void) | null = null;
    const sockets = new Set<Socket>();
    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) {
        chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as Uint8Array));
      }
      const body = Buffer.concat(chunks).toString("utf8");
      if (req.method === "POST" && req.url === "/api/actions") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            result: [{ id: "mem-p1-1", name: "Alice", role: "owner" }],
          }),
        );
        return;
      }
      if (req.method === "POST" && req.url?.startsWith("/api/mcp")) {
        const rpc = JSON.parse(body) as { id: unknown; method: string };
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
                    description: "Update deal",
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
          if (holdCall) {
            await new Promise<void>((resolve) => {
              releaseCall = resolve;
            });
            // Destroy socket to simulate abort/rejection after interrupt
            res.destroy();
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: { content: [{ type: "text", text: '{"ok":true}' }] },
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
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    let turnDispatches = 0;
    const store1 = await ThreadStore.open({ dbPath, blobsDir });
    const registry1 = new WorkspaceConnectionRegistry({ store: store1 });
    const gateway1 = new SemanticMcpGateway({ registry: registry1, store: store1 });
    const driver1: ProviderDriver = {
      capabilities: {
        id: "fake",
        displayName: "Fake",
        supportedProfiles: ["business"],
        streaming: true,
        durableResume: false,
        cooperativeInterrupt: true,
        steerWhileRunning: false,
        compaction: false,
        supportsMcpHttp: true,
      },
      probe: async () => ({
        available: true,
        version: "1.0.0",
        binaryPath: "fake",
        errorCode: null,
        error: null,
      }),
      startOrResumeSession: async (params) => ({
        sessionId: params.sessionId,
        remoteSessionId: null,
        providerVersion: "1.0.0",
        sendTurn: async (input) => {
          turnDispatches += 1;
          void fetch(input.gatewayUrl ?? params.gatewayUrl!, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${input.gatewayToken ?? params.gatewayToken}`,
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: "p1-1-call",
              method: "tools/call",
              params: {
                name: "crm_deal_update",
                arguments: { id: "d1", retryKey: "rk-p1-1" },
              },
            }),
          }).catch(() => {});
          return { accepted: true as const };
        },
        interrupt: async () => {},
        resolveInteraction: async () => {},
        close: async () => {},
      }),
    };
    const host1 = new ThreadHost({
      store: store1,
      appDataDir,
      gateway: gateway1,
      connectionRegistry: registry1,
      drivers: [driver1],
      defaultProviderId: "fake",
    });

    let threadId = "";
    let bootThreadId = "";
    let snapBeforeRestart: Awaited<ReturnType<ThreadHost["getThreadSnapshot"]>>;
    try {
      await gateway1.start();
      await registry1.connectPaired({
        id: "ws-p1-1",
        name: "P1-1",
        baseUrl,
        token: "oe_user_p1_1",
        installationId: "inst-p1-1",
        memberId: "mem-p1-1",
      });

      const created = await host1.createThread({
        workspaceConnectionId: "ws-p1-1",
        providerId: "fake",
      });
      threadId = created.thread.id;

      await host1.sendTurn({ threadId, text: "Run held mutation" });
      await waitUntilAstra(() => releaseCall !== null);

      await host1.enqueueFollowUp({
        threadId,
        text: "Follow-up must not dispatch",
      });

      const intr = await host1.interrupt(threadId);
      assert.equal(intr.interrupted, true);
      (releaseCall as (() => void) | null)?.();
      await new Promise((r) => setTimeout(r, 40));

      assert.equal(turnDispatches, 1, "Follow-up must never be dispatched");
      snapBeforeRestart = await host1.getThreadSnapshot(threadId);
      assert.equal(snapBeforeRestart.turns[0]!.status, "unknown_outcome");
      assert.equal(snapBeforeRestart.thread.status, "unknown_outcome");
      assert.equal(snapBeforeRestart.queuedInputs.length, 1);
      assert.equal(snapBeforeRestart.queuedInputs[0]!.status, "queued");
      assert.equal(snapBeforeRestart.toolExecutions[0]!.status, "unknown_outcome");

      // Seed a second thread with an already-completed parent turn + orphaned dispatched tool_execution
      const created2 = await host1.createThread({
        workspaceConnectionId: "ws-p1-1",
        providerId: "fake",
      });
      bootThreadId = created2.thread.id;
      const accepted = await store1.acceptTurn({
        threadId: bootThreadId,
        turnId: "turn-done-parent",
        userMessageId: "msg-done-u",
        text: "Completed turn with lingering dispatched tool",
        attachments: [],
        providerSessionId: null,
        principalKind: "human",
        triggerKind: "user_message",
      });
      await store1.updateTurnStatus({
        turnId: accepted.turn.id,
        threadId: bootThreadId,
        status: "completed",
        eventKind: "turn_completed",
        eventPayload: { turnId: accepted.turn.id },
      });
      await store1.logToolIntent({
        id: "te-orphan-done",
        threadId: bootThreadId,
        turnId: accepted.turn.id,
        workspaceConnectionId: "ws-p1-1",
        canonicalAction: "crm.deal.update",
        viaTool: "actions_run",
        riskTier: "internal_write",
        retryKey: "rk-orphan-done",
        inputSummary: {},
        status: "dispatched",
      });
    } finally {
      await host1.close();
      await gateway1.close();
      await store1.close();
    }

    // Restart: reopen SQLite store + ThreadHost, run reconcileOnBoot(), verify equivalence & propagation
    const store2 = await ThreadStore.open({ dbPath, blobsDir });
    const registry2 = new WorkspaceConnectionRegistry({ store: store2 });
    const events2: import("./types.ts").ThreadEvent[] = [];
    const host2 = new ThreadHost({
      store: store2,
      appDataDir,
      connectionRegistry: registry2,
      drivers: [new FakeDriver()],
      hooks: { onThreadEvent: (e) => events2.push(e) },
    });
    try {
      await registry2.connectPaired({
        id: "ws-p1-1",
        name: "P1-1",
        baseUrl,
        token: "oe_user_p1_1",
        installationId: "inst-p1-1",
        memberId: "mem-p1-1",
      });
      await host2.reconcileOnBoot({
        verifyDispatchedTool: async () => ({
          status: "unknown_outcome",
          errorMessage: "Receipt absent after restart",
        }),
      });

      const snapAfterRestart = await host2.getThreadSnapshot(threadId);
      assert.equal(snapAfterRestart.thread.status, snapBeforeRestart!.thread.status);
      assert.equal(snapAfterRestart.turns[0]!.status, "unknown_outcome");
      assert.equal(snapAfterRestart.queuedInputs.length, 1);
      assert.equal(snapAfterRestart.queuedInputs[0]!.status, "queued");
      assert.equal(snapAfterRestart.toolExecutions[0]!.status, "unknown_outcome");

      const bootSnap = await host2.getThreadSnapshot(bootThreadId);
      assert.equal(bootSnap.turns[0]!.status, "unknown_outcome");
      assert.equal(bootSnap.thread.status, "unknown_outcome");
      assert.ok(
        events2.some(
          (e) =>
            e.threadId === bootThreadId &&
            e.kind === "turn_unknown_outcome" &&
            e.payload.reconciledOnBoot === true,
        ),
      );
    } finally {
      await host2.close();
      for (const s of sockets) s.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
      await store2.close();
    }
  });

  it("P1 #3 & P2 #9: preserves restrictive queued executionPolicy/provider/effort across restart + transient offline failure and enforces internal_write='deny' on drain", async () => {
    const appDataDir = makeTempDir("oe-astra-p1-3-");
    const dbPath = path.join(appDataDir, "threads.db");
    const blobsDir = path.join(appDataDir, "blobs");

    const upstream = await startUpstreamStub();
    const restrictedDriver: ProviderDriver = {
      capabilities: {
        id: "restricted-drv",
        displayName: "Restricted Driver",
        supportedProfiles: ["business"],
        streaming: true,
        durableResume: false,
        cooperativeInterrupt: true,
        steerWhileRunning: false,
        compaction: false,
        supportsMcpHttp: true,
      },
      probe: async () => ({
        available: true,
        version: "1.0.0",
        binaryPath: "restricted",
        errorCode: null,
        error: null,
      }),
      startOrResumeSession: async (params, emit) => ({
        sessionId: params.sessionId,
        remoteSessionId: null,
        providerVersion: "1.0.0",
        sendTurn: async (input) => {
          seenDriverStarts.push({
            providerId: "restricted-drv",
            effort: input.effort ?? null,
          });
          emit({ type: "turn_started", turnId: input.turnId });
          const res = await fetch(input.gatewayUrl ?? params.gatewayUrl!, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${input.gatewayToken ?? params.gatewayToken}`,
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: "restrict-1",
              method: "tools/call",
              params: {
                name: "crm_deal_update",
                arguments: { id: "d-deny", retryKey: "rk-p1-3-deny" },
              },
            }),
          });
          const json = (await res.json()) as {
            result?: { isError?: boolean; content?: Array<{ text?: string }> };
          };
          gatewayCallErrorText = json.result?.content?.[0]?.text ?? "";
          emit({
            type: "assistant_delta",
            turnId: input.turnId,
            delta: gatewayCallErrorText,
          });
          emit({
            type: "turn_completed",
            turnId: input.turnId,
            finalText: gatewayCallErrorText,
          });
          return { accepted: true as const };
        },
        interrupt: async () => {},
        resolveInteraction: async () => {},
        close: async () => {},
      }),
    };

    const callsBefore = upstream.upstreamToolCalls.length;
    const seenDriverStarts: Array<{ providerId: string; effort: string | null }> = [];
    let gatewayCallErrorText = "";

    const store1 = await ThreadStore.open({ dbPath, blobsDir });
    const registry1 = new WorkspaceConnectionRegistry({ store: store1 });
    const gateway1 = new SemanticMcpGateway({ registry: registry1, store: store1 });
    const host1 = new ThreadHost({
      store: store1,
      appDataDir,
      gateway: gateway1,
      connectionRegistry: registry1,
      drivers: [new FakeDriver({ id: "fake", chunkDelayMs: 60 }), restrictedDriver],
      defaultProviderId: "fake",
    });

    let threadId = "";
    try {
      await gateway1.start();
      await registry1.connectPaired({
        id: "ws-p1-3",
        name: "P1-3",
        baseUrl: upstream.baseUrl,
        token: "oe_user_p1_3",
        installationId: "inst-p1-3",
        memberId: "mem-p1-3",
      });

      const created = await host1.createThread({
        workspaceConnectionId: "ws-p1-3",
        providerId: "fake",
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
      threadId = created.thread.id;

      await host1.sendTurn({
        threadId,
        text: "[chunks:Wait1|Wait2][delay:80]",
      });
      await host1.enqueueFollowUp({
        threadId,
        text: "Run restricted tool after restart",
        providerId: "restricted-drv",
        effort: "low",
        executionPolicy: {
          capabilityProfile: "business",
          workspaceAuthority: {
            read: "allow",
            internal_write: "deny",
            external_effect: "deny",
            destructive: "deny",
            admin: "deny",
          },
        },
      });
      await host1.close();
      await gateway1.close();
      await store1.close();
    } catch (err) {
      await host1.close().catch(() => {});
      await gateway1.close().catch(() => {});
      await store1.close().catch(() => {});
      await upstream.close();
      throw err;
    }

    // Boot 2: test P2 #9 transient offline failure preserving queued row, then reconnect & drain with P1 #3 policy enforcement
    const store2 = await ThreadStore.open({ dbPath, blobsDir });
    const registry2 = new WorkspaceConnectionRegistry({ store: store2 });
    const gateway2 = new SemanticMcpGateway({ registry: registry2, store: store2 });

    const host2 = new ThreadHost({
      store: store2,
      appDataDir,
      gateway: gateway2,
      connectionRegistry: registry2,
      drivers: [new FakeDriver({ chunkDelayMs: 5 }), restrictedDriver],
      defaultProviderId: "fake",
    });

    try {
      await gateway2.start();
      await registry2.hydrateFromStore();
      // Reconcile while offline -> stranded turn becomes interrupted, drain hits transient offline error, queued item MUST stay 'queued'
      await host2.reconcileOnBoot();
      // Trigger an interrupt while offline so #dispatchNextQueuedInput hits transient offline error
      const snapWhileOffline = await host2.getThreadSnapshot(threadId);
      assert.equal(snapWhileOffline.queuedInputs.length, 1);
      assert.equal(snapWhileOffline.queuedInputs[0]!.status, "queued");

      // Connect workspace, run a quick turn whose completion drains the persisted queued follow-up
      await registry2.connectPaired({
        id: "ws-p1-3",
        name: "P1-3",
        baseUrl: upstream.baseUrl,
        token: "oe_user_p1_3",
        installationId: "inst-p1-3",
        memberId: "mem-p1-3",
      });
      await host2.sendTurn({ threadId, text: "[chunks:KickDrain][delay:5]" });
      await waitUntilAstra(() => seenDriverStarts.length === 1);
      await waitUntilAstra(async () => {
        const s = await host2.getThreadSnapshot(threadId);
        return s.turns.length === 3 && s.turns[2]!.status === "completed";
      });

      assert.deepEqual(seenDriverStarts, [
        { providerId: "restricted-drv", effort: "low" },
      ]);
      assert.match(gatewayCallErrorText, /DENIED:.*internal_write/i);
      assert.equal(
        upstream.upstreamToolCalls.length,
        callsBefore,
        "Restricted internal_write='deny' must block upstream MCP dispatch",
      );
    } finally {
      await host2.close();
      await gateway2.close();
      await upstream.close();
      await store2.close();
    }
  });

  it("P1 #5: real SemanticMcpGateway desktop_confirmation pauses GeminiAcpDriver 120ms watchdog and completes cleanly after approval", async () => {
    const { GeminiAcpDriver } = await import("./providers/gemini-acp-driver.ts");
    const appDataDir = makeTempDir("oe-astra-p1-5-");
    const binDir = path.join(appDataDir, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const mockAgyPath = path.join(binDir, "agy");
    fs.writeFileSync(
      mockAgyPath,
      `#!${process.execPath}
const readline = require("node:readline");
if (process.argv.includes("--version")) {
  process.stdout.write("1.6.0\\n");
  process.exit(0);
}
if (!process.argv.includes("acp")) {
  process.exit(0);
}
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } }) + "\\n");
  } else if (msg.method === "session/new") {
    const mcpUrl = msg.params?.mcpServers?.[0]?.url || "";
    const headers = msg.params?.mcpServers?.[0]?.headers || [];
    const authHeader = (headers.find((h) => h.name === "Authorization") || {}).value || "";
    globalThis.__gw = { mcpUrl, authHeader };
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-gw-1" } }) + "\\n");
  } else if (msg.method === "session/prompt") {
    const gw = globalThis.__gw;
    const res = await fetch(gw.mcpUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: gw.authHeader },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "acp-mcp-1",
        method: "tools/call",
        params: { name: "crm_deal_update", arguments: { id: "d-acp", retryKey: "rk-acp-wd-1" } },
      }),
    });
    const out = await res.json();
    const text = out?.result?.content?.[0]?.text || "done";
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "acp-gw-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ACP confirmed: " + text } } }
    }) + "\\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
  }
});
`,
      { mode: 0o755 },
    );

    const upstream = await startUpstreamStub();
    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
      blobsDir: path.join(appDataDir, "blobs"),
    });
    const registry = new WorkspaceConnectionRegistry({ store });
    const events: import("./types.ts").ThreadEvent[] = [];
    const gateway = new SemanticMcpGateway({
      registry,
      store,
      hooks: { onThreadEvent: (e) => events.push(e) },
    });
    const agyDriver = new GeminiAcpDriver({
      kind: "agy",
      sourceAgyAppDataDir: path.join(appDataDir, "none"),
      sourceGeminiDir: path.join(appDataDir, "none"),
      firstResponseTimeoutMs: 120,
      inactivityTimeoutMs: 120,
    });
    const host = new ThreadHost({
      store,
      appDataDir,
      gateway,
      connectionRegistry: registry,
      drivers: [agyDriver],
      defaultProviderId: "agy",
      resolvedPath: `${binDir}:${process.env["PATH"] ?? ""}`,
      hooks: { onThreadEvent: (e) => events.push(e) },
    });

    try {
      await gateway.start();
      await registry.connectPaired({
        id: "ws-p1-5",
        name: "P1-5",
        baseUrl: upstream.baseUrl,
        token: "oe_user_p1_5",
        installationId: "inst-p1-5",
        memberId: "mem-p1-5",
      });
      const { thread } = await host.createThread({
        workspaceConnectionId: "ws-p1-5",
        providerId: "agy",
        executionPolicy: {
          capabilityProfile: "business",
          workspaceAuthority: {
            read: "allow",
            internal_write: "confirm",
            external_effect: "confirm",
            destructive: "confirm",
            admin: "confirm",
          },
        },
      });
      const sent = await host.sendTurn({
        threadId: thread.id,
        text: "Trigger ACP gateway confirmation",
      });
      await waitUntilAstra(() =>
        events.some(
          (e) =>
            e.kind === "interaction_requested" &&
            e.turnId === sent.turnId &&
            e.payload.kind === "desktop_confirmation",
        ),
      );

      // Wait > 2x 120ms watchdog while user reviews desktop_confirmation
      await new Promise((r) => setTimeout(r, 260));
      const midSnap = await host.getThreadSnapshot(thread.id);
      assert.equal(midSnap.turns[0]!.status, "waiting_interaction");

      const dcEv = events.find(
        (e): e is Extract<import("./types.ts").ThreadEvent, { kind: "interaction_requested" }> =>
          e.kind === "interaction_requested" && e.turnId === sent.turnId,
      )!;
      await host.resolveInteraction({
        threadId: thread.id,
        interactionId: dcEv.payload.interactionId,
        decision: "approve",
      });
      await waitUntilAstra(() =>
        events.some((e) => e.kind === "turn_completed" && e.turnId === sent.turnId),
      );

      const finalSnap = await host.getThreadSnapshot(thread.id);
      assert.equal(finalSnap.turns[0]!.status, "completed");
      assert.match(
        finalSnap.messages.find((m) => m.role === "assistant")?.content.text ?? "",
        /ACP confirmed:/,
      );
    } finally {
      await host.close();
      await gateway.close();
      await upstream.close();
      await store.close();
    }
  });

  it("P2 #6 & P2 #7: startup commit-fence failure on disappeared cwd releases SessionPool slot, and hung interrupt deadline allows subsequent subscribe & sendTurn", async () => {
    const appDataDir = makeTempDir("oe-astra-p2-67-");
    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
      blobsDir: path.join(appDataDir, "blobs"),
    });
    const pool = new SessionPool({ maxConcurrentTurns: 2, maxWarmProcesses: 4 });

    let releaseDisappearedStart: (() => void) | null = null;
    let closedHandles = 0;
    let hangInterrupt = true;
    const events: import("./types.ts").ThreadEvent[] = [];

    const driver: ProviderDriver = {
      capabilities: {
        id: "p2-drv",
        displayName: "P2 Driver",
        supportedProfiles: ["business", "folder-read"],
        streaming: true,
        durableResume: false,
        cooperativeInterrupt: true,
        steerWhileRunning: false,
        compaction: false,
        supportsMcpHttp: false,
      },
      probe: async () => ({
        available: true,
        version: "1.0.0",
        binaryPath: "p2-drv",
        errorCode: null,
        error: null,
      }),
      startOrResumeSession: async (params, emit) => {
        const handle: ProviderSessionHandle = {
          sessionId: params.sessionId,
          remoteSessionId: null,
          providerVersion: "1.0.0",
          sendTurn: async (input) => {
            emit({ type: "turn_started", turnId: input.turnId });
            if (!input.prompt.trimEnd().endsWith("HANG_INTERRUPT")) {
              emit({ type: "assistant_delta", turnId: input.turnId, delta: "Recovered ok" });
              emit({ type: "turn_completed", turnId: input.turnId, finalText: "Recovered ok" });
            }
            return { accepted: true as const };
          },
          interrupt: async () => {
            if (hangInterrupt) {
              await new Promise<void>(() => {});
            }
          },
          resolveInteraction: async () => {},
          close: async () => {
            closedHandles += 1;
            await pool.markChildExited(params.sessionId);
          },
        };
        if (params.cwd.includes("disappear")) {
          await new Promise<void>((resolve) => {
            releaseDisappearedStart = resolve;
          });
          await pool.registerSession({
            sessionId: params.sessionId,
            threadId: params.threadId,
            providerId: "p2-drv",
            workspaceConnectionId: "local",
            handle,
          });
        }
        return handle;
      },
    };

    const grantedRoot = path.join(appDataDir, "granted");
    const disappearDir = path.join(grantedRoot, "disappear");
    fs.mkdirSync(disappearDir, { recursive: true });

    const host = new ThreadHost({
      store,
      appDataDir,
      drivers: [driver],
      defaultProviderId: "p2-drv",
      sessionPool: pool,
      grantedFolders: [grantedRoot],
      interruptTimeoutMs: 90,
      hooks: { onThreadEvent: (e) => events.push(e) },
    });

    try {
      // P2 #6: disappeared cwd during startup fails commit fence -> turn_failed + closed handle + released pool slot
      const { thread: tFence } = await host.createThread({
        workspaceConnectionId: "local",
        providerId: "p2-drv",
        capabilityProfile: "folder-read",
        environmentKind: "granted-folder",
        environmentConfig: { cwd: disappearDir },
        confirmEscalation: true,
      });
      const fenceTurn = await host.sendTurn({
        threadId: tFence.id,
        text: "Wait while cwd disappears",
      });
      await waitUntilAstra(() => releaseDisappearedStart !== null);
      fs.rmSync(disappearDir, { recursive: true, force: true });
      releaseDisappearedStart!();

      await waitUntilAstra(() =>
        events.some((e) => e.kind === "turn_failed" && e.turnId === fenceTurn.turnId),
      );
      const fenceSnap = await host.getThreadSnapshot(tFence.id);
      assert.equal(fenceSnap.turns[0]!.status, "failed");
      assert.equal(closedHandles, 1);
      assert.equal(pool.getStats().totalSessions, 0);
      assert.equal(host.activeTurnsCount, 0);

      // P2 #7: hung interrupt obeys interruptTimeoutMs and leaves subscribe + subsequent sendTurn unblocked
      const { thread: tInt } = await host.createThread({
        workspaceConnectionId: "local",
        providerId: "p2-drv",
      });
      await host.sendTurn({ threadId: tInt.id, text: "HANG_INTERRUPT" });
      await waitUntilAstra(() =>
        events.some((e) => e.threadId === tInt.id && e.kind === "turn_started"),
      );

      const t0 = Date.now();
      const intr = await host.interrupt(tInt.id);
      assert.equal(intr.interrupted, true);
      assert.ok(Date.now() - t0 < 1_000);

      hangInterrupt = false;
      const sub = await host.subscribe({ threadId: tInt.id });
      assert.equal(sub.snapshot.turns[0]!.status, "interrupted");

      const follow = await host.sendTurn({ threadId: tInt.id, text: "Second turn after hung interrupt" });
      await waitUntilAstra(() =>
        events.some((e) => e.kind === "turn_completed" && e.turnId === follow.turnId),
      );
      const finalSnap = await host.getThreadSnapshot(tInt.id);
      assert.equal(finalSnap.turns[1]!.status, "completed");
    } finally {
      await host.close();
      await pool.close();
      await store.close();
    }
  });

  it("P2 #8: oversized snapshot and event pages stay strictly below Rust 8 MiB NDJSON cap while getMessageBlob chunks >4 MiB cleanly", async () => {
    const appDataDir = makeTempDir("oe-astra-p2-8-");
    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
      blobsDir: path.join(appDataDir, "blobs"),
    });
    const pool = new SessionPool();

    const fiveMiB = 5 * 1024 * 1024;
    const hugeBody = "A".repeat(fiveMiB) + "\nEND_FIVE_MIB";
    const bigToolPayload = "T".repeat(30_000); // under 32 KiB spill threshold so 150 events exceed 3.5 MiB event page cap

    const blobDriver: ProviderDriver = {
      capabilities: {
        id: "codex",
        displayName: "Codex",
        supportedProfiles: ["business", "folder-read"],
        streaming: true,
        durableResume: false,
        cooperativeInterrupt: true,
        steerWhileRunning: false,
        compaction: false,
        supportsMcpHttp: false,
      },
      async probe() {
        return {
          providerId: "codex",
          available: true,
          version: "1.0.0",
          binaryPath: "codex",
          installed: true,
          authenticated: true,
          checkedAt: new Date().toISOString(),
        };
      },
      async startOrResumeSession(params, emit) {
        return {
          sessionId: params.sessionId,
          remoteSessionId: null,
          providerVersion: "1.0.0",
          async sendTurn(input) {
            emit({ type: "turn_started", turnId: input.turnId });
            if (input.prompt.trimEnd().endsWith("MEGA_BODY")) {
              emit({ type: "assistant_delta", turnId: input.turnId, delta: hugeBody });
              emit({ type: "turn_completed", turnId: input.turnId, finalText: hugeBody });
              return { accepted: true as const };
            }
            for (let i = 0; i < 10; i++) {
              emit({
                type: "tool_call",
                turnId: input.turnId,
                toolCallId: `tc-${input.turnId}-${i}`,
                toolName: "bulk_read",
                canonicalAction: "bulk.read",
                riskTier: "read",
                inputSummary: { i },
                status: "succeeded",
                output: bigToolPayload,
              });
            }
            emit({ type: "assistant_delta", turnId: input.turnId, delta: "ok" });
            emit({ type: "turn_completed", turnId: input.turnId, finalText: "ok" });
            return { accepted: true as const };
          },
          async interrupt() {},
          async resolveInteraction() {},
          async close() {},
        };
      },
    };

    const host = new ThreadHost({
      store,
      appDataDir,
      drivers: [blobDriver],
      defaultProviderId: "codex",
      sessionPool: pool,
    });

    try {
      const created = await host.createThread({
        workspaceConnectionId: "local",
        title: "Oversized NDJSON Cap",
        providerId: "codex",
        capabilityProfile: "business",
      });

      // Add 15 turns * 10 * 60 KB = ~9 MB of inline tool_call event data to force multi-page byte-budgeted event paging
      for (let t = 0; t < 15; t++) {
        await host.sendTurn({
          threadId: created.thread.id,
          text: `BULK_${t}`,
        });
        await waitUntilAstra(async () => {
          const snap = await host.getThreadSnapshot(created.thread.id);
          return (
            snap.turns.length === t + 1 &&
            snap.turns[t]!.status === "completed"
          );
        });
      }

      // Final turn emits >5 MiB assistant body so it stays in the latest snapshot window with truncated: true
      await host.sendTurn({
        threadId: created.thread.id,
        text: "MEGA_BODY",
      });
      await waitUntilAstra(async () => {
        const snap = await host.getThreadSnapshot(created.thread.id);
        return (
          snap.turns.length === 16 &&
          snap.turns[15]!.status === "completed"
        );
      });

      const maxNdjsonBytes = 8 * 1024 * 1024;
      const snap = await host.getThreadSnapshot(created.thread.id);
      const snapBytes = Buffer.byteLength(JSON.stringify(snap), "utf8");
      assert.ok(
        snapBytes < maxNdjsonBytes,
        `ThreadSnapshot (${snapBytes} bytes) must stay below Rust 8 MiB cap (${maxNdjsonBytes})`,
      );

      const sub = await host.subscribe({ threadId: created.thread.id });
      const subBytes = Buffer.byteLength(JSON.stringify(sub), "utf8");
      assert.ok(
        subBytes < maxNdjsonBytes,
        `ThreadSubscribeResult (${subBytes} bytes) must stay below Rust 8 MiB cap`,
      );

      const hugeMsg = snap.messages.find(
        (m) => m.role === "assistant" && m.content.truncated === true,
      );
      assert.ok(hugeMsg, "Expected >5 MiB assistant message to be truncated in snapshot");
      assert.equal(hugeMsg.content.byteLen, Buffer.byteLength(hugeBody, "utf8"));

      // Reassemble full >5 MiB message via chunked getMessageBlob calls
      let nextOffset: number | null = 0;
      let chunkCount = 0;
      let assembled = "";
      while (nextOffset !== null) {
        const page = await host.getMessageBlob({
          threadId: created.thread.id,
          messageId: hugeMsg.id,
          offset: nextOffset,
        });
        const pageBytes = Buffer.byteLength(JSON.stringify(page), "utf8");
        assert.ok(
          pageBytes < maxNdjsonBytes,
          `getMessageBlob chunk (${pageBytes} bytes) must stay below Rust 8 MiB cap`,
        );
        assembled += page.text;
        chunkCount += 1;
        nextOffset = page.hasMore ? page.nextOffset : null;
      }
      assert.ok(chunkCount >= 3, `Expected >= 3 chunks for 5 MiB body, got ${chunkCount}`);
      assert.equal(assembled, hugeBody);

      // Verify getEvents paginates below Rust 8 MiB cap and replays cleanly
      let afterSeq = 0;
      let pageCount = 0;
      let totalEvents = 0;
      while (true) {
        const evPage = await host.getEvents({
          threadId: created.thread.id,
          afterSeq,
          limit: 500,
        });
        const evPageBytes = Buffer.byteLength(JSON.stringify(evPage), "utf8");
        assert.ok(
          evPageBytes < maxNdjsonBytes,
          `getEvents page (${evPageBytes} bytes) must stay below Rust 8 MiB cap`,
        );
        pageCount += 1;
        totalEvents += evPage.events.length;
        if (!evPage.hasMore) break;
        assert.ok(evPage.nextAfterSeq > afterSeq);
        afterSeq = evPage.nextAfterSeq;
      }
      assert.ok(pageCount >= 2, `Expected multi-page event pagination for ~9 MiB events, got ${pageCount}`);
      assert.ok(totalEvents >= 150);
    } finally {
      await host.close();
      await pool.close();
      await store.close();
    }
  });

  it("Re-review P1 #1: finishProjectedTurn('completed') escalates to unknown_outcome and dispatches 0 queued follow-ups when tool_execution is unknown_outcome", async () => {
    const appDataDir = makeTempDir("oe-astra-rr-p1-1-");
    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
      blobsDir: path.join(appDataDir, "blobs"),
    });
    const pool = new SessionPool();
    const events: import("./types.ts").ThreadEvent[] = [];
    let driverDispatches = 0;

    const projDriver: ProviderDriver = {
      capabilities: {
        id: "codex",
        displayName: "Codex",
        supportedProfiles: ["business"],
        streaming: true,
        durableResume: false,
        cooperativeInterrupt: true,
        steerWhileRunning: false,
        compaction: false,
        supportsMcpHttp: false,
      },
      async probe() {
        return {
          providerId: "codex",
          available: true,
          version: "1.0.0",
          binaryPath: "codex",
          installed: true,
          authenticated: true,
          checkedAt: new Date().toISOString(),
        };
      },
      async startOrResumeSession(params, emit) {
        return {
          sessionId: params.sessionId,
          remoteSessionId: null,
          providerVersion: "1.0.0",
          async sendTurn(input) {
            driverDispatches += 1;
            emit({ type: "turn_started", turnId: input.turnId });
            emit({ type: "turn_completed", turnId: input.turnId, finalText: "Unexpected drain" });
            return { accepted: true as const };
          },
          async interrupt() {},
          async resolveInteraction() {},
          async close() {},
        };
      },
    };

    const host = new ThreadHost({
      store,
      appDataDir,
      drivers: [projDriver],
      defaultProviderId: "codex",
      sessionPool: pool,
      hooks: { onThreadEvent: (e) => events.push(e) },
    });

    try {
      const { thread } = await host.createThread({
        workspaceConnectionId: "local",
        providerId: "codex",
        capabilityProfile: "business",
        title: "Projected Uncertainty",
      });

      const turnId = "turn-proj-uncertain-1";
      await store.acceptTurn({
        threadId: thread.id,
        turnId,
        userMessageId: "msg-proj-u-1",
        text: "Run projected automation",
        attachments: [],
        providerSessionId: null,
        principalKind: "automation",
        triggerKind: "automation",
      });
      await store.logToolIntent({
        id: "te-proj-unc-1",
        threadId: thread.id,
        turnId,
        workspaceConnectionId: "local",
        canonicalAction: "crm.deal.update",
        viaTool: "actions_run",
        riskTier: "internal_write",
        retryKey: "rk-proj-unc-1",
        inputSummary: { id: "d1" },
      });
      await store.updateToolExecution({
        id: "te-proj-unc-1",
        status: "unknown_outcome",
        errorMessage: "Ambiguous remote write",
      });

      await host.enqueueFollowUp({
        threadId: thread.id,
        text: "Follow-up that must NOT drain",
      });

      await host.finishProjectedTurn({
        threadId: thread.id,
        turnId,
        status: "completed",
        finalText: "Projected turn finished",
      });

      // Allow any async queue drain tick to settle if erroneously scheduled
      await new Promise((r) => setTimeout(r, 80));

      const snap = await host.getThreadSnapshot(thread.id);
      assert.equal(snap.turns.length, 1);
      assert.equal(snap.turns[0]!.status, "unknown_outcome");
      assert.equal(snap.thread.status, "unknown_outcome");
      assert.equal(snap.queuedInputs.length, 1);
      assert.equal(snap.queuedInputs[0]!.status, "queued");
      assert.equal(driverDispatches, 0);
      assert.ok(
        events.some(
          (e) => e.kind === "turn_unknown_outcome" && e.turnId === turnId,
        ),
      );
      assert.equal(
        events.some((e) => e.kind === "turn_completed" && e.turnId === turnId),
        false,
      );
    } finally {
      await host.close();
      await pool.close();
      await store.close();
    }
  });

  it("Re-review P1 #2: reconcileOnBoot idempotently escalates already-terminal completed parent turn with unknown_outcome tool_execution and emits single turn_unknown_outcome event", async () => {
    const appDataDir = makeTempDir("oe-astra-rr-p1-2-");
    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
      blobsDir: path.join(appDataDir, "blobs"),
    });
    const events: import("./types.ts").ThreadEvent[] = [];
    const host = new ThreadHost({
      store,
      appDataDir,
      drivers: [new FakeDriver()],
      hooks: { onThreadEvent: (e) => events.push(e) },
    });

    try {
      const { thread } = await host.createThread({
        workspaceConnectionId: "local",
        providerId: "fake",
        capabilityProfile: "business",
        title: "Boot Reconciliation Crash Window",
      });

      const turnId = "turn-boot-crash-1";
      await store.acceptTurn({
        threadId: thread.id,
        turnId,
        userMessageId: "msg-boot-u-1",
        text: "Completed before crash propagation",
        attachments: [],
        providerSessionId: null,
        principalKind: "owner",
        triggerKind: "user",
      });
      await store.updateTurnStatus({
        turnId,
        threadId: thread.id,
        status: "completed",
        finishedAt: new Date().toISOString(),
        eventKind: "turn_completed",
        eventPayload: { turnId },
      });

      // Simulate post-commit crash window: tool_execution is unknown_outcome while parent turn is still 'completed'
      await store.logToolIntent({
        id: "te-boot-crash-1",
        threadId: thread.id,
        turnId,
        workspaceConnectionId: "local",
        canonicalAction: "crm.deal.update",
        viaTool: "actions_run",
        riskTier: "internal_write",
        retryKey: "rk-boot-crash-1",
        inputSummary: { id: "d-boot" },
      });
      await store.updateToolExecution({
        id: "te-boot-crash-1",
        status: "unknown_outcome",
        errorMessage: "Committed before parent escalation",
      });

      await host.reconcileOnBoot();
      await host.reconcileOnBoot();

      const snap = await host.getThreadSnapshot(thread.id);
      assert.equal(snap.turns[0]!.status, "unknown_outcome");
      assert.equal(snap.thread.status, "unknown_outcome");

      const { events: allEvents } = await host.getEvents({
        threadId: thread.id,
        afterSeq: 0,
        limit: 100,
      });
      const unknownEvs = allEvents.filter(
        (e) => e.kind === "turn_unknown_outcome" && e.turnId === turnId,
      );
      assert.equal(
        unknownEvs.length,
        1,
        "Running reconcileOnBoot twice must emit exactly 1 turn_unknown_outcome event",
      );
      assert.equal(
        events.filter(
          (e) => e.kind === "turn_unknown_outcome" && e.turnId === turnId,
        ).length,
        1,
      );
    } finally {
      await host.close();
      await store.close();
    }
  });

  it("Re-review P2 #4: escape-heavy getMessageBlob honors maxBytes, oversized authoritative event throws PAYLOAD_TOO_LARGE while tool_call spills only output, getMessages enforces 3.5 MiB cap with toolCalls, and oversized protected snapshot throws PAYLOAD_TOO_LARGE", async () => {
    const appDataDir = makeTempDir("oe-astra-rr-p2-4-");
    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
      blobsDir: path.join(appDataDir, "blobs"),
    });
    const host = new ThreadHost({
      store,
      appDataDir,
      drivers: [new FakeDriver()],
    });

    try {
      const { thread } = await host.createThread({
        workspaceConnectionId: "local",
        providerId: "fake",
        capabilityProfile: "business",
        title: "NDJSON Cap Hardening",
      });

      // (a) Escape-heavy blob ('"\n\') where JSON serialization roughly doubles raw UTF-8 byte length
      const escapeUnit = '"\\n\\';
      const escapeHeavy = escapeUnit.repeat(120_000); // ~480 KB raw, ~960 KB JSON-escaped
      const escapeMsgId = "msg-escape-heavy";
      await store.upsertMessage({
        id: escapeMsgId,
        threadId: thread.id,
        turnId: null,
        role: "assistant",
        content: {
          text: escapeHeavy,
          blocks: [{ id: "blk-esc", kind: "answer", text: escapeHeavy }],
        },
        finalized: true,
      });

      const maxBytes = 64 * 1024;
      let offset: number | null = 0;
      let assembled = "";
      let chunkCount = 0;
      while (offset !== null) {
        const page = await host.getMessageBlob({
          threadId: thread.id,
          messageId: escapeMsgId,
          offset,
          maxBytes,
        });
        const serializedBytes = Buffer.byteLength(JSON.stringify(page), "utf8");
        assert.ok(
          serializedBytes <= maxBytes,
          `Serialized getMessageBlob page (${serializedBytes} bytes) exceeded maxBytes (${maxBytes})`,
        );
        assembled += page.text;
        chunkCount += 1;
        offset = page.hasMore ? page.nextOffset : null;
      }
      assert.ok(chunkCount >= 8, `Expected >= 8 escape-bounded chunks, got ${chunkCount}`);
      assert.equal(assembled, escapeHeavy);

      // (b) Oversized >3.5 MiB authoritative non-tool_call event rejects with PAYLOAD_TOO_LARGE (no lossy payloadTruncated),
      // while oversized tool_call event spills only `output` (`outputTruncated: true`)
      const giantStr = "G".repeat(3_900_000);
      const giantDiagEv = await store.appendThreadEvent({
        threadId: thread.id,
        kind: "diagnostic",
        payload: { oversizedDetail: giantStr },
      });
      await assert.rejects(
        () =>
          host.getEvents({
            threadId: thread.id,
            afterSeq: giantDiagEv.seq - 1,
            limit: 1,
          }),
        (err: unknown) =>
          err instanceof Error &&
          ((err as { code?: string }).code === "PAYLOAD_TOO_LARGE" ||
            err.message.includes("PAYLOAD_TOO_LARGE")),
      );

      const giantToolEv = await store.appendThreadEvent({
        threadId: thread.id,
        kind: "tool_call",
        payload: {
          toolCallId: "tc-giant-output",
          toolName: "bulk_export",
          canonicalAction: "bulk.export",
          riskTier: "read",
          inputSummary: { query: "all" },
          status: "succeeded",
          output: giantStr,
        },
      });
      const toolEvPage = await host.getEvents({
        threadId: thread.id,
        afterSeq: giantToolEv.seq - 1,
        limit: 10,
      });
      const toolEvBytes = Buffer.byteLength(JSON.stringify(toolEvPage), "utf8");
      assert.ok(
        toolEvBytes <= Math.floor(3.5 * 1024 * 1024),
        `tool_call getEvents page (${toolEvBytes}) must stay <= 3.5 MiB`,
      );
      assert.equal(toolEvPage.events.length, 1);
      const toolPayload = toolEvPage.events[0]!.payload as Record<string, unknown>;
      assert.equal(toolPayload["outputTruncated"], true);
      assert.equal(toolPayload["payloadTruncated"], undefined);
      assert.equal(toolPayload["toolCallId"], "tc-giant-output");

      // (c) getMessages enforces 3.5 MiB serialized byte budget including associated toolCalls
      const msgThread = await host.createThread({
        workspaceConnectionId: "local",
        providerId: "fake",
        capabilityProfile: "business",
        title: "getMessages 3.5 MiB Budget",
      });
      const toolOut28Kb = "M".repeat(28_000);
      for (let t = 0; t < 6; t++) {
        const turnId = `turn-msg-cap-${t}`;
        await store.acceptTurn({
          threadId: msgThread.thread.id,
          turnId,
          userMessageId: `msg-u-cap-${t}`,
          text: `Turn ${t}`,
          attachments: [],
          providerSessionId: null,
          principalKind: "owner",
          triggerKind: "user",
        });
        for (let k = 0; k < 28; k++) {
          await store.appendThreadEvent({
            threadId: msgThread.thread.id,
            turnId,
            kind: "tool_call",
            payload: {
              toolCallId: `tc-cap-${t}-${k}`,
              toolName: "read_item",
              canonicalAction: "item.read",
              riskTier: "read",
              inputSummary: { t, k },
              status: "succeeded",
              output: toolOut28Kb,
            },
          });
        }
        await store.updateTurnStatus({
          turnId,
          threadId: msgThread.thread.id,
          status: "completed",
          finishedAt: new Date().toISOString(),
          eventKind: "turn_completed",
          eventPayload: { turnId },
        });
      }

      const maxMessagesBytes = Math.floor(3.5 * 1024 * 1024);
      const page1 = await host.getMessages({
        threadId: msgThread.thread.id,
        beforeSeq: 9999,
        limit: 100,
      });
      const page1Bytes = Buffer.byteLength(JSON.stringify(page1), "utf8");
      assert.ok(
        page1Bytes <= maxMessagesBytes,
        `getMessages page (${page1Bytes} bytes) exceeded 3.5 MiB cap (${maxMessagesBytes})`,
      );
      assert.equal(page1.hasMore, true);
      assert.ok(page1.messages.length > 0 && page1.messages.length < 6);
      assert.ok(page1.toolCalls.length > 0);
      assert.ok(page1.oldestSeq !== null);

      // (d) Oversized protected snapshot (pending interactions cannot be trimmed) throws PAYLOAD_TOO_LARGE
      const chunk25Kb = "P".repeat(25_000);
      for (let i = 0; i < 180; i++) {
        await store.createInteraction({
          id: `ix-prot-${i}`,
          threadId: thread.id,
          turnId: null,
          kind: "desktop_confirmation",
          title: `Protected Pending Interaction ${i}`,
          payload: { details: chunk25Kb, index: i },
        });
      }

      await assert.rejects(
        () => host.getThreadSnapshot(thread.id),
        (err: unknown) =>
          err instanceof Error &&
          ((err as { code?: string }).code === "PAYLOAD_TOO_LARGE" ||
            err.message.includes("PAYLOAD_TOO_LARGE")),
      );
    } finally {
      await host.close();
      await store.close();
    }
  });

  it("Astra P1 lifecycle decoupling: >4 MiB protected snapshot (PAYLOAD_TOO_LARGE) does not block turn completion or interrupt(), terminalizing turns and releasing SessionPool slot", async () => {
    const appDataDir = makeTempDir("oe-astra-p1-lifecycle-");
    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
      blobsDir: path.join(appDataDir, "blobs"),
    });
    const pool = new SessionPool({ maxConcurrentTurns: 1, maxWarmProcesses: 2 });

    let completeTurn1Now: (() => void) | null = null;
    let turn2Aborted = false;

    const lifecycleDriver: ProviderDriver = {
      capabilities: {
        id: "fake",
        displayName: "Fake Lifecycle",
        supportedProfiles: ["business"],
        streaming: true,
        durableResume: false,
        cooperativeInterrupt: true,
        steerWhileRunning: false,
        compaction: false,
        supportsMcpHttp: false,
      },
      async probe() {
        return {
          providerId: "fake",
          available: true,
          version: "1.0.0",
          binaryPath: "fake",
          installed: true,
          authenticated: true,
          checkedAt: new Date().toISOString(),
        };
      },
      async startOrResumeSession(params, emit) {
        let abortCurrent: (() => void) | null = null;
        return {
          sessionId: params.sessionId,
          remoteSessionId: null,
          providerVersion: "1.0.0",
          async sendTurn(input) {
            emit({ type: "turn_started", turnId: input.turnId });
            if (input.prompt.trimEnd().endsWith("HOLD_FOR_COMPLETE")) {
              void new Promise<void>((resolve) => {
                completeTurn1Now = resolve;
              }).then(() => {
                emit({
                  type: "assistant_delta",
                  turnId: input.turnId,
                  delta: "Completed cleanly despite 4MiB snapshot",
                });
                emit({
                  type: "turn_completed",
                  turnId: input.turnId,
                  finalText: "Completed cleanly despite 4MiB snapshot",
                });
              });
              return { accepted: true as const };
            }
            if (input.prompt.trimEnd().endsWith("HOLD_FOR_INTERRUPT")) {
              void new Promise<void>((resolve) => {
                abortCurrent = resolve;
              }).then(() => {
                turn2Aborted = true;
                emit({
                  type: "turn_interrupted",
                  turnId: input.turnId,
                  reason: "user_interrupt",
                });
              });
              return { accepted: true as const };
            }
            emit({ type: "assistant_delta", turnId: input.turnId, delta: "Slot free" });
            emit({ type: "turn_completed", turnId: input.turnId, finalText: "Slot free" });
            return { accepted: true as const };
          },
          async interrupt() {
            abortCurrent?.();
          },
          async resolveInteraction() {},
          async close() {},
        };
      },
    };

    const host = new ThreadHost({
      store,
      appDataDir,
      drivers: [lifecycleDriver],
      defaultProviderId: "fake",
      sessionPool: pool,
    });

    const chunk25Kb = "Q".repeat(25_000);
    const seedOversizedProtectedSnapshot = async (tid: string, prefix: string) => {
      for (let i = 0; i < 180; i++) {
        await store.createInteraction({
          id: `${prefix}-${i}`,
          threadId: tid,
          turnId: null,
          kind: "desktop_confirmation",
          title: `Oversized Protected Pending ${i}`,
          payload: { details: chunk25Kb, index: i },
        });
      }
      await assert.rejects(
        () => host.getThreadSnapshot(tid),
        (err: unknown) =>
          err instanceof Error &&
          ((err as { code?: string }).code === "PAYLOAD_TOO_LARGE" ||
            err.message.includes("PAYLOAD_TOO_LARGE")),
      );
    };

    const listAllEvents = async (tid: string) => {
      const collected: import("./types.ts").ThreadEvent[] = [];
      let afterSeq = 0;
      while (true) {
        const page = await host.getEvents({ threadId: tid, afterSeq, limit: 500 });
        collected.push(...page.events);
        if (!page.hasMore) break;
        afterSeq = page.nextAfterSeq;
      }
      return collected;
    };

    try {
      // Case 1: Turn completion succeeds while getThreadSnapshot rejects PAYLOAD_TOO_LARGE
      const t1 = await host.createThread({
        workspaceConnectionId: "local",
        providerId: "fake",
        capabilityProfile: "business",
        title: "Complete Under PAYLOAD_TOO_LARGE",
      });
      const sent1 = await host.sendTurn({
        threadId: t1.thread.id,
        text: "HOLD_FOR_COMPLETE",
      });
      await waitUntilAstra(() => completeTurn1Now !== null);

      await seedOversizedProtectedSnapshot(t1.thread.id, "ix-comp");
      completeTurn1Now!();

      await waitUntilAstra(async () => {
        const events = await listAllEvents(t1.thread.id);
        return events.some(
          (e) => e.kind === "turn_completed" && e.turnId === sent1.turnId,
        );
      });
      assert.equal(host.activeTurnsCount, 0);
      assert.equal(pool.getStats().activeTurns, 0);

      // Case 2: interrupt() succeeds while getThreadSnapshot rejects PAYLOAD_TOO_LARGE
      const t2 = await host.createThread({
        workspaceConnectionId: "local",
        providerId: "fake",
        capabilityProfile: "business",
        title: "Interrupt Under PAYLOAD_TOO_LARGE",
      });
      const sent2 = await host.sendTurn({
        threadId: t2.thread.id,
        text: "HOLD_FOR_INTERRUPT",
      });
      await waitUntilAstra(() => pool.getStats().activeTurns === 1);

      await seedOversizedProtectedSnapshot(t2.thread.id, "ix-int");
      await host.interrupt(t2.thread.id);

      await waitUntilAstra(async () => {
        const events = await listAllEvents(t2.thread.id);
        return (
          turn2Aborted &&
          events.some(
            (e) => e.kind === "turn_interrupted" && e.turnId === sent2.turnId,
          )
        );
      });
      assert.equal(host.activeTurnsCount, 0);
      assert.equal(pool.getStats().activeTurns, 0);

      // Verify SessionPool slot (maxConcurrentTurns: 1) was cleanly released for a fresh thread
      const t3 = await host.createThread({
        workspaceConnectionId: "local",
        providerId: "fake",
        capabilityProfile: "business",
        title: "Post-Release Turn",
      });
      await host.sendTurn({ threadId: t3.thread.id, text: "RUN_NORMALLY" });
      await waitUntilAstra(async () => {
        const snap3 = await host.getThreadSnapshot(t3.thread.id);
        return snap3.turns.length === 1 && snap3.turns[0]!.status === "completed";
      });
    } finally {
      await host.close();
      await pool.close();
      await store.close();
    }
  });
});

describe("Stage 2 Challenger Regressions", () => {
  it("concurrent createAndSend with the same clientRequestId cleans up losing worktree, git branch, and promoted scratch directory", async () => {
    const appDataDir = makeTempDir("oe-s2-chal-concurrent-");
    const repoDir = path.join(appDataDir, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "dev@example.com"], {
      cwd: repoDir,
      stdio: "ignore",
    });
    execFileSync("git", ["config", "user.name", "Dev"], {
      cwd: repoDir,
      stdio: "ignore",
    });
    fs.writeFileSync(path.join(repoDir, "README.md"), "hello\n");
    execFileSync("git", ["add", "README.md"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });

    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          member: { id: "mem-s2-c", role: "owner" },
          installationId: "inst-s2-c",
        }),
      );
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;

    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
      blobsDir: path.join(appDataDir, "blobs"),
    });
    const registry = new WorkspaceConnectionRegistry({ store });
    await registry.connectPaired({
      id: "ws-s2-c",
      name: "Stage 2 Concurrent WS",
      baseUrl: `http://127.0.0.1:${port}`,
      token: "oe_user_s2_c",
      installationId: "inst-s2-c",
      memberId: "mem-s2-c",
    });

    const host = new ThreadHost({
      store,
      appDataDir,
      connectionRegistry: registry,
      drivers: [new FakeDriver({ id: "fake", chunkDelayMs: 5 })],
      defaultProviderId: "fake",
      grantedFolders: [repoDir],
      clampCallerPolicy: true,
    });

    try {
      const staged = await host.stageDraftAttachment({
        workspaceConnectionId: "ws-s2-c",
        draftId: "draft-concurrent",
        name: "concurrent.txt",
        mimeType: "text/plain",
        dataBase64: Buffer.from("concurrent payload", "utf8").toString("base64"),
      });

      const [r1, r2] = await Promise.all([
        host.createAndSend({
          clientRequestId: "req-s2-concurrent",
          workspaceConnectionId: "ws-s2-c",
          draftId: "draft-concurrent",
          text: "Concurrent worktree request",
          attachments: [staged.attachment],
          environmentKind: "git-worktree",
          localApprovalMode: "accept-edits",
          environmentConfig: { cwd: repoDir },
          confirmEscalation: true,
        }),
        host.createAndSend({
          clientRequestId: "req-s2-concurrent",
          workspaceConnectionId: "ws-s2-c",
          draftId: "draft-concurrent",
          text: "Concurrent worktree request",
          attachments: [staged.attachment],
          environmentKind: "git-worktree",
          localApprovalMode: "accept-edits",
          environmentConfig: { cwd: repoDir },
          confirmEscalation: true,
        }),
      ]);

      assert.equal(r1.thread.id, r2.thread.id);
      assert.equal(
        Number(r1.idempotentHit) + Number(r2.idempotentHit),
        1,
        "Exactly one concurrent request should commit and the other should be idempotentHit",
      );

      await waitUntilAstra(
        async () =>
          (await host.getThreadSnapshot(r1.thread.id)).turns[0]?.status ===
          "completed",
      );

      const worktreesDir = path.join(appDataDir, "worktrees");
      const wtEntries = fs.existsSync(worktreesDir)
        ? fs.readdirSync(worktreesDir)
        : [];
      assert.deepEqual(
        wtEntries,
        [r1.thread.id],
        `Concurrent idempotentHit leaked orphaned worktree(s): ${JSON.stringify(wtEntries)}`,
      );

      const scratchEntries = fs
        .readdirSync(path.join(appDataDir, "scratch"))
        .filter((name) => name !== "_drafts");
      assert.deepEqual(
        scratchEntries,
        [r1.thread.id],
        `Concurrent idempotentHit leaked orphaned scratch directory: ${JSON.stringify(scratchEntries)}`,
      );

      const branchesRaw = execFileSync("git", ["branch", "--list", "oe/*"], {
        cwd: repoDir,
        encoding: "utf8",
      }).trim();
      const branches = branchesRaw
        .split(/\r?\n/)
        .map((line) => line.replace(/^[*+\s]+/, "").trim())
        .filter(Boolean);
      const winnerBranch = String(r1.thread.environmentConfig["branchName"] ?? "");
      assert.match(winnerBranch, /^oe\/[a-z0-9._/-]+$/);
      assert.deepEqual(
        branches,
        [winnerBranch],
        `Concurrent idempotentHit leaked orphaned git branch: ${JSON.stringify(branches)}`,
      );
    } finally {
      await host.close();
      await store.close();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("createAndSend clientRequestId retry after principal swap never returns another principal's thread", async () => {
    const appDataDir = makeTempDir("oe-s2-chal-principal-");
    let activeMember = "mem-alice";
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          member: { id: activeMember, role: "owner" },
          installationId: "inst-shared",
        }),
      );
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;

    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
      blobsDir: path.join(appDataDir, "blobs"),
    });
    const registry = new WorkspaceConnectionRegistry({ store });
    await registry.connectPaired({
      id: "ws-s2-p",
      name: "Shared WS",
      baseUrl: `http://127.0.0.1:${port}`,
      token: "oe_user_alice",
      installationId: "inst-shared",
      memberId: "mem-alice",
    });

    const host = new ThreadHost({
      store,
      appDataDir,
      connectionRegistry: registry,
      drivers: [new FakeDriver({ id: "fake", chunkDelayMs: 5 })],
      defaultProviderId: "fake",
      clampCallerPolicy: true,
    });

    try {
      const aliceRes = await host.createAndSend({
        clientRequestId: "req-shared-id",
        workspaceConnectionId: "ws-s2-p",
        text: "Alice confidential thread",
        environmentKind: "workspace-only",
      });
      await waitUntilAstra(
        async () =>
          (await host.getThreadSnapshot(aliceRes.thread.id)).turns[0]?.status ===
          "completed",
      );

      // Principal swaps to Bob on the same workspaceConnectionId
      activeMember = "mem-bob";
      await registry.connectPaired({
        id: "ws-s2-p",
        name: "Shared WS",
        baseUrl: `http://127.0.0.1:${port}`,
        token: "oe_user_bob",
        installationId: "inst-shared",
        memberId: "mem-bob",
      });

      let bobOutcome:
        | { kind: "created"; threadId: string; idempotentHit: boolean }
        | { kind: "rejected"; code?: string | undefined };
      try {
        const bobRes = await host.createAndSend({
          clientRequestId: "req-shared-id",
          workspaceConnectionId: "ws-s2-p",
          text: "Bob new thread with same clientRequestId",
          environmentKind: "workspace-only",
        });
        bobOutcome = {
          kind: "created",
          threadId: bobRes.thread.id,
          idempotentHit: bobRes.idempotentHit,
        };
      } catch (err) {
        bobOutcome = {
          kind: "rejected",
          code: (err as { code?: string }).code,
        };
      }

      if (bobOutcome.kind === "created") {
        assert.notEqual(
          bobOutcome.threadId,
          aliceRes.thread.id,
          "Bob must NEVER receive Alice's thread on clientRequestId retry after principal swap",
        );
        assert.equal(bobOutcome.idempotentHit, false);
      } else {
        assert.equal(bobOutcome.code, "PRINCIPAL_MISMATCH");
      }
    } finally {
      await host.close();
      await store.close();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
