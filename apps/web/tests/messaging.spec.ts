import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { createDb, coreSchema } from "@owneverything/core";
import { authFixture as fixture } from "./auth-fixture.ts";
import { resetAuthTestState } from "./test-helpers.ts";

test.beforeEach(async () => {
  await resetAuthTestState(["messaging"]);
});
async function login(page: Page, email: string) {
  await page.goto("/login");
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(fixture.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Current work" }),
  ).toBeVisible();
  await page.goto("/messaging");
  await expect(
    page.getByRole("heading", { name: "Messages", exact: true }),
  ).toBeVisible();
}
/** The sidebar's button: an empty workspace offers New channel on the page too. */
const newChannel = (page: Page) =>
  page
    .getByRole("navigation", { name: "Conversations", exact: true })
    .getByRole("button", { name: "New channel", exact: true });
async function createChannel(page: Page, name: string, visibility = "private") {
  await newChannel(page).click();
  await page.getByLabel("Channel name", { exact: true }).fill(name);
  await page
    .getByLabel("Channel visibility", { exact: true })
    .selectOption(visibility);
  const created = page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/actions") &&
      response.request().postDataJSON()?.action === "messaging.channel.create",
  );
  await page
    .getByRole("button", { name: "Create channel", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name, exact: true }),
  ).toBeVisible();
  await expect(page.getByLabel("Message", { exact: true })).toBeVisible();
  const response = await created;
  expect(response.ok()).toBe(true);
  return (await response.json()).result as { id: string; name: string };
}
async function pick(page: Page, label: string, search: string, option: string) {
  await page.getByRole("button", { name: label, exact: true }).click();
  await page.getByRole("searchbox", { name: search, exact: true }).fill(option);
  await page.getByRole("option", { name: option, exact: true }).click();
}
async function api(page: Page, action: string, input: unknown) {
  return page.evaluate(
    async ({ action, input }) => {
      const response = await fetch("/api/actions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action,
          input,
          idempotencyKey: crypto.randomUUID(),
        }),
      });
      return { status: response.status, body: await response.json() };
    },
    { action, input },
  );
}

