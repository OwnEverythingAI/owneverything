import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { z } from "zod";
import { PLUGIN_API_VERSION } from "@owneverything/contracts";
import {
  signTimestampedHmac,
  type ServerPlugin,
  type WorkerLoopRunResult,
} from "@owneverything/core";
import { corePlugins, createPlatform } from "./index.ts";
import {
  handleTick,
  MAX_TICK_BYTES,
  runTick,
  type TickPlatform,
} from "./tick.ts";
import type { Workspace } from "./workspace.ts";

const secret = "disposable-tick-secret-for-tests";
const organizationId = "workspace-under-test";
const nowMs = 1_800_000_000_000;

interface FakeOptions {
  /** Outbox rows each successive drain reports; later drains report 0. */
  drains?: number[];
  /** Whether the single fake loop does work on each successive round. */
  loop?: boolean[];
  jobs?: string[];
  onLoop?: () => void | Promise<void>;
}

function fakePlatform(options: FakeOptions = {}) {
  const calls: string[] = [];
  const drains = [...(options.drains ?? [])];
  const loop = [...(options.loop ?? [])];
  const platform: TickPlatform = {
    events: {
      async drain() {
        calls.push("drain");
        return drains.shift() ?? 0;
      },
    },
    jobs: {
      async runDue(id) {
        calls.push(`jobs:${id}`);
        return options.jobs ?? [];
      },
    },
    workers: {
      async runOnce(id) {
        calls.push(`loops:${id}`);
        await options.onLoop?.();
        const status: WorkerLoopRunResult["status"] = loop.shift()
          ? "ran"
          : "idle";
        return [
          { plugin: "agents", id: "managed-agent", appId: "agents", status },
          {
            plugin: "inbox",
            id: "mailbox-sync",
            appId: "inbox",
            status: "skipped_disabled",
            reason: 'App "inbox" is disabled',
          },
        ];
      },
    },
  };
  return { platform, calls };
}

function workspaceFor(platform: TickPlatform): Workspace {
  return {
    config: { organizationId },
    platform,
  } as unknown as Workspace;
}

function signedRequest(
  body: string | Buffer<ArrayBuffer>,
  overrides: {
    secret?: string;
    timestamp?: string;
    signature?: string | null;
    method?: string;
  } = {},
) {
  const timestamp = overrides.timestamp ?? String(nowMs / 1000);
  const signature =
    overrides.signature === undefined
      ? signTimestampedHmac("v1", overrides.secret ?? secret, timestamp, body)
      : overrides.signature;
  const method = overrides.method ?? "POST";
  return new Request("https://workspace.test/api/internal/tick", {
    method,
    headers: {
      "Content-Type": "application/json",
      "X-OwnEverything-Timestamp": timestamp,
      ...(signature === null ? {} : { "X-OwnEverything-Signature": signature }),
    },
    ...(method === "POST" ? { body } : {}),
  });
}

const tickBody = JSON.stringify({
  workspaceId: "ws_123",
  organizationId,
  scheduledAt: new Date(nowMs - 1_000).toISOString(),
  triggeredAt: new Date(nowMs).toISOString(),
});
const handlerOptions = { secret, now: () => nowMs };

test("handleTick refuses other methods and stays off without a configured secret", async () => {
  const { platform, calls } = fakePlatform();
  const get = await handleTick(
    signedRequest(tickBody, { method: "GET" }),
    workspaceFor(platform),
    handlerOptions,
  );
  assert.equal(get.status, 405);
  assert.equal(get.headers.get("allow"), "POST");

  const previous = process.env["OWNEVERYTHING_TICK_SECRET"];
  delete process.env["OWNEVERYTHING_TICK_SECRET"];
  try {
    for (const configured of [undefined, "", "   ", "too-short"]) {
      const response = await handleTick(
        signedRequest(tickBody, { secret: configured || "x" }),
        workspaceFor(platform),
        { secret: configured, now: () => nowMs },
      );
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), {
        error: "Tick is not configured",
      });
    }
  } finally {
    if (previous !== undefined)
      process.env["OWNEVERYTHING_TICK_SECRET"] = previous;
  }
  assert.deepEqual(calls, []);
});

