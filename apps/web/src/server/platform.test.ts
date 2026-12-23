import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { and, eq } from "drizzle-orm";
import {
  AgentRun,
  CompanyRecord,
  CrmEnrichmentJob,
  CrmEnrichmentPort,
  DealRecord,
  DEFAULT_AGENT_AUTONOMY_POLICY,
  EmailOutboundPort,
  EnsuredCalendars,
  ExternalAppInstallResult,
  ExternalToolExecutionView,
  InvokeExternalToolResult,
  NotificationPage,
  PendingApprovalOutcome,
  PLUGIN_API_VERSION,
  WorkspaceApproval,
  type EmailOutbound,
} from "@owneverything/contracts";
import {
  coreSchema,
  dispatchOutboundEmail,
  emailDispatches,
  type Db,
  type ServerPlugin,
} from "@owneverything/core";
import { corePlugins, createPlatform as createHostPlatform } from "@owneverything/host/server";
import { createAgentsServerPlugin } from "@owneverything/mod-agents/server";
import { createCalendarServerPlugin } from "@owneverything/mod-calendar/server";
import { serverPlugin as crm } from "@owneverything/mod-crm/server";
import { createOutboundServerPlugin } from "@owneverything/mod-outbound/server";
import { createRemotePluginsServerPlugin } from "@owneverything/mod-remote-plugins/server";
import { externalToolExecutions } from "@owneverything/mod-remote-plugins/schema";
import { createSupportServerPlugin } from "@owneverything/mod-support/server";
import {
  agentPrincipal,
  call,
  composePlatform,
  createMember,
  createTestPlatform,
  defaultRolePermissions,
  enableApps,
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
          OWNEVERYTHING_OUTBOUND_ENCRYPTION_KEY: "",
          OWNEVERYTHING_GOOGLE_PLACES_API_KEY: "",
          OWNEVERYTHING_APP_ENCRYPTION_KEY: "",
          OWNEVERYTHING_AUTH_SECRET: "",
          OWNEVERYTHING_BROADCASTS_ENCRYPTION_KEY: "",
          OWNEVERYTHING_EMAIL_WEBHOOK_SIGNING_SECRET: "",
          OWNEVERYTHING_INBOX_ENCRYPTION_KEY: "",
          OWNEVERYTHING_INBOX_GOOGLE_CLIENT_ID: "",
          OWNEVERYTHING_INBOX_GOOGLE_CLIENT_SECRET: "",
          OWNEVERYTHING_RESEND_API_URL: "",
          OWNEVERYTHING_SLACK_TEAM_ID: "",
          OWNEVERYTHING_SLACK_BOT_TOKEN: "",
          OWNEVERYTHING_REMOTE_PLUGINS_LOCAL_ARTIFACTS: "",
          OWNEVERYTHING_NANGO_URL: "",
          OWNEVERYTHING_NANGO_SECRET_KEY: "",
          OWNEVERYTHING_SANDBOX_URL: "",
          OWNEVERYTHING_SANDBOX_TOKEN: "",
          OWNEVERYTHING_AGENTMAIL_API_URL: "",
          OWNEVERYTHING_UNSUBSCRIBE_SECRET: "",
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
        "automations:scheduled-jobs",
        "billing:email-deliveries",
        "billing:payment-links",
        "broadcasts:delivery-dispatch",
        "capture:doi-dispatch",
        "crm:enrich",
        "inbox:mailbox-sync",
        "memory:slack-reply",
        "outbound:sequence-dispatch",
        "remote-plugins:external-app-webhooks",
        "remote-plugins:external-tool-executions",
        "remote-plugins:remote-runs",
        "studio:publish",
        "support:email-replies",
        "workspace:approval-lifecycle",
        "workspace:email-reconcile",
        "workspace:notification-delivery",
        "workspace:suppression-mirror",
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
    // Support and Capture are catalog apps: their workers stay off until enabled.
    const support = statuses.find((s) => s.plugin === "support");
    assert.equal(support?.enabled, false);
    assert.equal(support?.ready, false);
    // Billing is a catalog app: both workers stay off until it is enabled.
    const billingWorkers = statuses.filter((s) => s.plugin === "billing");
    assert.equal(billingWorkers.length, 2);
    for (const worker of billingWorkers) {
      assert.equal(worker.enabled, false);
      assert.equal(worker.ready, false);
    }
    // Broadcasts is a catalog app: its delivery worker stays off until enabled.
    const broadcastsWorker = statuses.find((s) => s.plugin === "broadcasts");
    assert.equal(broadcastsWorker?.enabled, false);
    assert.equal(broadcastsWorker?.ready, false);
    const capture = statuses.find((s) => s.plugin === "capture");
    assert.equal(capture?.enabled, false);
    assert.equal(capture?.ready, false);
    const outboundWorker = statuses.find((s) => s.plugin === "outbound");
    assert.equal(outboundWorker?.enabled, false);
    assert.equal(outboundWorker?.ready, false);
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

test("defaultPlugins composes cleanly and leaves ScriptRunnerPort unbound when sandbox env vars are unset", async () => {
  const execFileAsync = promisify(execFile);
  const { stdout } = await execFileAsync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      `
        import { ScriptRunnerPort } from "@owneverything/contracts";
        import { composePlatform } from "@owneverything/testing";
        import { defaultPlugins } from "./src/server/platform.ts";
        const platform = composePlatform(defaultPlugins);
        try {
          console.log(JSON.stringify({
            hasCloudSandboxPlugin: Boolean(platform.ports.plugins.get("cloud-sandbox")),
            hasScriptRunnerPort: platform.ports.get(ScriptRunnerPort) !== undefined,
          }));
        } finally {
          await platform.close();
        }
      `,
    ],
    {
      cwd: new URL("../..", import.meta.url),
      env: {
        ...process.env,
        OWNEVERYTHING_SANDBOX_URL: "",
        OWNEVERYTHING_SANDBOX_TOKEN: "",
      },
    },
  );
  const parsed = JSON.parse(stdout.trim().split("\n").pop()!) as {
    hasCloudSandboxPlugin: boolean;
    hasScriptRunnerPort: boolean;
  };
  assert.deepEqual(parsed, {
    hasCloudSandboxPlugin: true,
    hasScriptRunnerPort: false,
  });
});

