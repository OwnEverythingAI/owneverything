import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { authFixture as fixture } from "./auth-fixture.ts";
import { resetAuthTestState } from "./test-helpers.ts";

test.use({ actionTimeout: 10_000 });

test.beforeEach(async () => {
  await resetAuthTestState(["remote-plugins"]);
});

async function login(page: Page, email = fixture.ownerEmail) {
  await page.goto("/login");
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(fixture.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Current work" }),
  ).toBeVisible();
}

const title = (page: Page, name: string) =>
  page.getByRole("heading", { level: 1, name, exact: true });

test("an owner registers a manifest, reviews the runner and replaces its manifest; a viewer has no access", async ({
  page,
  browser,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await login(page);
  await page.goto("/remote-plugins");

  // The three views are entries in the sidebar; the view's title is the page's only h1.
  const views = page.getByRole("navigation", { name: "Remote plugin views" });
  await expect(title(page, "External apps")).toBeVisible();
  await views.getByRole("button", { name: /^Runs/ }).click();
  await expect(title(page, "Runs")).toBeVisible();
  await views.getByRole("button", { name: /^Command runners/ }).click();
  await expect(title(page, "Command runners")).toBeVisible();
  await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);

  // Runners from earlier runs stay in the disposable database, so the name is unique.
  const name = `spec-${randomUUID().slice(0, 8)}`;
  const manifest = {
    name,
    version: "1.0.0",
    protocolVersion: 1,
    capabilities: {},
    commands: [
      { name: "go", input: { type: "object" }, result: { type: "object" } },
    ],
    runtime: { kind: "artifact", sha256: "a".repeat(64) },
  };
  await page
    .getByRole("button", { name: "Register a manifest", exact: true })
    .click();
  const register = page.getByRole("dialog", {
    name: "Register a manifest",
    exact: true,
  });
  await register
    .getByRole("textbox", { name: "Manifest JSON", exact: true })
    .fill(JSON.stringify(manifest));
  await register.getByRole("button", { name: "Register", exact: true }).click();

  // The registered runner opens at once and stays disabled until an owner enables it.
  const runner = page.getByRole("dialog", {
    name: "Command runner details",
    exact: true,
  });
  await expect(
    runner.getByRole("heading", { name, exact: true }),
  ).toBeVisible();
  await expect(runner.getByText("Disabled", { exact: true })).toBeVisible();
  await expect(runner.locator("dl")).toContainText("1.0.0");
  await runner.getByRole("button", { name: "Close panel", exact: true }).click();

  // Its row opens the same panel; Replace manifest starts from the current manifest.
  await page.getByRole("button", { name, exact: true }).click();
  await runner
    .getByRole("button", { name: "Replace manifest", exact: true })
    .click();
  const replace = page.getByRole("dialog", {
    name: "Replace manifest",
    exact: true,
  });
  const field = replace.getByRole("textbox", {
    name: "Manifest JSON",
    exact: true,
  });
  await expect(field).toHaveValue(new RegExp(`"name": "${name}"`));
  await field.fill(JSON.stringify({ ...manifest, version: "1.1.0" }));
  await replace.getByRole("button", { name: "Replace", exact: true }).click();
  await expect(runner.locator("dl")).toContainText("1.1.0");
  await runner.getByRole("button", { name: "Close panel", exact: true }).click();
  await expect(page.getByRole("row").filter({ hasText: name })).toContainText(
    "1.1.0",
  );
  expect(errors).toEqual([]);

  // Members without the read permission get one plain state and no views.
  const context = await browser.newContext();
  const viewer = await context.newPage();
  try {
    await login(viewer, fixture.viewerEmail);
    await viewer.goto("/remote-plugins");
    await expect(
      title(viewer, "You do not have access to remote plugins"),
    ).toBeVisible();
    await expect(
      viewer.getByRole("navigation", { name: "Remote plugin views" }),
    ).toHaveCount(0);
  } finally {
    await context.close();
  }
});
