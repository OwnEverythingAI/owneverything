import { test } from "node:test";
import assert from "node:assert/strict";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { z } from "zod";
import {
  PLUGIN_API_VERSION,
  type ExternalToolDescriptor,
  type ExternalToolService,
} from "@owneverything/contracts";
import {
  ActionRegistry,
  ActionRuntime,
  PluginRegistry,
  createDb,
  type Principal,
} from "@owneverything/core";
import {
  HYBRID_META_TOOL_NAMES,
  HYBRID_TOOL_THRESHOLD,
  resolveHybridMode,
} from "./hybrid.ts";
import { createMcpServer, type ReadOnlyPlatform, type ServerOptions } from "./server.ts";
import { fixturePlatform } from "./fixture.test-helper.ts";

const unreachable = "postgres://nobody:nothing@127.0.0.1:1/none";

function member(permissions: string[]): Principal {
  return {
    organizationId: "org-hybrid",
    actor: {
      kind: "user",
      id: "user-1",
      personalAi: {
        tokenId: "tok-1",
        name: "Test Client",
        authMethod: "token",
      },
    },
    permissions,
  };
}

function agent(permissions: string[]): Principal {
  return {
    organizationId: "org-hybrid",
    actor: { kind: "agent", id: "agent-1", runId: "run-1" },
    permissions,
  };
}

