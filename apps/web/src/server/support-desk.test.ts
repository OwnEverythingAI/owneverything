import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import {
  CannedReplyRecord,
  CompanyRecord,
  ConfigurationRevision,
  RenderedCannedReply,
  SupportDashboard,
  SupportDeskConfiguration,
  SupportDeskPreview,
  SupportDeskState,
  TicketMergeResult,
  TicketNote,
  TicketRecord,
  TicketRelations,
} from "@owneverything/contracts";
import { coreSchema } from "@owneverything/core";
import { setMembership } from "@owneverything/core/auth/admin";
import { serverPlugin as support } from "@owneverything/mod-support/server";
import { serverPlugin as crm } from "@owneverything/mod-crm/server";
import {
  call,
  createMember,
  createTestPlatform,
  expectActionError,
  servicePrincipal,
  skipWithoutDatabase,
  type Platform,
} from "@owneverything/testing";

type Desk = z.infer<typeof SupportDeskConfiguration>;
type Ticket = z.infer<typeof TicketRecord>;
const always = { start: "00:00", end: "24:00" };
const allWeek = {
  timeZone: "UTC",
  hours: {
    monday: always,
    tuesday: always,
    wednesday: always,
    thursday: always,
    friday: always,
    saturday: always,
    sunday: always,
  },
};
const billing = {
  statuses: [
    { key: "new_request", name: "New request", category: "new" },
    { key: "working", name: "Working", category: "open" },
    { key: "on_hold", name: "On hold", category: "pending" },
    { key: "done", name: "Done", category: "resolved" },
    { key: "closed", name: "Closed", category: "closed" },
  ],
  defaultStatus: "new_request",
  reopenStatus: "working",
};
async function deskOf(run: ReturnType<typeof call>) {
  return SupportDeskState.parse(await run("support.desk.get", {}));
}
async function publish(
  run: ReturnType<typeof call>,
  change: (desk: Desk) => Desk,
  statusMapping: unknown[] = [],
  key?: string,
) {
  const state = await deskOf(run);
  return ConfigurationRevision.parse(
    await run(
      "support.desk.publish",
      {
        content: change(state.configuration),
        expectedRevision: state.current?.revision ?? null,
        statusMapping,
      },
      key,
    ),
  );
}
/** A full update keeping the stored status; `status` in changes names a workflow key. */
const edit = (
  ticket: Ticket,
  changes: Partial<Ticket> = {},
) => ({
  id: ticket.id,
  expectedVersion: ticket.version,
  subject: ticket.subject,
  description: ticket.description,
  companyId: ticket.companyId,
  projectId: ticket.projectId,
  status: ticket.status,
  priority: ticket.priority,
  queue: ticket.queue,
  assigneeId: ticket.assigneeId,
  ...changes,
});
function events(platform: Platform, organizationId: string, type: string) {
  return platform.db
    .select()
    .from(coreSchema.outbox)
    .where(
      and(
        eq(coreSchema.outbox.organizationId, organizationId),
        eq(coreSchema.outbox.type, type),
      ),
    );
}

