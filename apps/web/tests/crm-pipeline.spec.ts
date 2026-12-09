import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { createDb, coreSchema } from "@owneverything/core";
import { authFixture as fixture } from "./auth-fixture.ts";
import { resetAuthTestState } from "./test-helpers.ts";

test.beforeEach(async () => {
  await resetAuthTestState(["crm", "support"]);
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
async function crm(page: Page) {
  await page
    .getByRole("navigation", { name: "Main navigation", exact: true })
    .getByRole("link", { name: "CRM", exact: true })
    .click();
}
async function fixtures(page: Page) {
  const prefix = `Pipeline ${randomUUID().slice(0, 8)}`;
  const company = await action(page, "crm.company.create", { name: `${prefix} company` });
  const usd = await action(page, "crm.deal.create", {
    name: `${prefix} USD renewal`,
    companyId: company.id,
    stage: "qualified",
    valueMinor: 125000,
    currency: "USD",
  });
  const eur = await action(page, "crm.deal.create", {
    name: `${prefix} EUR expansion`,
    companyId: company.id,
    stage: "qualified",
    valueMinor: 90000,
    currency: "EUR",
  });
  return { prefix, company, usd, eur };
}
const column = (page: Page, label: string) =>
  page.getByRole("listitem", { name: `${label} stage`, exact: true });

test("the pipeline board groups totals by currency, moves deals and rolls back stale moves", async ({ page }) => {
  test.setTimeout(90000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await login(page);
  const { prefix, usd, eur } = await fixtures(page);
  await crm(page);
  await page.getByRole("button", { name: "Board", exact: true }).click();
  await page.getByLabel("Search deals", { exact: true }).fill(prefix);
  const qualified = column(page, "Qualified");
  await expect(qualified.getByRole("button", { name: usd.name })).toBeVisible();
  await expect(qualified.getByRole("button", { name: eur.name })).toBeVisible();
  const totals = qualified.getByLabel("Qualified totals");
  await expect(totals).toContainText("USD");
  await expect(totals).toContainText("EUR");
  await expect(totals).toContainText("$1.3K");
  await expect(totals).toContainText("€900");

  // Drag and drop calls crm.deal.update with the card's version.
  await qualified
    .locator(`[data-deal-id="${usd.id}"]`)
    .dragTo(column(page, "Proposal"));
  await expect(page.getByRole("status").filter({ hasText: "Moved" })).toContainText(
    `Moved ${usd.name} to Proposal.`,
  );
  await expect(column(page, "Proposal").getByRole("button", { name: usd.name })).toBeVisible();
  const moved = await action(page, "crm.deal.get", { id: usd.id });
  expect(moved.stageKey).toBe("proposal");
  expect(moved.version).toBe(2);

  // Someone else edits the EUR deal; this board still holds version 1.
  const { version, ...fields } = await action(page, "crm.deal.get", { id: eur.id });
  await action(page, "crm.deal.update", { ...fields, expectedVersion: version, name: `${eur.name} (edited)` });
  await qualified.getByLabel(`Move ${eur.name}`, { exact: true }).selectOption("negotiation");
  await expect(page.getByRole("alert")).toContainText("changed elsewhere");
  await expect(qualified.getByRole("button", { name: `${eur.name} (edited)` })).toBeVisible();
  await expect(column(page, "Negotiation").getByRole("button", { name: eur.name })).toHaveCount(0);

  // Moving to lost asks for the required reason first.
  await column(page, "Proposal")
    .getByLabel(`Move ${usd.name}`, { exact: true })
    .selectOption("lost");
  const reason = page.getByRole("dialog", { name: `Why was ${usd.name} lost?` });
  await reason.getByLabel("Lost reason", { exact: true }).fill("Chose another vendor");
  await reason.getByRole("button", { name: "Mark lost", exact: true }).click();
  await expect(column(page, "Lost").getByRole("button", { name: usd.name })).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "Moved" })).toContainText(`Moved ${usd.name} to Lost.`);
  expect((await action(page, "crm.deal.get", { id: usd.id })).lostReason).toBe("Chose another vendor");
  await page.screenshot({ path: test.info().outputPath("owneverything-crm-board.png") });

  // The list view keeps its server filters across reloads; ? opens shortcuts.
  await page.getByRole("button", { name: "List", exact: true }).click();
  await page.getByLabel("Filter stage", { exact: true }).selectOption("lost");
  await expect(page.locator(".crm-workspace tbody tr")).toHaveCount(1);
  await page.reload();
  await expect(page.getByLabel("Filter stage", { exact: true })).toHaveValue("lost");
  await expect(page.locator(".crm-workspace tbody tr")).toHaveCount(1);
  await page.locator("body").press("j");
  await expect(page.locator("tr.crm-row-selected")).toContainText(usd.name);
  await page.keyboard.press("?");
  await expect(page.getByRole("dialog", { name: "Keyboard shortcuts" })).toBeVisible();
  await page.keyboard.press("Escape");
  // Enter on a focused control activates it; with nothing focused it opens the row.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog", { name: "Deal", exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});

test("the record timeline logs activity, pages and surfaces next steps on Home", async ({ page }) => {
  test.setTimeout(90000);
  await login(page);
  const { usd } = await fixtures(page);
  for (let n = 0; n < 26; n++)
    await action(page, "crm.activity.create", {
      subject: { type: "deal", id: usd.id },
      content: { kind: "note", body: `Earlier note ${String(n).padStart(2, "0")}` },
    });
  await page.goto(`/crm?recordModule=crm&recordType=deal&recordId=${usd.id}`);
  const panel = page.getByRole("dialog", { name: "Deal", exact: true });
  await panel.getByRole("tab", { name: "Activity", exact: true }).click();
  const timeline = panel.getByRole("list", { name: "Timeline" });
  await expect(timeline.getByText("Earlier note 25")).toBeVisible();
  await expect(timeline.getByText("Earlier note 00")).toHaveCount(0);
  await panel.getByRole("button", { name: "Older activity", exact: true }).click();
  await expect(timeline.getByText("Earlier note 00")).toBeVisible();

  const composer = panel.getByRole("form", { name: "Log activity" });
  await composer.getByLabel("Note (Markdown)", { exact: true }).fill("**Pricing** agreed in principle");
  await composer.getByRole("button", { name: "Log note", exact: true }).click();
  await expect(timeline.locator("li").first()).toContainText("Pricing agreed in principle");
  await expect(timeline.locator("li").first().locator("strong")).toHaveText("Pricing");
  await timeline.locator("li").first().getByRole("button", { name: "Edit", exact: true }).click();
  await timeline.getByLabel("Edit note", { exact: true }).fill("Pricing agreed, pending legal");
  await timeline.getByRole("button", { name: "Save note", exact: true }).click();
  await expect(timeline.locator("li").first()).toContainText("version 2");

  await composer.getByRole("radio", { name: "Next step", exact: true }).click();
  const step = `Send order form ${randomUUID().slice(0, 6)}`;
  await composer.getByLabel("Next step", { exact: true }).fill(step);
  await composer.getByRole("button", { name: "Log next step", exact: true }).click();
  await expect(timeline.getByText(step)).toBeVisible();
  // The due day is written as a day, not as an ISO date.
  await expect(timeline.locator("li").filter({ hasText: step })).toContainText(
    / · due [A-Z][a-z]{2} \d{1,2}/,
  );
  await panel.getByRole("button", { name: "Close record panel", exact: true }).click();

  await page.goto("/");
  await page.getByRole("button", { name: "CRM next steps", exact: true }).click();
  const home = page.getByRole("region", { name: "CRM next steps" });
  await expect(home.getByText(step)).toBeVisible();
  await home.getByLabel(`Mark done: ${step}`, { exact: true }).check();
  await expect(home.getByText(step)).toHaveCount(0);
});

test("tasks and tickets created from a deal are linked atomically and read-only for viewers", async ({ page, browser }) => {
  test.setTimeout(90000);
  await login(page);
  const { prefix, company, usd } = await fixtures(page);
  const project = await action(page, "projects.project.create", {
    name: `${prefix} delivery`,
    companyId: company.id,
  });
  await page.goto(`/crm?recordModule=crm&recordType=deal&recordId=${usd.id}`);
  const panel = page.getByRole("dialog", { name: "Deal", exact: true });
  await panel.getByRole("tab", { name: "Related", exact: true }).click();
  await panel.getByRole("button", { name: "Create ticket", exact: true }).click();
  const ticketForm = panel.getByRole("form", { name: "New ticket from deal" });
  await ticketForm.getByLabel("Ticket subject", { exact: true }).fill(`${prefix} security questionnaire`);
  await ticketForm.getByRole("button", { name: "Create linked ticket", exact: true }).click();
  await expect(panel.getByRole("status")).toContainText("Ticket created and linked");
  const linked = panel.getByRole("region", { name: "Linked records" });
  await expect(linked.getByRole("button", { name: `${prefix} security questionnaire` })).toBeVisible();

  await panel.getByRole("button", { name: "Create task", exact: true }).click();
  const taskForm = panel.getByRole("form", { name: "New task from deal" });
  await taskForm
    .getByRole("combobox", { name: "Project", exact: true })
    .selectOption({ label: `${prefix} delivery · this company` });
  await taskForm.getByLabel("Task title", { exact: true }).fill(`${prefix} order form`);
  await taskForm.getByRole("button", { name: "Create linked task", exact: true }).click();
  await expect(linked.getByRole("button", { name: `${prefix} order form` })).toBeVisible();

  await panel.getByRole("tab", { name: "Activity", exact: true }).click();
  const timeline = panel.getByRole("list", { name: "Timeline" });
  await expect(timeline).toContainText(`${prefix} security questionnaire`);
  await expect(timeline).toContainText(`${prefix} order form`);
  await timeline.getByRole("button", { name: `${prefix} order form` }).click();
  await expect(page.getByRole("dialog", { name: "Task", exact: true })).toBeVisible();

  // Viewers can read the linked work but cannot log activity or create work.
  const context = await browser.newContext();
  const viewer = await context.newPage();
  try {
    await login(viewer, fixture.viewerEmail);
    await viewer.goto(`/crm?recordModule=crm&recordType=deal&recordId=${usd.id}`);
    const readOnly = viewer.getByRole("dialog", { name: "Deal", exact: true });
    await readOnly.getByRole("tab", { name: "Activity", exact: true }).click();
    await expect(readOnly.getByRole("list", { name: "Timeline" })).toContainText(`${prefix} security questionnaire`);
    await expect(readOnly.getByRole("form", { name: "Log activity" })).toHaveCount(0);
    await readOnly.getByRole("tab", { name: "Related", exact: true }).click();
    await expect(readOnly.getByRole("button", { name: "Create ticket", exact: true })).toHaveCount(0);
  } finally {
    await context.close();
  }
});
