import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { z } from "zod";
import { PLUGIN_API_VERSION } from "@owneverything/contracts";
import { setWorkspaceAppEnabled, type ServerPlugin } from "@owneverything/core";
import {
  corePlugins,
  createPlatform,
  defineServerHost,
  resolveOutboxAndWorkerMode,
} from "../server/index.ts";
import { runWorkerCli } from "./worker.ts";

const execFileAsync = promisify(execFile);
const url = process.env["DATABASE_URL"];
const skip = url ? false : "DATABASE_URL not set";

async function captureLogs(fn: () => Promise<void>): Promise<string[]> {
  const originalLog = console.log;
  const originalWarn = console.warn;
  const lines: string[] = [];
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  console.warn = () => {};
  try {
    await fn();
    return lines;
  } finally {
    console.log = originalLog;
    console.warn = originalWarn;
  }
}

function makeTestPlugin(
  name: string,
  loopId: string,
  onRun: () => void,
  readiness?: () => { ready: true } | { ready: false; reason: string },
): ServerPlugin {
  return {
    manifest: {
      name,
      version: "1.0.0",
      apiVersion: `^${PLUGIN_API_VERSION}`,
      entities: [],
      permissions: [],
      publishes: [],
      subscribes: [],
      actions: [],
    },
    install({ workers }) {
      workers?.register(name, {
        id: loopId,
        idleIntervalMs: 100,
        busyIntervalMs: 50,
        ...(readiness ? { readiness } : {}),
        async runOnce() {
          onRun();
          return false;
        },
      });
    },
  };
}

test("runWorkerCli validates DATABASE_URL and subcommands", async () => {
  const host = defineServerHost({
    plugins: [...corePlugins],
    rolePermissions: { owner: [], editor: [], viewer: [] },
  });
  const previousUrl = process.env["DATABASE_URL"];
  try {
    delete process.env["DATABASE_URL"];
    await assert.rejects(
      () => runWorkerCli(host, ["status"]),
      /Set DATABASE_URL/,
    );
    process.env["DATABASE_URL"] = "postgres://unused:unused@127.0.0.1:5432/unused";
    await assert.rejects(
      () => runWorkerCli(host, ["unknown-cmd"]),
      /Usage: pnpm worker/,
    );
  } finally {
    if (previousUrl === undefined) delete process.env["DATABASE_URL"];
    else process.env["DATABASE_URL"] = previousUrl;
  }
});

