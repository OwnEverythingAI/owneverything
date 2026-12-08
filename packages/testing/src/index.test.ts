import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { ActionError } from "@owneverything/core";
import { corePlugins } from "@owneverything/host/server";
import {
  agentPrincipal,
  assertDisposableDatabase,
  call,
  composePlatform,
  createMember,
  createTestPlatform,
  defaultRolePermissions,
  expectActionError,
  servicePrincipal,
  skipWithoutDatabase,
} from "./index.ts";

test("refuses databases whose name does not mark them disposable", () => {
  const previous = process.env["OWNEVERYTHING_ALLOW_TEST_DATABASE"];
  delete process.env["OWNEVERYTHING_ALLOW_TEST_DATABASE"];
  try {
    assertDisposableDatabase("postgres://u:p@localhost:5432/owneverything_test");
    assertDisposableDatabase("postgres://u:p@localhost/disposable_copy");
    assert.throws(
      () => assertDisposableDatabase("postgres://u:p@test-host/owneverything"),
      /Refusing to run tests against database "owneverything"/,
    );
    process.env["OWNEVERYTHING_ALLOW_TEST_DATABASE"] = "1";
    assertDisposableDatabase("postgres://u:p@localhost/owneverything");
  } finally {
    if (previous === undefined)
      delete process.env["OWNEVERYTHING_ALLOW_TEST_DATABASE"];
    else process.env["OWNEVERYTHING_ALLOW_TEST_DATABASE"] = previous;
  }
});

test("the default role map keeps team management with owners and service permissions away from people", () => {
  const roles = defaultRolePermissions([
    { permissions: ["team:manage", "team:accept", "member:read"] },
    { permissions: ["project:read", "project:write", "onboarding:run"] },
    { permissions: ["member:read"] },
  ]);
  assert.deepEqual(roles.owner, [
    "team:manage",
    "member:read",
    "project:read",
    "project:write",
  ]);
  assert.deepEqual(roles.editor, ["member:read", "project:read", "project:write"]);
  assert.deepEqual(roles.viewer, ["member:read", "project:read"]);

  const withAppManage = defaultRolePermissions([
    { permissions: ["app:manage", "member:read"] },
  ]);
  assert.ok(withAppManage.owner.includes("app:manage"));
  assert.ok(!withAppManage.editor.includes("app:manage"));
  assert.ok(!withAppManage.viewer.includes("app:manage"));

  const withConnections = defaultRolePermissions([
    { permissions: ["connection:read", "connection:manage"] },
  ]);
  assert.ok(withConnections.owner.includes("connection:read"));
  assert.ok(withConnections.owner.includes("connection:manage"));
  assert.ok(withConnections.editor.includes("connection:read"));
  assert.ok(withConnections.editor.includes("connection:manage"));
  assert.ok(withConnections.viewer.includes("connection:read"));
  assert.ok(!withConnections.viewer.includes("connection:manage"));
});

test("principal helpers and composition", async () => {
  assert.deepEqual(servicePrincipal("org", ["a:read"]).actor, {
    kind: "service",
    id: "test-service",
  });
  assert.deepEqual(agentPrincipal("org", [], "agent", "run-1").actor, {
    kind: "agent",
    id: "agent",
    runId: "run-1",
  });
  const platform = composePlatform(corePlugins);
  try {
    assert.ok(platform.actions.get("workspace.member.list"));
    await expectActionError(
      call(platform, servicePrincipal("org", []))("workspace.member.list", {}),
      "FORBIDDEN",
      /member:read/,
    );
  } finally {
    await platform.close();
  }
  await assert.rejects(
    expectActionError(Promise.reject(new Error("plain")), "NOT_FOUND"),
    /Expected an ActionError/,
  );
  await assert.rejects(
    expectActionError(
      Promise.reject(new ActionError("CONFLICT", "stale")),
      "NOT_FOUND",
    ),
  );
});

test(
  "creates a migrated platform with an isolated workspace and real members",
  skipWithoutDatabase(),
  async () => {
    const { platform, organizationId, close } = await createTestPlatform({
      plugins: corePlugins,
    });
    const other = await createTestPlatform({ plugins: corePlugins });
    try {
      assert.notEqual(organizationId, other.organizationId);
      const owner = await createMember(platform, organizationId, "owner", {
        name: "Example owner",
      });
      const viewer = await createMember(platform, organizationId, "viewer");
      assert.ok(owner.principal.permissions.includes("team:manage"));
      assert.ok(!viewer.principal.permissions.includes("team:manage"));
      const rows = z
        .array(z.object({ id: z.string(), name: z.string() }))
        .parse(await call(platform, viewer.principal)("workspace.member.list", {}));
      assert.deepEqual(
        rows.map((row) => row.id).sort(),
        [owner.userId, viewer.userId].sort(),
      );
      assert.deepEqual(
        await call(
          other.platform,
          servicePrincipal(other.organizationId, ["member:read"]),
        )("workspace.member.list", {}),
        [],
      );
    } finally {
      await other.close();
      await close();
    }
  },
);
