import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createObservedPage, loginViaBrowser } from "../lib/browser.mjs";
import { CATALOG_APP_IDS, STARTER_APP_IDS } from "./helpers.mjs";

export function registerTier1A2(registry) {
  registry.register({
    id: "T1-A2-01",
    tier: 1,
    area: "A2",
    features: ["F9", "F11", "F14", "A2"],
    requires: ["http", "browser"],
    status: "M0/M1",
    title: "Catalog Lists All 14 Built-in Starter & Catalog Apps",
    async run(harness) {
      await harness.withWorkspace({}, async ({ baseUrl, owner, client, getBrowser }) => {
        const apps = await client.action("workspace.app.list", {});
        assert.equal(apps.length, 14, `Expected 14 apps in catalog, got ${apps.length}`);
        for (const id of STARTER_APP_IDS) {
          const entry = apps.find((a) => a.id === id);
          assert.ok(entry && entry.starter && entry.enabled, `Starter app ${id} should be enabled`);
        }
        for (const id of CATALOG_APP_IDS) {
          const entry = apps.find((a) => a.id === id);
          assert.ok(entry && !entry.starter && !entry.enabled, `Catalog app ${id} should start disabled`);
        }

        const browser = await getBrowser();
        const obs = await createObservedPage(browser);
        try {
          await loginViaBrowser(obs.page, baseUrl, owner.email, owner.password);
          await obs.page.goto(`${baseUrl}/catalog`, { waitUntil: "networkidle" });
          assert.equal(await obs.page.locator("[data-app-id]").count(), 14);
          for (const entry of apps) {
            const card = obs.page.locator(`[data-app-id="${entry.id}"]`);
            await card.waitFor({ state: "visible" });
            const text = await card.innerText();
            assert.ok(text.includes(entry.description), `Card ${entry.id} missing description`);
            // Starter apps carry a "Starter" tag; every other card carries none.
            assert.equal(
              await card.getByText("Starter", { exact: true }).count(),
              entry.starter ? 1 : 0,
              `Card ${entry.id} should ${entry.starter ? "" : "not "}be tagged Starter`,
            );
            assert.ok(text.includes(entry.enabled ? "Enabled" : "Disabled"));
          }
          obs.assertClean();
        } finally {
          await obs.close();
        }
      });
    },
  });

  registry.register({
    id: "T1-A2-02",
    tier: 1,
    area: "A2",
    features: ["F14", "A2"],
    requires: ["http", "browser"],
    status: "M0/M1",
    title: "Catalog Search & Category Filters",
    async run(harness) {
      await harness.withWorkspace({}, async ({ baseUrl, owner, getBrowser }) => {
        const browser = await getBrowser();
        const obs = await createObservedPage(browser);
        try {
          await loginViaBrowser(obs.page, baseUrl, owner.email, owner.password);
          await obs.page.goto(`${baseUrl}/catalog`, { waitUntil: "networkidle" });

          const searchBox = obs.page.getByRole("searchbox", { name: "Search apps" });
          await searchBox.fill("CRM");
          await obs.page.locator('[data-app-id="crm"]').waitFor({ state: "visible" });
          assert.equal(await obs.page.locator('[data-app-id="support"]').count(), 0);

          await searchBox.fill("canned replies");
          await obs.page.locator('[data-app-id="support"]').waitFor({ state: "visible" });
          assert.equal(await obs.page.locator('[data-app-id="crm"]').count(), 0);

          await searchBox.fill("remote-plugins");
          await obs.page.locator('[data-app-id="remote-plugins"]').waitFor({ state: "visible" });
          assert.equal(await obs.page.locator('[data-app-id="support"]').count(), 0);

          await searchBox.fill("");
          assert.equal(await obs.page.locator("[data-app-id]").count(), 14);

          // Categories are views in the context sidebar. The view is part of the
          // link, so the page h1 naming it is the signal that the list changed.
          const views = obs.page.getByRole("navigation", { name: "Catalog views" });
          const viewTitle = (name) => obs.page.getByRole("heading", { name, level: 1, exact: true });
          await views.getByRole("button", { name: "Starter", exact: true }).click();
          await viewTitle("Starter apps").waitFor({ state: "visible" });
          assert.equal(await obs.page.locator("[data-app-id]").count(), 4);

          await views.getByRole("button", { name: "Revenue", exact: true }).click();
          await obs.page.locator('[data-app-id="crm"]').waitFor({ state: "visible" });
          assert.equal(await obs.page.locator("[data-app-id]").count(), 1);

          await views.getByRole("button", { name: "Support", exact: true }).click();
          await obs.page.locator('[data-app-id="support"]').waitFor({ state: "visible" });
          assert.equal(await obs.page.locator("[data-app-id]").count(), 1);

          await views.getByRole("button", { name: "All apps", exact: true }).click();
          await viewTitle("All apps").waitFor({ state: "visible" });
          assert.equal(await obs.page.locator("[data-app-id]").count(), 14);
          obs.assertClean();
        } finally {
          await obs.close();
        }
      });
    },
  });

  registry.register({
    id: "T1-A2-03",
    tier: 1,
    area: "A2",
    features: ["F9", "F14", "A2"],
    requires: ["http", "browser"],
    status: "M0/M1",
    title: "1-Click Enable & Disable Catalog Apps (Zero Refresh)",
    async run(harness) {
      await harness.withWorkspace({}, async ({ baseUrl, owner, getBrowser }) => {
        const browser = await getBrowser();
        const obs = await createObservedPage(browser);
        try {
          await loginViaBrowser(obs.page, baseUrl, owner.email, owner.password);
          await obs.page.goto(`${baseUrl}/catalog`, { waitUntil: "networkidle" });
          await obs.page.evaluate(() => {
            document.documentElement.dataset.zeroRefresh = "alive";
          });

          const nav = obs.page.getByRole("navigation", { name: "Main navigation" });
          const crmCard = obs.page.locator('[data-app-id="crm"]');
          await crmCard.getByRole("button", { name: "Enable", exact: true }).click();
          await crmCard.getByText("Enabled").waitFor({ state: "visible" });
          await nav.getByRole("link", { name: "CRM", exact: true }).waitFor({ state: "visible" });

          const supportCard = obs.page.locator('[data-app-id="support"]');
          await supportCard.getByRole("button", { name: "Enable", exact: true }).click();
          await supportCard.getByText("Enabled").waitFor({ state: "visible" });
          await nav.getByRole("link", { name: "Support", exact: true }).waitFor({ state: "visible" });

          assert.equal(
            await obs.page.evaluate(() => document.documentElement.dataset.zeroRefresh),
            "alive",
          );

          await nav.getByRole("link", { name: "Home", exact: true }).click();
          await obs.page
            .locator('[aria-label="Workspace views"]')
            .getByRole("button", { name: "CRM next steps", exact: true })
            .waitFor({ state: "visible" });

          await obs.page.reload({ waitUntil: "networkidle" });
          await nav.getByRole("link", { name: "CRM", exact: true }).waitFor({ state: "visible" });

          await nav.getByRole("link", { name: "App Catalog", exact: true }).click();
          // An enabled app is disabled from its Configure panel, behind the same confirmation.
          await crmCard.getByRole("button", { name: "Configure", exact: true }).click();
          await obs.page
            .getByRole("dialog", { name: "Configure CRM" })
            .getByRole("button", { name: "Disable app", exact: true })
            .click();
          await obs.page.getByRole("button", { name: "Disable CRM", exact: true }).click();
          await crmCard.getByText("Disabled").waitFor({ state: "visible" });
          await nav.getByRole("link", { name: "CRM", exact: true }).waitFor({ state: "detached" });
          assert.equal(await nav.getByRole("link", { name: "CRM", exact: true }).count(), 0);
          obs.assertClean();
        } finally {
          await obs.close();
        }
      });
    },
  });

  registry.register({
    id: "T1-A2-04",
    tier: 1,
    area: "A2",
    features: ["F9", "F14", "A2"],
    requires: ["http", "browser", "db"],
    status: "M0/M1",
    title: "Configure Non-Secret & Secret Fields in Drawer with AES-256-GCM Sealing",
    async run(harness) {
      await harness.withWorkspace({}, async ({ baseUrl, organizationId, owner, db, getBrowser }) => {
        const secretValue = `whsec-e2e-${randomUUID()}`;
        harness.secretRegistry.add("support_webhook_secret", secretValue);
        const browser = await getBrowser();
        const obs = await createObservedPage(browser);
        try {
          await loginViaBrowser(obs.page, baseUrl, owner.email, owner.password);
          await obs.page.goto(`${baseUrl}/catalog`, { waitUntil: "networkidle" });
          const supportCard = obs.page.locator('[data-app-id="support"]');
          await supportCard.getByRole("button", { name: "Configure", exact: true }).click();
          const drawer = obs.page.getByRole("dialog", { name: "Configure Support" });
          await drawer.waitFor({ state: "visible" });

          await drawer.getByLabel("Default SLA (hours)", { exact: true }).fill("12");
          await drawer.getByLabel("Escalation webhook URL", { exact: true }).fill("https://hooks.example.test/support");
          await drawer.getByLabel("Webhook signing secret", { exact: true }).fill(secretValue);
          await drawer.getByRole("button", { name: "Save configuration", exact: true }).click();

          await drawer.waitFor({ state: "hidden" });
          await supportCard.getByText("Configured").waitFor({ state: "visible" });

          await obs.page.reload({ waitUntil: "networkidle" });
          await supportCard.getByRole("button", { name: "Configure", exact: true }).click();
          await drawer.waitFor({ state: "visible" });

          assert.equal(await drawer.getByLabel("Default SLA (hours)", { exact: true }).inputValue(), "12");
          assert.equal(
            await drawer.getByLabel("Escalation webhook URL", { exact: true }).inputValue(),
            "https://hooks.example.test/support",
          );
          assert.equal(await drawer.getByLabel("Webhook signing secret", { exact: true }).inputValue(), "");
          // The stored secret is reported by a "Saved" badge beside its empty field.
          await drawer.getByText("Saved", { exact: true }).waitFor({ state: "visible" });

          const domLeaked = await obs.page.evaluate(
            (needle) =>
              document.documentElement.outerHTML.includes(needle) ||
              JSON.stringify(localStorage).includes(needle) ||
              JSON.stringify(sessionStorage).includes(needle),
            secretValue,
          );
          assert.equal(domLeaked, false, "Plaintext secret must never appear in DOM or storage");
          for (const body of obs.actionResponses) {
            assert.equal(body.includes(secretValue), false, "Plaintext secret leaked in /api/actions response");
          }

          if (db) {
            const row = await db.getWorkspaceAppRow(organizationId, "support");
            assert.ok(row?.encrypted_secrets, "Expected AES-256-GCM ciphertext in workspace_apps");
            assert.equal(row.encrypted_secrets.includes(secretValue), false);
            assert.deepEqual(row.secret_keys, ["webhookSecret"]);
          }
          obs.assertClean();
        } finally {
          await obs.close();
        }
      });
    },
  });

  registry.register({
    id: "T1-A2-05",
    tier: 1,
    area: "A2",
    features: ["F9", "F14", "A2"],
    requires: ["http", "browser"],
    status: "M0/M1",
    title: "Rotate & Explicitly Clear Stored Secrets",
    async run(harness) {
      await harness.withWorkspace({}, async ({ baseUrl, owner, client, getBrowser }) => {
        const secretValue = `whsec-rotate-${randomUUID()}`;
        harness.secretRegistry.add("support_secret_rotate", secretValue);
        await client.action("workspace.app.configure", {
          appId: "support",
          config: { defaultSlaHours: "12" },
          secrets: { webhookSecret: secretValue },
        });

        const browser = await getBrowser();
        const obs = await createObservedPage(browser);
        try {
          await loginViaBrowser(obs.page, baseUrl, owner.email, owner.password);
          await obs.page.goto(`${baseUrl}/catalog`, { waitUntil: "networkidle" });
          const supportCard = obs.page.locator('[data-app-id="support"]');
          await supportCard.getByRole("button", { name: "Configure", exact: true }).click();
          const drawer = obs.page.getByRole("dialog", { name: "Configure Support" });

          // Update only non-secret field -> secret preserved
          await drawer.getByLabel("Default SLA (hours)", { exact: true }).fill("24");
          await drawer.getByRole("button", { name: "Save configuration", exact: true }).click();
          await drawer.waitFor({ state: "hidden" });

          const afterNonSecret = (await client.action("workspace.app.list", {})).find((a) => a.id === "support");
          assert.deepEqual(afterNonSecret.secretKeys, ["webhookSecret"]);
          assert.equal(afterNonSecret.config.defaultSlaHours, "24");

          // Explicitly clear secret via checkbox
          await supportCard.getByRole("button", { name: "Configure", exact: true }).click();
          await drawer.getByRole("checkbox", { name: "Clear stored secret for Webhook signing secret", exact: true }).check();
          assert.equal(
            await drawer.getByLabel("Webhook signing secret", { exact: true }).isDisabled(),
            true,
          );
          await drawer.getByRole("button", { name: "Save configuration", exact: true }).click();
          await drawer.waitFor({ state: "hidden" });

          const afterClear = (await client.action("workspace.app.list", {})).find((a) => a.id === "support");
          assert.deepEqual(afterClear.secretKeys, []);
          obs.assertClean();
        } finally {
          await obs.close();
        }
      });
    },
  });
}
