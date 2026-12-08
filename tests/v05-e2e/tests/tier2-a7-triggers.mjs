import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { startMockWebhookRunner } from "../lib/mocks.mjs";
import { expectActionError, registerActiveAgent, resolvePhase2Actions } from "./helpers.mjs";

export function registerTier2A7(registry) {
  registry.register({
    id: "T2-A7-01",
    tier: 2,
    area: "A7",
    features: ["F17", "A7"],
    requires: ["http"],
    status: "P2",
    title: "Disabled Agent or Demoted Responsible User Suppresses Event, Heartbeat & @mention Triggers",
    async run(harness) {
      const runner = await startMockWebhookRunner({});
      try {
        await harness.withWorkspace({}, async (ctx) => {
          const { client } = ctx;
          await client.action("workspace.app.enable", { appId: "support" });
          const editor = await client.inviteAndAccept(
            `demote-${randomUUID().slice(0, 6)}@e2e.local`,
            "editor",
            { name: "Demoted", password: "EditorPass12345!" },
          );
          const actions = await resolvePhase2Actions(
            { ...ctx, harness },
            {
              saveProfile: {
                candidates: ["agents.profile.save"],
                description: "Runner profile config",
              },
              triggerRun: {
                candidates: ["agents.run.trigger"],
                description: "Manual/@mention run trigger",
              },
            },
          );
          const agent = await registerActiveAgent(client, editor.userId, { slug: "demote-trig" });
          await client.action(actions.saveProfile, {
            agentId: agent.agentId,
            runnerKind: "webhook",
            webhookConfig: {
              url: `${runner.baseUrl}/wakeup`,
              timeoutMs: 15_000,
            },
            triggers: [
              { kind: "event", pattern: "support.ticket.created", enabled: true },
              { kind: "mention", enabled: true },
            ],
            permissions: ["support:read"],
          });

          // Demote responsible editor -> viewer
          const members = await client.action("team.member.list", {});
          const edRow = members.find((m) => m.id === editor.userId);
          await client.action("team.member.update", {
            id: editor.userId,
            role: "viewer",
            expectedVersion: edRow.version,
          });
          const refreshed = await client.action("workspace.agent.get", { agentId: agent.agentId });
          assert.equal(refreshed.active, false);

          await client.action("support.ticket.create", { subject: "Should not trigger inactive agent" });
          await new Promise((r) => setTimeout(r, 700));
          assert.equal(runner.deliveries.length, 0);

          await expectActionError(
            client,
            actions.triggerRun,
            {
              agentId: agent.agentId,
              triggerKind: "mention",
              promptContext: "@demote-trig check",
            },
            403,
          );
        });
      } finally {
        await runner.close();
      }
    },
  });

  registry.register({
    id: "T2-A7-02",
    tier: 2,
    area: "A7",
    features: ["F10", "F17", "A7"],
    requires: ["http"],
    status: "P2",
    title: "Trigger Subscribing to Disabled App Event Never Fires",
    async run(harness) {
      const runner = await startMockWebhookRunner({});
      try {
        await harness.withWorkspace({}, async (ctx) => {
          const { client, owner } = ctx;
          const actions = await resolvePhase2Actions(
            { ...ctx, harness },
            {
              saveProfile: {
                candidates: ["agents.profile.save"],
                description: "Runner profile config",
              },
            },
          );
          const agent = await registerActiveAgent(client, owner.userId, { slug: "disabled-app-trig" });
          await client.action(actions.saveProfile, {
            agentId: agent.agentId,
            runnerKind: "webhook",
            webhookConfig: {
              url: `${runner.baseUrl}/wakeup`,
              timeoutMs: 15_000,
            },
            triggers: [{ kind: "event", pattern: "crm.deal.won", enabled: true }],
          });
          // crm is disabled; attempt is rejected and zero wakeup fires
          await expectActionError(client, "crm.company.list", {}, 403);
          assert.equal(runner.deliveries.length, 0);
        });
      } finally {
        await runner.close();
      }
    },
  });

  registry.register({
    id: "T2-A7-03",
    tier: 2,
    area: "A7",
    features: ["F17", "A7"],
    requires: ["http"],
    status: "P2",
    title: "@mention Targeting Unknown Agent Slug Fails With Clear Error",
    async run(harness) {
      await harness.withWorkspace({}, async (ctx) => {
        const { client } = ctx;
        const actions = await resolvePhase2Actions(
          { ...ctx, harness },
          {
            triggerRun: {
              candidates: ["agents.run.trigger"],
              description: "Manual @mention trigger",
            },
          },
        );
        const res = await client.actionRaw(actions.triggerRun, {
          agentId: "agent:does-not-exist",
          triggerKind: "mention",
          promptContext: "@agent:does-not-exist hello",
        });
        assert.equal(res.status, 404, `Expected 404 for unknown agent mention, got ${res.status}: ${res.text}`);
      });
    },
  });

  registry.register({
    id: "T2-A7-04",
    tier: 2,
    area: "A7",
    features: ["F17", "A7"],
    requires: ["http"],
    status: "P2",
    title: "Viewer or Non-Member Lacking Run Permission Receives 403 on Manual @mention",
    async run(harness) {
      await harness.withWorkspace({}, async (ctx) => {
        const { client, owner } = ctx;
        const actions = await resolvePhase2Actions(
          { ...ctx, harness },
          {
            triggerRun: {
              candidates: ["agents.run.trigger"],
              description: "Manual @mention trigger",
            },
          },
        );
        const agent = await registerActiveAgent(client, owner.userId, { slug: "no-viewer-chat" });
        const viewer = await client.inviteAndAccept(
          `vw-${randomUUID().slice(0, 6)}@e2e.local`,
          "viewer",
          { name: "Viewer", password: "ViewerPass12345!" },
        );
        await expectActionError(
          viewer.client,
          actions.triggerRun,
          {
            agentId: agent.agentId,
            triggerKind: "mention",
            promptContext: "Trigger as viewer",
          },
          403,
        );
      });
    },
  });

  registry.register({
    id: "T2-A7-05",
    tier: 2,
    area: "A7",
    features: ["F17", "A7"],
    requires: ["http"],
    status: "P2",
    title: "Infinite Loop Protection Prevents Self-Triggering Recursion",
    async run(harness) {
      const runner = await startMockWebhookRunner({
        mcpActions: [
          {
            type: "mutation",
            name: "memory.entry.create",
            input: {
              kind: "fact",
              title: "Self-triggered loop test",
              body: "Must not recurse",
            },
          },
        ],
      });
      try {
        await harness.withWorkspace({}, async (ctx) => {
          const { client, owner } = ctx;
          const actions = await resolvePhase2Actions(
            { ...ctx, harness },
            {
              saveProfile: {
                candidates: ["agents.profile.save"],
                description: "Runner profile config",
              },
            },
          );
          const agent = await registerActiveAgent(client, owner.userId, { slug: "loop-guard" });
          await client.action(actions.saveProfile, {
            agentId: agent.agentId,
            runnerKind: "webhook",
            webhookConfig: {
              url: `${runner.baseUrl}/wakeup`,
              timeoutMs: 15_000,
            },
            permissions: ["memory:write"],
            allowedActions: ["memory.entry.create"],
            triggers: [{ kind: "event", pattern: "memory.entry.created", enabled: true }],
          });

          await client.action("memory.entry.create", {
            kind: "fact",
            title: "Seed entry",
            body: "Initial event",
          });
          const { pollUntil } = await import("./helpers.mjs");
          await pollUntil(() => runner.deliveries.length >= 1, {
            label: "initial wakeup delivered and executed memory.entry.create",
          });
          assert.ok(
            !runner.deliveries[0].callbackError,
            `Expected agent MCP mutation to succeed, got: ${runner.deliveries[0].callbackError}`,
          );
          assert.equal(runner.deliveries[0].mcpResults.length, 1);

          await new Promise((r) => setTimeout(r, 1_500));
          assert.equal(
            runner.deliveries.length,
            1,
            `Self-trigger recursion guard failed: observed ${runner.deliveries.length} wakeups`,
          );
        });
      } finally {
        await runner.close();
      }
    },
  });
}