test("defaultPlugins fails closed to HTTPS/non-private sandbox targets when NODE_ENV is unset", async () => {
  const execFileAsync = promisify(execFile);
  const envWithoutNodeEnv: NodeJS.ProcessEnv = { ...process.env };
  delete envWithoutNodeEnv["NODE_ENV"];
  delete envWithoutNodeEnv["OWNEVERYTHING_SANDBOX_ALLOW_INSECURE_HTTP"];
  envWithoutNodeEnv["OWNEVERYTHING_SANDBOX_URL"] = "http://127.0.0.1:19999/v1/sandboxes/exec";
  envWithoutNodeEnv["OWNEVERYTHING_SANDBOX_TOKEN"] = "oec_sbx_fail_closed_test_token";

  const { stdout } = await execFileAsync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      `
        import { ScriptRunnerPort } from "@owneverything/contracts";
        import { composePlatform } from "@owneverything/testing";
        import { defaultPlugins } from "./src/server/platform.ts";
        const platform = composePlatform(defaultPlugins);
        try {
          const runner = platform.ports.get(ScriptRunnerPort);
          let message = "";
          try {
            await runner.run({
              organizationId: "org_1",
              scheduleId: "sched_1",
              scheduleRunId: "run_1",
              scriptConfig: { commandId: "node", timeoutMs: 5_000 },
              prompt: "",
            });
          } catch (err) {
            message = err instanceof Error ? err.message : String(err);
          }
          console.log(JSON.stringify({ message }));
        } finally {
          await platform.close();
        }
      `,
    ],
    {
      cwd: new URL("../..", import.meta.url),
      env: envWithoutNodeEnv,
    },
  );
  const parsed = JSON.parse(stdout.trim().split("\n").pop()!) as { message: string };
  assert.match(parsed.message, /HTTPS is required|Blocked loopback/);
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

