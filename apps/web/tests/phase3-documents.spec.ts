import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { authFixture as fixture } from "./auth-fixture.ts";
import { resetAuthTestState } from "./test-helpers.ts";

// Valid 1x1 PNG raster image for authenticated inline upload tests.
const SAMPLE_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

test.use({ actionTimeout: 10_000 });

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

async function selectRangeInParagraph(
  page: Page,
  paragraphText: string,
  charCount?: number,
) {
  const editor = page.getByRole("textbox", {
    name: "Document content",
    exact: true,
  });
  const para = editor.locator("p").filter({ hasText: paragraphText }).first();
  await para.click();
  await para.evaluate((el, len) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const textNode = walker.nextNode() as Text | null;
    if (!textNode) throw new Error("No text node in paragraph");
    const endOffset =
      typeof len === "number" ? Math.min(len, textNode.length) : textNode.length;
    const range = document.createRange();
    range.setStart(textNode, 0);
    range.setEnd(textNode, endOffset);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
  }, charCount);
}

test("nested Space -> Page -> Sub-page sidebar tree supports create, expand/collapse, move/nest, pin to Favorites, and breadcrumbs", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await login(page);
  const suffix = randomUUID().slice(0, 6);
  const spaceName = `Knowledge ${suffix}`;
  const space = await action<{ id: string }>(page, "documents.space.create", {
    name: spaceName,
    visibility: "workspace",
  });
  const rootTitle = `Root Handbook ${suffix}`;
  const siblingTitle = `Sibling Guide ${suffix}`;
  await action(page, "documents.document.create", {
    spaceId: space.id,
    title: rootTitle,
    body: "Root overview",
  });
  await action(page, "documents.document.create", {
    spaceId: space.id,
    title: siblingTitle,
    body: "Sibling overview",
  });

  await page.goto("/documents");
  await page
    .getByRole("button", { name: `${spaceName} · workspace`, exact: true })
    .click();

  const spaceNav = page.getByRole("navigation", {
    name: "Document spaces",
    exact: true,
  });
  const pagesSection = spaceNav.getByRole("region", {
    name: "Space pages",
    exact: true,
  });
  await expect(pagesSection.getByRole("tree")).toBeVisible();
  await expect(pagesSection.getByText(rootTitle, { exact: true })).toBeVisible();
  await expect(
    pagesSection.getByText(siblingTitle, { exact: true }),
  ).toBeVisible();

  // Create child sub-page via sidebar '+' button
  await pagesSection
    .getByRole("button", {
      name: `New sub-page under ${rootTitle}`,
      exact: true,
    })
    .click();
  const titleInput = page.getByLabel("Document title", { exact: true });
  await expect(titleInput).toHaveValue("Untitled");
  const childTitle = `Child Spec ${suffix}`;
  await titleInput.fill(childTitle);
  await page.getByRole("button", { name: "Save checkpoint", exact: true }).click();
  await expect(page.locator("article .document-topbar")).toContainText(
    "Revision 2",
  );

  // Verify top breadcrumbs show Space / Root / Child and clicking parent navigates
  const breadcrumbs = page.getByRole("navigation", {
    name: "Page breadcrumbs",
    exact: true,
  });
  await expect(breadcrumbs).toContainText(spaceName);
  await expect(
    breadcrumbs.getByRole("button", { name: rootTitle, exact: true }),
  ).toBeVisible();
  await expect(breadcrumbs.locator('[aria-current="page"]')).toHaveText(
    childTitle,
  );

  await breadcrumbs.getByRole("button", { name: rootTitle, exact: true }).click();
  await expect(titleInput).toHaveValue(rootTitle);

  // Expand / collapse sub-pages in sidebar tree
  const collapseBtn = pagesSection.getByRole("button", {
    name: `Collapse sub-pages of ${rootTitle}`,
    exact: true,
  });
  await expect(collapseBtn).toHaveAttribute("aria-expanded", "true");
  await expect(
    pagesSection.getByText(childTitle, { exact: true }),
  ).toBeVisible();
  await collapseBtn.click();
  const expandBtn = pagesSection.getByRole("button", {
    name: `Expand sub-pages of ${rootTitle}`,
    exact: true,
  });
  await expect(expandBtn).toHaveAttribute("aria-expanded", "false");
  await expect(pagesSection.getByText(childTitle, { exact: true })).toHaveCount(
    0,
  );
  await expandBtn.click();
  await expect(
    pagesSection.getByText(childTitle, { exact: true }),
  ).toBeVisible();

  // Move Sibling Guide into Root Handbook via tree move menu
  await pagesSection
    .getByRole("button", { name: `Move ${siblingTitle}`, exact: true })
    .click();
  const moveMenu = page.getByRole("menu").filter({ hasText: "Move up" });
  await expect(moveMenu).toBeVisible();
  await moveMenu.getByRole("menuitem", { name: rootTitle }).click();

  // Select moved child and verify nested breadcrumbs
  await pagesSection
    .locator(".document-tree-children")
    .getByRole("button", { name: siblingTitle, exact: true })
    .click();
  await expect(titleInput).toHaveValue(siblingTitle);
  await expect(
    breadcrumbs.getByRole("button", { name: rootTitle, exact: true }),
  ).toBeVisible();

  // Move up among siblings under Root Handbook, then move back to root
  await pagesSection
    .getByRole("button", { name: `Move ${siblingTitle}`, exact: true })
    .click();
  await page
    .getByRole("menu")
    .filter({ hasText: "Move up" })
    .getByRole("menuitem", { name: "Move up", exact: true })
    .click();

  await expect
    .poll(() =>
      pagesSection
        .locator(".document-tree-children .document-tree-title")
        .allTextContents(),
    )
    .toEqual([siblingTitle, childTitle]);

  await pagesSection
    .getByRole("button", { name: `Move ${siblingTitle}`, exact: true })
    .click();
  await page
    .getByRole("menu")
    .filter({ hasText: "Move to root" })
    .getByRole("menuitem", { name: "Move to root", exact: true })
    .click();
  await expect(
    breadcrumbs.getByRole("button", { name: rootTitle, exact: true }),
  ).toHaveCount(0);

  // Pin Root Handbook to Favorites and verify persistence across reload
  await pagesSection
    .getByRole("button", { name: `Pin ${rootTitle}`, exact: true })
    .click();
  const favorites = spaceNav.getByRole("region", {
    name: "Pinned pages",
    exact: true,
  });
  await expect(favorites).toBeVisible();
  await expect(favorites.getByText(rootTitle, { exact: true })).toBeVisible();

  await page.reload();
  await page
    .getByRole("button", { name: `${spaceName} · workspace`, exact: true })
    .click();
  await expect(favorites.getByText(rootTitle, { exact: true })).toBeVisible();
  await favorites
    .getByRole("button", { name: `Unpin ${rootTitle}`, exact: true })
    .click();
  await expect(favorites).toHaveCount(0);

  expect(errors).toEqual([]);
});

