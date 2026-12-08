import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  ProjectRecord,
  TaskRecord,
  TaskSavedView,
  TaskSearchResult,
} from "@owneverything/contracts";
import { setManagedAgentAccess } from "@owneverything/core";
import { setMembership } from "@owneverything/core/auth/admin";
import { serverPlugin as projects } from "@owneverything/mod-projects/server";
import {
  call,
  createMember,
  createTestPlatform,
  expectActionError,
  skipWithoutDatabase,
} from "@owneverything/testing";

test(
  "task queries paginate due dates and undated tasks across projects, filter full stored data, and recheck scope",
  skipWithoutDatabase(),
  async () => {
    const { platform, organizationId, close } = await createTestPlatform({
      plugins: [projects],
    });
    try {
      const owner = await createMember(platform, organizationId, "owner");
      const viewer = await createMember(platform, organizationId, "viewer");
      const write = call(platform, owner.principal);
      const read = call(platform, viewer.principal);
      const a = ProjectRecord.parse(
        await write("projects.project.create", { name: "Delivery A" }),
      );
      const b = ProjectRecord.parse(
        await write("projects.project.create", { name: "Delivery B" }),
      );
      const fields = [
        { title: "Earlier", dueDate: "2026-10-27", assigneeId: viewer.userId },
        { title: "Today", dueDate: "2026-10-29", assigneeId: viewer.userId },
        { title: "Same day", dueDate: "2026-10-29", assigneeId: owner.userId },
        { title: "Later", dueDate: "2026-11-10" },
        { title: "100% literal_under\\slash" },
        { title: "Undated review", status: "in_review" },
        { title: "Done", status: "done", dueDate: "2026-10-20" },
      ];
      const inserted = [];
      for (const [index, values] of fields.entries())
        inserted.push(
          TaskRecord.parse(
            await write("projects.task.create", {
              ...values,
              projectId: index % 2 ? b.id : a.id,
            }),
          ),
        );
      const today = "2026-10-29";
      const search = async (filters: Record<string, unknown> = {}) =>
        TaskSearchResult.parse(
          await read("projects.task.search", { today, ...filters }),
        );
      const all = await search({ includeCompleted: true });
      const paged: string[] = [];
      let cursor: unknown;
      do {
        const page = await search({
          includeCompleted: true,
          limit: 2,
          ...(cursor ? { cursor } : {}),
        });
        paged.push(...page.rows.map((row) => row.id));
        cursor = page.nextCursor;
      } while (cursor);
      assert.deepEqual(
        paged,
        all.rows.map((row) => row.id),
      );
      assert.equal(new Set(paged).size, 7);
      assert.equal(all.rows[0]?.title, "Done");
      assert.equal(all.rows.at(-1)?.dueDate, null);
      assert.equal((await search()).rows.length, 6);
      assert.equal((await search({ assignment: "mine" })).rows.length, 2);
      assert.equal(
        (await search({ due: "overdue" })).rows[0]?.title,
        "Earlier",
      );
      assert.equal((await search({ due: "today" })).rows.length, 2);
      assert.equal((await search({ due: "undated" })).rows.length, 2);
      assert.equal((await search({ status: "done" })).rows[0]?.title, "Done");
      assert.equal(
        (await search({ query: "100% literal_under\\slash" })).rows.length,
        1,
      );
      assert.equal((await search({ query: "%" })).rows.length, 1);
      assert.ok(
        (await search({ query: "Delivery B" })).rows.every(
          (row) => row.projectId === b.id,
        ),
      );
      assert.ok(
        (await search({ projectId: a.id })).rows.every(
          (row) => row.projectId === a.id,
        ),
      );
      assert.equal(
        (await search({ assignment: "mine" })).rows[0]?.assigneeName,
        null,
      );
      const named = TaskSearchResult.parse(
        await call(platform, {
          ...viewer.principal,
          permissions: [...viewer.principal.permissions, "member:read"],
        })("projects.task.search", { today, assignment: "mine" }),
      );
      assert.equal(named.rows[0]?.assigneeName, "Test viewer");
      await assert.rejects(
        read("projects.task.search", {
          today,
          assignment: "mine",
          assigneeId: owner.userId,
        }),
        /Choose an assignment preset/,
      );
      const foreign = await createMember(platform, randomUUID(), "viewer");
      assert.deepEqual(
        TaskSearchResult.parse(
          await call(platform, foreign.principal)("projects.task.search", {
            today,
            projectId: a.id,
          }),
        ).rows,
        [],
      );

      const agent = {
        ...owner.principal,
        actor: { kind: "agent" as const, id: randomUUID() },
      };
      const configure = (projectIds: string[]) =>
        platform.db.transaction((tx) =>
          setManagedAgentAccess(
            { ...owner.principal, tx },
            {
              agentId: agent.actor.id,
              ownerUserId: owner.userId,
              enabled: true,
              projectIds,
              channelIds: [],
              documentSpaceIds: [],
            },
          ),
        );
      await configure([a.id]);
      const agentCall = call(platform, agent);
      await expectActionError(
        agentCall("projects.task.search", { today }),
        "FORBIDDEN",
      );
      await expectActionError(
        agentCall("projects.task.search", { today, projectId: b.id }),
        "FORBIDDEN",
      );
      assert.ok(
        TaskSearchResult.parse(
          await agentCall("projects.task.search", { today, projectId: a.id }),
        ).rows.length,
      );
      await configure([]);
      await expectActionError(
        agentCall("projects.task.search", { today, projectId: a.id }),
        "FORBIDDEN",
      );
      await setMembership(platform.db, organizationId, viewer.userId, null);
      await expectActionError(
        read("projects.task.search", { today }),
        "FORBIDDEN",
      );
    } finally {
      await close();
    }
  },
);

