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

async function action(page: Page, name: string, input: unknown) {
  const response = await page.request.post("/api/actions", {
    headers: { origin: fixture.origin },
    data: { action: name, input, idempotencyKey: randomUUID() },
  });
  expect(response.ok()).toBe(true);
  return (await response.json()).result;
}

test("task panel preserves form state through expansion, restores its list, and supports history and direct links", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await login(page);
  const name = `Panel project ${randomUUID().slice(0, 8)}`;
  const project = await action(page, "projects.project.create", { name });
  const task = await action(page, "projects.task.create", {
    projectId: project.id,
    title: "Review panel behavior",
  });
  await page.goto(`/projects?projectId=${project.id}`);
  await page.getByRole("button", { name: "List", exact: true }).click();
  await page.getByLabel("Search tasks").fill("Review panel");
  const opener = page.getByRole("button", {
    name: "Review panel behavior",
    exact: true,
  });
  await opener.click();
  const panel = page.getByRole("dialog", { name: "Task details", exact: true });
  await expect(panel).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`recordId=${task.id}`));
  await panel
    .getByLabel("Task title", { exact: true })
    .fill("Review panel behavior updated");
  await page.getByRole("button", { name: "Expand record panel" }).click();
  await expect(panel).toHaveClass(/expanded/);
  await expect(panel.getByLabel("Task title", { exact: true })).toHaveValue(
    "Review panel behavior updated",
  );
  await page.getByRole("button", { name: "Collapse record panel" }).click();
  await panel.getByRole("button", { name: "Save task", exact: true }).click();
  await expect(panel.getByRole("status")).toHaveText("Task saved.");
  const address = page.url();
  await page.keyboard.press("Escape");
  await expect(panel).not.toBeVisible();
  await expect(page.getByLabel("Search tasks")).toHaveValue("Review panel");
  await expect(
    page.getByRole("button", { name: "List", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(
    page.getByRole("button", {
      name: "Review panel behavior updated",
      exact: true,
    }),
  ).toBeVisible();
  await page.goForward();
  await expect(panel).toBeVisible();
  await page.goBack();
  await expect(panel).not.toBeVisible();
  await page.goto(address);
  await expect(panel.getByLabel("Task title", { exact: true })).toHaveValue(
    "Review panel behavior updated",
  );
  await page.getByRole("button", { name: "Close record panel" }).click();
  // Closing removes only the record location; the project and its list view stay.
  await expect(page).toHaveURL(new RegExp(`projectId=${project.id}(&|$)`));
  expect(page.url()).not.toContain("recordId=");
  expect(errors).toEqual([]);
});

test("Support opens linked project and task contributions without leaving its page", async ({
  page,
}) => {
  await login(page);
  const project = await action(page, "projects.project.create", {
    name: `Connected project ${randomUUID().slice(0, 8)}`,
  });
  const task = await action(page, "projects.task.create", {
    projectId: project.id,
    title: "Resolve the support handoff",
  });
  const ticket = await action(page, "support.ticket.create", {
    subject: `Handoff ${randomUUID().slice(0, 8)}`,
    projectId: project.id,
  });
  await page.goto("/support");
  await page.getByLabel("Search tickets").fill(ticket.subject);
  await page
    .locator(".support-ticket-row")
    .filter({ hasText: ticket.subject })
    .click();
  await expect(
    page.getByRole("dialog", { name: "Ticket details", exact: true }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: `Open project: ${project.name}`, exact: true })
    .click();
  await expect(
    page.getByRole("dialog", { name: "Project details", exact: true }),
  ).toBeVisible();
  await page.getByRole("button").filter({ hasText: task.title }).click();
  await expect(
    page.getByRole("dialog", { name: "Task details", exact: true }),
  ).toBeVisible();
  await expect(page.getByLabel("Task title", { exact: true })).toHaveValue(
    task.title,
  );
  expect(new URL(page.url()).pathname).toBe("/support");
  await page.getByRole("button", { name: "Close record panel" }).click();
  await expect(page.getByLabel("Search tickets")).toHaveValue(ticket.subject);
  await expect(
    page.locator(".support-ticket-row").filter({ hasText: ticket.subject }),
  ).toBeFocused();
});

test("invalid, disabled and unavailable record addresses recover without exposing record content", async ({
  page,
}) => {
  await login(page, fixture.viewerEmail);
  for (const query of [
    "recordId=partial",
    "recordModule=missing&recordType=note&recordId=42",
  ]) {
    await page.goto(`/support?${query}`);
    await expect(
      page.getByRole("heading", { name: "This record view is unavailable." }),
    ).toBeVisible();
    await page
      .getByRole("button", { name: "Return to workspace", exact: true })
      .click();
    await expect(page.getByRole("dialog")).not.toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Support", exact: true }),
    ).toBeVisible();
  }
  await page.goto(
    `/projects?recordModule=projects&recordType=task&recordId=${randomUUID()}`,
  );
  await expect(
    page.getByText("This task is unavailable or you no longer have access."),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Save task", exact: true }),
  ).toHaveCount(0);
});

test("task conflicts preserve a draft and viewers cannot edit a directly linked record", async ({
  page,
  browser,
}) => {
  await login(page);
  const project = await action(page, "projects.project.create", {
    name: "Versioned panel",
  });
  const task = await action(page, "projects.task.create", {
    projectId: project.id,
    title: "Initial task",
  });
  const address = `/projects?recordModule=projects&recordType=task&recordId=${task.id}`;
  await page.goto(address);
  const panel = page.getByRole("dialog", { name: "Task details", exact: true });
  await panel.getByLabel("Task title", { exact: true }).fill("Keep my draft");
  await action(page, "projects.task.update", {
    id: task.id,
    expectedVersion: 1,
    title: "Concurrent edit",
  });
  await panel.getByRole("button", { name: "Save task", exact: true }).click();
  await expect(panel.getByRole("alert")).toContainText("refresh");
  await expect(panel.getByLabel("Task title", { exact: true })).toHaveValue(
    "Keep my draft",
  );
  await panel
    .getByRole("button", { name: "Reload latest task", exact: true })
    .click();
  await panel.getByRole("button", { name: "Discard changes", exact: true }).click();
  await expect(panel.getByLabel("Task title", { exact: true })).toHaveValue(
    "Concurrent edit",
  );

  const viewer = await browser.newPage({ baseURL: fixture.origin });
  try {
    await login(viewer, fixture.viewerEmail);
    await viewer.goto(address);
    const readonlyPanel = viewer.getByRole("dialog", {
      name: "Task details",
      exact: true,
    });
    await expect(
      readonlyPanel.getByLabel("Task title", { exact: true }),
    ).toHaveValue("Concurrent edit");
    await expect(
      readonlyPanel.getByLabel("Task title", { exact: true }),
    ).toBeDisabled();
    await expect(
      readonlyPanel.getByRole("button", { name: "Save task", exact: true }),
    ).toHaveCount(0);
  } finally {
    await viewer.close();
  }
});
