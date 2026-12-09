import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { createDb, coreSchema } from "@owneverything/core";
import { authFixture as fixture } from "./auth-fixture.ts";
import { resetAuthTestState } from "./test-helpers.ts";

test.beforeEach(async () => {
  await resetAuthTestState();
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
async function action(page: Page, name: string, input: unknown) {
  const response = await page.request.post("/api/actions", {
    headers: { origin: fixture.origin },
    data: { action: name, input, idempotencyKey: randomUUID() },
  });
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()).result;
}
async function filter(page: Page, prefix: string) {
  await page.getByRole("button", { name: "All open", exact: true }).click();
  await page.getByLabel("Search all tasks", { exact: true }).fill(prefix);
}

test("bulk task review preserves expansion and retries a lost response without applying twice", async ({
  page,
}) => {
  await login(page);
  const prefix = `Bulk review ${randomUUID().slice(0, 8)}`;
  const project = await action(page, "projects.project.create", {
    name: prefix,
    tasks: Array.from({ length: 3 }, (_, n) => ({
      title: `${prefix} task ${n}`,
      description: `Keep description ${n}`,
    })),
  });
  await filter(page, prefix);
  await expect(page.locator(".projects-queue tbody tr")).toHaveCount(3);
  await page
    .getByRole("checkbox", { name: "Select 3 loaded tasks", exact: true })
    .check();
  await page
    .getByRole("button", { name: "Edit selected tasks", exact: true })
    .click();
  const panel = page.getByRole("dialog", {
    name: "Edit 3 selected tasks",
    exact: true,
  });
  await panel
    .getByLabel("Bulk task status", { exact: true })
    .selectOption("in_review");
  await panel
    .getByLabel("Bulk task assignee", { exact: true })
    .selectOption({ label: "Browser editor" });
  await panel.getByLabel("Change due date", { exact: true }).check();
  await panel.getByLabel("Bulk due date", { exact: true }).fill("2026-12-20");
  await panel
    .getByRole("button", { name: "Expand panel", exact: true })
    .click();
  await expect(panel.getByLabel("Bulk due date", { exact: true })).toHaveValue(
    "2026-12-20",
  );
  let lose = true;
  const keys: string[] = [];
  await page.route("**/api/actions", async (route) => {
    const body = route.request().postDataJSON();
    if (body.action === "projects.task.bulkUpdate") {
      keys.push(body.idempotencyKey);
      if (lose) {
        lose = false;
        await route.fetch();
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({
            error: "Response interrupted; retry this change",
          }),
        });
        return;
      }
    }
    await route.continue();
  });
  try {
    await panel
      .getByRole("button", { name: "Apply to 3 tasks", exact: true })
      .click();
    await expect(panel.getByRole("alert")).toContainText("interrupted");
    await expect(
      panel.getByLabel("Bulk task status", { exact: true }),
    ).toHaveValue("in_review");
    await panel
      .getByRole("button", { name: "Apply to 3 tasks", exact: true })
      .click();
    await expect(panel).toBeHidden();
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
    // The reloading list is a status region too.
    await expect(
      page.getByRole("status").filter({ hasText: "3 tasks updated." }),
    ).toBeVisible();
    const rows = await action(page, "projects.task.list", {
      projectId: project.id,
    });
    expect(
      rows.every(
        (row: {
          version: number;
          status: string;
          dueDate: string;
          description: string;
        }) =>
          row.version === 2 &&
          row.status === "in_review" &&
          row.dueDate === "2026-12-20" &&
          row.description.startsWith("Keep description"),
      ),
    ).toBe(true);
    await expect(
      page.getByRole("button", { name: "Edit selected tasks", exact: true }),
    ).toHaveCount(0);
  } finally {
    await page.unrouteAll({ behavior: "wait" });
  }
});

