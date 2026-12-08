import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  PLUGIN_API_VERSION,
  CompanyRecord,
  ProjectRecord,
  TicketRecord,
  TicketNote,
  TicketFields,
  ListTickets,
} from "@owneverything/contracts";
import { loadLinkOptions } from "../../../../modules/support/src/web-data.ts";
import {
  actionReceipts,
  coreSchema,
  setWorkspaceAppEnabled,
  type Principal,
  type ServerPlugin,
} from "@owneverything/core";
import { user } from "@owneverything/core/auth";
import { setMembership } from "@owneverything/core/auth/admin";
import { serverPlugin as support } from "@owneverything/mod-support/server";
import { createPlatform, defaultPlugins } from "./platform.ts";
import { supportExample } from "./support-plugin.example.ts";
const url = process.env["DATABASE_URL"];
const skip = url ? false : "DATABASE_URL not set";
const principal = (): Principal => ({
  organizationId: randomUUID(),
  actor: { kind: "service", id: "test" },
  permissions: [
    "support:read",
    "support:write",
    "customer:read",
    "customer:write",
    "project:read",
    "project:write",
  ],
});
const invoke =
  (p: ReturnType<typeof createPlatform>, actor: Principal) =>
  (name: string, input: unknown, key = randomUUID()) =>
    p.runtime.execute(name, input, actor, key);

test("ticket link directories are optional for a support-only role", async () => {
  const calls: string[] = [];
  const options = await loadLinkOptions({
    permissions: ["support:read"],
    async execute(name) {
      calls.push(name);
      assert.equal(name, "support.project.list");
      return [];
    },
  });
  assert.deepEqual(options, { companies: [], projects: [], members: [] });
  assert.deepEqual(calls, ["support.project.list"]);
});

test(
  "ticket priority and assignment filters apply before pagination with live human membership",
  { skip },
  async () => {
    const p = createPlatform(url!, [support]);
    const actor = principal();
    const call = invoke(p, actor);
    try {
      await p.migrate();
      await setWorkspaceAppEnabled(p.db, actor.organizationId, "support", true);
      const ownerId = await member(p, actor);
      const human: Principal = {
        ...actor,
        actor: { kind: "user", id: ownerId },
        permissions: ["support:read"],
      };
      const rows: Array<ReturnType<typeof TicketRecord.parse>> = [];
      for (let n = 0; n < 64; n++) {
        const created = TicketRecord.parse(
          await call("support.ticket.create", {
            subject: `Delivery 100% item ${n}`,
          }),
        );
        rows.push(
          TicketRecord.parse(
            await call("support.ticket.update", {
              ...TicketFields.strip().parse(created),
              id: created.id,
              expectedVersion: 1,
              priority: n % 2 ? "normal" : "urgent",
              queue: n % 4 ? "Operations" : "Delivery",
              assigneeId: n % 3 ? null : ownerId,
            }),
          ),
        );
      }
      const read = invoke(p, human);
      const filters = {
        priority: "urgent",
        assignment: "mine",
        queue: "Delivery",
        query: "100%",
      };
      const found: string[] = [];
      let after: string | undefined;
      do {
        const page = (await read("support.ticket.list", {
          ...filters,
          limit: 2,
          ...(after ? { after } : {}),
        })) as Array<ReturnType<typeof TicketRecord.parse>>;
        found.push(...page.map((entry) => entry.id));
        after = page.length === 2 ? page.at(-1)?.id : undefined;
      } while (after);
      assert.deepEqual(
        found,
        rows
          .filter(
            (entry) =>
              entry.priority === "urgent" &&
              entry.assigneeId === ownerId &&
              entry.queue === "Delivery",
          )
          .map((entry) => entry.id)
          .sort(),
      );
      const unassigned = (await read("support.ticket.list", {
        assignment: "unassigned",
        limit: 100,
      })) as Array<ReturnType<typeof TicketRecord.parse>>;
      assert.equal(
        unassigned.length,
        rows.filter((entry) => !entry.assigneeId).length,
      );
      assert.ok(unassigned.every((entry) => entry.assigneeId === null));
      assert.deepEqual(
        await read("support.ticket.list", { query: "100_" }),
        [],
      );
      const otherActor = principal();
      await setWorkspaceAppEnabled(p.db, otherActor.organizationId, "support", true);
      assert.deepEqual(
        await invoke(p, otherActor)("support.ticket.list", {
          priority: "urgent",
        }),
        [],
      );
      await assert.rejects(
        call("support.ticket.list", { assignment: "mine" }),
        /current workspace member/,
      );
      assert.equal(
        ListTickets.safeParse({ priority: "extreme" }).success,
        false,
      );
      assert.equal(
        ListTickets.safeParse({ assignment: "everyone" }).success,
        false,
      );
      await setMembership(p.db, actor.organizationId, ownerId, null);
      await assert.rejects(
        read("support.ticket.list", { assignment: "mine" }),
        /membership is required/,
      );
      await assert.rejects(
        read("support.ticket.list", {}),
        /membership is required/,
      );
    } finally {
      await p.close();
    }
  },
);
async function member(p: ReturnType<typeof createPlatform>, actor: Principal) {
  const id = randomUUID(),
    now = new Date();
  await p.db.insert(user).values({
    id,
    name: "Support owner",
    email: `${id}@example.test`,
    emailVerified: false,
    createdAt: now,
    updatedAt: now,
  });
  await setMembership(p.db, actor.organizationId, id, "editor");
  return id;
}
function override(
  action: string,
  handler: Parameters<
    Parameters<ServerPlugin["install"]>[0]["actions"]["override"]
  >[0]["handler"],
): ServerPlugin {
  return {
    manifest: {
      name: "test-support",
      version: "1.0.0",
      apiVersion: `^${PLUGIN_API_VERSION}`,
      permissions: ["support:write"],
      actions: [],
      entities: [],
      publishes: [],
      subscribes: [],
    },
    install({ actions }) {
      actions.override({ plugin: "test-support", action, handler });
    },
  };
}

