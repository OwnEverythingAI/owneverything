import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { z } from "zod";
import {
  DEFAULT_AGENT_AUTONOMY_POLICY,
  PLUGIN_API_VERSION,
} from "@owneverything/contracts";
import {
  ActionRegistry,
  ActionRuntime,
  agentCallableActionsForPrincipal,
  createDb,
  PluginRegistry,
  type Principal,
} from "@owneverything/core";
import { fixturePlatform } from "./fixture.test-helper.ts";
import {
  agentPermissions,
  agentPrincipal,
  readAgentConfig,
  StartupError,
} from "./principal.ts";
import {
  ACTIONS_RESOURCE_URI,
  agentActions,
  agentToolsForPrincipal,
  createReadOnlyMcpServer,
  invalidInputMessage,
  leanSchema,
  serverInstructions,
  readOnlyActions,
  readOnlyTools,
  toMcpToolName,
  type ServerOptions,
} from "./server.ts";

// Nothing listens here. `createDb` is lazy and `describe()` never connects.
const unreachable = "postgres://nobody:nothing@127.0.0.1:1/none";

async function connect(
  principal: Principal,
  audit: string[] = [],
  options: Omit<ServerOptions, "audit"> = {},
) {
  const connection = createDb(unreachable);
  const platform = fixturePlatform(connection.db);
  const server = createReadOnlyMcpServer(platform, principal, {
    ...options,
    audit: (line) => audit.push(line),
  });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return {
    client,
    platform,
    async close() {
      await client.close();
      await server.close();
      await connection.close();
    },
  };
}

const agent = (
  permissions: string[],
  extra: Partial<Pick<Principal, "allowedActions" | "autonomyPolicy">> = {},
): Principal => ({
  organizationId: "org-test",
  actor: { kind: "agent", id: "agent-test", runId: "run-1" },
  permissions,
  ...extra,
});

