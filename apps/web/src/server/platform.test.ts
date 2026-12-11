import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { CompanyRecord, DealRecord } from "@owneverything/contracts";
import { serverPlugin as crm } from "@owneverything/mod-crm/server";
import {
  call,
  composePlatform,
  createTestPlatform,
  defaultRolePermissions,
  expectActionError,
  servicePrincipal,
  skipWithoutDatabase,
} from "@owneverything/testing";
import { bootMigrate } from "../../scripts/boot-migrate.ts";
import { defaultPlugins } from "./platform.ts";
import { rolePermissions } from "./workspace.ts";
import { approvalExample } from "./customer-plugin.example.ts";

test(
  "customer approval plugin is enforced through real persisted actions",
  skipWithoutDatabase(),
  async () => {
    const { platform, organizationId, close } = await createTestPlatform({
      plugins: [crm, approvalExample],
      enableApps: ["crm"],
    });
    const execute = call(
      platform,
      servicePrincipal(
        organizationId,
        crm.manifest.permissions,
        "example-operator",
      ),
    );
    try {
      const company = CompanyRecord.parse(
        await execute("crm.company.create", { name: "Fictional example" }),
      );
      const deal = {
        name: "Approval example",
        companyId: company.id,
        valueMinor: 10000,
        currency: "USD",
        stage: "won",
      };
      await expectActionError(
        execute("crm.deal.create", deal),
        "INVALID_INPUT",
        /Approve/,
      );
      const approved = DealRecord.parse(
        await execute("crm.deal.create", {
          ...deal,
          attributes: { "deal-approval.approved": true },
        }),
      );
      assert.equal(approved.stage, "won");
      assert.equal(
        platform.actions.describe().find((a) => a.name === "crm.deal.create")
          ?.override,
        "deal-approval",
      );
      await assert.rejects(
        execute("crm.deal.create", {
          ...deal,
          attributes: { "deal-approval.approved": "yes" },
        }),
      );
      const { version, ...fields } = approved;
      await expectActionError(
        execute("crm.deal.update", {
          ...fields,
          expectedVersion: version,
          attributes: {},
        }),
        "INVALID_INPUT",
        /Approve/,
      );
    } finally {
      await close();
    }
  },
);

test(
  "defaultPlugins starts without crashing when optional env vars are unset or empty and inspects disabled/unconfigured worker loops cleanly",
  skipWithoutDatabase(),
  async () => {
    const execFileAsync = promisify(execFile);
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        `
          import { randomUUID } from "node:crypto";
          import { createPlatform, defaultPlugins } from "./src/server/platform.ts";
          const platform = createPlatform(process.env.DATABASE_URL, defaultPlugins);
          try {
            await platform.migrate();
            const statuses = await platform.workers.inspect(randomUUID());
            console.log(JSON.stringify(statuses));
          } finally {
            await platform.close();
          }
        `,
      ],
      {
        cwd: new URL("../..", import.meta.url),
        env: {
          ...process.env,
          OWNEVERYTHING_AGENT_ENCRYPTION_KEY: "",
          OWNEVERYTHING_INBOX_ENCRYPTION_KEY: "",
          OWNEVERYTHING_INBOX_GOOGLE_CLIENT_ID: "",
          OWNEVERYTHING_INBOX_GOOGLE_CLIENT_SECRET: "",
          OWNEVERYTHING_SLACK_TEAM_ID: "",
          OWNEVERYTHING_SLACK_BOT_TOKEN: "",
          OWNEVERYTHING_REMOTE_PLUGINS_LOCAL_ARTIFACTS: "",
          OWNEVERYTHING_NANGO_URL: "",
          OWNEVERYTHING_NANGO_SECRET_KEY: "",
          OWNEVERYTHING_AGENTMAIL_API_URL: "",
          OWNEVERYTHING_PUBLIC_URL: "not-a-valid-url",
        },
      },
    );
    const statuses = JSON.parse(stdout.trim().split("\n").pop()!) as Array<{
      plugin: string;
      id: string;
      enabled: boolean;
      ready: boolean;
    }>;
    assert.deepEqual(
      statuses.map((s) => `${s.plugin}:${s.id}`).sort(),
      [
        "agents:agent-heartbeats",
        "agents:agent-runs",
        "agents:managed-agent",
        "crm:enrich",
        "inbox:mailbox-sync",
        "memory:slack-reply",
        "remote-plugins:external-app-webhooks",
        "remote-plugins:external-tool-executions",
        "remote-plugins:remote-runs",
        "support:email-replies",
        "workspace:notification-delivery",
      ],
    );
    // No valid public URL, so no Slack adapter: the core delivery loop is
    // always enabled and reports itself unconfigured.
    const delivery = statuses.find((s) => s.id === "notification-delivery");
    assert.equal(delivery?.enabled, true);
    assert.equal(delivery?.ready, false);
    const agentRuns = statuses.find((s) => s.plugin === "agents" && s.id === "agent-runs");
    const agentHeartbeats = statuses.find((s) => s.plugin === "agents" && s.id === "agent-heartbeats");
    const inbox = statuses.find((s) => s.plugin === "inbox");
    const remote = statuses.find((s) => s.plugin === "remote-plugins");
    assert.equal(agentRuns?.enabled, true);
    assert.equal(agentRuns?.ready, true);
    assert.equal(agentHeartbeats?.enabled, true);
    assert.equal(agentHeartbeats?.ready, true);
    assert.equal(inbox?.enabled, false);
    assert.equal(inbox?.ready, false);
    assert.equal(remote?.enabled, false);
    assert.equal(remote?.ready, false);
    // Support is a catalog app: its reply worker stays off until it is enabled.
    const support = statuses.find((s) => s.plugin === "support");
    assert.equal(support?.enabled, false);
    assert.equal(support?.ready, false);
  },
);

