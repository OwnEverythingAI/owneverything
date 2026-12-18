import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { createDb, migrateCore } from "../db/index.ts";
import { issuePersonalTokenForOAuth } from "../workspace/personal-tokens.ts";
import { personalMcpTokens } from "../workspace/personal-token-schema.ts";
import { createAuth, memberships, user } from "./index.ts";
import {
  DESKTOP_HANDOFF_MAX_TTL_SECONDS,
  computeDesktopHandoffChallenge,
  redeemDesktopHandoff,
  sanitizeDesktopRedirectPath,
  signDesktopHandoffToken,
  signOAuthReturnCookie,
  verifyDesktopHandoffToken,
  verifyDesktopHandoffVerifier,
  verifyOAuthReturnCookie,
} from "./desktop-handoff.ts";

const TEST_CONFIG = {
  mode: "local" as const,
  baseURL: "https://workspace.example",
  secret: "s".repeat(48),
  organizationId: "org_desktop_handoff_test",
};

const SAMPLE_VERIFIER = "v".repeat(43);
const SAMPLE_CHALLENGE = computeDesktopHandoffChallenge(SAMPLE_VERIFIER);

function flipFirstSignatureBit(token: string): string {
  const [payload, signature] = token.split(".");
  assert.ok(payload && signature);
  const sigBytes = Buffer.from(signature, "base64url");
  assert.ok(sigBytes.length > 0);
  sigBytes[0] = sigBytes[0]! ^ 0x01;
  return `${payload}.${sigBytes.toString("base64url")}`;
}

test("signDesktopHandoffToken and verifyDesktopHandoffToken enforce aud, org, ttl, challenge, and deterministic tamper resistance", () => {
  const nowMs = Date.UTC(2026, 11, 18, 12, 0, 0);
  const iat = Math.floor(nowMs / 1000);
  const token = signDesktopHandoffToken(TEST_CONFIG, {
    aud: TEST_CONFIG.baseURL,
    sub: "user_1",
    tid: "tok_1",
    ch: SAMPLE_CHALLENGE,
    jti: "jti_1234567890abcdef",
    iat,
    exp: iat + 60,
  });

  const claims = verifyDesktopHandoffToken(TEST_CONFIG, token, nowMs + 10_000);
  assert.ok(claims);
  assert.equal(claims.sub, "user_1");
  assert.equal(claims.tid, "tok_1");
  assert.equal(claims.ch, SAMPLE_CHALLENGE);
  assert.equal(verifyDesktopHandoffVerifier(claims.ch, SAMPLE_VERIFIER), true);
  assert.equal(verifyDesktopHandoffVerifier(claims.ch, "w".repeat(43)), false);

  // Deterministic bit-flip on decoded signature bytes is guaranteed to fail verification
  assert.equal(
    verifyDesktopHandoffToken(TEST_CONFIG, flipFirstSignatureBit(token), nowMs),
    null,
  );

  // Wrong organization fails
  assert.equal(
    verifyDesktopHandoffToken(
      { ...TEST_CONFIG, organizationId: "org_other" },
      token,
      nowMs,
    ),
    null,
  );

  // Wrong baseURL / aud fails
  assert.equal(
    verifyDesktopHandoffToken(
      { ...TEST_CONFIG, baseURL: "https://other.example" },
      token,
      nowMs,
    ),
    null,
  );

  // Expired token fails
  assert.equal(
    verifyDesktopHandoffToken(TEST_CONFIG, token, nowMs + 61_000),
    null,
  );

  // Over-long TTL (> 60s) fails even before expiry
  const longLived = signDesktopHandoffToken(TEST_CONFIG, {
    aud: TEST_CONFIG.baseURL,
    sub: "user_1",
    tid: "tok_1",
    ch: SAMPLE_CHALLENGE,
    jti: "jti_long_lived_123456",
    iat,
    exp: iat + DESKTOP_HANDOFF_MAX_TTL_SECONDS + 1,
  });
  assert.equal(verifyDesktopHandoffToken(TEST_CONFIG, longLived, nowMs), null);
});

