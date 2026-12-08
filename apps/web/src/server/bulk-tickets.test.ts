import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import {
  PLUGIN_API_VERSION,
  ProjectRecord,
  TicketRecord,
} from "@owneverything/contracts";
import {
  ActionError,
  coreSchema,
  type ServerPlugin,
} from "@owneverything/core";
import { setMembership } from "@owneverything/core/auth/admin";
import { serverPlugin as support } from "@owneverything/mod-support/server";
import { serverPlugin as projects } from "@owneverything/mod-projects/server";
import {
  agentPrincipal,
  call,
  createMember,
  createTestPlatform,
  enableApps,
  expectActionError,
  servicePrincipal,
  skipWithoutDatabase,
} from "@owneverything/testing";

test(
  "bulk ticket triage retains project links and checks their ordinary action permissions",
  skipWithoutDatabase(),
  async () => {
    const { platform, organizationId, close } = await createTestPlatform({
      plugins: [projects, support],
      enableApps: ["support"],
    });
    try {
      const editor = await createMember(platform, organizationId, "editor");
      const run = call(platform, editor.principal);
      const project = ProjectRecord.parse(
        await run("projects.project.create", {
          name: "Linked delivery",
          tasks: [],
        }),
      );
      const ticket = TicketRecord.parse(
        await run("support.ticket.create", {
          subject: "Project question",
          projectId: project.id,
        }),
      );
      const input = {
        tickets: [{ id: ticket.id, expectedVersion: ticket.version }],
        changes: { priority: "high" },
      };
      await expectActionError(
        call(platform, {
          ...editor.principal,
          permissions: ["support:read", "support:write"],
        })("support.ticket.bulkUpdate", input),
        "FORBIDDEN",
      );
      assert.deepEqual(
        await run("support.ticket.get", { id: ticket.id }),
        ticket,
      );
      const [updated] = z
        .array(TicketRecord)
        .parse(await run("support.ticket.bulkUpdate", input));
      assert.equal(updated!.projectId, project.id);
      assert.equal(updated!.priority, "high");
      assert.equal(updated!.version, 2);
    } finally {
      await close();
    }
  },
);

