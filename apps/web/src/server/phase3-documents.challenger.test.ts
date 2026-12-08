import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { createAuth, type AuthConfig } from "@owneverything/core/auth";
import {
  corePlugins,
  handleAction,
  type Workspace,
} from "@owneverything/host/server";
import { serverPlugin as documents } from "@owneverything/mod-documents/server";
import {
  createMember,
  createTestPlatform,
  skipWithoutDatabase,
  type TestPlatform,
} from "@owneverything/testing";
import { rolePermissions } from "./role-permissions.ts";

const { skip } = skipWithoutDatabase();
let t: TestPlatform;

before(async () => {
  if (skip) return;
  t = await createTestPlatform({ plugins: [...corePlugins, documents] });
});

after(async () => {
  await t?.close();
});

test(
  "POST /api/actions rejects invalid JSON larger than 64 KiB with 413 rather than buffering 2 MiB and returning 400",
  { skip },
  async () => {
    const organizationId = randomUUID();
    const owner = await createMember(t.platform, organizationId, "owner", {
      name: "Owner",
      rolePermissions,
    });
    const config: AuthConfig = {
      mode: "local",
      baseURL: "http://127.0.0.1:3000",
      secret: "phase3-challenger-secret-".repeat(2),
      organizationId,
    };
    const auth = createAuth(t.platform.db, config);
    const ws: Workspace = {
      config,
      platform: t.platform as unknown as NonNullable<Workspace>["platform"],
      auth,
      rolePermissions,
      principal: async () => owner.principal,
    };

    const oversizedInvalidJson = `{invalid ${"x".repeat(70_000)}`;
    const res = await handleAction(
      new Request(`${config.baseURL}/api/actions`, {
        method: "POST",
        headers: {
          origin: config.baseURL,
          "content-type": "application/json",
        },
        body: oversizedInvalidJson,
      }),
      ws,
    );
    assert.equal(res.status, 413);
  },
);