test("sanitizeDesktopRedirectPath canonicalizes paths and allows only safe same-origin workspace paths", () => {
  assert.equal(sanitizeDesktopRedirectPath(undefined), "/");
  assert.equal(sanitizeDesktopRedirectPath("/"), "/");
  assert.equal(sanitizeDesktopRedirectPath("/projects"), "/projects");
  assert.equal(
    sanitizeDesktopRedirectPath("/documents?documentId=doc_1"),
    "/documents?documentId=doc_1",
  );
  assert.equal(sanitizeDesktopRedirectPath("/projects/../crm"), "/crm");
  // Rejects external, protocol-relative, backslash, control chars, and auth loops (even via ..)
  assert.equal(sanitizeDesktopRedirectPath("https://evil.example/"), "/");
  assert.equal(sanitizeDesktopRedirectPath("//evil.example/"), "/");
  assert.equal(sanitizeDesktopRedirectPath("/\\evil.example"), "/");
  assert.equal(sanitizeDesktopRedirectPath("/login"), "/");
  assert.equal(sanitizeDesktopRedirectPath("/login?returnTo=/"), "/");
  assert.equal(sanitizeDesktopRedirectPath("/projects/../login"), "/");
  assert.equal(sanitizeDesktopRedirectPath("/api/auth/desktop/handoff"), "/");
  assert.equal(sanitizeDesktopRedirectPath("/projects/../api/auth/sign-out"), "/");
});

test("signOAuthReturnCookie and verifyOAuthReturnCookie strictly preserve /api/mcp/oauth/authorize return paths", () => {
  const nowMs = Date.UTC(2026, 11, 18, 12, 0, 0);
  const validPath =
    "/api/mcp/oauth/authorize?response_type=code&client_id=c1&redirect_uri=http%3A%2F%2F127.0.0.1%3A9999%2Foauth%2Fcallback";
  const cookie = signOAuthReturnCookie(TEST_CONFIG, validPath, nowMs);
  assert.ok(cookie);
  assert.equal(
    verifyOAuthReturnCookie(TEST_CONFIG, cookie, nowMs + 60_000),
    validPath,
  );
  // Expired, tampered, or wrong org fails
  assert.equal(
    verifyOAuthReturnCookie(TEST_CONFIG, cookie, nowMs + 601_000),
    null,
  );
  assert.equal(
    verifyOAuthReturnCookie(TEST_CONFIG, flipFirstSignatureBit(cookie), nowMs),
    null,
  );
  assert.equal(
    verifyOAuthReturnCookie(
      { ...TEST_CONFIG, organizationId: "org_other" },
      cookie,
      nowMs,
    ),
    null,
  );
  // Non-authorize paths are refused on sign
  assert.equal(signOAuthReturnCookie(TEST_CONFIG, "/projects", nowMs), null);
  assert.equal(signOAuthReturnCookie(TEST_CONFIG, "https://evil.example", nowMs), null);
});

const databaseUrl = process.env["DATABASE_URL"];