test(
  "runWorkerCli once, status, and retry respect organizationId and enabled-app gating",
  { skip },
  async () => {
    const organizationId = randomUUID();
    let inboxRuns = 0;
    let agentRuns = 0;

    const host = defineServerHost({
      plugins: [
        ...corePlugins,
        makeTestPlugin("inbox", "mailbox-sync", () => {
          inboxRuns += 1;
        }),
        makeTestPlugin(
          "agents",
          "managed-agent",
          () => {
            agentRuns += 1;
          },
          () => ({ ready: false, reason: "Missing test key" }),
        ),
      ],
      rolePermissions: { owner: [], editor: [], viewer: [] },
    });

    const platform = createPlatform(url!, host.plugins);
    await platform.migrate();
    await platform.close();

    const prevOrg = process.env["OWNEVERYTHING_ORGANIZATION_ID"];
    const prevEmbedded = process.env["OWNEVERYTHING_EMBEDDED_WORKER"];
    try {
      delete process.env["OWNEVERYTHING_ORGANIZATION_ID"];
      delete process.env["OWNEVERYTHING_EMBEDDED_WORKER"];

      // Without orgId: status omits org enablement, once omits jobs/workers.
      const statusNoOrg = await captureLogs(() => runWorkerCli(host, ["status"]));
      const parsedNoOrg = JSON.parse(statusNoOrg.join("\n"));
      assert.equal(typeof parsedNoOrg.pending, "number");
      assert.equal(typeof parsedNoOrg.failed, "number");
      assert.ok(Array.isArray(parsedNoOrg.failures));
      assert.equal(parsedNoOrg.organizationId, null);
      assert.equal(parsedNoOrg.embeddedWorker, true);
      // Core's suppression-mirror + delivery + email-reconcile + approval-lifecycle loops plus the two test loops.
      assert.equal(parsedNoOrg.workers.length, 6);

      const onceNoOrg = await captureLogs(() => runWorkerCli(host, ["once"]));
      const parsedOnceNoOrg = JSON.parse(onceNoOrg.join("\n"));
      assert.equal(typeof parsedOnceNoOrg.processed, "number");
      assert.equal("workers" in parsedOnceNoOrg, false);

      // With orgId: inbox is disabled by default, agents is enabled but unconfigured.
      process.env["OWNEVERYTHING_ORGANIZATION_ID"] = organizationId;
      process.env["OWNEVERYTHING_EMBEDDED_WORKER"] = "0";
      const statusWithOrg = await captureLogs(() => runWorkerCli(host, ["status"]));
      const parsedStatus = JSON.parse(statusWithOrg.join("\n"));
      assert.equal(parsedStatus.organizationId, organizationId);
      assert.equal(parsedStatus.embeddedWorker, false);
      assert.deepEqual(
        parsedStatus.workers.map((w: { plugin: string; id: string; enabled: boolean; ready: boolean }) => ({
          plugin: w.plugin,
          id: w.id,
          enabled: w.enabled,
          ready: w.ready,
        })),
        [
          // Core is always enabled; suppression-mirror and delivery need adapters while email-reconcile and approval-lifecycle are ready.
          { plugin: "workspace", id: "suppression-mirror", enabled: true, ready: false },
          { plugin: "workspace", id: "notification-delivery", enabled: true, ready: false },
          { plugin: "workspace", id: "email-reconcile", enabled: true, ready: true },
          { plugin: "workspace", id: "approval-lifecycle", enabled: true, ready: true },
          { plugin: "inbox", id: "mailbox-sync", enabled: false, ready: false },
          { plugin: "agents", id: "managed-agent", enabled: true, ready: false },
        ],
      );

      const onceWithOrg = await captureLogs(() => runWorkerCli(host, ["once"]));
      const parsedOnce = JSON.parse(onceWithOrg.join("\n"));
      assert.equal(inboxRuns, 0);
      assert.equal(agentRuns, 0);
      assert.deepEqual(
        parsedOnce.workers.map((w: { plugin: string; id: string; status: string }) => ({
          plugin: w.plugin,
          id: w.id,
          status: w.status,
        })),
        [
          { plugin: "workspace", id: "suppression-mirror", status: "skipped_unconfigured" },
          { plugin: "workspace", id: "notification-delivery", status: "skipped_unconfigured" },
          { plugin: "workspace", id: "email-reconcile", status: "idle" },
          { plugin: "workspace", id: "approval-lifecycle", status: "idle" },
          { plugin: "inbox", id: "mailbox-sync", status: "skipped_disabled" },
          { plugin: "agents", id: "managed-agent", status: "skipped_unconfigured" },
        ],
      );

      await assert.rejects(
        () => runWorkerCli(host, ["retry", randomUUID()]),
        /No failed event/,
      );
    } finally {
      if (prevOrg === undefined) delete process.env["OWNEVERYTHING_ORGANIZATION_ID"];
      else process.env["OWNEVERYTHING_ORGANIZATION_ID"] = prevOrg;
      if (prevEmbedded === undefined) delete process.env["OWNEVERYTHING_EMBEDDED_WORKER"];
      else process.env["OWNEVERYTHING_EMBEDDED_WORKER"] = prevEmbedded;
    }
  },
);

test(
  "platform.workers.start toggles loops dynamically when apps are enabled or disabled in Postgres",
  { skip },
  async () => {
    const organizationId = randomUUID();
    let inboxRuns = 0;

    const platform = createPlatform(url!, [
      ...corePlugins,
      makeTestPlugin("inbox", "mailbox-sync", () => {
        inboxRuns += 1;
      }),
    ]);

    try {
      await platform.migrate();
      platform.workers.start(organizationId);
      // Idempotent second start call must be a no-op.
      platform.workers.start(organizationId);

      await sleep(250);
      assert.equal(inboxRuns, 0, "disabled app must not execute while disabled");

      await setWorkspaceAppEnabled(platform.db, organizationId, "inbox", true);
      for (let i = 0; i < 20 && inboxRuns === 0; i += 1) {
        await sleep(50);
      }
      assert.ok(inboxRuns >= 1, "enabling inbox must start loop without restart");

      await setWorkspaceAppEnabled(platform.db, organizationId, "inbox", false);
      await sleep(200);
      const runsAfterDisable = inboxRuns;
      await sleep(250);
      assert.equal(
        inboxRuns,
        runsAfterDisable,
        "disabling inbox must pause loop without restart",
      );
    } finally {
      await platform.close();
    }
  },
);