test("tools/list scopes to permitted read actions and agent-invocable mutations for the principal", async () => {
  const restricted = await connect(agent(["customer:read"]));
  try {
    const { tools } = await restricted.client.listTools();
    assert.deepEqual(
      tools.map((t) => t.name),
      ["workspace_company_list"],
    );
  } finally {
    await restricted.close();
  }

  const principal = agent(["customer:read", "fixture:read", "fixture:propose"]);
  const session = await connect(principal);
  try {
    const { tools } = await session.client.listTools();
    const reads = readOnlyActions(session.platform.actions).filter(
      (a) => a.agentInvocable,
    );
    assert.deepEqual(
      tools.map((t) => t.name),
      [
        "workspace_company_list",
        "fixture_company_propose",
        "fixture_echo",
        "fixture_fail",
        "fixture_sneak",
      ],
    );
    for (const tool of tools) {
      assert.match(tool.name, /^[A-Za-z0-9_-]+$/);
    }
    assert.deepEqual(
      tools.map((t) => t.name),
      agentToolsForPrincipal(session.platform.actions, principal).map((a) => a.name),
    );
    assert.ok(!tools.some((t) => t.name === "fixture_company_create"));
    assert.ok(!tools.some((t) => t.name === "workspace_agentCredential_issue"));
    assert.ok(!tools.some((t) => t.name === "workspace_member_list"));
    for (const tool of tools.filter((t) => t.name !== "fixture_company_propose")) {
      const action = reads.find((a) => toMcpToolName(a.name) === tool.name)!;
      assert.equal(tool.description, action.description);
      // The published schema, without what a model cannot use.
      assert.deepEqual(tool.inputSchema, leanSchema(action.inputSchema));
      assert.deepEqual(tool.annotations, {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
    }
    // A mutation tool wraps the published input schema with a client retry key.
    const propose = tools.find((t) => t.name === "fixture_company_propose")!;
    const action = session.platform.actions
      .describe()
      .find((a) => a.name === "fixture.company.propose")!;
    const { $schema, ...input } = action.inputSchema as Record<string, unknown>;
    assert.deepEqual(propose.inputSchema, {
      $schema,
      type: "object",
      properties: {
        retryKey: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          description:
            "Chosen by the client. Reusing it returns the first result instead of repeating the change.",
        },
        input,
      },
      required: ["retryKey", "input"],
      additionalProperties: false,
    });
    assert.deepEqual(propose.annotations, {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    assert.deepEqual(
      readOnlyTools(session.platform.actions).map((t) => t.name),
      reads.map((a) => toMcpToolName(a.name)),
    );
    assert.ok(
      agentActions(session.platform.actions).some(
        (a) => a.name === "workspace.member.list",
      ),
    );
  } finally {
    await session.close();
  }

  // allowedActions + autonomyPolicy deny overrides filter tools/list.
  const denied = await connect(
    agent(["customer:read", "fixture:read", "fixture:propose"], {
      allowedActions: ["fixture.company.propose", "fixture.echo"],
      autonomyPolicy: {
        ...DEFAULT_AGENT_AUTONOMY_POLICY,
        actionOverrides: { "fixture.company.propose": "deny" },
      },
    }),
  );
  try {
    const { tools } = await denied.client.listTools();
    assert.deepEqual(
      tools.map((t) => t.name),
      ["fixture_echo"],
    );
  } finally {
    await denied.close();
  }
});

test("the actions resource returns only scoped agent-callable actions for the principal", async () => {
  const principal = agent(["customer:read", "fixture:read"]);
  const session = await connect(principal);
  try {
    const { resources } = await session.client.listResources();
    assert.deepEqual(
      resources.map((r) => r.uri),
      [ACTIONS_RESOURCE_URI],
    );
    const read = await session.client.readResource({
      uri: ACTIONS_RESOURCE_URI,
    });
    const content = read.contents[0];
    assert.ok(content && "text" in content);
    const body = JSON.parse(content.text) as {
      actions: { name: string; mutation: boolean }[];
    };
    assert.deepEqual(
      body.actions,
      JSON.parse(
        JSON.stringify(
          agentCallableActionsForPrincipal(session.platform.actions, principal),
        ),
      ),
    );
    assert.ok(
      !body.actions.some((a) => a.name === "fixture.company.create"),
    );
    assert.ok(
      !body.actions.some((a) => a.name === "workspace.member.list"),
    );
  } finally {
    await session.close();
  }
});

test("tools/call propagates pending_approval as structuredContent and audits pending_approval", async () => {
  const approvalId = randomUUID();
  const plugins = new PluginRegistry();
  plugins.register({
    name: "sample",
    version: "0.5.0",
    apiVersion: `^${PLUGIN_API_VERSION}`,
    entities: [],
    permissions: ["sample:write"],
    publishes: [],
    subscribes: [],
    actions: ["sample.send"],
  });
  const actions = new ActionRegistry(plugins);
  actions.register("sample", {
    name: "sample.send",
    description: "External send",
    permission: "sample:write",
    mutation: true,
    riskTier: "external_effect",
    agentInvocable: true,
    input: z.strictObject({ body: z.string() }),
    output: z.strictObject({ sent: z.boolean() }),
    handler: async () => ({ sent: true }),
  });
  const runtime = {
    execute: async () => ({ status: "pending_approval", approvalId }),
  } as unknown as ActionRuntime;
  const audit: string[] = [];
  const server = createReadOnlyMcpServer(
    { actions, runtime },
    agent(["sample:write"]),
    { audit: (line) => audit.push(line) },
  );
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const resUnderscore = await client.callTool({
      name: "sample_send",
      arguments: { retryKey: "k-1", input: { body: "hello" } },
    });
    assert.equal(resUnderscore.isError, undefined);
    assert.deepEqual(resUnderscore.structuredContent, {
      status: "pending_approval",
      approvalId,
    });
    assert.deepEqual(resUnderscore.content, [
      {
        type: "text",
        text: JSON.stringify({ status: "pending_approval", approvalId }),
      },
    ]);
    assert.equal(JSON.parse(audit.at(-1)!).tool, "sample.send");
    assert.equal(JSON.parse(audit.at(-1)!).outcome, "pending_approval");

    const resDotted = await client.callTool({
      name: "sample.send",
      arguments: { retryKey: "k-2", input: { body: "hello" } },
    });
    assert.equal(resDotted.isError, undefined);
    assert.equal(JSON.parse(audit.at(-1)!).tool, "sample.send");
    assert.equal(JSON.parse(audit.at(-1)!).outcome, "pending_approval");
  } finally {
    await client.close();
    await server.close();
  }
});

test("calls without the permission fail as FORBIDDEN tool errors and are audited", async () => {
  const audit: string[] = [];
  const session = await connect(agent(["customer:read"]), audit);
  try {
    const result = await session.client.callTool({
      name: "workspace.member.list",
      arguments: {},
    });
    assert.equal(result.isError, true);
    assert.deepEqual(result.content, [
      { type: "text", text: "FORBIDDEN: Missing permission: member:read" },
    ]);
    assert.equal(audit.length, 1);
    const line = JSON.parse(audit[0]!) as Record<string, unknown>;
    assert.equal(line["event"], "mcp.tool.call");
    assert.equal(line["tool"], "workspace.member.list");
    assert.equal(line["agentId"], "agent-test");
    assert.equal(line["runId"], "run-1");
    assert.equal(line["organizationId"], "org-test");
    assert.equal(line["outcome"], "FORBIDDEN");
    assert.equal(line["inputBytes"], 2);
    assert.equal(typeof line["durationMs"], "number");
    assert.ok(!Number.isNaN(Date.parse(String(line["time"]))));
  } finally {
    await session.close();
  }
});

test("unmarked mutations cannot be called and unexpected errors are sanitized", async () => {
  const audit: string[] = [];
  const session = await connect(agent(["fixture:read"]), audit);
  try {
    await assert.rejects(
      session.client.callTool({
        name: "fixture.company.create",
        arguments: { name: "Example" },
      }),
      /read actions and agent-invocable mutations only/,
    );
    assert.equal(JSON.parse(audit.at(-1)!).outcome, "UNKNOWN_TOOL");
    assert.equal(JSON.parse(audit.at(-1)!).tool, "fixture.company.create");
    // The database is unreachable, so this fails inside the runtime.
    const failed = await session.client.callTool({
      name: "fixture.echo",
      arguments: { text: "hi" },
    });
    assert.equal(failed.isError, true);
    assert.deepEqual(failed.content, [
      { type: "text", text: "ERROR: Unable to complete the action" },
    ]);
    assert.equal(JSON.parse(audit.at(-1)!).outcome, "ERROR");
    // Input is validated by the runtime, not by the transport, and still audited.
    const invalid = await session.client.callTool({
      name: "fixture.echo",
      arguments: { text: 42 },
    });
    // The field and what is wrong with it, so a model can correct the call.
    assert.deepEqual(invalid.content, [
      {
        type: "text",
        text: "INVALID_INPUT: text: Invalid input: expected string, received number",
      },
    ]);
    assert.equal(JSON.parse(audit.at(-1)!).outcome, "INVALID_INPUT");
    assert.equal(audit.length, 3);
  } finally {
    await session.close();
  }
});

test("only agent principals and Personal AI Connections can be served", () => {
  const connection = createDb(unreachable);
  assert.throws(
    () =>
      createReadOnlyMcpServer(fixturePlatform(connection.db), {
        organizationId: "org-test",
        actor: { kind: "service", id: "svc" },
        permissions: ["customer:read"],
      }),
    /agent principal or Personal AI Connection only/,
  );
  void connection.close();
});

test("readAgentConfig requires an organization, agent and explicit permissions", () => {
  assert.throws(() => readAgentConfig({}), StartupError);
  assert.throws(
    () =>
      readAgentConfig({
        OWNEVERYTHING_ORGANIZATION_ID: "org",
        OWNEVERYTHING_AGENT_ID: "agent",
      }),
    /OWNEVERYTHING_PERMISSIONS/,
  );
  assert.throws(
    () =>
      readAgentConfig({
        OWNEVERYTHING_ORGANIZATION_ID: "org",
        OWNEVERYTHING_AGENT_ID: "agent",
        OWNEVERYTHING_PERMISSIONS: " , ,",
      }),
    /OWNEVERYTHING_PERMISSIONS/,
  );
  assert.deepEqual(
    readAgentConfig({
      OWNEVERYTHING_ORGANIZATION_ID: " org ",
      OWNEVERYTHING_AGENT_ID: "agent",
      OWNEVERYTHING_AGENT_RUN_ID: "run-7",
      OWNEVERYTHING_PERMISSIONS: "customer:read, member:read,customer:read",
    }),
    {
      organizationId: "org",
      agentId: "agent",
      runId: "run-7",
      permissions: ["customer:read", "member:read"],
    },
  );
  assert.equal(
    "runId" in
      readAgentConfig({
        OWNEVERYTHING_ORGANIZATION_ID: "org",
        OWNEVERYTHING_AGENT_ID: "agent",
        OWNEVERYTHING_PERMISSIONS: "customer:read",
      }),
    false,
  );
});

test("permissions are intersected with read permissions; write-only permissions are refused", () => {
  const connection = createDb(unreachable);
  const { actions } = fixturePlatform(connection.db);
  void connection.close();
  const config = (permissions: string[]) => ({
    organizationId: "org",
    agentId: "agent",
    runId: "run-1",
    permissions,
  });

  const { principal, ignored } = agentPrincipal(
    actions,
    config(["customer:read", "not-installed:read"]),
  );
  assert.deepEqual(principal, {
    organizationId: "org",
    actor: { kind: "agent", id: "agent", runId: "run-1" },
    permissions: ["customer:read"],
  });
  assert.deepEqual(ignored, ["not-installed:read"]);

  // Guarded only by a mutation, or declared and guarding nothing: refused.
  assert.throws(
    () => agentPrincipal(actions, config(["customer:read", "customer:write"])),
    /customer:write.*read-only/,
  );
  assert.throws(
    () => agentPrincipal(actions, config(["fixture:admin"])),
    /fixture:admin/,
  );
  assert.throws(() => agentPrincipal(actions, config([])), StartupError);
  assert.throws(
    () => agentPrincipal(actions, config(["not-installed:read"])),
    /None of the requested permissions/,
  );
  assert.throws(
    () => agentPrincipal(actions, { ...config(["customer:read"]), agentId: "" }),
  );
});

test("agent-invocable mutations need a retry key and their own permission", async () => {
  const audit: string[] = [];
  const session = await connect(agent(["fixture:read"]), audit);
  try {
    // Arguments are { retryKey, input }; anything else is invalid input.
    const bare = await session.client.callTool({
      name: "fixture.company.propose",
      arguments: { name: "Example" },
    });
    const [said] = bare.content as { type: string; text: string }[];
    assert.match(said!.text, /^INVALID_INPUT: retryKey: /);
    assert.match(said!.text, /Unrecognized key: "name"/);
    const forbidden = await session.client.callTool({
      name: "fixture.company.propose",
      arguments: { retryKey: "k-1", input: { name: "Example" } },
    });
    assert.deepEqual(forbidden.content, [
      { type: "text", text: "FORBIDDEN: Missing permission: fixture:propose" },
    ]);
    assert.deepEqual(
      audit.map((line) => JSON.parse(line).outcome),
      ["INVALID_INPUT", "FORBIDDEN"],
    );
  } finally {
    await session.close();
  }
});

test("agentInvocable is for mutations, and secret result fields must be optional", () => {
  const plugins = new PluginRegistry();
  plugins.register({
    name: "bad",
    version: "0.0.0",
    apiVersion: "*",
    entities: [],
    permissions: ["bad:read"],
    publishes: [],
    subscribes: [],
    actions: ["bad.read", "bad.secret"],
  });
  const actions = new ActionRegistry(plugins);
  assert.throws(
    () =>
      actions.register("bad", {
        name: "bad.read",
        description: "",
        permission: "bad:read",
        mutation: false,
        agentInvocable: true,
        input: z.object({}),
        output: z.object({}),
        handler: async () => ({}),
      }),
    /agentInvocable applies to mutations/,
  );
  assert.throws(
    () =>
      actions.register("bad", {
        name: "bad.secret",
        description: "",
        permission: "bad:read",
        mutation: true,
        secretResultFields: ["secret"],
        input: z.object({}),
        output: z.object({ secret: z.string() }),
        handler: async () => ({ secret: "x" }),
      }),
    /must be an optional output field/,
  );
});

test("permissions that guard an agent-invocable mutation are accepted", () => {
  const connection = createDb(unreachable);
  const { actions } = fixturePlatform(connection.db);
  void connection.close();
  const { principal } = agentPrincipal(actions, {
    organizationId: "org",
    agentId: "agent",
    permissions: ["fixture:propose", "customer:read"],
  });
  assert.deepEqual(principal.permissions, ["fixture:propose", "customer:read"]);
  assert.deepEqual(
    agentPermissions(actions, ["fixture:propose", "customer:write", "x:y"]),
    ["fixture:propose"],
  );
});

test("agentInvocable: false and managedAgentCallable: false filter tools/list accurately", async () => {
  const plugins = new PluginRegistry();
  plugins.register({
    name: "scoped",
    version: "0.5.0",
    apiVersion: `^${PLUGIN_API_VERSION}`,
    entities: [],
    permissions: ["scoped:read"],
    publishes: [],
    subscribes: [],
    actions: ["scoped.public", "scoped.operator", "scoped.human"],
  });
  const actions = new ActionRegistry(plugins);
  actions.register("scoped", {
    name: "scoped.public",
    description: "Callable by all agents",
    permission: "scoped:read",
    mutation: false,
    input: z.strictObject({}),
    output: z.object({ ok: z.boolean() }),
    handler: async () => ({ ok: true }),
  });
  actions.register("scoped", {
    name: "scoped.operator",
    description: "Operator-only read",
    permission: "scoped:read",
    mutation: false,
    managedAgentCallable: false,
    input: z.strictObject({}),
    output: z.object({ ok: z.boolean() }),
    handler: async () => ({ ok: true }),
  });
  actions.register("scoped", {
    name: "scoped.human",
    description: "Human-only read",
    permission: "scoped:read",
    mutation: false,
    agentInvocable: false,
    input: z.strictObject({}),
    output: z.object({ ok: z.boolean() }),
    handler: async () => ({ ok: true }),
  });
  const connection = createDb(unreachable);
  const runtime = new ActionRuntime(connection.db, actions);
  const operatorPrincipal: Principal = {
    organizationId: "org-test",
    actor: { kind: "agent", id: "operator-agent" },
    permissions: ["scoped:read"],
  };
  const managedPrincipal: Principal = {
    ...operatorPrincipal,
    managedAgent: true,
  };
  assert.deepEqual(
    agentCallableActionsForPrincipal(actions, operatorPrincipal).map((a) => a.name),
    ["scoped.public", "scoped.operator"],
  );
  assert.deepEqual(
    agentCallableActionsForPrincipal(actions, managedPrincipal).map((a) => a.name),
    ["scoped.public"],
  );
  const server = createReadOnlyMcpServer({ actions, runtime }, managedPrincipal);
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-scoped", version: "0.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const { tools } = await client.listTools();
    assert.deepEqual(
      tools.map((t) => t.name),
      ["scoped_public"],
    );
  } finally {
    await client.close();
    await server.close();
    await connection.close();
  }
});

test("tools/list exposes agents.run.complete when actor.runId is set even if internal_write is deny, and hides it without runId", async () => {
  const plugins = new PluginRegistry();
  plugins.register({
    name: "agents",
    version: "0.5.0",
    apiVersion: `^${PLUGIN_API_VERSION}`,
    entities: [],
    permissions: ["agents:report"],
    publishes: [],
    subscribes: [],
    actions: ["agents.run.complete"],
  });
  plugins.register({
    name: "support",
    version: "0.5.0",
    apiVersion: `^${PLUGIN_API_VERSION}`,
    entities: [],
    permissions: ["support:read"],
    publishes: [],
    subscribes: [],
    actions: ["support.ticket.list"],
  });
  const actions = new ActionRegistry(plugins);
  actions.register("agents", {
    name: "agents.run.complete",
    description: "Complete run",
    permission: "agents:report",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: true,
    input: z.strictObject({ runId: z.string() }),
    output: z.object({ ok: z.boolean() }),
    handler: async () => ({ ok: true }),
  });
  actions.register("support", {
    name: "support.ticket.list",
    description: "List tickets",
    permission: "support:read",
    mutation: false,
    input: z.strictObject({}),
    output: z.array(z.string()),
    handler: async () => [],
  });

  const connection = createDb(unreachable);
  const runtime = new ActionRuntime(connection.db, actions);
  const denyInternalWritePolicy = {
    read: "auto" as const,
    internal_write: "deny" as const,
    external_effect: "deny" as const,
    admin: "deny" as const,
    actionOverrides: {},
  };

  const withRunIdPrincipal: Principal = {
    organizationId: "org-test",
    actor: { kind: "agent", id: "agent:webhook", runId: "run-123" },
    permissions: ["support:read", "agents:report"],
    allowedActions: ["support.ticket.list", "agents.run.complete"],
    autonomyPolicy: denyInternalWritePolicy,
    managedAgent: true,
  };
  const withoutRunIdPrincipal: Principal = {
    organizationId: "org-test",
    actor: { kind: "agent", id: "agent:webhook" },
    permissions: ["support:read", "agents:report"],
    allowedActions: ["support.ticket.list", "agents.run.complete"],
    autonomyPolicy: denyInternalWritePolicy,
    managedAgent: true,
  };

  const serverWithRun = createReadOnlyMcpServer(
    { actions, runtime },
    withRunIdPrincipal,
  );
  const serverWithoutRun = createReadOnlyMcpServer(
    { actions, runtime },
    withoutRunIdPrincipal,
  );
  const [c1, s1] = InMemoryTransport.createLinkedPair();
  const [c2, s2] = InMemoryTransport.createLinkedPair();
  const clientWithRun = new Client({ name: "with-run", version: "0.0.0" });
  const clientWithoutRun = new Client({ name: "without-run", version: "0.0.0" });
  await serverWithRun.connect(s1);
  await clientWithRun.connect(c1);
  await serverWithoutRun.connect(s2);
  await clientWithoutRun.connect(c2);
  try {
    const withRunTools = await clientWithRun.listTools();
    assert.deepEqual(
      withRunTools.tools.map((t) => t.name).sort(),
      ["agents_run_complete", "support_ticket_list"],
    );
    const withoutRunTools = await clientWithoutRun.listTools();
    assert.deepEqual(
      withoutRunTools.tools.map((t) => t.name),
      ["support_ticket_list"],
    );
  } finally {
    await clientWithRun.close();
    await clientWithoutRun.close();
    await serverWithRun.close();
    await serverWithoutRun.close();
    await connection.close();
  }
});

test("tools/call accepts both underscore and dotted tool names and rejects normalizing collisions", async () => {
  const plugins = new PluginRegistry();
  plugins.register({
    name: "echo",
    version: "0.5.0",
    apiVersion: `^${PLUGIN_API_VERSION}`,
    entities: [],
    permissions: ["echo:read"],
    publishes: [],
    subscribes: [],
    actions: ["echo.ping"],
  });
  const actions = new ActionRegistry(plugins);
  actions.register("echo", {
    name: "echo.ping",
    description: "Ping",
    permission: "echo:read",
    mutation: false,
    input: z.strictObject({ value: z.string() }),
    output: z.object({ value: z.string() }),
    handler: async (input) => ({ value: input.value }),
  });
  const executedNames: string[] = [];
  const runtime = {
    execute: async (name: string, raw: { value: string }) => {
      executedNames.push(name);
      return { value: raw.value };
    },
  } as unknown as ActionRuntime;
  const audit: string[] = [];
  const server = createReadOnlyMcpServer({ actions, runtime }, agent(["echo:read"]), {
    audit: (line) => audit.push(line),
  });
  const [c, s] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "alias-test", version: "0.0.0" });
  await server.connect(s);
  await client.connect(c);
  try {
    const viaUnderscore = await client.callTool({
      name: "echo_ping",
      arguments: { value: "a" },
    });
    assert.deepEqual(viaUnderscore.structuredContent, { value: "a" });
    const viaDotted = await client.callTool({
      name: "echo.ping",
      arguments: { value: "b" },
    });
    assert.deepEqual(viaDotted.structuredContent, { value: "b" });
    assert.deepEqual(executedNames, ["echo.ping", "echo.ping"]);
    assert.deepEqual(
      audit.map((line) => JSON.parse(line).tool),
      ["echo.ping", "echo.ping"],
    );
  } finally {
    await client.close();
    await server.close();
  }

  const collidingPlugins = new PluginRegistry();
  collidingPlugins.register({
    name: "collide",
    version: "0.5.0",
    apiVersion: `^${PLUGIN_API_VERSION}`,
    entities: [],
    permissions: ["collide:read"],
    publishes: [],
    subscribes: [],
    actions: ["collide.a_b", "collide.a.b"],
  });
  const collidingActions = new ActionRegistry(collidingPlugins);
  for (const name of ["collide.a_b", "collide.a.b"]) {
    collidingActions.register("collide", {
      name,
      description: name,
      permission: "collide:read",
      mutation: false,
      input: z.strictObject({}),
      output: z.object({}),
      handler: async () => ({}),
    });
  }
  const connection = createDb(unreachable);
  try {
    assert.throws(
      () =>
        createReadOnlyMcpServer(
          { actions: collidingActions, runtime: new ActionRuntime(connection.db, collidingActions) },
          agent(["collide:read"]),
        ),
      /MCP tool name collision.*collide\.a_b.*collide\.a\.b.*collide_a_b/,
    );
  } finally {
    await connection.close();
  }
});

