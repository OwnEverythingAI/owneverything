import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import {
  ApplyAuditRetentionResult,
  AuditConfigurationState,
  AuditEntryPage,
  AuditEventPage,
  CompanyRecord,
  DealRecord,
  DocumentRecord,
  DocumentSpace,
  ProjectRecord,
  RecordActivityPage,
  TaskRecord,
  TicketRecord,
  type RecordReference,
} from "@owneverything/contracts";
import {
  ActionError,
  actionFailures,
  actionReceipts,
  coreSchema,
  type Principal,
} from "@owneverything/core";
import type { RolePermissions } from "@owneverything/core/auth";
import { serverPlugin as crm } from "@owneverything/mod-crm/server";
import { serverPlugin as documents } from "@owneverything/mod-documents/server";
import { serverPlugin as projects } from "@owneverything/mod-projects/server";
import { serverPlugin as support } from "@owneverything/mod-support/server";
import {
  agentPrincipal,
  call,
  createMember,
  createTestPlatform,
  expectActionError,
  servicePrincipal,
  skipWithoutDatabase,
} from "@owneverything/testing";
import { corePlugins } from "@owneverything/host/server";
import { rolePermissions } from "./role-permissions.ts";

const { outbox } = coreSchema;
const plugins = [...corePlugins, crm, projects, support, documents];
/** A viewer role that cannot read Support, to prove forRecord defers to the module. */
const noSupportViewer: RolePermissions = {
  ...rolePermissions,
  viewer: rolePermissions.viewer.filter((p) => p !== "support:read"),
};
const SECRET = "Fictional confidential phrase 7f3a";
const hash = (key: string) =>
  createHash("sha256").update(key).digest("hex").slice(0, 12);

