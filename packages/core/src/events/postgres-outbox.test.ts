import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  NotificationDeliveryPort,
  PLUGIN_API_VERSION,
  type EventEnvelope,
} from '@owneverything/contracts';
import { ActionRegistry, AttributeRegistry } from '../actions/registry.ts';
import { ActionRuntime } from '../actions/runtime.ts';
import { ConfigurationRegistry } from '../configuration/registry.ts';
import { createDb, migrateCore, type Db } from '../db/index.ts';
import { outbox } from '../db/schema.ts';
import { InMemoryEventBus } from './in-memory.ts';
import { PortRegistry } from '../plugins/ports.ts';
import { PluginRegistry } from '../plugins/registry.ts';
import { WorkerLoopRegistry } from '../plugins/workers.ts';
import { workspaceManifest } from '../workspace/manifest.ts';
import { workspaceNotificationDeliveries } from '../workspace/notification-delivery-schema.ts';
import { workspacePlugin } from '../workspace/plugin.ts';
import { PostgresOutboxEventBus } from './postgres-outbox.ts';

// Integration test. Runs only when DATABASE_URL is set, e.g.
//   docker compose -f deploy/docker-compose.yml up -d --wait postgres
//   DATABASE_URL=postgres://owneverything:owneverything@localhost:5432/owneverything pnpm test
const url = process.env['DATABASE_URL'];
const skip = url ? false : 'DATABASE_URL not set';

let db: Db;
let close: () => Promise<void>;

before(async () => {
  if (!url) return;
  ({ db, close } = createDb(url));
  await migrateCore(db);
});
after(async () => {
  if (close) await close();
});

let seq = 0;
function event(type: string, aggregateId: string, occurredAt = new Date()): EventEnvelope {
  seq += 1;
  return {
    id: `evt-${seq}`,
    type,
    organizationId: 'org-1',
    aggregateId,
    occurredAt: occurredAt.toISOString(),
    actor: { kind: 'user', id: 'u-1' },
    payload: { n: seq },
  };
}

test('event published in a rolled-back transaction is never delivered', { skip }, async () => {
  await db.delete(outbox);
  const bus = new PostgresOutboxEventBus(db);
  const seen: string[] = [];
  bus.subscribe('t.rollback', async (e) => void seen.push(e.id));

  await assert.rejects(
    db.transaction(async (tx) => {
      await bus.publish(event('t.rollback', 'agg-1'), { tx });
      throw new Error('business logic failed');
    }),
  );
  assert.equal(await bus.drain(), 0);
  assert.deepEqual(seen, []);
});

test('committed events are delivered once, in order, and marked delivered', { skip }, async () => {
  await db.delete(outbox);
  const bus = new PostgresOutboxEventBus(db);
  const seen: unknown[] = [];
  bus.subscribe('t.ok', async (e) => void seen.push((e.payload as { n: number }).n));

  const t0 = new Date('2026-01-01T00:00:00Z');
  await db.transaction(async (tx) => {
    await bus.publish(event('t.ok', 'agg-1', t0), { tx });
    await bus.publish(event('t.ok', 'agg-1', new Date(t0.getTime() + 1000)), { tx });
  });

  assert.equal(await bus.drain(), 2);
  assert.equal(await bus.drain(), 0, 'second drain delivers nothing');
  assert.deepEqual(seen, [seen[0], (seen[0] as number) + 1]);
  const rows = await db.select().from(outbox);
  assert.ok(rows.every((r) => r.deliveredAt !== null));
});