const member = (permissions: string[]): Principal => ({
  organizationId: "org-test",
  actor: {
    kind: "user",
    id: "member-test",
    personalAi: { tokenId: "token-test", name: "Test client", authMethod: "token" },
  },
  permissions,
});

test("a Personal AI Connection is offered the prompts its member may use, and an agent none", async () => {
  const audit: string[] = [];
  const session = await connect(member(["fixture:read", "fixture:propose"]), audit);
  try {
    assert.ok(session.client.getServerCapabilities()?.prompts);
    const { prompts } = await session.client.listPrompts();
    assert.deepEqual(prompts, [
      {
        name: "fixture_proposeCompany",
        title: "Propose a company",
        description: "Proposes one shared company.",
        arguments: [
          {
            name: "request",
            description: "What you want, in your own words.",
            required: false,
          },
        ],
      },
    ]);
    // The underscore name a client lists and the dotted name both resolve.
    for (const name of ["fixture_proposeCompany", "fixture.proposeCompany"]) {
      const got = await session.client.getPrompt({
        name,
        arguments: { request: "  Example Ltd  " },
      });
      assert.deepEqual(got.messages, [
        {
          role: "user",
          content: {
            type: "text",
            text: "Propose a company in the fixture.\n\nWhat I want: Example Ltd\n\nCall fixture_company_propose and tell me its ID.",
          },
        },
      ]);
    }
    const bare = await session.client.getPrompt({ name: "fixture_proposeCompany" });
    assert.match(
      (bare.messages[0]!.content as { text: string }).text,
      /Ask me what I want before you start\./,
    );
    assert.deepEqual(
      audit.map((line) => JSON.parse(line)).filter((l) => l.event === "mcp.prompt.get")
        .map((l) => [l.prompt, l.outcome]),
      [
        ["fixture.proposeCompany", "ok"],
        ["fixture.proposeCompany", "ok"],
        ["fixture.proposeCompany", "ok"],
      ],
    );
    await assert.rejects(session.client.getPrompt({ name: "fixture_missing" }));
  } finally {
    await session.close();
  }

  // Without the prompt's permission it is not offered, and cannot be fetched by name.
  const reader = await connect(member(["fixture:read"]));
  try {
    assert.deepEqual((await reader.client.listPrompts()).prompts, []);
    await assert.rejects(reader.client.getPrompt({ name: "fixture_proposeCompany" }));
  } finally {
    await reader.close();
  }

  // An Autonomous Agent has nobody to choose a prompt.
  const worker = await connect(agent(["fixture:read", "fixture:propose"]));
  try {
    assert.equal(worker.client.getServerCapabilities()?.prompts, undefined);
  } finally {
    await worker.close();
  }
});