function instrumentClientQueries(db: Db): {
  getCount: () => number;
  reset: () => void;
} {
  let count = 0;
  const wrapSqlFn = (client: {
    unsafe?: (...args: unknown[]) => unknown;
    begin?: (...args: unknown[]) => unknown;
  }) => {
    if (typeof client.unsafe === "function") {
      const origUnsafe = client.unsafe.bind(client);
      client.unsafe = (...args: unknown[]) => {
        count += 1;
        return origUnsafe(...args);
      };
    }
    if (typeof client.begin === "function") {
      const origBegin = client.begin.bind(client);
      client.begin = (...args: unknown[]) => {
        count += 1;
        const fnIndex = args.findIndex((a) => typeof a === "function");
        if (fnIndex !== -1) {
          const cb = args[fnIndex] as (txClient: unknown) => unknown;
          args[fnIndex] = (txClient: {
            unsafe?: (...a: unknown[]) => unknown;
          }) => {
            if (txClient && typeof txClient === "object") {
              wrapSqlFn(txClient);
            }
            return cb(txClient);
          };
        }
        return origBegin(...args);
      };
    }
  };
  const rootClient = (
    db as unknown as {
      $client: {
        unsafe?: (...args: unknown[]) => unknown;
        begin?: (...args: unknown[]) => unknown;
      };
    }
  ).$client;
  wrapSqlFn(rootClient);
  return {
    getCount: () => count,
    reset: () => {
      count = 0;
    },
  };
}

