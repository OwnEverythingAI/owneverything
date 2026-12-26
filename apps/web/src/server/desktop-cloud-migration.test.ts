import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { test } from "node:test";
import {
  createAuth,
  requirePrincipal,
  type AuthConfig,
} from "@owneverything/core/auth";
import {
  completeWorkspaceSetup,
  workspaceSetupCode,
} from "@owneverything/core/auth/setup";
import { corePlugins, handleAction } from "@owneverything/host/server";
import {
  createTestPlatform,
  skipWithoutDatabase,
} from "@owneverything/testing";
import { migrateLocalToCloud } from "../../../desktop/sidecar/cloud-migration.ts";
import { rolePermissions } from "./role-permissions.ts";

test(
  "Desktop pairs after an import using the workspace sign-in and action handlers",
  skipWithoutDatabase(),
  async () => {
    const { platform, organizationId, close } = await createTestPlatform({
      plugins: corePlugins,
    });
    try {
      // Stand in for the restored workspace. Exercise the real session, membership,
      // mutation retry key and one-time secret response across the HTTP boundary.
      const config: AuthConfig = {
        mode: "local",
        baseURL: "http://127.0.0.1:3011",
        secret: randomUUID(),
        organizationId,
      };
      const ownerEmail = `${randomUUID()}@example.test`;
      const ownerPassword = randomUUID();
      await completeWorkspaceSetup(platform.db, config, {
        code: workspaceSetupCode(config),
        name: "Local Owner",
        email: ownerEmail,
        password: ownerPassword,
      });
      const auth = createAuth(platform.db, config);
      const workspace = {
        config,
        platform,
        auth,
        principal: (headers: Headers) =>
          requirePrincipal(
            platform.db,
            auth,
            organizationId,
            headers,
            rolePermissions,
          ),
      };
      const workspaceId = "ws_desktop_test";
      const importId = `imp_${randomUUID()}`;
      const result = await migrateLocalToCloud(
        {
          workspaceId,
          ownerEmail,
          ownerPassword,
          cloudApiUrl: "http://127.0.0.1:3010",
          cloudAuthToken: "test-only",
          databaseUrl: "postgres://unused:unused@localhost/unused",
          sourceKeys: {
            agentEncryptionKey: randomUUID(),
            authSecret: randomUUID(),
          },
        },
        {
          stopLocalRuntime: async () => {},
          runCommand: async ({ args, stdin }) => {
            if (args.includes("-f") && !stdin)
              await writeFile(args[args.indexOf("-f") + 1]!, "test-dump");
            return { code: 0, stdout: stdin ? "ready" : "", stderr: "" };
          },
          remapFn: async () => ({
            sourceOrganizationId: "local",
            targetOrganizationId: organizationId,
            tablesUpdated: [],
            rowsRemapped: {},
            secretsReencrypted: {},
          }),
          fetchFn: async (url, init) => {
            const request = new Request(url, init);
            const path = new URL(request.url).pathname;
            if (path.endsWith("/import/prepare")) {
              return Response.json({
                importId,
                targetOrganizationId: organizationId,
                targetEncryptionKeys: { agentEncryptionKey: randomUUID() },
              });
            }
            if (path.endsWith("/import")) {
              return Response.json({
                ok: true,
                workspaceId,
                organizationId,
                workspaceUrl: config.baseURL,
              });
            }
            if (path === "/api/auth/sign-in/email") {
              request.headers.set("x-real-ip", "198.18.1.17");
              return auth.handler(request);
            }
            if (path === "/api/actions")
              return handleAction(request, workspace);
            throw new Error("Unexpected request");
          },
        },
      );
      assert.equal(result.pairingRequired, false);
      assert.match(result.personalToken, /^oe_user_/);
    } finally {
      await close();
    }
  },
);
