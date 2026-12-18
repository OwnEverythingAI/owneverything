import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import {
  Client,
  InMemoryTransport,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { z } from "zod";
import {
  DEFAULT_AGENT_AUTONOMY_POLICY,
  ExternalToolPort,
  PLUGIN_API_VERSION,
  type ExternalToolDescriptor,
  type ExternalToolService,
} from "@owneverything/contracts";
import {
  ActionRegistry,
  ActionRuntime,
  AttributeRegistry,
  CONNECTION_MANAGE,
  CONNECTION_READ,
  ConfigurationRegistry,
  EXTERNAL_TOOL_INVOKE_ACTION,
  InMemoryEventBus,
  PluginRegistry,
  PortRegistry,
  type DbExecutor,
  type Principal,
  type ServerPlugin,
} from "@owneverything/core";
import type { RolePermissions } from "@owneverything/core/auth";
import { workspacePlugin } from "@owneverything/core/workspace";
import {
  MCP_CATALOG_VERSION_HEADER,
  handleMcpHttpRequest,
  type McpWorkspace,
} from "./http.ts";
import {
  createAgentMcpServer,
  type McpActionMeta,
  type ReadOnlyPlatform,
  type ServerOptions,
} from "./server.ts";

function makeStubDb(userId: string): DbExecutor {
  const selectChain = (hasJoin: boolean) => {
    const chain = {
      from: () => chain,
      innerJoin: () => selectChain(true),
      where: () => {
        if (hasJoin) {
          return Promise.resolve([
            {
              id: "tok-catalog-meta",
              userId,
              name: "Desktop Gateway",
              authMethod: "token" as const,
              role: "owner" as const,
            },
          ]);
        }
        return Object.assign(Promise.resolve([] as unknown[]), {
          limit: () => Promise.resolve([] as unknown[]),
        });
      },
    };
    return chain;
  };
  return {
    select: () => selectChain(false),
    update: () => ({
      set: () => ({
        where: () => Promise.resolve([]),
      }),
    }),
  } as unknown as DbExecutor;
}

function makeExternalTool(
  overrides: Partial<ExternalToolDescriptor> & {
    appSlug: string;
    toolName: string;
    riskTier: ExternalToolDescriptor["riskTier"];
  },
): ExternalToolDescriptor {
  return {
    appId: overrides.appId ?? randomUUID(),
    appName: overrides.appName ?? overrides.appSlug,
    canonicalName: `ext.${overrides.appSlug}.${overrides.toolName}`,
    mcpName: `ext_${overrides.appSlug}_${overrides.toolName}`,
    description: `${overrides.toolName} external tool`,
    source: "http",
    defaultApproval: overrides.riskTier === "read" ? "auto" : "always_approve",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
    },
    ...overrides,
  };
}