test(
  "personal task views retain filters, replay once, enforce versions and cannot be read or changed by another member",
  skipWithoutDatabase(),
  async () => {
    const { platform, organizationId, close } = await createTestPlatform({
      plugins: [projects],
    });
    try {
      const viewer = await createMember(platform, organizationId, "viewer");
      const other = await createMember(platform, organizationId, "owner");
      const execute = call(platform, viewer.principal);
      const theirs = call(platform, other.principal);
      const input = {
        name: "My overdue work",
        filters: { assignment: "mine", due: "overdue" },
      };
      const key = randomUUID();
      const saved = TaskSavedView.parse(
        await execute("projects.taskView.create", input, key),
      );
      assert.deepEqual(
        await execute("projects.taskView.create", input, key),
        saved,
      );
      const list = () =>
        execute("projects.taskView.list", {}).then((value) =>
          z.array(TaskSavedView).parse(value),
        );
      assert.equal((await list()).length, 1);
      assert.equal(saved.filters.due, "overdue");
      assert.equal(saved.filters.assignment, "mine");
      assert.deepEqual(await theirs("projects.taskView.list", {}), []);
      assert.deepEqual(await execute("projects.taskView.get", { id: saved.id }), saved);
      assert.equal(await theirs("projects.taskView.get", { id: saved.id }), null);
      const update = { ...input, id: saved.id, expectedVersion: saved.version };
      await expectActionError(
        theirs("projects.taskView.update", update),
        "CONFLICT",
      );
      await expectActionError(
        theirs("projects.taskView.delete", {
          id: saved.id,
          expectedVersion: 1,
        }),
        "CONFLICT",
      );
      const revised = TaskSavedView.parse(
        await execute("projects.taskView.update", {
          ...update,
          name: "Current priorities",
        }),
      );
      assert.equal(revised.version, 2);
      await expectActionError(
        execute("projects.taskView.update", update),
        "CONFLICT",
      );
      await expectActionError(
        execute("projects.taskView.delete", {
          id: saved.id,
          expectedVersion: 1,
        }),
        "CONFLICT",
      );
      await execute("projects.taskView.delete", {
        id: saved.id,
        expectedVersion: 2,
      });
      assert.deepEqual(await list(), []);
      await setMembership(platform.db, organizationId, viewer.userId, null);
      await expectActionError(
        execute("projects.taskView.create", input, key),
        "FORBIDDEN",
      );
      await expectActionError(
        execute("projects.taskView.list", {}),
        "FORBIDDEN",
      );
    } finally {
      await close();
    }
  },
);

test(
  "projects.taskView.update preserves omitted name or filters",
  skipWithoutDatabase(),
  async () => {
    const { platform, organizationId, close } = await createTestPlatform({
      plugins: [projects],
    });
    try {
      const owner = await createMember(platform, organizationId, "owner");
      const execute = call(platform, owner.principal);
      const created = TaskSavedView.parse(
        await execute("projects.taskView.create", {
          name: "My high priority",
          filters: { priority: "high", assignment: "mine" },
        }),
      );
      const renamed = TaskSavedView.parse(
        await execute("projects.taskView.update", {
          id: created.id,
          expectedVersion: created.version,
          name: "Renamed view",
        }),
      );
      assert.equal(renamed.name, "Renamed view");
      assert.equal(renamed.filters.priority, "high");
      assert.equal(renamed.filters.assignment, "mine");
      const refiltered = TaskSavedView.parse(
        await execute("projects.taskView.update", {
          id: created.id,
          expectedVersion: renamed.version,
          filters: { priority: "urgent", due: "today" },
        }),
      );
      assert.equal(refiltered.name, "Renamed view");
      assert.equal(refiltered.filters.priority, "urgent");
      assert.equal(refiltered.filters.due, "today");
      await expectActionError(
        execute("projects.taskView.update", {
          id: created.id,
          expectedVersion: renamed.version,
          name: "Stale",
        }),
        "CONFLICT",
      );
    } finally {
      await close();
    }
  },
);