test("a tool schema drops patterns that restate a format and safe-integer bounds, and nothing else", () => {
  const uuid = "^[0-9a-f]{8}-";
  const published = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties: {
      id: { type: "string", format: "uuid", pattern: uuid },
      // A pattern with no format is the only statement of the rule.
      slug: { type: "string", pattern: "^[a-z]+$" },
      limit: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
      offset: { type: "integer", minimum: Number.MIN_SAFE_INTEGER, maximum: 50 },
      // Properties named like keywords are fields, not keywords.
      format: { type: "string" },
      pattern: { type: "string", format: "date", pattern: "^\\d{4}" },
      rows: {
        type: "array",
        items: { anyOf: [{ type: "string", format: "uuid", pattern: uuid }, { type: "null" }] },
      },
      shape: {
        type: "object",
        // Data under these keywords is never read as a schema.
        default: { format: "uuid", pattern: uuid, maximum: Number.MAX_SAFE_INTEGER },
      },
    },
    required: ["id"],
    additionalProperties: false,
  };
  const before = structuredClone(published);
  assert.deepEqual(leanSchema(published), {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties: {
      id: { type: "string", format: "uuid" },
      slug: { type: "string", pattern: "^[a-z]+$" },
      limit: { type: "integer", minimum: 1 },
      offset: { type: "integer", maximum: 50 },
      format: { type: "string" },
      pattern: { type: "string", format: "date" },
      rows: {
        type: "array",
        items: { anyOf: [{ type: "string", format: "uuid" }, { type: "null" }] },
      },
      shape: {
        type: "object",
        default: { format: "uuid", pattern: uuid, maximum: Number.MAX_SAFE_INTEGER },
      },
    },
    required: ["id"],
    additionalProperties: false,
  });
  assert.deepEqual(published, before);
});