function buildRichPlatform() {
  const plugins = new PluginRegistry();
  const actions = new ActionRegistry(plugins);
  const executed: Array<{
    action: string;
    input: unknown;
    idempotencyKey?: string;
  }> = [];

  plugins.register({
    name: "projects",
    version: "0.5.0",
    apiVersion: `^${PLUGIN_API_VERSION}`,
    entities: [],
    permissions: ["project:read", "project:write"],
    publishes: [],
    subscribes: [],
    actions: [
      "projects.task.search",
      "projects.task.create",
      "projects.task.update",
      "projects.cycle.create",
      "projects.milestone.delete",
    ],
  });
  plugins.register({
    name: "crm",
    version: "0.5.0",
    apiVersion: `^${PLUGIN_API_VERSION}`,
    entities: [],
    permissions: ["deal:read", "deal:write"],
    publishes: [],
    subscribes: [],
    actions: ["crm.deal.search", "crm.deal.externalSend", "crm.pipeline.get"],
  });
  plugins.register({
    name: "adminonly",
    version: "0.5.0",
    apiVersion: `^${PLUGIN_API_VERSION}`,
    entities: [],
    permissions: ["security:admin"],
    publishes: [],
    subscribes: [],
    actions: ["adminonly.secret.rotate"],
  });

  actions.register("projects", {
    name: "projects.task.search",
    description: "Search authorized tasks across projects. Supports pagination.",
    permission: "project:read",
    mutation: false,
    input: z.strictObject({
      query: z.string().default(""),
      limit: z.number().int().min(1).max(100).default(50),
    }),
    output: z.object({
      rows: z.array(
        z.object({
          id: z.string(),
          title: z.string(),
          internalBlob: z.string(),
        }),
      ),
    }),
    agent: {
      alwaysLoad: true,
      defaults: { limit: 10 },
      output: z.object({
        rows: z.array(
          z.object({
            id: z.string(),
            title: z.string(),
            internalBlob: z.string().optional(),
          }),
        ),
      }),
      present: (out, { detail }) => ({
        rows: out.rows.map((row) =>
          detail === "detailed"
            ? row
            : { id: row.id, title: row.title },
        ),
      }),
    },
    handler: async () => ({ rows: [] }),
  });

  actions.register("projects", {
    name: "projects.task.create",
    description: "Create a task in a project.",
    permission: "project:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: true,
    input: z.strictObject({
      projectId: z.string().min(1),
      title: z.string().min(1),
    }),
    output: z.object({ id: z.string(), title: z.string() }),
    handler: async () => ({ id: "t-1", title: "x" }),
  });

  actions.register("projects", {
    name: "projects.task.update",
    description: "Update an existing task.",
    permission: "project:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: true,
    input: z.strictObject({
      id: z.string().min(1),
      expectedVersion: z.number().int().min(1),
      title: z.string().min(1).optional(),
    }),
    output: z.object({ id: z.string(), version: z.number() }),
    handler: async () => ({ id: "t-1", version: 2 }),
  });

  actions.register("projects", {
    name: "projects.cycle.create",
    description: "Create a sprint cycle for a project.",
    permission: "project:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: true,
    input: z.strictObject({
      projectId: z.string().min(1),
      name: z.string().min(1),
    }),
    output: z.object({ id: z.string(), name: z.string() }),
    handler: async () => ({ id: "c-1", name: "Sprint 1" }),
  });

  actions.register("projects", {
    name: "projects.milestone.delete",
    description: "Delete a milestone permanently.",
    permission: "project:write",
    mutation: true,
    riskTier: "internal_write",
    input: z.strictObject({
      id: z.string().min(1),
      expectedVersion: z.number().int().min(1),
    }),
    output: z.object({ deleted: z.literal(true) }),
    handler: async () => ({ deleted: true as const }),
  });

  actions.register("crm", {
    name: "crm.deal.search",
    description: "Search CRM deals by stage or company.",
    permission: "deal:read",
    mutation: false,
    input: z.strictObject({ query: z.string().default("") }),
    output: z.object({ rows: z.array(z.object({ id: z.string(), name: z.string() })) }),
    handler: async () => ({ rows: [] }),
  });

  actions.register("crm", {
    name: "crm.pipeline.get",
    description: "Read the current CRM deal pipeline stages.",
    permission: "deal:read",
    mutation: false,
    input: z.strictObject({}),
    output: z.object({ stages: z.array(z.string()) }),
    handler: async () => ({ stages: ["lead", "proposal", "won"] }),
  });

  actions.register("crm", {
    name: "crm.deal.externalSend",
    description: "Email a proposal to a prospect externally.",
    permission: "deal:write",
    mutation: true,
    riskTier: "external_effect",
    agentInvocable: true,
    input: z.strictObject({ dealId: z.string().min(1), to: z.string().min(1) }),
    output: z.object({ sent: z.literal(true) }),
    handler: async () => ({ sent: true as const }),
  });

  actions.register("adminonly", {
    name: "adminonly.secret.rotate",
    description: "Rotate workspace encryption secret.",
    permission: "security:admin",
    mutation: true,
    riskTier: "admin",
    personalAiCallable: false,
    input: z.strictObject({}),
    output: z.object({ rotated: z.literal(true) }),
    handler: async () => ({ rotated: true as const }),
  });

  const runtime = {
    execute: async (
      actionName: string,
      input: unknown,
      _principal: Principal,
      idempotencyKey?: string,
    ) => {
      executed.push({
        action: actionName,
        input,
        ...(idempotencyKey ? { idempotencyKey } : {}),
      });
      if (actionName === "projects.task.search") {
        return {
          rows: [
            { id: "task-1", title: "Ship Hybrid MCP", internalBlob: "heavy-internal-data" },
          ],
        };
      }
      if (actionName === "crm.pipeline.get") {
        return { stages: ["lead", "proposal", "won"] };
      }
      if (actionName === "projects.cycle.create") {
        return { id: "cycle-1", ...(input as object) };
      }
      if (actionName === "projects.milestone.delete") {
        return { deleted: true, ...(input as object) };
      }
      if (actionName === "crm.deal.externalSend") {
        return { sent: true, ...(input as object) };
      }
      if (actionName === "workspace.externalTool.invoke") {
        return { status: "queued", ...(input as object) };
      }
      return { ok: true, action: actionName, input };
    },
  } as unknown as ActionRuntime;

  return {
    platform: { actions, runtime } as ReadOnlyPlatform,
    executed,
  };
}

function textOf(result: Awaited<ReturnType<Client["callTool"]>>): string {
  return ((result.content as { text?: string }[])[0]?.text) ?? "";
}

