import { test, expect } from "@playwright/test";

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

test("module navigation works after hydration without browser errors", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("/");
  await expect(
    page.getByRole("heading", { name: "A little clarity for your day." }),
  ).toBeVisible();
  // A marker survives client navigation but disappears on a full document reload.
  await page.evaluate(() => {
    document.documentElement.dataset.navigationTest = "loaded";
  });
  const navigation = page.getByRole("navigation", { name: "Main navigation" });
  await navigation.getByRole("link", { name: "Documents", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Documents", exact: true }),
  ).toBeVisible();
  await expect(
    navigation.getByRole("link", { name: "Documents", exact: true }),
  ).toHaveAttribute("aria-current", "page");
  await navigation.getByRole("link", { name: "Projects", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Customer onboarding", exact: true }),
  ).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute(
    "data-navigation-test",
    "loaded",
  );
  await page.reload();
  await expect(
    page.getByRole("heading", { name: "Customer onboarding", exact: true }),
  ).toBeVisible();
  expect(errors).toEqual([]);
});

test("starter sidebar omits disabled catalog apps and /catalog renders read-only demo view", async ({
  page,
}) => {
  await page.goto("/");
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

  await navigation.getByRole("link", { name: "App Catalog", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "App Catalog", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText(/Starter apps are enabled by default/),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Enable", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Disable", exact: true })).toHaveCount(0);

  await page.getByRole("searchbox", { name: "Search apps" }).fill("CRM");
  await expect(page.locator('[data-app-id="crm"]')).toBeVisible();
  await expect(page.locator('[data-app-id="projects"]')).toHaveCount(0);
  await page.getByRole("searchbox", { name: "Search apps" }).fill("");
  await page.getByRole("button", { name: "Starter", exact: true }).click();
  await expect(page.locator('[data-app-id="projects"]')).toBeVisible();
  await expect(page.locator('[data-app-id="crm"]')).toHaveCount(0);
});

test("unknown module names and disabled catalog routes return 404 with a way home", async ({
  page,
}) => {
  for (const path of ["/unknown", "/projects/unknown", "/crm", "/support", "/messaging", "/capture", "/outbound", "/studio"]) {
    const response = await page.goto(path);
    expect(response?.status()).toBe(404);
    await expect(
      page.getByRole("heading", { name: "Page not found" }),
    ).toBeVisible();
    await page.getByRole("link", { name: "Return to workspace" }).click();
    await expect(
      page.getByRole("heading", { name: "A little clarity for your day." }),
    ).toBeVisible();
  }
});

test("pages render on the server without JavaScript", async ({ browser }) => {
  const context = await browser.newContext({ javaScriptEnabled: false });
  const page = await context.newPage();
  for (const [path, title] of [
    ["/", "A little clarity for your day."],
    ["/projects", "Customer onboarding"],
    ["/documents", "Documents"],
    ["/memory", "Business memory"],
    ["/agents", "Agents"],
    ["/catalog", "App Catalog"],
    ["/approvals", "Approvals"],
    ["/audit", "Audit"],
  ] as const) {
    await page.goto(`http://127.0.0.1:3100${path}`);
    await expect(
      page.getByRole("heading", { name: title, exact: true }),
    ).toBeVisible();
  }
  await context.close();
});

test("mobile navigation fits the viewport and keyboard users can skip it", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await page.keyboard.press("Tab");
  await expect(
    page.getByRole("link", { name: "Skip to content" }),
  ).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("main")).toBeFocused();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  await page
    .getByRole("navigation", { name: "Main navigation" })
    .getByRole("link", { name: "Projects", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Customer onboarding", exact: true }),
  ).toBeVisible();
  // On narrow screens the module sidebar starts collapsed behind the toggle.
  const toggle = page.getByRole("button", { name: "Toggle sidebar" });
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator("#context-sidebar")).toBeHidden();
  await toggle.click();
  await expect(page.locator("#context-sidebar")).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  // Focus follows the drawer in, and a choice there hands it to the page.
  await expect(
    page.getByRole("button", { name: "Collapse sidebar" }),
  ).toBeFocused();
  await page
    .locator("#context-sidebar")
    .getByRole("link", { name: "Projects & tasks", exact: true })
    .click();
  await expect(page.locator("#context-sidebar")).toBeHidden();
  await expect(page.getByRole("main")).toBeFocused();
  // The drawer is transient: it starts closed again, and Escape closes it.
  await page.reload();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator("#context-sidebar")).toBeHidden();
  await toggle.click();
  await expect(page.locator("#context-sidebar")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("#context-sidebar")).toBeHidden();
  await expect(toggle).toBeFocused();
});

