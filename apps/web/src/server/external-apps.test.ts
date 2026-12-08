import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import {
  DEFAULT_AGENT_AUTONOMY_POLICY,
  ExternalAppCatalogState,
  ExternalAppDeliveryView,
  ExternalAppInspectResult,
  ExternalAppInstallResult,
  ExternalAppRotateSecretResult,
  ExternalAppView,
  ProjectRecord,
  resolveExternalAppBaseUrl,
  SearchMemoryEntriesResult,
  TaskRecord,
  WorkspaceApprovalPage,
} from "@owneverything/contracts";
import {
  actionReceipts,
  coreSchema,
  managedAgents,
  runCredentials,
  setWorkspaceAppEnabled,
} from "@owneverything/core";
import { corePlugins, handleExternalApps } from "@owneverything/host/server";
import { handleMcpHttpRequest, type McpWorkspace } from "@owneverything/mcp";
import { serverPlugin as crm } from "@owneverything/mod-crm/server";
import { createMemoryServerPlugin } from "@owneverything/mod-memory/server";
import { serverPlugin as projects } from "@owneverything/mod-projects/server";
import { createRemotePluginsServerPlugin } from "@owneverything/mod-remote-plugins/server";
import {
  externalAppDeliveries,
  externalApps,
} from "@owneverything/mod-remote-plugins/schema";
import {
  call,
  createMember,
  createTestPlatform,
  expectActionError,
  skipWithoutDatabase,
  type TestPlatform,
} from "@owneverything/testing";
import {
  createReferenceExternalAppServer,
  loadDefaultManifest,
} from "../../../../examples/reference-external-app/server.mjs";
import { rolePermissions } from "./role-permissions.ts";

const { skip } = skipWithoutDatabase();
let t: TestPlatform;
let mcpServer: Server;
let mcpGatewayUrl = "";
let currentOrg = "";
const baseURL = "https://workspace.example.test";

const mcpWorkspace = (organizationId: string): McpWorkspace => ({
  config: { organizationId, baseURL },
  platform: {
    actions: t.platform.actions,
    runtime: t.platform.runtime,
    db: t.platform.db,
  },
});

before(async () => {
  if (skip) return;
  mcpServer = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === "string") headers.set(k, v);
    }
    const response = await handleMcpHttpRequest(
      new Request(`${baseURL}${req.url}`, {
        method: req.method!,
        headers,
        body: Buffer.concat(chunks),
      }),
      mcpWorkspace(currentOrg),
      { audit: () => {} },
    );
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise<void>((resolve) => mcpServer.listen(0, "127.0.0.1", resolve));
  const address = mcpServer.address() as { port: number };
  mcpGatewayUrl = `http://127.0.0.1:${address.port}/api/mcp`;

  t = await createTestPlatform({
    plugins: [
      ...corePlugins,
      crm,
      projects,
      createMemoryServerPlugin({ rolePermissions }),
      createRemotePluginsServerPlugin({
        rolePermissions,
        externalAppGatewayUrl: mcpGatewayUrl,
        encryptionKey: randomBytes(32).toString("base64"),
      }),
    ],
  });
});

after(async () => {
  if (mcpServer) {
    mcpServer.closeAllConnections?.();
    await new Promise<void>((resolve) => mcpServer.close(() => resolve()));
  }
  await t?.close();
});

test(
  "workspace.externalApp.list returns supported: false when ExternalAppPort is absent",
  skipWithoutDatabase(),
  async () => {
    const fixture = await createTestPlatform({ plugins: [...corePlugins, crm] });
    try {
      const owner = await createMember(
        fixture.platform,
        fixture.organizationId,
        "owner",
        { rolePermissions },
      );
      const state = ExternalAppCatalogState.parse(
        await fixture.platform.runtime.execute(
          "workspace.externalApp.list",
          {},
          owner.principal,
        ),
      );
      assert.deepEqual(state, { supported: false, apps: [] });
    } finally {
      await fixture.close();
    }
  },
);

