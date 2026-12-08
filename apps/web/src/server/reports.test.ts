import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type { z } from "zod";
import {
  AlertStats,
  DocumentStats,
  MessageStats,
  REPORT_CSV_COLUMNS,
  ReportCatalog,
  ReportExport,
  ReportHeadlines,
  ReportResult,
  TaskRecord,
  TaskStats,
  TicketRecord,
  TicketStats,
  CompanyRecord,
  DealStageSummary,
  ProjectRecord,
  ReportTile,
} from "@owneverything/contracts";
import type { Principal, ServerPlugin } from "@owneverything/core";
import { corePlugins } from "@owneverything/host/server";
import { serverPlugin as crm } from "@owneverything/mod-crm/server";
import { serverPlugin as projects } from "@owneverything/mod-projects/server";
import { serverPlugin as support } from "@owneverything/mod-support/server";
import { serverPlugin as ops } from "@owneverything/mod-ops/server";
import { serverPlugin as messaging } from "@owneverything/mod-messaging/server";
import { serverPlugin as documents } from "@owneverything/mod-documents/server";
import { serverPlugin as reports } from "@owneverything/mod-reports/server";
import {
  agentPrincipal,
  call,
  createMember,
  createTestPlatform,
  expectActionError,
  servicePrincipal,
  skipWithoutDatabase,
} from "@owneverything/testing";
import { rolePermissions } from "./role-permissions.ts";

const all = [...corePlugins, crm, projects, support, ops, messaging, documents, reports];
const DAY = 86_400_000;
const WEEK = 7 * DAY;
const iso = (ms: number) => new Date(ms).toISOString();

/**
 * Fixed weeks five weeks back, so expected numbers never depend on today.
 * W(-1) and W(0) are the previous window of a two-week report; W(1) and W(2)
 * the current one.
 */
function weeks() {
  const now = Date.now();
  const today = Date.parse(`${iso(now).slice(0, 10)}T00:00:00.000Z`);
  const monday = today - ((new Date(today).getUTCDay() + 6) % 7) * DAY;
  const w2 = monday - 5 * WEEK;
  const W = (n: number) => w2 + (n - 2) * WEEK;
  return {
    W,
    at: (n: number, days = 0, hours = 0) => iso(W(n) + days * DAY + hours * 3_600_000),
    date: (n: number) => iso(W(n)).slice(0, 10),
    /** A Wednesday in W(2): the report window is W(1)..W(2). */
    through: iso(w2 + 2 * DAY).slice(0, 10),
    window: { from: iso(W(1)), to: iso(W(3)) },
    previous: { from: iso(W(-1)), to: iso(W(1)) },
  };
}

