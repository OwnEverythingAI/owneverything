import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createObservedPage, loginViaBrowser } from "../lib/browser.mjs";
import {
  createCliRunnerShim,
  startMockLlmServer,
  startMockWebhookRunner,
} from "../lib/mocks.mjs";
import { pollUntil, registerActiveAgent, resolvePhase2Actions } from "./helpers.mjs";

export function registerTier1A6(registry) {
  registry.register({
    id: "T1-A6-01",
    tier: 1,
    area: "A6",
    features: ["F15", "A6"],
    requires: ["http"],
    status: "M0/M1+P2",
    title: "Register Agent & Select builtin Adapter with Local Mock LLM",
    async run(harness) {
      const mockLlm = await startMockLlmServer({
        expectedApiKey: "sk-ant-builtin-test-key",
        scriptedTurns: [
          {
            toolCalls: [{ name: "memory__entry__search", input: { query: "Builtin" } }],
            inputTokens: 120,
            outputTokens: 30,
          },
          {
            text: "Inspected workspace memory cleanly.",
            inputTokens: 180,
            outputTokens: 40,
          },
        ],
      });
      harness.secretRegistry.add("mock_llm_key", "sk-ant-builtin-test-key");

      try {
        await harness.withWorkspace({}, async (ctx) => {
          const { client, owner } = ctx;
          const actions = await resolvePhase2Actions(
            { ...ctx, harness },
            {
              saveConnection: {
                candidates: ["agents.connection.save"],
                description: "Agent provider connection save action",
              },
              saveProfile: {
                candidates: ["agents.profile.save"],
                description: "AgentRunner profile configuration action",
              },
              triggerRun: {
                candidates: ["agents.run.trigger"],
                description: "AgentRunner run trigger action",
              },
            },
          );

          await client.action("memory.entry.create", {
            kind: "fact",
            title: "Builtin Runner Test Fact",
            body: "Seeded entry for builtin tool-calling verification.",
          });

          const conn = await client.action(actions.saveConnection, {
            id: null,
            expectedVersion: null,
            name: "Mock OpenAI-Compatible",
            provider: "openai_compatible",
            baseUrl: mockLlm.baseUrl,
            apiKey: "sk-ant-builtin-test-key",
            models: [
              {
                id: "gpt-4o-mini",
                inputMicroUsdPerMillion: 1000,
                outputMicroUsdPerMillion: 2000,
              },
            ],
          });

          const agent = await registerActiveAgent(client, owner.userId, {
            slug: `builtin-${randomUUID().slice(0, 6)}`,
            name: "Support Triager Builtin",
          });

          await client.action(actions.saveProfile, {
            agentId: agent.agentId,
            runnerKind: "builtin",
            connectionId: conn.id,
            model: "gpt-4o-mini",
            permissions: ["memory:read", "memory:write"],
            allowedActions: ["memory.entry.search", "memory.entry.create"],
          });

          const run = await client.action(actions.triggerRun, {
            agentId: agent.agentId,
            triggerKind: "manual",
            promptContext: "Search memory and summarize",
          });
          assert.ok(run.id, "Expected run.id from trigger");

          await pollUntil(
            () => mockLlm.requests.length >= 2,
            { label: "builtin runner completed multi-turn tool-calling against mock LLM" },
          );
          const secondReqMsgs = JSON.stringify(mockLlm.requests[1].body?.messages ?? []);
          assert.ok(
            secondReqMsgs.includes("Builtin Runner Test Fact"),
            `Expected real tool output in second LLM request, got: ${secondReqMsgs}`,
          );

          const audit = await client.action("workspace.audit.list", {});
          assert.ok(Array.isArray(audit.rows ?? audit));
        });
      } finally {
        await mockLlm.close();
      }
    },
  });

  registry.register({
    id: "T1-A6-02",
    tier: 1,
    area: "A6",
    features: ["F15", "A6"],
    requires: ["http"],
    status: "P2",
    title: "Dispatch via webhook/mcp Adapter",
    async run(harness) {
      const webhookSecret = `whsec-runner-${randomUUID()}`;
      harness.secretRegistry.add("runner_webhook_secret", webhookSecret);
      const webhookRunner = await startMockWebhookRunner({
        webhookSecret,
        mcpActions: [{ type: "read", name: "memory.entry.search", args: {} }],
      });

      try {
        await harness.withWorkspace({}, async (ctx) => {
          const { client, owner } = ctx;
          const actions = await resolvePhase2Actions(
            { ...ctx, harness },
            {
              saveProfile: {
                candidates: ["agents.profile.save"],
                description: "Webhook AgentRunner profile configuration",
              },
              triggerRun: {
                candidates: ["agents.run.trigger"],
                description: "Webhook AgentRunner trigger",
              },
            },
          );

          await client.action("memory.entry.create", {
            kind: "fact",
            title: "Webhook Runner Seeded Fact",
            body: "Verified via MCP callback.",
          });

          const agent = await registerActiveAgent(client, owner.userId, {
            slug: `webhook-${randomUUID().slice(0, 6)}`,
          });

          await client.action(actions.saveProfile, {
            agentId: agent.agentId,
            runnerKind: "webhook",
            webhookConfig: {
              url: `${webhookRunner.baseUrl}/wakeup`,
              secret: webhookSecret,
              timeoutMs: 15_000,
            },
            permissions: ["memory:read"],
            allowedActions: ["memory.entry.search"],
          });

          const run = await client.action(actions.triggerRun, {
            agentId: agent.agentId,
            triggerKind: "manual",
            promptContext: "Check memory via MCP",
          });

          const delivery = await pollUntil(
            () => webhookRunner.deliveries.find((d) => d.signatureValid),
            { label: "signed wakeup delivered to webhook runner" },
          );
          assert.ok(delivery.payload.runToken?.startsWith("oe_run_"));
          assert.ok(delivery.payload.mcpUrl?.includes("/api/mcp"));
          assert.ok(!delivery.callbackError, `Unexpected MCP callback error: ${delivery.callbackError}`);
          assert.ok(delivery.mcpResults.length >= 1, "Expected webhook runner callback to /api/mcp");

          const finished = await pollUntil(async () => {
            const r = await client.action("agents.run.get", { runId: run.id });
            return r.status === "completed" ? r : null;
          }, { label: "webhook run completed via agents.run.complete" });
          assert.equal(finished.status, "completed");
        });
      } finally {
        await webhookRunner.close();
      }
    },
  });

  registry.register({
    id: "T1-A6-03",
    tier: 1,
    area: "A6",
    features: ["F15", "A6"],
    requires: ["http", "cli", "isolated-server"],
    status: "P2",
    title: "Dispatch via cli Adapter with Scoped MCP Config & oe_run_",
    async run(harness) {
      const shimDir = harness.makeTempDir("cli-runner");
      const shim = createCliRunnerShim(shimDir, {
        name: "claude",
        exitCode: 0,
        mcpTool: "memory.entry.search",
        mcpInput: {},
      });
      await harness.withWorkspace(
        { serverEnv: { OWNEVERYTHING_CLI_COMMAND_CLAUDE: shim.scriptPath } },
        async (ctx) => {
          const { client, owner } = ctx;
          const actions = await resolvePhase2Actions(
            { ...ctx, harness },
            {
              saveProfile: {
                candidates: ["agents.profile.save"],
                description: "CLI AgentRunner profile configuration",
              },
              triggerRun: {
                candidates: ["agents.run.trigger"],
                description: "CLI AgentRunner trigger",
              },
            },
          );

          const agent = await registerActiveAgent(client, owner.userId, {
            slug: `cli-${randomUUID().slice(0, 6)}`,
          });

          await client.action(actions.saveProfile, {
            agentId: agent.agentId,
            runnerKind: "cli",
            cliConfig: { preset: "claude" },
            permissions: ["memory:read"],
            allowedActions: ["memory.entry.search"],
          });

          await client.action(actions.triggerRun, {
            agentId: agent.agentId,
            triggerKind: "manual",
            promptContext: "Execute via CLI shim",
          });

          const inv = await pollUntil(
            () => shim.readInvocations()[0],
            { label: "CLI shim invoked with scoped MCP config and oe_run_ token" },
          );
          assert.equal(inv.hasRunToken || inv.mcpConfigLoaded, true);
          assert.equal(inv.mcpCallStatus, 200);
          assert.ok(!inv.mcpCallBody?.includes('"isError":true'), `CLI MCP call failed: ${inv.mcpCallBody}`);
        },
      );
    },
  });

  registry.register({
    id: "T1-A6-04",
    tier: 1,
    area: "A6",
    features: ["F19", "A6"],
    requires: ["http", "browser"],
    status: "P2",
    title: "Instantiate All 4 Starter Role Templates",
    async run(harness) {
      await harness.withWorkspace({}, async (ctx) => {
        const { baseUrl, owner, client, getBrowser } = ctx;
        const actions = await resolvePhase2Actions(
          { ...ctx, harness },
          {
            listTemplates: {
              candidates: ["agents.template.list"],
              description: "Role templates list action",
            },
            instantiateTemplate: {
              candidates: ["agents.template.instantiate"],
              description: "Role template instantiation action",
            },
          },
        );

        const rawTemplates = await client.action(actions.listTemplates, {});
        const templates = rawTemplates.rows ?? rawTemplates;
        const requiredNames = [
          "Onboarding Coordinator",
          "Support Triager",
          "Engineering PM",
          "Sales/CRM Assistant",
        ];

        const instantiatedAgents = [];
        for (const requiredName of requiredNames) {
          const tpl = templates.find((t) => t.name?.includes(requiredName));
          assert.ok(
            tpl,
            `Missing starter role template "${requiredName}" in [${templates.map((t) => t.name).join(", ")}]`,
          );

          const slug = `tpl-${requiredName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}`;
          const created = await client.action(actions.instantiateTemplate, {
            templateId: tpl.id,
            agentId: `agent:${slug}`,
            name: `${requiredName} Instance`,
            responsibleUserId: owner.userId,
          });
          const createdAgentId = created.identity?.agentId ?? created.agentId;
          assert.ok(createdAgentId, `Expected created agentId from instantiating "${requiredName}"`);

          const detail = await client.action("workspace.agent.get", { agentId: createdAgentId });
          assert.equal(detail.enabled, true, `Instantiated "${requiredName}" should be enabled`);
          assert.ok(detail.autonomyPolicy, `Instantiated "${requiredName}" should carry autonomyPolicy`);
          assert.ok(detail.grants, `Instantiated "${requiredName}" should carry grants structure`);
          instantiatedAgents.push(detail);
        }

        const listed = await client.action("workspace.agent.list", {});
        const agentIds = (listed.rows ?? listed).map((a) => a.agentId);
        for (const inst of instantiatedAgents) {
          assert.ok(agentIds.includes(inst.agentId), `Instantiated agent ${inst.agentId} missing from workspace.agent.list`);
        }

        const browser = await getBrowser();
        const obs = await createObservedPage(browser);
        try {
          await loginViaBrowser(obs.page, baseUrl, owner.email, owner.password);
          await obs.page.goto(`${baseUrl}/agents`, { waitUntil: "networkidle" });
          await obs.page.getByRole("button", { name: "Registered agents", exact: true }).click();
          for (const requiredName of requiredNames) {
            await obs.page.getByText(requiredName).first().waitFor({ state: "visible" });
          }
          obs.assertClean();
        } finally {
          await obs.close();
        }
      });
    },
  });

  registry.register({
    id: "T1-A6-05",
    tier: 1,
    area: "A6",
    features: ["F15", "A6"],
    requires: ["http"],
    status: "M0/M1",
    title: "Agent Identity Lifecycle & Reassignment",
    async run(harness) {
      await harness.withWorkspace({}, async ({ client, owner }) => {
        const editor = await client.inviteAndAccept(
          `editor-${randomUUID().slice(0, 6)}@e2e.local`,
          "editor",
          { name: "Editor Member", password: "EditorPass12345!" },
        );

        const registered = await client.action("workspace.agent.register", {
          agentId: "agent:pm-bot",
          name: "PM Bot",
          description: "Initial description",
          responsibleUserId: owner.userId,
        });
        assert.equal(registered.version, 1);
        assert.equal(registered.enabled, true);
        assert.equal(registered.active, true);

        const updated = await client.action("workspace.agent.update", {
          agentId: "agent:pm-bot",
          expectedVersion: registered.version,
          name: "PM Bot v2",
          description: "Updated description",
        });
        assert.equal(updated.version, 2);
        assert.equal(updated.name, "PM Bot v2");

        const reassigned = await client.action("workspace.agent.reassign", {
          agentId: "agent:pm-bot",
          expectedVersion: updated.version,
          responsibleUserId: editor.userId,
        });
        assert.equal(reassigned.responsibleUserId, editor.userId);
        assert.equal(reassigned.active, true);

        const disabled = await client.action("workspace.agent.disable", {
          agentId: "agent:pm-bot",
          expectedVersion: reassigned.version,
        });
        assert.equal(disabled.enabled, false);
        assert.equal(disabled.active, false);

        const reenabled = await client.action("workspace.agent.enable", {
          agentId: "agent:pm-bot",
          expectedVersion: disabled.version,
        });
        assert.equal(reenabled.enabled, true);
        assert.equal(reenabled.active, true);
      });
    },
  });
}