test("resolveOutboxAndWorkerMode resolves off, poll, and event-driven modes cleanly", () => {
  assert.equal(resolveOutboxAndWorkerMode({}), "poll");
  assert.equal(
    resolveOutboxAndWorkerMode({ OWNEVERYTHING_EMBEDDED_WORKER: "1" }),
    "event-driven",
  );
  assert.equal(
    resolveOutboxAndWorkerMode({ OWNEVERYTHING_OUTBOX_MODE: "event-driven" }),
    "event-driven",
  );
  assert.equal(
    resolveOutboxAndWorkerMode({ OWNEVERYTHING_OUTBOX_MODE: "poll" }),
    "poll",
  );
  assert.equal(
    resolveOutboxAndWorkerMode({
      OWNEVERYTHING_EMBEDDED_WORKER: "1",
      OWNEVERYTHING_OUTBOX_MODE: "poll",
    }),
    "poll",
  );
  assert.equal(
    resolveOutboxAndWorkerMode({ OWNEVERYTHING_EMBEDDED_WORKER: "0" }),
    "off",
  );
  assert.equal(
    resolveOutboxAndWorkerMode({
      OWNEVERYTHING_EMBEDDED_WORKER: "0",
      OWNEVERYTHING_OUTBOX_MODE: "event-driven",
    }),
    "off",
  );
  assert.equal(
    resolveOutboxAndWorkerMode({
      OWNEVERYTHING_EMBEDDED_WORKER: "0",
      OWNEVERYTHING_OUTBOX_MODE: "poll",
    }),
    "off",
  );
  assert.equal(
    resolveOutboxAndWorkerMode({
      OWNEVERYTHING_EMBEDDED_WORKER: "",
      OWNEVERYTHING_OUTBOX_MODE: "",
    }),
    "poll",
  );
  assert.throws(
    () =>
      resolveOutboxAndWorkerMode({
        OWNEVERYTHING_EMBEDDED_WORKER: "true",
      }),
    /Invalid OWNEVERYTHING_EMBEDDED_WORKER/,
  );
  assert.throws(
    () =>
      resolveOutboxAndWorkerMode({
        OWNEVERYTHING_OUTBOX_MODE: "polling",
      }),
    /Invalid OWNEVERYTHING_OUTBOX_MODE/,
  );
});

