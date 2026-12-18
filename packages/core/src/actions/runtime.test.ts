import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  AgentActionRateLimitPort,
  PLUGIN_API_VERSION,
} from "@owneverything/contracts";
import type { Db } from "../db/index.ts";
import { actionReceipts } from "../db/records.ts";
import { PluginRegistry } from "../plugins/registry.ts";
import { PortRegistry } from "../plugins/ports.ts";
import { ActionError, ActionRegistry } from "./registry.ts";
import { ActionRuntime } from "./runtime.ts";
import {
  clearApprovalPolicyCacheForTests,
  loadApprovalPolicyStrict,
} from "../workspace/approval-policy.ts";
import { configurationRevisions } from "../configuration/schema.ts";

test("ActionRuntime runs preValidate before opening db.transaction and records failure outcome without holding DB locks", async () => {
  const plugins = new PluginRegistry();
  plugins.register({
    name: "sample",
    version: "0.5.0",
    apiVersion: `^${PLUGIN_API_VERSION}`,
    entities: [],
    permissions: ["sample:write"],
    publishes: [],
    subscribes: [],
    actions: ["sample.save"],
  });
  const actions = new ActionRegistry(plugins);
  const events: string[] = [];
  actions.register("sample", {
    name: "sample.save",
    description: "Save with async preValidate",
    permission: "sample:write",
    mutation: true,
    input: z.strictObject({ url: z.string() }),
    output: z.strictObject({ ok: z.boolean() }),
    preValidate: async (input) => {
      events.push(`preValidate:${input.url}`);
      if (input.url.includes("169.254.169.254")) {
        throw new ActionError("INVALID_INPUT", "Blocked SSRF URL");
      }
    },
    handler: async () => {
      events.push("handler");
      return { ok: true };
    },
  });

  let transactionCalls = 0;
  const recordedFailures: Array<{ action: string; outcome: string }> = [];
  const fakeDb = {
    // Non-module plugin -> isAppEnabled returns true without querying workspace_apps.
    insert() {
      return {
        values(row: { action: string; outcome: string }) {
          recordedFailures.push({ action: row.action, outcome: row.outcome });
          return Promise.resolve([]);
        },
      };
    },
    async transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
      transactionCalls += 1;
      events.push("tx:begin");
      const fakeTx = {
        execute: async () => [],
        select: () => ({
          from: () => ({
            where: () =>
              Object.assign(Promise.resolve([]), {
                orderBy: () => ({
                  limit: async () => [],
                }),
              }),
          }),
        }),
        insert: () => ({
          values: async () => [],
        }),
      };
      return fn(fakeTx);
    },
  } as unknown as Db;

  const runtime = new ActionRuntime(fakeDb, actions);
  const principal = {
    organizationId: randomUUID(),
    actor: { kind: "user" as const, id: randomUUID() },
    permissions: ["sample:write"],
  };

  await assert.rejects(
    () =>
      runtime.execute(
        "sample.save",
        { url: "http://169.254.169.254/latest" },
        principal,
        randomUUID(),
      ),
    (err) => err instanceof ActionError && err.code === "INVALID_INPUT",
  );
  assert.equal(transactionCalls, 0);
  assert.deepEqual(events, ["preValidate:http://169.254.169.254/latest"]);
  assert.deepEqual(recordedFailures, [
    { action: "sample.save", outcome: "INVALID_INPUT" },
  ]);

  const ok = await runtime.execute(
    "sample.save",
    { url: "https://example.test/hook" },
    principal,
    randomUUID(),
  );
  assert.deepEqual(ok, { ok: true });
  assert.equal(transactionCalls, 1);
  assert.deepEqual(events, [
    "preValidate:http://169.254.169.254/latest",
    "preValidate:https://example.test/hook",
    "tx:begin",
    "handler",
  ]);
});

