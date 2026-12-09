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
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()).result;
}
async function search(page: Page, query: string) {
  await page
    .getByRole("button", { name: "Search workspace", exact: true })
    .click();
  const panel = page.getByRole("dialog", {
    name: "Search workspace",
    exact: true,
  });
  await panel
    .getByLabel("Search workspace records", { exact: true })
    .fill(query);
  return panel;
}

test("workspace search pages through module queries and opens task, ticket and document records without losing context", async ({
  page,
}) => {
  await login(page);
  const prefix = `Archive ${randomUUID().slice(0, 8)}`;
  await action(page, "projects.project.create", {
    name: `${prefix} delivery`,
    tasks: Array.from({ length: 37 }, (_, index) => ({
      title: `${prefix} task ${String(index).padStart(2, "0")}`,
      dueDate: "2026-12-01",
    })),
  });
  const ticket = await action(page, "support.ticket.create", {
    subject: `${prefix} ticket`,
    description: "Review this support issue",
  });
  const space = await action(page, "documents.space.create", {
    name: `${prefix} knowledge`,
    visibility: "workspace",
  });
  const doc = await action(page, "documents.document.create", {
    spaceId: space.id,
    title: `${prefix} brief`,
    body: "# Durable decisions\n\n- [ ] Review handoff\n\nA saved document.",
  });
  await page
    .getByLabel("Search all tasks", { exact: true })
    .fill("preserved home filter");
  const panel = await search(page, prefix);
  const tasks = panel.getByRole("region", {
    name: "Tasks results",
    exact: true,
  });
  await expect(tasks.locator(".workspace-search-result")).toHaveCount(20);
  await expect(
    panel
      .getByRole("region", { name: "Tickets results" })
      .locator(".workspace-search-result"),
  ).toHaveCount(1);
  await expect(
    panel
      .getByRole("region", { name: "Documents results" })
      .locator(".workspace-search-result"),
  ).toHaveCount(1);
  await tasks.getByRole("button", { name: "More tasks", exact: true }).click();
  await expect(tasks.locator(".workspace-search-result")).toHaveCount(37);
  await expect(
    tasks.getByRole("button", { name: "More tasks", exact: true }),
  ).toHaveCount(0);
  await panel
    .getByLabel("Search in", { exact: true })
    .selectOption("documents.documents");
  await expect(
    panel.getByRole("region", { name: "Tasks results", exact: true }),
  ).toHaveCount(0);
  await expect(panel.getByText(doc.title, { exact: true })).toBeVisible();
  await page.screenshot({
    path: test.info().outputPath("owneverything-workspace-search-desktop.png"),
  });
  await panel.getByText(doc.title, { exact: true }).click();
  const document = page.getByRole("dialog", {
    name: "Document",
    exact: true,
  });
  await expect(
    document.getByRole("heading", { name: doc.title, exact: true }),
  ).toBeVisible();
  await expect(
    document.getByText("Durable decisions", { exact: true }),
  ).toBeVisible();
  await expect(document.getByRole("checkbox")).toBeDisabled();
  await expect(document.getByRole("checkbox")).not.toBeChecked();
  expect(
    (await action(page, "documents.document.get", { id: doc.id })).version,
  ).toBe(doc.version);
  await expect(
    document.getByRole("link", { name: "Open in Documents", exact: true }),
  ).toHaveAttribute("href", `/documents?documentId=${doc.id}`);
  await page.getByRole("button", { name: "Close record panel" }).click();
  await expect(
    page.getByLabel("Search all tasks", { exact: true }),
  ).toHaveValue("preserved home filter");
  await page
    .getByRole("button", { name: "Search workspace", exact: true })
    .click();
  await panel
    .getByLabel("Search in", { exact: true })
    .selectOption("support.tickets");
  await panel.getByText(ticket.subject, { exact: true }).click();
  await expect(
    page.getByRole("dialog", { name: "Ticket", exact: true }),
  ).toContainText(ticket.subject);
  await page.getByRole("button", { name: "Close record panel" }).click();
  await page
    .getByRole("button", { name: "Search workspace", exact: true })
    .click();
  await panel
    .getByLabel("Search in", { exact: true })
    .selectOption("projects.tasks");
  const firstTitle = await panel
    .locator(".workspace-search-result strong")
    .first()
    .innerText();
  await panel.locator(".workspace-search-result").first().click();
  await expect(
    page
      .getByRole("dialog", { name: "Task", exact: true })
      .getByLabel("Task title", { exact: true }),
  ).toHaveValue(firstTitle);
});