test(
  "Support works alone, persists tickets and notes, retries safely and rejects stale or unauthorized writes",
  { skip },
  async () => {
    const p = createPlatform(url!, [support]);
    const actor = principal();
    const call = invoke(p, actor);
    try {
      await p.migrate();
      await p.migrate();
      await setWorkspaceAppEnabled(p.db, actor.organizationId, "support", true);
      assert.deepEqual(await call("support.project.list", {}), []);
      const input = { subject: "Import 100% complete?" },
        key = randomUUID();
      const [a, b] = await Promise.all([
        call("support.ticket.create", input, key),
        call("support.ticket.create", input, key),
      ]);
      const ticket = TicketRecord.parse(a);
      assert.deepEqual(a, b);
      assert.equal(ticket.queue, "General");
      assert.equal(ticket.assigneeId, null);
      assert.match(ticket.description, /What happened/);
      await assert.rejects(
        call("support.ticket.create", { subject: "Changed" }, key),
        /key|different|reuse/i,
      );
      const noteInput = {
          ticketId: ticket.id,
          body: "Confirmed the next step.",
        },
        noteKey = randomUUID();
      const note = TicketNote.parse(
        await call("support.note.create", noteInput, noteKey),
      );
      assert.deepEqual(
        await call("support.note.create", noteInput, noteKey),
        note,
      );
      const update = {
        ...TicketFields.strip().parse(ticket),
        id: ticket.id,
        expectedVersion: 1,
        status: "resolved",
        queue: "Delivery",
      };
      const edited = TicketRecord.parse(
        await call("support.ticket.update", update),
      );
      assert.equal(edited.version, 2);
      assert.deepEqual(edited.policy, ticket.policy);
      await assert.rejects(
        call("support.ticket.update", update),
        /refresh|changed/,
      );
      const otherActor = principal();
      await setWorkspaceAppEnabled(p.db, otherActor.organizationId, "support", true);
      const other = invoke(p, otherActor);
      assert.deepEqual(await other("support.ticket.list", {}), []);
      await assert.rejects(
        other("support.ticket.get", { id: ticket.id }),
        /not available/,
      );
      await assert.rejects(
        other("support.note.create", noteInput),
        /not available/,
      );
      await assert.rejects(
        other("support.note.list", { ticketId: ticket.id }),
        /not available/,
      );
      const viewer = invoke(p, { ...actor, permissions: ["support:read"] });
      await assert.rejects(
        viewer("support.ticket.create", input),
        /permission/,
      );
      await assert.rejects(
        viewer("support.ticket.update", { ...update, expectedVersion: 2 }),
        /permission/,
      );
      await assert.rejects(
        viewer("support.note.create", noteInput),
        /permission/,
      );
      await assert.rejects(viewer("support.intake.route", {}), /permission/);
      const reopened = createPlatform(url!, [support]);
      try {
        const read = invoke(reopened, actor);
        assert.deepEqual(
          await read("support.ticket.get", { id: ticket.id }),
          edited,
        );
        assert.deepEqual(
          await read("support.note.list", { ticketId: ticket.id }),
          [note],
        );
      } finally {
        await reopened.close();
      }
      const found = (await call("support.ticket.list", {
        query: "%",
        status: "resolved",
      })) as unknown[];
      assert.equal(found.length, 1);
      await call("support.ticket.create", { subject: "Other record" });
      assert.equal(
        ((await call("support.ticket.list", { query: "%" })) as unknown[])
          .length,
        1,
      );
      const page = (await call("support.ticket.list", {
        limit: 1,
      })) as TicketRecordType[];
      const next = (await call("support.ticket.list", {
        limit: 1,
        after: page[0]!.id,
      })) as TicketRecordType[];
      assert.equal(next.length, 1);
      assert.notEqual(page[0]!.id, next[0]!.id);
      await assert.rejects(
        call("support.ticket.create", {
          subject: "Missing project",
          projectId: randomUUID(),
        }),
        /not enabled/,
      );
    } finally {
      await p.close();
    }
  },
);
type TicketRecordType = { id: string };