test(
  "queue workflows validate statuses, require mappings for removed statuses in use, and revert",
  skipWithoutDatabase(),
  async () => {
    const { platform, organizationId, close } = await createTestPlatform({
      plugins: [support],
      enableApps: ["support"],
    });
    try {
      const owner = await createMember(platform, organizationId, "owner");
      const editor = await createMember(platform, organizationId, "editor");
      const run = call(platform, owner.principal);
      const initial = await deskOf(run);
      assert.equal(initial.current, null);
      assert.deepEqual(
        initial.configuration.workflows.default.statuses.map((s) => s.key),
        ["open", "in_progress", "waiting", "resolved", "closed"],
      );
      const general = TicketRecord.parse(
        await run("support.ticket.create", { subject: "Default workflow" }),
      );
      assert.equal(general.status, "open");
      assert.equal(general.statusCategory, "open");
      await expectActionError(
        call(platform, editor.principal)("support.desk.publish", {
          content: initial.configuration,
          expectedRevision: null,
        }),
        "FORBIDDEN",
      );
      const first = await publish(run, (desk) => ({
        ...desk,
        workflows: {
          ...desk.workflows,
          queues: [{ queue: "Billing", workflow: billing as never }],
        },
      }));
      assert.equal(first.revision, 1);
      await expectActionError(
        run("support.ticket.update", edit(general, { queue: "Billing" })),
        "INVALID_INPUT",
        /not part of the Billing queue's workflow/,
      );
      let ticket = TicketRecord.parse(
        await run(
          "support.ticket.update",
          edit(general, { queue: "Billing", status: "on_hold" }),
        ),
      );
      assert.equal(ticket.statusCategory, "pending");
      const removed = (desk: Desk): Desk => ({
        ...desk,
        workflows: {
          ...desk.workflows,
          queues: [
            {
              queue: "Billing",
              workflow: {
                ...billing,
                statuses: billing.statuses.filter((s) => s.key !== "on_hold"),
              } as never,
            },
          ],
        },
      });
      const preview = SupportDeskPreview.parse(
        await run("support.desk.preview", {
          content: removed((await deskOf(run)).configuration),
        }),
      );
      assert.deepEqual(preview.unmapped, [
        { queue: "Billing", status: "on_hold", tickets: 1 },
      ]);
      await expectActionError(
        publish(run, removed),
        "INVALID_INPUT",
        /Billing · on_hold \(1\)/,
      );
      await expectActionError(
        publish(run, removed, [
          { queue: "Billing", from: "on_hold", to: "missing" },
        ]),
        "INVALID_INPUT",
      );
      const mapping = [{ queue: "Billing", from: "on_hold", to: "working" }];
      const key = randomUUID();
      const second = await publish(run, removed, mapping, key);
      assert.equal(second.revision, 2);
      // Retrying the publication replays its receipt.
      assert.deepEqual(
        ConfigurationRevision.parse(
          await run(
            "support.desk.publish",
            {
              content: removed(SupportDeskConfiguration.parse(first.content)),
              expectedRevision: 1,
              statusMapping: mapping,
            },
            key,
          ),
        ),
        second,
      );
      ticket = TicketRecord.parse(
        await run("support.ticket.get", { id: ticket.id }),
      );
      assert.equal(ticket.status, "working");
      assert.equal(ticket.statusCategory, "open");
      assert.equal(ticket.version, 3);
      assert.equal(
        (await events(platform, organizationId, "support.ticket.changed"))
          .length,
        2,
      );
      await expectActionError(
        run("support.desk.revert", {
          revisionId: first.id,
          expectedRevision: 1,
        }),
        "CONFLICT",
      );
      const reverted = ConfigurationRevision.parse(
        await run("support.desk.revert", {
          revisionId: first.id,
          expectedRevision: 2,
        }),
      );
      assert.equal(reverted.revision, 3);
      assert.deepEqual(reverted.content, first.content);
      // Retired default statuses in other queues are still rejected for new edits.
      await expectActionError(
        run(
          "support.ticket.update",
          edit(ticket, { status: "in_progress" }),
        ),
        "INVALID_INPUT",
      );
    } finally {
      await close();
    }
  },
);