test(
  "desktop handoff plugin blocks oe_user_ session minting, enforces WebView verifier + post-lock expiry, and returns enabledApps + customModules",
  { skip: !databaseUrl && "DATABASE_URL not set" },
  async (t) => {
    const { db, close } = createDb(databaseUrl!);
    t.after(() => close());
    await migrateCore(db);

    const orgId = `org_dh_${randomUUID().slice(0, 8)}`;
    const userId = `usr_dh_${randomUUID().slice(0, 8)}`;
    const baseURL = "https://workspace.example";
    const config = {
      mode: "local" as const,
      baseURL,
      secret: randomBytes(32).toString("hex"),
      organizationId: orgId,
    };

    const now = new Date();
    await db.insert(user).values({
      id: userId,
      name: "Desktop Member",
      email: `${userId}@example.com`,
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(memberships).values({
      organizationId: orgId,
      userId,
      role: "owner",
    });

    const { token: personalTokenRow, secret } = await issuePersonalTokenForOAuth(
      db,
      {
        organizationId: orgId,
        userId,
        name: "Desktop Test Token",
        clientId: "desktop_test_client",
      },
    );
    const tokenId = personalTokenRow.id;

    const auth = createAuth(db, config);

    // POST /api/auth/desktop/handoff must NOT exist (oe_user_ tokens cannot mint browser sessions!)
    const mintAttempt = await auth.handler(
      new Request(`${baseURL}/api/auth/desktop/handoff`, {
        method: "POST",
        headers: { authorization: `Bearer ${secret}` },
      }),
    );
    assert.equal(mintAttempt.status, 404);

    // GET /api/auth/desktop/apps rejects unauthenticated and oe_agent_ tokens
    const appsUnauth = await auth.handler(
      new Request(`${baseURL}/api/auth/desktop/apps`, { method: "GET" }),
    );
    assert.equal(appsUnauth.status, 401);

    const appsAgent = await auth.handler(
      new Request(`${baseURL}/api/auth/desktop/apps`, {
        method: "GET",
        headers: { authorization: "Bearer oe_agent_notallowed" },
      }),
    );
    assert.equal(appsAgent.status, 401);

    // GET /api/auth/desktop/apps returns enabledApps + customModules for live oe_user_
    const appsRes = await auth.handler(
      new Request(`${baseURL}/api/auth/desktop/apps`, {
        method: "GET",
        headers: { authorization: `Bearer ${secret}` },
      }),
    );
    assert.equal(appsRes.status, 200);
    const appsPayload = (await appsRes.json()) as {
      enabledApps: string[];
      customModules: Array<{ slug: string; title: string }>;
    };
    assert.ok(Array.isArray(appsPayload.enabledApps));
    assert.ok(appsPayload.enabledApps.includes("projects"));
    assert.ok(Array.isArray(appsPayload.customModules));

    // GET /api/auth/desktop/handoff serves nonced CSP HTML that waits for __oeCompleteDesktopHandoff (no auto-POST)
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
    assert.ok(html.includes("__oeCompleteDesktopHandoff"));

    // Mint a challenge-bound handoff token (as OAuth desktop_session exchange does)
    const verifier = randomBytes(32).toString("base64url");
    const challenge = computeDesktopHandoffChallenge(verifier);
    const iat = Math.floor(Date.now() / 1000);
    const handoffToken = signDesktopHandoffToken(config, {
      aud: baseURL,
      sub: userId,
      tid: tokenId,
      ch: challenge,
      jti: randomUUID(),
      iat,
      exp: iat + 60,
    });

    // Exchange refuses untrusted Origin
    const badOrigin = await auth.handler(
      new Request(`${baseURL}/api/auth/desktop/exchange`, {
        method: "POST",
        headers: {
          origin: "https://evil.example",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          token: handoffToken,
          verifier,
          next: "/projects",
        }),
      }),
    );
    assert.equal(badOrigin.status, 403);

    // Exchange refuses wrong WebView verifier (blocks Login CSRF)
    const wrongVerifier = await auth.handler(
      new Request(`${baseURL}/api/auth/desktop/exchange`, {
        method: "POST",
        headers: {
          origin: baseURL,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          token: handoffToken,
          verifier: "z".repeat(43),
          next: "/projects",
        }),
      }),
    );
    assert.equal(wrongVerifier.status, 401);

    // Exchange succeeds once with valid verifier and sets session cookie
    const exchangeRes = await auth.handler(
      new Request(`${baseURL}/api/auth/desktop/exchange`, {
        method: "POST",
        headers: {
          origin: baseURL,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          token: handoffToken,
          verifier,
          next: "/projects",
        }),
      }),
    );
    assert.equal(exchangeRes.status, 200);
    const exchanged = (await exchangeRes.json()) as { redirect: string };
    assert.equal(exchanged.redirect, "/projects");
    const cookie = exchangeRes.headers.get("set-cookie");
    assert.ok(cookie && cookie.includes("better-auth.session_token"));

    // Replay fails closed (401)
    const replay = await auth.handler(
      new Request(`${baseURL}/api/auth/desktop/exchange`, {
        method: "POST",
        headers: {
          origin: baseURL,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          token: handoffToken,
          verifier,
          next: "/projects",
        }),
      }),
    );
    assert.equal(replay.status, 401);

    // Post-lock expiry check rejects claims that expire while waiting for the advisory lock
    await assert.rejects(
      () =>
        redeemDesktopHandoff(
          db,
          config,
          {
            v: 1,
            aud: baseURL,
            sub: userId,
            tid: tokenId,
            ch: challenge,
            jti: randomUUID(),
            iat,
            exp: iat + 60,
          },
          () => new Date((iat + 61) * 1000),
        ),
      /expired/i,
    );

    // Revoking backing Personal AI token before exchange rejects redemption
    const handoffToken2 = signDesktopHandoffToken(config, {
      aud: baseURL,
      sub: userId,
      tid: tokenId,
      ch: challenge,
      jti: randomUUID(),
      iat,
      exp: iat + 60,
    });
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
        body: JSON.stringify({ token: handoffToken2, verifier }),
      }),
    );
    assert.equal(revokedExchange.status, 401);
  },
);
