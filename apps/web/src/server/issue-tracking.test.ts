import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import {
  ConfigurationRevision,
  LabelRecord,
  ProjectRecord,
  TaskActivityEntry,
  TaskRecord,
  TaskRelations,
  TaskSavedView,
  TaskSearchResult,
  TaskWorkflowPreview,
  TaskWorkflowState,
} from "@owneverything/contracts";
import {
  coreSchema,
  createDb,
  migrateCore,
  migratePlugin,
} from "@owneverything/core";
import { serverPlugin as projects } from "@owneverything/mod-projects/server";
import {
  call,
  createMember,
  createTestPlatform,
  expectActionError,
  skipWithoutDatabase,
} from "@owneverything/testing";

const skip = skipWithoutDatabase();
const today = "2026-11-01";
const parseTask = (value: unknown) => TaskRecord.parse(value);
const parseProject = (value: unknown) => ProjectRecord.parse(value);

async function setup() {
  const testPlatform = await createTestPlatform({ plugins: [projects] });
  const { platform, organizationId } = testPlatform;
  const owner = await createMember(platform, organizationId, "owner");
  const editor = await createMember(platform, organizationId, "editor");
  return {
    ...testPlatform,
    owner,
    editor,
    asOwner: call(platform, owner.principal),
    asEditor: call(platform, editor.principal),
  };
}
/** Sends the task's current status unless the change names one. */
const update = (task: z.infer<typeof TaskRecord>, fields: object = {}) => ({
  id: task.id,
  expectedVersion: task.version,
  title: task.title,
  description: task.description,
  assigneeId: task.assigneeId,
  dueDate: task.dueDate,
  ...("status" in fields ? {} : { status: task.status }),
  ...fields,
});

test(
  "project keys are derived, unique per workspace, change once and keep resolving; numbers are gap-free under concurrency",
  skip,
  async () => {
    const { platform, organizationId, close, asEditor } = await setup();
    try {
      const first = parseProject(
        await asEditor("projects.project.create", { name: "Customer onboarding" }),
      );
      const second = parseProject(
        await asEditor("projects.project.create", { name: "Customer Onboarding" }),
      );
      assert.equal(first.key, "CO");
      assert.equal(second.key, "CO2");
      assert.equal(first.keyEditable, true);
      await expectActionError(
        asEditor("projects.project.create", { name: "Other", key: "CO" }),
        "INVALID_INPUT",
        /already in use/,
      );
      // Another workspace may reuse the same key.
      const foreign = await createMember(platform, randomUUID(), "editor");
      const foreignProject = parseProject(
        await call(platform, foreign.principal)("projects.project.create", {
          name: "Customer onboarding",
        }),
      );
      assert.equal(foreignProject.key, "CO");

      const created = await Promise.all(
        Array.from({ length: 12 }, (_, n) =>
          asEditor("projects.task.create", {
            projectId: first.id,
            title: `Concurrent ${n}`,
          }).then(parseTask),
        ),
      );
      assert.deepEqual(
        created.map((task) => task.number).sort((a, b) => a - b),
        Array.from({ length: 12 }, (_, n) => n + 1),
      );
      const task = created.find((entry) => entry.number === 3)!;
      assert.equal(task.identifier, "CO-3");
      assert.equal(task.status, "todo");
      assert.equal(task.statusCategory, "unstarted");
      assert.equal(task.priority, "none");

      const renamed = parseProject(
        await asEditor("projects.project.update", {
          id: first.id,
          expectedVersion: first.version,
          name: first.name,
          key: "ONB",
        }),
      );
      assert.equal(renamed.key, "ONB");
      assert.equal(renamed.keyEditable, false);
      await expectActionError(
        asEditor("projects.project.update", {
          id: renamed.id,
          expectedVersion: renamed.version,
          name: renamed.name,
          key: "ONB2",
        }),
        "INVALID_INPUT",
        /already changed once/,
      );
      // The old key stays reserved and still resolves.
      await expectActionError(
        asEditor("projects.project.create", { name: "Late", key: "CO" }),
        "INVALID_INPUT",
      );
      for (const identifier of ["ONB-3", "co-3", "CO-3"])
        assert.equal(
          parseTask(await asEditor("projects.task.resolve", { identifier })).id,
          task.id,
        );
      assert.equal(
        await asEditor("projects.task.resolve", { identifier: "ONB-99" }),
        null,
      );
      assert.equal(
        await call(platform, foreign.principal)("projects.task.resolve", {
          identifier: "CO-3",
        }),
        null,
        "identifiers never resolve across workspaces",
      );
      const reloaded = parseTask(await asEditor("projects.task.get", { id: task.id }));
      assert.equal(reloaded.identifier, "ONB-3");
      const search = TaskSearchResult.parse(
        await asEditor("projects.task.search", { query: "onb-3", today }),
      );
      assert.deepEqual(
        search.rows.map((row) => row.identifier),
        ["ONB-3"],
      );
      assert.equal(search.rows[0]!.statusName, "To do");
      const rows = await platform.db
        .select()
        .from(coreSchema.outbox)
        .where(
          and(
            eq(coreSchema.outbox.organizationId, organizationId),
            eq(coreSchema.outbox.type, "projects.task.changed"),
          ),
        );
      assert.equal(rows.length, 12, "each create publishes in its transaction");
      void second;
    } finally {
      await close();
    }
  },
);