async function waitForCondition(
  check: () => Promise<boolean>,
  timeoutMs = 3000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting after ${timeoutMs}ms`);
    }
    await sleep(25);
  }
}

test(
  "embedded event-driven platform issues zero DB queries while idle, wakes on mutations, and returns to zero queries",
  skipWithoutDatabase(),
  async () => {
    const organizationId = randomUUID();
    const encryptionKey = randomBytes(32).toString("base64");
    const mockCrmEnrich: ServerPlugin = {
      manifest: {
        name: "test-crm-enrich",
        version: "1.0.0",
        apiVersion: `^${PLUGIN_API_VERSION}`,
        entities: [],
        permissions: [],
        publishes: [],
        subscribes: [],
        actions: [],
        provides: [CrmEnrichmentPort.key],
      },
      install({ ports }) {
        ports.provide("test-crm-enrich", CrmEnrichmentPort, {
          id: "mock-enrich",
          async enrich(input) {
            return {
              provider: "mock-enrich",
              domain: input.domain,
              websiteUrl: `https://${input.domain}`,
              description: "Mocked enrichment description",
            };
          },
        });
      },
    };
    const mockCliCommands = {
      claude: {
        command: process.execPath,
        args: [
          "-e",
          'console.log(JSON.stringify({ summary: "Mock CLI run completed" }))',
          "--",
        ],
      },
    };
    const externalToolCalls: string[] = [];
    const plugins: readonly ServerPlugin[] = [
      ...corePlugins,
      crm,
      mockCrmEnrich,
      createCalendarServerPlugin({ rolePermissions }),
      createSupportServerPlugin({ rolePermissions }),
      createAgentsServerPlugin({
        rolePermissions,
        encryptionKey,
        gatewayUrl: "http://127.0.0.1:3000/api/mcp",
        cliCommands: mockCliCommands,
      }),
      createRemotePluginsServerPlugin({
        rolePermissions,
        encryptionKey,
        externalAppGatewayUrl: "https://workspace.example.test/api/mcp",
        externalToolExecutor: {
          async execute(ctx) {
            externalToolCalls.push(ctx.tool.toolName);
            return { outcome: "succeeded", result: { ok: true } };
          },
        },
      }),
    ];

    const platform = createHostPlatform(
      process.env["DATABASE_URL"]!,
      plugins,
      { pollIntervalMs: 60_000 },
    );
    const queries = instrumentClientQueries(platform.db);

    try {
      await platform.migrate();
      await enableApps(platform, organizationId, [
        "crm",
        "calendar",
        "support",
        "remote-plugins",
      ]);

      const owner = await createMember(platform, organizationId, "owner", {
        rolePermissions,
      });
      const asOwner = call(platform, owner.principal);

      const prevAllowedHosts = process.env["OWNEVERYTHING_ALLOWED_PRIVATE_HOSTS"];
      process.env["OWNEVERYTHING_ALLOWED_PRIVATE_HOSTS"] = "127.0.0.1:19999";
      let installed: ReturnType<typeof ExternalAppInstallResult.parse>;
      try {
        installed = ExternalAppInstallResult.parse(
          await asOwner("workspace.externalApp.install", {
            manifest: {
              schemaVersion: 2,
              id: "wake-pack",
              name: "Wake Pack",
              version: "1.0.0",
              description: "Test external pack for event-driven wakeups",
              instance: {
                defaultBaseUrl: "http://127.0.0.1:19999",
                baseUrlEditable: false,
              },
              connection: {
                kind: "none",
              },
              outbound: {
                httpTools: [
                  {
                    name: "create_item",
                    description: "Create an item",
                    riskTier: "external_effect",
                    defaultApproval: "auto",
                    inputSchema: {
                      type: "object",
                      properties: { title: { type: "string" } },
                    },
                    request: {
                      method: "POST",
                      path: "/items",
                    },
                  },
                  {
                    name: "send_item",
                    description: "Send an item (approval required)",
                    riskTier: "external_effect",
                    defaultApproval: "always_approve",
                    inputSchema: {
                      type: "object",
                      properties: { title: { type: "string" } },
                    },
                    request: {
                      method: "POST",
                      path: "/items/send",
                    },
                  },
                ],
              },
            },
            enabled: true,
          }),
        );
      } finally {
        if (prevAllowedHosts === undefined) {
          delete process.env["OWNEVERYTHING_ALLOWED_PRIVATE_HOSTS"];
        } else {
          process.env["OWNEVERYTHING_ALLOWED_PRIVATE_HOSTS"] = prevAllowedHosts;
        }
      }
      assert.equal(installed.app.slug, "wake-pack");

      await asOwner("workspace.agent.register", {
        agentId: "agent:wake-runner",
        name: "Wake Runner",
        responsibleUserId: owner.userId,
        autonomyPolicy: {
          ...DEFAULT_AGENT_AUTONOMY_POLICY,
          external_effect: "approve",
        },
      });
      await asOwner("agents.profile.save", {
        agentId: "agent:wake-runner",
        runnerKind: "cli",
        cliConfig: { preset: "claude", timeoutMs: 30_000 },
        permissions: ["customer:read", "connection:manage"],
      });

      // Clear any leftover outbox rows from earlier test files in the shared test DB (CLAUDE.md).
      await platform.db.delete(coreSchema.outbox);

      platform.events.start({ mode: "event-driven" });
      platform.jobs.start(organizationId, { mode: "event-driven" });
      platform.workers.start(organizationId, { mode: "event-driven" });

      // Wait for boot drains to finish, then confirm 0 DB queries while idle.
      await waitForCondition(async () => {
        const status = await platform.events.inspect();
        return (status.pending ?? 0) === 0;
      });
      await sleep(300);
      queries.reset();
      await sleep(1100);
      assert.equal(
        queries.getCount(),
        0,
        "embedded event-driven platform must issue 0 DB queries while idle",
      );

      const assertIdleZeroQueries = async (idleMs = 500, message?: string) => {
        await waitForCondition(async () => {
          queries.reset();
          await sleep(150);
          return queries.getCount() === 0;
        }, 2000);
        queries.reset();
        await sleep(idleMs);
        assert.equal(queries.getCount(), 0, message);
      };

      // 1. CRM enrichment wakes without polling and returns to 0 queries.
      const company = CompanyRecord.parse(
        await asOwner("crm.company.create", {
          name: "Idle Wake Co",
          domain: "idle-wake.example.test",
        }),
      );
      await asOwner("crm.enrichment.request", {
        targetKind: "company",
        targetId: company.id,
      });
      await waitForCondition(async () => {
        const jobs = (await asOwner("crm.enrichment.list", {
          targetKind: "company",
          targetId: company.id,
        })) as Array<{ status: string }>;
        return CrmEnrichmentJob.array().parse(jobs)[0]?.status === "completed";
      });
      await assertIdleZeroQueries(500);

      // 2. workspace.externalTool.invoke wakes remote-plugins:external-tool-executions via wakeActions.
      const invoked = InvokeExternalToolResult.parse(
        await asOwner("workspace.externalTool.invoke", {
          appSlug: "wake-pack",
          toolName: "create_item",
          input: { title: "direct" },
        }),
      );
      assert.equal(invoked.status, "queued");
      await waitForCondition(async () => {
        const status = ExternalToolExecutionView.parse(
          await asOwner("workspace.externalTool.status", {
            executionId: invoked.executionId!,
          }),
        );
        return status.status === "succeeded";
      });
      assert.ok(externalToolCalls.includes("create_item"));
      await assertIdleZeroQueries(500);

      // 3. workspace.approval.approve wakes target worker loop for the approved action.
      const pending = PendingApprovalOutcome.parse(
        await call(
          platform,
          agentPrincipal(
            organizationId,
            ["connection:manage"],
            "agent:wake-runner",
          ),
        )("workspace.externalTool.invoke", {
          appSlug: "wake-pack",
          toolName: "send_item",
          input: { title: "approved" },
        }),
      );
      assert.equal(pending.status, "pending_approval");
      const approved = WorkspaceApproval.parse(
        await asOwner("workspace.approval.approve", {
          id: pending.approvalId,
          expectedVersion: 1,
        }),
      );
      assert.equal(approved.status, "approved");
      await waitForCondition(async () => {
        const [exec] = await platform.db
          .select()
          .from(externalToolExecutions)
          .where(
            and(
              eq(externalToolExecutions.organizationId, organizationId),
              eq(externalToolExecutions.approvalId, pending.approvalId),
            ),
          );
        return exec?.status === "succeeded";
      });
      assert.ok(externalToolCalls.includes("send_item"));
      await assertIdleZeroQueries(500);

      // 4. agents.run.trigger wakes agents:agent-runs immediately.
      const triggered = AgentRun.parse(
        await asOwner("agents.run.trigger", {
          agentId: "agent:wake-runner",
          promptContext: "Verify wake",
        }),
      );
      await waitForCondition(async () => {
        const run = AgentRun.parse(
          await asOwner("agents.run.get", { runId: triggered.id }),
        );
        return run.status === "completed";
      });
      await assertIdleZeroQueries(500);

      // 5. calendar.event.create wakes calendar.reminder.deliver for an active reminder window
      //    and does NOT spin while remaining inside [start - offset, end).
      const cals = EnsuredCalendars.parse(
        await asOwner("calendar.calendar.ensure", {}),
      );
      const startDate = new Date(Date.now() + 10 * 60_000);
      const endDate = new Date(startDate.getTime() + 60 * 60_000);
      const pad = (n: number) => String(n).padStart(2, "0");
      const fmtDate = (d: Date) =>
        `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
      const fmtTime = (d: Date) =>
        `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
      await asOwner("calendar.event.create", {
        calendarId: cals.teamCalendarId,
        title: "Wake reminder event",
        description: "",
        timeZone: "UTC",
        start: { date: fmtDate(startDate), time: fmtTime(startDate) },
        end: { date: fmtDate(endDate), time: fmtTime(endDate) },
        location: "",
        reminderMinutes: 15,
      });
      await waitForCondition(async () => {
        const page = NotificationPage.parse(
          await asOwner("workspace.notification.list", {
            source: "calendar",
            status: "unread",
            limit: 10,
          }),
        );
        return page.rows.some((r) => r.title.includes("Wake reminder event"));
      });
      await assertIdleZeroQueries(
        600,
        "calendar reminder must not spin inside [start - offset, end) after delivery",
      );
    } finally {
      await platform.close();
    }
  },
);

