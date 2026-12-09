import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { authFixture as fixture } from "./auth-fixture.ts";
import { resetAuthTestState } from "./test-helpers.ts";

test.use({ actionTimeout: 10_000 });

test.beforeEach(async () => {
  await resetAuthTestState([]);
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

async function action(page: Page, name: string, input: unknown) {
  const response = await page.request.post("/api/actions", {
    headers: { origin: fixture.origin },
    data: { action: name, input, idempotencyKey: randomUUID() },
  });
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()).result;
}

test("structured business memory CRUD, full-text search, filters, provenance, revisions, and archive/restore", async ({
  page,
}) => {
  test.setTimeout(90_000);
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });

  const prefix = `Mem-${randomUUID().slice(0, 8)}`;
  await login(page, fixture.editorEmail);
  await page.goto("/memory");
  await expect(
    page.getByRole("heading", { name: "All entries", exact: true }),
  ).toBeVisible();

  // Create decision entry
  await page
    .getByRole("button", { name: "New entry", exact: true })
    .click();
  const createDialog = page.getByRole("dialog", {
    name: "New entry",
    exact: true,
  });
  await createDialog
    .getByLabel("Title", { exact: true })
    .fill(`${prefix} OAuth decision`);
  await createDialog
    .getByLabel("Kind", { exact: true })
    .selectOption("decision");
  await createDialog
    .getByLabel("Tags (comma-separated)", { exact: true })
    .fill("architecture, auth");
  await createDialog
    .getByLabel("Content", { exact: true })
    .fill("Require PKCE and short-lived run tokens for all workspace agents.");
  await createDialog
    .getByRole("button", { name: "Create entry", exact: true })
    .click();
  await expect(createDialog).not.toBeVisible();

  // Create customer playbook entry
  await page
    .getByRole("button", { name: "New entry", exact: true })
    .click();
  await createDialog
    .getByLabel("Title", { exact: true })
    .fill(`${prefix} Harbor onboarding`);
  await createDialog
    .getByLabel("Kind", { exact: true })
    .selectOption("playbook");
  await createDialog
    .getByLabel("Scope", { exact: true })
    .selectOption("customer");
  await createDialog
    .getByLabel("Scope label", { exact: true })
    .fill("Harbor Logistics");
  await createDialog
    .getByLabel("Tags (comma-separated)", { exact: true })
    .fill("onboarding, sso");
  await createDialog
    .getByLabel("Content", { exact: true })
    .fill("Enable SAML SSO and schedule Tuesday cutover.");
  await createDialog
    .getByRole("button", { name: "Create entry", exact: true })
    .click();
  await expect(createDialog).not.toBeVisible();

  const list = page.getByRole("table", { name: "Knowledge entries", exact: true });
  await expect(list).toContainText(`${prefix} OAuth decision`);
  await expect(list).toContainText(`${prefix} Harbor onboarding`);

  // Full-text search
  await page
    .getByRole("searchbox", { name: "Search memory", exact: true })
    .fill(`${prefix} Harbor`);
  await expect(list).toContainText(`${prefix} Harbor onboarding`);
  await expect(list).not.toContainText(`${prefix} OAuth decision`);
  await page.getByRole("button", { name: "Clear filters", exact: true }).click();

  // Each kind is a view in the sidebar
  const views = page.getByRole("navigation", {
    name: "Memory views",
    exact: true,
  });
  await views.getByRole("button", { name: "Playbooks", exact: true }).click();
  await expect(list).toContainText(`${prefix} Harbor onboarding`);
  await expect(list).not.toContainText(`${prefix} OAuth decision`);
  await views.getByRole("button", { name: "All entries", exact: true }).click();

  // Open EntryRecord and edit
  await page
    .getByRole("button", { name: `${prefix} Harbor onboarding`, exact: true })
    .click();
  const record = page.getByRole("dialog", {
    name: "Knowledge entry",
    exact: true,
  });
  await expect(record).toContainText("Version 1");
  await record
    .getByLabel("Content", { exact: true })
    .fill("Enable SAML 2.0 SSO and confirm Okta group mapping.");
  await record
    .getByLabel("Change note", { exact: true })
    .fill("Updated SAML requirement");
  await record.getByRole("button", { name: "Save entry", exact: true }).click();
  await expect(record).toContainText("Version 2");

  // Verify Provenance, Revision History, and host Record Activity
  const provenance = record.getByRole("region", {
    name: "Provenance",
    exact: true,
  });
  await expect(provenance).toContainText("Manual");
  await expect(provenance).toContainText("Browser editor");
  const revisions = record.getByRole("region", {
    name: "Revision history",
    exact: true,
  });
  await expect(revisions).toContainText("v2");
  await expect(revisions).toContainText("v1");
  await expect(revisions).toContainText("Updated SAML requirement");
  await revisions.locator("summary").first().click();
  await expect(revisions).toContainText("Previous (v1)");
  await expect(
    record.getByRole("region", { name: "Record activity", exact: true }),
  ).toContainText("memory.entry.update");

  // Archive & Restore
  await record
    .getByRole("button", { name: "Archive entry", exact: true })
    .click();
  const confirmArchive = page.getByRole("dialog", {
    name: "Archive knowledge entry",
    exact: true,
  });
  await confirmArchive
    .getByRole("button", { name: "Archive", exact: true })
    .click();
  await expect(record).toContainText("Archived");
  await page.getByRole("button", { name: "Close record panel" }).click();

  await expect(list).not.toContainText(`${prefix} Harbor onboarding`);
  await page.getByLabel("Status", { exact: true }).selectOption("archived");
  await expect(list).toContainText(`${prefix} Harbor onboarding`);
  await page
    .getByRole("button", { name: `${prefix} Harbor onboarding`, exact: true })
    .click();
  await record
    .getByRole("button", { name: "Restore entry", exact: true })
    .click();
  await expect(record).toContainText("Active");
  await page.getByRole("button", { name: "Close record panel" }).click();

  await page.getByLabel("Status", { exact: true }).selectOption("active");
  await expect(list).toContainText(`${prefix} Harbor onboarding`);

  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test("optimistic concurrency conflict preserves unsaved edits and supports reloading latest entry", async ({
  page,
}) => {
  const prefix = `Conflict-${randomUUID().slice(0, 8)}`;
  await login(page, fixture.editorEmail);
  const created = (await action(page, "memory.entry.create", {
    kind: "fact",
    title: `${prefix} initial title`,
    body: "Initial verified fact.",
    scopeKind: "workspace",
  })) as { id: string; version: number };

  await page.goto("/memory");
  await page
    .getByRole("button", { name: `${prefix} initial title`, exact: true })
    .click();
  const record = page.getByRole("dialog", {
    name: "Knowledge entry",
    exact: true,
  });
  const titleInput = record.getByLabel("Title", { exact: true });
  await titleInput.fill(`${prefix} unsaved local draft`);

  // Concurrent server update bumps version 1 -> 2
  await action(page, "memory.entry.update", {
    id: created.id,
    expectedVersion: 1,
    title: `${prefix} concurrent server title`,
  });

  await record.getByRole("button", { name: "Save entry", exact: true }).click();
  await expect(record.getByRole("alert")).toContainText("changed");
  await expect(titleInput).toHaveValue(`${prefix} unsaved local draft`);

  await record
    .getByRole("button", { name: "Reload latest entry", exact: true })
    .click();
  await record
    .getByRole("button", { name: "Discard changes", exact: true })
    .click();
  await expect(titleInput).toHaveValue(`${prefix} concurrent server title`);
  await expect(record).toContainText("Version 2");
});

test("viewer permissions are read-only while owner audit shows memory.entry.* receipts and clickable targets", async ({
  page,
  browser,
}) => {
  const prefix = `Perms-${randomUUID().slice(0, 8)}`;
  await login(page, fixture.ownerEmail);
  const created = (await action(page, "memory.entry.create", {
    kind: "learning",
    title: `${prefix} security learning`,
    body: "Always verify token scopes before dispatching webhooks.",
    scopeKind: "workspace",
    tags: ["security"],
  })) as { id: string };

  const viewerContext = await browser.newContext({ baseURL: fixture.origin });
  const viewerPage = await viewerContext.newPage();
  try {
    await login(viewerPage, fixture.viewerEmail);
    await viewerPage.goto("/memory");
    await expect(
      viewerPage.getByRole("button", { name: "New entry" }),
    ).toHaveCount(0);
    await viewerPage
      .getByRole("button", { name: `${prefix} security learning`, exact: true })
      .click();
    const viewerRecord = viewerPage.getByRole("dialog", {
      name: "Knowledge entry",
      exact: true,
    });
    await expect(viewerRecord).toContainText(
      "Always verify token scopes before dispatching webhooks.",
    );
    await expect(
      viewerRecord.getByRole("button", { name: "Save entry" }),
    ).toHaveCount(0);
    await expect(
      viewerRecord.getByRole("button", { name: "Archive entry" }),
    ).toHaveCount(0);

    const forbiddenResp = await viewerPage.request.post("/api/actions", {
      headers: { origin: fixture.origin },
      data: {
        action: "memory.entry.create",
        input: {
          kind: "fact",
          title: "Blocked",
          body: "Should be forbidden",
        },
        idempotencyKey: randomUUID(),
      },
    });
    expect(forbiddenResp.status()).toBe(403);
  } finally {
    await viewerContext.close();
  }

  // Owner verifies Audit trail & clickable memory entry reference
  await page.goto("/audit");
  const trail = page.getByRole("region", { name: "Audit trail", exact: true });
  await trail.getByLabel("Action starts with").fill("memory.entry.");
  const rows = trail.getByRole("table", { name: "Actions" }).getByRole("row");
  await expect(
    rows
      .filter({ hasText: "memory.entry.create" })
      .filter({ hasText: "Browser owner" })
      .first(),
  ).toBeVisible();
  await rows
    .filter({ hasText: "memory.entry.create" })
    .filter({ hasText: "Browser owner" })
    .first()
    .getByRole("button", { name: new RegExp(created.id.slice(0, 8)) })
    .click();
  await expect(
    page.getByRole("dialog", { name: "Knowledge entry", exact: true }),
  ).toContainText(`${prefix} security learning`);
});

test("global workspace search discovers entries, MCP agent writes show agent provenance, and mobile layout fits", async ({
  page,
}) => {
  test.setTimeout(90_000);
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));

  const prefix = `Mcp-${randomUUID().slice(0, 8)}`;
  await login(page, fixture.ownerEmail);
  const members = (await action(page, "workspace.member.list", {
    limit: 100,
  })) as { id: string; name: string }[];
  const ownerId = members.find((m) => m.name === "Browser owner")?.id!;

  const agentId = `agent:memory-${randomUUID().slice(0, 8)}`;
  await action(page, "workspace.agent.register", {
    agentId,
    name: "Memory Steward Agent",
    description: "Writes structured knowledge via MCP",
    responsibleUserId: ownerId,
  });
  const issued = (await action(page, "workspace.agentCredential.issue", {
    agentId,
    permissions: ["memory:read", "memory:write"],
  })) as { secret: string };

  const client = new Client({ name: "memory-e2e-agent", version: "0.5.0" });
  const transport = new StreamableHTTPClientTransport(
    new URL("/api/mcp", fixture.origin),
    {
      requestInit: {
        headers: { authorization: `Bearer ${issued.secret}` },
      },
    },
  );
  await client.connect(transport);
  try {
    const res = await client.callTool({
      name: "memory.entry.create",
      arguments: {
        retryKey: randomUUID(),
        input: {
          kind: "fact",
          title: `${prefix} MCP SLA limit`,
          body: "Enterprise SLA escalation threshold is 15 minutes.",
          scopeKind: "workspace",
          tags: ["sla", "mcp"],
        },
      },
    });
    expect(res.isError).toBeUndefined();
  } finally {
    await client.close();
    await transport.close();
  }

  // Global WorkspaceSearch finds the agent-written entry
  await page.goto("/memory");
  await page.keyboard.press("ControlOrMeta+Shift+k");
  const searchDialog = page.getByRole("dialog", {
    name: "Search workspace",
    exact: true,
  });
  await searchDialog
    .getByLabel("Search workspace records", { exact: true })
    .fill(prefix);
  await searchDialog
    .getByLabel("Search in", { exact: true })
    .selectOption("memory.entries");
  await expect(
    searchDialog.getByText(`${prefix} MCP SLA limit`, { exact: true }),
  ).toBeVisible();
  await searchDialog
    .getByText(`${prefix} MCP SLA limit`, { exact: true })
    .click();

  const record = page.getByRole("dialog", {
    name: "Knowledge entry",
    exact: true,
  });
  const provenance = record.getByRole("region", {
    name: "Provenance",
    exact: true,
  });
  await expect(provenance).toContainText("Agent");
  await expect(provenance).toContainText("Memory Steward Agent");

  // Mobile viewport check (390x844)
  await page.setViewportSize({ width: 390, height: 844 });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  await page.getByRole("button", { name: "Close record panel" }).click();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);

  expect(pageErrors).toEqual([]);
});
