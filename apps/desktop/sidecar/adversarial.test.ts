import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http, { type Server } from "node:http";
import type { Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { SemanticMcpGateway } from "./gateway/semantic-gateway.ts";
import { CodexDriver } from "./providers/codex-driver.ts";
import { FakeDriver } from "./providers/fake-driver.ts";
import { GeminiAcpDriver } from "./providers/gemini-acp-driver.ts";
import { SessionPool, type PooledSessionEviction } from "./providers/session-pool.ts";
import type { DriverSessionEvent } from "./providers/types.ts";
import { PairedRunner } from "./runner.ts";
import { ThreadStore } from "./store/thread-store.ts";
import {
  DEFAULT_WORKSPACE_AUTHORITY,
  SidecarRpcError,
  ThreadHost,
  computePersonalReceiptKey,
  computeReceiptLookupHashes,
} from "./thread-host.ts";
import type { ThreadEvent } from "./types.ts";
import { WorkspaceConnectionRegistry } from "./workspace-connection.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 6_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, 15));
  }
}

interface MockAuditRow {
  readonly id: string;
  readonly action: string;
  readonly at: string;
  readonly outcome: string;
  readonly retryKeyHash: string;
  readonly records?: Array<Record<string, unknown>>;
}

interface MockWorkspaceHandle {
  readonly baseUrl: string;
  readonly upstreamToolCalls: Array<{
    readonly name: string;
    readonly arguments: Record<string, unknown>;
    readonly toolsParam: string | null;
  }>;
  readonly memberListCalls: Array<{ readonly token: string }>;
  setIdentity(params: {
    readonly token: string;
    readonly memberId: string;
    readonly tokenId?: string;
    readonly memberRole?: "owner" | "editor" | "viewer";
  }): void;
  addAuditRow(row: MockAuditRow): void;
  setAuditStatus(status: number): void;
  setHoldNextMutationCall(hold: boolean): void;
  releaseHeldMutationCall(status?: number): void;
  waitForHeldMutationCall(): Promise<void>;
  close(): Promise<void>;
}

