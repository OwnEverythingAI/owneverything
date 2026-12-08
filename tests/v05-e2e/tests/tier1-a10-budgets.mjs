import assert from "node:assert/strict";
import {
  createCliRunnerShim,
  startMockLlmServer,
  startMockWebhookRunner,
} from "../lib/mocks.mjs";
import {
  expectActionError,
  pollUntil,
  registerActiveAgent,
  resolvePhase2Actions,
} from "./helpers.mjs";

export function registerTier1A10(registry) {
  registry.register({
    id: "T1-A10-01",
    tier: 1,
    area: "A10",
    features: ["F20", "A10"],
    requires: ["http"],
    status: "M0/M1",
    title: "Configure Monthly Budget & Concurrency Cap",
    async run(harness) {
      await harness.withWorkspace({}, async ({ client }) => {
        const before = await client.action("agents.operations.get", {});
        const expectedVersion = before.budget?.version ?? null;
        const budget = await client.action("agents.budget.configure", {
          monthlyMicroUsd: 5_000_000,
          maxConcurrent: 2,
          expectedVersion,
        });
        assert.equal(budget.monthlyMicroUsd, 5_000_000);
        assert.equal(budget.maxConcurrent, 2);

        const after = await client.action("agents.operations.get", {});
        assert.equal(after.budget?.monthlyMicroUsd, 5_000_000);
        assert.equal(after.budget?.maxConcurrent, 2);
        assert.equal(typeof after.spentMicroUsd, "number");
        assert.equal(typeof after.heldMicroUsd, "number");
      });
    },
  });

  registry.register({
    id: "T1-A10-02",
    tier: 1,
    area: "A10",
    features: ["F20", "A10"],
    requires: ["http"],
    status: "P2",
    title: "builtin Runner Tracks Token Cost & Auto-Pauses at 100% Cap",
    async run(harness) {
      const mockLlm = await startMockLlmServer({
        expectedApiKey: "sk-ant-budget-cap",
        scriptedTurns: [{ text: "Done", inputTokens: 1_000_000, outputTokens: 0 }],
      });
      harness.secretRegistry.add("budget_cap_api_key", "sk-ant-budget-cap");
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
                description: "Runner profile config",
              },
              triggerRun: {
                candidates: ["agents.run.trigger"],
                description: "Trigger run",
              },
            },
          );
          await client.action("agents.budget.configure", {
            monthlyMicroUsd: 1_000,
            maxConcurrent: 1,
            expectedVersion: null,
          });
          const conn = await client.action(actions.saveConnection, {
            id: null,
            expectedVersion: null,
            name: "Budget Cap OpenAI Compatible",
            provider: "openai_compatible",
            baseUrl: mockLlm.baseUrl,
            apiKey: "sk-ant-budget-cap",
            models: [
              {
                id: "gpt-4o-mini",
                inputMicroUsdPerMillion: 1_000,
                outputMicroUsdPerMillion: 1_000,
              },
            ],
          });
          const agent = await registerActiveAgent(client, owner.userId, { slug: "budget-cap" });
          await client.action(actions.saveProfile, {
            agentId: agent.agentId,
            runnerKind: "builtin",
            connectionId: conn.id,
            model: "gpt-4o-mini",
            monthlyMicroUsdCap: 1_000,
            permissions: [],
          });

          const run1 = await client.action(actions.triggerRun, {
            agentId: agent.agentId,
            triggerKind: "manual",
            promptContext: "Consume 100% budget",
          });
          await pollUntil(() => mockLlm.requests.length >= 1, { label: "first builtin run completed" });
          await pollUntil(async () => {
            const r = await client.action("agents.run.get", { runId: run1.id });
            return r.status === "completed" ? r : null;
          }, { label: "run 1 settled in DB" });

          // Subsequent run must be blocked at 100% budget without hitting LLM
          const beforeCount = mockLlm.requests.length;
          await expectActionError(
            client,
            actions.triggerRun,
            { agentId: agent.agentId, triggerKind: "manual", promptContext: "Should be paused" },
            403,
            /budget|paused/i,
          );
          assert.equal(mockLlm.requests.length, beforeCount);

          // Also verify workspace-wide budget enforcement when per-agent cap is null (P1-BUG-1)
          const agent2 = await registerActiveAgent(client, owner.userId, { slug: "ws-budget-cap" });
          await client.action(actions.saveProfile, {
            agentId: agent2.agentId,
            runnerKind: "builtin",
            connectionId: conn.id,
            model: "gpt-4o-mini",
            monthlyMicroUsdCap: null,
            permissions: [],
          });
          await expectActionError(
            client,
            actions.triggerRun,
            { agentId: agent2.agentId, triggerKind: "manual", promptContext: "Blocked by workspace budget" },
            403,
            /budget|paused/i,
          );
          assert.equal(mockLlm.requests.length, beforeCount);
        });
      } finally {
        await mockLlm.close();
      }
    },
  });

  registry.register({
    id: "T1-A10-03",
    tier: 1,
    area: "A10",
    features: ["F20", "A10"],
    requires: ["http", "cli", "isolated-server"],
    status: "P2",
    title: "Hard Run-Count Limit Enforced Across All 3 Runners",
    async run(harness) {
      const mockLlm = await startMockLlmServer({
        expectedApiKey: "sk-cap-test-key",
        scriptedTurns: [{ text: "ok", inputTokens: 10, outputTokens: 10 }],
      });
      harness.secretRegistry.add("cap_llm_key", "sk-cap-test-key");
      const webhookRunner = await startMockWebhookRunner({});
      const shim = createCliRunnerShim(harness.makeTempDir("run-count"), { exitCode: 0 });
      try {
        await harness.withWorkspace(
          { serverEnv: { OWNEVERYTHING_CLI_COMMAND_CLAUDE: shim.scriptPath } },
          async (ctx) => {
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
                  description: "Runner profile config with maxRunsPerHour",
                },
                triggerRun: {
                  candidates: ["agents.run.trigger"],
                  description: "Trigger run",
                },
              },
            );

            const conn = await client.action(actions.saveConnection, {
              id: null,
              expectedVersion: null,
              name: "Cap Test Connection",
              provider: "openai_compatible",
              baseUrl: mockLlm.baseUrl,
              apiKey: "sk-cap-test-key",
              models: [
                {
                  id: "gpt-4o-mini",
                  inputMicroUsdPerMillion: 1000,
                  outputMicroUsdPerMillion: 1000,
                },
              ],
            });

            const runnerConfigs = [
              {
                slug: "cap-builtin",
                profile: {
                  runnerKind: "builtin",
                  connectionId: conn.id,
                  model: "gpt-4o-mini",
                },
              },
              {
                slug: "cap-webhook",
                profile: {
                  runnerKind: "webhook",
                  webhookConfig: {
                    url: `${webhookRunner.baseUrl}/wakeup`,
                    timeoutMs: 15_000,
                  },
                },
              },
              {
                slug: "cap-cli",
                profile: {
                  runnerKind: "cli",
                  cliConfig: { preset: "claude" },
                },
              },
            ];

            for (const entry of runnerConfigs) {
              const agent = await registerActiveAgent(client, owner.userId, { slug: entry.slug });
              await client.action(actions.saveProfile, {
                agentId: agent.agentId,
                ...entry.profile,
                permissions: [],
                maxRunsPerHour: 2,
                maxActionsPerRun: 10,
              });

              for (let i = 0; i < 2; i += 1) {
                await client.action(actions.triggerRun, {
                  agentId: agent.agentId,
                  triggerKind: "manual",
                  promptContext: `${entry.slug} run ${i}`,
                });
              }

              // 3rd run must be rejected by run-count limit
              const blocked = await client.actionRaw(actions.triggerRun, {
                agentId: agent.agentId,
                triggerKind: "manual",
                promptContext: `${entry.slug} 3rd run blocked`,
              });
              assert.ok(
                [403, 429].includes(blocked.status),
                `Expected 403/429 run-count cap for ${entry.slug}, got ${blocked.status}: ${blocked.text}`,
              );
              assert.match(blocked.json?.error ?? blocked.text, /limit|rate|run/i);
            }

            await pollUntil(() => mockLlm.requests.length >= 2, { label: "builtin capped runs executed" });
            await pollUntil(() => webhookRunner.deliveries.length >= 2, { label: "webhook capped runs delivered" });
            await pollUntil(() => shim.readInvocations().length >= 2, { label: "cli capped runs executed" });
            assert.equal(mockLlm.requests.length, 2, "3rd builtin run must not reach mock LLM");
            assert.equal(webhookRunner.deliveries.length, 2, "3rd webhook run must not deliver");
            assert.equal(shim.readInvocations().length, 2, "3rd cli run must not invoke shim");
          },
        );
      } finally {
        await mockLlm.close();
        await webhookRunner.close();
      }
    },
  });

  registry.register({
    id: "T1-A10-04",
    tier: 1,
    area: "A10",
    features: ["F20", "A10"],
    requires: ["http"],
    status: "P2",
    title: "Action-Rate Limit Enforced Within a Single Run",
    async run(harness) {
      const mcpSteps = Array.from({ length: 6 }, (_, i) => ({
        type: "read",
        name: "memory.entry.search",
        args: { limit: 10 + i },
      }));
      const webhookRunner = await startMockWebhookRunner({ mcpActions: mcpSteps });
      try {
        await harness.withWorkspace({}, async (ctx) => {
          const { client, owner } = ctx;
          const actions = await resolvePhase2Actions(
            { ...ctx, harness },
            {
              saveProfile: {
                candidates: ["agents.profile.save"],
                description: "Runner profile config with maxActionsPerRun",
              },
              triggerRun: {
                candidates: ["agents.run.trigger"],
                description: "Trigger run",
              },
            },
          );
          const agent = await registerActiveAgent(client, owner.userId, { slug: "action-rate" });
          await client.action(actions.saveProfile, {
            agentId: agent.agentId,
            runnerKind: "webhook",
            webhookConfig: {
              url: `${webhookRunner.baseUrl}/wakeup`,
              timeoutMs: 15_000,
            },
            permissions: ["memory:read"],
            allowedActions: ["memory.entry.search"],
            maxActionsPerRun: 5,
          });
          await client.action(actions.triggerRun, {
            agentId: agent.agentId,
            triggerKind: "manual",
            promptContext: "Hit 6th MCP call",
          });

          const delivery = await pollUntil(() => webhookRunner.deliveries[0], {
            label: "webhook runner completed with action rate-limit error on 6th call",
          });
          assert.equal(delivery.mcpResults.length, 5, "Expected first 5 MCP calls to succeed");
          assert.ok(
            delivery.callbackError && /rate|limit/i.test(delivery.callbackError),
            `Expected 6th MCP call to hit action rate limit, got results=${delivery.mcpResults.length}, err=${delivery.callbackError}`,
          );
        });
      } finally {
        await webhookRunner.close();
      }
    },
  });

  registry.register({
    id: "T1-A10-05",
    tier: 1,
    area: "A10",
    features: ["F20", "A10"],
    requires: ["http"],
    status: "M0/M1+P2",
    title: "Self-Reported Cost/Usage on cli/webhook Completion & Attempt Reconcile",
    async run(harness) {
      const webhookRunner = await startMockWebhookRunner({
        usageReport: { inputTokens: 320, outputTokens: 110, costMicroUsd: 950 },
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
              triggerRun: {
                candidates: ["agents.run.trigger"],
                description: "Trigger run",
              },
            },
          );
          const agent = await registerActiveAgent(client, owner.userId, { slug: "self-report" });
          await client.action(actions.saveProfile, {
            agentId: agent.agentId,
            runnerKind: "webhook",
            webhookConfig: {
              url: `${webhookRunner.baseUrl}/wakeup`,
              timeoutMs: 15_000,
            },
            permissions: [],
          });
          const run = await client.action(actions.triggerRun, {
            agentId: agent.agentId,
            triggerKind: "manual",
            promptContext: "Self-report usage",
          });

          const completed = await pollUntil(async () => {
            const r = await client.action("agents.run.get", { runId: run.id });
            return r.status === "completed" ? r : null;
          }, { label: "self-reported usage recorded on agents.run.get" });
          assert.equal(completed.costMicroUsd, 950);
          assert.equal(completed.inputTokens, 320);
          assert.equal(completed.outputTokens, 110);
          assert.equal(completed.usageSelfReported, true);
        });
      } finally {
        await webhookRunner.close();
      }
    },
  });
}
