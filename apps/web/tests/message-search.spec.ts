import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { createDb, coreSchema } from "@owneverything/core";
import { authFixture as fixture } from "./auth-fixture.ts";
import { resetAuthTestState } from "./test-helpers.ts";

test.beforeEach(async () => {
  await resetAuthTestState(["messaging"]);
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
    .getByLabel("Search in", { exact: true })
    .selectOption("messaging.messages");
  await panel
    .getByLabel("Search workspace records", { exact: true })
    .fill(query);
  return panel;
}

test("message history search pages across channels, opens thread context, and replies through the existing composer", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await login(page);
  const prefix = `Decision archive ${randomUUID().slice(0, 8)}`;
  const channels = [];
  for (const name of ["Delivery", "Operations"])
    channels.push(
      await action(page, "messaging.channel.create", {
        name: `${prefix} ${name}`,
        visibility: "workspace",
      }),
    );
  const root = await action(page, "messaging.message.send", {
    channelId: channels[0].id,
    body: `${prefix} original decision`,
  });
  const match = await action(page, "messaging.message.send", {
    channelId: channels[0].id,
    parentId: root.id,
    body: `${prefix} historical reply`,
  });
  for (let n = 0; n < 31; n++)
    await action(page, "messaging.message.send", {
      channelId: channels[n % 2].id,
      body: `${prefix} later note ${n}`,
    });
  await page
    .getByLabel("Search all tasks", { exact: true })
    .fill("Keep my current work filter");
  const panel = await search(page, prefix);
  const results = panel.getByRole("region", {
    name: "Messages results",
    exact: true,
  });
  await expect(results.locator(".workspace-search-result")).toHaveCount(20);
  await results
    .getByRole("button", { name: "More messages", exact: true })
    .click();
  await expect(results.locator(".workspace-search-result")).toHaveCount(33);
  await panel.getByText(match.body, { exact: true }).click();
  const record = page.getByRole("dialog", {
    name: "Message",
    exact: true,
  });
  await expect(
    record.locator(".messaging-record > .messaging-message"),
  ).toContainText(match.body);
  await record
    .getByRole("button", { name: "Open thread context", exact: true })
    .click();
  await expect(
    record.getByRole("region", { name: "Thread messages", exact: true }),
  ).toContainText(root.body);
  await record
    .getByRole("textbox", { name: "Reply", exact: true })
    .fill(`${prefix} new reply`);
  await record
    .getByRole("button", { name: "Expand record panel", exact: true })
    .click();
  await expect(
    record.getByRole("textbox", { name: "Reply", exact: true }),
  ).toHaveValue(`${prefix} new reply`);
  await record.getByRole("button", { name: "Send reply", exact: true }).click();
  await expect(
    record.getByRole("region", { name: "Thread messages", exact: true }),
  ).toContainText(`${prefix} new reply`);
  const replies = await action(page, "messaging.message.list", {
    channelId: channels[0].id,
    parentId: root.id,
  });
  expect(
    replies.filter(
      (row: { body: string }) => row.body === `${prefix} new reply`,
    ),
  ).toHaveLength(1);
  await page.screenshot({
    path: test.info().outputPath("owneverything-message-record-desktop.png"),
  });
  await record
    .getByRole("button", { name: "Close record panel", exact: true })
    .click();
  await expect(
    page.getByLabel("Search all tasks", { exact: true }),
  ).toHaveValue("Keep my current work filter");
  await page.goto(
    `/?recordModule=messaging&recordType=message&recordId=${match.id}`,
  );
  await record
    .getByRole("link", { name: "Open in Messages", exact: true })
    .click();
  await expect(
    page.getByRole("region", { name: "Thread messages", exact: true }),
  ).toContainText(root.body);
  expect(errors).toEqual([]);
});

test("message records respect private grants, remove content on revocation, and open linked documents in the shared panel", async ({
  page,
  browser,
}) => {
  await login(page);
  const prefix = `Private history ${randomUUID().slice(0, 8)}`;
  let channel = await action(page, "messaging.channel.create", {
    name: prefix,
    visibility: "private",
  });
  const space = await action(page, "documents.space.create", {
    name: prefix,
    visibility: "workspace",
  });
  const doc = await action(page, "documents.document.create", {
    spaceId: space.id,
    title: `${prefix} document`,
    body: "A linked decision brief",
  });
  const message = await action(page, "messaging.message.send", {
    channelId: channel.id,
    body: `${prefix} decision`,
    documentId: doc.id,
  });
  const members = await action(page, "workspace.member.list", { limit: 100 });
  const viewerId = members.find(
    (member: { name: string }) => member.name === "Browser viewer",
  ).id;
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
  });
  const viewer = await context.newPage();
  try {
    await login(viewer, fixture.viewerEmail);
    const searchPanel = await search(viewer, prefix);
    await expect(
      searchPanel.getByRole("region", {
        name: "Messages results",
        exact: true,
      }),
    ).toContainText("No matches");
    await viewer.keyboard.press("Escape");
    channel = await action(page, "messaging.channel.share", {
      channelId: channel.id,
      expectedVersion: channel.version,
      userId: viewerId,
      add: true,
    });
    await viewer.goto(
      `/?recordModule=messaging&recordType=message&recordId=${message.id}`,
    );
    const record = viewer.getByRole("dialog", {
      name: "Message",
      exact: true,
    });
    await expect(record).toContainText(message.body);
    await record
      .getByRole("button", { name: "Open linked document", exact: true })
      .click();
    await expect(
      viewer.getByRole("dialog", { name: "Document", exact: true }),
    ).toContainText(doc.title);
    await viewer.goto(
      `/?recordModule=messaging&recordType=message&recordId=${message.id}`,
    );
    await record
      .getByRole("button", { name: "Open thread", exact: true })
      .click();
    await expect(
      record.getByRole("textbox", { name: "Reply", exact: true }),
    ).toHaveCount(0);
    await expect(record).toContainText(
      "Your workspace role can read messages but cannot post.",
    );
    await expect(
      record.getByRole("region", { name: "Thread messages", exact: true }),
    ).toContainText(message.body);
    await viewer.screenshot({
      path: test.info().outputPath("owneverything-message-record-mobile.png"),
    });
    expect(
      await viewer.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    await action(page, "messaging.channel.share", {
      channelId: channel.id,
      expectedVersion: channel.version,
      userId: viewerId,
      add: false,
    });
    await expect(record.getByRole("alert")).toContainText("unavailable", {
      timeout: 7000,
    });
    await expect(record.getByText(message.body, { exact: true })).toHaveCount(
      0,
    );
    await viewer.reload();
    await expect(record.getByRole("alert")).toContainText("unavailable");
  } finally {
    await context.close();
  }
});