test("handleTick does no work for a missing, forged, stale or wrong-scheme signature", async () => {
  const { platform, calls } = fakePlatform();
  const timestamp = String(nowMs / 1000);
  const stale = String(nowMs / 1000 - 301);
  const attempts = [
    signedRequest(tickBody, { signature: null }),
    signedRequest(tickBody, { secret: "another-tick-secret-for-tests" }),
    signedRequest(tickBody, { signature: `v1=${"0".repeat(64)}` }),
    // Signed correctly, but for a different body.
    signedRequest(tickBody, {
      signature: signTimestampedHmac("v1", secret, timestamp, "{}"),
    }),
    // A correctly keyed Slack-style v0 signature is not a tick signature.
    signedRequest(tickBody, {
      signature: signTimestampedHmac("v0", secret, timestamp, tickBody),
    }),
    // Replay outside the five-minute window.
    signedRequest(tickBody, { timestamp: stale }),
  ];
  for (const request of attempts) {
    const response = await handleTick(
      request,
      workspaceFor(platform),
      handlerOptions,
    );
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), {
      error: "Invalid tick signature",
    });
  }
  assert.deepEqual(calls, []);
});

test("handleTick bounds the body and validates it only after the signature", async () => {
  const { platform, calls } = fakePlatform();
  const oversized = Buffer.alloc(MAX_TICK_BYTES + 1, "x");
  const tooLarge = await handleTick(
    signedRequest(oversized),
    workspaceFor(platform),
    handlerOptions,
  );
  assert.equal(tooLarge.status, 413);

  const invalidJson = await handleTick(
    signedRequest("{not json"),
    workspaceFor(platform),
    handlerOptions,
  );
  assert.equal(invalidJson.status, 400);

  const notAnObject = await handleTick(
    signedRequest("[1,2,3]"),
    workspaceFor(platform),
    handlerOptions,
  );
  assert.equal(notAnObject.status, 400);

  const otherWorkspace = await handleTick(
    signedRequest(JSON.stringify({ organizationId: "someone-else" })),
    workspaceFor(platform),
    handlerOptions,
  );
  assert.equal(otherWorkspace.status, 403);

  const demo = await handleTick(signedRequest(tickBody), null, handlerOptions);
  assert.equal(demo.status, 503);
  assert.deepEqual(await demo.json(), { error: "Workspace is not configured" });
  assert.deepEqual(calls, []);
});

test("handleTick runs due jobs, then delivers and works until a round finds nothing", async () => {
  const { platform, calls } = fakePlatform({
    jobs: ["support.sla.sweep"],
    // Round 1 delivers two events and the loop works; round 2 delivers the
    // event that work published and the loop is idle; round 3 is quiet.
    drains: [2, 1, 0],
    loop: [true, false, false],
  });
  const response = await handleTick(
    signedRequest(tickBody),
    workspaceFor(platform),
    handlerOptions,
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), {
    ok: true,
    outbox: { processed: 3 },
    jobs: ["support.sla.sweep"],
    workers: [
      { plugin: "agents", id: "managed-agent", status: "idle", runs: 1 },
      { plugin: "inbox", id: "mailbox-sync", status: "skipped_disabled", runs: 0 },
    ],
    rounds: 3,
    more: false,
    durationMs: 0,
  });
  assert.deepEqual(calls, [
    `jobs:${organizationId}`,
    "drain",
    `loops:${organizationId}`,
    "drain",
    `loops:${organizationId}`,
    "drain",
    `loops:${organizationId}`,
  ]);
});

test("handleTick accepts an empty body and a body without an organization", async () => {
  for (const body of ["", "{}", JSON.stringify({ scheduledAt: "now" })]) {
    const { platform, calls } = fakePlatform();
    const response = await handleTick(
      signedRequest(body),
      workspaceFor(platform),
      handlerOptions,
    );
    assert.equal(response.status, 200);
    assert.equal(((await response.json()) as { ok: boolean }).ok, true);
    assert.deepEqual(calls, [
      `jobs:${organizationId}`,
      "drain",
      `loops:${organizationId}`,
    ]);
  }
});

test("handleTick reports failure without echoing the error", async () => {
  const { platform } = fakePlatform();
  platform.events.drain = async () => {
    throw new Error("connect ECONNREFUSED postgres://user:hunter2@db/prod");
  };
  const originalError = console.error;
  const logged: string[] = [];
  console.error = (...args: unknown[]) => void logged.push(args.join(" "));
  try {
    const response = await handleTick(
      signedRequest(tickBody),
      workspaceFor(platform),
      handlerOptions,
    );
    assert.equal(response.status, 503);
    const text = await response.text();
    assert.equal(text, JSON.stringify({ error: "Tick could not complete" }));
    assert.ok(!logged.join("\n").includes("hunter2"));
  } finally {
    console.error = originalError;
  }
});

