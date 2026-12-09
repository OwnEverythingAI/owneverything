import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { createDb, coreSchema } from "@owneverything/core";
import { authFixture as fixture } from "./auth-fixture.ts";
import { resetAuthTestState } from "./test-helpers.ts";

// Each test represents an independent user visit, not a burst of login attempts.
// Reset only the disposable fixture's limiter; production rate limits stay enabled.
test.beforeEach(async () => {
  await resetAuthTestState(["crm", "support"]);
});

async function login(page: Page, email = fixture.editorEmail) {
  await page.goto("/crm");
  await expect(
    page.getByRole("heading", { name: "Welcome back" }),
  ).toBeVisible();
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(fixture.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Current work" }),
  ).toBeVisible();
  await page
    .getByRole("navigation", { name: "Main navigation" })
    .getByRole("link", { name: "CRM", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "Refresh", exact: true }),
  ).toBeEnabled();
}
test("sign in, persist linked CRM records, edit, reload and sign out", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await login(page);
  const suffix = randomUUID().slice(0, 8);
  const company = `Example ${suffix}`;
  const deal = `Launch ${suffix}`;
  await page
    .getByRole("navigation", { name: "CRM navigation", exact: true })
    .getByRole("link", { name: "Companies", exact: true })
    .click();
  await page.getByRole("button", { name: "New company", exact: true }).click();
  await page.getByLabel("Name", { exact: true }).fill(company);
  await page.getByRole("button", { name: "Create company", exact: true }).click();
  await expect(page.getByRole("dialog")).not.toBeVisible();
  await page.getByLabel("Search companies", { exact: true }).fill(company);
  await expect(
    page.getByRole("row").filter({ hasText: company }),
  ).toBeVisible();
  await page
    .getByRole("navigation", { name: "CRM navigation", exact: true })
    .getByRole("link", { name: "Contacts", exact: true })
    .click();
  await page.getByRole("button", { name: "New contact", exact: true }).click();
  await page.getByLabel("Name", { exact: true }).fill(`Casey ${suffix}`);
  await page
    .getByLabel("Email", { exact: true })
    .fill(`casey-${suffix}@example.test`);
  await page.getByText("Find another company", { exact: true }).click();
  await page.getByLabel("Find company", { exact: true }).fill(company);
  await page
    .getByLabel("Company", { exact: true })
    .selectOption({ label: company });
  await page.getByRole("button", { name: "Create contact", exact: true }).click();
  await expect(page.getByRole("dialog")).not.toBeVisible();
  await page
    .getByRole("navigation", { name: "CRM navigation", exact: true })
    .getByRole("link", { name: "Deals", exact: true })
    .click();
  await page.getByRole("button", { name: "New deal", exact: true }).click();
  await page.getByLabel("Name", { exact: true }).fill(deal);
  await page.getByText("Find another company", { exact: true }).click();
  await page.getByLabel("Find company", { exact: true }).fill(company);
  await page
    .getByLabel("Company", { exact: true })
    .selectOption({ label: company });
  await page.getByText("Find another contact", { exact: true }).click();
  await page
    .getByLabel("Find contact", { exact: true })
    .fill(`Casey ${suffix}`);
  await page
    .getByLabel("Contact", { exact: true })
    .selectOption({ label: `Casey ${suffix}` });
  await page.getByLabel("Value (USD)", { exact: true }).fill("1234.56");
  await page.getByRole("button", { name: "Create deal", exact: true }).click();
  await expect(page.getByRole("dialog")).not.toBeVisible();
  await page.getByLabel("Search deals", { exact: true }).fill(deal);
  await page.reload();
  const row = page.getByRole("row").filter({ hasText: deal });
  await expect(row).toContainText("$1,234.56");
  await row.getByRole("button", { name: "Edit" }).click();
  await page.getByLabel("Stage", { exact: true }).selectOption("qualified");
  await page.getByRole("button", { name: "Save deal", exact: true }).click();
  // The list shows the configured stage label.
  await expect(row).toContainText("Qualified");
  await page.reload();
  await expect(row).toContainText("Qualified");
  await row.getByRole("button", { name: "Edit" }).click();
  await page.getByLabel("Stage", { exact: true }).selectOption("won");
  await page.getByRole("button", { name: "Save deal", exact: true }).click();
  await expect(row).toContainText("Won");
  await page
    .getByRole("navigation", { name: "Main navigation" })
    .getByRole("link", { name: "Projects", exact: true })
    .click();
  const projectName = `${company} · Onboarding`;
  await page
    .getByRole("button", { name: "Project portfolio", exact: true })
    .click();
  await page
    .getByLabel("Search all projects", { exact: true })
    .fill(projectName);
  const portfolioRow = page
    .locator(".project-portfolio tbody tr")
    .filter({ hasText: projectName });
  await expect
    .poll(async () => {
      await page
        .getByRole("button", { name: "Refresh portfolio", exact: true })
        .click();
      return portfolioRow.count();
    })
    .toBe(1);
  await portfolioRow
    .getByRole("button", { name: "Open workspace", exact: true })
    .click();
  await expect(page.getByRole("heading", { name: projectName })).toBeVisible();
  await expect(
    page.getByText("Created from a won deal", { exact: false }),
  ).toBeVisible();
  await page.getByRole("button", { name: /Schedule the kickoff/ }).click();
  const taskPanel = page.getByRole("dialog", { name: "Task", exact: true });
  await expect(taskPanel).toBeVisible();
  await taskPanel.getByLabel("Status", { exact: true }).selectOption("done");
  await taskPanel
    .getByLabel("Assignee", { exact: true })
    .selectOption({ label: "Browser viewer" });
  await page.getByRole("button", { name: "Save task", exact: true }).click();
  await expect(page.getByRole("status")).toHaveText("Task saved.");
  await page.getByRole("button", { name: "Close record panel" }).click();
  await expect(page.getByRole("dialog")).not.toBeVisible();
  await expect(
    page
      .getByRole("region", { name: "Done", exact: true })
      .getByRole("button", { name: /Schedule the kickoff/ }),
  ).toContainText("Browser viewer");
  await page.reload();
  await page.getByLabel("Select project").selectOption({ label: projectName });
  await expect(
    page
      .getByRole("region", { name: "Done", exact: true })
      .getByRole("button", { name: /Schedule the kickoff/ }),
  ).toBeVisible();
  await page.getByRole("button", { name: "List", exact: true }).click();
  await expect(
    page
      .getByRole("region", { name: "Done tasks", exact: true })
      .getByRole("button", { name: /Schedule the kickoff/ }),
  ).toBeVisible();
  await page.getByLabel("Account", { exact: true }).click();
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Welcome back" }),
  ).toBeVisible();
  await page.goto("/crm");
  await expect(page).toHaveURL(/\/login$/);
  expect(errors).toEqual([]);
});
test("a signed-in member who opens the sign-in page is offered the workspace", async ({
  page,
}) => {
  await login(page);
  await page.goto("/login?returnTo=/crm");
  await expect(
    page.getByRole("heading", { name: "You’re signed in" }),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Open workspace", exact: true }),
  ).toHaveAttribute("href", "/crm");
  await expect(
    page.getByRole("button", { name: "Sign out", exact: true }),
  ).toBeVisible();
});
test("a record's own page links back to its app, and a choice in the phone drawer moves focus to the page", async ({
  page,
}) => {
  await login(page);
  const response = await page.request.post("/api/actions", {
    headers: { origin: fixture.origin },
    data: {
      action: "crm.company.create",
      input: { name: `Back link ${randomUUID().slice(0, 8)}` },
      idempotencyKey: randomUUID(),
    },
  });
  const company = (await response.json()).result;
  await page.goto(`/crm/company/${company.id}`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
  const sidebar = page.locator("#context-sidebar");
  await expect(sidebar.getByRole("link")).toHaveCount(1);
  await sidebar.getByRole("link", { name: "Back to CRM", exact: true }).click();
  await expect(page).toHaveURL(/\/crm(\?|$)/);
  const companies = sidebar.getByRole("link", {
    name: "Companies",
    exact: true,
  });
  await expect(companies).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await companies.click();
  await expect(
    page.getByRole("heading", { name: "Companies", exact: true }),
  ).toBeVisible();
  await expect(sidebar).toBeHidden();
  await expect(page.getByRole("main")).toBeFocused();
});
test("viewer UI and API both prevent edits", async ({ page }) => {
  await login(page, fixture.viewerEmail);
  await expect(
    page.getByRole("button", { name: "New deal", exact: true }),
  ).toHaveCount(0);
  const response = await page.request.post("/api/actions", {
    headers: { origin: fixture.origin },
    data: {
      action: "crm.company.create",
      input: { name: "Denied" },
      idempotencyKey: randomUUID(),
    },
  });
  expect(response.status()).toBe(403);
  await page
    .getByRole("navigation", { name: "Main navigation" })
    .getByRole("link", { name: "Projects", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "Refresh", exact: true }),
  ).toBeEnabled();
  await expect(
    page.getByRole("button", { name: "New project", exact: true }),
  ).toHaveCount(0);
  const projectWrite = await page.request.post("/api/actions", {
    headers: { origin: fixture.origin },
    data: {
      action: "projects.project.create",
      input: { name: "Denied" },
      idempotencyKey: randomUUID(),
    },
  });
  expect(projectWrite.status()).toBe(403);
});

