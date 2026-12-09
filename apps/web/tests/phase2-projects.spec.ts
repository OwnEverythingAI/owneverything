import { test, expect, type Locator, type Page } from "@playwright/test";
import { createHmac, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { authFixture as fixture } from "./auth-fixture.ts";
import { resetAuthTestState } from "./test-helpers.ts";

const githubSecret = "disposable-github-webhook-secret-for-browser-tests";
const sha = "d".repeat(40);

test.use({ actionTimeout: 10_000 });

test.beforeEach(async () => {
  await resetAuthTestState(["github", "support"]);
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

async function action<T = unknown>(
  page: Page,
  name: string,
  input: unknown,
): Promise<T> {
  const response = await page.request.post("/api/actions", {
    headers: { origin: fixture.origin },
    data: { action: name, input, idempotencyKey: randomUUID() },
  });
  expect(response.ok(), await response.text()).toBe(true);
  return ((await response.json()) as { result: T }).result;
}

async function deliverGitHubWebhook(page: Page, event: string, payload: object) {
  const body = JSON.stringify(payload);
  const response = await page.request.post("/api/github/events", {
    headers: {
      "content-type": "application/json",
      "x-github-event": event,
      "x-github-delivery": randomUUID(),
      "x-hub-signature-256": `sha256=${createHmac("sha256", githubSecret).update(body).digest("hex")}`,
    },
    data: body,
  });
  expect(response.status(), await response.text()).toBe(200);
}

async function completeAnyActiveCycles(page: Page) {
  const active = await action<{ id: string; version: number }[]>(
    page,
    "projects.cycle.list",
    { status: "active", limit: 50 },
  );
  for (const cycle of active) {
    await action(page, "projects.cycle.complete", {
      id: cycle.id,
      expectedVersion: cycle.version,
      targetCycleId: null,
      activateTarget: false,
    });
  }
}

async function setTheme(page: Page, scheme: "light" | "dark") {
  await page.emulateMedia({ colorScheme: scheme });
  const expectedBg =
    scheme === "dark" ? "rgb(24, 25, 28)" : "rgb(255, 255, 255)";
  await expect(page.locator("body")).toHaveCSS("background-color", expectedBg);
  await page.waitForTimeout(220);
}

async function assertNoHorizontalOverflow(page: Page) {
  const fits = await page.evaluate(
    () => document.documentElement.scrollWidth <= window.innerWidth,
  );
  expect(fits).toBe(true);
}

test("Linear sidebar navigates Triage, My tasks, Active fallback, Backlog, Cycles, Views, and collapsible Projects", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await login(page, fixture.editorEmail);
  await completeAnyActiveCycles(page);

  const members = await action<{ id: string; name: string }[]>(
    page,
    "workspace.member.list",
    { limit: 100 },
  );
  const editorId = members.find((m) => m.name === "Browser editor")?.id;
  expect(editorId).toBeTruthy();

  const suffix = randomUUID().slice(0, 6);
  const projectA = await action<{ id: string; name: string }>(
    page,
    "projects.project.create",
    { name: `Nav Alpha ${suffix}` },
  );
  const projectB = await action<{ id: string; name: string }>(
    page,
    "projects.project.create",
    { name: `Nav Beta ${suffix}` },
  );

  const myActiveTask = await action<{ id: string; title: string }>(
    page,
    "projects.task.create",
    {
      projectId: projectA.id,
      title: `My active work ${suffix}`,
      status: "todo",
      priority: "high",
      assigneeId: editorId,
    },
  );
  const backlogTask = await action<{ id: string; title: string }>(
    page,
    "projects.task.create",
    {
      projectId: projectA.id,
      title: `Planned backlog ${suffix}`,
      status: "backlog",
      priority: "low",
    },
  );
  const pendingTriageTask = await action<{ id: string; title: string }>(
    page,
    "projects.task.create",
    {
      projectId: projectB.id,
      title: `Incoming triage ${suffix}`,
      triageState: "pending",
    },
  );

  await page.goto("/projects");
  const sidebar = page.getByRole("navigation", {
    name: "Project views",
    exact: true,
  });
  await expect(sidebar).toBeVisible();

  // Triage badge & view
  const triageButton = sidebar.getByRole("button", { name: /^Triage( \d+)?$/ });
  await expect(triageButton).toBeVisible();
  await expect(triageButton.locator(".project-sidebar-badge")).toBeVisible();
  await triageButton.click();
  await expect(page.getByRole("heading", { name: "Triage", exact: true })).toBeVisible();
  await expect(
    page.getByRole("button", { name: pendingTriageTask.title, exact: true }),
  ).toBeVisible();

  // My tasks
  await sidebar.getByRole("button", { name: "My tasks", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "My tasks", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: myActiveTask.title, exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: pendingTriageTask.title, exact: true }),
  ).toHaveCount(0);

  // Active fallback (no active cycle)
  await sidebar.getByRole("button", { name: "Active", exact: true }).click();
  await expect(
    page.getByRole("region", { name: "No active cycle", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Start a cycle", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: myActiveTask.title, exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: backlogTask.title, exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: pendingTriageTask.title, exact: true }),
  ).toHaveCount(0);

  // Backlog
  await sidebar.getByRole("button", { name: "Backlog", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Backlog", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: backlogTask.title, exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: myActiveTask.title, exact: true }),
  ).toHaveCount(0);

  // Cycles
  await sidebar.getByRole("button", { name: "Cycles", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Cycles", exact: true }),
  ).toBeVisible();

  // Views (create, apply, delete)
  await sidebar.getByRole("button", { name: "Views", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Views", exact: true }),
  ).toBeVisible();
  await page.getByLabel("Priority filter").selectOption("high");
  await expect(
    page.getByRole("button", { name: myActiveTask.title, exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: backlogTask.title, exact: true }),
  ).toHaveCount(0);
  const savedViewName = `High focus ${suffix}`;
  await page.getByRole("button", { name: "Save view", exact: true }).click();
  const saveView = page.getByRole("dialog", { name: "Save view", exact: true });
  await saveView
    .getByLabel("New saved view name", { exact: true })
    .fill(savedViewName);
  await saveView.getByRole("button", { name: "Save view", exact: true }).click();
  await expect(
    page.getByRole("button", { name: savedViewName, exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "All tasks", exact: true }).click();
  await expect(
    page.getByRole("button", { name: backlogTask.title, exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: savedViewName, exact: true }).click();
  await expect(
    page.getByRole("button", { name: backlogTask.title, exact: true }),
  ).toHaveCount(0);
  await page
    .getByRole("button", { name: `Delete view ${savedViewName}`, exact: true })
    .click();
  await page
    .getByRole("button", { name: "Delete saved view", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: savedViewName, exact: true }),
  ).toHaveCount(0);

  // Collapsible Projects tree -> Tasks / Cycles / Milestones
  const projectsToggle = sidebar.getByRole("button", {
    name: "Projects",
    exact: true,
  });
  await expect(projectsToggle).toHaveAttribute("aria-expanded", "true");
  await projectsToggle.click();
  await expect(projectsToggle).toHaveAttribute("aria-expanded", "false");
  await projectsToggle.click();
  await expect(projectsToggle).toHaveAttribute("aria-expanded", "true");

  const projectNodeBtn = sidebar
    .locator(".project-sidebar-project")
    .filter({ hasText: projectA.name });
  await projectNodeBtn.click();
  await expect(
    sidebar.getByRole("button", { name: `${projectA.name} tasks`, exact: true }),
  ).toBeVisible();
  await sidebar
    .getByRole("button", { name: `${projectA.name} cycles`, exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Cycles", exact: true }),
  ).toBeVisible();
  await sidebar
    .getByRole("button", { name: `${projectA.name} milestones`, exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Milestones", exact: true }),
  ).toBeVisible();
  await expect(page.locator(".milestones-view")).toContainText(projectA.name);
  await sidebar
    .getByRole("button", { name: `${projectA.name} tasks`, exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: projectA.name, exact: true }),
  ).toBeVisible();

  expect(errors).toEqual([]);
});

test("Cycles create, activate, and atomically roll over unfinished tasks on completion", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await login(page);
  await completeAnyActiveCycles(page);

  const suffix = randomUUID().slice(0, 6);
  const project = await action<{ id: string }>(page, "projects.project.create", {
    name: `Cycle Project ${suffix}`,
  });

  await page.goto("/projects");
  const sidebar = page.getByRole("navigation", {
    name: "Project views",
    exact: true,
  });
  await sidebar.getByRole("button", { name: "Cycles", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Cycles", exact: true }),
  ).toBeVisible();

  // Create Cycle 1 (upcoming)
  await page.getByRole("button", { name: "New cycle", exact: true }).click();
  let createDialog = page.getByRole("dialog", { name: "New cycle", exact: true });
  await expect(createDialog).toBeVisible();
  await createDialog
    .getByLabel("Cycle name", { exact: true })
    .fill(`Sprint 1 ${suffix}`);
  await createDialog.getByLabel("Start date", { exact: true }).fill("2027-02-01");
  await createDialog.getByLabel("End date", { exact: true }).fill("2027-02-14");
  await createDialog.getByLabel("Cycle status", { exact: true }).selectOption("upcoming");
  await createDialog.getByRole("button", { name: "Create cycle", exact: true }).click();
  await expect(createDialog).toBeHidden();

  // Create Cycle 2 (upcoming)
  await page.getByRole("button", { name: "New cycle", exact: true }).click();
  createDialog = page.getByRole("dialog", { name: "New cycle", exact: true });
  await createDialog
    .getByLabel("Cycle name", { exact: true })
    .fill(`Sprint 2 ${suffix}`);
  await createDialog.getByLabel("Start date", { exact: true }).fill("2027-02-15");
  await createDialog.getByLabel("End date", { exact: true }).fill("2027-02-28");
  await createDialog.getByLabel("Cycle status", { exact: true }).selectOption("upcoming");
  await createDialog.getByRole("button", { name: "Create cycle", exact: true }).click();
  await expect(createDialog).toBeHidden();

  const cycleRows = page
    .getByRole("table", { name: "Cycles", exact: true })
    .locator("tbody tr");
  const sprint1Row = cycleRows.filter({ hasText: `Sprint 1 ${suffix}` });
  const sprint2Row = cycleRows.filter({ hasText: `Sprint 2 ${suffix}` });
  await expect(sprint1Row).toBeVisible();
  await expect(sprint2Row).toBeVisible();

  // Activate Sprint 1: select it, then use the action beside its tasks.
  await sprint1Row
    .getByRole("button", { name: `Sprint 1 ${suffix}`, exact: true })
    .click();
  await page
    .getByRole("button", { name: "Activate cycle", exact: true })
    .click();
  await expect(sprint1Row).toContainText("Active");

  const cycles = await action<{ id: string; name: string }[]>(
    page,
    "projects.cycle.list",
    { limit: 100 },
  );
  const sprint1 = cycles.find((c) => c.name === `Sprint 1 ${suffix}`)!;
  const sprint2 = cycles.find((c) => c.name === `Sprint 2 ${suffix}`)!;

  const unfinished = await action<{ id: string; title: string }>(
    page,
    "projects.task.create",
    {
      projectId: project.id,
      title: `Carry over ${suffix}`,
      status: "in_progress",
      cycleId: sprint1.id,
    },
  );
  const finished = await action<{ id: string; title: string }>(
    page,
    "projects.task.create",
    {
      projectId: project.id,
      title: `Completed work ${suffix}`,
      status: "done",
      cycleId: sprint1.id,
    },
  );

  // Active sidebar surface shows active cycle header & tasks
  await sidebar.getByRole("button", { name: "Active", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: `Active · Sprint 1 ${suffix}` }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: unfinished.title, exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: finished.title, exact: true }),
  ).toBeVisible();

  // Return to Cycles and complete Sprint 1 rolling unfinished into Sprint 2
  await sidebar.getByRole("button", { name: "Cycles", exact: true }).click();
  await expect(sprint1Row).toContainText("Active");
  await expect(sprint1Row).toContainText("1 / 2");
  await expect(sprint1Row.getByRole("progressbar")).toHaveAttribute(
    "aria-valuenow",
    "50",
  );
  await sprint1Row
    .getByRole("button", { name: `Sprint 1 ${suffix}`, exact: true })
    .click();
  await page
    .getByRole("button", { name: "Complete cycle", exact: true })
    .click();

  const completeDialog = page.getByRole("dialog", {
    name: `Complete Sprint 1 ${suffix}`,
    exact: true,
  });
  await expect(completeDialog).toContainText("1 unfinished task will roll over");
  await completeDialog
    .getByLabel("Rollover target cycle", { exact: true })
    .selectOption(sprint2.id);
  const activateCheckbox = completeDialog.getByLabel(
    "Start next cycle immediately",
    { exact: true },
  );
  await expect(activateCheckbox).toBeChecked();
  await completeDialog
    .getByRole("button", { name: "Complete cycle", exact: true })
    .click();
  await expect(completeDialog).toBeHidden();

  await expect(
    page.getByRole("status").filter({ hasText: "Rolled over 1 unfinished task" }),
  ).toBeVisible();
  await expect(sprint2Row).toContainText("Active");
  await expect(sprint1Row).toContainText("Completed");

  // Verify server-side atomic rollover: unfinished -> Sprint 2, finished -> Sprint 1
  const afterUnfinished = await action<{ cycleId: string | null }>(
    page,
    "projects.task.get",
    { id: unfinished.id },
  );
  const afterFinished = await action<{ cycleId: string | null }>(
    page,
    "projects.task.get",
    { id: finished.id },
  );
  expect(afterUnfinished.cycleId).toBe(sprint2.id);
  expect(afterFinished.cycleId).toBe(sprint1.id);

  expect(errors).toEqual([]);
});

test("Milestones create, track task progress, and clear tasks cleanly on delete", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await login(page);
  const suffix = randomUUID().slice(0, 6);
  const project = await action<{ id: string; name: string }>(
    page,
    "projects.project.create",
    { name: `Milestone Project ${suffix}` },
  );
  const task = await action<{ id: string; title: string }>(
    page,
    "projects.task.create",
    {
      projectId: project.id,
      title: `Milestone deliverable ${suffix}`,
      status: "todo",
    },
  );

  await page.goto(`/projects?projectId=${project.id}`);
  const sidebar = page.getByRole("navigation", {
    name: "Project views",
    exact: true,
  });
  await sidebar
    .locator(".project-sidebar-project")
    .filter({ hasText: project.name })
    .click();
  await sidebar
    .getByRole("button", { name: `${project.name} milestones`, exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Milestones", exact: true }),
  ).toBeVisible();

  await page.getByRole("button", { name: "New milestone", exact: true }).click();
  const dialog = page.getByRole("dialog", {
    name: "New milestone",
    exact: true,
  });
  const milestoneName = `GA Launch ${suffix}`;
  await dialog.getByLabel("Milestone name", { exact: true }).fill(milestoneName);
  await dialog
    .getByLabel("Description", { exact: true })
    .fill("All release gates verified");
  await dialog.getByLabel("Target date", { exact: true }).fill("2027-09-01");
  await dialog.getByLabel("Milestone status", { exact: true }).selectOption("active");
  await dialog.getByRole("button", { name: "Create milestone", exact: true }).click();
  await expect(dialog).toBeHidden();

  const card = page
    .getByRole("table", { name: "Milestones", exact: true })
    .locator("tbody tr")
    .filter({ hasText: milestoneName });
  await expect(card).toBeVisible();
  await expect(card).toContainText("0 / 0");

  // Assign the task to the milestone via Side-Peek property rail Combobox
  await sidebar
    .getByRole("button", { name: `${project.name} tasks`, exact: true })
    .click();
  await page.getByRole("button", { name: "List", exact: true }).click();
  await page.getByRole("button", { name: task.title, exact: true }).click();
  const peek = page.getByRole("dialog", { name: "Task", exact: true });
  await expect(peek).toBeVisible();
  await peek.getByRole("button", { name: "Milestone", exact: true }).click();
  const msPopover = page.getByRole("dialog", { name: "Milestone", exact: true });
  await msPopover.getByRole("option", { name: new RegExp(milestoneName) }).click();
  await expect(peek.getByRole("status")).toContainText("Task saved.");
  await peek.getByRole("button", { name: "Close record panel", exact: true }).click();

  // Verify progress bar in Milestones view (0/1 -> 1/1)
  await sidebar
    .getByRole("button", { name: `${project.name} milestones`, exact: true })
    .click();
  await expect(card).toContainText("0 / 1");
  const bar = page.getByRole("progressbar", {
    name: `${milestoneName} progress`,
    exact: true,
  });
  await expect(bar).toHaveAttribute("aria-valuenow", "0");

  // Mark task done via inline status popover in the milestone task list
  const msPanel = page.locator(".milestones-view .issue-tracker");
  const taskRow = msPanel.locator(".issue-row").filter({ hasText: task.title });
  await taskRow.getByRole("button", { name: /^Status:/ }).click();
  await page
    .getByRole("dialog", { name: `Status for ${task.title}`, exact: true })
    .getByRole("button", { name: "Done", exact: true })
    .click();
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(card).toContainText("1 / 1");
  await expect(bar).toHaveAttribute("aria-valuenow", "100");

  // Delete milestone -> clears task.milestoneId cleanly
  await page
    .getByRole("button", { name: "Edit milestone", exact: true })
    .click();
  await page
    .getByRole("dialog", { name: "Edit milestone", exact: true })
    .getByRole("button", { name: "Delete milestone", exact: true })
    .click();
  // The edit form closes and the confirmation asks before deleting.
  await page
    .getByRole("button", { name: "Delete milestone", exact: true })
    .click();
  await expect(
    page.getByRole("status").filter({ hasText: `Deleted ${milestoneName}` }),
  ).toBeVisible();
  await expect(card).toHaveCount(0);

  const taskAfterDelete = await action<{ milestoneId: string | null }>(
    page,
    "projects.task.get",
    { id: task.id },
  );
  expect(taskAfterDelete.milestoneId).toBeNull();

  expect(errors).toEqual([]);
});

test("Triage queue resolves pending items with Accept, Decline, Duplicate, and Snooze", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await login(page);
  const suffix = randomUUID().slice(0, 6);
  const project = await action<{ id: string }>(page, "projects.project.create", {
    name: `Triage Project ${suffix}`,
  });
  const original = await action<{ id: string; identifier: string; title: string }>(
    page,
    "projects.task.create",
    {
      projectId: project.id,
      title: `Original issue ${suffix}`,
    },
  );
  const toAccept = await action<{
    id: string;
    identifier: string;
    title: string;
  }>(
    page,
    "projects.task.create",
    {
      projectId: project.id,
      title: `Accept item ${suffix}`,
      triageState: "pending",
    },
  );
  const toDecline = await action<{
    id: string;
    identifier: string;
    title: string;
  }>(
    page,
    "projects.task.create",
    {
      projectId: project.id,
      title: `Decline item ${suffix}`,
      triageState: "pending",
    },
  );
  const toDuplicate = await action<{
    id: string;
    identifier: string;
    title: string;
  }>(page, "projects.task.create", {
    projectId: project.id,
    title: `Duplicate item ${suffix}`,
    triageState: "pending",
  });
  const toSnooze = await action<{
    id: string;
    identifier: string;
    title: string;
  }>(page, "projects.task.create", {
    projectId: project.id,
    title: `Snooze item ${suffix}`,
    triageState: "pending",
  });

  await page.goto("/projects");
  const sidebar = page.getByRole("navigation", {
    name: "Project views",
    exact: true,
  });
  await sidebar.getByRole("button", { name: /^Triage( \d+)?$/ }).click();
  await expect(
    page.getByRole("heading", { name: "Triage", exact: true }),
  ).toBeVisible();

  const pendingRows = page
    .getByRole("table", { name: "pending triage tasks", exact: true })
    .locator("tbody tr");
  const more = (row: Locator, task: { identifier: string }) =>
    row.getByRole("button", {
      name: `Triage ${task.identifier}`,
      exact: true,
    });

  // Accept
  await more(pendingRows.filter({ hasText: toAccept.title }), toAccept).click();
  await page.getByRole("button", { name: "Accept", exact: true }).click();
  await expect(pendingRows.filter({ hasText: toAccept.title })).toHaveCount(0);

  // Decline
  await more(pendingRows.filter({ hasText: toDecline.title }), toDecline).click();
  await page.getByRole("button", { name: "Decline", exact: true }).click();
  await expect(pendingRows.filter({ hasText: toDecline.title })).toHaveCount(
    0,
  );

  // Duplicate
  await more(
    pendingRows.filter({ hasText: toDuplicate.title }),
    toDuplicate,
  ).click();
  await page
    .getByRole("button", { name: "Mark as duplicate…", exact: true })
    .click();
  const dupPopover = page.getByRole("dialog", {
    name: `Mark ${toDuplicate.identifier} as duplicate`,
    exact: true,
  });
  await expect(dupPopover).toBeVisible();
  await dupPopover
    .getByRole("button", {
      name: `Original task for ${toDuplicate.identifier}`,
      exact: true,
    })
    .click();
  const dupCombo = page.getByRole("dialog", {
    name: `Original task for ${toDuplicate.identifier}`,
    exact: true,
  });
  await dupCombo.getByLabel("Search tasks…", { exact: true }).fill(original.title);
  await dupCombo
    .getByRole("option", { name: new RegExp(original.title) })
    .click();
  await dupPopover
    .getByRole("button", { name: "Confirm duplicate", exact: true })
    .click();
  await expect(
    pendingRows.filter({ hasText: toDuplicate.title }),
  ).toHaveCount(0);

  // Snooze -> verify in Snoozed tab
  await more(pendingRows.filter({ hasText: toSnooze.title }), toSnooze).click();
  await page.getByRole("button", { name: "Snooze…", exact: true }).click();
  const snoozePopover = page.getByRole("dialog", {
    name: `Snooze ${toSnooze.identifier}`,
    exact: true,
  });
  await snoozePopover
    .getByLabel(`Snooze until for ${toSnooze.identifier}`, { exact: true })
    .fill("2028-04-01");
  await snoozePopover
    .getByRole("button", { name: "Snooze task", exact: true })
    .click();
  await expect(pendingRows.filter({ hasText: toSnooze.title })).toHaveCount(0);

  await page.getByRole("button", { name: "Snoozed", exact: true }).click();
  await expect(
    page
      .getByRole("table", { name: "snoozed triage tasks", exact: true })
      .locator("tbody tr")
      .filter({ hasText: toSnooze.title }),
  ).toBeVisible();

  // Verify persisted backend triage states
  expect(
    (await action<{ triageState: string }>(page, "projects.task.get", { id: toAccept.id }))
      .triageState,
  ).toBe("accepted");
  const declinedTask = await action<{
    triageState: string;
    statusCategory: string;
  }>(page, "projects.task.get", { id: toDecline.id });
  expect(declinedTask.triageState).toBe("declined");
  expect(declinedTask.statusCategory).toBe("cancelled");
  const dupTask = await action<{
    triageState: string;
    references: Array<{ module: string; type: string; id: string }>;
  }>(page, "projects.task.get", { id: toDuplicate.id });
  expect(dupTask.triageState).toBe("declined");
  expect(dupTask.references).toContainEqual({
    module: "projects",
    type: "task",
    id: original.id,
  });
  const snoozedTask = await action<{
    triageState: string;
    dueDate: string | null;
  }>(page, "projects.task.get", { id: toSnooze.id });
  expect(snoozedTask.triageState).toBe("snoozed");
  expect(snoozedTask.dueDate).toBe("2028-04-01");

  expect(errors).toEqual([]);
});

test("Issue canvas supports full-page & peek, auto-save title/Tiptap description, sub-issues, comments with @member & @agent mentions, sticky rail, copy branch, and live GitHub PR pills", async ({
  page,
  context,
}) => {
  test.setTimeout(90_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await context.grantPermissions(["clipboard-read", "clipboard-write"]);

  // Owner registers an active agent and connects a GitHub repo for live PR pills (in separate context).
  const ownerCtx = await context.browser()!.newContext({
    baseURL: fixture.origin,
  });
  const ownerPage = await ownerCtx.newPage();
  const suffix = randomUUID().slice(0, 6);
  let ownerId: string | undefined;
  let editorId: string | undefined;
  const agentSlug = `helper-${suffix.toLowerCase()}`;
  const agentId = `agent:${agentSlug}`;
  const repoName = `phase2-${suffix.toLowerCase()}`;
  try {
    await login(ownerPage, fixture.ownerEmail);
    const members = await action<{ id: string; name: string }[]>(
      ownerPage,
      "workspace.member.list",
      { limit: 100 },
    );
    ownerId = members.find((m) => m.name === "Browser owner")?.id;
    editorId = members.find((m) => m.name === "Browser editor")?.id;
    expect(ownerId).toBeTruthy();
    expect(editorId).toBeTruthy();

    await action(ownerPage, "workspace.agent.register", {
      agentId,
      name: `Phase2 Helper ${suffix}`,
      description: "Triage and issue assistant",
      responsibleUserId: ownerId,
    });

    await ownerPage.goto("/github");
    await ownerPage
      .getByRole("navigation", { name: "GitHub views" })
      .getByRole("button", { name: "Repositories", exact: true })
      .click();
    await ownerPage
      .getByRole("button", { name: "Connect a repository", exact: true })
      .click();
    const repoDialog = ownerPage.getByRole("dialog", {
      name: "Connect a repository",
      exact: true,
    });
    await repoDialog.getByLabel("Owner", { exact: true }).fill("example-org");
    await repoDialog.getByLabel("Repository", { exact: true }).fill(repoName);
    await repoDialog
      .getByRole("button", { name: "Connect repository", exact: true })
      .click();
    await expect(repoDialog).toBeHidden();
  } finally {
    await ownerCtx.close();
  }

  // Log in as editor so mentioning Browser owner & @agent owned by Browser owner notifies owner.
  await login(page, fixture.editorEmail);
  await completeAnyActiveCycles(page);

  const project = await action<{ id: string; name: string }>(
    page,
    "projects.project.create",
    { name: `Canvas Project ${suffix}` },
  );
  const label = await action<{ id: string; name: string }>(
    page,
    "projects.label.create",
    { name: `Core-${suffix}`, color: "blue" },
  );
  const cycle = await action<{ id: string; name: string }>(
    page,
    "projects.cycle.create",
    {
      name: `Canvas Cycle ${suffix}`,
      startDate: "2027-03-01",
      endDate: "2027-03-14",
      status: "active",
    },
  );
  const milestone = await action<{ id: string; name: string }>(
    page,
    "projects.milestone.create",
    {
      projectId: project.id,
      name: `Canvas Milestone ${suffix}`,
      status: "active",
    },
  );
  const task = await action<{
    id: string;
    identifier: string;
    title: string;
  }>(page, "projects.task.create", {
    projectId: project.id,
    title: `Canvas Initial ${suffix}`,
  });

  // Open Side-Peek Drawer from list
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/projects?projectId=${project.id}`);
  await page.getByRole("button", { name: "List", exact: true }).click();
  await page.getByRole("button", { name: task.title, exact: true }).click();

  const peek = page.getByRole("dialog", { name: "Task", exact: true });
  await expect(peek).toBeVisible();
  await expect(peek.locator("article.task-canvas.is-peek")).toBeVisible();
  await expect(
    peek.getByRole("complementary", { name: "Task properties", exact: true }),
  ).toBeVisible();

  // Expand to full-page Issue canvas
  await peek.getByRole("button", { name: "Open full page", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/task/${task.id}$`));
  await expect(page.locator("article.task-canvas.is-full")).toBeVisible();

  // Auto-save title & Tiptap MarkdownEditor description (without clicking "Save task")
  const updatedTitle = `Canvas Saved ${suffix}`;
  await page.getByLabel("Task title", { exact: true }).fill(updatedTitle);
  const editorBox = page.getByRole("textbox", {
    name: "Description",
    exact: true,
  });
  await editorBox.click();
  await page.keyboard.type(`Auto-saved markdown body ${suffix}`);
  await expect(page.getByRole("status")).toContainText("Task saved.", {
    timeout: 8000,
  });

  await page.reload();
  await expect(page.getByLabel("Task title", { exact: true })).toHaveValue(
    updatedTitle,
  );
  await expect(
    page.getByRole("textbox", { name: "Description", exact: true }),
  ).toContainText(`Auto-saved markdown body ${suffix}`);

  // Interactive subtask checklist + "+ Add subtask"
  const subSection = page.getByRole("region", {
    name: "Subtasks",
    exact: true,
  });
  const subTitle = `Verify sub-task ${suffix}`;
  await subSection
    .getByLabel("Add subtask title", { exact: true })
    .fill(subTitle);
  await subSection
    .getByRole("button", { name: "Add subtask", exact: true })
    .click();
  await expect(subSection).toContainText(subTitle);
  await expect(subSection).toContainText("0 / 1 done");
  const subCheckbox = subSection.locator('input[type="checkbox"]').first();
  await subCheckbox.click();
  await expect(subCheckbox).toBeChecked();
  await expect(subSection).toContainText("1 / 1 done");

  // Sticky property rail immediate saves
  const rail = page.getByRole("complementary", {
    name: "Task properties",
    exact: true,
  });
  await rail.getByLabel("Status", { exact: true }).selectOption("in_progress");
  await rail.getByLabel("Priority", { exact: true }).selectOption("high");
  await rail
    .getByLabel("Assignee", { exact: true })
    .selectOption({ label: "Browser editor" });
  await rail.getByLabel("Due date", { exact: true }).fill("2027-08-15");
  await rail.getByLabel("Estimate (points)", { exact: true }).fill("5");
  await rail.getByLabel(label.name, { exact: true }).check();

  await rail.getByRole("button", { name: "Cycle", exact: true }).click();
  await page
    .getByRole("dialog", { name: "Cycle", exact: true })
    .getByRole("option", { name: new RegExp(cycle.name) })
    .click();

  await rail.getByRole("button", { name: "Milestone", exact: true }).click();
  await page
    .getByRole("dialog", { name: "Milestone", exact: true })
    .getByRole("option", { name: new RegExp(milestone.name) })
    .click();

  await expect(page.getByRole("status")).toContainText("Task saved.");
  await expect
    .poll(async () => {
      const latest = await action<{
        status: string;
        priority: string;
        assigneeId: string | null;
        dueDate: string | null;
        estimate: number | null;
        cycleId: string | null;
        milestoneId: string | null;
        labelIds: string[];
      }>(page, "projects.task.get", { id: task.id });
      return latest;
    })
    .toMatchObject({
      status: "in_progress",
      priority: "high",
      assigneeId: editorId,
      dueDate: "2027-08-15",
      estimate: 5,
      cycleId: cycle.id,
      milestoneId: milestone.id,
      labelIds: [label.id],
    });

  // Copy branch name button (<user>/<key>-<slug>)
  await page.getByRole("button", { name: "Copy branch name", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Copied branch name", exact: true }),
  ).toBeVisible();
  const clipboardText = await page.evaluate(() =>
    navigator.clipboard.readText(),
  );
  expect(clipboardText).toBe(
    `browser-editor/${task.identifier.toLowerCase()}-canvas-saved-${suffix.toLowerCase()}`,
  );

  // Comments with @member & @agent:<slug> autocomplete + edit + delete tombstone
  const composer = page.getByLabel("Add comment", { exact: true });
  await composer.click();
  await composer.pressSequentially("Ping @Browser", { delay: 10 });
  const mentionMenu = page.getByRole("listbox", {
    name: "Mention suggestions",
    exact: true,
  });
  await expect(mentionMenu).toBeVisible();
  await mentionMenu
    .getByRole("option", { name: /Browser owner/ })
    .click();
  await composer.pressSequentially(`and @agent:${agentSlug.slice(0, 6)}`, {
    delay: 10,
  });
  await expect(mentionMenu).toBeVisible();
  await mentionMenu
    .getByRole("option", { name: new RegExp(`@${agentId}`) })
    .click();
  await page.getByRole("button", { name: "Comment", exact: true }).click();

  const activityRegion = page.getByRole("region", {
    name: "Task activity",
    exact: true,
  });
  const commentItem = activityRegion
    .locator(".task-comment-item")
    .filter({ hasText: "@Browser owner" });
  await expect(commentItem).toBeVisible();
  await expect(commentItem).toContainText(`@${agentId}`);

  // Edit own comment
  await commentItem.getByRole("button", { name: "Edit", exact: true }).click();
  const editingComment = activityRegion
    .locator(".task-comment-item")
    .filter({ has: page.getByLabel("Edit comment", { exact: true }) });
  await editingComment
    .getByLabel("Edit comment", { exact: true })
    .fill(`Updated comment ${suffix}`);
  await editingComment
    .getByRole("button", { name: "Save comment", exact: true })
    .click();
  const updatedComment = activityRegion
    .locator(".task-comment-item")
    .filter({ hasText: `Updated comment ${suffix}` });
  await expect(updatedComment).toBeVisible();
  await expect(updatedComment).toContainText("edited");

  // Delete own comment -> tombstone
  await updatedComment
    .getByRole("button", { name: "Delete", exact: true })
    .click();
  await expect(
    activityRegion
      .locator(".task-comment-item")
      .filter({ hasText: "Comment deleted" }),
  ).toBeVisible();

  // Post a second comment mentioning Browser owner & @agent to verify notifications remain active
  await composer.click();
  await composer.pressSequentially("Notify @Browser", { delay: 10 });
  await mentionMenu
    .getByRole("option", { name: /Browser owner/ })
    .click();
  await composer.pressSequentially(`& @agent:${agentSlug.slice(0, 6)}`, {
    delay: 10,
  });
  await mentionMenu
    .getByRole("option", { name: new RegExp(`@${agentId}`) })
    .click();
  await page.getByRole("button", { name: "Comment", exact: true }).click();
  await expect(
    activityRegion
      .locator(".task-comment-item")
      .filter({ hasText: "Notify @Browser owner" }),
  ).toBeVisible();

  // Stream filter (Comments / Activity / All)
  await activityRegion.getByRole("button", { name: "Activity", exact: true }).click();
  await expect(activityRegion).toContainText("Created");
  await expect(activityRegion.locator(".task-comment-item")).toHaveCount(0);
  await activityRegion.getByRole("button", { name: "Comments", exact: true }).click();
  await expect(activityRegion.locator(".task-comment-item")).toHaveCount(2);
  await activityRegion.getByRole("button", { name: "All", exact: true }).click();

  // Live GitHub PR pills via webhook + SSE invalidation
  const prPayload = (fields: object, actionKind = "opened") => ({
    action: actionKind,
    repository: { name: repoName, owner: { login: "example-org" } },
    pull_request: {
      number: 42,
      title: "Add Linear canvas PR pill",
      body: `Implements task:${task.id}`,
      state: "open",
      merged: false,
      draft: false,
      user: { login: "octo-dev" },
      html_url: `https://github.com/example-org/${repoName}/pull/42`,
      head: { ref: clipboardText, sha },
      requested_reviewers: [],
      created_at: "2026-10-31T08:00:00Z",
      updated_at: "2026-10-31T08:00:00Z",
      ...fields,
    },
  });
  await deliverGitHubWebhook(page, "pull_request", prPayload({}));
  const ghRegion = page.getByRole("region", { name: "GitHub", exact: true });
  await expect(
    // The row's name also carries the repository and the state.
    ghRegion.getByRole("button", { name: "#42 Add Linear canvas PR pill" }),
  ).toBeVisible({ timeout: 10_000 });
  await expect(ghRegion).toContainText(`example-org/${repoName}`);
  await expect(ghRegion).toContainText("Open");

  await deliverGitHubWebhook(
    page,
    "pull_request",
    prPayload(
      {
        state: "closed",
        merged: true,
        merged_at: "2026-10-31T09:00:00Z",
        closed_at: "2026-10-31T09:00:00Z",
        updated_at: "2026-10-31T09:00:00Z",
      },
      "closed",
    ),
  );
  await expect(ghRegion).toContainText("Merged", { timeout: 10_000 });

  // Verify Browser owner received both comment-mention and agent-mention notifications
  const verifyCtx = await context.browser()!.newContext({
    baseURL: fixture.origin,
  });
  const verifyPage = await verifyCtx.newPage();
  try {
    await login(verifyPage, fixture.ownerEmail);
    const notifications = await action<{
      rows: Array<{ source: string; kind: string; title: string }>;
    }>(verifyPage, "workspace.notification.list", { limit: 50 });
    expect(
      notifications.rows.some(
        (n) =>
          n.source === "projects" &&
          n.kind === "comment-mention" &&
          n.title.includes(task.identifier),
      ),
    ).toBe(true);
    expect(
      notifications.rows.some(
        (n) =>
          n.source === "projects" &&
          n.kind === "agent-mention" &&
          n.title.includes(task.identifier),
      ),
    ).toBe(true);
  } finally {
    await verifyCtx.close();
  }

  expect(errors).toEqual([]);
});

test("Inline row popovers, floating bulk bar, and global C quick-create with Create more work end-to-end", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await login(page);
  await completeAnyActiveCycles(page);

  const suffix = randomUUID().slice(0, 6);
  const project = await action<{ id: string; name: string }>(
    page,
    "projects.project.create",
    { name: `Inline Project ${suffix}` },
  );
  const label = await action<{ id: string; name: string }>(
    page,
    "projects.label.create",
    { name: `InlineTag-${suffix}`, color: "green" },
  );
  const cycle = await action<{ id: string; name: string }>(
    page,
    "projects.cycle.create",
    {
      name: `Inline Cycle ${suffix}`,
      startDate: "2027-04-01",
      endDate: "2027-04-14",
      status: "active",
    },
  );
  const task1 = await action<{ id: string; title: string }>(
    page,
    "projects.task.create",
    { projectId: project.id, title: `Row one ${suffix}` },
  );
  const task2 = await action<{ id: string; title: string }>(
    page,
    "projects.task.create",
    { projectId: project.id, title: `Row two ${suffix}` },
  );

  await page.goto(`/projects?projectId=${project.id}`);
  await page.getByRole("button", { name: "List", exact: true }).click();

  const row1 = page.locator(".issue-row").filter({ hasText: task1.title });
  await expect(row1).toBeVisible();

  // Inline Priority popover
  await row1.getByRole("button", { name: /^Priority:/ }).click();
  await page
    .getByRole("dialog", { name: `Priority for ${task1.title}`, exact: true })
    .getByRole("button", { name: /High/ })
    .click();
  await expect(
    page.getByRole("status").filter({ hasText: "set to High" }),
  ).toBeVisible();

  // Inline Status popover
  await row1.getByRole("button", { name: /^Status:/ }).click();
  await page
    .getByRole("dialog", { name: `Status for ${task1.title}`, exact: true })
    .getByRole("button", { name: "In progress", exact: true })
    .click();
  await expect(
    page.getByRole("status").filter({ hasText: "set to In progress" }),
  ).toBeVisible();

  // Inline Labels popover
  await row1
    .getByRole("button", { name: "Edit labels", exact: true })
    .click();
  const labelPopover = page.getByRole("dialog", {
    name: `Labels for ${task1.title}`,
    exact: true,
  });
  await labelPopover.getByLabel(label.name, { exact: true }).check();
  await labelPopover.getByRole("button", { name: "Done", exact: true }).click();
  await expect(row1).toContainText(label.name);

  // Inline Cycle popover
  await row1.getByRole("button", { name: "Cycle", exact: true }).click();
  await page
    .getByRole("dialog", { name: `Cycle for ${task1.title}`, exact: true })
    .getByRole("button", { name: new RegExp(cycle.name) })
    .click();
  await expect(row1).toContainText(cycle.name);

  // Inline Assignee Combobox
  await row1.getByRole("button", { name: /^Assignee:/ }).click();
  await page
    .getByRole("dialog", { name: `Assignee for ${task1.title}`, exact: true })
    .getByRole("option", { name: "Browser editor", exact: true })
    .click();
  await expect(row1).toContainText("Browser editor");

  // Multi-select checkboxes + the selection bar above the list
  await page
    .getByRole("checkbox", { name: `Select task: ${task1.title}`, exact: true })
    .check();
  await page
    .getByRole("checkbox", { name: `Select task: ${task2.title}`, exact: true })
    .check();
  const bulkBar = page.getByRole("group", {
    name: "Selected tasks",
    exact: true,
  });
  await expect(bulkBar).toBeVisible();
  await expect(bulkBar).toContainText("2 selected");

  await bulkBar.getByRole("button", { name: "Priority", exact: true }).click();
  await page
    .getByRole("dialog", { name: "Bulk priority", exact: true })
    .getByRole("button", { name: /Urgent/ })
    .click();
  await expect(
    page.getByRole("status").filter({ hasText: "2 tasks set to Urgent" }),
  ).toBeVisible();

  await bulkBar.getByRole("button", { name: "Status", exact: true }).click();
  await page
    .getByRole("dialog", { name: "Bulk status", exact: true })
    .getByRole("button", { name: "In review", exact: true })
    .click();
  await expect(
    page.getByRole("status").filter({ hasText: "2 tasks moved to In review" }),
  ).toBeVisible();

  await bulkBar
    .getByRole("button", { name: "Clear task selection", exact: true })
    .click();
  await expect(bulkBar).toHaveCount(0);

  // Global C shortcut from Home -> navigates to /projects?quickCreate=1 and opens Quick Create with "Create more"
  await page.goto("/");
  await expect(
    page.getByRole("heading", { name: "Current work" }),
  ).toBeVisible();
  await page.locator("body").click({ position: { x: 5, y: 5 } });
  await page.keyboard.press("c");

  const quickDialog = page.getByRole("dialog", {
    name: "New task",
    exact: true,
  });
  await expect(quickDialog).toBeVisible({ timeout: 10_000 });
  await expect(page).toHaveURL(/\/projects/);

  // Ensure project dropdown has resolved before filling
  const saveBtn = quickDialog.getByRole("button", {
    name: "Create task",
    exact: true,
  });
  await expect(saveBtn).toBeEnabled();
  await quickDialog.getByLabel("Project", { exact: true }).selectOption(project.id);
  await quickDialog.getByLabel("Priority", { exact: true }).selectOption("high");
  await quickDialog.getByLabel("Create more", { exact: true }).check();
  await quickDialog
    .getByLabel("Task title", { exact: true })
    .fill(`Quick one ${suffix}`);
  await quickDialog
    .getByLabel("Description", { exact: true })
    .fill("First quick create item");
  await saveBtn.click();

  await expect(quickDialog.getByRole("status")).toContainText("Created ");
  await expect(quickDialog).toBeVisible();
  await expect(quickDialog.getByLabel("Task title", { exact: true })).toHaveValue(
    "",
  );
  await expect(
    quickDialog.getByLabel("Description", { exact: true }),
  ).toHaveValue("");
  await expect(quickDialog.getByLabel("Priority", { exact: true })).toHaveValue(
    "high",
  );

  await quickDialog
    .getByLabel("Task title", { exact: true })
    .fill(`Quick two ${suffix}`);
  await saveBtn.click();
  await expect(quickDialog.getByRole("status")).toContainText("Created ");
  await quickDialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(quickDialog).toBeHidden();

  const searchRes = await action<{ rows: Array<{ title: string }> }>(
    page,
    "projects.task.search",
    {
      projectId: project.id,
      query: `Quick `,
      includeCompleted: true,
      limit: 50,
      today: "2027-01-01",
    },
  );
  const titles = searchRes.rows.map((r) => r.title);
  expect(titles).toContain(`Quick one ${suffix}`);
  expect(titles).toContain(`Quick two ${suffix}`);

  expect(errors).toEqual([]);
});

test("visual QA captures Linear sidebar/list, Triage, Cycles, and Full-Page Issue Canvas in light/dark desktop and mobile viewports", async ({
  page,
}, testInfo) => {
  const visualQaDir =
    process.env["VISUAL_QA_DIR"]?.trim() || testInfo.outputPath("visual-qa");
  mkdirSync(visualQaDir, { recursive: true });

  await login(page, fixture.ownerEmail);
  await completeAnyActiveCycles(page);

  const suffix = randomUUID().slice(0, 6);
  const project = await action<{ id: string; name: string }>(
    page,
    "projects.project.create",
    { name: `Design System ${suffix}` },
  );
  const label = await action<{ id: string; name: string }>(
    page,
    "projects.label.create",
    { name: `UI-${suffix}`, color: "purple" },
  );
  const cycle = await action<{ id: string; name: string }>(
    page,
    "projects.cycle.create",
    {
      name: `Cycle Q2 ${suffix}`,
      startDate: "2027-05-01",
      endDate: "2027-05-14",
      status: "active",
    },
  );
  const milestone = await action<{ id: string; name: string }>(
    page,
    "projects.milestone.create",
    {
      projectId: project.id,
      name: `Milestone v2 ${suffix}`,
      targetDate: "2027-05-20",
      status: "active",
    },
  );
  const task = await action<{ id: string; title: string }>(
    page,
    "projects.task.create",
    {
      projectId: project.id,
      title: `Linear issue canvas polish ${suffix}`,
      description:
        "Ensure sticky property rail, Tiptap markdown editor, and PR pills have crisp contrast in light and dark mode.",
      priority: "high",
      status: "in_progress",
      cycleId: cycle.id,
      milestoneId: milestone.id,
      labelIds: [label.id],
      estimate: 3,
      dueDate: "2027-05-10",
    },
  );
  await action(page, "projects.task.create", {
    projectId: project.id,
    parentId: task.id,
    title: `Verify dark mode borders ${suffix}`,
    status: "done",
  });
  await action(page, "projects.task.create", {
    projectId: project.id,
    title: `Incoming customer bug report ${suffix}`,
    description: "Needs triage prioritization",
    priority: "urgent",
    triageState: "pending",
  });
  await action(page, "projects.comment.create", {
    taskId: task.id,
    body: "Checked spacing across desktop and mobile viewports.",
  });

  // 1. Projects Workspace + Linear Sidebar + List
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/projects?projectId=${project.id}`);
  await page.getByRole("button", { name: "List", exact: true }).click();
  await expect(
    page.getByRole("button", { name: task.title, exact: true }),
  ).toBeVisible();

  await setTheme(page, "light");
  await page.screenshot({
    path: path.join(visualQaDir, "projects-workspace-light-desktop.png"),
  });

  await setTheme(page, "dark");
  await page.screenshot({
    path: path.join(visualQaDir, "projects-workspace-dark-desktop.png"),
  });

  await page.setViewportSize({ width: 390, height: 844 });
  await page
    .getByRole("button", { name: "Collapse sidebar", exact: true })
    .click();
  await assertNoHorizontalOverflow(page);
  await page.screenshot({
    path: path.join(visualQaDir, "projects-workspace-dark-mobile.png"),
  });

  // 2. Triage & Cycles
  await page.setViewportSize({ width: 1440, height: 900 });
  await page
    .getByRole("button", { name: "Toggle sidebar", exact: true })
    .click();
  const sidebar = page.getByRole("navigation", {
    name: "Project views",
    exact: true,
  });
  await sidebar.getByRole("button", { name: /^Triage( \d+)?$/ }).click();
  await expect(
    page.getByRole("button", {
      name: `Incoming customer bug report ${suffix}`,
      exact: true,
    }),
  ).toBeVisible();
  await setTheme(page, "light");
  await page.screenshot({
    path: path.join(visualQaDir, "triage-light-desktop.png"),
  });

  await sidebar.getByRole("button", { name: "Cycles", exact: true }).click();
  await expect(
    page
      .getByRole("table", { name: "Cycles", exact: true })
      .locator("tbody tr")
      .filter({ hasText: cycle.name }),
  ).toBeVisible();
  await setTheme(page, "dark");
  await page.screenshot({
    path: path.join(visualQaDir, "cycles-dark-desktop.png"),
  });

  await page.setViewportSize({ width: 390, height: 844 });
  await page
    .getByRole("button", { name: "Collapse sidebar", exact: true })
    .click();
  await setTheme(page, "light");
  await assertNoHorizontalOverflow(page);
  await page.screenshot({
    path: path.join(visualQaDir, "cycles-light-mobile.png"),
  });

  // 3. Full-page Issue Canvas
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/projects/task/${task.id}`);
  await expect(page.getByLabel("Task title", { exact: true })).toHaveValue(
    task.title,
  );
  await setTheme(page, "light");
  await page.screenshot({
    path: path.join(visualQaDir, "issue-canvas-full-light-desktop.png"),
  });

  await setTheme(page, "dark");
  await page.screenshot({
    path: path.join(visualQaDir, "issue-canvas-full-dark-desktop.png"),
  });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await expect(page.getByLabel("Task title", { exact: true })).toHaveValue(
    task.title,
  );
  await setTheme(page, "light");
  await assertNoHorizontalOverflow(page);
  await page.screenshot({
    path: path.join(visualQaDir, "issue-canvas-full-light-mobile.png"),
  });
});
