import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import {
  ActivityRecord,
  ActivityRevision,
  CompanyRecord,
  ContactDuplicates,
  ContactMerge,
  ContactRecord,
  CrmConfigurationState,
  CrmPipelinePreview,
  CrmPipelinePublication,
  CrmPipelineState,
  DealForecast,
  DealRecord,
  DealSearchPage,
  DealStageSummary,
  DealSavedView,
  ProjectRecord,
  RecordLink,
  ReminderPage,
  TimelinePage,
} from "@owneverything/contracts";
import { coreSchema, type Principal } from "@owneverything/core";
import {
  call,
  createMember,
  createTestPlatform,
  drainEvents,
  enableApps,
  expectActionError,
  skipWithoutDatabase,
} from "@owneverything/testing";
import { defaultPlugins } from "./platform.ts";

const skip = skipWithoutDatabase();
const today = new Date().toISOString().slice(0, 10);

async function workspace() {
  const test = await createTestPlatform({
    plugins: defaultPlugins,
    enableApps: ["crm", "support"],
  });
  const owner = await createMember(test.platform, test.organizationId, "owner", {
    name: "Example Owner",
  });
  const editor = await createMember(test.platform, test.organizationId, "editor", {
    name: "Example Editor",
  });
  const viewer = await createMember(test.platform, test.organizationId, "viewer");
  const run = call(test.platform, owner.principal);
  const company = CompanyRecord.parse(
    await run("crm.company.create", {
      name: "Example Pipeline Company",
      domain: "pipeline.example",
    }),
  );
  const contact = ContactRecord.parse(
    await run("crm.contact.create", {
      displayName: "Example Buyer",
      email: "buyer@pipeline.example",
      companyId: company.id,
    }),
  );
  const deal = (input: Record<string, unknown> = {}) =>
    run("crm.deal.create", {
      name: `Example deal ${randomUUID().slice(0, 6)}`,
      companyId: company.id,
      contactId: contact.id,
      valueMinor: 100000,
      currency: "USD",
      ...input,
    }).then((value) => DealRecord.parse(value));
  return { ...test, owner, editor, viewer, run, company, contact, deal };
}
const wonEvents = async (
  platform: Awaited<ReturnType<typeof workspace>>["platform"],
  organizationId: string,
  dealId: string,
) =>
  (
    await platform.db
      .select()
      .from(coreSchema.outbox)
      .where(
        and(
          eq(coreSchema.outbox.organizationId, organizationId),
          eq(coreSchema.outbox.aggregateId, dealId),
          eq(coreSchema.outbox.type, "crm.deal.won"),
        ),
      )
  ).length;
const pipeline = (stages: [string, string, number][]) => ({
  stages: [
    ...stages.map(([key, label, probability]) => ({
      key,
      label,
      probability,
      category: "open" as const,
    })),
    { key: "won", label: "Closed won", probability: 100, category: "won" as const },
    { key: "lost", label: "Closed lost", probability: 0, category: "lost" as const },
  ],
});

