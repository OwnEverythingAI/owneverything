import { test, expect, type Page, type Route } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { authFixture as fixture } from "./auth-fixture.ts";
import { resetAuthTestState } from "./test-helpers.ts";

test.use({ actionTimeout: 10_000 });

test.beforeEach(async () => {
  await resetAuthTestState(["support"]);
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

test("agent MCP calls intercept into Approvals Inbox, owners review/approve/reject/batchApprove, and Audit reflects all outcomes", async ({
  page,
  browser,
}) => {
  test.setTimeout(90_000);
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });

  await login(page, fixture.ownerEmail);
  const members = (await action(page, "workspace.member.list", {
    limit: 100,
  })) as { id: string; name: string }[];
  const ownerId = members.find((m) => m.name === "Browser owner")?.id;
  expect(ownerId).toBeTruthy();

  const suffix = randomUUID().slice(0, 8);
  const agentId = `agent:approvals-${suffix}`;
  await action(page, "workspace.agent.register", {
    agentId,
    name: `Approvals Agent ${suffix}`,
    description: "Tests F16 scoped MCP and F18 Approvals Inbox",
    responsibleUserId: ownerId,
    autonomyPolicy: {
      read: "auto",
      internal_write: "auto",
      external_effect: "approve",
      admin: "deny",
      actionOverrides: {
        "support.ticket.create": "approve",
        "support.ticket.merge": "deny",
      },
    },
  });
  const issued = (await action(page, "workspace.agentCredential.issue", {
    agentId,
    permissions: ["support:read", "support:write"],
  })) as { secret: string };

  // Connect over real HTTP POST /api/mcp as the agent.
  const endpoint = new URL(`${fixture.origin}/api/mcp`);
  const client = new Client({ name: "approvals-e2e", version: "0.0.0" });
  const transport = new StreamableHTTPClientTransport(endpoint, {
    requestInit: { headers: { authorization: `Bearer ${issued.secret}` } },
  });
  await client.connect(transport);
  try {
    const listed = await client.listTools();
    const names = listed.tools.map((t) => t.name);
    expect(names).toContain("support_ticket_create");
    expect(names).not.toContain("support_ticket_merge");
    expect(names).not.toContain("crm_company_list");

    for (const label of ["First", "Second", "Third"]) {
      const res = await client.callTool({
        name: "support.ticket.create",
        arguments: {
          retryKey: `e2e-${suffix}-${label}`,
          input: { subject: `${label} agent ticket ${suffix}` },
        },
      });
      expect(res.isError).toBeUndefined();
      expect((res.structuredContent as { status: string }).status).toBe(
        "pending_approval",
      );
    }
  } finally {
    await client.close();
    await transport.close();
  }

  // Reload to verify rail badge counts pending approvals immediately.
  await page.goto("/approvals");
  await expect(
    page.getByRole("heading", { name: "Pending approvals", level: 1 }),
  ).toBeVisible();
  const nav = page.getByRole("navigation", { name: "Main navigation" });
  await expect(
    nav.getByRole("link", { name: /^Approvals, 3 pending approvals$/ }),
  ).toBeVisible();

  const inbox = page.getByRole("region", { name: "Approvals", exact: true });
  const views = page.getByRole("navigation", { name: "Approvals views" });
  const rows = inbox
    .getByRole("table", { name: "Approval requests" })
    .locator("tbody tr");
  await expect(rows).toHaveCount(3);
  await expect(views.getByRole("button", { name: /^Pending\s*3$/ })).toBeVisible();

  // The agent filter takes any typed ID, not only the ones already listed.
  await inbox.getByLabel("Agent ID").fill("agent:no-such-agent");
  await expect(
    inbox.getByRole("heading", { name: "No approvals match these filters" }),
  ).toBeVisible();
  await inbox.getByLabel("Agent ID").fill("");
  await expect(rows).toHaveCount(3);

  // Each row previews its input; the review panel shows all of it.
  const firstRow = rows.filter({ hasText: `First agent ticket ${suffix}` });
  await expect(firstRow).toContainText("support.ticket.create");

  let markGetStarted!: () => void;
  const getStarted = new Promise<void>((resolve) => {
    markGetStarted = resolve;
  });
  let releaseGet!: () => void;
  const getBlocked = new Promise<void>((resolve) => {
    releaseGet = resolve;
  });
  let intercepted = false;
  const routeHandler = async (route: Route) => {
    if (
      !intercepted &&
      route.request().postData()?.includes('"workspace.approval.get"')
    ) {
      intercepted = true;
      markGetStarted();
      await getBlocked;
    }
    await route.continue();
  };
  await page.route("**/api/actions", routeHandler);

  await firstRow
    .getByRole("button", { name: "support.ticket.create", exact: true })
    .click();
  await getStarted;
  const detailsDialog = page.getByRole("dialog", { name: "Approval details" });
  await expect(detailsDialog).toBeVisible();
  await expect(detailsDialog).toContainText(agentId);
  await expect(detailsDialog).toContainText(`First agent ticket ${suffix}`);
  await detailsDialog.getByRole("button", { name: "Close panel" }).click();
  await expect(detailsDialog).not.toBeVisible();

  const getDone = page.waitForResponse(
    (resp) =>
      resp.url().includes("/api/actions") &&
      (resp.request().postData()?.includes('"workspace.approval.get"') ?? false),
  );
  releaseGet();
  await getDone;
  await expect(detailsDialog).not.toBeVisible();
  await page.unroute("**/api/actions", routeHandler);

  // Approve 1st item from its review panel -> views/filters/rows disable while in flight, then immediate state + badge update without reload.
  let markApproveStarted!: () => void;
  const approveStarted = new Promise<void>((resolve) => {
    markApproveStarted = resolve;
  });
  let releaseApprove!: () => void;
  const approveBlocked = new Promise<void>((resolve) => {
    releaseApprove = resolve;
  });
  let approveIntercepted = false;
  const approveRouteHandler = async (route: Route) => {
    if (
      !approveIntercepted &&
      route.request().postData()?.includes('"workspace.approval.approve"')
    ) {
      approveIntercepted = true;
      markApproveStarted();
      await approveBlocked;
    }
    await route.continue();
  };
  await page.route("**/api/actions", approveRouteHandler);

  const secondRow = rows.filter({ hasText: `Second agent ticket ${suffix}` });
  await firstRow
    .getByRole("button", { name: "support.ticket.create", exact: true })
    .click();
  await detailsDialog.getByRole("button", { name: "Approve", exact: true }).click();
  await approveStarted;
  await expect(views.getByRole("button", { name: "Approved" })).toBeDisabled();
  await expect(inbox.getByLabel("Risk tier")).toBeDisabled();
  await expect(inbox.getByLabel("Agent ID")).toBeDisabled();
  await expect(
    detailsDialog.getByRole("button", { name: "Reject", exact: true }),
  ).toBeDisabled();
  await expect(
    detailsDialog.getByRole("button", {
      name: "Edit input before approving",
      exact: true,
    }),
  ).toBeDisabled();
  await expect(
    secondRow.getByRole("button", { name: "support.ticket.create", exact: true }),
  ).toBeDisabled();

  releaseApprove();
  await expect(detailsDialog).not.toBeVisible();
  await expect(rows).toHaveCount(2);
  await page.unroute("**/api/actions", approveRouteHandler);
  await expect(views.getByRole("button", { name: "Approved" })).toBeEnabled();
  await expect(
    nav.getByRole("link", { name: /^Approvals, 2 pending approvals$/ }),
  ).toBeVisible();

  // Reject 2nd item with optional note.
  await secondRow
    .getByRole("button", { name: "support.ticket.create", exact: true })
    .click();
  await detailsDialog.getByRole("button", { name: "Reject", exact: true }).click();
  await detailsDialog
    .getByLabel("Rejection note", { exact: true })
    .fill("Duplicate request");
  await detailsDialog
    .getByRole("button", { name: "Confirm reject", exact: true })
    .click();
  await expect(detailsDialog).not.toBeVisible();
  await expect(rows).toHaveCount(1);
  await expect(
    nav.getByRole("link", { name: /^Approvals, 1 pending approvals$/ }),
  ).toBeVisible();

  // Batch approve the remaining 3rd item.
  await inbox.getByLabel("Select all pending").check();
  await inbox
    .getByRole("button", { name: "Approve selected (1)", exact: true })
    .click();
  await expect(rows).toHaveCount(0);
  await expect(
    nav.getByRole("link", { name: "Approvals", exact: true }),
  ).toBeVisible();

  // Switch to the Approved and Rejected views.
  await views.getByRole("button", { name: "Approved" }).click();
  await expect(
    page.getByRole("heading", { name: "Approved", level: 1 }),
  ).toBeVisible();
  await expect(
    rows.filter({ hasText: `First agent ticket ${suffix}` }),
  ).toBeVisible();
  await expect(
    rows.filter({ hasText: `Third agent ticket ${suffix}` }),
  ).toBeVisible();

  await views.getByRole("button", { name: "Rejected" }).click();
  const rejectedRow = rows.filter({ hasText: `Second agent ticket ${suffix}` });
  await expect(rejectedRow).toContainText("Rejected");
  await rejectedRow
    .getByRole("button", { name: "support.ticket.create", exact: true })
    .click();
  await expect(detailsDialog).toContainText("Duplicate request");
  await detailsDialog.getByRole("button", { name: "Close panel" }).click();

  // Verify /audit reflects both owner approval actions and agent executed actions.
  await page.goto("/audit");
  const trail = page.getByRole("region", { name: "Audit trail", exact: true });
  const auditRows = trail
    .getByRole("table", { name: "Actions" })
    .locator("tbody tr");
  // The trail opens on what people did; agents are one choice away.
  await expect(
    auditRows.filter({ hasText: "workspace.approval.approve" }).first(),
  ).toContainText("Browser owner");
  await trail.getByLabel("Actor").selectOption("agent");
  await expect(
    auditRows.filter({ hasText: "support.ticket.create" }).first(),
  ).toContainText(`Agent ${agentId.slice(0, 8)}`);

  await page
    .getByRole("navigation", { name: "Audit views" })
    .getByRole("button", { name: "Events" })
    .click();
  await trail.getByLabel("Actor").selectOption("");
  await trail.getByLabel("Event type starts with").fill("workspace.approval.");
  const eventRows = trail
    .getByRole("table", { name: "Events" })
    .locator("tbody tr");
  await expect(
    eventRows.filter({ hasText: "workspace.approval.requested" }).first(),
  ).toBeVisible();
  await expect(
    eventRows.filter({ hasText: "workspace.approval.resolved" }).first(),
  ).toBeVisible();

  // An editor has no approval access unless the role map grants it (ADR 0063).
  const editorCtx = await browser.newContext();
  const editorPage = await editorCtx.newPage();
  try {
    await login(editorPage, fixture.editorEmail);
    await editorPage.goto("/approvals");
    await expect(
      editorPage.getByText(
        "Your role in this workspace does not include reviewing and resolving agent approvals.",
      ),
    ).toBeVisible();
  } finally {
    await editorCtx.close();
  }

  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test("batch approve rotates idempotency key when selection changes after error and guards >50 limit", async ({
  page,
}) => {
  test.setTimeout(90_000);
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));

  await login(page, fixture.ownerEmail);
  const members = (await action(page, "workspace.member.list", {
    limit: 100,
  })) as { id: string; name: string }[];
  const ownerId = members.find((m) => m.name === "Browser owner")?.id;
  expect(ownerId).toBeTruthy();

  const suffix = randomUUID().slice(0, 8);
  const agentId = `agent:batch-${suffix}`;
  await action(page, "workspace.agent.register", {
    agentId,
    name: `Batch Agent ${suffix}`,
    description: "Tests batch idempotency key rotation",
    responsibleUserId: ownerId,
    autonomyPolicy: {
      read: "auto",
      internal_write: "auto",
      external_effect: "approve",
      admin: "deny",
      actionOverrides: {
        "support.ticket.create": "approve",
      },
    },
  });
  const issued = (await action(page, "workspace.agentCredential.issue", {
    agentId,
    permissions: ["support:read", "support:write"],
  })) as { secret: string };

  const endpoint = new URL(`${fixture.origin}/api/mcp`);
  const client = new Client({ name: "approvals-batch-e2e", version: "0.0.0" });
  const transport = new StreamableHTTPClientTransport(endpoint, {
    requestInit: { headers: { authorization: `Bearer ${issued.secret}` } },
  });
  await client.connect(transport);
  try {
    for (const label of ["Alpha", "Beta"]) {
      const res = await client.callTool({
        name: "support.ticket.create",
        arguments: {
          retryKey: `e2e-batch-${suffix}-${label}`,
          input: { subject: `${label} batch ticket ${suffix}` },
        },
      });
      expect(res.isError).toBeUndefined();
    }
  } finally {
    await client.close();
    await transport.close();
  }

  await page.goto("/approvals");
  const inbox = page.getByRole("region", { name: "Approvals", exact: true });
  const rows = inbox
    .getByRole("table", { name: "Approval requests" })
    .locator("tbody tr");
  await expect(rows).toHaveCount(2);

  const capturedKeys: string[] = [];
  let failNextBatch = true;
  const batchRouteHandler = async (route: Route) => {
    const body = route.request().postData() ?? "";
    if (body.includes('"workspace.approval.batchApprove"')) {
      const parsed = JSON.parse(body) as { idempotencyKey?: string };
      if (parsed.idempotencyKey) capturedKeys.push(parsed.idempotencyKey);
      if (failNextBatch) {
        failNextBatch = false;
        await route.fulfill({
          status: 502,
          contentType: "application/json",
          body: JSON.stringify({ error: "Transient upstream failure" }),
        });
        return;
      }
    }
    await route.continue();
  };
  await page.route("**/api/actions", batchRouteHandler);

  await inbox.getByLabel("Select all pending").check();
  await inbox
    .getByRole("button", { name: "Approve selected (2)", exact: true })
    .click();
  await expect(inbox.getByRole("alert")).toContainText(
    "Transient upstream failure",
  );
  await expect(rows).toHaveCount(2);

  // Change selection to 1 item; retry must use a fresh idempotency key and succeed.
  await rows.first().getByRole("checkbox").uncheck();
  await inbox
    .getByRole("button", { name: "Approve selected (1)", exact: true })
    .click();
  await expect(rows).toHaveCount(1);
  expect(capturedKeys).toHaveLength(2);
  expect(capturedKeys[1]).not.toBe(capturedKeys[0]);
  await page.unroute("**/api/actions", batchRouteHandler);

  // Reject error must render inside the review panel rather than in the inert background, then clear on retry.
  await rows
    .first()
    .getByRole("button", { name: "support.ticket.create", exact: true })
    .click();
  const rejectDialog = page.getByRole("dialog", { name: "Approval details" });
  await rejectDialog.getByRole("button", { name: "Reject", exact: true }).click();
  let rejectFailedOnce = false;
  const rejectRouteHandler = async (route: Route) => {
    if (
      !rejectFailedOnce &&
      route.request().postData()?.includes('"workspace.approval.reject"')
    ) {
      rejectFailedOnce = true;
      await route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({
          error: "CONFLICT: Approval changed; refresh before resolving",
        }),
      });
      return;
    }
    await route.continue();
  };
  await page.route("**/api/actions", rejectRouteHandler);
  await rejectDialog
    .getByRole("button", { name: "Confirm reject", exact: true })
    .click();
  await expect(rejectDialog).toBeVisible();
  await expect(rejectDialog.getByRole("alert")).toContainText(
    "Approval changed; refresh before resolving",
  );
  await expect(inbox.locator(':scope > [role="alert"]')).toHaveCount(0);
  await page.unroute("**/api/actions", rejectRouteHandler);

  await rejectDialog
    .getByRole("button", { name: "Confirm reject", exact: true })
    .click();
  await expect(rejectDialog).not.toBeVisible();
  await expect(rows).toHaveCount(0);

  // Guard >50 selection in UI without dispatching an invalid batchApprove payload.
  let batchApproveSent = false;
  const overflowRows = Array.from({ length: 51 }, (_, idx) => ({
    id: `00000000-0000-4000-8000-${String(idx + 1).padStart(12, "0")}`,
    agentId,
    runId: null,
    action: "support.ticket.create",
    riskTier: "external_effect",
    input: { subject: `Overflow ${idx + 1}` },
    reason: null,
    status: "pending",
    version: 1,
    requestedAt: "2026-12-05T00:00:00.000Z",
    resolvedBy: null,
    resolvedAt: null,
    resolutionNote: null,
    executionReceiptKey: null,
  }));
  const overflowHandler = async (route: Route) => {
    const body = route.request().postData() ?? "";
    if (body.includes('"workspace.approval.list"')) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          result: { rows: overflowRows, nextAfter: null },
        }),
      });
      return;
    }
    if (body.includes('"workspace.approval.batchApprove"')) {
      batchApproveSent = true;
    }
    await route.continue();
  };
  await page.route("**/api/actions", overflowHandler);
  await inbox.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(rows).toHaveCount(51);
  await inbox.getByLabel("Select all pending").check();
  await inbox
    .getByRole("button", { name: "Approve selected (51)", exact: true })
    .click();
  await expect(inbox.getByRole("alert")).toContainText("at most 50");
  expect(batchApproveSent).toBe(false);
  await page.unroute("**/api/actions", overflowHandler);

  expect(pageErrors).toEqual([]);
});