test('failing handler retries with backoff, blocks its aggregate, then dead-letters and unblocks', { skip }, async () => {
  await db.delete(outbox);
  let clock = new Date('2026-01-01T00:00:00Z');
  const bus = new PostgresOutboxEventBus(db, { maxAttempts: 2, backoffMs: [60_000], now: () => clock });
  const seen: string[] = [];
  bus.subscribe('t.fail', async () => {
    throw new Error('boom');
  });
  bus.subscribe('t.after', async (e) => void seen.push(e.id));

  const failing = event('t.fail', 'agg-1', new Date('2026-01-01T00:00:00Z'));
  const later = event('t.after', 'agg-1', new Date('2026-01-01T00:00:01Z'));
  const other = event('t.after', 'agg-2', new Date('2026-01-01T00:00:01Z'));
  await bus.publish(failing);
  await bus.publish(later);
  await bus.publish(other);

  // First pass: failing event attempted once; same-aggregate successor blocked; other aggregate delivered.
  assert.equal(await bus.drain(), 2);
  assert.deepEqual(seen, [other.id]);
  let [row] = await db.select().from(outbox).where(sql`id = ${failing.id}`);
  assert.equal(row?.attempts, 1);
  assert.equal(row?.lastError, 'boom');
  assert.equal(row?.deadLetteredAt, null);

  // Not yet due: nothing happens.
  assert.equal(await bus.drain(), 0);

  // Advance past backoff: second attempt dead-letters it, which unblocks the successor.
  clock = new Date(clock.getTime() + 61_000);
  assert.equal(await bus.drain(), 2);
  [row] = await db.select().from(outbox).where(sql`id = ${failing.id}`);
  assert.equal(row?.attempts, 2);
  assert.notEqual(row?.deadLetteredAt, null);
  assert.deepEqual(seen, [other.id, later.id]);
});

test(
  "a failing aggregate in one workspace does not block the same ID in another",
  { skip },
  async () => {
    await db.delete(outbox);
    const bus = new PostgresOutboxEventBus(db, { backoffMs: [60_000] });
    const seen: string[] = [];
    bus.subscribe("t.scoped", async (e) => {
      if (e.organizationId === "org-1")
        throw new Error("Workspace-specific failure");
      seen.push(e.organizationId);
    });
    await bus.publish(
      event(
        "t.scoped",
        "shared-aggregate-id",
        new Date("2026-01-01T00:00:00Z"),
      ),
    );
    await bus.publish({
      ...event(
        "t.scoped",
        "shared-aggregate-id",
        new Date("2026-01-01T00:00:01Z"),
      ),
      organizationId: "org-2",
    });
    await bus.drain();
    assert.deepEqual(seen, ["org-2"]);
    await db.delete(outbox);
  },
);

test(
  "wildcard pattern subscriptions respect app gating in PostgresOutboxEventBus",
  { skip },
  async () => {
    await db.delete(outbox);
    const { setWorkspaceAppEnabled } = await import("../workspace/apps.ts");
    const bus = new PostgresOutboxEventBus(db);
    const allSeen: string[] = [];
    const crmSeen: string[] = [];
    bus.subscribe("t.*", async (e) => void allSeen.push(e.type));
    bus.forSubscriber("crm").subscribe("*", async (e) => void crmSeen.push(e.type));

    const orgId = `org-wildcard-gate-${randomUUID()}`;
    await bus.publish({ ...event("t.alpha", "a-1"), organizationId: orgId });
    assert.equal(await bus.drain(), 1);
    assert.deepEqual(allSeen, ["t.alpha"]);
    assert.deepEqual(crmSeen, []);

    await setWorkspaceAppEnabled(db, orgId, "crm", true);
    await bus.publish({ ...event("t.beta", "a-2"), organizationId: orgId });
    assert.equal(await bus.drain(), 1);
    assert.deepEqual(allSeen, ["t.alpha", "t.beta"]);
    assert.deepEqual(crmSeen, ["t.beta"]);
    await db.delete(outbox);
  },
);