test("bootMigrate skips demo mode and fails closed on missing OWNEVERYTHING_AUTH_SECRET", async () => {
  const demo = await bootMigrate({});
  assert.deepEqual(demo, { migrated: false, reason: "demo" });

  await assert.rejects(
    () =>
      bootMigrate({
        DATABASE_URL: "postgres://owneverything:owneverything@localhost:5432/owneverything_test",
        OWNEVERYTHING_AUTH_MODE: "local",
        OWNEVERYTHING_PUBLIC_URL: "http://localhost:3000",
        OWNEVERYTHING_ORGANIZATION_ID: "local",
        OWNEVERYTHING_AUTH_SECRET: "",
      }),
    /OWNEVERYTHING_AUTH_SECRET/,
  );
});

test(
  "bootMigrate applies migrations idempotently against Postgres when configured",
  skipWithoutDatabase(),
  async () => {
    const result = await bootMigrate({
      DATABASE_URL: process.env["DATABASE_URL"]!,
      OWNEVERYTHING_AUTH_MODE: "local",
      OWNEVERYTHING_PUBLIC_URL: "http://localhost:3000",
      OWNEVERYTHING_ORGANIZATION_ID: "boot-migrate-test",
      OWNEVERYTHING_AUTH_SECRET: "boot-migrate-test-secret-at-least-32-characters",
    });
    assert.deepEqual(result, { migrated: true });
  },
);

test("disabled server modules expose no actions and invalid plugin versions fail composition", async () => {
  const platform = composePlatform([]);
  try {
    assert.deepEqual(platform.actions.describe(), []);
    assert.throws(
      () => platform.actions.get("crm.deal.list"),
      /Unknown action/,
    );
  } finally {
    await platform.close();
  }
  assert.throws(
    () =>
      composePlatform([
        { ...crm, manifest: { ...crm.manifest, apiVersion: "^0.1.0" } },
      ]),
    /requires API/,
  );
});

test("default composition exposes core workspace directory actions to every role", async () => {
  const platform = composePlatform(defaultPlugins);
  try {
    const names = platform.actions.describe().map((a) => a.name);
    for (const name of ["workspace.company.list", "workspace.member.list"])
      assert.ok(names.includes(name), name);
    // Removed in plugin API 0.4 (ADR 0014); modules invoke workspace.* instead.
    for (const removed of [
      "projects.company.list",
      "projects.member.list",
      "support.company.list",
      "support.member.list",
      "documents.member.list",
      "messaging.member.list",
    ])
      assert.ok(!names.includes(removed), removed);
    for (const role of ["owner", "editor", "viewer"] as const)
      for (const permission of ["customer:read", "member:read"])
        assert.ok(
          rolePermissions[role].includes(permission),
          `${role} ${permission}`,
        );
  } finally {
    await platform.close();
  }
});

test("the harness default role map matches the reference installation's map", () => {
  const derived = defaultRolePermissions(
    defaultPlugins.map((plugin) => plugin.manifest),
  );
  for (const role of ["owner", "editor", "viewer"] as const)
    assert.deepEqual(
      [...derived[role]].sort(),
      [...rolePermissions[role]].sort(),
      role,
    );
});

test(
  "customer approval example works with partial-patch crm.deal.update calls",
  skipWithoutDatabase(),
  async () => {
    const { platform, organizationId, close } = await createTestPlatform({
      plugins: [crm, approvalExample],
      enableApps: ["crm"],
    });
    const execute = call(
      platform,
      servicePrincipal(
        organizationId,
        crm.manifest.permissions,
        "example-operator",
      ),
    );
    try {
      const company = CompanyRecord.parse(
        await execute("crm.company.create", { name: "Fictional partial" }),
      );
      const open = DealRecord.parse(
        await execute("crm.deal.create", {
          name: "Partial approval",
          companyId: company.id,
          valueMinor: 5000,
          currency: "USD",
          stage: "proposal",
        }),
      );
      const updated = DealRecord.parse(
        await execute("crm.deal.update", {
          id: open.id,
          expectedVersion: open.version,
          valueMinor: 7500,
        }),
      );
      assert.equal(updated.valueMinor, 7500);
      assert.equal(updated.stage, "proposal");
      await expectActionError(
        execute("crm.deal.update", {
          id: open.id,
          expectedVersion: updated.version,
          stageKey: "won",
        }),
        "INVALID_INPUT",
        /Approve/,
      );
    } finally {
      await close();
    }
  },
);
