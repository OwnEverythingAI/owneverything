import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  ProjectRecord,
  TaskCalendarResult,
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
  "deadline counts include all matching tasks and use the same scope as paginated day searches",
  skipWithoutDatabase(),
  async () => {
    const { platform, organizationId, close } = await createTestPlatform({
      plugins: [projects],
    });
    try {
      const owner = await createMember(platform, organizationId, "owner");
      const viewer = await createMember(platform, organizationId, "viewer");
      const execute = call(platform, owner.principal),
        read = call(platform, viewer.principal);
      const a = ProjectRecord.parse(
        await execute("projects.project.create", {
          name: "Calendar A",
          tasks: Array.from({ length: 50 }, (_, n) => ({
            title: `Due ${n}`,
            dueDate: "2028-02-29",
            assigneeId: viewer.userId,
          })),
        }),
      );
      const b = ProjectRecord.parse(
        await execute("projects.project.create", {
          name: "Calendar B",
          tasks: [
            { title: "100% literal_under", dueDate: "2028-02-29" },
            { title: "Done", status: "done", dueDate: "2028-02-29" },
            { title: "March", dueDate: "2028-03-01" },
            { title: "Unscheduled" },
            { title: "Outside window", dueDate: "2028-04-01" },
          ],
        }),
      );
      const interval = {
        today: "2028-02-29",
        from: "2028-02-01",
        through: "2028-03-02",
      };
      const count = async (filters: Record<string, unknown> = {}) =>
        TaskCalendarResult.parse(
          await read("projects.task.calendar", { ...interval, ...filters }),
        ).days;
      assert.deepEqual(await count(), [
        { date: "2028-02-29", count: 51, completed: 0 },
        { date: "2028-03-01", count: 1, completed: 0 },
      ]);
      assert.deepEqual((await count({ includeCompleted: true }))[0], {
        date: "2028-02-29",
        count: 52,
        completed: 1,
      });
      assert.deepEqual(await count({ assignment: "mine" }), [
        { date: "2028-02-29", count: 50, completed: 0 },
      ]);
      assert.equal((await count({ assignment: "unassigned" }))[0]!.count, 1);
      assert.equal((await count({ query: "%" }))[0]!.count, 1);
      assert.equal((await count({ query: "Calendar A" }))[0]!.count, 50);
      assert.deepEqual(await count({ projectId: a.id }), [
        { date: "2028-02-29", count: 50, completed: 0 },
      ]);
      const input = {
        today: interval.today,
        dueFrom: "2028-02-29",
        dueThrough: "2028-02-29",
        limit: 50,
      };
      const first = TaskSearchResult.parse(
        await read("projects.task.search", input),
      );
      assert.equal(first.rows.length, 50);
      assert.ok(first.nextCursor);
      const next = TaskSearchResult.parse(
        await read("projects.task.search", {
          ...input,
          cursor: first.nextCursor,
        }),
      );
      assert.equal(next.rows.length, 1);
      assert.equal(next.nextCursor, null);
      assert.ok(
        [...first.rows, ...next.rows].every(
          (task) => task.dueDate === "2028-02-29",
        ),
      );
      assert.equal(
        new Set([...first.rows, ...next.rows].map((task) => task.id)).size,
        51,
      );
      await assert.rejects(
        read("projects.task.calendar", { ...interval, through: "2028-04-30" }),
        z.ZodError,
      );
      await assert.rejects(
        read("projects.task.calendar", { ...interval, through: "2028-01-31" }),
        z.ZodError,
      );
      await assert.rejects(
        read("projects.task.search", { ...input, dueThrough: "2028-02-28" }),
        z.ZodError,
      );
      const foreign = await createMember(platform, randomUUID(), "viewer");
      assert.deepEqual(
        TaskCalendarResult.parse(
          await call(platform, foreign.principal)(
            "projects.task.calendar",
            interval,
          ),
        ).days,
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
      await expectActionError(
        call(platform, agent)("projects.task.calendar", interval),
        "FORBIDDEN",
      );
      await expectActionError(
        call(platform, agent)("projects.task.calendar", {
          ...interval,
          projectId: b.id,
        }),
        "FORBIDDEN",
      );
      assert.equal(
        TaskCalendarResult.parse(
          await call(platform, agent)("projects.task.calendar", {
            ...interval,
            projectId: a.id,
          }),
        ).days[0]!.count,
        50,
      );
      await configure([]);
      await expectActionError(
        call(platform, agent)("projects.task.calendar", {
          ...interval,
          projectId: a.id,
        }),
        "FORBIDDEN",
      );
      await setMembership(platform.db, organizationId, viewer.userId, null);
      await expectActionError(
        read("projects.task.calendar", interval),
        "FORBIDDEN",
      );
    } finally {
      await close();
    }
  },
);