function createFakeDb(options: {
  events: string[];
  accessModes: string[];
  recordedFailures: Array<{ action: string; outcome: string }>;
  recordedReceipts: Array<{ action: string; key: string }>;
}): Db {
  let txSeq = 0;
  return {
    insert() {
      return {
        values(row: { action: string; outcome: string }) {
          options.recordedFailures.push({
            action: row.action,
            outcome: row.outcome,
          });
          return Promise.resolve([]);
        },
      };
    },
    async transaction<T>(
      fn: (tx: unknown) => Promise<T>,
      txOptions?: { accessMode?: string },
    ): Promise<T> {
      txSeq += 1;
      const seq = txSeq;
      options.accessModes.push(txOptions?.accessMode ?? "default");
      options.events.push(`tx${seq}:begin`);
      const fakeTx = {
        execute: async () => [],
        select: () => ({
          from: () => ({
            where: () =>
              Object.assign(Promise.resolve([]), {
                orderBy: () => ({
                  limit: async () => [],
                }),
              }),
          }),
        }),
        insert: () => ({
          values: async (row: { action: string; key: string }) => {
            options.recordedReceipts.push({
              action: row.action,
              key: row.key,
            });
            return [];
          },
        }),
      };
      try {
        const result = await fn(fakeTx);
        options.events.push(`tx${seq}:commit`);
        return result;
      } catch (err) {
        options.events.push(`tx${seq}:rollback`);
        throw err;
      }
    },
  } as unknown as Db;
}

test("ActionRuntime strips onAbort from authorize, skips it on commit, and runs it in a second tx after rollback", async () => {
  const plugins = new PluginRegistry();
  plugins.register({
    name: "sample",
    version: "0.5.0",
    apiVersion: `^${PLUGIN_API_VERSION}`,
    entities: [],
    permissions: ["sample:write"],
    publishes: [],
    subscribes: [],
    actions: ["sample.abortable"],
  });

  const authorizeSawOnAbort: boolean[] = [];
  const events: string[] = [];
  const accessModes: string[] = [];
  const recordedFailures: Array<{ action: string; outcome: string }> = [];
  const recordedReceipts: Array<{ action: string; key: string }> = [];

  const actions = new ActionRegistry(plugins);
  actions.register("sample", {
    name: "sample.abortable",
    description: "Mutation exercising onAbort lifecycle",
    permission: "sample:write",
    mutation: true,
    input: z.strictObject({ shouldFail: z.boolean(), throwInAbort: z.boolean().optional() }),
    output: z.strictObject({ ok: z.boolean() }),
    authorize: async (_input, context) => {
      authorizeSawOnAbort.push("onAbort" in context && context.onAbort !== undefined);
      events.push("authorize");
    },
    handler: async (input, context) => {
      events.push("handler");
      context.onAbort?.(async (abortTx) => {
        assert.ok(abortTx, "onAbort must receive a DbExecutor");
        events.push("onAbort:run");
        if (input.throwInAbort) {
          throw new Error("boom inside onAbort");
        }
      });
      if (input.shouldFail) {
        throw new ActionError("FORBIDDEN", "Budget cap exceeded");
      }
      return { ok: true };
    },
  });

  // Also verify ActionRegistry.invoke strips onAbort before calling authorize directly.
  await actions.invoke(
    "sample.abortable",
    { shouldFail: false },
    {
      organizationId: randomUUID(),
      actor: { kind: "user", id: randomUUID() },
      permissions: ["sample:write"],
      tx: {} as never,
      onAbort: async () => {},
    },
  );
  assert.deepEqual(authorizeSawOnAbort, [false]);

  events.length = 0;
  authorizeSawOnAbort.length = 0;

  const fakeDb = createFakeDb({
    events,
    accessModes,
    recordedFailures,
    recordedReceipts,
  });
  const runtime = new ActionRuntime(fakeDb, actions);
  const principal = {
    organizationId: randomUUID(),
    actor: { kind: "user" as const, id: randomUUID() },
    permissions: ["sample:write"],
  };

  // 1. Commit path: onAbort must NOT execute when transaction commits.
  const ok = await runtime.execute(
    "sample.abortable",
    { shouldFail: false },
    principal,
    "commit-key",
  );
  assert.deepEqual(ok, { ok: true });
  assert.deepEqual(authorizeSawOnAbort, [false, false]);
  assert.deepEqual(events, [
    "tx1:begin",
    "authorize",
    "authorize",
    "handler",
    "tx1:commit",
  ]);
  assert.equal(recordedReceipts.length, 1);
  assert.equal(recordedFailures.length, 0);

  // 2. Abort path: onAbort runs in a second read-write transaction strictly after tx2 rolls back.
  events.length = 0;
  authorizeSawOnAbort.length = 0;
  recordedReceipts.length = 0;
  recordedFailures.length = 0;
  accessModes.length = 0;

  await assert.rejects(
    () =>
      runtime.execute(
        "sample.abortable",
        { shouldFail: true },
        principal,
        "abort-key",
      ),
    (err) =>
      err instanceof ActionError &&
      err.code === "FORBIDDEN" &&
      err.message === "Budget cap exceeded",
  );
  assert.deepEqual(authorizeSawOnAbort, [false, false]);
  assert.deepEqual(accessModes, ["read write", "read write"]);
  assert.deepEqual(events, [
    "tx2:begin",
    "authorize",
    "authorize",
    "handler",
    "tx2:rollback",
    "tx3:begin",
    "onAbort:run",
    "tx3:commit",
  ]);
  assert.equal(recordedReceipts.length, 0);
  assert.deepEqual(recordedFailures, [
    { action: "sample.abortable", outcome: "FORBIDDEN" },
  ]);

  // 3. Throwing inside onAbort still preserves the original ActionError and logs FORBIDDEN.
  events.length = 0;
  recordedReceipts.length = 0;
  recordedFailures.length = 0;

  await assert.rejects(
    () =>
      runtime.execute(
        "sample.abortable",
        { shouldFail: true, throwInAbort: true },
        principal,
        "abort-throw-key",
      ),
    (err) =>
      err instanceof ActionError &&
      err.code === "FORBIDDEN" &&
      err.message === "Budget cap exceeded",
  );
  assert.deepEqual(events, [
    "tx4:begin",
    "authorize",
    "authorize",
    "handler",
    "tx4:rollback",
    "tx5:begin",
    "onAbort:run",
    "tx5:rollback",
  ]);
  assert.equal(recordedReceipts.length, 0);
  assert.deepEqual(recordedFailures, [
    { action: "sample.abortable", outcome: "FORBIDDEN" },
  ]);
});