test("runTick stops starting rounds once the budget is spent, then delivers what the last round published", async () => {
  let clock = 0;
  const { platform, calls } = fakePlatform({
    // The loop always has more work; each round takes four seconds.
    loop: Array.from({ length: 50 }, () => true),
    drains: [0, 1, 1, 1, 7],
    onLoop: () => void (clock += 4_000),
  });
  const summary = await runTick(platform, organizationId, {
    budgetMs: 10_000,
    now: () => clock,
  });
  assert.equal(summary.more, true);
  assert.equal(summary.rounds, 3);
  assert.equal(summary.durationMs, 12_000);
  assert.deepEqual(summary.workers[0], {
    plugin: "agents",
    id: "managed-agent",
    status: "ran",
    runs: 3,
  });
  // Three round drains plus the closing drain; the fifth queued value is never read.
  assert.equal(summary.outbox.processed, 3);
  assert.equal(calls.filter((call) => call === "drain").length, 4);
  assert.equal(calls.at(-1), "drain");
});

test("runTick shares one run between concurrent ticks for the same workspace", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const { platform, calls } = fakePlatform({ onLoop: () => gate });
  const first = runTick(platform, organizationId);
  const second = runTick(platform, organizationId);
  const other = runTick(platform, "another-workspace");
  assert.equal(first, second);
  assert.notEqual(first, other);
  release();
  const [a, b] = await Promise.all([first, second, other]);
  assert.equal(a, b);
  assert.equal(calls.filter((c) => c === `jobs:${organizationId}`).length, 1);
  // The next tick after completion is a fresh run.
  const third = runTick(platform, organizationId);
  assert.notEqual(third, first);
  await third;
  assert.equal(calls.filter((c) => c === `jobs:${organizationId}`).length, 2);
});

const databaseUrl = process.env["DATABASE_URL"];
const skip = databaseUrl ? false : "DATABASE_URL not set";

test(
  "a replayed tick runs each scheduled job once per interval and each event once",
  { skip },
  async () => {
    const workspaceId = randomUUID();
    const name = `tickproof${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    let sweeps = 0;
    let delivered = 0;
    const plugin: ServerPlugin = {
      manifest: {
        name,
        version: "1.0.0",
        apiVersion: `^${PLUGIN_API_VERSION}`,
        entities: [],
        permissions: [`${name}:sweep`],
        publishes: [`${name}.swept`],
        subscribes: [`${name}.swept`],
        actions: [`${name}.sweep`],
      },
      install({ actions, bus, schedules }) {
        actions.register(name, {
          name: `${name}.sweep`,
          description: "Counts sweeps and publishes one event per sweep",
          permission: `${name}:sweep`,
          mutation: true,
          input: z.strictObject({}),
          output: z.object({ sweeps: z.number() }),
          handler: async (_input, ctx) => {
            sweeps += 1;
            await bus.publish(
              {
                id: randomUUID(),
                type: `${name}.swept`,
                aggregateId: ctx.organizationId,
                organizationId: ctx.organizationId,
                actor: ctx.actor,
                occurredAt: new Date().toISOString(),
                payload: { sweeps },
              },
              { tx: ctx.tx },
            );
            return { sweeps };
          },
        });
        bus.subscribe(`${name}.swept`, async (event) => {
          if (event.organizationId === workspaceId) delivered += 1;
        });
        schedules?.register(name, {
          action: `${name}.sweep`,
          intervalMs: 60 * 60_000,
          permissions: [`${name}:sweep`],
        });
      },
    };
    const platform = createPlatform(databaseUrl!, [...corePlugins, plugin]);
    try {
      await platform.migrate();
      const workspace = {
        config: { organizationId: workspaceId },
        platform,
      } as unknown as Workspace;
      const body = JSON.stringify({ organizationId: workspaceId });
      const send = () => {
        const timestamp = String(Math.floor(Date.now() / 1000));
        return handleTick(
          new Request("https://workspace.test/api/internal/tick", {
            method: "POST",
            headers: {
              "X-OwnEverything-Timestamp": timestamp,
              "X-OwnEverything-Signature": signTimestampedHmac(
                "v1",
                secret,
                timestamp,
                body,
              ),
            },
            body,
          }),
          workspace,
          { secret },
        );
      };

      const first = await send();
      assert.equal(first.status, 200);
      const firstSummary = (await first.json()) as {
        jobs: string[];
        outbox: { processed: number };
      };
      // Core's own scheduled jobs run beside this plugin's.
      assert.ok(firstSummary.jobs.includes(`${name}.sweep`));
      assert.ok(firstSummary.outbox.processed >= 1);
      assert.equal(sweeps, 1);
      assert.equal(delivered, 1);

      // The scheduler retries, or a second scheduler fires in the same interval.
      const [second, third] = await Promise.all([send(), send()]);
      assert.equal(second.status, 200);
      assert.equal(third.status, 200);
      assert.equal(sweeps, 1);
      assert.equal(delivered, 1);
    } finally {
      await platform.close();
    }
  },
);