test(
  "SLA due times follow policies, priority changes, pending pauses, and breaches are recorded once",
  skipWithoutDatabase(),
  async () => {
    const { platform, organizationId, close } = await createTestPlatform({
      plugins: [support],
      enableApps: ["support"],
    });
    try {
      const owner = await createMember(platform, organizationId, "owner");
      const run = call(platform, owner.principal);
      await publish(run, (desk) => ({
        ...desk,
        calendar: allWeek as never,
        slaPolicies: [
          {
            queue: null,
            priority: "urgent",
            firstResponseMinutes: 30,
            resolutionMinutes: 240,
          },
          {
            queue: "General",
            priority: null,
            firstResponseMinutes: 60,
            resolutionMinutes: 480,
          },
        ],
      }));
      const ticket = TicketRecord.parse(
        await run("support.ticket.create", { subject: "Clock starts" }),
      );
      const plus = (minutes: number, from = ticket.createdAt) =>
        new Date(new Date(from).getTime() + minutes * 60_000).toISOString();
      assert.equal(ticket.sla.policy?.firstResponseMinutes, 60);
      assert.ok(ticket.sla.policy?.configuration);
      assert.equal(ticket.sla.firstResponseDueAt, plus(60));
      assert.equal(ticket.sla.resolutionDueAt, plus(480));
      let urgent = TicketRecord.parse(
        await run("support.ticket.update", edit(ticket, { priority: "urgent" })),
      );
      assert.equal(urgent.sla.firstResponseDueAt, plus(30));
      assert.equal(urgent.sla.resolutionDueAt, plus(240));
      urgent = TicketRecord.parse(
        await run("support.ticket.update", edit(urgent, { status: "waiting" })),
      );
      assert.ok(urgent.sla.pausedAt);
      // Hold the pause for ten minutes of (always-open) business time.
      await platform.db.execute(
        sql`update support_tickets set sla_paused_at = ${plus(-10, new Date().toISOString())} where organization_id = ${organizationId} and id = ${urgent.id}`,
      );
      urgent = TicketRecord.parse(
        await run(
          "support.ticket.update",
          edit(urgent, { status: "in_progress" }),
        ),
      );
      assert.equal(urgent.sla.pausedAt, null);
      assert.ok(urgent.sla.pausedMinutes >= 10 && urgent.sla.pausedMinutes <= 11);
      assert.equal(
        urgent.sla.resolutionDueAt,
        plus(240 + urgent.sla.pausedMinutes),
      );
      const responded = TicketRecord.parse(
        await run("support.ticket.create", { subject: "Answered" }),
      );
      const answered = TicketRecord.parse(
        await run("support.ticket.recordReply", {
          id: responded.id,
          expectedVersion: responded.version,
          direction: "agent",
        }),
      );
      assert.ok(answered.sla.firstRespondedAt);
      const paused = TicketRecord.parse(
        await run("support.ticket.create", { subject: "Paused" }),
      );
      await run("support.ticket.update", edit(paused, { status: "waiting" }));
      // Every due time is now in the past.
      await platform.db.execute(
        sql`update support_tickets set first_response_due_at = ${plus(-5, new Date().toISOString())}, resolution_due_at = ${plus(-1, new Date().toISOString())} where organization_id = ${organizationId}`,
      );
      const listed = z
        .array(TicketRecord)
        .parse(await run("support.ticket.list", { sla: "breached" }));
      assert.deepEqual(
        listed.map((t) => t.id).sort(),
        [urgent.id, responded.id].sort(),
      );
      const first = await platform.jobs.runDue(organizationId);
      assert.deepEqual(first, ["support.sla.sweep"]);
      const breaches = await events(platform, organizationId, "support.sla.breached");
      assert.deepEqual(
        breaches
          .map((e) => `${e.aggregateId}:${(e.payload as { target: string }).target}`)
          .sort(),
        [
          `${urgent.id}:first_response`,
          `${urgent.id}:resolution`,
          `${responded.id}:resolution`,
        ].sort(),
      );
      assert.deepEqual(Object.keys(breaches[0]!.payload as object).sort(), [
        "breachedAt",
        "dueAt",
        "priority",
        "queue",
        "target",
        "ticketId",
      ]);
      // A second sweep, by the scheduler or a retry, records nothing new.
      await call(
        platform,
        servicePrincipal(organizationId, ["support:sla"]),
      )("support.sla.sweep", {});
      assert.deepEqual(
        await platform.jobs.runDue(
          organizationId,
          new Date(Date.now() + 120_000),
        ),
        ["support.sla.sweep"],
      );
      assert.equal(
        (await events(platform, organizationId, "support.sla.breached")).length,
        3,
      );
      const stored = TicketRecord.parse(
        await run("support.ticket.get", { id: urgent.id }),
      );
      assert.ok(stored.sla.firstResponseBreachedAt);
      assert.ok(stored.sla.resolutionBreachedAt);
      await expectActionError(
        run("support.sla.sweep", {}),
        "FORBIDDEN",
      );
      const dashboard = SupportDashboard.parse(
        await run("support.dashboard.get", {}),
      );
      assert.deepEqual(dashboard.queues.map((q) => q.queue), ["General"]);
      assert.deepEqual(dashboard.queues[0]!.sla, {
        breached: 2,
        due_soon: 0,
        on_track: 0,
        paused: 1,
        none: 0,
      });
      assert.equal(dashboard.queues[0]!.categories.pending, 1);
      const other = await createTestPlatform({ plugins: [support], enableApps: ["support"] });
      try {
        const outsider = await createMember(
          other.platform,
          other.organizationId,
          "owner",
        );
        const theirs = call(other.platform, outsider.principal);
        assert.deepEqual(
          SupportDashboard.parse(await theirs("support.dashboard.get", {}))
            .queues,
          [],
        );
        await expectActionError(
          theirs("support.ticket.get", { id: urgent.id }),
          "NOT_FOUND",
        );
      } finally {
        await other.close();
      }
    } finally {
      await close();
    }
  },
);