test(
  "bulk ticket triage preserves fields and intake policy, rolls back conflicts, and checks current authority before retries",
  skipWithoutDatabase(),
  async () => {
    const { platform, organizationId, close } = await createTestPlatform({
      plugins: [support],
      enableApps: ["support"],
    });
    try {
      const editor = await createMember(platform, organizationId, "editor");
      const viewer = await createMember(platform, organizationId, "viewer");
      const teammate = await createMember(platform, organizationId, "editor");
      const foreign = await createMember(platform, randomUUID(), "editor");
      await enableApps(platform, foreign.principal.organizationId, ["support"]);
      const run = call(platform, editor.principal);
      const get = async () =>
        z.array(TicketRecord).parse(await run("support.ticket.list", {}));
      for (let n = 0; n < 3; n++)
        await run("support.ticket.create", {
          subject: `Triage ${n}`,
          description: `Keep description ${n}`,
        });
      const before = await get();
      const input = {
        tickets: before.slice(0, 2).map((row) => ({
          id: row.id.toUpperCase(),
          expectedVersion: row.version,
        })),
        changes: {
          status: "waiting",
          priority: "urgent",
          queue: "Escalations",
          assigneeId: teammate.userId,
        },
      };
      const key = randomUUID();
      const result = z
        .array(TicketRecord)
        .parse(await run("support.ticket.bulkUpdate", input, key));
      assert.deepEqual(
        await run("support.ticket.bulkUpdate", input, key),
        result,
      );
      for (const [index, row] of result.entries()) {
        assert.equal(row.version, before[index]!.version + 1);
        assert.equal(row.status, "waiting");
        assert.equal(row.priority, "urgent");
        assert.equal(row.queue, "Escalations");
        assert.equal(row.assigneeId, teammate.userId);
        for (const field of [
          "subject",
          "description",
          "companyId",
          "projectId",
          "createdBy",
          "createdAt",
          "policy",
        ] as const)
          assert.deepEqual(row[field], before[index]![field]);
      }
      assert.deepEqual((await get())[2], before[2]);
      const outbox = async () =>
        platform.db
          .select()
          .from(coreSchema.outbox)
          .where(
            and(
              eq(coreSchema.outbox.organizationId, organizationId),
              eq(coreSchema.outbox.type, "support.ticket.changed"),
            ),
          );
      assert.equal((await outbox()).length, 2);
      await expectActionError(
        run("support.ticket.bulkUpdate", {
          tickets: result.map((row, index) => ({
            id: row.id,
            expectedVersion: index ? row.version - 1 : row.version,
          })),
          changes: { status: "resolved" },
        }),
        "CONFLICT",
      );
      assert.deepEqual((await get()).slice(0, 2), result);
      assert.equal(
        (await outbox()).length,
        2,
        "failed batches leave no partial events",
      );
      const selected = result.map((row) => ({
        id: row.id,
        expectedVersion: row.version,
      }));
      for (const invalid of [
        { tickets: [], changes: { status: "resolved" } },
        {
          tickets: [
            selected[0],
            { ...selected[0], id: selected[0]!.id.toUpperCase() },
          ],
          changes: { status: "resolved" },
        },
        { tickets: selected, changes: {} },
        { tickets: selected, changes: { subject: "Not a bulk field" } },
        {
          tickets: Array.from({ length: 51 }, () => ({
            id: randomUUID(),
            expectedVersion: 1,
          })),
          changes: { status: "resolved" },
        },
      ])
        await assert.rejects(
          run("support.ticket.bulkUpdate", invalid),
          z.ZodError,
        );
      await expectActionError(
        run("support.ticket.bulkUpdate", {
          tickets: selected,
          changes: { assigneeId: foreign.userId },
        }),
        "INVALID_INPUT",
      );
      const other = TicketRecord.parse(
        await call(platform, foreign.principal)("support.ticket.create", {
          subject: "Other workspace",
        }),
      );
      await expectActionError(
        run("support.ticket.bulkUpdate", {
          tickets: [{ id: other.id, expectedVersion: other.version }],
          changes: { status: "resolved" },
        }),
        "CONFLICT",
      );
      for (const principal of [
        viewer.principal,
        agentPrincipal(organizationId, ["support:write"]),
        servicePrincipal(organizationId, ["support:write"]),
      ]) {
        await expectActionError(
          call(platform, principal)("support.ticket.bulkUpdate", {
            tickets: selected,
            changes: { status: "resolved" },
          }),
          "FORBIDDEN",
        );
      }
      const cleared = z.array(TicketRecord).parse(
        await run("support.ticket.bulkUpdate", {
          tickets: selected,
          changes: { assigneeId: null },
        }),
      );
      assert.ok(
        cleared.every(
          (row) =>
            row.assigneeId === null &&
            row.status === "waiting" &&
            row.priority === "urgent" &&
            row.queue === "Escalations",
        ),
      );
      await setMembership(platform.db, organizationId, editor.userId, null);
      await expectActionError(
        run("support.ticket.bulkUpdate", input, key),
        "FORBIDDEN",
      );
    } finally {
      await close();
    }
  },
);

test(
  "bulk ticket triage invokes customer ticket-update policy and rolls back the whole group",
  skipWithoutDatabase(),
  async () => {
    let blocked = "";
    const policy: ServerPlugin = {
      manifest: {
        name: "triage-policy",
        version: "1.0.0",
        apiVersion: `^${PLUGIN_API_VERSION}`,
        entities: [],
        permissions: ["support:write"],
        actions: [],
        publishes: [],
        subscribes: [],
      },
      install({ actions }) {
        actions.override({
          plugin: "triage-policy",
          action: "support.ticket.update",
          handler: async (input, _ctx, next) => {
            const patch = z
              .object({ id: z.uuid(), status: z.string() })
              .parse(input);
            if (patch.id === blocked && patch.status === "resolved")
              throw new ActionError(
                "INVALID_INPUT",
                "Customer confirmation is required",
              );
            return next();
          },
        });
      },
    };
    const { platform, organizationId, close } = await createTestPlatform({
      plugins: [support, policy],
      enableApps: ["support"],
    });
    try {
      const editor = await createMember(platform, organizationId, "editor");
      const run = call(platform, editor.principal);
      for (const subject of ["One", "Two"])
        await run("support.ticket.create", { subject });
      const before = z
        .array(TicketRecord)
        .parse(await run("support.ticket.list", {}));
      blocked = before[1]!.id;
      const tickets = before.map((row) => ({
        id: row.id,
        expectedVersion: row.version,
      }));
      await expectActionError(
        run("support.ticket.bulkUpdate", {
          tickets,
          changes: { status: "resolved" },
        }),
        "INVALID_INPUT",
        /Customer confirmation/,
      );
      assert.deepEqual(await run("support.ticket.list", {}), before);
      const updated = z.array(TicketRecord).parse(
        await run("support.ticket.bulkUpdate", {
          tickets,
          changes: { priority: "high" },
        }),
      );
      assert.ok(
        updated.every((row) => row.priority === "high" && row.version === 2),
      );
    } finally {
      await close();
    }
  },
);
