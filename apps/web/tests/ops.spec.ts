import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { createDb } from "@owneverything/core";
import { alerts } from "../../../modules/ops/src/schema.ts";
import { signAlert } from "../../../modules/ops/src/webhook.ts";
import { authFixture as fixture } from "./auth-fixture.ts";
import { resetAuthTestState } from "./test-helpers.ts";

test.beforeEach(async () => {
  await resetAuthTestState(["ops", "support"]);
});
async function login(page: Page, email: string) {
  await page.goto("/login");
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(fixture.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Current work" })).toBeVisible();
}

/** Runs one action as the signed-in member and returns its result. */
async function act<T>(page: Page, action: string, input: object): Promise<T> {
  const response = await page.request.post("/api/actions", {
    headers: { origin: fixture.origin },
    data: { action, input, idempotencyKey: randomUUID() },
  });
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()).result as T;
}

/** One signed delivery to a source's webhook, as a monitoring tool sends it. */
function deliver(page: Page, key: string, secret: string, fields: object) {
  const body = JSON.stringify({
    version: 1,
    name: "SpecRule",
    severity: "critical",
    status: "firing",
    timestamp: new Date().toISOString(),
    ...fields,
  });
  const timestamp = String(Math.floor(Date.now() / 1000));
  return page.request.post(`/api/ops/alerts/${key}`, {
    headers: {
      "content-type": "application/json",
      "x-owneverything-timestamp": timestamp,
      "x-owneverything-signature": signAlert(secret, timestamp, body),
    },
    data: Buffer.from(body),
  });
}

/**
 * One source through its action, then a firing and a resolved alert written as
 * stored records, so the views have a known firing and a known resolved alert.
 */
async function seed(owner: Page) {
  const suffix = randomUUID().slice(0, 8);
  const source = `Spec source ${suffix}`;
  const response = await owner.request.post("/api/actions", {
    headers: { origin: fixture.origin },
    data: { action: "ops.source.create", input: { key: `spec-${suffix}`, name: source }, idempotencyKey: randomUUID() },
  });
  expect(response.ok(), await response.text()).toBe(true);
  const sourceId: string = (await response.json()).result.id;
  const now = new Date().toISOString();
  const alert = (title: string, severity: string, status: string) => ({
    organizationId: fixture.organizationId,
    id: randomUUID(),
    sourceId,
    fingerprint: `spec:${randomUUID()}`,
    name: "SpecRule",
    severity,
    status,
    title,
    summary: "Fictional alert for the browser test",
    labels: {},
    firstSeenAt: now,
    lastSeenAt: now,
    observedAt: now,
    resolvedAt: status === "resolved" ? now : null,
  });
  const firing = alert(`Queue backlog ${suffix}`, "critical", "firing");
  const resolved = alert(`Disk usage ${suffix}`, "warning", "resolved");
  const connection = createDb(process.env["DATABASE_URL"]!);
  try {
    await connection.db.insert(alerts).values([firing, resolved]);
  } finally {
    await connection.close();
  }
  return { source, firing, resolved };
}