test(
  "workflow publication validates, maps removed statuses, moves tasks atomically and reverts compatibly",
  skip,
  async () => {
    const { platform, organizationId, close, asOwner, asEditor } = await setup();
    try {
      const project = parseProject(
        await asEditor("projects.project.create", {
          name: "Workflow project",
          tasks: [
            { title: "Review one", status: "in_review" },
            { title: "Review two", status: "in_review" },
            { title: "Finished", status: "done" },
            { title: "Waiting" },
          ],
        }),
      );
      const state = TaskWorkflowState.parse(
        await asEditor("projects.workflow.get", { projectId: project.id }),
      );
      assert.equal(state.current, null);
      assert.equal(state.workflow.defaultStatus, "todo");
      await expectActionError(
        asEditor("projects.workflow.preview", {
          projectId: project.id,
          content: state.workflow,
        }),
        "FORBIDDEN",
      );
      const next = {
        statuses: [
          { key: "triage", name: "Triage", category: "backlog" },
          { key: "todo", name: "Ready", category: "unstarted" },
          { key: "doing", name: "Doing", category: "started" },
          { key: "shipped", name: "Shipped", category: "completed" },
        ],
        defaultStatus: "triage",
        doneCategories: ["completed"],
      };
      const preview = TaskWorkflowPreview.parse(
        await asOwner("projects.workflow.preview", {
          projectId: project.id,
          content: next,
          statusMapping: { in_review: "doing" },
        }),
      );
      assert.deepEqual(preview.moves, [{ from: "in_review", to: "doing", tasks: 2 }]);
      assert.deepEqual(preview.unmapped, [{ status: "done", tasks: 1 }]);
      await expectActionError(
        asOwner("projects.workflow.publish", {
          projectId: project.id,
          expectedRevision: null,
          content: next,
          statusMapping: { in_review: "doing" },
        }),
        "INVALID_INPUT",
        /done \(1\)/,
      );
      await expectActionError(
        asOwner("projects.workflow.publish", {
          projectId: project.id,
          expectedRevision: null,
          content: next,
          statusMapping: { todo: "doing", in_review: "doing", done: "shipped" },
        }),
        "INVALID_INPUT",
        /stays in the workflow/,
      );
      await assert.rejects(
        asOwner("projects.workflow.publish", {
          projectId: project.id,
          expectedRevision: null,
          content: { ...next, defaultStatus: "shipped" },
        }),
        z.ZodError,
      );
      const before = z
        .array(TaskRecord)
        .parse(await asEditor("projects.task.list", { projectId: project.id }));
      const key = randomUUID();
      const publishInput = {
        projectId: project.id,
        expectedRevision: null,
        content: next,
        statusMapping: { in_review: "doing", done: "shipped" },
      };
      const published = ConfigurationRevision.parse(
        await asOwner("projects.workflow.publish", publishInput, key),
      );
      assert.deepEqual(
        await asOwner("projects.workflow.publish", publishInput, key),
        published,
        "a retried publication returns the original revision",
      );
      const after = z
        .array(TaskRecord)
        .parse(await asEditor("projects.task.list", { projectId: project.id }));
      const byTitle = Object.fromEntries(after.map((task) => [task.title, task]));
      assert.equal(byTitle["Review one"]!.status, "doing");
      assert.equal(byTitle["Review one"]!.statusCategory, "started");
      assert.equal(byTitle["Finished"]!.status, "shipped");
      assert.equal(byTitle["Waiting"]!.status, "todo");
      for (const task of after) {
        const old = before.find((entry) => entry.id === task.id)!;
        assert.equal(
          task.version,
          old.version + (old.status === "todo" ? 0 : 1),
          "only moved tasks change version",
        );
      }
      // Creating a task without status uses the workflow's defaultStatus.
      const created = parseTask(
        await asEditor("projects.task.create", { projectId: project.id, title: "New" }),
      );
      assert.equal(created.status, "triage");
      assert.equal(created.statusCategory, "backlog");
      await expectActionError(
        asEditor(
          "projects.task.update",
          update(created, { status: "in_review" }),
        ),
        "INVALID_INPUT",
        /not part of this project's workflow/,
      );
      const reviewing = parseTask(
        await asEditor("projects.task.update", update(created, { status: "doing" })),
      );
      assert.equal(reviewing.status, "doing");
      assert.equal(reviewing.statusCategory, "started");
      const shipped = parseTask(
        await asEditor("projects.task.update", update(reviewing, { status: "shipped" })),
      );
      assert.equal(shipped.status, "shipped");
      assert.equal(shipped.statusCategory, "completed");
      // Omitting status on update keeps the task's current workflow status.
      const { status: _status, ...withoutStatus } = update(shipped);
      void _status;
      const kept = parseTask(
        await asEditor("projects.task.update", {
          ...withoutStatus,
          title: "New",
        }),
      );
      assert.equal(kept.status, "shipped");
      const movedBack = parseTask(
        await asEditor("projects.task.update", update(kept, { status: "doing" })),
      );
      assert.equal(movedBack.status, "doing");
      // Filters: status matches the exact workflow status; statusCategory matches across statuses.
      const started = TaskSearchResult.parse(
        await asEditor("projects.task.search", {
          projectId: project.id,
          status: "doing",
          today: "2026-11-01",
        }),
      );
      assert.deepEqual(
        started.rows.map((row) => row.title).sort(),
        ["New", "Review one", "Review two"],
      );
      const exact = TaskSearchResult.parse(
        await asEditor("projects.task.search", {
          projectId: project.id,
          status: "todo",
          today: "2026-11-01",
        }),
      );
      assert.deepEqual(exact.rows.map((row) => row.title).sort(), ["Waiting"]);
      const activity = z
        .array(TaskActivityEntry)
        .parse(await asEditor("projects.task.activity", { taskId: byTitle["Review one"]!.id }));
      assert.deepEqual(activity[0]!.changes, [
        { field: "status", from: "in_review", to: "doing" },
      ]);

      // Revert to the default: removed statuses in use need a mapping again.
      const defaultRevision = ConfigurationRevision.parse(
        await asOwner("projects.workflow.publish", {
          projectId: project.id,
          expectedRevision: published.revision,
          content: { ...next, statuses: [...next.statuses, { key: "later", name: "Later", category: "backlog" }] },
        }),
      );
      await expectActionError(
        asOwner("projects.workflow.revert", {
          projectId: project.id,
          expectedRevision: published.revision,
          revisionId: published.id,
        }),
        "CONFLICT",
      );
      const reverted = ConfigurationRevision.parse(
        await asOwner("projects.workflow.revert", {
          projectId: project.id,
          expectedRevision: defaultRevision.revision,
          revisionId: published.id,
        }),
      );
      assert.equal(reverted.revision, 3);
      // Maintenance recognizes per-project workflow keys as one instanced definition.
      assert.ok(
        // Only this platform's plugins: the shared test database also holds other modules' revisions.
        (await platform.configurations.plan(platform.db, ["projects"])).every(
          (change) => change.organizationId !== organizationId,
        ),
      );
      assert.deepEqual(reverted.content, published.content);
      const history = await asOwner("projects.workflow.history", { projectId: project.id });
      assert.equal((history as { history: unknown[] }).history.length, 3);

      // Progress counts follow the done categories.
      const portfolio = await asEditor("projects.project.search", {
        query: "Workflow project",
        today,
      });
      const row = (portfolio as { rows: { totalTasks: number; completedTasks: number }[] }).rows[0]!;
      assert.equal(row.totalTasks, 5);
      assert.equal(row.completedTasks, 1);
    } finally {
      await close();
    }
  },
);

