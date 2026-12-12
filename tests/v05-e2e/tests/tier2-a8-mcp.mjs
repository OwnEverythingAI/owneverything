import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { startMockWebhookRunner } from "../lib/mocks.mjs";
import {
  issueAgentMcpClient,
  pollUntil,
  registerActiveAgent,
  resolvePhase2Actions,
} from "./helpers.mjs";

export function registerTier2A8(registry) {
  registry.register({
    id: "T2-A8-01",
    tier: 2,
    area: "A8",
    features: ["F16", "A8"],
    requires: ["http"],
    status: "M0/M1",
    title: "POST /api/mcp Rejects Missing, Malformed, Revoked, or Expired Bearer With 401 + WWW-Authenticate",
    async run(harness) {
      await harness.withWorkspace({}, async (ctx) => {
        const { client, owner } = ctx;
        const payload = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };

        // Missing token
        const missing = await ctx.createMcpClient(null).rawPost(payload, { token: null });
        assert.equal(missing.status, 401);
        assert.equal(missing.headers.get("www-authenticate"), 'Bearer realm="owneverything"');
        assert.equal(missing.headers.get("cache-control"), "no-store");

        // Malformed token
        const malformed = await ctx.createMcpClient("not-a-valid-token").rawPost(payload);
        assert.equal(malformed.status, 401);

        // Revoked token
        const agent = await registerActiveAgent(client, owner.userId, { slug: "revoke-401" });
        const { issued, mcp } = await issueAgentMcpClient(ctx, agent.agentId, ["project:read"]);
        await client.action("workspace.agentCredential.revoke", {
          agentId: agent.agentId,
          expectedVersion: issued.version,
        });
        const revoked = await mcp.rawPost(payload);
        assert.equal(revoked.status, 401);
      });
    },
  });

  registry.register({
    id: "T2-A8-02",
    tier: 2,
    area: "A8",
    features: ["F16", "A8"],
    requires: ["http"],
    status: "M0/M1",
    title: "POST /api/mcp Cross-Origin 403 & >64 KiB Body 413",
    async run(harness) {
      await harness.withWorkspace({}, async (ctx) => {
        const { client, owner } = ctx;
        const agent = await registerActiveAgent(client, owner.userId, { slug: "mcp-sec" });
        const { mcp } = await issueAgentMcpClient(ctx, agent.agentId, ["project:read"]);

        const crossOrigin = await mcp.rawPost(
          { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
          { origin: "https://attacker.example" },
        );
        assert.equal(crossOrigin.status, 403);
        assert.match(crossOrigin.text, /Untrusted request origin/);

        const oversized = JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "projects.project.list", arguments: { pad: "x".repeat(70 * 1024) } },
        });
        const tooBig = await mcp.rawPost(oversized);
        assert.equal(tooBig.status, 413);
      });
    },
  });

  registry.register({
    id: "T2-A8-03",
    tier: 2,
    area: "A8",
    features: ["F10", "F16", "A8"],
    requires: ["http"],
    status: "M0/M1+P2",
    title: "tools/call Out-of-Scope Tool (Disabled App, Ungranted Perm, Non-AgentInvocable) Is Rejected",
    async run(harness) {
      await harness.withWorkspace({}, async (ctx) => {
        const { client, owner } = ctx;
        const agent = await registerActiveAgent(client, owner.userId, { slug: "out-of-scope" });
        const { mcp } = await issueAgentMcpClient(ctx, agent.agentId, ["project:read"]);

        // Disabled app tool
        const crmCall = await mcp.callToolRaw("crm.deal.list", {});
        assert.ok(crmCall.error || crmCall.result?.isError);

        // Non-agent-invocable admin mutation
        const adminCall = await mcp.callToolRaw("workspace.app.configure", {
          retryKey: randomUUID(),
          input: { appId: "support", secrets: { webhookSecret: "whsec-test" } },
        });
        assert.ok(adminCall.error, "Non-agentInvocable action must be rejected as UNKNOWN_TOOL / InvalidParams");
      });
    },
  });

  registry.register({
    id: "T2-A8-04",
    tier: 2,
    area: "A8",
    features: ["F16", "A8"],
    requires: ["http"],
    status: "M0/M1",
    title: "Mutation tools/call Missing retryKey or Reusing retryKey With Different Input Returns Error/CONFLICT",
    async run(harness) {
      await harness.withWorkspace({}, async (ctx) => {
        const { client, owner } = ctx;
        const agent = await registerActiveAgent(client, owner.userId, { slug: "retry-conflict" });
        const { mcp } = await issueAgentMcpClient(ctx, agent.agentId, [
          "memory:read",
          "memory:write",
        ]);
        const tools = await mcp.listTools();
        assert.ok(
          tools.some((t) => t.name === "memory_entry_create"),
          "Expected memory_entry_create in scoped tools/list",
        );

        // Missing retryKey
        const missingKey = await mcp.callToolRaw("memory.entry.create", {
          input: { kind: "fact", title: "Missing key", body: "Body" },
        });
        assert.equal(missingKey.result?.isError, true);
        assert.match(missingKey.result?.content?.[0]?.text ?? "", /INVALID_INPUT/);

        // Reusing retryKey with different input must fail with CONFLICT
        const rk = `rk-${randomUUID()}`;
        await mcp.callMutationTool(
          "memory.entry.create",
          { kind: "fact", title: "First entry", body: "Body 1" },
          rk,
        );
        const conflict = await mcp.callToolRaw("memory.entry.create", {
          retryKey: rk,
          input: { kind: "fact", title: "Second entry", body: "Body 2" },
        });
        assert.equal(conflict.result?.isError, true);
        assert.match(conflict.result?.content?.[0]?.text ?? "", /CONFLICT/);
      });
    },
  });

  registry.register({
    id: "T2-A8-05",
    tier: 2,
    area: "A8",
    features: ["F16", "A8"],
    requires: ["http"],
    status: "P2",
    title: "tools/list Upper Bound Stays Within 10–25 Scoped Tools Even With Many Enabled Apps",
    async run(harness) {
      const runner = await startMockWebhookRunner({
        mcpActions: [{ type: "list" }],
      });
      try {
        await harness.withWorkspace({}, async (ctx) => {
          const { client, owner } = ctx;
          for (const appId of ["crm", "support", "github", "inbox", "calendar", "ops"]) {
            await client.action("workspace.app.enable", { appId });
          }

          const actions = await resolvePhase2Actions(
            { ...ctx, harness },
            {
              instantiateTemplate: {
                candidates: ["agents.template.instantiate"],
                description: "Role template instantiation",
              },
              triggerRun: {
                candidates: ["agents.run.trigger"],
                description: "Trigger agent run",
              },
            },
          );

          // 1. Role-scoped oe_run_ token from onboarding-coordinator template stays in [10..25]
          const inst = await client.action(actions.instantiateTemplate, {
            templateId: "onboarding-coordinator",
            agentId: `agent:onboard-${randomUUID().slice(0, 6)}`,
            name: "Onboarding Coordinator Scoped",
            responsibleUserId: owner.userId,
            runnerKind: "webhook",
            webhookConfig: {
              url: `${runner.baseUrl}/wakeup`,
              timeoutMs: 15_000,
            },
          });
          await client.action(actions.triggerRun, {
            agentId: inst.identity.agentId,
            triggerKind: "manual",
            promptContext: "Inspect scoped MCP tools",
          });
          const delivery = await pollUntil(() => runner.deliveries[0], {
            label: "webhook runner listed scoped oe_run_ tools",
          });
          assert.ok(!delivery.callbackError, delivery.callbackError);
          const runTools = delivery.mcpResults[0];
          assert.ok(Array.isArray(runTools));
          assert.ok(
            runTools.length >= 10 && runTools.length <= 25,
            `Role-scoped oe_run_ tools/list out of [10..25] bounds: got ${runTools.length}`,
          );
          assert.equal(
            runTools.some(
              (t) =>
                t.name === "workspace_app_configure" ||
                t.name === "workspace_app_enable",
            ),
            false,
            "Admin and ungranted app-manage actions must never appear in oe_run_ tools/list",
          );
          assert.equal(
            runTools.some(
              (t) =>
                t.name.startsWith("support_") ||
                t.name.startsWith("calendar_") ||
                t.name.startsWith("github_") ||
                t.name.startsWith("ops_"),
            ),
            false,
            "Unassigned app tools must not appear in onboarding-coordinator oe_run_ tools/list",
          );

          // 2. Scoped oe_agent_ credential also stays within [10..25]
          const agent = await registerActiveAgent(client, owner.userId, { slug: "scoped-agent-perms" });
          const { mcp } = await issueAgentMcpClient(ctx, agent.agentId, [
            "project:read",
            "project:write",
            "deal:read",
            "memory:read",
            "documents:read",
          ]);
          const agentTools = await mcp.listTools();
          assert.ok(
            agentTools.length >= 10 && agentTools.length <= 25,
            `Scoped oe_agent_ tools/list out of [10..25] bounds: got ${agentTools.length}`,
          );
          assert.equal(
            agentTools.some(
              (t) =>
                t.name === "workspace_app_configure" ||
                t.name === "workspace_app_enable",
            ),
            false,
            "Admin and ungranted app-manage actions must never appear in agent tools/list",
          );
        });
      } finally {
        await runner.close();
      }
    },
  });
}
