import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createServer, type Server } from "node:http";
import { z } from "zod";
import { PLUGIN_API_VERSION } from "@owneverything/contracts";
import {
  ActionRegistry,
  AttributeRegistry,
  ActionRuntime,
  InMemoryEventBus,
  PluginRegistry,
  PortRegistry,
  createDb,
  issueRunCredential,
  migrateCore,
  setManagedAgentAccess,
  setWorkspaceAppEnabled,
  type Db,
  type ServerPlugin,
} from "@owneverything/core";
import { setMembership } from "@owneverything/core/auth/admin";
import { user } from "@owneverything/core/auth";
import { workspacePlugin } from "@owneverything/core/workspace";
import { handleMcpHttpRequest, type McpWorkspace } from "./http.ts";

const url = process.env["DATABASE_URL"];
const skip = url ? false : "DATABASE_URL not set";
let db: Db;
let closeDb: (() => Promise<void>) | undefined;

before(async () => {
  if (!url) return;
  ({ db, close: closeDb } = createDb(url));
  await migrateCore(db);
});
after(async () => {
  await closeDb?.();
});

test(
  "Dimension 6 (MCP HTTP): principal permissions strip disabled catalog apps and restore once enabled",
  { skip },
  async () => {
    const plugins = new PluginRegistry();
    const actions = new ActionRegistry(plugins);
    const bus = new InMemoryEventBus();
    const runtime = new ActionRuntime(db, actions);
    const crmStub: ServerPlugin = {
      manifest: {
        name: "crm",
        version: "0.5.0",
        apiVersion: `^${PLUGIN_API_VERSION}`,
        entities: [],
        permissions: ["deal:read", "customer:read", "deal:write"],
        publishes: [],
        subscribes: [],
        actions: ["crm.deal.ping", "crm.company.list", "crm.deal.externalPing"],
      },
      install({ actions: reg }) {
        reg.register("crm", {
          name: "crm.deal.ping",
          description: "Read stub",
          permission: "deal:read",
          mutation: false,
          input: z.strictObject({}),
          output: z.object({ ok: z.literal(true) }),
          handler: async () => ({ ok: true as const }),
        });
        reg.register("crm", {
          name: "crm.company.list",
          description: "Core-owned customer:read inside disabled catalog app",
          permission: "customer:read",
          mutation: false,
          input: z.strictObject({}),
          output: z.array(z.string()),
          handler: async () => [],
        });
        reg.register("crm", {
          name: "crm.deal.externalPing",
          description: "External effect stub",
          permission: "deal:write",
          mutation: true,
          riskTier: "external_effect",
          agentInvocable: true,
          input: z.strictObject({ note: z.string() }),
          output: z.object({ ok: z.literal(true) }),
          handler: async () => ({ ok: true as const }),
        });
      },
    };
    for (const plugin of [workspacePlugin, crmStub]) {
      plugins.register(plugin.manifest);
      plugin.install({
        actions,
        configurations: new (await import("@owneverything/core")).ConfigurationRegistry(),
        attributes: new AttributeRegistry(plugins),
        bus,
        execute: runtime.execute.bind(runtime),
        ports: new PortRegistry(plugins),
      });
    }
    const customDealReader: ServerPlugin = {
      manifest: {
        name: "custom-deal-reader",
        version: "0.5.0",
        apiVersion: `^${PLUGIN_API_VERSION}`,
        entities: [],
        permissions: ["deal:read"],
        publishes: [],
        subscribes: [],
        actions: ["custom-deal-reader.ping"],
      },
      install({ actions: reg }) {
        reg.register("custom-deal-reader", {
          name: "custom-deal-reader.ping",
          description: "Checks Dimension 6 permission stripping",
          permission: "deal:read",
          mutation: false,
          input: z.strictObject({}),
          output: z.object({ ok: z.literal(true) }),
          handler: async () => ({ ok: true as const }),
        });
      },
    };
    plugins.register(customDealReader.manifest);
    customDealReader.install({
      actions,
      configurations: new (await import("@owneverything/core")).ConfigurationRegistry(),
      attributes: new AttributeRegistry(plugins),
      bus,
      execute: runtime.execute.bind(runtime),
      ports: new PortRegistry(plugins),
    });

    const organizationId = `mcp-gate-${randomUUID()}`;
    const ownerId = randomUUID();
    const now = new Date();
    await db.insert(user).values({
      id: ownerId,
      name: "MCP Owner",
      email: `${ownerId}@example.test`,
      createdAt: now,
      updatedAt: now,
    });
    await setMembership(db, organizationId, ownerId, "owner");

    const ownerPrincipal = {
      organizationId,
      actor: { kind: "user" as const, id: ownerId },
      permissions: ["agent:manage", "customer:read", "deal:read", "deal:write"],
    };
    await runtime.execute(
      "workspace.agent.register",
      {
        agentId: "agent:mcp-gating",
        name: "Gating agent",
        description: "Tests app gating over MCP",
        responsibleUserId: ownerId,
      },
      ownerPrincipal,
      randomUUID(),
    );
    const issued = (await runtime.execute(
      "workspace.agentCredential.issue",
      {
        agentId: "agent:mcp-gating",
        permissions: ["customer:read", "deal:read", "deal:write"],
      },
      ownerPrincipal,
      randomUUID(),
    )) as { secret: string };

    const workspace: McpWorkspace = {
      config: { organizationId, baseURL: "https://workspace.example.test" },
      platform: { actions, runtime, db },
    };

    const server: Server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers))
        if (typeof v === "string") headers.set(k, v);
      const response = await handleMcpHttpRequest(
        new Request(`https://workspace.example.test${req.url}`, {
          method: req.method!,
          headers,
          ...(req.method === "GET" || req.method === "HEAD"
            ? {}
            : { body: Buffer.concat(chunks) }),
        }),
        workspace,
        { audit: () => {} },
      );
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address() as { port: number };
    const endpoint = new URL(`http://127.0.0.1:${address.port}/api/mcp`);

    try {
      const callWithClient = async (tool: string) => {
        const client = new Client({ name: "gate-test", version: "0.0.0" });
        const transport = new StreamableHTTPClientTransport(endpoint, {
          requestInit: {
            headers: { authorization: `Bearer ${issued.secret}` },
          },
        });
        await client.connect(transport);
        try {
          const tools = (await client.listTools()).tools.map((t) => t.name);
          const result = await client.callTool({ name: tool, arguments: {} });
          return { tools, result };
        } finally {
          await client.close();
          await transport.close();
        }
      };

      const textOf = (res: Awaited<ReturnType<typeof callWithClient>>["result"]) =>
        (res.content as { text?: string }[])[0]?.text ?? "";
      // crm disabled: crm.deal.ping, crm.company.list (despite core-owned customer:read),
      // and custom-deal-reader.ping are hidden from tools/list. Direct calls still return FORBIDDEN.
      const beforeEnable = await callWithClient("crm.deal.ping");
      assert.ok(beforeEnable.tools.includes("workspace_company_list"));
      assert.ok(!beforeEnable.tools.includes("crm_deal_ping"));
      assert.ok(!beforeEnable.tools.includes("crm_company_list"));
      assert.ok(!beforeEnable.tools.includes("custom-deal-reader_ping"));
      assert.equal(beforeEnable.result.isError, true);
      assert.match(
        textOf(beforeEnable.result),
        /App "crm" is disabled in this workspace/,
      );
      const beforeEnableDim6 = await callWithClient("custom-deal-reader.ping");
      assert.equal(beforeEnableDim6.result.isError, true);
      assert.match(
        textOf(beforeEnableDim6.result),
        /Missing permission: deal:read/,
      );

      // Enable crm: next MCP request restores deal:read and exposes crm_* + custom-deal-reader_ping in tools/list.
      await setWorkspaceAppEnabled(db, organizationId, "crm", true);
      const afterEnable = await callWithClient("crm_deal_ping");
      assert.ok(afterEnable.tools.includes("crm_deal_ping"));
      assert.ok(afterEnable.tools.includes("crm_company_list"));
      assert.ok(afterEnable.tools.includes("crm_deal_externalPing"));
      assert.ok(afterEnable.tools.includes("custom-deal-reader_ping"));
      assert.equal(afterEnable.result.isError, undefined);
      const afterEnableDim6 = await callWithClient("custom-deal-reader.ping");
      assert.equal(afterEnableDim6.result.isError, undefined);

      // external_effect over HTTP MCP intercepts to pending_approval with structuredContent.
      const client = new Client({ name: "gate-test-approval", version: "0.0.0" });
      const transport = new StreamableHTTPClientTransport(endpoint, {
        requestInit: {
          headers: { authorization: `Bearer ${issued.secret}` },
        },
      });
      await client.connect(transport);
      try {
        const pendingRes = await client.callTool({
          name: "crm_deal_externalPing",
          arguments: { retryKey: "ext-1", input: { note: "ping" } },
        });
        assert.equal(pendingRes.isError, undefined);
        const parsed = JSON.parse(textOf(pendingRes)) as {
          status: string;
          approvalId: string;
        };
        assert.equal(parsed.status, "pending_approval");
        assert.ok(parsed.approvalId);
        assert.deepEqual(pendingRes.structuredContent, parsed);
      } finally {
        await client.close();
        await transport.close();
      }
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
);