test("workspace search excludes private documents until explicitly shared and revocation removes results and record access", async ({
  page,
  browser,
}) => {
  await login(page, fixture.ownerEmail);
  const prefix = `Private ${randomUUID().slice(0, 8)}`;
  let space = await action(page, "documents.space.create", {
    name: prefix,
    visibility: "private",
  });
  const doc = await action(page, "documents.document.create", {
    spaceId: space.id,
    title: `${prefix} plan`,
    body: "PrivateSearchNeedle",
  });
  const reader = await browser.newPage({ baseURL: fixture.origin });
  try {
    await login(reader);
    const panel = await search(reader, prefix);
    const results = panel.getByRole("region", {
      name: "Documents results",
      exact: true,
    });
    // Nothing matches in any source, so the palette says so once and lists no source.
    await expect(panel.locator(".workspace-search-empty")).toContainText(
      `No results for “${prefix}”`,
    );
    await expect(results).toHaveCount(0);
    const members = await action(page, "workspace.member.list", { limit: 100 });
    const editor = members.find(
      (member: { name: string }) => member.name === "Browser editor",
    );
    space = await action(page, "documents.space.share", {
      id: space.id,
      userId: editor.id,
      role: "viewer",
      expectedVersion: space.version,
    });
    await panel
      .getByLabel("Search workspace records", { exact: true })
      .fill("PrivateSearchNeedle");
    await expect(results.getByText(doc.title, { exact: true })).toBeVisible();
    await action(page, "documents.space.share", {
      id: space.id,
      userId: editor.id,
      role: null,
      expectedVersion: space.version,
    });
    await panel
      .getByLabel("Search workspace records", { exact: true })
      .fill(prefix);
    // Nothing matches in any source, so the palette says so once and lists no source.
    await expect(panel.locator(".workspace-search-empty")).toContainText(
      `No results for “${prefix}”`,
    );
    await expect(results).toHaveCount(0);
    await reader.goto(
      `/?recordModule=documents&recordType=document&recordId=${doc.id}`,
    );
    await expect(
      reader
        .getByRole("dialog", { name: "Document", exact: true })
        .getByRole("alert"),
    ).toContainText("unavailable");
    await expect(reader.getByText(doc.title, { exact: true })).toHaveCount(0);
  } finally {
    await reader.close();
  }
});

test("search keyboard entry, partial failures and stale responses remain usable on mobile", async ({
  page,
}) => {
  await login(page);
  const prefix = `Search race ${randomUUID().slice(0, 8)}`;
  await action(page, "projects.project.create", {
    name: "Search race project",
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
    if (body.action === "documents.document.search") {
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error: "Search temporarily unavailable" }),
      });
    } else if (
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
    await page.keyboard.press("ControlOrMeta+Shift+k");
    const panel = page.getByRole("dialog", {
      name: "Search workspace",
      exact: true,
    });
    const input = panel.getByLabel("Search workspace records", { exact: true });
    await expect(input).toBeFocused();
    await input.fill(`${prefix} first`);
    await started;
    await input.fill(`${prefix} second`);
    await expect(
      panel.getByText(`${prefix} second`, { exact: true }),
    ).toBeVisible();
    await expect(panel.getByRole("alert")).toContainText(
      "Unable to search documents",
    );
    release();
    await expect(
      panel.getByText(`${prefix} first`, { exact: true }),
    ).toHaveCount(0);
    await expect(
      panel.getByText(`${prefix} second`, { exact: true }),
    ).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(panel).toBeInViewport();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    await page.screenshot({
      path: test.info().outputPath("owneverything-workspace-search-mobile.png"),
    });
    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Search workspace", exact: true }),
    ).toBeFocused();
  } finally {
    release();
    await page.unrouteAll({ behavior: "wait" });
  }
});

test("inspecting a search result preserves an unsaved document without a leave-page prompt", async ({
  page,
}) => {
  await login(page);
  const prefix = `Context ${randomUUID().slice(0, 8)}`;
  await action(page, "projects.project.create", {
    name: `${prefix} project`,
    tasks: [{ title: `${prefix} task` }],
  });
  const space = await action(page, "documents.space.create", {
    name: prefix,
    visibility: "workspace",
  });
  const doc = await action(page, "documents.document.create", {
    spaceId: space.id,
    title: `${prefix} document`,
    body: "Original saved content",
  });
  await page.goto(`/documents?documentId=${doc.id}`);
  const content = page.getByRole("textbox", {
    name: "Document content",
    exact: true,
  });
  await content.fill("Unsaved context stays here");
  await expect(
    page.getByText("Unsaved changes", { exact: true }),
  ).toBeVisible();
  const prompts: string[] = [];
  page.on("dialog", async (dialog) => {
    prompts.push(dialog.message());
    await dialog.dismiss();
  });
  const panel = await search(page, `${prefix} task`);
  await panel.getByText(`${prefix} task`, { exact: true }).click();
  await expect(
    page.getByRole("dialog", { name: "Task", exact: true }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Close record panel", exact: true })
    .click();
  await expect(content).toHaveText("Unsaved context stays here");
  expect(prompts).toEqual([]);
  expect(
    (await action(page, "documents.document.get", { id: doc.id })).body,
  ).toBe("Original saved content");
});
