import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createObservedPage, loginViaBrowser } from "../lib/browser.mjs";
import { startReferenceExternalApp } from "../lib/mocks.mjs";
import { pollUntil, resolvePhase2Actions } from "./helpers.mjs";

export function registerTier1A12(registry) {
  registry.register({
    id: "T1-A12-01",
    tier: 1,
    area: "A12",
    features: ["F22", "A12"],
    requires: ["http", "browser"],
    status: "P2",
    title: "1-Click Install External App from Catalog via app.json",
    async run(harness) {
      const refApp = await startReferenceExternalApp({ id: `ref-${randomUUID().slice(0, 6)}` });
      try {
        await harness.withWorkspace({}, async (ctx) => {
          const { baseUrl, owner, client, getBrowser } = ctx;
          const actions = await resolvePhase2Actions(
            { ...ctx, harness },
            {
              installApp: {
                candidates: ["workspace.externalApp.install"],
                description: "External app.json install action",
              },
            },
          );

          const installed = await client.action(actions.installApp, {
            manifest: refApp.getManifest(),
          });
          assert.ok(installed.app?.id);
          assert.equal(installed.mcpPath, "/api/mcp");

          const browser = await getBrowser();
          const obs = await createObservedPage(browser);
          try {
            await loginViaBrowser(obs.page, baseUrl, owner.email, owner.password);
            await obs.page.goto(`${baseUrl}/catalog`, { waitUntil: "networkidle" });
            // Installed external apps are listed in the catalog's Installed view.
            await obs.page
              .getByRole("navigation", { name: "Catalog views" })
              .getByRole("button", { name: "Installed", exact: true })
              .click();
            await obs.page.getByText(refApp.getManifest().name).first().waitFor({ state: "visible" });
            obs.assertClean();
          } finally {
            await obs.close();
          }
        });
      } finally {
        await refApp.close();
      }
    },
  });

  registry.register({
    id: "T1-A12-02",
    tier: 1,
    area: "A12",
    features: ["F22", "A12"],
    requires: ["http"],
    status: "P2",
    title: "Signed Outbound Event Webhook Delivery on Subscribed Event",
    async run(harness) {
      const refApp = await startReferenceExternalApp({
        id: `ext-wh-${randomUUID().slice(0, 6)}`,
        subscribes: ["support.ticket.created"],
      });
      harness.secretRegistry.add("ext_app_wh_secret", refApp.webhookSecret);
      try {
        await harness.withWorkspace({}, async (ctx) => {
          const { client } = ctx;
          await client.action("workspace.app.enable", { appId: "support" });
          const actions = await resolvePhase2Actions(
            { ...ctx, harness },
            {
              installApp: {
                candidates: ["workspace.externalApp.install"],
                description: "External app.json install",
              },
            },
          );

          await client.action(actions.installApp, {
            manifest: refApp.getManifest(),
            webhookSecret: refApp.webhookSecret,
          });

          const ticket = await client.action("support.ticket.create", {
            subject: "External App Webhook Trigger",
            description: "Should dispatch signed webhook",
          });

          const delivered = await pollUntil(
            () => refApp.receivedEvents.find((e) => JSON.stringify(e.event).includes(ticket.id)),
            { label: "signed HMAC-SHA256 webhook delivered to reference external app" },
          );
          assert.ok(delivered);
        });
      } finally {
        await refApp.close();
      }
    },
  });

  registry.register({
    id: "T1-A12-03",
    tier: 1,
    area: "A12",
    features: ["F22", "A12"],
    requires: ["http"],
    status: "P2",
    title: "External App Calls Back via POST /api/mcp Using Scoped Token",
    async run(harness) {
      let createdEntry = null;
      const refApp = await startReferenceExternalApp({
        id: `ext-cb-${randomUUID().slice(0, 6)}`,
        subscribes: ["projects.project.created"],
        requestedActions: ["memory.entry.create", "memory.entry.search"],
        onWebhookCallback: async (webhookPayload, mcp) => {
          assert.ok(webhookPayload.runToken?.startsWith("oe_run_"), "Expected oe_run_ token in webhook payload");
          assert.ok(webhookPayload.mcpUrl?.includes("/api/mcp"), "Expected mcpUrl in webhook payload");
          const projectId = webhookPayload.event?.aggregateId;
          if (projectId) {
            createdEntry = await mcp.callMutationTool("memory.entry.create", {
              kind: "fact",
              title: "Memory entry created by external app callback",
              body: `Observed project ${projectId}`,
              scopeKind: "workspace",
            });
          }
          return createdEntry;
        },
      });
      harness.secretRegistry.add("ext_cb_wh_secret", refApp.webhookSecret);
      try {
        await harness.withWorkspace({}, async (ctx) => {
          const { client } = ctx;
          const actions = await resolvePhase2Actions(
            { ...ctx, harness },
            {
              installApp: {
                candidates: ["workspace.externalApp.install"],
                description: "External app install",
              },
            },
          );
          const installed = await client.action(actions.installApp, {
            manifest: refApp.getManifest(),
            webhookSecret: refApp.webhookSecret,
          });
          assert.ok(installed.app?.id);
          assert.equal(installed.mcpPath, "/api/mcp");

          const project = await client.action("projects.project.create", {
            name: "External Callback Project",
          });
          await pollUntil(
            () => refApp.receivedEvents.length >= 1 && refApp.callbackResults.length >= 1,
            { label: "external app called back /api/mcp to create memory entry" },
          );
          const searchRes = await client.action("memory.entry.search", {
            query: "Memory entry created by external app callback",
          });
          const rows = searchRes.rows ?? searchRes;
          assert.ok(
            rows.some(
              (r) =>
                r.title === "Memory entry created by external app callback" &&
                r.body.includes(project.id),
            ),
          );
        });
      } finally {
        await refApp.close();
      }
    },
  });

  registry.register({
    id: "T1-A12-04",
    tier: 1,
    area: "A12",
    features: ["F22", "A12"],
    requires: ["http", "browser"],
    status: "P2",
    title: "Configure External App setupSchema in Catalog Drawer with Sealed Secrets",
    async run(harness) {
      const refApp = await startReferenceExternalApp({ id: `ext-cfg-${randomUUID().slice(0, 6)}` });
      const secretVal = `ext-api-secret-${randomUUID()}`;
      harness.secretRegistry.add("ext_setup_secret", secretVal);
      try {
        await harness.withWorkspace({}, async (ctx) => {
          const { baseUrl, owner, client, getBrowser } = ctx;
          const actions = await resolvePhase2Actions(
            { ...ctx, harness },
            {
              installApp: {
                candidates: ["workspace.externalApp.install"],
                description: "External app install",
              },
            },
          );
          const installed = await client.action(actions.installApp, { manifest: refApp.getManifest() });

          const browser = await getBrowser();
          const obs = await createObservedPage(browser);
          try {
            await loginViaBrowser(obs.page, baseUrl, owner.email, owner.password);
            await obs.page.goto(`${baseUrl}/catalog`, { waitUntil: "networkidle" });
            // Installed external apps are listed in the catalog's Installed view.
            await obs.page
              .getByRole("navigation", { name: "Catalog views" })
              .getByRole("button", { name: "Installed", exact: true })
              .click();
            const card = obs.page.locator(`[data-external-app-id="${installed.app.id}"]`);
            await card.getByRole("button", { name: "Configure", exact: true }).click();
            const drawer = obs.page.getByRole("dialog");
            await drawer.getByLabel("External API Key", { exact: true }).fill(secretVal);
            await drawer.getByRole("button", { name: "Save configuration", exact: true }).click();
            await obs.page
              .getByText(`${refApp.getManifest().name} configuration saved.`)
              .waitFor({ state: "visible" });
            // The stored secret is reported by a "Saved" badge beside its field.
            await drawer.getByText("Saved", { exact: true }).waitFor({ state: "visible" });
            await drawer.getByRole("button", { name: "Close", exact: true }).click();
            await drawer.waitFor({ state: "hidden" });

            assert.equal(
              obs.actionResponses.some((b) => b.includes(secretVal)),
              false,
              "External app secret must never echo in /api/actions responses",
            );
            obs.assertClean();
          } finally {
            await obs.close();
          }
        });
      } finally {
        await refApp.close();
      }
    },
  });

  registry.register({
    id: "T1-A12-05",
    tier: 1,
    area: "A12",
    features: ["F22", "A12"],
    requires: ["http"],
    status: "P2",
    title: "Reference External App Health & End-to-End Audit Trail",
    async run(harness) {
      const refApp = await startReferenceExternalApp({ id: `ext-hlth-${randomUUID().slice(0, 6)}` });
      harness.secretRegistry.add("ext_hlth_wh_secret", refApp.webhookSecret);
      try {
        const healthRes = await fetch(`${refApp.baseUrl}/health`);
        assert.equal(healthRes.status, 200);
        const healthJson = await healthRes.json();
        assert.equal(healthJson.status, "ok");

        await harness.withWorkspace({}, async (ctx) => {
          const { client } = ctx;
          const actions = await resolvePhase2Actions(
            { ...ctx, harness },
            {
              installApp: {
                candidates: ["workspace.externalApp.install"],
                description: "External app install",
              },
            },
          );
          await client.action(actions.installApp, {
            manifest: refApp.getManifest(),
            webhookSecret: refApp.webhookSecret,
          });

          const project = await client.action("projects.project.create", {
            name: "Audit Trail External Project",
          });
          await pollUntil(() => refApp.receivedEvents.length >= 1, {
            label: "reference app received event",
          });

          const audit = await client.action("workspace.audit.list", {});
          const rows = audit.rows ?? audit;
          assert.ok(Array.isArray(rows), "Expected audit rows array");
          assert.ok(
            rows.some((r) => r.action === actions.installApp && r.outcome === "ok"),
            `Expected external app install action (${actions.installApp}) in workspace.audit.list`,
          );
          assert.ok(
            rows.some((r) => r.action === "projects.project.create" && r.outcome === "ok"),
            "Expected projects.project.create in workspace.audit.list",
          );

          const events = await client.action("workspace.audit.events", {});
          const eventRows = events.rows ?? events;
          assert.ok(
            eventRows.some(
              (e) => e.type === "projects.project.created" && e.aggregateId === project.id,
            ),
            "Expected projects.project.created outbox event in workspace.audit.events",
          );
        });
      } finally {
        await refApp.close();
      }
    },
  });
}
