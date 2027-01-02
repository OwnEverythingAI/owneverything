import { randomUUID } from "node:crypto";
import {
  test,
  expect,
  request as playwrightRequest,
  type APIRequestContext,
  type Page,
} from "@playwright/test";
import { authFixture as fixture } from "./auth-fixture.ts";
import { resetAuthTestState } from "./test-helpers.ts";

test.use({
  actionTimeout: 10_000,
  permissions: ["clipboard-read", "clipboard-write"],
});

test.beforeEach(async () => {
  await resetAuthTestState(["automations"]);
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

async function action(page: Page, name: string, input: unknown, mutation = false) {
  const response = await page.request.post("/api/actions", {
    headers: { origin: fixture.origin },
    data: {
      action: name,
      input,
      ...(mutation ? { idempotencyKey: randomUUID() } : {}),
    },
  });
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()).result;
}

/** Published rules outlive a test, so each one starts and ends with none. */
async function publishNoRules(page: Page) {
  const state = await action(page, "automations.configuration.get", {});
  if (state.content.automations.length === 0) return;
  await action(
    page,
    "automations.configuration.publish",
    {
      content: { automations: [] },
      expectedRevision: state.current?.revision ?? null,
    },
    true,
  );
}

/**
 * A rule published through a connection notifies the member. An unread
 * notification changes the rail's Notifications link for every later test, so
 * this one starts and ends with none of its own.
 */
async function acknowledgeAutomationNotices(page: Page) {
  await action(
    page,
    "workspace.notification.acknowledgeAll",
    { source: "automations" },
    true,
  );
}

/** The member's AI client: MCP over HTTP with a personal token, and no browser session. */
async function aiClient(page: Page, name: string) {
  const token = await action(
    page,
    "workspace.personalToken.issue",
    { name, expiresAt: null },
    true,
  );
  const api: APIRequestContext = await playwrightRequest.newContext();
  let id = 0;
  async function rpc(method: string, params: unknown) {
    const response = await api.post(`${fixture.origin}/api/mcp`, {
      headers: {
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token.secret}`,
      },
      data: { jsonrpc: "2.0", id: ++id, method, params },
    });
    const text = await response.text();
    const line = text.startsWith("{")
      ? text
      : (text.split("\n").find((l) => l.startsWith("data:")) ?? "").slice(5);
    expect(line, `${method}: HTTP ${response.status()} ${text}`).not.toBe("");
    const body = JSON.parse(line);
    expect(body.error, JSON.stringify(body.error)).toBeUndefined();
    return body.result;
  }
  return {
    rpc,
    /** A tool's text and, for a successful call, its parsed result. */
    async tool(name: string, args: unknown) {
      const result = await rpc("tools/call", { name, arguments: args });
      const text: string = result.content?.[0]?.text ?? "";
      return {
        isError: Boolean(result.isError),
        text,
        value: result.isError ? null : (result.structuredContent ?? JSON.parse(text)),
      };
    },
    async close() {
      await api.dispose();
      await action(page, "workspace.personalToken.revoke", { id: token.id }, true);
    },
  };
}

test("the empty Automations page and New automation lead with a short prompt for the member's AI", async ({
  page,
}) => {
  await login(page);
  await publishNoRules(page);
  await page.goto("/automations");
  await expect(
    page.getByRole("heading", { name: "No automations yet" }),
  ).toBeVisible();
  const block = page.getByRole("region", { name: "Ask your AI to build it" });
  await block
    .getByLabel("What should it do?")
    .fill("When a project is created, add a kickoff task to it.");
  await block.getByRole("button", { name: "Copy prompt" }).click();
  await expect(block.getByRole("status")).toContainText("Paste it into your AI client");

  const prompt = await page.evaluate(() => navigator.clipboard.readText());
  expect(prompt.split("\n\n")).toEqual([
    "Create an automation in OwnEverything.",
    "What I want: When a project is created, add a kickoff task to it.",
    expect.stringContaining("automations_automation_create"),
  ]);
  // The rule's shape lives in the tool, so the prompt stays a few lines.
  expect(prompt.length).toBeLessThan(500);

  // The form for a new rule offers the same block above its fields.
  await page.getByRole("button", { name: "New automation" }).click();
  const dialog = page.getByRole("dialog");
  await expect(
    dialog.getByRole("region", { name: "Ask your AI to build it" }),
  ).toBeVisible();
  await expect(dialog.getByText("Or set it up by hand")).toBeVisible();
  await expect(dialog.getByLabel("Name", { exact: true })).toBeVisible();
});

test("a member's AI client publishes a rule over MCP; the open page shows it and the member is told", async ({
  page,
}) => {
  await login(page);
  await publishNoRules(page);
  await acknowledgeAutomationNotices(page);
  await page.goto("/automations");
  await expect(
    page.getByRole("heading", { name: "No automations yet" }),
  ).toBeVisible();

  const client = await aiClient(page, "Browser test client");
  try {
    // The server offers the same prompt the page copies.
    const listed = await client.rpc("prompts/list", {});
    expect(listed.prompts.map((p: { name: string }) => p.name)).toContain(
      "automations_createAutomation",
    );
    const got = await client.rpc("prompts/get", {
      name: "automations_createAutomation",
      arguments: { request: "When a project is created, add a kickoff task." },
    });
    expect(got.messages[0].content.text).toContain(
      "What I want: When a project is created, add a kickoff task.",
    );

    // What the prompt points at: two small reads, then one write.
    const events = await client.tool("automations_event_list", {});
    const created = events.value.events.find(
      (e: { type: string }) => e.type === "projects.project.created",
    );
    expect(created.fields.map((f: { name: string }) => f.name)).toContain("projectId");
    const found = await client.tool("automations_action_search", {
      query: "task create",
    });
    expect(found.value.actions[0].name).toBe("projects.task.create");
    expect(found.text.length).toBeLessThan(20_000);
    // The editor's whole catalog is not on the AI surface.
    const tools = await client.rpc("tools/list", {});
    const names = tools.tools.map((t: { name: string }) => t.name);
    expect(names).not.toContain("automations_catalog");
    expect(names).not.toContain("automations_configuration_publish");

    // A wrong shape names the field; an invalid rule names every problem.
    const malformed = await client.tool("automations_automation_create", {
      retryKey: randomUUID(),
      input: { event: "projects.project.created", action: "projects.task.create" },
    });
    expect(malformed.isError).toBe(true);
    expect(malformed.text).toMatch(/^INVALID_INPUT: name: /);
    const invalid = await client.tool("automations_automation_create", {
      retryKey: randomUUID(),
      input: {
        name: "Missing its title",
        event: "projects.project.created",
        action: "projects.task.create",
        input: [{ property: "projectId", field: "projectId" }],
      },
    });
    expect(invalid.text).toContain("Required input title is not mapped");

    const name = `Kickoff task ${randomUUID().slice(0, 8)}`;
    const published = await client.tool("automations_automation_create", {
      retryKey: randomUUID(),
      input: {
        name,
        event: "projects.project.created",
        action: "projects.task.create",
        input: [
          { property: "projectId", field: "projectId" },
          { property: "title", value: "Schedule the kickoff call" },
        ],
      },
    });
    expect(published.isError, published.text).toBe(false);
    expect(published.value.automation.enabled).toBe(true);

    // The page was open the whole time: the rule appears without a reload.
    await expect(
      page.getByRole("button", { name, exact: true }),
    ).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole("heading", { name: "No automations yet" })).toHaveCount(0);

    // The member is told, and the notification's record is the rule.
    const notifications = await action(page, "workspace.notification.list", {
      source: "automations",
    });
    const rows: { title: string; record: unknown }[] = notifications.rows;
    // Exactly the one this test caused: earlier runs' notices were acknowledged.
    expect(rows).toEqual([
      expect.objectContaining({
        title: "Browser test client published an automation",
        record: {
          module: "automations",
          type: "automation",
          id: published.value.automation.id,
        },
      }),
    ]);
    await page.goto(
      `/automations?recordModule=automations&recordType=automation&recordId=${published.value.automation.id}`,
    );
    const panel = page.getByRole("dialog");
    await expect(panel.getByRole("heading", { name, exact: true })).toBeVisible();
    await expect(panel.getByText("projects.task.create")).toBeVisible();

    // Turning it off names the revision the client read.
    const list = await client.tool("automations_automation_list", {});
    expect(list.value.automations).toHaveLength(1);
    const paused = await client.tool("automations_automation_update", {
      retryKey: randomUUID(),
      input: {
        id: published.value.automation.id,
        expectedRevision: list.value.revision,
        enabled: false,
      },
    });
    expect(paused.value.automation.enabled).toBe(false);
    expect(paused.value.automation.name).toBe(name);
  } finally {
    await client.close();
    await publishNoRules(page);
    await acknowledgeAutomationNotices(page);
  }
});

test("a viewer is not offered the block or the prompt", async ({ page }) => {
  await login(page, fixture.ownerEmail);
  await publishNoRules(page);
  await page.context().clearCookies();
  await login(page, fixture.viewerEmail);
  await page.goto("/automations");
  await expect(
    page.getByRole("heading", { name: "No automations yet" }),
  ).toBeVisible();
  await expect(
    page.getByRole("region", { name: "Ask your AI to build it" }),
  ).toHaveCount(0);
  await expect(page.getByRole("button", { name: "New automation" })).toHaveCount(0);

  const client = await aiClient(page, "Viewer test client");
  try {
    const listed = await client.rpc("prompts/list", {});
    expect(listed.prompts.map((p: { name: string }) => p.name)).not.toContain(
      "automations_createAutomation",
    );
    const refused = await client.tool("automations_automation_create", {
      retryKey: randomUUID(),
      input: {
        name: "Not allowed",
        event: "projects.project.created",
        action: "projects.task.create",
      },
    });
    expect(refused.isError).toBe(true);
  } finally {
    await client.close();
  }
});

test("published automation filters keep other rules intact when toggling a search result", async ({ page }) => {
  await login(page);
  await publishNoRules(page);
  const state = await action(page, "automations.configuration.get", {});
  const automations = ["Schedule kickoff", "Review scope"].map((name, index) => ({
    id: randomUUID(),
    name,
    enabled: index === 0,
    event: "projects.project.created",
    action: "projects.task.create",
    conditions: [],
    input: [
      { property: "projectId", field: "projectId" },
      { property: "title", value: name },
    ],
  }));
  await action(page, "automations.configuration.publish", {
    content: { automations },
    expectedRevision: state.current?.revision ?? null,
  }, true);
  try {
    await page.goto("/automations");
    const search = page.getByRole("searchbox", { name: "Search automations" });
    const filters = page.getByRole("group", { name: "Filter automations by status" });
    await expect(filters.getByRole("button", { name: "All (2)" })).toHaveAttribute("aria-pressed", "true");
    await filters.getByRole("button", { name: "Enabled (1)" }).click();
    await search.fill("  SCOPE ");
    await expect(page.getByRole("heading", { name: "No matching automations" })).toBeVisible();
    await expect(filters.getByRole("button", { name: "Disabled (1)" })).toBeVisible();
    await page.getByRole("button", { name: "Clear filters" }).click();
    await expect(search).toBeFocused();
    await expect(search).toHaveValue("");
    await search.fill("kickoff");
    await expect(page.getByRole("button", { name: "Review scope", exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "Disable Schedule kickoff" }).click();
    await expect(page.getByRole("button", { name: "Enable Schedule kickoff" })).toBeVisible();
    await search.fill("projects.task.create");
    await expect(filters.getByRole("button", { name: "Disabled (2)" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Review scope", exact: true })).toBeVisible();
  } finally {
    await publishNoRules(page);
  }
});
