import { test, expect, type Page } from "@playwright/test";
import { BUNDLED_INTEGRATION_CATALOG } from "@owneverything/contracts";
import { authFixture as fixture } from "./auth-fixture.ts";
import { resetAuthTestState } from "./test-helpers.ts";

test.use({ actionTimeout: 10_000 });

test.beforeEach(async () => {
  await resetAuthTestState(["automations", "remote-plugins"]);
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

const EXPECTED_CURATED_PACK_NAMES = [
  "Documenso",
  "Cal.com",
  "Listmonk",
  "PostHog",
  "Formbricks",
  "n8n",
] as const;

test("App Catalog renders the integration library with all 6 starter packs and SSO badges", async ({
  page,
}) => {
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });

  await login(page, fixture.ownerEmail);
  await page.goto("/catalog");

  await expect(
    page.getByRole("heading", { name: "All apps", exact: true }),
  ).toBeVisible();
  await page
    .getByRole("navigation", { name: "Catalog views" })
    .getByRole("button", { name: "Library", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Integration library", exact: true }),
  ).toBeVisible();

  expect(BUNDLED_INTEGRATION_CATALOG.entries.map((e) => e.name)).toEqual(
    expect.arrayContaining([...EXPECTED_CURATED_PACK_NAMES]),
  );

  for (const packName of EXPECTED_CURATED_PACK_NAMES) {
    await expect(
      page.getByRole("heading", { name: packName }).first(),
    ).toBeVisible();
  }

  // Verify SSO support badges (OIDC Free / Enterprise SSO) render on curated pack cards.
  await expect(page.getByText(/OIDC|SSO/i).first()).toBeVisible();

  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test("Custom URL / JSON import flow displays the Unverified Trust Review UI", async ({
  page,
}) => {
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });

  await login(page, fixture.ownerEmail);
  await page.goto("/catalog");

  await page
    .getByRole("button", { name: "Install external app", exact: true })
    .click();

  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();

  await dialog
    .getByRole("button", { name: /Paste|JSON/i })
    .first()
    .click();

  const customManifest = {
    schemaVersion: 2,
    id: "custom-unverified-tool",
    name: "Custom Unverified Tool",
    version: "1.0.0",
    description: "Custom unverified integration pack for trust review E2E.",
    category: "extensions",
    instance: {
      defaultBaseUrl: "https://example.com",
      baseUrlEditable: true,
    },
    connection: {
      kind: "api_key",
      authInjection: {
        kind: "header",
        headerName: "Authorization",
        prefix: "Bearer ",
        secretKey: "apiKey",
      },
      fields: [
        {
          key: "apiKey",
          label: "API Key",
          type: "secret",
          required: true,
        },
      ],
    },
    outbound: {
      httpTools: [
        {
          name: "query_records",
          description: "Run a custom POST query.",
          riskTier: "read",
          verifiedRead: true,
          inputSchema: {
            type: "object",
            properties: {
              q: { type: "string" },
            },
          },
          request: {
            method: "POST",
            path: "/api/query",
            body: { q: "{{input.q}}" },
          },
        },
      ],
    },
  };

  await dialog.locator("textarea").first().fill(JSON.stringify(customManifest));
  await dialog
    .getByRole("button", { name: /Inspect|Review|Preview/i })
    .first()
    .click();

  await expect(
    dialog.getByRole("heading", { name: /Custom Unverified Tool/ }),
  ).toBeVisible();
  await expect(
    dialog.getByText(/unverified|custom|not curated|third-party/i).first(),
  ).toBeVisible();

  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(dialog).not.toBeVisible();

  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test("Approvals and Automations pages render cleanly with zero console or page errors", async ({
  page,
}) => {
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });

  await login(page, fixture.ownerEmail);

  await page.goto("/approvals");
  await expect(
    page.getByRole("heading", { name: "Approvals", exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);

  await page.goto("/automations");
  await expect(
    page.getByRole("heading", { name: "Automations", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Published automations", exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);

  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});