test(
  "round-robin assignment rotates per queue, skips removed members and keeps requested assignees",
  skipWithoutDatabase(),
  async () => {
    const { platform, organizationId, close } = await createTestPlatform({
      plugins: [support],
      enableApps: ["support"],
    });
    try {
      const owner = await createMember(platform, organizationId, "owner");
      const [a, b, c] = [
        await createMember(platform, organizationId, "editor"),
        await createMember(platform, organizationId, "editor"),
        await createMember(platform, organizationId, "editor"),
      ];
      const run = call(platform, owner.principal);
      await publish(run, (desk) => ({
        ...desk,
        assignmentRules: [
          {
            kind: "round_robin",
            queue: "General",
            memberIds: [a!.userId, b!.userId, c!.userId],
          },
        ],
      }));
      const create = async (input = {}) =>
        TicketRecord.parse(
          await run("support.ticket.create", { subject: "Rotate", ...input }),
        );
      const order: (string | null)[] = [];
      for (let n = 0; n < 4; n++) order.push((await create()).assigneeId);
      assert.deepEqual(order, [a!.userId, b!.userId, c!.userId, a!.userId]);
      const requested = await create({ assigneeId: c!.userId });
      assert.equal(requested.assigneeId, c!.userId);
      assert.equal(requested.policy.assignment.rule, "requested");
      await setMembership(platform.db, organizationId, b!.userId, null);
      const skipped = await create();
      assert.equal(skipped.assigneeId, c!.userId);
      assert.equal(skipped.policy.assignment.rule, "round_robin");
      assert.equal((await create()).assigneeId, a!.userId);
      await publish(run, (desk) => ({
        ...desk,
        assignmentRules: [
          { kind: "fixed", queue: null, assigneeId: b!.userId },
        ],
      }));
      const fixed = await create();
      assert.equal(fixed.assigneeId, null);
      assert.equal(fixed.policy.assignment.rule, "none");
    } finally {
      await close();
    }
  },
);