test("bulk conflicts leave every selected task unchanged and viewers have no bulk controls", async ({
  page,
  browser,
}) => {
  await login(page);
  const prefix = `Bulk conflict ${randomUUID().slice(0, 8)}`;
  const project = await action(page, "projects.project.create", {
    name: prefix,
    tasks: [{ title: `${prefix} one` }, { title: `${prefix} two` }],
  });
  const before = (
    await action(page, "projects.task.list", { projectId: project.id })
  ).sort((a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id));
  await filter(page, prefix);
  await expect(page.locator(".projects-queue tbody tr")).toHaveCount(2);
  await page
    .getByRole("checkbox", { name: "Select 2 loaded tasks", exact: true })
    .check();
  await page
    .getByRole("button", { name: "Edit selected tasks", exact: true })
    .click();
  const panel = page.getByRole("dialog", {
    name: "Edit 2 selected tasks",
    exact: true,
  });
  await panel
    .getByLabel("Bulk task status", { exact: true })
    .selectOption("done");
  const { id, version, title, description, status, assigneeId, dueDate } =
    before[1];
  await action(page, "projects.task.update", {
    id,
    expectedVersion: version,
    title,
    description: `${description} Concurrent change`,
    status,
    assigneeId,
    dueDate,
  });
  await panel
    .getByRole("button", { name: "Apply to 2 tasks", exact: true })
    .click();
  await expect(panel.getByRole("alert")).toContainText("no changes were saved");
  const after = await action(page, "projects.task.list", {
    projectId: project.id,
  });
  expect(after.find((row: { id: string }) => row.id === before[0].id)).toEqual(
    before[0],
  );
  expect(after.every((row: { status: string }) => row.status === "todo")).toBe(
    true,
  );
  await panel.getByRole("button", { name: "Cancel", exact: true }).click();
  await page.getByRole("button", { name: "Refresh work", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Edit selected tasks", exact: true }),
  ).toHaveCount(0);
  const context = await browser.newContext();
  const viewer = await context.newPage();
  try {
    await login(viewer, fixture.viewerEmail);
    await filter(viewer, prefix);
    await expect(viewer.locator(".projects-queue tbody tr")).toHaveCount(2);
    await expect(viewer.locator(".projects-queue .select-col")).toHaveCount(0);
  } finally {
    await context.close();
  }
});

test("bulk selection is limited to 50 explicit tasks and clears with filters", async ({
  page,
}) => {
  await login(page);
  const prefix = `Bulk limit ${randomUUID().slice(0, 8)}`;
  for (const [group, count] of [
    ["A", 50],
    ["B", 1],
  ] as const)
    await action(page, "projects.project.create", {
      name: `${prefix} ${group}`,
      tasks: Array.from({ length: count }, (_, n) => ({
        title: `${prefix} ${group} ${n}`,
      })),
    });
  await filter(page, prefix);
  await expect(page.locator(".projects-queue tbody tr")).toHaveCount(50);
  await page
    .getByRole("button", { name: "Load more", exact: true })
    .click();
  await expect(page.locator(".projects-queue tbody tr")).toHaveCount(51);
  await page
    .getByRole("checkbox", { name: "Select 50 loaded tasks", exact: true })
    .check();
  await expect(
    page.locator(".projects-queue tbody input[type=checkbox]:checked"),
  ).toHaveCount(50);
  await expect(
    page.locator(".projects-queue tbody input[type=checkbox]:not(:checked)"),
  ).toBeDisabled();
  await page
    .getByRole("button", { name: "Edit selected tasks", exact: true })
    .click();
  const panel = page.getByRole("dialog", {
    name: "Edit 50 selected tasks",
    exact: true,
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(panel).toBeInViewport();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await page.screenshot({
    path: test.info().outputPath("owneverything-bulk-task-mobile.png"),
  });
  await panel.getByRole("button", { name: "Cancel", exact: true }).click();
  await page
    .getByLabel("Search all tasks", { exact: true })
    .fill(`${prefix} B`);
  await expect(page.locator(".projects-queue tbody tr")).toHaveCount(1);
  await expect(
    page.getByRole("button", { name: "Edit selected tasks", exact: true }),
  ).toHaveCount(0);
});
