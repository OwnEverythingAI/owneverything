import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { EventEnvelope } from '@owneverything/contracts';
import { createDb, migrateCore, type Db } from '../db/index.ts';
import { outbox } from '../db/schema.ts';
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