test("ActionRuntime enforces autonomy deny, validate, authorize, and CONFLICT before consuming agent action quota inside tx", async () => {
  const plugins = new PluginRegistry();
  plugins.register({
    name: "sample",
    version: "0.5.0",
    apiVersion: `^${PLUGIN_API_VERSION}`,
    entities: [],
    permissions: ["sample:read", "sample:write"],
    publishes: [],
    subscribes: [],
    actions: ["sample.read", "sample.denied", "sample.guarded"],
    provides: [AgentActionRateLimitPort.key],
  });
  const actions = new ActionRegistry(plugins);
  const ports = new PortRegistry(plugins);
  const events: string[] = [];

  actions.register("sample", {
    name: "sample.read",
    description: "Read",
    permission: "sample:read",
    mutation: false,
    riskTier: "read",
    input: z.strictObject({ ok: z.boolean().optional() }),
    output: z.strictObject({ ok: z.boolean() }),
    validate: (i) => {
      events.push("validate");
      if (i.ok === false) throw new ActionError("INVALID_INPUT", "Invalid read");
    },
    authorize: async () => {
      events.push("authorize");
    },
    handler: async () => {
      events.push("handler");
      return { ok: true };
    },
  });
  actions.register("sample", {
    name: "sample.denied",
    description: "Denied write",
    permission: "sample:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: true,
    input: z.strictObject({}),
    output: z.strictObject({ ok: z.boolean() }),
    handler: async () => ({ ok: true }),
  });
  actions.register("sample", {
    name: "sample.guarded",
    description: "Guarded",
    permission: "sample:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: true,
    input: z.strictObject({ allow: z.boolean() }),
    output: z.strictObject({ ok: z.boolean() }),
    authorize: async (i) => {
      events.push("authorize");
      if (!i.allow) throw new ActionError("FORBIDDEN", "Not authorized");
    },
    handler: async () => {
      events.push("handler");
      return { ok: true };
    },
  });

  const quotaExecutors: unknown[] = [];
  ports.provide("sample", AgentActionRateLimitPort, {
    async consumeActionQuota(executor) {
      events.push("consumeActionQuota");
      quotaExecutors.push(executor);
      return { allowed: true };
    },
  });

  const accessModes: string[] = [];
  const recordedFailures: Array<{ action: string; outcome: string }> = [];
  const recordedReceipts: Array<{ action: string; key: string }> = [];
  let conflictReceipt = false;
  let lastTxObj: unknown = null;

  const fakeDb = {
    select: () => ({
      from: () => ({
        where: async () => [],
      }),
    }),
    insert() {
      return {
        values(row: { action: string; outcome: string }) {
          recordedFailures.push({ action: row.action, outcome: row.outcome });
          return Promise.resolve([]);
        },
      };
    },
    async transaction<T>(
      fn: (tx: unknown) => Promise<T>,
      txOptions?: { accessMode?: string },
    ): Promise<T> {
      accessModes.push(txOptions?.accessMode ?? "default");
      const fakeTx = {
        isFakeTx: true,
        execute: async () => [],
        select: () => ({
          from: (table: unknown) => ({
            where: () => {
              const rows =
                conflictReceipt && table === actionReceipts
                  ? [{ key: "dup-key", fingerprint: "other-fp", result: { ok: true } }]
                  : [];
              return Object.assign(Promise.resolve(rows), {
                orderBy: () => ({
                  limit: async () => rows,
                }),
              });
            },
          }),
        }),
        insert: () => ({
          values: async (row: { action: string; key: string }) => {
            recordedReceipts.push({ action: row.action, key: row.key });
            return [];
          },
        }),
      };
      lastTxObj = fakeTx;
      return fn(fakeTx);
    },
  } as unknown as Db;

  const runtime = new ActionRuntime(fakeDb, actions, undefined, ports);
  const agentPrincipal = {
    organizationId: randomUUID(),
    actor: { kind: "agent" as const, id: "agent:quota-test", runId: randomUUID() },
    permissions: ["sample:read", "sample:write"],
    autonomyPolicy: {
      read: "auto" as const,
      internal_write: "deny" as const,
      external_effect: "approve" as const,
      admin: "deny" as const,
      actionOverrides: { "sample.guarded": "auto" as const },
    },
    managedAgent: true,
  };

  // 1. Autonomy deny must reject before opening tx or calling consumeActionQuota
  await assert.rejects(
    () => runtime.execute("sample.denied", {}, agentPrincipal, randomUUID()),
    (err) => err instanceof ActionError && err.code === "FORBIDDEN",
  );
  assert.equal(quotaExecutors.length, 0);

  // 2. validate() failure must reject before consumeActionQuota
  await assert.rejects(
    () => runtime.execute("sample.read", { ok: false }, agentPrincipal),
    (err) => err instanceof ActionError && err.code === "INVALID_INPUT",
  );
  assert.equal(quotaExecutors.length, 0);

  // 3. authorize() failure must reject before consumeActionQuota
  await assert.rejects(
    () =>
      runtime.execute(
        "sample.guarded",
        { allow: false },
        agentPrincipal,
        randomUUID(),
      ),
    (err) => err instanceof ActionError && err.code === "FORBIDDEN",
  );
  assert.equal(quotaExecutors.length, 0);

  // 4. Idempotency CONFLICT must reject before consumeActionQuota
  conflictReceipt = true;
  await assert.rejects(
    () =>
      runtime.execute(
        "sample.guarded",
        { allow: true },
        agentPrincipal,
        "dup-key",
      ),
    (err) => err instanceof ActionError && err.code === "CONFLICT",
  );
  assert.equal(quotaExecutors.length, 0);
  conflictReceipt = false;

  // 5. Admitted read call uses "read write" accessMode (since quota updates DB) and passes tx to consumeActionQuota after validate & authorize
  events.length = 0;
  accessModes.length = 0;
  const ok = await runtime.execute("sample.read", {}, agentPrincipal);
  assert.deepEqual(ok, { ok: true });
  assert.equal(accessModes[0], "read write");
  assert.equal(quotaExecutors.length, 1);
  assert.equal(quotaExecutors[0], lastTxObj);
  assert.deepEqual(events, [
    "validate",
    "authorize",
    "consumeActionQuota",
    "validate",
    "authorize",
    "handler",
  ]);
});

