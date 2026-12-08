import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { fileURLToPath } from "node:url";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import {
  PLUGIN_API_VERSION,
  RemotePluginRuntimePort,
  type RemotePluginRuntime,
} from "@owneverything/contracts";
import {
  actionReceipts,
  authenticateRunCredential,
  companies,
  runCredentials,
  type ActionContext,
  type Principal,
  type ServerPlugin,
} from "@owneverything/core";
import type { RolePermissions } from "@owneverything/core/auth";
import { corePlugins } from "@owneverything/host/server";
import { handleMcpHttpRequest, type McpWorkspace } from "@owneverything/mcp";
import { serverPlugin as crm } from "@owneverything/mod-crm/server";
import { createRemotePluginsServerPlugin } from "@owneverything/mod-remote-plugins/server";
import { localSubprocessRuntimePlugin } from "@owneverything/mod-remote-plugins/local";
import { runRemotePluginsOnce } from "@owneverything/mod-remote-plugins/worker";
import {
  createMember,
  createTestPlatform,
  enableApps,
  expectActionError,
  skipWithoutDatabase,
  type TestPlatform,
} from "@owneverything/testing";

/** One agent-invocable mutation over shared companies, as a customer plugin would add. */
const proposals: ServerPlugin = {
  manifest: {
    name: "proposals",
    version: "0.1.0",
    apiVersion: `^${PLUGIN_API_VERSION}`,
    entities: ["customer"],
    permissions: ["proposal:write"],
    publishes: [],
    subscribes: [],
    actions: ["proposals.company.propose", "proposals.company.force"],
  },
  install({ actions }) {
    const output = z.object({ id: z.string(), name: z.string() });
    const create = async (name: string, ctx: ActionContext) => {
      const [row] = await ctx.tx
        .insert(companies)
        .values({ organizationId: ctx.organizationId, id: randomUUID(), name })
        .returning({ id: companies.id, name: companies.name });
      return row!;
    };
    actions.register("proposals", {
      name: "proposals.company.propose",
      description: "Propose a company.",
      permission: "proposal:write",
      mutation: true,
      agentInvocable: true,
      input: z.strictObject({ name: z.string().min(1).max(50) }),
      output,
      handler: (input, ctx) => create(input.name, ctx),
    });
    actions.register("proposals", {
      name: "proposals.company.force",
      description: "Create a company without review.",
      permission: "proposal:write",
      mutation: true,
      input: z.strictObject({ name: z.string().min(1).max(50) }),
      output,
      handler: (input, ctx) => create(input.name, ctx),
    });
  },
};

const ownerPermissions = [
  "remote-plugins:read",
  "remote-plugins:manage",
  "customer:read",
  "customer:write",
  "person:read",
  "person:write",
  "deal:read",
  "deal:write",
  "proposal:write",
];
/** The role map runs are bound by. Owners here lack `member:read`. */
const roles: RolePermissions = {
  owner: ownerPermissions,
  editor: ["customer:read", "proposal:write"],
  viewer: ["customer:read"],
};
/** What owners held when they reviewed the manifest: the same plus `member:read`. */
const reviewRoles: RolePermissions = {
  ...roles,
  owner: [...ownerPermissions, "member:read"],
};

const fixture = fileURLToPath(new URL("./fixtures/remote-plugin.mjs", import.meta.url));
let sha256 = "";
const credentials: string[] = [];
/** Records each credential the worker hands the runtime, then delegates. */
const spy = (inner: RemotePluginRuntime): RemotePluginRuntime => ({
  name: inner.name,
  isolated: inner.isolated,
  start: (request, options) => {
    credentials.push(options.credential);
    return inner.start(request, options);
  },
  status: (handle) => inner.status(handle),
  cancel: (handle) => inner.cancel(handle),
});

