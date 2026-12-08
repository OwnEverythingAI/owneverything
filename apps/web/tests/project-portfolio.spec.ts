import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { createDb, coreSchema } from "@owneverything/core";
import { authFixture as fixture } from "./auth-fixture.ts";
import { resetAuthTestState } from "./test-helpers.ts";

test.beforeEach(async () => {
  await resetAuthTestState();
});
async function login(page: Page) {
  await page.goto("/login");
  await page.getByLabel("Email", { exact: true }).fill(fixture.editorEmail);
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
async function portfolio(page: Page) {
  await page
    .getByRole("navigation", { name: "Main navigation", exact: true })
    .getByRole("link", { name: "Projects", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Project portfolio", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Project portfolio", exact: true }),
  ).toBeVisible();
}

test("portfolio searches beyond a page, shows complete task progress and preserves planning context", async ({
  page,
}) => {
  test.setTimeout(90000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await login(page);
  const prefix = `Portfolio archive ${randomUUID().slice(0, 8)}`;
  const records = [];
  for (let n = 0; n < 54; n++)
    records.push(
      await action(page, "projects.project.create", {
        name: `${prefix} project ${String(n).padStart(2, "0")}`,
      }),
    );
  const tracked = await action(page, "projects.project.create", {
    name: `${prefix} tracked`,
    tasks: Array.from({ length: 50 }, (_, n) => ({
      title: `${prefix} work ${n}`,
      status: n < 25 ? "done" : "todo",
      dueDate: "2026-12-01",
    })),
  });
  for (let n = 0; n < 3; n++)
    await action(page, "projects.task.create", {
      projectId: tracked.id,
      title: `${prefix} old ${n}`,
      dueDate: "2026-01-01",
    });
  records.push(tracked);
  await portfolio(page);
  await page.getByLabel("Search all projects", { exact: true }).fill(prefix);
  await expect(page.locator(".project-portfolio tbody tr")).toHaveCount(50);
  await page
    .getByRole("button", { name: "More portfolio projects", exact: true })
    .click();
  await expect(page.locator(".project-portfolio tbody tr")).toHaveCount(55);
  const target = records.sort((a, b) => a.id.localeCompare(b.id)).at(-1)!;
  await page
    .getByLabel("Search all projects", { exact: true })
    .fill(target.name);
  await expect(page.locator(".project-portfolio tbody tr")).toHaveCount(1);
  await page.reload();
  await expect(
    page.getByRole("heading", { name: "Project portfolio", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByLabel("Search all projects", { exact: true }),
  ).toHaveValue(target.name);
  await page.getByLabel("Search all projects", { exact: true }).fill(prefix);
  await page.getByLabel("Has overdue work", { exact: true }).check();
  const row = page.locator(".project-portfolio tbody tr");
  await expect(row).toHaveCount(1);
  await expect(row).toContainText(tracked.name);
  await expect(
    row.getByLabel("25 of 53 tasks complete", { exact: true }),
  ).toBeVisible();
  await expect(row).toContainText("2026-01-01");
  await row.getByRole("button", { name: tracked.name, exact: true }).click();
  const record = page.getByRole("dialog", {
    name: "Project details",
    exact: true,
  });
  await expect(
    record.getByRole("heading", { name: tracked.name, exact: true }),
  ).toBeVisible();
  await record
    .getByRole("button", { name: "Close record panel", exact: true })
    .click();
  await expect(
    page.getByLabel("Has overdue work", { exact: true }),
  ).toBeChecked();
  await page.screenshot({
    path: test.info().outputPath("owneverything-project-portfolio-desktop.png"),
  });
  await row
    .getByRole("button", { name: "Open workspace", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: tracked.name, exact: true }),
  ).toBeVisible();
  await page.reload();
  await expect(page.getByLabel("Select project", { exact: true })).toHaveValue(
    tracked.id,
  );
  await page
    .getByRole("button", { name: "Project portfolio", exact: true })
    .click();
  await expect(
    page.getByLabel("Has overdue work", { exact: true }),
  ).toBeChecked();
  await expect(
    page.getByLabel("Search all projects", { exact: true }),
  ).toHaveValue(prefix);
  await page.setViewportSize({ width: 390, height: 844 });
  await page
    .getByRole("button", { name: "Collapse sidebar", exact: true })
    .click();
  await page.screenshot({
    path: test.info().outputPath("owneverything-project-portfolio-mobile.png"),
  });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    390,
  );
  expect(errors).toEqual([]);
});

test("project workspace search opens records and selecting another project persists on reload", async ({
  page,
}) => {
  await login(page);
  const prefix = `Project context ${randomUUID().slice(0, 8)}`;
  const one = await action(page, "projects.project.create", {
    name: `${prefix} one`,
    status: "planned",
  });
  const two = await action(page, "projects.project.create", {
    name: `${prefix} two`,
    status: "completed",
  });
  await page
    .getByRole("button", { name: "Search workspace", exact: true })
    .click();
  const search = page.getByRole("dialog", {
    name: "Search workspace",
    exact: true,
  });
  await search
    .getByLabel("Search application", { exact: true })
    .selectOption("projects.projects");
  await search
    .getByLabel("Search workspace records", { exact: true })
    .fill(prefix);
  await expect(search.locator(".workspace-search-result")).toHaveCount(2);
  await search.getByText(one.name, { exact: true }).click();
  const record = page.getByRole("dialog", {
    name: "Project details",
    exact: true,
  });
  await record
    .getByRole("link", { name: "Open project workspace", exact: true })
    .click();
  await expect(page.getByLabel("Select project", { exact: true })).toHaveValue(
    one.id,
  );
  await page
    .getByRole("button", { name: "Project portfolio", exact: true })
    .click();
  await page
    .getByLabel("Project status filter", { exact: true })
    .selectOption("");
  await page.getByLabel("Search all projects", { exact: true }).fill(two.name);
  await page
    .locator(".project-portfolio tbody tr")
    .getByRole("button", { name: "Open workspace", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: two.name, exact: true }),
  ).toBeVisible();
  // The selection is resolved by ID, even if neither project is in the first dropdown page.
  await page.reload();
  await expect(page.getByLabel("Select project", { exact: true })).toHaveValue(
    two.id,
  );
});
