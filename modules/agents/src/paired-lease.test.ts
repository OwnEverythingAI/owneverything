import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { getTableName, type Table } from "drizzle-orm";
import {
  ActionError,
  ActionRegistry,
  ActionRuntime,
  InMemoryEventBus,
  PluginRegistry,
  PortRegistry,
  managedAgents,
  type Db,
  type Principal,
} from "@owneverything/core";
import { manifest } from "./index.ts";
import { installRunActions } from "./runs.ts";
import { attempts, runs } from "./schema.ts";

interface StubState {
  role: "owner" | "editor" | "viewer" | null;
  run: {
    id: string;
    organizationId: string;
    agentId: string;
    executionTarget: "cloud" | "paired_desktop";
    status: string;
    leaseToken: string | null;
    leaseExpiresAt: string | null;
    updatedAt: string;
  } | null;
  agent: {
    organizationId: string;
    agentId: string;
    kind: "registered" | "builtin";
    ownerUserId: string | null;
  } | null;
  attempts: Array<{
    id: string;
    organizationId: string;
    runId: string;
    status: "reserved" | "settled" | "uncertain" | "reconciled";
    leaseExpiresAt: string;
    updatedAt: string;
  }>;
}

function queryResult(rows: unknown[]) {
  const chain = {
    where: () => chain,
    limit: () => Promise.resolve(rows),
    for: () => Promise.resolve(rows),
    then: (
      resolve: (value: unknown[]) => unknown,
      reject?: (reason: unknown) => unknown,
    ) => Promise.resolve(rows).then(resolve, reject),
  };
  return chain;
}

function makeStubDb(state: StubState): Db {
  const insertResult = () => {
    const chain = {
      onConflictDoNothing: () => Promise.resolve([]),
      returning: () => Promise.resolve([]),
      then: (
        resolve: (value: unknown[]) => unknown,
        reject?: (reason: unknown) => unknown,
      ) => Promise.resolve([]).then(resolve, reject),
    };
    return chain;
  };

  const tx = {
    select: () => ({
      from: (table: unknown) => {
        if (table === runs) {
          return queryResult(state.run ? [state.run] : []);
        }
        if (table === managedAgents) {
          return queryResult(state.agent ? [state.agent] : []);
        }
        if (getTableName(table as Table) === "memberships") {
          return queryResult(state.role ? [{ role: state.role }] : []);
        }
        if (getTableName(table as Table) === "workspace_apps") {
          return queryResult([{ enabled: true }]);
        }
        return queryResult([]);
      },
    }),
    update: (table: unknown) => ({
      set: (values: Record<string, unknown>) => ({
        where: () => {
          if (table === runs && state.run) {
            if (typeof values["leaseExpiresAt"] === "string") {
              state.run.leaseExpiresAt = values["leaseExpiresAt"];
            }
            if (typeof values["updatedAt"] === "string") {
              state.run.updatedAt = values["updatedAt"];
            }
          }
          if (table === attempts && state.run) {
            for (const a of state.attempts) {
              if (a.runId === state.run.id && a.status === "reserved") {
                if (typeof values["leaseExpiresAt"] === "string") {
                  a.leaseExpiresAt = values["leaseExpiresAt"];
                }
                if (typeof values["updatedAt"] === "string") {
                  a.updatedAt = values["updatedAt"];
                }
              }
            }
          }
          return Promise.resolve([]);
        },
      }),
    }),
    insert: () => ({
      values: () => insertResult(),
    }),
    execute: () => Promise.resolve([]),
  };

  return {
    select: () => ({
      from: (table: unknown) => {
        if (getTableName(table as Table) === "workspace_apps") {
          return queryResult([{ enabled: true }]);
        }
        return queryResult([]);
      },
    }),
    transaction: async <T>(fn: (executor: typeof tx) => Promise<T>) => fn(tx),
    insert: () => ({
      values: () => insertResult(),
    }),
  } as unknown as Db;
}

function buildAgentsRuntime(state: StubState) {
  const db = makeStubDb(state);
  const plugins = new PluginRegistry();
  plugins.register(manifest);
  const actions = new ActionRegistry(plugins);
  const bus = new InMemoryEventBus();
  const ports = new PortRegistry(plugins);
  const runtime = new ActionRuntime(db, actions, bus, ports);
  installRunActions(actions, bus, ports, {});
  return { actions, runtime };
}