test(
  "priority, labels and relations validate, reject cycles and appear in activity and saved-view filters",
  skip,
  async () => {
    const { platform, close, asEditor, editor } = await setup();
    try {
      const project = parseProject(
        await asEditor("projects.project.create", { name: "Relations" }),
      );
      const other = parseProject(
        await asEditor("projects.project.create", { name: "Elsewhere" }),
      );
      const bug = LabelRecord.parse(
        await asEditor("projects.label.create", { name: "Bug", color: "red" }),
      );
      await expectActionError(
        asEditor("projects.label.create", { name: "bug" }),
        "INVALID_INPUT",
        /already exists/,
      );
      const chore = LabelRecord.parse(
        await asEditor("projects.label.create", { name: "Chore", color: "blue" }),
      );
      const make = async (title: string, fields: object = {}) =>
        parseTask(
          await asEditor("projects.task.create", {
            projectId: project.id,
            title,
            ...fields,
          }),
        );
      const a = await make("A", { priority: "urgent", labelIds: [bug.id], estimate: 3 });
      const b = await make("B", { blockedByIds: [a.id] });
      const c = await make("C", { blockedByIds: [b.id], parentId: a.id });
      assert.deepEqual(a.labelIds, [bug.id]);
      assert.equal(a.estimate, 3);
      assert.equal(c.parentId, a.id);
      assert.deepEqual(c.blockedByIds, [b.id]);
      await expectActionError(
        asEditor("projects.task.update", update(a, { blockedByIds: [c.id] })),
        "INVALID_INPUT",
        /cycle/,
      );
      await expectActionError(
        asEditor("projects.task.update", update(a, { blockedByIds: [a.id] })),
        "INVALID_INPUT",
        /itself/,
      );
      await expectActionError(
        asEditor("projects.task.update", update(b, { parentId: c.id })),
        "INVALID_INPUT",
        /one level/,
      );
      await expectActionError(
        asEditor("projects.task.update", update(a, { parentId: b.id })),
        "INVALID_INPUT",
        /sub-issues cannot/,
      );
      const outsider = parseTask(
        await asEditor("projects.task.create", { projectId: other.id, title: "Outside" }),
      );
      await expectActionError(
        asEditor("projects.task.update", update(b, { blockedByIds: [outsider.id] })),
        "INVALID_INPUT",
        /same project/,
      );
      const relations = TaskRelations.parse(
        await asEditor("projects.task.relations", { id: b.id }),
      );
      assert.deepEqual(relations.blockedBy.map((t) => t.identifier), [a.identifier]);
      assert.deepEqual(relations.blocks.map((t) => t.identifier), [c.identifier]);
      const parent = TaskRelations.parse(await asEditor("projects.task.relations", { id: a.id }));
      assert.deepEqual(parent.children.map((t) => t.id), [c.id]);

      // Omitted issue fields are preserved by updates.
      const renamed = parseTask(
        await asEditor("projects.task.update", update(a, { title: "A renamed" })),
      );
      assert.equal(renamed.priority, "urgent");
      assert.deepEqual(renamed.labelIds, [bug.id]);
      assert.equal(renamed.status, "todo");
      const relabeled = parseTask(
        await asEditor(
          "projects.task.update",
          update(renamed, { labelIds: [chore.id], priority: "low", status: "in_progress" }),
        ),
      );
      const archived = LabelRecord.parse(
        await asEditor("projects.label.update", {
          id: bug.id,
          expectedVersion: bug.version,
          name: bug.name,
          color: bug.color,
          archived: true,
        }),
      );
      assert.equal(archived.archived, true);
      await expectActionError(
        asEditor("projects.task.update", update(relabeled, { labelIds: [bug.id] })),
        "INVALID_INPUT",
        /Archived/,
      );
      const activity = z
        .array(TaskActivityEntry)
        .parse(await asEditor("projects.task.activity", { taskId: a.id }));
      assert.deepEqual(
        activity.map((entry) => entry.changes.map((change) => change.field)),
        [["status", "priority", "labels"], ["title"], ["created"]],
      );
      assert.deepEqual(activity[0]!.actor, editor.principal.actor);

      // Board move with a stale version is rejected and leaves the task unchanged.
      await expectActionError(
        asEditor("projects.task.update", update(renamed, { status: "done" })),
        "CONFLICT",
      );
      assert.equal(
        parseTask(await asEditor("projects.task.get", { id: a.id })).status,
        "in_progress",
      );

      // Saved views filter by the new fields on the server.
      const view = TaskSavedView.parse(
        await asEditor("projects.taskView.create", {
          name: "Low chores",
          filters: { priority: "low", labelId: chore.id },
        }),
      );
      const filtered = TaskSearchResult.parse(
        await asEditor("projects.task.search", { ...view.filters, today }),
      );
      assert.deepEqual(filtered.rows.map((row) => row.id), [a.id]);
      const started = TaskSearchResult.parse(
        await asEditor("projects.task.search", { statusCategory: "started", projectId: project.id, today }),
      );
      assert.deepEqual(started.rows.map((row) => row.id), [a.id]);
      const byPriority = TaskSearchResult.parse(
        await asEditor("projects.task.search", { projectId: project.id, sort: "priority", limit: 1, today }),
      );
      assert.equal(byPriority.rows[0]!.id, a.id);
      assert.equal(byPriority.nextCursor?.rank, 1);
      const nextPage = TaskSearchResult.parse(
        await asEditor("projects.task.search", {
          projectId: project.id,
          sort: "priority",
          limit: 5,
          cursor: byPriority.nextCursor,
          today,
        }),
      );
      assert.deepEqual(
        new Set(nextPage.rows.map((row) => row.id)),
        new Set([b.id, c.id]),
      );

      // Bulk edits apply priority and labels atomically.
      const [fb, fc] = [
        parseTask(await asEditor("projects.task.get", { id: b.id })),
        parseTask(await asEditor("projects.task.get", { id: c.id })),
      ];
      const bulk = z.array(TaskRecord).parse(
        await asEditor("projects.task.bulkUpdate", {
          tasks: [fb, fc].map((t) => ({ id: t.id, expectedVersion: t.version })),
          changes: { priority: "high", addLabelIds: [chore.id] },
        }),
      );
      assert.ok(bulk.every((t) => t.priority === "high" && t.labelIds.includes(chore.id)));
      assert.deepEqual(bulk[1]!.blockedByIds, [b.id], "bulk edits keep relations");

      // References link tasks to other modules' records.
      const ticket = { module: "support", type: "ticket", id: randomUUID() };
      const linked = await make("From ticket", { references: [ticket] });
      const found = TaskSearchResult.parse(
        await asEditor("projects.task.search", { reference: ticket, includeCompleted: true, today }),
      );
      assert.deepEqual(found.rows.map((row) => row.id), [linked.id]);

      // Tenant isolation: another workspace cannot see labels or use these tasks.
      const foreign = await createMember(platform, randomUUID(), "editor");
      const asForeign = call(platform, foreign.principal);
      assert.deepEqual(await asForeign("projects.label.list", {}), []);
      const foreignProject = parseProject(
        await asForeign("projects.project.create", { name: "Foreign" }),
      );
      await expectActionError(
        asForeign("projects.task.create", {
          projectId: foreignProject.id,
          title: "Steal",
          labelIds: [chore.id],
        }),
        "INVALID_INPUT",
      );
      await expectActionError(
        asForeign("projects.task.create", {
          projectId: foreignProject.id,
          title: "Steal",
          parentId: a.id,
        }),
        "INVALID_INPUT",
      );
      await expectActionError(
        asForeign("projects.task.relations", { id: a.id }),
        "NOT_FOUND",
      );
      assert.deepEqual(await asForeign("projects.task.activity", { taskId: a.id }), []);
      await expectActionError(
        asForeign("projects.workflow.get", { projectId: project.id }),
        "INVALID_INPUT",
      );
    } finally {
      await close();
    }
  },
);

