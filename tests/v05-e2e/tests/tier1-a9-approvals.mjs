import assert from "node:assert/strict";
import { createObservedPage, loginViaBrowser } from "../lib/browser.mjs";
import {
  issueAgentMcpClient,
  pollUntil,
  registerActiveAgent,
  resolvePhase2Actions,
} from "./helpers.mjs";

export function registerTier1A9(registry) {
  registry.register({
    id: "T1-A9-01",
    tier: 1,
    area: "A9",
    features: ["F18", "A9"],
    requires: ["http"],
    status: "P2",
    title: "read and auto internal_write Execute Immediately Without Entering Approvals",
    async run(harness) {
      await harness.withWorkspace({}, async (ctx) => {
        const { client, owner } = ctx;
        await client.action("workspace.app.enable", { appId: "support" });
        const actions = await resolvePhase2Actions(
          { ...ctx, harness },
          {
            setPolicy: {
              candidates: ["workspace.agent.setPolicy", "agents.policy.set"],
              description: "Risk-tier autonomy policy action",
            },
            listApprovals: {
              candidates: ["workspace.approval.list", "approvals.list"],
              description: "Approvals Inbox list action",
            },
          },
        );

        const agent = await registerActiveAgent(client, owner.userId, { slug: "auto-tier" });
        await client.action(actions.setPolicy, {
          agentId: agent.agentId,
          expectedVersion: agent.version,
          autonomyPolicy: {
            read: "auto",
            internal_write: "auto",
            external_effect: "approve",
            admin: "deny",
            actionOverrides: {},
          },
        });
        const ticket = await client.action("support.ticket.create", {
          subject: "Auto-write test",
          description: "Test internal write",
        });

        const { mcp } = await issueAgentMcpClient(ctx, agent.agentId, [
          "support:read",
          "support:write",
        ]);
        const listRes = await mcp.callReadTool("support.ticket.list", {});
        assert.ok(Array.isArray(listRes.rows ?? listRes));

        const noteRes = await mcp.callMutationTool("support.note.create", {
          ticketId: ticket.id,
          body: "Immediate internal triage note",
        });
        assert.notEqual(noteRes.result?.status, "pending_approval");

        const pending = await client.action(actions.listApprovals, { status: "pending" });
        assert.equal((pending.rows ?? pending).length, 0);
      });
    },
  });

  registry.register({
    id: "T1-A9-02",
    tier: 1,
    area: "A9",
    features: ["F18", "A9"],
    requires: ["http"],
    status: "P2",
    title: "approve-Tier Action Intercepted Non-Blockingly into workspace_approvals",
    async run(harness) {
      await harness.withWorkspace({}, async (ctx) => {
        const { client, owner } = ctx;
        await client.action("workspace.app.enable", { appId: "support" });
        const actions = await resolvePhase2Actions(
          { ...ctx, harness },
          {
            setPolicy: {
              candidates: ["workspace.agent.setPolicy", "agents.policy.set"],
              description: "Risk-tier autonomy policy",
            },
            listApprovals: {
              candidates: ["workspace.approval.list", "approvals.list"],
              description: "Approvals list",
            },
          },
        );

        const agent = await registerActiveAgent(client, owner.userId, { slug: "approve-tier" });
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

        const ticket = await client.action("support.ticket.create", {
          subject: "Seeded ticket for approval interception",
          description: "Ensures authorize() succeeds before approval gate",
        });

        const { mcp } = await issueAgentMcpClient(ctx, agent.agentId, [
          "support:read",
          "support:write",
        ]);
        const intercepted = await mcp.callMutationTool("support.note.create", {
          ticketId: ticket.id,
          body: "Agent note intercepted for human approval",
        });
        assert.equal(intercepted.result?.status, "pending_approval");
        assert.ok(intercepted.result?.approvalId);

        const pending = await client.action(actions.listApprovals, { status: "pending" });
        const rows = pending.rows ?? pending;
        assert.ok(rows.some((r) => r.id === intercepted.result.approvalId));

        const notes = await client.action("support.note.list", { ticketId: ticket.id });
        assert.equal((notes.rows ?? notes).length, 0, "Intercepted action must not execute before approval");
      });
    },
  });

  registry.register({
    id: "T1-A9-03",
    tier: 1,
    area: "A9",
    features: ["F18", "A9"],
    requires: ["http", "browser"],
    status: "P2",
    title: "Single Human Approval Executes Atomically & Emits Event",
    async run(harness) {
      await harness.withWorkspace({}, async (ctx) => {
        const { baseUrl, owner, client, getBrowser } = ctx;
        await client.action("workspace.app.enable", { appId: "support" });
        const actions = await resolvePhase2Actions(
          { ...ctx, harness },
          {
            setPolicy: {
              candidates: ["workspace.agent.setPolicy", "agents.policy.set"],
              description: "Risk-tier autonomy policy",
            },
            listApprovals: {
              candidates: ["workspace.approval.list", "approvals.list"],
              description: "Approvals list",
            },
          },
        );

        const agent = await registerActiveAgent(client, owner.userId, { slug: "human-approve" });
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

        const ticket = await client.action("support.ticket.create", {
          subject: "Needs approval",
          description: "Ticket body",
        });
        const { mcp } = await issueAgentMcpClient(ctx, agent.agentId, ["support:write"]);
        const intercepted = await mcp.callMutationTool("support.note.create", {
          ticketId: ticket.id,
          body: "Approved note content",
        });
        assert.equal(intercepted.result?.status, "pending_approval");

        const browser = await getBrowser();
        const obs = await createObservedPage(browser);
        try {
          await loginViaBrowser(obs.page, baseUrl, owner.email, owner.password);
          await obs.page.goto(`${baseUrl}/approvals`, { waitUntil: "networkidle" });
          await obs.page.getByText("support.note.create").first().waitFor({ state: "visible" });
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
            return (notes.rows ?? notes).some((n) => n.body === "Approved note content");
          }, { label: "approved action executed atomically" });

          const audit = await client.action("workspace.audit.events", {});
          assert.ok(
            JSON.stringify(audit).includes("workspace.approval.resolved"),
            "Expected workspace.approval.resolved event in audit",
          );
          obs.assertClean();
        } finally {
          await obs.close();
        }
      });
    },
  });

  registry.register({
    id: "T1-A9-04",
    tier: 1,
    area: "A9",
    features: ["F18", "A9"],
    requires: ["http", "browser"],
    status: "P2",
    title: "Human Rejection Prevents Execution",
    async run(harness) {
      await harness.withWorkspace({}, async (ctx) => {
        const { baseUrl, owner, client, getBrowser } = ctx;
        await client.action("workspace.app.enable", { appId: "support" });
        const actions = await resolvePhase2Actions(
          { ...ctx, harness },
          {
            setPolicy: {
              candidates: ["workspace.agent.setPolicy", "agents.policy.set"],
              description: "Risk-tier autonomy policy",
            },
          },
        );
        const agent = await registerActiveAgent(client, owner.userId, { slug: "human-reject" });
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
        const ticket = await client.action("support.ticket.create", {
          subject: "Reject test",
          description: "Body",
        });
        const { mcp } = await issueAgentMcpClient(ctx, agent.agentId, ["support:write"]);
        const intercepted = await mcp.callMutationTool("support.note.create", {
          ticketId: ticket.id,
          body: "Should never be created",
        });
        assert.equal(intercepted.result?.status, "pending_approval");

        const browser = await getBrowser();
        const obs = await createObservedPage(browser);
        try {
          await loginViaBrowser(obs.page, baseUrl, owner.email, owner.password);
          await obs.page.goto(`${baseUrl}/approvals`, { waitUntil: "networkidle" });
          // A request is rejected from its review panel, which its row opens and
          // which is headed by the action it would run.
          await obs.page
            .getByRole("table", { name: "Approval requests" })
            .getByRole("button", { name: "support.note.create", exact: true })
            .first()
            .click();
          const dialog = obs.page.getByRole("dialog", { name: "Approval details" });
          await dialog.waitFor({ state: "visible" });
          await dialog
            .getByRole("heading", { name: "support.note.create", exact: true })
            .waitFor({ state: "visible" });
          await dialog.getByRole("button", { name: "Reject", exact: true }).click();
          await dialog.getByLabel("Rejection note").fill("Declined by E2E owner");
          await dialog.getByRole("button", { name: "Confirm reject", exact: true }).click();
          await dialog.waitFor({ state: "hidden" });

          const notes = await client.action("support.note.list", { ticketId: ticket.id });
          assert.equal(
            (notes.rows ?? notes).some((n) => n.body === "Should never be created"),
            false,
          );
          obs.assertClean();
        } finally {
          await obs.close();
        }
      });
    },
  });

  registry.register({
    id: "T1-A9-05",
    tier: 1,
    area: "A9",
    features: ["F18", "A9"],
    requires: ["http", "browser"],
    status: "P2",
    title: "Batch Approvals Execution",
    async run(harness) {
      await harness.withWorkspace({}, async (ctx) => {
        const { baseUrl, owner, client, getBrowser } = ctx;
        await client.action("workspace.app.enable", { appId: "support" });
        const actions = await resolvePhase2Actions(
          { ...ctx, harness },
          {
            setPolicy: {
              candidates: ["workspace.agent.setPolicy", "agents.policy.set"],
              description: "Risk-tier policy",
            },
          },
        );
        const agent = await registerActiveAgent(client, owner.userId, { slug: "batch-approve" });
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
        const ticket = await client.action("support.ticket.create", {
          subject: "Batch approval ticket",
          description: "Batch body",
        });
        const { mcp } = await issueAgentMcpClient(ctx, agent.agentId, ["support:write"]);
        for (const idx of [1, 2, 3]) {
          const res = await mcp.callMutationTool("support.note.create", {
            ticketId: ticket.id,
            body: `Batch note ${idx}`,
          });
          assert.equal(res.result?.status, "pending_approval");
        }

        const browser = await getBrowser();
        const obs = await createObservedPage(browser);
        try {
          await loginViaBrowser(obs.page, baseUrl, owner.email, owner.password);
          await obs.page.goto(`${baseUrl}/approvals`, { waitUntil: "networkidle" });
          await obs.page.getByLabel("Select all pending").check();
          await obs.page.getByRole("button", { name: /^Approve selected \(3\)$/i }).click();

          await pollUntil(async () => {
            const notes = await client.action("support.note.list", { ticketId: ticket.id });
            const bodies = (notes.rows ?? notes).map((n) => n.body);
            return [1, 2, 3].every((idx) => bodies.includes(`Batch note ${idx}`));
          }, { label: "all 3 batch-approved notes executed" });
          obs.assertClean();
        } finally {
          await obs.close();
        }
      });
    },
  });
}