test(
  "getWorkspace starts embedded worker in resolved mode (event-driven, poll, or off)",
  { skip },
  async () => {
    const script = `
      import { randomUUID } from "node:crypto";
      import { setTimeout as sleep } from "node:timers/promises";
      import { PLUGIN_API_VERSION } from "@owneverything/contracts";
      import { PostgresOutboxEventBus } from "@owneverything/core";
      import { corePlugins, configureServerHost, createPlatform, defineServerHost, getWorkspace, resolveOutboxAndWorkerMode } from "./src/server/index.ts";

      let workerTicked = false;
      let eventHandled = false;
      const testPlugin = {
        manifest: { name: "memory", version: "1.0.0", apiVersion: "^" + PLUGIN_API_VERSION, entities: [], permissions: [], publishes: [], subscribes: ["test.embedded.ping"], actions: [] },
        install({ bus, workers }) {
          bus.subscribe("test.embedded.ping", async () => {
            eventHandled = true;
          });
          workers?.register("memory", {
            id: "slack-reply",
            idleIntervalMs: 100,
            async runOnce() {
              workerTicked = true;
              return false;
            },
          });
        },
      };

      const host = defineServerHost({
        plugins: [...corePlugins, testPlugin],
        rolePermissions: { owner: [], editor: [], viewer: [] },
      });
      const setupPlatform = createPlatform(process.env.DATABASE_URL, host.plugins);
      await setupPlatform.migrate();
      await setupPlatform.close();

      configureServerHost(host);
      const ws = getWorkspace();
      const mode = resolveOutboxAndWorkerMode(process.env);
      if (process.env["TEST_EXTERNAL_PUBLISH"] === "1") {
        // Simulate a separate CLI process inserting into outbox without calling ws.platform.events.notify().
        const externalBus = new PostgresOutboxEventBus(ws.platform.db);
        await externalBus.publish({
          id: randomUUID(),
          type: "test.embedded.ping",
          aggregateId: randomUUID(),
          organizationId: ws.config.organizationId,
          actor: { kind: "service", id: "external-cli-test" },
          occurredAt: new Date().toISOString(),
          payload: {},
        });
      } else {
        await ws.platform.db.transaction(async (tx) => {
          await ws.platform.events.publish(
            {
              id: randomUUID(),
              type: "test.embedded.ping",
              aggregateId: randomUUID(),
              organizationId: ws.config.organizationId,
              actor: { kind: "service", id: "worker-test" },
              occurredAt: new Date().toISOString(),
              payload: {},
            },
            { tx },
          );
        });
      }
      const expectEvents = mode !== "off";
      const expectLoops =
        expectEvents && process.env["OWNEVERYTHING_EMBEDDED_WORKER_LOOPS"] !== "0";
      const startedAt = Date.now();
      const deadline = startedAt + 3000;
      const minNegativeWaitMs = expectEvents ? 300 : 650;
      while (Date.now() < deadline) {
        const positiveDone =
          (!expectEvents || eventHandled) && (!expectLoops || workerTicked);
        const negativeDone =
          (expectEvents && expectLoops) ||
          Date.now() - startedAt >= minNegativeWaitMs;
        if (positiveDone && negativeDone) break;
        await sleep(25);
      }
      console.log(JSON.stringify({ mode, ticked: workerTicked, eventHandled }));
      await ws.platform.close();
    `;

    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      DATABASE_URL: url!,
      OWNEVERYTHING_AUTH_MODE: "local",
      OWNEVERYTHING_PUBLIC_URL: "http://127.0.0.1:3000",
      OWNEVERYTHING_AUTH_SECRET: "embedded-worker-test-secret-at-least-32-chars",
      OWNEVERYTHING_ORGANIZATION_ID: randomUUID(),
    };
    delete baseEnv["OWNEVERYTHING_EMBEDDED_WORKER"];
    delete baseEnv["OWNEVERYTHING_OUTBOX_MODE"];
    delete baseEnv["OWNEVERYTHING_EMBEDDED_WORKER_LOOPS"];

    // Unset env defaults to "poll" so external CLI outbox inserts are delivered.
    const unsetDefaultRun = await execFileAsync(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", script],
      {
        cwd: new URL("../..", import.meta.url),
        env: { ...baseEnv, TEST_EXTERNAL_PUBLISH: "1" },
      },
    );
    assert.deepEqual(
      JSON.parse(unsetDefaultRun.stdout.trim().split("\n").pop()!),
      { mode: "poll", ticked: true, eventHandled: true },
    );

    const enabledRun = await execFileAsync(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", script],
      {
        cwd: new URL("../..", import.meta.url),
        env: { ...baseEnv, OWNEVERYTHING_EMBEDDED_WORKER: "1" },
      },
    );
    assert.deepEqual(
      JSON.parse(enabledRun.stdout.trim().split("\n").pop()!),
      { mode: "event-driven", ticked: true, eventHandled: true },
    );

    const explicitPollOverrideRun = await execFileAsync(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", script],
      {
        cwd: new URL("../..", import.meta.url),
        env: {
          ...baseEnv,
          OWNEVERYTHING_EMBEDDED_WORKER: "1",
          OWNEVERYTHING_OUTBOX_MODE: "poll",
          TEST_EXTERNAL_PUBLISH: "1",
        },
      },
    );
    assert.deepEqual(
      JSON.parse(explicitPollOverrideRun.stdout.trim().split("\n").pop()!),
      { mode: "poll", ticked: true, eventHandled: true },
    );

    const disabledRun = await execFileAsync(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", script],
      {
        cwd: new URL("../..", import.meta.url),
        env: { ...baseEnv, OWNEVERYTHING_EMBEDDED_WORKER: "0" },
      },
    );
    assert.deepEqual(
      JSON.parse(disabledRun.stdout.trim().split("\n").pop()!),
      { mode: "off", ticked: false, eventHandled: false },
    );

    const loopsDisabledRun = await execFileAsync(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", script],
      {
        cwd: new URL("../..", import.meta.url),
        env: {
          ...baseEnv,
          OWNEVERYTHING_EMBEDDED_WORKER: "1",
          OWNEVERYTHING_EMBEDDED_WORKER_LOOPS: "0",
        },
      },
    );
    assert.deepEqual(
      JSON.parse(loopsDisabledRun.stdout.trim().split("\n").pop()!),
      { mode: "event-driven", ticked: false, eventHandled: true },
    );
  },
);

