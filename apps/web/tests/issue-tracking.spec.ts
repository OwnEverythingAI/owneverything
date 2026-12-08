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
  await expect(page.getByRole("heading", { name: "Current work" })).toBeVisible();
}
async function action(page: Page, name: string, input: unknown) {
  const response = await page.request.post("/api/actions", {
    headers: { origin: fixture.origin },
    data: { action: name, input, idempotencyKey: randomUUID() },
  });
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()).result;
}
async function seed(page: Page) {
  const suffix = randomUUID().slice(0, 6);
  const project = await action(page, "projects.project.create", {
    name: `Issue board ${suffix}`,
  });
  const label = await action(page, "projects.label.create", {
    name: `Bug ${suffix}`,
    color: "red",
  });
  const urgent = await action(page, "projects.task.create", {
    projectId: project.id,
    title: "Fix sign-in redirect",
    priority: "urgent",
    labelIds: [label.id],
  });
  const low = await action(page, "projects.task.create", {
    projectId: project.id,
    title: "Tidy onboarding copy",
    priority: "low",
    status: "in_progress",
  });
  return { project, label, urgent, low };
}

test("list groups by status, priority and label with identifiers", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await login(page);
  const { project, label, urgent } = await seed(page);
  await page.goto(`/projects?projectId=${project.id}`);
  await page.getByRole("button", { name: "List", exact: true }).click();
  const todo = page.getByRole("region", { name: "To do tasks" });
  await expect(todo.getByRole("button", { name: "Fix sign-in redirect" })).toContainText(urgent.identifier);
  await expect(
    page.getByRole("region", { name: "In progress tasks" }).getByRole("button", { name: "Tidy onboarding copy" }),
  ).toBeVisible();
  await page.getByLabel("Group tasks by").selectOption("priority");
  await expect(
    page.getByRole("region", { name: "Urgent tasks" }).getByRole("button", { name: "Fix sign-in redirect" }),
  ).toBeVisible();
  await expect(
    page.getByRole("region", { name: "Low tasks" }).getByRole("button", { name: "Tidy onboarding copy" }),
  ).toBeVisible();
  await page.getByLabel("Group tasks by").selectOption("label");
  await expect(
    page.getByRole("region", { name: `${label.name} tasks` }).getByRole("button", { name: "Fix sign-in redirect" }),
  ).toBeVisible();
  // Server-side filters persist in the address and survive a reload.
  await page.getByLabel("Priority filter").selectOption("low");
  await expect(page.getByRole("button", { name: "Fix sign-in redirect" })).toHaveCount(0);
  await page.reload();
  await expect(page.getByLabel("Priority filter")).toHaveValue("low");
  await expect(page.getByRole("button", { name: "Tidy onboarding copy" })).toBeVisible();
  await page.getByLabel("Priority filter").selectOption("");
  await page.getByLabel("Search tasks").fill(urgent.identifier);
  await expect(page.getByRole("button", { name: "Tidy onboarding copy" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Fix sign-in redirect" })).toBeVisible();
  expect(errors).toEqual([]);
});

test("board drag moves a task with its version and rolls back a stale move", async ({ page }) => {
  // Wide enough for all six default columns, so dragging never scrolls the board mid-gesture.
  await page.setViewportSize({ width: 1920, height: 1000 });
  await login(page);
  const { project, urgent, low } = await seed(page);
  await page.goto(`/projects?projectId=${project.id}`);
  await page.getByRole("button", { name: "Board", exact: true }).click();
  const card = page.getByRole("region", { name: "To do", exact: true }).getByRole("button", { name: "Fix sign-in redirect" });
  await card.dragTo(page.getByRole("region", { name: "In review", exact: true }));
  await expect(
    page.getByRole("region", { name: "In review", exact: true }).getByRole("button", { name: "Fix sign-in redirect" }),
  ).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "moved to In review" })).toBeVisible();
  const saved = await action(page, "projects.task.get", { id: urgent.id });
  expect(saved.status).toBe("in_review");
  expect(saved.version).toBe(urgent.version + 1);

  // Start a fresh drag session, then let someone else edit the other task so
  // the board holds a stale version.
  await page.reload();
  await expect(
    page.getByRole("region", { name: "In progress", exact: true }).getByRole("button", { name: "Tidy onboarding copy" }),
  ).toBeVisible();
  await action(page, "projects.task.update", {
    id: low.id,
    expectedVersion: low.version,
    title: "Tidy onboarding copy",
    description: low.description,
    assigneeId: null,
    dueDate: null,
    status: low.status,
  });
  await page
    .getByRole("region", { name: "In progress", exact: true })
    .getByRole("button", { name: "Tidy onboarding copy" })
    .dragTo(page.getByRole("region", { name: "Done", exact: true }));
  await expect(page.getByRole("status").filter({ hasText: "was not changed" })).toBeVisible();
  await expect(
    page.getByRole("region", { name: "In progress", exact: true }).getByRole("button", { name: "Tidy onboarding copy" }),
  ).toBeVisible();
  expect((await action(page, "projects.task.get", { id: low.id })).status).toBe("in_progress");
});

