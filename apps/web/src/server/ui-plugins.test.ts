import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { UiPluginView } from "@owneverything/contracts";
import {
  workspaceUiPluginRevisionEvents,
  workspaceUiPlugins,
  type Principal,
} from "@owneverything/core";
import { user } from "@owneverything/core/auth";
import { setMembership } from "@owneverything/core/auth/admin";
import {
  handleUiPluginAction,
  handleUiPluginFrame,
  resetUiPluginRateLimitsForTests,
} from "@owneverything/host/server";
import { loadUiPluginFolder } from "@owneverything/host/cli";
import { handleMcpHttpRequest } from "@owneverything/mcp";
import { createPlatform } from "./platform.ts";
import { rolePermissions } from "./role-permissions.ts";

const DATABASE_URL = process.env["DATABASE_URL"];

test(
  "Web platform integration: cross-project UI plugin scoping, MCP 256 KiB authoring allowlist, and Daily Pulse end-to-end",
  { skip: !DATABASE_URL },
  async () => {
    resetUiPluginRateLimitsForTests();
    const platform = createPlatform(DATABASE_URL!);
    const orgId = `org-web-ui-${randomUUID()}`;
    const ownerId = `owner-${randomUUID()}`;
    const now = new Date();
    try {
      await platform.migrate();
      await platform.db.insert(user).values({
        id: ownerId,
        name: "Web Owner",
        email: `${ownerId}@example.test`,
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      });
      await setMembership(platform.db, orgId, ownerId, "owner");

      const ownerPrincipal: Principal = {
        organizationId: orgId,
        actor: { kind: "user", id: ownerId },
        permissions: rolePermissions.owner,
      };
      // Seed two projects (Project A granted, Project B forbidden) and a task in each.
      const projA = (await platform.runtime.execute(
        "projects.project.create",
        { name: "Allowed Project", key: "ALW" },
        ownerPrincipal,
        `pa-${orgId}`,
      )) as { id: string };
      const projB = (await platform.runtime.execute(
        "projects.project.create",
        { name: "Secret Project", key: "SEC" },
        ownerPrincipal,
        `pb-${orgId}`,
      )) as { id: string };
      const taskA = (await platform.runtime.execute(
        "projects.task.create",
        { projectId: projA.id, title: "Visible Task" },
        ownerPrincipal,
        `ta-${orgId}`,
      )) as { id: string; version: number };
      const taskB = (await platform.runtime.execute(
        "projects.task.create",
        { projectId: projB.id, title: "Hidden Task" },
        ownerPrincipal,
        `tb-${orgId}`,
      )) as { id: string; version: number };

      // Create & approve a project-scoped UI plugin bound ONLY to projA.
      const created = UiPluginView.parse(
        await platform.runtime.execute(
          "workspace.uiPlugin.create",
          {
            slug: "proj-a-only",
            name: "Project A Board",
            capabilities: {
              actions: [
                { action: "projects.project.list", projectIds: [projA.id] },
                { action: "projects.task.list", projectIds: [projA.id] },
                { action: "projects.task.get", projectIds: [projA.id] },
                { action: "projects.task.update", projectIds: [projA.id] },
              ],
            },
            jsBody: "console.log('projA');",
          },
          ownerPrincipal,
          `create-pa-${orgId}`,
        ),
      );
      const revId = created.latestDraftRevision!.id;
      await platform.runtime.execute(
        "workspace.uiPlugin.revision.approve",
        {
          pluginId: created.id,
          revisionId: revId,
          expectedVersion: created.version,
          contentSha256: created.latestDraftRevision!.contentSha256,
          enable: true,
        },
        ownerPrincipal,
        `approve-pa-${orgId}`,
      );

      const mockWorkspace = {
        config: {
          mode: "local" as const,
          baseURL: "http://127.0.0.1:3000",
          secret: "test-secret-not-for-production-".repeat(2),
          organizationId: orgId,
        },
        platform,
        rolePermissions,
        principal: async () => ownerPrincipal,
      };

      const callBridge = (action: string, input: unknown, idempotencyKey?: string) =>
        handleUiPluginAction(
          new Request(
            `http://127.0.0.1:3000/api/ui-plugins/${created.id}/actions`,
            {
              method: "POST",
              headers: {
                "content-type": "application/json",
                origin: "http://127.0.0.1:3000",
                cookie: "session=owner",
              },
              body: JSON.stringify({
                revisionId: revId,
                action,
                input,
                ...(idempotencyKey ? { idempotencyKey } : {}),
              }),
            },
          ),
          mockWorkspace as never,
          { pluginId: created.id },
        );

      // Listing projects returns ONLY projA.
      const projListRes = await callBridge("projects.project.list", {});
      assert.equal(projListRes.status, 200);
      const projListBody = (await projListRes.json()) as {
        result: Array<{ id: string }>;
      };
      assert.deepEqual(
        projListBody.result.map((p) => p.id),
        [projA.id],
      );

      // Listing tasks for projA succeeds; listing for projB or without projectId is 403.
      assert.equal(
        (await callBridge("projects.task.list", { projectId: projA.id })).status,
        200,
      );
      assert.equal(
        (await callBridge("projects.task.list", { projectId: projB.id })).status,
        403,
      );
      assert.equal(
        (await callBridge("projects.task.list", {})).status,
        403,
      );

      // Getting/updating taskA succeeds; getting/updating taskB is 403.
      assert.equal(
        (await callBridge("projects.task.get", { id: taskA.id })).status,
        200,
      );
      assert.equal(
        (await callBridge("projects.task.get", { id: taskB.id })).status,
        403,
      );
      assert.equal(
        (
          await callBridge(
            "projects.task.update",
            { id: taskB.id, expectedVersion: taskB.version, title: "Hijack" },
            "hijack-b",
          )
        ).status,
        403,
      );
      assert.equal(
        (
          await callBridge(
            "projects.task.update",
            { id: taskA.id, expectedVersion: taskA.version, title: "Updated A" },
            "update-a",
          )
        ).status,
        200,
      );

      // MCP HTTP transport accepts > 64 KiB (up to 384 KiB) for workspace.uiPlugin.create via Personal AI token.
      const issued = (await platform.runtime.execute(
        "workspace.personalToken.issue",
        { name: "MCP UI Plugin Author" },
        ownerPrincipal,
        `tok-${orgId}`,
      )) as { secret: string };

      const largeJs = `// ${"x".repeat(90_000)}\nconsole.log("large-mcp-ok");`;
      const mcpRes = await handleMcpHttpRequest(
        new Request("http://127.0.0.1:3000/api/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${issued.secret}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "actions_run",
              arguments: {
                action: "workspace.uiPlugin.create",
                input: {
                  slug: "large-mcp-plugin",
                  name: "Large MCP Plugin",
                  capabilities: { actions: [] },
                  jsBody: largeJs,
                },
                retryKey: `mcp-large-${orgId}`,
              },
            },
          }),
        }),
        mockWorkspace as never,
      );
      assert.equal(
        mcpRes.status,
        200,
        "MCP HTTP must accept > 64 KiB UI plugin authoring payloads",
      );
      const mcpBody = await mcpRes.text();
      assert.ok(
        mcpBody.includes("large-mcp-plugin"),
        `Expected MCP response to include large-mcp-plugin, got: ${mcpBody}`,
      );
      const createdViaMcp = UiPluginView.parse(
        await platform.runtime.execute(
          "workspace.uiPlugin.get",
          { slug: "large-mcp-plugin", includeSource: false },
          ownerPrincipal,
        ),
      );
      assert.equal(createdViaMcp.slug, "large-mcp-plugin");

      // Ordinary MCP action > 64 KiB remains capped with 413.
      const ordinaryMcpRes = await handleMcpHttpRequest(
        new Request("http://127.0.0.1:3000/api/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${issued.secret}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: {
              name: "actions_run",
              arguments: {
                action: "projects.task.create",
                input: { projectId: projA.id, title: "Big", description: "y".repeat(90_000) },
                retryKey: `mcp-ord-${orgId}`,
              },
            },
          }),
        }),
        mockWorkspace as never,
      );
      assert.equal(ordinaryMcpRes.status, 413);

      // Verify Daily Pulse example renders cleanly through handleUiPluginFrame.
      const repoRoot = path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        "../../../..",
      );
      const dailyPulse = loadUiPluginFolder(
        path.join(repoRoot, "examples/ui-plugins/daily-pulse"),
      );
      const dpPlugin = UiPluginView.parse(
        await platform.runtime.execute(
          "workspace.uiPlugin.create",
          {
            slug: dailyPulse.manifest.slug,
            name: dailyPulse.manifest.name,
            description: dailyPulse.manifest.description,
            icon: dailyPulse.manifest.icon,
            capabilities: dailyPulse.manifest.capabilities,
            cssBody: dailyPulse.cssBody,
            jsBody: dailyPulse.jsBody,
          },
          ownerPrincipal,
          `dp-create-${orgId}`,
        ),
      );
      const frameRes = await handleUiPluginFrame(
        new Request(
          `http://127.0.0.1:3000/api/ui-plugins/${dpPlugin.id}/revisions/${dpPlugin.latestDraftRevision!.id}/frame?preview=synthetic`,
          {
            headers: {
              cookie: "session=owner",
              "sec-fetch-site": "same-origin",
            },
          },
        ),
        mockWorkspace as never,
        {
          pluginId: dpPlugin.id,
          revisionId: dpPlugin.latestDraftRevision!.id,
        },
      );
      assert.equal(frameRes.status, 200);
      const frameHtml = await frameRes.text();
      assert.ok(frameHtml.includes("Daily Pulse"));
    } finally {
      await platform.db
        .update(workspaceUiPlugins)
        .set({ activeRevisionId: null })
        .where(eq(workspaceUiPlugins.organizationId, orgId));
      await platform.db
        .delete(workspaceUiPlugins)
        .where(eq(workspaceUiPlugins.organizationId, orgId));
      await platform.db
        .delete(workspaceUiPluginRevisionEvents)
        .where(eq(workspaceUiPluginRevisionEvents.organizationId, orgId));
      await platform.close();
    }
  },
);
