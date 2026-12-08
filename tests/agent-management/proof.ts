import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createRequire } from "node:module";
import {
  AgentConnection, AgentOperations, AgentRun,
  DocumentRecord, DocumentSpace,
  AnthropicManagedAgentProviderPort, PLUGIN_API_VERSION,
} from "../../packages/contracts/src/index.ts";
import type { Principal, ServerPlugin } from "../../packages/core/src/index.ts";
import {
  corePlugins, createPlatform, defineServerHost,
} from "../../packages/host/src/server/index.ts";
import { runBackupCli } from "../../packages/host/src/cli/index.ts";
import {
  createMember, call, defaultRolePermissions,
} from "../../packages/testing/src/index.ts";
import { serverPlugin as projects } from "../../modules/projects/src/server.ts";
import { serverPlugin as documents } from "../../modules/documents/src/server.ts";
import { serverPlugin as messaging } from "../../modules/messaging/src/server.ts";
import { createAgentsServerPlugin } from "../../modules/agents/src/server.ts";
import { events as agentEvents } from "../../modules/agents/src/index.ts";
import { events as projectEvents } from "../../modules/projects/src/index.ts";
import { runAgentRunOnce, runManagedAgentOnce } from "../../modules/agents/src/worker.ts";
import {
  credentialKey, openCredential,
} from "../../modules/agents/src/credentials.ts";