test(
  "event-driven jobs and workers honor nextWakeAt, clamp >32-bit delays, wake on batchApprove, and refresh enabledApps on workspace.app.enable",
  { skip },
  async () => {
    const organizationId = randomUUID();
    const userId = randomUUID();
    let calendarJobRuns = 0;
    let calendarWakeDate: Date | null = null;
    let calendarLastRunAtSeen: Date | undefined;
    let sawUndefinedLastRunAtAfterBoot = false;
    let inboxRuns = 0;
    let remoteWakeRuns = 0;
    let farFutureWakeChecks = 0;

    const fakeCalendar: ServerPlugin = {
      manifest: {
        name: "calendar",
        version: "1.0.0",
        apiVersion: `^${PLUGIN_API_VERSION}`,
        entities: [],
        permissions: ["calendar:remind", "calendar:write"],
        publishes: [],
        subscribes: [],
        actions: ["calendar.reminder.deliver", "calendar.event.ping"],
      },
      install({ actions, schedules }) {
        actions.register("calendar", {
          name: "calendar.reminder.deliver",
          description: "Test reminder sweep",
          permission: "calendar:remind",
          mutation: true,
          riskTier: "admin",
          input: z.strictObject({}),
          output: z.object({ ok: z.boolean() }),
          handler: async () => {
            calendarJobRuns += 1;
            return { ok: true };
          },
        });
        actions.register("calendar", {
          name: "calendar.event.ping",
          description: "Test calendar mutation",
          permission: "calendar:write",
          mutation: true,
          riskTier: "internal_write",
          input: z.strictObject({}),
          output: z.object({ ok: z.boolean() }),
          handler: async () => ({ ok: true }),
        });
        schedules?.register("calendar", {
          action: "calendar.reminder.deliver",
          intervalMs: 60_000,
          permissions: ["calendar:remind"],
          nextWakeAt: ({ lastRunAt }) => {
            calendarLastRunAtSeen = lastRunAt;
            if (calendarJobRuns >= 1 && lastRunAt === undefined) {
              sawUndefinedLastRunAtAfterBoot = true;
            }
            return calendarWakeDate;
          },
        });
      },
    };

    const fakeInbox: ServerPlugin = {
      manifest: {
        name: "inbox",
        version: "1.0.0",
        apiVersion: `^${PLUGIN_API_VERSION}`,
        entities: [],
        permissions: [],
        publishes: [],
        subscribes: [],
        actions: [],
      },
      install({ workers }) {
        workers?.register("inbox", {
          id: "mailbox-sync",
          idleIntervalMs: 100,
          nextWakeAt: () => {
            farFutureWakeChecks += 1;
            // > 2_147_483_647 ms to verify 32-bit timer clamping does not overflow to immediate fire.
            return new Date(Date.now() + 30 * 86_400_000);
          },
          async runOnce() {
            inboxRuns += 1;
            return false;
          },
        });
      },
    };

    const fakeRemote: ServerPlugin = {
      manifest: {
        name: "remote-plugins",
        version: "1.0.0",
        apiVersion: `^${PLUGIN_API_VERSION}`,
        entities: [],
        permissions: ["remote-plugins:manage"],
        publishes: [],
        subscribes: [],
        actions: ["remote-plugins.tool.run"],
      },
      install({ actions, workers }) {
        actions.register("remote-plugins", {
          name: "remote-plugins.tool.run",
          description: "Test tool action",
          permission: "remote-plugins:manage",
          mutation: true,
          riskTier: "external_effect",
          agentInvocable: true,
          input: z.strictObject({}),
          output: z.object({ ok: z.boolean() }),
          handler: async () => ({ ok: true }),
        });
        workers?.register("remote-plugins", {
          id: "external-tool-executions",
          idleIntervalMs: 100,
          wakeActions: ["workspace.externalTool.invoke"],
          async runOnce() {
            remoteWakeRuns += 1;
            return false;
          },
        });
      },
    };

    const platform = createPlatform(url!, [
      ...corePlugins,
      fakeCalendar,
      fakeInbox,
      fakeRemote,
    ]);

    try {
      await platform.migrate();
      const { user } = await import("@owneverything/core/auth");
      const { setMembership } = await import("@owneverything/core/auth/admin");
      const now = new Date();
      await platform.db.insert(user).values({
        id: userId,
        name: "Owner",
        email: `${userId}@example.test`,
        emailVerified: false,
        createdAt: now,
        updatedAt: now,
      });
      await setMembership(platform.db, organizationId, userId, "owner");

      const ownerPrincipal = {
        organizationId,
        actor: { kind: "user" as const, id: userId },
        permissions: [
          "app:manage",
          "approval:read",
          "approval:manage",
          "calendar:write",
          "calendar:remind",
          "remote-plugins:manage",
        ],
      };

      await setWorkspaceAppEnabled(platform.db, organizationId, "calendar", true);
      await setWorkspaceAppEnabled(platform.db, organizationId, "remote-plugins", true);

      platform.events.start({ mode: "event-driven" });
      platform.jobs.start(organizationId, { mode: "event-driven" });
      platform.workers.start(organizationId, { mode: "event-driven" });

      for (
        let i = 0;
        i < 40 &&
        (calendarJobRuns < 1 ||
          !(calendarLastRunAtSeen instanceof Date) ||
          remoteWakeRuns < 1);
        i += 1
      ) {
        await sleep(25);
      }
      assert.equal(calendarJobRuns, 1);
      assert.ok(calendarLastRunAtSeen instanceof Date);
      assert.equal(inboxRuns, 0, "disabled inbox must not run on boot");

      // Enabling inbox via ActionRuntime invalidates enabledApps cache, runs boot pass,
      // and clamps the 30-day nextWakeAt timer without overflowing to 1ms spin.
      await platform.runtime.execute(
        "workspace.app.enable",
        { appId: "inbox" },
        ownerPrincipal,
        randomUUID(),
      );
      for (let i = 0; i < 40 && inboxRuns < 1; i += 1) {
        await sleep(25);
      }
      await sleep(150);
      assert.equal(inboxRuns, 1, "clamped 30-day timer must not overflow and spin");
      assert.ok(farFutureWakeChecks >= 1);

      // Scheduled job wakes at future nextWakeAt, and calendar.* resets lastRunAt.
      calendarWakeDate = new Date(Date.now() + 120);
      await platform.runtime.execute(
        "calendar.event.ping",
        {},
        ownerPrincipal,
        randomUUID(),
      );
      for (let i = 0; i < 40 && calendarJobRuns < 2; i += 1) {
        await sleep(25);
      }
      assert.equal(calendarJobRuns, 2);
      assert.equal(
        sawUndefinedLastRunAtAfterBoot,
        true,
        "calendar.* must reset lastRunAt before nextWakeAt re-evaluation",
      );

      // workspace.approval.batchApprove wakes loop matching approved action.
      const agentPrincipal = {
        organizationId,
        actor: { kind: "agent" as const, id: "agent:batch-test" },
        permissions: ["remote-plugins:manage"],
      };
      const pending = (await platform.runtime.execute(
        "remote-plugins.tool.run",
        {},
        agentPrincipal,
        randomUUID(),
      )) as { status: string; approvalId: string };
      assert.equal(pending.status, "pending_approval");
      const remoteRunsBeforeBatch = remoteWakeRuns;
      await platform.runtime.execute(
        "workspace.approval.batchApprove",
        { ids: [pending.approvalId] },
        ownerPrincipal,
        randomUUID(),
      );
      for (let i = 0; i < 40 && remoteWakeRuns <= remoteRunsBeforeBatch; i += 1) {
        await sleep(25);
      }
      assert.ok(remoteWakeRuns > remoteRunsBeforeBatch);
    } finally {
      await platform.close();
    }
  },
);

