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
  await expect(page.getByRole("heading", { name: "Current work" })).toBeVisible();
}
async function action(page: Page, name: string, input: unknown) {
  return page.evaluate(
    async ({ name, input }) => {
      const response = await fetch("/api/actions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: name, input, idempotencyKey: crypto.randomUUID() }),
      });
      const body = await response.json();
      if (!response.ok) throw new Error(JSON.stringify(body));
      return body.result;
    },
    { name, input },
  );
}
async function space(page: Page) {
  const name = `Collaboration ${randomUUID().slice(0, 8)}`;
  const created = await action(page, "documents.space.create", { name, visibility: "workspace" });
  return { name, id: created.id as string };
}
async function openDocument(page: Page, spaceName: string, title: string) {
  await page.goto("/documents");
  await page.getByRole("button", { name: `${spaceName} · workspace`, exact: true }).click();
  await page.locator(".document-row").filter({ hasText: title }).click();
  await expect(page.getByRole("textbox", { name: "Document content", exact: true })).toBeVisible();
}

test("comments: start, reply, edit, delete, resolve with R and reopen, with a mention on Home", async ({
  page,
  browser,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await login(page);
  const { name, id } = await space(page);
  const title = `Review notes ${randomUUID().slice(0, 6)}`;
  await action(page, "documents.document.create", { spaceId: id, title, body: "Draft" });
  await openDocument(page, name, title);

  // ? shows the shortcut help; C opens comments and focuses the composer.
  await page.locator(".document-topbar span").first().click();
  await page.keyboard.press("?");
  const help = page.getByRole("region", { name: "Keyboard shortcuts", exact: true });
  await expect(help).toContainText("Resolve or reopen the selected thread");
  await page.keyboard.press("?");
  await expect(help).toBeHidden();
  await page.keyboard.press("c");
  const comments = page.getByRole("complementary", { name: "Comments", exact: true });
  const composer = comments.getByRole("textbox", { name: "Add a comment", exact: true });
  await expect(composer).toBeFocused();
  await composer.fill("Can we tighten the introduction?");
  await comments.locator("summary", { hasText: "Notify" }).click();
  await comments.getByRole("checkbox", { name: "Browser owner", exact: true }).check();
  await comments.getByRole("button", { name: "Comment", exact: true }).click();
  const thread = comments.locator(".document-thread").first();
  await expect(thread).toContainText("Can we tighten the introduction?");
  await expect(thread).toContainText("Notified");
  await expect(page.locator(".document-topbar .document-count")).toHaveText("1");

  await thread.getByRole("button", { name: "Reply", exact: true }).click();
  await thread.getByRole("textbox", { name: "Reply", exact: true }).fill("Also the summary.");
  await thread.getByRole("button", { name: "Reply", exact: true }).click();
  await expect(thread.getByRole("textbox", { name: "Reply", exact: true })).toBeHidden();
  await expect(thread.locator(".document-comment-body").nth(1)).toHaveText("Also the summary.");
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.screenshot({ path: test.info().outputPath("document-comments-desktop.png") });

  // Author-only edit and tombstone deletion.
  const first = thread.locator(".document-comment").first();
  await first.getByRole("button", { name: "Edit", exact: true }).click();
  await first.getByRole("textbox", { name: "Edit comment", exact: true }).fill("Tighten the intro, please.");
  await first.getByRole("button", { name: "Save comment", exact: true }).click();
  await expect(first).toContainText("edited");
  await thread.locator(".document-comment").nth(1).getByRole("button", { name: "Delete", exact: true }).click();
  await page.getByRole("button", { name: "Delete comment", exact: true }).click();
  await expect(thread.locator(".document-comment.deleted")).toContainText("Comment deleted");

  // The mentioned owner sees it in the unified Home Inbox until it is done.
  const ownerContext = await browser.newContext();
  const owner = await ownerContext.newPage();
  await login(owner, fixture.ownerEmail);
  await owner.goto("/?home=notifications");
  const inbox = owner.getByRole("region", { name: "Notification inbox", exact: true });
  const mention = inbox.locator("li").filter({ hasText: title });
  await expect(mention).toContainText("Browser editor mentioned you in a comment");
  await expect(mention).not.toContainText("Tighten the intro, please.");

  // Select the thread, then R resolves it; resolving does not dismiss the unified notification.
  await thread.locator(".document-comment-body").first().click();
  await page.keyboard.press("r");
  await expect(comments).toContainText("No open threads");
  await expect(page.locator(".document-topbar .document-count")).toHaveCount(0);
  await owner.reload();
  await expect(mention).toBeVisible();
  await comments.getByRole("button", { name: "Resolved", exact: true }).click();
  await comments.getByRole("button", { name: "Reopen", exact: true }).click();
  await comments.getByRole("button", { name: "Open", exact: true }).click();
  await expect(comments.locator(".document-thread")).toHaveCount(1);
  await mention.getByRole("button", { name: /Mark .* done/ }).click();
  await expect(mention).toHaveCount(0);
  await ownerContext.close();
  expect(errors).toEqual([]);
});

test("a task panel lists documents that link to it, and pages show what links to them", async ({
  page,
}) => {
  await login(page);
  const { name, id } = await space(page);
  const project = await action(page, "projects.project.create", {
    name: `Backlink project ${randomUUID().slice(0, 8)}`,
  });
  const task = await action(page, "projects.task.create", {
    projectId: project.id,
    title: "Prepare the launch",
  });
  const target = await action(page, "documents.document.create", {
    spaceId: id,
    title: "Launch brief",
    body: "The brief.",
  });
  const linking = `Launch log ${randomUUID().slice(0, 6)}`;
  await action(page, "documents.document.create", {
    spaceId: id,
    title: linking,
    body: `Tracking [the task](/projects?recordModule=projects&recordType=task&recordId=${task.id}) and the [brief](/documents?documentId=${target.id}).`,
  });
  await page.goto(`/projects?recordModule=projects&recordType=task&recordId=${task.id}`);
  const panel = page.getByRole("dialog", { name: "Task details", exact: true });
  const section = panel.getByRole("region", { name: "Documents", exact: true });
  await expect(section.getByRole("button", { name: new RegExp(linking) })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("task-panel-documents.png") });
  await section.getByRole("button", { name: new RegExp(linking) }).click();
  await expect(page.getByRole("dialog", { name: "Document details", exact: true })).toBeVisible();

  await openDocument(page, name, "Launch brief");
  const linked = page.getByRole("region", { name: "Linked from", exact: true });
  await expect(linked).toContainText(linking);
});

test("new from template fills placeholders once", async ({ page }) => {
  await login(page);
  const { name, id } = await space(page);
  await action(page, "documents.document.create", {
    spaceId: id,
    title: "Weekly sync template",
    body: "# {{title}}\n\nHeld on {{date}} by {{author}}.",
    template: true,
  });
  await page.goto("/documents");
  await page.getByRole("button", { name: `${name} · workspace`, exact: true }).click();
  await page.getByRole("button", { name: "New from template", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Create a page or upload a file", exact: true });
  await expect(dialog.getByLabel("Start from", { exact: true })).toHaveValue(/.+/);
  await dialog.getByLabel("Title", { exact: true }).fill("Sync, week one");
  await dialog.getByRole("button", { name: "Create from template", exact: true }).click();
  const editor = page.getByRole("textbox", { name: "Document content", exact: true });
  await expect(editor.locator("h1")).toHaveText("Sync, week one");
  const today = new Date().toISOString().slice(0, 10);
  await expect(editor).toContainText(`Held on ${today} by`);
  await expect(editor).not.toContainText("{{");
});