test(
  "the identifier migration backfills keys, numbers and status categories for existing rows; saved status filters keep their exact key",
  skip,
  async () => {
    const base = new URL(process.env["DATABASE_URL"]!);
    const name = `owneverything_test_backfill_${randomUUID().slice(0, 8)}`;
    const admin = createDb(base.toString());
    await admin.db.execute(sql.raw(`create database ${name}`));
    const target = new URL(base);
    target.pathname = `/${name}`;
    const { db, close: closeDb } = createDb(target.toString());
    const folder = fileURLToPath(new URL("../../../../modules/projects/drizzle", import.meta.url));
    const partial = await mkdtemp(join(tmpdir(), "projects-migrations-"));
    try {
      await migrateCore(db);
      await cp(folder, partial, { recursive: true });
      const journalPath = join(partial, "meta", "_journal.json");
      const journal = JSON.parse(await readFile(journalPath, "utf8"));
      journal.entries = journal.entries.slice(0, 2);
      await writeFile(journalPath, JSON.stringify(journal));
      await migratePlugin(db, "projects", partial);
      const org = randomUUID();
      const run = (query: ReturnType<typeof sql>) => db.execute(query);
      {
        const projectsRows = [
          [randomUUID(), "Customer onboarding"],
          [randomUUID(), "Customer offboarding"],
          [randomUUID(), "x"],
        ] as const;
        for (const [id, projectName] of projectsRows)
          await run(sql`insert into projects (organization_id, id, name) values (${org}, ${id}, ${projectName})`);
        const statuses = ["todo", "in_progress", "in_review", "done"];
        for (const [index, status] of statuses.entries())
          await run(sql`insert into project_tasks (organization_id, id, project_id, title, status, due_date)
            values (${org}, ${randomUUID()}, ${projectsRows[0][0]}, ${`Task ${index}`}, ${status}, ${index === 0 ? null : `2026-11-0${index}`})`);
        const views = [
          [randomUUID(), { query: "", assignment: "mine", status: "in_review", includeCompleted: false, due: "any" }],
          [randomUUID(), { query: "", assignment: "any", includeCompleted: false, due: "overdue" }],
        ] as const;
        for (const [id, filters] of views)
          await run(sql`insert into project_task_views (organization_id, user_id, id, name, filters)
            values (${org}, ${"user"}, ${id}, ${"View"}, ${JSON.stringify(filters)}::jsonb)`);
        await migratePlugin(db, "projects", folder);
        // ADR 0061: migration 0004 unifies saved view `statusKey` back to `status`.
        const migratedViews = [...await run(sql`select id, filters from project_task_views where organization_id = ${org}`)];
        const filtersOf = (id: string) =>
          migratedViews.find((row) => row["id"] === id)!["filters"];
        assert.deepEqual(filtersOf(views[0][0]), {
          query: "",
          assignment: "mine",
          status: "in_review",
          includeCompleted: false,
          due: "any",
        });
        assert.deepEqual(filtersOf(views[1][0]), views[1][1]);
        const keys = [...await run(sql`select name, key, next_task_number from projects where organization_id = ${org} order by name`)];
        // Both names derive CO; whichever sorts first by ID keeps it.
        assert.deepEqual(
          keys.map((row) => row["key"]).slice(0, 2).sort(),
          ["CO", "CO2"],
        );
        assert.deepEqual(
          keys.map((row) => [row["name"], row["next_task_number"]]),
          [
            ["Customer offboarding", 1],
            ["Customer onboarding", 5],
            ["x", 1],
          ],
        );
        assert.equal(keys[2]!["key"], "PRJ");
        const tasks = [...await run(sql`select title, number, status, status_category from project_tasks where organization_id = ${org} order by number`)];
        assert.deepEqual(
          tasks.map((row) => [row["title"], row["number"], row["status_category"]]),
          [
            ["Task 1", 1, "started"],
            ["Task 2", 2, "started"],
            ["Task 3", 3, "completed"],
            ["Task 0", 4, "unstarted"],
          ],
        );
        const aliases = [...await run(sql`select count(*)::int as count from project_keys where organization_id = ${org}`)];
        assert.equal(aliases[0]!["count"], 3);
      }
    } finally {
      await closeDb();
      await rm(partial, { recursive: true, force: true });
      await admin.db.execute(sql.raw(`drop database if exists ${name} with (force)`));
      await admin.close();
    }
  },
);