test("two teammates share a private channel, thread, unread work and a permission-aware document link; revocation removes live access", async ({
  page,
  browser,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const context = await browser.newContext(),
    teammate = await context.newPage();
  teammate.on("pageerror", (e) => errors.push(e.message));
  try {
    await login(page, fixture.ownerEmail);
    await login(teammate, fixture.editorEmail);
    const name = `Launch ${randomUUID().slice(0, 8)}`;
    await createChannel(page, name);
    await expect(
      teammate.getByRole("button", { name: new RegExp(name) }),
    ).toHaveCount(0);
    await page
      .getByRole("button", {
        name: "Manage private channel members",
        exact: true,
      })
      .click();
    await pick(page, "Add member", "Search teammates…", "Browser editor");
    await page
      .getByRole("button", { name: "Add to channel", exact: true })
      .click();
    await expect(
      page.getByRole("button", { name: "Remove Browser editor", exact: true }),
    ).toBeVisible();
    await page
      .getByRole("dialog", { name: "Manage private channel members" })
      .getByRole("button", { name: "Close panel", exact: true })
      .click();
    await expect(
      teammate.getByRole("button", { name: new RegExp(name) }),
    ).toBeVisible({ timeout: 10000 });
    await teammate.getByRole("button", { name: new RegExp(name) }).click();
    const space = await api(page, "documents.space.create", {
      name: `Private ${name}`,
      visibility: "private",
    });
    expect(space.status).toBe(200);
    const doc = await api(page, "documents.document.create", {
      spaceId: space.body.result.id,
      title: `Brief ${name}`,
      body: "Private launch context",
    });
    expect(doc.status).toBe(200);
    await page
      .getByLabel("Message", { exact: true })
      .fill(`Launch is 50% complete. Please review the brief. (${name})`);
    await page
      .getByRole("button", { name: "Link a document", exact: true })
      .click();
    await pick(page, "Document space", "Search spaces…", `Private ${name}`);
    await pick(page, "Linked document", "Search documents…", `Brief ${name}`);
    await page
      .getByRole("button", { name: "Link a document", exact: true })
      .click();
    await page
      .getByRole("button", { name: "Link a document", exact: true })
      .click();
    await expect(
      page.getByRole("button", { name: "Linked document", exact: true }),
    ).toHaveText(`Brief ${name}`);
    await page
      .getByRole("button", { name: "Mention teammates", exact: true })
      .click();
    await pick(
      page,
      "Notify teammates",
      "Search participants…",
      "Browser editor",
    );
    // The list stays open for more people; Escape closes it and keeps the choice.
    await page.keyboard.press("Escape");
    await expect(
      page.getByRole("button", { name: "Notify teammates", exact: true }),
    ).toHaveText("Browser editor");
    await page
      .getByRole("button", { name: "Send message", exact: true })
      .click();
    const text = `Launch is 50% complete. Please review the brief. (${name})`;
    await expect(
      teammate
        .locator(".messaging-main-stream")
        .getByText(text, { exact: true }),
    ).toBeVisible({
      timeout: 10000,
    });
    await teammate
      .getByRole("button", { name: "Open linked document", exact: true })
      .click();
    await expect(
      teammate.getByText(
        "This document is unavailable or you do not have access.",
      ),
    ).toBeVisible();
    await expect(
      teammate.getByText("Private launch context", { exact: true }),
    ).toHaveCount(0);
    await page
      .getByRole("button", { name: "Open linked document", exact: true })
      .click();
    await expect(
      page.getByText("Private launch context", { exact: true }),
    ).toBeVisible();
    await teammate
      .getByRole("button", { name: "Reply in thread", exact: true })
      .click();
    await teammate
      .getByLabel("Reply", { exact: true })
      .fill("I will review the launch checklist.");
    await teammate
      .getByRole("button", { name: "Send reply", exact: true })
      .click();
    await expect(
      page.getByRole("button", { name: "1 reply", exact: true }),
    ).toBeVisible({ timeout: 10000 });
    await page.getByRole("button", { name: "1 reply", exact: true }).click();
    await expect(
      page.getByText("I will review the launch checklist.", { exact: true }),
    ).toBeVisible();
    await teammate
      .getByRole("button", { name: "Mark all read", exact: true })
      .click();
    await expect(
      teammate.getByRole("button", { name: "Marked read", exact: true }),
    ).toBeVisible();
    await page
      .getByLabel("Message", { exact: true })
      .fill("A new update after your read marker.");
    await page
      .getByRole("button", { name: "Send message", exact: true })
      .click();
    const channelButton = teammate.getByRole("button", {
      name: new RegExp(name),
    });
    await expect(
      channelButton.getByLabel("1 unread", { exact: true }),
    ).toBeVisible({ timeout: 10000 });
    await teammate.reload();
    await expect(
      channelButton.getByLabel("1 unread", { exact: true }),
    ).toBeVisible();
    await channelButton.click();
    await teammate
      .getByRole("button", { name: "Search this conversation", exact: true })
      .click();
    await teammate.getByLabel("Search messages", { exact: true }).fill("50%");
    await teammate.getByRole("button", { name: "Search", exact: true }).click();
    await expect(
      teammate.getByText("Results for “50%”", { exact: true }),
    ).toBeVisible();
    await teammate
      .locator(".messaging-search")
      .getByRole("button", { name: "1 reply", exact: true })
      .click();
    await expect(
      teammate.getByRole("dialog", { name: "Search this conversation" }),
    ).toHaveCount(0);
    await expect(
      teammate.getByRole("complementary", { name: "Thread", exact: true }),
    ).toBeVisible();
    await teammate
      .getByRole("button", { name: "Close thread", exact: true })
      .click();
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({
      path: "/tmp/owneverything-messaging-desktop.png",
      fullPage: true,
    });
    await page.setViewportSize({ width: 390, height: 844 });
    // Narrowing with the sidebar open leaves it open as a drawer over the page.
    await page
      .getByRole("button", { name: "Collapse sidebar", exact: true })
      .click();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    await page.screenshot({
      path: "/tmp/owneverything-messaging-mobile.png",
      fullPage: true,
    });
    await page
      .getByRole("button", {
        name: "Manage private channel members",
        exact: true,
      })
      .click();
    await page
      .getByRole("button", { name: "Remove Browser editor", exact: true })
      .click();
    await expect(
      teammate.getByRole("heading", {
        name: "This conversation is unavailable",
        exact: true,
      }),
    ).toBeVisible({ timeout: 10000 });
    await expect(teammate.getByText(text, { exact: true })).toHaveCount(0);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});

test("direct messages stay private and a lost send response can be retried without duplicate delivery", async ({
  page,
  browser,
}) => {
  await login(page, fixture.ownerEmail);
  await page
    .getByRole("button", { name: "New direct message", exact: true })
    .click();
  await pick(page, "Teammate", "Search teammates…", "Browser editor");
  await page
    .getByRole("button", { name: "Open conversation", exact: true })
    .click();
  await expect(page.getByLabel("Message", { exact: true })).toBeVisible();
  const body = `Direct update ${randomUUID().slice(0, 8)}`;
  let dropped = false;
  await page.route("**/api/actions", async (route) => {
    if (
      route.request().postDataJSON().action === "messaging.message.send" &&
      !dropped
    ) {
      dropped = true;
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error: "Simulated lost response" }),
      });
    } else await route.continue();
  });
  await page.getByLabel("Message", { exact: true }).fill(body);
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText(
    "Your draft is preserved",
  );
  await expect(page.getByLabel("Message", { exact: true })).toHaveValue(body);
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await expect(page.getByLabel("Message", { exact: true })).toHaveValue("");
  await expect(page.getByText(body, { exact: true })).toHaveCount(1);
  const context = await browser.newContext(),
    viewer = await context.newPage();
  try {
    await login(viewer, fixture.viewerEmail);
    await expect(viewer.getByText(body, { exact: true })).toHaveCount(0);
    await expect(
      viewer.getByRole("button", { name: "New channel", exact: true }),
    ).toHaveCount(0);
    await createChannel(
      page,
      `Everyone ${randomUUID().slice(0, 8)}`,
      "workspace",
    );
    const heading = await page
      .getByRole("region", { name: "Conversation", exact: true })
      .getByRole("heading", { level: 1 })
      .innerText();
    await expect(
      viewer.getByRole("button", { name: heading, exact: true }),
    ).toBeVisible({ timeout: 10000 });
    await viewer.getByRole("button", { name: heading, exact: true }).click();
    await expect(
      viewer.getByText(
        "Your workspace role can read messages but cannot post.",
      ),
    ).toBeVisible();
    await expect(viewer.getByLabel("Message", { exact: true })).toHaveCount(0);
  } finally {
    await context.close();
  }
});