test("resolveHybridMode enables Hybrid automatically only for Personal AI above threshold", () => {
  assert.equal(resolveHybridMode("auto", true, HYBRID_TOOL_THRESHOLD), false);
  assert.equal(resolveHybridMode("auto", true, HYBRID_TOOL_THRESHOLD + 1), true);
  assert.equal(resolveHybridMode("auto", false, HYBRID_TOOL_THRESHOLD + 50), false);
  assert.equal(resolveHybridMode("hybrid", true, 5), true);
  assert.equal(resolveHybridMode("hybrid", false, 5), true);
  assert.equal(resolveHybridMode("all", true, 300), false);
});

test("Hybrid tools/list exposes everyday direct tools + safety-tiered meta-tools and omits write runners for viewers", async () => {
  const { platform } = buildRichPlatform();

  // Owner with read, safe write, and destructive/external writes
  const ownerServer = createMcpServer(
    platform,
    member(["project:read", "project:write", "deal:read", "deal:write", "security:admin"]),
    { toolDisclosure: "hybrid", audit: () => {} },
  );
  const [ownerCT, ownerST] = InMemoryTransport.createLinkedPair();
  const ownerClient = new Client({ name: "owner", version: "0.0.0" });
  await ownerServer.connect(ownerST);
  await ownerClient.connect(ownerCT);
  try {
    const { tools } = await ownerClient.listTools();
    const names = tools.map((t) => t.name);
    // All 5 meta-tools present
    assert.ok(names.includes(HYBRID_META_TOOL_NAMES.search));
    assert.ok(names.includes(HYBRID_META_TOOL_NAMES.describe));
    assert.ok(names.includes(HYBRID_META_TOOL_NAMES.read));
    assert.ok(names.includes(HYBRID_META_TOOL_NAMES.run));
    assert.ok(names.includes(HYBRID_META_TOOL_NAMES.runDestructive));
    // Everyday direct tools present
    assert.ok(names.includes("projects_task_search"));
    assert.ok(names.includes("projects_task_create"));
    assert.ok(names.includes("projects_task_update"));
    assert.ok(names.includes("crm_deal_search"));
    // Non-direct long-tail tools stay out of tools/list (reached via meta-tools)
    assert.ok(!names.includes("projects_cycle_create"));
    assert.ok(!names.includes("projects_milestone_delete"));
    assert.ok(!names.includes("crm_pipeline_get"));
    assert.ok(!names.includes("crm_deal_externalSend"));
    // Security-admin action never appears
    assert.ok(!names.includes("adminonly_secret_rotate"));

    // Instructions describe Hybrid mode and list all available apps
    const instructions = ownerClient.getInstructions() ?? "";
    assert.match(instructions, /Apps available to you: crm, projects/);
    assert.match(instructions, /actions_search/);
    assert.match(instructions, /actions_describe/);
    assert.match(instructions, /actions_read/);
  } finally {
    await ownerClient.close();
    await ownerServer.close();
  }

  // Viewer with read-only permissions gets ONLY read-only tools and read-only meta-tools
  const viewerServer = createMcpServer(
    platform,
    member(["project:read", "deal:read"]),
    { toolDisclosure: "hybrid", audit: () => {} },
  );
  const [viewerCT, viewerST] = InMemoryTransport.createLinkedPair();
  const viewerClient = new Client({ name: "viewer", version: "0.0.0" });
  await viewerServer.connect(viewerST);
  await viewerClient.connect(viewerCT);
  try {
    const { tools } = await viewerClient.listTools();
    const names = tools.map((t) => t.name);
    assert.ok(names.includes(HYBRID_META_TOOL_NAMES.search));
    assert.ok(names.includes(HYBRID_META_TOOL_NAMES.describe));
    assert.ok(names.includes(HYBRID_META_TOOL_NAMES.read));
    assert.ok(!names.includes(HYBRID_META_TOOL_NAMES.run));
    assert.ok(!names.includes(HYBRID_META_TOOL_NAMES.runDestructive));
    assert.ok(tools.every((t) => t.annotations?.readOnlyHint === true));
  } finally {
    await viewerClient.close();
    await viewerServer.close();
  }
});