test("rejected input names up to eight fields and never a value", () => {
  const Input = z.strictObject({
    name: z.string().min(1),
    rows: z.array(z.strictObject({ id: z.uuid() })),
  });
  const failed = Input.safeParse({ name: "", rows: [{ id: "secret-value" }], extra: 1 });
  assert.equal(failed.success, false);
  const message = invalidInputMessage(failed.error!);
  assert.match(message, /name: /);
  assert.match(message, /rows\.0\.id: /);
  assert.match(message, /Unrecognized key: "extra"/);
  assert.doesNotMatch(message, /secret-value/);
  const many = z
    .strictObject(Object.fromEntries("abcdefghij".split("").map((k) => [k, z.string()])))
    .safeParse({});
  assert.match(invalidInputMessage(many.error!), /; and 2 more$/);
});

test("a read is presented for a model: the tool advertises AI defaults, detail and its result; the action's contract is unchanged", async () => {
  const session = await connect(member(["fixture:read", "fixture:propose", "fixture:items"]));
  try {
    const { tools } = await session.client.listTools();
    const tool = tools.find((t) => t.name === "fixture_item_search")!;
    const properties = tool.inputSchema.properties as Record<string, Record<string, unknown>>;
    // The tool advertises the default an AI caller gets, not the action's own.
    assert.equal(properties["limit"]!["default"], 2);
    assert.deepEqual(properties["detail"]!["enum"], ["concise", "detailed"]);
    assert.equal(properties["detail"]!["default"], "concise");
    assert.deepEqual(tool._meta, { "anthropic/alwaysLoad": true });
    // What it returns is declared: the presented result, with detailed-only fields optional.
    const output = tool.outputSchema as {
      type: string;
      properties: { rows: { items: { required: string[]; properties: object } } };
    };
    assert.equal(output.type, "object");
    assert.deepEqual(output.properties.rows.items.required, ["id", "name"]);
    assert.deepEqual(Object.keys(output.properties.rows.items.properties).sort(), [
      "id",
      "name",
      "note",
      "ownerId",
    ]);
    // Only a tool shaped for a model declares its result: declaring every
    // read's output would grow the tool list by about three quarters.
    assert.equal(tools.find((t) => t.name === "fixture_echo")!.outputSchema, undefined);
    assert.equal(tools.find((t) => t.name === "fixture_company_propose")!.outputSchema, undefined);
    assert.equal(tools.find((t) => t.name === "fixture_echo")!._meta, undefined);

    const wrong = await session.client.callTool({
      name: "fixture_item_search",
      arguments: { detail: "everything" },
    });
    assert.equal(wrong.isError, true);
    assert.deepEqual(wrong.content, [
      { type: "text", text: 'INVALID_INPUT: detail: expected "concise" or "detailed"' },
    ]);

    // The action's own contract is as it was: its default page and no detail field.
    const described = session.platform.actions
      .describe()
      .find((a) => a.name === "fixture.item.search")!;
    assert.equal(
      (described.inputSchema as { properties: Record<string, { default?: number }> })
        .properties["limit"]!.default,
      5,
    );
    assert.equal(
      (described.inputSchema as { properties: Record<string, unknown> }).properties["detail"],
      undefined,
    );
  } finally {
    await session.close();
  }
});