test("loadApprovalPolicyStrict and ActionRuntime fail closed on DB read error or malformed policy JSON", async () => {
  clearApprovalPolicyCacheForTests();
  const orgId = randomUUID();

  // 1. DB read error throws fail-closed (never defaults to permissive policy).
  const errorTx = {
    select: () => ({
      from: () => ({
        where: () => ({
          orderBy: () => ({
            limit: async () => {
              throw new Error("connection lost");
            },
          }),
        }),
      }),
    }),
  } as unknown as Db;
  await assert.rejects(
    () => loadApprovalPolicyStrict(errorTx, orgId),
    /connection lost/,
  );

  // 2. Malformed JSON in configuration_revisions throws fail-closed.
  const malformedRowTx = {
    select: () => ({
      from: () => ({
        where: () => ({
          orderBy: () => ({
            limit: async () => [
              {
                id: randomUUID(),
                organizationId: orgId,
                key: "workspace.approval.policy",
                revision: 1,
                schemaVersion: 2,
                content: {
                  schemaVersion: 2,
                  humanConfirmationForAiSends: "not-a-boolean",
                },
                actor: { kind: "user", id: randomUUID() },
                receiptKey: "r-1",
                createdAt: new Date(),
              },
            ],
          }),
        }),
      }),
    }),
  } as unknown as Db;
  await assert.rejects(() => loadApprovalPolicyStrict(malformedRowTx, orgId));

  // 3. ActionRuntime refuses mutation execution when approval policy fails to load or is malformed.
  const plugins = new PluginRegistry();
  plugins.register({
    name: "sample",
    version: "0.5.0",
    apiVersion: `^${PLUGIN_API_VERSION}`,
    entities: [],
    permissions: ["sample:write"],
    publishes: [],
    subscribes: [],
    actions: ["sample.mutate"],
  });
  const actions = new ActionRegistry(plugins);
  let handlerCalls = 0;
  actions.register("sample", {
    name: "sample.mutate",
    description: "Mutate",
    permission: "sample:write",
    mutation: true,
    riskTier: "external_effect",
    externalSend: true,
    input: z.strictObject({ ok: z.boolean() }),
    output: z.strictObject({ ok: z.boolean() }),
    handler: async () => {
      handlerCalls += 1;
      return { ok: true };
    },
  });

  const makeRuntimeWithPolicyMode = (mode: "db_error" | "malformed") => {
    const fakeDb = {
      insert: () => ({ values: async () => [] }),
      async transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
        const fakeTx = {
          execute: async () => [],
          select: () => ({
            from: (table: unknown) => ({
              where: () => {
                if (table === configurationRevisions) {
                  return {
                    orderBy: () => ({
                      limit: async () => {
                        if (mode === "db_error") {
                          throw new Error("policy query failed");
                        }
                        return [
                          {
                            id: randomUUID(),
                            organizationId: orgId,
                            key: "workspace.approval.policy",
                            revision: 2,
                            schemaVersion: 2,
                            content: { unexpectedKey: true },
                            actor: { kind: "user", id: randomUUID() },
                            receiptKey: "r-2",
                            createdAt: new Date(),
                          },
                        ];
                      },
                    }),
                  };
                }
                return Object.assign(Promise.resolve([]), {
                  orderBy: () => ({ limit: async () => [] }),
                });
              },
            }),
          }),
          insert: () => ({ values: async () => [] }),
        };
        return fn(fakeTx);
      },
    } as unknown as Db;
    return new ActionRuntime(fakeDb, actions);
  };

  const principal = {
    organizationId: orgId,
    actor: { kind: "user" as const, id: randomUUID() },
    permissions: ["sample:write"],
  };

  await assert.rejects(
    () =>
      makeRuntimeWithPolicyMode("db_error").execute(
        "sample.mutate",
        { ok: true },
        principal,
        randomUUID(),
      ),
    /policy query failed/,
  );
  await assert.rejects(() =>
    makeRuntimeWithPolicyMode("malformed").execute(
      "sample.mutate",
      { ok: true },
      principal,
      randomUUID(),
    ),
  );
  assert.equal(handlerCalls, 0);
});