test(
  "Support validates company/project/member links and snapshots independent customer policies",
  { skip },
  async () => {
    const base = createPlatform(url!);
    const actor = principal();
    const call = invoke(base, actor);
    try {
      await base.migrate();
      await setWorkspaceAppEnabled(base.db, actor.organizationId, "crm", true);
      await setWorkspaceAppEnabled(base.db, actor.organizationId, "support", true);
      const owner = await member(base, actor);
      const company = CompanyRecord.parse(
        await call("crm.company.create", { name: "Example customer" }),
      );
      const project = ProjectRecord.parse(
        await call("projects.project.create", {
          name: "Delivery",
          companyId: company.id,
        }),
      );
      const foreign = principal();
      await setWorkspaceAppEnabled(base.db, foreign.organizationId, "crm", true);
      await setWorkspaceAppEnabled(base.db, foreign.organizationId, "support", true);
      const foreignCall = invoke(base, foreign);
      const foreignOwner = await member(base, foreign);
      const otherCompany = CompanyRecord.parse(
        await foreignCall("crm.company.create", { name: "Other workspace" }),
      );
      const otherProject = ProjectRecord.parse(
        await foreignCall("projects.project.create", {
          name: "Other delivery",
        }),
      );
      const custom = createPlatform(url!, [
        ...defaultPlugins,
        supportExample(owner),
      ]);
      try {
        const run = invoke(custom, actor);
        const input = {
          subject: "Setup blocked",
          companyId: company.id,
          projectId: project.id,
        };
        const ticket = TicketRecord.parse(
          await run("support.ticket.create", input),
        );
        assert.equal(ticket.queue, "Onboarding");
        assert.equal(ticket.priority, "high");
        assert.equal(ticket.assigneeId, owner);
        assert.match(ticket.description, /Customer goal/);
        assert.equal(ticket.policy.template.key, "customer-support.intake");
        const manual = TicketRecord.parse(
          await run("support.ticket.update", {
            ...TicketFields.strip().parse(ticket),
            id: ticket.id,
            expectedVersion: 1,
            assigneeId: null,
            queue: "Escalations",
            description: "Keep this edit",
          }),
        );
        assert.deepEqual(manual.policy, ticket.policy);
        const standardRead = TicketRecord.parse(
          await call("support.ticket.get", { id: ticket.id }),
        );
        assert.deepEqual(standardRead, manual);
        const general = TicketRecord.parse(
          await run("support.ticket.create", {
            subject: "General request",
            description: "Preserve customer context",
          }),
        );
        assert.equal(general.assigneeId, null);
        assert.equal(general.description, "Preserve customer context");
        for (const invalid of [
          { companyId: otherCompany.id },
          { projectId: otherProject.id },
          { projectId: project.id },
        ])
          await assert.rejects(
            run("support.ticket.create", { subject: "Invalid", ...invalid }),
            /not available|project's company/,
          );
        await assert.rejects(
          run("support.ticket.update", {
            ...TicketFields.strip().parse(manual),
            id: ticket.id,
            expectedVersion: 2,
            assigneeId: foreignOwner,
          }),
          /assignee/,
        );
        const noProjects = invoke(custom, {
          ...actor,
          permissions: ["support:read", "support:write"],
        });
        assert.deepEqual(await noProjects("support.project.list", {}), []);
        await assert.rejects(
          noProjects("support.ticket.create", input),
          /permission/,
        );
      } finally {
        await custom.close();
      }
    } finally {
      await base.close();
    }
  },
);

test(
  "Invalid policy output and failures after ticket insertion roll back tickets, events and receipts",
  { skip },
  async () => {
    for (const plugin of [
      override("support.intake.route", async () => ({ queue: "" })),
      override("support.intake.assign", async () => ({
        assigneeId: randomUUID(),
      })),
      override("support.ticket.create", async (_i, _c, next) => {
        await next();
        throw new Error("Deliberate failure");
      }),
    ]) {
      const p = createPlatform(url!, [support, plugin]);
      const actor = principal();
      const call = invoke(p, actor);
      try {
        await p.migrate();
        await setWorkspaceAppEnabled(p.db, actor.organizationId, "support", true);
        await assert.rejects(
          call("support.ticket.create", { subject: "Rollback" }),
        );
        assert.deepEqual(await call("support.ticket.list", {}), []);
        assert.equal(
          (await p.db.select().from(actionReceipts)).filter(
            (row) => row.organizationId === actor.organizationId,
          ).length,
          0,
        );
        assert.equal(
          (await p.db.select().from(coreSchema.outbox)).filter(
            (row) => row.organizationId === actor.organizationId,
          ).length,
          0,
        );
      } finally {
        await p.close();
      }
    }
  },
);