test(
  "pipeline publication validates stages, maps removed stages, audits and reverts without firing deal-won",
  skip,
  async () => {
    const w = await workspace();
    try {
      const state = CrmPipelineState.parse(await w.run("crm.pipeline.get", {}));
      assert.equal(state.configuration, null);
      assert.deepEqual(
        state.pipeline.stages.map((s) => s.key),
        ["discovery", "qualified", "proposal", "negotiation", "won", "lost"],
      );
      const inProposal = await w.deal({ stage: "proposal" });
      const won = await w.deal({ stage: "won" });
      assert.equal(won.stageCategory, "won");
      assert.equal(await wonEvents(w.platform, w.organizationId, won.id), 1);

      // A won stage must stay keyed "won"; editors cannot publish at all.
      await assert.rejects(
        w.run("crm.configuration.preview", {
          content: {
            stages: [
              { key: "intro", label: "Intro", probability: 10, category: "open" },
              { key: "closed", label: "Closed", probability: 100, category: "won" },
              { key: "lost", label: "Lost", probability: 0, category: "lost" },
            ],
          },
        }),
      );
      await expectActionError(
        call(w.platform, w.editor.principal)("crm.configuration.get", {}),
        "FORBIDDEN",
      );

      const next = pipeline([
        ["discovery", "Discovery", 10],
        ["demo", "Demo scheduled", 30],
        ["negotiation", "Negotiation", 70],
      ]);
      const preview = CrmPipelinePreview.parse(
        await w.run("crm.configuration.preview", { content: next }),
      );
      assert.deepEqual(
        preview.removedStages.map((s) => [s.key, s.dealCount]),
        [
          ["qualified", 0],
          ["proposal", 1],
        ],
      );
      assert.deepEqual(preview.unmappedKeys, ["proposal"]);
      await expectActionError(
        w.run("crm.configuration.publish", { content: next, expectedRevision: null }),
        "INVALID_INPUT",
        /proposal/,
      );
      await expectActionError(
        w.run("crm.configuration.publish", {
          content: next,
          expectedRevision: null,
          stageMapping: { proposal: "won" },
        }),
        "INVALID_INPUT",
        /open stage/,
      );
      const published = CrmPipelinePublication.parse(
        await w.run("crm.configuration.publish", {
          content: next,
          expectedRevision: null,
          stageMapping: { proposal: "demo" },
        }),
      );
      assert.equal(published.movedDeals, 1);
      assert.equal(published.revision.revision, 1);
      const moved = DealRecord.parse(await w.run("crm.deal.get", { id: inProposal.id }));
      assert.equal(moved.stageKey, "demo");
      assert.equal(moved.stage, "discovery");
      assert.equal(moved.version, inProposal.version + 1);
      // Removed original stages reject writes that name them.
      await expectActionError(w.deal({ stage: "proposal" }), "INVALID_INPUT", /not in the current pipeline/);
      // stageKey must agree with its compatibility family.
      await expectActionError(w.deal({ stageKey: "demo", stage: "qualified" }), "INVALID_INPUT");
      const demo = await w.deal({ stageKey: "demo", stage: "discovery" });
      assert.equal(demo.stageKey, "demo");

      await expectActionError(
        w.run("crm.configuration.publish", {
          content: next,
          expectedRevision: null,
        }),
        "CONFLICT",
      );
      const config = CrmConfigurationState.parse(await w.run("crm.configuration.get", {}));
      assert.equal(config.history.length, 1);
      assert.equal(config.current?.actor.id, w.owner.userId);
      // Reverting to the default needs a mapping for the added stage that holds deals.
      const original = CrmPipelinePublication.parse(
        await w.run("crm.configuration.publish", {
          content: pipeline([
            ["discovery", "Discovery", 10],
            ["qualified", "Qualified", 25],
            ["proposal", "Proposal", 50],
            ["negotiation", "Negotiation", 75],
          ]),
          expectedRevision: 1,
          stageMapping: { demo: "proposal" },
        }),
      );
      assert.equal(original.movedDeals, 2);
      await expectActionError(
        w.run("crm.configuration.revert", {
          revisionId: published.revision.id,
          expectedRevision: 2,
        }),
        "INVALID_INPUT",
        /proposal/,
      );
      const reverted = CrmPipelinePublication.parse(
        await w.run("crm.configuration.revert", {
          revisionId: published.revision.id,
          expectedRevision: 2,
          stageMapping: { proposal: "demo" },
        }),
      );
      assert.equal(reverted.revision.revision, 3);
      assert.deepEqual(reverted.revision.content, next);
      // Configuration never moved a deal into won: still exactly one handoff.
      assert.equal(await wonEvents(w.platform, w.organizationId, won.id), 1);
      for (const id of [inProposal.id, demo.id])
        assert.equal(await wonEvents(w.platform, w.organizationId, id), 0);
    } finally {
      await w.close();
    }
  },
);

