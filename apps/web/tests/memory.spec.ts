import { test, expect, type Page } from "@playwright/test";
import { createHmac, randomUUID } from "node:crypto";
import { createDb, coreSchema } from "@owneverything/core";
import { formatDateTime } from "@owneverything/core/web";
import { authFixture as fixture } from "./auth-fixture.ts";
import { resetAuthTestState } from "./test-helpers.ts";

test.beforeEach(async () => {
  await resetAuthTestState(["support"]);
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
async function deliver(page: Page, event: object) {
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const body = JSON.stringify({
    type: "event_callback",
    team_id: "TTEST",
    api_app_id: "ATEST",
    event_id: `Ev${randomUUID()}`,
    event,
  });
  const signature = `v0=${createHmac("sha256", "disposable-slack-signing-secret-for-tests").update(`v0:${timestamp}:${body}`).digest("hex")}`;
  const response = await page.request.post("/api/slack/events", {
    headers: {
      "content-type": "application/json",
      "x-slack-request-timestamp": timestamp,
      "x-slack-signature": signature,
    },
    data: body,
  });
  expect(response.status(), await response.text()).toBe(200);
}
test("Slack capture, private review, retry-safe publication, company access and source invalidation", async ({
  page,
  browser,
}) => {
  test.setTimeout(90_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await login(page, fixture.ownerEmail);
  await page.goto("/memory");
  await page
    .getByRole("button", { name: "Published briefs", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Connect channel", exact: true })
    .click();
  const dialog = page.getByRole("dialog", {
    name: "Connect a Slack channel",
    exact: true,
  });
  const channelId = `C${randomUUID().replaceAll("-", "").slice(0, 20).toUpperCase()}`;
  const name = `Customer ${channelId}`;
  await dialog.getByLabel("Channel name", { exact: true }).fill(name);
  await dialog.getByLabel("Slack workspace ID", { exact: true }).fill("TTEST");
  await dialog.getByLabel("Slack channel ID", { exact: true }).fill(channelId);
  await dialog
    .getByLabel("Slack workspace URL", { exact: true })
    .fill("https://example.slack.com");
  await dialog
    .getByRole("button", { name: "Connect channel", exact: true })
    .click();
  await expect(dialog).not.toBeVisible();
  // The new channel's view opens empty. Refresh is inert until that first load ends.
  await expect(
    page.getByRole("heading", { name: "No captured threads yet", exact: true }),
  ).toBeVisible();
  await deliver(page, {
    type: "message",
    channel: channelId,
    user: "UEXTERNAL",
    ts: "1800000000.000001",
    text: "Private customer request: export workspace records.",
  });
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  // A thread without a brief is named after the date of its first message.
  await page
    .getByRole("button", {
      name: `Slack thread from ${formatDateTime(new Date(1_800_000_000_000))}`,
      exact: true,
    })
    .click();
  const record = page.getByRole("dialog", {
    name: "Conversation review",
    exact: true,
  });
  await expect(
    record.getByRole("region", { name: "Captured source messages" }),
  ).toContainText("Private customer request");
  await record
    .getByLabel("Brief title", { exact: true })
    .fill(`Export ${channelId}`);
  await record
    .getByLabel("Problem and customer evidence", { exact: true })
    .fill("Customer requires a workspace export.");
  await record
    .getByLabel("Acceptance criteria", { exact: true })
    .fill("Download CSV containing authorized records only.");
  const keys: string[] = [];
  await page.route("**/api/actions", async (route) => {
    const body = route.request().postDataJSON();
    if (body?.action !== "memory.brief.save") return route.continue();
    keys.push(body.idempotencyKey);
    const response = await route.fetch();
    return keys.length === 1
      ? route.abort("failed")
      : route.fulfill({ response });
  });
  await record
    .getByRole("button", { name: "Save private brief", exact: true })
    .click();
  await expect(record.getByRole("alert")).toBeVisible();
  await record
    .getByRole("button", { name: "Save private brief", exact: true })
    .click();
  await expect(
    record.getByLabel("Coding agent ID", { exact: true }),
  ).toBeVisible();
  expect(keys).toHaveLength(2);
  expect(keys[0]).toBe(keys[1]);
  await page.unroute("**/api/actions");
  await record
    .getByLabel("Coding agent ID", { exact: true })
    .fill("browser-coding-reader");
  await record
    .getByLabel("Create a linked support ticket", { exact: true })
    .check();
  await record
    .getByRole("button", { name: "Review and publish", exact: true })
    .click();
  const confirmation = page.getByRole("dialog", {
    name: "Publish reviewed brief",
    exact: true,
  });
  await confirmation
    .getByRole("button", { name: "Publish brief", exact: true })
    .click();
  await expect(record).toContainText("Source version");
  await expect(
    record.getByRole("button", { name: "Open linked support ticket" }),
  ).toBeVisible();
  await record
    .getByLabel("Entry tags (comma-separated)", { exact: true })
    .fill("slack, export");
  await record
    .getByRole("button", { name: "Promote to knowledge entry", exact: true })
    .click();
  const promoteConfirm = page.getByRole("dialog", {
    name: "Promote to knowledge entry",
    exact: true,
  });
  await promoteConfirm
    .getByRole("button", { name: "Promote entry", exact: true })
    .click();
  await expect(
    record.getByRole("button", { name: "Open knowledge entry", exact: true }),
  ).toBeVisible();
  await page.screenshot({
    path: test.info().outputPath("memory-review-desktop.png"),
  });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await page.screenshot({
    path: test.info().outputPath("memory-review-mobile.png"),
  });

  const context = await browser.newContext();
  const viewer = await context.newPage();
  try {
    await login(viewer, fixture.viewerEmail);
    await viewer.goto("/memory");
    await expect(
      viewer.getByRole("button", { name: `Export ${channelId}`, exact: true }),
    ).toBeVisible();
    await viewer
      .getByRole("button", { name: "Published briefs", exact: true })
      .click();
    await viewer
      .getByRole("button", { name: `Export ${channelId}`, exact: true })
      .click();
    const published = viewer.getByRole("dialog", {
      name: "Published brief",
      exact: true,
    });
    await expect(published).toContainText(
      "Customer requires a workspace export",
    );
    await expect(published).not.toContainText("Private customer request:");
    await expect(
      published.getByRole("button", { name: "Save private brief" }),
    ).toHaveCount(0);
    await deliver(page, {
      type: "message",
      subtype: "message_changed",
      channel: channelId,
      event_ts: "1800000002.000001",
      message: {
        ts: "1800000000.000001",
        user: "UEXTERNAL",
        text: "Corrected requirements",
        edited: { ts: "1800000002.000001" },
      },
    });
    await expect(published).not.toContainText(
      "Customer requires a workspace export",
      { timeout: 10_000 },
    );
    await expect(record).toContainText("source or brief changed", {
      timeout: 10_000,
    });
    await expect(
      record.getByRole("button", { name: "Review and publish", exact: true }),
    ).toBeDisabled();
    await record
      .getByRole("button", { name: "Reload conversation", exact: true })
      .click();
    await expect(
      record.getByRole("region", { name: "Captured source messages" }),
    ).toContainText("Corrected requirements");
    await expect(record.getByLabel("Brief title", { exact: true })).toHaveValue(
      "",
    );
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});