test("agents.paired.renewRunLease extends run and active reserved attempt leases and enforces ownership, token, status, and callable boundaries", async () => {
  const organizationId = "org-agent-lease";
  const runId = randomUUID();
  const leaseToken = randomUUID();
  const ownerId = "user-editor-1";

  const initialExpiry = new Date(Date.now() + 60_000).toISOString();
  const state: StubState = {
    role: "editor",
    run: {
      id: runId,
      organizationId,
      agentId: "agent:paired-1",
      executionTarget: "paired_desktop",
      status: "running",
      leaseToken,
      leaseExpiresAt: initialExpiry,
      updatedAt: "2020-01-01T00:00:00.000Z",
    },
    agent: {
      organizationId,
      agentId: "agent:paired-1",
      kind: "registered",
      ownerUserId: ownerId,
    },
    attempts: [
      {
        id: randomUUID(),
        organizationId,
        runId,
        status: "reserved",
        leaseExpiresAt: initialExpiry,
        updatedAt: "2020-01-01T00:00:00.000Z",
      },
      {
        id: randomUUID(),
        organizationId,
        runId,
        status: "settled",
        leaseExpiresAt: "2020-01-01T00:00:00.000Z",
        updatedAt: "2020-01-01T00:00:00.000Z",
      },
    ],
  };

  const { actions, runtime } = buildAgentsRuntime(state);
  const def = actions.get("agents.paired.renewRunLease");
  assert.equal(def.mutation, true);
  assert.equal(def.riskTier, "internal_write");
  assert.equal(def.personalAiCallable, true);
  assert.equal(def.agentInvocable, false);
  assert.equal(def.permission, "agents:paired");

  const editorPrincipal: Principal = {
    organizationId,
    actor: { kind: "user", id: ownerId },
    permissions: ["agents:paired"],
  };

  // 1. Extends leaseExpiresAt on runs and reserved attempts (leaving settled attempts untouched).
  const beforeMs = Date.now();
  const renewed = (await runtime.execute(
    "agents.paired.renewRunLease",
    { runId, leaseToken, leaseSeconds: 180 },
    editorPrincipal,
    randomUUID(),
  )) as { runId: string; leaseExpiresAt: string };
  assert.equal(renewed.runId, runId);
  const expiryMs = Date.parse(renewed.leaseExpiresAt);
  assert.ok(expiryMs >= beforeMs + 175_000 && expiryMs <= Date.now() + 185_000);
  assert.equal(state.run!.leaseExpiresAt, renewed.leaseExpiresAt);
  assert.equal(state.attempts[0]!.leaseExpiresAt, renewed.leaseExpiresAt);
  assert.equal(state.attempts[1]!.leaseExpiresAt, "2020-01-01T00:00:00.000Z");

  // 2. Succeeds for oe_user_ Personal AI Connection caller on active lease.
  const renewedPersonalAi = (await runtime.execute(
    "agents.paired.renewRunLease",
    { runId, leaseToken, leaseSeconds: 90 },
    {
      organizationId,
      actor: {
        kind: "user",
        id: ownerId,
        personalAi: { tokenId: "tok-1", name: "Paired Desktop", authMethod: "token" },
      },
      permissions: ["agents:paired"],
    },
    randomUUID(),
  )) as { runId: string; leaseExpiresAt: string };
  assert.equal(renewedPersonalAi.runId, runId);
  assert.equal(state.run!.leaseExpiresAt, renewedPersonalAi.leaseExpiresAt);
  assert.equal(state.attempts[0]!.leaseExpiresAt, renewedPersonalAi.leaseExpiresAt);

  // 3. Rejects already-expired lease with CONFLICT (prevents reviving expired lease).
  const activeExpiry = state.run!.leaseExpiresAt;
  state.run!.leaseExpiresAt = new Date(Date.now() - 1_000).toISOString();
  await assert.rejects(
    runtime.execute(
      "agents.paired.renewRunLease",
      { runId, leaseToken, leaseSeconds: 60 },
      {
        organizationId,
        actor: {
          kind: "user",
          id: ownerId,
          personalAi: { tokenId: "tok-1", name: "Paired Desktop", authMethod: "token" },
        },
        permissions: ["agents:paired"],
      },
      randomUUID(),
    ),
    (err: unknown) =>
      err instanceof ActionError &&
      err.code === "CONFLICT" &&
      /Lease has already expired/.test(err.message),
  );
  state.run!.leaseExpiresAt = activeExpiry;

  // 3. Rejects mismatched leaseToken with CONFLICT.
  await assert.rejects(
    runtime.execute(
      "agents.paired.renewRunLease",
      { runId, leaseToken: randomUUID(), leaseSeconds: 60 },
      editorPrincipal,
      randomUUID(),
    ),
    (err: unknown) => err instanceof ActionError && err.code === "CONFLICT",
  );

  // 4. Rejects non-running status with CONFLICT.
  state.run!.status = "completed";
  await assert.rejects(
    runtime.execute(
      "agents.paired.renewRunLease",
      { runId, leaseToken, leaseSeconds: 60 },
      editorPrincipal,
      randomUUID(),
    ),
    (err: unknown) => err instanceof ActionError && err.code === "CONFLICT",
  );
  state.run!.status = "running";

  // 5. Rejects non-paired_desktop executionTarget with FORBIDDEN.
  state.run!.executionTarget = "cloud";
  await assert.rejects(
    runtime.execute(
      "agents.paired.renewRunLease",
      { runId, leaseToken, leaseSeconds: 60 },
      editorPrincipal,
      randomUUID(),
    ),
    (err: unknown) => err instanceof ActionError && err.code === "FORBIDDEN",
  );
  state.run!.executionTarget = "paired_desktop";

  // 6. Rejects non-owner with FORBIDDEN.
  await assert.rejects(
    runtime.execute(
      "agents.paired.renewRunLease",
      { runId, leaseToken, leaseSeconds: 60 },
      {
        organizationId,
        actor: { kind: "user", id: "user-other" },
        permissions: ["agents:paired"],
      },
      randomUUID(),
    ),
    (err: unknown) => err instanceof ActionError && err.code === "FORBIDDEN",
  );

  // 7. Missing run returns NOT_FOUND.
  state.run = null;
  await assert.rejects(
    runtime.execute(
      "agents.paired.renewRunLease",
      { runId, leaseToken, leaseSeconds: 60 },
      editorPrincipal,
      randomUUID(),
    ),
    (err: unknown) => err instanceof ActionError && err.code === "NOT_FOUND",
  );
});
