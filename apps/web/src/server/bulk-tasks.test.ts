import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import {
  PLUGIN_API_VERSION,
  ProjectRecord,
  TaskRecord,
} from "@owneverything/contracts";
import { ActionError, coreSchema } from "@owneverything/core";
import { setMembership } from "@owneverything/core/auth/admin";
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
  "bulk task updates are bounded, atomic, versioned, retryable and preserve unselected fields",
  skipWithoutDatabase(),
  async () => {
    const { platform, organizationId, close } = await createTestPlatform({
      plugins: [projects],
    });
    try {
      const editor = await createMember(platform, organizationId, "editor");
      const viewer = await createMember(platform, organizationId, "viewer");
      const teammate = await createMember(platform, organizationId, "editor");
      const foreign = await createMember(platform, randomUUID(), "editor");
      const run = call(platform, editor.principal);
      const project = ProjectRecord.parse(
        await run("projects.project.create", {
          name: "Bulk planning",
          tasks: [
            { title: "First task", description: "Preserve this description" },
            { title: "Second task", dueDate: "2026-11-20" },
            { title: "Not selected" },
          ],
        }),
      );
      const get = async () =>
        z
          .array(TaskRecord)
          .parse(await run("projects.task.list", { projectId: project.id }))
          .sort((a, b) => a.id.localeCompare(b.id));
      const before = await get();
      const selected = before
        .slice(0, 2)
        .map((task) => ({
          id: task.id.toUpperCase(),
          expectedVersion: task.version,
        }));
      const key = randomUUID();
      const input = {
        tasks: selected,
        changes: {
          status: "in_review",
          assigneeId: teammate.userId,
          dueDate: "2026-12-01",
        },
      };
      const result = z
        .array(TaskRecord)
        .parse(await run("projects.task.bulkUpdate", input, key));
      assert.deepEqual(
        await run("projects.task.bulkUpdate", input, key),
        result,
      );
      for (const [index, task] of result.entries()) {
        assert.equal(task.version, before[index]!.version + 1);
        assert.equal(task.status, "in_review");
        assert.equal(task.assigneeId, teammate.userId);
        assert.equal(task.dueDate, "2026-12-01");
        assert.equal(task.title, before[index]!.title);
        assert.equal(task.description, before[index]!.description);
      }
      assert.deepEqual((await get())[2], before[2]);
      const outbox = async () =>
        platform.db
          .select()
          .from(coreSchema.outbox)
          .where(
            and(
              eq(coreSchema.outbox.organizationId, organizationId),
              eq(coreSchema.outbox.type, "projects.task.changed"),
            ),
          );
      const eventsBefore = await outbox();
      const staleInput = {
        tasks: [
          { id: result[0]!.id, expectedVersion: result[0]!.version },
          { id: result[1]!.id, expectedVersion: before[1]!.version },
        ],
        changes: { status: "done" },
      };
      await expectActionError(
        run("projects.task.bulkUpdate", staleInput),
        "CONFLICT",
      );
      assert.deepEqual(
        (await get()).slice(0, 2),
        result,
        "a later conflict rolls back earlier task updates",
      );
      assert.equal(
        (await outbox()).length,
        eventsBefore.length,
        "a failed batch leaves no partial outbox events",
      );
      const cleared = z.array(TaskRecord).parse(
        await run("projects.task.bulkUpdate", {
          tasks: result.map((task) => ({
            id: task.id,
            expectedVersion: task.version,
          })),
          changes: { dueDate: null, assigneeId: null },
        }),
      );
      assert.ok(
        cleared.every(
          (task) =>
            task.dueDate === null &&
            task.assigneeId === null &&
            task.status === "in_review",
        ),
      );
      const now = cleared.map((task) => ({
        id: task.id,
        expectedVersion: task.version,
      }));
      await assert.rejects(
        run("projects.task.bulkUpdate", {
          tasks: [now[0], now[0]],
          changes: { status: "done" },
        }),
        z.ZodError,
      );
      await assert.rejects(
        run("projects.task.bulkUpdate", { tasks: now, changes: {} }),
        z.ZodError,
      );
      await assert.rejects(
        run("projects.task.bulkUpdate", {
          tasks: Array.from({ length: 51 }, () => ({
            id: randomUUID(),
            expectedVersion: 1,
          })),
          changes: { status: "done" },
        }),
        z.ZodError,
      );
      await expectActionError(
        run("projects.task.bulkUpdate", {
          tasks: now,
          changes: { assigneeId: foreign.userId },
        }),
        "INVALID_INPUT",
      );
      const foreignProject = ProjectRecord.parse(
        await call(platform, foreign.principal)("projects.project.create", {
          name: "Other tenant",
          tasks: [{ title: "Private task" }],
        }),
      );
      const foreignTask = z.array(TaskRecord).parse(
        await call(platform, foreign.principal)("projects.task.list", {
          projectId: foreignProject.id,
        }),
      )[0]!;
      await expectActionError(
        run("projects.task.bulkUpdate", {
          tasks: [{ id: foreignTask.id, expectedVersion: foreignTask.version }],
          changes: { status: "done" },
        }),
        "CONFLICT",
      );
      for (const principal of [
        viewer.principal,
        agentPrincipal(organizationId, ["project:write"]),
        servicePrincipal(organizationId, ["project:write"]),
      ])
        await expectActionError(
          call(platform, principal)("projects.task.bulkUpdate", {
            tasks: now,
            changes: { status: "done" },
          }),
          "FORBIDDEN",
        );
      await setMembership(platform.db, organizationId, editor.userId, null);
      await expectActionError(
        run("projects.task.bulkUpdate", input, key),
        "FORBIDDEN",
      );
      const finalTasks = z
        .array(TaskRecord)
        .parse(
          await call(platform, viewer.principal)("projects.task.list", {
            projectId: project.id,
          }),
        )
        .sort((a, b) => a.id.localeCompare(b.id));
      assert.deepEqual(finalTasks.slice(0, 2), cleared);
    } finally {
      await close();
    }
  },
);

