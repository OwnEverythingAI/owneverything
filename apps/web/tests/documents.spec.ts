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
  return page.evaluate(
    async ({ name, input }) => {
      const response = await fetch("/api/actions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: name,
          input,
          idempotencyKey: crypto.randomUUID(),
        }),
      });
      const body = await response.json();
      if (!response.ok) throw new Error(JSON.stringify(body));
      return body.result;
    },
    { name, input },
  );
}
async function createPage(page: Page, body = "") {
  const name = `Writing ${randomUUID().slice(0, 8)}`;
  const space = await action(page, "documents.space.create", {
    name,
    visibility: "workspace",
  });
  const doc = await action(page, "documents.document.create", {
    spaceId: space.id,
    title: "A calmer place to think",
    body,
  });
  await openPage(page, name);
  return { name, doc };
}
async function openPage(page: Page, name: string) {
  await page.goto("/documents");
  await page
    .getByRole("button", { name: `${name} · workspace`, exact: true })
    .click();
  await page
    .locator(".document-row")
    .filter({ hasText: "A calmer place to think" })
    .click();
  await expect(
    page.getByLabel("Document content", { exact: true }),
  ).toBeVisible();
}
async function save(page: Page, revision: number) {
  await page.getByRole("button", { name: "Save changes", exact: true }).click();
  await expect(page.locator("article .document-topbar")).toContainText(
    `Revision ${revision}`,
  );
  await expect(
    page.getByText("All changes saved", { exact: true }),
  ).toBeVisible();
}

test("continuous editor supports slash navigation, Markdown, undo, links, and portable downloads", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await login(page);
  const { name } = await createPage(page);
  const editor = page.getByRole("textbox", {
    name: "Document content",
    exact: true,
  });
  await editor.click();
  await page.keyboard.type("/heading");
  const commands = page.getByRole("listbox", { name: "Slash commands" });
  await expect(commands.getByRole("option")).toHaveCount(3);
  await page.keyboard.press("ArrowDown");
  await expect(commands.getByRole("option").nth(1)).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await page.keyboard.press("Enter");
  await page.keyboard.type("Ideas worth keeping");
  await expect(editor.locator("h2")).toHaveText("Ideas worth keeping");
  await page.keyboard.press("Enter");
  await page.keyboard.type("A little **clarity** for the team. ");
  await expect(editor.locator("strong")).toHaveText("clarity");
  await page.keyboard.press("Enter");
  await page.keyboard.type("/todo");
  await expect(commands).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(commands).toBeHidden();
  await expect(editor).toContainText("/todo");
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("# A fresh start");
  await page.keyboard.press("Enter");
  await page.keyboard.type("/check");
  await commands.getByRole("option", { name: /To-do list/ }).click();
  await page.keyboard.type("Write the launch plan");
  await editor.getByRole("checkbox").check();
  await expect(editor.getByRole("checkbox")).toBeChecked();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(editor.getByRole("checkbox")).not.toBeChecked();
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await expect(editor.getByRole("checkbox")).toBeChecked();
  await save(page, 2);
  await page
    .getByRole("button", { name: "Markdown source", exact: true })
    .click();
  await expect(editor).toHaveValue(/- \[x\] Write the launch plan/);
  await editor.fill(
    "## Ideas worth keeping\n\nA little **clarity** for the team.\n\n- [x] Write the launch plan\n- [ ] Share with everyone\n\n> Make room for good work.\n\n[Handbook](https://example.com)\n\n```ts\nconst ready = true;\n```",
  );
  await page.getByRole("button", { name: "Rich text", exact: true }).click();
  await expect(editor.locator("h2")).toHaveText("Ideas worth keeping");
  await expect(editor.locator("blockquote")).toHaveText(
    "Make room for good work.",
  );
  await expect(editor.locator("pre")).toContainText("const ready = true;");
  await expect(editor.getByRole("link", { name: "Handbook" })).toHaveAttribute(
    "href",
    "https://example.com",
  );
  await editor.click();
  await page.keyboard.press("ControlOrMeta+s");
  await expect(page.locator("article .document-topbar")).toContainText(
    "Revision 3",
  );
  await expect(
    page.getByText("All changes saved", { exact: true }),
  ).toBeVisible();
  await openPage(page, name);
  await expect(editor.locator("strong")).toHaveText("clarity");
  const downloading = page.waitForEvent("download");
  await page
    .getByRole("button", { name: "Download page", exact: true })
    .click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe("A calmer place to think.md");
  const chunks: Buffer[] = [];
  for await (const chunk of (await download.createReadStream())!)
    chunks.push(Buffer.from(chunk));
  expect(Buffer.concat(chunks).toString()).toContain("## Ideas worth keeping");
  await page.screenshot({
    path: "/tmp/documents-editor-desktop.png",
    fullPage: true,
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: "dark" });
  await page
    .getByRole("button", { name: "Collapse sidebar", exact: true })
    .click();
  await expect(editor).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await page.screenshot({
    path: "/tmp/documents-editor-mobile.png",
    fullPage: true,
  });
  expect(errors).toEqual([]);
});