test(
  "event-driven scheduled jobs do not self-wake-spin or double-run when nextWakeAt stays <= now after execution",
  skipWithoutDatabase(),
  async () => {
    const { z } = await import("zod");
    const organizationId = randomUUID();
    let sweepRuns = 0;
    let wakeAt = new Date(Date.now() + 5_000);
    const customSchedulePlugin: ServerPlugin = {
      manifest: {
        name: "customsched",
        version: "1.0.0",
        apiVersion: `^${PLUGIN_API_VERSION}`,
        entities: [],
        permissions: ["customsched:run"],
        publishes: [],
        subscribes: [],
        actions: ["customsched.sweep"],
      },
      install({ actions, schedules }) {
        actions.register("customsched", {
          name: "customsched.sweep",
          description: "Mutating scheduled sweep",
          permission: "customsched:run",
          mutation: true,
          riskTier: "admin",
          input: z.strictObject({}),
          output: z.strictObject({ ok: z.boolean() }),
          handler: async () => {
            sweepRuns += 1;
            return { ok: true };
          },
        });
        schedules?.register("customsched", {
          action: "customsched.sweep",
          intervalMs: 60_000,
          permissions: ["customsched:run"],
          nextWakeAt: () => wakeAt,
        });
      },
    };

    const platform = createHostPlatform(
      process.env["DATABASE_URL"]!,
      [...corePlugins, customSchedulePlugin],
      { pollIntervalMs: 60_000 },
    );

    try {
      await platform.migrate();
      platform.events.start({ mode: "event-driven" });
      wakeAt = new Date(Date.now() + 250);
      platform.jobs.start(organizationId, { mode: "event-driven" });

      await waitForCondition(async () => sweepRuns >= 1, 3000);
      await waitForCondition(async () => sweepRuns >= 2, 3000);
      await sleep(150);
      assert.equal(
        sweepRuns,
        2,
        "scheduled job must run once on boot and once at wakeAt without double-run or self-wake spin",
      );
    } finally {
      await platform.close();
    }
  },
);