async function fixture(plugins: readonly ServerPlugin[] = all, roles = rolePermissions) {
  const t = await createTestPlatform({
    plugins,
    enableApps: ["crm", "messaging", "ops", "reports", "support"],
  });
  const person = (role: "owner" | "editor" | "viewer", name: string) =>
    createMember(t.platform, t.organizationId, role, { name, rolePermissions: roles });
  const owner = await person("owner", "Avery Owner");
  const editor = await person("editor", "Blair Editor");
  const viewer = await person("viewer", "Casey Viewer");
  const as = (who: { principal: Principal }) => call(t.platform, who.principal);
  const exec = (statement: ReturnType<typeof sql>) => t.platform.db.execute(statement);
  return { ...t, owner, editor, viewer, as, exec, w: weeks() };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

const tile = (result: { tiles: z.infer<typeof ReportTile>[] }, key: string) =>
  result.tiles.find((t) => t.key === key);

async function seedTasks(f: Fixture) {
  const { at } = f.w;
  const project = ProjectRecord.parse(
    await f.as(f.owner)("projects.project.create", { name: "Delivery" }),
  );
  const task = async (title: string, fields: object = {}) =>
    TaskRecord.parse(
      await f.as(f.owner)("projects.task.create", { projectId: project.id, title, ...fields }),
    );
  const complete = async (t: { id: string; version: number; title: string }) =>
    TaskRecord.parse(
      await f.as(f.owner)("projects.task.update", {
        id: t.id,
        expectedVersion: t.version,
        title: t.title,
        status: "done",
      }),
    );
  const a = await complete(await task("Alpha"));
  const b = await complete(await task("Bravo"));
  const c = await task("Charlie", { status: "in_progress", priority: "high" });
  const d = await task("Delta");
  const e = await complete(await task("Echo"));
  const unrecorded = await task("Foxtrot");
  const backdate = async (id: string, created: string, completed?: string) => {
    await f.exec(sql`update project_task_activity set occurred_at = ${created}::timestamptz
      where organization_id = ${f.organizationId} and task_id = ${id} and changes @> '[{"field":"created"}]'::jsonb`);
    if (completed)
      await f.exec(sql`update project_task_activity set occurred_at = ${completed}::timestamptz
        where organization_id = ${f.organizationId} and task_id = ${id} and changes @> '[{"field":"status"}]'::jsonb`);
  };
  await backdate(a.id, at(1, 1, 10), at(2, 2, 10)); // 8 days: 192 h
  await backdate(b.id, at(2, 0, 12), at(2, 1, 12)); // 24 h
  await backdate(c.id, at(0, 3));
  await backdate(d.id, at(2, 4));
  await backdate(e.id, at(-1, 1), at(0, 1)); // previous window
  // A task from before task history existed: no activity at all.
  await f.exec(sql`delete from project_task_activity where organization_id = ${f.organizationId} and task_id = ${unrecorded.id}`);
  return { project, a, b, c, d, e, unrecorded };
}

test(
  "projects.task.stats counts throughput, cycle time and open work from recorded history",
  skipWithoutDatabase(),
  async () => {
    const f = await fixture();
    try {
      const seeded = await seedTasks(f);
      const stats = TaskStats.parse(
        await f.as(f.viewer)("projects.task.stats", f.w.window),
      );
      assert.deepEqual(stats.created, [
        { weekStart: f.w.date(1), count: 1 },
        { weekStart: f.w.date(2), count: 2 },
      ]);
      assert.equal(stats.createdTotal, 3);
      assert.deepEqual(stats.completed, [{ weekStart: f.w.date(2), count: 2 }]);
      assert.equal(stats.completedTotal, 2);
      assert.deepEqual(stats.cycleTime, { count: 2, medianHours: 108 });
      assert.equal(stats.open.total, 3);
      assert.equal(stats.open.unrecorded, 1);
      assert.deepEqual(stats.open.byCategory, [
        { category: "started", count: 1 },
        { category: "unstarted", count: 2 },
      ]);
      assert.deepEqual(stats.open.byPriority, [
        { priority: "high", count: 1 },
        { priority: "none", count: 2 },
      ]);
      assert.deepEqual(
        stats.oldestOpen.map((t) => t.id),
        [seeded.c.id, seeded.d.id],
      );
      assert.equal(stats.since, f.w.at(-1, 1));
      const previous = TaskStats.parse(
        await f.as(f.viewer)("projects.task.stats", f.w.previous),
      );
      assert.equal(previous.createdTotal, 2);
      assert.equal(previous.completedTotal, 1);
      assert.deepEqual(previous.cycleTime, { count: 1, medianHours: 168 });
      // Scoped to one project; another project's tasks are not counted.
      const other = ProjectRecord.parse(
        await f.as(f.owner)("projects.project.create", { name: "Other" }),
      );
      const scoped = TaskStats.parse(
        await f.as(f.viewer)("projects.task.stats", { ...f.w.window, projectId: other.id }),
      );
      assert.equal(scoped.createdTotal, 0);
      assert.equal(scoped.open.total, 0);
      assert.equal(scoped.since, null);
      // Windows must run forward and span at most 371 days.
      await assert.rejects(
        f.as(f.viewer)("projects.task.stats", { from: f.w.window.to, to: f.w.window.from }),
      );
      await assert.rejects(
        f.as(f.viewer)("projects.task.stats", { from: f.w.at(-60), to: f.w.at(2) }),
      );
    } finally {
      await f.close();
    }
  },
);

test(
  "the issues report compares windows and marks weeks before the first record as no data",
  skipWithoutDatabase(),
  async () => {
    const f = await fixture();
    try {
      await seedTasks(f);
      const report = ReportResult.parse(
        await f.as(f.viewer)("reports.report.get", {
          report: "issues",
          weeks: 2,
          through: f.w.through,
        }),
      );
      assert.deepEqual(
        { from: report.window.from, to: report.window.to, partial: report.window.partial },
        { ...f.w.window, partial: false },
      );
      assert.deepEqual(report.previous, f.w.previous);
      assert.deepEqual(
        [tile(report, "created")?.value, tile(report, "created")?.previous],
        [3, 2],
      );
      assert.deepEqual(
        [tile(report, "completed")?.value, tile(report, "completed")?.previous],
        [2, 1],
      );
      assert.deepEqual(
        [tile(report, "cycle-time")?.value, tile(report, "cycle-time")?.previous],
        [108, 168],
      );
      assert.equal(tile(report, "open")?.value, 3);
      assert.equal(tile(report, "open")?.previous, null);
      const throughput = report.series[0]!;
      assert.deepEqual(throughput.weeks, [f.w.date(1), f.w.date(2)]);
      assert.deepEqual(throughput.lines.map((l) => l.values), [
        [1, 2],
        [0, 2],
      ]);
      assert.ok(report.notes.some((n) => n.includes("1 open task predate")));

      // Four weeks: W(-1)..W(2). Nothing was recorded before W(-1), so the
      // previous window (W(-5)..W(-2)) has no data, not zeros.
      const longer = ReportResult.parse(
        await f.as(f.viewer)("reports.report.get", {
          report: "issues",
          weeks: 4,
          through: f.w.through,
        }),
      );
      assert.deepEqual(longer.series[0]!.lines[0]!.values, [1, 1, 1, 2]);
      assert.equal(tile(longer, "created")?.value, 5);
      assert.equal(tile(longer, "created")?.previous, null);
      assert.equal(tile(longer, "cycle-time")?.previous, null);
      const six = ReportResult.parse(
        await f.as(f.viewer)("reports.report.get", { report: "issues", weeks: 6, through: f.w.through }),
      );
      assert.deepEqual(six.series[0]!.lines[0]!.values, [null, null, 1, 1, 1, 2]);

      await expectActionError(
        f.as(f.viewer)("reports.report.get", { report: "issues", weeks: 2, through: "2999-01-01" }),
        "INVALID_INPUT",
      );
      // The current window ends now, partway through this week.
      const current = ReportResult.parse(
        await f.as(f.viewer)("reports.report.get", { report: "issues", weeks: 1 }),
      );
      assert.equal(current.window.partial, true);
      assert.ok(Date.parse(current.window.to) <= Date.now());
      assert.equal(
        Date.parse(current.window.to) - Date.parse(current.window.from),
        Date.parse(current.previous.to) - Date.parse(current.previous.from),
      );
    } finally {
      await f.close();
    }
  },
);

test(
  "support.ticket.stats counts opened, resolved, open by queue and SLA attainment",
  skipWithoutDatabase(),
  async () => {
    const f = await fixture();
    try {
      const { at } = f.w;
      const ticket = async (subject: string) =>
        TicketRecord.parse(
          await f.as(f.editor)("support.ticket.create", { subject, description: "" }),
        );
      const update = async (t: TicketRecordType, fields: object) =>
        TicketRecord.parse(
          await f.as(f.editor)("support.ticket.update", {
            id: t.id,
            expectedVersion: t.version,
            subject: t.subject,
            description: t.description,
            companyId: t.companyId,
            projectId: t.projectId,
            status: t.status,
            priority: t.priority,
            queue: t.queue,
            assigneeId: t.assigneeId,
            ...fields,
          }),
        );
      const one = await update(await ticket("Login fails"), { status: "resolved" });
      const two = await update(await ticket("Export slow"), { status: "waiting", queue: "Billing", priority: "high" });
      const three = await ticket("Typo");
      const four = await update(await ticket("Old issue"), { status: "resolved" });
      const stamp = async (
        id: string,
        created: string,
        resolved: string | null,
        sla: {
          firstDue?: string;
          responded?: string;
          firstBreached?: string;
          resolutionDue?: string;
        } = {},
      ) =>
        f.exec(sql`update support_tickets set created_at = ${created}, updated_at = ${created},
          resolved_at = ${resolved},
          first_response_due_at = ${sla.firstDue ?? null},
          first_responded_at = ${sla.responded ?? null},
          first_response_breached_at = ${sla.firstBreached ?? null},
          resolution_due_at = ${sla.resolutionDue ?? null}
          where organization_id = ${f.organizationId} and id = ${id}`);
      // First response: met in W1 (one), missed by a recorded breach (two) and
      // answered late (three) in W2, met in W0 (four). Resolution: met in W2
      // (one), missed in W0 (four, resolved late).
      await stamp(one.id, at(1, 1), at(2, 3), {
        firstDue: at(1, 1, 4),
        responded: at(1, 1, 2),
        resolutionDue: at(2, 4),
      });
      await stamp(two.id, at(2, 0), null, { firstDue: at(2, 0, 1), firstBreached: at(2, 0, 1) });
      await stamp(three.id, at(2, 5), null, { firstDue: at(2, 5, 1), responded: at(2, 5, 3) });
      await stamp(four.id, at(0, 1), at(0, 2), {
        firstDue: at(0, 1, 4),
        responded: at(0, 1, 1),
        resolutionDue: at(0, 1, 6),
      });
      const stats = TicketStats.parse(await f.as(f.viewer)("support.ticket.stats", f.w.window));
      assert.deepEqual(stats.opened, [
        { weekStart: f.w.date(1), count: 1 },
        { weekStart: f.w.date(2), count: 2 },
      ]);
      assert.equal(stats.resolvedTotal, 1);
      assert.deepEqual(stats.resolved, [{ weekStart: f.w.date(2), count: 1 }]);
      assert.equal(stats.open.total, 2);
      assert.deepEqual(stats.open.byQueueCategory, [
        { queue: "Billing", category: "pending", count: 1 },
        { queue: "General", category: "open", count: 1 },
      ]);
      assert.deepEqual(stats.sla.firstResponse, {
        met: 1,
        missed: 2,
        weeks: [
          { weekStart: f.w.date(1), met: 1, missed: 0 },
          { weekStart: f.w.date(2), met: 0, missed: 2 },
        ],
      });
      assert.deepEqual(stats.sla.resolution, {
        met: 1,
        missed: 0,
        weeks: [{ weekStart: f.w.date(2), met: 1, missed: 0 }],
      });
      const report = ReportResult.parse(
        await f.as(f.viewer)("reports.report.get", { report: "support", weeks: 2, through: f.w.through }),
      );
      assert.deepEqual([tile(report, "opened")?.value, tile(report, "opened")?.previous], [3, 1]);
      assert.deepEqual([tile(report, "resolved")?.value, tile(report, "resolved")?.previous], [1, 1]);
      const firstResponse = tile(report, "first-response-sla")!;
      assert.equal(firstResponse.unit, "percent");
      assert.ok(Math.abs(firstResponse.value! - 100 / 3) < 1e-9);
      assert.equal(firstResponse.previous, 100);
      assert.deepEqual(
        [tile(report, "resolution-sla")?.value, tile(report, "resolution-sla")?.previous],
        [100, 0],
      );
      const sla = report.series.find((s) => s.key === "sla")!;
      assert.deepEqual(sla.lines.map((l) => l.values), [
        [100, 0],
        [null, 100],
      ]);
      assert.deepEqual(report.tables[0]!.rows, [
        { key: "Billing", label: "Billing", values: [0, 0, 1, 1] },
        { key: "General", label: "General", values: [0, 1, 0, 1] },
      ]);

      // CSV export: fixed header, one line per row, formulas neutralized.
      await update(TicketRecord.parse(await f.as(f.viewer)("support.ticket.get", { id: three.id })), {
        queue: "=HYPERLINK(1)",
      });
      const file = ReportExport.parse(
        await f.as(f.viewer)("reports.report.export", { report: "support", weeks: 2, through: f.w.through }),
      );
      const lines = file.csv.trimEnd().split("\r\n");
      assert.equal(lines[0], REPORT_CSV_COLUMNS.map((c) => `"${c}"`).join(","));
      assert.equal(lines.length - 1, file.rows);
      assert.equal(file.contentType, "text/csv");
      assert.match(file.filename, /^support-report-\d{4}-\d{2}-\d{2}-to-\d{4}-\d{2}-\d{2}\.csv$/);
      assert.ok(lines.some((l) => l.includes(`"'=HYPERLINK(1)"`)));
      assert.ok(!lines.some((l) => l.includes(`,"=HYPERLINK`)));
      const weekly = lines.filter((l) => l.includes(`"flow","week","Opened"`));
      assert.equal(weekly.length, 2);
      // 5 tiles + 2 series x 2 lines x 2 weeks + 4 priority bars + 2 queues x 4 columns.
      assert.equal(file.rows, 5 + 8 + 4 + 8);
    } finally {
      await f.close();
    }
  },
);
type TicketRecordType = z.infer<typeof TicketRecord>;

test(
  "the sales report keeps currencies separate and labels the weighted forecast as an estimate",
  skipWithoutDatabase(),
  async () => {
    const f = await fixture();
    try {
      const company = CompanyRecord.parse(
        await f.as(f.editor)("crm.company.create", { name: "Northwind Example" }),
      );
      const now = new Date();
      const month = (offset: number) =>
        new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1)).toISOString().slice(0, 7);
      const deal = (name: string, valueMinor: number, currency: string, stage: string, fields: object = {}) =>
        f.as(f.editor)("crm.deal.create", { name, companyId: company.id, valueMinor, currency, stage, ...fields });
      await deal("A", 100_00, "USD", "discovery", { expectedCloseDate: `${month(0)}-15` });
      await deal("B", 250_00, "USD", "discovery");
      await deal("C", 900_00, "USD", "proposal", { expectedCloseDate: `${month(1)}-10` });
      await deal("D", 5_000, "EUR", "proposal");
      await deal("E", 70_000, "JPY", "won");
      await deal("F", 1_000_00, "USD", "lost", { lostReason: "Budget moved" });
      const report = ReportResult.parse(
        await f.as(f.viewer)("reports.report.get", { report: "sales", weeks: 4 }),
      );
      assert.equal(tile(report, "open-deals")?.value, 4);
      assert.deepEqual(
        report.tiles.filter((t) => t.unit === "money").map((t) => [t.key, t.value, t.estimate]),
        [
          ["open-eur", 5_000, false],
          ["weighted-eur", 2_500, true],
          ["open-jpy", 0, false],
          ["weighted-jpy", 0, true],
          ["open-usd", 1_250_00, false],
          ["weighted-usd", 485_00, true],
        ],
      );
      for (const bars of report.bars) assert.ok(bars.currency, bars.key);
      const usd = report.bars.find((b) => b.key === "pipeline-usd")!;
      assert.deepEqual(
        usd.rows.map((r) => [r.key, r.value, r.detail]),
        [
          ["discovery", 350_00, "2 deals · 10%"],
          ["qualified", 0, "0 deals · 25%"],
          ["proposal", 900_00, "1 deal · 50%"],
          ["negotiation", 0, "0 deals · 75%"],
        ],
      );
      const forecast = report.bars.find((b) => b.key === "forecast-usd")!;
      assert.equal(forecast.estimate, true);
      assert.deepEqual(
        forecast.rows.map((r) => [r.key, r.value]),
        [
          ["earlier", 0],
          [month(0), 10_00],
          [month(1), 450_00],
          [month(2), 0],
          ["undated", 25_00],
        ],
      );
      assert.deepEqual(
        report.bars.find((b) => b.key === "closed-usd")!.rows.map((r) => [r.key, r.value]),
        [
          ["won", 0],
          ["lost", 1_000_00],
        ],
      );
      assert.ok(report.tiles.every((t) => !t.windowed));
      assert.equal(report.series.length, 0);
    } finally {
      await f.close();
    }
  },
);

