import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { PLUGIN_API_VERSION } from "@owneverything/contracts";
import { ActionRegistry } from "../actions/registry.ts";
import { ActionRuntime } from "../actions/runtime.ts";
import { createDb, migrateCore } from "../db/index.ts";
import { setWorkspaceAppEnabled } from "../workspace/apps.ts";
import { PortRegistry } from "./ports.ts";
import { PluginRegistry } from "./registry.ts";
import {
  WorkerLoopRegistry,
  inspectWorkerLoops,
  runWorkerLoopsOnce,
} from "./workers.ts";

const url = process.env["DATABASE_URL"];
const skip = url ? false : "DATABASE_URL not set";

function makeManifest(name: string) {
  return {
    name,
    version: "1.0.0",
    apiVersion: `^${PLUGIN_API_VERSION}`,
  };
}

test("WorkerLoopRegistry validates plugin registration, loop IDs, intervals, and duplicates", () => {
  const plugins = new PluginRegistry();
  plugins.register(makeManifest("agents"));
  const registry = new WorkerLoopRegistry(plugins);

  assert.throws(
    () =>
      registry.register("unknown", {
        id: "loop",
        runOnce: async () => false,
      }),
    /Invalid worker loop/,
  );
  assert.throws(
    () =>
      registry.register("agents", {
        id: "bad:id",
        runOnce: async () => false,
      }),
    /Invalid worker loop/,
  );
  assert.throws(
    () =>
      registry.register("agents", {
        id: "too-fast",
        idleIntervalMs: 50,
        runOnce: async () => false,
      }),
    /Invalid worker loop/,
  );
  assert.throws(
    () =>
      registry.register("agents", {
        id: "negative-busy",
        busyIntervalMs: -1,
        runOnce: async () => false,
      }),
    /Invalid worker loop/,
  );

  registry.register("agents", {
    id: "managed-agent",
    runOnce: async () => false,
  });
  assert.throws(
    () =>
      registry.register("agents", {
        id: "managed-agent",
        runOnce: async () => false,
      }),
    /Invalid worker loop/,
  );

  assert.equal(registry.list().length, 1);
  assert.equal(registry.list()[0]?.idleIntervalMs, 2000);
  assert.equal(registry.list()[0]?.busyIntervalMs, 250);
});

test(
  "inspectWorkerLoops and runWorkerLoopsOnce gate disabled apps before readiness, skip unready loops, and isolate failures",
  { skip },
  async () => {
    const { db, close } = createDb(url!);
    try {
      await migrateCore(db);
      const organizationId = randomUUID();

      const plugins = new PluginRegistry();
      plugins.register(makeManifest("inbox"));
      plugins.register(makeManifest("agents"));
      plugins.register(makeManifest("memory"));
      plugins.register(makeManifest("remote-plugins"));

      const actions = new ActionRegistry(plugins);
      const runtime = new ActionRuntime(db, actions);
      const ports = new PortRegistry(plugins);
      const registry = new WorkerLoopRegistry(plugins);

      let inboxReadinessCalls = 0;
      let inboxRuns = 0;
      let agentRuns = 0;
      let memoryRuns = 0;
      let remoteRuns = 0;

      // Catalog app (disabled by default): must not evaluate readiness or run until enabled.
      registry.register("inbox", {
        id: "mailbox-sync",
        readiness() {
          inboxReadinessCalls += 1;
          return { ready: true };
        },
        async runOnce() {
          inboxRuns += 1;
          return true;
        },
      });

      // Starter app (enabled by default), unconfigured readiness: must skip without throwing.
      registry.register("agents", {
        id: "managed-agent",
        readiness() {
          return {
            ready: false,
            reason: "OWNEVERYTHING_AGENT_ENCRYPTION_KEY is not configured",
          };
        },
        async runOnce() {
          agentRuns += 1;
          return true;
        },
      });

      // Starter app (enabled by default), throws during runOnce: must not stop subsequent loops.
      registry.register("memory", {
        id: "slack-reply",
        async runOnce() {
          memoryRuns += 1;
          throw new Error("Simulated transient Slack outage");
        },
      });

      // Catalog app (disabled by default): skipped initially, runs once enabled.
      registry.register("remote-plugins", {
        id: "remote-runs",
        async runOnce() {
          remoteRuns += 1;
          return false;
        },
      });

      const initialStatuses = await inspectWorkerLoops(
        db,
        registry.list(),
        ports,
        organizationId,
      );
      assert.equal(inboxReadinessCalls, 0);
      assert.deepEqual(
        initialStatuses.map((s) => ({
          plugin: s.plugin,
          enabled: s.enabled,
          ready: s.ready,
        })),
        [
          { plugin: "inbox", enabled: false, ready: false },
          { plugin: "agents", enabled: true, ready: false },
          { plugin: "memory", enabled: true, ready: true },
          { plugin: "remote-plugins", enabled: false, ready: false },
        ],
      );

      const firstRun = await runWorkerLoopsOnce(
        {
          db,
          runtime,
          ports,
          organizationId,
          signal: new AbortController().signal,
        },
        registry.list(),
      );
      assert.equal(inboxReadinessCalls, 0);
      assert.equal(inboxRuns, 0);
      assert.equal(agentRuns, 0);
      assert.equal(memoryRuns, 1);
      assert.equal(remoteRuns, 0);
      assert.deepEqual(
        firstRun.map((r) => ({ plugin: r.plugin, status: r.status })),
        [
          { plugin: "inbox", status: "skipped_disabled" },
          { plugin: "agents", status: "skipped_unconfigured" },
          { plugin: "memory", status: "error" },
          { plugin: "remote-plugins", status: "skipped_disabled" },
        ],
      );

      await setWorkspaceAppEnabled(db, organizationId, "inbox", true);
      await setWorkspaceAppEnabled(db, organizationId, "remote-plugins", true);

      const secondRun = await runWorkerLoopsOnce(
        {
          db,
          runtime,
          ports,
          organizationId,
          signal: new AbortController().signal,
        },
        registry.list(),
      );
      assert.equal(inboxReadinessCalls, 1);
      assert.equal(inboxRuns, 1);
      assert.equal(remoteRuns, 1);
      assert.deepEqual(
        secondRun.map((r) => ({ plugin: r.plugin, status: r.status })),
        [
          { plugin: "inbox", status: "ran" },
          { plugin: "agents", status: "skipped_unconfigured" },
          { plugin: "memory", status: "error" },
          { plugin: "remote-plugins", status: "idle" },
        ],
      );
    } finally {
      await close();
    }
  },
);