function buildTestPlatform(
  externalToolList: ExternalToolDescriptor[],
  userId: string,
  options: { reversePlugins?: boolean } = {},
) {
  const db = makeStubDb(userId);
  const plugins = new PluginRegistry();
  const actions = new ActionRegistry(plugins);
  const ports = new PortRegistry(plugins);
  const bus = new InMemoryEventBus();
  const runtime = new ActionRuntime(db as never, actions, bus, ports);

  const externalService: ExternalToolService = {
    async listEnabledTools() {
      return externalToolList;
    },
    async findTool(_db, _orgId, appSlug, toolName) {
      return (
        externalToolList.find(
          (t) => t.appSlug === appSlug && t.toolName === toolName,
        ) ?? null
      );
    },
    async executeReadTool() {
      return { ok: true, result: { ok: true } };
    },
    async enqueueWriteExecutionInTx() {
      throw new Error("not used");
    },
    async getExecutionStatus() {
      return null;
    },
    async listDynamicAutomationEvents() {
      return [];
    },
  };

  const samplePlugin: ServerPlugin = {
    manifest: {
      name: "sample",
      version: "0.5.0",
      apiVersion: `^${PLUGIN_API_VERSION}`,
      entities: [],
      permissions: [
        "sample:read",
        "sample:write",
        "sample:external",
        "sample:admin",
      ],
      publishes: [],
      subscribes: [],
      actions: [
        "sample.item.list",
        "sample.item.search",
        "sample.item.create",
        "sample.item.delete",
        "sample.item.archive",
        "sample.item.externalSend",
        "sample.policy.configure",
        "sample.token.revoke",
      ],
    },
    install({ actions: reg }) {
      reg.register("sample", {
        name: "sample.item.list",
        description: "List sample items.",
        permission: "sample:read",
        mutation: false,
        input: z.strictObject({}),
        output: z.object({ items: z.array(z.string()) }),
        handler: async () => ({ items: [] }),
      });
      reg.register("sample", {
        name: "sample.item.search",
        description: "Always-loaded read search.",
        permission: "sample:read",
        mutation: false,
        agent: { alwaysLoad: true },
        input: z.strictObject({ q: z.string().optional() }),
        output: z.object({ items: z.array(z.string()) }),
        handler: async () => ({ items: [] }),
      });
      reg.register("sample", {
        name: "sample.item.create",
        description: "Create a sample item.",
        permission: "sample:write",
        mutation: true,
        riskTier: "internal_write",
        agentInvocable: true,
        input: z.strictObject({ name: z.string() }),
        output: z.object({ id: z.string() }),
        handler: async () => ({ id: "1" }),
      });
      reg.register("sample", {
        name: "sample.item.delete",
        description: "Delete a sample item.",
        permission: "sample:write",
        mutation: true,
        riskTier: "internal_write",
        agentInvocable: true,
        input: z.strictObject({ id: z.string() }),
        output: z.object({ deleted: z.boolean() }),
        handler: async () => ({ deleted: true }),
      });
      reg.register("sample", {
        name: "sample.item.archive",
        description: "Archive a sample item.",
        permission: "sample:write",
        mutation: true,
        riskTier: "internal_write",
        agentInvocable: true,
        input: z.strictObject({ id: z.string() }),
        output: z.object({ archived: z.boolean() }),
        handler: async () => ({ archived: true }),
      });
      reg.register("sample", {
        name: "sample.item.externalSend",
        description: "Send item externally.",
        permission: "sample:external",
        mutation: true,
        riskTier: "external_effect",
        agentInvocable: true,
        input: z.strictObject({ to: z.string() }),
        output: z.object({ sent: z.boolean() }),
        handler: async () => ({ sent: true }),
      });
      reg.register("sample", {
        name: "sample.policy.configure",
        description: "Configure security policy.",
        permission: "sample:admin",
        mutation: true,
        riskTier: "admin",
        agentInvocable: true,
        personalAiCallable: true,
        input: z.strictObject({ strict: z.boolean() }),
        output: z.object({ ok: z.boolean() }),
        handler: async () => ({ ok: true }),
      });
      reg.register("sample", {
        name: "sample.token.revoke",
        description: "Revoke an admin token.",
        permission: "sample:admin",
        mutation: true,
        riskTier: "admin",
        agentInvocable: true,
        personalAiCallable: true,
        input: z.strictObject({ tokenId: z.string() }),
        output: z.object({ ok: z.boolean() }),
        handler: async () => ({ ok: true }),
      });
    },
  };

  const remoteStub: ServerPlugin = {
    manifest: {
      name: "stub-remote",
      version: "0.5.0",
      apiVersion: `^${PLUGIN_API_VERSION}`,
      entities: [],
      permissions: [],
      publishes: [],
      subscribes: [],
      actions: [],
      provides: [ExternalToolPort.key],
    },
    install({ ports: p }) {
      p.provide("stub-remote", ExternalToolPort, externalService);
    },
  };

  const pluginList = options.reversePlugins
    ? [samplePlugin, remoteStub, workspacePlugin]
    : [workspacePlugin, samplePlugin, remoteStub];

  for (const plugin of pluginList) {
    plugins.register(plugin.manifest);
    plugin.install({
      actions,
      configurations: new ConfigurationRegistry(),
      attributes: new AttributeRegistry(plugins),
      bus,
      execute: runtime.execute.bind(runtime),
      ports,
    });
  }

  const rolePermissions: RolePermissions = {
    owner: [
      "member:read",
      "sample:read",
      "sample:write",
      "sample:external",
      "sample:admin",
      CONNECTION_READ,
      CONNECTION_MANAGE,
    ],
    editor: ["sample:read", "sample:write", CONNECTION_READ, CONNECTION_MANAGE],
    viewer: ["sample:read", CONNECTION_READ],
  };

  return {
    db,
    platform: { actions, runtime, db, ports } as ReadOnlyPlatform & {
      db: DbExecutor;
      ports: PortRegistry;
    },
    rolePermissions,
  };
}