test("keyboard shortcuts move focus, open, and change priority and status", async ({ page }) => {
  await login(page);
  const { project, urgent } = await seed(page);
  await page.goto(`/projects?projectId=${project.id}`);
  await page.getByRole("button", { name: "List", exact: true }).click();
  await expect(page.getByRole("button", { name: "Fix sign-in redirect" })).toBeVisible();
  await page.locator("body").click({ position: { x: 5, y: 5 } });
  await page.keyboard.press("?");
  const help = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await expect(help).toBeVisible();
  await help.getByRole("button", { name: "Close", exact: true }).click();
  await page.keyboard.press("j");
  await expect(page.getByRole("button", { name: "Fix sign-in redirect" })).toBeFocused();
  await page.keyboard.press("p");
  const picker = page.getByRole("dialog", { name: "Change priority" });
  await picker.getByLabel("Change priority").selectOption("medium");
  await picker.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("status").filter({ hasText: "set to Medium" })).toBeVisible();
  await expect.poll(async () => (await action(page, "projects.task.get", { id: urgent.id })).priority).toBe("medium");
  await page.keyboard.press("s");
  await page.getByRole("dialog", { name: "Change status" }).getByLabel("Change status").selectOption("done");
  await page.getByRole("dialog", { name: "Change status" }).getByRole("button", { name: "Save" }).click();
  await expect.poll(async () => (await action(page, "projects.task.get", { id: urgent.id })).status).toBe("done");
  await page.keyboard.press("k");
  await page.keyboard.press("Enter");
  const panel = page.getByRole("dialog", { name: "Task details", exact: true });
  await expect(panel).toBeVisible();
  await expect(panel.getByRole("region", { name: "Task activity" })).toContainText("Created");
  await page.keyboard.press("Escape");
  await page.keyboard.press("c");
  await expect(page.getByRole("heading", { name: "New task" })).toBeVisible();
});

test("a support ticket lists linked tasks and creates one with the link prefilled", async ({ page }) => {
  await login(page);
  const project = await action(page, "projects.project.create", {
    name: `Ticket work ${randomUUID().slice(0, 6)}`,
  });
  const ticket = await action(page, "support.ticket.create", {
    subject: "Export fails for large reports",
    projectId: project.id,
  });
  await page.goto(`/support?recordModule=support&recordType=ticket&recordId=${ticket.id}`);
  const panel = page.getByRole("dialog", { name: "Ticket details", exact: true });
  const linked = panel.getByRole("region", { name: "Linked tasks" });
  await expect(linked).toContainText("No tasks link to this ticket yet.");
  await linked.getByRole("button", { name: "Create linked task" }).click();
  await expect(linked.getByLabel("Linked task title")).toHaveValue("Export fails for large reports");
  await expect(linked.getByLabel("Linked task project")).toHaveValue(project.id);
  await linked.getByRole("button", { name: "Create task" }).click();
  await expect(linked.getByText(/Created .+ linked to this ticket/)).toBeVisible();
  const task = linked.getByRole("button", { name: /Export fails for large reports/ });
  await expect(task).toContainText("To do");
  await task.click();
  const taskPanel = page.getByRole("dialog", { name: "Task details", exact: true });
  await expect(taskPanel.getByRole("region", { name: "Linked records" })).toBeVisible();
  await taskPanel.getByRole("button", { name: "Open linked support ticket" }).click();
  await expect(page.getByRole("dialog", { name: "Ticket details", exact: true })).toBeVisible();
});