test(
  "ops.alert.stats counts new alerts by severity, time to resolve and top services",
  skipWithoutDatabase(),
  async () => {
    const f = await fixture();
    try {
      const { at } = f.w;
      await f.as(f.owner)("ops.source.create", { key: "production", name: "Production" });
      const service = servicePrincipal(f.organizationId, ["ops:ingest", "support:write"], "ops.alerts");
      const ingest = (fingerprint: string, fields: object) =>
        f.platform.runtime.execute(
          "ops.alert.ingest",
          {
            sourceKey: "production",
            alert: {
              version: 1,
              name: "Check",
              fingerprint,
              severity: "critical",
              status: "firing",
              title: "Check failed",
              labels: { service: "api" },
              timestamp: new Date().toISOString(),
              ...fields,
            },
          },
          service,
          randomUUID(),
        );
      await ingest("one", {});
      await ingest("two", { severity: "warning", labels: { service: "web" } });
      await ingest("three", { severity: "warning" });
      await ingest("four", { labels: {} });
      await ingest("old", {});
      // A resolving delivery carries the alert's own severity and labels.
      for (const [fingerprint, fields] of [
        ["one", {}],
        ["two", { severity: "warning", labels: { service: "web" } }],
        ["old", {}],
      ] as const)
        await ingest(fingerprint, {
          ...fields,
          status: "resolved",
          timestamp: new Date(Date.now() + 1000).toISOString(),
        });
      const stamp = (fingerprint: string, first: string, resolved: string | null) =>
        f.exec(sql`update ops_alerts set first_seen_at = ${first}, resolved_at = ${resolved}
          where organization_id = ${f.organizationId} and fingerprint = ${fingerprint}`);
      await stamp("one", at(1, 0), at(1, 0, 2)); // 2 h
      await stamp("two", at(2, 0), at(2, 0, 6)); // 6 h
      await stamp("three", at(2, 1), null);
      await stamp("four", at(2, 2), null);
      await stamp("old", at(0, 0), at(0, 0, 10));
      const stats = AlertStats.parse(await f.as(f.viewer)("ops.alert.stats", f.w.window));
      assert.equal(stats.openedTotal, 4);
      assert.deepEqual(stats.opened, [
        { weekStart: f.w.date(1), severity: "critical", count: 1 },
        { weekStart: f.w.date(2), severity: "critical", count: 1 },
        { weekStart: f.w.date(2), severity: "warning", count: 2 },
      ]);
      assert.deepEqual(stats.resolved, { count: 2, meanHours: 4, medianHours: 4 });
      assert.deepEqual(stats.topServices, [
        { service: "api", count: 2 },
        { service: "web", count: 1 },
        { service: null, count: 1 },
      ]);
      assert.deepEqual(stats.firing, {
        total: 2,
        bySeverity: [
          { severity: "critical", count: 1 },
          { severity: "warning", count: 1 },
        ],
      });
      const report = ReportResult.parse(
        await f.as(f.viewer)("reports.report.get", { report: "operations", weeks: 2, through: f.w.through }),
      );
      assert.deepEqual([tile(report, "mttr")?.value, tile(report, "mttr")?.previous], [4, 10]);
      assert.deepEqual(
        report.series[0]!.lines.map((l) => [l.key, l.values]),
        [
          ["critical", [1, 1]],
          ["error", [0, 0]],
          ["warning", [0, 2]],
          ["info", [0, 0]],
        ],
      );
    } finally {
      await f.close();
    }
  },
);

