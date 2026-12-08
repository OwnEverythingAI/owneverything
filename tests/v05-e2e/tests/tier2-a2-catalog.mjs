import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createObservedPage } from "../lib/browser.mjs";
import { expectActionError } from "./helpers.mjs";

export function registerTier2A2(registry) {
  registry.register({
    id: "T2-A2-01",
    tier: 2,
    area: "A2",
    features: ["F9", "F14", "A2"],
    requires: ["http", "browser"],
    status: "M0/M1",
    title: "Editor and Viewer Receive 403 on workspace.app.* & Read-Only Catalog UI",
    async run(harness) {
      await harness.withWorkspace({}, async ({ baseUrl, client, getBrowser }) => {
        const editor = await client.inviteAndAccept(
          `ed-${randomUUID().slice(0, 6)}@e2e.local`,
          "editor",
          { name: "Ed", password: "EditorPass12345!" },
        );
        const viewer = await client.inviteAndAccept(
          `vw-${randomUUID().slice(0, 6)}@e2e.local`,
          "viewer",
          { name: "Vw", password: "ViewerPass12345!" },
        );

        for (const member of [editor, viewer]) {
          await expectActionError(member.client, "workspace.app.list", {}, 403);
          await expectActionError(member.client, "workspace.app.enable", { appId: "crm" }, 403);
          await expectActionError(member.client, "workspace.app.disable", { appId: "crm" }, 403);
          await expectActionError(
            member.client,
            "workspace.app.configure",
            { appId: "support", config: { defaultSlaHours: "10" } },
            403,
          );
        }

        const browser = await getBrowser();
        const obs = await createObservedPage(browser);
        try {
          const cookies = Array.from(editor.client.cookies.entries()).map(([name, value]) => ({
            name,
            value,
            url: baseUrl,
          }));
          assert.ok(cookies.length > 0, "Expected editor HTTP session cookies");
          await obs.context.addCookies(cookies);
          await obs.page.goto(`${baseUrl}/catalog`, { waitUntil: "networkidle" });
          assert.equal(obs.page.url().includes("/login"), false, "Expected authenticated catalog load");
          await obs.page
            .getByText("Only workspace owners can enable, disable, or configure applications.")
            .waitFor({ state: "visible" });
          assert.equal(await obs.page.getByRole("button", { name: "Enable", exact: true }).count(), 0);
          assert.equal(await obs.page.getByRole("button", { name: "Disable", exact: true }).count(), 0);
          assert.equal(await obs.page.getByRole("button", { name: "Configure", exact: true }).count(), 0);
          obs.assertClean();
        } finally {
          await obs.close();
        }
      });
    },
  });

  registry.register({
    id: "T2-A2-02",
    tier: 2,
    area: "A2",
    features: ["F9", "A2"],
    requires: ["http"],
    status: "M0/M1",
    title: "Unknown appId or Unknown Config/Secret Field Returns 400 INVALID_INPUT",
    async run(harness) {
      await harness.withWorkspace({}, async ({ client }) => {
        await expectActionError(client, "workspace.app.enable", { appId: "not-an-app" }, 400);
        await expectActionError(client, "workspace.app.disable", { appId: "not-an-app" }, 400);
        await expectActionError(
          client,
          "workspace.app.configure",
          { appId: "support", config: { unknownField: "x" } },
          400,
          /Unknown configuration field/,
        );
        await expectActionError(
          client,
          "workspace.app.configure",
          { appId: "support", secrets: { unknownSecret: "x" } },
          400,
          /Unknown secret field/,
        );
      });
    },
  });

  registry.register({
    id: "T2-A2-03",
    tier: 2,
    area: "A2",
    features: ["F9", "A2"],
    requires: ["http"],
    status: "M0/M1",
    title: "Mismatched Field Types, Invalid URL, and Dual Update+Clear Return 400 INVALID_INPUT",
    async run(harness) {
      await harness.withWorkspace({}, async ({ client }) => {
        // Secret field passed in config
        await expectActionError(
          client,
          "workspace.app.configure",
          { appId: "support", config: { webhookSecret: "abc" } },
          400,
          /must be supplied in secrets/,
        );
        // Non-secret field passed in secrets
        await expectActionError(
          client,
          "workspace.app.configure",
          { appId: "support", secrets: { defaultSlaHours: "12" } },
          400,
          /must be supplied in config/,
        );
        // Invalid URL
        await expectActionError(
          client,
          "workspace.app.configure",
          { appId: "support", config: { inboundWebhookUrl: "ftp://bad.example" } },
          400,
          /http or https/,
        );
        await expectActionError(
          client,
          "workspace.app.configure",
          { appId: "support", config: { inboundWebhookUrl: "not-a-url" } },
          400,
          /valid http\(s\) URL/,
        );
        // Same key in config and clearKeys
        await expectActionError(
          client,
          "workspace.app.configure",
          { appId: "support", config: { defaultSlaHours: "12" }, clearKeys: ["defaultSlaHours"] },
          400,
          /cannot be both updated and cleared/,
        );
        // Same key in secrets and clearKeys
        await expectActionError(
          client,
          "workspace.app.configure",
          { appId: "support", secrets: { webhookSecret: "sec" }, clearKeys: ["webhookSecret"] },
          400,
          /cannot be both updated and cleared/,
        );
      });
    },
  });

  registry.register({
    id: "T2-A2-04",
    tier: 2,
    area: "A2",
    features: ["F9", "A2"],
    requires: ["http", "db"],
    status: "M0/M1",
    title: "Idempotent Enable/Disable Suppresses Duplicate Outbox Events",
    async run(harness) {
      await harness.withWorkspace({}, async ({ organizationId, client, db }) => {
        const first = await client.action("workspace.app.enable", { appId: "crm" });
        assert.equal(first.enabled, true);
        const second = await client.action("workspace.app.enable", { appId: "crm" });
        assert.equal(second.enabled, true);

        const enabledCount = await db.countOutboxEvents(organizationId, "workspace.app.enabled");
        assert.equal(enabledCount, 1, "Repeated enable must not emit duplicate workspace.app.enabled event");

        await client.action("workspace.app.disable", { appId: "crm" });
        await client.action("workspace.app.disable", { appId: "crm" });
        const disabledCount = await db.countOutboxEvents(organizationId, "workspace.app.disabled");
        assert.equal(disabledCount, 1, "Repeated disable must not emit duplicate workspace.app.disabled event");
      });
    },
  });

  registry.register({
    id: "T2-A2-05",
    tier: 2,
    area: "A2",
    features: ["F9", "A2"],
    requires: ["http", "db"],
    status: "M0/M1",
    title: "Disable Preserves Config & Sealed Secrets; Zero Leakage in Receipts/Failures/Outbox",
    async run(harness) {
      await harness.withWorkspace({}, async ({ organizationId, client, db }) => {
        const secretValue = `whsec-preserve-${randomUUID()}`;
        harness.secretRegistry.add("preserve_secret", secretValue);
        await client.action("workspace.app.enable", { appId: "support" });
        await client.action("workspace.app.configure", {
          appId: "support",
          config: { defaultSlaHours: "8" },
          secrets: { webhookSecret: secretValue },
        });

        await client.action("workspace.app.disable", { appId: "support" });
        const reenabled = await client.action("workspace.app.enable", { appId: "support" });
        assert.equal(reenabled.config.defaultSlaHours, "8");
        assert.deepEqual(reenabled.secretKeys, ["webhookSecret"]);

        const row = await db.getWorkspaceAppRow(organizationId, "support");
        assert.ok(row.encrypted_secrets);
        assert.equal(row.encrypted_secrets.includes(secretValue), false);

        const leaks = await db.findSecretLeakInCoreTables(secretValue);
        assert.deepEqual(leaks, [], `Secret leaked in core tables: ${leaks.join(", ")}`);
      });
    },
  });
}