test(
  "F22 end-to-end: manifest fetch, SSRF block, 1-click install, zero secret leaks, signed webhook, MCP callback, approvals, and kill-switch",
  skipWithoutDatabase(),
  async () => {
    const org = `ext-apps-${randomUUID()}`;
    currentOrg = org;
    const owner = await createMember(t.platform, org, "owner", { rolePermissions });
    const editor = await createMember(t.platform, org, "editor", { rolePermissions });
    const executeOwner = call(t.platform, owner.principal);
    const executeEditor = call(t.platform, editor.principal);

    let callbackResolve: ((v: unknown) => void) | undefined;
    let callbackPromise = new Promise((resolve) => {
      callbackResolve = resolve;
    });
    const refApp = createReferenceExternalAppServer({
      onCallback: (result: unknown) => callbackResolve?.(result),
    });
    const refBaseUrl = await refApp.start(0);

    try {
      // 1. Initial list shows supported: true, apps: [].
      const initial = ExternalAppCatalogState.parse(
        await executeOwner("workspace.externalApp.list", {}),
      );
      assert.deepEqual(initial, { supported: true, apps: [] });

      // Non-owner cannot list or install.
      await expectActionError(
        executeEditor("workspace.externalApp.list", {}),
        "FORBIDDEN",
      );

      // 2. Host non-tx route enforces RBAC, origin, and SSRF protection.
      const hostWorkspace = {
        config: { organizationId: org, baseURL },
        platform: t.platform,
        principal: async (headers: Headers) =>
          headers.get("x-test-role") === "editor"
            ? editor.principal
            : owner.principal,
      } as unknown as Parameters<typeof handleExternalApps>[1];

      const ssrfFetchRes = await handleExternalApps(
        new Request(`${baseURL}/api/external-apps`, {
          method: "POST",
          headers: {
            origin: baseURL,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            op: "fetchManifest",
            url: "http://169.254.169.254/latest/meta-data",
          }),
        }),
        hostWorkspace,
      );
      assert.equal(ssrfFetchRes.status, 400);

      const editorRouteRes = await handleExternalApps(
        new Request(`${baseURL}/api/external-apps`, {
          method: "POST",
          headers: {
            origin: baseURL,
            "content-type": "application/json",
            "x-test-role": "editor",
          },
          body: JSON.stringify({
            op: "fetchManifest",
            url: `${refBaseUrl}/app.json`,
          }),
        }),
        hostWorkspace,
      );
      assert.equal(editorRouteRes.status, 403);

      // 3. Valid fetchManifest from live reference app returns manifest + capability inspection.
      const fetchRes = await handleExternalApps(
        new Request(`${baseURL}/api/external-apps`, {
          method: "POST",
          headers: {
            origin: baseURL,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            op: "fetchManifest",
            url: `${refBaseUrl}/app.json`,
          }),
        }),
        hostWorkspace,
      );
      assert.equal(fetchRes.status, 200);
      const { result: rawInspected } = (await fetchRes.json()) as {
        result: unknown;
      };
      const inspected = ExternalAppInspectResult.parse(rawInspected);
      assert.equal(inspected.manifest.id, "reference-external-app");
      assert.equal(resolveExternalAppBaseUrl(inspected.manifest), refBaseUrl);

      // 4. install preValidate blocks SSRF baseUrl and protocol-relative healthPath/webhookPath before transaction.
      await expectActionError(
        executeOwner("workspace.externalApp.install", {
          manifest: {
            ...inspected.manifest,
            id: "ssrf-app",
            baseUrl: "http://169.254.169.254",
          },
        }),
        "INVALID_INPUT",
        /baseUrl/i,
      );

      for (const badPaths of [
        { webhookPath: "//evil.example/steal" },
        { healthPath: "//169.254.169.254/latest/meta-data" },
        { webhookPath: "/\\evil.example/steal" },
      ]) {
        const inspectProtoRes = await handleExternalApps(
          new Request(`${baseURL}/api/external-apps`, {
            method: "POST",
            headers: {
              origin: baseURL,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              op: "inspectManifest",
              manifest: {
                ...inspected.manifest,
                id: "proto-relative-app",
                ...badPaths,
              },
            }),
          }),
          hostWorkspace,
        );
        assert.equal(inspectProtoRes.status, 400);

        await expectActionError(
          executeOwner("workspace.externalApp.install", {
            manifest: {
              ...inspected.manifest,
              id: "proto-relative-app",
              ...badPaths,
            },
          }),
          "INVALID_INPUT",
        );
      }

      // 5. 1-click install auto-enables remote-plugins and returns one-time webhookSecret.
      const setupSecret = `ext-api-secret-${randomUUID()}`;
      const installKey = `install-ref-${randomUUID()}`;
      const installed = ExternalAppInstallResult.parse(
        await t.platform.runtime.execute(
          "workspace.externalApp.install",
          {
            manifest: {
              ...inspected.manifest,
              subscribes: ["crm.*", "memory.entry.created"],
            },
            manifestUrl: `${refBaseUrl}/app.json`,
            enabled: true,
            config: { notePrefix: "[RefE2E]" },
            secrets: { apiKey: setupSecret },
          },
          owner.principal,
          installKey,
        ),
      );
      assert.ok(installed.webhookSecret?.startsWith("whsec_"));
      assert.equal(installed.app.enabled, true);
      assert.equal(installed.app.hasWebhookSecret, true);
      assert.deepEqual(installed.app.secretKeys, ["apiKey"]);
      assert.equal(installed.mcpPath, "/api/mcp");

      // Verify remote-plugins is now enabled in workspace_apps.
      const [rpApp] = await t.platform.db
        .select({ enabled: coreSchema.workspaceApps.enabled })
        .from(coreSchema.workspaceApps)
        .where(
          and(
            eq(coreSchema.workspaceApps.organizationId, org),
            eq(coreSchema.workspaceApps.appId, "remote-plugins"),
          ),
        );
      assert.equal(rpApp?.enabled, true);

      // Verify zero plaintext secret leaks in action_receipts, remote_external_apps, or list view.
      const [receipt] = await t.platform.db
        .select()
        .from(actionReceipts)
        .where(
          and(
            eq(actionReceipts.organizationId, org),
            eq(actionReceipts.key, installKey),
          ),
        );
      const receiptJson = JSON.stringify(receipt?.result ?? {});
      assert.ok(!receiptJson.includes(installed.webhookSecret!));
      assert.ok(!receiptJson.includes(setupSecret));

      const [dbAppRow] = await t.platform.db
        .select()
        .from(externalApps)
        .where(
          and(
            eq(externalApps.organizationId, org),
            eq(externalApps.id, installed.app.id),
          ),
        );
      assert.ok(dbAppRow?.encryptedSecrets);
      assert.ok(!dbAppRow.encryptedSecrets.includes(installed.webhookSecret!));
      assert.ok(!dbAppRow.encryptedSecrets.includes(setupSecret));

      const listed = ExternalAppCatalogState.parse(
        await executeOwner("workspace.externalApp.list", {}),
      );
      assert.equal(listed.apps.length, 1);
      assert.ok(!JSON.stringify(listed).includes(installed.webhookSecret!));
      assert.ok(!JSON.stringify(listed).includes(setupSecret));

      // 6. Health check outside DB tx updates healthStatus to healthy.
      const healthRes = await handleExternalApps(
        new Request(`${baseURL}/api/external-apps`, {
          method: "POST",
          headers: { origin: baseURL, "content-type": "application/json" },
          body: JSON.stringify({ op: "testHealth", id: installed.app.id }),
        }),
        hostWorkspace,
      );
      assert.equal(healthRes.status, 200);
      const healthyView = ExternalAppView.parse(
        ((await healthRes.json()) as { result: unknown }).result,
      );
      assert.equal(healthyView.healthStatus, "healthy");

      // 7. Outbox event -> enqueue -> worker delivers signed webhook -> MCP callback creates MemoryEntry.
      refApp.setWebhookSecret(installed.webhookSecret!);
      await setWorkspaceAppEnabled(t.platform.db, org, "crm", true);
      await executeOwner("crm.company.create", { name: "Acme External Webhook" });

      await t.platform.events.drain();
      const workerRan = await t.platform.workers.runOnce(org);
      assert.ok(workerRan.some((r) => r.plugin === "remote-plugins" && r.id === "external-app-webhooks" && r.status === "ran"));

      const cbResult = (await callbackPromise) as { ok: boolean; result?: { tool?: string } };
      assert.equal(cbResult.ok, true);
      assert.equal(cbResult.result?.tool, "memory_entry_create");
      assert.equal(refApp.deliveries.length, 1);
      assert.equal(refApp.deliveries[0]!.eventHeader, "crm.company.changed");

      // Verify delivery row recorded and contains no runToken/webhookSecret.
      const deliveries = z.array(ExternalAppDeliveryView).parse(
        await executeOwner("workspace.externalApp.deliveries", {
          appId: installed.app.id,
        }),
      );
      assert.equal(deliveries.length, 1);
      assert.equal(deliveries[0]!.status, "delivered");
      assert.equal(deliveries[0]!.httpStatus, 202);
      assert.ok(!JSON.stringify(deliveries).includes("oe_run_"));
      assert.ok(!JSON.stringify(deliveries).includes(installed.webhookSecret!));

      // Verify MemoryEntry was created by external-app:<id> with createdRunId === deliveryId.
      const searchResult = SearchMemoryEntriesResult.parse(
        await executeOwner("memory.entry.search", { query: "Observed" }),
      );
      const createdByExt = searchResult.rows.find(
        (entry) => entry.createdById === installed.app.agentId,
      );
      assert.ok(createdByExt);
      assert.equal(createdByExt.createdRunId, deliveries[0]!.id);
      assert.equal(createdByExt.sourceKind, "external");

      // Self-loop guard: draining outbox after memory.entry.created authored by external-app must NOT enqueue a delivery back to itself!
      await t.platform.events.drain();
      const afterSelfLoopDeliveries = await t.platform.db
        .select()
        .from(externalAppDeliveries)
        .where(
          and(
            eq(externalAppDeliveries.organizationId, org),
            eq(externalAppDeliveries.appId, installed.app.id),
          ),
        );
      assert.equal(afterSelfLoopDeliveries.length, 1);

      // 8. Secret rotation invalidates old secret and signs subsequent delivery with new secret.
      const rotated = ExternalAppRotateSecretResult.parse(
        await executeOwner("workspace.externalApp.rotateWebhookSecret", {
          id: installed.app.id,
          expectedVersion: healthyView.rowVersion,
        }),
      );
      assert.ok(rotated.webhookSecret?.startsWith("whsec_"));
      assert.notEqual(rotated.webhookSecret, installed.webhookSecret);
      refApp.setWebhookSecret(rotated.webhookSecret!);

      // 9. Autonomy policy "approve" intercepts memory.entry.create over /api/mcp into Approvals Inbox.
      await executeOwner("workspace.externalApp.configure", {
        id: installed.app.id,
        expectedVersion: rotated.app.rowVersion,
        autonomyPolicy: {
          ...DEFAULT_AGENT_AUTONOMY_POLICY,
          actionOverrides: { "memory.entry.create": "approve" },
        },
      });
      callbackPromise = new Promise((resolve) => {
        callbackResolve = resolve;
      });
      await executeOwner("memory.entry.create", {
        kind: "fact",
        title: "Human trigger for external approval",
        body: "Triggers external app callback under approve policy.",
      });
      await t.platform.events.drain();
      await t.platform.workers.runOnce(org);
      const pendingCb = (await callbackPromise) as {
        ok: boolean;
        result?: { callResult?: { content?: { text?: string }[] } };
      };
      assert.equal(pendingCb.ok, true);
      const outcomeText = pendingCb.result?.callResult?.content?.[0]?.text ?? "{}";
      const pendingOutcome = JSON.parse(outcomeText) as {
        status?: string;
        approvalId?: string;
      };
      assert.equal(pendingOutcome.status, "pending_approval");
      assert.ok(pendingOutcome.approvalId);

      const approvalsPage = WorkspaceApprovalPage.parse(
        await executeOwner("workspace.approval.list", { status: "pending" }),
      );
      const targetApproval = approvalsPage.rows.find(
        (a) => a.id === pendingOutcome.approvalId,
      );
      assert.ok(targetApproval);
      await executeOwner("workspace.approval.approve", {
        id: targetApproval.id,
        expectedVersion: targetApproval.version,
      });

      // 10. Disabling "remote-plugins" in Catalog immediately blocks active oe_run_ token at /api/mcp (HTTP 401).
      const [latestDelivery] = await t.platform.db
        .select()
        .from(externalAppDeliveries)
        .where(
          and(
            eq(externalAppDeliveries.organizationId, org),
            eq(externalAppDeliveries.appId, installed.app.id),
          ),
        )
        .orderBy(desc(externalAppDeliveries.createdAt))
        .limit(1);
      assert.ok(latestDelivery);
      const deliveryPayload = refApp.deliveries.at(-1)!.payload as {
        runToken: string;
      };
      await executeOwner("workspace.app.disable", { appId: "remote-plugins" });
      const blockedMcp = await fetch(mcpGatewayUrl, {
        method: "POST",
        headers: {
          authorization: `Bearer ${deliveryPayload.runToken}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
          params: {},
        }),
      });
      assert.equal(blockedMcp.status, 401);

      // 11. Disable & remove external app disables managed agent and revokes run credentials.
      await executeOwner("workspace.app.enable", { appId: "remote-plugins" });
      const currentApp = ExternalAppCatalogState.parse(
        await executeOwner("workspace.externalApp.list", {}),
      ).apps[0]!;
      const disabledApp = ExternalAppView.parse(
        await executeOwner("workspace.externalApp.disable", {
          id: currentApp.id,
          expectedVersion: currentApp.rowVersion,
        }),
      );
      assert.equal(disabledApp.enabled, false);

      const [disabledAgent] = await t.platform.db
        .select({ enabled: managedAgents.enabled })
        .from(managedAgents)
        .where(
          and(
            eq(managedAgents.organizationId, org),
            eq(managedAgents.agentId, currentApp.agentId),
          ),
        );
      assert.equal(disabledAgent?.enabled, false);

      const [revokedCred] = await t.platform.db
        .select({ revokedAt: runCredentials.revokedAt })
        .from(runCredentials)
        .where(
          and(
            eq(runCredentials.organizationId, org),
            eq(runCredentials.runId, latestDelivery.id),
          ),
        );
      assert.ok(revokedCred?.revokedAt);

      await executeOwner("workspace.externalApp.remove", {
        id: disabledApp.id,
        expectedVersion: disabledApp.rowVersion,
      });
      const afterRemove = ExternalAppCatalogState.parse(
        await executeOwner("workspace.externalApp.list", {}),
      );
      assert.equal(afterRemove.apps.length, 0);
    } finally {
      await refApp.close();
    }
  },
);

test(
  "default reference-external-app manifest subscribes to projects.task.changed and delivers signed webhook -> /api/mcp callback on projects.task.create",
  skipWithoutDatabase(),
  async () => {
    const org = `ext-apps-default-${randomUUID()}`;
    currentOrg = org;
    const owner = await createMember(t.platform, org, "owner", {
      rolePermissions,
    });
    const executeOwner = call(t.platform, owner.principal);

    let callbackResolve: ((v: unknown) => void) | undefined;
    const callbackPromise = new Promise((resolve) => {
      callbackResolve = resolve;
    });
    const refApp = createReferenceExternalAppServer({
      onCallback: (result: unknown) => callbackResolve?.(result),
    });
    const refBaseUrl = await refApp.start(0);

    try {
      const defaultManifest = loadDefaultManifest();
      const subscribes = defaultManifest.subscribes;
      assert.ok(Array.isArray(subscribes));
      assert.ok(subscribes.includes("projects.task.changed"));
      assert.ok(!subscribes.includes("projects.task.created"));

      const installed = ExternalAppInstallResult.parse(
        await executeOwner("workspace.externalApp.install", {
          manifest: {
            ...defaultManifest,
            baseUrl: refBaseUrl,
          },
          manifestUrl: `${refBaseUrl}/app.json`,
          enabled: true,
        }),
      );
      assert.ok(installed.webhookSecret?.startsWith("whsec_"));
      refApp.setWebhookSecret(installed.webhookSecret!);

      await setWorkspaceAppEnabled(t.platform.db, org, "projects", true);
      const project = ProjectRecord.parse(
        await executeOwner("projects.project.create", {
          name: "Reference Webhook Project",
          ownerId: owner.userId,
        }),
      );
      TaskRecord.parse(
        await executeOwner("projects.task.create", {
          projectId: project.id,
          title: "Trigger reference app webhook",
          assigneeId: owner.userId,
        }),
      );

      await t.platform.events.drain();
      const workerRan = await t.platform.workers.runOnce(org);
      assert.ok(
        workerRan.some(
          (r) =>
            r.plugin === "remote-plugins" &&
            r.id === "external-app-webhooks" &&
            r.status === "ran",
        ),
      );

      const cbResult = (await callbackPromise) as {
        ok: boolean;
        result?: { tool?: string };
      };
      assert.equal(cbResult.ok, true);
      assert.equal(cbResult.result?.tool, "memory_entry_create");
      assert.equal(refApp.deliveries.length, 1);
      assert.equal(refApp.deliveries[0]!.eventHeader, "projects.task.changed");

      const searchResult = SearchMemoryEntriesResult.parse(
        await executeOwner("memory.entry.search", {
          query: "Observed projects.task.changed",
        }),
      );
      const createdByExt = searchResult.rows.find(
        (entry) =>
          entry.createdById === installed.app.agentId &&
          entry.title.includes("Observed projects.task.changed"),
      );
      assert.ok(createdByExt);
      assert.equal(createdByExt.sourceKind, "external");
    } finally {
      await refApp.close();
    }
  },
);