const { skip } = skipWithoutDatabase();
let t: TestPlatform;
let server: Server;
let gatewayUrl = "";
let currentOrg = "";
const baseURL = "https://workspace.example.test";
before(async () => {
  if (skip) return;
  sha256 = createHash("sha256").update(await readFile(fixture)).digest("hex");
  t = await createTestPlatform({
    plugins: [
      ...corePlugins,
      crm,
      proposals,
      createRemotePluginsServerPlugin({ rolePermissions: roles }),
      localSubprocessRuntimePlugin({ artifacts: [{ path: fixture }] }),
    ],
  });
  // The real HTTP MCP route handler, served over a socket so child processes can reach it.
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers))
      if (typeof v === "string") headers.set(k, v);
    const response = await handleMcpHttpRequest(
      new Request(`${baseURL}${req.url}`, {
        method: req.method!,
        headers,
        body: Buffer.concat(chunks),
      }),
      workspace(currentOrg),
      { audit: () => {} },
    );
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  gatewayUrl = `http://127.0.0.1:${address.port}/api/mcp`;
});
after(async () => {
  server?.close();
  await t?.close();
});

const workspace = (organizationId: string): McpWorkspace => ({
  config: { organizationId, baseURL },
  platform: t.platform,
});

function manifest(overrides: Record<string, unknown> = {}) {
  return {
    name: `fixture-${randomUUID().slice(0, 8)}`,
    version: "1.0.0",
    protocolVersion: 1,
    description: "Test fixture",
    capabilities: {
      actions: ["crm.company.list", "proposals.company.propose", "workspace.member.list"],
      events: ["crm.company.changed"],
    },
    commands: [
      {
        name: "go",
        input: {
          type: "object",
          properties: { mode: { type: "string" }, name: { type: "string" } },
          required: ["mode"],
          additionalProperties: false,
        },
        result: {
          type: "object",
          properties: {
            echoed: { type: "string" },
            companies: { type: "number" },
            proposedId: { type: ["string", "null"] },
            outside: { type: "string" },
            env: { type: "string" },
          },
        },
      },
    ],
    limits: { timeoutSeconds: 20, maxResultBytes: 300 },
    runtime: { kind: "artifact", sha256 },
    ...overrides,
  };
}

async function setup() {
  const organizationId = randomUUID();
  await enableApps(t.platform, organizationId, ["crm", "remote-plugins"]);
  currentOrg = organizationId;
  const owner = await createMember(t.platform, organizationId, "owner", {
    rolePermissions: reviewRoles,
  });
  const run = (principal: Principal) =>
    (action: string, input: unknown, key: string = randomUUID()) =>
      t.platform.runtime.execute(action, input, principal, key);
  const asOwner = run(owner.principal);
  const adapter = spy(t.platform.ports.get(RemotePluginRuntimePort)!);
  const work = () =>
    runRemotePluginsOnce(t.platform.runtime, organizationId, adapter, {
      gatewayUrl,
      pollMs: 25,
      resultGraceMs: 300,
    });
  type Plugin = { id: string; version: number; agentId: string; state: string };
  async function enabled(overrides: Record<string, unknown> = {}) {
    const registered = (await asOwner("remote-plugins.plugin.register", {
      manifest: manifest(overrides),
      expectedVersion: null,
    })) as Plugin;
    return (await asOwner("remote-plugins.plugin.enable", {
      id: registered.id,
      expectedVersion: registered.version,
    })) as Plugin;
  }
  type Run = { id: string; status: string; version: number; result: unknown; error: { code: string } | null };
  const start = async (pluginId: string, input: Record<string, unknown>) =>
    (await asOwner("remote-plugins.run.create", {
      pluginId,
      command: "go",
      input,
    })) as Run;
  const get = async (id: string) =>
    (await asOwner("remote-plugins.run.get", { id })) as {
      run: Run;
      receipts: { action: string; key: string }[];
    };
  return { organizationId, owner, asOwner, work, enabled, start, get };
}

