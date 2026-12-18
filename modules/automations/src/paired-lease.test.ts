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
  type Db,
  type Principal,
} from "@owneverything/core";
import { manifest } from "./index.ts";
import { installScheduledJobActions } from "./schedules.ts";
import { scheduledJobs, scheduledRuns } from "./schema.ts";

interface StubState {
  role: "owner" | "editor" | "viewer" | null;
  run: {
    id: string;
    organizationId: string;
    scheduleId: string;
    status: string;
    leaseToken: string | null;
    leaseExpiresAt: string | null;
    updatedAt: string;
  } | null;
  job: {
    id: string;
    organizationId: string;
    executionTarget: "cloud" | "paired_desktop";
    ownerUserId: string | null;
  } | null;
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
        if (table === scheduledRuns) {
          return queryResult(state.run ? [state.run] : []);
        }
        if (table === scheduledJobs) {
          return queryResult(state.job ? [state.job] : []);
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
          if (table === scheduledRuns && state.run) {
            if (typeof values["leaseExpiresAt"] === "string") {
              state.run.leaseExpiresAt = values["leaseExpiresAt"];
            }
            if (typeof values["updatedAt"] === "string") {
              state.run.updatedAt = values["updatedAt"];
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

function buildAutomationsRuntime(state: StubState) {
  const db = makeStubDb(state);
  const plugins = new PluginRegistry();
  plugins.register(manifest);
  const actions = new ActionRegistry(plugins);
  const runtime = new ActionRuntime(
    db,
    actions,
    new InMemoryEventBus(),
    new PortRegistry(plugins),
  );
  installScheduledJobActions({ actions });
  return { actions, runtime };
}

test("automations.schedule.renewPairedLease validates contract, extends running lease, and enforces leaseToken/status/ownership/callable boundaries", async () => {
  const organizationId = "org-lease-auto";
  const scheduleId = randomUUID();
  const scheduleRunId = randomUUID();
  const leaseToken = randomUUID();
  const ownerId = "user-owner-1";

  const initialExpiry = new Date(Date.now() + 60_000).toISOString();
  const state: StubState = {
    role: "owner",
    run: {
      id: scheduleRunId,
      organizationId,
      scheduleId,
      status: "running",
      leaseToken,
      leaseExpiresAt: initialExpiry,
      updatedAt: "2020-01-01T00:00:00.000Z",
    },
    job: {
      id: scheduleId,
      organizationId,
      executionTarget: "paired_desktop",
      ownerUserId: ownerId,
    },
  };

  const { actions, runtime } = buildAutomationsRuntime(state);
  const def = actions.get("automations.schedule.renewPairedLease");
  assert.equal(def.mutation, true);
  assert.equal(def.riskTier, "internal_write");
  assert.equal(def.personalAiCallable, true);
  assert.equal(def.agentInvocable, false);
  assert.equal(def.permission, "automations:paired");

  const ownerPrincipal: Principal = {
    organizationId,
    actor: { kind: "user", id: ownerId },
    permissions: ["automations:paired"],
  };

  // 1. Renew via scheduleRunId extends leaseExpiresAt and returns { scheduleRunId, leaseExpiresAt }.
  const beforeMs = Date.now();
  const renewed = (await runtime.execute(
    "automations.schedule.renewPairedLease",
    { scheduleRunId, leaseToken, leaseSeconds: 120 },
    ownerPrincipal,
    randomUUID(),
  )) as { scheduleRunId: string; leaseExpiresAt: string };
  assert.equal(renewed.scheduleRunId, scheduleRunId);
  const parsedExpiry = Date.parse(renewed.leaseExpiresAt);
  assert.ok(
    parsedExpiry >= beforeMs + 115_000 && parsedExpiry <= Date.now() + 125_000,
  );
  assert.equal(state.run!.leaseExpiresAt, renewed.leaseExpiresAt);

  // 2. Also accepts runId alias (used by desktop sidecar runner).
  const renewedViaRunId = (await runtime.execute(
    "automations.schedule.renewPairedLease",
    { runId: scheduleRunId, leaseToken, leaseSeconds: 60 },
    ownerPrincipal,
    randomUUID(),
  )) as { scheduleRunId: string; leaseExpiresAt: string };
  assert.equal(renewedViaRunId.scheduleRunId, scheduleRunId);

  // 3. Succeeds for oe_user_ Personal AI Connection caller on active lease.
  const renewedPersonalAi = (await runtime.execute(
    "automations.schedule.renewPairedLease",
    { scheduleRunId, leaseToken, leaseSeconds: 90 },
    {
      organizationId,
      actor: {
        kind: "user",
        id: ownerId,
        personalAi: { tokenId: "tok-1", name: "Paired Desktop", authMethod: "token" },
      },
      permissions: ["automations:paired"],
    },
    randomUUID(),
  )) as { scheduleRunId: string; leaseExpiresAt: string };
  assert.equal(renewedPersonalAi.scheduleRunId, scheduleRunId);
  assert.equal(state.run!.leaseExpiresAt, renewedPersonalAi.leaseExpiresAt);

  // 4. Rejects already-expired lease with CONFLICT (prevents reviving expired lease).
  const activeExpiry = state.run!.leaseExpiresAt;
  state.run!.leaseExpiresAt = new Date(Date.now() - 1_000).toISOString();
  await assert.rejects(
    runtime.execute(
      "automations.schedule.renewPairedLease",
      { scheduleRunId, leaseToken, leaseSeconds: 60 },
      {
        organizationId,
        actor: {
          kind: "user",
          id: ownerId,
          personalAi: { tokenId: "tok-1", name: "Paired Desktop", authMethod: "token" },
        },
        permissions: ["automations:paired"],
      },
      randomUUID(),
    ),
    (err: unknown) =>
      err instanceof ActionError &&
      err.code === "CONFLICT" &&
      /Lease has already expired/.test(err.message),
  );
  state.run!.leaseExpiresAt = activeExpiry;

  // 4. Rejects wrong leaseToken with CONFLICT.
  await assert.rejects(
    runtime.execute(
      "automations.schedule.renewPairedLease",
      { scheduleRunId, leaseToken: randomUUID(), leaseSeconds: 60 },
      ownerPrincipal,
      randomUUID(),
    ),
    (err: unknown) => err instanceof ActionError && err.code === "CONFLICT",
  );

  // 5. Rejects non-running status with CONFLICT.
  state.run!.status = "succeeded";
  await assert.rejects(
    runtime.execute(
      "automations.schedule.renewPairedLease",
      { scheduleRunId, leaseToken, leaseSeconds: 60 },
      ownerPrincipal,
      randomUUID(),
    ),
    (err: unknown) => err instanceof ActionError && err.code === "CONFLICT",
  );
  state.run!.status = "running";

  // 6. Rejects non-owner with FORBIDDEN.
  await assert.rejects(
    runtime.execute(
      "automations.schedule.renewPairedLease",
      { scheduleRunId, leaseToken, leaseSeconds: 60 },
      {
        organizationId,
        actor: { kind: "user", id: "user-other" },
        permissions: ["automations:paired"],
      },
      randomUUID(),
    ),
    (err: unknown) => err instanceof ActionError && err.code === "FORBIDDEN",
  );

  // 7. Missing run returns NOT_FOUND.
  state.run = null;
  await assert.rejects(
    runtime.execute(
      "automations.schedule.renewPairedLease",
      { scheduleRunId, leaseToken, leaseSeconds: 60 },
      ownerPrincipal,
      randomUUID(),
    ),
    (err: unknown) => err instanceof ActionError && err.code === "NOT_FOUND",
  );
});
