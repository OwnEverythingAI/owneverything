import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  CompanyRecord,
  DealRecord,
  DealSearchPage,
  TicketRecord,
  TicketSearchPage,
} from "@owneverything/contracts";
import { personalAiCallableActions, type Principal } from "@owneverything/core";
import { corePlugins } from "@owneverything/host/server";
import { serverPlugin as crm } from "@owneverything/mod-crm/server";
import { serverPlugin as support } from "@owneverything/mod-support/server";
import {
  call,
  createMember,
  createTestPlatform,
  expectActionError,
  skipWithoutDatabase,
} from "@owneverything/testing";

/** A member acting through a Personal AI Connection (ADR 0062). */
const throughAi = (principal: Principal): Principal => ({
  ...principal,
  actor: {
    kind: "user",
    id: principal.actor.id,
    personalAi: { tokenId: randomUUID(), name: "Test client", authMethod: "token" },
  },
});

test(
  "support.ticket.search finds tickets newest first with names, SLA state, a total and a next page",
  skipWithoutDatabase(),
  async () => {
    const { platform, organizationId, close } = await createTestPlatform({
      plugins: [...corePlugins, crm, support],
      enableApps: ["crm", "support"],
    });
    try {
      const owner = await createMember(platform, organizationId, "owner", {
        name: "Riley Owner",
      });
      const run = call(platform, owner.principal);
      const company = CompanyRecord.parse(
        await run("crm.company.create", { name: "Northwind Logistics" }),
      );
      const subjects = [
        "Cannot export invoices",
        "Login loop on mobile",
        "Invoice total is wrong",
        "Feature request: dark mode",
      ];
      const created = [];
      for (const [index, subject] of subjects.entries())
        created.push(
          TicketRecord.parse(
            await run("support.ticket.create", {
              subject,
              description: `Details for ticket ${index + 1}.`,
              companyId: index === 0 ? company.id : null,
              assigneeId: index === 0 ? owner.userId : null,
            }),
          ),
        );
      // Changing the oldest ticket makes it the most recently changed one.
      const urgent = TicketRecord.parse(
        await run("support.ticket.update", {
          id: created[0]!.id,
          expectedVersion: created[0]!.version,
          priority: "urgent",
        }),
      );

      const first = TicketSearchPage.parse(
        await run("support.ticket.search", { limit: 3 }),
      );
      assert.equal(first.total, 4);
      assert.equal(first.nextOffset, 3);
      assert.equal(first.rows.length, 3);
      assert.equal(first.rows[0]!.id, urgent.id);
      assert.deepEqual(
        {
          version: first.rows[0]!.version,
          priority: first.rows[0]!.priority,
          assigneeName: first.rows[0]!.assigneeName,
          companyName: first.rows[0]!.companyName,
        },
        {
          version: urgent.version,
          priority: "urgent",
          assigneeName: "Riley Owner",
          companyName: "Northwind Logistics",
        },
      );
      // A row is the ticket's own facts: no desk policy or SLA calendar copies.
      assert.equal("policy" in first.rows[0]!, false);
      assert.equal("sla" in first.rows[0]!, false);
      assert.match(first.rows[0]!.slaState, /^(none|on_track|due_soon|breached|paused)$/);

      const last = TicketSearchPage.parse(
        await run("support.ticket.search", { limit: 3, offset: first.nextOffset }),
      );
      assert.equal(last.rows.length, 1);
      assert.equal(last.nextOffset, null);
      assert.equal(
        new Set([...first.rows, ...last.rows].map((row) => row.id)).size,
        4,
        "pages do not overlap",
      );

      // The list's filters apply, and the total counts what matches.
      const invoices = TicketSearchPage.parse(
        await run("support.ticket.search", { query: "invoice" }),
      );
      assert.equal(invoices.total, 2);
      assert.deepEqual(invoices.rows.map((row) => row.subject).sort(), [
        "Cannot export invoices",
        "Invoice total is wrong",
      ]);
      const mine = TicketSearchPage.parse(
        await run("support.ticket.search", { assignment: "mine", priority: "urgent" }),
      );
      assert.deepEqual(mine.rows.map((row) => row.id), [urgent.id]);
      const byCreation = TicketSearchPage.parse(
        await run("support.ticket.search", { sort: "created" }),
      );
      assert.equal(byCreation.rows[0]!.subject, "Feature request: dark mode");
      // The default page is the smaller one a finder should have.
      assert.equal(
        (
          platform.actions.describe().find((a) => a.name === "support.ticket.search")!
            .inputSchema as unknown as { properties: { limit: { default: number } } }
        ).properties.limit.default,
        20,
      );

      // A caller who cannot read companies gets the ticket without the company's name.
      const withoutCompanies = TicketSearchPage.parse(
        await call(platform, {
          ...owner.principal,
          permissions: owner.principal.permissions.filter((p) => p !== "customer:read"),
        })("support.ticket.search", { query: "export" }),
      );
      assert.equal(withoutCompanies.rows[0]!.companyName, null);
      assert.equal(withoutCompanies.rows[0]!.companyId, company.id);

      // Presented for a model: concise rows leave out the description and IDs,
      // and drop what is null; detailed is the action's own row.
      const action = platform.actions.get("support.ticket.search");
      const concise = action.agent!.present!(first, { detail: "concise", input: {} }) as {
        rows: Record<string, unknown>[];
        total: number;
        nextOffset: number | null;
      };
      assert.equal(concise.total, 4);
      assert.equal(concise.nextOffset, 3);
      assert.deepEqual(Object.keys(concise.rows[0]!).sort(), [
        "assigneeName",
        "companyName",
        "id",
        "priority",
        "queue",
        "slaState",
        "status",
        "statusCategory",
        "subject",
        "updatedAt",
        "version",
        ...(first.rows[0]!.resolutionDueAt ? ["resolutionDueAt"] : []),
      ].sort());
      assert.equal("assigneeName" in concise.rows[1]!, false);
      assert.deepEqual(
        action.agent!.present!(first, { detail: "detailed", input: {} }),
        first,
      );
      assert.ok(
        JSON.stringify(concise).length < JSON.stringify(first).length * 0.75,
        "a concise page is markedly smaller",
      );

      // One way to find tickets on the Personal AI surface: the heavy list stays in the browser.
      const offered = new Set(personalAiCallableActions(platform.actions).map((a) => a.name));
      assert.equal(offered.has("support.ticket.search"), true);
      assert.equal(offered.has("support.ticket.list"), false);
      await expectActionError(
        call(platform, throughAi(owner.principal))("support.ticket.list", {}),
        "FORBIDDEN",
      );
      // The browser's list is as it was.
      assert.equal(
        z.array(TicketRecord).parse(await run("support.ticket.list", {})).length,
        4,
      );
    } finally {
      await close();
    }
  },
);

