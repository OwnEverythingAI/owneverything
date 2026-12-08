import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { coreSchema } from "@owneverything/core";
import { createAuth, requirePrincipal, type AuthConfig } from "@owneverything/core/auth";
import { setMembership } from "@owneverything/core/auth/admin";
import { workspaceSetupAvailable, workspaceSetupCode } from "@owneverything/core/auth/setup";
import { handleSetup } from "@owneverything/host/server";
import { createPlatform } from "./platform.ts";
import { rolePermissions } from "./workspace.ts";

const url = process.env["DATABASE_URL"];
const origin = "http://localhost:3000";
const password = "Setup-test-password-9284";
const policy = (): AuthConfig => ({
  mode: "local", baseURL: origin, secret: "setup-test-secret-".repeat(4),
  organizationId: `setup-${randomUUID()}`,
});
const body = (config: AuthConfig) => ({
  code: workspaceSetupCode(config), name: "First owner",
  email: `${randomUUID()}@example.test`, password,
});
function request(input: unknown, requestOrigin = origin) {
  return new Request(`${origin}/api/setup`, {
    method: "POST", headers: { origin: requestOrigin, "content-type": "application/json" },
    body: JSON.stringify(input),
  });
}
function workspace(platform: ReturnType<typeof createPlatform>, config: AuthConfig) {
  const auth = createAuth(platform.db, config);
  return {
    platform, config, auth,
    principal: (headers: Headers) => requirePrincipal(platform.db, auth, config.organizationId, headers, rolePermissions),
  };
}

test("first-owner setup validates the boundary, creates a working owner, and remains closed after revocation/restart", { skip: !url }, async () => {
  const platform = createPlatform(url!);
  const config = policy();
  const current = workspace(platform, config);
  const input = body(config);
  try {
    await platform.migrate();
    assert.equal(await workspaceSetupAvailable(platform.db, config), true);
    assert.equal((await handleSetup(request(input), null)).status, 404);
    assert.equal((await handleSetup(request(input, "https://untrusted.example"), current)).status, 403);
    assert.equal((await handleSetup(request({ ...input, code: "0".repeat(64) }), current)).status, 403);
    assert.equal((await handleSetup(request({ ...input, code: "short" }), current)).status, 400);
    assert.equal((await handleSetup(request({ ...input, password: "short" }), current)).status, 400);
    assert.equal((await handleSetup(request({ ...input, role: "owner" }), current)).status, 400);
    assert.equal((await handleSetup(request({ ...input, name: "x".repeat(5000) }), current)).status, 413);
    assert.equal(await workspaceSetupAvailable(platform.db, config), true);
    assert.equal((await platform.db.select().from(coreSchema.user).where(eq(coreSchema.user.email, input.email))).length, 0);

    const response = await handleSetup(request(input), current);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("set-cookie"), null);
    assert.deepEqual(await response.json(), { complete: true });
    const [member] = await platform.db.select().from(coreSchema.memberships)
      .where(eq(coreSchema.memberships.organizationId, config.organizationId));
    assert.equal(member?.role, "owner");
    assert.equal(await workspaceSetupAvailable(platform.db, config), false);
    // Credentials created by setup work through the ordinary auth endpoint and role map.
    const login = await current.auth.handler(new Request(`${origin}/api/auth/sign-in/email`, {
      method: "POST", headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ email: input.email, password }),
    }));
    assert.equal(login.status, 200);
    const cookie = login.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ");
    const principal = await current.principal(new Headers({ cookie }));
    assert.equal(principal.actor.id, member!.userId);
    assert.ok(principal.permissions.includes("team:manage"));
    const [credential] = await platform.db.select().from(coreSchema.account)
      .where(eq(coreSchema.account.userId, member!.userId));
    assert.notEqual(credential?.password, password);
    assert.ok(credential?.password);

    await setMembership(platform.db, config.organizationId, member!.userId, null);
    const restarted = workspace(platform, { ...config });
    assert.equal(await workspaceSetupAvailable(platform.db, restarted.config), false);
    assert.equal((await handleSetup(request(body(config)), restarted)).status, 409);
  } finally { await platform.close(); }
});

test("concurrent setup requests create exactly one owner and no orphan credentials", { skip: !url }, async () => {
  const platform = createPlatform(url!);
  const config = policy();
  const current = workspace(platform, config);
  const inputs = [body(config), body(config)];
  try {
    await platform.migrate();
    const responses = await Promise.all(inputs.map((input) => handleSetup(request(input), current)));
    assert.deepEqual(responses.map((response) => response.status).sort(), [200, 409]);
    const members = await platform.db.select().from(coreSchema.memberships)
      .where(eq(coreSchema.memberships.organizationId, config.organizationId));
    assert.equal(members.length, 1);
    const loser = inputs[responses.findIndex((response) => response.status === 409)]!;
    assert.equal((await platform.db.select().from(coreSchema.user).where(eq(coreSchema.user.email, loser.email))).length, 0);
  } finally { await platform.close(); }
});

test("setup respects SSO policy, existing accounts and CLI-provisioned membership", { skip: !url }, async () => {
  const platform = createPlatform(url!);
  const config = policy();
  const input = body(config);
  try {
    await platform.migrate();
    const oidc: AuthConfig = {
      ...config, mode: "oidc",
      oidc: { discoveryUrl: "https://identity.example/.well-known/openid-configuration", clientId: "test", clientSecret: "test" },
    };
    assert.equal(await workspaceSetupAvailable(platform.db, oidc), false);
    assert.equal((await handleSetup(request(input), workspace(platform, oidc))).status, 403);
    const existing = await createAuth(platform.db, config, { provisioning: true }).api.signUpEmail({ body: input });
    assert.equal((await handleSetup(request(input), workspace(platform, config))).status, 409);
    assert.equal(await workspaceSetupAvailable(platform.db, config), true);
    await setMembership(platform.db, config.organizationId, existing.user.id, "viewer");
    assert.equal(await workspaceSetupAvailable(platform.db, config), false);
    await setMembership(platform.db, config.organizationId, existing.user.id, null);
    assert.equal(await workspaceSetupAvailable(platform.db, config), false);
    assert.equal((await handleSetup(request(body(config)), workspace(platform, config))).status, 409);
  } finally { await platform.close(); }
});