test(
  "deal-won fires once on board moves, stale moves conflict and lost stages need a reason",
  skip,
  async () => {
    const w = await workspace();
    try {
      const deal = await w.deal({ stage: "qualified", ownerId: w.editor.userId });
      assert.equal(deal.ownerId, w.editor.userId);
      const move = ({ version, ...from }: z.infer<typeof DealRecord>, stageKey: string, extra = {}) =>
        w.run("crm.deal.update", {
          ...from,
          expectedVersion: version,
          stageKey,
          stage: stageKey,
          ...extra,
        });
      const negotiating = DealRecord.parse(await move(deal, "negotiation"));
      // A second board client still holds version 1.
      await expectActionError(move(deal, "proposal"), "CONFLICT");
      const won = DealRecord.parse(await move(negotiating, "won"));
      assert.equal(won.stageCategory, "won");
      // Moving won → won again (same stage, new version) does not fire again.
      DealRecord.parse(await move(won, "won", { name: "Renamed" }));
      assert.equal(await wonEvents(w.platform, w.organizationId, deal.id), 1);
      await drainEvents(w.platform);
      const projects = z
        .array(ProjectRecord)
        .parse(await w.run("projects.project.list", { sourceDealId: deal.id }));
      assert.equal(projects.length, 1);

      const other = await w.deal();
      await expectActionError(move(other, "lost"), "INVALID_INPUT", /reason/);
      const lost = DealRecord.parse(await move(other, "lost", { lostReason: "Chose another vendor" }));
      assert.equal(lost.lostReason, "Chose another vendor");
      assert.equal(lost.stageCategory, "lost");
      // Old callers that send only the original fields keep the new ones.
      const { version, ...fields } = lost;
      const legacy = DealRecord.parse(
        await w.run("crm.deal.update", {
          name: fields.name,
          companyId: fields.companyId,
          contactId: fields.contactId,
          valueMinor: 5,
          currency: "USD",
          stage: "lost",
          attributes: {},
          id: fields.id,
          expectedVersion: version,
        }),
      );
      assert.equal(legacy.lostReason, "Chose another vendor");
      await expectActionError(
        w.deal({ ownerId: randomUUID() }),
        "INVALID_INPUT",
        /member/,
      );
      await assert.rejects(w.deal({ probability: 101 }));
    } finally {
      await w.close();
    }
  },
);

test(
  "list filters, board totals by currency and the weighted forecast",
  skip,
  async () => {
    const w = await workspace();
    try {
      const month = today.slice(0, 7);
      const close = `${month}-15`;
      await w.deal({ stage: "proposal", valueMinor: 200000, expectedCloseDate: close, ownerId: w.owner.userId });
      await w.deal({ stage: "proposal", valueMinor: 100001, probability: 90, expectedCloseDate: close, ownerId: w.owner.userId });
      await w.deal({ stage: "proposal", valueMinor: 7000, currency: "EUR", ownerId: w.editor.userId });
      await w.deal({ stage: "won", valueMinor: 999 });
      const summary = DealStageSummary.parse(await w.run("crm.deal.summary", {}));
      const proposal = summary.totals.filter((t) => t.stageKey === "proposal");
      assert.deepEqual(
        proposal.map((t) => [t.currency, t.count, t.valueMinor, t.weightedMinor]),
        [
          ["EUR", 1, "7000", "3500"],
          ["USD", 2, "300001", "190001"],
        ],
      );
      const mine = DealSearchPage.parse(
        await w.run("crm.deal.search", { ownership: "mine", closeFrom: `${month}-01`, closeThrough: `${month}-28` }),
      );
      assert.equal(mine.rows.length, 2);
      assert.ok(mine.rows.every((row) => row.ownerName === "Example Owner"));
      const ranged = DealSearchPage.parse(
        await w.run("crm.deal.search", { currency: "USD", minValueMinor: 150000 }),
      );
      assert.equal(ranged.rows.length, 1);
      await expectActionError(
        w.run("crm.deal.search", { minValueMinor: 1 }),
        "INVALID_INPUT",
        /currency/,
      );
      const forecast = DealForecast.parse(
        await w.run("crm.deal.forecast", { fromMonth: month, months: 3 }),
      );
      assert.equal(forecast.basis, "configured-probability");
      const owner = forecast.byOwner.find((r) => r.ownerId === w.owner.userId && r.currency === "USD");
      assert.equal(owner?.weightedMinor, "190001");
      assert.deepEqual(
        forecast.byPeriod.map((r) => [r.period, r.currency, r.count]),
        [
          [month, "USD", 2],
          ["undated", "EUR", 1],
        ],
      );
      // Saved personal views store filters for their owner only.
      const view = DealSavedView.parse(
        await w.run("crm.dealView.create", {
          name: "My closing deals",
          layout: "board",
          filters: { ownership: "mine", closeFrom: `${month}-01` },
        }),
      );
      const viewer = call(w.platform, w.viewer.principal);
      assert.equal(z.array(DealSavedView).parse(await viewer("crm.dealView.list", {})).length, 0);
      await expectActionError(
        viewer("crm.dealView.update", {
          id: view.id,
          layout: view.layout,
          filters: view.filters,
          expectedVersion: view.version,
          name: "Taken",
        }),
        "CONFLICT",
      );
      const viewerView = DealSavedView.parse(
        await viewer("crm.dealView.create", { name: "Viewer view", filters: {} }),
      );
      assert.equal(viewerView.layout, "list");
    } finally {
      await w.close();
    }
  },
);