test("alert views, filters, the alert panel and the source dialog", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await login(page, fixture.ownerEmail);
  const seeded = await seed(page);
  const firing = page.getByRole("button", { name: seeded.firing.title, exact: true });
  const resolved = page.getByRole("button", { name: seeded.resolved.title, exact: true });

  await page.goto("/ops");
  await expect(page.getByRole("heading", { name: "Firing alerts", level: 1 })).toBeVisible();
  await expect(firing).toBeVisible();
  await expect(resolved).toHaveCount(0);

  // The sidebar views are the status filter.
  const views = page.getByRole("navigation", { name: "Ops views" });
  await views.getByRole("button", { name: "Resolved", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Resolved alerts", level: 1 })).toBeVisible();
  await expect(resolved).toBeVisible();
  await expect(firing).toHaveCount(0);
  await views.getByRole("button", { name: "All", exact: true }).click();
  await expect(page.getByRole("columnheader", { name: "Status", exact: true })).toBeVisible();
  await expect(firing).toBeVisible();
  await expect(resolved).toBeVisible();

  // Severity and source narrow the list and are kept in the link.
  const toolbar = page.locator(".view-toolbar");
  await toolbar.getByLabel("Source").selectOption({ label: seeded.source });
  await toolbar.getByLabel("Severity").selectOption({ label: "Critical" });
  await expect(page.locator(".view-footer")).toHaveText("1 alert");
  await page.reload();
  await expect(page.getByRole("heading", { name: "All alerts", level: 1 })).toBeVisible();
  await expect(page.locator(".view-toolbar").getByLabel("Severity")).toHaveValue("critical");
  await expect(firing).toBeVisible();
  await expect(resolved).toHaveCount(0);

  await firing.click();
  const panel = page.getByRole("dialog", { name: "Alert", exact: true });
  await expect(panel.getByRole("heading", { name: seeded.firing.title, level: 3 })).toBeVisible();
  const tickets = panel.getByRole("region", { name: "Support tickets", exact: true });
  await expect(tickets).toContainText("No linked ticket.");
  await expect(tickets.getByRole("button", { name: "Create a linked ticket", exact: true })).toBeVisible();

  // An existing ticket is found by searching Support, then linked.
  const subject = `Pager follow-up ${randomUUID().slice(0, 8)}`;
  const created = await page.request.post("/api/actions", {
    headers: { origin: fixture.origin },
    data: { action: "support.ticket.create", input: { subject }, idempotencyKey: randomUUID() },
  });
  expect(created.ok(), await created.text()).toBe(true);
  await tickets.getByRole("button", { name: "Link an existing ticket", exact: true }).click();
  // The list opens outside the panel's section, so it is found on the page.
  await page.getByLabel("Search tickets…", { exact: true }).fill(subject);
  await page.getByRole("option", { name: subject, exact: true }).click();
  await expect(tickets.getByRole("button", { name: subject })).toBeVisible();
  await expect(page.getByLabel("Search tickets…", { exact: true })).toHaveCount(0);

  // The seeded source names no project, so creating a task asks for one.
  const projectName = `Incidents ${randomUUID().slice(0, 8)}`;
  await act(page, "projects.project.create", { name: projectName });
  await panel.getByRole("button", { name: "Reload alert", exact: true }).click();
  const tasks = panel.getByRole("region", { name: "Tasks", exact: true });
  await expect(tasks).toContainText("No linked task.");
  await tasks.getByRole("button", { name: "Create task", exact: true }).click();
  await page.getByLabel("Search projects…", { exact: true }).fill(projectName);
  await page.getByRole("option", { name: projectName, exact: true }).click();
  // The task carries the alert's title.
  await expect(tasks.getByRole("button", { name: new RegExp(seeded.firing.title) })).toBeVisible();
  await expect(tasks).not.toContainText("No linked task.");

  // On its own page the alert's title is the page title.
  await page.goto(`/ops/alert/${seeded.firing.id}`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(seeded.firing.title);
  // An alert that cannot be read still gives the page a title.
  await page.goto(`/ops/alert/${randomUUID()}`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("This alert did not load");
  await page.getByRole("link", { name: "Back to Ops" }).click();

  await views.getByRole("button", { name: "Alert sources", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Alert sources", level: 1 })).toBeVisible();
  await expect(page.getByRole("button", { name: `Edit ${seeded.source}`, exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Add source", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Add alert source", exact: true });
  await dialog.getByLabel("Name", { exact: true }).fill("Never saved");
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(dialog).not.toBeVisible();
  await expect(page.getByText("Never saved")).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("a viewer reads alerts and sources without add or link controls", async ({ page, browser }) => {
  const owner = await browser.newPage({ baseURL: fixture.origin });
  await login(owner, fixture.ownerEmail);
  const seeded = await seed(owner);
  await owner.close();

  await login(page, fixture.viewerEmail);
  await page.goto("/ops");
  await page.getByRole("button", { name: seeded.firing.title, exact: true }).click();
  const panel = page.getByRole("dialog", { name: "Alert", exact: true });
  await expect(panel.getByRole("region", { name: "Support tickets", exact: true })).toContainText("No linked ticket.");
  await expect(panel.getByRole("button", { name: /ticket/i })).toHaveCount(0);
  await expect(panel.getByRole("region", { name: "Tasks", exact: true })).toContainText("No linked task.");
  await expect(panel.getByRole("button", { name: /task/i })).toHaveCount(0);
  await panel.getByRole("button", { name: "Close record panel", exact: true }).click();

  const views = page.getByRole("navigation", { name: "Ops views" });
  await views.getByRole("button", { name: "Alert sources", exact: true }).click();
  await expect(page.getByRole("cell", { name: seeded.source, exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Add source" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: `Edit ${seeded.source}` })).toHaveCount(0);
});

test("an owner adds a source, sees its secret once, and a signed delivery becomes a task", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await login(page, fixture.ownerEmail);
  const suffix = randomUUID().slice(0, 8);
  const key = `live-${suffix}`;
  const name = `Live source ${suffix}`;
  const projectName = `Platform ${suffix}`;
  await act(page, "projects.project.create", { name: projectName });

  await page.goto("/ops");
  const views = page.getByRole("navigation", { name: "Ops views" });
  await views.getByRole("button", { name: "Alert sources", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Alert sources", level: 1 })).toBeVisible();
  await page.getByRole("button", { name: "Add source", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Add alert source", exact: true });
  await dialog.getByLabel("Name", { exact: true }).fill(name);
  // These two fields carry a hint in their label, so they are found by its first words.
  await dialog.getByLabel(/^Source key/).fill(key);
  await dialog.getByLabel(/^Project for tasks/).selectOption({ label: projectName });
  await dialog.getByLabel("Create a Projects task automatically for firing alerts").check();
  await dialog.getByRole("button", { name: "Add source", exact: true }).click();

  // The address and the secret are shown once, with the state of the first delivery.
  await expect(dialog.getByRole("heading", { name: `Connect ${name}` })).toBeVisible();
  await expect(dialog.getByLabel("Webhook URL", { exact: true })).toHaveValue(`${fixture.origin}/api/ops/alerts/${key}`);
  const secret = await dialog.getByLabel("Signing secret", { exact: true }).inputValue();
  expect(secret).toMatch(/^oeops_[A-Za-z0-9_-]{43}$/);
  await expect(dialog).toContainText("Waiting for first delivery");

  const title = `Checkout latency ${suffix}`;
  const delivered = await deliver(page, key, secret, { fingerprint: `live:${suffix}`, title });
  expect(delivered.status(), await delivered.text()).toBe(200);
  // The open dialog hears about the delivery without a reload.
  await expect(dialog).toContainText("First delivery received");
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  await expect(dialog).not.toBeVisible();
  const row = page.getByRole("row").filter({ hasText: name });
  await expect(row).toContainText("Critical and above");
  await expect(row).not.toContainText("Waiting for first delivery");
  // No read returns the secret.
  expect(JSON.stringify(await act(page, "ops.source.list", {}))).not.toContain(secret);

  // The alert is listed with its automatic task, titled after the alert.
  // The Firing view's name carries its count.
  await views.getByRole("button", { name: /^Firing/ }).click();
  await expect(page.getByRole("row").filter({ hasText: title })).toContainText("1 task");
  await page.getByRole("button", { name: title, exact: true }).click();
  const panel = page.getByRole("dialog", { name: "Alert", exact: true });
  const tasks = panel.getByRole("region", { name: "Tasks", exact: true });
  await expect(tasks.getByRole("button", { name: new RegExp(title) })).toBeVisible();
  await panel.getByRole("button", { name: "Close record panel", exact: true }).click();

  // Rotating shows a new secret once and retires the old one at once.
  await views.getByRole("button", { name: "Alert sources", exact: true }).click();
  await page.getByRole("button", { name: `Edit ${name}`, exact: true }).click();
  const edit = page.getByRole("dialog", { name: "Edit alert source", exact: true });
  await expect(edit).toContainText("Stored encrypted");
  await edit.getByRole("button", { name: "Rotate secret…", exact: true }).click();
  await edit.getByRole("button", { name: "Rotate now", exact: true }).click();
  await expect(edit.getByRole("heading", { name: `Connect ${name}` })).toBeVisible();
  const rotated = await edit.getByLabel("Signing secret", { exact: true }).inputValue();
  expect(rotated).toMatch(/^oeops_/);
  expect(rotated).not.toBe(secret);
  expect((await deliver(page, key, secret, { fingerprint: `old:${suffix}`, title: "Signed with the old secret" })).status()).toBe(401);
  expect((await deliver(page, key, rotated, { fingerprint: `new:${suffix}`, title: "Signed with the new secret" })).status()).toBe(200);
  await edit.getByRole("button", { name: "Done", exact: true }).click();
  expect(errors).toEqual([]);
});