test("manual projects and tasks persist without a deal and work on mobile", async ({
  page,
}) => {
  await login(page);
  await page
    .getByRole("navigation", { name: "Main navigation" })
    .getByRole("link", { name: "Projects", exact: true })
    .click();
  await page.getByRole("button", { name: "New project", exact: true }).click();
  const name = `Internal launch ${randomUUID().slice(0, 8)}`;
  await page.getByLabel("Project name", { exact: true }).fill(name);
  await page
    .getByLabel("Project owner", { exact: true })
    .selectOption({ label: "Browser editor" });
  await page.getByRole("button", { name: "Create project", exact: true }).click();
  await expect(page.getByRole("heading", { name })).toBeVisible();
  await page.getByRole("button", { name: "New task", exact: true }).click();
  await page
    .getByLabel("Task title", { exact: true })
    .fill("Prepare the launch brief");
  await page.getByLabel("Assignee", { exact: true }).selectOption("");
  await page.getByRole("button", { name: "Create task", exact: true }).click();
  await expect(page.getByRole("dialog")).not.toBeVisible();
  await page.getByRole("button", { name: /Prepare the launch brief/ }).click();
  await expect(page.getByLabel("Assignee", { exact: true })).toHaveValue("");
  await page.getByRole("button", { name: "Close record panel" }).click();
  await page.getByRole("button", { name: "Edit project", exact: true }).click();
  await page.getByLabel("Status", { exact: true }).selectOption("completed");
  await page.getByRole("button", { name: "Save project", exact: true }).click();
  await expect(page.getByRole("dialog")).not.toBeVisible();
  await page.reload();
  await page.getByLabel("Select project").selectOption({ label: name });
  await expect(
    page.getByRole("button", { name: /Prepare the launch brief/ }),
  ).toBeVisible();
  await expect(page.locator(".project-meta")).toContainText("Completed");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: "dark" });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
});
test("refresh and pagination replace stale selected projects beyond the first page", async ({
  page,
}) => {
  await login(page);
  const projects = Array.from({ length: 101 }, (_, index) => ({
    id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
    name: `Paginated project ${index + 1}`,
    key: `PP${index + 1}`,
    keyEditable: true,
    description: "",
    companyId: null,
    ownerId: null,
    status: "active",
    version: 1,
    sourceDealId: null,
    onboarding: null,
  }));
  const selected = projects[100]!;
  await page.route("**/api/actions", async (route) => {
    const { action, input } = route.request().postDataJSON();
    let result: unknown;
    if (action === "projects.project.list")
      result = input.after ? [selected] : projects.slice(0, 100);
    else if (action === "projects.project.get") result = selected;
    else if (action === "projects.project.update") {
      if (input.expectedVersion !== selected.version) {
        await route.fulfill({ status: 409, json: { error: "Stale project" } });
        return;
      }
      Object.assign(selected, {
        name: input.name,
        version: selected.version + 1,
      });
      result = selected;
    } else {
      await route.continue();
      return;
    }
    await route.fulfill({ json: { result } });
  });
  await page
    .getByRole("navigation", { name: "Main navigation" })
    .getByRole("link", { name: "Projects", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Load more projects", exact: true })
    .click();
  await page.getByLabel("Select project").selectOption(selected.id);
  selected.name = "Changed by another editor";
  selected.version = 2;
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: selected.name, exact: true }),
  ).toBeVisible();
  selected.name = "Changed again before pagination";
  selected.version = 3;
  await page
    .getByRole("button", { name: "Load more projects", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: selected.name, exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Edit project", exact: true }).click();
  await page
    .getByLabel("Project name", { exact: true })
    .fill("Saved with the current version");
  await page.getByRole("button", { name: "Save project", exact: true }).click();
  await expect(page.getByRole("dialog")).not.toBeVisible();
  await expect(
    page.getByRole("heading", {
      name: "Saved with the current version",
      exact: true,
    }),
  ).toBeVisible();
});

test("login stays usable at mobile width and follows system appearance", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto("/login");
  await expect(
    page.getByRole("button", { name: "Sign in", exact: true }),
  ).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  await expect(page.locator("body")).not.toHaveCSS(
    "background-color",
    "rgb(255, 255, 255)",
  );
});

