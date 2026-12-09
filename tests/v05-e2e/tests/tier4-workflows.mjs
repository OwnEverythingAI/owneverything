import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createObservedPage, loginViaBrowser } from "../lib/browser.mjs";
import { runWorkerCli } from "../lib/cli.mjs";
import {
  createCliRunnerShim,
  startMockLlmServer,
  startMockWebhookRunner,
  startReferenceExternalApp,
} from "../lib/mocks.mjs";
import {
  issueAgentMcpClient,
  pollUntil,
  registerActiveAgent,
  resolvePhase2Actions,
} from "./helpers.mjs";

export function registerTier4(registry) {
  registry.register({
    id: "T4-01",
    tier: 4,
    area: "HeroLoop",
    features: ["F7", "F9", "F10", "F11", "F14", "F15", "F16", "F17", "F18", "F19", "F20", "F21", "F23"],
    requires: ["http", "browser"],
    status: "P2+M3",
    title: "v0.5 Hero Loop — Support Triage & Governance (Catalog -> Agent -> Memory -> Partial Patch -> Approval -> Audit)",
    async run(harness) {
      const mockLlm = await startMockLlmServer({
        expectedApiKey: "sk-ant-hero-loop",
        scriptedTurns: [
          { toolCalls: [{ name: "support__ticket__list", input: {} }] },
          { text: "Hero loop triage completed." },
        ],
      });
      harness.secretRegistry.add("hero_llm_key", "sk-ant-hero-loop");

      try {
        await harness.withWorkspace({}, async (ctx) => {
          const { baseUrl, owner, client, getBrowser } = ctx;
          const actions = await resolvePhase2Actions(
            { ...ctx, harness },
            {
              saveConnection: {
                candidates: ["agents.connection.save"],
                description: "Agent connection configuration",
              },
              saveProfile: {
                candidates: ["agents.profile.save"],
                description: "Agent runner & trigger configuration",
              },
              listRuns: {
                candidates: ["agents.run.list"],
                description: "List agent runs",
              },
              setPolicy: {
                candidates: ["workspace.agent.setPolicy"],
                description: "Risk-tier autonomy policy",
              },
              createKnowledge: {
                candidates: ["memory.entry.create"],
                description: "Hermes memory create",
              },
              listApprovals: {
                candidates: ["workspace.approval.list"],
                description: "Approvals list",
              },
            },
          );

          const browser = await getBrowser();
          const obs = await createObservedPage(browser);
          try {
            await loginViaBrowser(obs.page, baseUrl, owner.email, owner.password);

            // 1. Fresh starter workspace returns 404 on /crm and /support
            assert.equal((await obs.page.goto(`${baseUrl}/crm`))?.status(), 404);
            assert.equal((await obs.page.goto(`${baseUrl}/support`))?.status(), 404);

            // 2. 1-click enable CRM and Support in /catalog
            await obs.page.goto(`${baseUrl}/catalog`, { waitUntil: "networkidle" });
            const crmCard = obs.page.locator('[data-app-id="crm"]');
            await crmCard.getByRole("button", { name: "Enable", exact: true }).click();
            await crmCard.getByText("Enabled", { exact: true }).waitFor({ state: "visible" });
            const supportCard = obs.page.locator('[data-app-id="support"]');
            await supportCard.getByRole("button", { name: "Enable", exact: true }).click();
            await supportCard.getByText("Enabled", { exact: true }).waitFor({ state: "visible" });
            await obs.page.getByRole("navigation", { name: "Main navigation" }).getByRole("link", { name: "Support", exact: true }).waitFor({ state: "visible" });

            // 3. Seed Hermes Memory playbook + register Support Triager with budget + tiered policy
            await client.action(actions.createKnowledge, {
              kind: "playbook",
              title: "Support Triage Playbook",
              body: "Verify company, update status without dropping description/priority, pause sensitive customer-facing note for approval.",
            });
            await client.action("agents.budget.configure", {
              monthlyMicroUsd: 5_000_000,
              maxConcurrent: 2,
              expectedVersion: null,
            });
            const agent = await registerActiveAgent(client, owner.userId, { slug: "support-triager" });
            await client.action(actions.setPolicy, {
              agentId: agent.agentId,
              expectedVersion: agent.version,
              autonomyPolicy: {
                read: "auto",
                internal_write: "auto",
                external_effect: "approve",
                admin: "deny",
                actionOverrides: {
                  "support.note.create": "approve",
                },
              },
            });
            const conn = await client.action(actions.saveConnection, {
              id: null,
              expectedVersion: null,
              name: "Hero Loop OpenAI Compatible",
              provider: "openai_compatible",
              baseUrl: mockLlm.baseUrl,
              apiKey: "sk-ant-hero-loop",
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
              triggers: [{ kind: "event", pattern: "support.ticket.created", enabled: true }],
              permissions: ["support:read", "support:write", "memory:read", "memory:write"],
              allowedActions: [
                "support.ticket.list",
                "support.ticket.get",
                "support.ticket.update",
                "support.note.create",
                "memory.entry.search",
                "memory.entry.create",
              ],
            });

            // 4. Create CRM company + Support ticket
            const company = await client.action("crm.company.create", { name: "Hero Customer Inc" });
            const ticket = await client.action("support.ticket.create", {
              subject: "Production checkout 500",
              description: "Customer reports 500 on checkout",
              companyId: company.id,
            });
            const prioTicket = await client.action("support.ticket.update", {
              id: ticket.id,
              expectedVersion: ticket.version,
              priority: "high",
            });

            await pollUntil(() => mockLlm.requests.length >= 2, { label: "Support Triager completed 2 LLM turns on ticket.created" });
            await pollUntil(async () => {
              const runs = await client.action(actions.listRuns, { agentId: agent.agentId });
              return (runs.rows ?? runs).some((r) => r.status === "completed");
            }, { label: "Support Triager run completed" });

            // 5. Verify partial update (auto) & approval queue (approve) & human approval -> Audit Events view
            const { mcp } = await issueAgentMcpClient(ctx, agent.agentId, [
              "support:read",
              "support:write",
              "memory:write",
            ]);
            await mcp.callMutationTool("support.ticket.update", {
              id: prioTicket.id,
              expectedVersion: prioTicket.version,
              status: "open",
            });
            const updatedTicket = await client.action("support.ticket.get", { id: ticket.id });
            assert.equal(updatedTicket.description, "Customer reports 500 on checkout");
            assert.equal(updatedTicket.priority, "high");

            const pendingNote = await mcp.callMutationTool("support.note.create", {
              ticketId: ticket.id,
              body: "We identified the checkout bug and deployed a fix.",
            });
            assert.equal(pendingNote.result?.status, "pending_approval");
            await pollUntil(async () => {
              const list = await client.action(actions.listApprovals, { status: "pending" });
              return (list.rows ?? list).some((a) => a.id === pendingNote.result.approvalId);
            }, { label: "Hero loop pending note queued in Approvals Inbox" });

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
              return (notes.rows ?? notes).some(
                (n) => n.body === "We identified the checkout bug and deployed a fix.",
              );
            }, { label: "Hero loop approved note executed atomically" });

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
      } finally {
        await mockLlm.close();
      }
    },
  });

  registry.register({
    id: "T4-02",
    tier: 4,
    area: "OnboardingWorkflow",
    features: ["F7", "F9", "F10", "F15", "F17", "F18", "F21"],
    requires: ["http", "browser"],
    status: "P2",
    title: "Deal-Won Onboarding Coordinator Workflow (CRM -> Projects -> Memory -> Docs -> Approval)",
    async run(harness) {
      const runner = await startMockWebhookRunner({});
      try {
        await harness.withWorkspace({}, async (ctx) => {
          const { baseUrl, owner, client, getBrowser } = ctx;
          await client.action("workspace.app.enable", { appId: "crm" });
          const actions = await resolvePhase2Actions(
            { ...ctx, harness },
            {
              saveProfile: {
                candidates: ["agents.profile.save"],
                description: "Runner & trigger config",
              },
              createKnowledge: {
                candidates: ["memory.entry.create"],
                description: "Hermes memory create",
              },
            },
          );
          await client.action(actions.createKnowledge, {
            kind: "fact",
            title: "Onboarding SLA",
            body: "Kickoff within 48 hours of deal won.",
          });

          const agent = await registerActiveAgent(client, owner.userId, { slug: "onboarding-coord" });
          await client.action(actions.saveProfile, {
            agentId: agent.agentId,
            runnerKind: "webhook",
            webhookConfig: {
              url: `${runner.baseUrl}/wakeup`,
              timeoutMs: 15_000,
            },
            triggers: [{ kind: "event", pattern: "crm.deal.won", enabled: true }],
            permissions: ["project:read", "memory:read"],
          });

          const company = await client.action("crm.company.create", { name: "OnboardCorp" });
          const contact = await client.action("crm.contact.create", {
            displayName: "Alex Buyer",
            email: "alex@onboard.example",
            companyId: company.id,
          });
          const deal = await client.action("crm.deal.create", {
            name: "OnboardCorp Enterprise",
            companyId: company.id,
            contactId: contact.id,
            valueMinor: 250_000,
            currency: "USD",
            stage: "negotiation",
          });
          await client.action("crm.deal.update", {
            id: deal.id,
            expectedVersion: deal.version,
            stage: "won",
          });

          const project = await pollUntil(async () => {
            const list = await client.action("projects.project.list", {});
            return list.find((p) => p.sourceDealId === deal.id);
          }, { label: "onboarding project created on crm.deal.won" });
          assert.ok(project.id);
          await pollUntil(() => runner.deliveries.length >= 1, { label: "Onboarding Coordinator woken" });

          const browser = await getBrowser();
          const obs = await createObservedPage(browser);
          try {
            await loginViaBrowser(obs.page, baseUrl, owner.email, owner.password);
            await obs.page.goto(`${baseUrl}/projects`, { waitUntil: "networkidle" });
            await obs.page.getByText("OnboardCorp").first().waitFor({ state: "visible" });
            obs.assertClean();
          } finally {
            await obs.close();
          }
        });
      } finally {
        await runner.close();
      }
    },
  });

  registry.register({
    id: "T4-03",
    tier: 4,
    area: "EngPMWorkflow",
    features: ["F7", "F15", "F16", "F17", "F20", "F21"],
    requires: ["http", "cli"],
    status: "P2",
    title: "Engineering PM via CLI Runner & Signed GitHub PR Merge Webhook",
    async run(harness) {
      const ghSecret = `gh-engpm-${randomUUID()}`;
      harness.secretRegistry.add("github_webhook_secret", ghSecret);
      const shimDir = harness.makeTempDir("eng-pm");
      const shim = createCliRunnerShim(shimDir, { name: "claude", exitCode: 0 });
      await harness.withWorkspace(
        {
          serverEnv: {
            OWNEVERYTHING_GITHUB_WEBHOOK_SECRET: ghSecret,
            OWNEVERYTHING_CLI_COMMAND_CLAUDE: shim.scriptPath,
          },
        },
        async (ctx) => {
          const { client, owner } = ctx;
          await client.action("workspace.app.enable", { appId: "github" });
          const actions = await resolvePhase2Actions(
            { ...ctx, harness },
            {
              saveProfile: {
                candidates: ["agents.profile.save"],
                description: "CLI runner & trigger config",
              },
              setGrants: {
                candidates: ["workspace.agent.setGrants"],
                description: "Agent project write grant",
              },
              createKnowledge: {
                candidates: ["memory.entry.create"],
                description: "Hermes memory create",
              },
            },
          );
          await client.action(actions.createKnowledge, {
            kind: "decision",
            title: "Release checklist",
            body: "Update task status after PR merge.",
          });

          const proj = await client.action("projects.project.create", { name: "Eng PM", key: "ENG" });
          const task = await client.action("projects.task.create", {
            projectId: proj.id,
            title: "Ship v0.5 gateway",
            estimate: 3,
          });
          createCliRunnerShim(shimDir, {
            name: "claude",
            exitCode: 0,
            mcpTool: "projects.task.update",
            mcpInput: { id: task.id, expectedVersion: task.version, status: "done" },
            mcpIsMutation: true,
          });
          const agent = await registerActiveAgent(client, owner.userId, { slug: "eng-pm-cli" });
          await client.action(actions.setGrants, {
            agentId: agent.agentId,
            expectedVersion: agent.version,
            grants: {
              projects: [{ id: proj.id, access: "write" }],
              channels: [],
              documentSpaces: [],
              briefs: false,
            },
          });
          await client.action(actions.saveProfile, {
            agentId: agent.agentId,
            runnerKind: "cli",
            cliConfig: { preset: "claude" },
            triggers: [{ kind: "event", pattern: "github.*", enabled: true }],
            permissions: ["project:read", "project:write", "memory:read"],
            allowedActions: ["projects.task.update", "memory.entry.search"],
          });

          await client.action("github.repository.connect", { owner: "acme", name: "core" });
          const ghRes = await client.sendGitHubWebhook({
            secret: ghSecret,
            event: "pull_request",
            payload: {
              action: "closed",
              repository: { name: "core", owner: { login: "acme" } },
              pull_request: {
                number: 77,
                title: "Merge ENG-1",
                state: "closed",
                merged: true,
                merged_at: new Date().toISOString(),
                user: { login: "dev" },
                html_url: "https://github.com/acme/core/pull/77",
                head: { ref: "feat/eng-1", sha: "b".repeat(40) },
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
                closed_at: new Date().toISOString(),
              },
            },
          });
          assert.equal(ghRes.status, 200);

          await pollUntil(() => shim.readInvocations().length >= 1, {
            label: "Engineering PM CLI shim executed on GitHub PR merge",
          });
          const refreshed = await client.action("projects.task.get", { id: task.id });
          assert.equal(refreshed.status, "done");
          assert.equal(refreshed.estimate, 3);
        },
      );
    },
  });

  registry.register({
    id: "T4-04",
    tier: 4,
    area: "SalesCRMWorkflow",
    features: ["F15", "F16", "F17", "F18", "F20"],
    requires: ["http", "browser"],
    status: "P2",
    title: "Sales/CRM Assistant via Webhook/MCP & Batch Approvals",
    async run(harness) {
      let seededTicketId = null;
      const runner = await startMockWebhookRunner({
        mcpActions: [
          { type: "read", name: "crm.deal.list", args: {} },
          {
            type: "mutation",
            name: "support.note.create",
            input: {
              get ticketId() {
                return seededTicketId;
              },
              body: "Sales follow-up 1",
            },
          },
          {
            type: "mutation",
            name: "support.note.create",
            input: {
              get ticketId() {
                return seededTicketId;
              },
              body: "Sales follow-up 2",
            },
          },
        ],
      });
      try {
        await harness.withWorkspace({}, async (ctx) => {
          const { baseUrl, owner, client, getBrowser } = ctx;
          await client.action("workspace.app.enable", { appId: "crm" });
          await client.action("workspace.app.enable", { appId: "support" });
          const actions = await resolvePhase2Actions(
            { ...ctx, harness },
            {
              saveProfile: {
                candidates: ["agents.profile.save"],
                description: "Webhook runner & trigger config",
              },
              setPolicy: {
                candidates: ["workspace.agent.setPolicy"],
                description: "Risk-tier autonomy policy",
              },
              triggerRun: {
                candidates: ["agents.run.trigger"],
                description: "Manual @mention trigger",
              },
              listApprovals: {
                candidates: ["workspace.approval.list"],
                description: "List approvals",
              },
            },
          );

          const ticket = await client.action("support.ticket.create", {
            subject: "Enterprise sales follow-up",
          });
          seededTicketId = ticket.id;

          const agent = await registerActiveAgent(client, owner.userId, { slug: "sales-assistant" });
          await client.action(actions.setPolicy, {
            agentId: agent.agentId,
            expectedVersion: agent.version,
            autonomyPolicy: {
              read: "auto",
              internal_write: "auto",
              external_effect: "approve",
              admin: "deny",
              actionOverrides: {
                "support.note.create": "approve",
              },
            },
          });
          await client.action(actions.saveProfile, {
            agentId: agent.agentId,
            runnerKind: "webhook",
            webhookConfig: {
              url: `${runner.baseUrl}/wakeup`,
              timeoutMs: 15_000,
            },
            triggers: [{ kind: "mention", enabled: true }],
            permissions: ["deal:read", "support:write"],
            allowedActions: ["crm.deal.list", "support.note.create"],
          });
          await client.action(actions.triggerRun, {
            agentId: agent.agentId,
            triggerKind: "mention",
            promptContext: "@agent:sales-assistant prepare follow-ups",
          });

          await pollUntil(async () => {
            const list = await client.action(actions.listApprovals, { status: "pending" });
            return (list.rows ?? list).length >= 2 ? list : null;
          }, { label: "2 follow-up approvals queued by sales assistant" });

          const browser = await getBrowser();
          const obs = await createObservedPage(browser);
          try {
            await loginViaBrowser(obs.page, baseUrl, owner.email, owner.password);
            await obs.page.goto(`${baseUrl}/approvals`, { waitUntil: "networkidle" });
            await obs.page.getByLabel("Select all pending").check();
            await obs.page.getByRole("button", { name: /^Approve selected \(2\)$/i }).click();

            await pollUntil(async () => {
              const notes = await client.action("support.note.list", { ticketId: ticket.id });
              const bodies = (notes.rows ?? notes).map((n) => n.body);
              return bodies.includes("Sales follow-up 1") && bodies.includes("Sales follow-up 2");
            }, { label: "both batch-approved follow-up notes executed" });
            obs.assertClean();
          } finally {
            await obs.close();
          }
        });
      } finally {
        await runner.close();
      }
    },
  });

  registry.register({
    id: "T4-05",
    tier: 4,
    area: "ExternalAppEcosystem",
    features: ["F9", "F10", "F16", "F21", "F22"],
    requires: ["http"],
    status: "P2",
    title: "External App Protocol (app.json) + Hermes Memory Full Ecosystem Loop",
    async run(harness) {
      const refApp = await startReferenceExternalApp({
        id: `ecosystem-${randomUUID().slice(0, 6)}`,
        subscribes: ["projects.project.created"],
        requestedActions: ["memory.entry.create", "memory.entry.search"],
        onWebhookCallback: async (event, mcp) => {
          const projectId = event?.event?.payload?.projectId ?? event?.event?.aggregateId;
          if (!projectId) return null;
          return mcp.callMutationTool("memory.entry.create", {
            kind: "fact",
            title: "Checklist entry from reference external app",
            body: `Observed project ${projectId}`,
            scopeKind: "project",
            scopeId: projectId,
          });
        },
      });
      harness.secretRegistry.add("t405_ext_wh_secret", refApp.webhookSecret);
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
          const installed = await client.action(actions.installApp, {
            manifest: refApp.getManifest(),
            webhookSecret: refApp.webhookSecret,
          });
          assert.ok(installed.app?.id, "Expected installed.app.id on external app install");
          assert.equal(installed.mcpPath, "/api/mcp");

          const proj = await client.action("projects.project.create", { name: "Ecosystem Project" });
          const createdEntry = await pollUntil(async () => {
            const res = await client.action("memory.entry.search", {
              query: "Checklist entry from reference external app",
              scopeKind: "project",
              scopeId: proj.id,
            });
            return (res.rows ?? []).find(
              (e) =>
                e.title === "Checklist entry from reference external app" &&
                e.createdByKind === "agent" &&
                e.createdById === installed.app.agentId,
            );
          }, { label: "reference external app created memory entry via webhook + /api/mcp loop" });
          assert.equal(createdEntry.scopeId, proj.id);

          await client.action(actions.disableExtApp, {
            id: installed.app.id,
            expectedVersion: installed.app.rowVersion,
          });
          const proj2 = await client.action("projects.project.create", { name: "After Disable" });
          await new Promise((r) => setTimeout(r, 700));
          assert.equal(refApp.receivedEvents.length, 1);
          const entries2 = await client.action("memory.entry.search", {
            scopeKind: "project",
            scopeId: proj2.id,
          });
          assert.equal((entries2.rows ?? []).length, 0);
        });
      } finally {
        await refApp.close();
      }
    },
  });

  registry.register({
    id: "T4-06",
    tier: 4,
    area: "BudgetRecovery",
    features: ["F15", "F17", "F20"],
    requires: ["http"],
    status: "P2",
    title: "Budget Exhaustion, Runaway Protection & Recovery Workflow",
    async run(harness) {
      const apiKey = "sk-recover";
      harness.secretRegistry.add("t406_recover_api_key", apiKey);
      const mockLlm = await startMockLlmServer({
        expectedApiKey: apiKey,
        scriptedTurns: [{ text: "Consumed", inputTokens: 1_000_000, outputTokens: 0 }],
      });
      try {
        await harness.withWorkspace({}, async (ctx) => {
          const { client, owner } = ctx;
          const actions = await resolvePhase2Actions(
            { ...ctx, harness },
            {
              saveConnection: {
                candidates: ["agents.connection.save"],
                description: "Connection config",
              },
              saveProfile: {
                candidates: ["agents.profile.save"],
                description: "Runner & budget profile",
              },
              getProfile: {
                candidates: ["agents.profile.get"],
                description: "Get agent profile",
              },
              triggerRun: {
                candidates: ["agents.run.trigger"],
                description: "Trigger run",
              },
              getRun: {
                candidates: ["agents.run.get"],
                description: "Get agent run",
              },
              resumeAgent: {
                candidates: ["agents.agent.resume"],
                description: "Resume paused agent",
              },
            },
          );
          const budget = await client.action("agents.budget.configure", {
            monthlyMicroUsd: 1_000,
            maxConcurrent: 1,
            expectedVersion: null,
          });
          const conn = await client.action(actions.saveConnection, {
            id: null,
            expectedVersion: null,
            name: "T4-06 Budget Recovery Connection",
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
          const agent = await registerActiveAgent(client, owner.userId, { slug: "budget-recover" });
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
            promptContext: "Hit cap",
          });
          await pollUntil(() => mockLlm.requests.length >= 1, { label: "first run exhausted budget" });
          await pollUntil(async () => {
            const r = await client.action(actions.getRun, { runId: run1.id });
            return r.status === "completed" ? r : null;
          }, { label: "first run settled" });
          const pausedProfile = await pollUntil(async () => {
            const p = await client.action(actions.getProfile, { agentId: agent.agentId });
            return p.pausedAt !== null ? p : null;
          }, { label: "agent auto-paused at 100% cap" });

          const pausedRes = await client.actionRaw(actions.triggerRun, {
            agentId: agent.agentId,
            triggerKind: "manual",
            promptContext: "Blocked while exhausted",
          });
          assert.equal(pausedRes.status, 403);

          // Owner raises budget & resumes
          await client.action("agents.budget.configure", {
            monthlyMicroUsd: 5_000_000,
            maxConcurrent: 2,
            expectedVersion: budget.version,
          });
          await client.action(actions.saveProfile, {
            agentId: agent.agentId,
            expectedVersion: pausedProfile.version,
            runnerKind: "builtin",
            connectionId: conn.id,
            model: "gpt-4o-mini",
            monthlyMicroUsdCap: 5_000_000,
            permissions: [],
          });
          await client.action(actions.resumeAgent, { agentId: agent.agentId });

          const run2 = await client.action(actions.triggerRun, {
            agentId: agent.agentId,
            triggerKind: "manual",
            promptContext: "Resumed after budget increase",
          });
          await pollUntil(() => mockLlm.requests.length >= 2, { label: "agent resumed cleanly after budget raise" });
          await pollUntil(async () => {
            const r = await client.action(actions.getRun, { runId: run2.id });
            return r.status === "completed" ? r : null;
          }, { label: "resumed run completed" });
        });
      } finally {
        await mockLlm.close();
      }
    },
  });

  registry.register({
    id: "T4-07",
    tier: 4,
    area: "SelfHostedParity",
    features: ["F11", "F12", "F13"],
    requires: ["http", "browser", "cli", "db", "compose", "isolated-server"],
    status: "M0/M1",
    title: "2-Container Self-Hosted Topology & Standalone Worker Parity",
    async run(harness) {
      const { services } = await harness.getComposeServices();
      assert.deepEqual(services, ["postgres", "app"]);

      // Embedded worker ON -> drains automatically
      await harness.withWorkspace({ embeddedWorker: "1" }, async ({ baseUrl, owner, client, getBrowser }) => {
        const health = await client.health();
        assert.equal(health.status, 200);
        const browser = await getBrowser();
        const obs = await createObservedPage(browser);
        try {
          await loginViaBrowser(obs.page, baseUrl, owner.email, owner.password);
          await obs.page.goto(`${baseUrl}/catalog`, { waitUntil: "networkidle" });
          await obs.page.locator('[data-app-id="support"]').getByRole("button", { name: "Enable", exact: true }).click();
          await obs.page.locator('[data-app-id="support"]').getByText("Enabled").waitFor({ state: "visible" });
          obs.assertClean();
        } finally {
          await obs.close();
        }
      });

      // Embedded worker OFF -> standalone worker drains cleanly with zero lost events
      await harness.withWorkspace({ embeddedWorker: "0" }, async ({ databaseUrl, organizationId, client }) => {
        await client.action("workspace.app.enable", { appId: "crm" });
        const company = await client.action("crm.company.create", { name: "ParityCo" });
        const deal = await client.action("crm.deal.create", {
          name: "Parity Deal",
          companyId: company.id,
          valueMinor: 40000,
          currency: "USD",
          stage: "qualified",
        });
        await client.action("crm.deal.update", {
          id: deal.id,
          expectedVersion: deal.version,
          stage: "won",
        });

        const once = await runWorkerCli(harness.config.repoRoot, ["once"], {
          databaseUrl,
          organizationId,
        });
        assert.equal(once.code, 0, once.stderr);
        const statusRes = await runWorkerCli(harness.config.repoRoot, ["status"], {
          databaseUrl,
          organizationId,
        });
        assert.equal(statusRes.code, 0);
        assert.equal(JSON.parse(statusRes.stdout).failed, 0);
        const projects = await client.action("projects.project.list", {});
        assert.ok(
          projects.some((p) => p.sourceDealId === deal.id),
          "Expected standalone worker to drain crm.deal.won and create onboarding project",
        );
      });
    },
  });
}
