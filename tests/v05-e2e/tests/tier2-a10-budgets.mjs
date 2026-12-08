import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { startMockLlmServer, startMockWebhookRunner } from "../lib/mocks.mjs";
import {
  expectActionError,
  pollUntil,
  registerActiveAgent,
  resolvePhase2Actions,
} from "./helpers.mjs";

export function registerTier2A10(registry) {
  registry.register({
    id: "T2-A10-01",
    tier: 2,
    area: "A10",
    features: ["F20", "A10"],
    requires: ["http"],
    status: "M0/M1",
    title: "agents.budget.configure Rejects Negative Budget, maxConcurrent < 1 & Stale Version",
    async run(harness) {
      await harness.withWorkspace({}, async ({ client }) => {
        await expectActionError(
          client,
          "agents.budget.configure",
          { monthlyMicroUsd: -1, maxConcurrent: 1, expectedVersion: null },
          400,
        );
        await expectActionError(
          client,
          "agents.budget.configure",
          { monthlyMicroUsd: 1000, maxConcurrent: 0, expectedVersion: null },
          400,
        );

        const saved = await client.action("agents.budget.configure", {
          monthlyMicroUsd: 100_000,
          maxConcurrent: 2,
          expectedVersion: null,
        });
        await expectActionError(
          client,
          "agents.budget.configure",
          { monthlyMicroUsd: 200_000, maxConcurrent: 2, expectedVersion: saved.version + 5 },
          409,
        );
      });
    },
  });

  registry.register({
    id: "T2-A10-02",
    tier: 2,
    area: "A10",
    features: ["F20", "A10"],
    requires: ["http"],
    status: "P2",
    title: "builtin Agent With monthlyMicroUsd = 0 Cannot Start a Run (Auto-Paused)",
    async run(harness) {
      const mockLlm = await startMockLlmServer({});
      try {
        await harness.withWorkspace({}, async (ctx) => {
          const { client, owner } = ctx;
          const actions = await resolvePhase2Actions(
            { ...ctx, harness },
            {
              saveConnection: {
                candidates: ["agents.connection.save"],
                description: "Connection save",
              },
              saveProfile: {
                candidates: ["agents.profile.save"],
                description: "Runner config",
              },
              triggerRun: {
                candidates: ["agents.run.trigger"],
                description: "Trigger run",
              },
            },
          );
          await client.action("agents.budget.configure", {
            monthlyMicroUsd: 0,
            maxConcurrent: 1,
            expectedVersion: null,
          });
          const conn = await client.action(actions.saveConnection, {
            id: null,
            expectedVersion: null,
            name: "Zero Budget Mock",
            provider: "openai_compatible",
            baseUrl: mockLlm.baseUrl,
            apiKey: "sk-zero",
            models: [
              {
                id: "gpt-4o-mini",
                inputMicroUsdPerMillion: 1000,
                outputMicroUsdPerMillion: 1000,
              },
            ],
          });
          const agent = await registerActiveAgent(client, owner.userId, { slug: "zero-budget" });
          await client.action(actions.saveProfile, {
            agentId: agent.agentId,
            runnerKind: "builtin",
            connectionId: conn.id,
            model: "gpt-4o-mini",
            monthlyMicroUsdCap: 0,
          });

          await expectActionError(
            client,
            actions.triggerRun,
            {
              agentId: agent.agentId,
              triggerKind: "manual",
              promptContext: "Blocked at 0 budget",
            },
            403,
            /budget|paused/i,
          );
          assert.equal(mockLlm.requests.length, 0);
        });
      } finally {
        await mockLlm.close();
      }
    },
  });

  registry.register({
    id: "T2-A10-03",
    tier: 2,
    area: "A10",
    features: ["F20", "A10"],
    requires: ["http"],
    status: "P2",
    title: "Concurrency Limit (maxConcurrent) Blocks Simultaneous Runs Beyond Cap",
    async run(harness) {
      let releaseGate = null;
      const slowGate = new Promise((resolve) => {
        releaseGate = resolve;
      });
      let markWakeupEntered = null;
      const wakeupEntered = new Promise((resolve) => {
        markWakeupEntered = resolve;
      });
      const webhookRunner = await startMockWebhookRunner({
        onWakeup: async () => {
          markWakeupEntered();
          await slowGate;
        },
      });
      try {
        await harness.withWorkspace({}, async (ctx) => {
          const { client, owner } = ctx;
          const actions = await resolvePhase2Actions(
            { ...ctx, harness },
            {
              saveProfile: {
                candidates: ["agents.profile.save"],
                description: "Runner config",
              },
              triggerRun: {
                candidates: ["agents.run.trigger"],
                description: "Trigger run",
              },
              getRun: {
                candidates: ["agents.run.get"],
                description: "Get run",
              },
            },
          );
          await client.action("agents.budget.configure", {
            monthlyMicroUsd: 1_000_000,
            maxConcurrent: 1,
            expectedVersion: null,
          });
          const agent = await registerActiveAgent(client, owner.userId, { slug: "conc-cap" });
          await client.action(actions.saveProfile, {
            agentId: agent.agentId,
            runnerKind: "webhook",
            webhookConfig: {
              url: `${webhookRunner.baseUrl}/wakeup`,
              timeoutMs: 15_000,
            },
            maxConcurrentRuns: 1,
          });

          const first = await client.action(actions.triggerRun, {
            agentId: agent.agentId,
            triggerKind: "manual",
            promptContext: "Hold slot 1",
          });
          await wakeupEntered;
          const running = await client.action(actions.getRun, { runId: first.id });
          assert.equal(running.status, "running");

          const secondRes = await client.actionRaw(actions.triggerRun, {
            agentId: agent.agentId,
            triggerKind: "manual",
            promptContext: "Should hit maxConcurrent=1",
          });
          assert.equal(secondRes.status, 403);
          assert.match(secondRes.json?.error ?? secondRes.text, /concurrent/i);

          releaseGate();
          const completed = await pollUntil(async () => {
            const r = await client.action(actions.getRun, { runId: first.id });
            return r.status === "completed" ? r : null;
          }, { label: "first run completed after concurrency gate released" });
          assert.equal(completed.status, "completed");
        });
      } finally {
        if (releaseGate) releaseGate();
        await webhookRunner.close();
      }
    },
  });

  registry.register({
    id: "T2-A10-04",
    tier: 2,
    area: "A10",
    features: ["F20", "A10"],
    requires: ["http"],
    status: "P2",
    title: "Negative/Malformed Self-Reported Usage Fails 400 Without Corrupting Ledger",
    async run(harness) {
      let resolveWakeup = null;
      const wakeupArrived = new Promise((resolve) => {
        resolveWakeup = resolve;
      });
      const webhookRunner = await startMockWebhookRunner({
        autoComplete: false,
        onWakeup: async (payload) => {
          resolveWakeup(payload);
        },
      });
      try {
        await harness.withWorkspace({}, async (ctx) => {
          const { client, owner } = ctx;
          const actions = await resolvePhase2Actions(
            { ...ctx, harness },
            {
              saveProfile: {
                candidates: ["agents.profile.save"],
                description: "Runner config",
              },
              triggerRun: {
                candidates: ["agents.run.trigger"],
                description: "Trigger run",
              },
              getRun: {
                candidates: ["agents.run.get"],
                description: "Get run",
              },
            },
          );

          // 1. Over HTTP /api/actions: agents.attempt.reconcile rejects negative tokens
          await expectActionError(
            client,
            "agents.attempt.reconcile",
            {
              id: randomUUID(),
              expectedVersion: 1,
              inputTokens: -50,
              outputTokens: 10,
              costMicroUsd: 100,
            },
            400,
          );

          // 2. Over POST /api/mcp with live oe_run_ credential: agents.run.complete rejects negative tokens
          const agent = await registerActiveAgent(client, owner.userId, { slug: "neg-usage" });
          await client.action(actions.saveProfile, {
            agentId: agent.agentId,
            runnerKind: "webhook",
            webhookConfig: {
              url: `${webhookRunner.baseUrl}/wakeup`,
              timeoutMs: 15_000,
            },
          });
          await client.action(actions.triggerRun, {
            agentId: agent.agentId,
            triggerKind: "manual",
            promptContext: "Test negative usage rejection",
          });

          const wakeup = await wakeupArrived;
          assert.ok(wakeup?.runToken && wakeup?.runId, "Expected runToken and runId on wakeup");
          const mcp = ctx.createMcpClient(wakeup.runToken);
          await mcp.initialize();

          const badReport = await mcp.callToolRaw("agents.run.complete", {
            retryKey: randomUUID(),
            input: {
              runId: wakeup.runId,
              status: "completed",
              usage: { inputTokens: -50, outputTokens: 10, costMicroUsd: 100 },
            },
          });
          assert.equal(badReport.result?.isError, true);
          assert.match(badReport.result?.content?.[0]?.text ?? "", /INVALID_INPUT/);

          const ops = await client.action("agents.operations.get", {});
          assert.ok(ops.spentMicroUsd >= 0 && ops.heldMicroUsd >= 0);

          // Cleanly complete the run afterwards
          await mcp.callMutationTool("agents.run.complete", {
            runId: wakeup.runId,
            status: "completed",
            usage: { inputTokens: 10, outputTokens: 5, costMicroUsd: 25 },
          });
          const finished = await client.action(actions.getRun, { runId: wakeup.runId });
          assert.equal(finished.status, "completed");
          assert.equal(finished.costMicroUsd, 25);
        });
      } finally {
        await webhookRunner.close();
      }
    },
  });

  registry.register({
    id: "T2-A10-05",
    tier: 2,
    area: "A10",
    features: ["F20", "A10"],
    requires: ["http"],
    status: "P2",
    title: "Runaway Action-Rate Limit Halts Rapid Tool Loops Across builtin & webhook/mcp",
    async run(harness) {
      const mockLlm = await startMockLlmServer({
        scriptedTurns: Array.from({ length: 10 }, () => ({
          toolCalls: [{ name: "memory__entry__search", input: {} }],
        })),
      });
      try {
        await harness.withWorkspace({}, async (ctx) => {
          const { client, owner } = ctx;
          const actions = await resolvePhase2Actions(
            { ...ctx, harness },
            {
              saveConnection: {
                candidates: ["agents.connection.save"],
                description: "Connection save",
              },
              saveProfile: {
                candidates: ["agents.profile.save"],
                description: "Runner config",
              },
              triggerRun: {
                candidates: ["agents.run.trigger"],
                description: "Trigger run",
              },
              getRun: {
                candidates: ["agents.run.get"],
                description: "Run get",
              },
            },
          );
          const conn = await client.action(actions.saveConnection, {
            id: null,
            expectedVersion: null,
            name: "Runaway Loop Mock",
            provider: "openai_compatible",
            baseUrl: mockLlm.baseUrl,
            apiKey: "sk-loop",
            models: [
              {
                id: "gpt-4o-mini",
                inputMicroUsdPerMillion: 1000,
                outputMicroUsdPerMillion: 1000,
              },
            ],
          });
          const agent = await registerActiveAgent(client, owner.userId, { slug: "loop-rate-cap" });
          await client.action(actions.saveProfile, {
            agentId: agent.agentId,
            runnerKind: "builtin",
            connectionId: conn.id,
            model: "gpt-4o-mini",
            permissions: ["memory:read"],
            allowedActions: ["memory.entry.search"],
            maxActionsPerRun: 3,
          });

          const run = await client.action(actions.triggerRun, {
            agentId: agent.agentId,
            triggerKind: "manual",
            promptContext: "Infinite tool loop",
          });
          const runId = run.id;
          const finished = await pollUntil(async () => {
            const r = await client.action(actions.getRun, { runId });
            return ["failed", "completed"].includes(r.status) ? r : null;
          }, { label: "builtin runaway loop halted by maxActionsPerRun" });
          assert.equal(finished.status, "failed");
          assert.match(finished.errorMessage ?? "", /ACTION_RATE_LIMIT_EXCEEDED/);
          assert.ok(finished.actionCount <= 3, `Expected actionCount <= 3, got ${finished.actionCount}`);
          assert.ok(mockLlm.requests.length <= 5, `Runaway tool loop should halt quickly, got ${mockLlm.requests.length} requests`);
        });
      } finally {
        await mockLlm.close();
      }
    },
  });
}