test(
  "canned replies fill placeholders, stay author-editable only, and are workspace scoped",
  skipWithoutDatabase(),
  async () => {
    const { platform, organizationId, close } = await createTestPlatform({
      plugins: [crm, support],
      enableApps: ["crm", "support"],
    });
    try {
      const author = await createMember(platform, organizationId, "editor", {
        name: "Alex Morgan",
      });
      const colleague = await createMember(platform, organizationId, "editor");
      const write = call(platform, author.principal);
      const company = CompanyRecord.parse(
        await write("crm.company.create", { name: "Forma Studio" }),
      );
      const ticket = TicketRecord.parse(
        await write("support.ticket.create", {
          subject: "Import stops",
          companyId: company.id,
        }),
      );
      const reply = CannedReplyRecord.parse(
        await write("support.cannedReply.create", {
          title: "Acknowledge",
          body: "Hi {{customer}}, thanks for reporting “{{ticket}}”. — {{agent}}",
        }),
      );
      assert.deepEqual(
        RenderedCannedReply.parse(
          await write("support.cannedReply.render", {
            id: reply.id,
            ticketId: ticket.id,
          }),
        ),
        {
          body: "Hi Forma Studio, thanks for reporting “Import stops”. — Alex Morgan",
          missing: [],
        },
      );
      const limited = call(platform, {
        ...colleague.principal,
        permissions: ["support:read"],
      });
      assert.deepEqual(
        RenderedCannedReply.parse(
          await limited("support.cannedReply.render", {
            id: reply.id,
            ticketId: ticket.id,
          }),
        ).missing,
        ["customer"],
      );
      const service = call(
        platform,
        servicePrincipal(organizationId, ["support:read", "support:write"]),
      );
      assert.deepEqual(
        RenderedCannedReply.parse(
          await service("support.cannedReply.render", { id: reply.id }),
        ).missing,
        ["customer", "ticket", "agent"],
      );
      await expectActionError(
        service("support.cannedReply.create", { title: "x", body: "y" }),
        "FORBIDDEN",
      );
      const update = {
        id: reply.id,
        expectedVersion: 1,
        title: "Acknowledge receipt",
        body: reply.body,
      };
      await expectActionError(
        call(platform, colleague.principal)("support.cannedReply.update", update),
        "FORBIDDEN",
        /Only the author/,
      );
      const edited = CannedReplyRecord.parse(
        await write("support.cannedReply.update", update),
      );
      assert.equal(edited.version, 2);
      await expectActionError(
        write("support.cannedReply.update", update),
        "CONFLICT",
      );
      await write("support.cannedReply.update", {
        ...update,
        expectedVersion: 2,
        archived: true,
      });
      assert.deepEqual(
        await call(platform, colleague.principal)("support.cannedReply.list", {
          includeArchived: true,
        }),
        [],
      );
      assert.equal(
        z
          .array(CannedReplyRecord)
          .parse(
            await write("support.cannedReply.list", { includeArchived: true }),
          ).length,
        1,
      );
      await expectActionError(
        call(platform, colleague.principal)("support.cannedReply.render", {
          id: reply.id,
        }),
        "NOT_FOUND",
      );
      await setMembership(platform.db, organizationId, author.userId, null);
      await expectActionError(
        write("support.cannedReply.update", { ...update, expectedVersion: 3 }),
        "FORBIDDEN",
      );
      const other = await createTestPlatform({ plugins: [crm, support], enableApps: ["crm", "support"] });
      try {
        const outsider = await createMember(
          other.platform,
          other.organizationId,
          "editor",
        );
        await expectActionError(
          call(other.platform, outsider.principal)(
            "support.cannedReply.render",
            { id: reply.id },
          ),
          "NOT_FOUND",
        );
      } finally {
        await other.close();
      }
    } finally {
      await close();
    }
  },
);

