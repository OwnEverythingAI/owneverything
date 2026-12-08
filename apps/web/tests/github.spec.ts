import { test, expect, type Page } from "@playwright/test";
import { createHmac, randomUUID } from "node:crypto";
import { createDb, coreSchema } from "@owneverything/core";
import { authFixture as fixture } from "./auth-fixture.ts";
import { resetAuthTestState } from "./test-helpers.ts";

const secret = "disposable-github-webhook-secret-for-browser-tests";
const sha = "c".repeat(40);

test.beforeEach(async () => {
  await resetAuthTestState(["github"]);
});

async function login(page: Page, email = fixture.ownerEmail) {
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
async function deliver(page: Page, event: string, payload: object) {
  const body = JSON.stringify(payload);
  const response = await page.request.post("/api/github/events", {
    headers: {
      "content-type": "application/json",
      "x-github-event": event,
      "x-github-delivery": randomUUID(),
      "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
    },
    data: body,
  });
  expect(response.status(), await response.text()).toBe(200);
}

test("GitHub page records signed pull requests, links them and shows them on the task panel", async ({
  page,
}) => {
  test.setTimeout(90_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await login(page);
  const name = `app-${randomUUID().slice(0, 8)}`;
  await page.goto("/github");
  await expect(page.getByRole("heading", { name: "GitHub", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Connect a repository", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Connect a repository", exact: true });
  await dialog.getByLabel("Owner", { exact: true }).fill("example-org");
  await dialog.getByLabel("Repository", { exact: true }).fill(name);
  await dialog.getByRole("button", { name: "Connect repository", exact: true }).click();
  await expect(dialog).not.toBeVisible();
  await expect(page.getByRole("cell", { name: `example-org/${name}`, exact: true })).toBeVisible();

  const project = await action(page, "projects.project.create", {
    name: `GitHub project ${randomUUID().slice(0, 8)}`,
  });
  const task = await action(page, "projects.task.create", {
    projectId: project.id,
    title: "Ship the export",
  });
  const pullRequest = (fields: object, action = "opened") => ({
    action,
    repository: { name, owner: { login: "example-org" } },
    pull_request: {
      number: 42,
      title: "Add CSV export",
      body: `Implements task:${task.id}`,
      state: "open",
      merged: false,
      draft: false,
      user: { login: "octo-dev" },
      html_url: `https://github.com/example-org/${name}/pull/42`,
      head: { ref: "feat/export", sha },
      requested_reviewers: [{ login: "browser-reviewer" }],
      created_at: "2026-10-31T08:00:00Z",
      updated_at: "2026-10-31T08:00:00Z",
      ...fields,
    },
  });
  await deliver(page, "pull_request", pullRequest({}));
  await deliver(page, "release", {
    action: "published",
    repository: { name, owner: { login: "example-org" } },
    release: {
      id: 7001,
      tag_name: "v9.9.9",
      name: "Browser release",
      target_commitish: "main",
      author: { login: "octo-dev" },
      html_url: `https://github.com/example-org/${name}/releases/tag/v9.9.9`,
      published_at: "2026-10-31T09:00:00Z",
    },
  });

  await page.getByRole("button", { name: "Refresh GitHub", exact: true }).click();
  const toolbar = page.locator(".module-toolbar");
  await toolbar.getByLabel("Repository").selectOption({ label: `example-org/${name}` });
  await toolbar.getByLabel("Type").selectOption("pull_request");
  const row = page.getByRole("button", { name: "#42 Add CSV export", exact: true });
  await expect(row).toBeVisible();
  await expect(page.getByRole("button", { name: "v9.9.9", exact: true })).not.toBeVisible();
  await row.click();
  const panel = page.getByRole("dialog", { name: "GitHub record", exact: true });
  await expect(panel.getByRole("heading", { name: "Add CSV export" })).toBeVisible();
  await expect(panel).toContainText("External content, shown as received");
  await expect(panel).toContainText("Detected");
  await expect(panel.getByRole("button", { name: `Open task ${task.id.slice(0, 8)}` })).toBeVisible();
  await panel.getByRole("button", { name: `Open task ${task.id.slice(0, 8)}` }).click();

  const taskPanel = page.getByRole("dialog", { name: "Task details", exact: true });
  const section = taskPanel.getByRole("region", { name: "GitHub", exact: true });
  await expect(section.getByRole("button", { name: "#42 Add CSV export" })).toBeVisible();
  await expect(section).toContainText("Open");

  await deliver(
    page,
    "pull_request",
    pullRequest(
      {
        state: "closed",
        merged: true,
        merged_at: "2026-10-31T10:00:00Z",
        closed_at: "2026-10-31T10:00:00Z",
        updated_at: "2026-10-31T10:00:00Z",
      },
      "closed",
    ),
  );
  await page.goto(
    `/projects?recordModule=projects&recordType=task&recordId=${task.id}`,
  );
  await expect(
    taskPanel.getByRole("region", { name: "GitHub", exact: true }),
  ).toContainText("Merged");

  // A member's own login drives the Home review count.
  await page.goto("/github");
  await page.getByLabel("Your GitHub login", { exact: true }).fill("browser-reviewer");
  await page.getByRole("button", { name: "Save login", exact: true }).click();
  await expect(page.getByText("Saved.")).toBeVisible();
  expect(errors).toEqual([]);
});

test("viewers read GitHub records without configuration or link controls", async ({ page }) => {
  await login(page, fixture.viewerEmail);
  await page.goto("/github");
  await expect(page.getByRole("heading", { name: "GitHub", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Connect a repository" })).toHaveCount(0);
  const response = await page.request.post("/api/actions", {
    headers: { origin: fixture.origin },
    data: {
      action: "github.event.ingest",
      input: {
        deliveryId: randomUUID(),
        repository: { owner: "example-org", name: "anything" },
        hookId: null,
        event: {},
      },
      idempotencyKey: randomUUID(),
    },
  });
  expect(response.ok()).toBe(false);
});
