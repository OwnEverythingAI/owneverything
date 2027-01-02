import assert from "node:assert/strict";
import fs from "node:fs";
import http, { type Server } from "node:http";
import type { Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { ThreadStore } from "../store/thread-store.ts";
import { DEFAULT_WORKSPACE_AUTHORITY } from "../thread-host.ts";
import type { ThreadEvent } from "../types.ts";
import { WorkspaceConnectionRegistry } from "../workspace-connection.ts";
import {
  type PendingApprovalCreatedEvent,
  SemanticMcpGateway,
  evaluateHardBlock,
  extractRecordReferences,
} from "./semantic-gateway.ts";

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

async function startMockWorkspaceServer(
  options: {
    readonly memberId?: string;
    readonly catalogVersion?: () => string;
    readonly onToolCall?: (
      name: string,
      args: Record<string, unknown>,
      events: string[],
    ) => unknown | Promise<unknown>;
  } = {},
) {
  const sockets = new Set<Socket>();
  const upstreamToolCalls: Array<{
    name: string;
    args: Record<string, unknown>;
    toolsParam: string | null;
  }> = [];
  const events: string[] = [];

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
    {
      name: "crm_deal_delete",
      description: "Delete CRM deal",
      inputSchema: { type: "object", properties: {} },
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
      name: "ext_slack_post_message",
      description: "Post a message to Slack",
      inputSchema: { type: "object", properties: {} },
      _meta: {
        "owneverything/action": {
          canonicalName: "ext.slack.post_message",
          riskTier: "external_effect",
          mutation: true,
          destructive: false,
          external: true,
        },
      },
    },
    {
      name: "workspace_externalTool_invoke",
      description: "Invoke an external tool",
      inputSchema: { type: "object", properties: {} },
      _meta: {
        "owneverything/action": {
          canonicalName: "workspace.externalTool.invoke",
          riskTier: "external_effect",
          mutation: true,
          destructive: false,
          external: false,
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
      name: "automations_schedule_list",
      description: "List schedules",
      inputSchema: { type: "object", properties: {} },
      _meta: {
        "owneverything/action": {
          canonicalName: "automations.schedule.list",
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
      inputSchema: { type: "object", properties: {} },
      _meta: {
        "owneverything/action": {
          canonicalName: "automations.schedule.update",
          // Intentionally internal_write upstream to prove gateway elevates to admin + confirm
          riskTier: "internal_write",
          mutation: true,
          destructive: false,
          external: false,
        },
      },
    },
    {
      name: "automations_automation_publish",
      description: "Publish automation",
      inputSchema: { type: "object", properties: {} },
      _meta: {
        "owneverything/action": {
          canonicalName: "automations.automation.publish",
          riskTier: "admin",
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
    // Include a blocked tool in hybrid list to verify gateway strips it
    allTools[6]!,
  ];

  let activeToken = "oe_user_gw_test";
  let currentMemberId = options.memberId ?? "user-gw-1";

  const server: Server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) {
      chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as Uint8Array));
    }
    const bodyText = Buffer.concat(chunks).toString("utf8");
    const auth = String(req.headers.authorization ?? "");
    if (auth !== `Bearer ${activeToken}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }

    if (req.method === "POST" && req.url === "/api/actions") {
      const body = JSON.parse(bodyText) as { action: string };
      if (body.action === "workspace.member.list") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            result: [{ id: currentMemberId, name: "Gateway User", role: "owner" }],
          }),
        );
        return;
      }
    }

    if (req.method === "POST" && req.url?.startsWith("/api/mcp")) {
      const u = new URL(req.url, "http://127.0.0.1");
      const toolsMode = u.searchParams.get("tools");
      const rpc = JSON.parse(bodyText) as {
        id: unknown;
        method: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      const version = options.catalogVersion ? options.catalogVersion() : "v1";

      if (rpc.method === "tools/list") {
        const list = toolsMode === "all" ? allTools : hybridTools;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              tools: list,
              _meta: { "owneverything/catalogVersion": version },
            },
          }),
        );
        return;
      }

      if (rpc.method === "tools/call") {
        const toolName = rpc.params?.name ?? "";
        const args = rpc.params?.arguments ?? {};
        upstreamToolCalls.push({ name: toolName, args, toolsParam: toolsMode });
        events.push(`upstream:${toolName}`);

        if (toolName === "actions_search") {
          const payload = {
            total: 4,
            returned: 4,
            availableApps: ["crm", "workspace", "automations"],
            actions: [
              { name: "crm_deal_search", kind: "read", destructive: false, callVia: "actions_read", direct: true, description: "Search", requiredFields: [] },
              { name: "workspace_approval_approve", kind: "write", destructive: true, callVia: "actions_run_destructive", direct: false, description: "Approve", requiredFields: [] },
              { name: "workspace_personalToken_issue", kind: "write", destructive: true, callVia: "actions_run_destructive", direct: false, description: "Token", requiredFields: [] },
              { name: "automations_schedule_update", kind: "write", destructive: false, callVia: "actions_run", direct: false, description: "Update", requiredFields: [] },
            ],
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

        if (toolName === "actions_describe") {
          const reqActions = Array.isArray(args["actions"])
            ? (args["actions"] as string[])
            : [];
          const payload = {
            actions: reqActions.map((a) => ({
              name: a,
              canonicalName: a.replaceAll("_", "."),
              kind: "read",
              destructive: false,
              callVia: "actions_read",
              description: "Desc",
              inputSchema: { type: "object" },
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

        const custom = options.onToolCall
          ? await options.onToolCall(toolName, args, events)
          : {
              content: [{ type: "text", text: JSON.stringify({ ok: true }) }],
              structuredContent: { ok: true },
            };
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: custom }));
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
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    upstreamToolCalls,
    events,
    setActiveToken: (token: string, memberId?: string) => {
      activeToken = token;
      if (memberId) currentMemberId = memberId;
    },
    close: async () => {
      for (const s of sockets) s.destroy();
      sockets.clear();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function setupThreadFixture(
  store: ThreadStore,
  registry: WorkspaceConnectionRegistry,
  baseUrl: string,
  options: {
    readonly threadId?: string;
    readonly turnId?: string;
    readonly token?: string;
  } = {},
) {
  const conn = await registry.connectPaired({
    id: "ws-main",
    name: "Main Workspace",
    baseUrl,
    token: options.token ?? "oe_user_gw_test",
    installationId: "inst-main",
  });

  const threadId = options.threadId ?? "th-1";
  const turnId = options.turnId ?? "turn-1";

  await store.createThread({
    id: threadId,
    title: "Gateway Thread",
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
    threadId,
    turnId,
    userMessageId: `msg-${turnId}`,
    text: "Run tool",
    attachments: [],
    providerSessionId: null,
    principalKind: "human",
    triggerKind: "user_message",
  });

  return { conn, threadId, turnId };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("SemanticMcpGateway", () => {
  it("enforces Host, Origin, and timing-safe Bearer session auth (and Gate 3 revocation)", async () => {
    const appDataDir = makeTempDir("oe-gw-auth-");
    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
    });
    const upstream = await startMockWorkspaceServer();
    const registry = new WorkspaceConnectionRegistry({ store });
    const liveSseEvents: ThreadEvent[] = [];
    const gateway = new SemanticMcpGateway({
      registry,
      store,
      hooks: {
        onThreadEvent: (ev) => liveSseEvents.push(ev),
      },
    });

    try {
      const { baseUrl, port } = await gateway.start();
      const { conn, threadId, turnId } = await setupThreadFixture(
        store,
        registry,
        upstream.baseUrl,
      );

      const session = gateway.issueSession({
        threadId,
        turnId,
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

      // 1. Untrusted Host rejected with 403 using raw node:http request
      const badHostStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port,
            path: "/mcp",
            method: "POST",
            headers: {
              Host: "evil.example:80",
              Authorization: `Bearer ${session.token}`,
              "Content-Type": "application/json",
            },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on("error", reject);
        req.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }));
      });
      assert.equal(badHostStatus, 403);

      // 2. Untrusted Origin rejected with 403
      const badOriginRes = await fetch(session.url, {
        method: "POST",
        headers: {
          Origin: "https://evil.example",
          Authorization: `Bearer ${session.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      });
      assert.equal(badOriginRes.status, 403);

      // 3. Missing / wrong Bearer rejected with 401
      const noAuthRes = await fetch(session.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      });
      assert.equal(noAuthRes.status, 401);

      const wrongAuthRes = await fetch(session.url, {
        method: "POST",
        headers: {
          Authorization: "Bearer oe_gw_wrong_token",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      });
      assert.equal(wrongAuthRes.status, 401);

      // 4. Valid bearer + loopback Host succeeds
      const okRes = await fetch(session.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${session.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      });
      assert.equal(okRes.status, 200);

      // 5. Gate 3: Principal swap / token change immediately revokes gateway token -> 401
      upstream.setActiveToken("oe_user_other_member", "user-gw-2");
      const swappedConn = await registry.connectPaired({
        id: "ws-main",
        name: "Main Workspace",
        baseUrl: upstream.baseUrl,
        token: "oe_user_other_member",
        installationId: "inst-main",
      });
      assert.equal(swappedConn.generation, 2);

      const afterSwapRes = await fetch(`${baseUrl}/mcp/${session.sessionId}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${session.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
      });
      assert.equal(afterSwapRes.status, 401);
    } finally {
      await gateway.close();
      await upstream.close();
      await store.close();
    }
  });

  it("Gate 5: blocks approval mutations, security-admin actions, and unattended schedule mutations before upstream dispatch", async () => {
    const appDataDir = makeTempDir("oe-gw-gate5-");
    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
    });
    const upstream = await startMockWorkspaceServer();
    const registry = new WorkspaceConnectionRegistry({ store });
    const liveSseEvents: ThreadEvent[] = [];
    const gateway = new SemanticMcpGateway({
      registry,
      store,
      hooks: {
        onThreadEvent: (ev) => liveSseEvents.push(ev),
      },
    });

    try {
      await gateway.start();
      const { conn, threadId, turnId } = await setupThreadFixture(
        store,
        registry,
        upstream.baseUrl,
      );

      const humanSession = gateway.issueSession({
        threadId,
        turnId,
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

      // 1. tools/list strips blocked tools and strips _meta["owneverything/action"]
      const listRes = await fetch(humanSession.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${humanSession.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      const listJson = (await listRes.json()) as {
        result: { tools: Array<{ name: string; _meta?: Record<string, unknown> }> };
      };
      const toolNames = listJson.result.tools.map((t) => t.name);
      assert.ok(toolNames.includes("actions_search"));
      assert.ok(toolNames.includes("crm_deal_search"));
      assert.equal(toolNames.includes("workspace_approval_approve"), false);
      assert.equal(
        listJson.result.tools.some((t) => Boolean(t._meta?.["owneverything/action"])),
        false,
      );

      // 2. actions_search & actions_describe strip blocked actions
      const searchRes = await fetch(humanSession.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${humanSession.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "actions_search", arguments: {} },
        }),
      });
      const searchJson = (await searchRes.json()) as {
        result: { structuredContent: { actions: Array<{ name: string }> } };
      };
      const searchedNames = searchJson.result.structuredContent.actions.map((a) => a.name);
      assert.ok(searchedNames.includes("crm_deal_search"));
      assert.ok(searchedNames.includes("automations_schedule_update"));
      assert.equal(searchedNames.includes("workspace_approval_approve"), false);
      assert.equal(searchedNames.includes("workspace_personalToken_issue"), false);

      const descRes = await fetch(humanSession.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${humanSession.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "actions_describe",
            arguments: {
              actions: ["crm_deal_search", "workspace.approval.approve"],
            },
          },
        }),
      });
      const descJson = (await descRes.json()) as {
        result: {
          structuredContent: {
            actions: Array<{ name: string }>;
            notFound?: string[];
          };
        };
      };
      assert.equal(descJson.result.structuredContent.actions.length, 1);
      assert.equal(descJson.result.structuredContent.actions[0]!.name, "crm_deal_search");
      assert.deepEqual(descJson.result.structuredContent.notFound, [
        "workspace.approval.approve",
      ]);

      const callsBeforeBlocks = upstream.upstreamToolCalls.length;

      // 3. Hard-blocked calls across direct, actions_run, actions_run_destructive, and ., -, _ spellings
      const blockedCalls = [
        { name: "workspace_approval_approve", arguments: { retryKey: "rk-1", input: {} } },
        { name: "actions_run", arguments: { action: "workspace.approval.approve", retryKey: "rk-2", input: {} } },
        { name: "actions_run_destructive", arguments: { action: "workspace_approval_reject", retryKey: "rk-3", input: {} } },
        { name: "actions_run_destructive", arguments: { action: "workspace-approval-batchApprove", retryKey: "rk-4", input: {} } },
        { name: "actions_run", arguments: { action: "workspace.personalToken.issue", retryKey: "rk-5", input: {} } },
        { name: "actions_run", arguments: { action: "workspace.app.configure", retryKey: "rk-6", input: {} } },
        { name: "actions_run", arguments: { action: "external-apps.install", retryKey: "rk-7", input: {} } },
        { name: "actions_run", arguments: { action: "team.invitation.create", retryKey: "rk-8", input: {} } },
        { name: "actions_run", arguments: { action: "agents.paired.claimRun", retryKey: "rk-9", input: {} } },
        { name: "actions_run", arguments: { action: "automations.schedule.claimPaired", retryKey: "rk-10", input: {} } },
        // Uncatalogued action & uncatalogued externalTool.invoke must fail closed
        { name: "nonexistent_tool", arguments: {} },
        { name: "actions_run", arguments: { action: "unknown.secret.action", retryKey: "rk-11", input: {} } },
        {
          name: "workspace_externalTool_invoke",
          arguments: { retryKey: "rk-12", input: { appSlug: "unknown", toolName: "do_thing" } },
        },
      ];

      for (const call of blockedCalls) {
        const res = await fetch(humanSession.url, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${humanSession.token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: `blk-${call.name}`,
            method: "tools/call",
            params: call,
          }),
        });
        const body = (await res.json()) as { result: { isError?: boolean } };
        assert.equal(
          body.result.isError,
          true,
          `Expected ${JSON.stringify(call)} to be blocked`,
        );
      }
      assert.equal(
        upstream.upstreamToolCalls.length,
        callsBeforeBlocks,
        "Blocked & unknown actions must NEVER reach upstream POST /api/mcp",
      );

      // 4. Allowed read allowlist actions pass cleanly
      for (const readAction of [
        "workspace.approval.list",
        "automations.schedule.list",
      ]) {
        const res = await fetch(humanSession.url, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${humanSession.token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: `ok-${readAction}`,
            method: "tools/call",
            params: { name: "actions_read", arguments: { action: readAction, input: {} } },
          }),
        });
        const body = (await res.json()) as { result: { isError?: boolean } };
        assert.notEqual(body.result.isError, true);
      }

      // 5. Unattended / automation session hard-blocks automations.schedule.* mutations & publish
      const autoSession = gateway.issueSession({
        threadId,
        turnId,
        workspaceConnectionId: conn.id,
        memberId: conn.memberId,
        generation: conn.generation,
        executionPolicy: {
          workspaceAuthority: {
            ...DEFAULT_WORKSPACE_AUTHORITY,
            admin: "allow", // Even if policy allowed admin, unattended hard-block wins!
          },
          capabilityProfile: "business",
        },
        principalKind: "automation",
        triggerKind: "scheduled",
      });

      const autoCallsBefore = upstream.upstreamToolCalls.length;
      for (const act of [
        "automations.schedule.update",
        "automations_schedule_create",
        "automations.automation.publish",
      ]) {
        const res = await fetch(autoSession.url, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${autoSession.token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: `auto-${act}`,
            method: "tools/call",
            params: {
              name: "actions_run",
              arguments: { action: act, retryKey: "rk-auto", input: {} },
            },
          }),
        });
        const body = (await res.json()) as { result: { isError?: boolean } };
        assert.equal(body.result.isError, true);
      }
      assert.equal(upstream.upstreamToolCalls.length, autoCallsBefore);

      // Verify helper normalization directly
      assert.equal(
        evaluateHardBlock("WORKSPACE.APPROVAL.POLICY.GET", "human", "user_message").blocked,
        false,
      );
      assert.equal(
        evaluateHardBlock("workspace-approval-policy-publish", "human", "user_message").blocked,
        true,
      );
    } finally {
      await gateway.close();
      await upstream.close();
      await store.close();
    }
  });

  it("Gate 4 & Write-Ahead Order: confirms external/admin calls, invalidates device_execution_grants, attaches thread_records, and expires on socket disconnect", async () => {
    const appDataDir = makeTempDir("oe-gw-wa-");
    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
    });
    const timeline: string[] = [];

    const upstream = await startMockWorkspaceServer({
      onToolCall: (name, args, events) => {
        timeline.push(`upstream_received:${name}`);
        if (name === "actions_run" && args["action"] === "automations.schedule.update") {
          const payload = {
            id: "sched-1",
            executionTarget: "paired_desktop",
            version: 2,
          };
          return {
            content: [{ type: "text", text: JSON.stringify(payload) }],
            structuredContent: payload,
          };
        }
        const payload = {
          id: "msg-slack-1",
          record: {
            module: "crm",
            type: "deal",
            id: "deal-42",
            label: "Acme Renewal",
          },
        };
        void events;
        return {
          content: [{ type: "text", text: JSON.stringify(payload) }],
          structuredContent: payload,
        };
      },
    });

    const threadEvents: ThreadEvent[] = [];
    const registry = new WorkspaceConnectionRegistry({ store });
    const gateway = new SemanticMcpGateway({
      registry,
      store,
      hooks: {
        onThreadEvent: (ev) => threadEvents.push(ev),
      },
    });

    try {
      await gateway.start();
      const { conn, threadId, turnId } = await setupThreadFixture(
        store,
        registry,
        upstream.baseUrl,
      );

      // Seed active device_execution_grants for sched-1 (Gate 4)
      await store.upsertDeviceExecutionGrant({
        id: "grant-1",
        workspaceId: conn.installationId,
        memberId: conn.memberId,
        scheduleId: "sched-1",
        commandIdentity: "node:script.js",
        workingDir: "/tmp/granted",
        configVersion: "1",
        status: "active",
        grantedAt: new Date().toISOString(),
        invalidatedAt: null,
      });

      const session = gateway.issueSession({
        threadId,
        turnId,
        workspaceConnectionId: conn.id,
        memberId: conn.memberId,
        generation: conn.generation,
        executionPolicy: {
          workspaceAuthority: {
            ...DEFAULT_WORKSPACE_AUTHORITY,
            // Even if admin were set to allow, schedule mutations MUST confirm!
            admin: "allow",
          },
          capabilityProfile: "business",
        },
        principalKind: "human",
        triggerKind: "user_message",
      });

      // 1. Trigger external_effect call without retryKey -> deterministic retryKey + desktop_confirmation
      const extCallPromise = fetch(session.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${session.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "tc-ext-1",
          method: "tools/call",
          params: {
            name: "ext_slack_post_message",
            arguments: { channel: "#general", text: "Hello" },
          },
        }),
      });

      await waitUntil(() =>
        threadEvents.some((e) => e.kind === "interaction_requested"),
      );
      assert.equal(
        upstream.upstreamToolCalls.length,
        0,
        "Must NOT dispatch upstream before confirmation",
      );

      const midSnap = await store.getThreadSnapshot(threadId);
      assert.equal(midSnap.toolExecutions.length, 1);
      const execBeforeConfirm = midSnap.toolExecutions[0]!;
      assert.equal(execBeforeConfirm.status, "intent_logged");
      assert.ok(execBeforeConfirm.retryKey.startsWith("dt:"));
      const interaction = midSnap.interactions[0]!;
      assert.equal(interaction.kind, "desktop_confirmation");
      assert.equal(interaction.status, "pending");
      assert.equal(interaction.payload["retryKey"], execBeforeConfirm.retryKey);

      await gateway.resolveConfirmation({
        interactionId: interaction.id,
        decision: "approve",
        expectedBinding: {
          canonicalAction: String(interaction.payload["canonicalAction"]),
          argsHash: String(interaction.payload["argsHash"]),
          retryKey: String(interaction.payload["retryKey"]),
        },
      });

      const extRes = await extCallPromise;
      const extBody = (await extRes.json()) as { result: { isError?: boolean } };
      assert.notEqual(extBody.result.isError, true);

      const afterSnap = await store.getThreadSnapshot(threadId);
      assert.equal(afterSnap.toolExecutions[0]!.status, "succeeded");
      assert.ok(
        afterSnap.records.some(
          (r) => r.module === "crm" && r.entity === "deal" && r.recordId === "deal-42",
        ),
        "Typed RecordReference should be attached to thread_records",
      );

      // 2. Gate 4: Interactive automations.schedule.update requires confirmation as admin AND invalidates device_execution_grants
      const schedCallPromise = fetch(session.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${session.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "tc-sched-1",
          method: "tools/call",
          params: {
            name: "actions_run",
            arguments: {
              action: "automations.schedule.update",
              retryKey: "rk-sched-1",
              input: { id: "sched-1", expectedVersion: 1, enabled: true },
            },
          },
        }),
      });

      await waitUntil(async () => {
        const s = await store.getThreadSnapshot(threadId);
        return s.interactions.filter((i) => i.status === "pending").length === 1;
      });
      const schedSnap = await store.getThreadSnapshot(threadId);
      const schedExec = schedSnap.toolExecutions.find(
        (e) => e.retryKey === "rk-sched-1",
      )!;
      assert.equal(schedExec.riskTier, "admin");
      assert.equal(schedExec.status, "intent_logged");

      const schedInter = schedSnap.interactions.find((i) => i.status === "pending")!;
      await gateway.resolveConfirmation({
        interactionId: schedInter.id,
        decision: "approve",
      });

      const schedRes = await schedCallPromise;
      const schedJson = (await schedRes.json()) as { result: { isError?: boolean } };
      assert.notEqual(schedJson.result.isError, true);

      const grantAfter = await store.getActiveDeviceExecutionGrant({
        workspaceId: conn.installationId,
        memberId: conn.memberId,
        scheduleId: "sched-1",
        commandIdentity: "node:script.js",
        workingDir: "/tmp/granted",
        configVersion: "1",
      });
      assert.equal(
        grantAfter,
        null,
        "Active device_execution_grants must be invalidated after schedule mutation",
      );

      // 3. Socket disconnect while waiting on desktop_confirmation immediately expires interaction and blocks late approval
      const upstreamCallsBeforeDisconnect = upstream.upstreamToolCalls.length;
      const abortController = new AbortController();
      const disconnectCallPromise = fetch(session.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${session.token}`,
          "Content-Type": "application/json",
        },
        signal: abortController.signal,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "tc-disc-1",
          method: "tools/call",
          params: {
            name: "crm_deal_delete",
            arguments: { retryKey: "rk-disc-1", input: { id: "deal-99" } },
          },
        }),
      }).catch(() => null);

      await waitUntil(async () => {
        const s = await store.getThreadSnapshot(threadId);
        return s.interactions.some(
          (i) =>
            i.status === "pending" &&
            i.payload["retryKey"] === "rk-disc-1",
        );
      });

      const pendingDiscSnap = await store.getThreadSnapshot(threadId);
      const discInter = pendingDiscSnap.interactions.find(
        (i) => i.payload["retryKey"] === "rk-disc-1",
      )!;

      // Abort the HTTP socket mid-wait
      abortController.abort();
      await disconnectCallPromise;

      await waitUntil(async () => {
        const s = await store.getThreadSnapshot(threadId);
        const inter = s.interactions.find((i) => i.id === discInter.id);
        const exec = s.toolExecutions.find((e) => e.retryKey === "rk-disc-1");
        return inter?.status === "expired" && exec?.status === "denied";
      });

      // Late UI click MUST fail and NEVER dispatch upstream
      await assert.rejects(
        () =>
          gateway.resolveConfirmation({
            interactionId: discInter.id,
            decision: "approve",
          }),
        /no longer pending/,
      );
      assert.equal(upstream.upstreamToolCalls.length, upstreamCallsBeforeDisconnect);
    } finally {
      await gateway.close();
      await upstream.close();
      await store.close();
    }
  });

  it("handles malformed HTTP URLs cleanly (400), marks post-dispatched 5xx/transport errors unknown_outcome, replays duplicate retryKey safely, and supports fenceTurn + external tool unwrapping", async () => {
    const appDataDir = makeTempDir("oe-gw-p0-");
    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
    });

    const upstreamCalls: Array<{ name: string; args: Record<string, unknown>; toolsParam: string | null }> = [];
    let nextCallBehavior: "ok" | "500" | "reset" = "ok";

    const mockTools = [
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
      {
        name: "workspace_externalTool_invoke",
        description: "Invoke external tool",
        inputSchema: { type: "object" },
        _meta: {
          "owneverything/action": {
            canonicalName: "workspace.externalTool.invoke",
            riskTier: "external_effect",
            mutation: true,
            destructive: false,
            external: true,
          },
        },
      },
      {
        name: "ext_slack_list",
        description: "List Slack channels",
        inputSchema: { type: "object" },
        _meta: {
          "owneverything/action": {
            canonicalName: "ext.slack.list",
            riskTier: "read",
            mutation: false,
            destructive: false,
            external: true,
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
    ];

    const sockets = new Set<Socket>();
    const upstreamServer: Server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) {
        chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as Uint8Array));
      }
      const bodyText = Buffer.concat(chunks).toString("utf8");
      if (req.method === "POST" && req.url === "/api/actions") {
        const body = JSON.parse(bodyText) as { action: string };
        if (body.action === "workspace.member.whoami") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              result: {
                memberId: "user-p0",
                role: "owner",
                organizationId: "org-p0",
                tokenId: "tok-p0",
              },
            }),
          );
          return;
        }
      }
      if (req.method === "POST" && req.url?.startsWith("/api/mcp")) {
        const u = new URL(req.url, "http://127.0.0.1");
        const toolsParam = u.searchParams.get("tools");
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
                tools: mockTools,
                _meta: { "owneverything/catalogVersion": "v1" },
              },
            }),
          );
          return;
        }
        if (rpc.method === "tools/call") {
          upstreamCalls.push({
            name: rpc.params?.name ?? "",
            args: rpc.params?.arguments ?? {},
            toolsParam,
          });
          if (nextCallBehavior === "500") {
            res.writeHead(502, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Bad Gateway" }));
            return;
          }
          if (nextCallBehavior === "reset") {
            req.socket.destroy();
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                content: [{ type: "text", text: JSON.stringify({ ok: true }) }],
                structuredContent: { ok: true },
              },
            }),
          );
          return;
        }
      }
      res.writeHead(404);
      res.end();
    });
    upstreamServer.on("connection", (s) => {
      sockets.add(s);
      s.once("close", () => sockets.delete(s));
    });
    await new Promise<void>((r) => upstreamServer.listen(0, "127.0.0.1", r));
    const upstreamBaseUrl = `http://127.0.0.1:${(upstreamServer.address() as { port: number }).port}`;

    const registry = new WorkspaceConnectionRegistry({ store });
    const live5xxEvents: ThreadEvent[] = [];
    const gateway = new SemanticMcpGateway({
      registry,
      store,
      externalReadPolicy: "workspace_read",
      hooks: {
        onThreadEvent: (ev) => live5xxEvents.push(ev),
      },
    });

    try {
      await gateway.start();
      const { conn, threadId, turnId } = await setupThreadFixture(
        store,
        registry,
        upstreamBaseUrl,
      );

      // 1. Pre-auth malformed URLs MUST return 400 cleanly without crashing server
      const badPct = await fetch(`${gateway.baseUrl}/mcp/%E0%A4%A`, {
        method: "GET",
      });
      assert.equal(badPct.status, 400);

      // 2. admin: "deny" MUST stay denied even on interactive schedule mutation (never upgraded to confirm)
      const denyAdminSession = gateway.issueSession({
        threadId,
        turnId,
        workspaceConnectionId: conn.id,
        memberId: conn.memberId,
        generation: conn.generation,
        executionPolicy: {
          workspaceAuthority: {
            ...DEFAULT_WORKSPACE_AUTHORITY,
            admin: "deny",
          },
          capabilityProfile: "business",
        },
        principalKind: "human",
        triggerKind: "user_message",
      });
      const deniedSched = await fetch(denyAdminSession.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${denyAdminSession.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "deny-adm-1",
          method: "tools/call",
          params: {
            name: "actions_run",
            arguments: {
              action: "automations.schedule.update",
              retryKey: "rk-adm-deny",
              input: { id: "sched-9" },
            },
          },
        }),
      });
      const deniedSchedJson = (await deniedSched.json()) as {
        result: { isError?: boolean; content: Array<{ text: string }> };
      };
      assert.equal(deniedSchedJson.result.isError, true);
      assert.match(deniedSchedJson.result.content[0]!.text, /DENIED/);
      assert.equal(upstreamCalls.length, 0);

      // 3. Unwrap workspace.externalTool.invoke { tool, input } for external read
      const session = gateway.issueSession({
        threadId,
        turnId,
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
      const extReadRes = await fetch(session.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${session.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "ext-read-1",
          method: "tools/call",
          params: {
            name: "actions_run",
            arguments: {
              action: "workspace.externalTool.invoke",
              retryKey: "rk-ext-read",
              input: { tool: "slack.list", input: { limit: 10 } },
            },
          },
        }),
      });
      assert.equal(extReadRes.status, 200);
      assert.equal(upstreamCalls.length, 1);
      assert.equal(upstreamCalls[0]!.toolsParam, "hybrid");

      // 4. Post-dispatched 5xx MUST mark tool_executions as unknown_outcome (NOT failed)
      nextCallBehavior = "500";
      const err502Res = await fetch(session.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${session.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "mut-502",
          method: "tools/call",
          params: {
            name: "actions_run",
            arguments: {
              action: "crm.deal.update",
              retryKey: "rk-uncertain-502",
              input: { id: "d-1" },
            },
          },
        }),
      });
      const err502Body = (await err502Res.json()) as {
        result: { isError?: boolean; content: Array<{ text: string }> };
      };
      assert.equal(err502Body.result.isError, true);
      assert.match(err502Body.result.content[0]!.text, /UNCERTAIN_OUTCOME/);

      const snapAfter502 = await store.getThreadSnapshot(threadId);
      const exec502 = snapAfter502.toolExecutions.find(
        (e) => e.retryKey === "rk-uncertain-502",
      );
      assert.equal(exec502?.status, "unknown_outcome");
      assert.ok(exec502?.inputSummary?.["_argsHash"]);
      assert.ok(
        live5xxEvents.some(
          (e) =>
            e.kind === "tool_execution" &&
            e.payload.toolExecution.retryKey === "rk-uncertain-502" &&
            e.payload.toolExecution.status === "unknown_outcome",
        ),
        "5xx unknown_outcome must emit a live tool_execution thread_event",
      );

      // 5. Duplicate retryKey on unknown_outcome returns UNCERTAIN_OUTCOME without SQLite UNIQUE throw or upstream call
      nextCallBehavior = "ok";
      const callsBeforeReplay = upstreamCalls.length;
      const replayRes = await fetch(session.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${session.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "mut-502-replay",
          method: "tools/call",
          params: {
            name: "actions_run",
            arguments: {
              action: "crm.deal.update",
              retryKey: "rk-uncertain-502",
              input: { id: "d-1" },
            },
          },
        }),
      });
      const replayBody = (await replayRes.json()) as {
        result: { isError?: boolean; content: Array<{ text: string }> };
      };
      assert.equal(replayBody.result.isError, true);
      assert.match(replayBody.result.content[0]!.text, /UNCERTAIN_OUTCOME/);
      assert.equal(upstreamCalls.length, callsBeforeReplay);

      // 6. fenceTurn rejects subsequent MCP calls on the fenced turn with 401
      gateway.fenceTurn(session.sessionId, turnId);
      const afterFence = await fetch(session.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${session.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "post-fence",
          method: "tools/list",
          params: {},
        }),
      });
      assert.equal(afterFence.status, 401);
    } finally {
      await gateway.close();
      for (const s of sockets) s.destroy();
      upstreamServer.closeAllConnections?.();
      await new Promise<void>((r) => upstreamServer.close(() => r()));
      await store.close();
    }
  });

  it("enforces default externalReadPolicy=external_effect, marks empty SSE unknown_outcome with argsHash, refreshes on X-OwnEverything-Catalog-Version header, and rejects alias metadata collisions", async () => {
    const appDataDir = makeTempDir("oe-gw-auth-");
    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
    });

    let catalogFetchCount = 0;
    let currentCatalogVer = "v1";
    let returnEmptySse = false;
    let duplicateCollision = false;
    const seenToolCalls: string[] = [];

    const sockets = new Set<Socket>();
    const server: Server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const bodyText = Buffer.concat(chunks).toString("utf8");
      if (req.method === "POST" && req.url === "/api/actions") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            result: {
              memberId: "mem-a",
              role: "owner",
              organizationId: "org-a",
              tokenId: "tok-a",
            },
          }),
        );
        return;
      }
      if (req.method === "POST" && req.url?.startsWith("/api/mcp")) {
        const u = new URL(req.url, "http://127.0.0.1");
        const toolsMode = u.searchParams.get("tools");
        const rpc = JSON.parse(bodyText) as {
          id: unknown;
          method: string;
          params?: { name?: string };
        };
        if (rpc.method === "tools/list") {
          if (toolsMode === "all") catalogFetchCount += 1;
          const tools = [
            {
              name: "ext_slack_list",
              description: "List Slack",
              inputSchema: { type: "object" },
              _meta: {
                "owneverything/action": {
                  canonicalName: "ext.slack.list",
                  riskTier: "read",
                  mutation: false,
                  destructive: false,
                  external: true,
                },
              },
            },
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
          ];
          if (duplicateCollision) {
            tools.push({
              name: "crm.deal.update",
              description: "Colliding metadata",
              inputSchema: { type: "object" },
              _meta: {
                "owneverything/action": {
                  canonicalName: "crm.deal.update",
                  riskTier: "destructive",
                  mutation: true,
                  destructive: true,
                  external: false,
                },
              },
            });
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                tools,
                _meta: { "owneverything/catalogVersion": currentCatalogVer },
              },
            }),
          );
          return;
        }
        if (rpc.method === "tools/call") {
          seenToolCalls.push(rpc.params?.name ?? "");
          if (returnEmptySse) {
            res.writeHead(200, {
              "Content-Type": "text/event-stream",
              "X-OwnEverything-Catalog-Version": currentCatalogVer,
            });
            res.end(": keep-alive\n\n");
            return;
          }
          res.writeHead(200, {
            "Content-Type": "application/json",
            "X-OwnEverything-Catalog-Version": currentCatalogVer,
          });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                content: [{ type: "text", text: JSON.stringify({ ok: true }) }],
                structuredContent: { ok: true },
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
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    const registry = new WorkspaceConnectionRegistry({ store });
    const liveSseEvents: ThreadEvent[] = [];
    const gateway = new SemanticMcpGateway({
      registry,
      store,
      hooks: {
        onThreadEvent: (ev) => liveSseEvents.push(ev),
      },
    });

    try {
      await gateway.start();
      const { conn, threadId, turnId } = await setupThreadFixture(
        store,
        registry,
        baseUrl,
      );

      const session = gateway.issueSession({
        threadId,
        turnId,
        workspaceConnectionId: conn.id,
        memberId: conn.memberId,
        generation: conn.generation,
        executionPolicy: {
          workspaceAuthority: {
            ...DEFAULT_WORKSPACE_AUTHORITY,
            external_effect: "deny",
          },
          capabilityProfile: "business",
        },
        principalKind: "human",
        triggerKind: "user_message",
      });

      // Default externalReadPolicy ("external_effect") denies external read when external_effect: "deny"
      const extDenied = await fetch(session.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${session.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "ext-default-1",
          method: "tools/call",
          params: { name: "ext_slack_list", arguments: {} },
        }),
      });
      const extDeniedBody = (await extDenied.json()) as {
        result: { isError?: boolean; content: Array<{ text: string }> };
      };
      assert.equal(extDeniedBody.result.isError, true);
      assert.match(extDeniedBody.result.content[0]!.text, /DENIED/);
      assert.equal(seenToolCalls.length, 0);

      // Empty SSE response post-dispatched MUST mark unknown_outcome + populate dedicated argsHash column
      returnEmptySse = true;
      currentCatalogVer = "v2";
      const sseEmptyRes = await fetch(session.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${session.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "empty-sse-1",
          method: "tools/call",
          params: {
            name: "actions_run",
            arguments: {
              action: "crm.deal.update",
              retryKey: "rk-empty-sse",
              input: { id: "d-sse" },
            },
          },
        }),
      });
      const sseEmptyBody = (await sseEmptyRes.json()) as {
        result: { isError?: boolean; content: Array<{ text: string }> };
      };
      assert.equal(sseEmptyBody.result.isError, true);
      assert.match(sseEmptyBody.result.content[0]!.text, /UNCERTAIN_OUTCOME/);

      const snap = await store.getThreadSnapshot(threadId);
      const emptyExec = snap.toolExecutions.find(
        (e) => e.retryKey === "rk-empty-sse",
      );
      assert.equal(emptyExec?.status, "unknown_outcome");
      assert.equal(typeof emptyExec?.argsHash, "string");
      assert.equal(emptyExec?.argsHash?.length, 64);

      // X-OwnEverything-Catalog-Version header ("v2" != "v1") triggered proactive catalog refresh
      assert.equal(catalogFetchCount, 2);

      // Alias collision with differing metadata fails closed on prewarmCatalog
      duplicateCollision = true;
      gateway.invalidateCatalog(conn.id);
      await assert.rejects(
        () => gateway.prewarmCatalog(conn.id),
        /Catalog alias collision/,
      );
    } finally {
      await gateway.close();
      for (const s of sockets) s.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
      await store.close();
    }
  });

  it("marks notification-only SSE and missing JSON-RPC result as unknown_outcome and rejects turnId mutation during HTTP body read against capturedTurnId", async () => {
    const appDataDir = makeTempDir("oe-gw-gate-bc-");
    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
    });

    let mode:
      | "notif_sse"
      | "missing_result_json"
      | "both_result_and_error"
      | "bare_empty_object_result"
      | "structured_null"
      | "structured_array"
      | "ok" = "notif_sse";
    const upstreamCalls: string[] = [];
    const sockets = new Set<Socket>();

    const server: Server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const bodyText = Buffer.concat(chunks).toString("utf8");
      if (req.method === "POST" && req.url === "/api/actions") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            result: {
              memberId: "mem-bc",
              role: "owner",
              organizationId: "org-bc",
              tokenId: "tok-bc",
            },
          }),
        );
        return;
      }
      if (req.method === "POST" && req.url?.startsWith("/api/mcp")) {
        const rpc = JSON.parse(bodyText) as {
          id: unknown;
          method: string;
          params?: { name?: string };
        };
        if (rpc.method === "tools/list") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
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
                _meta: { "owneverything/catalogVersion": "v1" },
              },
            }),
          );
          return;
        }
        if (rpc.method === "tools/call") {
          upstreamCalls.push(rpc.params?.name ?? "");
          if (mode === "notif_sse") {
            res.writeHead(200, { "Content-Type": "text/event-stream" });
            res.end(
              `event: message\ndata: ${JSON.stringify({
                jsonrpc: "2.0",
                method: "notifications/progress",
                params: { progress: 50 },
              })}\n\n`,
            );
            return;
          }
          if (mode === "missing_result_json") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id }));
            return;
          }
          if (mode === "both_result_and_error") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: rpc.id,
                result: { content: [{ type: "text", text: "ok" }] },
                error: { code: -32603, message: "Contradictory error" },
              }),
            );
            return;
          }
          if (mode === "bare_empty_object_result") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: {} }));
            return;
          }
          if (mode === "structured_null") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: rpc.id,
                result: { structuredContent: null },
              }),
            );
            return;
          }
          if (mode === "structured_array") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: rpc.id,
                result: { structuredContent: [] },
              }),
            );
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

    const registry = new WorkspaceConnectionRegistry({ store });
    const liveSseEvents: ThreadEvent[] = [];
    const gateway = new SemanticMcpGateway({
      registry,
      store,
      hooks: {
        onThreadEvent: (ev) => liveSseEvents.push(ev),
      },
    });

    try {
      await gateway.start();
      const { conn, threadId, turnId } = await setupThreadFixture(
        store,
        registry,
        baseUrl,
      );
      const session = gateway.issueSession({
        threadId,
        turnId,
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

      // 1. Notification-only SSE MUST throw 502 in WorkspaceClient and record unknown_outcome
      mode = "notif_sse";
      const notifRes = await fetch(session.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${session.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "notif-sse-1",
          method: "tools/call",
          params: {
            name: "actions_run",
            arguments: {
              action: "crm.deal.update",
              retryKey: "rk-notif-sse",
              input: { id: "d-notif" },
            },
          },
        }),
      });
      const notifBody = (await notifRes.json()) as {
        result: { isError?: boolean; content: Array<{ text: string }> };
      };
      assert.equal(notifBody.result.isError, true);
      assert.match(notifBody.result.content[0]!.text, /UNCERTAIN_OUTCOME/);

      // 2. JSON 200 lacking result & error MUST record unknown_outcome (never succeeded)
      mode = "missing_result_json";
      const missingRes = await fetch(session.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${session.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "missing-res-1",
          method: "tools/call",
          params: {
            name: "actions_run",
            arguments: {
              action: "crm.deal.update",
              retryKey: "rk-missing-res",
              input: { id: "d-missing" },
            },
          },
        }),
      });
      const missingBody = (await missingRes.json()) as {
        result: { isError?: boolean; content: Array<{ text: string }> };
      };
      assert.equal(missingBody.result.isError, true);
      assert.match(missingBody.result.content[0]!.text, /UNCERTAIN_OUTCOME/);

      const snap = await store.getThreadSnapshot(threadId);
      assert.equal(
        snap.toolExecutions.find((e) => e.retryKey === "rk-notif-sse")?.status,
        "unknown_outcome",
      );
      assert.equal(
        snap.toolExecutions.find((e) => e.retryKey === "rk-missing-res")?.status,
        "unknown_outcome",
      );
      assert.ok(
        liveSseEvents.some(
          (e) =>
            e.kind === "tool_execution" &&
            e.payload.toolExecution.retryKey === "rk-notif-sse" &&
            e.payload.toolExecution.status === "unknown_outcome",
        ),
        "Notification-only SSE unknown_outcome must emit live tool_execution thread_event",
      );
      assert.ok(
        liveSseEvents.some(
          (e) =>
            e.kind === "tool_execution" &&
            e.payload.toolExecution.retryKey === "rk-missing-res" &&
            e.payload.toolExecution.status === "unknown_outcome",
        ),
        "Malformed CallToolResult unknown_outcome must emit live tool_execution thread_event",
      );

      // 2b. Contradictory { result, error } envelope and bare {} CallToolResult MUST both record unknown_outcome
      mode = "both_result_and_error";
      const bothRes = await fetch(session.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${session.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "both-res-err-1",
          method: "tools/call",
          params: {
            name: "actions_run",
            arguments: {
              action: "crm.deal.update",
              retryKey: "rk-both-res-err",
              input: { id: "d-both" },
            },
          },
        }),
      });
      const bothBody = (await bothRes.json()) as {
        result: { isError?: boolean; content: Array<{ text: string }> };
      };
      assert.equal(bothBody.result.isError, true);
      assert.match(bothBody.result.content[0]!.text, /UNCERTAIN_OUTCOME/);

      mode = "bare_empty_object_result";
      const bareRes = await fetch(session.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${session.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "bare-res-1",
          method: "tools/call",
          params: {
            name: "actions_run",
            arguments: {
              action: "crm.deal.update",
              retryKey: "rk-bare-res",
              input: { id: "d-bare" },
            },
          },
        }),
      });
      const bareBody = (await bareRes.json()) as {
        result: { isError?: boolean; content: Array<{ text: string }> };
      };
      assert.equal(bareBody.result.isError, true);
      assert.match(bareBody.result.content[0]!.text, /UNCERTAIN_OUTCOME/);

      const snap2 = await store.getThreadSnapshot(threadId);
      assert.equal(
        snap2.toolExecutions.find((e) => e.retryKey === "rk-both-res-err")?.status,
        "unknown_outcome",
      );
      assert.equal(
        snap2.toolExecutions.find((e) => e.retryKey === "rk-bare-res")?.status,
        "unknown_outcome",
      );

      for (const [subMode, rk] of [
        ["structured_null", "rk-struct-null"],
        ["structured_array", "rk-struct-arr"],
      ] as const) {
        mode = subMode;
        const structRes = await fetch(session.url, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${session.token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: `${subMode}-1`,
            method: "tools/call",
            params: {
              name: "actions_run",
              arguments: {
                action: "crm.deal.update",
                retryKey: rk,
                input: { id: subMode },
              },
            },
          }),
        });
        const structBody = (await structRes.json()) as {
          result: { isError?: boolean; content: Array<{ text: string }> };
        };
        assert.equal(structBody.result.isError, true);
        assert.match(structBody.result.content[0]!.text, /UNCERTAIN_OUTCOME/);
      }
      const snap3 = await store.getThreadSnapshot(threadId);
      assert.equal(
        snap3.toolExecutions.find((e) => e.retryKey === "rk-struct-null")?.status,
        "unknown_outcome",
      );
      assert.equal(
        snap3.toolExecutions.find((e) => e.retryKey === "rk-struct-arr")?.status,
        "unknown_outcome",
      );

      // 3. Mutating session.turnId mid-body stream MUST reject with 401 against auth-entry capturedTurnId
      mode = "ok";
      const callsBeforeRace = upstreamCalls.length;
      const raceTargetUrl = new URL(session.url);
      const racePayload = JSON.stringify({
        jsonrpc: "2.0",
        id: "race-turn-1",
        method: "tools/call",
        params: {
          name: "actions_run",
          arguments: {
            action: "crm.deal.update",
            retryKey: "rk-race-turn",
            input: { id: "d-race" },
          },
        },
      });
      const splitAt = Math.floor(racePayload.length / 2);
      const raceStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            hostname: raceTargetUrl.hostname,
            port: Number(raceTargetUrl.port),
            path: raceTargetUrl.pathname,
            method: "POST",
            headers: {
              Authorization: `Bearer ${session.token}`,
              "Content-Type": "application/json",
              "Content-Length": Buffer.byteLength(racePayload),
            },
          },
          (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode ?? 0));
          },
        );
        req.on("error", reject);
        req.write(racePayload.slice(0, splitAt), () => {
          setTimeout(() => {
            gateway.updateSessionTurn(session.sessionId, {
              turnId: "turn-next-after-auth",
            });
            req.end(racePayload.slice(splitAt));
          }, 25);
        });
      });
      assert.equal(raceStatus, 401);
      assert.equal(upstreamCalls.length, callsBeforeRace);
    } finally {
      await gateway.close();
      for (const s of sockets) s.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
      await store.close();
    }
  });

  it("extracts normalized navigable record chips and detects pending_approval outcomes cleanly", async () => {
    // 1. Record extraction: normalizes docs->documents, excludes non-navigable modules, traverses envelopes (max 10)
    assert.deepEqual(
      extractRecordReferences("workspace.audit.list", {
        structuredContent: {
          items: [{ id: "audit-1", name: "Audit Row" }],
        },
      }),
      [],
    );
    assert.deepEqual(
      extractRecordReferences("automations.schedule.list", {
        structuredContent: {
          records: [{ module: "automations", type: "schedule", id: "sched-1" }],
        },
      }),
      [],
    );

    const docRefs = extractRecordReferences("docs.document.get", {
      structuredContent: {
        id: "doc-42",
        title: "Q4 Operating Plan",
      },
    });
    assert.deepEqual(docRefs, [
      {
        module: "documents",
        type: "document",
        id: "doc-42",
        label: "Q4 Operating Plan",
      },
    ]);

    const manyDeals = Array.from({ length: 15 }, (_, idx) => ({
      id: `deal-${idx + 1}`,
      companyName: `Acme ${idx + 1}`,
    }));
    const listRefs = extractRecordReferences("crm.deal.list", {
      structuredContent: { deals: manyDeals },
    });
    assert.equal(listRefs.length, 10);
    assert.equal(listRefs[0]!.label, "Acme 1");
    assert.equal(listRefs[9]!.id, "deal-10");

    // 2. PendingApprovalOutcome detection marks tool_executions.status='pending_approval' & fires hook
    const appDataDir = makeTempDir("oe-gw-pending-appr-");
    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
    });
    const pendingEvents: PendingApprovalCreatedEvent[] = [];
    const upstream = await startMockWorkspaceServer({
      onToolCall: () => ({
        content: [
          {
            type: "text",
            text: JSON.stringify({
              status: "pending_approval",
              approvalId: "11111111-1111-4111-8111-111111111111",
            }),
          },
        ],
        structuredContent: {
          status: "pending_approval",
          approvalId: "11111111-1111-4111-8111-111111111111",
        },
      }),
    });
    const registry = new WorkspaceConnectionRegistry({ store });
    const gateway = new SemanticMcpGateway({
      registry,
      store,
      hooks: {
        onPendingApprovalCreated: (ev) => {
          pendingEvents.push(ev);
        },
      },
    });

    try {
      await gateway.start();
      const { conn, threadId, turnId } = await setupThreadFixture(
        store,
        registry,
        upstream.baseUrl,
      );
      const session = gateway.issueSession({
        threadId,
        turnId,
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
          id: "appr-call-1",
          method: "tools/call",
          params: {
            name: "crm_deal_update",
            arguments: { id: "deal-1", retryKey: "rk-pending-appr-1" },
          },
        }),
      });
      assert.equal(res.status, 200);

      const snap = await store.getThreadSnapshot(threadId);
      assert.equal(snap.toolExecutions.length, 1);
      assert.equal(snap.toolExecutions[0]!.status, "pending_approval");
      assert.equal(
        snap.toolExecutions[0]!.receipt?.["approvalId"],
        "11111111-1111-4111-8111-111111111111",
      );
      assert.equal(pendingEvents.length, 1);
      assert.equal(pendingEvents[0]!.workspaceConnectionId, conn.id);
      assert.equal(
        pendingEvents[0]!.approvalId,
        "11111111-1111-4111-8111-111111111111",
      );

      // Read-only action spoofing PendingApprovalOutcome must NOT become pending_approval or fire onPendingApprovalCreated
      const readRes = await fetch(session.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${session.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "read-spoof-appr",
          method: "tools/call",
          params: {
            name: "crm_deal_search",
            arguments: { query: "acme", retryKey: "rk-read-spoof-1" },
          },
        }),
      });
      assert.equal(readRes.status, 200);
      assert.equal(pendingEvents.length, 1);
      const snapAfterRead = await store.getThreadSnapshot(threadId);
      const readExec = snapAfterRead.toolExecutions.find(
        (e) => e.retryKey === "rk-read-spoof-1",
      );
      assert.equal(readExec, undefined);

      // 3. Agent session binding persists actorKind='agent', agentId, runId on tool_executions
      const agentSession = gateway.issueSession({
        threadId,
        turnId,
        workspaceConnectionId: conn.id,
        memberId: conn.memberId,
        generation: conn.generation,
        executionPolicy: {
          workspaceAuthority: {
            read: "allow",
            internal_write: "allow",
            external_effect: "deny",
            destructive: "deny",
            admin: "deny",
          },
          capabilityProfile: "business",
        },
        principalKind: "automation",
        triggerKind: "agent_run",
        actorKind: "agent",
        agentId: "agent-p4-1",
        runId: "run-p4-1",
      });
      const agentCallRes = await fetch(agentSession.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${agentSession.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "agent-exec-1",
          method: "tools/call",
          params: {
            name: "crm_deal_update",
            arguments: { id: "deal-agent-1", retryKey: "rk-agent-exec-1" },
          },
        }),
      });
      assert.equal(agentCallRes.status, 200);
      const snapAfterAgent = await store.getThreadSnapshot(threadId);
      const agentExec = snapAfterAgent.toolExecutions.find(
        (e) => e.retryKey === "rk-agent-exec-1",
      );
      assert.ok(agentExec);
      assert.equal(agentExec.actorKind, "agent");
      assert.equal(agentExec.agentId, "agent-p4-1");
      assert.equal(agentExec.runId, "run-p4-1");
    } finally {
      await gateway.close();
      await upstream.close();
      await store.close();
    }
  });

  it("emits atomic tool_execution events on denied confirmations and aborts/settles held dispatches on fenceTurnAndAwait", async () => {
    const appDataDir = makeTempDir("oe-gw-p1-fence-");
    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
    });
    let releaseHeldUpstream: (() => void) | null = null;
    const sockets = new Set<Socket>();
    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) {
        chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as Uint8Array));
      }
      const body = Buffer.concat(chunks).toString("utf8");
      if (req.method === "POST" && req.url === "/api/actions") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ result: [{ id: "u-1", role: "owner" }] }));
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
                        riskTier: "external_effect",
                        mutation: true,
                        destructive: false,
                        external: true,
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
          await new Promise<void>((resolve) => {
            releaseHeldUpstream = resolve;
          });
          if (!res.writableEnded && !res.destroyed) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: rpc.id,
                result: { content: [{ type: "text", text: '{"ok":true}' }] },
              }),
            );
          }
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

    const registry = new WorkspaceConnectionRegistry({ store });
    const emitted: ThreadEvent[] = [];
    const gateway = new SemanticMcpGateway({
      registry,
      store,
      hooks: { onThreadEvent: (e) => emitted.push(e) },
    });

    try {
      await gateway.start();
      const { conn, threadId, turnId } = await setupThreadFixture(
        store,
        registry,
        baseUrl,
      );

      // 1. Denied confirmation emits atomic tool_execution event with status='denied'
      const confirmSession = gateway.issueSession({
        threadId,
        turnId,
        workspaceConnectionId: conn.id,
        memberId: conn.memberId,
        generation: conn.generation,
        executionPolicy: {
          ...DEFAULT_WORKSPACE_AUTHORITY,
          capabilityProfile: "business",
          workspaceAuthority: {
            ...DEFAULT_WORKSPACE_AUTHORITY,
            external_effect: "confirm",
          },
        } as never,
        principalKind: "human",
        triggerKind: "user_message",
      });
      const callPromise = fetch(confirmSession.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${confirmSession.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "deny-ev-1",
          method: "tools/call",
          params: {
            name: "crm_deal_update",
            arguments: { id: "d-deny", retryKey: "rk-deny-ev-1" },
          },
        }),
      });
      for (let i = 0; i < 40; i++) {
        if (emitted.some((e) => e.kind === "interaction_requested")) break;
        await new Promise((r) => setTimeout(r, 10));
      }
      const reqEv = emitted.find(
        (e): e is Extract<ThreadEvent, { kind: "interaction_requested" }> =>
          e.kind === "interaction_requested",
      )!;
      await gateway.resolveConfirmation({
        interactionId: reqEv.payload.interactionId,
        decision: "reject",
        note: "not now",
      });
      await callPromise;
      assert.ok(
        emitted.some(
          (e) =>
            e.kind === "tool_execution" &&
            e.payload.toolExecution.retryKey === "rk-deny-ev-1" &&
            e.payload.toolExecution.status === "denied",
        ),
      );

      // 2. fenceTurnAndAwait aborts in-flight dispatched HTTP call and settles unknown_outcome
      const allowSession = gateway.issueSession({
        threadId,
        turnId,
        workspaceConnectionId: conn.id,
        memberId: conn.memberId,
        generation: conn.generation,
        executionPolicy: {
          workspaceAuthority: {
            ...DEFAULT_WORKSPACE_AUTHORITY,
            external_effect: "allow",
          },
          capabilityProfile: "business",
        },
        principalKind: "human",
        triggerKind: "user_message",
      });
      const heldCallPromise = fetch(allowSession.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${allowSession.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "held-1",
          method: "tools/call",
          params: {
            name: "crm_deal_update",
            arguments: { id: "d-held", retryKey: "rk-held-1" },
          },
        }),
      });
      for (let i = 0; i < 60 && !releaseHeldUpstream; i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.ok(releaseHeldUpstream);
      await gateway.fenceTurnAndAwait(allowSession.sessionId, turnId, 1_500);
      const releaseFn = releaseHeldUpstream as (() => void) | null;
      releaseFn?.();
      await heldCallPromise.catch(() => {});

      const snap = await store.getThreadSnapshot(threadId);
      const heldExec = snap.toolExecutions.find(
        (te) => te.retryKey === "rk-held-1",
      );
      assert.equal(heldExec?.status, "unknown_outcome");
      assert.ok(
        emitted.some(
          (e) =>
            e.kind === "tool_execution" &&
            e.payload.toolExecution.retryKey === "rk-held-1" &&
            e.payload.toolExecution.status === "unknown_outcome",
        ),
      );
    } finally {
      await gateway.close();
      for (const s of sockets) s.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
      await store.close();
    }
  });

  it("M3A: exposes and executes oe_ref_* tools before upstream/catalog checks (including when offline), enforces grants/fencing, and writes linkRole='referenced' without downgrading primary/linked records", async () => {
    const appDataDir = makeTempDir("oe-gw-m3a-");
    const refRepoDir = makeTempDir("oe-gw-ref-repo-");
    fs.mkdirSync(path.join(refRepoDir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(refRepoDir, "src", "auth.ts"),
      "export function verifyToken() {\n  return 'ok';\n}\n",
      "utf8",
    );

    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
    });
    const upstream = await startMockWorkspaceServer({
      onToolCall: async (name) => {
        if (name === "crm_deal_search") {
          const deals = [
            { id: "deal-primary-existing", name: "Primary Deal" },
            { id: "deal-linked-existing", name: "Linked Deal" },
            { id: "deal-auto-referenced", name: "Auto Referenced Deal" },
          ];
          return {
            content: [{ type: "text", text: JSON.stringify({ deals }) }],
            structuredContent: { deals },
          };
        }
        return { content: [{ type: "text", text: "{}" }] };
      },
    });
    const registry = new WorkspaceConnectionRegistry({ store });
    const emitted: ThreadEvent[] = [];
    const gateway = new SemanticMcpGateway({
      registry,
      store,
      hooks: {
        onThreadEvent: (e) => emitted.push(e),
      },
    });

    try {
      await gateway.start();
      const { conn, threadId, turnId } = await setupThreadFixture(
        store,
        registry,
        upstream.baseUrl,
        { threadId: "th-gw-m3a", turnId: "turn-gw-m3a" },
      );

      // Seed existing primary and linked records before auto-extraction
      await store.upsertThreadRecord({
        threadId,
        workspaceId: conn.installationId!,
        module: "crm",
        entity: "deal",
        recordId: "deal-primary-existing",
        label: "Primary Deal",
        linkRole: "primary",
      });
      await store.upsertThreadRecord({
        threadId,
        workspaceId: conn.installationId!,
        module: "crm",
        entity: "deal",
        recordId: "deal-linked-existing",
        label: "Linked Deal",
        linkRole: "linked",
      });

      let activeGrants = [fs.realpathSync(refRepoDir)];
      const refRoots = [
        {
          repositoryId: "repo-ref-1",
          shortTag: "ref-repo",
          name: "ref-repo",
          rootPath: fs.realpathSync(refRepoDir),
        },
      ];

      const session = gateway.issueSession({
        threadId,
        turnId,
        workspaceConnectionId: conn.id,
        memberId: conn.memberId,
        generation: conn.generation,
        executionPolicy: {
          workspaceAuthority: DEFAULT_WORKSPACE_AUTHORITY,
          capabilityProfile: "folder-read",
        },
        principalKind: "human",
        triggerKind: "user_message",
        referenceRoots: refRoots,
        getGrantedFolders: () => activeGrants,
      });

      // 1. tools/list appends oe_ref_* alongside upstream tools
      const listRes = await fetch(session.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${session.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "list-1",
          method: "tools/list",
        }),
      });
      assert.equal(listRes.status, 200);
      const listJson = (await listRes.json()) as {
        result: { tools: Array<{ name: string }> };
      };
      const listedNames = listJson.result.tools.map((t) => t.name);
      assert.ok(listedNames.includes("oe_ref_list_files"));
      assert.ok(listedNames.includes("oe_ref_read_file"));
      assert.ok(listedNames.includes("oe_ref_search"));
      assert.ok(listedNames.includes("crm_deal_search"));

      // 2. tools/call on oe_ref_* intercepts before upstream, emits tool_call (read), and writes zero tool_executions
      const upstreamBeforeRef = upstream.upstreamToolCalls.length;
      const readRes = await fetch(session.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${session.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "ref-read-1",
          method: "tools/call",
          params: {
            name: "oe_ref_read_file",
            arguments: { repoTagOrId: "repo-ref-1", relativePath: "src/auth.ts" },
          },
        }),
      });
      assert.equal(readRes.status, 200);
      const readJson = (await readRes.json()) as {
        result: {
          isError?: boolean;
          content: Array<{ text: string }>;
          structuredContent: { content: string };
        };
      };
      assert.notEqual(readJson.result.isError, true);
      assert.match(readJson.result.structuredContent.content, /verifyToken/);
      assert.equal(upstream.upstreamToolCalls.length, upstreamBeforeRef);

      const searchRes = await fetch(session.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${session.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "ref-search-1",
          method: "tools/call",
          params: {
            name: "oe_ref_search",
            arguments: { query: "verifyToken" },
          },
        }),
      });
      assert.equal(searchRes.status, 200);
      const searchJson = (await searchRes.json()) as {
        result: { structuredContent: { hits: Array<{ path: string }> } };
      };
      assert.equal(searchJson.result.structuredContent.hits[0]?.path, "src/auth.ts");
      assert.ok(
        emitted.some(
          (e) =>
            e.kind === "tool_call" &&
            e.payload.toolName === "oe_ref_read_file" &&
            e.payload.riskTier === "read",
        ),
      );

      const snapBeforeUpstream = await store.getThreadSnapshot(threadId);
      assert.equal(
        snapBeforeUpstream.toolExecutions.filter(
          (te) =>
            te.canonicalAction.startsWith("oe_ref_") ||
            te.viaTool.startsWith("oe_ref_"),
        ).length,
        0,
      );

      // 3. Revoking folder grant immediately blocks subsequent oe_ref_* calls
      activeGrants = [];
      const revokedGrantRes = await fetch(session.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${session.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "ref-read-revoked",
          method: "tools/call",
          params: {
            name: "oe_ref_read_file",
            arguments: { repoTagOrId: "repo-ref-1", relativePath: "src/auth.ts" },
          },
        }),
      });
      assert.equal(revokedGrantRes.status, 200);
      const revokedGrantJson = (await revokedGrantRes.json()) as {
        result: { isError: boolean; content: Array<{ text: string }> };
      };
      assert.equal(revokedGrantJson.result.isError, true);
      assert.match(revokedGrantJson.result.content[0]!.text, /NO_GRANTED_FOLDERS|FOLDER_NOT_GRANTED/);
      activeGrants = [fs.realpathSync(refRepoDir)];

      // 4. Upstream record auto-extraction writes linkRole='referenced' without downgrading primary/linked
      const dealCallRes = await fetch(session.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${session.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "deal-search-1",
          method: "tools/call",
          params: {
            name: "crm_deal_search",
            arguments: { query: "Deal" },
          },
        }),
      });
      assert.equal(dealCallRes.status, 200);
      const dealJson = (await dealCallRes.json()) as {
        result: { isError?: boolean; content?: Array<{ text: string }> };
      };
      assert.notEqual(
        dealJson.result.isError,
        true,
        `Unexpected crm_deal_search error: ${dealJson.result.content?.[0]?.text}`,
      );
      const snapAfterDeal = await store.getThreadSnapshot(threadId);
      const byId = new Map(
        snapAfterDeal.records.map((r) => [r.recordId, r.linkRole]),
      );
      assert.equal(byId.get("deal-primary-existing"), "primary");
      assert.equal(byId.get("deal-linked-existing"), "linked");
      assert.equal(byId.get("deal-auto-referenced"), "referenced");

      // 5. Offline WorkspaceConnection gracefully serves oe_ref_* tools when referenceRoots.length > 0
      await upstream.close();
      await registry.markOffline(conn.id);
      assert.equal(registry.getConnection(conn.id)?.status, "offline");

      const offlineSession = gateway.issueSession({
        threadId,
        turnId,
        workspaceConnectionId: conn.id,
        memberId: conn.memberId,
        generation: conn.generation,
        executionPolicy: {
          workspaceAuthority: DEFAULT_WORKSPACE_AUTHORITY,
          capabilityProfile: "folder-read",
        },
        principalKind: "human",
        triggerKind: "user_message",
        referenceRoots: refRoots,
        getGrantedFolders: () => activeGrants,
      });

      const offlineListRes = await fetch(offlineSession.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${offlineSession.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "offline-list",
          method: "tools/list",
        }),
      });
      assert.equal(offlineListRes.status, 200);
      const offlineListJson = (await offlineListRes.json()) as {
        result: { tools: Array<{ name: string }> };
      };
      assert.deepEqual(
        offlineListJson.result.tools.map((t) => t.name),
        ["oe_ref_list_files", "oe_ref_read_file", "oe_ref_search"],
      );

      const offlineCallRes = await fetch(offlineSession.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${offlineSession.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "offline-read",
          method: "tools/call",
          params: {
            name: "oe_ref_list_files",
            arguments: { repoTagOrId: "repo-ref-1" },
          },
        }),
      });
      assert.equal(offlineCallRes.status, 200);
      const offlineCallJson = (await offlineCallRes.json()) as {
        result: { structuredContent: { entries: Array<{ path: string }> } };
      };
      assert.ok(
        offlineCallJson.result.structuredContent.entries.some(
          (e) => e.path === "src/auth.ts",
        ),
      );

      // 6. Fencing turn or revoking connection rejects subsequent oe_ref_* calls with 401
      gateway.fenceTurn(offlineSession.sessionId, turnId);
      const fencedRes = await fetch(offlineSession.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${offlineSession.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "offline-fenced",
          method: "tools/call",
          params: { name: "oe_ref_list_files", arguments: {} },
        }),
      });
      assert.equal(fencedRes.status, 401);

      await registry.unpairWorkspace(conn.id);
      assert.throws(
        () =>
          gateway.issueSession({
            threadId,
            turnId,
            workspaceConnectionId: conn.id,
            memberId: conn.memberId,
            generation: conn.generation,
            executionPolicy: {
              workspaceAuthority: DEFAULT_WORKSPACE_AUTHORITY,
              capabilityProfile: "folder-read",
            },
            principalKind: "human",
            triggerKind: "user_message",
            referenceRoots: refRoots,
          }),
        /not active|not connected|revoked/i,
      );
    } finally {
      await gateway.close();
      await upstream.close();
      await store.close();
    }
  });

  it("Astra #4 & #10: rejects oe_ref_* when workspaceAuthority.read is 'confirm' and aborts mid-call if session/turn is invalidated", async () => {
    const appDataDir = makeTempDir("oe-gw-ref-policy-");
    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
    });
    const upstream = await startMockWorkspaceServer();
    const registry = new WorkspaceConnectionRegistry({ store });
    const gateway = new SemanticMcpGateway({ registry, store });
    const grantedDir = makeTempDir("oe-gw-ref-grant-");
    const refDir = path.join(grantedDir, "ref-repo");
    fs.mkdirSync(refDir, { recursive: true });
    fs.writeFileSync(path.join(refDir, "note.md"), "secret note\n");

    try {
      await gateway.start();
      const { conn, threadId, turnId } = await setupThreadFixture(
        store,
        registry,
        upstream.baseUrl,
      );

      // 1. workspaceAuthority.read = "confirm" omits oe_ref_* from tools/list and denies tools/call
      const confirmSession = gateway.issueSession({
        threadId,
        turnId,
        workspaceConnectionId: conn.id,
        memberId: conn.memberId,
        generation: conn.generation,
        executionPolicy: {
          workspaceAuthority: {
            ...DEFAULT_WORKSPACE_AUTHORITY,
            read: "confirm",
          },
          capabilityProfile: "folder-read",
        },
        principalKind: "human",
        triggerKind: "user_message",
        referenceRoots: [
          {
            repositoryId: "wrep_ref_confirm",
            shortTag: "rc",
            name: "Ref Confirm",
            rootPath: refDir,
          },
        ],
        getGrantedFolders: () => [grantedDir],
      });

      const listRes = await fetch(confirmSession.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${confirmSession.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: "list-confirm", method: "tools/list" }),
      });
      assert.equal(listRes.status, 200);
      const listJson = (await listRes.json()) as {
        result: { tools: Array<{ name: string }> };
      };
      assert.equal(
        listJson.result.tools.some((t) => t.name.startsWith("oe_ref_")),
        false,
      );

      const callConfirmRes = await fetch(confirmSession.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${confirmSession.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "call-confirm",
          method: "tools/call",
          params: { name: "oe_ref_list_files", arguments: {} },
        }),
      });
      const callConfirmJson = (await callConfirmRes.json()) as {
        result: { isError?: boolean; content: Array<{ text: string }> };
      };
      assert.equal(callConfirmJson.result.isError, true);
      assert.match(callConfirmJson.result.content[0]!.text, /requires read='allow'/i);

      // 2. Grant revoked mid-call (before returning local data) rejects with 403 / error
      let grantActive = true;
      const allowSession = gateway.issueSession({
        threadId,
        turnId,
        workspaceConnectionId: conn.id,
        memberId: conn.memberId,
        generation: conn.generation,
        executionPolicy: {
          workspaceAuthority: DEFAULT_WORKSPACE_AUTHORITY,
          capabilityProfile: "folder-read",
        },
        principalKind: "human",
        triggerKind: "user_message",
        referenceRoots: [
          {
            repositoryId: "wrep_ref_allow",
            shortTag: "ra",
            name: "Ref Allow",
            rootPath: refDir,
          },
        ],
        getGrantedFolders: () => {
          if (!grantActive) return [];
          // First read sees [grantedDir]; fence the turn during read so post-I/O revalidation catches it
          grantActive = false;
          return [grantedDir];
        },
      });
      const midRevokeRes = await fetch(allowSession.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${allowSession.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "mid-revoke",
          method: "tools/call",
          params: { name: "oe_ref_read_file", arguments: { repoTagOrId: "ra", relativePath: "note.md" } },
        }),
      });
      const midRevokeJson = (await midRevokeRes.json()) as {
        result?: { isError?: boolean; content?: Array<{ text: string }> };
        error?: { code: number; message: string };
      };
      assert.ok(midRevokeJson.result?.isError === true || midRevokeJson.error !== undefined);
    } finally {
      await gateway.close();
      await upstream.close();
      await store.close();
    }
  });

  it("referenceOnly: true exposes ONLY oe_ref_* tools, rejects upstream tools with DENIED, and never touches registryClient", async () => {
    const appDataDir = makeTempDir("oe-gw-ref-only-");
    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
    });
    const upstream = await startMockWorkspaceServer();
    const registry = new WorkspaceConnectionRegistry({ store });
    const gateway = new SemanticMcpGateway({ registry, store });
    const grantedDir = makeTempDir("oe-gw-ref-only-grant-");
    const refDir = path.join(grantedDir, "ref-repo");
    fs.mkdirSync(refDir, { recursive: true });
    fs.writeFileSync(path.join(refDir, "README.md"), "reference only readme\n");

    try {
      await gateway.start();
      const { conn, threadId, turnId } = await setupThreadFixture(
        store,
        registry,
        upstream.baseUrl,
        { threadId: "th-gw-ref-only", turnId: "turn-gw-ref-only" },
      );

      // Spy on registry.getClient to ensure referenceOnly sessions NEVER fall back to oe_user_
      let getClientCalls = 0;
      const origGetClient = registry.getClient.bind(registry);
      registry.getClient = (...args) => {
        getClientCalls += 1;
        return origGetClient(...args);
      };

      const refOnlySession = gateway.issueSession({
        threadId,
        turnId,
        workspaceConnectionId: conn.id,
        memberId: conn.memberId,
        generation: conn.generation,
        executionPolicy: {
          workspaceAuthority: DEFAULT_WORKSPACE_AUTHORITY,
          capabilityProfile: "folder-read",
        },
        principalKind: "automation",
        triggerKind: "scheduled",
        referenceOnly: true,
        referenceRoots: [
          {
            repositoryId: "repo-ref-only",
            shortTag: "ro",
            name: "Ref Only Repo",
            rootPath: refDir,
          },
        ],
        getGrantedFolders: () => [grantedDir],
      });

      const upstreamCallsBefore = upstream.upstreamToolCalls.length;

      // 1. tools/list exposes ONLY oe_ref_* tools
      const listRes = await fetch(refOnlySession.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${refOnlySession.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: "ro-list", method: "tools/list" }),
      });
      assert.equal(listRes.status, 200);
      const listJson = (await listRes.json()) as {
        result: { tools: Array<{ name: string }> };
      };
      assert.deepEqual(
        listJson.result.tools.map((t) => t.name),
        ["oe_ref_list_files", "oe_ref_read_file", "oe_ref_search"],
      );

      // 2. oe_ref_* tool call succeeds locally
      const readRes = await fetch(refOnlySession.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${refOnlySession.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "ro-read",
          method: "tools/call",
          params: {
            name: "oe_ref_read_file",
            arguments: { repoTagOrId: "ro", relativePath: "README.md" },
          },
        }),
      });
      const readJson = (await readRes.json()) as {
        result: { isError?: boolean; structuredContent: { content: string } };
      };
      assert.notEqual(readJson.result.isError, true);
      assert.match(readJson.result.structuredContent.content, /reference only readme/);

      // 3. Upstream workspace & meta tools are all DENIED before touching registryClient or upstream
      for (const blockedTool of [
        { name: "actions_search", arguments: {} },
        { name: "actions_read", arguments: { action: "crm.deal.search", input: {} } },
        { name: "actions_run", arguments: { action: "crm.deal.update", retryKey: "rk-1", input: {} } },
        { name: "crm_deal_search", arguments: {} },
        { name: "ext_slack_post_message", arguments: {} },
      ]) {
        const callRes = await fetch(refOnlySession.url, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${refOnlySession.token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: `ro-deny-${blockedTool.name}`,
            method: "tools/call",
            params: blockedTool,
          }),
        });
        assert.equal(callRes.status, 200);
        const callJson = (await callRes.json()) as {
          result: { isError?: boolean; content: Array<{ text: string }> };
        };
        assert.equal(callJson.result.isError, true);
        assert.match(callJson.result.content[0]!.text, /DENIED/);
      }

      assert.equal(getClientCalls, 0);
      assert.equal(upstream.upstreamToolCalls.length, upstreamCallsBefore);

      // 4. referenceOnly with no referenceRoots or read !== "allow" returns empty tool list
      const emptyRootsSession = gateway.issueSession({
        threadId,
        turnId,
        workspaceConnectionId: conn.id,
        memberId: conn.memberId,
        generation: conn.generation,
        executionPolicy: {
          workspaceAuthority: DEFAULT_WORKSPACE_AUTHORITY,
          capabilityProfile: "business",
        },
        principalKind: "automation",
        triggerKind: "scheduled",
        referenceOnly: true,
        referenceRoots: [],
      });
      const emptyListRes = await fetch(emptyRootsSession.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${emptyRootsSession.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: "ro-empty", method: "tools/list" }),
      });
      const emptyListJson = (await emptyListRes.json()) as {
        result: { tools: Array<{ name: string }> };
      };
      assert.deepEqual(emptyListJson.result.tools, []);

      // 5. Works even when WorkspaceConnection is offline
      await registry.markOffline(conn.id);
      const offlineCallRes = await fetch(refOnlySession.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${refOnlySession.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "ro-offline",
          method: "tools/call",
          params: { name: "oe_ref_list_files", arguments: { repoTagOrId: "ro" } },
        }),
      });
      const offlineCallJson = (await offlineCallRes.json()) as {
        result: { isError?: boolean; structuredContent: { entries: Array<{ path: string }> } };
      };
      assert.notEqual(offlineCallJson.result.isError, true);
      assert.ok(
        offlineCallJson.result.structuredContent.entries.some(
          (e) => e.path === "README.md",
        ),
      );
      assert.equal(getClientCalls, 0);
    } finally {
      await gateway.close();
      await upstream.close();
      await store.close();
    }
  });

  it("prewarmCatalog warms full catalog and hybrid tools in parallel, serves cached tools/list with per-session filtering, isolates upstreamClient, and invalidates cleanly", async () => {
    const appDataDir = makeTempDir("oe-gw-prewarm-");
    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
    });

    let allFetchCount = 0;
    let hybridFetchCount = 0;
    let inFlightCount = 0;
    let maxConcurrent = 0;
    let currentVersion = "v1";
    let includeExtraTool = false;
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
          res.end(JSON.stringify({ result: { memberId: "member-alice", role: "owner" } }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ result: [{ id: "member-alice", role: "owner" }] }));
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/mcp") {
        const rpc = JSON.parse(bodyText) as { id: unknown; method: string };
        const toolsMode = url.searchParams.get("tools") ?? "hybrid";
        if (rpc.method === "tools/list") {
          inFlightCount += 1;
          maxConcurrent = Math.max(maxConcurrent, inFlightCount);
          await new Promise((r) => setTimeout(r, 40));
          inFlightCount -= 1;

          const baseTools = [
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
            ...(includeExtraTool
              ? [
                  {
                    name: "projects_task_search",
                    description: "Search tasks",
                    inputSchema: { type: "object", properties: {} },
                    _meta: {
                      "owneverything/action": {
                        canonicalName: "projects.task.search",
                        riskTier: "read",
                        mutation: false,
                        destructive: false,
                        external: false,
                      },
                    },
                  },
                ]
              : []),
          ];

          if (toolsMode === "all") {
            allFetchCount += 1;
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: rpc.id,
                result: {
                  tools: baseTools,
                  _meta: { "owneverything/catalogVersion": currentVersion },
                },
              }),
            );
            return;
          }

          hybridFetchCount += 1;
          const authHeader = String(req.headers.authorization ?? "");
          const hybridList = authHeader.includes("oe_run_scoped")
            ? [baseTools[0]!]
            : [
                {
                  name: "actions_search",
                  description: "Search actions",
                  inputSchema: { type: "object", properties: {} },
                },
                ...baseTools,
              ];
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                tools: hybridList,
                _meta: { "owneverything/catalogVersion": currentVersion },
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
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    const registry = new WorkspaceConnectionRegistry({ store });
    const gateway = new SemanticMcpGateway({ registry, store });

    try {
      await gateway.start();
      const { conn, threadId, turnId } = await setupThreadFixture(
        store,
        registry,
        baseUrl,
      );

      // 1. prewarmCatalog fetches full catalog and hybrid list in parallel
      await gateway.prewarmCatalog(conn.id);
      assert.equal(allFetchCount, 1);
      assert.equal(hybridFetchCount, 1);
      assert.equal(maxConcurrent, 2);

      const humanSession = gateway.issueSession({
        threadId,
        turnId,
        workspaceConnectionId: conn.id,
        memberId: conn.memberId,
        generation: conn.generation,
        executionPolicy: {
          workspaceAuthority: DEFAULT_WORKSPACE_AUTHORITY,
          capabilityProfile: "code-execution",
        },
        principalKind: "human",
        triggerKind: "user_message",
        subthreadToolExecutor: async () => ({
          content: [{ type: "text", text: "{}" }],
        }),
      });

      const unattendedSession = gateway.issueSession({
        threadId,
        turnId,
        workspaceConnectionId: conn.id,
        memberId: conn.memberId,
        generation: conn.generation,
        executionPolicy: {
          workspaceAuthority: DEFAULT_WORKSPACE_AUTHORITY,
          capabilityProfile: "business",
        },
        principalKind: "automation",
        triggerKind: "scheduled",
      });

      // 2. Both sessions hit cache (zero additional upstream fetches) yet enforce per-session hard-blocks
      const humanListRes = await fetch(humanSession.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${humanSession.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: "h-1", method: "tools/list", params: {} }),
      });
      const humanTools = (
        (await humanListRes.json()) as { result: { tools: Array<{ name: string }> } }
      ).result.tools.map((t) => t.name);
      assert.ok(humanTools.includes("actions_search"));
      assert.ok(humanTools.includes("crm_deal_search"));
      assert.ok(humanTools.includes("automations_schedule_create"));
      assert.ok(humanTools.includes("oe_subthread_list"));

      const unattendedListRes = await fetch(unattendedSession.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${unattendedSession.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: "u-1", method: "tools/list", params: {} }),
      });
      const unattendedTools = (
        (await unattendedListRes.json()) as { result: { tools: Array<{ name: string }> } }
      ).result.tools.map((t) => t.name);
      assert.ok(unattendedTools.includes("crm_deal_search"));
      assert.equal(unattendedTools.includes("automations_schedule_create"), false);
      assert.equal(unattendedTools.includes("oe_subthread_list"), false);
      assert.equal(allFetchCount, 1);
      assert.equal(hybridFetchCount, 1);

      // 3. Session with custom upstreamClient (oe_run_) bypasses shared hybrid cache
      const { WorkspaceClient } = await import("../workspace-client.ts");
      const scopedClient = new WorkspaceClient({
        workspaceId: conn.id,
        baseUrl,
        token: "oe_run_scoped_token",
      });
      const scopedSession = gateway.issueSession({
        threadId,
        turnId,
        workspaceConnectionId: conn.id,
        memberId: conn.memberId,
        generation: conn.generation,
        executionPolicy: {
          workspaceAuthority: DEFAULT_WORKSPACE_AUTHORITY,
          capabilityProfile: "business",
        },
        principalKind: "automation",
        triggerKind: "agent_run",
        upstreamClient: scopedClient,
      });
      const scopedListRes = await fetch(scopedSession.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${scopedSession.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: "s-1", method: "tools/list", params: {} }),
      });
      const scopedTools = (
        (await scopedListRes.json()) as { result: { tools: Array<{ name: string }> } }
      ).result.tools.map((t) => t.name);
      assert.deepEqual(scopedTools, ["crm_deal_search"]);
      assert.equal(hybridFetchCount, 2);

      // 4. notifications/tools/list_changed invalidates both catalog and hybrid caches
      includeExtraTool = true;
      currentVersion = "v2";
      const notifRes = await fetch(humanSession.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${humanSession.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/tools/list_changed",
          params: {},
        }),
      });
      assert.equal(notifRes.status, 202);

      const refreshedListRes = await fetch(humanSession.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${humanSession.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: "h-2", method: "tools/list", params: {} }),
      });
      const refreshedTools = (
        (await refreshedListRes.json()) as { result: { tools: Array<{ name: string }> } }
      ).result.tools.map((t) => t.name);
      assert.ok(refreshedTools.includes("projects_task_search"));
      assert.equal(allFetchCount, 2);
      assert.equal(hybridFetchCount, 3);
    } finally {
      await gateway.close();
      for (const s of sockets) s.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
      await store.close();
    }
  });

  it("bounds slow tools/list upstream waits with local fallback on cold cache and stale cache fallback on TTL expiry without aborting background refresh", async () => {
    const appDataDir = makeTempDir("oe-gw-timeout-");
    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
    });

    let upstreamDelayMs = 220;
    let currentVersion = "v1";
    let includeUpdatedTool = false;
    const diagnostics: string[] = [];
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
          res.end(JSON.stringify({ result: { memberId: "member-alice", role: "owner" } }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ result: [{ id: "member-alice", role: "owner" }] }));
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/mcp") {
        const rpc = JSON.parse(bodyText) as { id: unknown; method: string };
        const toolsMode = url.searchParams.get("tools") ?? "hybrid";
        if (rpc.method === "tools/list") {
          if (upstreamDelayMs > 0) {
            await new Promise((r) => setTimeout(r, upstreamDelayMs));
          }
          const tools = [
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
            ...(includeUpdatedTool
              ? [
                  {
                    name: "memory_entry_search",
                    description: "Search memory",
                    inputSchema: { type: "object", properties: {} },
                    _meta: {
                      "owneverything/action": {
                        canonicalName: "memory.entry.search",
                        riskTier: "read",
                        mutation: false,
                        destructive: false,
                        external: false,
                      },
                    },
                  },
                ]
              : []),
          ];
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                tools:
                  toolsMode === "all"
                    ? tools
                    : [
                        {
                          name: "actions_search",
                          description: "Search actions",
                          inputSchema: { type: "object", properties: {} },
                        },
                        ...tools,
                      ],
                _meta: { "owneverything/catalogVersion": currentVersion },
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
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    const registry = new WorkspaceConnectionRegistry({ store });
    const gateway = new SemanticMcpGateway({
      registry,
      store,
      hybridToolsCacheTtlMs: 30,
      toolsListUpstreamTimeoutMs: 60,
      hooks: {
        onDiagnostic: (msg) => diagnostics.push(msg),
      },
    });

    try {
      await gateway.start();
      const { conn, threadId, turnId } = await setupThreadFixture(
        store,
        registry,
        baseUrl,
      );

      const session = gateway.issueSession({
        threadId,
        turnId,
        workspaceConnectionId: conn.id,
        memberId: conn.memberId,
        generation: conn.generation,
        executionPolicy: {
          workspaceAuthority: DEFAULT_WORKSPACE_AUTHORITY,
          capabilityProfile: "code-execution",
        },
        principalKind: "human",
        triggerKind: "user_message",
        subthreadToolExecutor: async () => ({
          content: [{ type: "text", text: "{}" }],
        }),
      });

      // 1. Cold cache + slow upstream (220ms) exceeds 60ms deadline -> returns local subthread tools quickly
      const t0 = Date.now();
      const coldRes = await fetch(session.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${session.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: "cold-1", method: "tools/list", params: {} }),
      });
      const coldElapsedMs = Date.now() - t0;
      const coldTools = (
        (await coldRes.json()) as { result: { tools: Array<{ name: string }> } }
      ).result.tools.map((t) => t.name);
      assert.ok(coldElapsedMs < 180, `expected bounded cold fallback, got ${coldElapsedMs}ms`);
      assert.ok(coldTools.includes("oe_subthread_list"));
      assert.equal(coldTools.includes("crm_deal_search"), false);
      assert.ok(diagnostics.some((d) => d.includes("local fallback")));

      // 2. Background fetch finishes and warms cache -> subsequent tools/list returns immediately with full tools
      await new Promise((r) => setTimeout(r, 240));
      // Wait slightly past 30ms TTL so we also test stale-while-revalidate when upstream is slow again
      const warmRes = await fetch(session.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${session.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: "warm-1", method: "tools/list", params: {} }),
      });
      const warmTools = (
        (await warmRes.json()) as { result: { tools: Array<{ name: string }> } }
      ).result.tools.map((t) => t.name);
      assert.ok(warmTools.includes("crm_deal_search"));
      assert.ok(warmTools.includes("actions_search"));
      assert.ok(warmTools.includes("oe_subthread_list"));

      // 3. Stale TTL + slow upstream refresh serves stale cached tools within deadline, then background refresh updates cache
      includeUpdatedTool = true;
      currentVersion = "v2";
      await new Promise((r) => setTimeout(r, 50));
      const t1 = Date.now();
      const staleRes = await fetch(session.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${session.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: "stale-1", method: "tools/list", params: {} }),
      });
      const staleElapsedMs = Date.now() - t1;
      const staleTools = (
        (await staleRes.json()) as { result: { tools: Array<{ name: string }> } }
      ).result.tools.map((t) => t.name);
      assert.ok(staleElapsedMs < 180, `expected bounded stale fallback, got ${staleElapsedMs}ms`);
      assert.ok(staleTools.includes("crm_deal_search"));
      assert.ok(staleTools.includes("oe_subthread_list"));
      assert.ok(diagnostics.some((d) => d.includes("returning cached tools")));

      // After background refresh finishes (hybrid + catalog reconciliation), updated tool is available from cache
      upstreamDelayMs = 0;
      await new Promise((r) => setTimeout(r, 320));
      const updatedRes = await fetch(session.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${session.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: "updated-1", method: "tools/list", params: {} }),
      });
      const updatedTools = (
        (await updatedRes.json()) as { result: { tools: Array<{ name: string }> } }
      ).result.tools.map((t) => t.name);
      assert.ok(updatedTools.includes("memory_entry_search"));
    } finally {
      await gateway.close();
      for (const s of sockets) s.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
      await store.close();
    }
  });

  it("scopes tools/list deadline per session, isolates oe_run_ catalogVersion, coalesces stale refreshes, ignores _meta, aborts hung fetches on disconnect, and fails closed on role/auth/offline/invalidation/age changes", async () => {
    const appDataDir = makeTempDir("oe-gw-review-fixes-");
    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
    });

    let currentRole: "owner" | "viewer" = "owner";
    let upstreamMode: "ok" | "slow" | "hang" | "unauth" = "ok";
    let slowDelayMs = 140;
    let allFetchCount = 0;
    let hybridFetchCount = 0;
    let onToolsListHit: (() => void) | null = null;
    const sockets = new Set<Socket>();

    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
      }
      const bodyText = Buffer.concat(chunks).toString("utf8");
      const url = new URL(req.url ?? "/", "http://127.0.0.1");

      if (req.method === "POST" && url.pathname === "/api/actions") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            result: { memberId: "member-alice", role: currentRole },
          }),
        );
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/mcp") {
        const rpc = JSON.parse(bodyText) as { id: unknown; method: string };
        const toolsMode = url.searchParams.get("tools") ?? "hybrid";
        const auth = String(req.headers.authorization ?? "");
        const isRunToken = auth.includes("oe_run_diff_ver");

        if (rpc.method === "tools/call") {
          res.writeHead(200, {
            "Content-Type": "application/json",
            "X-OwnEverything-Catalog-Version": isRunToken
              ? "agent-run-v99"
              : `member-${currentRole}-v1`,
          });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                content: [{ type: "text", text: JSON.stringify({ ok: true }) }],
                structuredContent: { ok: true },
              },
            }),
          );
          return;
        }

        if (rpc.method === "tools/list") {
          onToolsListHit?.();
          if (!isRunToken) {
            if (toolsMode === "all") allFetchCount += 1;
            else hybridFetchCount += 1;
          }
          if (upstreamMode === "unauth") {
            res.writeHead(401, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Token revoked upstream" }));
            return;
          }
          if (upstreamMode === "hang") {
            // Leave open until aborted by gateway disconnect/timeout
            return;
          }
          if (upstreamMode === "slow") {
            await new Promise((r) => setTimeout(r, slowDelayMs));
          }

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
            ...(currentRole === "owner" && !isRunToken
              ? [
                  {
                    name: "crm_deal_update",
                    description: "Update deal",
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
                ]
              : []),
          ];

          const version = isRunToken
            ? "agent-run-v99"
            : `member-${currentRole}-v1`;
          res.writeHead(200, {
            "Content-Type": "application/json",
            "X-OwnEverything-Catalog-Version": version,
          });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                tools:
                  toolsMode === "all"
                    ? tools
                    : [
                        ...(currentRole === "owner" && !isRunToken
                          ? [
                              {
                                name: "actions_run",
                                description: "Run action",
                                inputSchema: { type: "object", properties: {} },
                              },
                            ]
                          : []),
                        ...tools,
                      ],
                _meta: { "owneverything/catalogVersion": version },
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
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    const registry = new WorkspaceConnectionRegistry({ store });
    const gateway = new SemanticMcpGateway({
      registry,
      store,
      hybridToolsCacheTtlMs: 30,
      hybridToolsMaxStaleAgeMs: 120,
      upstreamCatalogFetchTimeoutMs: 500,
    });

    const refDir = makeTempDir("oe-gw-ref-offline-");
    fs.writeFileSync(path.join(refDir, "README.md"), "# ref\n");

    try {
      await gateway.start();
      const { conn, threadId, turnId } = await setupThreadFixture(
        store,
        registry,
        baseUrl,
      );

      // 1. Per-session deadline: non-agy waits past 50ms and gets full tools; agy without fallback fails fast before 50ms
      upstreamMode = "slow";
      slowDelayMs = 130;
      const agyNoFallback = gateway.issueSession({
        threadId,
        turnId,
        workspaceConnectionId: conn.id,
        memberId: conn.memberId,
        generation: conn.generation,
        executionPolicy: {
          workspaceAuthority: DEFAULT_WORKSPACE_AUTHORITY,
          capabilityProfile: "business",
        },
        principalKind: "human",
        triggerKind: "user_message",
        toolsListUpstreamTimeoutMs: 45,
      });
      const claudeSession = gateway.issueSession({
        threadId,
        turnId,
        workspaceConnectionId: conn.id,
        memberId: conn.memberId,
        generation: conn.generation,
        executionPolicy: {
          workspaceAuthority: DEFAULT_WORKSPACE_AUTHORITY,
          capabilityProfile: "code-execution",
        },
        principalKind: "human",
        triggerKind: "user_message",
        subthreadToolExecutor: async () => ({
          content: [{ type: "text", text: "{}" }],
        }),
      });

      const tAgy0 = Date.now();
      const agyColdFailRes = await fetch(agyNoFallback.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${agyNoFallback.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: "agy-nf", method: "tools/list", params: {} }),
      });
      const agyColdElapsed = Date.now() - tAgy0;
      const agyColdJson = (await agyColdFailRes.json()) as {
        error?: { code: number; message: string };
      };
      assert.ok(agyColdElapsed < 110, `expected agy fail-fast, got ${agyColdElapsed}ms`);
      assert.match(agyColdJson.error?.message ?? "", /timed out/i);

      // Wait for background fetch to settle, invalidate, then verify non-agy waits 130ms and gets full tools
      await new Promise((r) => setTimeout(r, 150));
      gateway.invalidateCatalog(conn.id);
      const claudeRes = await fetch(claudeSession.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${claudeSession.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: "claude-1", method: "tools/list", params: {} }),
      });
      const claudeTools = (
        (await claudeRes.json()) as { result: { tools: Array<{ name: string }> } }
      ).result.tools.map((t) => t.name);
      assert.ok(claudeTools.includes("crm_deal_search"));
      assert.ok(claudeTools.includes("oe_subthread_list"));

      // 2. `_meta: { progressToken }` still hits the shared cache (0 extra upstream fetches)
      upstreamMode = "ok";
      const allBeforeMeta = allFetchCount;
      const hybridBeforeMeta = hybridFetchCount;
      const metaListRes = await fetch(claudeSession.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${claudeSession.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "meta-1",
          method: "tools/list",
          params: { _meta: { progressToken: "tok-1" } },
        }),
      });
      const metaTools = (
        (await metaListRes.json()) as { result: { tools: Array<{ name: string }> } }
      ).result.tools.map((t) => t.name);
      assert.ok(metaTools.includes("crm_deal_search"));
      assert.equal(allFetchCount, allBeforeMeta);
      assert.equal(hybridFetchCount, hybridBeforeMeta);

      // 3. `oe_run_` (upstreamClient) with a different catalogVersion must NOT wipe the shared cache
      const { WorkspaceClient } = await import("../workspace-client.ts");
      const runClient = new WorkspaceClient({
        workspaceId: conn.id,
        baseUrl,
        token: "oe_run_diff_ver_tok",
      });
      const runSession = gateway.issueSession({
        threadId,
        turnId,
        workspaceConnectionId: conn.id,
        memberId: conn.memberId,
        generation: conn.generation,
        executionPolicy: {
          workspaceAuthority: DEFAULT_WORKSPACE_AUTHORITY,
          capabilityProfile: "business",
        },
        principalKind: "automation",
        triggerKind: "agent_run",
        upstreamClient: runClient,
      });
      await fetch(runSession.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${runSession.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: "run-list", method: "tools/list", params: {} }),
      });
      await fetch(runSession.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${runSession.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "run-call",
          method: "tools/call",
          params: { name: "crm_deal_search", arguments: {} },
        }),
      });
      assert.equal(allFetchCount, allBeforeMeta);
      assert.equal(hybridFetchCount, hybridBeforeMeta);

      // 4. Concurrent stale refreshes coalesce into ONE upstream hybrid fetch
      await new Promise((r) => setTimeout(r, 45));
      upstreamMode = "slow";
      slowDelayMs = 60;
      const hybridBeforeBurst = hybridFetchCount;
      await Promise.all(
        Array.from({ length: 6 }, (_, i) =>
          fetch(claudeSession.url, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${claudeSession.token}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: `burst-${i}`,
              method: "tools/list",
              params: {},
            }),
          }),
        ),
      );
      assert.equal(hybridFetchCount - hybridBeforeBurst, 1);

      // 5. Upstream 401/403 must NOT serve stale cached tools
      await new Promise((r) => setTimeout(r, 45));
      upstreamMode = "unauth";
      const unauthRes = await fetch(agyNoFallback.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${agyNoFallback.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: "unauth-1", method: "tools/list", params: {} }),
      });
      const unauthJson = (await unauthRes.json()) as { error?: { message: string } };
      assert.ok(unauthJson.error, "Expected 401 upstream failure not to serve stale cache");

      // 6. Mid-request invalidation blocks stale fallback on timeout
      upstreamMode = "ok";
      await gateway.prewarmCatalog(conn.id);
      await new Promise((r) => setTimeout(r, 45));
      upstreamMode = "slow";
      slowDelayMs = 140;
      let invalidatedOnce = false;
      onToolsListHit = () => {
        if (!invalidatedOnce) {
          invalidatedOnce = true;
          gateway.invalidateCatalog(conn.id);
        }
      };
      const invTimeoutRes = await fetch(agyNoFallback.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${agyNoFallback.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: "inv-mid", method: "tools/list", params: {} }),
      });
      onToolsListHit = null;
      const invTimeoutJson = (await invTimeoutRes.json()) as { error?: { message: string } };
      assert.ok(invTimeoutJson.error, "Expected mid-request invalidation to prevent stale fallback");

      // 7. Max stale age prevents serving overly old cached tools
      upstreamMode = "ok";
      await gateway.prewarmCatalog(conn.id);
      await new Promise((r) => setTimeout(r, 145)); // > hybridToolsMaxStaleAgeMs (120ms)
      upstreamMode = "slow";
      slowDelayMs = 140;
      const maxAgeRes = await fetch(agyNoFallback.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${agyNoFallback.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: "max-age", method: "tools/list", params: {} }),
      });
      const maxAgeJson = (await maxAgeRes.json()) as { error?: { message: string } };
      assert.ok(maxAgeJson.error, "Expected stale entry past max age not to be served");
      await new Promise((r) => setTimeout(r, 160));

      // 8. Going offline mid-request with reference roots must NOT serve stale workspace tools
      upstreamMode = "ok";
      await gateway.prewarmCatalog(conn.id);
      const agyRefSession = gateway.issueSession({
        threadId,
        turnId,
        workspaceConnectionId: conn.id,
        memberId: conn.memberId,
        generation: conn.generation,
        executionPolicy: {
          workspaceAuthority: DEFAULT_WORKSPACE_AUTHORITY,
          capabilityProfile: "folder-read",
        },
        principalKind: "human",
        triggerKind: "user_message",
        referenceRoots: [
          { repositoryId: "r1", shortTag: "r1", name: "R1", rootPath: refDir },
        ],
        grantedFolders: [refDir],
        toolsListUpstreamTimeoutMs: 45,
      });
      await new Promise((r) => setTimeout(r, 45));
      upstreamMode = "hang";
      let markedOffline = false;
      onToolsListHit = () => {
        if (!markedOffline) {
          markedOffline = true;
          void registry.markOffline(conn.id);
        }
      };
      const offlineMidRes = await fetch(agyRefSession.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${agyRefSession.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: "off-mid", method: "tools/list", params: {} }),
      });
      onToolsListHit = null;
      const offlineMidTools = (
        (await offlineMidRes.json()) as { result: { tools: Array<{ name: string }> } }
      ).result.tools.map((t) => t.name);
      assert.deepEqual(offlineMidTools, [
        "oe_ref_list_files",
        "oe_ref_read_file",
        "oe_ref_search",
      ]);

      // 9. Reconnect after hung fetch drops the dead promise & role downgrade invalidates owner tools
      currentRole = "viewer";
      upstreamMode = "ok";
      const reconnected = await registry.connectPaired({
        id: conn.id,
        name: conn.name,
        baseUrl,
        token: "oe_user_gateway_token",
      });
      const viewerSession = gateway.issueSession({
        threadId,
        turnId,
        workspaceConnectionId: reconnected.id,
        memberId: reconnected.memberId,
        generation: reconnected.generation,
        executionPolicy: {
          workspaceAuthority: DEFAULT_WORKSPACE_AUTHORITY,
          capabilityProfile: "business",
        },
        principalKind: "human",
        triggerKind: "user_message",
      });
      const viewerRes = await fetch(viewerSession.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${viewerSession.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: "viewer-1", method: "tools/list", params: {} }),
      });
      const viewerTools = (
        (await viewerRes.json()) as { result: { tools: Array<{ name: string }> } }
      ).result.tools.map((t) => t.name);
      assert.ok(viewerTools.includes("crm_deal_search"));
      assert.equal(viewerTools.includes("actions_run"), false);
      assert.equal(viewerTools.includes("crm_deal_update"), false);
    } finally {
      await gateway.close();
      for (const s of sockets) s.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
      await store.close();
    }
  });

  it("soft invalidation preserves concurrent tools/list & tools/call, and run-only sessions refresh on run catalog drift", async () => {
    const appDataDir = makeTempDir("oe-gw-soft-invalidation-");
    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
    });

    let delayMs = 0;
    let memberVersion = "member-v1";
    let runVersion = "run-v1";
    let includeProjectsTool = false;
    let includeIndirectReportAction = false;
    let includeRunOnlyDirectTool = false;
    let allFetchCount = 0;
    let hybridFetchCount = 0;
    const sockets = new Set<import("node:net").Socket>();

    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      let rawBody = "";
      for await (const chunk of req) rawBody += String(chunk);

      if (url.pathname === "/api/actions") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            result: { memberId: "member-soft-1", role: "owner" },
          }),
        );
        return;
      }

      if (url.pathname === "/api/mcp") {
        const rpc = JSON.parse(rawBody || "{}") as {
          id?: unknown;
          method?: string;
        };
        const isRunToken = String(req.headers.authorization ?? "").includes(
          "oe_run_",
        );
        const version = isRunToken ? runVersion : memberVersion;

        if (rpc.method === "tools/call") {
          res.writeHead(200, {
            "Content-Type": "application/json",
            "X-OwnEverything-Catalog-Version": version,
          });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                content: [{ type: "text", text: JSON.stringify({ ok: true }) }],
                structuredContent: { ok: true },
              },
            }),
          );
          return;
        }

        if (rpc.method === "tools/list") {
          const mode = url.searchParams.get("tools");
          if (!isRunToken) {
            if (mode === "all") allFetchCount += 1;
            else hybridFetchCount += 1;
          }
          const snapIncludeProjects = includeProjectsTool;
          const snapIncludeIndirectReport = includeIndirectReportAction;
          const snapIncludeRunOnlyDirect = includeRunOnlyDirectTool;
          const snapVersion = version;
          if (delayMs > 0) {
            await new Promise((r) => setTimeout(r, delayMs));
          }

          const directTools = [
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
            ...(snapIncludeProjects
              ? [
                  {
                    name: "projects_task_search",
                    description: "Search tasks",
                    inputSchema: { type: "object", properties: {} },
                    _meta: {
                      "owneverything/action": {
                        canonicalName: "projects.task.search",
                        riskTier: "read",
                        mutation: false,
                        destructive: false,
                        external: false,
                      },
                    },
                  },
                ]
              : []),
          ];

          const allTools = [
            ...directTools,
            ...(snapIncludeIndirectReport
              ? [
                  {
                    name: "reports_thing_get",
                    description: "Get report thing",
                    inputSchema: { type: "object", properties: {} },
                    _meta: {
                      "owneverything/action": {
                        canonicalName: "reports.thing.get",
                        riskTier: "read",
                        mutation: false,
                        destructive: false,
                        external: false,
                      },
                    },
                  },
                ]
              : []),
          ];

          const hybridDirectTools =
            isRunToken && snapIncludeRunOnlyDirect
              ? [
                  ...directTools,
                  {
                    name: "x_y_get",
                    description: "Run-only direct tool",
                    inputSchema: { type: "object", properties: {} },
                    _meta: {
                      "owneverything/action": {
                        canonicalName: "x.y.get",
                        riskTier: "read",
                        mutation: false,
                        destructive: false,
                        external: false,
                      },
                    },
                  },
                ]
              : directTools;

          res.writeHead(200, {
            "Content-Type": "application/json",
            "X-OwnEverything-Catalog-Version": snapVersion,
          });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                tools:
                  mode === "all"
                    ? allTools
                    : [
                        {
                          name: "actions_search",
                          description: "Search actions",
                          inputSchema: { type: "object", properties: {} },
                        },
                        ...hybridDirectTools,
                      ],
                _meta: { "owneverything/catalogVersion": snapVersion },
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
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    const registry = new WorkspaceConnectionRegistry({ store });
    const diagnostics: string[] = [];
    const gateway = new SemanticMcpGateway({
      registry,
      store,
      catalogCacheTtlMs: 250,
      hybridToolsCacheTtlMs: 30,
      hooks: {
        onDiagnostic: (msg) => diagnostics.push(msg),
      },
    });

    try {
      await gateway.start();
      const { conn, threadId, turnId } = await setupThreadFixture(
        store,
        registry,
        baseUrl,
      );

      const sessionWithLocal = gateway.issueSession({
        threadId,
        turnId,
        workspaceConnectionId: conn.id,
        memberId: conn.memberId,
        generation: conn.generation,
        executionPolicy: {
          workspaceAuthority: DEFAULT_WORKSPACE_AUTHORITY,
          capabilityProfile: "code-execution",
        },
        principalKind: "human",
        triggerKind: "user_message",
        subthreadToolExecutor: async () => ({
          content: [{ type: "text", text: "{}" }],
        }),
      });
      const peerSession = gateway.issueSession({
        threadId,
        turnId,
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

      // 1. Soft invalidateCatalog during cold tools/list on a session with local tools must not abort or drop workspace tools
      delayMs = 150;
      const coldListPromise = fetch(sessionWithLocal.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${sessionWithLocal.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "cold-list-soft-inv",
          method: "tools/list",
          params: {},
        }),
      });
      await new Promise((r) => setTimeout(r, 40));
      gateway.invalidateCatalog(conn.id);
      const coldListRes = await coldListPromise;
      const coldListTools = (
        (await coldListRes.json()) as {
          result: { tools: Array<{ name: string }> };
        }
      ).result.tools.map((t) => t.name);
      assert.ok(coldListTools.includes("crm_deal_search"));
      assert.ok(coldListTools.includes("oe_subthread_list"));
      assert.equal(diagnostics.length, 0);

      // 2. Peer notifications/tools/list_changed and abortInFlight invalidation while connected must not fail an active tools/call
      gateway.invalidateCatalog(conn.id);
      const callDuringListChangedPromise = fetch(peerSession.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${peerSession.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "call-soft-inv",
          method: "tools/call",
          params: { name: "actions_search", arguments: {} },
        }),
      });
      await new Promise((r) => setTimeout(r, 40));
      await fetch(sessionWithLocal.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${sessionWithLocal.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/tools/list_changed",
          params: {},
        }),
      });
      const callSoftRes = await callDuringListChangedPromise;
      const callSoftJson = (await callSoftRes.json()) as {
        result?: { isError?: boolean };
        error?: { message: string };
      };
      assert.equal(callSoftJson.error, undefined);
      assert.notEqual(callSoftJson.result?.isError, true);

      // Same check when abortInFlight=true fires (e.g. system_wake) while the connection stays connected
      gateway.invalidateCatalog(conn.id);
      const callDuringAbortPromise = fetch(peerSession.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${peerSession.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "call-hard-inv-retry",
          method: "tools/call",
          params: { name: "actions_search", arguments: {} },
        }),
      });
      await new Promise((r) => setTimeout(r, 40));
      gateway.invalidateCatalog(conn.id, { abortInFlight: true });
      const callAbortRes = await callDuringAbortPromise;
      const callAbortJson = (await callAbortRes.json()) as {
        result?: { isError?: boolean };
        error?: { message: string };
      };
      assert.equal(callAbortJson.error, undefined);
      assert.notEqual(callAbortJson.result?.isError, true);

      // 3. Run-only sessions refresh the catalog when their own run catalogVersion drifts (or a brand-new agent sees a new tool)
      delayMs = 0;
      await gateway.prewarmCatalog(conn.id);
      const { WorkspaceClient } = await import("../workspace-client.ts");
      const runSessionA = gateway.issueSession({
        threadId,
        turnId,
        workspaceConnectionId: conn.id,
        memberId: conn.memberId,
        generation: conn.generation,
        executionPolicy: {
          workspaceAuthority: DEFAULT_WORKSPACE_AUTHORITY,
          capabilityProfile: "business",
        },
        principalKind: "automation",
        triggerKind: "agent_run",
        actorKind: "agent",
        agentId: "agent-a",
        upstreamClient: new WorkspaceClient({
          workspaceId: conn.id,
          baseUrl,
          token: "oe_run_agent_a",
        }),
      });

      const allBeforeRunBaseline = allFetchCount;
      const hybridBeforeRunBaseline = hybridFetchCount;
      const runBeforeRes = await fetch(runSessionA.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${runSessionA.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "run-a-before",
          method: "tools/list",
          params: {},
        }),
      });
      const runBeforeTools = (
        (await runBeforeRes.json()) as {
          result: { tools: Array<{ name: string }> };
        }
      ).result.tools.map((t) => t.name);
      assert.ok(runBeforeTools.includes("crm_deal_search"));
      assert.equal(runBeforeTools.includes("projects_task_search"), false);
      // Steady-state member-vs-run version difference must not wipe shared cache
      assert.equal(allFetchCount, allBeforeRunBaseline);
      assert.equal(hybridFetchCount, hybridBeforeRunBaseline);

      // Upstream adds projects_task_search and bumps both member & run catalog versions
      includeProjectsTool = true;
      memberVersion = "member-v2";
      runVersion = "run-v2";

      const runAfterRes = await fetch(runSessionA.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${runSessionA.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "run-a-after",
          method: "tools/list",
          params: {},
        }),
      });
      const runAfterTools = (
        (await runAfterRes.json()) as {
          result: { tools: Array<{ name: string }> };
        }
      ).result.tools.map((t) => t.name);
      assert.ok(runAfterTools.includes("projects_task_search"));
      assert.equal(allFetchCount, allBeforeRunBaseline + 1);

      const newToolCallRes = await fetch(runSessionA.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${runSessionA.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "run-a-call-new",
          method: "tools/call",
          params: { name: "projects_task_search", arguments: {} },
        }),
      });
      const newToolCallJson = (await newToolCallRes.json()) as {
        result?: { isError?: boolean };
        error?: { message: string };
      };
      assert.equal(newToolCallJson.error, undefined);
      assert.notEqual(newToolCallJson.result?.isError, true);

      // 4. Two alternating run agents with a direct tool the member lacks must not refetch or wipe shared cache within the TTL
      includeProjectsTool = false;
      includeIndirectReportAction = false;
      includeRunOnlyDirectTool = true;
      memberVersion = "member-v3";
      runVersion = "run-v3";
      gateway.invalidateCatalog(conn.id);
      await gateway.prewarmCatalog(conn.id);

      const runSessionB = gateway.issueSession({
        threadId,
        turnId,
        workspaceConnectionId: conn.id,
        memberId: conn.memberId,
        generation: conn.generation,
        executionPolicy: {
          workspaceAuthority: DEFAULT_WORKSPACE_AUTHORITY,
          capabilityProfile: "business",
        },
        principalKind: "automation",
        triggerKind: "agent_run",
        actorKind: "agent",
        agentId: "agent-b",
        upstreamClient: new WorkspaceClient({
          workspaceId: conn.id,
          baseUrl,
          token: "oe_run_agent_b",
        }),
      });
      const allBeforeAlternating = allFetchCount;
      const hybridBeforeAlternating = hybridFetchCount;
      for (let i = 0; i < 4; i++) {
        await fetch(runSessionA.url, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${runSessionA.token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: `alt-a-${i}`,
            method: "tools/list",
            params: {},
          }),
        });
        await fetch(runSessionB.url, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${runSessionB.token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: `alt-b-${i}`,
            method: "tools/list",
            params: {},
          }),
        });
      }
      assert.equal(allFetchCount, allBeforeAlternating);
      assert.equal(hybridFetchCount, hybridBeforeAlternating);

      // 5. After catalogCacheTtlMs expires, a first-run agent can call a newly added indirect action not listed in tools/list
      includeRunOnlyDirectTool = false;
      includeIndirectReportAction = true;
      memberVersion = "member-v4";
      runVersion = "run-v4";
      await new Promise((r) => setTimeout(r, 280));

      const runSessionC = gateway.issueSession({
        threadId,
        turnId,
        workspaceConnectionId: conn.id,
        memberId: conn.memberId,
        generation: conn.generation,
        executionPolicy: {
          workspaceAuthority: DEFAULT_WORKSPACE_AUTHORITY,
          capabilityProfile: "business",
        },
        principalKind: "automation",
        triggerKind: "agent_run",
        actorKind: "agent",
        agentId: "agent-c",
        upstreamClient: new WorkspaceClient({
          workspaceId: conn.id,
          baseUrl,
          token: "oe_run_agent_c",
        }),
      });
      const indirectRes = await fetch(runSessionC.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${runSessionC.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "run-c-indirect",
          method: "tools/call",
          params: {
            name: "actions_read",
            arguments: { action: "reports.thing.get", input: {} },
          },
        }),
      });
      const indirectJson = (await indirectRes.json()) as {
        result?: { isError?: boolean; content?: Array<{ text: string }> };
        error?: { message: string };
      };
      assert.equal(indirectJson.error, undefined);
      assert.notEqual(
        indirectJson.result?.isError,
        true,
        `Expected new indirect action to succeed after catalog TTL, got: ${indirectJson.result?.content?.[0]?.text}`,
      );
      assert.equal(allFetchCount, allBeforeAlternating + 1);
    } finally {
      await gateway.close();
      for (const s of sockets) s.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
      await store.close();
    }
  });
});