test("live catch-up preserves a burst larger than one page and refreshes old thread counts", async ({
  page,
}) => {
  await login(page, fixture.ownerEmail);
  const name = `Burst ${randomUUID().slice(0, 8)}`;
  const { id: channelId } = await createChannel(page, name, "workspace");
  const first = await api(page, "messaging.message.send", {
    channelId,
    body: "Keep this first root visible",
  });
  const timeline = page.locator(".messaging-main-stream .messaging-timeline");
  await expect(
    timeline.getByText("Keep this first root visible", { exact: true }),
  ).toBeVisible({ timeout: 10000 });
  const statuses = await page.evaluate(
    async ({ channelId }) =>
      Promise.all(
        Array.from({ length: 55 }, async (_, i) => {
          const response = await fetch("/api/actions", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              action: "messaging.message.send",
              input: { channelId, body: `Burst message ${i + 1}` },
              idempotencyKey: crypto.randomUUID(),
            }),
          });
          return response.status;
        }),
      ),
    { channelId },
  );
  expect(statuses.every((s) => s === 200)).toBe(true);
  await expect(timeline.locator(".messaging-message")).toHaveCount(56, {
    timeout: 10000,
  });
  await api(page, "messaging.message.send", {
    channelId,
    parentId: first.body.result.id,
    body: "A reply to the oldest loaded root",
  });
  await expect(
    timeline.getByRole("button", { name: "1 reply", exact: true }),
  ).toBeVisible({ timeout: 10000 });
  await page.reload();
  await page.getByRole("button", { name: new RegExp(name) }).click();
  await expect(timeline.locator(".messaging-message")).toHaveCount(50);
  await timeline
    .getByRole("button", { name: "Load older messages", exact: true })
    .click();
  await expect(timeline.locator(".messaging-message")).toHaveCount(56);
  await timeline.evaluate((el) => {
    el.scrollTop = 100;
  });
  await api(page, "messaging.message.send", {
    channelId,
    body: "Arrived while reading history",
  });
  await expect(
    page.getByRole("button", { name: "New messages ↓", exact: true }),
  ).toBeVisible({ timeout: 10000 });
  expect(await timeline.evaluate((el) => el.scrollTop)).toBeLessThan(200);
  await page
    .getByRole("button", { name: "New messages ↓", exact: true })
    .click();
  await expect
    .poll(() =>
      timeline.evaluate(
        (el) => el.scrollHeight - el.scrollTop - el.clientHeight,
      ),
    )
    .toBeLessThan(60);
});