const post = (secret: string, organizationId: string, name: string, args: unknown) =>
  handleMcpHttpRequest(
    new Request(`${baseURL}/api/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${secret}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
    workspace(organizationId),
    { audit: () => {} },
  );

test(
  "registration requires known, agent-callable actions the owner holds, and owner review",
  { skip },
  async () => {
    const s = await setup();
    await expectActionError(
      s.asOwner("remote-plugins.plugin.register", {
        manifest: manifest({ capabilities: { actions: ["crm.nothing.list"], events: [] } }),
        expectedVersion: null,
      }),
      "INVALID_INPUT",
      /Unknown action/,
    );
    await expectActionError(
      s.asOwner("remote-plugins.plugin.register", {
        manifest: manifest({ capabilities: { actions: ["proposals.company.force"], events: [] } }),
        expectedVersion: null,
      }),
      "INVALID_INPUT",
      /not agent-invocable/,
    );
    await expectActionError(
      s.asOwner("remote-plugins.plugin.register", {
        manifest: manifest({ capabilities: { actions: [], events: ["crm.nothing.happened"] } }),
        expectedVersion: null,
      }),
      "INVALID_INPUT",
      /Unknown event type/,
    );
    await expectActionError(
      s.asOwner("remote-plugins.plugin.register", {
        manifest: manifest({ runtime: { kind: "image", image: "example/plugin:latest" } }),
        expectedVersion: null,
      }),
      "INVALID_INPUT",
      /digest/,
    );
    // An owner whose permissions lack one declared action's permission.
    const limited: Principal = {
      ...s.owner.principal,
      permissions: s.owner.principal.permissions.filter((p) => p !== "proposal:write"),
    };
    await expectActionError(
      t.platform.runtime.execute(
        "remote-plugins.plugin.register",
        { manifest: manifest(), expectedVersion: null },
        limited,
        randomUUID(),
      ),
      "FORBIDDEN",
      /proposal:write/,
    );
    const editor = await createMember(t.platform, s.organizationId, "editor", {
      rolePermissions: { ...roles, editor: [...ownerPermissions] },
    });
    await expectActionError(
      t.platform.runtime.execute(
        "remote-plugins.plugin.register",
        { manifest: manifest(), expectedVersion: null },
        editor.principal,
        randomUUID(),
      ),
      "FORBIDDEN",
      /owners/,
    );
    // Registered plugins start disabled and cannot run until enabled.
    const registered = (await s.asOwner("remote-plugins.plugin.register", {
      manifest: manifest(),
      expectedVersion: null,
    })) as { id: string; state: string; capabilities: { action: string; permission: string }[] };
    assert.equal(registered.state, "disabled");
    assert.deepEqual(
      registered.capabilities.map((c) => [c.action, c.permission]),
      [
        ["crm.company.list", "customer:read"],
        ["proposals.company.propose", "proposal:write"],
        ["workspace.member.list", "member:read"],
      ],
    );
    await expectActionError(
      s.start(registered.id, { mode: "stdout" }),
      "INVALID_INPUT",
      /Enable/,
    );
  },
);

test(
  "a run calls declared actions through the gateway with a run-scoped credential and reports its result",
  { skip },
  async () => {
    const s = await setup();
    const plugin = await s.enabled();
    await expectActionError(
      s.start(plugin.id, { mode: 1 }),
      "INVALID_INPUT",
      /input schema/,
    );
    const queued = await s.start(plugin.id, { mode: "report", name: "Acme Remote" });
    assert.equal(queued.status, "queued");
    assert.equal(await s.work(), true);

    const { run, receipts } = await s.get(queued.id);
    assert.equal(run.status, "completed", JSON.stringify(run.error));
    const result = run.result as Record<string, unknown>;
    assert.equal(result["outside"], "FORBIDDEN");
    assert.equal(result["companies"], 0);
    // The child inherits no application configuration (macOS adds __CF_* itself).
    assert.deepEqual(
      String(result["env"]).split(",").filter((k) => !k.startsWith("__CF")),
      ["PATH"],
    );
    assert.ok(result["proposedId"]);

    // Receipts for gateway mutations carry the run ID in their actor.
    assert.deepEqual(
      receipts.map((r) => r.action).sort(),
      ["proposals.company.propose", "remote-plugins.run.complete"],
    );
    const [receipt] = await t.platform.db
      .select()
      .from(actionReceipts)
      .where(
        and(
          eq(actionReceipts.organizationId, s.organizationId),
          eq(actionReceipts.action, "proposals.company.propose"),
        ),
      );
    assert.deepEqual(receipt!.actor, {
      kind: "agent",
      id: plugin.agentId,
      runId: queued.id,
    });

    // The credential's scope is the intersection: `member:read` was held at
    // review but the owner's current role does not grant it.
    const [row] = await t.platform.db
      .select()
      .from(runCredentials)
      .where(eq(runCredentials.runId, queued.id));
    assert.deepEqual(row!.permissions, [
      "customer:read",
      "proposal:write",
      "remote-plugins:report",
    ]);
    assert.deepEqual(row!.actions, [
      "crm.company.list",
      "proposals.company.propose",
      "remote-plugins.run.complete",
    ]);
    // Completion ended the lease: the credential is revoked and its hash erased.
    assert.ok(row!.revokedAt);
    assert.equal(row!.secretHash, null);
    const secret = credentials.at(-1)!;
    assert.ok(!JSON.stringify(row).includes(secret));
    assert.equal(
      await authenticateRunCredential(t.platform.db, s.organizationId, secret),
      null,
    );
    const rejected = await post(secret, s.organizationId, "crm.company.list", { limit: 1 });
    assert.equal(rejected.status, 401);
    // No receipt, event or run row holds the plaintext.
    const stored = await t.platform.db.execute(
      `select (select json_agg(r) from action_receipts r where organization_id = '${s.organizationId}') as receipts,
              (select json_agg(o) from outbox o where organization_id = '${s.organizationId}') as events,
              (select json_agg(x) from remote_plugin_runs x where organization_id = '${s.organizationId}') as runs`,
    );
    assert.ok(!JSON.stringify(stored).includes(secret));
  },
);

test(
  "results printed on stdout are validated against the command schema and size limit",
  { skip },
  async () => {
    const s = await setup();
    const plugin = await s.enabled();
    const outcomes: Record<string, [string, string | null]> = {
      stdout: ["completed", null],
      invalid: ["failed", "INVALID_RESULT"],
      big: ["failed", "RESULT_TOO_LARGE"],
      fail: ["failed", "UPSTREAM"],
      exit: ["uncertain", "RUNTIME_FAILED"],
    };
    for (const [mode, [status, code]] of Object.entries(outcomes)) {
      const queued = await s.start(plugin.id, { mode, name: "echo" });
      assert.equal(await s.work(), true);
      const { run } = await s.get(queued.id);
      assert.equal(run.status, status, `${mode}: ${JSON.stringify(run.error)}`);
      assert.equal(run.error?.code ?? null, code, mode);
      if (mode === "stdout") assert.deepEqual(run.result, { echoed: "echo" });
      else assert.equal(run.result, null);
    }
  },
);

test(
  "a timeout leaves the run uncertain; reconciliation needs the expected version and never retries on its own",
  { skip },
  async () => {
    const s = await setup();
    const plugin = await s.enabled({ limits: { timeoutSeconds: 1, maxResultBytes: 300 } });
    const queued = await s.start(plugin.id, { mode: "sleep" });
    assert.equal(await s.work(), true);
    let { run } = await s.get(queued.id);
    assert.equal(run.status, "uncertain");
    assert.equal(run.error?.code, "TIMEOUT");
    // The credential died with the lease.
    assert.equal((await post(credentials.at(-1)!, s.organizationId, "crm.company.list", {})).status, 401);
    // Nothing is retried automatically.
    assert.equal(await s.work(), false);

    await expectActionError(
      s.asOwner("remote-plugins.run.reconcile", {
        id: run.id,
        expectedVersion: run.version - 1,
        resolution: "retry",
      }),
      "CONFLICT",
    );
    // An explicit retry queues another attempt of the same run.
    run = (await s.asOwner("remote-plugins.run.reconcile", {
      id: run.id,
      expectedVersion: run.version,
      resolution: "retry",
    })) as typeof run;
    assert.equal(run.status, "queued");
    assert.equal(await s.work(), true);
    run = (await s.get(queued.id)).run;
    assert.equal(run.status, "uncertain");
    assert.equal((run as unknown as { attempts: number }).attempts, 2);
    run = (await s.asOwner("remote-plugins.run.reconcile", {
      id: run.id,
      expectedVersion: run.version,
      resolution: "failed",
    })) as typeof run;
    assert.equal(run.status, "failed");
    await expectActionError(
      s.asOwner("remote-plugins.run.reconcile", {
        id: run.id,
        expectedVersion: run.version,
        resolution: "retry",
      }),
      "CONFLICT",
      /uncertain/,
    );
  },
);

test(
  "cancellation and disabling revoke the run credential while the process runs",
  { skip },
  async () => {
    const s = await setup();
    const plugin = await s.enabled();
    const queued = await s.start(plugin.id, { mode: "sleep" });
    const before = credentials.length;
    const working = s.work();
    // Wait until the run is running and its credential works.
    let detail = await s.get(queued.id);
    while (detail.run.status !== "running") {
      await new Promise((resolve) => setTimeout(resolve, 25));
      detail = await s.get(queued.id);
    }
    const secret = credentials[before]!;
    assert.equal((await post(secret, s.organizationId, "crm.company.list", {})).status, 200);
    // A run credential cannot reach another workspace.
    assert.equal((await post(secret, randomUUID(), "crm.company.list", {})).status, 401);
    await s.asOwner("remote-plugins.run.cancel", {
      id: queued.id,
      expectedVersion: detail.run.version,
    });
    assert.equal((await post(secret, s.organizationId, "crm.company.list", {})).status, 401);
    assert.equal(await working, true);
    assert.equal((await s.get(queued.id)).run.status, "cancelled");

    // Disabling the plugin disables its identity, so a live credential stops working too.
    const second = await s.start(plugin.id, { mode: "sleep" });
    const working2 = s.work();
    detail = await s.get(second.id);
    while (detail.run.status !== "running") {
      await new Promise((resolve) => setTimeout(resolve, 25));
      detail = await s.get(second.id);
    }
    const secret2 = credentials.at(-1)!;
    assert.equal((await post(secret2, s.organizationId, "crm.company.list", {})).status, 200);
    const current = (await s.asOwner("remote-plugins.overview.get", {})) as {
      plugins: { id: string; version: number }[];
    };
    const p = current.plugins.find((x) => x.id === plugin.id)!;
    await s.asOwner("remote-plugins.plugin.disable", { id: p.id, expectedVersion: p.version });
    assert.equal((await post(secret2, s.organizationId, "crm.company.list", {})).status, 401);
    detail = await s.get(second.id);
    await s.asOwner("remote-plugins.run.cancel", {
      id: second.id,
      expectedVersion: detail.run.version,
    });
    assert.equal(await working2, true);
  },
);

test("runs and plugins are isolated per workspace", { skip }, async () => {
  const a = await setup();
  const plugin = await a.enabled();
  const queued = await a.start(plugin.id, { mode: "stdout", name: "a" });
  const b = await setup();
  await expectActionError(b.get(queued.id), "NOT_FOUND");
  await expectActionError(
    b.start(plugin.id, { mode: "stdout" }),
    "NOT_FOUND",
  );
  const overview = (await b.asOwner("remote-plugins.overview.get", {})) as {
    plugins: unknown[];
    runtime: { adapter: string; isolated: boolean };
  };
  assert.deepEqual(overview.plugins, []);
  assert.deepEqual(overview.runtime, { adapter: "local-subprocess", isolated: false });
  // B's worker never claims A's run.
  assert.equal(await b.work(), false);
  // A run's own completion cannot be reported by an ordinary principal.
  await expectActionError(
    a.asOwner("remote-plugins.run.complete", {
      protocolVersion: 1,
      runId: queued.id,
      status: "completed",
      result: {},
    }),
    "FORBIDDEN",
  );
});
