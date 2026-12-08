import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  expectActionError,
  issueAgentMcpClient,
  registerActiveAgent,
  resolvePhase2Actions,
} from "./helpers.mjs";

export function registerTier2A9(registry) {
  registry.register({
    id: "T2-A9-01",
    tier: 2,
    area: "A9",
    features: ["F18", "A9"],
    requires: ["http"],
    status: "P2",
    title: "deny-Tier Action Rejected Immediately With 403 & Zero Approval Row Created",
    async run(harness) {
      await harness.withWorkspace({}, async (ctx) => {
        const { client, owner } = ctx;
        await client.action("workspace.app.enable", { appId: "support" });
        const actions = await resolvePhase2Actions(
          { ...ctx, harness },
          {
            setPolicy: {
              candidates: ["workspace.agent.setPolicy", "agents.policy.set"],
              description: "Risk-tier policy",
            },
            listApprovals: {
              candidates: ["workspace.approval.list", "approvals.list"],
              description: "Approvals list",
            },
          },
        );
        const agent = await registerActiveAgent(client, owner.userId, { slug: "deny-tier" });
        await client.action(actions.setPolicy, {
          agentId: agent.agentId,
          expectedVersion: agent.version,
          autonomyPolicy: {
            read: "auto",
            internal_write: "deny",
            external_effect: "deny",
            admin: "deny",
            actionOverrides: {},
          },
        });
        const ticket = await client.action("support.ticket.create", { subject: "Deny test" });

        const { mcp } = await issueAgentMcpClient(ctx, agent.agentId, ["support:write"]);
        const res = await mcp.callToolRaw("support.note.create", {
          retryKey: randomUUID(),
          input: { ticketId: ticket.id, body: "Denied mutation" },
        });
        assert.equal(res.result?.isError, true);
        assert.match(res.result?.content?.[0]?.text ?? "", /FORBIDDEN/);

        const pending = await client.action(actions.listApprovals, { status: "pending" });
        assert.equal((pending.rows ?? pending).length, 0);
      });
    },
  });

  registry.register({
    id: "T2-A9-02",
    tier: 2,
    area: "A9",
    features: ["F18", "A9"],
    requires: ["http"],
    status: "P2",
    title: "Viewer or Non-Approver Receives 403 FORBIDDEN on Approve/Reject",
    async run(harness) {
      await harness.withWorkspace({}, async (ctx) => {
        const { client, owner } = ctx;
        await client.action("workspace.app.enable", { appId: "support" });
        const actions = await resolvePhase2Actions(
          { ...ctx, harness },
          {
            setPolicy: {
              candidates: ["workspace.agent.setPolicy", "agents.policy.set"],
              description: "Risk-tier policy",
            },
            approveAction: {
              candidates: ["workspace.approval.approve", "workspace.approval.resolve", "approvals.approve"],
              description: "Approve action",
            },
          },
        );
        const agent = await registerActiveAgent(client, owner.userId, { slug: "vw-approve" });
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
        const ticket = await client.action("support.ticket.create", { subject: "Viewer cannot approve" });
        const { mcp } = await issueAgentMcpClient(ctx, agent.agentId, ["support:write"]);
        const pending = await mcp.callMutationTool("support.note.create", {
          ticketId: ticket.id,
          body: "Wait for owner",
        });

        const viewer = await client.inviteAndAccept(
          `vw-${randomUUID().slice(0, 6)}@e2e.local`,
          "viewer",
          { name: "Viewer", password: "ViewerPass12345!" },
        );
        await expectActionError(
          viewer.client,
          actions.approveAction,
          { id: pending.result.approvalId },
          403,
        );
      });
    },
  });

  registry.register({
    id: "T2-A9-03",
    tier: 2,
    area: "A9",
    features: ["F18", "A9"],
    requires: ["http"],
    status: "P2",
    title: "Double-Approval Fails With 409 CONFLICT and Executes Underlying Action Only Once",
    async run(harness) {
      await harness.withWorkspace({}, async (ctx) => {
        const { client, owner } = ctx;
        await client.action("workspace.app.enable", { appId: "support" });
        const actions = await resolvePhase2Actions(
          { ...ctx, harness },
          {
            setPolicy: {
              candidates: ["workspace.agent.setPolicy", "agents.policy.set"],
              description: "Risk-tier policy",
            },
            approveAction: {
              candidates: ["workspace.approval.approve", "workspace.approval.resolve", "approvals.approve"],
              description: "Approve action",
            },
          },
        );
        const agent = await registerActiveAgent(client, owner.userId, { slug: "double-approve" });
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
        const ticket = await client.action("support.ticket.create", { subject: "Once only" });
        const { mcp } = await issueAgentMcpClient(ctx, agent.agentId, ["support:write"]);
        const pending = await mcp.callMutationTool("support.note.create", {
          ticketId: ticket.id,
          body: "Single execution only",
        });

        const approvalId = pending.result.approvalId;
        await client.action(actions.approveAction, { id: approvalId });
        await expectActionError(
          client,
          actions.approveAction,
          { id: approvalId },
          409,
        );
        const notes = await client.action("support.note.list", { ticketId: ticket.id });
        const matches = (notes.rows ?? notes).filter((n) => n.body === "Single execution only");
        assert.equal(matches.length, 1);
      });
    },
  });

  registry.register({
    id: "T2-A9-04",
    tier: 2,
    area: "A9",
    features: ["F18", "A9"],
    requires: ["http"],
    status: "P2",
    title: "Approval When Target App Disabled or Record Version Stale Fails Cleanly (403/409)",
    async run(harness) {
      await harness.withWorkspace({}, async (ctx) => {
        const { client, owner } = ctx;
        await client.action("workspace.app.enable", { appId: "support" });
        const actions = await resolvePhase2Actions(
          { ...ctx, harness },
          {
            setPolicy: {
              candidates: ["workspace.agent.setPolicy", "agents.policy.set"],
              description: "Risk-tier policy",
            },
            approveAction: {
              candidates: ["workspace.approval.approve", "workspace.approval.resolve", "approvals.approve"],
              description: "Approve action",
            },
          },
        );
        const agent = await registerActiveAgent(client, owner.userId, { slug: "stale-approve" });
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
        const ticket = await client.action("support.ticket.create", { subject: "Stale before approve" });
        const { mcp } = await issueAgentMcpClient(ctx, agent.agentId, ["support:write"]);
        const pending = await mcp.callMutationTool("support.ticket.update", {
          id: ticket.id,
          expectedVersion: ticket.version,
          subject: "Updated via approval",
        });

        // Mutate record concurrently so expectedVersion becomes stale
        await client.action("support.ticket.update", {
          id: ticket.id,
          expectedVersion: ticket.version,
          subject: "Concurrent human update",
        });

        const res = await client.actionRaw(actions.approveAction, {
          id: pending.result.approvalId,
        });
        assert.equal(res.status, 409);
      });
    },
  });

  registry.register({
    id: "T2-A9-05",
    tier: 2,
    area: "A9",
    features: ["F18", "A9"],
    requires: ["http"],
    status: "P2",
    title: "Batch Approval With Mixed Valid & Stale Items Reports Deterministic Per-Item Outcomes",
    async run(harness) {
      await harness.withWorkspace({}, async (ctx) => {
        const { client, owner } = ctx;
        await client.action("workspace.app.enable", { appId: "support" });
        const actions = await resolvePhase2Actions(
          { ...ctx, harness },
          {
            setPolicy: {
              candidates: ["workspace.agent.setPolicy", "agents.policy.set"],
              description: "Risk-tier policy",
            },
            batchApprove: {
              candidates: ["workspace.approval.batchApprove", "workspace.approval.batchResolve", "approvals.batchApprove"],
              description: "Batch approval action",
            },
          },
        );
        const agent = await registerActiveAgent(client, owner.userId, { slug: "batch-mixed" });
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

        const t1 = await client.action("support.ticket.create", { subject: "Valid 1" });
        const t2 = await client.action("support.ticket.create", { subject: "Stale 2" });
        const { mcp } = await issueAgentMcpClient(ctx, agent.agentId, ["support:write"]);

        const p1 = await mcp.callMutationTool("support.note.create", { ticketId: t1.id, body: "Batch valid 1" });
        const p2 = await mcp.callMutationTool("support.ticket.update", {
          id: t2.id,
          expectedVersion: t2.version,
          subject: "Will conflict",
        });
        const p3 = await mcp.callMutationTool("support.note.create", { ticketId: t1.id, body: "Batch valid 3" });

        // Make p2 stale
        await client.action("support.ticket.update", {
          id: t2.id,
          expectedVersion: t2.version,
          subject: "Bumped version",
        });

        const batchRes = await client.actionRaw(actions.batchApprove, {
          ids: [p1.result.approvalId, p2.result.approvalId, p3.result.approvalId],
          note: "Mixed batch approval check",
        });
        assert.ok([200, 207].includes(batchRes.status), `Expected 200/207 batch outcome, got ${batchRes.status}: ${batchRes.text}`);

        const body = batchRes.json?.result ?? batchRes.json;
        assert.equal(body.approvedCount, 2, `Expected approvedCount=2, got ${JSON.stringify(body)}`);
        assert.equal(body.failedCount, 1, `Expected failedCount=1, got ${JSON.stringify(body)}`);
        assert.ok(Array.isArray(body.results) && body.results.length === 3);

        const r1 = body.results.find((r) => r.id === p1.result.approvalId);
        const r2 = body.results.find((r) => r.id === p2.result.approvalId);
        const r3 = body.results.find((r) => r.id === p3.result.approvalId);
        assert.equal(r1?.ok, true);
        assert.equal(r2?.ok, false);
        assert.equal(r2?.code, "CONFLICT");
        assert.equal(r3?.ok, true);

        // Verify valid items executed and stale item did not corrupt target ticket
        const notes = await client.action("support.note.list", { ticketId: t1.id });
        const noteBodies = (notes.rows ?? notes).map((n) => n.body);
        assert.ok(noteBodies.includes("Batch valid 1"), "Expected Batch valid 1 note to be created");
        assert.ok(noteBodies.includes("Batch valid 3"), "Expected Batch valid 3 note to be created");

        const t2Latest = await client.action("support.ticket.get", { id: t2.id });
        assert.equal(t2Latest.subject, "Bumped version", "Stale item must not overwrite concurrent update");
      });
    },
  });
}
