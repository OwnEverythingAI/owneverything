import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { coreSchema, createDb } from "@owneverything/core";
import { authFixture as fixture } from "./auth-fixture.ts";
import { resetAuthTestState } from "./test-helpers.ts";

test.use({ actionTimeout: 10_000 });

test.beforeEach(async () => {
  await resetAuthTestState(["crm", "calendar", "support", "inbox"]);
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

async function action<T = unknown>(
  page: Page,
  name: string,
  input: unknown,
): Promise<T> {
  const response = await page.request.post("/api/actions", {
    headers: { origin: fixture.origin },
    data: { action: name, input, idempotencyKey: randomUUID() },
  });
  expect(response.ok(), await response.text()).toBe(true);
  return ((await response.json()) as { result: T }).result;
}

async function setTheme(page: Page, scheme: "light" | "dark") {
  await page.emulateMedia({ colorScheme: scheme });
  const expectedBg =
    scheme === "dark" ? "rgb(24, 25, 28)" : "rgb(255, 255, 255)";
  await expect(page.locator("body")).toHaveCSS("background-color", expectedBg);
  await page.waitForTimeout(220);
}

async function assertNoHorizontalOverflow(page: Page) {
  const fits = await page.evaluate(
    () => document.documentElement.scrollWidth <= window.innerWidth,
  );
  expect(fits).toBe(true);
}

async function addFilterRule(
  page: Page,
  fieldLabel: string,
  operatorLabel: string,
  value: string,
) {
  const filterBar = page.getByRole("region", { name: "Filters", exact: true });
  await filterBar.getByRole("button", { name: "Add filter", exact: true }).click();
  const combo = page.getByRole("dialog", { name: "Add filter", exact: true });
  await combo.getByRole("option", { name: fieldLabel, exact: true }).click();

  const chip = filterBar.locator(".oe-filter-chip").last();
  await chip
    .getByLabel(`Operator for ${fieldLabel}`, { exact: true })
    .selectOption({ label: operatorLabel });
  await chip
    .getByLabel(`Value for ${fieldLabel}`, { exact: true })
    .fill(value);
}

test("Zero-DDL Custom Objects, Typed Attributes, DataTable inline edit/columns/sort/aggregations, FilterChipBar AND/OR, bulk bar, and pending Enrichment", async ({
  page,
}) => {
  test.setTimeout(90_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await login(page, fixture.ownerEmail);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/crm");

  const suffix = randomUUID().slice(0, 6);
  const sidebar = page.getByRole("navigation", {
    name: "CRM navigation",
    exact: true,
  });
  await expect(sidebar).toBeVisible();

  // 1. Create a Zero-DDL Custom Object (+ New object)
  await sidebar.getByRole("button", { name: "New object", exact: true }).click();
  const objDialog = page.getByRole("dialog", {
    name: "New object",
    exact: true,
  });
  const objPlural = `Subscriptions ${suffix}`;
  const objSingular = `Subscription ${suffix}`;
  await objDialog.getByLabel("Object name", { exact: true }).fill(objPlural);
  await objDialog.getByLabel("Singular name", { exact: true }).fill(objSingular);
  await objDialog.getByLabel("Plural name", { exact: true }).fill(objPlural);
  await objDialog.getByRole("button", { name: "Create object", exact: true }).click();
  await expect(objDialog).toBeHidden();
  await expect(page.getByRole("heading", { name: objPlural, exact: true })).toBeVisible();

  // An empty object with no attributes offers one next step: its first attribute.
  const emptyState = page.locator(".crm-workspace .empty-state");
  await expect(emptyState.getByRole("button")).toHaveCount(1);
  await emptyState.getByRole("button", { name: "Add attribute", exact: true }).click();
  let attrDialog = page.getByRole("dialog", { name: "Add attribute", exact: true });
  await attrDialog.getByLabel("Attribute label", { exact: true }).fill("Plan Tier");
  await attrDialog.getByLabel("Attribute type", { exact: true }).selectOption("select");
  await attrDialog
    .getByLabel("Attribute options", { exact: true })
    .fill("Enterprise, Growth");
  await attrDialog.getByRole("button", { name: "Save attribute", exact: true }).click();
  await expect(attrDialog).toBeHidden();
  // With a field defined, the one next step is the first record.
  await expect(emptyState.getByRole("button")).toHaveCount(1);
  await expect(
    emptyState.getByRole("button", { name: `Create your first ${objSingular}`, exact: true }),
  ).toBeVisible();

  // Create a custom record via UI
  await page.getByRole("button", { name: `New ${objSingular}`, exact: true }).click();
  const recDialog = page.getByRole("dialog", {
    name: `New ${objSingular}`,
    exact: true,
  });
  const subTitle = `Annual Sub ${suffix}`;
  await recDialog.getByLabel("Title", { exact: true }).fill(subTitle);
  await recDialog.getByLabel("Plan Tier", { exact: true }).selectOption("enterprise");
  await recDialog.getByRole("button", { name: `Create ${objSingular}`, exact: true }).click();
  await expect(recDialog).toBeHidden();
  await expect(
    page.locator(".crm-workspace tbody tr").filter({ hasText: subTitle }),
  ).toContainText("Enterprise");

  // 2. Switch to Companies and create a Company List for Bulk "Add to list"
  const list = await action<{ id: string; name: string }>(page, "crm.list.create", {
    name: `Target Accounts ${suffix}`,
    targetKind: "company",
  });

  await sidebar.getByRole("link", { name: "Companies", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Companies", exact: true })).toBeVisible();

  // Seed 3 companies via actions, then add custom attribute "+ Add attribute" via DataTable toolbar
  const alphaName = `Alpha ${suffix}`;
  const betaName = `Beta ${suffix}`;
  const gammaName = `Gamma ${suffix}`;
  const alpha = await action<{ id: string; version: number }>(
    page,
    "crm.company.create",
    { name: alphaName, domain: `alpha-${suffix}.example`, industry: "SaaS" },
  );
  const beta = await action<{ id: string; version: number }>(
    page,
    "crm.company.create",
    { name: betaName, domain: `beta-${suffix}.example`, industry: "FinTech" },
  );
  const gamma = await action<{ id: string; version: number }>(
    page,
    "crm.company.create",
    { name: gammaName, domain: `gamma-${suffix}.example`, industry: "AI" },
  );

  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await page.getByLabel("Search companies", { exact: true }).fill(suffix);
  await expect(page.locator(".crm-workspace tbody tr")).toHaveCount(3);

  // Add currency attribute with unique key via DataTable "+ Add attribute" toolbar button
  const arrKey = `arr_${suffix.toLowerCase()}`;
  const arrLabel = `ARR ${suffix}`;
  await page.getByRole("button", { name: "Add attribute", exact: true }).click();
  attrDialog = page.getByRole("dialog", { name: "Add attribute", exact: true });
  await attrDialog.getByLabel("Attribute label", { exact: true }).fill(arrLabel);
  await attrDialog.getByLabel("Attribute key", { exact: true }).fill(arrKey);
  await attrDialog.getByLabel("Attribute type", { exact: true }).selectOption("currency");
  await attrDialog.getByLabel("Currency code", { exact: true }).fill("USD");
  await attrDialog.getByRole("button", { name: "Save attribute", exact: true }).click();
  await expect(attrDialog).toBeHidden();

  // Populate initial ARR via bulk/update so footer Sum is testable
  await action(page, "crm.company.update", {
    id: alpha.id,
    expectedVersion: alpha.version,
    customAttributes: { [arrKey]: 1200 },
  });
  await action(page, "crm.company.update", {
    id: beta.id,
    expectedVersion: beta.version,
    customAttributes: { [arrKey]: 800 },
  });
  await action(page, "crm.company.update", {
    id: gamma.id,
    expectedVersion: gamma.version,
    customAttributes: { [arrKey]: 400 },
  });
  await page.getByRole("button", { name: "Refresh", exact: true }).click();

  // The view footer counts the records; the table's summary row totals the column ("$2,400.00")
  await expect(page.locator(".crm-workspace .view-footer")).toContainText("3 records");
  const tfoot = page.locator(".crm-workspace tfoot");
  await expect(tfoot).toContainText("$2,400.00");

  // Inline cell edit on Alpha's ARR ($1,200.00 -> $1,500.00)
  const alphaRow = page
    .locator(".crm-workspace tbody tr")
    .filter({ hasText: alphaName });
  await alphaRow
    .getByRole("button", { name: `Edit ${arrLabel}: $1,200.00`, exact: true })
    .click();
  const cellPopover = page.getByRole("dialog", { name: `Edit ${arrLabel}`, exact: true });
  await expect(cellPopover).toBeVisible();
  await cellPopover.getByLabel(arrLabel, { exact: true }).fill("1500");
  await cellPopover.getByRole("button", { name: "Save", exact: true }).click();
  await expect(cellPopover).toBeHidden();
  await expect(alphaRow).toContainText("$1,500.00");
  await expect(tfoot).toContainText("$2,700.00");

  // Column show/hide and reorder via DataTable Columns popover
  await page.getByRole("button", { name: "Columns", exact: true }).click();
  const colsPopover = page.getByRole("dialog", {
    name: "Customize columns",
    exact: true,
  });
  await expect(colsPopover).toBeVisible();
  const industryCheckbox = colsPopover
    .locator(".oe-table-column-row")
    .filter({ hasText: "Industry" })
    .getByRole("checkbox");
  await industryCheckbox.uncheck();
  await expect(
    page.locator(".crm-workspace thead th").filter({ hasText: "Industry" }),
  ).toHaveCount(0);
  await industryCheckbox.check();
  await expect(
    page.locator(".crm-workspace thead th").filter({ hasText: "Industry" }),
  ).toHaveCount(1);

  const headersBefore = await page
    .locator(".crm-workspace thead th")
    .allInnerTexts();
  await colsPopover
    .getByRole("button", { name: `Move ${arrLabel} left`, exact: true })
    .click();
  const headersAfter = await page
    .locator(".crm-workspace thead th")
    .allInnerTexts();
  expect(headersAfter.indexOf(arrLabel)).toBeLessThan(
    headersBefore.indexOf(arrLabel),
  );
  await page.keyboard.press("Escape");

  // Sort header (TanStack Table numeric column sorts descending on 1st click -> Alpha first, ascending on 2nd -> Gamma first)
  const arrSortBtn = page
    .locator(".crm-workspace thead th")
    .getByRole("button", { name: arrLabel, exact: true });
  await arrSortBtn.click();
  await expect(page.locator(".crm-workspace tbody tr").first()).toContainText(
    alphaName,
  );
  await arrSortBtn.click();
  await expect(page.locator(".crm-workspace tbody tr").first()).toContainText(
    gammaName,
  );

  // Multi-rule FilterChipBar (AND -> 0 rows, OR -> 2 rows)
  await addFilterRule(page, "Name", "contains", alphaName);
  await addFilterRule(page, "Name", "contains", gammaName);
  const filterBar = page.getByRole("region", { name: "Filters", exact: true });
  await expect(
    page.getByText("No records match these filters", { exact: true }),
  ).toBeVisible();
  await filterBar.getByRole("button", { name: "AND", exact: true }).click();
  await expect(filterBar.getByRole("button", { name: "OR", exact: true })).toBeVisible();
  await expect(page.locator(".crm-workspace tbody tr")).toHaveCount(2);
  await expect(page.locator(".crm-workspace tbody")).toContainText(alphaName);
  await expect(page.locator(".crm-workspace tbody")).toContainText(gammaName);
  await filterBar.getByRole("button", { name: "Clear all", exact: true }).click();
  await expect(page.locator(".crm-workspace tbody tr")).toHaveCount(3);

  // Selection bar above the list: Bulk edit, Add to list, Enrich (pending job), Export CSV
  await page.getByLabel(`Select row ${alpha.id}`, { exact: true }).check();
  await page.getByLabel(`Select row ${beta.id}`, { exact: true }).check();
  const bulkBar = page.getByRole("region", { name: "Bulk actions", exact: true });
  await expect(bulkBar).toContainText("2 selected");
  await expect(bulkBar).toHaveClass(/work-queue-selection/);
  // A loading line can share the page with a confirmation, so each is found by its text.
  const status = (text: string) =>
    page.getByRole("status").filter({ hasText: text });

  await bulkBar.getByRole("button", { name: "Bulk edit", exact: true }).click();
  const bulkDialog = page.getByRole("dialog", {
    name: "Bulk edit 2 records",
    exact: true,
  });
  await bulkDialog.getByLabel("Bulk attribute", { exact: true }).selectOption(arrKey);
  await bulkDialog.getByLabel(arrLabel, { exact: true }).fill("2000");
  await bulkDialog.getByRole("button", { name: "Apply to selected", exact: true }).click();
  await expect(bulkDialog).toBeHidden();
  await expect(status("Updated 2 records.")).toBeVisible();
  await expect(tfoot).toContainText("$4,400.00");

  // Add to list via bulk bar
  await page.getByLabel(`Select row ${alpha.id}`, { exact: true }).check();
  await bulkBar.getByRole("button", { name: "Add to list", exact: true }).click();
  const addListDialog = page.getByRole("dialog", {
    name: "Add 1 record to list",
    exact: true,
  });
  await addListDialog.getByLabel("Destination list", { exact: true }).selectOption(list.id);
  await addListDialog.getByRole("button", { name: "Add to list", exact: true }).click();
  await expect(addListDialog).toBeHidden();
  await expect(status(`Added 1 records to ${list.name}`)).toBeVisible();

  // Enrich via bulk bar -> verifies pending job via crm.enrichment.list (worker loops disabled in Playwright)
  await page.getByLabel(`Select row ${alpha.id}`, { exact: true }).check();
  await bulkBar.getByRole("button", { name: "Enrich", exact: true }).click();
  await expect(status("Queued enrichment for 1 record.")).toBeVisible();
  const enrichJobs = await action<Array<{ status: string; domain: string }>>(
    page,
    "crm.enrichment.list",
    { targetKind: "company", targetId: alpha.id },
  );
  expect(enrichJobs.length).toBeGreaterThanOrEqual(1);
  expect(enrichJobs[0]!.status).toBe("pending");

  // Export selected CSV via bulk bar
  await page.getByLabel(`Select row ${alpha.id}`, { exact: true }).check();
  const downloading = page.waitForEvent("download");
  await bulkBar.getByRole("button", { name: "Export CSV", exact: true }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toMatch(/\.csv$/);
  await expect(status("Exported 1 selected rows.")).toBeVisible();

  expect(errors).toEqual([]);
});

test("Attio Lists support creation, + Add entry Combobox, Table + Kanban stage moves emitting crm.listEntry.changed, and Saved List Views", async ({
  page,
}) => {
  test.setTimeout(90_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await login(page, fixture.ownerEmail);
  const suffix = randomUUID().slice(0, 6);
  const objPlural = `Vendors ${suffix}`;
  const vendorObj = await action<{ id: string; pluralName: string }>(
    page,
    "crm.object.create",
    {
      name: objPlural,
      singularName: `Vendor ${suffix}`,
      pluralName: objPlural,
    },
  );
  const co1Name = `Vendor One ${suffix}`;
  const co2Name = `Vendor Two ${suffix}`;
  const co1 = await action<{ id: string }>(page, "crm.record.create", {
    objectId: vendorObj.id,
    title: co1Name,
  });
  await action<{ id: string }>(page, "crm.record.create", {
    objectId: vendorObj.id,
    title: co2Name,
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/crm");
  const sidebar = page.getByRole("navigation", {
    name: "CRM navigation",
    exact: true,
  });

  // Create List via sidebar "+ New"
  await sidebar.getByRole("button", { name: "New list", exact: true }).click();
  const listDialog = page.getByRole("dialog", { name: "New list", exact: true });
  const listName = `Outbound ${suffix}`;
  await listDialog.getByLabel("List name", { exact: true }).fill(listName);
  await listDialog.getByLabel("List record type", { exact: true }).selectOption("custom_record");
  await listDialog.getByLabel("Custom object", { exact: true }).selectOption(vendorObj.id);
  await listDialog.getByRole("button", { name: "Create list", exact: true }).click();
  await expect(listDialog).toBeHidden();
  await expect(page.getByRole("heading", { name: listName, exact: true })).toBeVisible();

  // Add entries via "+ Add entry" Combobox
  await page.getByRole("button", { name: "Add entry", exact: true }).click();
  const addEntryPopover = page.getByRole("dialog", {
    name: "Add entry",
    exact: true,
  });
  await addEntryPopover.getByLabel("Search records to add…", { exact: true }).fill(co1Name);
  await addEntryPopover.getByRole("option", { name: co1Name, exact: true }).click();
  await expect(page.locator(".crm-list-workspace tbody tr")).toHaveCount(1);

  await page.getByRole("button", { name: "Add entry", exact: true }).click();
  await page
    .getByRole("dialog", { name: "Add entry", exact: true })
    .getByLabel("Search records to add…", { exact: true })
    .fill(co2Name);
  await page
    .getByRole("dialog", { name: "Add entry", exact: true })
    .getByRole("option", { name: co2Name, exact: true })
    .click();
  await expect(page.locator(".crm-list-workspace tbody tr")).toHaveCount(2);

  // Switch to Kanban and move co1 from Lead to Qualified
  await page.getByRole("button", { name: "Kanban", exact: true }).click();
  const kanban = page.getByRole("list", { name: "List stages", exact: true });
  await expect(kanban).toBeVisible();
  const leadCol = kanban.getByRole("listitem", { name: "Lead column", exact: true });
  const qualifiedCol = kanban.getByRole("listitem", {
    name: "Qualified column",
    exact: true,
  });
  await expect(leadCol).toContainText(co1Name);

  await leadCol
    .getByLabel(`Move ${co1Name}`, { exact: true })
    .selectOption("qualified");
  await expect(qualifiedCol).toContainText(co1Name);

  // Verify crm.listEntry.changed outbox event in Postgres
  const dbUrl = process.env["DATABASE_URL"];
  expect(dbUrl).toBeTruthy();
  const conn = createDb(dbUrl!);
  try {
    const events = await conn.db
      .select()
      .from(coreSchema.outbox)
      .where(
        and(
          eq(coreSchema.outbox.organizationId, fixture.organizationId),
          eq(coreSchema.outbox.type, "crm.listEntry.changed"),
        ),
      );
    const moveEvent = events.find((e) => {
      const p = e.payload as {
        targetId?: string;
        change?: string;
        previousStageOptionId?: string | null;
        stageOptionId?: string | null;
      };
      return (
        p.targetId === co1.id &&
        p.change === "updated" &&
        p.previousStageOptionId === "lead" &&
        p.stageOptionId === "qualified"
      );
    });
    expect(moveEvent).toBeTruthy();
  } finally {
    await conn.close();
  }

  // Save a shared Kanban List View and verify switching & persistence
  const viewName = `Qualified Board ${suffix}`;
  await page.locator(".crm-save-view summary").click();
  await page.getByLabel("List view name", { exact: true }).fill(viewName);
  await page.getByLabel("List view scope", { exact: true }).selectOption("shared");
  await page.locator(".crm-save-view").getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("status")).toContainText(`Saved view "${viewName}"`);

  // Switch back to Table via "All entries" + Table button, then reapply saved view
  await page.getByRole("button", { name: "All entries", exact: true }).click();
  await page.getByRole("button", { name: "Table", exact: true }).click();
  await expect(page.locator(".crm-list-workspace tbody tr")).toHaveCount(2);
  await page
    .getByRole("button", { name: `${viewName} (shared)`, exact: true })
    .click();
  await expect(page.getByRole("list", { name: "List stages", exact: true })).toBeVisible();

  // Reload and verify saved view remains available
  await page.reload();
  await expect(
    page.getByRole("button", { name: `${viewName} (shared)`, exact: true }),
  ).toBeVisible();

  expect(errors).toEqual([]);
});

test("CSV Import maps columns, applies skip/update duplicate policies, and CSV Export neutralizes formula cells", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await login(page, fixture.ownerEmail);
  const suffix = randomUUID().slice(0, 6);
  const domain = `csv-${suffix}.example`;
  const formulaDomain = `formula-${suffix}.example`;

  await page.goto("/crm");
  await page
    .getByRole("navigation", { name: "CRM navigation", exact: true })
    .getByRole("link", { name: "Companies", exact: true })
    .click();
  await expect(page.getByRole("heading", { name: "Companies", exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Import CSV", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Import CSV", exact: true });
  await expect(dialog).toBeVisible();

  const initialCsv = [
    "\uFEFFCompany Name,Website,Sector",
    `"Acme CSV ${suffix}",${domain},SaaS`,
    `"Duplicate Co",www.${domain},Other`,
    `"=SUM(1+1) ${suffix}",${formulaDomain},Security`,
  ].join("\n");

  await dialog.getByLabel("CSV content", { exact: true }).fill(initialCsv);
  await dialog.getByLabel("Map Company Name", { exact: true }).selectOption("name");
  await dialog.getByLabel("Map Website", { exact: true }).selectOption("domain");
  await dialog.getByLabel("Map Sector", { exact: true }).selectOption("industry");
  await dialog.getByLabel("Duplicate policy", { exact: true }).selectOption("skip");
  await dialog.getByRole("button", { name: "Import rows", exact: true }).click();
  await expect(dialog.getByRole("status")).toContainText(
    "Imported: 2 created, 0 updated, 1 skipped.",
  );

  // Update policy updates matching domain
  await dialog
    .getByLabel("CSV content", { exact: true })
    .fill(`Company Name,Website,Sector\n"Acme Renamed ${suffix}",${domain},Cloud\n`);
  await dialog.getByLabel("Duplicate policy", { exact: true }).selectOption("update");
  await dialog.getByRole("button", { name: "Import rows", exact: true }).click();
  await expect(dialog.getByRole("status")).toContainText(
    "Imported: 0 created, 1 updated, 0 skipped.",
  );
  await dialog.getByRole("button", { name: "Close", exact: true }).click();

  await page.getByLabel("Search companies", { exact: true }).fill(suffix);
  await expect(page.locator(".crm-workspace tbody tr")).toHaveCount(2);
  await expect(page.locator(".crm-workspace tbody")).toContainText(
    `Acme Renamed ${suffix}`,
  );

  // Export CSV and verify formula neutralization
  const downloading = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export CSV", exact: true }).click();
  const download = await downloading;
  const stream = await download.createReadStream();
  const chunks: Buffer[] = [];
  for await (const chunk of stream!) chunks.push(Buffer.from(chunk));
  const exportedCsv = Buffer.concat(chunks).toString("utf8");
  expect(exportedCsv).toContain(`Acme Renamed ${suffix}`);
  expect(exportedCsv).toContain(`'=SUM(1+1) ${suffix}`);

  expect(errors).toEqual([]);
});

test("Two-column full-page Company & CustomRecord canvas unifies cross-module recordTimeline, sticky rail FIFO saves, and Side-Peek Drawer", async ({
  page,
}) => {
  test.setTimeout(90_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await login(page, fixture.ownerEmail);
  const suffix = randomUUID().slice(0, 6);

  const company = await action<{ id: string; name: string }>(
    page,
    "crm.company.create",
    {
      name: `Unified Record ${suffix}`,
      domain: `unified-${suffix}.example`,
      industry: "Cloud",
    },
  );
  const contact = await action<{ id: string; displayName: string }>(
    page,
    "crm.contact.create",
    {
      displayName: `Contact ${suffix}`,
      email: `contact-${suffix}@unified.example`,
      companyId: company.id,
    },
  );
  const deal = await action<{ id: string; name: string }>(
    page,
    "crm.deal.create",
    {
      name: `Deal ${suffix}`,
      companyId: company.id,
      contactId: contact.id,
      valueMinor: 250000,
      currency: "USD",
    },
  );

  // Seed CRM Activity, Calendar Meeting, Support Ticket, and Document Backlink
  await action(page, "crm.activity.create", {
    subject: { type: "company", id: company.id },
    content: { kind: "note", body: `CRM note ${suffix}` },
  });
  const cals = await action<{ teamCalendarId: string }>(
    page,
    "calendar.calendar.ensure",
    {},
  );
  await action(page, "calendar.event.create", {
    calendarId: cals.teamCalendarId,
    title: `Executive Sync ${suffix}`,
    description: "Quarterly review",
    timeZone: "UTC",
    start: { date: "2026-12-10", time: "14:00" },
    end: { date: "2026-12-10", time: "15:00" },
    location: "Bridge",
    attendees: { members: [], contacts: [contact.id] },
    links: [{ kind: "deal", id: deal.id }],
  });
  await action(page, "support.ticket.create", {
    subject: `Support Escalation ${suffix}`,
    description: "SSO onboarding question",
    companyId: company.id,
  });
  const space = await action<{ id: string }>(page, "documents.space.create", {
    name: `Account Docs ${suffix}`,
    visibility: "workspace",
  });
  await action(page, "documents.document.create", {
    spaceId: space.id,
    title: `Account Brief ${suffix}`,
    body: `Linked to [company](/crm?recordModule=crm&recordType=company&recordId=${company.id}).`,
  });

  // 1. Two-column Full-Page Company Record Canvas
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/crm/company/${company.id}`);

  const canvas = page.locator(".crm-record-canvas");
  await expect(canvas).toBeVisible();
  const timeline = canvas.getByRole("list", { name: "Timeline", exact: true });
  await expect(timeline).toContainText(`CRM note ${suffix}`);
  await expect(timeline).toContainText(`Executive Sync ${suffix}`);
  await expect(timeline).toContainText(`Support Escalation ${suffix}`);
  await expect(timeline).toContainText(`Account Brief ${suffix}`);

  // Source filter pills
  const sourceFilters = canvas.getByRole("group", {
    name: "Timeline sources",
    exact: true,
  });
  await sourceFilters.getByRole("button", { name: "Meetings", exact: true }).click();
  await expect(timeline).toContainText(`Executive Sync ${suffix}`);
  await expect(timeline).not.toContainText(`Support Escalation ${suffix}`);

  await sourceFilters.getByRole("button", { name: "Support", exact: true }).click();
  await expect(timeline).toContainText(`Support Escalation ${suffix}`);
  await expect(timeline).not.toContainText(`Executive Sync ${suffix}`);

  await sourceFilters.getByRole("button", { name: "Documents", exact: true }).click();
  await expect(timeline).toContainText(`Account Brief ${suffix}`);

  await sourceFilters.getByRole("button", { name: "All", exact: true }).click();
  await expect(timeline).toContainText(`CRM note ${suffix}`);

  // The header names the domain; the sticky Attributes rail takes FIFO multi-field edits (no 409)
  await expect(canvas.locator(".crm-record-subline")).toContainText(
    `unified-${suffix}.example`,
  );
  const rail = canvas.getByRole("complementary", {
    name: "Record details",
    exact: true,
  });

  const attrsSection = rail.getByRole("region", {
    name: "Attributes",
    exact: true,
  });
  const industryInput = attrsSection.getByLabel("Industry", { exact: true });
  const descInput = attrsSection.getByLabel("Description", { exact: true });
  await industryInput.fill("Enterprise SaaS");
  await industryInput.blur();
  await descInput.fill("Strategic multi-year customer");
  await descInput.blur();
  await expect(canvas.getByText("Record saved.", { exact: true })).toBeVisible();
  await expect(industryInput).toHaveValue("Enterprise SaaS");
  // Both edits reached the server: the second did not overwrite or lose the first.
  await expect
    .poll(async () => {
      const saved = await action<{ industry: string | null; description: string | null }>(
        page,
        "crm.company.get",
        { id: company.id },
      );
      return [saved.industry, saved.description];
    })
    .toEqual(["Enterprise SaaS", "Strategic multi-year customer"]);

  // Trigger Enrich on full-page header -> pending badge
  await canvas.getByRole("button", { name: "Enrich", exact: true }).click();
  await expect(canvas.locator(".crm-enrichment-badge")).toHaveText(
    "Enrichment: pending",
  );

  // 2. Full-page CustomRecord route (/crm/custom-record/$id)
  const customObj = await action<{ id: string }>(page, "crm.object.create", {
    name: `Contracts ${suffix}`,
    singularName: "Contract",
    pluralName: `Contracts ${suffix}`,
  });
  const customRec = await action<{ id: string; title: string }>(
    page,
    "crm.record.create",
    {
      objectId: customObj.id,
      title: `MSA ${suffix}`,
    },
  );
  await page.goto(`/crm/custom-record/${customRec.id}`);
  await expect(
    page.locator(".crm-record-canvas").getByLabel("Title", { exact: true }),
  ).toHaveValue(`MSA ${suffix}`);
  await expect(page.locator(".crm-record-canvas .crm-record-subline")).toContainText(
    "Contract",
  );

  // 3. Side-Peek Drawer (Overview / Activity / Related)
  await page.goto(`/crm?recordModule=crm&recordType=company&recordId=${company.id}`);
  const peek = page.getByRole("dialog", { name: "Company", exact: true });
  await expect(peek).toBeVisible();
  await expect(peek.getByRole("tab", { name: "Overview", exact: true })).toBeVisible();
  await peek.getByRole("tab", { name: "Activity", exact: true }).click();
  await expect(peek.getByRole("list", { name: "Timeline", exact: true })).toContainText(
    `Support Escalation ${suffix}`,
  );
  await peek.getByRole("tab", { name: "Related", exact: true }).click();
  await expect(
    peek.getByRole("region", { name: "Company contacts" }),
  ).toContainText(`Contact ${suffix}`);
  await expect(
    peek.getByRole("region", { name: "Company deals" }),
  ).toContainText(`Deal ${suffix}`);

  expect(errors).toEqual([]);
});

test("Visual QA captures Attio CRM Table, Kanban, and Two-Column Record Canvas in light & dark desktop and mobile viewports", async ({
  page,
}, testInfo) => {
  test.setTimeout(90_000);
  const visualQaDir =
    process.env["VISUAL_QA_DIR"]?.trim() || testInfo.outputPath("visual-qa");
  mkdirSync(visualQaDir, { recursive: true });

  await login(page, fixture.ownerEmail);
  const suffix = randomUUID().slice(0, 6);

  // Seed rich CRM state
  const schema = await action<{ objects: Array<{ id: string; slug: string }> }>(
    page,
    "crm.schema.get",
    {},
  );
  const companyObj = schema.objects.find((o) => o.slug === "company")!;
  await action(page, "crm.attribute.create", {
    scopeKind: "object",
    scopeId: companyObj.id,
    key: `arr_${suffix.toLowerCase()}`,
    label: "Annual ARR",
    type: "currency",
    config: { currencyCode: "USD" },
  });
  await action(page, "crm.attribute.create", {
    scopeKind: "object",
    scopeId: companyObj.id,
    key: `tier_${suffix.toLowerCase()}`,
    label: "Tier",
    type: "select",
    config: {
      options: [
        { id: "enterprise", label: "Enterprise" },
        { id: "growth", label: "Growth" },
      ],
    },
  });

  const co1 = await action<{ id: string }>(page, "crm.company.create", {
    name: `Northwind Cloud ${suffix}`,
    domain: "northwind.example",
    industry: "Infrastructure",
    sizeBand: "201-1000",
    description: "Core enterprise platform account.",
    customAttributes: {
      [`arr_${suffix.toLowerCase()}`]: 185000,
      [`tier_${suffix.toLowerCase()}`]: "enterprise",
    },
  });
  const co2 = await action<{ id: string }>(page, "crm.company.create", {
    name: `Helios AI ${suffix}`,
    domain: "helios.example",
    industry: "AI Systems",
    customAttributes: {
      [`arr_${suffix.toLowerCase()}`]: 64000,
      [`tier_${suffix.toLowerCase()}`]: "growth",
    },
  });

  const list = await action<{ id: string; name: string }>(page, "crm.list.create", {
    name: `Q4 Expansion ${suffix}`,
    targetKind: "company",
    description: "High-priority expansion pipeline",
  });
  await action(page, "crm.listEntry.add", {
    listId: list.id,
    targetKind: "company",
    targetId: co1.id,
    stageOptionId: "qualified",
  });
  await action(page, "crm.listEntry.add", {
    listId: list.id,
    targetKind: "company",
    targetId: co2.id,
    stageOptionId: "lead",
  });

  await action(page, "crm.activity.create", {
    subject: { type: "company", id: co1.id },
    content: { kind: "note", body: "Aligned on multi-region rollout for Q4." },
  });
  await action(page, "support.ticket.create", {
    subject: `SSO setup ${suffix}`,
    description: "Confirm SAML metadata URL",
    companyId: co1.id,
  });

  // 1. Table Workspace (Desktop Light & Dark)
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/crm");
  await page
    .getByRole("navigation", { name: "CRM navigation", exact: true })
    .getByRole("link", { name: "Companies", exact: true })
    .click();
  await page.getByLabel("Search companies", { exact: true }).fill(suffix);
  await expect(page.locator(".crm-workspace tbody tr")).toHaveCount(2);

  await setTheme(page, "light");
  await page.screenshot({
    path: path.join(visualQaDir, "crm-table-light-desktop.png"),
  });
  await setTheme(page, "dark");
  await page.screenshot({
    path: path.join(visualQaDir, "crm-table-dark-desktop.png"),
  });

  // Table Workspace (Mobile 390x844 Light & Dark, zero horizontal overflow)
  await page.setViewportSize({ width: 390, height: 844 });
  const collapseBtn = page.getByRole("button", {
    name: "Collapse sidebar",
    exact: true,
  });
  if (await collapseBtn.isVisible()) {
    await collapseBtn.click();
  }
  await setTheme(page, "light");
  await assertNoHorizontalOverflow(page);
  await page.screenshot({
    path: path.join(visualQaDir, "crm-table-light-mobile.png"),
  });
  await setTheme(page, "dark");
  await assertNoHorizontalOverflow(page);
  await page.screenshot({
    path: path.join(visualQaDir, "crm-table-dark-mobile.png"),
  });

  // 2. Attio List Kanban (Desktop Light & Dark)
  await page.setViewportSize({ width: 1440, height: 900 });
  const toggleBtn = page.getByRole("button", {
    name: "Toggle sidebar",
    exact: true,
  });
  if (await toggleBtn.isVisible()) {
    await toggleBtn.click();
  }
  await page
    .getByRole("navigation", { name: "CRM navigation", exact: true })
    .getByRole("link", { name: list.name, exact: true })
    .click();
  await expect(page.getByRole("heading", { name: list.name, exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Kanban", exact: true }).click();
  await expect(page.getByRole("list", { name: "List stages", exact: true })).toBeVisible();

  await setTheme(page, "light");
  await page.screenshot({
    path: path.join(visualQaDir, "crm-kanban-light-desktop.png"),
  });
  await setTheme(page, "dark");
  await page.screenshot({
    path: path.join(visualQaDir, "crm-kanban-dark-desktop.png"),
  });

  // 3. Two-Column Full-Page Record Canvas (Desktop & Mobile, Light & Dark)
  await page.goto(`/crm/company/${co1.id}`);
  await expect(page.locator(".crm-record-canvas")).toBeVisible();
  await expect(
    page.locator(".crm-record-canvas").getByRole("list", { name: "Timeline", exact: true }),
  ).toContainText(`SSO setup ${suffix}`);

  await setTheme(page, "light");
  await page.screenshot({
    path: path.join(visualQaDir, "crm-record-canvas-light-desktop.png"),
  });
  await setTheme(page, "dark");
  await page.screenshot({
    path: path.join(visualQaDir, "crm-record-canvas-dark-desktop.png"),
  });

  await page.setViewportSize({ width: 390, height: 844 });
  const collapseCanvasSidebar = page.getByRole("button", {
    name: "Collapse sidebar",
    exact: true,
  });
  if (await collapseCanvasSidebar.isVisible()) {
    await collapseCanvasSidebar.click();
  }
  await setTheme(page, "light");
  await assertNoHorizontalOverflow(page);
  await page.screenshot({
    path: path.join(visualQaDir, "crm-record-canvas-light-mobile.png"),
  });
  await setTheme(page, "dark");
  await assertNoHorizontalOverflow(page);
  await page.screenshot({
    path: path.join(visualQaDir, "crm-record-canvas-dark-mobile.png"),
  });
});