test("support tickets link companies and projects, persist edits and internal notes, and fit mobile", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await login(page);
  const suffix = randomUUID().slice(0, 8),
    subject = `Access question ${suffix}`;
  // Use the same authenticated action transport to prepare linked records.
  const linked = await page.evaluate(
    async ({ suffix }) => {
      async function action(action: string, input: unknown) {
        const response = await fetch("/api/actions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            action,
            input,
            idempotencyKey: crypto.randomUUID(),
          }),
        });
        const result = await response.json();
        if (!response.ok) throw new Error(JSON.stringify(result));
        return result;
      }
      const company = await action("crm.company.create", {
        name: `Support company ${suffix}`,
      });
      const project = await action("projects.project.create", {
        name: `Support project ${suffix}`,
        companyId: company.result.id,
      });
      return { company: company.result, project: project.result };
    },
    { suffix },
  );
  await page
    .getByRole("navigation", { name: "Main navigation" })
    .getByRole("link", { name: "Support", exact: true })
    .click();
  await page.getByRole("button", { name: "New ticket", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "New ticket", exact: true });
  await dialog.getByLabel("Subject", { exact: true }).fill(subject);
  await dialog
    .getByLabel("Description", { exact: true })
    .fill("Please confirm the team access before kickoff.");
  await dialog
    .getByLabel("Project", { exact: true })
    .selectOption(linked.project.id);
  await expect(dialog.getByLabel("Company", { exact: true })).toHaveValue(
    linked.company.id,
  );
  let releaseCreate!: () => void;
  const createGate = new Promise<void>((resolve) => {
    releaseCreate = resolve;
  });
  let releaseNote!: () => void;
  const noteGate = new Promise<void>((resolve) => {
    releaseNote = resolve;
  });
  await page.route("**/api/actions", async (route) => {
    const { action } = route.request().postDataJSON();
    if (
      action !== "support.ticket.create" &&
      action !== "support.note.create"
    ) {
      await route.continue();
      return;
    }
    const response = await route.fetch();
    await (action === "support.ticket.create" ? createGate : noteGate);
    await route.fulfill({ response });
  });
  await dialog
    .getByRole("button", { name: "Create ticket", exact: true })
    .click();
  await expect(
    dialog.getByRole("button", { name: "Creating…" }),
  ).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel("Subject", { exact: true })).toHaveValue(
    subject,
  );
  releaseCreate();
  await expect(dialog).not.toBeVisible();
  const detail = page.getByRole("article", { name: "Ticket details" });
  await expect(
    detail.getByRole("heading", { name: subject, exact: true }),
  ).toBeVisible();
  await detail
    .getByLabel("Status", { exact: true })
    .selectOption("in_progress");
  await detail.getByLabel("Priority", { exact: true }).selectOption("high");
  await detail.getByLabel("Queue", { exact: true }).fill("Delivery");
  await detail
    .getByLabel("Assignee", { exact: true })
    .selectOption({ label: "Browser editor" });
  await detail
    .getByLabel("Add internal note", { exact: true })
    .fill("Access confirmed. Follow up at kickoff.");
  await detail
    .getByRole("button", { name: "Save ticket", exact: true })
    .click();
  await expect(
    detail.getByRole("button", { name: "Save ticket", exact: true }),
  ).toBeEnabled();
  await expect(
    detail.getByLabel("Add internal note", { exact: true }),
  ).toHaveValue("Access confirmed. Follow up at kickoff.");
  await detail.getByRole("button", { name: "Add note", exact: true }).click();
  await expect(detail.getByRole("button", { name: "Adding…" })).toBeDisabled();
  await expect(
    detail.getByRole("button", { name: "Save ticket", exact: true }),
  ).toBeDisabled();
  releaseNote();
  await expect(
    detail.getByText("Access confirmed. Follow up at kickoff.", {
      exact: true,
    }),
  ).toBeVisible();
  await page.reload();
  await expect(detail.getByLabel("Subject", { exact: true })).toHaveValue(
    subject,
  );
  await page.getByRole("button", { name: "Close record panel" }).click();
  await page.getByLabel("Search tickets").fill(suffix);
  await page.getByRole("button").filter({ hasText: subject }).click();
  await expect(detail.getByLabel("Status", { exact: true })).toHaveValue(
    "in_progress",
  );
  await expect(detail.getByLabel("Queue", { exact: true })).toHaveValue(
    "Delivery",
  );
  await expect(detail.getByLabel("Project", { exact: true })).toHaveValue(
    linked.project.id,
  );
  await expect(
    detail.getByText("Access confirmed. Follow up at kickoff.", {
      exact: true,
    }),
  ).toBeVisible();
  await detail.getByLabel("Status", { exact: true }).selectOption("resolved");
  await detail
    .getByRole("button", { name: "Save ticket", exact: true })
    .click();
  await expect(detail.getByLabel("Status", { exact: true })).toHaveValue(
    "resolved",
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: "dark" });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await page
    .getByRole("button", { name: "Close record panel", exact: true })
    .click();
  await page.getByRole("button", { name: "Collapse sidebar" }).click();
  await expect(
    page.getByRole("button").filter({ hasText: subject }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Open", exact: true }).click();
  await expect(page.getByText("No matching tickets")).toBeVisible();
  expect(errors).toEqual([]);
});

