import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { createDb, coreSchema } from "@owneverything/core";
import { authFixture as fixture } from "./auth-fixture.ts";
import { resetAuthTestState } from "./test-helpers.ts";

test.beforeEach(async () => {
  await resetAuthTestState(["crm"]);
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
async function app(page: Page) {
  await page
    .getByRole("navigation", { name: "Main navigation", exact: true })
    .getByRole("link", { name: "CRM", exact: true })
    .click();
}

test("CRM searches beyond the first page, keeps filters on reload, and opens linked records", async ({
  page,
}) => {
  test.setTimeout(90000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await login(page);
  const prefix = `CRM archive ${randomUUID().slice(0, 8)}`;
  const companies: { id: string; name: string }[] = [];
  for (let n = 0; n < 58; n++)
    companies.push(
      await action(page, "crm.company.create", {
        name: `${prefix} company ${String(n).padStart(2, "0")}`,
        attributes: {},
      }),
    );
  // Pick a record outside the first page by the actual server ordering, not insertion time.
  const target = companies.sort((a, b) => a.id.localeCompare(b.id)).at(-1)!;
  const contact = await action(page, "crm.contact.create", {
    displayName: `${prefix} contact`,
    companyId: target.id,
    email: "archive@example.test",
    attributes: {},
  });
  const deal = await action(page, "crm.deal.create", {
    name: `${prefix} renewal`,
    companyId: target.id,
    contactId: contact.id,
    stage: "proposal",
    currency: "USD",
    valueMinor: 345600,
    attributes: {},
  });
  await app(page);
  await page
    .getByRole("navigation", { name: "CRM navigation", exact: true })
    .getByRole("link", { name: "Companies", exact: true })
    .click();
  await page.getByLabel("Search companies", { exact: true }).fill(prefix);
  await expect(page.locator(".crm-workspace tbody tr")).toHaveCount(50);
  await expect(
    page.getByRole("button", { name: target.name, exact: true }),
  ).toHaveCount(0);
  await page.getByRole("button", { name: "Load more", exact: true }).click();
  await expect(page.locator(".crm-workspace tbody tr")).toHaveCount(58);
  await page.getByLabel("Search companies", { exact: true }).fill(target.name);
  await expect(page.locator(".crm-workspace tbody tr")).toHaveCount(1);
  await page.reload();
  await expect(
    page.getByRole("heading", { name: "Companies", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByLabel("Search companies", { exact: true }),
  ).toHaveValue(target.name);
  await page.getByRole("button", { name: target.name, exact: true }).click();
  const companyPanel = page.getByRole("dialog", {
    name: "Company",
    exact: true,
  });
  await expect(
    companyPanel.getByRole("heading", { name: target.name, exact: true }),
  ).toBeVisible();
  await companyPanel.getByRole("tab", { name: "Related", exact: true }).click();
  await expect(
    companyPanel.getByRole("region", { name: "Company contacts" }),
  ).toContainText(contact.displayName);
  await companyPanel
    .getByRole("region", { name: "Company deals" })
    .getByRole("button", { name: new RegExp(deal.name) })
    .click();
  const panel = page.getByRole("dialog", { name: "Deal", exact: true });
  await expect(
    panel.getByLabel("Company", { exact: true }).locator("option:checked"),
  ).toHaveText(target.name);
  await panel.getByLabel("Stage", { exact: true }).selectOption("negotiation");
  await panel.getByRole("button", { name: "Save deal", exact: true }).click();
  await expect(panel.getByRole("status")).toHaveText("Record saved.");
  await panel
    .getByRole("button", { name: "Close record panel", exact: true })
    .click();
  await expect(
    page.getByLabel("Search companies", { exact: true }),
  ).toHaveValue(target.name);
  await page
    .getByRole("navigation", { name: "CRM navigation", exact: true })
    .getByRole("link", { name: "Deals", exact: true })
    .click();
  await page.getByLabel("Search deals", { exact: true }).fill(prefix);
  await page
    .getByLabel("Filter stage", { exact: true })
    .selectOption("negotiation");
  await expect(page.locator(".crm-workspace tbody tr")).toHaveCount(1);
  await page.reload();
  await expect(page.getByLabel("Filter stage", { exact: true })).toHaveValue(
    "negotiation",
  );
  await expect(page.locator(".crm-workspace tbody tr")).toContainText(
    "$3,456.00",
  );
  await page.screenshot({
    path: test.info().outputPath("owneverything-crm-workspace-desktop.png"),
  });
  await page.getByRole("button", { name: "New deal", exact: true }).click();
  const create = page.getByRole("dialog", { name: "New deal", exact: true });
  await create.getByText("Find another company", { exact: true }).click();
  await create.getByLabel("Find company", { exact: true }).fill(target.name);
  await create.getByLabel("Company", { exact: true }).selectOption(target.id);
  await expect(create.getByLabel("Company", { exact: true })).toHaveValue(
    target.id,
  );
  await create.getByLabel("Name", { exact: true }).fill(`${prefix} expansion`);
  await create.getByRole("button", { name: "Create deal", exact: true }).click();
  await expect(create).toBeHidden();
  await expect(
    page.getByRole("status").filter({ hasText: "Saved deal" }),
  ).toContainText(`${prefix} expansion`);
  await page
    .getByRole("button", { name: "Open saved deal", exact: true })
    .click();
  await expect(panel.getByLabel("Name", { exact: true })).toHaveValue(
    `${prefix} expansion`,
  );
  await panel
    .getByRole("button", { name: "Close record panel", exact: true })
    .click();
  // The current stage filter intentionally excludes the newly created discovery deal.
  await expect(page.locator(".crm-workspace tbody tr")).toHaveCount(1);
  await page.getByLabel("Filter stage", { exact: true }).selectOption("");
  await expect(page.locator(".crm-workspace tbody tr")).toHaveCount(2);
  // Closing a record returns focus to the row that opened it.
  const rowLink = page.getByRole("button", {
    name: `${prefix} expansion`,
    exact: true,
  });
  await rowLink.click();
  await expect(panel).toBeVisible();
  // An untouched record has nothing to save.
  await expect(
    panel.getByRole("button", { name: "Save deal", exact: true }),
  ).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
  await expect(rowLink).toBeFocused();
  expect(errors).toEqual([]);
});

test("CRM search panels preserve drafts on conflict and enforce viewer access", async ({
  page,
  browser,
}) => {
  await login(page);
  const title = `CRM review ${randomUUID().slice(0, 8)}`;
  const company = await action(page, "crm.company.create", {
    name: title,
    attributes: {},
  });
  await page
    .getByRole("button", { name: "Search workspace", exact: true })
    .click();
  const search = page.getByRole("dialog", {
    name: "Search workspace",
    exact: true,
  });
  await search
    .getByLabel("Search workspace records", { exact: true })
    .fill(title);
  await search
    .getByRole("region", { name: "Companies results", exact: true })
    .getByText(title, { exact: true })
    .click();
  const panel = page.getByRole("dialog", {
    name: "Company",
    exact: true,
  });
  await panel.getByLabel("Name", { exact: true }).fill(`${title} draft`);
  await panel
    .getByRole("button", { name: "Expand record panel", exact: true })
    .click();
  await expect(panel.getByLabel("Name", { exact: true })).toHaveValue(
    `${title} draft`,
  );
  await action(page, "crm.company.update", {
    id: company.id,
    expectedVersion: company.version,
    name: `${title} server`,
    attributes: {},
  });
  await panel
    .getByRole("button", { name: "Save company", exact: true })
    .click();
  await expect(panel.getByRole("alert")).toContainText(/changed|reload/i);
  await expect(panel.getByLabel("Name", { exact: true })).toHaveValue(
    `${title} draft`,
  );
  await panel
    .getByRole("button", { name: "Reload record", exact: true })
    .click();
  await panel
    .getByRole("button", { name: "Discard changes", exact: true })
    .click();
  await expect(panel.getByLabel("Name", { exact: true })).toHaveValue(
    `${title} server`,
  );
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
  });
  const viewer = await context.newPage();
  try {
    await login(viewer, fixture.viewerEmail);
    await viewer.goto(
      `/?recordModule=crm&recordType=company&recordId=${company.id}`,
    );
    const readOnly = viewer.getByRole("dialog", {
      name: "Company",
      exact: true,
    });
    await expect(readOnly.getByLabel("Name", { exact: true })).toBeDisabled();
    await expect(
      readOnly.getByRole("button", { name: "Save company", exact: true }),
    ).toHaveCount(0);
    await viewer.screenshot({
      path: test.info().outputPath("owneverything-crm-record-mobile.png"),
    });
    expect(
      await viewer.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
  } finally {
    await context.close();
  }
});

test("CRM ignores an older search response after switching to a new query", async ({
  page,
}) => {
  await login(page);
  const prefix = randomUUID().slice(0, 8);
  const oldName = `Earlier ${prefix}`,
    newName = `Latest ${prefix}`;
  await action(page, "crm.company.create", { name: oldName, attributes: {} });
  await action(page, "crm.company.create", { name: newName, attributes: {} });
  await app(page);
  await page
    .getByRole("navigation", { name: "CRM navigation", exact: true })
    .getByRole("link", { name: "Companies", exact: true })
    .click();
  let release!: () => void, started!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const requested = new Promise<void>((resolve) => {
    started = resolve;
  });
  await page.route("**/api/actions", async (route) => {
    const data = route.request().postDataJSON();
    if (data.action === "crm.company.search" && data.input.query === oldName) {
      const response = await route.fetch();
      started();
      await gate;
      await route.fulfill({ response });
    } else await route.continue();
  });
  try {
    await page.getByLabel("Search companies", { exact: true }).fill(oldName);
    await requested;
    await page.getByLabel("Search companies", { exact: true }).fill(newName);
    await expect(page.locator(".crm-workspace tbody tr")).toContainText(
      newName,
    );
    release();
    await page.unrouteAll({ behavior: "wait" });
    await expect(page.locator(".crm-workspace tbody tr")).toHaveCount(1);
    await expect(page.locator(".crm-workspace tbody tr")).toContainText(
      newName,
    );
    await page.setViewportSize({ width: 390, height: 844 });
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
  } finally {
    release();
    await page.unrouteAll({ behavior: "wait" });
  }
});