// Resolve the existing web workspace dependency rather than adding a proof-only
// package or copying this fixture into another workspace.
const { sql } = createRequire(new URL("../../apps/web/package.json", import.meta.url))("drizzle-orm");
const url = process.env["DATABASE_URL"]!;
const directory = process.env["AGENT_PROOF_DIRECTORY"]!;
const key = process.env["AGENT_PROOF_KEY"]!;
const secret = process.env["AGENT_PROOF_SECRET"]!;
const archive = join(directory, "backup");
const stateFile = join(directory, "state.json");
const docTitle = "Approved restore playbook";
const docBody = "Confirm ownership with the responsible person.";
let validationCalls = 0, providerCalls = 0, failProvider = false;
const provider: ServerPlugin = {
  manifest: {
    name: "agent-restore-proof", version: "1.0.0",
    apiVersion: `^${PLUGIN_API_VERSION}`, description: "Deterministic restore acceptance adapter",
    entities: [], actions: [], permissions: [], publishes: [], subscribes: [],
    provides: [AnthropicManagedAgentProviderPort.key],
  },
  install({ ports }) {
    ports.provide("agent-restore-proof", AnthropicManagedAgentProviderPort, {
      async validate({ apiKey, model }) {
        assert.equal(apiKey, secret);
        assert.equal(model, "restore-model");
        validationCalls++;
      },
    });
  },
};
const providerFetcher: typeof fetch = async (requestUrl, init) => {
  assert.equal(String(requestUrl), "https://api.anthropic.com/v1/messages");
  const headers = new Headers(init?.headers);
  assert.equal(headers.get("x-api-key"), secret);
  providerCalls++;
  if (failProvider) throw new Error("Simulated uncertain remote outcome");
  const body = JSON.parse(String(init?.body ?? "{}")) as {
    messages?: Array<{ role: string; content: unknown }>;
  };
  const last = body.messages?.at(-1);
  const hasToolResult =
    last?.role === "user" &&
    Array.isArray(last.content) &&
    last.content.some((b) => (b as { type?: string }).type === "tool_result");
  if (!hasToolResult) {
    const spaceMatch = JSON.stringify(body).match(/spaceId=([0-9a-f-]{36})/i);
    assert.ok(spaceMatch?.[1], "spaceId must be present in promptContext");
    return Response.json({
      content: [
        {
          type: "tool_use",
          id: `toolu_${randomUUID().slice(0, 8)}`,
          name: "documents__document__create",
          input: { spaceId: spaceMatch[1], title: docTitle, body: docBody },
        },
      ],
      usage: { input_tokens: 120, output_tokens: 35 },
    });
  }
  return Response.json({
    content: [{ type: "text", text: "Created the private restore document." }],
    usage: { input_tokens: 60, output_tokens: 15 },
  });
};
function composition(encryptionKey?: string) {
  const plugins = [
    ...corePlugins, projects, documents, messaging,
    createAgentsServerPlugin({
      ...(encryptionKey ? { encryptionKey } : {}),
      fetcher: providerFetcher,
    }),
    provider,
  ];
  return defineServerHost({
    plugins,
    rolePermissions: defaultRolePermissions(plugins.map(plugin => plugin.manifest)),
  });
}
const host = composition(key);
const options = {
  enabledModules: ["projects", "documents", "agents", "team"],
  events: [...projectEvents, ...agentEvents],
};
const platform = createPlatform(url, host.plugins);
type Snapshot = {
  columns: unknown[];
  constraints: unknown[];
  indexes: unknown[];
  tables: Record<string, unknown[]>;
};
type State = {
  organizationId: string;
  owner: Principal;
  viewer: Principal;
  connection: ReturnType<typeof AgentConnection.parse>;
  appliedSpaceId: string;
  appliedDocumentId: string;
  appliedRun: ReturnType<typeof AgentRun.parse>;
  triggerInput: { agentId: string; triggerKind: "manual"; promptContext: string };
  triggerKey: string;
  uncertainSpaceId: string;
  uncertainAgentId: string;
  uncertainRun: ReturnType<typeof AgentRun.parse>;
  snapshot: Snapshot;
};
async function snapshot(): Promise<Snapshot> {
  const names = await platform.db.execute(sql`
    select table_schema, table_name from information_schema.tables
    where table_type = 'BASE TABLE'
      and table_schema not in ('pg_catalog', 'information_schema')
    order by table_schema, table_name`);
  const columns = await platform.db.execute(sql`
    select table_schema, table_name, column_name,
      row_number() over (partition by table_schema, table_name order by ordinal_position)::int as ordinal_position,
      data_type, is_nullable, column_default
    from information_schema.columns
    where table_schema not in ('pg_catalog', 'information_schema')
    order by table_schema, table_name, ordinal_position`);
  const tables: Record<string, unknown[]> = {};
  for (const table of names) {
    const schema = String(table["table_schema"]), name = String(table["table_name"]);
    tables[`${schema}.${name}`] = Array.from(await platform.db.execute(sql`
      select to_jsonb(t) as row from ${sql.identifier(schema)}.${sql.identifier(name)} t
      order by to_jsonb(t)::text`)).map((row) => row["row"]);
  }
  const constraints = await platform.db.execute(sql`
    select n.nspname as schema, c.relname as relation, k.conname as name,
      pg_get_constraintdef(k.oid) as definition
    from pg_constraint k
      join pg_class c on c.oid = k.conrelid
      join pg_namespace n on n.oid = c.relnamespace
    where n.nspname not in ('pg_catalog', 'information_schema')
    order by n.nspname, c.relname, k.conname`);
  const indexes = await platform.db.execute(sql`
    select schemaname, tablename, indexname, indexdef from pg_indexes
    where schemaname not in ('pg_catalog', 'information_schema')
    order by schemaname, tablename, indexname`);
  return {
    columns: Array.from(columns),
    constraints: Array.from(constraints),
    indexes: Array.from(indexes),
    tables,
  };
}
function operations(principal: Principal) {
  return platform.runtime.execute("agents.operations.get", {}, principal).then(AgentOperations.parse);
}
async function validate(
  principal: Principal,
  connection: State["connection"],
) {
  const execute = call(platform, principal);
  await execute("agents.connection.validate", {
    id: connection.id, expectedVersion: connection.version,
  });
  assert.equal(await runManagedAgentOnce(platform, principal.organizationId, key), true);
  assert.equal((await operations(principal)).connections[0]!.status, "validated");
}
async function checkPrivateScopes(state: State) {
  const document = await platform.runtime.execute("documents.document.get", {
    id: state.appliedDocumentId,
  }, state.owner);
  assert.equal((document as { body: string }).body, docBody);
  for (const [action, input] of [
    ["documents.document.get", { id: state.appliedDocumentId }],
    ["agents.run.get", { runId: state.appliedRun.id }],
    ["agents.operations.get", {}],
  ] as const) {
    await assert.rejects(platform.runtime.execute(action, input, state.viewer));
  }
}