test(
  "activities follow record authority, keep author-only versions and surface reminders",
  skip,
  async () => {
    const w = await workspace();
    try {
      const deal = await w.deal();
      const subject = { type: "deal", id: deal.id };
      const editor = call(w.platform, w.editor.principal);
      const viewer = call(w.platform, w.viewer.principal);
      await expectActionError(
        viewer("crm.activity.create", { subject, content: { kind: "note", body: "Hello" } }),
        "FORBIDDEN",
      );
      const note = ActivityRecord.parse(
        await editor("crm.activity.create", {
          subject,
          content: { kind: "note", body: "**Kickoff** notes" },
        }),
      );
      assert.equal(note.authorName, "Example Editor");
      await expectActionError(
        w.run("crm.activity.update", {
          id: note.id,
          expectedVersion: 1,
          content: { kind: "note", body: "Owner rewrite" },
        }),
        "FORBIDDEN",
        /author/,
      );
      const edited = ActivityRecord.parse(
        await editor("crm.activity.update", {
          id: note.id,
          expectedVersion: 1,
          content: { kind: "note", body: "**Kickoff** notes, revised" },
        }),
      );
      assert.equal(edited.version, 2);
      await expectActionError(
        editor("crm.activity.update", {
          id: note.id,
          expectedVersion: 1,
          content: { kind: "note", body: "Stale" },
        }),
        "CONFLICT",
      );
      await expectActionError(
        editor("crm.activity.update", {
          id: note.id,
          expectedVersion: 2,
          content: { kind: "reminder", body: "x", dueDate: today },
        }),
        "INVALID_INPUT",
      );
      const revisions = z
        .array(ActivityRevision)
        .parse(await viewer("crm.activity.revisions", { id: note.id }));
      assert.deepEqual(
        revisions.map((r) => [r.version, r.content.kind === "note" && r.content.body]),
        [
          [2, "**Kickoff** notes, revised"],
          [1, "**Kickoff** notes"],
        ],
      );
      const call1 = ActivityRecord.parse(
        await editor("crm.activity.create", {
          subject,
          content: {
            kind: "call",
            body: "Discussed pricing",
            occurredAt: new Date(Date.now() - 3_600_000).toISOString(),
            durationMinutes: 30,
            participantIds: [w.contact.id],
            outcome: "Send proposal",
          },
        }),
      );
      assert.deepEqual(call1.participants, [{ id: w.contact.id, name: "Example Buyer" }]);
      await expectActionError(
        editor("crm.activity.create", {
          subject,
          content: {
            kind: "meeting",
            occurredAt: new Date().toISOString(),
            participantIds: [randomUUID()],
          },
        }),
        "INVALID_INPUT",
      );
      const reminder = ActivityRecord.parse(
        await w.run("crm.activity.create", {
          subject,
          content: {
            kind: "reminder",
            body: "Follow up on proposal",
            dueDate: today,
            assigneeId: w.editor.userId,
          },
        }),
      );
      const page = ReminderPage.parse(await editor("crm.reminder.list", {}));
      assert.deepEqual(page.rows.map((r) => [r.id, r.subjectName]), [[reminder.id, deal.name]]);
      assert.equal(ReminderPage.parse(await w.run("crm.reminder.list", {})).rows.length, 0);
      const done = ActivityRecord.parse(
        await editor("crm.activity.complete", {
          id: reminder.id,
          expectedVersion: reminder.version,
          completed: true,
        }),
      );
      assert.ok(done.completedAt);
      assert.equal(ReminderPage.parse(await editor("crm.reminder.list", {})).rows.length, 0);
      await expectActionError(
        viewer("crm.activity.complete", { id: reminder.id, expectedVersion: done.version, completed: false }),
        "FORBIDDEN",
      );
      // Agents have no activity access, even with the permissions.
      const agent: Principal = {
        organizationId: w.organizationId,
        actor: { kind: "agent", id: "example-agent" },
        permissions: w.owner.principal.permissions,
      };
      await expectActionError(
        call(w.platform, agent)("crm.activity.get", { id: note.id }),
        "FORBIDDEN",
      );
      await editor("crm.activity.delete", { id: note.id, expectedVersion: 2 });
      await expectActionError(viewer("crm.activity.get", { id: note.id }), "NOT_FOUND");
    } finally {
      await w.close();
    }
  },
);