test(
  "MCP HTTP rejects external-app:* oe_run_ credentials with 401 when remote-plugins is disabled",
  { skip },
  async () => {
    const plugins = new PluginRegistry();
    const actions = new ActionRegistry(plugins);
    const bus = new InMemoryEventBus();
    const runtime = new ActionRuntime(db, actions);
    plugins.register(workspacePlugin.manifest);
    workspacePlugin.install({
      actions,
      configurations: new (await import("@owneverything/core")).ConfigurationRegistry(),
      attributes: new AttributeRegistry(plugins),
      bus,
      execute: runtime.execute.bind(runtime),
      ports: new PortRegistry(plugins),
    });

    const organizationId = `mcp-ext-gate-${randomUUID()}`;
    const ownerId = randomUUID();
    const now = new Date();
    await db.insert(user).values({
      id: ownerId,
      name: "Ext Owner",
      email: `${ownerId}@example.test`,
      createdAt: now,
      updatedAt: now,
    });
    await setMembership(db, organizationId, ownerId, "owner");

    const agentId = `external-app:${randomUUID()}`;
    const runId = randomUUID();
    const ownerPrincipal = {
      organizationId,
      actor: { kind: "user" as const, id: ownerId },
      permissions: ["app:manage", "customer:read"],
    };
    const runToken = await db.transaction(async (tx) => {
      await setManagedAgentAccess(
        { ...ownerPrincipal, tx },
        {
          agentId,
          ownerUserId: ownerId,
          enabled: true,
          documentSpaceIds: [],
          channelIds: [],
          projectIds: [],
        },
      );
      return issueRunCredential({ ...ownerPrincipal, tx }, actions, {
        runId,
        agentId,
        attempt: 1,
        actions: ["workspace.company.list"],
        permissions: ["customer:read"],
        expiresAt: new Date(Date.now() + 60_000),
      });
    });

    const workspace: McpWorkspace = {
      config: { organizationId, baseURL: "https://workspace.example.test" },
      platform: { actions, runtime, db },
    };

    // remote-plugins disabled by default -> 401
    const deniedRes = await handleMcpHttpRequest(
      new Request("https://workspace.example.test/api/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${runToken}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      }),
      workspace,
      { audit: () => {} },
    );
    assert.equal(deniedRes.status, 401);

    // Enable remote-plugins -> 200
    await setWorkspaceAppEnabled(db, organizationId, "remote-plugins", true);
    const allowedRes = await handleMcpHttpRequest(
      new Request("https://workspace.example.test/api/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${runToken}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      }),
      workspace,
      { audit: () => {} },
    );
    assert.equal(allowedRes.status, 200);
  },
);
