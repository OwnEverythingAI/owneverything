import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { test } from "node:test";
import { and, eq } from "drizzle-orm";
import { coreSchema } from "@owneverything/core";
import { createAuth, requirePrincipal, type AuthConfig } from "@owneverything/core/auth";
import { resetLocalPassword } from "@owneverything/core/auth/admin";
import {
  CONSOLE_ACCOUNT_PROVIDER,
  consoleAccountId,
  memberLacksPassword,
  signConsoleSignInToken,
} from "@owneverything/core/auth/console-sign-in";
import { workspaceSetupAvailable, workspaceSetupCode } from "@owneverything/core/auth/setup";
import { handleSetup } from "@owneverything/host/server";
import { createPlatform } from "./platform.ts";
import { rolePermissions } from "./workspace.ts";

const url = process.env["DATABASE_URL"];
const origin = "http://localhost:3000";
const consoleUrl = "https://console.example.test";
// Rate limits are per address and stored in the database. Each workspace under
// test calls from its own address, so one test (or a quick re-run) never
// inherits another's count.
const randomIp = () =>
  `10.${randomInt(256)}.${randomInt(256)}.${randomInt(1, 255)}`;

const policy = (signIn: boolean): AuthConfig => ({
  mode: "local",
  baseURL: origin,
  secret: "console-test-secret-".repeat(4),
  organizationId: `console-${randomUUID()}`,
  ...(signIn ? { console: { url: consoleUrl, signIn: true } } : {}),
});

function workspace(platform: ReturnType<typeof createPlatform>, config: AuthConfig) {
  const auth = createAuth(platform.db, config);
  return {
    platform, config, auth, ip: randomIp(),
    principal: (headers: Headers) =>
      requirePrincipal(platform.db, auth, config.organizationId, headers, rolePermissions),
  };
}

function token(config: AuthConfig, overrides: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  return signConsoleSignInToken(config, {
    aud: config.baseURL,
    sub: "console-user-1",
    email: "owner@example.test",
    name: "Console Owner",
    jti: randomUUID(),
    iat: now,
    exp: now + 120,
    ...overrides,
  } as Parameters<typeof signConsoleSignInToken>[1]);
}

function post(
  current: ReturnType<typeof workspace>,
  path: string,
  body: unknown,
  cookie?: string,
  requestOrigin: string | null = origin,
) {
  return current.auth.handler(
    new Request(`${origin}/api/auth/${path}`, {
      method: "POST",
      headers: {
        ...(requestOrigin ? { origin: requestOrigin } : {}),
        "content-type": "application/json",
        "x-real-ip": current.ip,
        ...(cookie ? { cookie } : {}),
      },
      body: JSON.stringify(body),
    }),
  );
}

const cookieOf = (response: Response) =>
  response.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ");

test("console sign-in does not exist unless the operator enables it", { skip: !url }, async () => {
  const platform = createPlatform(url!);
  try {
    await platform.migrate();
    const config = policy(false);
    const current = workspace(platform, config);
    // Even a token this installation's own secret signed is not accepted.
    const response = await post(current, "console/sign-in", { token: token(config) });
    assert.equal(response.status, 404);
    assert.equal(response.headers.get("set-cookie"), null);
    assert.equal(await workspaceSetupAvailable(platform.db, config), true);
    assert.equal((await post(current, "console/set-password", { newPassword: "x".repeat(16) })).status, 404);
  } finally {
    await platform.close();
  }
});