test(
  "messaging and documents stats count only what the caller can read",
  skipWithoutDatabase(),
  async () => {
    const f = await fixture();
    try {
      const { at } = f.w;
      const channel = async (name: string, visibility: "workspace" | "private") =>
        (await f.as(f.owner)("messaging.channel.create", { name, visibility })) as { id: string };
      const general = await channel("general", "workspace");
      const leadership = await channel("leadership", "private");
      const send = async (channelId: string, body: string) =>
        (await f.as(f.owner)("messaging.message.send", { channelId, body })) as { id: string; version: number };
      const m1 = await send(general.id, "One");
      const m2 = await send(general.id, "Two");
      const m3 = await send(general.id, "Deleted later");
      const m4 = await send(leadership.id, "Private");
      await f.as(f.owner)("messaging.message.delete", { channelId: general.id, id: m3.id, expectedVersion: m3.version });
      const stamp = (id: string, when: string) =>
        f.exec(sql`update messaging_messages set created_at = ${when} where organization_id = ${f.organizationId} and id = ${id}`);
      await stamp(m1.id, at(1, 1));
      await stamp(m2.id, at(2, 1));
      await stamp(m3.id, at(2, 1));
      await stamp(m4.id, at(2, 2));
      const forEditor = MessageStats.parse(await f.as(f.editor)("messaging.message.stats", f.w.window));
      assert.equal(forEditor.total, 2);
      assert.deepEqual(forEditor.rows.map((r) => [r.kind, r.name, r.total]), [["channel", "general", 2]]);
      const forOwner = MessageStats.parse(await f.as(f.owner)("messaging.message.stats", f.w.window));
      assert.equal(forOwner.total, 3);
      const limited = MessageStats.parse(
        await f.as(f.owner)("messaging.message.stats", { ...f.w.window, channelLimit: 1 }),
      );
      assert.deepEqual(limited.rows.map((r) => [r.kind, r.name, r.total, r.channels]), [
        ["channel", "general", 2, 1],
        ["other", "Other channels", 1, 1],
      ]);

      const space = async (name: string, visibility: "workspace" | "private") =>
        (await f.as(f.owner)("documents.space.create", { name, visibility })) as { id: string };
      const shared = await space("Shared", "workspace");
      const mine = await space("Private notes", "private");
      const doc = async (spaceId: string, title: string) =>
        (await f.as(f.owner)("documents.document.create", { spaceId, title })) as { id: string; version: number };
      const d1 = await doc(shared.id, "Runbook");
      const d2 = await doc(mine.id, "Draft");
      const d3 = await doc(shared.id, "Old");
      const stampDoc = (id: string, when: string) =>
        f.exec(sql`update document_revisions set created_at = ${when}
          where organization_id = ${f.organizationId} and document_id = ${id} and version = 1`);
      await stampDoc(d1.id, at(2, 0));
      await stampDoc(d2.id, at(2, 0));
      await stampDoc(d3.id, at(0, 0));
      const docsForViewer = DocumentStats.parse(await f.as(f.viewer)("documents.document.stats", f.w.window));
      assert.equal(docsForViewer.createdTotal, 1);
      assert.deepEqual(docsForViewer.byKind, [{ kind: "page", count: 1 }]);
      const docsForOwner = DocumentStats.parse(await f.as(f.owner)("documents.document.stats", f.w.window));
      assert.equal(docsForOwner.createdTotal, 2);
      assert.equal(docsForOwner.since, at(0, 0));
    } finally {
      await f.close();
    }
  },
);

