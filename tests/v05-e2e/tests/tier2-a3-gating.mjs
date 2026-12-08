import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { runWorkerCli } from "../lib/cli.mjs";
import {
  expectActionError,
  issueAgentMcpClient,
  registerActiveAgent,
} from "./helpers.mjs";

export function registerTier2A3(registry) {
  registry.register({
    id: "T2-A3-01",
    tier: 2,
    area: "A3",
    features: ["F10", "A3"],
    requires: ["http"],
    status: "M0/M1",
    title: "Cross-Origin POST /api/actions Returns 403 Untrusted Request Origin",
    async run(harness) {
      await harness.withWorkspace({}, async ({ client }) => {
        const res = await client.actionRaw(
          "projects.project.list",
          {},
          { origin: "https://evil.example" },
        );
        assert.equal(res.status, 403);
        assert.match(res.text, /Untrusted request origin/);
      });
    },
  });

  registry.register({
    id: "T2-A3-02",
    tier: 2,
    area: "A3",
    features: ["F10", "A3"],
    requires: ["http", "isolated-server"],
    status: "M0/M1",
    title: "Nested Internal Action Call Into Disabled Module Fails With 403 & Rolls Back",
    async run(harness) {
      const signingSecret = `slack-nested-${randomUUID()}`;
      await harness.withWorkspace(
        {
          serverEnv: {
            OWNEVERYTHING_SLACK_TEAM_ID: "T09876543",
            OWNEVERYTHING_SLACK_APP_ID: "A09876543",
            OWNEVERYTHING_SLACK_BOT_USER_ID: "U09876543",
            OWNEVERYTHING_SLACK_SIGNING_SECRET: signingSecret,
          },
        },
        async ({ client }) => {
          // Ensure support is disabled
          await client.action("workspace.app.disable", { appId: "support" });
          const channel = await client.action("memory.channel.create", {
            teamId: "T09876543",
            channelId: "C09876543",
            name: "rollback-chan",
            workspaceUrl: "https://rollback-test.slack.com",
          });
          await client.sendSlackWebhook({
            signingSecret,
            payload: {
              type: "event_callback",
              team_id: "T09876543",
              api_app_id: "A09876543",
              event_id: `Ev${randomUUID().replace(/-/g, "").slice(0, 10)}`,
              event: {
                type: "message",
                channel: "C09876543",
                ts: "1700000002.000100",
                user: "U11111111",
                text: "Test nested ticket creation",
              },
            },
          });
          const [thread] = await client.action("memory.thread.list", { channelId: channel.id });
          const saved = await client.action("memory.brief.save", {
            id: thread.id,
            expectedVersion: thread.version,
            brief: {
              title: "Nested Ticket Test",
              problem: "Problem",
              constraints: "None",
              acceptanceCriteria: "AC",
              openQuestions: "None",
            },
          });

          // Approving brief with createTicket: true while support is disabled fails 403 (Dim 6 strips support:write before Dim 3 runs) & rolls back
          await expectActionError(
            client,
            "memory.brief.approve",
            {
              id: thread.id,
              expectedVersion: saved.version,
              sourceVersion: thread.sourceVersion,
              createTicket: true,
            },
            403,
            /Missing permission: support:write|App "support" is disabled/,
          );
          const refreshed = await client.action("memory.thread.get", { id: thread.id });
          assert.equal(refreshed.approvedAt, null, "Brief approval must roll back on nested disabled module failure");
          assert.equal(refreshed.ticketId, null, "Ticket link must roll back on nested disabled module failure");
          await expectActionError(client, "memory.brief.get", { id: thread.id }, 404);

          // Explicit Dim 3 check on a direct action of disabled support app
          await expectActionError(
            client,
            "support.ticket.create",
            { subject: "Disabled support direct check" },
            403,
            /App "support" is disabled/,
          );
        },
      );
    },
  });

  registry.register({
    id: "T2-A3-03",
    tier: 2,
    area: "A3",
    features: ["F10", "A3"],
    requires: ["http", "cli", "db"],
    status: "M0/M1",
    title: "Disabling Target App With Queued Outbox Event Skips Subscriber Without Dead-Lettering",
    async run(harness) {
      await harness.withWorkspace({ embeddedWorker: "0" }, async ({ databaseUrl, organizationId, client, db }) => {
        await client.action("workspace.app.enable", { appId: "crm" });
        const company = await client.action("crm.company.create", { name: "SkipEventCo" });
        const deal = await client.action("crm.deal.create", {
          name: "Queued Deal",
          companyId: company.id,
          valueMinor: 20000,
          currency: "USD",
          stage: "qualified",
        });
        await client.action("crm.deal.update", {
          id: deal.id,
          expectedVersion: deal.version,
          stage: "won",
        });

        // Disable projects AFTER event is queued in outbox, BEFORE worker drains
        await client.action("workspace.app.disable", { appId: "projects" });

        const once = await runWorkerCli(harness.config.repoRoot, ["once"], {
          databaseUrl,
          organizationId,
        });
        assert.equal(once.code, 0, once.stderr);

        const statusRes = await runWorkerCli(harness.config.repoRoot, ["status"], {
          databaseUrl,
          organizationId,
        });
        const statusJson = JSON.parse(statusRes.stdout);
        assert.equal(statusJson.failed, 0, "Disabled subscriber must not dead-letter outbox event");
        const pending = await db.listPendingOutboxEvents(organizationId);
        assert.equal(pending.length, 0);
      });
    },
  });

  registry.register({
    id: "T2-A3-04",
    tier: 2,
    area: "A3",
    features: ["F10", "F12", "A3"],
    requires: ["http", "cli", "db", "isolated-server"],
    status: "M0/M1",
    title: "Disabled App Jobs & Loops Never Execute or Crash When Provider Env Vars Are Absent",
    async run(harness) {
      await harness.withWorkspace(
        {
          embeddedWorker: "0",
          omitKeys: [
            "OWNEVERYTHING_SLACK_BOT_TOKEN",
            "OWNEVERYTHING_SLACK_SIGNING_SECRET",
            "OWNEVERYTHING_GITHUB_WEBHOOK_SECRET",
          ],
        },
        async ({ databaseUrl, organizationId }) => {
          const once = await runWorkerCli(harness.config.repoRoot, ["once"], {
            databaseUrl,
            organizationId,
            extraEnv: {
              OWNEVERYTHING_SLACK_BOT_TOKEN: "",
              OWNEVERYTHING_INBOX_GOOGLE_CLIENT_ID: "",
            },
          });
          assert.equal(once.code, 0, `Worker crashed with absent disabled-app env vars: ${once.stderr}`);
          const parsed = JSON.parse(once.stdout.trim().split("\n").pop());
          assert.ok(Array.isArray(parsed.workers), "Expected workers array in worker once output");
        },
      );
    },
  });

  registry.register({
    id: "T2-A3-05",
    tier: 2,
    area: "A3",
    features: ["F10", "A3"],
    requires: ["http", "isolated-server"],
    status: "M0/M1",
    title: "Cross-Organization Isolation: Enabling crm in orgA Leaves crm Disabled in orgB",
    async run(harness) {
      await harness.withWorkspace({}, async (orgA) => {
        await orgA.client.action("workspace.app.enable", { appId: "crm" });
        const orgACompany = await orgA.client.action("crm.company.create", { name: "OrgA Co" });
        assert.ok(orgACompany.id);

        const agentA = await registerActiveAgent(orgA.client, orgA.owner.userId, { slug: "orga-bot" });
        const { mcp: mcpA } = await issueAgentMcpClient(orgA, agentA.agentId, ["deal:read"]);
        const orgADeals = await mcpA.callReadTool("crm.deal.list", {});
        assert.ok(Array.isArray(orgADeals));

        await harness.withWorkspace({}, async (orgB) => {
          assert.notEqual(orgA.organizationId, orgB.organizationId);
          const orgBApps = await orgB.client.action("workspace.app.list", {});
          const orgBCrm = orgBApps.find((a) => a.id === "crm");
          assert.equal(orgBCrm?.enabled, false);
          await expectActionError(orgB.client, "crm.company.list", {}, 403, /App "crm" is disabled/);

          const agentB = await registerActiveAgent(orgB.client, orgB.owner.userId, { slug: "orgb-bot" });
          await expectActionError(
            orgB.client,
            "workspace.agentCredential.issue",
            { agentId: agentB.agentId, permissions: ["deal:read", "project:read"], expiresAt: null },
            400,
            /Not grantable.*deal:read/,
          );
          const { mcp } = await issueAgentMcpClient(orgB, agentB.agentId, ["project:read"]);
          const mcpRes = await mcp.callToolRaw("crm.deal.list", {});
          assert.equal(mcpRes.result?.isError, true);
        });
      });
    },
  });
}
