import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createObservedPage, loginViaBrowser } from "../lib/browser.mjs";
import { startWorkerDaemon } from "../lib/cli.mjs";
import {
  createCliRunnerShim,
  startMockLlmServer,
  startMockWebhookRunner,
  startReferenceExternalApp,
} from "../lib/mocks.mjs";
import {
  expectActionError,
  issueAgentMcpClient,
  pollUntil,
  registerActiveAgent,
  resolvePhase2Actions,
} from "./helpers.mjs";

export function registerTier3(registry) {
  registry.register({
    id: "T3-01",
    tier: 3,
    area: "A2xA3",
    features: ["F9", "F10", "F14", "A2", "A3"],
    requires: ["http", "browser"],
    status: "M0/M1",
    title: "Catalog Enable/Disable x 6-Dimension Runtime Gating",
    async run(harness) {
      await harness.withWorkspace({}, async (ctx) => {
        const { baseUrl, owner, client, getBrowser } = ctx;
        const agent = await registerActiveAgent(client, owner.userId, { slug: "t3-01-bot" });

        const browser = await getBrowser();
        const obs = await createObservedPage(browser);
        try {
          await loginViaBrowser(obs.page, baseUrl, owner.email, owner.password);
          await obs.page.goto(`${baseUrl}/catalog`, { waitUntil: "networkidle" });

          const crmCard = obs.page.locator('[data-app-id="crm"]');
          await crmCard.getByRole("button", { name: "Enable", exact: true }).click();
          await crmCard.getByText("Enabled", { exact: true }).waitFor({ state: "visible" });
          const nav = obs.page.getByRole("navigation", { name: "Main navigation" });
          await nav.getByRole("link", { name: "CRM", exact: true }).waitFor({ state: "visible" });

          const supportCard = obs.page.locator('[data-app-id="support"]');
          await supportCard.getByRole("button", { name: "Enable", exact: true }).click();
          await supportCard.getByText("Enabled", { exact: true }).waitFor({ state: "visible" });
          await nav.getByRole("link", { name: "Support", exact: true }).waitFor({ state: "visible" });

          // Dim 5: issue credential only after crm and support are enabled
          const { mcp } = await issueAgentMcpClient(ctx, agent.agentId, [
            "deal:read",
            "support:write",
            "support:read",
          ]);

          const deals = await mcp.callReadTool("crm.deal.list", {});
          assert.ok(Array.isArray(deals.rows ?? deals));

          // Disable crm (from its Configure panel) while keeping support enabled
          await crmCard.getByRole("button", { name: "Configure", exact: true }).click();
          await obs.page
            .getByRole("dialog", { name: "Configure CRM" })
            .getByRole("button", { name: "Disable app", exact: true })
            .click();
          await obs.page.getByRole("button", { name: "Disable CRM", exact: true }).click();
          await crmCard.getByText("Disabled", { exact: true }).waitFor({ state: "visible" });
          await nav.getByRole("link", { name: "CRM", exact: true }).waitFor({ state: "detached" });

          await expectActionError(client, "crm.deal.list", {}, 403);
          const crmMcp = await mcp.callToolRaw("crm.deal.list", {});
          assert.equal(crmMcp.result?.isError, true);

          const tickets = await mcp.callReadTool("support.ticket.list", {});
          assert.ok(Array.isArray(tickets.rows ?? tickets));
          obs.assertClean();
        } finally {
          await obs.close();
        }
      });
    },
  });

  registry.register({
    id: "T3-02",
    tier: 3,
    area: "A2xA5",
    features: ["F9", "F12", "A2", "A5"],
    requires: ["http", "cli", "db", "isolated-server"],
    status: "M0/M1",
    title: "Catalog Enable/Disable x Unified Standalone Worker Daemon",
    async run(harness) {
      await harness.withWorkspace({ embeddedWorker: "0" }, async ({ databaseUrl, organizationId, client }) => {
        const daemon = startWorkerDaemon(harness.config.repoRoot, {
          databaseUrl,
          organizationId,
        });
        try {
          await new Promise((r) => setTimeout(r, 800));
          await client.action("workspace.app.enable", { appId: "crm" });
          const company = await client.action("crm.company.create", { name: "DaemonCo" });
          const deal = await client.action("crm.deal.create", {
            name: "Daemon Deal",
            companyId: company.id,
            valueMinor: 15000,
            currency: "USD",
            stage: "qualified",
          });
          await client.action("crm.deal.update", {
            id: deal.id,
            expectedVersion: deal.version,
            stage: "won",
          });

          await pollUntil(async () => {
            const projs = await client.action("projects.project.list", {});
            return projs.find((p) => p.sourceDealId === deal.id);
          }, { label: "standalone worker daemon drained crm.deal.won without restart" });

          await client.action("workspace.app.enable", { appId: "inbox" });
          await new Promise((r) => setTimeout(r, 500));
          await client.action("workspace.app.disable", { appId: "inbox" });
        } finally {
          await daemon.stop();
        }
      });
    },
  });

  registry.register({
    id: "T3-03",
    tier: 3,
    area: "A3xA8",
    features: ["F10", "F16", "A3", "A8"],
    requires: ["http"],
    status: "M0/M1+P2",
    title: "6-Dim Gating x Scoped /api/mcp tools/list & tools/call",
    async run(harness) {
      await harness.withWorkspace({}, async (ctx) => {
        const { client, owner } = ctx;
        await client.action("workspace.app.enable", { appId: "crm" });
        const agent = await registerActiveAgent(client, owner.userId, { slug: "sales-assistant" });
        const { mcp } = await issueAgentMcpClient(ctx, agent.agentId, [
          "deal:read",
          "deal:write",
          "customer:read",
          "memory:read",
          "documents:read",
        ]);
        const enabledTools = await mcp.listTools();
        assert.ok(enabledTools.length >= 10 && enabledTools.length <= 25);
        assert.ok(enabledTools.some((t) => t.name.startsWith("crm_")));

        await client.action("workspace.app.disable", { appId: "crm" });
        const disabledTools = await mcp.listTools();
        assert.equal(disabledTools.some((t) => t.name.startsWith("crm_")), false);
        const call = await mcp.callToolRaw("crm.deal.list", {});
        assert.ok(call.error || call.result?.isError);
      });
    },
  });

  registry.register({
    id: "T3-04",
    tier: 3,
    area: "A6xA9",
    features: ["F15", "F18", "A6", "A9"],
    requires: ["http", "browser"],
    status: "P2",
    title: "builtin Runner x Non-Blocking Approvals Inbox",
    async run(harness) {
      let ticketId = null;
      const apiKey = "sk-ant-t304-test-key";
      harness.secretRegistry.add("t304_api_key", apiKey);
      const mockLlm = await startMockLlmServer({
        scriptedTurns: [
          {
            toolCalls: [
              { name: "support__ticket__list", input: {} },
              {
                name: "support__note__create",
                input: {
                  get ticketId() {
                    return ticketId;
                  },
                  body: "Approved builtin triage note",
                },
              },
            ],
          },
          { text: "Queued triage note for human approval." },
        ],
      });
      try {
        await harness.withWorkspace({}, async (ctx) => {
          const { baseUrl, owner, client, getBrowser } = ctx;
          await client.action("workspace.app.enable", { appId: "support" });
          const actions = await resolvePhase2Actions(
            { ...ctx, harness },
            {
              saveConnection: {
                candidates: ["agents.connection.save"],
                description: "Agent connection save",
              },
              saveProfile: {
                candidates: ["agents.profile.save"],
                description: "Agent runner profile save",
              },
              triggerRun: {
                candidates: ["agents.run.trigger"],
                description: "Trigger agent run",
              },
              getRun: {
                candidates: ["agents.run.get"],
                description: "Get agent run",
              },
              setPolicy: {
                candidates: ["workspace.agent.setPolicy"],
                description: "Risk-tier policy",
              },
              listApprovals: {
                candidates: ["workspace.approval.list"],
                description: "List approvals",
              },
            },
          );
          const ticket = await client.action("support.ticket.create", { subject: "Builtin triage" });
          ticketId = ticket.id;

          const agent = await registerActiveAgent(client, owner.userId, { slug: "triager-t304" });
          await client.action(actions.setPolicy, {
            agentId: agent.agentId,
            expectedVersion: agent.version,
            autonomyPolicy: {
              read: "auto",
              internal_write: "approve",
              external_effect: "approve",
              admin: "deny",
              actionOverrides: {},
            },
          });
          const conn = await client.action(actions.saveConnection, {
            id: null,
            expectedVersion: null,
            name: "T3-04 Builtin OpenAI Compatible",
            provider: "openai_compatible",
            baseUrl: mockLlm.baseUrl,
            apiKey,
            models: [
              {
                id: "gpt-4o-mini",
                inputMicroUsdPerMillion: 1000,
                outputMicroUsdPerMillion: 2000,
              },
            ],
          });
          await client.action(actions.saveProfile, {
            agentId: agent.agentId,
            runnerKind: "builtin",
            connectionId: conn.id,
            model: "gpt-4o-mini",
            permissions: ["support:read", "support:write"],
            allowedActions: ["support.ticket.list", "support.note.create"],
          });
          const run = await client.action(actions.triggerRun, {
            agentId: agent.agentId,
            triggerKind: "manual",
            promptContext: "Triage and draft note",
          });

          const completedRun = await pollUntil(async () => {
            const r = await client.action(actions.getRun, { runId: run.id });
            return r.status === "completed" ? r : null;
          }, { label: "builtin run completed with pending approval" });
          assert.ok(completedRun.pendingApprovalIds?.length >= 1);

          const pending = await pollUntil(async () => {
            const list = await client.action(actions.listApprovals, { status: "pending" });
            return (list.rows ?? list).length > 0 ? list.rows ?? list : null;
          }, { label: "builtin run paused note in approvals" });
          assert.ok(pending.length >= 1);

          const browser = await getBrowser();
          const obs = await createObservedPage(browser);
          try {
            await loginViaBrowser(obs.page, baseUrl, owner.email, owner.password);
            await obs.page.goto(`${baseUrl}/approvals`, { waitUntil: "networkidle" });
            // A request is approved from its review panel, which its row opens.
            await obs.page
              .getByRole("table", { name: "Approval requests" })
              .getByRole("button", { name: "support.note.create", exact: true })
              .first()
              .click();
            await obs.page
              .getByRole("dialog", { name: "Approval details" })
              .getByRole("button", { name: "Approve", exact: true })
              .click();

            await pollUntil(async () => {
              const notes = await client.action("support.note.list", { ticketId: ticket.id });
              return (notes.rows ?? notes).some((n) => n.body === "Approved builtin triage note");
            }, { label: "builtin approved note executed" });
            obs.assertClean();
          } finally {
            await obs.close();
          }
        });
      } finally {
        await mockLlm.close();
      }
    },
  });

  registry.register({
    id: "T3-05",
    tier: 3,
    area: "A6xA9",
    features: ["F15", "F18", "A6", "A9"],
    requires: ["http", "cli", "isolated-server"],
    status: "P2",
    title: "cli Runner Subprocess x Non-Blocking Approvals Inbox (Executes After oe_run_ Expires)",
    async run(harness) {
      const shimDir = harness.makeTempDir("cli-approval");
      const shim = createCliRunnerShim(shimDir, { name: "claude", exitCode: 0 });
      await harness.withWorkspace(
        { serverEnv: { OWNEVERYTHING_CLI_COMMAND_CLAUDE: shim.scriptPath } },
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
                description: "Trigger run",
              },
              getRun: {
                candidates: ["agents.run.get"],
                description: "Get run",
              },
              setGrants: {
                candidates: ["workspace.agent.setGrants"],
                description: "Agent project grant",
              },
              setPolicy: {
                candidates: ["workspace.agent.setPolicy"],
                description: "Risk-tier policy",
              },
              listApprovals: {
                candidates: ["workspace.approval.list"],
                description: "List approvals",
              },
              approveAction: {
                candidates: ["workspace.approval.approve"],
                description: "Approve action",
              },
            },
          );
          const proj = await client.action("projects.project.create", { name: "CLI Approval Proj" });
          createCliRunnerShim(shimDir, {
            name: "claude",
            exitCode: 0,
            mcpTool: "projects.task.create",
            mcpInput: { projectId: proj.id, title: "CLI Approved Task" },
            mcpIsMutation: true,
          });
          const agent = await registerActiveAgent(client, owner.userId, { slug: "cli-appr" });
          const granted = await client.action(actions.setGrants, {
            agentId: agent.agentId,
            expectedVersion: agent.version,
            grants: {
              projects: [{ id: proj.id, access: "write" }],
              channels: [],
              documentSpaces: [],
              briefs: false,
            },
          });
          await client.action(actions.setPolicy, {
            agentId: agent.agentId,
            expectedVersion: granted.version,
            autonomyPolicy: {
              read: "auto",
              internal_write: "approve",
              external_effect: "approve",
              admin: "deny",
              actionOverrides: {},
            },
          });
          await client.action(actions.saveProfile, {
            agentId: agent.agentId,
            runnerKind: "cli",
            cliConfig: { preset: "claude" },
            permissions: ["project:read", "project:write"],
            allowedActions: ["projects.task.create"],
          });
          const run = await client.action(actions.triggerRun, {
            agentId: agent.agentId,
            triggerKind: "manual",
            promptContext: "Propose task",
          });

          // Wait for the CLI run to finish (which revokes oe_run_) before approving
          const finishedRun = await pollUntil(async () => {
            const r = await client.action(actions.getRun, { runId: run.id });
            return r.status === "completed" ? r : null;
          }, { label: "CLI runner completed and revoked oe_run_" });
          assert.equal(finishedRun.status, "completed");

          const item = await pollUntil(async () => {
            const list = await client.action(actions.listApprovals, { status: "pending" });
            return (list.rows ?? list)[0] ?? null;
          }, { label: "CLI runner action queued in approvals" });

          await client.action(actions.approveAction, {
            id: item.id,
            expectedVersion: item.version,
          });
          const tasks = await client.action("projects.task.list", { projectId: proj.id });
          assert.ok(tasks.some((t) => t.title === "CLI Approved Task"));
        },
      );
    },
  });

  registry.register({
    id: "T3-06",
    tier: 3,
    area: "A6xA10",
    features: ["F15", "F20", "A6", "A10"],
    requires: ["http"],
    status: "P2",
    title: "webhook/mcp Runner x Action-Rate Limit & Self-Reported Usage",
    async run(harness) {
      const runner = await startMockWebhookRunner({
        mcpActions: [
          { type: "read", name: "memory.entry.search", args: {} },
          { type: "read", name: "memory.entry.search", args: {} },
          { type: "read", name: "memory.entry.search", args: {} },
        ],
        usageReport: { inputTokens: 150, outputTokens: 50, costMicroUsd: 420 },
      });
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
                description: "Trigger run",
              },
              getRun: {
                candidates: ["agents.run.get"],
                description: "Get run",
              },
            },
          );
          const agent = await registerActiveAgent(client, owner.userId, { slug: "wh-rate-usage" });
          await client.action(actions.saveProfile, {
            agentId: agent.agentId,
            runnerKind: "webhook",
            webhookConfig: {
              url: `${runner.baseUrl}/wakeup`,
              timeoutMs: 15_000,
            },
            permissions: ["memory:read"],
            allowedActions: ["memory.entry.search"],
            maxActionsPerRun: 2,
          });
          const run = await client.action(actions.triggerRun, {
            agentId: agent.agentId,
            triggerKind: "manual",
            promptContext: "Rate cap & usage",
          });

          const delivery = await pollUntil(() => runner.deliveries[0], { label: "webhook delivery" });
          assert.equal(delivery.mcpResults.length, 2);
          assert.match(delivery.callbackError ?? "", /limit/i, "Expected 3rd MCP call to be rate-limited");

          const finished = await pollUntil(async () => {
            const r = await client.action(actions.getRun, { runId: run.id });
            return r.status === "failed" ? r : null;
          }, { label: "webhook run settled as failed with self-reported usage" });
          assert.equal(finished.actionCount, 2);
          assert.equal(finished.costMicroUsd, 420);
          assert.equal(finished.inputTokens, 150);
          assert.equal(finished.outputTokens, 50);
          assert.equal(finished.usageSelfReported, true);
        });
      } finally {
        await runner.close();
      }
    },
  });

  registry.register({
    id: "T3-07",
    tier: 3,
    area: "A7xA10",
    features: ["F17", "F20", "A7", "A10"],
    requires: ["http"],
    status: "P2",
    title: "Triggers (Event, Heartbeat, @mention) x 100% Budget Auto-Pause",
    async run(harness) {
      const apiKey = "sk-ant-pause-test-key";
      harness.secretRegistry.add("t307_pause_api_key", apiKey);
      const mockLlm = await startMockLlmServer({
        scriptedTurns: [{ text: "Exhausted", inputTokens: 1_000_000, outputTokens: 0 }],
      });
      try {
        await harness.withWorkspace({}, async (ctx) => {
          const { client, owner } = ctx;
          await client.action("workspace.app.enable", { appId: "support" });
          const actions = await resolvePhase2Actions(
            { ...ctx, harness },
            {
              saveConnection: {
                candidates: ["agents.connection.save"],
                description: "Connection config",
              },
              saveProfile: {
                candidates: ["agents.profile.save"],
                description: "Runner & trigger config",
              },
              getProfile: {
                candidates: ["agents.profile.get"],
                description: "Inspect agent profile",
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
            monthlyMicroUsd: 1_000,
            maxConcurrent: 1,
            expectedVersion: null,
          });
          const conn = await client.action(actions.saveConnection, {
            id: null,
            expectedVersion: null,
            name: "T3-07 Budget Auto-Pause Connection",
            provider: "openai_compatible",
            baseUrl: mockLlm.baseUrl,
            apiKey,
            models: [
              {
                id: "gpt-4o-mini",
                inputMicroUsdPerMillion: 1_000,
                outputMicroUsdPerMillion: 1_000,
              },
            ],
          });
          const agent = await registerActiveAgent(client, owner.userId, { slug: "paused-trig" });
          await client.action(actions.saveProfile, {
            agentId: agent.agentId,
            runnerKind: "builtin",
            connectionId: conn.id,
            model: "gpt-4o-mini",
            monthlyMicroUsdCap: 1_000,
            triggers: [
              { kind: "event", pattern: "support.ticket.created", enabled: true },
              { kind: "heartbeat", intervalMinutes: 1, prompt: "Check", enabled: true },
              { kind: "mention", enabled: true },
            ],
            permissions: [],
          });
          const run1 = await client.action(actions.triggerRun, {
            agentId: agent.agentId,
            triggerKind: "manual",
            promptContext: "Hit 100% cap",
          });
          await pollUntil(() => mockLlm.requests.length >= 1, { label: "budget exhausted" });
          await pollUntil(async () => {
            const r = await client.action(actions.getRun, { runId: run1.id });
            return r.status === "completed" ? r : null;
          }, { label: "first run settled" });
          const pausedProfile = await pollUntil(async () => {
            const p = await client.action(actions.getProfile, { agentId: agent.agentId });
            return p.pausedAt !== null ? p : null;
          }, { label: "agent auto-paused at 100% budget" });
          assert.ok(pausedProfile.pausedAt);
          const callsAtCap = mockLlm.requests.length;

          // Event trigger and @mention trigger must both be suppressed while paused
          await client.action("support.ticket.create", { subject: "Must not wake paused agent" });
          await expectActionError(
            client,
            actions.triggerRun,
            { agentId: agent.agentId, triggerKind: "mention", promptContext: "@paused-trig test" },
            403,
            /paused|budget/i,
          );
          await new Promise((r) => setTimeout(r, 700));
          assert.equal(mockLlm.requests.length, callsAtCap);
        });
      } finally {
        await mockLlm.close();
      }
    },
  });

  registry.register({
    id: "T3-08",
    tier: 3,
    area: "A7xA4",
    features: ["F7", "F17", "A4", "A7"],
    requires: ["http"],
    status: "M0/M1+P2",
    title: "Event Trigger x Partial-Patch support.ticket.update",
    async run(harness) {
      const runner = await startMockWebhookRunner({ autoComplete: false });
      try {
        await harness.withWorkspace({}, async (ctx) => {
          const { client, owner } = ctx;
          await client.action("workspace.app.enable", { appId: "crm" });
          await client.action("workspace.app.enable", { appId: "support" });
          const company = await client.action("crm.company.create", { name: "PatchTriggerCo" });
          const actions = await resolvePhase2Actions(
            { ...ctx, harness },
            {
              saveProfile: {
                candidates: ["agents.profile.save"],
                description: "Runner & trigger config",
              },
            },
          );
          const agent = await registerActiveAgent(client, owner.userId, { slug: "patch-bot" });
          await client.action(actions.saveProfile, {
            agentId: agent.agentId,
            runnerKind: "webhook",
            webhookConfig: {
              url: `${runner.baseUrl}/wakeup`,
              timeoutMs: 15_000,
            },
            triggers: [{ kind: "event", pattern: "support.ticket.created", enabled: true }],
            permissions: ["support:read", "support:write"],
            allowedActions: ["support.ticket.get", "support.ticket.update"],
          });

          const ticket = await client.action("support.ticket.create", {
            subject: "Preserve fields during agent patch",
            description: "Original description must survive",
            companyId: company.id,
          });
          const prio = await client.action("support.ticket.update", {
            id: ticket.id,
            expectedVersion: ticket.version,
            priority: "high",
          });

          const delivery = await pollUntil(() => runner.deliveries[0], { label: "wakeup received" });
          assert.ok(delivery.payload?.runToken, "Expected runToken in webhook wakeup payload");
          const mcp = ctx.createMcpClient(delivery.payload.runToken);
          await mcp.initialize();
          await mcp.callMutationTool("support.ticket.update", {
            id: prio.id,
            expectedVersion: prio.version,
            status: "open",
            assigneeId: owner.userId,
          });
          await mcp.callMutationTool("agents.run.complete", {
            runId: delivery.payload.runId,
            status: "completed",
            summary: "Updated ticket status and assignee",
          });
          const final = await client.action("support.ticket.get", { id: ticket.id });
          assert.equal(final.description, "Original description must survive");
          assert.equal(final.priority, "high");
          assert.equal(final.companyId, company.id);
        });
      } finally {
        await runner.close();
      }
    },
  });

  registry.register({
    id: "T3-09",
    tier: 3,
    area: "A8xA11",
    features: ["F16", "F21", "A8", "A11"],
    requires: ["http"],
    status: "P2",
    title: "Scoped MCP x Hermes Shared Business Memory Permissions",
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
            searchKnowledge: {
              candidates: ["memory.entry.search"],
              description: "Hermes search",
            },
          },
        );
        await client.action(actions.createKnowledge, {
          kind: "playbook",
          title: "Escalation Playbook",
          body: "Escalate P1 within 15m.",
        });

        const rwAgent = await registerActiveAgent(client, owner.userId, { slug: "mem-rw" });
        const { mcp: rwMcp } = await issueAgentMcpClient(ctx, rwAgent.agentId, [
          "memory:read",
          "memory:write",
        ]);
        const found = await rwMcp.callReadTool(actions.searchKnowledge, { query: "Escalation" });
        assert.ok((found.rows ?? found).length >= 1);
        await rwMcp.callMutationTool(actions.createKnowledge, {
          kind: "learning",
          title: "Agent Learning",
          body: "Added via MCP",
        });

        const roAgent = await registerActiveAgent(client, owner.userId, { slug: "mem-ro" });
        const { mcp: roMcp } = await issueAgentMcpClient(ctx, roAgent.agentId, ["memory:read"]);
        const roTools = await roMcp.listTools();
        assert.equal(
          roTools.some((t) => t.name === actions.createKnowledge.replace(/\./g, "_")),
          false,
        );
        const failWrite = await roMcp.callToolRaw(actions.createKnowledge, {
          retryKey: randomUUID(),
          input: { kind: "learning", title: "Blocked", body: "Denied" },
        });
        assert.ok(failWrite.error || failWrite.result?.isError);
      });
    },
  });

  registry.register({
    id: "T3-10",
    tier: 3,
    area: "A9xA1",
    features: ["F18", "A1", "A9"],
    requires: ["http", "browser"],
    status: "P2+M0/M1",
    title: "Approvals Inbox Resolution x Audit Trail Actor Provenance",
    async run(harness) {
      await harness.withWorkspace({}, async (ctx) => {
        const { baseUrl, owner, client, getBrowser } = ctx;
        await client.action("workspace.app.enable", { appId: "support" });
        const actions = await resolvePhase2Actions(
          { ...ctx, harness },
          {
            setPolicy: {
              candidates: ["workspace.agent.setPolicy"],
              description: "Risk-tier policy",
            },
            approveAction: {
              candidates: ["workspace.approval.approve"],
              description: "Approve action",
            },
            rejectAction: {
              candidates: ["workspace.approval.reject"],
              description: "Reject action",
            },
          },
        );
        const agent = await registerActiveAgent(client, owner.userId, { slug: "audit-appr" });
        await client.action(actions.setPolicy, {
          agentId: agent.agentId,
          expectedVersion: agent.version,
          autonomyPolicy: {
            read: "auto",
            internal_write: "approve",
            external_effect: "approve",
            admin: "deny",
            actionOverrides: {},
          },
        });
        const ticket = await client.action("support.ticket.create", { subject: "Audit pair" });
        const { mcp } = await issueAgentMcpClient(ctx, agent.agentId, ["support:write"]);
        const a = await mcp.callMutationTool("support.note.create", { ticketId: ticket.id, body: "Approved A" });
        const b = await mcp.callMutationTool("support.note.create", { ticketId: ticket.id, body: "Rejected B" });

        await client.action(actions.approveAction, {
          id: a.result.approvalId,
        });
        await client.action(actions.rejectAction, {
          id: b.result.approvalId,
          note: "Not needed",
        });

        const notes = await client.action("support.note.list", { ticketId: ticket.id });
        const bodies = (notes.rows ?? notes).map((n) => n.body);
        assert.equal(bodies.includes("Approved A"), true);
        assert.equal(bodies.includes("Rejected B"), false);

        const audit = await client.action("workspace.audit.list", {
          actionPrefix: "support.note.create",
          outcome: "ok",
        });
        assert.ok(
          (audit.rows ?? []).some(
            (row) =>
              row.action === "support.note.create" &&
              row.outcome === "ok" &&
              row.actor?.kind === "agent" &&
              row.actor?.id === agent.agentId,
          ),
          "Expected approved support.note.create audit entry attributed to the agent actor",
        );

        const browser = await getBrowser();
        const obs = await createObservedPage(browser);
        try {
          await loginViaBrowser(obs.page, baseUrl, owner.email, owner.password);
          await obs.page.goto(`${baseUrl}/audit`, { waitUntil: "networkidle" });
          // Events is a view in the context sidebar.
          await obs.page
            .getByRole("navigation", { name: "Audit views" })
            .getByRole("button", { name: "Events", exact: true })
            .click();
          await obs.page.getByText("workspace.approval.resolved").first().waitFor({ state: "visible" });
          obs.assertClean();
        } finally {
          await obs.close();
        }
      });
    },
  });

  registry.register({
    id: "T3-11",
    tier: 3,
    area: "A12xA3",
    features: ["F10", "F22", "A3", "A12"],
    requires: ["http"],
    status: "P2",
    title: "External App (app.json) x 6-Dim Runtime App Gating",
    async run(harness) {
      const refApp = await startReferenceExternalApp({
        id: `ext-gate-${randomUUID().slice(0, 6)}`,
        subscribes: ["crm.deal.won"],
        requestedActions: ["projects.task.create", "projects.project.list"],
        onWebhookCallback: async (_event, mcp) => mcp.listTools(),
      });
      harness.secretRegistry.add("t311_ext_wh_secret", refApp.webhookSecret);
      try {
        await harness.withWorkspace({}, async (ctx) => {
          const { client } = ctx;
          const actions = await resolvePhase2Actions(
            { ...ctx, harness },
            {
              installApp: {
                candidates: ["workspace.externalApp.install"],
                description: "External app install",
              },
              disableExtApp: {
                candidates: ["workspace.externalApp.disable"],
                description: "Disable external app",
              },
            },
          );
          await client.action("workspace.app.enable", { appId: "crm" });
          const installed = await client.action(actions.installApp, {
            manifest: refApp.getManifest(),
            webhookSecret: refApp.webhookSecret,
          });
          assert.ok(installed.app?.id, "Expected installed.app.id on external app install");
          assert.equal(installed.mcpPath, "/api/mcp");

          const company = await client.action("crm.company.create", { name: "ExtGateCo" });
          const deal = await client.action("crm.deal.create", {
            name: "ExtGate Deal",
            companyId: company.id,
            valueMinor: 10000,
            currency: "USD",
            stage: "qualified",
          });
          await client.action("crm.deal.update", { id: deal.id, expectedVersion: deal.version, stage: "won" });
          await pollUntil(
            () => refApp.receivedEvents.length >= 1 && refApp.callbackResults.length >= 1,
            { label: "ext app webhook and MCP callback completed" },
          );
          assert.ok(refApp.callbackResults[0].some((t) => t.name === "projects_task_create"));
          assert.equal(refApp.callbackResults[0].some((t) => t.name === "projects_project_list"), false);

          await client.action(actions.disableExtApp, {
            id: installed.app.id,
            expectedVersion: installed.app.rowVersion,
          });
          const deal2 = await client.action("crm.deal.create", {
            name: "ExtGate Deal 2",
            companyId: company.id,
            valueMinor: 20000,
            currency: "USD",
            stage: "qualified",
          });
          await client.action("crm.deal.update", { id: deal2.id, expectedVersion: deal2.version, stage: "won" });
          await new Promise((r) => setTimeout(r, 700));
          assert.equal(refApp.receivedEvents.length, 1);
        });
      } finally {
        await refApp.close();
      }
    },
  });

  registry.register({
    id: "T3-12",
    tier: 3,
    area: "A12xA9",
    features: ["F18", "F22", "A9", "A12"],
    requires: ["http"],
    status: "P2",
    title: "External App x Risk Tiers & Approvals Inbox",
    async run(harness) {
      const refApp = await startReferenceExternalApp({
        id: `ext-appr-${randomUUID().slice(0, 6)}`,
        subscribes: ["support.ticket.created"],
        requestedActions: ["support.note.create"],
      });
      harness.secretRegistry.add("t312_ext_wh_secret", refApp.webhookSecret);
      try {
        await harness.withWorkspace({}, async (ctx) => {
          const { client } = ctx;
          await client.action("workspace.app.enable", { appId: "support" });
          const actions = await resolvePhase2Actions(
            { ...ctx, harness },
            {
              installApp: {
                candidates: ["workspace.externalApp.install"],
                description: "External app install",
              },
              configureExtApp: {
                candidates: ["workspace.externalApp.configure"],
                description: "External app risk-tier policy",
              },
            },
          );
          const installed = await client.action(actions.installApp, {
            manifest: refApp.getManifest(),
            webhookSecret: refApp.webhookSecret,
          });
          assert.ok(installed.app?.id, "Expected app.id on external app install");
          assert.ok(
            installed.app?.agentId?.startsWith("external-app:"),
            "Expected external-app: agentId on external app install",
          );

          await client.action(actions.configureExtApp, {
            id: installed.app.id,
            expectedVersion: installed.app.rowVersion,
            autonomyPolicy: {
              read: "auto",
              internal_write: "approve",
              external_effect: "approve",
              admin: "deny",
              actionOverrides: {},
            },
          });

          const ticket = await client.action("support.ticket.create", { subject: "Ext app approval" });
          const delivery = await pollUntil(() => refApp.receivedEvents[0], {
            label: "external app received support.ticket.created with oe_run_ token",
          });
          assert.ok(
            delivery.event.runToken?.startsWith("oe_run_"),
            "Expected oe_run_ token in external app webhook event",
          );

          const mcp = ctx.createMcpClient(delivery.event.runToken);
          await mcp.initialize();
          const res = await mcp.callMutationTool("support.note.create", {
            ticketId: ticket.id,
            body: "Pending from external app",
          });
          assert.equal(res.result?.status, "pending_approval");
          assert.ok(res.result?.approvalId, "Expected approvalId for intercepted external app write");

          const approvals = await client.action("workspace.approval.list", { status: "pending" });
          assert.ok(
            (approvals.rows ?? approvals).some((a) => a.id === res.result.approvalId),
            "Expected external app pending approval in Approvals Inbox",
          );
        });
      } finally {
        await refApp.close();
      }
    },
  });

  registry.register({
    id: "T3-13",
    tier: 3,
    area: "A2xA11",
    features: ["F9", "F14", "F21", "A2", "A11"],
    requires: ["http", "browser", "db"],
    status: "M0/M1",
    title: "Catalog Configure x Memory Slack Secret Sealing & Read-Only UI Verification",
    async run(harness) {
      await harness.withWorkspace({}, async ({ baseUrl, organizationId, owner, client, db, getBrowser }) => {
        const botToken = `xoxb-e2e-memory-${randomUUID()}`;
        harness.secretRegistry.add("memory_slack_bot_token", botToken);

        const browser = await getBrowser();
        const obs = await createObservedPage(browser);
        try {
          await loginViaBrowser(obs.page, baseUrl, owner.email, owner.password);
          await obs.page.goto(`${baseUrl}/catalog`, { waitUntil: "networkidle" });
          const memCard = obs.page.locator('[data-app-id="memory"]');
          await memCard.getByRole("button", { name: "Configure", exact: true }).click();
          const drawer = obs.page.getByRole("dialog", { name: "Configure Memory" });
          await drawer.getByLabel("Slack team ID", { exact: true }).fill("T01234567");
          await drawer.getByLabel("Slack bot token", { exact: true }).fill(botToken);
          await drawer.getByRole("button", { name: "Save configuration", exact: true }).click();
          await drawer.waitFor({ state: "hidden" });

          const apps = await client.action("workspace.app.list", {});
          const memApp = apps.find((a) => a.id === "memory");
          assert.deepEqual(memApp.secretKeys, ["slackBotToken"]);
          assert.equal(memApp.config.slackTeamId, "T01234567");

          if (db) {
            const row = await db.getWorkspaceAppRow(organizationId, "memory");
            assert.ok(row.encrypted_secrets);
            assert.equal(row.encrypted_secrets.includes(botToken), false);
          }

          await obs.page.goto(`${baseUrl}/memory`, { waitUntil: "networkidle" });
          // The Memory page's h1 names its opening view; "Memory" is the sidebar title.
          await obs.page.getByRole("heading", { name: "All entries", level: 1 }).waitFor({ state: "visible" });
          obs.assertClean();
        } finally {
          await obs.close();
        }
      });
    },
  });

  registry.register({
    id: "T3-14",
    tier: 3,
    area: "A5xA1",
    features: ["F11", "F12", "F13", "A1", "A5"],
    requires: ["http", "browser", "compose"],
    status: "M0/M1",
    title: "2-Container Topology & Embedded Worker x Starter Workspace First-Run",
    async run(harness) {
      const { services } = await harness.getComposeServices();
      assert.deepEqual(services, ["postgres", "app"]);

      await harness.withWorkspace({ embeddedWorker: "1" }, async ({ baseUrl, owner, client, getBrowser }) => {
        const health = await client.health();
        assert.equal(health.status, 200);
        assert.equal(health.json.database, "ok");

        const browser = await getBrowser();
        const obs = await createObservedPage(browser);
        try {
          await loginViaBrowser(obs.page, baseUrl, owner.email, owner.password);
          const nav = obs.page.getByRole("navigation", { name: "Main navigation" });
          await nav.getByRole("link", { name: "Projects", exact: true }).waitFor({ state: "visible" });
          await nav.getByRole("link", { name: "App Catalog", exact: true }).waitFor({ state: "visible" });
          assert.equal(await nav.getByRole("link", { name: "CRM", exact: true }).count(), 0);
          obs.assertClean();
        } finally {
          await obs.close();
        }
      });
    },
  });
}
