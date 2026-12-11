import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  createDb,
  workspaceConnections,
  workspaceNotificationDeliveries,
} from "@owneverything/core";
import { authFixture as fixture } from "./auth-fixture.ts";
import { resetAuthTestState } from "./test-helpers.ts";

// "Approve from Slack" in the Approvals page (ADR 0063): an owner stores a
// workspace Slack app (manual botToken) and configures a shared approval
// channel, and can disconnect it cleanly.

test.use({ actionTimeout: 10_000 });

const BOT_TOKEN = "xoxb-disposable-fixture-token-0123456789";

async function withDb<T>(
  run: (db: ReturnType<typeof createDb>["db"]) => Promise<T>,
) {
  const connection = createDb(process.env["DATABASE_URL"]!);
  try {
    return await run(connection.db);
  } finally {
    await connection.close();
  }
}

/** Leave no Slack connection or queued delivery behind for other specs. */
const clearSlack = () =>
  withDb(async (db) => {
    await db
      .delete(workspaceNotificationDeliveries)
      .where(
        eq(workspaceNotificationDeliveries.organizationId, fixture.organizationId),
      );
    await db
      .delete(workspaceConnections)
      .where(
        and(
          eq(workspaceConnections.organizationId, fixture.organizationId),
          eq(workspaceConnections.provider, "slack"),
        ),
      );
  });

test.beforeEach(async () => {
  await resetAuthTestState();
  await clearSlack();
});
test.afterEach(clearSlack);

async function login(page: Page, email: string) {
  await page.goto("/login");
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(fixture.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Current work" })).toBeVisible();
}

async function slackConnections(page: Page) {
  const response = await page.request.post("/api/actions", {
    headers: { origin: fixture.origin },
    data: {
      action: "workspace.connection.list",
      input: { provider: "slack" },
      idempotencyKey: randomUUID(),
    },
  });
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()).result as Array<{
    scope: string;
    status: string;
    externalAccountId: string | null;
    secretKeys: string[];
    metadata: Record<string, unknown>;
  }>;
}

test("an owner connects the workspace's Slack app, updates the shared approval channel, and disconnects it", async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));

  await login(page, fixture.ownerEmail);
  await page.goto("/approvals");
  await page
    .getByRole("navigation", { name: "Approvals views" })
    .getByRole("button", { name: "Slack", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Approve from Slack", level: 1 }),
  ).toBeVisible();

  const view = page.getByRole("region", { name: "Approvals", exact: true });
  const app = page.getByRole("region", { name: "Slack app for this workspace" });

  // Store the workspace's Slack app. The token is sealed and never shown again.
  await app.getByLabel("Slack workspace ID").fill("T0BROWSERTEST");
  await app.getByLabel("Bot User OAuth Token").fill(BOT_TOKEN);
  await app.getByLabel("Approval channel ID (optional)").fill("C0BROWSERTEST");
  await app.getByRole("button", { name: "Connect Slack app" }).click();
  await expect(view.getByRole("status")).toContainText("Slack app saved.");
  await expect(
    app.getByText("Manual bot token (stored encrypted, never shown)"),
  ).toBeVisible();
  // Who sees a card posted to the channel stays stated beside the saved channel.
  await expect(
    app.getByText(
      "C0BROWSERTEST. Everyone in this channel sees every card, whether or not they can resolve it.",
    ),
  ).toBeVisible();
  await expect(app.getByRole("button", { name: "Disconnect" })).toBeVisible();
  expect(await page.content()).not.toContain(BOT_TOKEN);
  const stored = await slackConnections(page);
  expect(JSON.stringify(stored)).not.toContain(BOT_TOKEN);
  expect(stored).toMatchObject([
    {
      scope: "workspace",
      secretKeys: ["botToken"],
      metadata: { teamId: "T0BROWSERTEST", approvalChannelId: "C0BROWSERTEST" },
    },
  ]);

  // Update the shared approval channel ID.
  await app.getByLabel("Approval channel ID (optional)").fill("C0NEWCHANNEL");
  await app.getByRole("button", { name: "Save channel" }).click();
  await expect(view.getByRole("status")).toContainText("Approval channel updated.");
  await expect(
    app.getByText(
      "C0NEWCHANNEL. Everyone in this channel sees every card, whether or not they can resolve it.",
    ),
  ).toBeVisible();

  // The view is addressable and shows what is saved after a reload.
  await page.reload();
  await expect(
    page.getByRole("heading", { name: "Approve from Slack", level: 1 }),
  ).toBeVisible();
  await expect(app.getByText("T0BROWSERTEST")).toBeVisible();

  // Disconnecting asks first, then revokes the connection.
  await app.getByRole("button", { name: "Disconnect" }).click();
  const confirmation = page.getByRole("dialog", {
    name: "Disconnect the Slack app?",
  });
  await confirmation.getByRole("button", { name: "Disconnect" }).click();
  await expect(view.getByRole("status")).toHaveText("Slack app disconnected.");
  expect(
    (await slackConnections(page)).filter((row) => row.status === "active"),
  ).toEqual([]);
  expect(pageErrors).toEqual([]);
});

test("a member without approval access is not offered Slack linking", async ({
  page,
}) => {
  await login(page, fixture.editorEmail);
  await page.goto("/approvals");
  await expect(
    page.getByRole("heading", { name: "You do not have approval access" }),
  ).toBeVisible();
  await expect(
    page
      .getByRole("navigation", { name: "Approvals views" })
      .getByRole("button", { name: "Slack", exact: true }),
  ).toHaveCount(0);
});
