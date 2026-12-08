import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import {
  CompanyRecord,
  ProjectRecord,
  ProjectSearchResult,
  TaskRecord,
} from "@owneverything/contracts";
import { z } from "zod";
import { setMembership } from "@owneverything/core/auth/admin";
import { serverPlugin as crm } from "@owneverything/mod-crm/server";
import { serverPlugin as projects } from "@owneverything/mod-projects/server";
import {
  agentPrincipal,
  call,
  createMember,
  createTestPlatform,
  expectActionError,
  servicePrincipal,
  skipWithoutDatabase,
} from "@owneverything/testing";

test(
  "project portfolio computes full task progress, filters before paging and protects related names and tenancy",
  skipWithoutDatabase(),
  async () => {
    const { platform, organizationId, close } = await createTestPlatform({
      plugins: [crm, projects],
      enableApps: ["crm"],
    });
    try {
      const owner = await createMember(platform, organizationId, "owner", {
        name: "Portfolio owner",
      });
      const viewer = await createMember(platform, organizationId, "viewer");
      const foreign = await createMember(platform, randomUUID(), "owner");
      const run = call(platform, owner.principal),
        read = call(platform, viewer.principal);
      const company = CompanyRecord.parse(
        await run("crm.company.create", { name: "Restricted customer name" }),
      );
      const project = ProjectRecord.parse(
        await run("projects.project.create", {
          name: "Portfolio delivery",
          description: "Searchneedle description",
          companyId: company.id,
          ownerId: owner.userId,
          tasks: [
            { title: "Old open", dueDate: "2026-10-01" },
            { title: "Done before", status: "done", dueDate: "2026-09-01" },
            { title: "Due today", dueDate: "2026-10-29" },
            { title: "Undated" },
          ],
        }),
      );
      const find = async (extra: Record<string, unknown> = {}) =>
        ProjectSearchResult.parse(
          await read("projects.project.search", {
            today: "2026-10-29",
            ...extra,
          }),
        );
      const result = (await find({ query: "searchneedle" })).rows[0]!;
      assert.equal(result.id, project.id);
      assert.equal(result.totalTasks, 4);
      assert.equal(result.completedTasks, 1);
      assert.equal(result.overdueTasks, 1);
      assert.equal(result.nextDueDate, "2026-10-01");
      assert.equal(result.companyName, company.name);
      assert.equal(
        result.ownerName,
        owner.principal.permissions.includes("member:read")
          ? "Portfolio owner"
          : null,
      );
      assert.equal(Object.hasOwn(result, "onboarding"), false);
      const limited = call(platform, {
        ...viewer.principal,
        permissions: ["project:read"],
      });
      const limitedResult = ProjectSearchResult.parse(
        await limited("projects.project.search", {
          today: "2026-10-29",
          query: project.name,
        }),
      ).rows[0]!;
      assert.equal(limitedResult.companyName, null);
      assert.equal(limitedResult.ownerName, null);
      assert.deepEqual(
        ProjectSearchResult.parse(
          await limited("projects.project.search", {
            today: "2026-10-29",
            query: company.name,
          }),
        ).rows,
        [],
      );
      assert.equal(
        (await find({ query: company.name })).rows[0]?.id,
        project.id,
      );
      assert.deepEqual((await find({ ownership: "mine" })).rows, []);
      assert.equal(
        ProjectSearchResult.parse(
          await run("projects.project.search", {
            today: "2026-10-29",
            ownership: "mine",
          }),
        ).rows[0]?.id,
        project.id,
      );
      await call(platform, foreign.principal)("projects.project.create", {
        name: "Portfolio foreign",
        tasks: [{ title: "Never counted", dueDate: "2026-01-01" }],
      });
      const ids = [project.id];
      for (let n = 0; n < 5; n++)
        ids.push(
          ProjectRecord.parse(
            await run("projects.project.create", {
              name: `Portfolio paged ${n}`,
              tasks: [{ title: "Overdue work", dueDate: "2026-01-01" }],
            }),
          ).id,
        );
      await run("projects.project.create", {
        name: "Portfolio completed",
        status: "completed",
        tasks: [{ title: "Done", status: "done", dueDate: "2026-01-01" }],
      });
      await run("projects.project.create", {
        name: "Portfolio empty",
        status: "planned",
      });
      const seen: string[] = [];
      let after: string | undefined;
      do {
        const page = await find({
          query: "Portfolio",
          overdueOnly: true,
          status: "active",
          limit: 2,
          ...(after ? { after } : {}),
        });
        seen.push(...page.rows.map((row) => row.id));
        after = page.nextCursor ?? undefined;
      } while (after);
      assert.deepEqual(seen, ids.sort());
      const empty = (await find({ status: "planned" })).rows[0]!;
      assert.equal(empty.totalTasks, 0);
      assert.equal(empty.overdueTasks, 0);
      assert.equal(empty.nextDueDate, null);
      const [old] = z
        .array(TaskRecord)
        .parse(await run("projects.task.list", { projectId: project.id }))
        .filter((task) => task.title === "Old open");
      await run("projects.task.update", {
        id: old!.id,
        expectedVersion: old!.version,
        title: old!.title,
        description: old!.description,
        assigneeId: old!.assigneeId,
        dueDate: old!.dueDate,
        status: "done",
      });
      const updated = (await find({ query: project.name })).rows[0]!;
      assert.equal(updated.completedTasks, 2);
      assert.equal(updated.overdueTasks, 0);
      assert.equal(updated.nextDueDate, "2026-10-29");
      for (const query of ["%", "_", "\\"])
        assert.deepEqual((await find({ query })).rows, []);
      await run("projects.project.create", { name: "Literal 50%_\\ project" });
      assert.equal((await find({ query: "50%_\\" })).rows.length, 1);
      await expectActionError(
        call(platform, agentPrincipal(organizationId, ["project:read"]))(
          "projects.project.search",
          { today: "2026-10-29" },
        ),
        "FORBIDDEN",
      );
      await expectActionError(
        call(platform, servicePrincipal(organizationId, ["project:read"]))(
          "projects.project.search",
          { today: "2026-10-29", ownership: "mine" },
        ),
        "FORBIDDEN",
      );
      await setMembership(platform.db, organizationId, viewer.userId, null);
      await expectActionError(find(), "FORBIDDEN");
    } finally {
      await close();
    }
  },
);