test(
  "agents:managed-agent nextWakeAt returns null when idle and checking lease expiry otherwise",
  skipWithoutDatabase(),
  async () => {
    const { OllamaManagedAgentProviderPort } = await import(
      "@owneverything/contracts"
    );
    const mockOllamaProvider: ServerPlugin = {
      manifest: {
        name: "test-ollama-provider",
        version: "1.0.0",
        apiVersion: `^${PLUGIN_API_VERSION}`,
        entities: [],
        permissions: [],
        publishes: [],
        subscribes: [],
        actions: [],
        provides: [OllamaManagedAgentProviderPort.key],
      },
      install({ ports }) {
        ports.provide("test-ollama-provider", OllamaManagedAgentProviderPort, {
          async validate() {},
        });
      },
    };
    const encryptionKey = randomBytes(32).toString("base64");
    const { platform, organizationId, close } = await createTestPlatform({
      plugins: [
        createAgentsServerPlugin({ encryptionKey }),
        mockOllamaProvider,
      ],
      enableApps: ["agents"],
    });
    try {
      const loop = platform.workers
        .list()
        .find((entry) => entry.plugin === "agents" && entry.id === "managed-agent");
      assert.ok(loop?.nextWakeAt, "agents:managed-agent must define nextWakeAt");

      const idleWake = await loop.nextWakeAt({
        db: platform.db,
        organizationId,
        ports: platform.ports,
      });
      assert.equal(idleWake, null);

      const owner = await createMember(platform, organizationId, "owner", {
        rolePermissions,
      });
      const asOwner = call(platform, owner.principal);
      const asWorker = call(
        platform,
        servicePrincipal(organizationId, ["agents:run"], "agents.worker"),
      );

      const saved = (await asOwner("agents.connection.save", {
        id: null,
        expectedVersion: null,
        name: "Local Ollama",
        provider: "ollama",
        baseUrl: "http://127.0.0.1:11434",
        models: [
          {
            id: "llama3.2",
            inputMicroUsdPerMillion: 0,
            outputMicroUsdPerMillion: 0,
          },
        ],
      })) as { id: string; version: number };

      // Unchecked connection still leaves nextWakeAt idle (null).
      assert.equal(
        await loop.nextWakeAt({
          db: platform.db,
          organizationId,
          ports: platform.ports,
        }),
        null,
      );

      // Queued connection returns immediate wake (epoch 0).
      await asOwner("agents.connection.validate", {
        id: saved.id,
        expectedVersion: saved.version,
      });
      const queuedWake = await loop.nextWakeAt({
        db: platform.db,
        organizationId,
        ports: platform.ports,
      });
      assert.equal(queuedWake?.getTime(), 0);

      // Claiming places the connection in status='checking' with a future leaseExpiresAt.
      const claimBeforeMs = Date.now();
      const claim = (await asWorker("agents.managed.validationClaim", {})) as {
        id: string;
        version: number;
        leaseToken: string;
      };
      assert.equal(claim.id, saved.id);
      const checkingWake = await loop.nextWakeAt({
        db: platform.db,
        organizationId,
        ports: platform.ports,
      });
      assert.ok(checkingWake instanceof Date);
      assert.ok(checkingWake.getTime() > claimBeforeMs);
    } finally {
      await close();
    }
  },
);

