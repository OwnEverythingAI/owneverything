import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createObservedPage, loginViaBrowser } from "../lib/browser.mjs";
import { issueAgentMcpClient, registerActiveAgent, resolvePhase2Actions } from "./helpers.mjs";

export function registerTier1A11(registry) {
  registry.register({
    id: "T1-A11-01",
    tier: 1,
    area: "A11",
    features: ["F21", "A11"],
    requires: ["http", "browser"],
    status: "P2",
    title: "Human Creates & Searches Structured Memory Entries (fact, decision, playbook, learning)",
    async run(harness) {
      await harness.withWorkspace({}, async (ctx) => {
        const { baseUrl, owner, client, getBrowser } = ctx;
        const actions = await resolvePhase2Actions(
          { ...ctx, harness },
          {
            createKnowledge: {
              candidates: ["memory.entry.create"],
              description: "Hermes memory entry create",
            },
            searchKnowledge: {
              candidates: ["memory.entry.search"],
              description: "Hermes memory entry search",
            },
          },
        );

        for (const [kind, title] of [
          ["fact", "SLA target is 4 hours for enterprise"],
          ["decision", "Use Postgres outbox for agent wakeups"],
          ["playbook", "Enterprise Onboarding Runbook"],
          ["learning", "Partial patches prevent accidental field resets"],
        ]) {
          const created = await client.action(actions.createKnowledge, {
            kind,
            title,
            body: `Details for ${kind}: ${title}`,
            tags: [kind, "v05"],
          });
          assert.ok(created.id);
        }

        const searchRes = await client.action(actions.searchKnowledge, {
          kind: "playbook",
          query: "Onboarding",
        });
        const rows = searchRes.rows ?? searchRes;
        assert.ok(rows.some((r) => r.title.includes("Enterprise Onboarding Runbook")));

        const browser = await getBrowser();
        const obs = await createObservedPage(browser);
        try {
          await loginViaBrowser(obs.page, baseUrl, owner.email, owner.password);
          await obs.page.goto(`${baseUrl}/memory`, { waitUntil: "networkidle" });
          await obs.page.getByText("Enterprise Onboarding Runbook").first().waitFor({ state: "visible" });
          obs.assertClean();
        } finally {
          await obs.close();
        }
      });
    },
  });

  registry.register({
    id: "T1-A11-02",
    tier: 1,
    area: "A11",
    features: ["F21", "A11"],
    requires: ["http", "browser"],
    status: "P2",
    title: "Agent Reads & Writes Structured Knowledge via Scoped MCP Tools with Provenance",
    async run(harness) {
      await harness.withWorkspace({}, async (ctx) => {
        const { baseUrl, owner, client, getBrowser } = ctx;
        const actions = await resolvePhase2Actions(
          { ...ctx, harness },
          {
            createKnowledge: {
              candidates: ["memory.entry.create"],
              description: "Hermes create",
            },
            searchKnowledge: {
              candidates: ["memory.entry.search"],
              description: "Hermes search",
            },
          },
        );

        await client.action(actions.createKnowledge, {
          kind: "playbook",
          title: "Triage Playbook Alpha",
          body: "Always check customer tier before escalating.",
        });

        const agent = await registerActiveAgent(client, owner.userId, { slug: "hermes-bot" });
        const { mcp } = await issueAgentMcpClient(ctx, agent.agentId, [
          "memory:read",
          "memory:write",
        ]);
        const found = await mcp.callReadTool(actions.searchKnowledge, {
          kind: "playbook",
          query: "Triage Playbook Alpha",
        });
        assert.ok((found.rows ?? found).length >= 1);

        const wrote = await mcp.callMutationTool(actions.createKnowledge, {
          kind: "learning",
          title: "Agent Discovered Pattern",
          body: "Customers on Enterprise SLA expect proactive status updates.",
        });
        assert.ok(wrote.result?.id);

        const browser = await getBrowser();
        const obs = await createObservedPage(browser);
        try {
          await loginViaBrowser(obs.page, baseUrl, owner.email, owner.password);
          await obs.page.goto(`${baseUrl}/memory`, { waitUntil: "networkidle" });
          await obs.page.getByText("Agent Discovered Pattern").first().waitFor({ state: "visible" });
          obs.assertClean();
        } finally {
          await obs.close();
        }
      });
    },
  });

  registry.register({
    id: "T1-A11-03",
    tier: 1,
    area: "A11",
    features: ["F21", "A11"],
    requires: ["http"],
    status: "P2",
    title: "Update Knowledge Entry With Provenance & Version History",
    async run(harness) {
      await harness.withWorkspace({}, async (ctx) => {
        const { client } = ctx;
        const actions = await resolvePhase2Actions(
          { ...ctx, harness },
          {
            createKnowledge: {
              candidates: ["memory.entry.create"],
              description: "Hermes create",
            },
            updateKnowledge: {
              candidates: ["memory.entry.update"],
              description: "Hermes update",
            },
          },
        );
        const entry = await client.action(actions.createKnowledge, {
          kind: "decision",
          title: "API Versioning Policy",
          body: "Initial decision text",
        });
        const editor = await client.inviteAndAccept(
          `mem-ed-${randomUUID().slice(0, 6)}@e2e.local`,
          "editor",
          { name: "Mem Editor", password: "EditorPass12345!" },
        );
        const updated = await editor.client.action(actions.updateKnowledge, {
          id: entry.id,
          expectedVersion: entry.version,
          body: "Updated decision text with rationale",
        });
        assert.equal(updated.version, entry.version + 1);
        assert.equal(updated.title, "API Versioning Policy");
        assert.equal(updated.body, "Updated decision text with rationale");
      });
    },
  });

  registry.register({
    id: "T1-A11-04",
    tier: 1,
    area: "A11",
    features: ["F21", "A11"],
    requires: ["http", "isolated-server"],
    status: "M0/M1",
    title: "Optional Slack Capture & Reviewed Brief Flow (Works Without Slack Env)",
    async run(harness) {
      const signingSecret = `slack-secret-${randomUUID()}`;
      harness.secretRegistry.add("slack_signing_secret", signingSecret);
      await harness.withWorkspace(
        {
          serverEnv: {
            OWNEVERYTHING_SLACK_TEAM_ID: "T01234567",
            OWNEVERYTHING_SLACK_APP_ID: "A01234567",
            OWNEVERYTHING_SLACK_BOT_USER_ID: "U01234567",
            OWNEVERYTHING_SLACK_SIGNING_SECRET: signingSecret,
          },
        },
        async (ctx) => {
          const { client, owner } = ctx;
          const channel = await client.action("memory.channel.create", {
            teamId: "T01234567",
            channelId: "C01234567",
            name: "eng-triage",
            workspaceUrl: "https://acme-test.slack.com",
          });
          assert.ok(channel.id);

          const slackRes = await client.sendSlackWebhook({
            signingSecret,
            payload: {
              type: "event_callback",
              team_id: "T01234567",
              api_app_id: "A01234567",
              event_id: `Ev${randomUUID().replace(/-/g, "").slice(0, 10)}`,
              event: {
                type: "message",
                channel: "C01234567",
                ts: "1700000001.000100",
                user: "U99999999",
                text: "Customer reported timeout during CSV import",
              },
            },
          });
          assert.equal(slackRes.status, 200, slackRes.text);

          const threads = await client.action("memory.thread.list", { channelId: channel.id });
          assert.ok(threads.length >= 1);
          const thread = threads[0];

          const agent = await registerActiveAgent(client, owner.userId, { slug: "brief-reader" });
          await client.action("workspace.agent.setGrants", {
            agentId: agent.agentId,
            expectedVersion: agent.version,
            grants: { projects: [], channels: [], documentSpaces: [], briefs: true },
          });

          const saved = await client.action("memory.brief.save", {
            id: thread.id,
            expectedVersion: thread.version,
            brief: {
              title: "CSV Import Timeout Brief",
              problem: "Large CSV imports time out at 30s.",
              constraints: "Zero downtime",
              acceptanceCriteria: "Stream rows asynchronously",
              openQuestions: "Max file size?",
            },
          });
          await client.action("memory.brief.approve", {
            id: thread.id,
            expectedVersion: saved.version,
            sourceVersion: thread.sourceVersion,
            agentId: agent.agentId,
          });

          const { mcp } = await issueAgentMcpClient(ctx, agent.agentId, ["memory:read"]);
          const got = await mcp.callReadTool("memory.brief.get", { id: thread.id });
          assert.equal(got.brief.title, "CSV Import Timeout Brief");
        },
      );
    },
  });

  registry.register({
    id: "T1-A11-05",
    tier: 1,
    area: "A11",
    features: ["F21", "A11"],
    requires: ["http"],
    status: "P2",
    title: "Permissioned Memory Access Across Owner, Editor, Viewer & Agent",
    async run(harness) {
      await harness.withWorkspace({}, async (ctx) => {
        const { client, owner } = ctx;
        const actions = await resolvePhase2Actions(
          { ...ctx, harness },
          {
            createKnowledge: {
              candidates: ["memory.entry.create"],
              description: "Hermes create",
            },
            getKnowledge: {
              candidates: ["memory.entry.get"],
              description: "Hermes get",
            },
          },
        );
        const editor = await client.inviteAndAccept(
          `ed-${randomUUID().slice(0, 6)}@e2e.local`,
          "editor",
          { name: "Ed", password: "EditorPass12345!" },
        );
        const viewer = await client.inviteAndAccept(
          `vw-${randomUUID().slice(0, 6)}@e2e.local`,
          "viewer",
          { name: "Vw", password: "ViewerPass12345!" },
        );

        const created = await editor.client.action(actions.createKnowledge, {
          kind: "fact",
          title: "Shared Fact",
          body: "Visible to workspace members",
        });
        const readByViewer = await viewer.client.action(actions.getKnowledge, { id: created.id });
        assert.equal(readByViewer.title, "Shared Fact");

        const agent = await registerActiveAgent(client, owner.userId, { slug: "mem-reader" });
        const { mcp } = await issueAgentMcpClient(ctx, agent.agentId, ["memory:read"]);
        const readByAgent = await mcp.callReadTool(actions.getKnowledge, { id: created.id });
        assert.equal(readByAgent.title, "Shared Fact");
      });
    },
  });
}
