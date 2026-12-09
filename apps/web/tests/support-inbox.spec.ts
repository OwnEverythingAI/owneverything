import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { createDb, coreSchema } from "@owneverything/core";
import { authFixture as fixture } from "./auth-fixture.ts";
import { resetAuthTestState } from "./test-helpers.ts";

test.beforeEach(async () => {
  await resetAuthTestState(["support", "crm"]);
});
async function action(page: Page, name: string, input: unknown) {
  const response = await page.request.post("/api/actions", {
    headers: { origin: fixture.origin },
    data: { action: name, input, idempotencyKey: randomUUID() },
  });
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()).result;
}
test("dense support inbox filters stored tickets, restores links and keeps edited records in context", async ({
  page,
}) => {
  await page.goto("/login");
  await page.getByLabel("Email", { exact: true }).fill(fixture.editorEmail);
  await page.getByLabel("Password", { exact: true }).fill(fixture.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Current work" }),
  ).toBeVisible();
  const prefix = `Inbox ${randomUUID().slice(0, 8)}`;
  const people = await action(page, "workspace.member.list", { limit: 100 });
  const editor = people.find(
    (entry: { name: string }) => entry.name === "Browser editor",
  );
  const company = await action(page, "crm.company.create", {
    name: `${prefix} company`,
  });
  for (let n = 0; n < 65; n++) {
    const record = await action(page, "support.ticket.create", {
      subject: `${prefix} ticket ${n}`,
      companyId: company.id,
    });
    await action(page, "support.ticket.update", {
      id: record.id,
      expectedVersion: record.version,
      subject: record.subject,
      description: record.description,
      companyId: company.id,
      projectId: null,
      status: "open",
      priority: n % 2 ? "normal" : "urgent",
      queue: "Delivery",
      assigneeId: n % 3 ? null : editor.id,
    });
  }
  await page.goto("/support");
  const search = page.getByLabel("Search tickets", { exact: true });
  await search.fill(prefix);
  const rows = page.locator(".support-table tbody tr");
  await expect(rows).toHaveCount(50);
  await page.getByRole("button", { name: "Load more", exact: true }).click();
  await expect(rows).toHaveCount(65);
  // Focus lands on the first row that Load more added.
  await expect(rows.nth(50).locator(".support-ticket-row")).toBeFocused();
  await page
    .getByRole("checkbox", { name: "Select 50 loaded tickets", exact: true })
    .check();
  await expect(page.locator(".support-table tbody input:checked")).toHaveCount(
    50,
  );
  await expect(page.locator(".support-table tbody input:disabled")).toHaveCount(
    15,
  );
  await page
    .getByLabel("Ticket priority", { exact: true })
    .selectOption("urgent");
  await expect(rows).toHaveCount(33);
  await expect(page.locator(".support-table tbody input:checked")).toHaveCount(
    0,
  );
  const mine = page
    .getByRole("navigation", { name: "Support views" })
    .getByRole("button", { name: "My tickets", exact: true });
  await mine.click();
  await expect(rows).toHaveCount(11);
  await page
    .getByLabel("Filter by queue", { exact: true })
    .selectOption("Delivery");
  await page
    .getByLabel("Filter by company", { exact: true })
    .selectOption(company.id);
  await expect(page).toHaveURL(/view\.support=/);
  // The final filter must have reached the URL before reloading.
  await expect
    .poll(() => new URL(page.url()).searchParams.get("view.support"))
    .toContain(company.id);
  await page.reload();
  await expect(search).toHaveValue(prefix);
  await expect(page.getByLabel("Ticket priority", { exact: true })).toHaveValue(
    "urgent",
  );
  await expect(mine).toHaveAttribute("aria-current", "page");
  await expect(rows).toHaveCount(11);
  await page.setViewportSize({ width: 1440, height: 1000 });
  expect((await rows.first().boundingBox())!.height).toBeLessThan(50);
  await page.screenshot({
    path: test.info().outputPath("owneverything-support-inbox-desktop.png"),
  });
  const firstTitle = await rows
    .first()
    .locator(".support-ticket-row")
    .innerText();
  await rows.first().locator(".support-ticket-row").click();
  const panel = page.getByRole("dialog", {
    name: "Ticket",
    exact: true,
  });
  await expect(panel.getByLabel("Subject", { exact: true })).toHaveValue(
    firstTitle,
  );
  await panel.getByLabel("Priority", { exact: true }).selectOption("normal");
  await panel
    .getByRole("button", { name: "Save ticket", exact: true })
    .click();
  await expect(panel.getByText("Ticket saved.", { exact: true })).toBeVisible();
  await expect(
    panel.getByRole("button", { name: "Save ticket", exact: true }),
  ).toBeFocused();
  await page.getByRole("button", { name: "Close record panel" }).click();
  await expect(rows).toHaveCount(10);
  await expect(search).toHaveValue(prefix);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Collapse sidebar" }).click();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await page.emulateMedia({ colorScheme: "dark" });
  await page.screenshot({
    path: test.info().outputPath("owneverything-support-inbox-mobile.png"),
  });
  await page
    .getByRole("button", { name: "Clear filters", exact: true })
    .click();
  await expect(search).toHaveValue("");
  await expect(page.getByLabel("Filter by queue", { exact: true })).toHaveValue(
    "",
  );
  // Clearing the filters keeps the view chosen in the sidebar.
  await expect(
    page.getByRole("heading", { name: "My tickets", exact: true }),
  ).toBeVisible();
});