test("system theme responds live and explicit overrides survive reload", async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto("/projects");
  await expect(page.locator("body")).toHaveCSS(
    "background-color",
    "rgb(24, 25, 28)",
  );
  await page.getByLabel("Appearance", { exact: true }).click();
  await page.getByRole("radio", { name: "Light", exact: true }).check();
  await expect(page.locator("body")).toHaveCSS(
    "background-color",
    "rgb(255, 255, 255)",
  );
  await page.reload();
  await expect(page.locator("body")).toHaveCSS(
    "background-color",
    "rgb(255, 255, 255)",
  );
  await page.getByLabel("Appearance", { exact: true }).click();
  await page.getByRole("radio", { name: "System", exact: true }).check();
  await expect(page.locator("body")).toHaveCSS(
    "background-color",
    "rgb(24, 25, 28)",
  );
  await page.emulateMedia({ colorScheme: "light" });
  await expect(page.locator("body")).toHaveCSS(
    "background-color",
    "rgb(255, 255, 255)",
  );
});

test("home has no sidebar and the module sidebar lists only its own views", async ({
  page,
}) => {
  await page.goto("/");
  await expect(
    page.getByRole("heading", { name: "A little clarity for your day." }),
  ).toBeVisible();
  await expect(page.locator("#context-sidebar")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Toggle sidebar" })).toHaveCount(
    0,
  );
  await page
    .getByRole("navigation", { name: "Main navigation" })
    .getByRole("link", { name: "Projects", exact: true })
    .click();
  const sidebar = page.locator("#context-sidebar");
  await expect(sidebar.locator(".sidebar-heading strong")).toHaveText("Projects");
  const views = sidebar.getByRole("navigation", { name: "Projects navigation" });
  await expect(views.getByText("Views", { exact: true })).toBeVisible();
  await expect(views.getByRole("link")).toHaveCount(1);
  await expect(
    views.getByRole("link", { name: "Projects & tasks", exact: true }),
  ).toHaveAttribute("aria-current", "page");
  await expect(
    sidebar.getByRole("link", { name: "Documents", exact: true }),
  ).toHaveCount(0);
  await expect(
    sidebar.getByRole("link", { name: "Home", exact: true }),
  ).toHaveCount(0);
  await expect(sidebar.getByRole("textbox")).toHaveCount(0);
});

test("sidebar collapse persists and demo task search and editing work", async ({
  page,
}) => {
  await page.goto("/projects");
  await page.getByRole("button", { name: "Collapse sidebar" }).click();
  await page.reload();
  await expect(
    page.getByRole("button", { name: "Toggle sidebar" }),
  ).toHaveAttribute("aria-expanded", "false");
  await page.getByRole("button", { name: "Toggle sidebar" }).click();
  await expect(
    page.getByRole("navigation", { name: "Projects navigation" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "List", exact: true }).click();
  await page
    .getByRole("textbox", { name: "Search tasks" })
    .fill("Find a time");
  await expect(page.locator("tbody tr")).toHaveCount(1);
  await page
    .getByRole("button", {
      name: "Schedule the kickoff",
      exact: true,
    })
    .click();
  await page
    .getByLabel("Task title", { exact: true })
    .fill("Updated demo task");
  await page.getByRole("button", { name: "Save demo task" }).click();
  await expect(
    page.getByText("Updated demo task", { exact: true }),
  ).toBeVisible();
  await page.reload();
  await expect(
    page.getByText("Schedule the kickoff", { exact: true }),
  ).toBeVisible();
});

test("tasks move between board columns and remain available in list view", async ({
  page,
}) => {
  await page.goto("/projects");
  await page
    .getByRole("button")
    .filter({ hasText: "Map the onboarding journey" })
    .click();
  await page
    .getByRole("combobox", { name: "Status", exact: true })
    .selectOption("Done");
  await page.getByRole("button", { name: "Save demo task" }).click();
  await expect(
    page
      .getByRole("region", { name: "Done", exact: true })
      .getByText("Map the onboarding journey"),
  ).toBeVisible();
  await page.getByRole("button", { name: "List", exact: true }).click();
  await page
    .getByRole("textbox", { name: "Search tasks" })
    .fill("Map the onboarding journey");
  await expect(page.locator("tbody tr")).toHaveCount(1);
  await expect(page.locator("tbody tr")).toContainText("Done");
});

test("health endpoint reports demo mode without caching", async ({
  request,
}) => {
  const response = await request.get("/api/health");
  expect(response.status()).toBe(200);
  expect(response.headers()["cache-control"]).toBe("no-store");
  expect(await response.json()).toEqual({ status: "ok", mode: "demo" });
});
