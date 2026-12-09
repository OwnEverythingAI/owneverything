import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { createDb, coreSchema } from "@owneverything/core";
import { authFixture as fixture } from "./auth-fixture.ts";
import { resetAuthTestState } from "./test-helpers.ts";

test.beforeEach(async () => {
  await resetAuthTestState(["crm", "support", "messaging"]);
});
async function login(page: Page) {
  await page.goto("/login");
  await page.getByLabel("Email", { exact: true }).fill(fixture.editorEmail);
  await page.getByLabel("Password", { exact: true }).fill(fixture.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Current work" }),
  ).toBeVisible();
}
async function app(page: Page, name: string) {
  await page
    .getByRole("navigation", { name: "Main navigation", exact: true })
    .getByRole("link", { name, exact: true })
    .click();
}

test("creation panels preserve form drafts through expansion, protect pending saves, and restore trigger focus", async ({
  page,
}) => {
  await login(page);
  const companyResponse = await page.request.post("/api/actions", {
    headers: { origin: fixture.origin },
    data: {
      action: "crm.company.create",
      input: {
        name: `Panel customer ${randomUUID().slice(0, 8)}`,
        attributes: {},
      },
      idempotencyKey: randomUUID(),
    },
  });
  expect(companyResponse.ok(), await companyResponse.text()).toBe(true);
  const company = (await companyResponse.json()).result;
  await app(page, "CRM");
  const trigger = page.getByRole("button", { name: "New deal", exact: true });
  await trigger.click();
  const panel = page.getByRole("dialog", { name: "New deal", exact: true });
  await expect(panel).toHaveClass(/workspace-dialog/);
  const title = `Panel deal ${randomUUID().slice(0, 8)}`;
  await panel.getByLabel("Name", { exact: true }).fill(title);
  await panel.getByLabel("Value (USD)", { exact: true }).fill("4567.89");
  await panel.getByText("Find another company", { exact: true }).click();
  await panel.getByLabel("Find company", { exact: true }).fill(company.name);
  await panel.getByLabel("Company", { exact: true }).selectOption(company.id);
  const before = (await panel.boundingBox())!;
  expect(before.x + before.width).toBeCloseTo(page.viewportSize()!.width, 0);
  await panel
    .getByRole("button", { name: "Expand panel", exact: true })
    .click();
  await expect(panel).toHaveClass(/expanded/);
  expect((await panel.boundingBox())!.width).toBeGreaterThan(before.width);
  await expect(panel.getByLabel("Name", { exact: true })).toHaveValue(title);
  await expect(panel.getByLabel("Value (USD)", { exact: true })).toHaveValue(
    "4567.89",
  );
  await panel
    .getByRole("button", { name: "Collapse panel", exact: true })
    .click();
  await expect(panel.getByLabel("Name", { exact: true })).toHaveValue(title);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let saving!: () => void;
  const started = new Promise<void>((resolve) => {
    saving = resolve;
  });
  await page.route("**/api/actions", async (route) => {
    if (route.request().postDataJSON().action === "crm.deal.create") {
      saving();
      await gate;
    }
    await route.continue();
  });
  try {
    await panel.getByRole("button", { name: "Create deal", exact: true }).click();
    await started;
    await expect(
      panel.getByRole("button", { name: "Close panel", exact: true }),
    ).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(panel).toBeVisible();
    release();
    await expect(panel).toBeHidden();
    await expect(trigger).toBeFocused();
    await expect(
      page.getByRole("row").filter({ hasText: title }),
    ).toContainText("$4,567.89");
  } finally {
    release();
    await page.unrouteAll({ behavior: "wait" });
  }
  await trigger.click();
  await expect(panel).not.toHaveClass(/expanded/);
  await panel.getByRole("button", { name: "Close panel", exact: true }).click();
  await expect(panel).toBeHidden();
  await expect(trigger).toBeFocused();

  await app(page, "Projects");
  await page.getByRole("button", { name: "New project", exact: true }).click();
  const projectPanel = page.getByRole("dialog", {
    name: "New project",
    exact: true,
  });
  await projectPanel
    .getByLabel("Project name", { exact: true })
    .fill("A draft project");
  await projectPanel
    .getByRole("button", { name: "Expand panel", exact: true })
    .click();
  await expect(
    projectPanel.getByLabel("Project name", { exact: true }),
  ).toHaveValue("A draft project");
  await page.keyboard.press("Escape");
  await expect(projectPanel).toBeHidden();
});

test("ticket and messaging creation use accessible panels that fit mobile and preserve cancellation cleanup", async ({
  page,
}) => {
  await login(page);
  await app(page, "Support");
  await page.getByRole("button", { name: "New ticket", exact: true }).click();
  const ticket = page.getByRole("dialog", { name: "New ticket", exact: true });
  await expect(ticket).toHaveClass(/workspace-dialog/);
  await ticket
    .getByRole("button", { name: "Close panel", exact: true })
    .click();
  await expect(ticket).toBeHidden();
  await page.getByRole("button", { name: "New ticket", exact: true }).click();
  await expect(
    ticket.getByRole("heading", { name: "New ticket", exact: true }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await app(page, "Messages");
  await page
    .getByRole("navigation", { name: "Conversations", exact: true })
    .getByRole("button", { name: "New channel", exact: true })
    .click();
  const channel = page.getByRole("dialog", {
    name: "New channel",
    exact: true,
  });
  await channel
    .getByLabel("Channel name", { exact: true })
    .fill("Keep this channel draft");
  await channel
    .getByRole("button", { name: "Expand panel", exact: true })
    .click();
  await expect(channel.getByLabel("Channel name", { exact: true })).toHaveValue(
    "Keep this channel draft",
  );
  await page.setViewportSize({ width: 390, height: 844 });
  expect((await channel.boundingBox())!.width).toBeLessThanOrEqual(390);
  await expect(channel).toBeInViewport();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await page.screenshot({
    path: test.info().outputPath("owneverything-transient-panel-mobile.png"),
  });
  await channel
    .getByRole("button", { name: "Close panel", exact: true })
    .click();
  await expect(channel).toHaveCount(0);
});
