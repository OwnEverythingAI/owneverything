import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { createDb, coreSchema } from "@owneverything/core";
import { createPlatform } from "../src/server/platform.ts";
import { authFixture as fixture } from "./auth-fixture.ts";
import { resetAuthTestState } from "./test-helpers.ts";

test.beforeEach(async () => {
  await resetAuthTestState(["inbox", "support"]);
});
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
test("Inbox setup, private conversation, reviewed handoff and reply retries", async ({
  page,
  browser,
}) => {
  test.setTimeout(90000);
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await login(page, fixture.ownerEmail);
  await page.goto("/inbox");
  const views = page.getByRole("navigation", {
    name: "Inbox views",
    exact: true,
  });
  await expect(
    page.getByRole("heading", { name: "All mailboxes", exact: true, level: 1 }),
  ).toBeVisible();
  await expect(
    views.getByRole("button", { name: "All mailboxes", exact: true }),
  ).toHaveAttribute("aria-current", "page");
  await views.getByRole("button", { name: "Connections", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Connections", exact: true, level: 1 }),
  ).toBeVisible();
  await expect(
    views.getByRole("button", { name: "Connections", exact: true }),
  ).toHaveAttribute("aria-current", "page");
  // The test installation has no Google client, and the page says so.
  await expect(
    page
      .getByRole("status")
      .filter({ hasText: "Google mail is not configured" }),
  ).toBeVisible();
  const name = `Support ${randomUUID().slice(0, 8)}`;
  await page.getByLabel("Mailbox name", { exact: true }).fill(name);
  await page.getByRole("button", { name: "Add mailbox", exact: true }).click();
  const card = page
    .locator(".inbox-connection")
    .filter({ has: page.getByRole("heading", { name, exact: true }) });
  await expect(
    card.getByRole("button", { name: "Connect Google", exact: true }),
  ).toBeDisabled();
  const setup = await action(page, "inbox.setup.get", {}),
    mailbox = setup.mailboxes.find((m: { name: string }) => m.name === name);
  expect(mailbox).toBeTruthy();
  // Disposable provider fixture: drive the actual ingress action without Google or external mail.
  const platform = createPlatform(process.env.DATABASE_URL!);
  const leaseToken = randomUUID();
  try {
    await platform.db.execute(
      sql`update inbox_mailboxes set credential='disposable-never-used',email='support@example.test',lease_token=${leaseToken},lease_expires_at=${new Date(Date.now() + 180000).toISOString()} where organization_id=${fixture.organizationId} and id=${mailbox.id}`,
    );
    await platform.runtime.execute(
      "inbox.worker.sync",
      {
        id: mailbox.id,
        leaseToken,
        credentialVersion: 1,
        replyId: null,
        page: {
          messages: [
            {
              id: "browser-message",
              threadId: "browser-thread",
              from: "Customer <customer@example.test>",
              to: "support@example.test",
              subject: `Onboarding ${name}`,
              text: "Please confirm the next onboarding step.",
              sentAt: new Date().toISOString(),
              internetMessageId: "<browser@example.test>",
              outbound: false,
              hasAttachments: true,
            },
          ],
          deletedIds: [],
          complete: true,
          reset: false,
          cursor: {
            phase: "history",
            historyId: "1",
            pageToken: null,
            baseline: null,
          },
        },
      },
      {
        organizationId: fixture.organizationId,
        actor: { kind: "service", id: "inbox.worker" },
        permissions: ["inbox:run"],
      },
      randomUUID(),
    );
  } finally {
    await platform.close();
  }
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await views.getByRole("button", { name, exact: true }).click();
  await expect(
    page.getByRole("heading", { name, exact: true, level: 1 }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: new RegExp(`Onboarding ${name}`) })
    .click();
  const record = page.getByRole("dialog", {
    name: "Customer conversation",
    exact: true,
  });
  await expect(record).toContainText(
    "Please confirm the next onboarding step.",
  );
  await record
    .getByLabel("Reply", { exact: true })
    .fill("A reply that survives context changes");
  await record.getByLabel("Status", { exact: true }).selectOption("waiting");
  await record
    .getByRole("button", { name: "Save details", exact: true })
    .click();
  await expect(record.getByLabel("Reply", { exact: true })).toHaveValue(
    "A reply that survives context changes",
  );
  await expect(record.getByLabel("Status", { exact: true })).toHaveValue(
    "waiting",
  );
  const keys: string[] = [];
  await page.route("**/api/actions", async (route) => {
    const body = route.request().postDataJSON();
    if (body?.action !== "inbox.reply.save") return route.continue();
    keys.push(body.idempotencyKey);
    const response = await route.fetch();
    return keys.length === 1
      ? route.abort("failed")
      : route.fulfill({ response });
  });
  await record
    .getByRole("button", { name: "Save reply for review", exact: true })
    .click();
  await expect(record.getByRole("alert")).toBeVisible();
  await record
    .getByRole("button", { name: "Save reply for review", exact: true })
    .click();
  await expect(
    record.getByRole("button", { name: "Approve and queue send", exact: true }),
  ).toBeVisible();
  expect(keys).toHaveLength(2);
  expect(keys[0]).toBe(keys[1]);
  await page.unroute("**/api/actions");
  await record
    .getByRole("button", { name: "Approve and queue send", exact: true })
    .click();
  const confirmation = page.getByRole("dialog", {
    name: "Send reviewed reply",
    exact: true,
  });
  await confirmation
    .getByRole("button", { name: "Approve and queue send", exact: true })
    .click();
  await expect(
    record
      .locator(".inbox-review")
      .filter({ hasText: "A reply that survives" }),
  ).toContainText("Queued");
  await record
    .getByRole("button", { name: "Cancel reply", exact: true })
    .click();
  await expect(record).toContainText("Cancelled");
  await record
    .getByRole("button", { name: "Prepare support ticket", exact: true })
    .click();
  await record
    .getByLabel("Title", { exact: true })
    .fill(`Reviewed ticket ${name}`);
  await record
    .getByLabel("Description", { exact: true })
    .fill("Share only this reviewed summary.");
  await record
    .getByRole("button", { name: "Create reviewed ticket", exact: true })
    .click();
  await expect(
    record
      .getByRole("region", { name: "Linked records", exact: true })
      .getByRole("button", { name: new RegExp(`Reviewed ticket ${name}`) }),
  ).toBeVisible();
  // The ticket chooser names the ticket that is now linked.
  await expect(
    record.getByRole("button", { name: "Ticket", exact: true }),
  ).toContainText(`Reviewed ticket ${name}`);
  const link = page.url();
  await record
    .getByRole("heading", { name: `Onboarding ${name}`, exact: true })
    .scrollIntoViewIfNeeded();
  await page.screenshot({ path: test.info().outputPath("inbox-desktop.png") });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(
    await page.evaluate(() => {
      const list = document.querySelector(".module-page")!;
      return (
        document.documentElement.scrollWidth <= innerWidth &&
        list.scrollWidth <= list.clientWidth
      );
    }),
  ).toBe(true);
  await page.screenshot({ path: test.info().outputPath("inbox-mobile.png") });
  const context = await browser.newContext();
  const viewer = await context.newPage();
  try {
    await login(viewer, fixture.viewerEmail);
    await viewer.goto(link);
    await expect(
      viewer.getByRole("dialog", {
        name: "Customer conversation",
        exact: true,
      }),
    ).toContainText("unavailable");
  } finally {
    await context.close();
  }
  expect(errors).toEqual([]);
});