test(
  "bulk task changes honor native task-update overrides inside the same transaction",
  skipWithoutDatabase(),
  async () => {
    let blockedId = "";
    const policy: import("@owneverything/core").ServerPlugin = {
      manifest: {
        name: "planning-policy",
        version: "1.0.0",
        apiVersion: `^${PLUGIN_API_VERSION}`,
        description: "Require review before completing selected work",
        entities: [],
        permissions: ["project:write"],
        publishes: [],
        subscribes: [],
        actions: [],
      },
      install({ actions }) {
        actions.override({
          plugin: "planning-policy",
          action: "projects.task.update",
          handler: async (input, _ctx, next) => {
            const patch = z
              .object({ id: z.uuid(), status: z.string() })
              .parse(input);
            if (patch.id === blockedId && patch.status === "done") {
              throw new ActionError(
                "INVALID_INPUT",
                "Review this task before completing it",
              );
            }
            return next();
          },
        });
      },
    };
    const { platform, organizationId, close } = await createTestPlatform({
      plugins: [projects, policy],
    });
    try {
      const editor = await createMember(platform, organizationId, "editor");
      const run = call(platform, editor.principal);
      const project = ProjectRecord.parse(
        await run("projects.project.create", {
          name: "Policy-controlled work",
          tasks: [{ title: "One" }, { title: "Two" }],
        }),
      );
      const rows = z
        .array(TaskRecord)
        .parse(await run("projects.task.list", { projectId: project.id }))
        .sort((a, b) => a.id.localeCompare(b.id));
      blockedId = rows[1]!.id;
      await expectActionError(
        run("projects.task.bulkUpdate", {
          tasks: rows.map((row) => ({
            id: row.id,
            expectedVersion: row.version,
          })),
          changes: { status: "done" },
        }),
        "INVALID_INPUT",
        /Review this task/,
      );
      assert.deepEqual(
        z
          .array(TaskRecord)
          .parse(await run("projects.task.list", { projectId: project.id }))
          .sort((a, b) => a.id.localeCompare(b.id)),
        rows,
      );
      const saved = z.array(TaskRecord).parse(
        await run("projects.task.bulkUpdate", {
          tasks: rows.map((row) => ({
            id: row.id,
            expectedVersion: row.version,
          })),
          changes: { status: "in_review" },
        }),
      );
      assert.ok(
        saved.every((row) => row.status === "in_review" && row.version === 2),
      );
    } finally {
      await close();
    }
  },
);