async function fixture(organizationId?: string) {
  const t = await createTestPlatform({
    plugins,
    enableApps: ["crm", "support"],
    ...(organizationId ? { organizationId } : {}),
  });
  const member = (role: "owner" | "editor" | "viewer", name: string) =>
    createMember(t.platform, t.organizationId, role, {
      rolePermissions: noSupportViewer,
      name,
    });
  const owner = await member("owner", "Ada Owner");
  const editor = await member("editor", "Grace Editor");
  const viewer = await member("viewer", "Linus Viewer");
  const as = (p: Principal) => call(t.platform, p);
  const list = async (p: Principal, input: object = {}) =>
    AuditEntryPage.parse(await as(p)("workspace.audit.list", input));
  const events = async (p: Principal, input: object = {}) =>
    AuditEventPage.parse(await as(p)("workspace.audit.events", input));
  const forRecord = async (p: Principal, record: RecordReference, input: object = {}) =>
    RecordActivityPage.parse(
      await as(p)("workspace.audit.forRecord", { record, ...input }),
    );
  const receipt = async (key: string) =>
    (
      await t.platform.db
        .select()
        .from(actionReceipts)
        .where(
          and(
            eq(actionReceipts.organizationId, t.organizationId),
            eq(actionReceipts.key, key),
          ),
        )
    )[0];
  // Other suites share this database and plan configurations with fewer plugins.
  const close = async () => {
    await t.platform.db.execute(
      sql`delete from configuration_revisions where organization_id = ${t.organizationId} and key = 'workspace.audit'`,
    );
    await t.close();
  };
  return { ...t, close, owner, editor, viewer, as, list, events, forRecord, receipt };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

/** Creates one of each wired record with known retry keys. */
async function seed(f: Fixture) {
  const owner = f.as(f.owner.principal);
  const keys = {
    company: randomUUID(),
    deal: randomUUID(),
    project: randomUUID(),
    task: randomUUID(),
    ticket: randomUUID(),
    ticketUpdate: randomUUID(),
    space: randomUUID(),
    document: randomUUID(),
  };
  const company = CompanyRecord.parse(
    await owner("crm.company.create", { name: "Fictional Harbor Co" }, keys.company),
  );
  const deal = DealRecord.parse(
    await owner(
      "crm.deal.create",
      { name: "Fictional renewal", companyId: company.id, valueMinor: 120_000, currency: "USD" },
      keys.deal,
    ),
  );
  const project = ProjectRecord.parse(
    await owner("projects.project.create", { name: "Fictional rollout" }, keys.project),
  );
  const task = TaskRecord.parse(
    await owner(
      "projects.task.create",
      { projectId: project.id, title: "Prepare the launch checklist", description: SECRET },
      keys.task,
    ),
  );
  const ticket = TicketRecord.parse(
    await owner(
      "support.ticket.create",
      { subject: "Fictional export question", description: SECRET, companyId: company.id },
      keys.ticket,
    ),
  );
  const updated = TicketRecord.parse(
    await f.as(f.editor.principal)(
      "support.ticket.update",
      {
        id: ticket.id,
        expectedVersion: ticket.version,
        subject: ticket.subject,
        description: ticket.description,
        companyId: ticket.companyId,
        projectId: ticket.projectId,
        status: ticket.status,
        queue: ticket.queue,
        assigneeId: ticket.assigneeId,
        priority: "high",
      },
      keys.ticketUpdate,
    ),
  );
  const space = DocumentSpace.parse(
    await owner("documents.space.create", { name: "Private notes", visibility: "private" }, keys.space),
  );
  const document = DocumentRecord.parse(
    await owner(
      "documents.document.create",
      { spaceId: space.id, title: "Launch runbook", body: SECRET },
      keys.document,
    ),
  );
  const ref = (module: string, type: string, id: string) => ({ module, type, id });
  return {
    keys,
    company,
    deal,
    project,
    task,
    ticket: updated,
    document,
    refs: {
      company: ref("crm", "company", company.id),
      deal: ref("crm", "deal", deal.id),
      project: ref("projects", "project", project.id),
      task: ref("projects", "task", task.id),
      ticket: ref("support", "ticket", ticket.id),
      document: ref("documents", "document", document.id),
    },
  };
}

const ENTRY_KEYS = ["action", "actor", "at", "id", "kind", "outcome", "records", "retryKeyHash"];

test(
  "wired mutations record the records they touched on their receipts",
  skipWithoutDatabase(),
  async () => {
    const f = await fixture();
    try {
      const s = await seed(f);
      const touched = async (key: string) =>
        ((await f.receipt(key))?.touched ?? []).map((r) => `${r.module}:${r.type}:${r.id}`).sort();
      const id = (r: RecordReference) => `${r.module}:${r.type}:${r.id}`;
      assert.deepEqual(await touched(s.keys.company), [id(s.refs.company)]);
      assert.deepEqual(await touched(s.keys.deal), [id(s.refs.company), id(s.refs.deal)].sort());
      assert.deepEqual(await touched(s.keys.project), [id(s.refs.project)]);
      assert.deepEqual(await touched(s.keys.task), [id(s.refs.project), id(s.refs.task)].sort());
      assert.deepEqual(await touched(s.keys.ticket), [id(s.refs.company), id(s.refs.ticket)].sort());
      assert.deepEqual(await touched(s.keys.ticketUpdate), [id(s.refs.company), id(s.refs.ticket)].sort());
      assert.deepEqual(await touched(s.keys.document), [id(s.refs.document)]);
      // Unwired actions simply record no references.
      assert.deepEqual(await touched(s.keys.space), []);
      // A retry replays the original result and leaves the receipt unchanged.
      const before = await f.receipt(s.keys.task);
      await f.as(f.owner.principal)(
        "projects.task.create",
        { projectId: s.project.id, title: "Prepare the launch checklist", description: SECRET },
        s.keys.task,
      );
      assert.deepEqual(await f.receipt(s.keys.task), before);
    } finally {
      await f.close();
    }
  },
);

test(
  "audit.list filters, pages by keyset and never returns inputs or results",
  skipWithoutDatabase(),
  async () => {
    const f = await fixture();
    try {
      const s = await seed(f);
      const refusedKey = randomUUID();
      await expectActionError(
        f.as(f.viewer.principal)("crm.company.create", { name: "Not allowed" }, refusedKey),
        "FORBIDDEN",
      );
      const all = await f.list(f.owner.principal, { limit: 100 });
      assert.equal(all.next, null);
      assert.ok(all.rows.length >= 9);
      for (const row of all.rows) assert.deepEqual(Object.keys(row).sort(), ENTRY_KEYS);
      const text = JSON.stringify(all);
      assert.ok(!text.includes(SECRET), "no input or result bodies");
      assert.ok(!text.includes("Fictional export question"));
      assert.ok(!text.includes(refusedKey) && !text.includes(s.keys.ticket), "no raw retry keys");

      const created = all.rows.find((r) => r.action === "support.ticket.create")!;
      assert.equal(created.outcome, "ok");
      assert.equal(created.retryKeyHash, hash(s.keys.ticket));
      assert.equal(created.actor.kind, "user");
      assert.equal(created.actor.id, f.owner.userId);
      assert.equal(created.actor.name, "Ada Owner");

      const refused = all.rows.find((r) => r.outcome === "FORBIDDEN")!;
      assert.equal(refused.action, "crm.company.create");
      assert.equal(refused.actor.id, f.viewer.userId);
      assert.equal(refused.retryKeyHash, hash(refusedKey));
      assert.deepEqual(refused.records, []);

      // Newest first, ties broken by ID.
      const order = all.rows.map((r) => [r.at, r.id] as const);
      for (let i = 1; i < order.length; i++)
        assert.ok(order[i - 1]! >= order[i]!, "descending order");

      // Keyset paging visits every row exactly once.
      const seen: string[] = [];
      let cursor: string | undefined;
      for (let pages = 0; pages < 50; pages++) {
        const page = await f.list(f.owner.principal, { limit: 3, ...(cursor ? { cursor } : {}) });
        seen.push(...page.rows.map((r) => r.id));
        if (!page.next) break;
        cursor = page.next;
      }
      assert.deepEqual(seen, all.rows.map((r) => r.id));

      const support = await f.list(f.owner.principal, { actionPrefix: "support." });
      assert.deepEqual(
        support.rows.map((r) => r.action).sort(),
        ["support.ticket.create", "support.ticket.update"],
      );
      const byEditor = await f.list(f.owner.principal, {
        actorKind: "user",
        actorId: f.editor.userId,
      });
      assert.deepEqual(byEditor.rows.map((r) => r.action), ["support.ticket.update"]);
      assert.equal(
        (await f.list(f.owner.principal, { actorKind: "agent" })).rows.length,
        0,
      );
      // Failed attempts never touch records.
      assert.deepEqual(
        (await f.list(f.owner.principal, { outcome: "failed", record: s.refs.ticket })).rows,
        [],
      );
      const failed = await f.list(f.owner.principal, { outcome: "failed" });
      assert.deepEqual(failed.rows.map((r) => r.id), [refused.id]);
      const ok = await f.list(f.owner.principal, { outcome: "ok", limit: 100 });
      assert.equal(ok.rows.length, all.rows.length - 1);

      const forTicket = await f.list(f.owner.principal, { record: s.refs.ticket });
      assert.deepEqual(
        forTicket.rows.map((r) => r.action),
        ["support.ticket.update", "support.ticket.create"],
      );
      const forCompany = await f.list(f.owner.principal, { record: s.refs.company });
      assert.deepEqual(
        forCompany.rows.map((r) => r.action).sort(),
        ["crm.company.create", "crm.deal.create", "support.ticket.create", "support.ticket.update"],
      );

      const future = new Date(Date.now() + 86_400_000).toISOString();
      assert.equal((await f.list(f.owner.principal, { from: future })).rows.length, 0);
      assert.equal(
        (await f.list(f.owner.principal, { to: future, limit: 100 })).rows.length,
        all.rows.length,
      );

      // Only owners hold audit:read.
      await expectActionError(f.list(f.editor.principal), "FORBIDDEN");
      await expectActionError(f.events(f.viewer.principal), "FORBIDDEN");
      // Malformed cursors fail input validation.
      await assert.rejects(f.list(f.owner.principal, { cursor: "not a cursor" }));
    } finally {
      await f.close();
    }
  },
);

test(
  "audit.events lists outbox events without payloads, with filters and delivery state",
  skipWithoutDatabase(),
  async () => {
    const f = await fixture();
    try {
      const s = await seed(f);
      const all = await f.events(f.owner.principal, { limit: 100 });
      assert.ok(all.rows.length > 0);
      for (const row of all.rows)
        assert.deepEqual(Object.keys(row).sort(), [
          "actor", "aggregateId", "at", "attempts", "delivery", "id", "kind", "type",
        ]);
      assert.ok(!JSON.stringify(all).includes(SECRET));
      const ticketEvents = await f.events(f.owner.principal, {
        typePrefix: "support.",
        aggregateId: s.ticket.id,
      });
      assert.ok(ticketEvents.rows.length >= 1);
      assert.ok(ticketEvents.rows.every((r) => r.type.startsWith("support.") && r.aggregateId === s.ticket.id));
      assert.ok(ticketEvents.rows.every((r) => r.delivery === "pending"));
      // Mark one delivered and filter by state.
      const [first] = ticketEvents.rows;
      await f.platform.db
        .update(outbox)
        .set({ deliveredAt: new Date() })
        .where(eq(outbox.id, first!.id.slice(2)));
      const delivered = await f.events(f.owner.principal, { delivery: "delivered" });
      assert.deepEqual(delivered.rows.map((r) => r.id), [first!.id]);
      const byEditor = await f.events(f.owner.principal, { actorId: f.editor.userId });
      assert.ok(byEditor.rows.length >= 1);
      assert.ok(byEditor.rows.every((r) => r.actor.id === f.editor.userId && r.actor.name === "Grace Editor"));
      // Paging.
      const page = await f.events(f.owner.principal, { limit: 1 });
      assert.ok(page.next);
      const next = await f.events(f.owner.principal, { limit: 1, cursor: page.next });
      assert.notEqual(next.rows[0]?.id, page.rows[0]?.id);
    } finally {
      await f.close();
    }
  },
);

test(
  "audit.forRecord requires the module's own read check and shows only that record",
  skipWithoutDatabase(),
  async () => {
    const f = await fixture();
    try {
      const s = await seed(f);
      const activity = await f.forRecord(f.owner.principal, s.refs.ticket);
      const actions = activity.rows.filter((r) => r.kind === "action");
      assert.deepEqual(
        actions.map((r) => r.kind === "action" && r.action),
        ["support.ticket.update", "support.ticket.create"],
      );
      for (const row of actions)
        assert.deepEqual(row.kind === "action" && row.records, [s.refs.ticket]);
      assert.ok(activity.rows.some((r) => r.kind === "event" && r.type.startsWith("support.")));
      assert.ok(!JSON.stringify(activity).includes(SECRET));

      // A company reader sees the deal and ticket actions that touched it, never their references.
      const company = await f.forRecord(f.editor.principal, s.refs.company);
      assert.ok(
        company.rows.every((r) => r.kind !== "action" || JSON.stringify(r.records) === JSON.stringify([s.refs.company])),
      );

      // The viewer role here lacks support:read: the module's permission decides.
      const direct = await expectActionError(
        f.as(f.viewer.principal)("support.ticket.get", { id: s.ticket.id }),
        "FORBIDDEN",
      );
      const viaAudit = await expectActionError(
        f.forRecord(f.viewer.principal, s.refs.ticket),
        "FORBIDDEN",
      );
      assert.equal(viaAudit.code, direct.code);
      // A private document the editor cannot read fails exactly like the module's get.
      let moduleCode: ActionError["code"] | undefined;
      try {
        await f.as(f.editor.principal)("documents.document.get", { id: s.document.id });
      } catch (error) {
        moduleCode = (error as ActionError).code;
      }
      assert.ok(moduleCode === "NOT_FOUND" || moduleCode === "FORBIDDEN");
      await expectActionError(f.forRecord(f.editor.principal, s.refs.document), moduleCode!);
      // The owner can read it and sees its creation.
      const doc = await f.forRecord(f.owner.principal, s.refs.document);
      assert.ok(doc.rows.some((r) => r.kind === "action" && r.action === "documents.document.create"));
      // Missing records and unknown record types are not found.
      await expectActionError(
        f.forRecord(f.owner.principal, { ...s.refs.ticket, id: randomUUID() }),
        "NOT_FOUND",
      );
      await expectActionError(
        f.forRecord(f.owner.principal, { module: "projects", type: "task", id: randomUUID() }),
        "NOT_FOUND",
      );
      await expectActionError(
        f.forRecord(f.owner.principal, { module: "crm", type: "nothing", id: s.company.id }),
        "NOT_FOUND",
      );
      await expectActionError(
        f.forRecord(f.owner.principal, { module: "support", type: "ticket", id: "not-a-uuid" }),
        "NOT_FOUND",
      );
      // Paging.
      const first = await f.forRecord(f.owner.principal, s.refs.ticket, { limit: 1 });
      assert.equal(first.rows.length, 1);
      assert.ok(first.next);
      const second = await f.forRecord(f.owner.principal, s.refs.ticket, {
        limit: 100,
        cursor: first.next,
      });
      assert.deepEqual(
        [...first.rows, ...second.rows].map((r) => r.id),
        activity.rows.map((r) => r.id),
      );
    } finally {
      await f.close();
    }
  },
);

test(
  "agents and services are refused by every audit read",
  skipWithoutDatabase(),
  async () => {
    const f = await fixture();
    try {
      const s = await seed(f);
      const permissions = ["audit:read", "record-activity:read", "support:read", "configuration:publish"];
      for (const principal of [
        agentPrincipal(f.organizationId, permissions, "fictional-agent", "run-1"),
        servicePrincipal(f.organizationId, permissions),
      ]) {
        await expectActionError(f.list(principal), "FORBIDDEN");
        await expectActionError(f.events(principal), "FORBIDDEN");
        await expectActionError(f.forRecord(principal, s.refs.ticket), "FORBIDDEN");
        await expectActionError(
          f.as(principal)("workspace.audit.configuration.get", {}),
          "FORBIDDEN",
        );
      }
      // People cannot run the retention job.
      await expectActionError(
        f.as({ ...f.owner.principal, permissions: [...f.owner.principal.permissions, "audit:retain"] })(
          "workspace.audit.retention.apply",
          {},
        ),
        "FORBIDDEN",
      );
    } finally {
      await f.close();
    }
  },
);

test(
  "retention deletes only rows beyond the window, in batches, with its own receipt",
  skipWithoutDatabase(),
  async () => {
    const f = await fixture();
    try {
      const s = await seed(f);
      const job = f.as(servicePrincipal(f.organizationId, ["audit:retain"]));
      const apply = async (input: object = {}) =>
        ApplyAuditRetentionResult.parse(await job("workspace.audit.retention.apply", input));
      assert.ok(
        f.platform.jobs.list().some((j) => j.action === "workspace.audit.retention.apply"),
        "registered as a scheduled job",
      );
      // Age three receipts, one failed attempt and two events beyond 40 days.
      const old = [s.keys.company, s.keys.deal, s.keys.project];
      await f.platform.db.execute(
        sql`update action_receipts set created_at = now() - interval '40 days' where organization_id = ${f.organizationId} and key in (${sql.join(old.map((k) => sql`${k}`), sql`, `)})`,
      );
      await expectActionError(
        f.as(f.viewer.principal)("crm.company.create", { name: "Not allowed" }),
        "FORBIDDEN",
      );
      await f.platform.db.execute(
        sql`update action_failures set created_at = now() - interval '40 days' where organization_id = ${f.organizationId}`,
      );
      const events = (await f.events(f.owner.principal, { limit: 100 })).rows;
      const [deliveredOld, pendingOld] = events.map((e) => e.id.slice(2));
      await f.platform.db.execute(
        sql`update outbox set occurred_at = now() - interval '40 days', delivered_at = now() - interval '40 days' where id = ${deliveredOld!}`,
      );
      await f.platform.db.execute(
        sql`update outbox set occurred_at = now() - interval '40 days' where id = ${pendingOld!}`,
      );

      // The default keeps everything.
      assert.deepEqual(await apply(), { receipts: 0, failures: 0, events: 0, more: false });
      assert.deepEqual(
        AuditConfigurationState.parse(
          await f.as(f.owner.principal)("workspace.audit.configuration.get", {}),
        ),
        { revision: null, content: { receiptRetentionDays: null, eventRetentionDays: null } },
      );
      await expectActionError(
        f.as(f.editor.principal)("workspace.audit.configuration.publish", {
          content: { receiptRetentionDays: 30, eventRetentionDays: 30 },
          expectedRevision: null,
        }),
        "FORBIDDEN",
      );
      await assert.rejects(
        f.as(f.owner.principal)("workspace.audit.configuration.publish", {
          content: { receiptRetentionDays: 7, eventRetentionDays: null },
          expectedRevision: null,
        }),
      );
      await f.as(f.owner.principal)("workspace.audit.configuration.publish", {
        content: { receiptRetentionDays: 30, eventRetentionDays: 30 },
        expectedRevision: null,
      });

      // Bounded batches: two receipts, then the rest.
      const firstKey = randomUUID();
      assert.deepEqual(
        ApplyAuditRetentionResult.parse(
          await job("workspace.audit.retention.apply", { batchSize: 2 }, firstKey),
        ),
        { receipts: 2, failures: 1, events: 1, more: true },
      );
      assert.deepEqual(await apply({ batchSize: 2 }), {
        receipts: 1,
        failures: 0,
        events: 0,
        more: false,
      });
      for (const key of old) assert.equal(await f.receipt(key), undefined);
      // The job left its own receipt, and pending events are never deleted.
      assert.equal((await f.receipt(firstKey))?.action, "workspace.audit.retention.apply");
      const left = await f.platform.db
        .select({ id: outbox.id })
        .from(outbox)
        .where(eq(outbox.organizationId, f.organizationId));
      assert.ok(left.some((e) => e.id === pendingOld));
      assert.ok(!left.some((e) => e.id === deliveredOld));
      // The aged failed attempt is gone; the two refused attempts above remain.
      const failures = await f.platform.db
        .select()
        .from(actionFailures)
        .where(eq(actionFailures.organizationId, f.organizationId));
      assert.deepEqual(failures.map((r) => r.outcome).sort(), ["FORBIDDEN", "INVALID_INPUT"]);
      assert.ok(failures.every((r) => r.createdAt.getTime() > Date.now() - 86_400_000));

      // Replay protection inside the window is intact.
      const before = await f.receipt(s.keys.task);
      assert.ok(before);
      const replay = TaskRecord.parse(
        await f.as(f.owner.principal)(
          "projects.task.create",
          { projectId: s.project.id, title: "Prepare the launch checklist", description: SECRET },
          s.keys.task,
        ),
      );
      assert.equal(replay.id, s.task.id);
      await expectActionError(
        f.as(f.owner.principal)(
          "projects.task.create",
          { projectId: s.project.id, title: "A different task" },
          s.keys.task,
        ),
        "CONFLICT",
      );
      // Outside the window the key is free again, as the ADR warns.
      const reused = CompanyRecord.parse(
        await f.as(f.owner.principal)("crm.company.create", { name: "Fictional Harbor Co" }, s.keys.company),
      );
      assert.notEqual(reused.id, s.company.id);
    } finally {
      await f.close();
    }
  },
);

test(
  "audit reads are isolated per workspace",
  skipWithoutDatabase(),
  async () => {
    const a = await fixture();
    const b = await fixture();
    try {
      const s = await seed(a);
      await seed(b);
      const ownA = await a.list(a.owner.principal, { limit: 100 });
      const ownB = await b.list(b.owner.principal, { limit: 100 });
      const idsA = new Set(ownA.rows.map((r) => r.id));
      assert.ok(ownB.rows.every((r) => !idsA.has(r.id)));
      assert.ok(ownB.rows.every((r) => r.actor.id !== a.owner.userId));
      assert.equal((await b.list(b.owner.principal, { record: s.refs.ticket })).rows.length, 0);
      const eventsB = await b.events(b.owner.principal, { aggregateId: s.ticket.id });
      assert.equal(eventsB.rows.length, 0);
      // Another workspace's record is not found by its module.
      await expectActionError(b.forRecord(b.owner.principal, s.refs.ticket), "NOT_FOUND");
      // Retention in one workspace leaves the other untouched.
      await b.as(b.owner.principal)("workspace.audit.configuration.publish", {
        content: { receiptRetentionDays: 30, eventRetentionDays: 30 },
        expectedRevision: null,
      });
      await a.platform.db.execute(
        sql`update action_receipts set created_at = now() - interval '40 days' where organization_id = ${a.organizationId}`,
      );
      await b.as(servicePrincipal(b.organizationId, ["audit:retain"]))(
        "workspace.audit.retention.apply",
        {},
      );
      assert.equal(
        (await a.list(a.owner.principal, { outcome: "ok", limit: 100 })).rows.length,
        ownA.rows.filter((r) => r.outcome === "ok").length,
      );
    } finally {
      await a.close();
      await b.close();
    }
  },
);