test(
  "merging is atomic, retry-safe and reversible; related links are symmetric; customer replies reopen",
  skipWithoutDatabase(),
  async () => {
    const { platform, organizationId, close } = await createTestPlatform({
      plugins: [support],
      enableApps: ["support"],
    });
    try {
      const editor = await createMember(platform, organizationId, "editor");
      const run = call(platform, editor.principal);
      const create = async (subject: string) =>
        TicketRecord.parse(await run("support.ticket.create", { subject }));
      const target = await create("Original report");
      let source = await create("Duplicate report");
      source = TicketRecord.parse(
        await run("support.ticket.update", edit(source, { status: "waiting" })),
      );
      const third = await create("Unrelated");
      const input = {
        sourceId: source.id,
        sourceExpectedVersion: source.version,
        targetId: target.id,
        targetExpectedVersion: target.version,
      };
      await expectActionError(
        run("support.ticket.merge", { ...input, targetExpectedVersion: 9 }),
        "CONFLICT",
      );
      assert.equal(
        TicketRecord.parse(await run("support.ticket.get", { id: source.id }))
          .version,
        source.version,
      );
      const key = randomUUID();
      const merged = TicketMergeResult.parse(
        await run("support.ticket.merge", input, key),
      );
      assert.equal(merged.source.status, "closed");
      assert.equal(merged.source.statusCategory, "closed");
      assert.equal(merged.source.mergedIntoId, target.id);
      assert.ok(merged.source.sla.resolvedAt);
      assert.deepEqual(
        TicketMergeResult.parse(await run("support.ticket.merge", input, key)),
        merged,
      );
      const notes = async (id: string) =>
        z
          .array(TicketNote)
          .parse(await run("support.note.list", { ticketId: id }));
      assert.equal((await notes(target.id)).length, 1);
      assert.match((await notes(target.id))[0]!.body, /Duplicate report/);
      assert.equal((await notes(source.id)).length, 1);
      assert.equal(
        (await events(platform, organizationId, "support.ticket.merged")).length,
        1,
      );
      const relations = TicketRelations.parse(
        await run("support.ticket.relations", { id: target.id }),
      );
      assert.deepEqual(
        relations.merged.map((t) => t.id),
        [source.id],
      );
      await expectActionError(
        run("support.ticket.merge", {
          sourceId: third.id,
          sourceExpectedVersion: third.version,
          targetId: source.id,
          targetExpectedVersion: merged.source.version,
        }),
        "INVALID_INPUT",
        /not itself merged/,
      );
      await expectActionError(
        run(
          "support.ticket.update",
          edit(merged.source, { status: "open" }),
        ),
        "INVALID_INPUT",
        /Unmerge/,
      );
      const unmerged = TicketMergeResult.parse(
        await run("support.ticket.unmerge", {
          id: source.id,
          expectedVersion: merged.source.version,
        }),
      );
      assert.equal(unmerged.source.status, "waiting");
      assert.equal(unmerged.source.mergedIntoId, null);
      assert.equal((await notes(target.id)).length, 2);
      // Related links are symmetric and idempotent.
      await run("support.ticket.relate", { id: target.id, relatedId: third.id });
      await run("support.ticket.relate", { id: third.id, relatedId: target.id });
      assert.deepEqual(
        TicketRelations.parse(
          await run("support.ticket.relations", { id: third.id }),
        ).related.map((t) => t.id),
        [target.id],
      );
      assert.equal(
        (await events(platform, organizationId, "support.relation.changed"))
          .length,
        1,
      );
      await run("support.ticket.unrelate", { id: third.id, relatedId: target.id });
      assert.deepEqual(
        TicketRelations.parse(
          await run("support.ticket.relations", { id: target.id }),
        ).related,
        [],
      );
      // A recorded customer reply on a pending ticket applies the reopen rule.
      const reopened = TicketRecord.parse(
        await run("support.ticket.recordReply", {
          id: source.id,
          expectedVersion: unmerged.source.version,
          direction: "customer",
        }),
      );
      assert.equal(reopened.status, "open");
      assert.equal(reopened.sla.pausedAt, null);
      // Bulk edits stay atomic: one status outside a queue's workflow rolls back all.
      const other = await create("Other queue");
      await run("support.ticket.update", edit(other, { queue: "Billing" }));
      const owner = await createMember(platform, organizationId, "owner");
      await publish(call(platform, owner.principal), (desk) => ({
        ...desk,
        workflows: {
          ...desk.workflows,
          queues: [{ queue: "Billing", workflow: billing as never }],
        },
      }), [{ queue: "Billing", from: "open", to: "new_request" }]);
      const fresh = z
        .array(TicketRecord)
        .parse(await run("support.ticket.list", { limit: 100 }));
      await expectActionError(
        run("support.ticket.bulkUpdate", {
          tickets: fresh
            .filter((t) => [third.id, other.id].includes(t.id))
            .map((t) => ({ id: t.id, expectedVersion: t.version })),
          changes: { status: "in_progress" },
        }),
        "INVALID_INPUT",
      );
      assert.equal(
        TicketRecord.parse(await run("support.ticket.get", { id: third.id }))
          .status,
        "open",
      );
      // Another workspace cannot merge, relate or read these tickets.
      const outside = await createTestPlatform({ plugins: [support], enableApps: ["support"] });
      try {
        const stranger = await createMember(
          outside.platform,
          outside.organizationId,
          "editor",
        );
        const theirs = call(outside.platform, stranger.principal);
        await expectActionError(
          theirs("support.ticket.relations", { id: target.id }),
          "NOT_FOUND",
        );
        await expectActionError(
          theirs("support.ticket.merge", input),
          "CONFLICT",
        );
      } finally {
        await outside.close();
      }
    } finally {
      await close();
    }
  },
);

