import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createObservedPage, loginViaBrowser } from "../lib/browser.mjs";
import { runWorkerCli } from "../lib/cli.mjs";
import { expectActionError, issueAgentMcpClient, pollUntil, registerActiveAgent } from "./helpers.mjs";

export function registerTier1A3(registry) {
  registry.register({
    id: "T1-A3-01",
    tier: 1,
    area: "A3",
    features: ["F10", "A3"],
    requires: ["http", "browser"],
    status: "M0/M1",
    title: "Dim 1 & 2 (Routes, Home, Sidebar) Toggle Dynamically",
    async run(harness) {
      await harness.withWorkspace({}, async ({ baseUrl, owner, client, getBrowser }) => {
        const browser = await getBrowser();
        const obs = await createObservedPage(browser);
        try {
          await loginViaBrowser(obs.page, baseUrl, owner.email, owner.password);
          const disabledRes = await obs.page.goto(`${baseUrl}/crm`);
          assert.equal(disabledRes?.status(), 404);

          await client.action("workspace.app.enable", { appId: "crm" });
          const enabledRes = await obs.page.goto(`${baseUrl}/crm`, { waitUntil: "networkidle" });
          assert.equal(enabledRes?.status(), 200);

          const nav = obs.page.getByRole("navigation", { name: "Main navigation" });
          await nav.getByRole("link", { name: "CRM", exact: true }).waitFor({ state: "visible" });
          await nav.getByRole("link", { name: "Overview", exact: true }).click();
          await obs.page
            .locator('[aria-label="Workspace views"]')
            .getByRole("button", { name: "CRM next steps", exact: true })
            .waitFor({ state: "visible" });
          obs.assertClean();
        } finally {
          await obs.close();
        }
      });
    },
  });

  registry.register({
    id: "T1-A3-02",
    tier: 1,
    area: "A3",
    features: ["F10", "A3"],
    requires: ["http"],
    status: "M0/M1",
    title: "Dim 3 (Action Execution & Defense-in-Depth)",
    async run(harness) {
      await harness.withWorkspace({}, async ({ client }) => {
        await client.action("workspace.app.enable", { appId: "crm" });
        const company = await client.action("crm.company.create", {
          name: `Acme ${randomUUID().slice(0, 6)}`,
        });
        assert.ok(company.id);

        await client.action("workspace.app.disable", { appId: "crm" });
        await expectActionError(client, "crm.company.list", {}, 403, /App "crm" is disabled/);

        // Defense-in-depth: documents.link.list returns [] when support is disabled
        const links = await client.action("documents.link.list", { kind: "ticket" });
        assert.deepEqual(links, []);
      });
    },
  });

  registry.register({
    id: "T1-A3-03",
    tier: 1,
    area: "A3",
    features: ["F10", "A3"],
    requires: ["http", "cli", "db"],
    status: "M0/M1",
    title: "Dim 4 (Outbox Event Subscription Gating)",
    async run(harness) {
      await harness.withWorkspace({ embeddedWorker: "0" }, async ({ databaseUrl, organizationId, client }) => {
        await client.action("workspace.app.enable", { appId: "crm" });
        await client.action("workspace.app.disable", { appId: "projects" });

        const company = await client.action("crm.company.create", {
          name: `OutboxCo ${randomUUID().slice(0, 6)}`,
        });
        const deal = await client.action("crm.deal.create", {
          name: "Disabled Projects Deal",
          companyId: company.id,
          valueMinor: 50000,
          currency: "USD",
          stage: "qualified",
        });
        await client.action("crm.deal.update", {
          id: deal.id,
          expectedVersion: deal.version,
          stage: "won",
        });

        // Drain outbox while projects is disabled
        const onceDisabled = await runWorkerCli(harness.config.repoRoot, ["once"], {
          databaseUrl,
          organizationId,
        });
        assert.equal(onceDisabled.code, 0, onceDisabled.stderr);

        // Re-enable projects and verify no project was created for first deal, then second won deal creates one
        await client.action("workspace.app.enable", { appId: "projects" });
        const projectsBefore = await client.action("projects.project.list", {});
        assert.equal(
          projectsBefore.some((p) => p.sourceDealId === deal.id),
          false,
          "Disabled projects app must not receive crm.deal.won onboarding subscription",
        );

        const deal2 = await client.action("crm.deal.create", {
          name: "Enabled Projects Deal",
          companyId: company.id,
          valueMinor: 75000,
          currency: "USD",
          stage: "qualified",
        });
        await client.action("crm.deal.update", {
          id: deal2.id,
          expectedVersion: deal2.version,
          stage: "won",
        });
        const onceEnabled = await runWorkerCli(harness.config.repoRoot, ["once"], {
          databaseUrl,
          organizationId,
        });
        assert.equal(onceEnabled.code, 0, onceEnabled.stderr);

        await pollUntil(async () => {
          const list = await client.action("projects.project.list", {});
          return list.find((p) => p.sourceDealId === deal2.id);
        }, { label: "onboarding project created after projects re-enabled" });
      });
    },
  });

  registry.register({
    id: "T1-A3-04",
    tier: 1,
    area: "A3",
    features: ["F10", "F12", "A3"],
    requires: ["http", "cli", "db"],
    status: "M0/M1",
    title: "Dim 5 (Scheduled Jobs & Worker Loops Gating)",
    async run(harness) {
      await harness.withWorkspace({ embeddedWorker: "0" }, async ({ databaseUrl, organizationId, client }) => {
        const res1 = await runWorkerCli(harness.config.repoRoot, ["once"], {
          databaseUrl,
          organizationId,
        });
        assert.equal(res1.code, 0, res1.stderr);
        const summary1 = JSON.parse(res1.stdout.trim().split("\n").pop());
        assert.ok(Array.isArray(summary1.workers), "Expected workers WorkerLoopRunResult[] array in pnpm worker once");
        const inboxDisabled = summary1.workers.find(
          (l) => l.plugin === "inbox" && l.id === "mailbox-sync",
        );
        assert.ok(inboxDisabled, "Expected inbox:mailbox-sync loop entry in summary1.workers");
        assert.equal(inboxDisabled.status, "skipped_disabled");

        await client.action("workspace.app.enable", { appId: "support" });
        await client.action("workspace.app.enable", { appId: "inbox" });

        const res2 = await runWorkerCli(harness.config.repoRoot, ["once"], {
          databaseUrl,
          organizationId,
        });
        assert.equal(res2.code, 0, res2.stderr);
        const summary2 = JSON.parse(res2.stdout.trim().split("\n").pop());
        assert.ok(Array.isArray(summary2.workers), "Expected workers WorkerLoopRunResult[] array in summary2");
        const inboxEnabled = summary2.workers.find(
          (l) => l.plugin === "inbox" && l.id === "mailbox-sync",
        );
        assert.ok(inboxEnabled, "Expected inbox:mailbox-sync loop entry in summary2.workers");
        assert.notEqual(inboxEnabled.status, "skipped_disabled");
      });
    },
  });

  registry.register({
    id: "T1-A3-05",
    tier: 1,
    area: "A3",
    features: ["F10", "A3"],
    requires: ["http"],
    status: "M0/M1",
    title: "Dim 6 (Principal & MCP Permission Stripping)",
    async run(harness) {
      await harness.withWorkspace({}, async (ctx) => {
        const { client, owner } = ctx;
        const agent = await registerActiveAgent(client, owner.userId);

        // While crm is disabled, Dim 6 strips deal:read from the owner's ctx.permissions
        await expectActionError(
          client,
          "workspace.agentCredential.issue",
          {
            agentId: agent.agentId,
            permissions: ["customer:read", "deal:read"],
            expiresAt: null,
          },
          400,
          /Not grantable.*deal:read/,
        );

        // Enable crm -> owner holds deal:read and can grant it to oe_agent_
        await client.action("workspace.app.enable", { appId: "crm" });
        const { mcp } = await issueAgentMcpClient(ctx, agent.agentId, [
          "customer:read",
          "deal:read",
        ]);
        const dealsEnabled = await mcp.callReadTool("crm.deal.list", {});
        assert.ok(Array.isArray(dealsEnabled));

        // Disable crm -> same oe_agent_ token keeps core customer:read but loses deal:read dynamically
        await client.action("workspace.app.disable", { appId: "crm" });
        const companies = await mcp.callReadTool("workspace.company.list", {});
        assert.ok(Array.isArray(companies));

        const disabledRes = await mcp.callToolRaw("crm.deal.list", {});
        assert.equal(disabledRes.result?.isError, true);
        assert.match(disabledRes.result?.content?.[0]?.text ?? "", /FORBIDDEN/);

        // Re-enable crm -> same oe_agent_ token immediately regains deal:read
        await client.action("workspace.app.enable", { appId: "crm" });
        const deals = await mcp.callReadTool("crm.deal.list", {});
        assert.ok(Array.isArray(deals));
      });
    },
  });
}