test(
  "reports follow the caller's permissions and the installed modules",
  skipWithoutDatabase(),
  async () => {
    // A viewer without CRM access gets no sales report.
    const roles = {
      ...rolePermissions,
      viewer: rolePermissions.viewer.filter((p) => p !== "deal:read"),
    };
    const f = await fixture(all, roles);
    try {
      const catalog = ReportCatalog.parse(await f.as(f.viewer)("reports.catalog", {}));
      const sales = catalog.reports.find((r) => r.report === "sales")!;
      assert.equal(sales.status, "not_permitted");
      assert.deepEqual(sales.requires, ["deal:read"]);
      assert.deepEqual(sales.missing, ["deal:read"]);
      assert.equal(catalog.reports.find((r) => r.report === "issues")?.status, "available");
      assert.ok(catalog.omitted.some((o) => o.title === "Active members per week"));
      await expectActionError(
        f.as(f.viewer)("reports.report.get", { report: "sales", weeks: 4 }),
        "FORBIDDEN",
        /deal:read/,
      );
      await expectActionError(f.as(f.viewer)("crm.deal.summary", {}), "FORBIDDEN");
      await expectActionError(
        f.as(f.viewer)("reports.report.export", { report: "sales", weeks: 4 }),
        "FORBIDDEN",
      );
      const headlines = ReportHeadlines.parse(await f.as(f.viewer)("reports.headlines", {}));
      assert.ok(headlines.tiles.length <= 3);
      assert.ok(headlines.tiles.every((t) => t.report !== "sales"));
      assert.deepEqual(
        headlines.tiles.map((t) => [t.report, t.tile.key]),
        [
          ["issues", "completed"],
          ["support", "open"],
          ["operations", "firing"],
        ],
      );
      // Owners still see it.
      assert.equal(
        ReportCatalog.parse(await f.as(f.owner)("reports.catalog", {})).reports.find(
          (r) => r.report === "sales",
        )?.status,
        "available",
      );
      // Without reports:read there are no reports at all.
      await expectActionError(
        call(f.platform, { ...f.owner.principal, permissions: f.owner.principal.permissions.filter((p) => p !== "reports:read") })(
          "reports.catalog",
          {},
        ),
        "FORBIDDEN",
      );
      // Agents and services cannot read workspace-wide statistics.
      const agent = agentPrincipal(f.organizationId, ["reports:read", "project:read"]);
      await expectActionError(call(f.platform, agent)("reports.catalog", {}), "FORBIDDEN");
      await expectActionError(
        call(f.platform, agent)("projects.task.stats", f.w.window),
        "FORBIDDEN",
      );
      await expectActionError(
        call(f.platform, servicePrincipal(f.organizationId, ["support:read"]))("support.ticket.stats", f.w.window),
        "FORBIDDEN",
      );
    } finally {
      await f.close();
    }
    const partial = await fixture([...corePlugins, projects, support, reports]);
    try {
      const catalog = ReportCatalog.parse(await partial.as(partial.owner)("reports.catalog", {}));
      assert.deepEqual(
        catalog.reports.map((r) => [r.report, r.status]),
        [
          ["issues", "available"],
          ["support", "available"],
          ["sales", "not_installed"],
          ["operations", "not_installed"],
          ["messages", "not_installed"],
          ["documents", "not_installed"],
        ],
      );
      await expectActionError(
        partial.as(partial.owner)("reports.report.get", { report: "operations", weeks: 4 }),
        "NOT_FOUND",
        /ops/,
      );
    } finally {
      await partial.close();
    }
  },
);

