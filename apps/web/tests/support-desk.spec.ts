import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { createDb, coreSchema } from "@owneverything/core";
import { authFixture as fixture } from "./auth-fixture.ts";
import { resetAuthTestState } from "./test-helpers.ts";

test.beforeEach(async () => {
  await resetAuthTestState(["support"]);
});

async function login(page: Page, email = fixture.ownerEmail) {
  await page.goto("/login");
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(fixture.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Current work" }),
  ).toBeVisible();
}
async function action(page: Page, name: string, input: unknown) {
  const response = await page.request.post("/api/actions", {
    headers: { origin: fixture.origin },
    data: { action: name, input, idempotencyKey: randomUUID() },
  });
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()).result;
}

test("queue dashboard counts SLA states, lists show due and breached tickets, and merging is reviewed and reversible", async ({
  page,
}) => {
  const db = createDb(process.env.DATABASE_URL!);
  try {
    await db.db.delete(coreSchema.rateLimit);
    await login(page);
    const id = randomUUID().slice(0, 8);
    const queue = `Desk ${id}`;
    // Targets apply only to this test's queue, so other browser tests keep the defaults.
    const state = await action(page, "support.desk.get", {});
    await action(page, "support.desk.publish", {
      expectedRevision: state.current?.revision ?? null,
      content: {
        ...state.configuration,
        slaPolicies: [
          {
            queue,
            priority: null,
            firstResponseMinutes: 60,
            resolutionMinutes: 600,
          },
          ...state.configuration.slaPolicies,
        ],
      },
    });
    const tickets = [];
    for (const name of ["late", "fresh", "keeper"]) {
      const created = await action(page, "support.ticket.create", {
        subject: `${id} ${name}`,
      });
      tickets.push(
        await action(page, "support.ticket.update", {
          id: created.id,
          expectedVersion: created.version,
          subject: created.subject,
          description: created.description,
          companyId: null,
          projectId: null,
          status: "open",
          priority: "normal",
          queue,
          assigneeId: null,
        }),
      );
    }
    const [late, fresh, keeper] = tickets;
    expect(fresh.sla.firstResponseDueAt).toBeTruthy();
    await db.db.execute(
      sql`update support_tickets set first_response_due_at = ${new Date(Date.now() - 30 * 60_000).toISOString()} where id = ${late.id}`,
    );
    await page.goto("/support");
    await page.getByLabel("Search tickets", { exact: true }).fill(id);
    const rows = page.locator(".support-table tbody tr");
    await expect(rows).toHaveCount(3);
    await expect(rows.filter({ hasText: `${id} late` })).toContainText(
      "Breached",
    );
    await expect(rows.filter({ hasText: `${id} fresh` })).toContainText(
      "Due in",
    );
    // Leave the search field so the shortcut reaches the list.
    await page.getByRole("heading", { name: "All tickets", exact: true }).click();
    await page.keyboard.press("?");
    const help = page.getByRole("dialog", { name: "Keyboard shortcuts" });
    await expect(help).toBeVisible();
    await expect(help).toContainText("Merge the focused ticket");
    await help.getByRole("button", { name: "Close", exact: true }).click();

    await page
      .getByRole("navigation", { name: "Support views" })
      .getByRole("button", { name: "Queue overview", exact: true })
      .click();
    const card = page.getByRole("listitem", { name: `Queue ${queue}` });
    await expect(card).toContainText("3 tickets");
    await expect(
      card.getByRole("button", { name: /Breached\s*1/ }),
    ).toBeEnabled();
    await expect(card.getByRole("button", { name: /Open\s*3/ })).toBeVisible();
    await expect(page.getByLabel("Queue dashboard")).toContainText(
      "no holidays",
    );
    await card.getByRole("button", { name: /Breached\s*1/ }).click();
    await expect(page.getByLabel("SLA state", { exact: true })).toHaveValue(
      "breached",
    );
    // The count that was pressed is gone, so the list's title has focus.
    await expect(
      page.getByRole("heading", { name: "All tickets", exact: true }),
    ).toBeFocused();
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText(`${id} late`);
    await page.screenshot({
      path: test.info().outputPath("support-desk-sla.png"),
    });

    await page
      .getByRole("button", { name: "Clear filters", exact: true })
      .click();
    await page.getByLabel("Search tickets", { exact: true }).fill(id);
    await expect(rows).toHaveCount(3);
    await rows
      .filter({ hasText: `${id} fresh` })
      .locator(".support-ticket-row")
      .click();
    const panel = page.getByRole("dialog", {
      name: "Ticket",
      exact: true,
    });
    await expect(panel.getByLabel("Service level")).toContainText(
      "Business hours",
    );
    await panel
      .getByRole("button", { name: "Merge…", exact: true })
      .click();
    const merge = page.getByRole("dialog", { name: /Merge “/ });
    await merge.getByLabel("Find the ticket to keep").fill(`${id} keeper`);
    await merge.getByRole("button", { name: new RegExp(`${id} keeper`) }).click();
    await expect(merge.getByRole("status")).toContainText(
      `Merge ${id} fresh into ${id} keeper`,
    );
    await merge
      .getByRole("button", { name: "Merge into selected ticket", exact: true })
      .click();
    await expect(merge).not.toBeVisible();
    await expect(panel.getByRole("note")).toContainText("Merged into ticket");
    await expect(panel.getByLabel("Status", { exact: true })).toHaveValue(
      "closed",
    );
    await expect(panel.getByLabel("Internal notes")).toContainText(
      `Merged into “${id} keeper”`,
    );
    const relations = await action(page, "support.ticket.relations", {
      id: keeper.id,
    });
    expect(relations.merged.map((t: { id: string }) => t.id)).toEqual([
      fresh.id,
    ]);
    await panel.getByRole("button", { name: "Unmerge", exact: true }).click();
    await expect(panel.getByRole("note")).toHaveCount(0);
    await expect(panel.getByLabel("Status", { exact: true })).toHaveValue(
      "open",
    );
    const restored = await action(page, "support.ticket.get", { id: fresh.id });
    expect(restored.mergedIntoId).toBeNull();
  } finally {
    await db.close();
  }
});
