import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { createDb, coreSchema } from "@owneverything/core";
import { authFixture as fixture } from "./auth-fixture.ts";
import { resetAuthTestState } from "./test-helpers.ts";

test.beforeEach(async () => {
  await resetAuthTestState(["support"]);
});

async function login(page: Page, email = fixture.editorEmail) {
  await page.goto("/login");
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(fixture.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Current work" }),
  ).toBeVisible();
}
async function action(page: Page, action: string, input: unknown) {
  const response = await page.request.post("/api/actions", {
    headers: { origin: fixture.origin },
    data: { action, input, idempotencyKey: randomUUID() },
  });
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()).result;
}
test("bulk ticket triage reviews exact selections, survives lost responses and rolls back conflicts", async ({
  page,
  browser,
}) => {
  await login(page);
  const prefix = `Bulk tickets ${randomUUID().slice(0, 8)}`;
  for (let n = 0; n < 3; n++)
    await action(page, "support.ticket.create", {
      subject: `${prefix} ${n}`,
      description: `Keep ${n}`,
    });
  await page.goto("/support");
  await page.getByLabel("Search tickets", { exact: true }).fill(prefix);
  const rows = page.locator(".support-table tbody tr");
  await expect(rows).toHaveCount(3);
  await page
    .getByRole("checkbox", { name: "Select 3 loaded tickets", exact: true })
    .check();
  const selectionBox = await page
    .locator(".support-select-column")
    .first()
    .boundingBox();
  expect(selectionBox!.width).toBeLessThan(45);
  await page
    .getByRole("button", { name: "Edit selected tickets", exact: true })
    .click();
  const panel = page.getByRole("dialog", {
    name: "Edit 3 selected tickets",
    exact: true,
  });
  await panel
    .getByLabel("Bulk ticket status", { exact: true })
    .selectOption("waiting");
  await panel
    .getByLabel("Bulk ticket priority", { exact: true })
    .selectOption("urgent");
  await panel
    .getByLabel("Bulk ticket queue", { exact: true })
    .fill("Escalations");
  await expect(
    panel
      .getByLabel("Bulk ticket assignee", { exact: true })
      .getByRole("option", { name: "Browser editor", exact: true }),
  ).toHaveCount(1);
  await panel
    .getByLabel("Bulk ticket assignee", { exact: true })
    .selectOption({ label: "Browser editor" });
  await panel
    .getByRole("button", { name: "Expand panel", exact: true })
    .click();
  await expect(
    panel.getByLabel("Bulk ticket queue", { exact: true }),
  ).toHaveValue("Escalations");
  await page.screenshot({
    path: test.info().outputPath("owneverything-bulk-ticket-review.png"),
  });
  const keys: string[] = [];
  await page.route("**/api/actions", async (route) => {
    const body = route.request().postDataJSON();
    if (body?.action !== "support.ticket.bulkUpdate") return route.continue();
    keys.push(body.idempotencyKey);
    const response = await route.fetch();
    if (keys.length === 1)
      return route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({
          error: "Response interrupted; retry this change",
        }),
      });
    return route.fulfill({ response });
  });
  await panel
    .getByRole("button", { name: "Apply to 3 tickets", exact: true })
    .click();
  await expect(panel.getByRole("alert")).toContainText("interrupted");
  await panel
    .getByRole("button", { name: "Apply to 3 tickets", exact: true })
    .click();
  await expect(panel).toBeHidden();
  expect(keys).toHaveLength(2);
  expect(keys[1]).toBe(keys[0]);
  await page.unroute("**/api/actions");
  await expect(page.getByRole("status")).toContainText("3 tickets updated.");
  const saved = await action(page, "support.ticket.list", { query: prefix });
  expect(
    saved.every(
      (row: {
        version: number;
        status: string;
        priority: string;
        queue: string;
        assigneeId: string | null;
        description: string;
      }) =>
        row.version === 2 &&
        row.status === "waiting" &&
        row.priority === "urgent" &&
        row.queue === "Escalations" &&
        row.assigneeId !== null &&
        row.description.startsWith("Keep "),
    ),
  ).toBe(true);

  await expect(rows).toHaveCount(3);
  await page
    .getByRole("checkbox", { name: "Select 3 loaded tickets", exact: true })
    .check();
  await page
    .getByRole("button", { name: "Edit selected tickets", exact: true })
    .click();
  await panel
    .getByLabel("Bulk ticket status", { exact: true })
    .selectOption("resolved");
  const changed = saved.at(-1);
  await action(page, "support.ticket.update", {
    id: changed.id,
    expectedVersion: changed.version,
    subject: changed.subject,
    description: changed.description,
    companyId: changed.companyId,
    projectId: changed.projectId,
    status: changed.status,
    priority: "high",
    queue: changed.queue,
    assigneeId: changed.assigneeId,
  });
  await panel
    .getByRole("button", { name: "Apply to 3 tickets", exact: true })
    .click();
  await expect(panel.getByRole("alert")).toContainText("changed");
  const after = await action(page, "support.ticket.list", { query: prefix });
  expect(
    after.every((row: { status: string }) => row.status === "waiting"),
  ).toBe(true);
  expect(
    after.filter((row: { version: number }) => row.version === 2),
  ).toHaveLength(2);
  await panel.getByRole("button", { name: "Cancel", exact: true }).click();
  await page
    .getByLabel("Search tickets", { exact: true })
    .fill(`${prefix} no match`);
  await expect(
    page.getByRole("button", { name: "Edit selected tickets", exact: true }),
  ).toHaveCount(0);

  const context = await browser.newContext();
  try {
    const viewer = await context.newPage();
    await login(viewer, fixture.viewerEmail);
    await viewer.goto("/support");
    await viewer.getByLabel("Search tickets", { exact: true }).fill(prefix);
    await expect(viewer.locator(".support-table tbody tr")).toHaveCount(3);
    await expect(
      viewer.locator(".support-table input[type=checkbox]"),
    ).toHaveCount(0);
  } finally {
    await context.close();
  }
});
