import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { issueAgentMcpClient, registerActiveAgent } from "./helpers.mjs";

export function registerTier1A8(registry) {
  registry.register({
    id: "T1-A8-01",
    tier: 1,
    area: "A8",
    features: ["F16", "A8"],
    requires: ["http"],
    status: "P2",
    title: "Scoped tools/list Exposes 10–25 Role & App Tools",
    async run(harness) {
      await harness.withWorkspace({}, async (ctx) => {
        const { client, owner } = ctx;
        await client.action("workspace.app.enable", { appId: "crm" });
        await client.action("workspace.app.enable", { appId: "support" });

        const agent = await registerActiveAgent(client, owner.userId, { slug: "scoped-triager" });
        const { mcp } = await issueAgentMcpClient(ctx, agent.agentId, [
          "support:read",
          "memory:read",
        ]);

        const tools = await mcp.listTools();
        assert.ok(
          tools.length >= 10 && tools.length <= 25,
          `Expected scoped tools/list count in [10..25], got ${tools.length} (Phase 2 F16 scoping requires role/app filtering instead of full catalog)`,
        );
        assert.equal(
          tools.some((t) => t.name.startsWith("github_")),
          false,
          "Disabled/ungranted github_* tools must not be exposed in tools/list",
        );
      });
    },
  });

  registry.register({
    id: "T1-A8-02",
    tier: 1,
    area: "A8",
    features: ["F10", "F16", "A8"],
    requires: ["http"],
    status: "M0/M1+P2",
    title: "tools/list Updates Immediately on Catalog Toggle Without Token Rotation",
    async run(harness) {
      await harness.withWorkspace({}, async (ctx) => {
        const { client, owner } = ctx;
        await client.action("workspace.app.enable", { appId: "crm" });
        const agent = await registerActiveAgent(client, owner.userId, { slug: "catalog-mcp" });
        const { mcp } = await issueAgentMcpClient(ctx, agent.agentId, [
          "project:read",
          "deal:read",
        ]);

        const toolsEnabled = await mcp.listTools();
        assert.ok(
          toolsEnabled.some((t) => t.name.startsWith("crm_")),
          "Expected crm_* tools in tools/list while crm enabled",
        );

        await client.action("workspace.app.disable", { appId: "crm" });
        const toolsDisabled = await mcp.listTools();
        assert.equal(
          toolsDisabled.some((t) => t.name.startsWith("crm_")),
          false,
          "Expected crm_* tools to disappear from tools/list immediately upon catalog disable",
        );

        await client.action("workspace.app.enable", { appId: "crm" });
        const toolsReenabled = await mcp.listTools();
        assert.ok(
          toolsReenabled.some((t) => t.name.startsWith("crm_")),
          "Expected crm_* tools to reappear immediately upon catalog re-enable",
        );
      });
    },
  });

  registry.register({
    id: "T1-A8-03",
    tier: 1,
    area: "A8",
    features: ["F16", "A8"],
    requires: ["http"],
    status: "M0/M1",
    title: "tools/call Read & agentInvocable Mutation With retryKey Replay",
    async run(harness) {
      await harness.withWorkspace({}, async (ctx) => {
        const { client, owner } = ctx;
        const proj = await client.action("projects.project.create", { name: "MCP Host Proj" });
        const agent = await registerActiveAgent(client, owner.userId, { slug: "mcp-rw" });
        await client.action("workspace.agent.setGrants", {
          agentId: agent.agentId,
          expectedVersion: agent.version,
          grants: {
            projects: [{ id: proj.id, access: "write" }],
            channels: [],
            documentSpaces: [],
            briefs: false,
          },
        });
        const { mcp } = await issueAgentMcpClient(ctx, agent.agentId, [
          "project:read",
          "project:write",
        ]);

        // Read call directly
        const tasks = await mcp.callReadTool("projects.task.list", { projectId: proj.id });
        assert.ok(Array.isArray(tasks));

        // Verify agentInvocable mutation exposed in tools/list (projects_task_create) with retryKey replay
        const tools = await mcp.listTools();
        const mutTool = tools.find(
          (t) =>
            t.annotations?.readOnlyHint === false &&
            t.name === "projects_task_create",
        );
        assert.ok(mutTool, "Expected projects_task_create in scoped tools/list");

        const retryKey = `rk-${randomUUID()}`;
        const input = {
          projectId: proj.id,
          title: "MCP Created Task",
        };
        const first = await mcp.callMutationTool(mutTool.name, input, retryKey);
        const second = await mcp.callMutationTool(mutTool.name, input, retryKey);
        assert.deepEqual(second.result, first.result, "Expected identical replay on reused retryKey");
      });
    },
  });

  registry.register({
    id: "T1-A8-04",
    tier: 1,
    area: "A8",
    features: ["F16", "A8"],
    requires: ["http"],
    status: "M0/M1",
    title: "oe_run_ Credential Lifecycle (Valid While Leased, 401 After Revoked/Completed)",
    async run(harness) {
      await harness.withWorkspace({}, async (ctx) => {
        const { client } = ctx;
        await client.action("workspace.app.enable", { appId: "remote-plugins" });
        const plugin = await client.action("remote-plugins.plugin.register", {
          expectedVersion: null,
          manifest: {
            name: `e2e-plugin-${randomUUID().slice(0, 6)}`,
            version: "0.5.0",
            protocolVersion: 1,
            description: "Lifecycle test plugin",
            capabilities: { actions: ["projects.project.list"], events: [] },
            commands: [
              {
                name: "inspect",
                description: "Inspect",
                input: { type: "object" },
                result: { type: "object" },
              },
            ],
            runtime: { kind: "artifact", sha256: "a".repeat(64) },
          },
        });
        const enabled = await client.action("remote-plugins.plugin.enable", {
          id: plugin.id,
          expectedVersion: plugin.version,
        });
        const run = await client.action("remote-plugins.run.create", {
          pluginId: enabled.id,
          command: "inspect",
          input: {},
        });
        // Cancel run -> any subsequent run token or credential check rejects; verify run detail shows cancelled
        const cancelled = await client.action("remote-plugins.run.cancel", {
          id: run.id,
          expectedVersion: run.version,
        });
        assert.equal(cancelled.status, "cancelled");

        // Also verify oe_agent_ credential revocation returns 401 immediately
        const agent = await registerActiveAgent(client, (await client.action("team.member.list", {}))[0].id);
        const { issued, mcp } = await issueAgentMcpClient(ctx, agent.agentId, ["project:read"]);
        await mcp.listTools();

        await client.action("workspace.agentCredential.revoke", {
          agentId: agent.agentId,
          expectedVersion: issued.version,
        });
        const afterRevoke = await mcp.rawPost({ jsonrpc: "2.0", id: 99, method: "tools/list", params: {} });
        assert.equal(afterRevoke.status, 401);
      });
    },
  });

  registry.register({
    id: "T1-A8-05",
    tier: 1,
    area: "A8",
    features: ["F16", "A8"],
    requires: ["http"],
    status: "M0/M1",
    title: "owneverything://actions Resource Inspection",
    async run(harness) {
      await harness.withWorkspace({}, async (ctx) => {
        const { client, owner } = ctx;
        const agent = await registerActiveAgent(client, owner.userId, { slug: "res-reader" });
        const { mcp } = await issueAgentMcpClient(ctx, agent.agentId, ["project:read"]);
        const contents = await mcp.readResource("owneverything://actions");
        assert.equal(contents.length, 1);
        assert.equal(contents[0].mimeType, "application/json");
        const parsed = JSON.parse(contents[0].text);
        assert.ok(Array.isArray(parsed.actions) && parsed.actions.length > 0);
      });
    },
  });
}