test("actions_search, actions_describe, actions_read, actions_run, and actions_run_destructive enforce safety tiers, presentation, and audit logs", async () => {
  const { platform, executed } = buildRichPlatform();
  const audit: string[] = [];
  const server = createMcpServer(
    platform,
    member(["project:read", "project:write", "deal:read", "deal:write", "security:admin"]),
    { toolDisclosure: "hybrid", audit: (line) => audit.push(line) },
  );
  const [cT, sT] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "hybrid-flow", version: "0.0.0" });
  await server.connect(sT);
  await client.connect(cT);

  try {
    // 1. actions_search finds long-tail actions by keyword and hides security-admin actions
    const searchRes = await client.callTool({
      name: "actions_search",
      arguments: { query: "cycle" },
    });
    assert.equal(searchRes.isError, undefined);
    const searchBody = JSON.parse(textOf(searchRes)) as {
      total: number;
      availableApps: string[];
      actions: Array<{ name: string; callVia: string; requiredFields: string[] }>;
    };
    assert.equal(searchBody.total, 1);
    assert.deepEqual(searchBody.availableApps, ["crm", "projects"]);
    assert.equal(searchBody.actions[0]!.name, "projects_cycle_create");
    assert.equal(searchBody.actions[0]!.callVia, "actions_run");
    assert.deepEqual(searchBody.actions[0]!.requiredFields, ["projectId", "name"]);

    const adminSearch = await client.callTool({
      name: "actions_search",
      arguments: { query: "secret" },
    });
    assert.equal(JSON.parse(textOf(adminSearch)).total, 0);

    // 2. actions_describe returns unwrapped inputSchema for mutations + ADR 0076 presented schema for reads
    const descRes = await client.callTool({
      name: "actions_describe",
      arguments: {
        actions: [
          "projects_cycle_create",
          "projects.task.search",
          "projects_milestone_delete",
          "adminonly_secret_rotate",
        ],
      },
    });
    assert.equal(descRes.isError, undefined);
    const descBody = JSON.parse(textOf(descRes)) as {
      actions: Array<{
        name: string;
        canonicalName: string;
        callVia: string;
        inputSchema: { properties: Record<string, unknown> };
        outputSchema?: unknown;
      }>;
      notFound?: string[];
    };
    assert.deepEqual(descBody.notFound, ["adminonly_secret_rotate"]);
    const cycleDesc = descBody.actions.find((a) => a.name === "projects_cycle_create")!;
    assert.equal(cycleDesc.callVia, "actions_run");
    // Unwrapped inner input schema (no redundant retryKey wrapper)
    assert.ok("projectId" in cycleDesc.inputSchema.properties);
    assert.ok(!("retryKey" in cycleDesc.inputSchema.properties));

    const taskSearchDesc = descBody.actions.find((a) => a.name === "projects_task_search")!;
    assert.equal(taskSearchDesc.callVia, "actions_read");
    assert.ok("detail" in taskSearchDesc.inputSchema.properties);
    assert.ok(taskSearchDesc.outputSchema);

    const deleteDesc = descBody.actions.find((a) => a.name === "projects_milestone_delete")!;
    assert.equal(deleteDesc.callVia, "actions_run_destructive");

    // 3. actions_read applies ADR 0076 defaults & concise/detailed presentation
    const conciseRead = await client.callTool({
      name: "actions_read",
      arguments: { action: "projects_task_search", input: {} },
    });
    assert.equal(conciseRead.isError, undefined);
    assert.deepEqual(JSON.parse(textOf(conciseRead)), {
      rows: [{ id: "task-1", title: "Ship Hybrid MCP" }],
    });
    assert.deepEqual(executed.at(-1), {
      action: "projects.task.search",
      input: { limit: 10 },
    });
    const lastReadAudit = JSON.parse(audit.at(-1)!);
    assert.equal(lastReadAudit.tool, "projects.task.search");
    assert.equal(lastReadAudit.via, "actions_read");

    const detailedRead = await client.callTool({
      name: "actions_read",
      arguments: { action: "projects.task.search", input: { detail: "detailed" } },
    });
    assert.deepEqual(JSON.parse(textOf(detailedRead)), {
      rows: [
        { id: "task-1", title: "Ship Hybrid MCP", internalBlob: "heavy-internal-data" },
      ],
    });

    // actions_read rejects mutations and tells the model the right runner
    const writeViaRead = await client.callTool({
      name: "actions_read",
      arguments: { action: "projects_cycle_create", input: { projectId: "p1", name: "S1" } },
    });
    assert.equal(writeViaRead.isError, true);
    assert.match(textOf(writeViaRead), /call actions_run instead of actions_read/);

    // 4. actions_run executes safe mutations and blocks destructive/external writes
    const safeRun = await client.callTool({
      name: "actions_run",
      arguments: {
        action: "projects_cycle_create",
        retryKey: "cycle-rk-1",
        input: { projectId: "p1", name: "Sprint 1" },
      },
    });
    assert.equal(safeRun.isError, undefined);
    assert.equal(executed.at(-1)!.action, "projects.cycle.create");
    assert.ok(executed.at(-1)!.idempotencyKey?.endsWith(":cycle-rk-1"));
    assert.equal(JSON.parse(audit.at(-1)!).via, "actions_run");

    const destructiveViaSafeRun = await client.callTool({
      name: "actions_run",
      arguments: {
        action: "projects_milestone_delete",
        retryKey: "del-rk-1",
        input: { id: "m1", expectedVersion: 1 },
      },
    });
    assert.equal(destructiveViaSafeRun.isError, true);
    assert.match(textOf(destructiveViaSafeRun), /call actions_run_destructive instead of actions_run/);

    const externalViaSafeRun = await client.callTool({
      name: "actions_run",
      arguments: {
        action: "crm_deal_externalSend",
        retryKey: "ext-rk-1",
        input: { dealId: "d1", to: "buyer@example.test" },
      },
    });
    assert.equal(externalViaSafeRun.isError, true);
    assert.match(textOf(externalViaSafeRun), /call actions_run_destructive instead of actions_run/);

    // 5. actions_run_destructive executes destructive & external-effect writes and rejects reads & security-admin
    const delRes = await client.callTool({
      name: "actions_run_destructive",
      arguments: {
        action: "projects_milestone_delete",
        retryKey: "del-rk-2",
        input: { id: "m1", expectedVersion: 1 },
      },
    });
    assert.equal(delRes.isError, undefined);
    assert.equal(executed.at(-1)!.action, "projects.milestone.delete");
    assert.equal(JSON.parse(audit.at(-1)!).via, "actions_run_destructive");

    await assert.rejects(
      client.callTool({
        name: "actions_run_destructive",
        arguments: {
          action: "adminonly_secret_rotate",
          retryKey: "admin-rk-1",
          input: {},
        },
      }),
      /Security-administration actions remain browser- or CLI-only/,
    );

    // 6. Direct tools/call for non-direct permitted actions still works in Hybrid mode
    const directRead = await client.callTool({
      name: "crm_pipeline_get",
      arguments: {},
    });
    assert.equal(directRead.isError, undefined);
    assert.deepEqual(JSON.parse(textOf(directRead)), {
      stages: ["lead", "proposal", "won"],
    });
  } finally {
    await client.close();
    await server.close();
  }
});

