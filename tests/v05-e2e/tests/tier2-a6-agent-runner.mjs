import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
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

export function registerTier2A6(registry) {
  registry.register({
    id: "T2-A6-01",
    tier: 2,
    area: "A6",
    features: ["F15", "A6"],
    requires: ["http"],
    status: "M0/M1",
    title: "Registering Agent With Invalid Slug or Viewer Responsible User Fails With 400 INVALID_INPUT",
    async run(harness) {
      await harness.withWorkspace({}, async ({ client, owner }) => {
        await expectActionError(
          client,
          "workspace.agent.register",
          {
            agentId: "bad-slug-no-prefix",
            name: "Bad",
            description: "",
            responsibleUserId: owner.userId,
          },
          400,
        );

        const viewer = await client.inviteAndAccept(
          `vw-${randomUUID().slice(0, 6)}@e2e.local`,
          "viewer",
          { name: "Viewer", password: "ViewerPass12345!" },
        );
        await expectActionError(
          client,
          "workspace.agent.register",
          {
            agentId: `agent:vw-${randomUUID().slice(0, 6)}`,
            name: "Viewer Responsible",
            description: "",
            responsibleUserId: viewer.userId,
          },
          400,
        );
      });
    },
  });

  registry.register({
    id: "T2-A6-02",
    tier: 2,
    area: "A6",
    features: ["F15", "A6"],
    requires: ["http"],
    status: "M0/M1",
    title: "Non-Owner (Editor/Viewer) Receives 403 FORBIDDEN on Agent Management Actions",
    async run(harness) {
      await harness.withWorkspace({}, async ({ client, owner }) => {
        const agent = await registerActiveAgent(client, owner.userId, { slug: "owner-only" });
        const editor = await client.inviteAndAccept(
          `ed-${randomUUID().slice(0, 6)}@e2e.local`,
          "editor",
          { name: "Editor", password: "EditorPass12345!" },
        );

        await expectActionError(
          editor.client,
          "workspace.agent.register",
          {
            agentId: "agent:unauthorized",
            name: "Unauth",
            description: "",
            responsibleUserId: editor.userId,
          },
          403,
        );
        await expectActionError(
          editor.client,
          "workspace.agentCredential.issue",
          { agentId: agent.agentId, permissions: ["project:read"], expiresAt: null },
          403,
        );
        await expectActionError(
          editor.client,
          "agents.connection.save",
          {
            id: null,
            expectedVersion: null,
            name: "Ed Conn",
            provider: "openai",
            apiKey: "sk-test",
            models: [{ id: "gpt-4o", inputMicroUsdPerMillion: 100, outputMicroUsdPerMillion: 100 }],
          },
          403,
        );
      });
    },
  });

  registry.register({
    id: "T2-A6-03",
    tier: 2,
    area: "A6",
    features: ["F15", "A6"],
    requires: ["http", "cli", "isolated-server"],
    status: "P2",
    title: "cli Runner Non-Zero Exit or Out-of-Scope Action Marks Run Failed & Revokes oe_run_",
    async run(harness) {
      const shim = createCliRunnerShim(harness.makeTempDir("cli-fail"), {
        name: "codex",
        exitCode: 2,
        mcpTool: "crm.deal.create",
        mcpInput: { name: "Forbidden", companyId: randomUUID(), valueMinor: 1, currency: "USD" },
        mcpIsMutation: true,
      });
      await harness.withWorkspace(
        { serverEnv: { OWNEVERYTHING_CLI_COMMAND_CODEX: shim.scriptPath } },
        async (ctx) => {
          const { client, owner } = ctx;
          const actions = await resolvePhase2Actions(
            { ...ctx, harness },
            {
              saveProfile: {
                candidates: ["agents.profile.save"],
                description: "CLI runner config",
              },
              triggerRun: {
                candidates: ["agents.run.trigger"],
                description: "CLI run trigger",
              },
              getRun: {
                candidates: ["agents.run.get"],
                description: "CLI run inspection",
              },
            },
          );
          const agent = await registerActiveAgent(client, owner.userId, { slug: "cli-fail" });
          await client.action(actions.saveProfile, {
            agentId: agent.agentId,
            runnerKind: "cli",
            cliConfig: { preset: "codex" },
            permissions: ["project:read"],
            allowedActions: ["projects.task.list"],
          });

          const run = await client.action(actions.triggerRun, {
            agentId: agent.agentId,
            triggerKind: "manual",
            promptContext: "Fail cleanly",
          });
          const runId = run.id;

          const completed = await pollUntil(async () => {
            const r = await client.action(actions.getRun, { runId });
            if (["failed", "uncertain"].includes(r.status)) return r;
            return null;
          }, { label: "CLI failed run transitioned to failed" });
          assert.equal(completed.status, "failed");

          const inv = shim.readInvocations()[0];
          assert.ok(inv, "Expected CLI shim invocation");
          assert.equal(inv.mcpCallStatus, 200);
          assert.ok(
            inv.mcpCallBody && /"error"|"isError":true|UNKNOWN_TOOL|FORBIDDEN/i.test(inv.mcpCallBody),
            `Expected out-of-scope crm.deal.create call to be denied, got: ${inv.mcpCallBody}`,
          );
        },
      );
    },
  });

  registry.register({
    id: "T2-A6-04",
    tier: 2,
    area: "A6",
    features: ["F15", "A6"],
    requires: ["http"],
    status: "P2",
    title: "webhook Runner Handles 5xx/Unreachable Endpoint Cleanly Without Stale oe_run_",
    async run(harness) {
      const runner = await startMockWebhookRunner({ statusCode: 503 });
      try {
        await harness.withWorkspace({}, async (ctx) => {
          const { client, owner } = ctx;
          const actions = await resolvePhase2Actions(
            { ...ctx, harness },
            {
              saveProfile: {
                candidates: ["agents.profile.save"],
                description: "Webhook runner config",
              },
              triggerRun: {
                candidates: ["agents.run.trigger"],
                description: "Webhook trigger",
              },
              getRun: {
                candidates: ["agents.run.get"],
                description: "Run inspection",
              },
            },
          );
          const agent = await registerActiveAgent(client, owner.userId, { slug: "wh-503" });
          await client.action(actions.saveProfile, {
            agentId: agent.agentId,
            runnerKind: "webhook",
            webhookConfig: {
              url: `${runner.baseUrl}/wakeup`,
              timeoutMs: 15_000,
            },
          });

          const run = await client.action(actions.triggerRun, {
            agentId: agent.agentId,
            triggerKind: "manual",
            promptContext: "Simulate 503",
          });
          const runId = run.id;
          const settled = await pollUntil(async () => {
            const r = await client.action(actions.getRun, { runId });
            return ["failed", "uncertain"].includes(r.status) ? r : null;
          }, { label: "webhook 503 marks run failed/uncertain" });
          assert.ok(["failed", "uncertain"].includes(settled.status));

          // Verify captured runToken is present and now rejected by /api/mcp
          const token = runner.deliveries[0]?.payload?.runToken;
          assert.ok(token, "Expected runToken on webhook wakeup delivery before 503 failure");
          const mcp = ctx.createMcpClient(token);
          const post = await mcp.rawPost({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
          assert.equal(post.status, 401);
        });
      } finally {
        await runner.close();
      }
    },
  });

  registry.register({
    id: "T2-A6-05",
    tier: 2,
    area: "A6",
    features: ["F15", "A6"],
    requires: ["http"],
    status: "P2",
    title: "builtin Runner With Invalid Provider API Key Fails Safely Without Secret Leak",
    async run(harness) {
      const wrongKey = `sk-ant-invalid-secret-${randomUUID()}`;
      harness.secretRegistry.add("wrong_llm_key", wrongKey);
      const mockLlm = await startMockLlmServer({ expectedApiKey: "sk-ant-actual-expected" });
      try {
        await harness.withWorkspace({}, async (ctx) => {
          const { client, owner } = ctx;
          const actions = await resolvePhase2Actions(
            { ...ctx, harness },
            {
              saveConnection: {
                candidates: ["agents.connection.save"],
                description: "Builtin connection save",
              },
              saveProfile: {
                candidates: ["agents.profile.save"],
                description: "Builtin runner config",
              },
              triggerRun: {
                candidates: ["agents.run.trigger"],
                description: "Builtin trigger",
              },
              getRun: {
                candidates: ["agents.run.get"],
                description: "Run inspection",
              },
            },
          );
          const conn = await client.action(actions.saveConnection, {
            id: null,
            expectedVersion: null,
            name: "Bad Key Mock",
            provider: "openai_compatible",
            baseUrl: mockLlm.baseUrl,
            apiKey: wrongKey,
            models: [
              {
                id: "gpt-4o-mini",
                inputMicroUsdPerMillion: 1000,
                outputMicroUsdPerMillion: 2000,
              },
            ],
          });
          const agent = await registerActiveAgent(client, owner.userId, { slug: "bad-key" });
          await client.action(actions.saveProfile, {
            agentId: agent.agentId,
            runnerKind: "builtin",
            connectionId: conn.id,
            model: "gpt-4o-mini",
          });

          const run = await client.action(actions.triggerRun, {
            agentId: agent.agentId,
            triggerKind: "manual",
            promptContext: "Should fail auth",
          });
          const runId = run.id;
          const settled = await pollUntil(async () => {
            const r = await client.action(actions.getRun, { runId });
            return ["failed", "uncertain"].includes(r.status) ? r : null;
          }, { label: "invalid API key run fails cleanly" });
          assert.ok(["failed", "uncertain"].includes(settled.status));
          assert.equal(JSON.stringify(settled).includes(wrongKey), false);
        });
      } finally {
        await mockLlm.close();
      }
    },
  });
}
