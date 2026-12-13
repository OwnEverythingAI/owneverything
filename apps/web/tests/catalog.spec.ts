import { test, expect, type Page, type Route } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { APP_CATALOG } from "@owneverything/contracts";
import { coreSchema, createDb } from "@owneverything/core";
import { authFixture as fixture } from "./auth-fixture.ts";
import { resetAuthTestState } from "./test-helpers.ts";

const STARTER_NAV_LABELS = [
  "Home",
  "Projects",
  "Documents",
  "Memory",
  "Agents",
  "Approvals",
  "App Catalog",
  "Notifications",
  "Audit",
  "Team",
] as const;

const DISABLED_CATALOG_LABELS = [
  "CRM",
  "Support",
  "Messages",
  "Calendar",
  "Inbox",
  "GitHub",
  "Ops",
  "Reports",
  "Automations",
  "Capture",
  "Outbound",
  "Studio",
  "Remote Plugins",
] as const;

test.beforeEach(async () => {
  await resetAuthTestState();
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

async function postAction(page: Page, action: string, input: unknown) {
  return page.request.post("/api/actions", {
    headers: { origin: fixture.origin },
    data: { action, input, idempotencyKey: randomUUID() },
  });
}

test("starter workspace defaults gate disabled catalog routes, nav items, home tabs, and actions", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await login(page, fixture.ownerEmail);

  const navigation = page.getByRole("navigation", { name: "Main navigation" });
  for (const label of STARTER_NAV_LABELS) {
    await expect(
      navigation.getByRole("link", { name: label, exact: true }),
    ).toBeVisible();
  }
  for (const label of DISABLED_CATALOG_LABELS) {
    await expect(
      navigation.getByRole("link", { name: label, exact: true }),
    ).toHaveCount(0);
  }
  await expect(navigation.locator(".rail-divider")).toHaveCount(1);

  const views = page.locator('[aria-label="Workspace views"]');
  await expect(
    views.getByRole("button", { name: "Project work", exact: true }),
  ).toBeVisible();
  await expect(
    views.getByRole("button", { name: "Notifications", exact: true }),
  ).toBeVisible();
  await expect(
    views.getByRole("button", { name: "CRM next steps", exact: true }),
  ).toHaveCount(0);
  await expect(
    views.getByRole("button", { name: "Reports", exact: true }),
  ).toHaveCount(0);

  for (const path of ["/crm", "/support", "/messaging", "/calendar", "/capture", "/outbound", "/studio"]) {
    const response = await page.goto(path);
    expect(response?.status()).toBe(404);
    await expect(
      page.getByRole("heading", { name: "Page not found" }),
    ).toBeVisible();
  }

  const crmBlocked = await postAction(page, "crm.company.list", {});
  expect(crmBlocked.status()).toBe(403);
  expect(
    ((await crmBlocked.json()) as { error?: string }).error,
  ).toContain('App "crm" is disabled');

  const supportBlocked = await postAction(page, "support.ticket.list", {});
  expect(supportBlocked.status()).toBe(403);
  expect(
    ((await supportBlocked.json()) as { error?: string }).error,
  ).toContain('App "support" is disabled');

  expect(errors).toEqual([]);
});

test("App Catalog supports search, category filters, and zero-refresh 1-click enable/disable", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await login(page, fixture.ownerEmail);
  const navigation = page.getByRole("navigation", { name: "Main navigation" });
  await navigation.getByRole("link", { name: "App Catalog", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "All apps", exact: true }),
  ).toBeVisible();

  await page.evaluate(() => {
    document.documentElement.dataset.catalogZeroRefresh = "alive";
  });

  // All catalog apps render with descriptions and initial state badges.
  for (const entry of APP_CATALOG) {
    const card = page.locator(`[data-app-id="${entry.id}"]`);
    await expect(card).toBeVisible();
    await expect(card).toContainText(entry.description);
    if (entry.starter) await expect(card).toContainText("Starter");
    await expect(card).toContainText(entry.defaultEnabled ? "Enabled" : "Disabled");
  }

  // Search by name, description, and ID.
  // The field is named for the view: apps, or integrations in the library.
  const searchBox = page.getByRole("searchbox", {
    name: /^Search (apps|integrations)$/,
  });
  await searchBox.fill("canned replies");
  await expect(page.locator('[data-app-id="support"]')).toBeVisible();
  await expect(page.locator('[data-app-id="crm"]')).toHaveCount(0);

  await searchBox.fill("remote-plugins");
  await expect(page.locator('[data-app-id="remote-plugins"]')).toBeVisible();
  await expect(page.locator('[data-app-id="support"]')).toHaveCount(0);

  await searchBox.fill("");
  await expect(page.locator("[data-app-id]")).toHaveCount(APP_CATALOG.length);

  // Category views in the sidebar.
  const views = page.getByRole("navigation", { name: "Catalog views" });
  await views.getByRole("button", { name: "Revenue", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Revenue", exact: true }),
  ).toBeVisible();
  await expect(page.locator('[data-app-id="crm"]')).toBeVisible();
  await expect(page.locator('[data-app-id="projects"]')).toHaveCount(0);

  await views.getByRole("button", { name: "Starter", exact: true }).click();
  await expect(page.locator("[data-app-id]")).toHaveCount(4);
  await expect(page.locator('[data-app-id="projects"]')).toBeVisible();

  // The view is part of the link, so a reload returns to it.
  await page.reload();
  await expect(page.locator("[data-app-id]")).toHaveCount(4);
  await page.evaluate(() => {
    document.documentElement.dataset.catalogZeroRefresh = "alive";
  });

  await views.getByRole("button", { name: "All apps", exact: true }).click();
  await expect(page.locator("[data-app-id]")).toHaveCount(APP_CATALOG.length);

  // A search that matches no app points to the view that has a match.
  await searchBox.fill("posthog");
  await expect(page.locator("[data-app-id]")).toHaveCount(0);
  await expect(
    views.getByRole("button", { name: "Library 1", exact: true }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Open the library", exact: true })
    .click();
  await expect(page.locator('[data-catalog-pack-id="posthog"]')).toBeVisible();
  await searchBox.fill("");
  await views.getByRole("button", { name: "All apps", exact: true }).click();
  await expect(page.locator("[data-app-id]")).toHaveCount(APP_CATALOG.length);

  // 1-click Enable CRM -> immediate zero-refresh update of sidebar, Home tabs, and /crm route.
  const crmCard = page.locator('[data-app-id="crm"]');
  await crmCard.getByRole("button", { name: "Enable", exact: true }).click();
  await expect(crmCard).toContainText("Enabled");
  await expect(
    navigation.getByRole("link", { name: "CRM", exact: true }),
  ).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute(
    "data-catalog-zero-refresh",
    "alive",
  );

  await navigation.getByRole("link", { name: "Home", exact: true }).click();
  await expect(
    page
      .locator('[aria-label="Workspace views"]')
      .getByRole("button", { name: "CRM next steps", exact: true }),
  ).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute(
    "data-catalog-zero-refresh",
    "alive",
  );

  await navigation.getByRole("link", { name: "CRM", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Deals", exact: true }),
  ).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute(
    "data-catalog-zero-refresh",
    "alive",
  );

  const createdCompany = await postAction(page, "crm.company.create", {
    name: `ZeroRefresh ${randomUUID().slice(0, 8)}`,
  });
  expect(createdCompany.status()).toBe(200);

  // Reload persists enabled CRM in Postgres.
  await page.reload();
  await expect(
    navigation.getByRole("link", { name: "CRM", exact: true }),
  ).toBeVisible();

  // Navigate back to Catalog and disable CRM from its Configure panel -> immediate zero-refresh removal.
  await navigation.getByRole("link", { name: "App Catalog", exact: true }).click();
  await page.evaluate(() => {
    document.documentElement.dataset.catalogZeroRefresh = "alive";
  });
  await expect(
    crmCard.getByRole("button", { name: "Disable", exact: true }),
  ).toHaveCount(0);
  await crmCard.getByRole("button", { name: "Configure", exact: true }).click();
  const crmPanel = page.getByRole("dialog", { name: "Configure CRM" });
  await crmPanel
    .getByRole("button", { name: "Disable app", exact: true })
    .click();
  await page.getByRole("button", { name: "Disable CRM", exact: true }).click();
  await expect(crmPanel).not.toBeVisible();
  await expect(crmCard).toContainText("Disabled");
  await expect(
    navigation.getByRole("link", { name: "CRM", exact: true }),
  ).toHaveCount(0);
  await expect(page.locator("html")).toHaveAttribute(
    "data-catalog-zero-refresh",
    "alive",
  );

  const disabledRoute = await page.goto("/crm");
  expect(disabledRoute?.status()).toBe(404);
  const blockedAgain = await postAction(page, "crm.company.list", {});
  expect(blockedAgain.status()).toBe(403);

  expect(errors).toEqual([]);
});

test("setup drawer seals secrets without echoing plaintext, enforces owner access, and fits mobile", async ({
  page,
  browser,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  const secretValue = `whsec-browser-secret-${randomUUID()}`;
  const actionBodies: string[] = [];
  page.on("response", async (response) => {
    if (response.url().includes("/api/actions")) {
      try {
        actionBodies.push(await response.text());
      } catch {
        /* Ignore aborted bodies. */
      }
    }
  });

  await login(page, fixture.ownerEmail);
  await page.goto("/catalog");

  const supportCard = page.locator('[data-app-id="support"]');
  await supportCard.getByRole("button", { name: "Configure", exact: true }).click();
  const drawer = page.getByRole("dialog", { name: "Configure Support" });
  await expect(drawer).toBeVisible();

  await drawer.getByLabel("Default SLA (hours)", { exact: true }).fill("12");
  await drawer
    .getByLabel("Escalation webhook URL", { exact: true })
    .fill("https://hooks.example.test/support");
  await drawer
    .getByLabel("Webhook signing secret", { exact: true })
    .fill(secretValue);
  await drawer.getByRole("button", { name: "Save configuration", exact: true }).click();

  await expect(drawer).not.toBeVisible();
  await expect(page.getByRole("status")).toContainText("Support configuration saved.");
  await expect(supportCard).toContainText("Configured");

  // Secret plaintext must never leak into DOM, browser storage, or /api/actions responses.
  await page.reload();
  await supportCard.getByRole("button", { name: "Configure", exact: true }).click();
  await expect(drawer).toBeVisible();
  await expect(
    drawer.getByLabel("Default SLA (hours)", { exact: true }),
  ).toHaveValue("12");
  await expect(
    drawer.getByLabel("Escalation webhook URL", { exact: true }),
  ).toHaveValue("https://hooks.example.test/support");
  await expect(
    drawer.getByLabel("Webhook signing secret", { exact: true }),
  ).toHaveValue("");
  await expect(drawer.getByText("Saved", { exact: true })).toBeVisible();

  const leaked = await page.evaluate((needle) => {
    const html = document.documentElement.outerHTML;
    const ls = JSON.stringify(localStorage);
    const ss = JSON.stringify(sessionStorage);
    return html.includes(needle) || ls.includes(needle) || ss.includes(needle);
  }, secretValue);
  expect(leaked).toBe(false);
  for (const body of actionBodies) {
    expect(body).not.toContain(secretValue);
  }

  // Verify sealed ciphertext exists in Postgres.
  const db = createDb(process.env["DATABASE_URL"]!);
  try {
    const [sealedRow] = await db.db
      .select()
      .from(coreSchema.workspaceApps)
      .where(
        and(
          eq(coreSchema.workspaceApps.organizationId, fixture.organizationId),
          eq(coreSchema.workspaceApps.appId, "support"),
        ),
      );
    expect(sealedRow?.secretKeys).toEqual(["webhookSecret"]);
    expect(sealedRow?.encryptedSecrets).toBeTruthy();
    expect(sealedRow?.encryptedSecrets).not.toContain(secretValue);

    // Non-secret update preserves existing sealed secret.
    await drawer.getByLabel("Default SLA (hours)", { exact: true }).fill("24");
    await drawer.getByRole("button", { name: "Save configuration", exact: true }).click();
    await expect(drawer).not.toBeVisible();

    await supportCard.getByRole("button", { name: "Configure", exact: true }).click();
    await expect(drawer.getByText("Saved", { exact: true })).toBeVisible();
    await expect(
      drawer.getByLabel("Default SLA (hours)", { exact: true }),
    ).toHaveValue("24");

    // Clear stored secret explicitly via clearKeys checkbox.
    const clearBox = drawer.getByRole("checkbox", {
      name: "Clear stored secret for Webhook signing secret",
      exact: true,
    });
    await clearBox.check();
    await expect(
      drawer.getByLabel("Webhook signing secret", { exact: true }),
    ).toBeDisabled();
    await drawer.getByRole("button", { name: "Save configuration", exact: true }).click();
    await expect(drawer).not.toBeVisible();

    const [clearedRow] = await db.db
      .select()
      .from(coreSchema.workspaceApps)
      .where(
        and(
          eq(coreSchema.workspaceApps.organizationId, fixture.organizationId),
          eq(coreSchema.workspaceApps.appId, "support"),
        ),
      );
    expect(clearedRow?.secretKeys).toEqual([]);
    expect(clearedRow?.encryptedSecrets).toBeNull();
  } finally {
    await db.close();
  }

  // Mobile layout check (390x844) on catalog page and inside drawer.
  await page.setViewportSize({ width: 390, height: 844 });
  await page
    .getByRole("button", { name: "Collapse sidebar", exact: true })
    .click();
  await expect(page.locator("#context-sidebar")).toBeHidden();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  await supportCard.getByRole("button", { name: "Configure", exact: true }).click();
  await expect(drawer).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  await drawer.getByRole("button", { name: "Cancel", exact: true }).click();

  // Non-owner (editor) sees read-only catalog and gets 403 on workspace.app.* APIs.
  const editorContext = await browser.newContext();
  try {
    const editorPage = await editorContext.newPage();
    await login(editorPage, fixture.editorEmail);
    await editorPage.goto("/catalog");
    await expect(
      editorPage.getByText(
        "Only workspace owners can enable, disable or configure apps.",
      ),
    ).toBeVisible();
    await expect(
      editorPage.getByRole("button", { name: "Enable", exact: true }),
    ).toHaveCount(0);
    await expect(
      editorPage.getByRole("button", { name: "Disable", exact: true }),
    ).toHaveCount(0);
    await expect(
      editorPage.getByRole("button", { name: "Configure", exact: true }),
    ).toHaveCount(0);

    for (const [action, input] of [
      ["workspace.app.list", {}],
      ["workspace.app.enable", { appId: "crm" }],
      ["workspace.app.configure", { appId: "support", config: { defaultSlaHours: "1" } }],
    ] as const) {
      const response = await postAction(editorPage, action, input);
      expect(response.status()).toBe(403);
    }
  } finally {
    await editorContext.close();
  }

  expect(errors).toEqual([]);
});

test("catalog preserves hydrated config on transient refresh failure and disables controls on initial list failure", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await login(page, fixture.ownerEmail);
  await page.goto("/catalog");

  const supportCard = page.locator('[data-app-id="support"]');
  await supportCard.getByRole("button", { name: "Configure", exact: true }).click();
  const drawer = page.getByRole("dialog", { name: "Configure Support" });
  await expect(drawer).toBeVisible();
  await drawer.getByLabel("Default SLA (hours)", { exact: true }).fill("12");
  await drawer
    .getByLabel("Webhook signing secret", { exact: true })
    .fill(`whsec-transient-${randomUUID()}`);
  await drawer.getByRole("button", { name: "Save configuration", exact: true }).click();
  await expect(drawer).not.toBeVisible();
  await expect(supportCard).toContainText("Configured");

  const failListRoute = async (route: Route) => {
    if (route.request().postData()?.includes('"workspace.app.list"')) {
      await route.fulfill({
        status: 502,
        contentType: "application/json",
        body: JSON.stringify({ error: "Upstream unavailable" }),
      });
      return;
    }
    await route.continue();
  };
  await page.route("**/api/actions", failListRoute);

  // Transient refresh failure after hydration must keep Configured badge, config values, and secret status.
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("Upstream unavailable");
  await expect(supportCard).toContainText("Configured");
  await supportCard.getByRole("button", { name: "Configure", exact: true }).click();
  await expect(drawer).toBeVisible();
  await expect(
    drawer.getByLabel("Default SLA (hours)", { exact: true }),
  ).toHaveValue("12");
  await expect(drawer.getByText("Saved", { exact: true })).toBeVisible();
  await drawer.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(drawer).not.toBeVisible();

  // Initial hydration failure must keep Enable/Disable/Configure disabled until Refresh succeeds.
  await page.goto("/catalog");
  await expect(page.getByRole("alert")).toContainText("Upstream unavailable");
  await expect(
    supportCard.getByRole("button", { name: "Enable", exact: true }),
  ).toBeDisabled();
  await expect(
    supportCard.getByRole("button", { name: "Configure", exact: true }),
  ).toBeDisabled();
  await expect(
    page.getByRole("button", { name: "Refresh", exact: true }),
  ).toBeEnabled();

  await page.unroute("**/api/actions", failListRoute);
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(
    supportCard.getByRole("button", { name: "Enable", exact: true }),
  ).toBeEnabled();
  await expect(
    supportCard.getByRole("button", { name: "Configure", exact: true }),
  ).toBeEnabled();

  expect(errors).toEqual([]);
});