test("a console token claims an unclaimed workspace once, signs its owner in, and never creates a password", { skip: !url }, async () => {
  const platform = createPlatform(url!);
  try {
    await platform.migrate();
    const config = policy(true);
    const email = `${randomUUID()}@example.test`;
    const sub = `console-${randomUUID()}`;
    const current = workspace(platform, config);
    assert.equal(await workspaceSetupAvailable(platform.db, config), true);

    // Refused before anything is created.
    const foreign = { ...config, organizationId: `other-${randomUUID()}` };
    for (const bad of [
      "not-a-token",
      token(foreign, { email, sub }),
      token(config, { email, sub, aud: "https://elsewhere.example.test" }),
      token(config, { email, sub, exp: Math.floor(Date.now() / 1000) - 5 }),
    ]) {
      const refused = await post(current, "console/sign-in", { token: bad });
      assert.equal(refused.status, 401);
      assert.equal(((await refused.json()) as { code?: string }).code, "link_expired");
      assert.equal(refused.headers.get("set-cookie"), null);
    }
    // A valid token is still only accepted from this workspace's own address:
    // not from another site, and not from a request that names no origin.
    // (A second caller, so these attempts do not use up the owner's rate limit.)
    const outsider = workspace(platform, config);
    for (const elsewhere of ["https://console.example.test", "https://evil.example.test", null]) {
      const refused = await post(
        outsider, "console/sign-in", { token: token(config, { email, sub }) }, undefined, elsewhere,
      );
      assert.equal(refused.status, 403);
      assert.equal(((await refused.json()) as { code?: string }).code, "untrusted_origin");
      assert.equal(refused.headers.get("set-cookie"), null);
    }
    assert.equal(await workspaceSetupAvailable(platform.db, config), true);

    const first = token(config, { email: email.toUpperCase(), sub });
    const response = await post(current, "console/sign-in", { token: first });
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(await response.json(), { redirect: "/", created: true });
    const cookie = cookieOf(response);
    assert.ok(cookie);

    const [member] = await platform.db.select().from(coreSchema.memberships)
      .where(eq(coreSchema.memberships.organizationId, config.organizationId));
    assert.equal(member?.role, "owner");
    assert.equal(await workspaceSetupAvailable(platform.db, config), false);
    const [owner] = await platform.db.select().from(coreSchema.user)
      .where(eq(coreSchema.user.id, member!.userId));
    assert.equal(owner?.email, email);
    assert.equal(owner?.name, "Console Owner");
    assert.equal(owner?.emailVerified, true);
    const accounts = await platform.db.select().from(coreSchema.account)
      .where(eq(coreSchema.account.userId, member!.userId));
    assert.deepEqual(
      accounts.map((row) => [row.providerId, row.accountId, row.password]),
      // Linked under this console's origin, not the bare subject.
      [[CONSOLE_ACCOUNT_PROVIDER, consoleAccountId(consoleUrl, sub), null]],
    );
    assert.equal(await memberLacksPassword(platform.db, member!.userId), true);

    // The session is an ordinary one: same role map, same policy version.
    const principal = await current.principal(new Headers({ cookie }));
    assert.equal(principal.actor.id, member!.userId);
    assert.ok(principal.permissions.includes("team:manage"));

    // A token works once.
    const replay = await post(current, "console/sign-in", { token: first });
    assert.equal(replay.status, 401);
    assert.equal(replay.headers.get("set-cookie"), null);

    // Signing in again is the same member, found by the console's ID even if
    // their address there has changed since.
    const again = await post(current, "console/sign-in", {
      token: token(config, { email: `renamed-${email}`, sub }),
    });
    assert.equal(again.status, 200);
    assert.deepEqual(await again.json(), { redirect: "/", created: false });
    assert.equal((await current.principal(new Headers({ cookie: cookieOf(again) }))).actor.id, member!.userId);
    assert.equal((await platform.db.select().from(coreSchema.memberships)
      .where(eq(coreSchema.memberships.organizationId, config.organizationId))).length, 1);

    // Someone else's console account gets no access to a claimed workspace.
    const stranger = await post(current, "console/sign-in", {
      token: token(config, { email: `${randomUUID()}@example.test`, sub: `console-${randomUUID()}` }),
    });
    assert.equal(stranger.status, 403);
    assert.equal(((await stranger.json()) as { code?: string }).code, "no_matching_account");
    assert.equal(stranger.headers.get("set-cookie"), null);

    // The same subject at a different console is a different person: with no
    // matching email it gets nothing, and with one it is linked afresh.
    const moved: AuthConfig = { ...config, console: { url: "https://other-console.example.test", signIn: true } };
    const elsewhere = workspace(platform, moved);
    const reused = await post(elsewhere, "console/sign-in", {
      token: token(moved, { email: `${randomUUID()}@example.test`, sub }),
    });
    assert.equal(reused.status, 403);
    assert.equal(((await reused.json()) as { code?: string }).code, "no_matching_account");

    // Optional local password: set once, then it signs in like any other.
    assert.equal((await post(current, "console/set-password", { newPassword: "Console-test-password-1" })).status, 401);
    assert.equal((await post(current, "console/set-password", { newPassword: "short" }, cookie)).status, 400);
    const saved = await post(current, "console/set-password", { newPassword: "Console-test-password-1" }, cookie);
    assert.equal(saved.status, 200, await saved.clone().text());
    assert.equal(await memberLacksPassword(platform.db, member!.userId), false);
    const [credential] = await platform.db.select().from(coreSchema.account).where(
      and(eq(coreSchema.account.userId, member!.userId), eq(coreSchema.account.providerId, "credential")),
    );
    assert.ok(credential?.password);
    assert.notEqual(credential.password, "Console-test-password-1");
    const login = await post(current, "sign-in/email", { email, password: "Console-test-password-1" });
    assert.equal(login.status, 200);
    const twice = await post(current, "console/set-password", { newPassword: "Console-test-password-2" }, cookie);
    assert.equal(twice.status, 400);
    assert.equal(((await twice.json()) as { code?: string }).code, "password_already_set");
  } finally {
    await platform.close();
  }
});

