import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { createDb, coreSchema } from "@owneverything/core";
import { authFixture as fixture } from "./auth-fixture.ts";
import { resetAuthTestState } from "./test-helpers.ts";

test.beforeEach(async () => {
  await resetAuthTestState(["crm", "support", "messaging"]);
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
async function taskPanel(page: Page) {
  const project = await action(page, "projects.project.create", {
    name: "Draft protection",
  });
  const task = await action(page, "projects.task.create", {
    projectId: project.id,
    title: `Original ${randomUUID().slice(0, 8)}`,
  });
  await page.goto(`/projects?projectId=${project.id}`);
  await page.getByRole("button", { name: "List", exact: true }).click();
  await page.getByRole("button", { name: task.title, exact: true }).click();
  const panel = page.getByRole("dialog", { name: "Task details", exact: true });
  await expect(panel.getByLabel("Task title", { exact: true })).toHaveValue(
    task.title,
  );
  return { task, panel };
}

test("record drafts survive expansion, Escape and browser back until explicitly discarded", async ({
  page,
}) => {
  await login(page);
  const { task, panel } = await taskPanel(page);
  const input = panel.getByLabel("Task title", { exact: true });
  await input.fill("Keep this unfinished thought");
  await panel.getByRole("button", { name: "Expand record panel" }).click();
  await expect(panel).toHaveClass(/expanded/);
  await expect(
    panel.getByRole("button", { name: "Discard changes" }),
  ).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(panel.getByRole("alert")).toContainText("unsaved changes");
  await panel.getByRole("button", { name: "Keep editing" }).click();
  await expect(input).toHaveValue("Keep this unfinished thought");
  await page.evaluate(() => history.back());
  await expect(
    panel.getByRole("button", { name: "Discard changes" }),
  ).toBeVisible();
  await panel.getByRole("button", { name: "Keep editing" }).click();
  await expect(page).toHaveURL(new RegExp(`recordId=${task.id}`));
  await panel.getByRole("button", { name: "Close record panel" }).click();
  await panel.getByRole("button", { name: "Discard changes" }).click();
  await expect(panel).not.toBeVisible();
  await page.getByRole("button", { name: task.title, exact: true }).click();
  await expect(input).toHaveValue(task.title);
  await input.fill("Saved after confirmation");
  await panel.getByRole("button", { name: "Save task", exact: true }).click();
  await expect(panel.getByText("Task saved.", { exact: true })).toBeVisible();
  await panel.getByRole("button", { name: "Close record panel" }).click();
  await expect(panel).not.toBeVisible();
});

test("record saves block dismissal in flight and failed saves retain their drafts", async ({
  page,
}) => {
  await login(page);
  const { task, panel } = await taskPanel(page);
  await panel.getByLabel("Task title", { exact: true }).fill("Unsaved request");
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  let intercepted!: () => void;
  const started = new Promise<void>((resolve) => {
    intercepted = resolve;
  });
  await page.route("**/api/actions", async (route) => {
    if (route.request().postDataJSON()?.action !== "projects.task.update")
      return route.continue();
    intercepted();
    await waiting;
    await route.fulfill({
      status: 409,
      contentType: "application/json",
      body: JSON.stringify({
        error: "Concurrent change; refresh first",
      }),
    });
  });
  await panel.getByRole("button", { name: "Save task", exact: true }).click();
  await started;
  await panel.getByRole("button", { name: "Close record panel" }).click();
  await expect(panel.getByText(/still being saved/)).toBeVisible();
  await expect(
    panel.getByRole("button", { name: "Discard changes" }),
  ).toHaveCount(0);
  release();
  await expect(panel.getByText(/Concurrent change/)).toBeVisible();
  await panel
    .getByRole("button", { name: "Reload latest task", exact: true })
    .click();
  await panel.getByRole("button", { name: "Keep editing" }).click();
  await expect(panel.getByLabel("Task title", { exact: true })).toHaveValue(
    "Unsaved request",
  );
  await panel
    .getByRole("button", { name: "Reload latest task", exact: true })
    .click();
  await panel.getByRole("button", { name: "Discard changes" }).click();
  await expect(panel.getByLabel("Task title", { exact: true })).toHaveValue(
    task.title,
  );
  await panel.getByRole("button", { name: "Close record panel" }).click();
  await expect(panel).not.toBeVisible();
});

test("a close requested during a save completes once it succeeds", async ({
  page,
}) => {
  await login(page);
  const { task, panel } = await taskPanel(page);
  await panel.getByLabel("Task title", { exact: true }).fill("Saved on close");
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  let intercepted!: () => void;
  const started = new Promise<void>((resolve) => {
    intercepted = resolve;
  });
  await page.route("**/api/actions", async (route) => {
    if (route.request().postDataJSON()?.action !== "projects.task.update")
      return route.continue();
    intercepted();
    await waiting;
    await route.continue();
  });
  await panel.getByRole("button", { name: "Save task", exact: true }).click();
  await started;
  await panel.getByRole("button", { name: "Close record panel" }).click();
  await expect(panel.getByText(/still being saved/)).toBeVisible();
  release();
  // The close was deferred, not dropped: it finishes after the save.
  await expect(panel).not.toBeVisible();
  await expect(page).not.toHaveURL(new RegExp(`recordId=${task.id}`));
  await page.unrouteAll({ behavior: "wait" });
});

test("linked CRM navigation uses the same sidebar confirmation", async ({
  page,
}) => {
  await login(page);
  const company = await action(page, "crm.company.create", {
    name: "Draft customer",
  });
  const contact = await action(page, "crm.contact.create", {
    displayName: "Draft person",
    companyId: company.id,
  });
  await page.goto(
    `/crm?recordModule=crm&recordType=contact&recordId=${contact.id}`,
  );
  const panel = page.getByRole("dialog", {
    name: "Contact details",
    exact: true,
  });
  await panel.getByLabel("Name", { exact: true }).fill("Unsaved person");
  await panel
    .getByRole("button", { name: "Open company record", exact: true })
    .click();
  await panel.getByRole("button", { name: "Keep editing" }).click();
  await expect(panel.getByLabel("Name", { exact: true })).toHaveValue(
    "Unsaved person",
  );
  await panel
    .getByRole("button", { name: "Open company record", exact: true })
    .click();
  await panel.getByRole("button", { name: "Discard changes" }).click();
  await expect(
    page.getByRole("dialog", { name: "Company details", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Close record panel" }).click();
  await expect(page.getByRole("dialog")).not.toBeVisible();
});

test("saving a ticket does not clear an unsaved internal note", async ({
  page,
}) => {
  await login(page);
  const ticket = await action(page, "support.ticket.create", {
    subject: "A ticket with two drafts",
  });
  await page.goto(
    `/support?recordModule=support&recordType=ticket&recordId=${ticket.id}`,
  );
  const panel = page.getByRole("dialog", {
    name: "Ticket details",
    exact: true,
  });
  await panel
    .getByLabel("Subject", { exact: true })
    .fill("Saved ticket subject");
  await panel
    .getByLabel("Add internal note", { exact: true })
    .fill("Keep this separate note");
  await panel
    .getByRole("button", { name: "Save changes", exact: true })
    .click();
  await expect(
    panel.getByRole("heading", { name: "Saved ticket subject", exact: true }),
  ).toBeVisible();
  await panel.getByRole("button", { name: "Close record panel" }).click();
  await panel.getByRole("button", { name: "Keep editing" }).click();
  await expect(
    panel.getByLabel("Add internal note", { exact: true }),
  ).toHaveValue("Keep this separate note");
  await panel.getByRole("button", { name: "Add note", exact: true }).click();
  await expect(
    panel.getByLabel("Add internal note", { exact: true }),
  ).toHaveValue("");
  await panel.getByRole("button", { name: "Close record panel" }).click();
  await expect(panel).not.toBeVisible();
});

test("hidden message reply drafts stay protected and a reload uses the browser warning", async ({
  page,
}) => {
  await login(page);
  const channel = await action(page, "messaging.channel.create", {
    name: `Draft discussion ${randomUUID().slice(0, 8)}`,
    visibility: "workspace",
  });
  const message = await action(page, "messaging.message.send", {
    channelId: channel.id,
    body: "Remember the reply",
  });
  await page.goto(
    `/?recordModule=messaging&recordType=message&recordId=${message.id}`,
  );
  const panel = page.getByRole("dialog", {
    name: "Message details",
    exact: true,
  });
  await panel.getByRole("button", { name: "Open thread", exact: true }).click();
  await panel.getByLabel("Reply", { exact: true }).fill("A reply in progress");
  await panel.getByRole("button", { name: "Hide thread", exact: true }).click();
  await panel.getByRole("button", { name: "Close record panel" }).click();
  await panel.getByRole("button", { name: "Keep editing" }).click();
  await panel.getByRole("button", { name: "Open thread", exact: true }).click();
  await expect(panel.getByLabel("Reply", { exact: true })).toHaveValue(
    "A reply in progress",
  );
  const warning = page.waitForEvent("dialog");
  await page.evaluate(() => {
    setTimeout(() => location.reload(), 0);
  });
  const browserPrompt = await warning;
  expect(browserPrompt.type()).toBe("beforeunload");
  await browserPrompt.dismiss();
  await expect(panel.getByLabel("Reply", { exact: true })).toHaveValue(
    "A reply in progress",
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await panel.getByRole("button", { name: "Close record panel" }).click();
  await page.screenshot({
    path: test.info().outputPath("owneverything-record-draft-mobile.png"),
  });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    390,
  );
  await panel.getByRole("button", { name: "Discard changes" }).click();
  await expect(panel).not.toBeVisible();
});