try {
  if (process.argv[2] === "seed-export") {
    await platform.migrate();
    const organizationId = randomUUID();
    const owner = await createMember(platform, organizationId, "owner");
    const viewer = await createMember(platform, organizationId, "viewer");
    const execute = call(platform, owner.principal);
    let connection = AgentConnection.parse(await execute("agents.connection.save", {
      id: null, expectedVersion: null, name: "Restore connection", provider: "anthropic", apiKey: secret,
      models: [{ id: "restore-model", inputMicroUsdPerMillion: 2_000_000, outputMicroUsdPerMillion: 4_000_000 }],
    }));
    connection = AgentConnection.parse(await execute("agents.connection.save", {
      id: connection.id, expectedVersion: connection.version, name: "Renamed restore connection", provider: "anthropic",
      models: connection.models,
    }));
    await validate(owner.principal, connection);
    await execute("agents.budget.configure", { monthlyMicroUsd: 10_000_000, maxConcurrent: 2, expectedVersion: null });
    await execute("agents.budget.configure", { monthlyMicroUsd: 20_000_000, maxConcurrent: 2, expectedVersion: 1 });
    async function configureAgent(slug: string, name: string) {
      const space = DocumentSpace.parse(await execute("documents.space.create", { name, visibility: "private" }));
      const agentId = `agent:${slug}`;
      const registered = (await execute("workspace.agent.register", {
        agentId,
        name,
        responsibleUserId: owner.userId,
      })) as { version: number };
      await execute("workspace.agent.setGrants", {
        agentId,
        expectedVersion: registered.version,
        grants: {
          projects: [],
          channels: [],
          documentSpaces: [{ id: space.id, access: "write" }],
          briefs: false,
        },
      });
      await execute("agents.profile.save", {
        agentId,
        runnerKind: "builtin",
        connectionId: connection.id,
        model: "restore-model",
        systemInstructions: "Create a document in the granted space.",
        triggers: [],
        permissions: ["documents:read", "documents:write"],
        allowedActions: ["documents.space.access", "documents.document.create"],
        monthlyMicroUsdCap: 5_000_000,
        maxConcurrentRuns: 1,
        maxRunsPerHour: 10,
        maxActionsPerRun: 5,
        maxActionsPerHour: 50,
      });
      return { agentId, spaceId: space.id };
    }
    const appliedTarget = await configureAgent("applied-restore", "Applied private agent");
    const triggerInput = {
      agentId: appliedTarget.agentId,
      triggerKind: "manual" as const,
      promptContext: `Create document in spaceId=${appliedTarget.spaceId}`,
    };
    const triggerKey = randomUUID();
    const appliedQueued = AgentRun.parse(await execute("agents.run.trigger", triggerInput, triggerKey));
    assert.equal(await runAgentRunOnce(platform, organizationId), true);
    const appliedRun = AgentRun.parse(await execute("agents.run.get", { runId: appliedQueued.id }));
    assert.equal(appliedRun.status, "completed");
    assert.ok((appliedRun.costMicroUsd ?? 0) > 0);
    const docs = (await execute("documents.document.list", { spaceId: appliedTarget.spaceId })) as Array<ReturnType<typeof DocumentRecord.parse>>;
    assert.equal(docs.length, 1);
    const appliedDocumentId = docs[0]!.id;

    failProvider = true;
    const uncertainTarget = await configureAgent("uncertain-restore", "Uncertain private agent");
    const uncertainQueued = AgentRun.parse(await execute("agents.run.trigger", {
      agentId: uncertainTarget.agentId,
      triggerKind: "manual",
      promptContext: `Create document in spaceId=${uncertainTarget.spaceId}`,
    }));
    assert.equal(await runAgentRunOnce(platform, organizationId), true);
    const uncertainRun = AgentRun.parse(await execute("agents.run.get", { runId: uncertainQueued.id }));
    assert.equal(uncertainRun.status, "uncertain");
    // The archive includes old uncertainty; elapsed leases must never resubmit it.
    await platform.db.execute(sql`update agents_attempts
      set lease_expires_at = '2000-01-01T00:00:00.000Z'
      where organization_id = ${organizationId} and run_id = ${uncertainRun.id}`);
    const state: State = {
      organizationId,
      owner: owner.principal,
      viewer: viewer.principal,
      connection,
      appliedSpaceId: appliedTarget.spaceId,
      appliedDocumentId,
      appliedRun,
      triggerInput,
      triggerKey,
      uncertainSpaceId: uncertainTarget.spaceId,
      uncertainAgentId: uncertainTarget.agentId,
      uncertainRun,
      snapshot: await snapshot(),
    };
    assert.doesNotMatch(JSON.stringify(state.snapshot), new RegExp(secret));
    await checkPrivateScopes(state);
    await writeFile(stateFile, JSON.stringify(state), { mode: 0o600 });
    await runBackupCli(host, options, ["export", archive, process.env["AGENT_PROOF_SOURCE"]!]);
    assert.equal(validationCalls, 1);
    assert.equal(providerCalls, 3);
  } else if (process.argv[2] === "restore-verify") {
    const state = JSON.parse(await readFile(stateFile, "utf8")) as State;
    await runBackupCli(host, options, ["restore", archive]);
    // Includes migration journals, ciphertext, versions, receipts, private grants,
    // outbox state, all managed rows, and the actual approved artifacts.
    assert.deepEqual(await snapshot(), state.snapshot);
    await checkPrivateScopes(state);
    const execute = call(platform, state.owner);
    const replayed = AgentRun.parse(await execute("agents.run.trigger", state.triggerInput, state.triggerKey));
    assert.equal(replayed.id, state.appliedRun.id);
    const before = await operations(state.owner);
    const uncertain = before.attempts.find(attempt => attempt.runId === state.uncertainRun.id)!;
    assert.equal(uncertain.status, "uncertain");
    assert.ok(before.heldMicroUsd > 0);
    assert.equal(await runAgentRunOnce(platform, state.organizationId), false);
    assert.equal(providerCalls, 0);
    const encrypted = await platform.db.execute(sql`select encrypted_key from agents_connections where organization_id = ${state.organizationId} and id = ${state.connection.id}`);
    assert.equal(openCredential(String(encrypted[0]!["encrypted_key"]), credentialKey(key), state.organizationId, state.connection.id, state.connection.version), secret);
    const wrongKey = randomBytes(32).toString("base64");
    assert.throws(() => openCredential(String(encrypted[0]!["encrypted_key"]), credentialKey(wrongKey), state.organizationId, state.connection.id, state.connection.version));
    assert.throws(() => credentialKey(""));
    const absent = createPlatform(url, composition().plugins);
    try {
      assert.equal(AgentOperations.parse(await absent.runtime.execute("agents.operations.get", {}, state.owner)).configured, false);
      await assert.rejects(call(absent, state.owner)("agents.connection.save", {
        id: state.connection.id, expectedVersion: state.connection.version,
        name: state.connection.name, provider: state.connection.provider, models: state.connection.models,
      }), /encryption is not configured/);
    } finally { await absent.close(); }
    const wrong = createPlatform(url, composition(wrongKey).plugins);
    try {
      await call(wrong, state.owner)("agents.connection.validate", { id: state.connection.id, expectedVersion: state.connection.version });
      await runManagedAgentOnce(wrong, state.organizationId, wrongKey);
      assert.equal(AgentOperations.parse(await wrong.runtime.execute("agents.operations.get", {}, state.owner)).connections[0]!.status, "invalid");
      assert.equal(validationCalls, 0);
    } finally { await wrong.close(); }
    await validate(state.owner, state.connection);
    assert.equal(validationCalls, 1);
    await execute("agents.attempt.reconcile", { id: uncertain.id, expectedVersion: uncertain.version,
      inputTokens: 0, outputTokens: 0, costMicroUsd: 0 });
    assert.equal((await operations(state.owner)).heldMicroUsd, 0);
    const retried = AgentRun.parse(await execute("agents.run.trigger", {
      agentId: state.uncertainAgentId,
      triggerKind: "manual",
      promptContext: `Create document in spaceId=${state.uncertainSpaceId}`,
    }));
    assert.equal(await runAgentRunOnce(platform, state.organizationId), true);
    assert.equal(providerCalls, 2);
    const resumed = AgentRun.parse(await execute("agents.run.get", { runId: retried.id }));
    assert.equal(resumed.status, "completed");
    const docs = (await execute("documents.document.list", { spaceId: state.uncertainSpaceId })) as Array<ReturnType<typeof DocumentRecord.parse>>;
    assert.equal(docs.length, 1);
    console.log("PASS: exact restored state, receipt replay, private denials, deployment-key recovery, no automatic resubmission, and explicit reconciliation/retry");
  } else throw new Error("Unknown agent-management proof phase");
} finally {
  await platform.close();
}
