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

test("work queue searches beyond one page, saves durable personal views, preserves record context, and fits mobile", async ({
  page,
}) => {
  await login(page);
  const prefix = `Queue ${randomUUID().slice(0, 8)}`;
  for (let group = 0; group < 3; group++) {
    await action(page, "projects.project.create", {
      name: `${prefix} project ${group}`,
      tasks: Array.from({ length: group === 2 ? 25 : 50 }, (_, index) => ({
        title: `${prefix} task ${String(group * 50 + index).padStart(3, "0")}`,
        dueDate: group === 2 ? null : "2026-01-01",
        status: index === 0 ? "in_review" : "todo",
      })),
    });
  }
  await page.getByRole("button", { name: "All open", exact: true }).click();
  const search = page.getByLabel("Search all tasks", { exact: true });
  await search.pressSequentially(prefix);
  await expect(search).toHaveValue(prefix);
  const rows = page.locator(".projects-queue tbody tr");
  await expect(rows).toHaveCount(50);
  await page
    .getByRole("button", { name: "Load more", exact: true })
    .click();
  await expect(rows).toHaveCount(100);
  await page
    .getByRole("button", { name: "Load more", exact: true })
    .click();
  await expect(rows).toHaveCount(125);
  await expect(
    page.getByRole("button", { name: "Load more", exact: true }),
  ).toHaveCount(0);
  // A query starts from the database, rather than filtering the loaded page.
  await search.fill(`${prefix} task 124`);
  await expect(rows).toHaveCount(1);
  await page.getByRole("button", { name: "Save view", exact: true }).click();
  await page.getByLabel("View name", { exact: true }).fill(`${prefix} focus`);
  await page
    .getByRole("button", { name: "Save as new view", exact: true })
    .click();
  await expect(
    page.getByText("View saved to your workspace.", { exact: true }),
  ).toBeVisible();
  await expect
    .poll(() => new URL(page.url()).searchParams.get("view.projects"))
    .toContain("selectedView");
  await page.reload();
  await expect(search).toHaveValue(`${prefix} task 124`);
  await expect(rows).toHaveCount(1);
  await page
    .getByRole("button", { name: `${prefix} task 124`, exact: true })
    .click();
  const panel = page.getByRole("dialog", { name: "Task", exact: true });
  await panel.getByLabel("Status", { exact: true }).selectOption("done");
  await panel.getByRole("button", { name: "Save task", exact: true }).click();
  await expect(panel.getByText("Task saved.", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Close record panel" }).click();
  await expect(search).toHaveValue(`${prefix} task 124`);
  await expect(rows).toHaveCount(0);
  // Completed tasks are one of the status filter's choices.
  await page
    .getByLabel("Task status filter", { exact: true })
    .selectOption({ label: "Any status" });
  await expect(rows).toHaveCount(1);
  await page.getByRole("button", { name: "Edit view", exact: true }).click();
  await page.getByLabel("View name", { exact: true }).fill(`${prefix} renamed`);
  await page
    .getByRole("button", { name: "Update saved view", exact: true })
    .click();
  await expect(
    page.getByRole("option", { name: `${prefix} renamed`, exact: true }),
  ).toHaveCount(1);
  await page.reload();
  await expect(
    page.getByLabel("Task status filter", { exact: true }),
  ).toHaveValue("any");
  await page.getByRole("button", { name: "Mine", exact: true }).click();
  await page
    .getByLabel("Saved task view", { exact: true })
    .selectOption({ label: `${prefix} renamed` });
  await expect(rows).toHaveCount(1);
  await page.setViewportSize({ width: 390, height: 844 });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await page.emulateMedia({ colorScheme: "dark" });
  await page.screenshot({
    path: test.info().outputPath("owneverything-work-queue-mobile.png"),
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ colorScheme: "light" });
  await search.fill(prefix);
  await expect(rows).toHaveCount(50);
  // Adding the optional selection column must not shift title widths onto it
  // or push the deadline column beyond the desktop table viewport.
  const selectCell = await page
    .locator(".projects-queue th.select-col")
    .boundingBox();
  expect(selectCell?.width).toBeLessThan(50);
  const dueCell = await page
    .getByRole("columnheader", { name: "Due date", exact: true })
    .boundingBox();
  const tableViewport = await page
    .locator(".projects-queue .table-scroll")
    .boundingBox();
  expect(dueCell).not.toBeNull();
  expect(tableViewport).not.toBeNull();
  expect(dueCell!.x + dueCell!.width).toBeLessThanOrEqual(
    tableViewport!.x + tableViewport!.width + 1,
  );
  await page.screenshot({
    path: test.info().outputPath("owneverything-work-queue-desktop.png"),
  });
  await page.getByRole("button", { name: "Delete view", exact: true }).click();
  await page
    .getByRole("button", { name: "Delete saved view", exact: true })
    .click();
  await expect(
    page.getByText("Saved view deleted. Tasks are unchanged.", { exact: true }),
  ).toBeVisible();
  await expect(rows).toHaveCount(50);
});

test("an older query response cannot replace results from a newer filter", async ({
  page,
}) => {
  await login(page);
  const prefix = `Race ${randomUUID().slice(0, 8)}`;
  await action(page, "projects.project.create", {
    name: prefix,
    tasks: [{ title: `${prefix} first` }, { title: `${prefix} second` }],
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let arrived!: () => void;
  const started = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  await page.route("**/api/actions", async (route) => {
    const body = route.request().postDataJSON();
    if (
      body.action === "projects.task.search" &&
      body.input.query === `${prefix} first`
    ) {
      const response = await route.fetch();
      arrived();
      await gate;
      await route.fulfill({ response });
    } else await route.continue();
  });
  try {
    await page.getByRole("button", { name: "All open", exact: true }).click();
    await page
      .getByLabel("Search all tasks", { exact: true })
      .fill(`${prefix} first`);
    await started;
    await page
      .getByLabel("Search all tasks", { exact: true })
      .fill(`${prefix} second`);
    await expect(
      page.getByRole("button", { name: `${prefix} second`, exact: true }),
    ).toBeVisible();
    release();
    await expect(
      page.getByRole("button", { name: `${prefix} first`, exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: `${prefix} second`, exact: true }),
    ).toBeVisible();
  } finally {
    release();
    await page.unrouteAll({ behavior: "wait" });
  }
});
