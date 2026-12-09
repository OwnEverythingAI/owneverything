import { test, expect, type Page, type Locator } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { attempts } from "../../../modules/agents/src/schema.ts";
import { z } from "zod";
import { AgentConnection, AgentOperations } from "@owneverything/contracts";
import { createDb, coreSchema } from "@owneverything/core";
import { createAgentsServerPlugin } from "@owneverything/mod-agents/server";
import { runManagedAgentOnce } from "@owneverything/mod-agents/worker";
import {
  anthropicManagedAgentProviderPlugin,
  openAIManagedAgentProviderPlugin,
} from "@owneverything/mod-agents/providers";
import { createPlatform, defaultPlugins } from "../src/server/platform.ts";
import { authFixture as fixture } from "./auth-fixture.ts";
import { resetAuthTestState } from "./test-helpers.ts";

test.use({ actionTimeout: 10000 });

type Provider = "anthropic" | "openai";
const modelId = "browser-test-model";

test.beforeEach(async () => {
  await resetAuthTestState();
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

async function action(page: Page, action: string, input: unknown) {
  return page.evaluate(
    async ({ action, input }) => {
      const response = await fetch("/api/actions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action,
          input,
          idempotencyKey: crypto.randomUUID(),
        }),
      });
      const body = await response.json();
      if (!response.ok) throw new Error(JSON.stringify(body));
      return body.result as unknown;
    },
    { action, input },
  );
}

async function operations(page: Page) {
  return AgentOperations.parse(await action(page, "agents.operations.get", {}));
}