test(
  "the timeline merges activities, created tickets and tasks and company changes, pages newest first and hides restricted details",
  skip,
  async () => {
    const w = await workspace();
    try {
      const deal = await w.deal();
      const subject = { type: "deal", id: deal.id };
      const project = ProjectRecord.parse(
        await w.run("projects.project.create", { name: "Example delivery", companyId: w.company.id }),
      );
      const ticketLink = RecordLink.parse(
        await w.run("crm.deal.createTicket", {
          dealId: deal.id,
          subject: "Confidential security review",
        }),
      );
      assert.equal(ticketLink.access, "visible");
      assert.equal(ticketLink.title, "Confidential security review");
      assert.equal(ticketLink.origin, "created");
      const taskLink = RecordLink.parse(
        await w.run("crm.deal.createTask", {
          dealId: deal.id,
          projectId: project.id,
          title: "Prepare the order form",
        }),
      );
      assert.equal(taskLink.target.module, "projects");
      await expectActionError(
        w.run("crm.link.create", { subject, target: ticketLink.target }),
        "CONFLICT",
      );
      for (let n = 0; n < 3; n++)
        await w.run("crm.activity.create", {
          subject,
          content: { kind: "note", body: `Note ${n}` },
        });
      const seen: string[] = [];
      let cursor: unknown;
      do {
        const page = TimelinePage.parse(
          await w.run("crm.timeline.list", { subject, limit: 2, ...(cursor ? { cursor } : {}) }),
        );
        assert.ok(page.entries.length <= 2);
        seen.push(...page.entries.map((e) => e.id));
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      assert.equal(seen.length, 5);
      assert.equal(new Set(seen).size, 5);
      const first = TimelinePage.parse(await w.run("crm.timeline.list", { subject }));
      const times = first.entries.map((e) => e.at);
      assert.deepEqual([...times].sort().reverse(), times);
      assert.equal(first.entries[0]?.kind, "activity");

      // A member without Support access sees that a ticket is linked, not what it is.
      const restricted = call(w.platform, {
        ...w.editor.principal,
        permissions: w.editor.principal.permissions.filter((p) => !p.startsWith("support:")),
      });
      const hidden = TimelinePage.parse(await restricted("crm.timeline.list", { subject }));
      const ticket = hidden.entries.find((e) => e.kind === "link" && e.link.target.module === "support");
      assert.ok(ticket && ticket.kind === "link");
      assert.equal(ticket.link.access, "restricted");
      assert.equal(ticket.link.title, null);
      assert.ok(!JSON.stringify(hidden).includes("Confidential security review"));
      await expectActionError(
        restricted("crm.deal.createTicket", { dealId: deal.id, subject: "Nope" }),
        "FORBIDDEN",
      );

      // Contact company switches are history on both companies and the contact.
      const other = CompanyRecord.parse(await w.run("crm.company.create", { name: "Example New Employer" }));
      const { version: contactVersion, ...contact } = ContactRecord.parse(
        await w.run("crm.contact.get", { id: w.contact.id }),
      );
      await w.run("crm.contact.update", {
        ...contact,
        expectedVersion: contactVersion,
        companyId: other.id,
      });
      const companyTimeline = TimelinePage.parse(
        await w.run("crm.timeline.list", { subject: { type: "company", id: other.id } }),
      );
      const change = companyTimeline.entries[0];
      assert.ok(change && change.kind === "company-change");
      assert.equal(change.fromCompanyName, "Example Pipeline Company");
      assert.equal(change.toCompanyName, "Example New Employer");
      // The original company timeline rolls up its deal's activities.
      const rollup = TimelinePage.parse(
        await w.run("crm.timeline.list", { subject: { type: "company", id: w.company.id } }),
      );
      assert.ok(rollup.entries.some((e) => e.kind === "activity" && e.activity.subject.id === deal.id));

      // Tenant isolation: another workspace cannot see this record's timeline or links.
      const foreign = await createMember(w.platform, randomUUID(), "owner");
      await enableApps(w.platform, foreign.principal.organizationId, ["crm"]);
      await expectActionError(
        call(w.platform, foreign.principal)("crm.timeline.list", { subject }),
        "NOT_FOUND",
      );
      await expectActionError(
        call(w.platform, foreign.principal)("crm.link.remove", { id: ticketLink.id }),
        "NOT_FOUND",
      );
      await w.run("crm.link.remove", { id: taskLink.id });
      const after = TimelinePage.parse(await w.run("crm.timeline.list", { subject }));
      assert.equal(after.entries.filter((e) => e.kind === "link").length, 1);
    } finally {
      await w.close();
    }
  },
);

test(
  "duplicate detection, profile fields and contact merge keep both IDs resolvable",
  skip,
  async () => {
    const w = await workspace();
    try {
      assert.equal(w.company.domain, "pipeline.example");
      await expectActionError(
        w.run("crm.company.create", {
          name: "Same domain",
          domain: "www.pipeline.example",
          onDuplicate: "reject",
        }),
        "CONFLICT",
        /domain/,
      );
      const twin = CompanyRecord.parse(
        await w.run("crm.company.create", {
          name: "Same domain, confirmed",
          domain: "pipeline.example",
          industry: "Software",
          sizeBand: "11-50",
          address: { city: "Example City", country: "Example Country" },
        }),
      );
      assert.equal(twin.address?.city, "Example City");
      // Omitted profile fields survive an update from an older caller.
      const renamed = CompanyRecord.parse(
        await w.run("crm.company.update", {
          id: twin.id,
          expectedVersion: twin.version,
          name: "Renamed twin",
          attributes: {},
        }),
      );
      assert.equal(renamed.industry, "Software");

      const second = ContactRecord.parse(
        await w.run("crm.contact.create", {
          displayName: "Example Buyer (personal)",
          email: "buyer.personal@example.test",
          additionalEmails: [{ address: "Alt.Buyer@Example.test", label: "alt" }],
          phones: [{ number: "+1 555 0100", label: "mobile" }],
          title: "Head of Operations",
        }),
      );
      await expectActionError(
        w.run("crm.contact.create", {
          displayName: "Duplicate",
          email: "alt.buyer@example.test",
          onDuplicate: "reject",
        }),
        "CONFLICT",
      );
      const dupes = ContactDuplicates.parse(
        await w.run("crm.contact.duplicates", { emails: ["BUYER@pipeline.example"] }),
      );
      assert.deepEqual(dupes.matches.map((m) => m.id), [w.contact.id]);

      const deal = await w.deal({ contactId: second.id, contactRoles: [{ contactId: second.id, role: "champion" }] });
      const note = ActivityRecord.parse(
        await w.run("crm.activity.create", {
          subject: { type: "contact", id: second.id },
          content: { kind: "note", body: "Prefers email" },
        }),
      );
      const target = ContactRecord.parse(await w.run("crm.contact.get", { id: w.contact.id }));
      await expectActionError(
        w.run("crm.contact.merge", {
          sourceId: second.id,
          sourceVersion: second.version + 1,
          targetId: target.id,
          targetVersion: target.version,
        }),
        "CONFLICT",
      );
      const merged = ContactMerge.parse(
        await w.run("crm.contact.merge", {
          sourceId: second.id,
          sourceVersion: second.version,
          targetId: target.id,
          targetVersion: target.version,
        }),
      );
      assert.equal(merged.movedDeals, 1);
      assert.equal(merged.source.mergedIntoId, target.id);
      assert.ok(merged.target.additionalEmails.some((e) => e.address === "alt.buyer@example.test"));
      const movedDeal = DealRecord.parse(await w.run("crm.deal.get", { id: deal.id }));
      assert.equal(movedDeal.contactId, target.id);
      assert.deepEqual(movedDeal.contactRoles, [{ contactId: target.id, role: "champion" }]);
      const { version: resolvedVersion, ...resolved } = ContactRecord.parse(
        await w.run("crm.contact.get", { id: second.id }),
      );
      assert.equal(resolved.mergedIntoId, target.id);
      const moved = TimelinePage.parse(
        await w.run("crm.timeline.list", { subject: { type: "contact", id: target.id } }),
      );
      assert.ok(moved.entries.some((e) => e.id === note.id));
      await expectActionError(
        w.run("crm.contact.update", { ...resolved, expectedVersion: resolvedVersion, title: "x" }),
        "CONFLICT",
        /merged/,
      );
      const duplicateCheck = ContactDuplicates.parse(
        await w.run("crm.contact.duplicates", { emails: ["buyer.personal@example.test"] }),
      );
      assert.deepEqual(duplicateCheck.matches.map((m) => m.id), [target.id]);
    } finally {
      await w.close();
    }
  },
);

test(
  "partial-patch updates on companies, contacts, deals and dealViews preserve omitted fields, emailKeys and history",
  skip,
  async () => {
    const w = await workspace();
    try {
      // Company partial patch
      const company = CompanyRecord.parse(
        await w.run("crm.company.create", {
          name: "Harbor Labs",
          domain: "harborlabs.example",
          industry: "Software",
          sizeBand: "51-200",
          address: { line1: "100 Main St", city: "Denver" },
        }),
      );
      const renamedCompany = CompanyRecord.parse(
        await w.run("crm.company.update", {
          id: company.id,
          expectedVersion: company.version,
          name: "Harbor Labs Inc",
        }),
      );
      assert.equal(renamedCompany.name, "Harbor Labs Inc");
      assert.equal(renamedCompany.domain, "harborlabs.example");
      assert.equal(renamedCompany.industry, "Software");
      assert.equal(renamedCompany.sizeBand, "51-200");
      assert.equal(renamedCompany.address?.line1, "100 Main St");
      const clearedCompany = CompanyRecord.parse(
        await w.run("crm.company.update", {
          id: company.id,
          expectedVersion: renamedCompany.version,
          domain: null,
          industry: null,
        }),
      );
      assert.equal(clearedCompany.domain, null);
      assert.equal(clearedCompany.industry, null);
      assert.equal(clearedCompany.sizeBand, "51-200");

      // Contact partial patch: preserves emailKeys and avoids spurious company history
      const contact = ContactRecord.parse(
        await w.run("crm.contact.create", {
          displayName: "Pat Rivera",
          email: "pat@harborlabs.example",
          companyId: company.id,
          title: "Director",
          additionalEmails: [{ address: "pat.alt@harborlabs.example", label: "alt" }],
          phones: [{ number: "+1 555-0100", label: "work" }],
        }),
      );
      const historyBefore = await w.platform.db.execute(
        sql`select id from crm_contact_company_history where organization_id = ${w.organizationId} and contact_id = ${contact.id}`,
      );
      const retitledContact = ContactRecord.parse(
        await w.run("crm.contact.update", {
          id: contact.id,
          expectedVersion: contact.version,
          title: "VP Engineering",
        }),
      );
      assert.equal(retitledContact.title, "VP Engineering");
      assert.equal(retitledContact.displayName, "Pat Rivera");
      assert.equal(retitledContact.email, "pat@harborlabs.example");
      assert.equal(retitledContact.companyId, company.id);
      assert.equal(retitledContact.additionalEmails.length, 1);
      assert.equal(retitledContact.phones.length, 1);
      const dupes = ContactDuplicates.parse(
        await w.run("crm.contact.duplicates", { emails: ["pat@harborlabs.example"] }),
      );
      assert.ok(dupes.matches.some((m) => m.id === contact.id));
      const historyAfter = await w.platform.db.execute(
        sql`select id from crm_contact_company_history where organization_id = ${w.organizationId} and contact_id = ${contact.id}`,
      );
      assert.equal([...historyAfter].length, [...historyBefore].length);
      const clearedContact = ContactRecord.parse(
        await w.run("crm.contact.update", {
          id: contact.id,
          expectedVersion: retitledContact.version,
          email: null,
          companyId: null,
        }),
      );
      assert.equal(clearedContact.email, null);
      assert.equal(clearedContact.companyId, null);
      const historyAfterClear = await w.platform.db.execute(
        sql`select id from crm_contact_company_history where organization_id = ${w.organizationId} and contact_id = ${contact.id}`,
      );
      assert.equal([...historyAfterClear].length, [...historyBefore].length + 1);

      // Deal partial patch: preserves omitted fields, roles, and handles stageKey-only transition
      const deal = await w.deal({
        name: "Enterprise Expansion",
        companyId: company.id,
        contactId: contact.id,
        valueMinor: 250000,
        currency: "EUR",
        stage: "proposal",
        ownerId: w.editor.userId,
        expectedCloseDate: "2026-12-31",
        probability: 65,
        source: "inbound",
        contactRoles: [{ contactId: contact.id, role: "champion" }],
      });
      const repricedDeal = DealRecord.parse(
        await w.run("crm.deal.update", {
          id: deal.id,
          expectedVersion: deal.version,
          valueMinor: 300000,
        }),
      );
      assert.equal(repricedDeal.valueMinor, 300000);
      assert.equal(repricedDeal.name, "Enterprise Expansion");
      assert.equal(repricedDeal.companyId, company.id);
      assert.equal(repricedDeal.contactId, contact.id);
      assert.equal(repricedDeal.currency, "EUR");
      assert.equal(repricedDeal.stage, "proposal");
      assert.equal(repricedDeal.stageKey, "proposal");
      assert.equal(repricedDeal.ownerId, w.editor.userId);
      assert.equal(repricedDeal.expectedCloseDate, "2026-12-31");
      assert.equal(repricedDeal.probability, 65);
      assert.equal(repricedDeal.source, "inbound");
      assert.deepEqual(repricedDeal.contactRoles, [
        { contactId: contact.id, role: "champion" },
      ]);
      const wonByKey = DealRecord.parse(
        await w.run("crm.deal.update", {
          id: deal.id,
          expectedVersion: repricedDeal.version,
          stageKey: "won",
        }),
      );
      assert.equal(wonByKey.stage, "won");
      assert.equal(wonByKey.stageKey, "won");
      assert.equal(await wonEvents(w.platform, w.organizationId, deal.id), 1);

      // DealView partial patch
      const view = DealSavedView.parse(
        await w.run("crm.dealView.create", {
          name: "Board View",
          layout: "board",
          filters: { ownership: "mine" },
        }),
      );
      const renamedView = DealSavedView.parse(
        await w.run("crm.dealView.update", {
          id: view.id,
          expectedVersion: view.version,
          name: "Board View Updated",
        }),
      );
      assert.equal(renamedView.name, "Board View Updated");
      assert.equal(renamedView.layout, "board");
      assert.equal(renamedView.filters.ownership, "mine");
    } finally {
      await w.close();
    }
  },
);