test(
  "stats and reports never cross workspaces",
  skipWithoutDatabase(),
  async () => {
    const a = await fixture();
    const b = await fixture();
    try {
      await b.as(b.editor)("support.ticket.create", { subject: "Other workspace", description: "" });
      const company = CompanyRecord.parse(await b.as(b.editor)("crm.company.create", { name: "Elsewhere" }));
      await b.as(b.editor)("crm.deal.create", {
        name: "Elsewhere deal",
        companyId: company.id,
        valueMinor: 1,
        currency: "USD",
      });
      await seedTasks(b);
      const now = { from: new Date(Date.now() - DAY).toISOString(), to: new Date(Date.now() + DAY).toISOString() };
      const tickets = TicketStats.parse(await a.as(a.viewer)("support.ticket.stats", now));
      assert.equal(tickets.openedTotal, 0);
      assert.equal(tickets.since, null);
      assert.deepEqual(DealStageSummary.parse(await a.as(a.viewer)("crm.deal.summary", {})).totals, []);
      const tasks = TaskStats.parse(await a.as(a.viewer)("projects.task.stats", a.w.window));
      assert.equal(tasks.createdTotal, 0);
      assert.equal(tasks.open.total, 0);
      const report = ReportResult.parse(
        await a.as(a.viewer)("reports.report.get", { report: "issues", weeks: 2, through: a.w.through }),
      );
      assert.equal(tile(report, "created")?.value, null);
      assert.ok(report.series[0]!.lines.every((l) => l.values.every((v) => v === null)));
      // Another workspace's member cannot read this workspace's stats.
      await expectActionError(
        call(a.platform, { ...b.owner.principal, organizationId: a.organizationId })("support.ticket.stats", now),
        "FORBIDDEN",
      );
    } finally {
      await a.close();
      await b.close();
    }
  },
);
