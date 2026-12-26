import { assertDisposableDatabase } from "@owneverything/testing";
import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { resetAuthTestState } from "./test-helpers.ts";
import { authFixture as fixture } from "./auth-fixture.ts";

async function login(page: Page, email: string) {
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

test("an invited Editor reads the brief and decision, edits a shared task, cannot read private docs", async ({
  page,
  browser,
}) => {
  test.setTimeout(60_000);
  expect(new URL(fixture.origin).hostname).toBe("127.0.0.1");
  assertDisposableDatabase(process.env["DATABASE_URL"] ?? "");
  await resetAuthTestState();
  await login(page, fixture.ownerEmail);
  const name = "Handoff" + randomUUID().slice(0, 8);
  const project = await action(page, "projects.project.create", { name });
  const task = await action(page, "projects.task.create", {
    projectId: project.id,
    title: "Prepare client deck",
  });
  const shared = await action(page, "documents.space.create", {
    name,
    visibility: "workspace",
  });
  const hidden = await action(page, "documents.space.create", {
    name: name + " Finance",
    visibility: "private",
  });
  const brief = name + " brief";
  const title = name + " deadline";
  await action(page, "documents.document.create", {
    spaceId: shared.id,
    title: brief,
    body: "Include two mockups",
    projectId: project.id,
  });
  const secret = await action(page, "documents.document.create", {
    spaceId: hidden.id,
    title: name + " margin",
    body: "Confidential fee",
  });
  await action(page, "memory.entry.create", {
    kind: "decision",
    title,
    body: "Deliver Friday",
    scopeKind: "project",
    scopeId: project.id,
    scopeLabel: name,
  });
  await page.goto("/team");
  const email = `invited-${randomUUID()}@example.test`;
  await page
    .getByRole("button", { name: "Invite teammate", exact: true })
    .click();
  const invite = page.getByRole("dialog", { name: "Invite teammate" });
  await invite.getByLabel("Email", { exact: true }).fill(email);
  await invite
    .getByRole("combobox", { name: "Role", exact: true })
    .selectOption("editor");
  await invite
    .getByRole("button", { name: "Create invitation", exact: true })
    .click();
  const link = invite.getByLabel("Invitation link", { exact: true });
  await expect(link).toHaveValue(/\/invite#/);
  const url = await link.inputValue();
  const context = await browser.newContext({ baseURL: fixture.origin });
  const guest = await context.newPage();
  try {
    expect(new URL(url).origin).toBe(fixture.origin);
    await guest.goto(url);
    await guest.getByLabel("Invited email", { exact: true }).fill(email);
    await guest
      .getByLabel("Your name", { exact: true })
      .fill("Invited browser teammate");
    await guest
      .getByLabel("Create password", { exact: true })
      .fill(fixture.password);
    await guest
      .getByRole("button", { name: "Accept invitation", exact: true })
      .click();
    await expect(
      guest.getByText("Invitation accepted. Sign in to open your workspace."),
    ).toBeVisible();
    await guest.getByRole("link", { name: "Continue", exact: true }).click();
    await guest.getByLabel("Email", { exact: true }).fill(email);
    await guest.getByLabel("Password", { exact: true }).fill(fixture.password);
    await guest.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(
      guest.getByRole("heading", { name: "Current work" }),
    ).toBeVisible();
    await guest.goto("/team");
    await expect(
      guest.getByText("Only workspace owners can manage team access."),
    ).toBeVisible();

    await guest.goto("/documents");
    await expect(
      guest.getByText(name + " Finance", { exact: false }),
    ).toHaveCount(0);
    await guest
      .getByRole("button", { name: name + " · workspace", exact: true })
      .click();
    await guest.locator(".document-row").filter({ hasText: brief }).click();
    await expect(
      guest.getByRole("textbox", { name: "Document content", exact: true }),
    ).toContainText("Include two mockups");
    const search = (session: Page) =>
      action(session, "documents.document.search", { query: name });
    expect(JSON.stringify(await search(page))).toContain(secret.id);
    const results = JSON.stringify(await search(guest));
    expect(results).toContain(brief);
    expect(results).not.toContain(secret.id);
    const denied = await guest.request.post("/api/actions", {
      headers: { origin: fixture.origin },
      data: {
        action: "documents.document.get",
        input: { id: secret.id },
        idempotencyKey: randomUUID(),
      },
    });
    expect([403, 404]).toContain(denied.status());
    expect(await denied.text()).not.toContain("Confidential fee");
    await guest.goto("/memory");
    await guest.getByRole("searchbox", { name: "Search memory" }).fill(name);
    await guest.getByRole("button", { name: title, exact: true }).click();
    await expect(
      guest
        .getByRole("dialog", { name: "Knowledge entry" })
        .getByLabel("Content", { exact: true }),
    ).toHaveValue("Deliver Friday");
    const openTask = async (session: Page, name: string) => {
      await session.goto(`/projects?projectId=${project.id}`);
      await session.getByRole("button", { name: "List", exact: true }).click();
      await session.getByRole("button", { name, exact: true }).click();
      await expect(session).toHaveURL(new RegExp(`recordId=${task.id}`));
      return session.getByRole("dialog", { name: "Task", exact: true });
    };
    const updatedTitle = "Deliver two mockups by Friday";
    const editorPanel = await openTask(guest, task.title);
    await editorPanel
      .getByLabel("Task title", { exact: true })
      .fill(updatedTitle);
    await editorPanel
      .getByLabel("Status", { exact: true })
      .selectOption("in_progress");
    await editorPanel
      .getByRole("button", { name: "Save task", exact: true })
      .click();
    await expect(editorPanel.getByRole("status")).toHaveText("Task saved.");
    const ownerPanel = await openTask(page, updatedTitle);
    await expect(ownerPanel.getByLabel("Status", { exact: true })).toHaveValue(
      "in_progress",
    );
    const saved = await action(page, "projects.task.get", { id: task.id });
    // The UI can save the two fields separately.
    expect(saved.version).toBeGreaterThan(task.version);
    expect(saved).toMatchObject({
      id: task.id,
      projectId: project.id,
      status: "in_progress",
      title: updatedTitle,
    });
  } finally {
    await context.close();
  }
});