async function withHttpServer(
  workspace: McpWorkspace,
  options: { includeActionMeta?: boolean } | undefined,
  run: (baseEndpoint: URL) => Promise<void>,
) {
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === "string") headers.set(k, v);
    }
    const response = await handleMcpHttpRequest(
      new Request(`${workspace.config.baseURL}${req.url}`, {
        method: req.method!,
        headers,
        ...(req.method === "GET" || req.method === "HEAD"
          ? {}
          : { body: Buffer.concat(chunks) }),
      }),
      workspace,
      { audit: () => {}, ...options },
    );
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  try {
    await run(new URL(`http://127.0.0.1:${port}/api/mcp`));
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function newTestPersonalTokenSecret(): string {
  return `oe_user_${randomBytes(32).toString("base64url")}`;
}

async function listToolsOverHttp(endpoint: URL, secret: string) {
  const client = new Client({ name: "catalog-meta-test", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(endpoint, {
    requestInit: { headers: { authorization: `Bearer ${secret}` } },
  });
  await client.connect(transport);
  try {
    return await client.listTools();
  } finally {
    await client.close();
    await transport.close();
  }
}

test("POST /api/mcp?tools=all omits owneverything/action by default and preserves byte-for-byte tool definitions", async () => {
  const externalTools: ExternalToolDescriptor[] = [
    makeExternalTool({
      appSlug: "posthog",
      toolName: "run_query",
      riskTier: "read",
    }),
    makeExternalTool({
      appSlug: "documenso",
      toolName: "send_envelope",
      riskTier: "external_effect",
    }),
  ];
  const { platform, rolePermissions } = buildTestPlatform(
    externalTools,
    "user-default-1",
  );
  const workspace: McpWorkspace = {
    config: {
      organizationId: "org-catalog-meta",
      baseURL: "https://workspace.example.test",
    },
    platform,
    rolePermissions,
  };
  const secret = newTestPersonalTokenSecret();

  await withHttpServer(workspace, undefined, async (endpoint) => {
    const res = await listToolsOverHttp(
      new URL(`${endpoint.href}?tools=all`),
      secret,
    );
    assert.equal(res._meta, undefined);

    for (const tool of res.tools) {
      assert.equal(
        tool._meta?.["owneverything/action"],
        undefined,
        `tool ${tool.name} should not include owneverything/action by default`,
      );
    }

    const alwaysLoadTool = res.tools.find((t) => t.name === "sample_item_search")!;
    assert.deepEqual(alwaysLoadTool._meta, { "anthropic/alwaysLoad": true });

    const plainNative = res.tools.find((t) => t.name === "sample_item_list")!;
    assert.equal(plainNative._meta, undefined);

    const extRead = res.tools.find((t) => t.name === "ext_posthog_run_query")!;
    assert.equal(extRead._meta, undefined);

    const extWrite = res.tools.find(
      (t) => t.name === "ext_documenso_send_envelope",
    )!;
    assert.equal(extWrite._meta, undefined);
  });
});

test("POST /api/mcp?tools=all&meta=1 attaches _meta['owneverything/action'] across all 5 tiers for native and external tools", async () => {
  const externalTools: ExternalToolDescriptor[] = [
    makeExternalTool({
      appSlug: "posthog",
      toolName: "run_query",
      riskTier: "read",
    }),
    makeExternalTool({
      appSlug: "documenso",
      toolName: "send_envelope",
      riskTier: "external_effect",
    }),
    makeExternalTool({
      appSlug: "calcom",
      toolName: "cancel_booking",
      riskTier: "external_effect",
    }),
    makeExternalTool({
      appSlug: "instantly",
      toolName: "remove_lead",
      riskTier: "external_effect",
    }),
    makeExternalTool({
      appSlug: "github",
      toolName: "delete",
      riskTier: "external_effect",
    }),
  ];
  const { platform, rolePermissions } = buildTestPlatform(
    externalTools,
    "user-meta-1",
  );
  const workspace: McpWorkspace = {
    config: {
      organizationId: "org-catalog-meta",
      baseURL: "https://workspace.example.test",
    },
    platform,
    rolePermissions,
  };
  const secret = newTestPersonalTokenSecret();

  await withHttpServer(workspace, undefined, async (endpoint) => {
    const resMeta1 = await listToolsOverHttp(
      new URL(`${endpoint.href}?tools=all&meta=1`),
      secret,
    );
    const resIncludeMeta1 = await listToolsOverHttp(
      new URL(`${endpoint.href}?tools=all&includeMeta=1`),
      secret,
    );

    const version = resMeta1._meta?.["owneverything/catalogVersion"];
    assert.equal(typeof version, "string");
    assert.match(version as string, /^[0-9a-f]{16}$/);
    assert.equal(
      resIncludeMeta1._meta?.["owneverything/catalogVersion"],
      version,
    );

    const metaOf = (toolName: string): McpActionMeta => {
      const found = resMeta1.tools.find((t) => t.name === toolName);
      assert.ok(found, `expected tool ${toolName}`);
      assert.ok(found._meta, `expected _meta on ${toolName}`);
      return found._meta["owneverything/action"] as McpActionMeta;
    };

    // 1. Native read (plain, workspace.member.whoami, & alwaysLoad preserves existing _meta)
    assert.deepEqual(metaOf("workspace_member_whoami"), {
      canonicalName: "workspace.member.whoami",
      riskTier: "read",
      mutation: false,
      destructive: false,
      external: false,
    });
    assert.deepEqual(metaOf("sample_item_list"), {
      canonicalName: "sample.item.list",
      riskTier: "read",
      mutation: false,
      destructive: false,
      external: false,
    });
    const searchTool = resMeta1.tools.find(
      (t) => t.name === "sample_item_search",
    )!;
    assert.deepEqual(searchTool._meta, {
      "anthropic/alwaysLoad": true,
      "owneverything/action": {
        canonicalName: "sample.item.search",
        riskTier: "read",
        mutation: false,
        destructive: false,
        external: false,
      },
    });

    // 2. Native internal_write (non-destructive)
    assert.deepEqual(metaOf("sample_item_create"), {
      canonicalName: "sample.item.create",
      riskTier: "internal_write",
      mutation: true,
      destructive: false,
      external: false,
    });

    // 3. Native destructive (internal_write matching DESTRUCTIVE_ACTION_PATTERN)
    assert.deepEqual(metaOf("sample_item_delete"), {
      canonicalName: "sample.item.delete",
      riskTier: "destructive",
      mutation: true,
      destructive: true,
      external: false,
    });
    assert.deepEqual(metaOf("sample_item_archive"), {
      canonicalName: "sample.item.archive",
      riskTier: "destructive",
      mutation: true,
      destructive: true,
      external: false,
    });

    // 4. Native external_effect
    assert.deepEqual(metaOf("sample_item_externalSend"), {
      canonicalName: "sample.item.externalSend",
      riskTier: "external_effect",
      mutation: true,
      destructive: false,
      external: false,
    });

    // 5. Native admin
    assert.deepEqual(metaOf("sample_policy_configure"), {
      canonicalName: "sample.policy.configure",
      riskTier: "admin",
      mutation: true,
      destructive: false,
      external: false,
    });
    assert.deepEqual(metaOf("sample_token_revoke"), {
      canonicalName: "sample.token.revoke",
      riskTier: "admin",
      mutation: true,
      destructive: true,
      external: false,
    });

    // 6. External read
    assert.deepEqual(metaOf("ext_posthog_run_query"), {
      canonicalName: "ext.posthog.run_query",
      riskTier: "read",
      mutation: false,
      destructive: false,
      external: true,
    });

    // 7. External external_effect
    assert.deepEqual(metaOf("ext_documenso_send_envelope"), {
      canonicalName: "ext.documenso.send_envelope",
      riskTier: "external_effect",
      mutation: true,
      destructive: false,
      external: true,
    });

    // 8. External destructive
    assert.deepEqual(metaOf("ext_calcom_cancel_booking"), {
      canonicalName: "ext.calcom.cancel_booking",
      riskTier: "destructive",
      mutation: true,
      destructive: true,
      external: true,
    });
    assert.deepEqual(metaOf("ext_instantly_remove_lead"), {
      canonicalName: "ext.instantly.remove_lead",
      riskTier: "destructive",
      mutation: true,
      destructive: true,
      external: true,
    });
    assert.deepEqual(metaOf("ext_github_delete"), {
      canonicalName: "ext.github.delete",
      riskTier: "destructive",
      mutation: true,
      destructive: true,
      external: true,
    });

    // Same metadata via ?includeMeta=1
    assert.deepEqual(resIncludeMeta1.tools, resMeta1.tools);
  });

  // Catalog version is deterministic across registration order and changes when catalog changes.
  const reversed = buildTestPlatform(
    [...externalTools].reverse(),
    "user-meta-1",
    { reversePlugins: true },
  );
  await withHttpServer(
    {
      config: {
        organizationId: "org-catalog-meta",
        baseURL: "https://workspace.example.test",
      },
      platform: reversed.platform,
      rolePermissions: reversed.rolePermissions,
    },
    undefined,
    async (endpoint) => {
      const baseline = await withHttpServerResult(workspace, secret);
      const resReversed = await listToolsOverHttp(
        new URL(`${endpoint.href}?tools=all&meta=1`),
        secret,
      );
      assert.equal(
        resReversed._meta?.["owneverything/catalogVersion"],
        baseline._meta?.["owneverything/catalogVersion"],
      );
    },
  );

  const shrunk = buildTestPlatform(externalTools.slice(0, 2), "user-meta-1");
  await withHttpServer(
    {
      config: {
        organizationId: "org-catalog-meta",
        baseURL: "https://workspace.example.test",
      },
      platform: shrunk.platform,
      rolePermissions: shrunk.rolePermissions,
    },
    undefined,
    async (endpoint) => {
      const baseline = await withHttpServerResult(workspace, secret);
      const resShrunk = await listToolsOverHttp(
        new URL(`${endpoint.href}?tools=all&meta=1`),
        secret,
      );
      assert.notEqual(
        resShrunk._meta?.["owneverything/catalogVersion"],
        baseline._meta?.["owneverything/catalogVersion"],
      );
    },
  );

  // ?meta=0 overrides HttpServerOptions.includeActionMeta: true.
  await withHttpServer(
    workspace,
    { includeActionMeta: true },
    async (endpoint) => {
      const suppressed = await listToolsOverHttp(
        new URL(`${endpoint.href}?tools=all&meta=0`),
        secret,
      );
      assert.equal(suppressed._meta, undefined);
      for (const tool of suppressed.tools) {
        assert.equal(tool._meta?.["owneverything/action"], undefined);
      }
    },
  );
});

async function withHttpServerResult(workspace: McpWorkspace, secret: string) {
  let result!: Awaited<ReturnType<typeof listToolsOverHttp>>;
  await withHttpServer(workspace, undefined, async (endpoint) => {
    result = await listToolsOverHttp(
      new URL(`${endpoint.href}?tools=all&meta=1`),
      secret,
    );
  });
  return result;
}

test("createAgentMcpServer respects includeActionMeta for autonomous agents across all 5 tiers and hybrid mode", async () => {
  const externalTools: ExternalToolDescriptor[] = [
    makeExternalTool({
      appSlug: "posthog",
      toolName: "run_query",
      riskTier: "read",
    }),
    makeExternalTool({
      appSlug: "calcom",
      toolName: "cancel_booking",
      riskTier: "external_effect",
    }),
  ];
  const { platform } = buildTestPlatform(externalTools, "user-agent-test");

  const agentPrincipal: Principal = {
    organizationId: "org-catalog-meta",
    actor: { kind: "agent", id: "agent-catalog-meta", runId: "run-1" },
    permissions: [
      "sample:read",
      "sample:write",
      "sample:external",
      "sample:admin",
      CONNECTION_READ,
      CONNECTION_MANAGE,
    ],
    allowedActions: [
      "sample.item.list",
      "sample.item.create",
      "sample.item.delete",
      "sample.item.externalSend",
      "sample.policy.configure",
      EXTERNAL_TOOL_INVOKE_ACTION,
    ],
    autonomyPolicy: {
      ...DEFAULT_AGENT_AUTONOMY_POLICY,
      admin: "approve",
    },
  };

  const connectServer = async (options: ServerOptions) => {
    const server = createAgentMcpServer(platform, agentPrincipal, {
      audit: () => {},
      ...options,
    });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "in-memory-meta", version: "1.0.0" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    return {
      client,
      async close() {
        await client.close();
        await server.close();
      },
    };
  };

  const defaultSession = await connectServer({});
  try {
    const res = await defaultSession.client.listTools();
    assert.equal(res._meta, undefined);
    for (const tool of res.tools) {
      assert.equal(tool._meta?.["owneverything/action"], undefined);
    }
  } finally {
    await defaultSession.close();
  }

  const metaSession = await connectServer({ includeActionMeta: true });
  try {
    const res = await metaSession.client.listTools();
    assert.match(
      String(res._meta?.["owneverything/catalogVersion"] ?? ""),
      /^[0-9a-f]{16}$/,
    );
    const adminTool = res.tools.find(
      (t) => t.name === "sample_policy_configure",
    )!;
    assert.deepEqual(adminTool._meta?.["owneverything/action"], {
      canonicalName: "sample.policy.configure",
      riskTier: "admin",
      mutation: true,
      destructive: false,
      external: false,
    });
    const extRead = res.tools.find((t) => t.name === "ext_posthog_run_query")!;
    assert.deepEqual(extRead._meta?.["owneverything/action"], {
      canonicalName: "ext.posthog.run_query",
      riskTier: "read",
      mutation: false,
      destructive: false,
      external: true,
    });
    const extDestructive = res.tools.find(
      (t) => t.name === "ext_calcom_cancel_booking",
    )!;
    assert.deepEqual(extDestructive._meta?.["owneverything/action"], {
      canonicalName: "ext.calcom.cancel_booking",
      riskTier: "destructive",
      mutation: true,
      destructive: true,
      external: true,
    });
  } finally {
    await metaSession.close();
  }

  const hybridSession = await connectServer({
    toolDisclosure: "hybrid",
    directActions: ["sample.item.list"],
    includeActionMeta: true,
  });
  try {
    const res = await hybridSession.client.listTools();
    assert.match(
      String(res._meta?.["owneverything/catalogVersion"] ?? ""),
      /^[0-9a-f]{16}$/,
    );
    const direct = res.tools.find((t) => t.name === "sample_item_list")!;
    assert.deepEqual(direct._meta?.["owneverything/action"], {
      canonicalName: "sample.item.list",
      riskTier: "read",
      mutation: false,
      destructive: false,
      external: false,
    });
    const searchMeta = res.tools.find((t) => t.name === "actions_search")!;
    assert.equal(searchMeta._meta?.["owneverything/action"], undefined);
  } finally {
    await hybridSession.close();
  }
});

test("POST /api/mcp attaches X-OwnEverything-Catalog-Version on tools/list and tools/call responses and detects catalog drift", async () => {
  let listCalls = 0;
  let currentExternalTools: ExternalToolDescriptor[] = [
    makeExternalTool({
      appSlug: "posthog",
      toolName: "run_query",
      riskTier: "read",
    }),
  ];
  const { platform, rolePermissions } = buildTestPlatform(
    currentExternalTools,
    "user-header-1",
  );
  const dynamicExternalTools: ExternalToolService = {
    async listEnabledTools() {
      listCalls += 1;
      return currentExternalTools;
    },
    async findTool(_db, _orgId, appSlug, toolName) {
      return (
        currentExternalTools.find(
          (t) => t.appSlug === appSlug && t.toolName === toolName,
        ) ?? null
      );
    },
    async executeReadTool() {
      return { ok: true, result: { rows: [{ count: 1 }] } };
    },
    async enqueueWriteExecutionInTx() {
      throw new Error("not used");
    },
    async getExecutionStatus() {
      return null;
    },
    async listDynamicAutomationEvents() {
      return [];
    },
  };
  const workspace: McpWorkspace = {
    config: {
      organizationId: "org-catalog-meta",
      baseURL: "https://workspace.example.test",
    },
    platform,
    rolePermissions,
    externalTools: dynamicExternalTools,
  };
  const secret = newTestPersonalTokenSecret();

  const postRpc = async (pathAndQuery: string, method: string, params: unknown) =>
    handleMcpHttpRequest(
      new Request(`${workspace.config.baseURL}${pathAndQuery}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${secret}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      }),
      workspace,
      { audit: () => {} },
    );

  // 1. tools/list?tools=all&meta=1 header matches _meta["owneverything/catalogVersion"] and calls listEnabledTools once.
  listCalls = 0;
  const listWithMetaRes = await postRpc("/api/mcp?tools=all&meta=1", "tools/list", {});
  assert.equal(listWithMetaRes.status, 200);
  assert.equal(listCalls, 1);
  const headerWithMeta = listWithMetaRes.headers.get(MCP_CATALOG_VERSION_HEADER);
  assert.match(String(headerWithMeta ?? ""), /^[0-9a-f]{16}$/);
  const listText = await listWithMetaRes.text();
  assert.match(listText, new RegExp(`"owneverything/catalogVersion":"${headerWithMeta}"`));

  // 2. tools/list?tools=all (without meta=1) also exposes the exact same X-OwnEverything-Catalog-Version header.
  const listPlainRes = await postRpc("/api/mcp?tools=all", "tools/list", {});
  assert.equal(listPlainRes.status, 200);
  assert.equal(
    listPlainRes.headers.get(MCP_CATALOG_VERSION_HEADER),
    headerWithMeta,
  );

  // 3. Ordinary tools/call response also exposes X-OwnEverything-Catalog-Version.
  const callBeforeRes = await postRpc("/api/mcp", "tools/call", {
    name: "ext_posthog_run_query",
    arguments: { id: "q-1" },
  });
  assert.equal(callBeforeRes.status, 200);
  assert.equal(
    callBeforeRes.headers.get(MCP_CATALOG_VERSION_HEADER),
    headerWithMeta,
  );

  // 4. Upstream catalog change is immediately reflected on the next tools/call header.
  currentExternalTools = [
    ...currentExternalTools,
    makeExternalTool({
      appSlug: "documenso",
      toolName: "send_envelope",
      riskTier: "external_effect",
    }),
  ];
  const callAfterRes = await postRpc("/api/mcp", "tools/call", {
    name: "ext_posthog_run_query",
    arguments: { id: "q-2" },
  });
  assert.equal(callAfterRes.status, 200);
  const headerAfter = callAfterRes.headers.get(MCP_CATALOG_VERSION_HEADER);
  assert.match(String(headerAfter ?? ""), /^[0-9a-f]{16}$/);
  assert.notEqual(headerAfter, headerWithMeta);
});