test("an owner who set a password before console sign-in existed is recognised by their verified address", { skip: !url }, async () => {
  const platform = createPlatform(url!);
  try {
    await platform.migrate();
    const config = policy(true);
    const current = workspace(platform, config);
    const email = `${randomUUID()}@example.test`;
    const setup = await handleSetup(
      new Request(`${origin}/api/setup`, {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({
          code: workspaceSetupCode(config), name: "Earlier owner", email, password: "Earlier-owner-password-1",
        }),
      }),
      current,
    );
    assert.equal(setup.status, 200);
    const [member] = await platform.db.select().from(coreSchema.memberships)
      .where(eq(coreSchema.memberships.organizationId, config.organizationId));

    const sub = `console-${randomUUID()}`;
    const response = await post(current, "console/sign-in", { token: token(config, { email, sub }) });
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(await response.json(), { redirect: "/", created: false });
    assert.equal((await current.principal(new Headers({ cookie: cookieOf(response) }))).actor.id, member!.userId);
    // Their password is untouched and there is still exactly one member.
    assert.equal(await memberLacksPassword(platform.db, member!.userId), false);
    assert.equal((await post(current, "sign-in/email", { email, password: "Earlier-owner-password-1" })).status, 200);
    assert.equal((await platform.db.select().from(coreSchema.memberships)
      .where(eq(coreSchema.memberships.organizationId, config.organizationId))).length, 1);
  } finally {
    await platform.close();
  }
});

test("the operator can give a console-only member a password after moving off the console", { skip: !url }, async () => {
  const platform = createPlatform(url!);
  try {
    await platform.migrate();
    const hosted = policy(true);
    const email = `${randomUUID()}@example.test`;
    const claimed = await post(workspace(platform, hosted), "console/sign-in", {
      token: token(hosted, { email, sub: `console-${randomUUID()}` }),
    });
    assert.equal(claimed.status, 200);
    const [member] = await platform.db.select().from(coreSchema.memberships)
      .where(eq(coreSchema.memberships.organizationId, hosted.organizationId));

    // Self-hosted afterwards: a new auth secret and no console.
    const { console: _console, ...withoutConsole } = hosted;
    const selfHosted: AuthConfig = { ...withoutConsole, secret: "self-hosted-secret-".repeat(4) };
    const current = workspace(platform, selfHosted);
    assert.equal((await post(current, "console/sign-in", { token: token(hosted, { email }) })).status, 404);
    await resetLocalPassword(platform.db, member!.userId, "Self-hosted-password-1");
    const login = await post(current, "sign-in/email", { email, password: "Self-hosted-password-1" });
    assert.equal(login.status, 200);
    assert.equal((await current.principal(new Headers({ cookie: cookieOf(login) }))).actor.id, member!.userId);
    await assert.rejects(() => resetLocalPassword(platform.db, randomUUID(), "Self-hosted-password-1"));
  } finally {
    await platform.close();
  }
});

