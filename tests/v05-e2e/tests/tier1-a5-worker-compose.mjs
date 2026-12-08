import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { runWorkerCli } from "../lib/cli.mjs";
import { pollUntil } from "./helpers.mjs";

export function registerTier1A5(registry) {
  registry.register({
    id: "T1-A5-01",
    tier: 1,
    area: "A5",
    features: ["F12", "A5"],
    requires: ["http", "cli", "db"],
    status: "M0/M1",
    title: "Unified Worker CLI status and once",
    async run(harness) {
      await harness.withWorkspace({ embeddedWorker: "0" }, async ({ databaseUrl, organizationId }) => {
        const statusRes = await runWorkerCli(harness.config.repoRoot, ["status"], {
          databaseUrl,
          organizationId,
        });
        assert.equal(statusRes.code, 0, `pnpm worker status failed: ${statusRes.stderr}`);
        const statusJson = JSON.parse(statusRes.stdout);
        assert.equal(typeof statusJson.pending, "number");
        assert.equal(typeof statusJson.failed, "number");
        assert.equal(statusJson.organizationId, organizationId);
        assert.ok(Array.isArray(statusJson.jobs));
        assert.ok(Array.isArray(statusJson.workers));

        const onceRes = await runWorkerCli(harness.config.repoRoot, ["once"], {
          databaseUrl,
          organizationId,
        });
        assert.equal(onceRes.code, 0, `pnpm worker once failed: ${onceRes.stderr}`);
        const onceJson = JSON.parse(onceRes.stdout.trim().split("\n").pop());
        assert.equal(typeof onceJson.processed, "number");
        assert.ok(Array.isArray(onceJson.jobs));
        assert.ok(Array.isArray(onceJson.workers));
      });
    },
  });

  registry.register({
    id: "T1-A5-02",
    tier: 1,
    area: "A5",
    features: ["F12", "A5"],
    requires: ["http", "cli", "db"],
    status: "M0/M1",
    title: "Unified Worker CLI retry <event-id>",
    async run(harness) {
      await harness.withWorkspace({ embeddedWorker: "0" }, async ({ databaseUrl, organizationId, db }) => {
        const eventId = await db.insertDeadLetterTestEvent(organizationId);
        const retryRes = await runWorkerCli(harness.config.repoRoot, ["retry", eventId], {
          databaseUrl,
          organizationId,
        });
        assert.equal(retryRes.code, 0, `pnpm worker retry failed: ${retryRes.stderr}`);
        assert.match(retryRes.stdout, /Event queued for retry/);

        const onceRes = await runWorkerCli(harness.config.repoRoot, ["once"], {
          databaseUrl,
          organizationId,
        });
        assert.equal(onceRes.code, 0, onceRes.stderr);
        const onceJson = JSON.parse(onceRes.stdout.trim().split("\n").pop());
        assert.ok(onceJson.processed >= 1, "Expected retried event to be processed on once");
      });
    },
  });

  registry.register({
    id: "T1-A5-03",
    tier: 1,
    area: "A5",
    features: ["F12", "A5"],
    requires: ["http", "cli", "db", "isolated-server"],
    status: "M0/M1",
    title: "Embedded Mode Default & Opt-Out (OWNEVERYTHING_EMBEDDED_WORKER=0)",
    async run(harness) {
      // 1. Default embedded mode ON drains outbox automatically
      await harness.withWorkspace({ embeddedWorker: "1" }, async ({ client }) => {
        await client.action("workspace.app.enable", { appId: "crm" });
        const company = await client.action("crm.company.create", {
          name: `EmbeddedOn ${randomUUID().slice(0, 6)}`,
        });
        const deal = await client.action("crm.deal.create", {
          name: "Embedded Deal",
          companyId: company.id,
          valueMinor: 25000,
          currency: "USD",
          stage: "qualified",
        });
        await client.action("crm.deal.update", {
          id: deal.id,
          expectedVersion: deal.version,
          stage: "won",
        });

        await pollUntil(async () => {
          const list = await client.action("projects.project.list", {});
          return list.find((p) => p.sourceDealId === deal.id);
        }, { label: "embedded worker drains crm.deal.won into onboarding project" });
      });

      // 2. Embedded mode OFF leaves outbox pending until standalone worker once runs
      await harness.withWorkspace({ embeddedWorker: "0" }, async ({ databaseUrl, organizationId, client, db }) => {
        await client.action("workspace.app.enable", { appId: "crm" });
        const company = await client.action("crm.company.create", {
          name: `EmbeddedOff ${randomUUID().slice(0, 6)}`,
        });
        const deal = await client.action("crm.deal.create", {
          name: "Standalone Worker Deal",
          companyId: company.id,
          valueMinor: 35000,
          currency: "USD",
          stage: "qualified",
        });
        await client.action("crm.deal.update", {
          id: deal.id,
          expectedVersion: deal.version,
          stage: "won",
        });

        await new Promise((r) => setTimeout(r, 800));
        const pendingBefore = await db.listPendingOutboxEvents(organizationId);
        assert.ok(pendingBefore.length >= 1, "Expected outbox event to remain pending when EMBEDDED_WORKER=0");

        const onceRes = await runWorkerCli(harness.config.repoRoot, ["once"], {
          databaseUrl,
          organizationId,
        });
        assert.equal(onceRes.code, 0, onceRes.stderr);

        await pollUntil(async () => {
          const list = await client.action("projects.project.list", {});
          return list.find((p) => p.sourceDealId === deal.id);
        }, { label: "standalone worker once delivers pending outbox event" });
      });
    },
  });

  registry.register({
    id: "T1-A5-04",
    tier: 1,
    area: "A5",
    features: ["F12", "A5"],
    requires: ["http", "db", "isolated-server"],
    status: "M0/M1",
    title: "OWNEVERYTHING_EMBEDDED_WORKER_LOOPS=0 Separation",
    async run(harness) {
      // 1. With OWNEVERYTHING_EMBEDDED_WORKER_LOOPS=0, outbox drains cleanly while worker loops do NOT tick
      await harness.withWorkspace(
        { embeddedWorker: "1", embeddedWorkerLoops: "0" },
        async ({ organizationId, client, db }) => {
          await client.action("workspace.app.enable", { appId: "crm" });
          const company = await client.action("crm.company.create", { name: "LoopsOffCo" });
          const deal = await client.action("crm.deal.create", {
            name: "Outbox Only Deal",
            companyId: company.id,
            valueMinor: 10000,
            currency: "USD",
            stage: "qualified",
          });
          await client.action("crm.deal.update", {
            id: deal.id,
            expectedVersion: deal.version,
            stage: "won",
          });

          // Outbox events still drain automatically even with loops=0
          await pollUntil(async () => {
            const pending = await db.listPendingOutboxEvents(organizationId);
            const projs = await client.action("projects.project.list", {});
            return pending.length === 0 && projs.some((p) => p.sourceDealId === deal.id);
          }, { label: "outbox drains with EMBEDDED_WORKER_LOOPS=0" });

          // Wait beyond managed-agent loop interval and verify worker loop never ticked/heartbeated
          await new Promise((r) => setTimeout(r, 2_300));
          const ops = await client.action("agents.operations.get", {});
          assert.equal(
            ops.worker,
            null,
            `Expected embedded worker loops not to tick when OWNEVERYTHING_EMBEDDED_WORKER_LOOPS=0, got ${JSON.stringify(ops.worker)}`,
          );
        },
      );

      // 2. Positive contrast: with OWNEVERYTHING_EMBEDDED_WORKER_LOOPS=1, starter managed-agent loop ticks and records heartbeat
      await harness.withWorkspace(
        { embeddedWorker: "1", embeddedWorkerLoops: "1" },
        async ({ client }) => {
          const ops = await pollUntil(async () => {
            const o = await client.action("agents.operations.get", {});
            return o.worker ? o : null;
          }, { label: "embedded worker loop heartbeats when OWNEVERYTHING_EMBEDDED_WORKER_LOOPS=1" });
          assert.ok(ops.worker?.lastSeenAt, "Expected worker heartbeat timestamp when loops=1");
        },
      );
    },
  });

  registry.register({
    id: "T1-A5-05",
    tier: 1,
    area: "A5",
    features: ["F13", "A5"],
    requires: ["http", "compose"],
    status: "M0/M1",
    title: "2-Container deploy/docker-compose.yml & /api/health",
    async run(harness) {
      const { services } = await harness.getComposeServices();
      assert.deepEqual(
        services,
        ["postgres", "app"],
        `Expected strictly 2 compose services [postgres, app], got ${JSON.stringify(services)}`,
      );

      await harness.withWorkspace({}, async ({ client }) => {
        const health = await client.health();
        assert.equal(health.status, 200);
        assert.equal(health.headers.get("cache-control"), "no-store");
        assert.deepEqual(health.json, {
          status: "ok",
          mode: "local",
          database: "ok",
        });
      });
    },
  });
}