test(
  "workspace:email-reconcile wakes on abandoned in-process email dispatch lease without polling while idle",
  skipWithoutDatabase(),
  async () => {
    const organizationId = randomUUID();
    const hangingAdapter: EmailOutbound = {
      provider: "agentmail",
      send: () => new Promise(() => {}),
    };
    const mailPortPlugin: ServerPlugin = {
      manifest: {
        name: "test-hanging-mail",
        version: "1.0.0",
        apiVersion: `^${PLUGIN_API_VERSION}`,
        entities: [],
        permissions: [],
        publishes: [],
        subscribes: [],
        actions: [],
        provides: [EmailOutboundPort.key],
      },
      install({ ports }) {
        ports.provide("test-hanging-mail", EmailOutboundPort, hangingAdapter);
      },
    };
    const platform = createHostPlatform(
      process.env["DATABASE_URL"]!,
      [...corePlugins, mailPortPlugin],
      { pollIntervalMs: 60_000 },
    );
    const queries = instrumentClientQueries(platform.db);
    try {
      await platform.migrate();
      await createMember(platform, organizationId, "owner", { rolePermissions });
      platform.workers.start(organizationId, { mode: "event-driven" });

      // Wait for boot evaluation to settle, then verify zero DB queries while idle.
      await sleep(150);
      queries.reset();
      await sleep(500);
      assert.equal(queries.getCount(), 0, "idle email-reconcile must issue 0 DB queries");

      // Fire an abandoned dispatch with a short lease whose external send never returns.
      const idempotencyKey = `hang-${randomUUID()}`;
      void dispatchOutboundEmail({
        db: platform.db,
        bus: platform.events,
        ports: platform.ports,
        organizationId,
        sourceModule: "support",
        senderKey: "support:default",
        credentials: { apiKey: "k" },
        leaseMs: 80,
        message: {
          from: "support@example.test",
          to: "customer@example.test",
          subject: "Abandoned send",
          text: "Waiting forever",
          inReplyTo: null,
          references: [],
          replyToProviderMessageId: null,
          idempotencyKey,
        },
      });

      await waitForCondition(async () => {
        const [row] = await platform.db
          .select({ status: emailDispatches.status, errorCode: emailDispatches.errorCode })
          .from(emailDispatches)
          .where(
            and(
              eq(emailDispatches.organizationId, organizationId),
              eq(emailDispatches.idempotencyKey, idempotencyKey),
            ),
          );
        return row?.status === "uncertain" && row.errorCode === "lease_expired";
      });

      // After reconciling the abandoned lease, idle DB queries return to 0.
      await sleep(150);
      queries.reset();
      await sleep(500);
      assert.equal(queries.getCount(), 0, "post-reconcile email-reconcile must return to 0 idle DB queries");
    } finally {
      await platform.close();
    }
  },
);

test(
  "outbound:sequence-dispatch issues zero DB queries while idle in event-driven mode",
  skipWithoutDatabase(),
  async () => {
    const organizationId = randomUUID();
    const encryptionKey = randomBytes(32).toString("base64");
    const mockOutboundAdapter: EmailOutbound = {
      provider: "agentmail",
      async send() {
        return {
          status: "sent",
          providerMessageId: `<msg-${randomUUID()}@out.example.test>`,
          internetMessageId: `<msg-${randomUUID()}@out.example.test>`,
          providerThreadId: `thr-${randomUUID()}`,
        };
      },
    };
    const mailPortPlugin: ServerPlugin = {
      manifest: {
        name: "test-outbound-mail-idle",
        version: "1.0.0",
        apiVersion: `^${PLUGIN_API_VERSION}`,
        entities: [],
        permissions: [],
        publishes: [],
        subscribes: [],
        actions: [],
        provides: [EmailOutboundPort.key],
      },
      install({ ports }) {
        ports.provide(
          "test-outbound-mail-idle",
          EmailOutboundPort,
          mockOutboundAdapter,
        );
      },
    };
    const platform = createHostPlatform(
      process.env["DATABASE_URL"]!,
      [
        ...corePlugins,
        crm,
        mailPortPlugin,
        createOutboundServerPlugin({ rolePermissions, encryptionKey }),
      ],
      { pollIntervalMs: 60_000 },
    );
    const queries = instrumentClientQueries(platform.db);
    try {
      await platform.migrate();
      await enableApps(platform, organizationId, ["crm", "outbound"]);
      await createMember(platform, organizationId, "owner", {
        rolePermissions,
      });
      await platform.db.delete(coreSchema.outbox);

      platform.events.start({ mode: "event-driven" });
      platform.workers.start(organizationId, { mode: "event-driven" });

      const statuses = await platform.workers.inspect(organizationId);
      const outboundLoop = statuses.find(
        (s) => s.plugin === "outbound" && s.id === "sequence-dispatch",
      );
      assert.equal(outboundLoop?.enabled, true);
      assert.equal(outboundLoop?.ready, true);

      await sleep(250);
      queries.reset();
      await sleep(1000);
      assert.equal(
        queries.getCount(),
        0,
        "enabled outbound:sequence-dispatch must issue 0 DB queries while idle",
      );
    } finally {
      await platform.close();
    }
  },
);
