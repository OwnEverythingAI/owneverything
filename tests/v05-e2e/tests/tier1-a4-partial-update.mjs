import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

export function registerTier1A4(registry) {
  registry.register({
    id: "T1-A4-01",
    tier: 1,
    area: "A4",
    features: ["F7", "A4"],
    requires: ["http"],
    status: "M0/M1",
    title: "projects.task.update Preserves Omitted Fields",
    async run(harness) {
      await harness.withWorkspace({}, async ({ client, owner }) => {
        const project = await client.action("projects.project.create", {
          name: `PartialProj ${randomUUID().slice(0, 6)}`,
          status: "active",
        });
        const label = await client.action("projects.label.create", {
          name: "Backend",
          color: "blue",
        });
        const task = await client.action("projects.task.create", {
          projectId: project.id,
          title: "Original task title",
          description: "Preserve this description",
          priority: "high",
          estimate: 5,
          dueDate: "2027-01-15",
          assigneeId: owner.userId,
          labelIds: [label.id],
        });

        const updated = await client.action("projects.task.update", {
          id: task.id,
          expectedVersion: task.version,
          status: "in_progress",
        });

        assert.equal(updated.version, task.version + 1);
        assert.equal(updated.status, "in_progress");
        assert.equal(updated.title, "Original task title");
        assert.equal(updated.description, "Preserve this description");
        assert.equal(updated.priority, "high");
        assert.equal(updated.estimate, 5);
        assert.equal(updated.dueDate, "2027-01-15");
        assert.equal(updated.assigneeId, owner.userId);
        assert.deepEqual(updated.labelIds, [label.id]);
      });
    },
  });

  registry.register({
    id: "T1-A4-02",
    tier: 1,
    area: "A4",
    features: ["F7", "A4"],
    requires: ["http"],
    status: "M0/M1",
    title: "support.ticket.update Preserves Omitted Fields & SLA",
    async run(harness) {
      await harness.withWorkspace({}, async ({ client, owner }) => {
        await client.action("workspace.app.enable", { appId: "crm" });
        await client.action("workspace.app.enable", { appId: "support" });

        const company = await client.action("crm.company.create", { name: "TicketCo" });
        const project = await client.action("projects.project.create", { name: "SupportLink" });

        const ticket = await client.action("support.ticket.create", {
          subject: "Initial subject",
          description: "Important customer issue details",
          companyId: company.id,
          projectId: project.id,
          assigneeId: owner.userId,
        });
        const prioritized = await client.action("support.ticket.update", {
          id: ticket.id,
          expectedVersion: ticket.version,
          priority: "high",
        });

        const updated = await client.action("support.ticket.update", {
          id: prioritized.id,
          expectedVersion: prioritized.version,
          subject: "Clarified subject",
        });

        assert.equal(updated.version, prioritized.version + 1);
        assert.equal(updated.subject, "Clarified subject");
        assert.equal(updated.description, "Important customer issue details");
        assert.equal(updated.companyId, company.id);
        assert.equal(updated.projectId, project.id);
        assert.equal(updated.assigneeId, owner.userId);
        assert.equal(updated.priority, "high");
        assert.equal(updated.queue, prioritized.queue);
        assert.equal(updated.status, prioritized.status);
      });
    },
  });

  registry.register({
    id: "T1-A4-03",
    tier: 1,
    area: "A4",
    features: ["F7", "A4"],
    requires: ["http"],
    status: "M0/M1",
    title: "crm.company.update & crm.contact.update Preserve Profile Fields",
    async run(harness) {
      await harness.withWorkspace({}, async ({ client }) => {
        await client.action("workspace.app.enable", { appId: "crm" });
        const company = await client.action("crm.company.create", {
          name: "Old Name",
          domain: "acme.example",
          industry: "Software",
          sizeBand: "51-200",
          address: {
            line1: "100 Main St",
            line2: "Suite 2",
            city: "Austin",
            region: "TX",
            postalCode: "78701",
            country: "US",
          },
        });

        const updatedCompany = await client.action("crm.company.update", {
          id: company.id,
          expectedVersion: company.version,
          name: "New Name",
        });
        assert.equal(updatedCompany.name, "New Name");
        assert.equal(updatedCompany.domain, "acme.example");
        assert.equal(updatedCompany.industry, "Software");
        assert.equal(updatedCompany.sizeBand, "51-200");
        assert.equal(updatedCompany.address?.city, "Austin");

        const contact = await client.action("crm.contact.create", {
          displayName: "Jane Old",
          email: "jane@acme.example",
          companyId: company.id,
          title: "VP Engineering",
          additionalEmails: [{ address: "jane.alt@acme.example", label: "alt" }],
          phones: [{ number: "+1 512-555-0100", label: "work" }],
        });
        const updatedContact = await client.action("crm.contact.update", {
          id: contact.id,
          expectedVersion: contact.version,
          displayName: "Jane New",
        });
        assert.equal(updatedContact.displayName, "Jane New");
        assert.equal(updatedContact.title, "VP Engineering");
        assert.equal(updatedContact.additionalEmails.length, 1);
        assert.equal(updatedContact.phones.length, 1);
      });
    },
  });

  registry.register({
    id: "T1-A4-04",
    tier: 1,
    area: "A4",
    features: ["F7", "A4"],
    requires: ["http"],
    status: "M0/M1",
    title: "crm.deal.update Preserves Stage, Probability, Source & ContactRoles",
    async run(harness) {
      await harness.withWorkspace({}, async ({ client }) => {
        await client.action("workspace.app.enable", { appId: "crm" });
        const company = await client.action("crm.company.create", { name: "DealCo" });
        const contact = await client.action("crm.contact.create", {
          displayName: "Champ",
          companyId: company.id,
        });
        const deal = await client.action("crm.deal.create", {
          name: "Enterprise License",
          companyId: company.id,
          contactId: contact.id,
          valueMinor: 100_000,
          currency: "USD",
          stage: "proposal",
          expectedCloseDate: "2027-06-30",
          probability: 65,
          source: "inbound",
          contactRoles: [{ contactId: contact.id, role: "champion" }],
        });

        const updated = await client.action("crm.deal.update", {
          id: deal.id,
          expectedVersion: deal.version,
          valueMinor: 150_000,
        });
        assert.equal(updated.valueMinor, 150_000);
        assert.equal(updated.stage, "proposal");
        assert.equal(updated.stageKey, deal.stageKey);
        assert.equal(updated.probability, 65);
        assert.equal(updated.source, "inbound");
        assert.equal(updated.expectedCloseDate, "2027-06-30");
        assert.deepEqual(updated.contactRoles, [{ contactId: contact.id, role: "champion" }]);
      });
    },
  });

  registry.register({
    id: "T1-A4-05",
    tier: 1,
    area: "A4",
    features: ["F7", "A4"],
    requires: ["http"],
    status: "M0/M1",
    title: "Explicit null Clears Nullable Fields Without Clobbering Siblings",
    async run(harness) {
      await harness.withWorkspace({}, async ({ client, owner }) => {
        await client.action("workspace.app.enable", { appId: "support" });
        const project = await client.action("projects.project.create", { name: "NullProj" });
        const task = await client.action("projects.task.create", {
          projectId: project.id,
          title: "Keep Title",
          description: "Keep Desc",
          assigneeId: owner.userId,
          dueDate: "2027-05-01",
        });

        const clearedTask = await client.action("projects.task.update", {
          id: task.id,
          expectedVersion: task.version,
          dueDate: null,
        });
        assert.equal(clearedTask.dueDate, null);
        assert.equal(clearedTask.assigneeId, owner.userId);
        assert.equal(clearedTask.title, "Keep Title");
        assert.equal(clearedTask.description, "Keep Desc");

        const ticket = await client.action("support.ticket.create", {
          subject: "Keep Subject",
          description: "Keep Ticket Desc",
          assigneeId: owner.userId,
        });
        const clearedTicket = await client.action("support.ticket.update", {
          id: ticket.id,
          expectedVersion: ticket.version,
          assigneeId: null,
        });
        assert.equal(clearedTicket.assigneeId, null);
        assert.equal(clearedTicket.subject, "Keep Subject");
        assert.equal(clearedTicket.description, "Keep Ticket Desc");
      });
    },
  });
}