test(
  "partial-patch updates on projects, tasks, and labels preserve omitted fields and relations",
  skip,
  async () => {
    const { platform, organizationId, owner, editor, asEditor, close } = await setup();
    try {
      const companyId = randomUUID();
      await platform.db.execute(
        sql`insert into companies (organization_id, id, name) values (${organizationId}, ${companyId}, 'Partial Co')`,
      );
      const proj = parseProject(
        await asEditor("projects.project.create", {
          name: "Launch Plan",
          description: "Full launch description",
          companyId,
          ownerId: owner.userId,
          status: "planned",
        }),
      );
      // Update only name -> preserves description, companyId, ownerId, status, key
      const renamedProj = parseProject(
        await asEditor("projects.project.update", {
          id: proj.id,
          expectedVersion: proj.version,
          name: "Launch Plan v2",
        }),
      );
      assert.equal(renamedProj.name, "Launch Plan v2");
      assert.equal(renamedProj.description, "Full launch description");
      assert.equal(renamedProj.companyId, companyId);
      assert.equal(renamedProj.ownerId, owner.userId);
      assert.equal(renamedProj.status, "planned");
      assert.equal(renamedProj.key, proj.key);
      // Rekey without passing name
      const rekeyedProj = parseProject(
        await asEditor("projects.project.update", {
          id: proj.id,
          expectedVersion: renamedProj.version,
          key: "LPV2",
        }),
      );
      assert.equal(rekeyedProj.key, "LPV2");
      assert.equal(rekeyedProj.keyEditable, false);
      assert.equal(rekeyedProj.name, "Launch Plan v2");
      // Explicit null clears nullable columns
      const clearedProj = parseProject(
        await asEditor("projects.project.update", {
          id: proj.id,
          expectedVersion: rekeyedProj.version,
          companyId: null,
          ownerId: null,
        }),
      );
      assert.equal(clearedProj.companyId, null);
      assert.equal(clearedProj.ownerId, null);
      assert.equal(clearedProj.status, "planned");

      // Label partial patch
      const label = LabelRecord.parse(
        await asEditor("projects.label.create", {
          name: "Urgent Bug",
          color: "blue",
          description: "Critical customer issue",
        }),
      );
      const archivedLabel = LabelRecord.parse(
        await asEditor("projects.label.update", {
          id: label.id,
          expectedVersion: label.version,
          archived: true,
        }),
      );
      assert.equal(archivedLabel.archived, true);
      assert.equal(archivedLabel.name, "Urgent Bug");
      assert.equal(archivedLabel.color, "blue");
      assert.equal(archivedLabel.description, "Critical customer issue");
      const renamedLabel = LabelRecord.parse(
        await asEditor("projects.label.update", {
          id: label.id,
          expectedVersion: archivedLabel.version,
          name: "Renamed Bug",
        }),
      );
      assert.equal(renamedLabel.name, "Renamed Bug");
      assert.equal(renamedLabel.archived, true);
      assert.equal(renamedLabel.color, "blue");

      // Task partial patch: preserves scalar fields, defaults, join tables, and activity diff
      const activeLabel = LabelRecord.parse(
        await asEditor("projects.label.create", {
          name: "Backend",
          color: "teal",
          description: "Server work",
        }),
      );
      const blocker = parseTask(
        await asEditor("projects.task.create", {
          projectId: proj.id,
          title: "Blocker task",
        }),
      );
      const parent = parseTask(
        await asEditor("projects.task.create", {
          projectId: proj.id,
          title: "Parent task",
        }),
      );
      const ref = { module: "support", type: "ticket", id: randomUUID() };
      const task = parseTask(
        await asEditor("projects.task.create", {
          projectId: proj.id,
          title: "Implement patch",
          description: "Keep this description intact",
          assigneeId: editor.userId,
          dueDate: "2026-12-01",
          priority: "high",
          labelIds: [activeLabel.id],
          estimate: 5,
          parentId: parent.id,
          blockedByIds: [blocker.id],
          references: [ref],
        }),
      );
      const statusOnly = parseTask(
        await asEditor("projects.task.update", {
          id: task.id,
          expectedVersion: task.version,
          status: "in_progress",
        }),
      );
      assert.equal(statusOnly.status, "in_progress");
      assert.equal(statusOnly.title, "Implement patch");
      assert.equal(statusOnly.description, "Keep this description intact");
      assert.equal(statusOnly.assigneeId, editor.userId);
      assert.equal(statusOnly.dueDate, "2026-12-01");
      assert.equal(statusOnly.priority, "high");
      assert.deepEqual(statusOnly.labelIds, [activeLabel.id]);
      assert.equal(statusOnly.estimate, 5);
      assert.equal(statusOnly.parentId, parent.id);
      assert.deepEqual(statusOnly.blockedByIds, [blocker.id]);
      assert.deepEqual(statusOnly.references, [ref]);

      // Clear nullable task fields via explicit null
      const clearedTask = parseTask(
        await asEditor("projects.task.update", {
          id: task.id,
          expectedVersion: statusOnly.version,
          assigneeId: null,
          dueDate: null,
          estimate: null,
          parentId: null,
        }),
      );
      assert.equal(clearedTask.assigneeId, null);
      assert.equal(clearedTask.dueDate, null);
      assert.equal(clearedTask.estimate, null);
      assert.equal(clearedTask.parentId, null);
      assert.equal(clearedTask.title, "Implement patch");
      assert.equal(clearedTask.description, "Keep this description intact");
      assert.deepEqual(clearedTask.labelIds, [activeLabel.id]);
      assert.deepEqual(clearedTask.blockedByIds, [blocker.id]);

      const activity = z
        .array(TaskActivityEntry)
        .parse(await asEditor("projects.task.activity", { taskId: task.id }));
      assert.deepEqual(
        activity[1]!.changes.map((c) => c.field),
        ["status"],
      );
      assert.deepEqual(
        activity[0]!.changes.map((c) => c.field).sort(),
        ["assignee", "dueDate", "estimate", "parent"],
      );
    } finally {
      await close();
    }
  },
);