test("support viewer can read tickets but cannot edit or add notes", async ({
  page,
}) => {
  await login(page, fixture.viewerEmail);
  await page.goto("/support");
  await expect(
    page.getByRole("heading", { name: "Support", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "New ticket", exact: true }),
  ).toHaveCount(0);
  const rows = page.locator(".support-ticket-row");
  await expect(rows.first()).toBeVisible();
  await rows.first().click();
  const detail = page.getByRole("article", { name: "Ticket details" });
  await expect(detail.getByLabel("Subject", { exact: true })).toBeDisabled();
  await expect(
    detail.getByRole("button", { name: "Save ticket", exact: true }),
  ).toHaveCount(0);
  await expect(
    detail.getByRole("button", { name: "Add note", exact: true }),
  ).toHaveCount(0);
  const status = await page.evaluate(
    async () =>
      (
        await fetch("/api/actions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            action: "support.ticket.create",
            input: { subject: "Unauthorized" },
            idempotencyKey: crypto.randomUUID(),
          }),
        })
      ).status,
  );
  expect(status).toBe(403);
});

test("documents persist page revisions and binary downloads, restore history, and fit mobile", async ({
  page,
}, testInfo) => {
  await login(page);
  await page.goto("/documents");
  const suffix = randomUUID().slice(0, 8),
    space = `Docs ${suffix}`;
  await page.getByRole("button", { name: "New space", exact: true }).click();
  await page.getByLabel("Space name", { exact: true }).fill(space);
  await page.getByLabel("Visibility", { exact: true }).selectOption("private");
  await page.getByRole("button", { name: "Create space", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: space, exact: true }),
  ).toBeVisible();
  await page
    .getByText("Create a page or upload a file", { exact: true })
    .click();
  await page.getByLabel("Title", { exact: true }).fill(`Handbook ${suffix}`);
  await page
    .getByLabel("Page content", { exact: true })
    .fill("Original onboarding instructions");
  await page.getByRole("button", { name: "Create page", exact: true }).click();
  await expect(page.getByLabel("Document content", { exact: true })).toHaveText(
    "Original onboarding instructions",
  );
  await page
    .getByLabel("Document content", { exact: true })
    .fill("Updated onboarding instructions");
  await page.getByRole("button", { name: "Save changes", exact: true }).click();
  await expect(page.locator("article")).toContainText("Revision 2");
  await expect(
    page.getByText("All changes saved", { exact: true }),
  ).toBeVisible();
  await page.getByText("Revision history", { exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Restore revision 1", exact: true }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Restore revision 1", exact: true })
    .click();
  await expect(page.getByLabel("Document content", { exact: true })).toHaveText(
    "Original onboarding instructions",
  );
  await expect(page.locator("article")).toContainText("Revision 3");
  await page.reload();
  await page
    .getByRole("button", { name: `${space} · private`, exact: true })
    .click();
  await page
    .locator(".document-row")
    .filter({ hasText: `Handbook ${suffix}` })
    .click();
  await expect(page.getByLabel("Document content", { exact: true })).toHaveText(
    "Original onboarding instructions",
  );
  await page
    .getByText("Create a page or upload a file", { exact: true })
    .click();
  await page.getByLabel("Type", { exact: true }).selectOption("file");
  await page.getByLabel("Title", { exact: true }).fill(`Attachment ${suffix}`);
  await page.getByLabel("File · up to 5 MiB", { exact: true }).setInputFiles({
    name: "hello.bin",
    mimeType: "application/octet-stream",
    buffer: Buffer.from([0, 255, 1, 254, 4, 3, 2]),
  });
  await page.getByRole("button", { name: "Upload file", exact: true }).click();
  await expect(page.getByLabel("Document title", { exact: true })).toHaveValue(
    `Attachment ${suffix}`,
  );
  const downloading = page.waitForEvent("download");
  await page
    .getByRole("button", { name: "Download file", exact: true })
    .click();
  const file = await downloading;
  expect(file.suggestedFilename()).toBe("hello.bin");
  const stream = await file.createReadStream();
  const chunks: Buffer[] = [];
  for await (const chunk of stream!) chunks.push(Buffer.from(chunk));
  expect(Buffer.concat(chunks)).toEqual(Buffer.from([0, 255, 1, 254, 4, 3, 2]));
  await page.screenshot({
    path: testInfo.outputPath("documents-desktop.png"),
    fullPage: true,
  });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await page.screenshot({
    path: testInfo.outputPath("documents-mobile.png"),
    fullPage: true,
  });
});