test("Hybrid mode discovers and executes external integration tools with safety-tier enforcement", async () => {
  const { platform, executed } = buildRichPlatform();
  const externalDescriptors: ExternalToolDescriptor[] = [
    {
      appId: "app-linear",
      appSlug: "linear",
      appName: "Linear",
      toolName: "issue_search",
      canonicalName: "ext.linear.issue_search",
      mcpName: "ext_linear_issue_search",
      description: "Search issues in Linear.",
      source: "mcp",
      riskTier: "read",
      defaultApproval: "auto",
      inputSchema: {
        type: "object",
        properties: { q: { type: "string" } },
        required: ["q"],
      },
      requiresReconfirmation: false,
    },
    {
      appId: "app-slack",
      appSlug: "slack",
      appName: "Slack",
      toolName: "post_message",
      canonicalName: "ext.slack.post_message",
      mcpName: "ext_slack_post_message",
      description: "Post a message to a Slack channel.",
      source: "http",
      riskTier: "external_effect",
      defaultApproval: "always_approve",
      inputSchema: {
        type: "object",
        properties: { channel: { type: "string" }, text: { type: "string" } },
        required: ["channel", "text"],
      },
      requiresReconfirmation: false,
    },
  ];
  const readCalls: Array<{ appSlug: string; toolName: string; input: Record<string, unknown> }> = [];
  const externalTools: ExternalToolService = {
    listEnabledTools: async () => externalDescriptors,
    findTool: async (_db, _org, appSlug, toolName) =>
      externalDescriptors.find(
        (t) => t.appSlug === appSlug && t.toolName === toolName,
      ) ?? null,
    executeReadTool: async (_db, _org, params) => {
      readCalls.push({ appSlug: params.appSlug, toolName: params.toolName, input: params.input });
      return { ok: true, result: { issues: ["LIN-42"] } };
    },
    enqueueWriteExecutionInTx: async () => {
      throw new Error("not used in stub");
    },
    getExecutionStatus: async () => null,
    listDynamicAutomationEvents: async () => [],
  };

  const server = createMcpServer(
    platform,
    member(["project:read", "connection:read", "connection:manage"]),
    { toolDisclosure: "hybrid", externalTools, audit: () => {} },
  );
  const [cT, sT] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "hybrid-ext", version: "0.0.0" });
  await server.connect(sT);
  await client.connect(cT);

  try {
    // External tools are not dumped into tools/list, but actions_run_destructive appears for Slack write
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    assert.ok(!names.includes("ext_linear_issue_search"));
    assert.ok(!names.includes("ext_slack_post_message"));
    assert.ok(names.includes(HYBRID_META_TOOL_NAMES.runDestructive));

    // Search by app: "ext" finds both external tools
    const extSearch = await client.callTool({
      name: "actions_search",
      arguments: { app: "ext" },
    });
    const parsedSearch = JSON.parse(textOf(extSearch)) as {
      actions: Array<{ name: string; external?: boolean; callVia: string }>;
    };
    assert.deepEqual(
      parsedSearch.actions.map((a) => [a.name, a.external, a.callVia]),
      [
        ["ext_linear_issue_search", true, "actions_read"],
        ["ext_slack_post_message", true, "actions_run_destructive"],
      ],
    );

    // Read external tool via actions_read
    const extRead = await client.callTool({
      name: "actions_read",
      arguments: { action: "ext_linear_issue_search", input: { q: "mcp" } },
    });
    assert.equal(extRead.isError, undefined);
    assert.deepEqual(JSON.parse(textOf(extRead)), { issues: ["LIN-42"] });
    assert.equal(readCalls.length, 1);

    // Write external tool via actions_run_destructive
    const extWrite = await client.callTool({
      name: "actions_run_destructive",
      arguments: {
        action: "ext_slack_post_message",
        retryKey: "slack-1",
        input: { channel: "#general", text: "Hello" },
      },
    });
    assert.equal(extWrite.isError, undefined);
    assert.equal(executed.at(-1)!.action, "workspace.externalTool.invoke");
  } finally {
    await client.close();
    await server.close();
  }
});

test("Autonomous Agents stay in flat scoped mode by default even above threshold", async () => {
  const connection = createDb(unreachable);
  try {
    const platform = fixturePlatform(connection.db);
    const server = createMcpServer(
      platform,
      agent(["customer:read", "fixture:read"]),
      { audit: () => {} },
    );
    const [cT, sT] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "agent-flat", version: "0.0.0" });
    await server.connect(sT);
    await client.connect(cT);
    try {
      const { tools } = await client.listTools();
      assert.ok(!tools.some((t) => t.name === HYBRID_META_TOOL_NAMES.search));
      await assert.rejects(
        client.callTool({ name: "actions_search", arguments: {} }),
        /Unknown or unavailable tool/,
      );
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    await connection.close();
  }
});