test("conflicts and failed saves retain drafts; navigation and limits protect work", async ({
  page,
}) => {
  await login(page);
  const { doc } = await createPage(page, "Original content");
  const editor = page.getByRole("textbox", {
    name: "Document content",
    exact: true,
  });
  await editor.fill("My unsaved work");
  await action(page, "documents.document.update", {
    id: doc.id,
    expectedVersion: 1,
    title: doc.title,
    body: "A teammate’s update",
  });
  await page.getByRole("button", { name: "Save changes", exact: true }).click();
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(editor).toHaveText("My unsaved work");
  await expect(
    page.getByText("Unsaved changes", { exact: true }),
  ).toBeVisible();
  await page
    .getByRole("navigation", { name: "Main navigation" })
    .getByRole("link", { name: "Projects", exact: true })
    .click();
  const confirmation = page.getByRole("dialog", {
    name: "Unsaved document changes",
    exact: true,
  });
  await expect(confirmation).toBeVisible();
  await confirmation
    .getByRole("button", { name: "Expand panel", exact: true })
    .click();
  await expect(confirmation).toHaveClass(/expanded/);
  await confirmation
    .getByRole("button", { name: "Keep editing", exact: true })
    .click();
  await expect(editor).toHaveText("My unsaved work");
  await page
    .getByRole("button", { name: "Markdown source", exact: true })
    .click();
  await editor.fill("x".repeat(500001));
  await expect(
    page.getByRole("button", { name: "Save changes", exact: true }),
  ).toBeDisabled();
  await expect(page.getByText(/Shorten this page before saving/)).toBeVisible();
  await editor.fill("Recovered draft");
  await expect(
    page.getByRole("button", { name: "Save changes", exact: true }),
  ).toBeEnabled();
  // The space crumb leaves the open page for the library, guarding the draft.
  await page
    .getByRole("navigation", { name: "Page breadcrumbs", exact: true })
    .getByRole("button")
    .first()
    .click();
  await confirmation
    .getByRole("button", { name: "Discard changes", exact: true })
    .click();
  await expect(
    page.getByText("Library · 1 documents", { exact: true }),
  ).toBeVisible();
  await page.locator(".document-row").click();
  await expect(editor).toHaveText("A teammate’s update");
  await expect(
    page.getByText("All changes saved", { exact: true }),
  ).toBeVisible();
  await editor.fill("A second local draft");
  // An accepted navigation releases the draft guard.
  await page
    .getByRole("navigation", { name: "Main navigation" })
    .getByRole("link", { name: "Projects", exact: true })
    .click();
  await confirmation
    .getByRole("button", { name: "Discard changes", exact: true })
    .click();
  await expect(page).toHaveURL(/\/projects$/);
  await expect(
    page.getByRole("navigation", { name: "Project views" }),
  ).toBeVisible();
  await expect(
    page.getByLabel("Select project", { exact: true }),
  ).toBeVisible();
});

test("readers see formatted pages and cannot change text or checklist state", async ({
  page,
  browser,
}) => {
  await login(page);
  const { name, doc } = await createPage(
    page,
    "## Shared knowledge\n\n- [ ] Protected task\n\n**Read together.**",
  );
  const context = await browser.newContext();
  try {
    const reader = await context.newPage();
    await login(reader, fixture.viewerEmail);
    await openPage(reader, name);
    const content = reader.getByRole("textbox", {
      name: "Document content",
      exact: true,
    });
    await expect(content).toHaveAttribute("contenteditable", "false");
    await expect(content.locator("h2")).toHaveText("Shared knowledge");
    await expect(content.locator("strong")).toHaveText("Read together.");
    await expect(
      reader.getByRole("button", { name: "Save changes", exact: true }),
    ).toHaveCount(0);
    await expect(
      reader.getByRole("group", { name: "Text formatting" }),
    ).toHaveCount(0);
    await expect(content.getByRole("checkbox")).toBeDisabled();
    await expect(content.getByRole("checkbox")).not.toBeChecked();
    const stored = await action(page, "documents.document.get", { id: doc.id });
    expect(stored.version).toBe(1);
  } finally {
    await context.close();
  }
});

