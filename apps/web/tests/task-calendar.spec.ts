import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { createDb, coreSchema } from "@owneverything/core";
import { authFixture as fixture } from "./auth-fixture.ts";
import { resetAuthTestState } from "./test-helpers.ts";
test.use({ timezoneId: "America/Denver" });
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

test("workspace dates hydrate with the browser's local day when it differs from the server", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await login(page);
  // Date-only mocking leaves polling timers running while guaranteeing that the
  // browser and the unmodified server disagree about today, in any CI timezone.
  await page.clock.setFixedTime(new Date(Date.now() + 2 * 86_400_000));
  const day = await page.evaluate(() => {
    const date = new Date();
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  });
  await page.reload();
  // Footers show the day in the viewer's format; the machine date is on <time>.
  await expect(
    page.locator(`.projects-queue .table-footer time[datetime="${day}"]`),
  ).toBeVisible();
  const portfolioQuery = new URLSearchParams({
    "view.projects": JSON.stringify({ surface: "portfolio" }),
  });
  await page.goto(`/projects?${portfolioQuery}`);
  await expect(
    page.locator(`.project-portfolio .view-footer time[datetime="${day}"]`),
  ).toBeVisible();
  const query = new URLSearchParams({
    "view.projects": JSON.stringify({
      surface: "calendar",
      deadline: { month: day.slice(0, 7), day },
    }),
  });
  await page.goto(`/projects?${query}`);
  const today = page.locator(
    '.projects-calendar-grid [aria-current="date"] time',
  );
  await expect(today).toHaveAttribute("datetime", day);
  await expect(
    page.getByRole("group", { name: "Task deadlines by day", exact: true }),
  ).toHaveAttribute("aria-busy", "false");
  await expect(today).toHaveAttribute("datetime", day);
  await page.reload();
  await expect(today).toHaveAttribute("datetime", day);
  expect(errors).toEqual([]);
});

test("deadline calendar counts a full month, pages a crowded day, edits dates and preserves navigation", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await login(page);
  const prefix = `Delivery calendar ${randomUUID().slice(0, 8)}`;
  const project = await action(page, "projects.project.create", {
    name: prefix,
    tasks: Array.from({ length: 50 }, (_, n) => ({
      title: `Deadline ${n}`,
      dueDate: "2028-02-29",
    })),
  });
  const extra = await action(page, "projects.task.create", {
    projectId: project.id,
    title: "Move this deadline",
    dueDate: "2028-02-29",
  });
  await action(page, "projects.task.create", {
    projectId: project.id,
    title: "Already finished",
    status: "done",
    dueDate: "2028-02-29",
  });
  await action(page, "projects.task.create", {
    projectId: project.id,
    title: "Undated work",
  });
  await page.goto("/projects");
  await page
    .getByRole("button", { name: "Deadline calendar", exact: true })
    .click();
  await page.getByLabel("Deadline month", { exact: true }).fill("2028-02");
  await page.getByLabel("Search deadline tasks", { exact: true }).fill(prefix);
  const leapDay = page.getByRole("button", {
    name: /February 29, 2028: 51 tasks/,
  });
  await expect(leapDay).toBeVisible();
  await leapDay.click();
  const agenda = page.getByRole("region", {
    name: "Selected day tasks",
    exact: true,
  });
  await expect(agenda.locator(".projects-calendar-task")).toHaveCount(50);
  await agenda
    .getByRole("button", { name: "More tasks for this day", exact: true })
    .click();
  await expect(agenda.locator(".projects-calendar-task")).toHaveCount(51);
  await expect(page.locator(".projects-calendar")).toContainText(
    "51 matching tasks this month",
  );
  await expect(page).toHaveURL(/2028-02-29/);
  await page.reload();
  await expect(page.getByLabel("Deadline month", { exact: true })).toHaveValue(
    "2028-02",
  );
  await expect(
    page.getByLabel("Search deadline tasks", { exact: true }),
  ).toHaveValue(prefix);
  await expect(leapDay).toHaveAttribute("aria-pressed", "true");
  await page.getByLabel("Include completed", { exact: true }).check();
  await expect(
    page.getByRole("button", { name: /February 29, 2028: 52 tasks/ }),
  ).toBeVisible();
  await agenda
    .getByRole("button", { name: "More tasks for this day", exact: true })
    .click();
  await agenda
    .getByRole("button")
    .filter({ hasText: "Move this deadline" })
    .click();
  const panel = page.getByRole("dialog", { name: "Task", exact: true });
  await panel.getByLabel("Due date", { exact: true }).fill("2028-03-01");
  await panel.getByRole("button", { name: "Save task", exact: true }).click();
  await expect(panel.getByText("Task saved.", { exact: true })).toBeVisible();
  await panel.getByRole("button", { name: "Close record panel" }).click();
  await expect(
    page.getByRole("button", { name: /February 29, 2028: 51 tasks/ }),
  ).toBeVisible();
  await page.getByRole("button", { name: /March 1, 2028: 1 task\b/ }).click();
  await expect(page.getByLabel("Deadline month", { exact: true })).toHaveValue(
    "2028-03",
  );
  await expect(agenda.locator(".projects-calendar-task")).toHaveCount(1);
  await expect(agenda).toContainText(extra.title);
  await page.screenshot({
    path: test.info().outputPath("owneverything-deadline-calendar-desktop.png"),
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page
    .getByRole("button", { name: "Collapse sidebar", exact: true })
    .click();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    390,
  );
  await page.screenshot({
    path: test.info().outputPath("owneverything-deadline-calendar-mobile.png"),
  });
  await page
    .getByRole("button", { name: "Previous deadline month", exact: true })
    .click();
  await expect(page.getByLabel("Deadline month", { exact: true })).toHaveValue(
    "2028-02",
  );
  expect(errors).toEqual([]);
});