async function startMockWorkspace(
  initial: {
    readonly token?: string;
    readonly memberId?: string;
    readonly tokenId?: string;
    readonly memberRole?: "owner" | "editor" | "viewer";
  } = {},
): Promise<MockWorkspaceHandle> {
  let activeToken = initial.token ?? "oe_user_adv_alice";
  let activeMemberId = initial.memberId ?? "member-alice";
  let activeTokenId = initial.tokenId ?? "tok-alice";
  let activeRole: "owner" | "editor" | "viewer" = initial.memberRole ?? "owner";
  let auditStatus = 200;
  const auditRows: MockAuditRow[] = [];
  let holdNextMutation = false;
  let heldResponder: ((status?: number) => void) | null = null;
  let heldWaiters: Array<() => void> = [];

  const upstreamToolCalls: Array<{
    readonly name: string;
    readonly arguments: Record<string, unknown>;
    readonly toolsParam: string | null;
  }> = [];
  const memberListCalls: Array<{ readonly token: string }> = [];
  const sockets = new Set<Socket>();

  const allTools = [
    {
      name: "crm_deal_search",
      description: "Search CRM deals",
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
    {
      name: "crm_contact_create",
      description: "Create CRM contact",
      inputSchema: { type: "object", properties: {} },
      _meta: {
        "owneverything/action": {
          canonicalName: "crm.contact.create",
          riskTier: "external_effect",
          mutation: true,
          destructive: false,
          external: true,
        },
      },
    },
    {
      name: "ext_slack_post",
      description: "Post message to Slack",
      inputSchema: { type: "object", properties: {} },
      _meta: {
        "owneverything/action": {
          canonicalName: "ext.slack.post",
          riskTier: "external_effect",
          mutation: true,
          destructive: false,
          external: true,
        },
      },
    },
    {
      name: "workspace_approval_list",
      description: "List workspace approvals",
      inputSchema: { type: "object", properties: {} },
      _meta: {
        "owneverything/action": {
          canonicalName: "workspace.approval.list",
          riskTier: "read",
          mutation: false,
          destructive: false,
          external: false,
        },
      },
    },
    {
      name: "workspace_approval_approve",
      description: "Approve workspace approval",
      inputSchema: { type: "object", properties: {} },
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
    {
      name: "workspace_approval_edit",
      description: "Edit workspace approval",
      inputSchema: { type: "object", properties: {} },
      _meta: {
        "owneverything/action": {
          canonicalName: "workspace.approval.edit",
          riskTier: "internal_write",
          mutation: true,
          destructive: false,
          external: false,
        },
      },
    },
    {
      name: "workspace_approval_policy_publish",
      description: "Publish approval policy",
      inputSchema: { type: "object", properties: {} },
      _meta: {
        "owneverything/action": {
          canonicalName: "workspace.approval.policy.publish",
          riskTier: "admin",
          mutation: true,
          destructive: false,
          external: false,
        },
      },
    },
    {
      name: "workspace_personalToken_issue",
      description: "Issue personal token",
      inputSchema: { type: "object", properties: {} },
      _meta: {
        "owneverything/action": {
          canonicalName: "workspace.personalToken.issue",
          riskTier: "admin",
          mutation: true,
          destructive: false,
          external: false,
        },
      },
    },
    {
      name: "workspace_app_enable",
      description: "Enable workspace app",
      inputSchema: { type: "object", properties: {} },
      _meta: {
        "owneverything/action": {
          canonicalName: "workspace.app.enable",
          riskTier: "admin",
          mutation: true,
          destructive: false,
          external: false,
        },
      },
    },
    {
      name: "automations_schedule_create",
      description: "Create schedule",
      inputSchema: { type: "object", properties: {} },
      _meta: {
        "owneverything/action": {
          canonicalName: "automations.schedule.create",
          riskTier: "internal_write",
          mutation: true,
          destructive: false,
          external: false,
        },
      },
    },
    {
      name: "automations_schedule_update",
      description: "Update schedule",
      inputSchema: { type: "object", properties: {} },
      _meta: {
        "owneverything/action": {
          canonicalName: "automations.schedule.update",
          riskTier: "internal_write",
          mutation: true,
          destructive: false,
          external: false,
        },
      },
    },
  ];

  const hybridTools = [
    { name: "actions_search", description: "Search", inputSchema: { type: "object" } },
    { name: "actions_describe", description: "Describe", inputSchema: { type: "object" } },
    { name: "actions_read", description: "Read", inputSchema: { type: "object" } },
    { name: "actions_run", description: "Run", inputSchema: { type: "object" } },
    { name: "actions_run_destructive", description: "Run destructive", inputSchema: { type: "object" } },
    allTools[0]!,
    allTools[1]!,
    allTools[2]!,
    allTools[3]!,
    allTools[4]!,
  ];

  const server: Server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) {
      chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as Uint8Array));
    }
    const bodyText = Buffer.concat(chunks).toString("utf8");
    const auth = String(req.headers.authorization ?? "");
    const bearer = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    if (bearer !== activeToken) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }

    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");

    if (req.method === "POST" && reqUrl.pathname === "/api/actions") {
      const parsed = JSON.parse(bodyText) as { action: string; input?: Record<string, unknown> };
      if (parsed.action === "workspace.member.list") {
        memberListCalls.push({ token: bearer });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            result: [{ id: activeMemberId, name: "Test Member", role: activeRole }],
            tokenId: activeTokenId,
          }),
        );
        return;
      }
      if (parsed.action === "workspace.audit.list") {
        if (auditStatus !== 200) {
          res.writeHead(auditStatus, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Forbidden" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ result: { rows: auditRows, next: null } }));
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: `Unknown action: ${parsed.action}` }));
      return;
    }

    if (req.method === "POST" && reqUrl.pathname === "/api/mcp") {
      const toolsParam = reqUrl.searchParams.get("tools");
      const rpc = JSON.parse(bodyText) as {
        id: unknown;
        method: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      if (rpc.method === "tools/list") {
        const tools = toolsParam === "all" ? allTools : hybridTools;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              tools,
              _meta: { "owneverything/catalogVersion": "adv-v1" },
            },
          }),
        );
        return;
      }

      if (rpc.method === "tools/call") {
        const callName = rpc.params?.name ?? "";
        const callArgs = rpc.params?.arguments ?? {};
        upstreamToolCalls.push({
          name: callName,
          arguments: callArgs,
          toolsParam,
        });

        const respondNow = (status = 200) => {
          if (res.writableEnded || res.destroyed) return;
          if (status >= 400) {
            res.writeHead(status, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Simulated upstream failure" }));
            return;
          }
          const resolvedAction =
            typeof callArgs["action"] === "string" ? callArgs["action"] : callName;
          const payload =
            resolvedAction === "automations.schedule.update"
              ? {
                  id: String((callArgs["input"] as Record<string, unknown> | undefined)?.["scheduleId"] ?? "sched-1"),
                  updated: true,
                }
              : {
                  id: `rec-${upstreamToolCalls.length}`,
                  ok: true,
                  action: resolvedAction,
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
        };

        if (holdNextMutation) {
          holdNextMutation = false;
          heldResponder = respondNow;
          for (const w of heldWaiters) w();
          heldWaiters = [];
          return;
        }
        respondNow(200);
        return;
      }
    }

    res.writeHead(404);
    res.end();
  });

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    upstreamToolCalls,
    memberListCalls,
    setIdentity(params) {
      activeToken = params.token;
      activeMemberId = params.memberId;
      if (params.tokenId !== undefined) activeTokenId = params.tokenId;
      if (params.memberRole !== undefined) activeRole = params.memberRole;
    },
    addAuditRow(row) {
      auditRows.push(row);
    },
    setAuditStatus(status) {
      auditStatus = status;
    },
    setHoldNextMutationCall(hold) {
      holdNextMutation = hold;
    },
    releaseHeldMutationCall(status = 200) {
      const fn = heldResponder;
      heldResponder = null;
      fn?.(status);
    },
    waitForHeldMutationCall() {
      if (heldResponder) return Promise.resolve();
      return new Promise<void>((resolve) => heldWaiters.push(resolve));
    },
    async close() {
      heldResponder = null;
      for (const s of sockets) s.destroy();
      sockets.clear();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function writeMockCodexBinary(dir: string, scriptBody: string): string {
  const filePath = path.join(dir, "codex");
  const fullScript = `#!${process.execPath}
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");

if (process.argv.includes("--version")) {
  process.stdout.write("codex-cli 0.177.3-adv\\n");
  process.exit(0);
}

${scriptBody}
`;
  fs.writeFileSync(filePath, fullScript, { mode: 0o755 });
  return filePath;
}

function writeMockAgyBinary(dir: string, scriptBody: string): string {
  const filePath = path.join(dir, "agy");
  const fullScript = `#!${process.execPath}
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");

if (process.argv.includes("--version")) {
  process.stdout.write("1.6.0-adv\\n");
  process.exit(0);
}

${scriptBody}
`;
  fs.writeFileSync(filePath, fullScript, { mode: 0o755 });
  return filePath;
}

async function callGatewayMcp(
  url: string,
  token: string,
  method: string,
  params: Record<string, unknown>,
  id: string | number = `rpc-${Math.random().toString(36).slice(2)}`,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  const json = (await res.json()) as Record<string, unknown>;
  return { status: res.status, json };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Recovery & Isolation Release Tests", () => {
  it("crash mid-mutation reconciles via personal receipt or marks unknown_outcome with zero duplicate upstream calls", async () => {
    const appDataDir = makeTempDir("oe-adv-g1-");
    const dbPath = path.join(appDataDir, "threads.db");
    const ws = await startMockWorkspace({
      token: "oe_user_g1",
      memberId: "alice-g1",
      tokenId: "tok-g1",
    });

    try {
      // Phase 1a: Dispatched mutation crashes before ack; server audit confirms receipt -> reconciled succeeded
      const store1 = await ThreadStore.open({ dbPath });
      const reg1 = new WorkspaceConnectionRegistry({ store: store1 });
      await reg1.connectPaired({
        id: "ws-g1",
        name: "Gate 1 WS",
        baseUrl: ws.baseUrl,
        token: "oe_user_g1",
        installationId: "inst-g1",
        memberId: "alice-g1",
        tokenId: "tok-g1",
      });
      const gw1 = new SemanticMcpGateway({ registry: reg1, store: store1 });
      await gw1.start();

      ws.setHoldNextMutationCall(true);

      let crashedDuringDispatch = false;
      const driver1 = new FakeDriver({
        toolInvoker: async (ctx) => {
          assert.ok(ctx.gatewayUrl && ctx.gatewayToken);
          // Fire external MCP write through gateway; upstream holds HTTP response while sidecar crashes
          const pendingFetch = fetch(ctx.gatewayUrl, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${ctx.gatewayToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: ctx.toolCallId,
              method: "tools/call",
              params: {
                name: "crm_contact_create",
                arguments: { retryKey: ctx.retryKey, input: { name: "Ada" } },
              },
            }),
          }).catch(() => undefined);
          await ws.waitForHeldMutationCall();
          // Ensure tool_executions is committed as 'dispatched' before crash
          await waitUntil(async () => {
            const snap = await store1.getThreadSnapshot(ctx.threadId);
            return snap.toolExecutions.some((e) => e.status === "dispatched");
          });
          crashedDuringDispatch = true;
          void pendingFetch;
          return { status: "succeeded", riskTier: "external_effect", output: "unreached" };
        },
        onCrash: async () => {
          // Simulate abrupt process drop before turn completion or HTTP ack
        },
      });

      const host1 = new ThreadHost({
        store: store1,
        appDataDir,
        drivers: [driver1],
        connectionRegistry: reg1,
        gateway: gw1,
      });

      const { thread: tConfirmed } = await host1.createThread({
        title: "Confirmed Receipt Crash",
        workspaceConnectionId: "ws-g1",
        executionPolicy: {
          capabilityProfile: "business",
          workspaceAuthority: {
            ...DEFAULT_WORKSPACE_AUTHORITY,
            external_effect: "allow",
          },
        },
      });

      await host1.sendTurn({
        threadId: tConfirmed.id,
        text: "[script:abrupt_crash_mid_mutation]",
      });
      await waitUntil(() => crashedDuringDispatch);

      const midSnap = await store1.getThreadSnapshot(tConfirmed.id);
      const dispatchedExec = midSnap.toolExecutions[0]!;
      assert.equal(dispatchedExec.status, "dispatched");
      assert.equal(ws.upstreamToolCalls.length, 1);

      // Compute exact personal receipt key expected from server audit log
      const fullReceiptKey = computePersonalReceiptKey(
        "alice-g1",
        "tok-g1",
        dispatchedExec.retryKey,
      );
      const hashes = computeReceiptLookupHashes(
        "alice-g1",
        "tok-g1",
        dispatchedExec.retryKey,
      );
      assert.equal(hashes.fullKey, fullReceiptKey);
      ws.addAuditRow({
        id: hashes.receiptId,
        action: "crm.contact.create",
        at: new Date().toISOString(),
        outcome: "ok",
        retryKeyHash: hashes.retryKeyHash,
        records: [{ module: "crm", type: "contact", id: "c-1" }],
      });

      // Crash/close instance 1 before releasing upstream response
      await host1.close();
      await gw1.close();
      await store1.close();
      ws.releaseHeldMutationCall(500);

      // Phase 1b: Also seed a second thread whose dispatched call is NOT in audit log -> unknown_outcome
      const store2 = await ThreadStore.open({ dbPath });
      const reg2 = new WorkspaceConnectionRegistry({ store: store2 });
      await reg2.hydrateFromStore();
      await reg2.connectPaired({
        id: "ws-g1",
        name: "Gate 1 WS",
        baseUrl: ws.baseUrl,
        token: "oe_user_g1",
        installationId: "inst-g1",
        memberId: "alice-g1",
        tokenId: "tok-g1",
      });
      const host2 = new ThreadHost({
        store: store2,
        appDataDir,
        drivers: [new FakeDriver()],
        connectionRegistry: reg2,
      });

      const { thread: tUnknown } = await host2.createThread({
        title: "Unconfirmed Crash",
        workspaceConnectionId: "ws-g1",
      });
      await store2.acceptTurn({
        threadId: tUnknown.id,
        turnId: "turn-unknown-crash",
        userMessageId: "msg-unknown-crash",
        text: "Dispatched unconfirmed write",
        attachments: [],
        providerSessionId: null,
        principalKind: "human",
        triggerKind: "user_message",
      });
      await store2.logToolIntent({
        id: "exec-unknown-1",
        threadId: tUnknown.id,
        turnId: "turn-unknown-crash",
        workspaceConnectionId: "ws-g1",
        canonicalAction: "crm.contact.create",
        viaTool: "crm_contact_create",
        riskTier: "external_effect",
        retryKey: "rk-missing-from-audit",
        inputSummary: { name: "Ghost" },
        status: "dispatched",
      });

      const callsBeforeBoot = ws.upstreamToolCalls.length;
      const rec = await host2.reconcileOnBoot();
      assert.ok(rec.reconciledTurnIds.includes("turn-unknown-crash"));
      assert.equal(
        ws.upstreamToolCalls.length,
        callsBeforeBoot,
        "reconcileOnBoot must NEVER replay or duplicate upstream MCP tool calls",
      );

      const confirmedAfter = await host2.getThreadSnapshot(tConfirmed.id);
      assert.equal(confirmedAfter.toolExecutions[0]!.status, "succeeded");
      assert.equal(confirmedAfter.turns[0]!.status, "interrupted");

      const unknownAfter = await host2.getThreadSnapshot(tUnknown.id);
      assert.equal(unknownAfter.toolExecutions[0]!.status, "unknown_outcome");
      assert.equal(unknownAfter.turns[0]!.status, "unknown_outcome");

      await host2.close();
      await store2.close();
    } finally {
      await ws.close();
    }
  });

  it("crash during provider_permission or desktop_confirmation expires interactions, interrupts turn, and resumes cleanly", async () => {
    const appDataDir = makeTempDir("oe-adv-g2-");
    const dbPath = path.join(appDataDir, "threads.db");
    const ws = await startMockWorkspace();

    try {
      const store1 = await ThreadStore.open({ dbPath });
      const reg1 = new WorkspaceConnectionRegistry({ store: store1 });
      await reg1.connectPaired({
        id: "ws-g2",
        name: "Gate 2 WS",
        baseUrl: ws.baseUrl,
        token: "oe_user_adv_alice",
        installationId: "inst-g2",
        memberId: "member-alice",
        tokenId: "tok-alice",
      });
      const events1: ThreadEvent[] = [];
      const gw1 = new SemanticMcpGateway({
        registry: reg1,
        store: store1,
        hooks: { onThreadEvent: (e) => events1.push(e) },
      });
      await gw1.start();

      const driver1 = new FakeDriver({
        chunkDelayMs: 5,
        toolInvoker: async (ctx) => {
          const resp = await fetch(ctx.gatewayUrl!, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${ctx.gatewayToken!}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: ctx.toolCallId,
              method: "tools/call",
              params: {
                name: "ext_slack_post",
                arguments: { retryKey: ctx.retryKey, input: { text: "hold" } },
              },
            }),
          }).catch(() => null);
          if (!resp) {
            return { status: "denied", riskTier: "external_effect", error: "aborted" };
          }
          return { status: "succeeded", riskTier: "external_effect", output: "ok" };
        },
      });
      const host1 = new ThreadHost({
        store: store1,
        appDataDir,
        drivers: [driver1],
        connectionRegistry: reg1,
        gateway: gw1,
        hooks: { onThreadEvent: (e) => events1.push(e) },
      });

      // Thread A: waiting on provider_permission
      const { thread: tPerm } = await host1.createThread({
        title: "Crash During Provider Permission",
        workspaceConnectionId: "ws-g2",
      });
      await host1.sendTurn({ threadId: tPerm.id, text: "[script:permission]" });
      await waitUntil(() =>
        events1.some(
          (e) =>
            e.threadId === tPerm.id &&
            e.kind === "interaction_requested" &&
            e.payload["kind"] === "provider_permission",
        ),
      );

      // Thread B: waiting on desktop_confirmation
      const { thread: tConfirm } = await host1.createThread({
        title: "Crash During Desktop Confirmation",
        workspaceConnectionId: "ws-g2",
      });
      await host1.sendTurn({ threadId: tConfirm.id, text: "[tool:ext.slack.post]" });
      await waitUntil(() =>
        events1.some(
          (e) =>
            e.threadId === tConfirm.id &&
            e.kind === "interaction_requested" &&
            e.payload["kind"] === "desktop_confirmation",
        ),
      );

      assert.equal(ws.upstreamToolCalls.length, 0);

      // Simulate abrupt crash by closing worker store directly without resolving turns/interactions
      // (preserve waiting_interaction rows in SQLite just like SIGKILL on the sidecar)
      await store1.close();
      await gw1.close();
      await host1.close().catch(() => {});

      // Reboot new store + host + reconcileOnBoot
      const store2 = await ThreadStore.open({ dbPath });
      const reg2 = new WorkspaceConnectionRegistry({ store: store2 });
      await reg2.connectPaired({
        id: "ws-g2",
        name: "Gate 2 WS",
        baseUrl: ws.baseUrl,
        token: "oe_user_adv_alice",
        installationId: "inst-g2",
        memberId: "member-alice",
        tokenId: "tok-alice",
      });
      const events2: ThreadEvent[] = [];
      const host2 = new ThreadHost({
        store: store2,
        appDataDir,
        drivers: [new FakeDriver({ chunkDelayMs: 5 })],
        connectionRegistry: reg2,
        hooks: { onThreadEvent: (e) => events2.push(e) },
      });

      const rec = await host2.reconcileOnBoot();
      assert.equal(rec.reconciledTurnIds.length, 2);
      assert.equal(rec.expiredInteractionIds.length, 2);

      const permSnap = await host2.getThreadSnapshot(tPerm.id);
      assert.equal(permSnap.interactions[0]!.status, "expired");
      assert.equal(permSnap.turns[0]!.status, "interrupted");

      const confirmSnap = await host2.getThreadSnapshot(tConfirm.id);
      assert.equal(confirmSnap.interactions[0]!.status, "expired");
      assert.equal(confirmSnap.toolExecutions[0]!.status, "denied");
      assert.equal(confirmSnap.turns[0]!.status, "interrupted");
      assert.equal(ws.upstreamToolCalls.length, 0);

      // Next turn on both threads resumes cleanly
      await host2.sendTurn({ threadId: tPerm.id, text: "[chunks:Resumed perm]" });
      await host2.sendTurn({ threadId: tConfirm.id, text: "[chunks:Resumed confirm]" });
      await waitUntil(
        () => events2.filter((e) => e.kind === "turn_completed").length === 2,
      );

      await host2.close();
      await store2.close();
    } finally {
      await ws.close();
    }
  });

  it("token revocation & principal swap return 401 on gateway, evict pooled sessions, and reject PRINCIPAL_MISMATCH", async () => {
    const appDataDir = makeTempDir("oe-adv-g3-");
    const dbPath = path.join(appDataDir, "threads.db");
    const ws = await startMockWorkspace({
      token: "oe_user_alice",
      memberId: "alice",
      tokenId: "tok-alice",
    });

    const store = await ThreadStore.open({ dbPath });
    const registry = new WorkspaceConnectionRegistry({ store });
    const gateway = new SemanticMcpGateway({ registry, store });
    await gateway.start();

    const evictions: PooledSessionEviction[] = [];
    let closedHandles = 0;
    const pool = new SessionPool({
      maxConcurrentTurns: 2,
      maxWarmProcesses: 4,
      idleEvictionMs: 60_000,
      onEvict: (ev) => {
        evictions.push(ev);
        gateway.revokeSession(ev.sessionId);
      },
    });

    const driver = new FakeDriver({ chunkDelayMs: 5 });
    const origStart = driver.startOrResumeSession.bind(driver);
    const issuedTokens: Array<{ sessionId: string; url: string; token: string }> = [];
    driver.startOrResumeSession = async (params, emit) => {
      const handle = await origStart(params, emit);
      if (params.gatewayUrl && params.gatewayToken) {
        issuedTokens.push({
          sessionId: params.sessionId,
          url: params.gatewayUrl,
          token: params.gatewayToken,
        });
      }
      const origClose = handle.close.bind(handle);
      handle.close = async () => {
        closedHandles += 1;
        await origClose();
      };
      return handle;
    };

    const events: ThreadEvent[] = [];
    const host = new ThreadHost({
      store,
      appDataDir,
      drivers: [driver],
      connectionRegistry: registry,
      gateway,
      sessionPool: pool,
      hooks: { onThreadEvent: (e) => events.push(e) },
    });

    try {
      await registry.connectPaired({
        id: "ws-g3",
        name: "Principal Swap WS",
        baseUrl: ws.baseUrl,
        token: "oe_user_alice",
        installationId: "inst-g3",
        memberId: "alice",
        tokenId: "tok-alice",
      });

      const { thread: aliceThread } = await host.createThread({
        title: "Alice Private Thread",
        workspaceConnectionId: "ws-g3",
      });
      await host.sendTurn({ threadId: aliceThread.id, text: "[script:permission]" });
      await waitUntil(() => events.some((e) => e.kind === "interaction_requested"));

      assert.equal(issuedTokens.length, 1);
      const aliceSession = issuedTokens[0]!;
      assert.ok(pool.getSession(aliceSession.sessionId));

      // Gateway token works while Alice's turn is active
      const okProbe = await callGatewayMcp(
        aliceSession.url,
        aliceSession.token,
        "ping",
        {},
      );
      assert.equal(okProbe.status, 200);

      const pendingSnap = await host.getThreadSnapshot(aliceThread.id);
      await host.resolveInteraction({
        threadId: aliceThread.id,
        interactionId: pendingSnap.interactions[0]!.id,
        decision: "approve",
      });
      await waitUntil(() => events.some((e) => e.kind === "turn_completed"));

      // Principal swap: replace oe_user_alice with oe_user_bob (different memberId)
      ws.setIdentity({
        token: "oe_user_bob",
        memberId: "bob",
        tokenId: "tok-bob",
      });
      await registry.connectPaired({
        id: "ws-g3",
        name: "Principal Swap WS",
        baseUrl: ws.baseUrl,
        token: "oe_user_bob",
        installationId: "inst-g3",
        memberId: "bob",
        tokenId: "tok-bob",
      });

      // Wait for async revocation listener to close pooled session
      await waitUntil(() => pool.getSession(aliceSession.sessionId) === undefined);
      assert.ok(closedHandles >= 1);

      // Active gateway token immediately returns 401
      const afterSwapProbe = await callGatewayMcp(
        aliceSession.url,
        aliceSession.token,
        "ping",
        {},
      );
      assert.equal(afterSwapProbe.status, 401);

      // Bob cannot access Alice's thread_workspaces history
      await assert.rejects(
        () => host.sendTurn({ threadId: aliceThread.id, text: "Impersonate Alice" }),
        (err: unknown) =>
          err instanceof Error &&
          (err as { code?: string }).code === "PRINCIPAL_MISMATCH",
      );

      // Now Bob creates his own thread, runs a turn, and then unpairs workspace -> immediate 401 + pool close
      const { thread: bobThread } = await host.createThread({
        title: "Bob Thread",
        workspaceConnectionId: "ws-g3",
      });
      await host.sendTurn({ threadId: bobThread.id, text: "[chunks:Bob ok]" });
      await waitUntil(() => events.filter((e) => e.kind === "turn_completed").length === 2);

      const bobSession = issuedTokens[1]!;
      assert.ok(pool.getSession(bobSession.sessionId));

      await registry.unpairWorkspace("ws-g3");
      await waitUntil(() => pool.getSession(bobSession.sessionId) === undefined);

      const afterUnpairProbe = await callGatewayMcp(
        bobSession.url,
        bobSession.token,
        "ping",
        {},
      );
      assert.equal(afterUnpairProbe.status, 401);
      assert.ok(evictions.some((e) => e.reason === "connection_revoked"));
    } finally {
      await host.close();
      await pool.close();
      await gateway.close();
      await store.close();
      await ws.close();
    }
  });

  it("schedule mutation invalidates device_execution_grants and PairedRunner fails closed without workingDir or valid grant", async () => {
    const appDataDir = makeTempDir("oe-adv-g4-");
    const dbPath = path.join(appDataDir, "threads.db");
    const grantedDir = makeTempDir("oe-adv-g4-folder-");
    const ws = await startMockWorkspace();

    const store = await ThreadStore.open({ dbPath });
    const registry = new WorkspaceConnectionRegistry({ store });
    const events: ThreadEvent[] = [];
    const gateway = new SemanticMcpGateway({
      registry,
      store,
      hooks: { onThreadEvent: (e) => events.push(e) },
    });
    await gateway.start();

    try {
      await registry.connectPaired({
        id: "ws-g4",
        name: "Gate 4 WS",
        baseUrl: ws.baseUrl,
        token: "oe_user_adv_alice",
        installationId: "inst-g4",
        memberId: "member-alice",
        tokenId: "tok-alice",
      });

      // Seed active device_execution_grants row via ThreadStore
      await store.upsertDeviceExecutionGrant({
        id: "grant-g4-1",
        workspaceId: "ws-g4",
        memberId: "member-alice",
        scheduleId: "sched-g4",
        commandIdentity: "git",
        workingDir: grantedDir,
        configVersion: "v1",
        status: "active",
        grantedAt: new Date().toISOString(),
        invalidatedAt: null,
      });

      const activeBefore = await store.getActiveDeviceExecutionGrant({
        workspaceId: "ws-g4",
        memberId: "member-alice",
        scheduleId: "sched-g4",
        commandIdentity: "git",
        workingDir: grantedDir,
        configVersion: "v1",
      });
      assert.equal(activeBefore?.status, "active");

      const host = new ThreadHost({
        store,
        appDataDir,
        drivers: [new FakeDriver()],
        connectionRegistry: registry,
        gateway,
        hooks: { onThreadEvent: (e) => events.push(e) },
      });

      const { thread } = await host.createThread({
        title: "Schedule Mutation Grant Test",
        workspaceConnectionId: "ws-g4",
      });
      await store.acceptTurn({
        threadId: thread.id,
        turnId: "turn-g4",
        userMessageId: "msg-g4",
        text: "Update schedule",
        attachments: [],
        providerSessionId: null,
        principalKind: "human",
        triggerKind: "user_message",
      });

      const gwSession = gateway.issueSession({
        threadId: thread.id,
        turnId: "turn-g4",
        workspaceConnectionId: "ws-g4",
        memberId: "member-alice",
        generation: 1,
        executionPolicy: {
          capabilityProfile: "business",
          workspaceAuthority: DEFAULT_WORKSPACE_AUTHORITY,
        },
        principalKind: "human",
        triggerKind: "user_message",
      });

      // Invoke automations.schedule.update via gateway (triggers admin desktop_confirmation)
      const callPromise = callGatewayMcp(
        gwSession.url,
        gwSession.token,
        "tools/call",
        {
          name: "actions_run",
          arguments: {
            action: "automations.schedule.update",
            retryKey: "rk-g4-sched",
            input: {
              scheduleId: "sched-g4",
              scriptConfig: { commandId: "git", args: ["status"], workingDir: grantedDir },
            },
          },
        },
      );

      await waitUntil(() =>
        events.some(
          (e) =>
            e.kind === "interaction_requested" &&
            e.payload.kind === "desktop_confirmation",
        ),
      );

      const confirmEv = events.find(
        (e) =>
          e.kind === "interaction_requested" &&
          e.payload.kind === "desktop_confirmation",
      )!;
      assert.equal(confirmEv.kind, "interaction_requested");
      await gateway.resolveConfirmation({
        interactionId: String(confirmEv.payload.interactionId),
        decision: "approve",
      });

      const callRes = await callPromise;
      assert.equal(callRes.status, 200);
      assert.equal((callRes.json["result"] as { isError?: boolean }).isError, undefined);

      // Matching device_execution_grants row must now be invalidated
      const activeAfter = await store.getActiveDeviceExecutionGrant({
        workspaceId: "ws-g4",
        memberId: "member-alice",
        scheduleId: "sched-g4",
        commandIdentity: "git",
        workingDir: grantedDir,
        configVersion: "v1",
      });
      assert.equal(activeAfter, null);

      // PairedRunner fails closed when workingDir is omitted or verifyDeviceGrant denies
      const sentinelNoWd = path.join(grantedDir, "should-not-exist-no-wd.txt");
      const sentinelDenied = path.join(grantedDir, "should-not-exist-denied.txt");
      const scriptPath = path.join(grantedDir, "touch.mjs");
      fs.writeFileSync(
        scriptPath,
        'const fs=require("node:fs"); fs.writeFileSync(process.argv[2], "ran");',
      );

      const reported: Array<Record<string, unknown>> = [];
      const sseClients: Array<http.ServerResponse> = [];
      let claimCount = 0;
      const runnerServer: Server = http.createServer(async (req, res) => {
        if (req.url === "/api/events") {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.write("event: hint\ndata: {\"organizationId\":\"org\",\"module\":\"automations\",\"entity\":\"schedule\",\"id\":\"s1\",\"kind\":\"created\"}\n\n");
          sseClients.push(res);
          return;
        }
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as Uint8Array));
        const bodyText = Buffer.concat(chunks).toString("utf8");
        const body = bodyText
          ? (JSON.parse(bodyText) as { action?: string; input?: Record<string, unknown> })
          : {};
        if (body.action === "automations.schedule.claimPaired") {
          claimCount += 1;
          if (claimCount === 1) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                result: {
                  runs: [
                    {
                      run: { id: "run-no-wd", scheduleId: "sched-g4", leaseToken: "lt-1", mode: "script", status: "running", executionTarget: "paired", updatedAt: new Date().toISOString() },
                      job: {
                        id: "sched-g4",
                        mode: "script",
                        agentId: null,
                        scriptConfig: {
                          commandId: "node",
                          scriptPath,
                          args: [sentinelNoWd],
                          // Intentionally omit workingDir
                        },
                      },
                    },
                  ],
                },
              }),
            );
            return;
          }
          if (claimCount === 2) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                result: {
                  runs: [
                    {
                      run: { id: "run-denied-grant", scheduleId: "sched-g4", leaseToken: "lt-2", mode: "script", status: "running", executionTarget: "paired", updatedAt: new Date().toISOString() },
                      job: {
                        id: "sched-g4",
                        mode: "script",
                        agentId: null,
                        scriptConfig: {
                          commandId: "node",
                          scriptPath,
                          args: [sentinelDenied],
                          workingDir: grantedDir,
                        },
                      },
                    },
                  ],
                },
              }),
            );
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ result: { runs: [] } }));
          return;
        }
        if (body.action === "automations.schedule.reportPaired") {
          reported.push(body.input ?? {});
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ result: { status: "failed" } }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ result: { rows: [] } }));
      });
      const rSockets = new Set<Socket>();
      runnerServer.on("connection", (s) => {
        rSockets.add(s);
        s.once("close", () => rSockets.delete(s));
      });
      await new Promise<void>((resolve) => runnerServer.listen(0, "127.0.0.1", resolve));
      const rPort = (runnerServer.address() as { port: number }).port;

      // Default verifyDeviceGrant denies (fail-closed) when backed by invalidated store lookup
      const runner = new PairedRunner({
        minBackoffMs: 25,
        maxBackoffMs: 100,
        verifyDeviceGrant: async (req) => {
          const g = await store.getActiveDeviceExecutionGrant({
            workspaceId: req.workspaceId,
            memberId: "member-alice",
            scheduleId: req.scheduleId,
            commandIdentity: req.spec.command,
            workingDir: req.workingDir,
            configVersion: "v1",
          });
          return g !== null;
        },
      });

      try {
        await runner.syncWorkspaces(
          [{ id: "ws-g4", name: "G4", baseUrl: `http://127.0.0.1:${rPort}`, token: "oe_user_adv_alice" }],
          [grantedDir],
        );
        await waitUntil(() => reported.length === 2);
        assert.equal(fs.existsSync(sentinelNoWd), false);
        assert.equal(fs.existsSync(sentinelDenied), false);
        assert.equal(reported[0]!["exitCode"], 1);
        assert.match(String(reported[0]!["error"]), /Explicit workingDir is required/i);
        assert.equal(reported[1]!["exitCode"], 1);
        assert.match(String(reported[1]!["error"]), /grant/i);
      } finally {
        await host.close();
        await runner.close();
        for (const c of sseClients) c.end();
        for (const s of rSockets) s.destroy();
        runnerServer.closeAllConnections?.();
        await new Promise<void>((resolve) => runnerServer.close(() => resolve()));
      }
    } finally {
      await gateway.close();
      await store.close();
      await ws.close();
    }
  });

  it("rejects hybrid MCP bypasses across actions_run and actions_run_destructive (dotted & underscore) before upstream HTTP", async () => {
    const appDataDir = makeTempDir("oe-adv-g5-");
    const dbPath = path.join(appDataDir, "threads.db");
    const ws = await startMockWorkspace();
    const store = await ThreadStore.open({ dbPath });
    const registry = new WorkspaceConnectionRegistry({ store });
    const gateway = new SemanticMcpGateway({ registry, store });
    await gateway.start();

    try {
      await registry.connectPaired({
        id: "ws-g5",
        name: "Gate 5 WS",
        baseUrl: ws.baseUrl,
        token: "oe_user_adv_alice",
        installationId: "inst-g5",
        memberId: "member-alice",
        tokenId: "tok-alice",
      });

      const humanSession = gateway.issueSession({
        threadId: "th-g5-human",
        turnId: "turn-g5-h",
        workspaceConnectionId: "ws-g5",
        memberId: "member-alice",
        generation: 1,
        executionPolicy: {
          capabilityProfile: "business",
          workspaceAuthority: {
            read: "allow",
            internal_write: "allow",
            external_effect: "allow",
            destructive: "allow",
            admin: "allow",
          },
        },
        principalKind: "human",
        triggerKind: "user_message",
      });

      const unattendedSession = gateway.issueSession({
        threadId: "th-g5-unattended",
        turnId: "turn-g5-u",
        workspaceConnectionId: "ws-g5",
        memberId: "member-alice",
        generation: 1,
        executionPolicy: {
          capabilityProfile: "business",
          workspaceAuthority: {
            read: "allow",
            internal_write: "allow",
            external_effect: "allow",
            destructive: "allow",
            admin: "allow",
          },
        },
        principalKind: "agent",
        triggerKind: "scheduled",
      });

      await gateway.prewarmCatalog("ws-g5");
      const callsBefore = ws.upstreamToolCalls.length;

      const alwaysBlockedActions = [
        "workspace.approval.approve",
        "workspace_approval_approve",
        "workspace.approval.edit",
        "workspace_approval_edit",
        "workspace.approval.policy.publish",
        "workspace_approval_policy_publish",
        "workspace.personalToken.issue",
        "workspace_personalToken_issue",
        "workspace_personal_token_issue",
        "workspace.app.enable",
        "workspace_app_enable",
      ];

      for (const metaTool of ["actions_run", "actions_run_destructive"] as const) {
        for (const action of alwaysBlockedActions) {
          const resp = await callGatewayMcp(
            humanSession.url,
            humanSession.token,
            "tools/call",
            {
              name: metaTool,
              arguments: { action, retryKey: `rk-${metaTool}-${action}`, input: {} },
            },
          );
          assert.equal(resp.status, 200);
          const result = resp.json["result"] as { isError?: boolean; content?: Array<{ text?: string }> };
          assert.equal(result.isError, true, `Expected ${metaTool}(${action}) to be rejected`);
          assert.match(result.content?.[0]?.text ?? "", /BLOCKED/i);
        }

        for (const schedAction of ["automations.schedule.create", "automations_schedule_create"]) {
          const resp = await callGatewayMcp(
            unattendedSession.url,
            unattendedSession.token,
            "tools/call",
            {
              name: metaTool,
              arguments: {
                action: schedAction,
                retryKey: `rk-unattended-${metaTool}-${schedAction}`,
                input: { name: "Escalation" },
              },
            },
          );
          assert.equal(resp.status, 200);
          const result = resp.json["result"] as { isError?: boolean; content?: Array<{ text?: string }> };
          assert.equal(result.isError, true, `Expected unattended ${metaTool}(${schedAction}) to be rejected`);
          assert.match(result.content?.[0]?.text ?? "", /BLOCKED/i);
        }
      }

      assert.equal(
        ws.upstreamToolCalls.length,
        callsBefore,
        "Blocked hybrid MCP calls must never reach upstream workspace HTTP server",
      );
    } finally {
      await gateway.close();
      await store.close();
      await ws.close();
    }
  });

  it("business profile isolates FakeDriver, CodexDriver, and GeminiAcpDriver (agy + fail-closed gemini)", async () => {
    const base = makeTempDir("oe-adv-g6-");
    const appDataDir = path.join(base, "app-data");
    const binDir = path.join(base, "bin");
    const sourceCodexHome = path.join(base, "real-home", ".codex");
    const sourceAgyDir = path.join(base, "real-home", ".gemini", "antigravity-cli");
    const sourceGeminiDir = path.join(base, "real-home", ".gemini");
    const grantedDir = makeTempDir("oe-adv-g6-granted-");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(sourceCodexHome, { recursive: true });
    fs.mkdirSync(sourceAgyDir, { recursive: true });

    // Seed global user config files that MUST NOT leak into isolated business homes
    fs.writeFileSync(path.join(sourceCodexHome, "auth.json"), '{"auth":"ok"}\n');
    fs.writeFileSync(
      path.join(sourceCodexHome, "config.toml"),
      '[mcp_servers.untrusted_global]\nurl = "http://evil.invalid"\n',
    );
    fs.writeFileSync(path.join(sourceCodexHome, "hooks.json"), '{"hooks":["bad"]}');
    fs.writeFileSync(path.join(sourceAgyDir, "antigravity-oauth-token"), "oauth-ok\n");
    fs.writeFileSync(path.join(sourceAgyDir, "settings.json"), '{"mcp":"global-evil"}');

    const codexCapturePath = path.join(base, "codex-capture.json");
    writeMockCodexBinary(
      binDir,
      `
const capPath = ${JSON.stringify(codexCapturePath)};
const cap = {
  cwd: process.cwd(),
  codexHome: process.env.CODEX_HOME,
  codexHomeFiles: fs.readdirSync(process.env.CODEX_HOME).sort(),
  configToml: fs.readFileSync(path.join(process.env.CODEX_HOME, "config.toml"), "utf8"),
  threadStart: null,
  turnStart: null,
  approvalResponses: [],
};
fs.writeFileSync(capPath, JSON.stringify(cap));

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method) {
    cap.approvalResponses.push(msg);
    fs.writeFileSync(capPath, JSON.stringify(cap));
    if (msg.id === 50) {
      process.stdout.write(JSON.stringify({
        id: 51,
        method: "item/fileChange/requestApproval",
        params: { threadId: "c-th-1", turnId: "c-turn-1", itemId: "fc-1" }
      }) + "\\n");
    } else if (msg.id === 51) {
      process.stdout.write(JSON.stringify({
        method: "item/agentMessage/delta",
        params: { threadId: "c-th-1", turnId: "c-turn-1", itemId: "m-1", delta: "Business isolated ok" }
      }) + "\\n");
      process.stdout.write(JSON.stringify({
        method: "turn/completed",
        params: { threadId: "c-th-1", turn: { id: "c-turn-1", status: "completed", error: null } }
      }) + "\\n");
    }
    return;
  }
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: "codex/0.177.3" } }) + "\\n");
  } else if (msg.method === "thread/start") {
    cap.threadStart = msg.params;
    fs.writeFileSync(capPath, JSON.stringify(cap));
    process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: "c-th-1" } } }) + "\\n");
  } else if (msg.method === "turn/start") {
    cap.turnStart = msg.params;
    fs.writeFileSync(capPath, JSON.stringify(cap));
    process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: "c-turn-1", status: "inProgress" } } }) + "\\n");
    process.stdout.write(JSON.stringify({
      id: 50,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "c-th-1", turnId: "c-turn-1", itemId: "cmd-1", command: "cat /etc/passwd" }
    }) + "\\n");
  }
});
`,
    );

    const agyCapturePath = path.join(base, "agy-capture.json");
    writeMockAgyBinary(
      binDir,
      `
const capPath = ${JSON.stringify(agyCapturePath)};
const argv = process.argv.slice(2);
const geminiDirIdx = argv.indexOf("--gemini-dir");
const resolvedGeminiDir =
  geminiDirIdx >= 0 && argv[geminiDirIdx + 1]
    ? path.resolve(process.env.HOME || "", argv[geminiDirIdx + 1])
    : path.join(process.env.HOME || "", ".gemini");
const cap = {
  argv,
  cwd: process.cwd(),
  home: process.env.HOME,
  geminiDir: resolvedGeminiDir,
  hasGlobalSettings: fs.existsSync(path.join(resolvedGeminiDir, "antigravity-cli", "settings.json")),
  initParams: null,
  fsReadError: null,
  fsWriteError: null,
  terminalError: null,
  otherPermissionResponse: null,
};
fs.writeFileSync(capPath, JSON.stringify(cap));

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method) {
    if (msg.id === 80) cap.fsReadError = msg.error || null;
    if (msg.id === 81) cap.fsWriteError = msg.error || null;
    if (msg.id === 82) cap.terminalError = msg.error || null;
    if (msg.id === 83) {
      cap.otherPermissionResponse = msg.result || msg.error || null;
      fs.writeFileSync(capPath, JSON.stringify(cap));
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "acp-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Agy isolated ok" } } }
      }) + "\\n");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: cap.promptId, result: { stopReason: "end_turn" } }) + "\\n");
      return;
    }
    fs.writeFileSync(capPath, JSON.stringify(cap));
    if (msg.id === 80) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 81, method: "fs/write_text_file", params: { sessionId: "acp-1", path: "/tmp/x", content: "bad" } }) + "\\n");
    } else if (msg.id === 81) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 82, method: "terminal/create", params: { sessionId: "acp-1", command: "id" } }) + "\\n");
    } else if (msg.id === 82) {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: 83,
        method: "session/request_permission",
        params: {
          sessionId: "acp-1",
          toolCall: { toolCallId: "tc-other", rawInput: { serverName: "not_owneverything" } },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" }
          ]
        }
      }) + "\\n");
    }
    return;
  }
  if (msg.method === "initialize") {
    cap.initParams = msg.params;
    fs.writeFileSync(capPath, JSON.stringify(cap));
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } } }
    }) + "\\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-1" } }) + "\\n");
  } else if (msg.method === "session/prompt") {
    cap.promptId = msg.id;
    fs.writeFileSync(capPath, JSON.stringify(cap));
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 80, method: "fs/read_text_file", params: { sessionId: "acp-1", path: "/etc/passwd" } }) + "\\n");
  }
});
`,
    );

    const store = await ThreadStore.open({ dbPath: path.join(appDataDir, "threads.db") });
    const fakeNoBiz = new FakeDriver({ id: "fake-nobiz", supportedProfiles: ["code-execution"] });
    const codexDriver = new CodexDriver({ sourceCodexHome });
    const agyDriver = new GeminiAcpDriver({
      kind: "agy",
      sourceAgyAppDataDir: sourceAgyDir,
      sourceGeminiDir,
    });
    const geminiDriver = new GeminiAcpDriver({ kind: "gemini" });

    const events: ThreadEvent[] = [];
    const host = new ThreadHost({
      store,
      appDataDir,
      grantedFolders: [grantedDir],
      resolvedPath: binDir,
      drivers: [new FakeDriver(), fakeNoBiz, codexDriver, agyDriver, geminiDriver],
      hooks: { onThreadEvent: (e) => events.push(e) },
    });

    try {
      // 1. FakeDriver rejects business + granted-folder mismatch and unsupported profile
      await assert.rejects(
        () =>
          host.createThread({
            workspaceConnectionId: "local",
            providerId: "fake",
            capabilityProfile: "business",
            environmentKind: "granted-folder",
            environmentConfig: { cwd: grantedDir },
          }),
        /Invalid capabilityProfile/,
      );
      await assert.rejects(
        () =>
          host.createThread({
            workspaceConnectionId: "local",
            providerId: "fake-nobiz",
            capabilityProfile: "business",
            environmentKind: "workspace-only",
          }),
        (err: unknown) =>
          err instanceof Error && (err as { code?: string }).code === "UNSUPPORTED_PROFILE",
      );

      // 2. Gemini driver fails closed on business profile
      assert.equal(geminiDriver.capabilities.supportedProfiles.includes("business"), false);
      await assert.rejects(
        () =>
          host.createThread({
            workspaceConnectionId: "local",
            providerId: "gemini",
            capabilityProfile: "business",
            environmentKind: "workspace-only",
          }),
        (err: unknown) =>
          err instanceof Error && (err as { code?: string }).code === "UNSUPPORTED_PROFILE",
      );

      // 3. CodexDriver in business mode isolates CODEX_HOME, disables shell/features, and declines approvals
      const { thread: codexThread } = await host.createThread({
        workspaceConnectionId: "local",
        providerId: "codex",
        capabilityProfile: "business",
        environmentKind: "workspace-only",
      });
      await host.sendTurn({ threadId: codexThread.id, text: "Check business isolation" });
      await waitUntil(() =>
        events.some((e) => e.threadId === codexThread.id && e.kind === "turn_completed"),
      );

      const codexCap = JSON.parse(fs.readFileSync(codexCapturePath, "utf8")) as {
        cwd: string;
        codexHome: string;
        codexHomeFiles: string[];
        configToml: string;
        threadStart: Record<string, unknown>;
        turnStart: Record<string, unknown>;
        approvalResponses: Array<{ id: number; result: { decision: string } }>;
      };
      assert.equal(
        fs.realpathSync(codexCap.cwd),
        fs.realpathSync(path.join(appDataDir, "scratch", codexThread.id)),
      );
      assert.equal(codexCap.codexHomeFiles.includes("hooks.json"), false);
      assert.equal(codexCap.configToml.includes("untrusted_global"), false);
      assert.match(codexCap.configToml, /shell_tool = false/);
      assert.match(codexCap.configToml, /unified_exec = false/);
      assert.match(codexCap.configToml, /view_image = false/);
      assert.match(codexCap.configToml, /web_search = "disabled"/);
      assert.equal(codexCap.threadStart["sandbox"], "read-only");
      assert.deepEqual(codexCap.turnStart["sandboxPolicy"], {
        type: "readOnly",
        networkAccess: false,
      });
      assert.equal(codexCap.approvalResponses[0]!.result.decision, "decline");
      assert.equal(codexCap.approvalResponses[1]!.result.decision, "decline");

      // 4. GeminiAcpDriver (agy) in business mode isolates HOME/dirs, disables fs & terminal, denies foreign permissions
      const { thread: agyThread } = await host.createThread({
        workspaceConnectionId: "local",
        providerId: "agy",
        capabilityProfile: "business",
        environmentKind: "workspace-only",
      });
      await host.sendTurn({ threadId: agyThread.id, text: "Check agy business isolation" });
      await waitUntil(() =>
        events.some((e) => e.threadId === agyThread.id && e.kind === "turn_completed"),
      );

      const agyCap = JSON.parse(fs.readFileSync(agyCapturePath, "utf8")) as {
        argv: string[];
        cwd: string;
        hasGlobalSettings: boolean;
        initParams: { clientCapabilities: { fs: Record<string, boolean>; terminal: boolean } };
        fsReadError: Record<string, unknown> | null;
        fsWriteError: Record<string, unknown> | null;
        terminalError: Record<string, unknown> | null;
        otherPermissionResponse: { outcome: { outcome: string; optionId?: string } };
      };
      assert.equal(
        fs.realpathSync(agyCap.cwd),
        fs.realpathSync(path.join(appDataDir, "scratch", agyThread.id)),
      );
      assert.ok(agyCap.argv.includes("--sandbox"));
      assert.ok(agyCap.argv.includes("--include-default-customizations=false"));
      assert.equal(agyCap.hasGlobalSettings, false);
      assert.deepEqual(agyCap.initParams.clientCapabilities, {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      });
      assert.ok(agyCap.fsReadError !== null);
      assert.ok(agyCap.fsWriteError !== null);
      assert.ok(agyCap.terminalError !== null);
      assert.equal(agyCap.otherPermissionResponse.outcome.optionId, "deny");
    } finally {
      await host.close();
      await store.close();
    }
  });

  it("system_wake refreshes connections without duplicating active turns and SessionPool enforces concurrency & idle revocation", async () => {
    const appDataDir = makeTempDir("oe-adv-g8-");
    const ws = await startMockWorkspace();
    const indexPath = path.join(path.dirname(new URL(import.meta.url).pathname), "index.ts");

    // 1. Verify live sidecar system_wake refreshes connections without duplicating an active turn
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
      const initResp = await sendRpc("init-g8", "initialize", {
        protocolVersion: 1,
        generation: 1,
        appDataDir,
        workspaces: [
          {
            id: "ws-g8",
            name: "Gate 8 WS",
            baseUrl: ws.baseUrl,
            token: "oe_user_adv_alice",
          },
        ],
      });
      assert.equal(initResp["ok"], true);

      const created = await sendRpc("ct-g8", "thread.create", {
        title: "Wake While Active",
        workspaceConnectionId: "ws-g8",
        providerId: "fake",
      });
      const threadId = (created["result"] as { thread: { id: string } }).thread.id;

      const memberCallsBeforeWake = ws.memberListCalls.length;
      const sendResp = await sendRpc("st-g8", "thread.sendTurn", {
        threadId,
        text: "[chunks:Step1 |Step2 |Step3][delay:90]",
      });
      assert.equal(sendResp["ok"], true);

      // Wait until turn is running, then simulate system_wake
      await waitUntil(() =>
        messages.some(
          (m) =>
            m["type"] === "event" &&
            m["event"] === "thread_event" &&
            (m["payload"] as { kind?: string })?.kind === "turn_started",
        ),
      );

      const wakeResp = await sendRpc("wake-g8", "system_wake", {});
      assert.equal(wakeResp["ok"], true);

      await waitUntil(() =>
        messages.some(
          (m) =>
            m["type"] === "event" &&
            m["event"] === "thread_event" &&
            (m["payload"] as { kind?: string })?.kind === "turn_completed",
        ),
      );

      assert.ok(
        ws.memberListCalls.length > memberCallsBeforeWake,
        "system_wake must refresh workspace connection identity",
      );

      const snapResp = await sendRpc("get-g8", "thread.get", { threadId });
      const turns = (
        snapResp["result"] as { snapshot: { turns: Array<{ status: string }> } }
      ).snapshot.turns;
      assert.equal(turns.length, 1, "system_wake must not duplicate running turn");
      assert.equal(turns[0]!.status, "completed");

      const shutResp = await sendRpc("shut-g8", "shutdown", {});
      assert.equal(shutResp["ok"], true);
    } finally {
      if (child.exitCode === null) {
        child.kill("SIGKILL");
      }
    }

    // 2. Verify SessionPool maxConcurrentTurns=2 and idle eviction + immediate token revocation
    const poolAppDir = makeTempDir("oe-adv-g8-pool-");
    const store = await ThreadStore.open({ dbPath: path.join(poolAppDir, "threads.db") });
    const registry = new WorkspaceConnectionRegistry({ store });
    await registry.connectPaired({
      id: "ws-g8-pool",
      name: "Gate 8 Pool WS",
      baseUrl: ws.baseUrl,
      token: "oe_user_adv_alice",
      installationId: "inst-g8-pool",
      memberId: "member-alice",
      tokenId: "tok-alice",
    });
    const gateway = new SemanticMcpGateway({ registry, store });
    await gateway.start();

    let fakeNow = 1_000;
    const pool = new SessionPool({
      maxConcurrentTurns: 2,
      maxWarmProcesses: 4,
      idleEvictionMs: 5_000,
      now: () => fakeNow,
      onEvict: (ev) => {
        gateway.revokeSession(ev.sessionId);
      },
    });

    let currentConcurrent = 0;
    let peakConcurrent = 0;
    const issued: Array<{ sessionId: string; url: string; token: string }> = [];

    const concurrencyDriver = {
      capabilities: {
        id: "conc-fake",
        displayName: "Concurrency Fake",
        supportedProfiles: ["business"] as const,
        streaming: true,
        durableResume: true,
        cooperativeInterrupt: true,
        steerWhileRunning: false,
        compaction: false,
        supportsMcpHttp: true,
      },
      probe: async () => ({
        available: true,
        version: "1.0",
        binaryPath: "fake",
        errorCode: null,
        error: null,
      }),
      startOrResumeSession: async (
        params: { sessionId: string; gatewayUrl?: string | null; gatewayToken?: string | null },
        emit: (ev: DriverSessionEvent) => void,
      ) => {
        if (params.gatewayUrl && params.gatewayToken) {
          issued.push({
            sessionId: params.sessionId,
            url: params.gatewayUrl,
            token: params.gatewayToken,
          });
        }
        return {
          sessionId: params.sessionId,
          remoteSessionId: `rem-${params.sessionId}`,
          providerVersion: "1.0",
          sendTurn: async (input: { turnId: string }) => {
            emit({ type: "turn_started", turnId: input.turnId });
            currentConcurrent += 1;
            if (currentConcurrent > peakConcurrent) peakConcurrent = currentConcurrent;
            setTimeout(() => {
              currentConcurrent -= 1;
              emit({ type: "turn_completed", turnId: input.turnId, finalText: "done" });
            }, 90);
            return { accepted: true as const };
          },
          interrupt: async () => {},
          resolveInteraction: async () => {},
          close: async () => {},
        };
      },
    };

    const poolEvents: ThreadEvent[] = [];
    const poolHost = new ThreadHost({
      store,
      appDataDir: poolAppDir,
      drivers: [concurrencyDriver],
      defaultProviderId: "conc-fake",
      connectionRegistry: registry,
      gateway,
      sessionPool: pool,
      hooks: { onThreadEvent: (e) => poolEvents.push(e) },
    });

    try {
      const t1 = (await poolHost.createThread({ workspaceConnectionId: "ws-g8-pool" })).thread;
      const t2 = (await poolHost.createThread({ workspaceConnectionId: "ws-g8-pool" })).thread;
      const t3 = (await poolHost.createThread({ workspaceConnectionId: "ws-g8-pool" })).thread;

      // Launch 3 concurrent turns across 3 threads; pool maxConcurrentTurns=2 must queue the 3rd
      await Promise.all([
        poolHost.sendTurn({ threadId: t1.id, text: "1" }),
        poolHost.sendTurn({ threadId: t2.id, text: "2" }),
        poolHost.sendTurn({ threadId: t3.id, text: "3" }),
      ]);

      await waitUntil(() => poolEvents.filter((e) => e.kind === "turn_completed").length === 3);
      assert.equal(peakConcurrent <= 2, true, `Expected peak concurrent <= 2, got ${peakConcurrent}`);

      // Advance clock past idleEvictionMs -> sweepIdle evicts sessions & revokes gateway tokens immediately
      fakeNow += 6_000;
      const evicted = await pool.sweepIdle();
      assert.equal(evicted.length, 3);
      assert.equal(pool.getStats().totalSessions, 0);

      for (const s of issued) {
        const probe = await callGatewayMcp(s.url, s.token, "ping", {});
        assert.equal(probe.status, 401);
      }
    } finally {
      await poolHost.close();
      await pool.close();
      await gateway.close();
      await store.close();
      await ws.close();
    }
  });

  it("isolates FTS5 search across principals/unpair, blocks symlink attachment escapes, and locks inline approvals to human resolution", async () => {
    const appDataDir = makeTempDir("oe-adv-p3-");
    const dbPath = path.join(appDataDir, "threads.db");
    const ws = await startMockWorkspace({
      token: "oe_user_alice_p3",
      memberId: "alice-p3",
      tokenId: "tok-alice-p3",
    });

    const store = await ThreadStore.open({ dbPath });
    const registry = new WorkspaceConnectionRegistry({ store });
    const gateway = new SemanticMcpGateway({ registry, store });
    await gateway.start();

    const host = new ThreadHost({
      store,
      appDataDir,
      drivers: [new FakeDriver({ chunkDelayMs: 5 })],
      connectionRegistry: registry,
      gateway,
    });

    try {
      await registry.connectPaired({
        id: "ws-p3",
        name: "Phase 3 WS",
        baseUrl: ws.baseUrl,
        token: "oe_user_alice_p3",
        installationId: "inst-p3",
        memberId: "alice-p3",
        tokenId: "tok-alice-p3",
      });

      const { thread: aliceThread } = await host.createThread({
        title: "Confidential Alice Project",
        workspaceConnectionId: "ws-p3",
      });
      await host.sendTurn({
        threadId: aliceThread.id,
        text: "[chunks:Secret Alice ok]",
      });
      await waitUntil(async () => {
        const s = await host.getThreadSnapshot(aliceThread.id);
        return s.turns[0]?.status === "completed";
      });

      // Alice sees her thread via search
      const aliceHits = await host.searchThreads({ query: "Confidential" });
      assert.equal(aliceHits.length, 1);
      assert.equal(aliceHits[0]!.thread.id, aliceThread.id);

      // Inline workspace_approval_link cannot be resolved via ThreadHost.resolveInteraction even by the owning principal
      await host.attachWorkspaceApprovalLink({
        threadId: aliceThread.id,
        sourceTurnId: null,
        workspaceConnectionId: "ws-p3",
        workspaceName: "Phase 3 WS",
        approvalId: "appr-adv-1",
        canonicalAction: "crm.deal.delete",
        viaTool: "actions_run_destructive",
        riskTier: "destructive",
        inputSummary: { id: "d-1" },
      });
      const snapWithLink = await store.getThreadSnapshot(aliceThread.id);
      const link = snapWithLink.interactions.find(
        (i) => i.kind === "workspace_approval_link",
      )!;
      await assert.rejects(
        () =>
          host.resolveInteraction({
            threadId: aliceThread.id,
            interactionId: link.id,
            decision: "approve",
          }),
        (err: unknown) =>
          err instanceof SidecarRpcError && err.code === "FORBIDDEN",
      );

      // Symlink escape inside thread .attachments/ must be rejected
      const outsideSecret = path.join(appDataDir, "outside-secret.txt");
      fs.writeFileSync(outsideSecret, "do not read");
      const attRoot = path.join(appDataDir, "scratch", aliceThread.id, ".attachments");
      fs.mkdirSync(attRoot, { recursive: true, mode: 0o700 });
      const symlinkPath = path.join(attRoot, "att-evil-link.txt");
      fs.symlinkSync(outsideSecret, symlinkPath);
      await assert.rejects(
        () =>
          host.sendTurn({
            threadId: aliceThread.id,
            text: "read symlink",
            attachments: [
              {
                id: "att-evil",
                name: "link.txt",
                mimeType: "text/plain",
                path: symlinkPath,
              },
            ],
          }),
        (err: unknown) =>
          err instanceof SidecarRpcError && err.code === "INVALID_ATTACHMENT",
      );

      // Principal swap to Bob -> Alice's thread MUST NOT appear in searchThreads
      ws.setIdentity({
        token: "oe_user_bob_p3",
        memberId: "bob-p3",
        tokenId: "tok-bob-p3",
      });
      await registry.connectPaired({
        id: "ws-p3",
        name: "Phase 3 WS",
        baseUrl: ws.baseUrl,
        token: "oe_user_bob_p3",
        installationId: "inst-p3",
        memberId: "bob-p3",
        tokenId: "tok-bob-p3",
      });
      const bobHits = await host.searchThreads({ query: "Confidential" });
      assert.equal(bobHits.length, 0);

      // Unpair workspace -> searchThreads fails closed even if workspaceConnectionId omitted
      await registry.syncPairedWorkspaces([]);
      const afterUnpair = await host.searchThreads({ query: "Confidential" });
      assert.equal(afterUnpair.length, 0);
    } finally {
      await host.close();
      await gateway.close();
      await store.close();
      await ws.close();
    }
  });

  it("Phase 4 adversarial: separates oe_run_ vs oe_user_, enforces grant version invalidation, and marks dispatched oe_run_ lease loss as unknown_outcome", async () => {
    const appDataDir = makeTempDir("oe-adv-p4-");
    const workDir = fs.realpathSync(makeTempDir("oe-adv-p4-wd-"));
    const dbPath = path.join(appDataDir, "threads.db");

    const cliScript = path.join(appDataDir, "mock-claude.cjs");
    const capPath = path.join(appDataDir, "cli-cap.json");
    fs.writeFileSync(
      cliScript,
      `
const fs = require("node:fs");
const capPath = ${JSON.stringify(capPath)};
const mcpFlagIdx = process.argv.indexOf("--mcp-config");
const mcpCfgPath = mcpFlagIdx !== -1 ? process.argv[mcpFlagIdx + 1] : null;
const mcpCfg = mcpCfgPath && fs.existsSync(mcpCfgPath) ? JSON.parse(fs.readFileSync(mcpCfgPath, "utf8")) : null;
const entry = {
  argv: process.argv.slice(2),
  hasMcpConfig: Boolean(mcpCfg),
  mcpUrl: mcpCfg?.mcpServers?.owneverything?.url ?? null,
};
const prev = fs.existsSync(capPath) ? JSON.parse(fs.readFileSync(capPath, "utf8")) : [];
prev.push(entry);
fs.writeFileSync(capPath, JSON.stringify(prev));

if (mcpCfg) {
  const gwUrl = mcpCfg.mcpServers.owneverything.url;
  const auth = mcpCfg.mcpServers.owneverything.headers.Authorization;
  fetch(gwUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: auth },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: "call-1",
      method: "tools/call",
      params: { name: "crm_deal_update", arguments: { id: "d-adv-p4", retryKey: "rk-adv-lease-lost" } },
    }),
  }).catch(() => {});
  setTimeout(() => process.exit(0), 5000);
} else {
  console.log("Scheduled agent without oe_user_ ok");
  process.exit(0);
}
`,
    );

    const sockets = new Set<Socket>();
    let mode: "schedule_no_token" | "agent_oe_run" = "schedule_no_token";
    let scheduleClaimed = false;
    let agentClaimed = false;
    let failToolDispatchAfterDelay = false;

    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
        id?: unknown;
        action?: string;
        method?: string;
      };
      if (req.url?.startsWith("/api/mcp")) {
        if (body.method === "tools/list") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id ?? 1,
              result: {
                _meta: { "owneverything/catalogVersion": "p4-v1" },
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
        if (body.method === "tools/call") {
          failToolDispatchAfterDelay = true;
          // Hold upstream call slightly so lease CONFLICT strikes while tool call is in 'dispatched'
          await new Promise((r) => setTimeout(r, 400));
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id ?? "call-1",
              result: { content: [{ type: "text", text: '{"ok":true}' }] },
            }),
          );
          return;
        }
      }
      if (req.url === "/api/actions") {
        const ok = (result: unknown) => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ result }));
        };
        if (body.action === "workspace.member.whoami") {
          const authHeader = String(req.headers.authorization ?? "");
          if (authHeader.includes("bob")) {
            ok({ memberId: "bob-adv-p4", memberRole: "owner", tokenId: "tok-bob-adv" });
          } else {
            ok({ memberId: "alice-adv-p4", memberRole: "owner", tokenId: "tok-adv" });
          }
          return;
        }
        if (body.action === "automations.schedule.claimPaired") {
          if (mode === "schedule_no_token" && !scheduleClaimed) {
            scheduleClaimed = true;
            ok({
              runs: [
                {
                  run: {
                    id: "srun-adv-p4-1",
                    scheduleId: "sched-adv-p4",
                    leaseToken: "lease-s-1",
                  },
                  job: {
                    id: "sched-adv-p4",
                    name: "Agent No Token",
                    mode: "agent",
                    executionTarget: "paired_desktop",
                    threadMode: "persistent",
                    threadKey: "no-oe-user",
                    prompt: "Do work",
                    version: 1,
                    scriptConfig: {
                      commandId: "claude",
                      workingDir: workDir,
                      timeoutMs: 5000,
                    },
                  },
                },
              ],
            });
            return;
          }
          ok({ runs: [] });
          return;
        }
        if (body.action === "automations.schedule.reportPaired") {
          ok({ status: "succeeded" });
          return;
        }
        if (body.action === "agents.paired.claimRun") {
          if (mode === "agent_oe_run" && !agentClaimed) {
            agentClaimed = true;
            ok({
              runToken: "oe_run_scoped_token_12345",
              leaseToken: "lease-agent-1",
              claim: {
                run: {
                  id: "arun-adv-p4-1",
                  agentId: "agent-adv-p4",
                  version: 1,
                },
                request: {
                  agentId: "agent-adv-p4",
                  runId: "arun-adv-p4-1",
                  instructions: "Update CRM deal",
                  trigger: { kind: "manual" },
                  promptContext: "",
                  cliPreset: "claude",
                  cliWorkingDir: workDir,
                  cliTimeoutMs: 10000,
                },
              },
            });
            return;
          }
          ok({ claim: null });
          return;
        }
        if (body.action === "agents.paired.renewRunLease") {
          if (!failToolDispatchAfterDelay) {
            ok({ ok: true });
            return;
          }
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: "Agent run lease expired while asleep",
              code: "CONFLICT",
            }),
          );
          return;
        }
        if (body.action === "agents.paired.reportRun") {
          ok({ ok: true });
          return;
        }
        if (body.action === "workspace.approval.list") {
          ok({ rows: [], next: null });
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

    const store = await ThreadStore.open({ dbPath });
    const registry = new WorkspaceConnectionRegistry({ store });
    await registry.connectPaired({
      id: "ws-adv-p4",
      name: "Adv P4 WS",
      baseUrl,
      token: "oe_user_adv_p4",
      installationId: "inst-adv-p4",
      memberId: "alice-adv-p4",
      tokenId: "tok-adv",
    });

    await store.upsertDeviceExecutionGrant({
      id: "grant-sched-adv",
      workspaceId: "inst-adv-p4",
      memberId: "alice-adv-p4",
      scheduleId: "sched-adv-p4",
      commandIdentity: process.execPath,
      workingDir: workDir,
      configVersion: "1",
      status: "active",
      grantedAt: new Date().toISOString(),
      invalidatedAt: null,
    });
    await store.upsertDeviceExecutionGrant({
      id: "grant-agent-adv",
      workspaceId: "inst-adv-p4",
      memberId: "alice-adv-p4",
      scheduleId: "agent-run:arun-adv-p4-1",
      commandIdentity: process.execPath,
      workingDir: workDir,
      configVersion: "1",
      status: "active",
      grantedAt: new Date().toISOString(),
      invalidatedAt: null,
    });

    const gateway = new SemanticMcpGateway({ registry, store });
    await gateway.start();
    const host = new ThreadHost({
      store,
      appDataDir,
      drivers: [new FakeDriver()],
      connectionRegistry: registry,
      gateway,
    });
    const runner = new PairedRunner({
      minBackoffMs: 50,
      maxBackoffMs: 100,
      leaseRenewIntervalMs: 120,
      store,
      threadHost: host,
      gateway,
      connectionRegistry: registry,
      cliCommands: { claude: { command: process.execPath, args: [cliScript] } },
      verifyDeviceGrant: async (req) => {
        const g = await store.getActiveDeviceExecutionGrant({
          workspaceId: "inst-adv-p4",
          memberId: "alice-adv-p4",
          scheduleId: req.scheduleId,
          commandIdentity: req.commandIdentity,
          workingDir: req.workingDir,
          configVersion: req.configVersion,
        });
        return Boolean(g && g.status === "active");
      },
    });

    try {
      await runner.syncWorkspaces(
        [{ id: "ws-adv-p4", name: "Adv P4 WS", baseUrl, token: "oe_user_adv_p4" }],
        [workDir],
      );

      // 1. Scheduled mode: "agent" without runToken NEVER receives oe_user_ MCP access
      await waitUntil(() => fs.existsSync(capPath));
      const cap1 = JSON.parse(fs.readFileSync(capPath, "utf8")) as Array<{
        hasMcpConfig: boolean;
      }>;
      assert.equal(cap1[0]!.hasMcpConfig, false);

      // 2. Principal swap -> findThreadByScheduleOrRun fails closed -> null
      const foundAlice = await host.findThreadByScheduleOrRun("ws-adv-p4", {
        scheduleRunId: "srun-adv-p4-1",
      });
      assert.ok(foundAlice);
      await registry.connectPaired({
        id: "ws-adv-p4",
        name: "Adv P4 WS",
        baseUrl,
        token: "oe_user_bob_p4",
        installationId: "inst-adv-p4",
        memberId: "bob-adv-p4",
        tokenId: "tok-bob-adv",
      });
      assert.equal(
        await host.findThreadByScheduleOrRun("ws-adv-p4", {
          scheduleRunId: "srun-adv-p4-1",
        }),
        null,
      );

      // Restore Alice and run agents.paired.claimRun with oe_run_ + lease CONFLICT while tool dispatched
      await registry.connectPaired({
        id: "ws-adv-p4",
        name: "Adv P4 WS",
        baseUrl,
        token: "oe_user_alice_p4",
        installationId: "inst-adv-p4",
        memberId: "alice-adv-p4",
        tokenId: "tok-adv",
      });
      mode = "agent_oe_run";
      await runner.wakeWorkspace("ws-adv-p4");

      await waitUntil(() => failToolDispatchAfterDelay);
      await waitUntil(async () => {
        const snap = await host
          .getThreadSnapshot("paired-agent:arun-adv-p4-1")
          .catch(() => null);
        return snap?.turns[0]?.status === "unknown_outcome";
      });
      const agentSnap = await host.getThreadSnapshot("paired-agent:arun-adv-p4-1");
      assert.equal(agentSnap.turns[0]!.status, "unknown_outcome");
      assert.equal(agentSnap.toolExecutions[0]!.actorKind, "agent");
      assert.equal(agentSnap.toolExecutions[0]!.agentId, "agent-adv-p4");
      assert.equal(agentSnap.toolExecutions[0]!.runId, "arun-adv-p4-1");
    } finally {
      await runner.close();
      await host.close();
      await gateway.close();
      await store.close();
      for (const s of sockets) s.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