test("unsupported Markdown remains exact source and unsafe content never executes", async ({
  page,
}) => {
  await login(page);
  const source =
    '<img src="https://example.com/tracker.png" onerror="window.compromised=true">\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\n![Original](https://example.com/image.png)';
  const { doc } = await createPage(page, source);
  const editor = page.getByRole("textbox", {
    name: "Document content",
    exact: true,
  });
  await expect(editor).toHaveValue(source);
  await expect(page.locator("article img")).toHaveCount(0);
  await page
    .getByLabel("Document title", { exact: true })
    .fill("Preserved source");
  await save(page, 2);
  expect(
    (await action(page, "documents.document.get", { id: doc.id })).body,
  ).toBe(source);
  expect(await page.evaluate(() => "compromised" in window)).toBe(false);
});

test("plain Markdown paste formats safely and quick creation starts in the title", async ({
  page,
}) => {
  await login(page);
  await createPage(page);
  await page.getByRole("button", { name: "New page", exact: true }).click();
  const title = page.getByLabel("Document title", { exact: true });
  await expect(title).toHaveValue("Untitled");
  await expect(title).toBeFocused();
  await title.fill("A new beginning");
  const editor = page.getByRole("textbox", {
    name: "Document content",
    exact: true,
  });
  await editor.click();
  await editor.evaluate((element) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData(
      "text/plain",
      "## Pasted heading\n\n**Pasted bold**\n\n- One\n- Two",
    );
    element.dispatchEvent(
      new ClipboardEvent("paste", {
        clipboardData,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  await expect(editor.locator("h2")).toHaveText("Pasted heading");
  await expect(editor.locator("strong")).toHaveText("Pasted bold");
  await expect(editor.locator("li")).toHaveCount(2);
  await page.keyboard.press("ControlOrMeta+End");
  await editor.evaluate((element) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData(
      "text/html",
      '<p><a href="javascript:alert(1)">Unsafe link</a><script>window.compromised=true</script></p>',
    );
    clipboardData.setData("text/plain", "Unsafe link");
    element.dispatchEvent(
      new ClipboardEvent("paste", {
        clipboardData,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  await expect(editor.locator('a[href^="javascript:"]')).toHaveCount(0);
  await expect(editor.locator("script")).toHaveCount(0);
  expect(await page.evaluate(() => "compromised" in window)).toBe(false);
  await editor.fill("Visit the handbook");
  await editor.press("ControlOrMeta+a");
  await page.getByRole("button", { name: "Add or edit link" }).click();
  await page.getByLabel("Link URL").fill("javascript:alert(1)");
  await page.getByLabel("Link URL").press("Enter");
  await expect(page.getByRole("alert")).toContainText("Use a valid");
  await page.getByLabel("Link URL").fill("https://example.com/handbook");
  await page.getByLabel("Link URL").press("Enter");
  await expect(
    editor.getByRole("link", { name: "Visit the handbook" }),
  ).toHaveAttribute("href", "https://example.com/handbook");
  await save(page, 2);
});

test("retrying a save whose response was lost creates only one revision", async ({
  page,
}) => {
  await login(page);
  const { doc } = await createPage(page, "Before");
  const editor = page.getByRole("textbox", {
    name: "Document content",
    exact: true,
  });
  await editor.fill("Keep this work");
  let loseResponse = true;
  await page.route("**/api/actions", async (route) => {
    if (
      route.request().postDataJSON().action === "documents.document.update" &&
      loseResponse
    ) {
      loseResponse = false;
      await route.fetch();
      await route.abort("failed");
    } else await route.continue();
  });
  await page.getByRole("button", { name: "Save changes", exact: true }).click();
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(editor).toHaveText("Keep this work");
  await save(page, 2);
  expect(
    (await action(page, "documents.document.get", { id: doc.id })).version,
  ).toBe(2);
});

test("document creation uses expandable panels and retries lost responses without duplicate spaces or pages", async ({
  page,
}) => {
  await login(page);
  await page.goto("/documents");
  const spaceName = `Panel knowledge ${randomUUID().slice(0, 8)}`;
  const attempts = new Map<string, string[]>();
  const results = new Map<string, { id: string }>();
  await page.route("**/api/actions", async (route) => {
    const request = route.request().postDataJSON();
    if (
      ![
        "documents.space.create",
        "documents.document.create",
        "documents.space.share",
      ].includes(request.action)
    ) {
      await route.continue();
      return;
    }
    const keys = attempts.get(request.action) ?? [];
    keys.push(request.idempotencyKey);
    attempts.set(request.action, keys);
    const response = await route.fetch();
    const body = await response.json();
    if (response.ok()) results.set(request.action, body.result);
    if (keys.length === 1) await route.abort("failed");
    else await route.fulfill({ response });
  });
  await page.getByRole("button", { name: "New space", exact: true }).click();
  const spacePanel = page.getByRole("dialog", {
    name: "Create space",
    exact: true,
  });
  await spacePanel.getByLabel("Space name", { exact: true }).fill(spaceName);
  await spacePanel
    .getByLabel("Visibility", { exact: true })
    .selectOption("private");
  await spacePanel
    .getByRole("button", { name: "Expand panel", exact: true })
    .click();
  await expect(spacePanel).toHaveClass(/expanded/);
  await expect(
    spacePanel.getByLabel("Space name", { exact: true }),
  ).toHaveValue(spaceName);
  await spacePanel
    .getByRole("button", { name: "Create space", exact: true })
    .click();
  await expect(spacePanel.getByRole("alert")).toBeVisible();
  await expect(
    spacePanel.getByLabel("Space name", { exact: true }),
  ).toHaveValue(spaceName);
  await spacePanel
    .getByRole("button", { name: "Create space", exact: true })
    .click();
  await expect(spacePanel).toBeHidden();
  expect(attempts.get("documents.space.create")![0]).toBe(
    attempts.get("documents.space.create")![1],
  );
  await expect(
    page.getByRole("button", { name: `${spaceName} · private`, exact: true }),
  ).toHaveCount(1);
  await page
    .getByRole("button", {
      name: "Create a page or upload a file",
      exact: true,
    })
    .click();
  const entryPanel = page.getByRole("dialog", {
    name: "Create a page or upload a file",
    exact: true,
  });
  await entryPanel.getByLabel("Title", { exact: true }).fill("A durable draft");
  await entryPanel
    .getByLabel("Page content", { exact: true })
    .fill("Keep the original work after an interrupted response.");
  await entryPanel
    .getByRole("button", { name: "Expand panel", exact: true })
    .click();
  await entryPanel
    .getByRole("button", { name: "Create page", exact: true })
    .click();
  await expect(entryPanel.getByRole("alert")).toBeVisible();
  await expect(entryPanel.getByLabel("Title", { exact: true })).toHaveValue(
    "A durable draft",
  );
  await expect(
    entryPanel.getByLabel("Page content", { exact: true }),
  ).toHaveText("Keep the original work after an interrupted response.");
  await entryPanel
    .getByRole("button", { name: "Create page", exact: true })
    .click();
  await expect(entryPanel).toBeHidden();
  expect(attempts.get("documents.document.create")![0]).toBe(
    attempts.get("documents.document.create")![1],
  );
  const saved = await action(page, "documents.document.list", {
    spaceId: results.get("documents.space.create")!.id,
  });
  expect(saved).toHaveLength(1);
  expect(saved[0].id).toBe(results.get("documents.document.create")!.id);
  await expect(page.getByLabel("Document content", { exact: true })).toHaveText(
    "Keep the original work after an interrupted response.",
  );
  await page
    .getByRole("button", { name: "Manage access", exact: true })
    .click();
  const sharing = page.getByRole("dialog", {
    name: "Manage space access",
    exact: true,
  });
  await sharing
    .getByLabel("Member", { exact: true })
    .selectOption({ label: "Browser viewer" });
  await sharing
    .getByRole("button", { name: "Grant access", exact: true })
    .click();
  await expect(sharing.getByRole("alert")).toBeVisible();
  await sharing
    .getByRole("button", { name: "Grant access", exact: true })
    .click();
  expect(attempts.get("documents.space.share")![0]).toBe(
    attempts.get("documents.space.share")![1],
  );
  await expect(
    sharing.getByRole("button", { name: "Remove space access", exact: true }),
  ).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: "dark" });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await page.screenshot({
    path: test.info().outputPath("owneverything-document-access-mobile.png"),
  });
  await sharing
    .getByRole("button", { name: "Close panel", exact: true })
    .click();
  await page.unrouteAll({ behavior: "wait" });
  const quickKeys: string[] = [];
  await page.route("**/api/actions", async (route) => {
    const request = route.request().postDataJSON();
    if (request.action !== "documents.document.create") {
      await route.continue();
      return;
    }
    quickKeys.push(request.idempotencyKey);
    const response = await route.fetch();
    if (quickKeys.length === 1) await route.abort("failed");
    else await route.fulfill({ response });
  });
  await page
    .getByRole("button", { name: "Collapse sidebar", exact: true })
    .click();
  await page.getByRole("button", { name: "New page", exact: true }).click();
  await expect(page.getByRole("alert")).toBeVisible();
  await page.getByRole("button", { name: "New page", exact: true }).click();
  await expect(page.getByLabel("Document title", { exact: true })).toHaveValue(
    "Untitled",
  );
  expect(quickKeys[0]).toBe(quickKeys[1]);
  expect(
    await action(page, "documents.document.list", {
      spaceId: results.get("documents.space.create")!.id,
    }),
  ).toHaveLength(2);
});
