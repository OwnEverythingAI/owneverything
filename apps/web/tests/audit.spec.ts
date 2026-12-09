import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { createDb, coreSchema } from "@owneverything/core";
import { authFixture as fixture } from "./auth-fixture.ts";
import { resetAuthTestState } from "./test-helpers.ts";

test.beforeEach(async () => {
  await resetAuthTestState(["crm", "support"]);
});

async function login(page: Page, email: string) {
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

test("owners browse the audit trail with filters and an actor drill-in, without contents", async ({
  page,
}) => {
  test.setTimeout(60_000);
  await login(page, fixture.ownerEmail);
  const prefix = `audit-${randomUUID().slice(0, 8)}`;
  const company = await action(page, "crm.company.create", { name: `${prefix} Harbor Co` });
  await action(page, "support.ticket.create", {
    subject: `${prefix} confidential subject`,
    companyId: company.id,
  });

  await page.goto("/audit");
  await expect(page.getByRole("heading", { name: "Actions", level: 1 })).toBeVisible();
  const trail = page.getByRole("region", { name: "Audit trail", exact: true });
  const views = page.getByRole("navigation", { name: "Audit views" });
  const rows = trail.getByRole("table", { name: "Actions" }).locator("tbody tr");
  // Background services are left out until asked for.
  await expect(trail.getByLabel("Actor")).toHaveValue("user");
  await expect(rows.filter({ hasText: "support.ticket.create" }).first()).toContainText(
    "Browser owner",
  );
  await expect(rows.filter({ hasText: "support.ticket.create" }).first()).toContainText(
    "Succeeded",
  );
  // Names, actors, times and outcomes only.
  await expect(trail).not.toContainText(`${prefix} confidential subject`);
  await expect(trail).not.toContainText(`${prefix} Harbor Co`);

  await trail.getByLabel("Action starts with").fill("support.ticket.");
  await expect
    .poll(async () => {
      const names = await rows.locator("code").allTextContents();
      return names.length > 0 && names.every((n) => n.startsWith("support.ticket."));
    })
    .toBe(true);
  await trail.getByLabel("Outcome").selectOption("failed");
  await expect
    .poll(async () => (await rows.allTextContents()).every((t) => !t.includes("Succeeded")))
    .toBe(true);
  await trail.getByLabel("Outcome").selectOption("");
  await trail.getByLabel("Action starts with").fill("");

  // Drill into one actor.
  await rows
    .filter({ hasText: "crm.company.create" })
    .first()
    .getByRole("button", { name: "Browser owner" })
    .click();
  await expect(trail.getByText("Only Browser owner")).toBeVisible();
  await expect(rows.first()).toContainText("Browser owner");
  await trail.getByRole("button", { name: "Clear actor filter" }).click();
  await expect(trail.getByLabel("Actor")).toHaveValue("user");

  // On a phone the time and the actor fold under the name instead of scrolling sideways.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(
    rows
      .filter({ hasText: "crm.company.create" })
      .first()
      .getByRole("button", { name: "Browser owner" }),
  ).toBeVisible();
  expect(
    await trail
      .locator(".view-body")
      .evaluate((body) => body.scrollWidth <= body.clientWidth),
  ).toBe(true);
  await page.setViewportSize({ width: 1280, height: 720 });

  // Events show type and delivery, not payloads.
  await views.getByRole("button", { name: "Events", exact: true }).click();
  await trail.getByLabel("Event type starts with").fill("support.");
  const events = trail.getByRole("table", { name: "Events" }).locator("tbody tr");
  await expect(events.first()).toContainText("support.");
  await expect(trail).not.toContainText(`${prefix} confidential subject`);

  // Retention defaults to keeping everything.
  await views.getByRole("button", { name: "Retention", exact: true }).click();
  await expect(trail.getByLabel("Receipts and failed attempts")).toHaveValue("");
  await expect(trail.getByLabel("Delivered events")).toHaveValue("");
  await expect(
    trail.getByText("Leave a field empty to keep everything."),
  ).toBeVisible();
});

test("a ticket panel shows its audit trail and other roles cannot browse the trail", async ({
  page,
  browser,
}) => {
  test.setTimeout(60_000);
  await login(page, fixture.ownerEmail);
  const prefix = `activity-${randomUUID().slice(0, 8)}`;
  const ticket = await action(page, "support.ticket.create", {
    subject: `${prefix} export question`,
  });
  await page.goto(`/support?recordModule=support&recordType=ticket&recordId=${ticket.id}`);
  const panel = page.getByRole("dialog", { name: "Ticket", exact: true });
  const activity = panel.getByRole("region", { name: "Audit trail", exact: true });
  await expect(
    activity.locator("tbody tr:not(.audit-event)").filter({ hasText: "support.ticket.create" }),
  ).toContainText("Browser owner");
  await expect(activity).toContainText("Contents are not shown");
  // The ticket's own events appear beside its receipts.
  await expect(
    activity.locator("tbody tr.audit-event").filter({ hasText: "support.ticket." }).first(),
  ).toBeVisible();

  const context = await browser.newContext();
  const editor = await context.newPage();
  try {
    await login(editor, fixture.editorEmail);
    await editor.goto("/audit");
    await expect(
      editor.getByText("Only workspace owners can browse the audit trail."),
    ).toBeVisible();
    await editor.goto(`/support?recordModule=support&recordType=ticket&recordId=${ticket.id}`);
    const editorPanel = editor.getByRole("dialog", { name: "Ticket", exact: true });
    await expect(
      editorPanel
        .getByRole("region", { name: "Audit trail", exact: true })
        .locator("tbody tr:not(.audit-event)")
        .filter({ hasText: "support.ticket.create" }),
    ).toBeVisible();
  } finally {
    await context.close();
  }
});
