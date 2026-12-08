import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { runWorkerCli } from "../lib/cli.mjs";
import { startOwnEverythingServer } from "../lib/server.mjs";

export function registerTier2A5(registry) {
  registry.register({
    id: "T2-A5-01",
    tier: 2,
    area: "A5",
    features: ["F12", "A5"],
    requires: ["cli"],
    status: "M0/M1",
    title: "pnpm worker Without DATABASE_URL or Unknown Subcommand Exits Non-Zero",
    async run(harness) {
      const noDb = await runWorkerCli(harness.config.repoRoot, ["status"], {
        omitDatabaseUrl: true,
      });
      assert.notEqual(noDb.code, 0, "Expected non-zero exit without DATABASE_URL");
      assert.match(noDb.stderr + noDb.stdout, /Set DATABASE_URL/);

      if (harness.config.databaseUrl) {
        const badCmd = await runWorkerCli(harness.config.repoRoot, ["foo"], {
          databaseUrl: harness.config.databaseUrl,
        });
        assert.notEqual(badCmd.code, 0, "Expected non-zero exit for unknown subcommand");
        assert.match(badCmd.stderr + badCmd.stdout, /Usage: pnpm worker/);
      }
    },
  });

  registry.register({
    id: "T2-A5-02",
    tier: 2,
    area: "A5",
    features: ["F12", "A5"],
    requires: ["http", "cli", "db"],
    status: "M0/M1",
    title: "pnpm worker retry <nonexistent-uuid> Fails With Explicit Error",
    async run(harness) {
      await harness.withWorkspace({ embeddedWorker: "0" }, async ({ databaseUrl, organizationId }) => {
        const res = await runWorkerCli(
          harness.config.repoRoot,
          ["retry", randomUUID()],
          { databaseUrl, organizationId },
        );
        assert.notEqual(res.code, 0);
        assert.match(res.stderr + res.stdout, /No failed event with that ID/);
      });
    },
  });

  registry.register({
    id: "T2-A5-03",
    tier: 2,
    area: "A5",
    features: ["F12", "A5"],
    requires: ["http", "cli", "db"],
    status: "M0/M1",
    title: "pnpm worker status and once Omit Per-Org Jobs/Workers When OWNEVERYTHING_ORGANIZATION_ID Unset",
    async run(harness) {
      await harness.withWorkspace({ embeddedWorker: "0" }, async ({ databaseUrl }) => {
        const statusRes = await runWorkerCli(harness.config.repoRoot, ["status"], {
          databaseUrl,
          organizationId: null,
        });
        assert.equal(statusRes.code, 0, statusRes.stderr);
        const statusJson = JSON.parse(statusRes.stdout);
        assert.equal(statusJson.organizationId, null);

        const onceRes = await runWorkerCli(harness.config.repoRoot, ["once"], {
          databaseUrl,
          organizationId: null,
        });
        assert.equal(onceRes.code, 0, onceRes.stderr);
        const onceJson = JSON.parse(onceRes.stdout.trim().split("\n").pop());
        assert.equal(typeof onceJson.processed, "number");
        assert.equal(onceJson.jobs, undefined);
        assert.equal(onceJson.workers, undefined);
      });
    },
  });

  registry.register({
    id: "T2-A5-04",
    tier: 2,
    area: "A5",
    features: ["F13", "A5"],
    requires: ["http", "isolated-server"],
    status: "M0/M1",
    title: "GET /api/health Returns 503 Unavailable When Database Is Unreachable Without Leaking Credentials",
    async run(harness) {
      const unreachableUrl = "postgres://owneverything:secretpgpass@127.0.0.1:59999/nonexistent_test_db";
      harness.secretRegistry.add("unreachable_pg_pass", "secretpgpass");
      const srv = await startOwnEverythingServer(harness.config.repoRoot, {
        databaseUrl: unreachableUrl,
        mode: "local",
        waitHealthStatus: 503,
        waitForSetupCode: false,
        secretRegistry: harness.secretRegistry,
      });
      try {
        assert.equal(srv.health.status, 503);
        assert.deepEqual(srv.health.body, {
          status: "unavailable",
          mode: "local",
          database: "unavailable",
        });
        assert.equal(JSON.stringify(srv.health.body).includes("secretpgpass"), false);
      } finally {
        await srv.stop();
      }
    },
  });

  registry.register({
    id: "T2-A5-05",
    tier: 2,
    area: "A5",
    features: ["F13", "A5"],
    requires: ["http", "isolated-server"],
    status: "M0/M1",
    title: "GET /api/health Returns 503 Misconfigured When Auth Config Is Partially Missing",
    async run(harness) {
      const srv = await startOwnEverythingServer(harness.config.repoRoot, {
        databaseUrl: harness.config.databaseUrl ?? "postgres://127.0.0.1:5432/test",
        mode: "local",
        authSecret: "",
        omitKeys: ["OWNEVERYTHING_AUTH_SECRET"],
        waitHealthStatus: 503,
        waitForSetupCode: false,
        secretRegistry: harness.secretRegistry,
      });
      try {
        assert.equal(srv.health.status, 503);
        assert.deepEqual(srv.health.body, {
          status: "unavailable",
          mode: "misconfigured",
        });
      } finally {
        await srv.stop();
      }
    },
  });
}
