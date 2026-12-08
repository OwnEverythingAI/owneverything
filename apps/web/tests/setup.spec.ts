import { randomUUID } from "node:crypto";
import { test, expect } from "@playwright/test";
import { workspaceSetupCode } from "@owneverything/core/auth/setup";

test("fresh installation creates its owner in the browser, then requires ordinary sign-in", async ({ page, request }, testInfo) => {
  const config = {
    mode: "local" as const, baseURL: "http://127.0.0.1:3102",
    secret: "disposable-setup-browser-secret-never-deploy-this",
    organizationId: process.env["OWNEVERYTHING_SETUP_TEST_ORGANIZATION"]!,
  };
  const email = `${randomUUID()}@example.test`;
  const password = "Browser-setup-password-9284";
  await page.goto("/");
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByRole("heading", { name: "Set up your workspace." })).toBeVisible();
  await expect(page.locator("body")).not.toContainText(workspaceSetupCode(config));
  await page.screenshot({ path: testInfo.outputPath("setup.png"), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole("button", { name: "Create owner account" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.getByLabel("Setup code", { exact: true }).fill("0".repeat(64));
  await page.getByLabel("Your name", { exact: true }).fill("Workspace owner");
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Create owner account" }).click();
  await expect(page.getByRole("alert")).toHaveText("Invalid setup code. Check the server logs.");
  await page.getByLabel("Setup code", { exact: true }).fill(workspaceSetupCode(config));
  await page.getByRole("button", { name: "Create owner account" }).click();
  await expect(page.getByRole("status")).toContainText("Your owner account is ready");
  await page.getByRole("link", { name: /Continue to sign in/ }).click();
  await expect(page.getByRole("heading", { name: "Welcome back." })).toBeVisible();
  await expect(page.getByLabel("Setup code", { exact: true })).toHaveCount(0);
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(config.baseURL + "/");
  const navigation = page.getByRole("navigation", { name: "Main navigation" });
  for (const label of [
    "Overview",
    "Projects",
    "Documents",
    "Memory",
    "Agents",
    "Approvals",
    "App Catalog",
    "Notifications",
    "Audit",
    "Team",
  ]) {
    await expect(
      navigation.getByRole("link", { name: label, exact: true }),
    ).toBeVisible();
  }
  for (const disabledLabel of [
    "CRM",
    "Support",
    "Messages",
    "Calendar",
    "Inbox",
    "GitHub",
    "Ops",
    "Reports",
    "Automations",
    "Remote Plugins",
  ]) {
    await expect(
      navigation.getByRole("link", { name: disabledLabel, exact: true }),
    ).toHaveCount(0);
  }
  await page.goto("/team");
  await expect(page.getByRole("heading", { name: "Team access", exact: true })).toBeVisible();
  const replay = await request.post("/api/setup", {
    headers: { origin: config.baseURL },
    data: { code: workspaceSetupCode(config), email, password, name: "Again" },
  });
  expect(replay.status()).toBe(409);
});
