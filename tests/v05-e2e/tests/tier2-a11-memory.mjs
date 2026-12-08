import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  expectActionError,
  issueAgentMcpClient,
  registerActiveAgent,
  resolvePhase2Actions,
} from "./helpers.mjs";

export function registerTier2A11(registry) {
  registry.register({
    id: "T2-A11-01",
    tier: 2,
    area: "A11",
    features: ["F21", "A11"],
    requires: ["http"],
    status: "P2",
    title: "Creating Hermes Knowledge With Invalid Category or Empty Title/Body Fails 400 INVALID_INPUT",
    async run(harness) {
      await harness.withWorkspace({}, async (ctx) => {
        const { client } = ctx;
        const actions = await resolvePhase2Actions(
          { ...ctx, harness },
          {
            createKnowledge: {
              candidates: ["memory.knowledge.create", "memory.entry.create"],
              description: "Hermes memory create",
            },
          },
        );
        await expectActionError(
          client,
          actions.createKnowledge,
          { kind: "rumor", title: "Bad category", body: "Invalid" },
          400,
        );
        await expectActionError(
          client,
          actions.createKnowledge,
          { kind: "fact", title: "   ", body: "" },
          400,
        );
      });
    },
  });

  registry.register({
    id: "T2-A11-02",
    tier: 2,
    area: "A11",
    features: ["F21", "A11"],
    requires: ["http"],
    status: "P2",
    title: "Viewer Attempting to Create or Update Memory Knowledge Receives 403 FORBIDDEN",
    async run(harness) {
      await harness.withWorkspace({}, async (ctx) => {
        const { client } = ctx;
        const actions = await resolvePhase2Actions(
          { ...ctx, harness },
          {
            createKnowledge: {
              candidates: ["memory.knowledge.create", "memory.entry.create"],
              description: "Hermes create",
            },
            updateKnowledge: {
              candidates: ["memory.knowledge.update", "memory.entry.update"],
              description: "Hermes update",
            },
          },
        );
        const entry = await client.action(actions.createKnowledge, {
          kind: "fact",
          title: "Protected Fact",
          body: "Viewers cannot mutate",
        });
        const viewer = await client.inviteAndAccept(
          `vw-${randomUUID().slice(0, 6)}@e2e.local`,
          "viewer",
          { name: "Viewer", password: "ViewerPass12345!" },
        );

        await expectActionError(
          viewer.client,
          actions.createKnowledge,
          { kind: "fact", title: "Viewer Fact", body: "Denied" },
          403,
        );
        await expectActionError(
          viewer.client,
          actions.updateKnowledge,
          { id: entry.id, expectedVersion: entry.version, body: "Tampered" },
          403,
        );
      });
    },
  });

  registry.register({
    id: "T2-A11-03",
    tier: 2,
    area: "A11",
    features: ["F21", "A11"],
    requires: ["http"],
    status: "P2",
    title: "Agent Without memory:write Permission Fails With 403 FORBIDDEN",
    async run(harness) {
      await harness.withWorkspace({}, async (ctx) => {
        const { client, owner } = ctx;
        const actions = await resolvePhase2Actions(
          { ...ctx, harness },
          {
            createKnowledge: {
              candidates: ["memory.knowledge.create", "memory.entry.create"],
              description: "Hermes create",
            },
          },
        );
        const agent = await registerActiveAgent(client, owner.userId, { slug: "ro-mem" });
        const { mcp } = await issueAgentMcpClient(ctx, agent.agentId, ["memory:read"]);
        const res = await mcp.callToolRaw(actions.createKnowledge, {
          retryKey: randomUUID(),
          input: { kind: "learning", title: "Unauthorized", body: "No write grant" },
        });
        assert.ok(res.error || res.result?.isError);
      });
    },
  });

  registry.register({
    id: "T2-A11-04",
    tier: 2,
    area: "A11",
    features: ["F21", "A11"],
    requires: ["http"],
    status: "M0/M1",
    title: "memory.message.capture Called by Human User Fails With 403 FORBIDDEN",
    async run(harness) {
      await harness.withWorkspace({}, async ({ client }) => {
        await expectActionError(
          client,
          "memory.message.capture",
          {
            teamId: "T01234567",
            channelId: "C01234567",
            ts: "1700000000.000100",
            rootTs: "1700000000.000100",
            revision: "1700000000.000100",
            authorId: "U1",
            text: "Spoofed message",
            deleted: false,
          },
          403,
        );
      });
    },
  });

  registry.register({
    id: "T2-A11-05",
    tier: 2,
    area: "A11",
    features: ["F21", "A11"],
    requires: ["http", "isolated-server"],
    status: "M0/M1",
    title: "memory.brief.approve Naming Agent Without briefs: true Grant Fails 400 INVALID_INPUT",
    async run(harness) {
      const signingSecret = `slack-nogrant-${randomUUID()}`;
      await harness.withWorkspace(
        {
          serverEnv: {
            OWNEVERYTHING_SLACK_TEAM_ID: "T01234567",
            OWNEVERYTHING_SLACK_APP_ID: "A01234567",
            OWNEVERYTHING_SLACK_BOT_USER_ID: "U01234567",
            OWNEVERYTHING_SLACK_SIGNING_SECRET: signingSecret,
          },
        },
        async ({ client, owner }) => {
          const channel = await client.action("memory.channel.create", {
            teamId: "T01234567",
            channelId: "C01234567",
            name: "brief-chan",
            workspaceUrl: "https://brief-test.slack.com",
          });
          await client.sendSlackWebhook({
            signingSecret,
            payload: {
              type: "event_callback",
              team_id: "T01234567",
              api_app_id: "A01234567",
              event_id: `Ev${randomUUID().replace(/-/g, "").slice(0, 10)}`,
              event: {
                type: "message",
                channel: "C01234567",
                ts: "1700000003.000100",
                user: "U1",
                text: "Thread needing brief",
              },
            },
          });
          const [thread] = await client.action("memory.thread.list", { channelId: channel.id });
          const saved = await client.action("memory.brief.save", {
            id: thread.id,
            expectedVersion: thread.version,
            brief: {
              title: "Brief Grant Check",
              problem: "Problem",
              constraints: "None",
              acceptanceCriteria: "AC",
              openQuestions: "None",
            },
          });

          const agent = await registerActiveAgent(client, owner.userId, { slug: "no-brief-grant" });
          await expectActionError(
            client,
            "memory.brief.approve",
            {
              id: thread.id,
              expectedVersion: saved.version,
              sourceVersion: thread.sourceVersion,
              agentId: agent.agentId,
            },
            400,
            /not granted access to briefs/,
          );
        },
      );
    },
  });
}
