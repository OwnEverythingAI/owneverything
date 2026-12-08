import assert from "node:assert/strict";
import { expectActionError } from "./helpers.mjs";

export function registerTier2A4(registry) {
  registry.register({
    id: "T2-A4-01",
    tier: 2,
    area: "A4",
    features: ["F7", "A4"],
    requires: ["http"],
    status: "M0/M1",
    title: "Stale expectedVersion Returns 409 CONFLICT Across Projects, Support, CRM & Docs",
    async run(harness) {
      await harness.withWorkspace({}, async ({ client }) => {
        await client.action("workspace.app.enable", { appId: "crm" });
        await client.action("workspace.app.enable", { appId: "support" });

        const project = await client.action("projects.project.create", { name: "ConflictProj" });
        const task = await client.action("projects.task.create", {
          projectId: project.id,
          title: "Task v1",
        });
        await client.action("projects.task.update", {
          id: task.id,
          expectedVersion: task.version,
          title: "Task v2",
        });
        await expectActionError(
          client,
          "projects.task.update",
          { id: task.id, expectedVersion: task.version, title: "Task stale" },
          409,
        );

        const ticket = await client.action("support.ticket.create", { subject: "Ticket v1" });
        await client.action("support.ticket.update", {
          id: ticket.id,
          expectedVersion: ticket.version,
          subject: "Ticket v2",
        });
        await expectActionError(
          client,
          "support.ticket.update",
          { id: ticket.id, expectedVersion: ticket.version, subject: "Ticket stale" },
          409,
        );

        const company = await client.action("crm.company.create", { name: "ConflictCo" });
        const deal = await client.action("crm.deal.create", {
          name: "Deal v1",
          companyId: company.id,
          valueMinor: 1000,
          currency: "USD",
        });
        await client.action("crm.deal.update", {
          id: deal.id,
          expectedVersion: deal.version,
          valueMinor: 2000,
        });
        await expectActionError(
          client,
          "crm.deal.update",
          { id: deal.id, expectedVersion: deal.version, valueMinor: 3000 },
          409,
        );

        const space = await client.action("documents.space.create", {
          name: "ConflictSpace",
          visibility: "workspace",
        });
        const doc = await client.action("documents.document.create", {
          spaceId: space.id,
          title: "Doc v1",
          body: "v1",
        });
        await client.action("documents.document.update", {
          id: doc.id,
          expectedVersion: doc.version,
          title: "Doc v2",
        });
        await expectActionError(
          client,
          "documents.document.update",
          { id: doc.id, expectedVersion: doc.version, title: "Doc stale" },
          409,
        );
      });
    },
  });

  registry.register({
    id: "T2-A4-02",
    tier: 2,
    area: "A4",
    features: ["F7", "A4"],
    requires: ["http"],
    status: "M0/M1",
    title: "projects.project.update Rejects Second Key Change (keyEditable: false)",
    async run(harness) {
      await harness.withWorkspace({}, async ({ client }) => {
        const proj = await client.action("projects.project.create", {
          name: "Key Change Project",
          key: "KCP",
        });
        assert.equal(proj.keyEditable, true);

        const rekeyed = await client.action("projects.project.update", {
          id: proj.id,
          expectedVersion: proj.version,
          key: "KCPNEW",
        });
        assert.equal(rekeyed.key, "KCPNEW");
        assert.equal(rekeyed.keyEditable, false);

        await expectActionError(
          client,
          "projects.project.update",
          { id: rekeyed.id, expectedVersion: rekeyed.version, key: "KCP3" },
          400,
        );
      });
    },
  });

  registry.register({
    id: "T2-A4-03",
    tier: 2,
    area: "A4",
    features: ["F7", "A4"],
    requires: ["http"],
    status: "M0/M1",
    title: "projects.task.update Rejects Invalid Workflow Status and Parent/Blocker Cycles",
    async run(harness) {
      await harness.withWorkspace({}, async ({ client }) => {
        const proj = await client.action("projects.project.create", { name: "CycleProj" });
        const t1 = await client.action("projects.task.create", { projectId: proj.id, title: "T1" });
        const t2 = await client.action("projects.task.create", {
          projectId: proj.id,
          title: "T2",
          parentId: t1.id,
        });

        await expectActionError(
          client,
          "projects.task.update",
          { id: t1.id, expectedVersion: t1.version, status: "nonexistent_status" },
          400,
        );
        // Self-parent or cycle t1.parentId = t2.id
        await expectActionError(
          client,
          "projects.task.update",
          { id: t1.id, expectedVersion: t1.version, parentId: t2.id },
          400,
        );
      });
    },
  });

  registry.register({
    id: "T2-A4-04",
    tier: 2,
    area: "A4",
    features: ["F7", "A4"],
    requires: ["http"],
    status: "M0/M1",
    title: "support.ticket.update Rejects Status Change on Merged Ticket",
    async run(harness) {
      await harness.withWorkspace({}, async ({ client }) => {
        await client.action("workspace.app.enable", { appId: "support" });
        const source = await client.action("support.ticket.create", { subject: "Dup ticket" });
        const target = await client.action("support.ticket.create", { subject: "Main ticket" });

        const merged = await client.action("support.ticket.merge", {
          sourceId: source.id,
          sourceExpectedVersion: source.version,
          targetId: target.id,
          targetExpectedVersion: target.version,
        });
        assert.equal(merged.source.mergedIntoId, target.id);

        await expectActionError(
          client,
          "support.ticket.update",
          { id: merged.source.id, expectedVersion: merged.source.version, status: "open" },
          400,
          /Unmerge this ticket before changing its status/,
        );
      });
    },
  });

  registry.register({
    id: "T2-A4-05",
    tier: 2,
    area: "A4",
    features: ["F7", "A4"],
    requires: ["http"],
    status: "M0/M1",
    title: "Merged Contact Returns 409 CONFLICT & Lost Deal Without lostReason Fails Validation",
    async run(harness) {
      await harness.withWorkspace({}, async ({ client }) => {
        await client.action("workspace.app.enable", { appId: "crm" });
        const c1 = await client.action("crm.contact.create", { displayName: "Contact 1" });
        const c2 = await client.action("crm.contact.create", { displayName: "Contact 2" });
        const merged = await client.action("crm.contact.merge", {
          sourceId: c1.id,
          sourceVersion: c1.version,
          targetId: c2.id,
          targetVersion: c2.version,
        });
        const mergedSource = merged.source ?? (await client.action("crm.contact.get", { id: c1.id }));
        await expectActionError(
          client,
          "crm.contact.update",
          {
            id: c1.id,
            expectedVersion: mergedSource.version,
            displayName: "Should Fail",
          },
          409,
        );

        const company = await client.action("crm.company.create", { name: "LostDealCo" });
        const deal = await client.action("crm.deal.create", {
          name: "Lost Deal",
          companyId: company.id,
          valueMinor: 5000,
          currency: "USD",
          stage: "proposal",
        });
        await expectActionError(
          client,
          "crm.deal.update",
          { id: deal.id, expectedVersion: deal.version, stage: "lost" },
          400,
        );
      });
    },
  });
}
