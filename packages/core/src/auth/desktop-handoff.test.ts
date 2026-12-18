import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { eq } from "drizzle-orm";
import { setMembership } from "./admin.ts";
import { createAuth, type AuthConfig } from "./index.ts";
import {
  DESKTOP_HANDOFF_MAX_TTL_SECONDS,
  sanitizeDesktopRedirectPath,
  signDesktopHandoffToken,
  verifyDesktopHandoffToken,
} from "./desktop-handoff.ts";
import { user } from "./schema.ts";
import { createDb, migrateCore, type Db } from "../db/index.ts";
import {
  newPersonalTokenSecret,
  personalTokenHash,
} from "../workspace/personal-tokens.ts";
import { personalMcpTokens } from "../workspace/personal-token-schema.ts";

const TEST_CONFIG: Pick<AuthConfig, "secret" | "organizationId" | "baseURL"> = {
  secret: "test-secret-0123456789abcdef0123456789abcdef",
  organizationId: "org-desktop-handoff-unit",
  baseURL: "https://workspace.example.test",
};

test("signDesktopHandoffToken and verifyDesktopHandoffToken enforce aud, org, ttl, and tamper resistance", () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const claims = {
    aud: TEST_CONFIG.baseURL,
    sub: "user-1",
    tid: "tok-1",
    jti: randomUUID(),
    iat: nowSec,
    exp: nowSec + DESKTOP_HANDOFF_MAX_TTL_SECONDS,
  };
  const token = signDesktopHandoffToken(TEST_CONFIG, claims);

  const verified = verifyDesktopHandoffToken(
    TEST_CONFIG,
    token,
    (nowSec + 10) * 1000,
  );
  assert.ok(verified);
  assert.equal(verified.sub, "user-1");
  assert.equal(verified.tid, "tok-1");
  assert.equal(verified.aud, TEST_CONFIG.baseURL);

  // Tampered signature rejected
  assert.equal(
    verifyDesktopHandoffToken(
      TEST_CONFIG,
      `${token.slice(0, -2)}aa`,
      (nowSec + 10) * 1000,
    ),
    null,
  );

  // Different organization rejected (key derivation binds organizationId)
  assert.equal(
    verifyDesktopHandoffToken(
      { ...TEST_CONFIG, organizationId: "org-other" },
      token,
      (nowSec + 10) * 1000,
    ),
    null,
  );

  // Different audience / baseURL rejected
  assert.equal(
    verifyDesktopHandoffToken(
      { ...TEST_CONFIG, baseURL: "https://other.example.test" },
      token,
      (nowSec + 10) * 1000,
    ),
    null,
  );

  // Expired rejected
  assert.equal(
    verifyDesktopHandoffToken(
      TEST_CONFIG,
      token,
      (nowSec + DESKTOP_HANDOFF_MAX_TTL_SECONDS + 1) * 1000,
    ),
    null,
  );

  // Overlong TTL (> 60s) rejected even while not expired
  const tooLong = signDesktopHandoffToken(TEST_CONFIG, {
    ...claims,
    exp: nowSec + DESKTOP_HANDOFF_MAX_TTL_SECONDS + 30,
  });
  assert.equal(
    verifyDesktopHandoffToken(TEST_CONFIG, tooLong, (nowSec + 1) * 1000),
    null,
  );
});

test("sanitizeDesktopRedirectPath allows only safe same-origin workspace paths", () => {
  assert.equal(sanitizeDesktopRedirectPath("/projects"), "/projects");
  assert.equal(
    sanitizeDesktopRedirectPath("/projects?recordType=task&recordId=123"),
    "/projects?recordType=task&recordId=123",
  );
  assert.equal(sanitizeDesktopRedirectPath(undefined), "/");
  assert.equal(sanitizeDesktopRedirectPath(""), "/");
  assert.equal(sanitizeDesktopRedirectPath("https://evil.example"), "/");
  assert.equal(sanitizeDesktopRedirectPath("//evil.example/phish"), "/");
  assert.equal(sanitizeDesktopRedirectPath("/\\evil.example"), "/");
  assert.equal(sanitizeDesktopRedirectPath("/api/auth/desktop/handoff"), "/");
  assert.equal(sanitizeDesktopRedirectPath("/login"), "/");
  assert.equal(sanitizeDesktopRedirectPath("/projects\r\nX-Injected: 1"), "/");
});

const dbUrl = process.env["DATABASE_URL"];
const skipDb = dbUrl ? false : "DATABASE_URL not set";
let db: Db;
let closeDb: (() => Promise<void>) | undefined;

before(async () => {
  if (!dbUrl) return;
  ({ db, close: closeDb } = createDb(dbUrl));
  await migrateCore(db);
});

after(async () => {
  await closeDb?.();
});