test("owner invites a local teammate, who accepts and signs in; editor cannot administer team", async ({
  page,
  browser,
}, testInfo) => {
  await login(page, fixture.ownerEmail);
  await page.goto("/team");
  const email = `invited-${randomUUID()}@example.test`;
  await page
    .getByRole("button", { name: "Invite teammate", exact: true })
    .click();
  const invite = page.getByRole("dialog", { name: "Invite teammate" });
  await invite.getByLabel("Email", { exact: true }).fill(email);
  await invite
    .getByRole("combobox", { name: "Role", exact: true })
    .selectOption("viewer");
  await invite
    .getByRole("button", { name: "Create invitation", exact: true })
    .click();
  const link = invite.getByLabel("Invitation link", { exact: true });
  await expect(link).toHaveValue(/\/invite#/);
  const url = await link.inputValue();
  const context = await browser.newContext(),
    guest = await context.newPage();
  try {
    await guest.goto(url);
    await guest.getByLabel("Invited email", { exact: true }).fill(email);
    await guest
      .getByLabel("Your name", { exact: true })
      .fill("Invited browser teammate");
    await guest
      .getByLabel("Create password", { exact: true })
      .fill(fixture.password);
    await guest
      .getByRole("button", { name: "Accept invitation", exact: true })
      .click();
    await expect(
      guest.getByText("Invitation accepted. Sign in to open your workspace."),
    ).toBeVisible();
    await guest.getByRole("link", { name: "Continue", exact: true }).click();
    await guest.getByLabel("Email", { exact: true }).fill(email);
    await guest.getByLabel("Password", { exact: true }).fill(fixture.password);
    await guest.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(
      guest.getByRole("heading", { name: "Current work" }),
    ).toBeVisible();
    await guest.goto("/team");
    await expect(
      guest.getByText("Only workspace owners can manage team access."),
    ).toBeVisible();
    await page.reload();
    const member = page
      .getByRole("table", { name: "Members" })
      .getByRole("row")
      .filter({ hasText: email });
    await expect(member).toBeVisible();
    await member
      .getByRole("button", { name: "Revoke access for Invited browser teammate" })
      .click();
    await page
      .getByRole("button", { name: "Revoke access", exact: true })
      .click();
    await expect(member).toHaveCount(0);
    await guest.goto("/documents");
    await expect(guest).toHaveURL(/\/login$/);
    await page.screenshot({
      path: testInfo.outputPath("team-desktop.png"),
      fullPage: true,
    });
  } finally {
    await context.close();
  }
});

test("owner previews, publishes and reverts onboarding settings without a fork", async ({
  page,
}) => {
  await login(page, fixture.ownerEmail);
  await page.goto("/projects");
  // Onboarding settings live below the portfolio, not above every project.
  await page
    .getByRole("button", { name: "Project portfolio", exact: true })
    .click();
  await page.getByText("Onboarding template settings", { exact: true }).click();
  const settings = page.getByRole("dialog", {
    name: "Onboarding template",
    exact: true,
  });
  const name = settings.getByLabel("Project name", { exact: true });
  await expect(name).toBeEnabled();
  const first = `Welcome ${randomUUID().slice(0, 8)}`;
  await name.fill(first);
  await settings
    .getByRole("button", { name: "Validate and preview", exact: true })
    .click();
  await expect(
    settings.getByRole("region", { name: "Template preview" }),
  ).toContainText(first);
  await settings
    .getByRole("button", { name: "Publish template", exact: true })
    .click();
  await expect(settings.getByText(/Current revision:/)).toBeVisible();
  await expect(
    settings.getByRole("button", { name: "Reload saved template" }),
  ).toBeEnabled();
  const previous = await settings.getByText(/Current revision:/).innerText();
  const revision = Number(previous.split(":")[1]!.trim());
  await name.fill("A different plan");
  await settings
    .getByRole("button", { name: "Validate and preview", exact: true })
    .click();
  await settings
    .getByRole("button", { name: "Publish template", exact: true })
    .click();
  await expect(
    settings.getByText(`Current revision: ${revision + 1}`, { exact: true }),
  ).toBeVisible();
  await settings
    .getByRole("button", {
      name: `Revert to revision ${revision}`,
      exact: true,
    })
    .click();
  await expect(
    settings.getByText(`Current revision: ${revision + 2}`, { exact: true }),
  ).toBeVisible();
  await expect(name).toHaveValue(first);
  await page.reload();
  await page.getByText("Onboarding template settings", { exact: true }).click();
  await expect(name).toHaveValue(first);
  await settings.screenshot({
    path: "test-results/onboarding-configuration.png",
  });
});
