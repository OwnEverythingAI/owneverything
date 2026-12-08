import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { startReferenceExternalApp } from "../lib/mocks.mjs";
import { expectActionError, pollUntil, resolvePhase2Actions } from "./helpers.mjs";

export function registerTier2A12(registry) {
  registry.register({
    id: "T2-A12-01",
    tier: 2,
    area: "A12",
    features: ["F22", "A12"],
    requires: ["http"],
    status: "P2",
    title: "Installing Invalid app.json (Non-HTTP URL, Missing id/version, Duplicate Lists) Fails 400",
    async run(harness) {
      await harness.withWorkspace({}, async (ctx) => {
        const { client } = ctx;
        const actions = await resolvePhase2Actions(
          { ...ctx, harness },
          {
            installApp: {
              candidates: [
                "workspace.externalApp.install",
                "remote-plugins.app.install",
                "workspace.app.installExternal",
              ],
              description: "External app install",
            },
          },
        );
        await expectActionError(
          client,
          actions.installApp,
          {
            manifest: {
              id: "",
              name: "Bad",
              version: "not-semver",
              baseUrl: "ftp://invalid.local",
              subscribes: ["a.b", "a.b"],
              requestedActions: [],
            },
          },
          400,
        );
      });
    },
  });

  registry.register({
    id: "T2-A12-02",
    tier: 2,
    area: "A12",
    features: ["F22", "A12"],
    requires: ["http"],
    status: "P2",
    title: "Installing app.json Requesting Admin/Non-Agent-Callable Action Fails 400/403",
    async run(harness) {
      const refApp = await startReferenceExternalApp({
        id: `bad-perm-${randomUUID().slice(0, 6)}`,
        subscribes: ["projects.project.created"],
        requestedActions: ["workspace.app.enable", "team.member.update"],
      });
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

          // 1. workspace.externalApp.install marks admin/non-agent-callable capabilities unavailable & strips them from oe_run_
          const installed = await client.action(actions.installApp, {
            manifest: refApp.getManifest(),
            webhookSecret: refApp.webhookSecret,
          });
          assert.equal(installed.app.capabilities.length, 2);
          assert.ok(
            installed.app.capabilities.every((c) => c.available === false),
            "Admin capabilities must be marked unavailable",
          );

          await client.action("projects.project.create", { name: "Strip Admin Caps Project" });
          const delivery = await pollUntil(() => refApp.receivedEvents[0], {
            label: "webhook delivered with admin capabilities stripped",
          });
          assert.deepEqual(delivery.event.allowedActions, []);
          assert.ok(delivery.event.runToken?.startsWith("oe_run_"));

          const mcp = ctx.createMcpClient(delivery.event.runToken);
          await mcp.initialize();
          const tools = await mcp.listTools();
          assert.deepEqual(tools, []);

          const enableCall = await mcp.callToolRaw("workspace.app.enable", {
            retryKey: randomUUID(),
            input: { appId: "crm" },
          });
          assert.ok(enableCall.error || enableCall.result?.isError);
          const memberCall = await mcp.callToolRaw("team.member.update", {
            retryKey: randomUUID(),
            input: { id: randomUUID(), role: "owner", expectedVersion: 1 },
          });
          assert.ok(memberCall.error || memberCall.result?.isError);

          // 2. remote-plugins.plugin.register strictly rejects non-agent-invocable actions with 400
          await client.action("workspace.app.enable", { appId: "remote-plugins" });
          await expectActionError(
            client,
            "remote-plugins.plugin.register",
            {
              expectedVersion: null,
              manifest: {
                name: `bad-plug-${randomUUID().slice(0, 6)}`,
                version: "0.5.0",
                protocolVersion: 1,
                description: "Admin action test",
                capabilities: { actions: ["workspace.app.enable"], events: [] },
                commands: [
                  {
                    name: "run",
                    description: "Run",
                    input: { type: "object" },
                    result: { type: "object" },
                  },
                ],
                runtime: { kind: "artifact", sha256: "a".repeat(64) },
              },
            },
            400,
          );
        });
      } finally {
        await refApp.close();
      }
    },
  });

  registry.register({
    id: "T2-A12-03",
    tier: 2,
    area: "A12",
    features: ["F22", "A12"],
    requires: ["http"],
    status: "P2",
    title: "External App Calling Undeclared Action Outside requestedActions via /api/mcp Fails 403/Error",
    async run(harness) {
      const refApp = await startReferenceExternalApp({
        id: `undecl-${randomUUID().slice(0, 6)}`,
        subscribes: ["projects.project.created"],
        requestedActions: ["memory.entry.search"],
      });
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
          await client.action(actions.installApp, {
            manifest: refApp.getManifest(),
            webhookSecret: refApp.webhookSecret,
          });
          await client.action("projects.project.create", { name: "Scope Check Project" });
          const delivery = await pollUntil(() => refApp.receivedEvents[0], {
            label: "webhook delivered scoped runToken",
          });
          assert.ok(delivery.event.runToken?.startsWith("oe_run_"));

          const mcp = ctx.createMcpClient(delivery.event.runToken);
          await mcp.initialize();
          const tools = await mcp.listTools();
          assert.ok(
            tools.some((t) => t.name === "memory_entry_search"),
            "Declared memory_entry_search must be exposed",
          );
          assert.equal(tools.some((t) => t.name === "documents_document_list"), false);
          assert.equal(tools.some((t) => t.name === "memory_entry_create"), false);

          const docRes = await mcp.callToolRaw("documents.document.list", { spaceId: randomUUID() });
          assert.ok(docRes.error || docRes.result?.isError);
          const createRes = await mcp.callToolRaw("memory.entry.create", {
            retryKey: randomUUID(),
            input: { kind: "fact", title: "Undeclared", body: "Should fail" },
          });
          assert.ok(createRes.error || createRes.result?.isError);
        });
      } finally {
        await refApp.close();
      }
    },
  });

  registry.register({
    id: "T2-A12-04",
    tier: 2,
    area: "A12",
    features: ["F10", "F22", "A12"],
    requires: ["http"],
    status: "P2",
    title: "Disabling Installed External App Immediately Stops Outbound Webhooks & Inbound MCP Calls",
    async run(harness) {
      const refApp = await startReferenceExternalApp({
        id: `disable-ext-${randomUUID().slice(0, 6)}`,
        subscribes: ["projects.project.created"],
        requestedActions: ["memory.entry.search"],
      });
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
              disableExtApp: {
                candidates: ["workspace.externalApp.disable"],
                description: "Disable external app",
              },
            },
          );
          const installed = await client.action(actions.installApp, {
            manifest: refApp.getManifest(),
            webhookSecret: refApp.webhookSecret,
          });
          assert.ok(installed.app?.id);

          // Trigger 1st event to capture active oe_run_ token
          await client.action("projects.project.create", { name: "Before Disable" });
          const delivery = await pollUntil(() => refApp.receivedEvents[0], {
            label: "initial external app webhook delivered",
          });
          const runToken = delivery.event.runToken;
          assert.ok(runToken?.startsWith("oe_run_"));

          const mcp = ctx.createMcpClient(runToken);
          await mcp.initialize();
          const toolsBefore = await mcp.listTools();
          assert.ok(toolsBefore.some((t) => t.name === "memory_entry_search"));

          // Disable external app
          await client.action(actions.disableExtApp, {
            id: installed.app.id,
            expectedVersion: installed.app.rowVersion,
          });

          // Subsequent event must not be delivered
          await client.action("projects.project.create", { name: "After Disable" });
          await new Promise((r) => setTimeout(r, 700));
          assert.equal(refApp.receivedEvents.length, 1, "Disabled external app must not receive new webhooks");

          // Captured runToken must be rejected with 401
          const mcpRes = await mcp.rawPost({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
          assert.equal(mcpRes.status, 401);
        });
      } finally {
        await refApp.close();
      }
    },
  });

  registry.register({
    id: "T2-A12-05",
    tier: 2,
    area: "A12",
    features: ["F22", "A12"],
    requires: ["http"],
    status: "P2",
    title: "Tampered HMAC-SHA256 Signature or Mismatched Secret Rejected on OwnEverything Outbound Webhook Delivery",
    async run(harness) {
      const refApp = await startReferenceExternalApp({
        id: `hmac-rej-${randomUUID().slice(0, 6)}`,
        subscribes: ["projects.project.created"],
      });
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

          // Register external app in OwnEverything with a mismatched webhookSecret
          const mismatchedSecret = `whsec_wrong_secret_${randomUUID()}`;
          harness.secretRegistry.add("mismatched_ext_wh_secret", mismatchedSecret);
          await client.action(actions.installApp, {
            manifest: refApp.getManifest(),
            webhookSecret: mismatchedSecret,
          });

          await client.action("projects.project.create", { name: "HMAC Mismatch Project" });

          // OwnEverything's outbound delivery must hit refApp and fail HMAC verification (401)
          await pollUntil(
            () => refApp.rejectedEvents.some((r) => r.reason === "invalid_signature"),
            { label: "OwnEverything outbound webhook rejected by refApp due to HMAC secret mismatch" },
          );
          assert.equal(refApp.receivedEvents.length, 0, "Mismatched HMAC signature must never be accepted");

          // Also verify stale timestamp rejection on receiver
          const stale = await fetch(`${refApp.baseUrl}/webhooks/events`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-owneverything-timestamp": String(Math.floor(Date.now() / 1000) - 3600),
              "x-owneverything-signature": "sha256=" + "a".repeat(64),
            },
            body: JSON.stringify({ type: "projects.project.created", payload: { id: randomUUID() } }),
          });
          assert.equal(stale.status, 401);
        });
      } finally {
        await refApp.close();
      }
    },
  });
}