test(
  "desktop handoff plugin mints 60s single-use token from oe_user_, serves nonced HTML, exchanges once, and rejects replays/revoked tokens",
  { skip: skipDb },
  async () => {
    const organizationId = `desktop-handoff-${randomUUID()}`;
    const baseURL = "https://workspace.example.test";
    const config: AuthConfig = {
      mode: "local",
      baseURL,
      secret: "db-test-secret-0123456789abcdef0123456789abcdef",
      organizationId,
    };
    const auth = createAuth(db, config);
    const userId = randomUUID();
    const now = new Date();
    await db.insert(user).values({
      id: userId,
      name: "Desktop User",
      email: `${userId}@example.test`,
      createdAt: now,
      updatedAt: now,
    });
    await setMembership(db, organizationId, userId, "owner");

    const secret = newPersonalTokenSecret();
    const tokenId = randomUUID();
    await db.insert(personalMcpTokens).values({
      id: tokenId,
      organizationId,
      userId,
      name: "Desktop OAuth",
      authMethod: "oauth",
      secretHash: personalTokenHash(secret),
      createdAt: now,
    });

    // Rejects missing / non-oe_user_ bearer tokens
    const unauth = await auth.handler(
      new Request(`${baseURL}/api/auth/desktop/handoff`, { method: "POST" }),
    );
    assert.equal(unauth.status, 401);

    const agentAttempt = await auth.handler(
      new Request(`${baseURL}/api/auth/desktop/handoff`, {
        method: "POST",
        headers: { authorization: "Bearer oe_agent_notallowed" },
      }),
    );
    assert.equal(agentAttempt.status, 401);

    // GET /api/auth/desktop/apps returns enabledApps for live oe_user_ and rejects unauthenticated requests
    const appsUnauth = await auth.handler(
      new Request(`${baseURL}/api/auth/desktop/apps`, { method: "GET" }),
    );
    assert.equal(appsUnauth.status, 401);

    const appsRes = await auth.handler(
      new Request(`${baseURL}/api/auth/desktop/apps`, {
        method: "GET",
        headers: { authorization: `Bearer ${secret}` },
      }),
    );
    assert.equal(appsRes.status, 200);
    const appsPayload = (await appsRes.json()) as { enabledApps: string[] };
    assert.ok(Array.isArray(appsPayload.enabledApps));
    assert.ok(appsPayload.enabledApps.includes("projects"));

    // Mints handoff token + enabledApps for live oe_user_
    const mintRes = await auth.handler(
      new Request(`${baseURL}/api/auth/desktop/handoff`, {
        method: "POST",
        headers: { authorization: `Bearer ${secret}` },
      }),
    );
    assert.equal(mintRes.status, 200);
    const minted = (await mintRes.json()) as {
      token: string;
      exchangeUrl: string;
      expiresInSeconds: number;
      enabledApps: string[];
    };
    assert.equal(minted.exchangeUrl, `${baseURL}/api/auth/desktop/handoff`);
    assert.equal(minted.expiresInSeconds, 60);
    assert.ok(Array.isArray(minted.enabledApps));
    assert.ok(minted.enabledApps.includes("projects"));

    // GET /api/auth/desktop/handoff serves nonced CSP HTML
    const pageRes = await auth.handler(
      new Request(`${baseURL}/api/auth/desktop/handoff`, { method: "GET" }),
    );
    assert.equal(pageRes.status, 200);
    assert.match(pageRes.headers.get("content-type") ?? "", /text\/html/);
    assert.match(
      pageRes.headers.get("content-security-policy") ?? "",
      /script-src 'nonce-/,
    );
    assert.equal(pageRes.headers.get("x-frame-options"), "DENY");
    const html = await pageRes.text();
    assert.ok(html.includes("/api/auth/desktop/exchange"));

    // Exchange refuses untrusted Origin
    const badOrigin = await auth.handler(
      new Request(`${baseURL}/api/auth/desktop/exchange`, {
        method: "POST",
        headers: {
          origin: "https://evil.example",
          "content-type": "application/json",
        },
        body: JSON.stringify({ token: minted.token, next: "/projects" }),
      }),
    );
    assert.equal(badOrigin.status, 403);

    // Exchange succeeds once and sets session cookie
    const exchangeRes = await auth.handler(
      new Request(`${baseURL}/api/auth/desktop/exchange`, {
        method: "POST",
        headers: {
          origin: baseURL,
          "content-type": "application/json",
        },
        body: JSON.stringify({ token: minted.token, next: "/projects" }),
      }),
    );
    assert.equal(exchangeRes.status, 200);
    const exchanged = (await exchangeRes.json()) as { redirect: string };
    assert.equal(exchanged.redirect, "/projects");
    const cookie = exchangeRes.headers.get("set-cookie");
    assert.ok(cookie && cookie.includes("better-auth.session_token"));

    // Replay of the same handoff token fails closed (401)
    const replay = await auth.handler(
      new Request(`${baseURL}/api/auth/desktop/exchange`, {
        method: "POST",
        headers: {
          origin: baseURL,
          "content-type": "application/json",
        },
        body: JSON.stringify({ token: minted.token, next: "/projects" }),
      }),
    );
    assert.equal(replay.status, 401);

    // Mint a second token, revoke the Personal AI token before exchange -> rejected
    const mint2Res = await auth.handler(
      new Request(`${baseURL}/api/auth/desktop/handoff`, {
        method: "POST",
        headers: { authorization: `Bearer ${secret}` },
      }),
    );
    assert.equal(mint2Res.status, 200);
    const minted2 = (await mint2Res.json()) as { token: string };
    await db
      .update(personalMcpTokens)
      .set({ revokedAt: new Date() })
      .where(eq(personalMcpTokens.id, tokenId));

    const revokedExchange = await auth.handler(
      new Request(`${baseURL}/api/auth/desktop/exchange`, {
        method: "POST",
        headers: {
          origin: baseURL,
          "content-type": "application/json",
        },
        body: JSON.stringify({ token: minted2.token }),
      }),
    );
    assert.equal(revokedExchange.status, 401);
  },
);