test(
  "crm.deal.search is presented to an AI client as a smaller page of concise, named rows",
  skipWithoutDatabase(),
  async () => {
    const { platform, organizationId, close } = await createTestPlatform({
      plugins: [...corePlugins, crm],
      enableApps: ["crm"],
    });
    try {
      const owner = await createMember(platform, organizationId, "owner", {
        name: "Riley Owner",
      });
      const run = call(platform, owner.principal);
      const company = CompanyRecord.parse(
        await run("crm.company.create", { name: "Northwind Logistics" }),
      );
      const deal = DealRecord.parse(
        await run("crm.deal.create", {
          name: "Northwind · Annual renewal",
          companyId: company.id,
          valueMinor: 2_000_000,
          currency: "USD",
          ownerId: owner.userId,
        }),
      );
      const page = DealSearchPage.parse(await run("crm.deal.search", {}));
      assert.equal(page.rows.length, 1);

      const described = platform.actions
        .describe()
        .find((a) => a.name === "crm.deal.search")!;
      // An AI caller gets a page of 20 unless it asks; the action's own default stands.
      assert.deepEqual(described.agent.defaults, { limit: 20 });
      assert.equal(described.agent.presents, true);
      assert.equal(
        (described.inputSchema as unknown as { properties: { limit: { default: number } } })
          .properties.limit.default,
        50,
      );

      const action = platform.actions.get("crm.deal.search");
      const concise = action.agent!.present!(page, { detail: "concise", input: {} }) as {
        rows: Record<string, unknown>[];
        nextCursor: string | null;
      };
      assert.deepEqual(concise.rows, [
        {
          id: deal.id,
          version: deal.version,
          name: "Northwind · Annual renewal",
          companyName: "Northwind Logistics",
          ownerName: "Riley Owner",
          stageKey: deal.stageKey,
          stageCategory: "open",
          valueMinor: 2_000_000,
          currency: "USD",
        },
      ]);
      assert.equal(concise.nextCursor, null);
      assert.deepEqual(
        action.agent!.present!(page, { detail: "detailed", input: {} }),
        page,
      );
      // What the tool declares covers both.
      const schema = action.agent!.output!;
      assert.equal(schema.safeParse(concise).success, true);
      assert.equal(schema.safeParse(page).success, true);

      // One way to find deals on the Personal AI surface.
      const offered = new Set(personalAiCallableActions(platform.actions).map((a) => a.name));
      assert.equal(offered.has("crm.deal.search"), true);
      assert.equal(offered.has("crm.deal.list"), false);
      assert.equal(
        z.array(DealRecord).parse(await run("crm.deal.list", {})).length,
        1,
      );
    } finally {
      await close();
    }
  },
);