test(
  "ticket status uses workflow status keys directly alongside statusCategory",
  skipWithoutDatabase(),
  async () => {
    const { platform, organizationId, close } = await createTestPlatform({
      plugins: [support],
      enableApps: ["support"],
    });
    try {
      const owner = await createMember(platform, organizationId, "owner");
      const run = call(platform, owner.principal);
      await publish(run, (desk) => ({
        ...desk,
        workflows: {
          ...desk.workflows,
          queues: [{ queue: "Billing", workflow: billing as never }],
        },
      }));
      const created = TicketRecord.parse(
        await run("support.ticket.create", { subject: "Workflow check" }),
      );
      assert.deepEqual(
        [created.status, created.statusCategory],
        ["open", "open"],
      );
      await expectActionError(
        run("support.ticket.update", edit(created, { queue: "Billing" })),
        "INVALID_INPUT",
        /Billing queue's workflow/,
      );
      let ticket = TicketRecord.parse(
        await run(
          "support.ticket.update",
          edit(created, { queue: "Billing", status: "new_request" }),
        ),
      );
      assert.deepEqual(
        [ticket.status, ticket.statusCategory],
        ["new_request", "new"],
      );
      ticket = TicketRecord.parse(
        await run("support.ticket.update", edit(ticket, { status: "on_hold" })),
      );
      assert.deepEqual(
        [ticket.status, ticket.statusCategory],
        ["on_hold", "pending"],
      );
      ticket = TicketRecord.parse(
        await run(
          "support.ticket.update",
          edit(ticket, { status: "working", priority: "high" }),
        ),
      );
      assert.deepEqual(
        [ticket.status, ticket.statusCategory, ticket.priority],
        ["working", "open", "high"],
      );
      await expectActionError(
        run("support.ticket.update", edit(ticket, { status: "waiting" })),
        "INVALID_INPUT",
        /Billing queue's workflow/,
      );
      ticket = TicketRecord.parse(
        await run("support.ticket.update", edit(ticket, { status: "done" })),
      );
      assert.deepEqual(
        [ticket.status, ticket.statusCategory],
        ["done", "resolved"],
      );
      const other = TicketRecord.parse(
        await run("support.ticket.create", { subject: "Still open" }),
      );
      const ids = async (filters: Record<string, unknown>) =>
        z
          .array(TicketRecord)
          .parse(await run("support.ticket.list", { limit: 100, ...filters }))
          .map((t) => t.id)
          .sort();
      assert.deepEqual(await ids({ statusCategory: "resolved" }), [ticket.id]);
      assert.deepEqual(await ids({ status: "done" }), [ticket.id]);
      assert.deepEqual(await ids({ status: "resolved" }), []);
      assert.deepEqual(await ids({ status: "open" }), [other.id]);
      const [bulk] = z.array(TicketRecord).parse(
        await run("support.ticket.bulkUpdate", {
          tickets: [{ id: ticket.id, expectedVersion: ticket.version }],
          changes: { status: "on_hold" },
        }),
      );
      assert.deepEqual([bulk!.status, bulk!.statusCategory], ["on_hold", "pending"]);
      void organizationId;
    } finally {
      await close();
    }
  },
);