test("a member who lost access cannot add a password with a session that outlived it", { skip: !url }, async () => {
  const platform = createPlatform(url!);
  try {
    await platform.migrate();
    const config = policy(true);
    const current = workspace(platform, config);
    const claimed = await post(current, "console/sign-in", {
      token: token(config, { email: `${randomUUID()}@example.test`, sub: `console-${randomUUID()}` }),
    });
    assert.equal(claimed.status, 200);
    const cookie = cookieOf(claimed);
    const [member] = await platform.db.select().from(coreSchema.memberships)
      .where(eq(coreSchema.memberships.organizationId, config.organizationId));
    // Membership removed without the usual session revocation.
    await platform.db.delete(coreSchema.memberships).where(
      and(
        eq(coreSchema.memberships.organizationId, config.organizationId),
        eq(coreSchema.memberships.userId, member!.userId),
      ),
    );
    const refused = await post(current, "console/set-password", { newPassword: "Console-test-password-1" }, cookie);
    assert.equal(refused.status, 401);
    assert.equal(((await refused.json()) as { code?: string }).code, "sign_in_again");
    assert.equal(await memberLacksPassword(platform.db, member!.userId), true);
  } finally {
    await platform.close();
  }
});

test("one token presented twice at the same moment signs in once", { skip: !url }, async () => {
  const platform = createPlatform(url!);
  try {
    await platform.migrate();
    const config = policy(true);
    const current = workspace(platform, config);
    const same = token(config, { email: `${randomUUID()}@example.test`, sub: `console-${randomUUID()}` });
    const responses = await Promise.all(
      [same, same, same].map((value) => post(current, "console/sign-in", { token: value })),
    );
    assert.deepEqual(responses.map((response) => response.status).sort(), [200, 401, 401]);
    assert.equal(responses.filter((response) => response.headers.get("set-cookie")).length, 1);
    assert.equal((await platform.db.select().from(coreSchema.memberships)
      .where(eq(coreSchema.memberships.organizationId, config.organizationId))).length, 1);
  } finally {
    await platform.close();
  }
});

test("two first sign-ins at once claim the workspace exactly once", { skip: !url }, async () => {
  const platform = createPlatform(url!);
  try {
    await platform.migrate();
    const config = policy(true);
    const current = workspace(platform, config);
    const owner = { email: `${randomUUID()}@example.test`, sub: `console-${randomUUID()}` };
    const rival = { email: `${randomUUID()}@example.test`, sub: `console-${randomUUID()}` };
    // The same owner in two tabs, and a different console account racing them.
    const responses = await Promise.all(
      [owner, owner, rival].map((who) =>
        post(current, "console/sign-in", { token: token(config, who) }),
      ),
    );
    const members = await platform.db.select().from(coreSchema.memberships)
      .where(eq(coreSchema.memberships.organizationId, config.organizationId));
    assert.equal(members.length, 1);
    const bodies = (await Promise.all(responses.map((response) => response.json()))) as Array<{ created?: boolean }>;
    assert.equal(bodies.filter((body) => body.created === true).length, 1);
    // Both of the owner's tabs are signed in; the rival is signed in only if
    // it won the race, in which case the owner's tabs are the ones shut out.
    const [first, second, other] = responses.map((response) => response.status);
    assert.equal(first, second);
    assert.deepEqual([first, other].sort(), [200, 403]);
  } finally {
    await platform.close();
  }
});

test("console sign-in attempts are rate limited per address", { skip: !url }, async () => {
  const platform = createPlatform(url!);
  try {
    await platform.migrate();
    const current = workspace(platform, policy(true));
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 11; attempt++)
      statuses.push((await post(current, "console/sign-in", { token: "not-a-token" })).status);
    assert.deepEqual(statuses.slice(0, 10), Array(10).fill(401));
    assert.equal(statuses[10], 429);
    // Another address is unaffected while the first is still limited.
    const other = workspace(platform, current.config);
    assert.equal((await post(other, "console/sign-in", { token: "not-a-token" })).status, 401);
    assert.equal((await post(current, "console/sign-in", { token: "not-a-token" })).status, 429);
  } finally {
    await platform.close();
  }
});
