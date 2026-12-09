import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { createDb, coreSchema, workspaceNotifications } from "@owneverything/core";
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
  await expect(page.getByRole("heading", { name: "Current work" })).toBeVisible();
}
async function action(page: Page, name: string, input: unknown) {
  const response = await page.request.post("/api/actions", {
    headers: { origin: fixture.origin },
    data: { action: name, input, idempotencyKey: randomUUID() },
  });
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()).result;
}

test("the unified inbox merges sources, filters, acknowledges by keyboard and in bulk, and honours quiet settings", async ({
  page,
  browser,
}) => {
  test.setTimeout(90_000);
  const db = createDb(process.env.DATABASE_URL!);
  try {
    await db.db.delete(coreSchema.rateLimit);
    await login(page, fixture.ownerEmail);
    let editorId: string | undefined;
    let after: string | undefined;
    do {
      const members = await action(page, "workspace.member.list", {
        limit: 100,
        ...(after ? { after } : {}),
      });
      editorId = members.find(
        (member: { name: string }) => member.name === "Browser editor",
      )?.id;
      after = members.length === 100 ? members.at(-1)?.id : undefined;
    } while (!editorId && after);
    expect(editorId).toBeTruthy();
    const prefix = `notify-${randomUUID().slice(0, 8)}`;
    const channel = await action(page, "messaging.channel.create", {
      name: prefix,
      visibility: "workspace",
    });
    for (let n = 0; n < 3; n++)
      await action(page, "messaging.message.send", {
        channelId: channel.id,
        body: `${prefix} update ${n}`,
        mentionIds: [editorId],
      });
    // A fictional notification from another source whose record is gone.
    const missingTitle = `${prefix} task that no longer exists`;
    await db.db.insert(workspaceNotifications).values({
      organizationId: fixture.organizationId,
      id: randomUUID(),
      recipientId: editorId!,
      source: "projects",
      kind: "assigned",
      dedupKey: `${prefix}:missing`,
      title: missingTitle,
      summary: "Fictional record for the browser test",
      recordModule: "projects",
      recordType: "task",
      recordId: randomUUID(),
      actor: { kind: "service", id: "browser-test" },
    });

    const context = await browser.newContext({
      viewport: { width: 1440, height: 1000 },
    });
    const editor = await context.newPage();
    const errors: string[] = [];
    editor.on("pageerror", (error) => errors.push(error.message));
    try {
      await login(editor, fixture.editorEmail);
      await expect(
        editor
          .getByRole("navigation", { name: "Main navigation" })
          .getByRole("link", { name: /^Notifications, \d+\+? unread notifications$/ }),
      ).toBeVisible();
      await editor
        .getByRole("button", { name: "Notifications", exact: true })
        .click();
      await expect(editor).toHaveURL(/home=notifications/);
      const inbox = editor.getByRole("region", {
        name: "Notifications",
        exact: true,
      });
      const mine = inbox.locator("tbody tr").filter({ hasText: prefix });
      const mentions = inbox
        .locator("tbody tr")
        .filter({ hasText: `Browser owner mentioned you in #${prefix}` });
      await expect(mentions).toHaveCount(3);
      await expect(mine).toHaveCount(4);
      // Message text is never copied into the notification.
      await expect(inbox).not.toContainText(`${prefix} update`);

      // Filter by source and kind.
      await inbox.getByLabel("App", { exact: true }).selectOption("projects");
      await expect(mine).toHaveCount(1);
      await inbox.getByLabel("App", { exact: true }).selectOption("");
      await inbox.getByLabel("Kind").selectOption("mention");
      await expect(mine).toHaveCount(3);
      // The bulk action cannot filter by kind, so it narrows to the rows shown.
      await expect(
        inbox.getByRole("button", { name: "Mark these done", exact: true }),
      ).toBeVisible();
      await inbox.getByLabel("App", { exact: true }).selectOption("messaging");
      await expect(mentions).toHaveCount(3);

      // Keyboard: Enter opens through the module's own panel; e marks done.
      await mentions
        .first()
        .getByRole("button", { name: `Browser owner mentioned you in #${prefix}`, exact: true })
        .focus();
      await editor.keyboard.press("Enter");
      const record = editor.getByRole("dialog", {
        name: "Message",
        exact: true,
      });
      await expect(record).toContainText(`${prefix} update 2`);
      await record
        .getByRole("button", { name: "Close record panel", exact: true })
        .click();
      await mentions
        .first()
        .getByRole("button", { name: `Browser owner mentioned you in #${prefix}`, exact: true })
        .focus();
      await editor.keyboard.press("j");
      await editor.keyboard.press("k");
      await editor.keyboard.press("e");
      await expect(mentions).toHaveCount(2);
      await expect(inbox.getByRole("status")).toContainText("Marked done");

      // Bulk acknowledge the selected rows.
      for (const row of await mentions.all())
        await row.getByRole("checkbox").check();
      await inbox
        .getByRole("button", { name: "Mark selected done (2)", exact: true })
        .click();
      await expect(mentions).toHaveCount(0);
      const show = inbox.getByRole("group", { name: "Show", exact: true });
      await show.getByRole("button", { name: "All", exact: true }).click();
      await expect(mentions).toHaveCount(3);
      await expect(mentions.first()).toContainText("Done");
      await show.getByRole("button", { name: "Unread", exact: true }).click();
      await inbox.getByLabel("Kind").selectOption("");
      await inbox.getByLabel("App", { exact: true }).selectOption("");

      // A record you cannot read opens to its module's unavailable state.
      const missing = inbox.locator("tbody tr").filter({ hasText: missingTitle });
      await missing.getByRole("button", { name: missingTitle, exact: true }).click();
      const task = editor.getByRole("dialog", { name: "Task", exact: true });
      await expect(task).toBeVisible();
      await expect(task).not.toContainText("Fictional record");
      await task
        .getByRole("button", { name: "Close record panel", exact: true })
        .click();
      await expect(missing).toHaveCount(1);

      // Muting a source hides it here; storage is unchanged.
      await inbox
        .getByRole("button", { name: "Quiet settings", exact: true })
        .click();
      const quiet = editor.getByRole("dialog", {
        name: "Quiet settings",
        exact: true,
      });
      await quiet.getByRole("checkbox", { name: "Projects", exact: true }).check();
      await quiet
        .getByRole("button", { name: "Save quiet settings", exact: true })
        .click();
      await expect(quiet.getByText("Quiet settings saved.")).toBeVisible();
      await expect(missing).toHaveCount(0);
      const [stored] = await db.db
        .select()
        .from(workspaceNotifications)
        .where(
          and(
            eq(workspaceNotifications.organizationId, fixture.organizationId),
            eq(workspaceNotifications.dedupKey, `${prefix}:missing`),
          ),
        );
      expect(stored?.acknowledgedAt).toBeNull();
      await quiet.getByRole("checkbox", { name: "Projects", exact: true }).uncheck();
      await quiet
        .getByRole("button", { name: "Save quiet settings", exact: true })
        .click();
      await expect(missing).toHaveCount(1);
      await quiet.getByRole("button", { name: "Close panel", exact: true }).click();

      await inbox.getByRole("button", { name: "Mark all done", exact: true }).click();
      await expect(mine).toHaveCount(0);
      await expect(
        editor
          .getByRole("navigation", { name: "Main navigation" })
          .getByRole("link", { name: "Notifications", exact: true }),
      ).toBeVisible();

      // The Notifications page keeps the same inbox behind sidebar views.
      await editor.goto("/notifications");
      const views = editor.getByRole("navigation", {
        name: "Notifications views",
      });
      await expect(
        editor.getByRole("heading", { name: "Unread notifications", level: 1 }),
      ).toBeVisible();
      await views.getByRole("button", { name: "All", exact: true }).click();
      await expect(mentions).toHaveCount(3);
      await expect(mentions.first()).toContainText("Done");
      await views
        .getByRole("button", { name: "Quiet settings", exact: true })
        .click();
      await expect(
        inbox.getByRole("checkbox", { name: "Projects", exact: true }),
      ).not.toBeChecked();

      await editor.setViewportSize({ width: 390, height: 844 });
      expect(
        await editor.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
      await editor.screenshot({
        path: test.info().outputPath("owneverything-notifications-mobile.png"),
      });
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  } finally {
    await db.close();
  }
});