test(
  "support.ticket.update and support.cannedReply.update preserve omitted fields and validate cross-field links",
  skipWithoutDatabase(),
  async () => {
    const { serverPlugin: projects } = await import("@owneverything/mod-projects/server");
    const { platform, organizationId, close } = await createTestPlatform({
      plugins: [crm, projects, support],
      enableApps: ["crm", "support"],
    });
    try {
      const owner = await createMember(platform, organizationId, "owner");
      const editor = await createMember(platform, organizationId, "editor");
      const run = call(platform, owner.principal);
      const companyA = CompanyRecord.parse(
        await run("crm.company.create", { name: "Acme Support" }),
      );
      const companyB = CompanyRecord.parse(
        await run("crm.company.create", { name: "Beta Support" }),
      );
      const projectA1 = z.object({ id: z.uuid() }).parse(
        await run("projects.project.create", {
          name: "Acme Rollout 1",
          companyId: companyA.id,
        }),
      );
      const projectA2 = z.object({ id: z.uuid() }).parse(
        await run("projects.project.create", {
          name: "Acme Rollout 2",
          companyId: companyA.id,
        }),
      );
      const created = TicketRecord.parse(
        await run("support.ticket.create", {
          subject: "Export failing",
          description: "Detailed customer steps",
          companyId: companyA.id,
          projectId: projectA1.id,
          assigneeId: editor.userId,
        }),
      );
      // Partial priority update preserves subject, description, links, queue, status, assigneeId
      const urgent = TicketRecord.parse(
        await run("support.ticket.update", {
          id: created.id,
          expectedVersion: created.version,
          priority: "urgent",
        }),
      );
      assert.equal(urgent.priority, "urgent");
      assert.equal(urgent.subject, "Export failing");
      assert.equal(urgent.description, "Detailed customer steps");
      assert.equal(urgent.companyId, companyA.id);
      assert.equal(urgent.projectId, projectA1.id);
      assert.equal(urgent.assigneeId, editor.userId);
      assert.equal(urgent.queue, created.queue);
      assert.equal(urgent.status, created.status);

      // Update projectId without passing companyId succeeds when project belongs to current.companyId
      const movedProject = TicketRecord.parse(
        await run("support.ticket.update", {
          id: created.id,
          expectedVersion: urgent.version,
          projectId: projectA2.id,
        }),
      );
      assert.equal(movedProject.projectId, projectA2.id);
      assert.equal(movedProject.companyId, companyA.id);

      // Changing companyId to mismatch current.projectId without clearing projectId fails
      await expectActionError(
        run("support.ticket.update", {
          id: created.id,
          expectedVersion: movedProject.version,
          companyId: companyB.id,
        }),
        "INVALID_INPUT",
        /project's company/,
      );
      await expectActionError(
        run("support.ticket.update", {
          id: created.id,
          expectedVersion: movedProject.version,
          companyId: null,
        }),
        "INVALID_INPUT",
        /project's company/,
      );

      // Explicit null clears nullable fields
      const cleared = TicketRecord.parse(
        await run("support.ticket.update", {
          id: created.id,
          expectedVersion: movedProject.version,
          projectId: null,
          companyId: null,
          assigneeId: null,
        }),
      );
      assert.equal(cleared.projectId, null);
      assert.equal(cleared.companyId, null);
      assert.equal(cleared.assigneeId, null);
      assert.equal(cleared.subject, "Export failing");
      assert.equal(cleared.description, "Detailed customer steps");

      // Canned reply partial patch
      const reply = CannedReplyRecord.parse(
        await run("support.cannedReply.create", {
          title: "Greeting",
          body: "Hello {{customer}}",
        }),
      );
      const archived = CannedReplyRecord.parse(
        await run("support.cannedReply.update", {
          id: reply.id,
          expectedVersion: reply.version,
          archived: true,
        }),
      );
      assert.equal(archived.archived, true);
      assert.equal(archived.title, "Greeting");
      assert.equal(archived.body, "Hello {{customer}}");
      const retitled = CannedReplyRecord.parse(
        await run("support.cannedReply.update", {
          id: reply.id,
          expectedVersion: archived.version,
          title: "Formal Greeting",
        }),
      );
      assert.equal(retitled.title, "Formal Greeting");
      assert.equal(retitled.archived, true);
      assert.equal(retitled.body, "Hello {{customer}}");
    } finally {
      await close();
    }
  },
);