async function openOperations(page: Page) {
  await page
    .getByRole("button", { name: "Workspace operations", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Provider connections", exact: true }),
  ).toBeVisible();
}

/** Money is typed in dollars and saved as microUSD. */
async function configureBudget(page: Page, dollars: string) {
  await page
    .getByLabel("Monthly budget (USD)", { exact: true })
    .fill(dollars);
  await page
    .getByLabel("Maximum concurrent attempts", { exact: true })
    .fill("20");
  await page
    .getByRole("button", { name: "Save budget and concurrency", exact: true })
    .click();
  await expect
    .poll(async () => (await operations(page)).budget?.monthlyMicroUsd)
    .toBe(Number(dollars) * 1_000_000);
}

async function addConnection(page: Page, provider: Provider, secret: string) {
  const name = `${provider} browser ${randomUUID().slice(0, 8)}`;
  await page
    .getByRole("button", { name: "Add provider connection", exact: true })
    .click();
  const form = page.getByRole("form", {
    name: "Add provider connection",
    exact: true,
  });
  await form.getByLabel("Connection name", { exact: true }).fill(name);
  await form
    .getByRole("combobox", { name: "Provider", exact: true })
    .selectOption(provider);
  await form.getByLabel("API key", { exact: true }).fill(secret);
  await form.getByLabel("Model 1 ID", { exact: true }).fill(modelId);
  await form
    .getByLabel("Model 1 input rate (USD per 1M tokens)", { exact: true })
    .fill("1");
  await form
    .getByLabel("Model 1 output rate (USD per 1M tokens)", { exact: true })
    .fill("1");
  await form
    .getByRole("button", { name: "Save provider connection", exact: true })
    .click();
  await expect(form).toBeHidden();
  const connection = (await operations(page)).connections.find(
    (value) => value.name === name,
  )!;
  expect(connection.status).toBe("unchecked");
  return connection;
}

/** A connection opens in the side panel, which is named after it. */
async function openConnection(page: Page, name: string): Promise<Locator> {
  const panel = page.getByRole("dialog", { name, exact: true });
  if (!(await panel.isVisible()))
    await page.getByRole("button", { name, exact: true }).click();
  await expect(panel).toBeVisible();
  return panel;
}

async function closePanel(page: Page) {
  await page.getByRole("button", { name: "Close panel", exact: true }).click();
}

function fakeWorker(options: { secret: string }) {
  const calls: { provider: Provider; model: string; method: string }[] = [];
  let expectedSecret = options.secret;
  const fetcher: typeof fetch = async (request, init) => {
    const url = String(request);
    const provider: Provider = url.includes("anthropic.com")
      ? "anthropic"
      : "openai";
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const correctSecret =
      provider === "anthropic"
        ? headers.get("x-api-key") === expectedSecret
        : headers.get("authorization") === `Bearer ${expectedSecret}`;
    expect(correctSecret).toBe(true);
    const model = decodeURIComponent(url.split("/").at(-1)!);
    calls.push({ provider, model, method });
    return Response.json(
      provider === "anthropic"
        ? { type: "model", id: model }
        : { object: "model", id: model },
    );
  };
  return {
    calls,
    rotate(secret: string) {
      expectedSecret = secret;
    },
    async tick() {
      const platform = createPlatform(process.env["DATABASE_URL"]!, [
        ...defaultPlugins.filter(
          (plugin) =>
            ![
              "agents",
              "agents-managed-anthropic",
              "agents-managed-openai",
            ].includes(plugin.manifest.name),
        ),
        createAgentsServerPlugin({ encryptionKey: fixture.agentEncryptionKey }),
        anthropicManagedAgentProviderPlugin(fetcher),
        openAIManagedAgentProviderPlugin(fetcher),
      ]);
      try {
        return await runManagedAgentOnce(
          platform,
          fixture.organizationId,
          fixture.agentEncryptionKey,
          "browser-managed-worker",
        );
      } finally {
        await platform.close();
      }
    },
  };
}

async function validateConnection(
  page: Page,
  connection: z.infer<typeof AgentConnection>,
  worker: ReturnType<typeof fakeWorker>,
) {
  const panel = await openConnection(page, connection.name);
  await panel
    .getByRole("button", { name: "Queue validation", exact: true })
    .click();
  await expect(
    panel.getByText("Validation queued", { exact: true }),
  ).toBeVisible();
  await expect
    .poll(async () => {
      await worker.tick();
      return (await operations(page)).connections.find(
        (value) => value.id === connection.id,
      )?.status;
    })
    .toBe("validated");
  await closePanel(page);
  await page
    .getByRole("button", { name: "Refresh", exact: true })
    .click();
  await expect(
    page
      .getByRole("row")
      .filter({ hasText: connection.name })
      .getByText("Validated", { exact: true }),
  ).toBeVisible();
}

async function assertNoOverflow(page: Page) {
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
}

for (const provider of ["anthropic", "openai"] as const) {
  test(`${provider} management validates, rotates, and revokes credentials without exposing secrets`, async ({
    page,
    browser,
  }) => {
    test.setTimeout(120000);
    const secret = `disposable-${provider}-${randomUUID()}`;
    const rotated = `rotated-${provider}-${randomUUID()}`;
    const worker = fakeWorker({ secret });
    const responseBodies: string[] = [];
    page.on("response", (response) => {
      if (response.url().endsWith("/api/actions"))
        void response
          .text()
          .then((body) => responseBodies.push(body))
          .catch(() => {});
    });
    await login(page);
    await page.goto("/agents");
    await openOperations(page);
    await configureBudget(page, "10");
    const connection = await addConnection(page, provider, secret);
    await validateConnection(page, connection, worker);
    expect(worker.calls).toEqual([{ provider, model: modelId, method: "GET" }]);
    await expect(
      page.getByText("Worker active", { exact: false }),
    ).toBeVisible();
    await assertNoOverflow(page);
    await page.screenshot({
      path: test.info().outputPath(`${provider}-operations-desktop.png`),
      fullPage: true,
    });
    const card = await openConnection(page, connection.name);
    await card
      .getByRole("button", { name: "Configure or rotate key", exact: true })
      .click();
    const form = card.getByRole("form", {
      name: `Configure ${connection.name}`,
      exact: true,
    });
    await expect(
      form.getByLabel("New API key", { exact: true }),
    ).toHaveValue("");
    await form
      .getByLabel("New API key", { exact: true })
      .fill(rotated);
    await form
      .getByLabel("Model 1 output rate (USD per 1M tokens)", { exact: true })
      .fill("2.5");
    await form
      .getByRole("button", { name: "Save provider connection", exact: true })
      .click();
    await expect(form).toBeHidden();
    // The panel is still open; the keyboard returns to the button that opened the form.
    await expect(
      card.getByRole("button", { name: "Configure or rotate key", exact: true }),
    ).toBeFocused();
    const updated = (await operations(page)).connections.find(
      (value) => value.id === connection.id,
    )!;
    expect(updated.version).toBe(connection.version + 1);
    expect(updated.status).toBe("unchecked");
    expect(updated.models[0]?.outputMicroUsdPerMillion).toBe(2_500_000);
    worker.rotate(rotated);
    await validateConnection(page, updated, worker);
    await openConnection(page, connection.name);
    await card
      .getByRole("button", { name: "Revoke connection", exact: true })
      .click();
    const revoke = page.getByRole("dialog", {
      name: "Revoke provider connection",
      exact: true,
    });
    await expect(revoke).toContainText("may still complete and incur costs");
    await revoke
      .getByRole("button", { name: "Keep connection", exact: true })
      .click();
    await expect(card.getByText("Revoked", { exact: true })).toHaveCount(0);
    await card
      .getByRole("button", { name: "Revoke connection", exact: true })
      .click();
    await revoke
      .getByRole("button", { name: "Revoke connection", exact: true })
      .click();
    await expect(card.getByText("Revoked", { exact: true })).toBeVisible();
    await expect(
      card.getByRole("button", { name: "Queue validation", exact: true }),
    ).toBeDisabled();
    await closePanel(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await page
      .getByRole("button", { name: "Collapse sidebar", exact: true })
      .click();
    await assertNoOverflow(page);
    await page.screenshot({
      path: test.info().outputPath(`${provider}-operations-mobile.png`),
      fullPage: true,
    });
    const browserValues = await page.evaluate(() => ({
      html: document.documentElement.outerHTML,
      local: JSON.stringify(localStorage),
      session: JSON.stringify(sessionStorage),
    }));
    for (const value of [secret, rotated]) {
      expect(JSON.stringify(browserValues).includes(value)).toBe(false);
      expect(responseBodies.some((body) => body.includes(value))).toBe(false);
    }
    const editorContext = await browser.newContext({ baseURL: fixture.origin });
    try {
      const editor = await editorContext.newPage();
      await login(editor, fixture.editorEmail);
      await editor.goto("/agents");
      await expect(
        editor.getByText("Workspace owners manage provider connections", {
          exact: false,
        }),
      ).toBeVisible();
      await expect(
        editor.getByRole("button", {
          name: "Add provider connection",
          exact: true,
        }),
      ).toHaveCount(0);
      const denied = await editor.evaluate(async () => {
        const response = await fetch("/api/actions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "agents.operations.get", input: {} }),
        });
        return { status: response.status, body: await response.text() };
      });
      expect(denied.status).toBe(403);
      expect(denied.body).not.toContain(connection.name);
      expect(denied.body).not.toContain(secret);
    } finally {
      await editorContext.close();
    }
  });
}

test("uncertain usage remains held until explicit owner reconciliation", async ({
  page,
}) => {
  test.setTimeout(120000);
  const secret = `disposable-unknown-${randomUUID()}`;
  const worker = fakeWorker({ secret });
  await login(page);
  await page.goto("/agents");
  await openOperations(page);
  await configureBudget(page, "10");
  const connection = await addConnection(page, "anthropic", secret);
  await validateConnection(page, connection, worker);

  const attemptId = randomUUID();
  const now = new Date().toISOString();
  const futureLease = new Date(Date.now() + 120_000).toISOString();
  const database = createDb(process.env["DATABASE_URL"]!);
  try {
    await database.db.insert(attempts).values({
      organizationId: fixture.organizationId,
      id: attemptId,
      runId: randomUUID(),
      projectId: randomUUID(),
      provider: "anthropic",
      connectionId: connection.id,
      connectionVersion: connection.version,
      model: modelId,
      inputRate: 1_000_000,
      outputRate: 1_000_000,
      status: "uncertain",
      reservedMicroUsd: 104_096,
      costMicroUsd: null,
      inputTokens: null,
      outputTokens: null,
      outcome: "Worker lease expired; confirm provider usage before retrying",
      createdAt: now,
      updatedAt: now,
      leaseToken: randomUUID(),
      leaseExpiresAt: futureLease,
    });
  } finally {
    await database.close();
  }

  const overview = await operations(page);
  const attempt = overview.attempts.find((value) => value.id === attemptId)!;
  expect(attempt.costMicroUsd).toBeNull();
  expect(attempt.reservedMicroUsd).toBe(104_096);
  expect(overview.heldMicroUsd).toBeGreaterThanOrEqual(
    attempt.reservedMicroUsd,
  );

  await page
    .getByRole("button", { name: "Refresh", exact: true })
    .click();
  // The attempt's row opens its panel, which holds its facts and the form.
  const row = page.getByRole("button", {
    name: `Attempt ${attempt.id}`,
    exact: true,
  });
  await expect(
    page.getByText("1 attempt has an unknown outcome", { exact: false }),
  ).toBeVisible();
  await row.click();
  const panel = page.getByRole("dialog", {
    name: "Provider attempt",
    exact: true,
  });
  await expect(panel.getByText(attempt.id, { exact: true })).toBeVisible();
  await expect(
    panel.getByText(`${connection.name} · version ${connection.version}`),
  ).toBeVisible();
  const form = panel.getByRole("form", {
    name: `Reconcile attempt ${attempt.id}`,
    exact: true,
  });
  await expect(form).toBeVisible();
  await expect(form).toContainText("does not cancel a remote request");
  await expect(
    form.getByRole("button", { name: "Reconcile attempt", exact: true }),
  ).toBeDisabled();
  await closePanel(page);

  const db2 = createDb(process.env["DATABASE_URL"]!);
  try {
    await db2.db
      .update(attempts)
      .set({ leaseExpiresAt: "2000-01-01T00:00:00.000Z" })
      .where(
        and(
          eq(attempts.organizationId, fixture.organizationId),
          eq(attempts.id, attempt.id),
        ),
      );
  } finally {
    await db2.close();
  }

  await page
    .getByRole("button", { name: "Refresh", exact: true })
    .click();
  await row.click();
  await expect(
    form.getByRole("button", { name: "Reconcile attempt", exact: true }),
  ).toBeEnabled();
  await form.getByLabel("Confirmed input tokens", { exact: true }).fill("120");
  await form.getByLabel("Confirmed output tokens", { exact: true }).fill("45");
  await form
    .getByLabel("Confirmed cost (USD)", { exact: true })
    .fill("0.000165");
  await form
    .getByLabel("I checked this attempt against the provider’s records", {
      exact: true,
    })
    .check();
  await form
    .getByRole("button", { name: "Reconcile attempt", exact: true })
    .click();
  // The panel stays on the attempt and shows its new state.
  await expect(form).toBeHidden();
  await expect(panel.getByText("Reconciled", { exact: true })).toBeVisible();
  const reconciled = await operations(page);
  expect(
    reconciled.attempts.find((value) => value.id === attempt.id),
  ).toMatchObject({
    status: "reconciled",
    version: attempt.version + 1,
    inputTokens: 120,
    outputTokens: 45,
    costMicroUsd: 165,
  });
  expect(reconciled.heldMicroUsd).toBe(
    overview.heldMicroUsd - attempt.reservedMicroUsd,
  );
  expect(reconciled.spentMicroUsd).toBe(overview.spentMicroUsd + 165);
});