function createCountingDb(target: Db): {
  db: Db;
  getCount: () => number;
  reset: () => void;
} {
  let count = 0;
  const wrap = <T extends object>(obj: T): T =>
    new Proxy(obj, {
      get(inner, prop, receiver) {
        const value = Reflect.get(inner, prop, receiver);
        if (
          prop === "select" ||
          prop === "insert" ||
          prop === "update" ||
          prop === "delete" ||
          prop === "execute" ||
          prop === "transaction"
        ) {
          return (...args: unknown[]) => {
            count += 1;
            if (prop === "transaction" && typeof args[0] === "function") {
              const fn = args[0] as (tx: unknown) => unknown;
              args[0] = (tx: object) => fn(wrap(tx));
            }
            return (value as (...a: unknown[]) => unknown).apply(inner, args);
          };
        }
        return typeof value === "function" ? value.bind(inner) : value;
      },
    });
  return {
    db: wrap(target),
    getCount: () => count,
    reset: () => {
      count = 0;
    },
  };
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 3000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting after ${timeoutMs}ms`);
    }
    await sleep(15);
  }
}

const clientPrepare = (conn: { db: Db }): boolean | undefined =>
  (
    conn.db as unknown as {
      $client: { options: { prepare?: boolean } };
    }
  ).$client.options.prepare;

test("createDb disables prepared statements for Neon -pooler URLs and DATABASE_POOLER=1 while preserving explicit overrides", async () => {
  const prevPooler = process.env["DATABASE_POOLER"];
  try {
    delete process.env["DATABASE_POOLER"];
    const poolerConn = createDb(
      "postgres://user:pass@ep-cool-rain-123456-pooler.us-east-2.aws.neon.tech/neondb",
    );
    try {
      assert.equal(clientPrepare(poolerConn), false);
    } finally {
      await poolerConn.close();
    }

    const overrideConn = createDb(
      "postgres://user:pass@ep-cool-rain-123456-pooler.us-east-2.aws.neon.tech/neondb",
      { prepare: true },
    );
    try {
      assert.equal(clientPrepare(overrideConn), true);
    } finally {
      await overrideConn.close();
    }

    const directConn = createDb(
      "postgres://user:pass@ep-cool-rain-123456.us-east-2.aws.neon.tech/neondb",
    );
    try {
      assert.notEqual(clientPrepare(directConn), false);
    } finally {
      await directConn.close();
    }

    process.env["DATABASE_POOLER"] = "1";
    const envPoolerConn = createDb(
      "postgres://user:pass@localhost:5432/neondb",
    );
    try {
      assert.equal(clientPrepare(envPoolerConn), false);
    } finally {
      await envPoolerConn.close();
    }
  } finally {
    if (prevPooler === undefined) delete process.env["DATABASE_POOLER"];
    else process.env["DATABASE_POOLER"] = prevPooler;
  }
});

test("PostgresOutboxEventBus notify() is a no-op when stopped or polling, and maxTimerDelayMs clamps retry timers", async () => {
  let txCalls = 0;
  let selectCalls = 0;
  const fakeRow = {
    id: "evt-clamp-1",
    organizationId: "org-1",
    aggregateId: "agg-1",
    type: "t.clamp",
    occurredAt: new Date("2026-01-01T00:00:00Z"),
    actor: { kind: "user", id: "u-1" },
    payload: {},
    attempts: 0,
    nextAttemptAt: new Date("2026-01-01T00:00:00Z"),
    deliveredAt: null,
    deadLetteredAt: null,
    lastError: null,
  };
  let futureNextAttempt: Date | null = null;
  let now = new Date("2026-01-01T00:00:00Z");

  const fakeDb = {
    select(fields?: Record<string, unknown>) {
      if (fields && "nextAt" in fields) {
        selectCalls += 1;
      }
      return {
        from() {
          return {
            where() {
              return Promise.resolve([{ nextAt: futureNextAttempt }]);
            },
          };
        },
      };
    },
    async transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
      txCalls += 1;
      const fakeTx = {
        select() {
          return {
            from() {
              return {
                where() {
                  return {
                    orderBy() {
                      return {
                        limit() {
                          return {
                            for: async () =>
                              txCalls === 1 ? [fakeRow] : [],
                          };
                        },
                      };
                    },
                  };
                },
              };
            },
          };
        },
        update() {
          return {
            set(values: { nextAttemptAt?: Date }) {
              if (values.nextAttemptAt) {
                futureNextAttempt = values.nextAttemptAt;
              }
              return {
                where: async () => [],
              };
            },
          };
        },
      };
      return fn(fakeTx);
    },
  } as unknown as Db;

  const bus = new PostgresOutboxEventBus(fakeDb, {
    backoffMs: [180],
    maxTimerDelayMs: 40,
    now: () => now,
  });
  bus.subscribe("t.clamp", async () => {
    throw new Error("boom");
  });

  // notify() before start() is a no-op.
  bus.notify();
  await sleep(30);
  assert.equal(txCalls, 0);

  // notify() in poll mode is a no-op (poll loop owns cadence).
  const pollBus = new PostgresOutboxEventBus(fakeDb, {
    mode: "poll",
    pollIntervalMs: 5000,
  });
  pollBus.start();
  await sleep(30);
  const callsAfterPollBoot = txCalls;
  pollBus.notify();
  await sleep(30);
  assert.equal(txCalls, callsAfterPollBoot);
  await pollBus.stop();

  // In event-driven mode with maxTimerDelayMs=40, a 180ms retry is clamped and re-checked without losing the retry.
  txCalls = 0;
  selectCalls = 0;
  bus.start();
  await waitFor(() => selectCalls >= 1);
  assert.equal(selectCalls, 1);

  // Advance simulated clock past the 180ms backoff while clamped 40ms timers re-arm cleanly.
  await sleep(60);
  now = new Date(now.getTime() + 200);
  await waitFor(() => selectCalls >= 2, 1000);
  assert.ok(selectCalls >= 2);
  await bus.dispose();
});

test(
  "PostgresOutboxEventBus event-driven mode drains on boot and issues zero DB queries while idle",
  { skip },
  async () => {
    await db.delete(outbox);
    const counted = createCountingDb(db);
    const bus = new PostgresOutboxEventBus(counted.db);
    try {
      bus.start();
      await waitFor(() => counted.getCount() >= 2);
      await sleep(50);
      counted.reset();

      await sleep(1250);
      assert.equal(
        counted.getCount(),
        0,
        "idle event-driven outbox must issue zero DB queries",
      );
    } finally {
      await bus.stop();
      await db.delete(outbox);
    }
  },
);

test(
  "PostgresOutboxEventBus event-driven mode wakes immediately on publish(), tx publish fallback, and ActionRuntime commits without polling",
  { skip },
  async () => {
    await db.delete(outbox);
    const counted = createCountingDb(db);
    const bus = new PostgresOutboxEventBus(counted.db, {
      // Set huge pollIntervalMs to prove delivery is NOT relying on polling.
      pollIntervalMs: 60_000,
    });
    const delivered: string[] = [];
    bus.subscribe("t.direct", async (e) => void delivered.push(`direct:${e.id}`));
    bus.subscribe("t.tx", async (e) => void delivered.push(`tx:${e.id}`));
    bus.subscribe("sample.action", async (e) => void delivered.push(`action:${e.id}`));

    let notifyCount = 0;
    const origNotify = bus.notify.bind(bus);
    bus.notify = () => {
      notifyCount += 1;
      origNotify();
    };

    const orgId = randomUUID();
    const plugins = new PluginRegistry();
    plugins.register({
      name: "sample",
      version: "1.0.0",
      apiVersion: `^${PLUGIN_API_VERSION}`,
      entities: [],
      permissions: ["sample:read", "sample:write"],
      publishes: ["sample.action"],
      subscribes: [],
      actions: ["sample.read", "sample.mutate", "sample.fail"],
    });
    const actions = new ActionRegistry(plugins);
    actions.register("sample", {
      name: "sample.read",
      description: "Read-only action",
      permission: "sample:read",
      mutation: false,
      input: z.strictObject({}),
      output: z.strictObject({ ok: z.boolean() }),
      handler: async () => ({ ok: true }),
    });
    actions.register("sample", {
      name: "sample.mutate",
      description: "Mutating action publishing to outbox",
      permission: "sample:write",
      mutation: true,
      input: z.strictObject({ tag: z.string() }),
      output: z.strictObject({ eventId: z.string() }),
      handler: async (input, ctx) => {
        const evt = {
          ...event("sample.action", "agg-action"),
          organizationId: orgId,
        };
        await bus.publish(
          { ...evt, payload: { tag: input.tag } },
          { tx: ctx.tx },
        );
        return { eventId: evt.id };
      },
    });
    actions.register("sample", {
      name: "sample.fail",
      description: "Failing mutation that rolls back",
      permission: "sample:write",
      mutation: true,
      input: z.strictObject({}),
      output: z.strictObject({ ok: z.boolean() }),
      handler: async (_input, ctx) => {
        await bus.publish(
          { ...event("sample.action", "agg-rollback"), organizationId: orgId },
          { tx: ctx.tx },
        );
        throw new Error("rollback");
      },
    });

    const runtime = new ActionRuntime(db, actions, bus);
    const principal = {
      organizationId: orgId,
      actor: { kind: "user" as const, id: randomUUID() },
      permissions: ["sample:read", "sample:write"],
    };

    try {
      bus.start();
      await waitFor(() => counted.getCount() >= 2);

      // 1. Direct publish() wakes immediately.
      const directEvt = event("t.direct", "agg-d");
      await bus.publish(directEvt);
      await waitFor(() => delivered.includes(`direct:${directEvt.id}`), 1000);

      // 2. publish(..., { tx }) outside ActionRuntime wakes via debounced fallback timer.
      const txEvt = event("t.tx", "agg-tx");
      await db.transaction(async (tx) => {
        await bus.publish(txEvt, { tx });
      });
      await waitFor(() => delivered.includes(`tx:${txEvt.id}`), 1000);

      // 3. Read-only ActionRuntime call must NOT trigger bus.notify().
      const countBeforeRead = notifyCount;
      await runtime.execute("sample.read", {}, principal);
      assert.equal(notifyCount, countBeforeRead);

      // 4. Mutating ActionRuntime call triggers bus.notify() once and delivers immediately.
      const retryKey = randomUUID();
      const mutateResult = (await runtime.execute(
        "sample.mutate",
        { tag: "one" },
        principal,
        retryKey,
      )) as { eventId: string };
      assert.equal(notifyCount, countBeforeRead + 1);
      await waitFor(
        () => delivered.includes(`action:${mutateResult.eventId}`),
        1000,
      );

      // 5. Idempotent replay must NOT call bus.notify().
      await runtime.execute(
        "sample.mutate",
        { tag: "one" },
        principal,
        retryKey,
      );
      assert.equal(notifyCount, countBeforeRead + 1);

      // 6. Rolled-back ActionRuntime mutation must NOT call bus.notify() or deliver.
      await assert.rejects(
        () => runtime.execute("sample.fail", {}, principal, randomUUID()),
        /rollback/,
      );
      assert.equal(notifyCount, countBeforeRead + 1);

      // 7. Returns to zero DB queries once idle.
      await sleep(50);
      counted.reset();
      await sleep(1250);
      assert.equal(counted.getCount(), 0);
    } finally {
      await bus.stop();
      await db.delete(outbox);
    }
  },
);

test(
  "PostgresOutboxEventBus event-driven mode uses one-shot retry timer, handles blocked aggregate successors without spinning, and wakes on retryFailed()",
  { skip },
  async () => {
    await db.delete(outbox);
    const counted = createCountingDb(db);
    const bus = new PostgresOutboxEventBus(counted.db, {
      maxAttempts: 2,
      backoffMs: [150],
      pollIntervalMs: 60_000,
    });

    let failPrimary = true;
    const delivered: string[] = [];
    bus.subscribe("t.retry", async (e) => {
      if (failPrimary) {
        throw new Error("transient failure");
      }
      delivered.push(e.id);
    });
    bus.subscribe("t.after", async (e) => {
      delivered.push(e.id);
    });

    try {
      bus.start();
      await waitFor(() => counted.getCount() >= 2);

      // First test: fails once, succeeds on single one-shot retry after ~150ms.
      const recoverable = event("t.retry", "agg-recover");
      let attempts = 0;
      const tempSub = bus.subscribe("t.recoverable", async (e) => {
        attempts += 1;
        if (attempts === 1) throw new Error("first attempt fails");
        delivered.push(e.id);
      });
      await bus.publish({ ...recoverable, type: "t.recoverable" });
      await waitFor(() => delivered.includes(recoverable.id), 1500);
      assert.equal(attempts, 2);
      tempSub.unsubscribe();

      await sleep(50);
      counted.reset();
      await sleep(1200);
      assert.equal(
        counted.getCount(),
        0,
        "must issue zero queries after retry succeeds",
      );

      // Second test: failing event blocks successor on same aggregate, does not spin, dead-letters at maxAttempts=2, unblocking successor.
      const t0 = new Date();
      const deadEvt = event("t.retry", "agg-block", t0);
      const successor = event("t.after", "agg-block", new Date(t0.getTime() + 100));
      await bus.publish(deadEvt);
      await bus.publish(successor);

      // Wait until dead-lettered and successor delivered (~150ms).
      await waitFor(() => delivered.includes(successor.id), 2000);
      const [deadRow] = await db
        .select()
        .from(outbox)
        .where(sql`id = ${deadEvt.id}`);
      assert.equal(deadRow?.attempts, 2);
      assert.notEqual(deadRow?.deadLetteredAt, null);

      // Zero queries once dead-lettered and idle.
      await sleep(50);
      counted.reset();
      await sleep(1200);
      assert.equal(counted.getCount(), 0);

      // Fix handler and call retryFailed() -> wakes immediately and delivers.
      failPrimary = false;
      assert.equal(await bus.retryFailed(deadEvt.id), true);
      await waitFor(() => delivered.includes(deadEvt.id), 1000);
    } finally {
      await bus.stop();
      await db.delete(outbox);
    }
  },
);

test(
  "PostgresOutboxEventBus stop() and dispose() cancel pending retry timers",
  { skip },
  async () => {
    await db.delete(outbox);
    const counted = createCountingDb(db);
    const bus = new PostgresOutboxEventBus(counted.db, {
      maxAttempts: 3,
      backoffMs: [350],
    });
    let calls = 0;
    bus.subscribe("t.stop", async () => {
      calls += 1;
      throw new Error("still failing");
    });

    try {
      bus.start();
      await waitFor(() => counted.getCount() >= 2);
      await bus.publish(event("t.stop", "agg-stop"));
      await waitFor(() => calls === 1, 1000);
      await sleep(40);

      await bus.dispose();
      counted.reset();
      await sleep(550);
      assert.equal(calls, 1, "cancelled retry timer must not fire after dispose()");
      assert.equal(counted.getCount(), 0);
    } finally {
      await bus.stop();
      await db.delete(outbox);
    }
  },
);

test("createDb disables prepared statements case-insensitively for Neon -POOLER hostnames", async () => {
  const prevPooler = process.env["DATABASE_POOLER"];
  try {
    delete process.env["DATABASE_POOLER"];
    const upperPoolerConn = createDb(
      "postgres://user:pass@ep-COOL-RAIN-123456-POOLER.us-east-2.aws.neon.tech/neondb?sslmode=require",
    );
    try {
      assert.equal(clientPrepare(upperPoolerConn), false);
    } finally {
      await upperPoolerConn.close();
    }
  } finally {
    if (prevPooler === undefined) delete process.env["DATABASE_POOLER"];
    else process.env["DATABASE_POOLER"] = prevPooler;
  }
});

test(
  "PostgresOutboxEventBus publish() while direct drain() is in flight does not strand the new event",
  { skip },
  async () => {
    await db.delete(outbox);
    let txCalls = 0;
    const origTx = db.transaction.bind(db);
    const wrappedDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "transaction") {
          return async (fn: (tx: unknown) => Promise<unknown>) => {
            txCalls += 1;
            const callNum = txCalls;
            return origTx(async (tx) => {
              const res = await fn(tx);
              if (callNum === 2) {
                await sleep(40);
              }
              return res;
            });
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });

    const bus = new PostgresOutboxEventBus(wrappedDb, {
      pollIntervalMs: 60_000,
    });
    const delivered: string[] = [];
    bus.subscribe("t.direct.a", async (e) => void delivered.push(e.id));
    bus.subscribe("t.direct.b", async (e) => void delivered.push(e.id));

    try {
      bus.start({ mode: "event-driven" });
      await sleep(60);
      txCalls = 0;

      const evtA = event("t.direct.a", "agg-da");
      await db.insert(outbox).values({
        id: evtA.id,
        organizationId: evtA.organizationId,
        aggregateId: evtA.aggregateId,
        type: evtA.type,
        occurredAt: new Date(evtA.occurredAt),
        actor: evtA.actor,
        payload: evtA.payload ?? null,
        nextAttemptAt: new Date(),
      });

      const drainPromise = bus.drain();
      await sleep(20);

      const evtB = event("t.direct.b", "agg-db");
      await bus.publish(evtB);
      await drainPromise;

      await waitFor(() => delivered.includes(evtB.id), 1000);
      assert.ok(delivered.includes(evtA.id));
      assert.ok(delivered.includes(evtB.id));
    } finally {
      await bus.stop();
      await db.delete(outbox);
    }
  },
);

test(
  "workspace:notification-delivery nextWakeAt returns null when idle and earliest nextAttemptAt / leaseExpiresAt when pending",
  { skip },
  async () => {
    const plugins = new PluginRegistry();
    plugins.register(workspaceManifest);
    plugins.register({
      name: "test-delivery",
      version: "1.0.0",
      apiVersion: `^${PLUGIN_API_VERSION}`,
      entities: [],
      permissions: [],
      publishes: [],
      subscribes: [],
      actions: [],
      provides: [NotificationDeliveryPort.key],
    });
    const ports = new PortRegistry(plugins);
    ports.provide("test-delivery", NotificationDeliveryPort, {
      provider: "slack",
      approverRoles: ["owner", "editor"],
      deliver: async () => ({ status: "sent", messageId: "msg-1" }),
    });
    const emptyPorts = new PortRegistry(plugins);
    const workers = new WorkerLoopRegistry(plugins);
    workspacePlugin.install({
      actions: new ActionRegistry(plugins),
      attributes: new AttributeRegistry(plugins),
      configurations: new ConfigurationRegistry(),
      bus: new InMemoryEventBus(),
      execute: () => Promise.reject(new Error("unused")),
      ports,
      workers,
    });

    const loop = workers
      .list()
      .find((entry) => entry.id === "notification-delivery");
    assert.ok(loop?.nextWakeAt, "notification-delivery must define nextWakeAt");

    const orgId = `org-wake-${randomUUID()}`;
    const otherOrgId = `org-wake-other-${randomUUID()}`;
    const retryAt = new Date(Date.now() + 30_000);
    const leaseAt = new Date(Date.now() + 10_000);

    try {
      assert.equal(
        await loop.nextWakeAt({ db, organizationId: orgId, ports }),
        null,
      );

      // Terminal rows and other-org rows must keep nextWakeAt === null.
      await db.insert(workspaceNotificationDeliveries).values([
        {
          organizationId: orgId,
          id: randomUUID(),
          kind: "approval-requested",
          provider: "slack",
          connectionId: "conn-1",
          subjectId: randomUUID(),
          subjectVersion: 1,
          address: "C1",
          status: "sent",
        },
        {
          organizationId: orgId,
          id: randomUUID(),
          kind: "approval-requested",
          provider: "slack",
          connectionId: "conn-1",
          subjectId: randomUUID(),
          subjectVersion: 1,
          address: "C2",
          status: "failed",
        },
        {
          organizationId: otherOrgId,
          id: randomUUID(),
          kind: "approval-requested",
          provider: "slack",
          connectionId: "conn-1",
          subjectId: randomUUID(),
          subjectVersion: 1,
          address: "C3",
          status: "queued",
          nextAttemptAt: new Date(Date.now() + 5_000),
        },
      ]);
      assert.equal(
        await loop.nextWakeAt({ db, organizationId: orgId, ports }),
        null,
      );

      // Rate-limited queued row wakes at nextAttemptAt.
      const queuedId = randomUUID();
      await db.insert(workspaceNotificationDeliveries).values({
        organizationId: orgId,
        id: queuedId,
        kind: "approval-requested",
        provider: "slack",
        connectionId: "conn-1",
        subjectId: randomUUID(),
        subjectVersion: 1,
        address: "C4",
        status: "queued",
        attempts: 1,
        nextAttemptAt: retryAt,
      });
      const wakeForRetry = await loop.nextWakeAt({
        db,
        organizationId: orgId,
        ports,
      });
      assert.equal(wakeForRetry?.getTime(), retryAt.getTime());

      // Unconfigured port skips DB wake.
      assert.equal(
        await loop.nextWakeAt({ db, organizationId: orgId, ports: emptyPorts }),
        null,
      );

      // Sending row with earlier leaseExpiresAt takes precedence over later retryAt.
      const sendingId = randomUUID();
      await db.insert(workspaceNotificationDeliveries).values({
        organizationId: orgId,
        id: sendingId,
        kind: "approval-requested",
        provider: "slack",
        connectionId: "conn-1",
        subjectId: randomUUID(),
        subjectVersion: 1,
        address: "C5",
        status: "sending",
        leaseToken: randomUUID(),
        leaseExpiresAt: leaseAt,
      });
      const wakeForLease = await loop.nextWakeAt({
        db,
        organizationId: orgId,
        ports,
      });
      assert.equal(wakeForLease?.getTime(), leaseAt.getTime());

      // Deleting sending row falls back to retryAt.
      await db
        .delete(workspaceNotificationDeliveries)
        .where(sql`id = ${sendingId}`);
      const wakeBackToRetry = await loop.nextWakeAt({
        db,
        organizationId: orgId,
        ports,
      });
      assert.equal(wakeBackToRetry?.getTime(), retryAt.getTime());
    } finally {
      await db
        .delete(workspaceNotificationDeliveries)
        .where(
          sql`organization_id in (${orgId}, ${otherOrgId})`,
        );
    }
  },
);

test("PostgresOutboxEventBus emits a single console.warn per anti-spin degradation and resets on progress or stop", async () => {
  const pastDue = new Date("2026-01-01T00:00:00Z");
  const now = new Date("2026-01-01T00:00:05Z");
  const fakeRow = {
    id: "evt-antispin-1",
    organizationId: "org-1",
    aggregateId: "agg-1",
    type: "t.antispin",
    occurredAt: pastDue,
    actor: { kind: "user", id: "u-1" },
    payload: {},
    attempts: 0,
    nextAttemptAt: pastDue,
    deliveredAt: null,
    deadLetteredAt: null,
    lastError: null,
  };

  let returnRow = false;
  let selectCalls = 0;
  let deliveredCount = 0;

  const fakeDb = {
    select(fields?: Record<string, unknown>) {
      if (fields && "nextAt" in fields) {
        selectCalls += 1;
      }
      return {
        from() {
          return {
            where() {
              return Promise.resolve([{ nextAt: pastDue }]);
            },
          };
        },
      };
    },
    async transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
      const fakeTx = {
        select() {
          return {
            from() {
              return {
                where() {
                  return {
                    orderBy() {
                      return {
                        limit() {
                          return {
                            for: async () => {
                              if (!returnRow) return [];
                              returnRow = false;
                              return [fakeRow];
                            },
                          };
                        },
                      };
                    },
                  };
                },
              };
            },
          };
        },
        update() {
          return {
            set() {
              return {
                where: async () => [],
              };
            },
          };
        },
      };
      return fn(fakeTx);
    },
  } as unknown as Db;

  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };

  const bus = new PostgresOutboxEventBus(fakeDb, {
    mode: "event-driven",
    pollIntervalMs: 25,
    now: () => now,
  });
  bus.subscribe("t.antispin", async () => {
    deliveredCount += 1;
  });

  try {
    bus.start({ mode: "event-driven" });
    await waitFor(() => selectCalls >= 4, 2000);
    assert.equal(warnings.length, 1);

    // A non-zero drain resets the warning latch for future degradations.
    returnRow = true;
    await waitFor(() => deliveredCount === 1, 2000);
    const selectsAfterProgress = selectCalls;
    await waitFor(() => selectCalls >= selectsAfterProgress + 3, 2000);
    assert.equal(warnings.length, 2);

    // stop()/dispose() also resets the warning latch.
    await bus.stop();
    const selectsBeforeRestart = selectCalls;
    bus.start({ mode: "event-driven" });
    await waitFor(() => selectCalls >= selectsBeforeRestart + 2, 2000);
    assert.equal(warnings.length, 3);
  } finally {
    console.warn = origWarn;
    await bus.dispose();
  }
});
