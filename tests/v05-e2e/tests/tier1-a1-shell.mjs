import assert from "node:assert/strict";
import { createObservedPage, loginViaBrowser, checkNoHorizontalOverflow } from "../lib/browser.mjs";
import { DISABLED_CATALOG_LABELS, STARTER_NAV_LABELS } from "./helpers.mjs";

export function registerTier1A1(registry) {
  registry.register({
    id: "T1-A1-01",
    tier: 1,
    area: "A1",
    features: ["F11", "F14", "A1"],
    requires: ["http", "browser"],
    status: "M0/M1",
    title: "Starter Sidebar Exact Link Inventory (Authenticated Owner)",
    async run(harness) {
      await harness.withWorkspace({}, async ({ baseUrl, owner, getBrowser }) => {
        const browser = await getBrowser();
        const obs = await createObservedPage(browser);
        try {
          await loginViaBrowser(obs.page, baseUrl, owner.email, owner.password);
          const nav = obs.page.getByRole("navigation", { name: "Main navigation" });
          for (const label of STARTER_NAV_LABELS) {
            await nav.getByRole("link", { name: label, exact: true }).waitFor({ state: "visible" });
          }
          for (const label of DISABLED_CATALOG_LABELS) {
            assert.equal(
              await nav.getByRole("link", { name: label, exact: true }).count(),
              0,
              `Disabled catalog link "${label}" should not appear in starter sidebar`,
            );
          }
          assert.equal(
            await nav.locator(".rail-divider").count(),
            1,
            "Expected exactly 1 .rail-divider separating app and host modules",
          );
          obs.assertClean();
        } finally {
          await obs.close();
        }
      });
    },
  });

  registry.register({
    id: "T1-A1-02",
    tier: 1,
    area: "A1",
    features: ["F11", "F14", "A1"],
    requires: ["http", "browser"],
    status: "M0/M1",
    title: "Starter Home View Tabs (Authenticated)",
    async run(harness) {
      await harness.withWorkspace({}, async ({ baseUrl, owner, getBrowser }) => {
        const browser = await getBrowser();
        const obs = await createObservedPage(browser);
        try {
          await loginViaBrowser(obs.page, baseUrl, owner.email, owner.password);
          const views = obs.page.locator('[aria-label="Workspace views"]');
          await views.getByRole("button", { name: "Project work", exact: true }).waitFor({ state: "visible" });
          await views.getByRole("button", { name: "Notifications", exact: true }).waitFor({ state: "visible" });
          assert.equal(
            await views.getByRole("button", { name: "CRM next steps", exact: true }).count(),
            0,
          );
          assert.equal(
            await views.getByRole("button", { name: "Reports", exact: true }).count(),
            0,
          );
          obs.assertClean();
        } finally {
          await obs.close();
        }
      });
    },
  });

  registry.register({
    id: "T1-A1-03",
    tier: 1,
    area: "A1",
    features: ["F11", "F14", "A1"],
    requires: ["http", "browser"],
    status: "M0/M1",
    title: "Client-Side Navigation Across All Starter Apps",
    async run(harness) {
      await harness.withWorkspace({}, async ({ baseUrl, owner, getBrowser }) => {
        const browser = await getBrowser();
        const obs = await createObservedPage(browser);
        try {
          await loginViaBrowser(obs.page, baseUrl, owner.email, owner.password);
          await obs.page.evaluate(() => {
            document.documentElement.dataset.e2eNavMarker = "intact";
          });
          const nav = obs.page.getByRole("navigation", { name: "Main navigation" });
          // The context sidebar's title is the app's name and the page h1 names
          // the view the app opens on. The h1 of Projects and Documents follows
          // the open project or space instead, so those two hops check the
          // sidebar title.
          const hops = [
            ["Projects", { name: "Projects" }],
            ["Documents", { name: "Documents" }],
            ["Memory", { name: "All entries", level: 1 }],
            ["Agents", { name: "Workspace operations", level: 1 }],
            ["Approvals", { name: "Pending approvals", level: 1 }],
            ["App Catalog", { name: "All apps", level: 1 }],
            ["Audit", { name: "Actions", level: 1 }],
            ["Team", { name: "Members", level: 1 }],
          ];
          for (const [linkLabel, expectedHeading] of hops) {
            await nav.getByRole("link", { name: linkLabel, exact: true }).click();
            await obs.page
              .getByRole("heading", expectedHeading)
              .first()
              .waitFor({ state: "visible" });
          }
          const marker = await obs.page.evaluate(
            () => document.documentElement.dataset.e2eNavMarker,
          );
          assert.equal(marker, "intact", "Expected client-side navigation without full page reload");
          obs.assertClean();
        } finally {
          await obs.close();
        }
      });
    },
  });

  registry.register({
    id: "T1-A1-04",
    tier: 1,
    area: "A1",
    features: ["F11", "F14", "A1"],
    requires: ["http", "browser", "isolated-server"],
    status: "M0/M1",
    title: "Demo Mode Starter Surface & Read-Only Catalog",
    async run(harness) {
      await harness.withWorkspace({ mode: "demo", bootstrapOwner: false }, async ({ baseUrl, getBrowser }) => {
        const browser = await getBrowser();
        const obs = await createObservedPage(browser);
        try {
          await obs.page.goto(baseUrl, { waitUntil: "networkidle" });
          await obs.page
            .getByRole("heading", { name: "A little clarity for your day." })
            .waitFor({ state: "visible" });
          const nav = obs.page.getByRole("navigation", { name: "Main navigation" });
          await nav.getByRole("link", { name: "App Catalog", exact: true }).click();
          await obs.page
            .getByRole("heading", { name: "App Catalog", exact: true })
            .waitFor({ state: "visible" });
          assert.equal(
            await obs.page.getByRole("button", { name: "Enable", exact: true }).count(),
            0,
            "Demo mode catalog must be read-only (no Enable button)",
          );
          assert.equal(
            await obs.page.getByRole("button", { name: "Disable", exact: true }).count(),
            0,
          );
          // An enabled app is disabled from its Configure panel, so a read-only
          // catalog must not offer that either.
          assert.equal(
            await obs.page.getByRole("button", { name: "Configure", exact: true }).count(),
            0,
          );
          obs.assertClean();
        } finally {
          await obs.close();
        }
      });
    },
  });

  registry.register({
    id: "T1-A1-05",
    tier: 1,
    area: "A1",
    features: ["F11", "F14", "A1"],
    requires: ["http", "browser"],
    status: "M0/M1",
    title: "Mobile Viewport & Skip-Link Accessibility",
    async run(harness) {
      await harness.withWorkspace({}, async ({ baseUrl, owner, getBrowser }) => {
        const browser = await getBrowser();
        const obs = await createObservedPage(browser, {
          viewport: { width: 390, height: 844 },
        });
        try {
          await loginViaBrowser(obs.page, baseUrl, owner.email, owner.password);
          await obs.page.keyboard.press("Tab");
          const skipLink = obs.page.getByRole("link", { name: "Skip to content" });
          assert.equal(await skipLink.evaluate((el) => document.activeElement === el), true);
          await obs.page.keyboard.press("Enter");
          assert.equal(
            await obs.page.getByRole("main").evaluate((el) => document.activeElement === el),
            true,
          );
          assert.equal(await checkNoHorizontalOverflow(obs.page), true);

          await obs.page
            .getByRole("navigation", { name: "Main navigation" })
            .getByRole("link", { name: "Projects", exact: true })
            .click();
          const toggle = obs.page.getByRole("button", { name: "Toggle sidebar" });
          await toggle.waitFor({ state: "visible" });
          assert.equal(await toggle.getAttribute("aria-expanded"), "false");
          assert.equal(await obs.page.locator("#context-sidebar").isVisible(), false);
          obs.assertClean();
        } finally {
          await obs.close();
        }
      });
    },
  });
}
