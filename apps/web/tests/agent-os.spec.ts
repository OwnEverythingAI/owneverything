import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { AgentOperations, AgentRun } from "@owneverything/contracts";
import { authFixture as fixture } from "./auth-fixture.ts";
import { resetAuthTestState } from "./test-helpers.ts";

test.use({ actionTimeout: 10000 });

test.beforeEach(async () => {
  await resetAuthTestState();
});

async function login(page: Page) {
  await page.goto("/login");
  await page.getByLabel("Email", { exact: true }).fill(fixture.ownerEmail);
  await page.getByLabel("Password", { exact: true }).fill(fixture.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Current work" }),
  ).toBeVisible();
}

async function action(page: Page, actionName: string, input: unknown) {
  return page.evaluate(
    async ({ actionName, input }) => {
      const response = await fetch("/api/actions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: actionName,
          input,
          idempotencyKey: crypto.randomUUID(),
        }),
      });
      const body = await response.json();
      if (!response.ok) throw new Error(JSON.stringify(body));
      return body.result as unknown;
    },
    { actionName, input },
  );
}

test("owners configure Ollama connection, instantiate a role template, edit policy/profile, and trigger a manual run", async ({
  page,
}) => {
  test.setTimeout(120000);
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => {
    pageErrors.push(err.message);
  });

  await login(page);
  await page.goto("/agents");

  // 1. Add a keyless Ollama provider connection
  await page
    .getByRole("button", { name: "Add provider connection", exact: true })
    .click();
  const connForm = page.getByRole("form", {
    name: "Add provider connection",
    exact: true,
  });
  const ollamaName = `Ollama Local ${randomUUID().slice(0, 6)}`;
  await connForm.getByLabel("Connection name", { exact: true }).fill(ollamaName);
  await connForm
    .getByRole("combobox", { name: "Provider", exact: true })
    .selectOption("ollama");
  await connForm
    .getByLabel("Base URL", { exact: true })
    .fill("http://127.0.0.1:11434/v1");
  await connForm.getByLabel("Model 1 ID", { exact: true }).fill("llama3.2");
  await connForm
    .getByLabel("Model 1 input rate (USD per 1M tokens)", { exact: true })
    .fill("0");
  await connForm
    .getByLabel("Model 1 output rate (USD per 1M tokens)", { exact: true })
    .fill("0");
  await connForm
    .getByRole("button", { name: "Save provider connection", exact: true })
    .click();
  await expect(connForm).toBeHidden();
  // The panel stays on the saved connection, where validation is queued.
  await page.getByRole("button", { name: "Close panel", exact: true }).click();

  const ops = AgentOperations.parse(
    await action(page, "agents.operations.get", {}),
  );
  expect(
    ops.connections.some(
      (c) =>
        c.name === ollamaName &&
        c.provider === "ollama" &&
        c.baseUrl === "http://127.0.0.1:11434/v1",
    ),
  ).toBe(true);

  // 2. Switch to Registered agents -> instantiate Support Triager template
  await page
    .getByRole("button", { name: "Registered agents", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Role templates", exact: true }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Use Support Triager", exact: true })
    .click();
  const tplForm = page.getByRole("dialog", {
    name: "New agent from Support Triager",
    exact: true,
  });
  const slug = `triager-${randomUUID().slice(0, 6)}`;
  // Earlier runs leave agents behind, so the name is unique too.
  const agentName = `Support Triager ${slug}`;
  await tplForm.getByLabel("Name", { exact: true }).fill(agentName);
  await tplForm.getByLabel("Agent ID", { exact: true }).fill(slug);
  await tplForm
    .getByRole("combobox", { name: "Responsible member", exact: true })
    .selectOption({ label: "Browser editor" });
  await tplForm
    .getByRole("button", { name: "Create agent", exact: true })
    .click();

  const detail = page.getByRole("region", { name: agentName, exact: true });
  await expect(detail).toBeVisible();
  await expect(detail.getByText(`agent:${slug}`)).toBeVisible();

  // Back returns the keyboard to the agent's row, and another template starts
  // from its own defaults, not from the form that was just submitted.
  await page
    .getByRole("button", { name: "Back to registered agents", exact: true })
    .click();
  const agentRow = page.getByRole("button", { name: agentName, exact: true });
  await expect(agentRow).toBeFocused();
  await page
    .getByRole("button", { name: "Use Engineering PM", exact: true })
    .click();
  const otherForm = page.getByRole("dialog", {
    name: "New agent from Engineering PM",
    exact: true,
  });
  await expect(otherForm.getByLabel("Name", { exact: true })).toHaveValue(
    "Engineering PM",
  );
  await expect(
    otherForm.getByLabel("Agent ID", { exact: true }),
  ).not.toHaveValue(slug);
  await otherForm.getByRole("button", { name: "Cancel", exact: true }).click();
  await agentRow.click();
  await expect(detail).toBeVisible();

  // 3. Configure runner profile (CLI preset + budgets) & Autonomy policy
  await detail
    .getByRole("combobox", { name: "Runner adapter", exact: true })
    .selectOption("cli");
  await detail
    .getByRole("combobox", { name: "CLI preset", exact: true })
    .selectOption("claude");
  await detail
    .getByLabel("Max actions per run", { exact: true })
    .fill("15");
  await detail
    .getByRole("button", { name: "Save runner, triggers and limits", exact: true })
    .click();

  await detail
    .getByRole("combobox", { name: "External effect tier", exact: true })
    .selectOption("approve");
  await detail
    .getByRole("button", { name: "Save autonomy policy", exact: true })
    .click();
  await expect(detail.getByText("Version 2", { exact: false })).toBeVisible();

  // 4. Trigger a manual run and verify it appears in Run History and Agent runs tab
  await detail.getByRole("tab", { name: "Runs", exact: true }).click();
  await detail
    .getByLabel("Prompt", { exact: true })
    .fill("Triage incoming customer queue");
  await detail.getByRole("button", { name: "Run agent", exact: true }).click();
  await expect(detail.getByText("Queued", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Agent runs", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Agent runs", exact: true }),
  ).toBeVisible();
  await expect(page.getByText(`agent:${slug}`)).toBeVisible();

  const runs = (await action(page, "agents.run.list", {
    agentId: `agent:${slug}`,
  })) as unknown[];
  expect(runs.length).toBe(1);
  expect(AgentRun.parse(runs[0]).status).toBe("queued");

  // Verify no horizontal overflow on desktop or mobile
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  await page.setViewportSize({ width: 390, height: 844 });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);

  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});