test("keyboard composition, per-conversation drafts, accessible pickers and mobile navigation", async ({
  page,
}) => {
  await login(page, fixture.ownerEmail);
  const name = `Keyboard ${randomUUID().slice(0, 8)}`;
  await createChannel(page, name, "workspace");
  const input = page.getByRole("textbox", { name: "Message", exact: true });
  const sidebar = page.locator("#context-sidebar");
  await expect(
    sidebar.getByRole("button", { name, exact: true }),
  ).toBeVisible();
  await expect(page.locator("main .messaging-inline-nav")).toHaveCount(0);
  await input.fill("First line");
  await input.press("Shift+Enter");
  await input.pressSequentially("Second line");
  await expect(input).toHaveValue("First line\nSecond line");
  await input.dispatchEvent("keydown", {
    key: "Enter",
    code: "Enter",
    isComposing: true,
  });
  await expect(input).toHaveValue("First line\nSecond line");
  await input.press("Enter");
  await expect(
    page.getByText("First line\nSecond line", { exact: true }),
  ).toBeVisible();
  await expect(input).toHaveValue("");
  await expect(input).toBeFocused();
  await expect(
    page.getByRole("button", { name: "Send message", exact: true }),
  ).toBeDisabled();
  await input.fill("Remember this draft");
  await page
    .getByRole("button", { name: "New direct message", exact: true })
    .click();
  const dialog = page.getByRole("dialog", { name: "New direct message" });
  await dialog.getByRole("button", { name: "Teammate", exact: true }).click();
  const search = page.getByRole("searchbox", {
    name: "Search teammates…",
    exact: true,
  });
  await search.fill("Browser editor");
  await search.press("ArrowDown");
  await search.press("Enter");
  await dialog
    .getByRole("button", { name: "Open conversation", exact: true })
    .click();
  await expect(input).toHaveValue("");
  await input.fill("A separate direct draft");
  await sidebar.getByRole("button", { name, exact: true }).click();
  await expect(input).toHaveValue("Remember this draft");
  await input.press("Alt+k");
  const switcher = page.getByRole("searchbox", {
    name: "Search conversations",
    exact: true,
  });
  await expect(switcher).toBeFocused();
  await switcher.fill(name);
  await switcher.press("Enter");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(input).toHaveValue("Remember this draft");
  // The workspace search keeps its shortcut on Messages, as on every page.
  await input.press("ControlOrMeta+k");
  const palette = page.getByRole("dialog", {
    name: "Search workspace",
    exact: true,
  });
  await expect(palette).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(palette).toHaveCount(0);

  await page
    .getByRole("button", { name: "Reply in thread", exact: true })
    .click();
  const reply = page.getByRole("textbox", { name: "Reply", exact: true });
  await reply.fill("A thread draft");
  await reply.press("Escape");
  await expect(reply).toHaveCount(0);
  await page
    .getByRole("button", { name: "Reply in thread", exact: true })
    .click();
  await expect(reply).toHaveValue("A thread draft");
  await reply.press("Enter");
  await expect(
    page
      .getByRole("complementary", { name: "Thread", exact: true })
      .getByText("A thread draft", { exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Close thread", exact: true }).click();
  await newChannel(page).click();
  await expect(
    page.getByRole("dialog", { name: "New channel", exact: true }),
  ).toBeVisible();
  await page.getByLabel("Channel name", { exact: true }).press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(newChannel(page)).toBeFocused();
  await page.setViewportSize({ width: 390, height: 844 });
  await page
    .getByRole("button", { name: "Collapse sidebar", exact: true })
    .click();
  await expect(input).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  const box = await input.boundingBox();
  expect(box!.y + box!.height).toBeLessThan(844);
  await page
    .getByRole("button", { name: "Toggle sidebar", exact: true })
    .click();
  await sidebar
    .getByRole("searchbox", { name: "Find a conversation" })
    .press("Escape");
  await expect(sidebar).not.toBeVisible();
  await expect(
    page.getByRole("button", { name: "Toggle sidebar", exact: true }),
  ).toBeFocused();
  await page
    .getByRole("button", { name: "Toggle sidebar", exact: true })
    .click();
  await sidebar.getByRole("button", { name, exact: true }).click();
  await expect(sidebar).not.toBeVisible();
  await expect(input).toHaveValue("Remember this draft");
  await page.emulateMedia({ colorScheme: "dark" });
  await page.screenshot({ path: "/tmp/messaging-ux-mobile-dark.png" });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page
    .getByRole("button", { name: "Toggle sidebar", exact: true })
    .click();
  await page.screenshot({ path: "/tmp/messaging-ux-desktop-dark.png" });
  await page.emulateMedia({ colorScheme: "light" });
  await page.screenshot({ path: "/tmp/messaging-ux-desktop-light.png" });
});

test("authors edit, delete and react; grouping, the unread divider and shortcuts help teammates scan", async ({
  page,
  browser,
}) => {
  test.setTimeout(90000);
  await login(page, fixture.ownerEmail);
  const name = `Interactions ${randomUUID().slice(0, 8)}`;
  const channel = await createChannel(page, name, "workspace");
  const input = page.getByRole("textbox", { name: "Message", exact: true });
  const timeline = page.getByRole("region", { name: "Channel messages" });
  await input.fill("Morning check-in");
  await input.press("Enter");
  await expect(timeline.getByText("Morning check-in")).toBeVisible();
  await input.fill("Follow-up detail with a typo");
  await input.press("Enter");
  await expect(
    timeline.getByText("Follow-up detail with a typo"),
  ).toBeVisible();
  await expect(timeline.locator(".messaging-message.grouped")).toHaveCount(1);

  await input.press("ArrowUp");
  const edit = page.getByRole("textbox", { name: "Edit message", exact: true });
  await expect(edit).toHaveValue("Follow-up detail with a typo");
  await edit.fill("Follow-up detail, corrected");
  await edit.press("Enter");
  await expect(edit).toHaveCount(0);
  await expect(timeline.getByText("Follow-up detail, corrected")).toBeVisible();
  await expect(timeline.getByText("(edited)")).toBeVisible();

  const first = timeline
    .locator(".messaging-message")
    .filter({ hasText: "Morning check-in" });
  await first.hover();
  await first
    .getByRole("button", { name: "Add reaction", exact: true })
    .click();
  await first
    .getByRole("button", { name: "React with 👍", exact: true })
    .click();
  await expect(
    first.getByRole("button", { name: "👍 1, including you", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");

  const context = await browser.newContext();
  const teammate = await context.newPage();
  await login(teammate, fixture.editorEmail);
  // The Unread view lists the conversation too; open it from the sidebar.
  await teammate
    .locator("#context-sidebar")
    .getByRole("button", { name: new RegExp(name) })
    .click();
  const theirs = teammate.getByRole("region", { name: "Channel messages" });
  await expect(
    theirs.getByRole("separator", {
      name: "New since you last marked this conversation read",
    }),
  ).toBeVisible();
  const shared = theirs
    .locator(".messaging-message")
    .filter({ hasText: "Morning check-in" });
  await expect(
    shared.getByRole("button", { name: "Edit message" }),
  ).toHaveCount(0);
  await expect(
    shared.getByRole("button", { name: "Delete message" }),
  ).toHaveCount(0);
  await shared.getByRole("button", { name: "👍 1", exact: true }).click();
  await expect(
    shared.getByRole("button", { name: "👍 2, including you", exact: true }),
  ).toBeVisible();
  await expect(
    first.getByRole("button", { name: "👍 2, including you", exact: true }),
  ).toBeVisible({ timeout: 10000 });

  await first.hover();
  await first
    .getByRole("button", { name: "Delete message", exact: true })
    .click();
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(first).toHaveCount(0);
  await expect(timeline.getByText("This message was deleted.")).toBeVisible();
  await expect(theirs.getByText("This message was deleted.")).toBeVisible({
    timeout: 10000,
  });
  await expect(theirs.getByText("Morning check-in")).toHaveCount(0);
  const listed = await api(page, "messaging.message.list", {
    channelId: channel.id,
  });
  expect(listed.body.result[0].body).toBe("");

  await timeline.focus();
  await page.keyboard.press("?");
  const help = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await expect(help).toContainText("Edit your last message");
  await page.keyboard.press("Escape");
  await expect(help).toHaveCount(0);
  const heading = page.getByRole("heading", { name, exact: true });
  await page.keyboard.press("Alt+ArrowDown");
  await expect(heading).toHaveCount(0);
  await page.keyboard.press("Alt+ArrowUp");
  await expect(heading).toBeVisible();
  await context.close();
});