test("block-first Notion canvas: floating bubble menu, left-gutter handles, anywhere-in-line slash commands, syntax-highlighted code copy, TOC, and authenticated inline image", async ({
  page,
  browser,
  context,
}) => {
  test.setTimeout(90_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);

  await login(page);
  const suffix = randomUUID().slice(0, 6);
  const space = await action<{ id: string }>(page, "documents.space.create", {
    name: `Canvas ${suffix}`,
    visibility: "workspace",
  });
  const doc = await action<{ id: string }>(page, "documents.document.create", {
    spaceId: space.id,
    title: `Notion Canvas ${suffix}`,
    body: "First block\n\nFormat target\n\nClosing block",
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/documents?documentId=${doc.id}`);
  const editor = page.getByRole("textbox", {
    name: "Document content",
    exact: true,
  });
  await expect(editor).toBeVisible();

  // Static page toolbar is replaced by floating bubble menu
  await expect(page.locator(".page-tools")).toHaveCount(0);
  await expect(page.locator(".oe-editor-toolbar")).toHaveCount(0);

  // Floating Bubble Menu: bold + link popover
  await selectRangeInParagraph(page, "Format target", "Format target".length);
  const bubble = page.locator(".oe-editor-bubble");
  await expect(bubble).toBeVisible();
  await bubble.getByRole("button", { name: "Bold", exact: true }).click();
  await expect(editor.locator("strong")).toContainText("Format target");

  await bubble
    .getByRole("button", { name: "Add or edit link", exact: true })
    .click();
  const linkInput = bubble.getByLabel("Link URL");
  await expect(linkInput).toBeVisible();
  await linkInput.fill("https://example.com/notion-docs");
  await bubble.getByRole("button", { name: "Apply link", exact: true }).click();
  await expect(
    editor.getByRole("link", { name: "Format target" }),
  ).toHaveAttribute("href", "https://example.com/notion-docs");

  // Collapse the selection so the bubble menu no longer floats over the line above.
  await editor.locator("p").filter({ hasText: "Closing block" }).first().click();
  await expect(bubble).toBeHidden();

  // Left-gutter '+' inserts block below with '/' and '⋮⋮' duplicates / moves / deletes
  const firstPara = editor.locator("p").filter({ hasText: "First block" }).first();
  await firstPara.hover();
  await page
    .getByRole("button", { name: "Insert block below", exact: true })
    .click();
  const slashMenu = page.getByRole("listbox", {
    name: "Slash commands",
    exact: true,
  });
  await expect(slashMenu).toBeVisible();
  await slashMenu.getByRole("option", { name: /^Text/ }).click();
  await page.keyboard.type("Plus inserted block");

  await firstPara.hover();
  await page
    .getByRole("button", { name: "Drag to reorder block", exact: true })
    .click();
  const blockMenu = page.getByRole("menu", {
    name: "Block actions",
    exact: true,
  });
  await expect(blockMenu).toBeVisible();
  await blockMenu.getByRole("menuitem", { name: "Duplicate", exact: true }).click();
  await expect(
    editor.locator("p").filter({ hasText: /^First block$/ }),
  ).toHaveCount(2);

  await firstPara.hover();
  await page
    .getByRole("button", { name: "Drag to reorder block", exact: true })
    .click();
  await blockMenu.getByRole("menuitem", { name: "Delete", exact: true }).click();
  await expect(
    editor.locator("p").filter({ hasText: /^First block$/ }),
  ).toHaveCount(1);

  // Anywhere-in-line '/' commands: Table, Callout, Toggle, Code Block, TOC, Image
  const closingPara = editor
    .locator("p")
    .filter({ hasText: "Closing block" })
    .first();
  await closingPara.click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.press("Enter");

  // 1. Anywhere-in-line /table preserves leading text
  await page.keyboard.type("Schedule /table");
  await expect(slashMenu).toBeVisible();
  await slashMenu.getByRole("option", { name: /^Table Insert/ }).click();
  await expect(editor).toContainText("Schedule");
  await expect(editor.locator("table tr")).toHaveCount(3);

  // 2. Insert block below the table via gutter '+' for Callout
  await editor.locator("table").hover();
  await page
    .getByRole("button", { name: "Insert block below", exact: true })
    .click();
  await expect(slashMenu).toBeVisible();
  await page.keyboard.type("callout");
  await slashMenu.getByRole("option", { name: /^Callout/ }).click();
  const callout = editor.locator(".oe-callout");
  await expect(callout).toBeVisible();
  await page.keyboard.type("Check permissions before sharing.");
  await callout.getByLabel("Callout type", { exact: true }).selectOption("warning");
  await expect(callout).toHaveAttribute("data-variant", "warning");

  // 3. Insert Toggle below Callout
  await callout.hover();
  await page
    .getByRole("button", { name: "Insert block below", exact: true })
    .click();
  await page.keyboard.type("toggle");
  await slashMenu.getByRole("option", { name: /^Toggle/ }).click();
  const toggle = editor.locator(".oe-toggle");
  await expect(toggle).toBeVisible();
  await toggle
    .getByLabel("Toggle title", { exact: true })
    .fill("Implementation details");
  await toggle.locator(".oe-toggle-body").click();
  await page.keyboard.type("Nested toggle paragraph");
  await toggle.getByRole("button", { name: "Collapse toggle", exact: true }).click();
  await expect(toggle.locator(".oe-toggle-content")).toBeHidden();
  await toggle.getByRole("button", { name: "Expand toggle", exact: true }).click();
  await expect(toggle.locator(".oe-toggle-content")).toBeVisible();

  // 4. Insert syntax-highlighted Code Block with Copy button
  await toggle.hover();
  await page
    .getByRole("button", { name: "Insert block below", exact: true })
    .click();
  await page.keyboard.type("code");
  await slashMenu.getByRole("option", { name: /^Code block/ }).click();
  const codeBlock = editor.locator(".oe-code-block");
  await expect(codeBlock).toBeVisible();
  await codeBlock.getByLabel("Code language", { exact: true }).selectOption("ts");
  await codeBlock.locator("code").click();
  await page.keyboard.type("const ready = 42;");
  await expect(codeBlock.locator(".oe-tok-keyword")).toHaveText("const");
  await expect(codeBlock.locator(".oe-tok-number")).toHaveText("42");
  await codeBlock.getByRole("button", { name: "Copy code", exact: true }).click();
  await expect(
    codeBlock.getByRole("button", { name: "Copied", exact: true }),
  ).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    "const ready = 42;",
  );

  // 5. Add headings and TOC ([[toc]])
  await codeBlock.hover();
  await page
    .getByRole("button", { name: "Insert block below", exact: true })
    .click();
  await page.keyboard.type("heading 1");
  await slashMenu.getByRole("option", { name: /^Heading 1/ }).click();
  await page.keyboard.type("Overview Section");
  await page.keyboard.press("Enter");
  await page.keyboard.type("## Deep Dive");
  await page.keyboard.press("Enter");
  await page.keyboard.type("/table of contents");
  await slashMenu.getByRole("option", { name: /^Table of contents/ }).click();
  const toc = editor.getByRole("navigation", {
    name: "Table of contents",
    exact: true,
  });
  await expect(toc).toBeVisible();
  await expect(toc).toContainText("Overview Section");
  await expect(toc).toContainText("Deep Dive");

  // 6. Authenticated inline raster image upload via '/image'
  await toc.hover();
  await page
    .getByRole("button", { name: "Insert block below", exact: true })
    .click();
  await page.keyboard.type("image");
  const [fileChooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    slashMenu.getByRole("option", { name: /^Image/ }).click(),
  ]);
  await fileChooser.setFiles({
    name: "architecture-diagram.png",
    mimeType: "image/png",
    buffer: Buffer.from(SAMPLE_PNG_BASE64, "base64"),
  });

  const uploadedImg = editor.locator('img[src^="/api/document-files/"]');
  await expect(uploadedImg).toBeVisible();
  const imgSrc = await uploadedImg.getAttribute("src");
  expect(imgSrc).toMatch(
    /^\/api\/document-files\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  );
  await expect
    .poll(() =>
      uploadedImg.evaluate(
        (img: HTMLImageElement) => img.complete && img.naturalWidth > 0,
      ),
    )
    .toBe(true);

  // Verify unauthenticated access to /api/document-files/<id> is rejected
  const anonCtx = await browser.newContext({ baseURL: fixture.origin });
  try {
    const anonResp = await anonCtx.request.get(imgSrc!);
    expect([401, 403, 404]).toContain(anonResp.status());
  } finally {
    await anonCtx.close();
  }

  // Save checkpoint & verify lossless GFM+ Markdown round-trip after reload
  await page.getByRole("button", { name: "Save checkpoint", exact: true }).click();
  await expect(page.locator("article .document-topbar")).toContainText(
    "Revision 2",
  );
  await expect(
    page.getByText("All changes saved", { exact: true }),
  ).toBeVisible();

  await page.reload();
  await expect(editor.locator("table tr")).toHaveCount(3);
  await expect(editor.locator('.oe-callout[data-variant="warning"]')).toContainText(
    "Check permissions before sharing.",
  );
  await expect(editor.locator(".oe-toggle")).toContainText("Nested toggle paragraph");
  await expect(editor.locator(".oe-code-block .oe-tok-keyword")).toHaveText("const");
  await expect(
    editor.getByRole("navigation", { name: "Table of contents", exact: true }),
  ).toContainText("Overview Section");
  await expect(
    editor.locator(`img[src="${imgSrc}"]`),
  ).toBeVisible();

  expect(errors).toEqual([]);
});

test("icon & cover picker, 2,500ms debounced auto-save with coalesced Auto-save revision vs Save checkpoint", async ({
  page,
}) => {
  test.setTimeout(60_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await login(page);
  const suffix = randomUUID().slice(0, 6);
  const space = await action<{ id: string }>(page, "documents.space.create", {
    name: `Autosave ${suffix}`,
    visibility: "workspace",
  });
  const doc = await action<{ id: string }>(page, "documents.document.create", {
    spaceId: space.id,
    title: `Drafting ${suffix}`,
    body: "Initial body",
  });

  await page.goto(`/documents?documentId=${doc.id}`);
  const editor = page.getByRole("textbox", {
    name: "Document content",
    exact: true,
  });
  await expect(editor).toBeVisible();

  // Icon & cover picker
  await page.getByRole("button", { name: "Add icon", exact: true }).click();
  await page
    .getByRole("dialog", { name: "Choose page icon", exact: true })
    .getByRole("button", { name: "🚀", exact: true })
    .click();
  await expect(page.locator(".document-title-icon")).toHaveText("🚀");
  await expect(
    page.getByText("All changes saved", { exact: true }),
  ).toBeVisible();

  await page.getByRole("button", { name: "Add cover", exact: true }).click();
  await page
    .getByRole("dialog", { name: "Choose page cover", exact: true })
    .getByRole("button", { name: "Cobalt cover", exact: true })
    .click();
  await expect(page.locator(".document-cover")).toHaveAttribute(
    "data-cover-type",
    "color",
  );
  await expect(
    page.getByText("All changes saved", { exact: true }),
  ).toBeVisible();

  const revMatchBefore = (
    await page.locator("article .document-topbar").innerText()
  ).match(/Revision (\d+)/);
  const revBefore = Number(revMatchBefore![1]);

  // First debounced auto-save (2,500ms)
  await editor.click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type(" plus auto draft one");
  await expect(
    page.getByText("Unsaved changes", { exact: true }),
  ).toBeVisible();
  await expect(page.locator("article .document-topbar")).toContainText(
    `Revision ${revBefore + 1}`,
    { timeout: 8000 },
  );
  await expect(
    page.getByText("All changes saved", { exact: true }),
  ).toBeVisible();

  // Second debounced auto-save within 5 min coalesces into one Auto-save revision row
  await page.keyboard.type(" and two");
  await expect(page.locator("article .document-topbar")).toContainText(
    `Revision ${revBefore + 2}`,
    { timeout: 8000 },
  );
  await expect(
    page.getByText("All changes saved", { exact: true }),
  ).toBeVisible();

  const history = page.locator("details.document-history");
  await history.locator("summary").click();
  await expect(history.locator(".document-revision-badge.is-auto")).toHaveCount(
    1,
  );
  await expect(history.locator(".document-revision-badge.is-auto")).toHaveText(
    "Auto-save",
  );
  await expect(history).toContainText(`Revision ${revBefore + 2}`);

  // Explicit Save checkpoint appends a dedicated Checkpoint revision row
  await page.getByRole("button", { name: "Save checkpoint", exact: true }).click();
  await expect(page.locator("article .document-topbar")).toContainText(
    `Revision ${revBefore + 3}`,
  );
  await expect(
    history.locator(".document-revision-badge.is-checkpoint").first(),
  ).toHaveText("Checkpoint");
  await expect(history).toContainText(`Revision ${revBefore + 3}`);
  await expect(history.locator(".document-revision-badge.is-auto")).toHaveCount(
    1,
  );

  expect(errors).toEqual([]);
});

test("quote-anchored inline comments highlight passage, focus on click, support Cmd/Ctrl+Shift+M, and show orphan badge when deleted", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await login(page);
  const suffix = randomUUID().slice(0, 6);
  const space = await action<{ id: string }>(page, "documents.space.create", {
    name: `InlineComments ${suffix}`,
    visibility: "workspace",
  });
  const doc = await action<{ id: string }>(page, "documents.document.create", {
    spaceId: space.id,
    title: `Review Draft ${suffix}`,
    body: "Opening sentence.\n\nTarget passage for review in the middle.\n\nClosing sentence.",
  });

  await page.goto(`/documents?documentId=${doc.id}`);
  const editor = page.getByRole("textbox", {
    name: "Document content",
    exact: true,
  });
  await expect(editor).toBeVisible();

  // Select passage and trigger inline comment via Bubble Menu "Comment"
  const quote = "Target passage for review";
  await selectRangeInParagraph(
    page,
    "Target passage for review in the middle.",
    quote.length,
  );
  const bubble = page.locator(".oe-editor-bubble");
  await expect(bubble).toBeVisible();
  await bubble
    .getByRole("button", { name: "Add inline comment", exact: true })
    .click();

  const comments = page.getByRole("complementary", {
    name: "Comments",
    exact: true,
  });
  await expect(comments).toBeVisible();
  await expect(comments).toContainText("Commenting on selection");
  await expect(comments.locator(".document-comment-quote")).toHaveText(quote);

  const composer = comments.getByRole("textbox", {
    name: "Add a comment",
    exact: true,
  });
  await expect(composer).toBeFocused();
  await composer.fill("Please tighten this claim.");
  await comments.getByRole("button", { name: "Comment", exact: true }).click();

  const thread = comments.locator(".document-thread").first();
  await expect(thread).toContainText("Please tighten this claim.");
  await expect(thread.locator(".document-comment-quote")).toHaveText(quote);

  // Highlight decoration appears in ProseMirror
  const highlight = editor.locator(".oe-comment-highlight");
  await expect(highlight).toHaveCount(1);
  await expect(highlight).toHaveText(quote);

  // Close comments, then click highlight in editor to focus & highlight thread
  await comments
    .getByRole("button", { name: "Close comments", exact: true })
    .click();
  await expect(comments).toBeHidden();
  await highlight.click();
  await expect(comments).toBeVisible();
  await expect(thread).toHaveAttribute("data-active", "true");
  await expect(highlight).toHaveClass(/is-active/);

  // Test Cmd/Ctrl+Shift+M shortcut on Closing sentence
  await selectRangeInParagraph(page, "Closing sentence.", "Closing".length);
  await page.keyboard.press("ControlOrMeta+Shift+m");
  await expect(
    comments.locator(".document-comment-pending-anchor"),
  ).toContainText("Closing");
  await comments
    .locator(".document-comment-pending-anchor")
    .getByRole("button", { name: "Clear", exact: true })
    .click();

  // Delete the quoted passage in the editor -> orphan badge appears
  await selectRangeInParagraph(page, "Target passage for review");
  await page.keyboard.type("Completely rewritten middle paragraph.");

  await expect(editor.locator(".oe-comment-highlight")).toHaveCount(0);
  await expect(thread.locator(".document-comment-orphaned")).toHaveText(
    "Original passage removed",
  );

  expect(errors).toEqual([]);
});

test("visual QA captures Notion-grade Documents canvas, tree, blocks, and comments in light/dark desktop and mobile viewports", async ({
  page,
}, testInfo) => {
  const visualQaDir =
    process.env["VISUAL_QA_DIR"]?.trim() || testInfo.outputPath("visual-qa");
  mkdirSync(visualQaDir, { recursive: true });

  await login(page, fixture.ownerEmail);
  const suffix = randomUUID().slice(0, 6);
  const space = await action<{ id: string }>(page, "documents.space.create", {
    name: `Product Docs ${suffix}`,
    visibility: "workspace",
  });

  const pngBytes = Buffer.from(SAMPLE_PNG_BASE64, "base64").toString("base64");
  const imgFile = await action<{ id: string }>(page, "documents.file.create", {
    spaceId: space.id,
    title: "system-diagram.png",
    file: {
      fileName: "system-diagram.png",
      data: pngBytes,
    },
  });

  const rootDoc = await action<{ id: string }>(
    page,
    "documents.document.create",
    {
      spaceId: space.id,
      title: `Architecture Handbook ${suffix}`,
      icon: "📘",
      cover: {
        type: "gradient",
        value: "linear-gradient(135deg, #3f5cab 0%, #7b5ea7 100%)",
      },
      body: "Overview of spaces and modules.",
    },
  );

  const subDoc = await action<{ id: string }>(
    page,
    "documents.document.create",
    {
      spaceId: space.id,
      parentId: rootDoc.id,
      title: `Notion Canvas Spec ${suffix}`,
      icon: "🚀",
      cover: {
        type: "gradient",
        value: "linear-gradient(135deg, #2f7d57 0%, #3f6d7a 100%)",
      },
      body: [
        "[[toc]]",
        "",
        "# Canvas Overview",
        "",
        "Keep GFM+ Markdown canonical with zero ProseMirror JSON in Postgres.",
        "",
        "> [!TIP]",
        "> Debounced auto-save coalesces edits within 5 minutes while checkpoints stay explicit.",
        "",
        "## Block Matrix",
        "",
        "| Block | Storage | Status |",
        "| --- | --- | --- |",
        "| Callout | GFM alert | Ready |",
        "| Toggle | Details tag | Ready |",
        "",
        "<details>",
        "<summary>Inline comment anchor strategy</summary>",
        "",
        "Store quote, prefix, and suffix columns separately from Markdown.",
        "",
        "</details>",
        "",
        "```ts",
        "export const DOCUMENT_BODY_MAX_LENGTH = 500_000;",
        "```",
        "",
        `![System diagram](/api/document-files/${imgFile.id})`,
      ].join("\n"),
    },
  );

  await action(page, "documents.comment.create", {
    documentId: subDoc.id,
    body: "Confirmed 500k cap and clean Markdown round-trip.",
    anchorQuote: "GFM+ Markdown canonical",
    anchorPrefix: "Keep ",
    anchorSuffix: " with zero ProseMirror",
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/documents?documentId=${subDoc.id}`);

  const editor = page.getByRole("textbox", {
    name: "Document content",
    exact: true,
  });
  await expect(editor.locator(".oe-callout")).toBeVisible();
  await expect(editor.locator(".oe-toggle")).toBeVisible();
  await expect(editor.locator(".oe-code-block")).toBeVisible();
  await expect(editor.locator(".oe-toc")).toBeVisible();
  await expect(editor.locator(".oe-comment-highlight")).toBeVisible();
  await expect
    .poll(() =>
      editor
        .locator(`img[src="/api/document-files/${imgFile.id}"]`)
        .evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0),
    )
    .toBe(true);

  await page.locator("article .document-comments-toggle").click();
  await expect(
    page.getByRole("complementary", { name: "Comments", exact: true }),
  ).toBeVisible();

  await setTheme(page, "light");
  await page.screenshot({
    path: path.join(visualQaDir, "documents-canvas-light-desktop.png"),
  });

  await setTheme(page, "dark");
  await page.screenshot({
    path: path.join(visualQaDir, "documents-canvas-dark-desktop.png"),
  });

  // Mobile 390x844 (collapse sidebar and close comments panel for clean canvas check)
  await page
    .getByRole("button", { name: "Close comments", exact: true })
    .click();
  await page.setViewportSize({ width: 390, height: 844 });
  await page
    .getByRole("button", { name: "Collapse sidebar", exact: true })
    .click();
  await expect(editor).toBeVisible();
  await setTheme(page, "light");
  await assertNoHorizontalOverflow(page);
  await page.screenshot({
    path: path.join(visualQaDir, "documents-canvas-light-mobile.png"),
  });

  await setTheme(page, "dark");
  await assertNoHorizontalOverflow(page);
  await page.screenshot({
    path: path.join(visualQaDir, "documents-canvas-dark-mobile.png"),
  });
});