test(
  "event-driven calendar lastRunAtGen prevents mid-run overwrite and enabledApps generation rejects stale flips",
  { skip },
  async () => {
    const organizationId = randomUUID();
    const userId = `user-${randomUUID()}`;
    let releaseBootRun!: () => void;
    const bootStarted = new Promise<void>((resolve) => {
      releaseBootRun = resolve;
    });
    let resolveGate!: () => void;
    const midRunGate = new Promise<void>((resolve) => {
      resolveGate = resolve;
    });

    const lastRunAtSnapshots: Array<Date | undefined> = [];
    let calendarRuns = 0;
    let inboxRuns = 0;

    const slowCalendar: ServerPlugin = {
      manifest: {
        name: "calendar",
        version: "1.0.0",
        apiVersion: `^${PLUGIN_API_VERSION}`,
        entities: [],
        permissions: ["calendar:remind", "calendar:write"],
        publishes: [],
        subscribes: [],
        actions: ["calendar.reminder.deliver", "calendar.event.ping"],
      },
      install({ actions, schedules }) {
        actions.register("calendar", {
          name: "calendar.reminder.deliver",
          description: "Slow calendar job",
          permission: "calendar:remind",
          mutation: true,
          riskTier: "internal_write",
          input: z.strictObject({}),
          output: z.object({ ok: z.boolean() }),
          handler: async () => {
            calendarRuns += 1;
            if (calendarRuns === 1) {
              releaseBootRun();
              await midRunGate;
            }
            return { ok: true };
          },
        });
        actions.register("calendar", {
          name: "calendar.event.ping",
          description: "External calendar mutation",
          permission: "calendar:write",
          mutation: true,
          riskTier: "internal_write",
          input: z.strictObject({}),
          output: z.object({ ok: z.boolean() }),
          handler: async () => ({ ok: true }),
        });
        schedules?.register("calendar", {
          action: "calendar.reminder.deliver",
          intervalMs: 60_000,
          permissions: ["calendar:remind"],
          nextWakeAt: ({ lastRunAt }) => {
            lastRunAtSnapshots.push(lastRunAt);
            return null;
          },
        });
      },
    };

    const gatedInbox: ServerPlugin = {
      manifest: {
        name: "inbox",
        version: "1.0.0",
        apiVersion: `^${PLUGIN_API_VERSION}`,
        entities: [],
        permissions: [],
        publishes: [],
        subscribes: [],
        actions: [],
      },
      install({ workers }) {
        workers?.register("inbox", {
          id: "mailbox-sync",
          idleIntervalMs: 100,
          nextWakeAt: () => new Date(Date.now() + 25),
          async runOnce() {
            inboxRuns += 1;
            return false;
          },
        });
      },
    };

    const platform = createPlatform(url!, [
      ...corePlugins,
      slowCalendar,
      gatedInbox,
    ]);

    try {
      await platform.migrate();
      const { user } = await import("@owneverything/core/auth");
      const { setMembership } = await import("@owneverything/core/auth/admin");
      const now = new Date();
      await platform.db.insert(user).values({
        id: userId,
        name: "Owner",
        email: `${userId}@example.test`,
        emailVerified: false,
        createdAt: now,
        updatedAt: now,
      });
      await setMembership(platform.db, organizationId, userId, "owner");

      const ownerPrincipal = {
        organizationId,
        actor: { kind: "user" as const, id: userId },
        permissions: ["app:manage", "calendar:write", "calendar:remind"],
      };

      await setWorkspaceAppEnabled(platform.db, organizationId, "calendar", true);

      platform.events.start({ mode: "event-driven" });
      platform.jobs.start(organizationId, { mode: "event-driven" });
      platform.workers.start(organizationId, { mode: "event-driven" });

      await bootStarted;
      await platform.runtime.execute(
        "calendar.event.ping",
        {},
        ownerPrincipal,
        randomUUID(),
      );
      resolveGate();
      for (let i = 0; i < 40 && lastRunAtSnapshots.length < 1; i += 1) {
        await sleep(25);
      }
      assert.equal(
        lastRunAtSnapshots[0],
        undefined,
        "mid-run calendar.* mutation must keep lastRunAt undefined instead of being overwritten by runStartedAt",
      );

      // Immediate enable -> disable sequence must converge cleanly to disabled (no stale enable revive).
      await platform.runtime.execute(
        "workspace.app.enable",
        { appId: "inbox" },
        ownerPrincipal,
        randomUUID(),
      );
      await platform.runtime.execute(
        "workspace.app.disable",
        { appId: "inbox" },
        ownerPrincipal,
        randomUUID(),
      );
      const runsAfterDisable = inboxRuns;
      await sleep(120);
      assert.equal(
        inboxRuns,
        runsAfterDisable,
        "disabled inbox must not continue waking after rapid enable/disable race",
      );
    } finally {
      resolveGate();
      await platform.close();
    }
  },
);
