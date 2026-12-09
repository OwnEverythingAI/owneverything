import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createDb, coreSchema } from "@owneverything/core";
import { authFixture as fixture } from "./auth-fixture.ts";
import { resetAuthTestState } from "./test-helpers.ts";

test.beforeEach(async () => {
  await resetAuthTestState(["reports", "support", "crm", "ops", "messaging"]);
});
async function login(page: Page, email = fixture.editorEmail) {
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

test("reports show labelled numbers, charts, separate currencies and CSV export", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await login(page);
  const suffix = randomUUID().slice(0, 8);
  await action(page, "support.ticket.create", { subject: `Report check ${suffix}`, description: "" });
  const company = await action(page, "crm.company.create", { name: `Report Example ${suffix}` });
  for (const [currency, valueMinor] of [
    ["USD", 125_000],
    ["CHF", 40_000],
  ] as const)
    await action(page, "crm.deal.create", {
      name: `Report deal ${suffix} ${currency}`,
      companyId: company.id,
      valueMinor,
      currency,
      stage: "proposal",
    });

  await page.goto("/reports");
  await expect(page.getByRole("heading", { name: "All reports", level: 1 })).toBeVisible();
  for (const name of ["Tasks", "Support", "Sales", "Operations", "Messages", "Documents"])
    await expect(page.getByRole("heading", { name, level: 2 })).toBeVisible();
  const support = page.getByRole("region", { name: "Support" });
  await expect(support.locator(".report-tile")).toHaveCount(5);
  await expect(support.locator(".report-tile").filter({ hasText: "First response SLA met" })).toBeVisible();
  await expect(support.locator(".report-chart-title", { hasText: "SLA targets met per week" })).toBeVisible();

  // Definitions appear on hover and keyboard focus.
  const opened = support.locator(".report-tile").filter({ hasText: "Opened" });
  await opened.hover();
  await expect(opened.getByRole("tooltip")).toHaveText("Tickets created in the window, including ones later merged.");
  await opened.blur();

  // Each currency has its own pipeline; amounts are never combined.
  const sales = page.getByRole("region", { name: "Sales" });
  await expect(sales.locator(".report-tile").filter({ hasText: "Open pipeline, CHF" })).toBeVisible();
  await expect(sales.locator(".report-tile").filter({ hasText: "Open pipeline, USD" })).toBeVisible();
  await expect(sales.getByText("Open pipeline by stage, CHF")).toBeVisible();
  await expect(sales.getByText("Weighted forecast by expected close, CHF")).toBeVisible();
  await expect(sales.locator(".report-tile").filter({ hasText: "Weighted pipeline, CHF" }).getByText("Estimate", { exact: true })).toBeVisible();

  // Charts render from action results, with a table twin and a keyboard readout.
  const flow = support.locator("figure").filter({ hasText: "Opened and resolved per week" });
  await expect(flow.locator("svg path.report-line")).not.toHaveCount(0);
  await flow.getByRole("img").focus();
  await expect(flow.locator(".report-tooltip")).toContainText("Week of");
  await flow.getByText("Show as table").click();
  await expect(flow.getByRole("columnheader", { name: "Week (UTC)" })).toBeVisible();
  await expect(flow.getByRole("row")).toHaveCount(13);

  // The window selector rescopes every report and is kept in the link.
  await page.getByRole("button", { name: "4 weeks" }).click();
  await expect(page.getByRole("button", { name: "4 weeks" })).toHaveAttribute("aria-pressed", "true");
  await expect(page).toHaveURL(/view\.reports/);
  await expect(flow.getByRole("row")).toHaveCount(5);
  await page.reload();
  await expect(page.getByRole("button", { name: "4 weeks" })).toHaveAttribute("aria-pressed", "true");

  // The export button keeps the focus while it works and afterwards.
  const download = page.waitForEvent("download");
  const exportSupport = page.getByRole("region", { name: "Support" }).getByRole("button", { name: "Export CSV" });
  await exportSupport.click();
  const file = await download;
  await expect(exportSupport).toBeFocused();
  expect(file.suggestedFilename()).toMatch(/^support-report-.*\.csv$/);
  const csv = await readFile((await file.path())!, "utf8");
  expect(csv.split("\r\n")[0]).toBe(
    '"report","section","kind","series","period_start","label","value","previous_value","unit","currency","estimate","window_from","window_to","definition"',
  );

  // The sidebar opens one report alone, with its export in the view header; the report is kept in the link.
  const nav = page.getByRole("navigation", { name: "Report views" });
  await nav.getByRole("button", { name: "Support", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Support", level: 1 })).toBeVisible();
  await expect(nav.getByRole("button", { name: "Support", exact: true })).toHaveAttribute("aria-current", "page");
  await expect(page.locator(".report-tile")).toHaveCount(5);
  await expect(page).toHaveURL((url) => url.searchParams.get("view.reports")?.includes('"view":"support"') ?? false);
  await page.reload();
  await expect(page.getByRole("heading", { name: "Support", level: 1 })).toBeVisible();
  await expect(page.getByRole("button", { name: "4 weeks" })).toHaveAttribute("aria-pressed", "true");
  const headerDownload = page.waitForEvent("download");
  await page.locator(".view-header").getByRole("button", { name: "Export CSV" }).click();
  expect((await headerDownload).suggestedFilename()).toMatch(/^support-report-.*\.csv$/);

  // Sales is a snapshot, so its view offers no window.
  await nav.getByRole("button", { name: "Sales", exact: true }).click();
  await expect(page.getByText("Current totals. This report has no time window.")).toBeVisible();
  await expect(page.getByRole("group", { name: "Time window" })).toHaveCount(0);
  await nav.getByRole("button", { name: "All reports", exact: true }).click();
  await expect(page.getByRole("heading", { name: "All reports", level: 1 })).toBeVisible();
  await expect(page.getByRole("group", { name: "Time window" })).toBeVisible();

  await expect(page.getByRole("heading", { name: "Not reported" })).toBeVisible();
  await expect(page.getByText("Active members per week", { exact: true })).toBeVisible();

  // Home shows up to three headline tiles.
  await page.goto("/?home=reports");
  await expect(page.locator(".workspace-home .report-tile")).toHaveCount(3);
  await expect(page.locator(".workspace-home").getByText("Tasks: Completed")).toBeVisible();
  expect(errors).toEqual([]);
});

test("a narrow screen stacks report charts without horizontal scrolling", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  await login(page, fixture.viewerEmail);
  await page.goto("/reports");
  await expect(page.getByRole("heading", { name: "Tasks", level: 2 })).toBeVisible();
  await expect(page.getByRole("region", { name: "Tasks" }).locator(".report-tile")).toHaveCount(4);
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(1);
});

test("a report whose app is not enabled is hidden and names the app it needs", async ({ page }) => {
  await resetAuthTestState(["reports"]);
  await login(page);
  await page.goto("/reports");
  await expect(page.getByRole("heading", { name: "Tasks", level: 2 })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Documents", level: 2 })).toBeVisible();
  await expect(page.getByRole("region", { name: "Hidden reports" }).getByRole("listitem")).toHaveText([
    "Support needs the Support app, which is not enabled.",
    "Sales needs the CRM app, which is not enabled.",
    "Operations needs the Ops app, which is not enabled.",
    "Messages needs the Messages app, which is not enabled.",
  ]);
  const nav = page.getByRole("navigation", { name: "Report views" });
  await expect(nav.getByRole("button")).toHaveText(["All reports", "Tasks", "Documents"]);
  await expect(page.locator("main").getByRole("alert")).toHaveCount(0);

  // Home skips the hidden reports instead of failing.
  await page.goto("/?home=reports");
  await expect(page.locator(".workspace-home").getByText("Tasks: Completed")).toBeVisible();
  await expect(page.locator(".workspace-home .report-tile")).toHaveCount(2);
});
