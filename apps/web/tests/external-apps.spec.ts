import { test, expect, type Page } from "@playwright/test";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { APP_CATALOG } from "@owneverything/contracts";
import { authFixture as fixture } from "./auth-fixture.ts";
import { resetAuthTestState } from "./test-helpers.ts";
import { createReferenceExternalAppServer } from "../../../examples/reference-external-app/server.mjs";

const execFileAsync = promisify(execFile);

test.beforeEach(async () => {
  await resetAuthTestState();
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

async function openInstalledIntegrations(page: Page) {
  await page
    .getByRole("navigation", { name: "Catalog views" })
    .getByRole("button", { name: "Installed", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Installed integrations", exact: true }),
  ).toBeVisible();
}

async function runUnifiedWorkerOnce() {
  await execFileAsync(process.execPath, ["--import", "tsx", "scripts/worker.ts", "once"], {
    cwd: new URL("..", import.meta.url),
    env: {
      ...process.env,
      OWNEVERYTHING_AUTH_MODE: "local",
      OWNEVERYTHING_PUBLIC_URL: fixture.origin,
      OWNEVERYTHING_AUTH_SECRET: fixture.secret,
      OWNEVERYTHING_ORGANIZATION_ID: fixture.organizationId,
      OWNEVERYTHING_AGENT_ENCRYPTION_KEY: fixture.agentEncryptionKey,
      OWNEVERYTHING_APP_ENCRYPTION_KEY: fixture.appEncryptionKey,
    },
  });
}

test("1-click app.json URL install, SSRF block, one-time secret, health check, signed webhook -> /api/mcp callback, secret rotation, mobile layout & RBAC", async ({
  page,
  browser,
}) => {
  test.setTimeout(120_000);
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("pageerror", (error) => pageErrors.push(error.message));

  const actionBodies: string[] = [];
  page.on("response", async (response) => {
    if (response.url().includes("/api/actions")) {
      try {
        actionBodies.push(await response.text());
      } catch {
        /* ignore aborted */
      }
    }
  });

  let callbackResolve: ((value: unknown) => void) | undefined;
  const callbackPromise = new Promise((resolve) => {
    callbackResolve = resolve;
  });
  const refApp = createReferenceExternalAppServer({
    onCallback: (result: unknown) => callbackResolve?.(result),
  });
  const refBaseUrl = await refApp.start(0);

  try {
    await login(page, fixture.ownerEmail);
    await page.goto("/catalog");

    // 1. Open the install panel & verify SSRF block on metadata URL.
    await page
      .getByRole("button", { name: "Install external app", exact: true })
      .click();
    const installDialog = page.getByRole("dialog", {
      name: "Install external app",
      exact: true,
    });
    await expect(installDialog).toBeVisible();

    await installDialog
      .getByLabel("Manifest URL", { exact: true })
      .fill("http://169.254.169.254/app.json");
    await installDialog
      .getByRole("button", { name: "Fetch manifest", exact: true })
      .click();
    await expect(installDialog.getByRole("alert")).toContainText(
      /Manifest URL|link-local|metadata/i,
    );
    // Clear the browser's expected 400 network console message from the SSRF negative test.
    consoleErrors.length = 0;

    // 2. Fetch live /app.json from reference external app, inspect capabilities & risk tiers, install in 1 click.
    await installDialog
      .getByLabel("Manifest URL", { exact: true })
      .fill(`${refBaseUrl}/app.json`);
    await installDialog
      .getByRole("button", { name: "Fetch manifest", exact: true })
      .click();
    await expect(
      installDialog.getByRole("heading", { name: /Reference External App/ }),
    ).toBeVisible();
    await expect(installDialog).toContainText("memory.entry.create");
    await expect(installDialog.locator("table .badge").first()).toBeVisible();

    const setupSecret = `ext-setup-secret-${randomUUID()}`;
    await installDialog
      .getByLabel("Memory Note Prefix", { exact: true })
      .fill("[PlaywrightRef]");
    await installDialog
      .getByLabel("Upstream API Key", { exact: true })
      .fill(setupSecret);

    await installDialog
      .getByRole("button", { name: "Install", exact: true })
      .click();

    // 3. One-time webhook secret banner + mcpUrl appear once.
    const secretNode = installDialog.getByTestId(
      "external-app-webhook-secret",
    );
    await expect(secretNode).toBeVisible();
    const initialWebhookSecret = (await secretNode.textContent())?.trim() ?? "";
    expect(initialWebhookSecret).toMatch(/^whsec_/);
    await expect(
      installDialog.getByTestId("external-app-mcp-url"),
    ).toContainText("/api/mcp");

    refApp.setWebhookSecret(initialWebhookSecret);

    await installDialog
      .getByRole("button", { name: "I have stored it", exact: true })
      .click();
    await expect(installDialog).not.toBeVisible();

    // 4. Built-in [data-app-id] count stays APP_CATALOG.length (14), remote-plugins is auto-enabled,
    // external app card appears under Installed integrations, and secrets never leak after reload.
    await expect(page.locator("[data-app-id]")).toHaveCount(APP_CATALOG.length);
    await expect(
      page.locator('[data-app-id="remote-plugins"]'),
    ).toContainText("Enabled");
    await openInstalledIntegrations(page);
    const extCard = page.locator("[data-external-app-id]").first();
    await expect(extCard).toBeVisible();
    await expect(extCard).toContainText("Reference External App");
    await expect(extCard).toContainText("Enabled");
    await expect(extCard).toContainText("Configured");

    actionBodies.length = 0;
    await page.reload();
    await expect(extCard).toBeVisible();
    const leaked = await page.evaluate(
      ({ s1, s2 }) => {
        const html = document.documentElement.outerHTML;
        const ls = JSON.stringify(localStorage);
        const ss = JSON.stringify(sessionStorage);
        return (
          html.includes(s1) ||
          html.includes(s2) ||
          ls.includes(s1) ||
          ls.includes(s2) ||
          ss.includes(s1) ||
          ss.includes(s2)
        );
      },
      { s1: initialWebhookSecret, s2: setupSecret },
    );
    expect(leaked).toBe(false);
    for (const body of actionBodies) {
      expect(body).not.toContain(initialWebhookSecret);
      expect(body).not.toContain(setupSecret);
    }

    // 5. Open Details/Configure drawer -> Test health -> verify healthy -> verify setup secret hidden.
    await extCard
      .getByRole("button", { name: "Configure", exact: true })
      .click();
    const drawer = page.getByRole("dialog", { name: /Reference External App/ });
    await expect(drawer).toBeVisible();
    await expect(drawer.getByText("Saved", { exact: true })).toBeVisible();
    await expect(
      drawer.getByLabel("Upstream API Key", { exact: true }),
    ).toHaveValue("");

    await drawer
      .getByRole("button", { name: "Test health", exact: true })
      .click();
    await expect(drawer.getByText("Healthy", { exact: true })).toBeVisible();
    await drawer.getByRole("button", { name: "Close", exact: true }).click();
    await expect(drawer).not.toBeVisible();
    await expect(extCard).toContainText("Healthy");

    // 6. Create a Memory entry to emit `memory.entry.created` -> run unified worker once ->
    // verify signed outbound webhook delivered to refApp -> verify refApp called /api/mcp!
    const createdMem = await page.request.post("/api/actions", {
      headers: { origin: fixture.origin },
      data: {
        action: "memory.entry.create",
        input: {
          kind: "fact",
          title: "Trigger external app from Playwright",
          body: "E2E trigger for signed outbound webhook and MCP callback.",
        },
        idempotencyKey: randomUUID(),
      },
    });
    expect(createdMem.status()).toBe(200);

    await runUnifiedWorkerOnce();
    const cbResult = (await callbackPromise) as {
      ok: boolean;
      result?: { tool?: string };
    };
    expect(cbResult.ok).toBe(true);
    // tools/list publishes underscore names (ADR 0064); the app reports the one it called.
    expect(cbResult.result?.tool).toBe("memory_entry_create");
    expect(refApp.deliveries.length).toBe(1);
    expect(refApp.deliveries[0]!.eventHeader).toBe("memory.entry.created");

    // Verify Memory page shows the entry created via /api/mcp callback.
    await page.goto("/memory");
    await expect(
      page.getByText("Observed memory.entry.created").first(),
    ).toBeVisible();

    // 7. Rotate webhook secret & verify mobile (390x844) layout on /catalog + drawer.
    await page.goto("/catalog");
    await openInstalledIntegrations(page);
    await extCard
      .getByRole("button", { name: "Configure", exact: true })
      .click();
    await expect(drawer).toBeVisible();
    await drawer
      .getByRole("button", { name: "Rotate webhook secret", exact: true })
      .click();
    const rotatedNode = drawer.getByTestId("external-app-webhook-secret");
    await expect(rotatedNode).toBeVisible();
    const rotatedSecret = (await rotatedNode.textContent())?.trim() ?? "";
    expect(rotatedSecret).toMatch(/^whsec_/);
    expect(rotatedSecret).not.toBe(initialWebhookSecret);
    await drawer
      .getByRole("button", { name: "I have stored it", exact: true })
      .click();
    await expect(drawer.getByText("Delivered", { exact: true })).toBeVisible();

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(
      drawer.getByRole("button", { name: "Close", exact: true }),
    ).toBeVisible();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
    await drawer.getByRole("button", { name: "Close", exact: true }).click();
    await expect(drawer).not.toBeVisible();

    await page
      .getByRole("button", { name: "Collapse sidebar", exact: true })
      .click();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
    await page.setViewportSize({ width: 1280, height: 720 });

    // 8. Disable & Remove external app from its panel; also test Paste app.json mode.
    await extCard
      .getByRole("button", { name: "Configure", exact: true })
      .click();
    await drawer.getByRole("button", { name: "Disable", exact: true }).click();
    await expect(drawer.getByText("Disabled", { exact: true })).toBeVisible();
    await expect(extCard).toContainText("Disabled");
    await drawer.getByRole("button", { name: "Remove", exact: true }).click();
    await page
      .getByRole("button", {
        name: "Remove Reference External App",
        exact: true,
      })
      .click();
    await expect(drawer).not.toBeVisible();
    await expect(page.locator("[data-external-app-id]")).toHaveCount(0);

    // Paste app.json install smoke check.
    await page
      .getByRole("button", { name: "Install external app", exact: true })
      .click();
    await installDialog
      .getByRole("button", { name: "Paste or upload app.json", exact: true })
      .click();
    await installDialog
      .getByLabel("Manifest JSON (app.json)", { exact: true })
      .fill(
        JSON.stringify({
          id: "pasted-app",
          name: "Pasted App",
          version: "0.5.0",
          baseUrl: refBaseUrl,
          subscribes: ["projects.task.changed"],
          requestedActions: ["memory.entry.search"],
        }),
      );
    await installDialog
      .getByRole("button", { name: "Inspect manifest", exact: true })
      .click();
    await expect(
      installDialog.getByRole("heading", { name: /Pasted App/ }),
    ).toBeVisible();
    await installDialog
      .getByRole("button", { name: "Install", exact: true })
      .click();
    await expect(
      installDialog.getByTestId("external-app-webhook-secret"),
    ).toBeVisible();
    await installDialog
      .getByRole("button", { name: "I have stored it", exact: true })
      .click();
    await expect(page.locator("[data-external-app-id]")).toHaveCount(1);

    // 9. Non-owner RBAC: editor cannot call workspace.externalApp.* or POST /api/external-apps.
    const editorContext = await browser.newContext();
    try {
      const editorPage = await editorContext.newPage();
      await login(editorPage, fixture.editorEmail);

      const actionForbidden = await editorPage.request.post("/api/actions", {
        headers: { origin: fixture.origin },
        data: {
          action: "workspace.externalApp.list",
          input: {},
          idempotencyKey: randomUUID(),
        },
      });
      expect(actionForbidden.status()).toBe(403);

      const routeForbidden = await editorPage.request.post(
        "/api/external-apps",
        {
          headers: { origin: fixture.origin },
          data: { op: "fetchManifest", url: `${refBaseUrl}/app.json` },
        },
      );
      expect(routeForbidden.status()).toBe(403);
    } finally {
      await editorContext.close();
    }

    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  } finally {
    await refApp.close();
  }
});
