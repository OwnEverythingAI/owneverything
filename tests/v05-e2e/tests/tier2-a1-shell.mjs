import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createObservedPage, loginViaBrowser } from "../lib/browser.mjs";
import { CATALOG_APP_IDS } from "./helpers.mjs";

export function registerTier2A1(registry) {
  registry.register({
    id: "T2-A1-01",
    tier: 2,
    area: "A1",
    features: ["F11", "F14", "A1"],
    requires: ["http", "browser"],
    status: "M0/M1",
    title: "Unauthenticated Requests Redirect to /login Without Leaking Data",
    async run(harness) {
      await harness.withWorkspace({}, async ({ baseUrl, client, getBrowser }) => {
        const anon = client.cloneAnonymous();
        for (const route of ["/", "/projects", "/catalog", "/approvals"]) {
          const res = await anon.request(route, { includeCookies: false, redirect: "manual" });
          assert.ok(
            [302, 307].includes(res.status) || res.text.includes("/login"),
            `Expected redirect/login gate for unauthenticated GET ${route}, got ${res.status}`,
          );
          if ([302, 307].includes(res.status)) {
            assert.match(res.headers.get("location") ?? "", /\/login/);
          }
          assert.equal(res.text.includes("Current work"), false);
        }

        const browser = await getBrowser();
        const obs = await createObservedPage(browser);
        try {
          await obs.page.goto(`${baseUrl}/projects`, { waitUntil: "networkidle" });
          assert.match(obs.page.url(), /\/login/);
          obs.assertClean();
        } finally {
          await obs.close();
        }
      });
    },
  });

  registry.register({
    id: "T2-A1-02",
    tier: 2,
    area: "A1",
    features: ["F10", "F11", "A1"],
    requires: ["http", "browser"],
    status: "M0/M1",
    title: "Unknown & All 10 Disabled Catalog Routes Return 404 Page Not Found",
    async run(harness) {
      await harness.withWorkspace({}, async ({ baseUrl, owner, getBrowser }) => {
        const browser = await getBrowser();
        const obs = await createObservedPage(browser);
        try {
          await loginViaBrowser(obs.page, baseUrl, owner.email, owner.password);
          const routes = [
            "/nonexistent",
            "/projects/unknown",
            ...CATALOG_APP_IDS.map((id) => `/${id}`),
          ];
          for (const route of routes) {
            const res = await obs.page.goto(`${baseUrl}${route}`);
            assert.equal(res?.status(), 404, `Expected 404 for ${route}`);
            await obs.page.getByRole("heading", { name: "Page not found" }).waitFor({ state: "visible" });
            await obs.page.getByRole("link", { name: "Return to workspace" }).waitFor({ state: "visible" });
          }
          obs.assertClean();
        } finally {
          await obs.close();
        }
      });
    },
  });

  registry.register({
    id: "T2-A1-03",
    tier: 2,
    area: "A1",
    features: ["F11", "A1"],
    requires: ["http"],
    status: "M0/M1",
    title: "Revoked / Non-Member Authenticated User Receives 403/401 & Cannot Access /api/actions",
    async run(harness) {
      await harness.withWorkspace({}, async ({ client }) => {
        const member = await client.inviteAndAccept(
          `removed-${randomUUID().slice(0, 6)}@e2e.local`,
          "viewer",
          { name: "Removed User", password: "ViewerPass12345!" },
        );
        const members = await client.action("team.member.list", {});
        const target = members.find((m) => m.id === member.userId);
        assert.ok(target);

        // Revoke membership
        await client.action("team.member.update", {
          id: target.id,
          role: null,
          expectedVersion: target.version,
        });

        const res = await member.client.actionRaw("projects.project.list", {});
        assert.ok([401, 403].includes(res.status), `Expected 401/403 for revoked member, got ${res.status}`);
      });
    },
  });

  registry.register({
    id: "T2-A1-04",
    tier: 2,
    area: "A1",
    features: ["F10", "F11", "A1"],
    requires: ["http"],
    status: "M0/M1",
    title: "Unauthenticated Session Never Leaks Starter App List or Actions",
    async run(harness) {
      await harness.withWorkspace({}, async ({ client }) => {
        const anon = client.cloneAnonymous();
        const actRes = await anon.actionRaw("workspace.app.list", {});
        assert.equal(actRes.status, 401);
        assert.equal(actRes.text.includes("projects"), false);
      });
    },
  });

  registry.register({
    id: "T2-A1-05",
    tier: 2,
    area: "A1",
    features: ["F14", "A1"],
    requires: ["http", "browser"],
    status: "M0/M1",
    title: "Sidebar Collapse Preference Persists Across Reload & Escape Closes Custom Nav",
    async run(harness) {
      await harness.withWorkspace({}, async ({ baseUrl, owner, getBrowser }) => {
        const browser = await getBrowser();
        const obs = await createObservedPage(browser);
        try {
          await loginViaBrowser(obs.page, baseUrl, owner.email, owner.password);
          await obs.page.goto(`${baseUrl}/documents`, { waitUntil: "networkidle" });

          await obs.page.getByRole("button", { name: "Collapse sidebar" }).click();
          await obs.page.reload({ waitUntil: "networkidle" });
          const toggle = obs.page.getByRole("button", { name: "Toggle sidebar" });
          assert.equal(await toggle.getAttribute("aria-expanded"), "false");

          await toggle.click();
          const sidebar = obs.page.locator("#context-sidebar");
          await sidebar.waitFor({ state: "visible" });
          const firstInteractive = sidebar.locator("a, button").first();
          await firstInteractive.waitFor({ state: "visible" });
          await firstInteractive.focus();
          await obs.page.keyboard.press("Escape");
          assert.equal(await toggle.getAttribute("aria-expanded"), "false");
          obs.assertClean();
        } finally {
          await obs.close();
        }
      });
    },
  });
}