test("the instructions name the caller's apps and the tools to start with, most useful first", async () => {
  const session = await connect(member(["fixture:read", "fixture:propose", "fixture:items"]));
  try {
    const text = session.client.getInstructions()!;
    const { tools } = await session.client.listTools();
    assert.equal(text, serverInstructions(tools, true));
    const [what, naming, start] = text.split("\n\n");
    assert.match(what!, /^OwnEverything: .* Tools act as you/);
    assert.match(naming!, /Apps available to you: fixture\./);
    assert.match(naming!, /such as fixture_item_search or /);
    assert.equal(start, "Start with:\n- fixture_item_search: Find fixture items.");
    assert.match(text, /\{ retryKey, input \}/);
    assert.match(text, /expectedVersion/);
    assert.match(text, /prompts are ready-made starts/);
    // Claude Code cuts server instructions at 4,096 characters.
    assert.ok(text.length < 2000, String(text.length));
  } finally {
    await session.close();
  }

  const worker = await connect(agent(["fixture:read", "fixture:propose"]));
  try {
    const text = worker.client.getInstructions()!;
    assert.match(text, /fixed permissions granted to this agent/);
    assert.match(text, /pending approval/);
    assert.doesNotMatch(text, /Start with:/);
    assert.doesNotMatch(text, /Prompts:/);
  } finally {
    await worker.close();
  }
});
