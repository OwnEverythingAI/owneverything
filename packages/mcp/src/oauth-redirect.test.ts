import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  AccessError,
  OAUTH_RETURN_COOKIE_NAME,
  computeDesktopHandoffChallenge,
  verifyOAuthReturnCookie,
} from "@owneverything/core/auth";
import {
  isApprovedRedirectUri,
  mcpOAuthAuthorizationServerHandlers,
  mcpOAuthAuthorizeHandlers,
  mcpOAuthTokenHandlers,
} from "./oauth.ts";

const loopback = ["http://localhost/callback", "http://127.0.0.1/callback"];

test("exact redirect URI matches are approved", () => {
  assert.equal(
    isApprovedRedirectUri(["https://client.example/cb"], "https://client.example/cb"),
    true,
  );
  assert.equal(isApprovedRedirectUri(loopback, "http://localhost/callback"), true);
});

test("loopback redirect URIs may use any port", () => {
  assert.equal(isApprovedRedirectUri(loopback, "http://localhost:54321/callback"), true);
  assert.equal(isApprovedRedirectUri(loopback, "http://127.0.0.1:8123/callback"), true);
  assert.equal(
    isApprovedRedirectUri(["http://localhost:3000/callback"], "http://localhost:4000/callback"),
    true,
  );
  assert.equal(
    isApprovedRedirectUri(["http://[::1]/callback"], "http://[::1]:9999/callback"),
    true,
  );
});

test("loopback port flexibility does not relax host, path, query, or scheme", () => {
  assert.equal(
    isApprovedRedirectUri(["http://localhost/callback"], "http://127.0.0.1:5000/callback"),
    false,
  );
  assert.equal(isApprovedRedirectUri(loopback, "http://localhost:5000/other"), false);
  assert.equal(isApprovedRedirectUri(loopback, "http://localhost:5000/callback?x=1"), false);
  assert.equal(isApprovedRedirectUri(loopback, "https://localhost:5000/callback"), false);
  assert.equal(isApprovedRedirectUri(loopback, "http://localhost:5000/callback#frag"), false);
  assert.equal(
    isApprovedRedirectUri(loopback, "http://user@localhost:5000/callback"),
    false,
  );
  assert.equal(
    isApprovedRedirectUri(loopback, "http://localhost.evil.example:5000/callback"),
    false,
  );
});

test("non-loopback redirect URIs still require an exact match", () => {
  const registered = ["https://client.example/cb"];
  assert.equal(isApprovedRedirectUri(registered, "https://client.example:8443/cb"), false);
  assert.equal(isApprovedRedirectUri(registered, "https://client.example/cb/"), false);
  assert.equal(isApprovedRedirectUri(registered, "https://other.example/cb"), false);
  assert.equal(isApprovedRedirectUri(registered, "not a url"), false);
  assert.equal(isApprovedRedirectUri([], "http://localhost:5000/callback"), false);
});

test("desktop_session scope requires loopback redirect, shows explicit consent, and never issues handoff for ordinary scope=mcp", async () => {
  const baseURL = "https://workspace.example";
  const secret = "s".repeat(48);
  const organizationId = "org_oauth_desktop_test";
  const verifier = "v".repeat(43);
  const codeChallenge = createHash("sha256").update(verifier).digest("base64url");
  const webviewVerifier = "w".repeat(43);
  const webviewChallenge = computeDesktopHandoffChallenge(webviewVerifier);

  const storedCodes = new Map<
    string,
    {
      clientId: string;
      clientName: string;
      userId: string;
      redirectUri: string;
      codeChallenge: string;
      resource: string | null;
      expiresAt: Date;
    }
  >();

  let signedIn = false;
  const ws = {
    config: { organizationId, baseURL, secret },
    platform: { db: {} as never } as never,
    principal: async () => {
      if (!signedIn) throw new AccessError(401, "Sign in to continue");
      return {
        organizationId,
        actor: { kind: "user" as const, id: "user_1" },
        permissions: ["member:read"],
      };
    },
  };

  const store = {
    getClient: async (_db: unknown, _orgId: string, clientId: string) =>
      clientId === "client_desktop"
        ? {
            clientId,
            clientName: "OwnEverything Desktop",
            redirectUris: [
              "http://127.0.0.1:45555/oauth/callback",
              "https://thirdparty.example/cb",
            ],
          }
        : null,
    createCode: async (
      _db: unknown,
      row: {
        codeHash: string;
        clientId: string;
        clientName: string;
        userId: string;
        redirectUri: string;
        codeChallenge: string;
        resource: string | null;
        expiresAt: Date;
      },
    ) => {
      storedCodes.set(row.codeHash, row);
    },
    consumeCode: async (_db: unknown, _orgId: string, codeHash: string) => {
      const row = storedCodes.get(codeHash) ?? null;
      storedCodes.delete(codeHash);
      return row
        ? {
            id: "code_1",
            organizationId,
            ...row,
            codeHash,
            usedAt: new Date(),
            createdAt: new Date(),
          }
        : null;
    },
    issueToken: async () => ({
      token: {
        id: "tok_123",
        organizationId,
        userId: "user_1",
        name: "OwnEverything Desktop",
        clientId: "client_desktop",
        tokenPrefix: "oe_user_test",
        expiresAt: null,
        lastUsedAt: null,
        revokedAt: null,
        createdAt: new Date(),
      },
      secret: "oe_user_issued_secret_123",
    }),
  };

  const metadataHandler = mcpOAuthAuthorizationServerHandlers(() => ws as never);
  const metadataRes = await metadataHandler.GET();
  assert.equal(metadataRes.status, 200);
  const metadataJson = (await metadataRes.json()) as Record<string, unknown>;
  assert.deepEqual(metadataJson["scopes_supported"], ["mcp", "desktop_session"]);

  const authorize = mcpOAuthAuthorizeHandlers(() => ws as never, { store: store as never });
  // Simulate a completely separate server worker process handling token exchange
  // (sharing only the persisted authorization code store + workspace secret).
  const tokenHandler = mcpOAuthTokenHandlers(() => ws as never, { store: store as never });

  // 1. Non-loopback redirect_uri MUST NOT request desktop_session
  const nonLoopbackRes = await authorize.GET({
    request: new Request(
      `${baseURL}/api/mcp/oauth/authorize?response_type=code&client_id=client_desktop&redirect_uri=${encodeURIComponent("https://thirdparty.example/cb")}&code_challenge=${codeChallenge}&code_challenge_method=S256&scope=${encodeURIComponent("mcp desktop_session")}`,
    ),
  });
  assert.equal(nonLoopbackRes.status, 400);

  // 2. Unauthenticated GET sets signed oe_oauth_return_to continuation cookie for hosted console
  const unauthRes = await authorize.GET({
    request: new Request(
      `${baseURL}/api/mcp/oauth/authorize?response_type=code&client_id=client_desktop&redirect_uri=${encodeURIComponent("http://127.0.0.1:45555/oauth/callback")}&code_challenge=${codeChallenge}&code_challenge_method=S256&scope=${encodeURIComponent("mcp desktop_session")}`,
    ),
  });
  assert.equal(unauthRes.status, 302);
  const setCookie = unauthRes.headers.get("set-cookie") ?? "";
  assert.ok(setCookie.includes(`${OAUTH_RETURN_COOKIE_NAME}=`));
  const cookieVal = decodeURIComponent(
    setCookie.split(";")[0]!.slice(`${OAUTH_RETURN_COOKIE_NAME}=`.length),
  );
  const verifiedReturn = verifyOAuthReturnCookie(ws.config, cookieVal);
  assert.ok(verifiedReturn?.startsWith("/api/mcp/oauth/authorize?"));

  // 3. Authenticated desktop_session consent shows explicit Desktop WebView disclosure
  signedIn = true;
  const consentRes = await authorize.GET({
    request: new Request(
      `${baseURL}/api/mcp/oauth/authorize?response_type=code&client_id=client_desktop&redirect_uri=${encodeURIComponent("http://127.0.0.1:45555/oauth/callback")}&code_challenge=${codeChallenge}&code_challenge_method=S256&state=st_1&scope=${encodeURIComponent("mcp desktop_session")}`,
    ),
  });
  assert.equal(consentRes.status, 200);
  assert.equal(consentRes.headers.get("x-frame-options"), "DENY");
  assert.match(
    consentRes.headers.get("content-security-policy") ?? "",
    /frame-ancestors 'none'/,
  );
  // Referrer-Policy must be same-origin (not no-referrer) so browsers send the
  // workspace Origin header on standard HTML form POST rather than Origin: null.
  assert.equal(consentRes.headers.get("referrer-policy"), "same-origin");
  const consentHtml = await consentRes.text();
  assert.match(consentHtml, /Authorize Desktop Sign-In/);
  assert.match(consentHtml, /Desktop WebView session/);
  const csrfCookie = consentRes.headers.get("set-cookie")!.split(";")[0]!;
  const csrfValue = csrfCookie.split("=")[1]!;

  // Origin: null is still rejected with 403 while same-origin POST succeeds.
  const nullOriginRes = await authorize.POST({
    request: new Request(`${baseURL}/api/mcp/oauth/authorize`, {
      method: "POST",
      headers: {
        origin: "null",
        cookie: csrfCookie,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        csrf: csrfValue,
        decision: "approve",
        response_type: "code",
        client_id: "client_desktop",
        redirect_uri: "http://127.0.0.1:45555/oauth/callback",
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
        state: "st_1",
        scope: "mcp desktop_session",
      }).toString(),
    }),
  });
  assert.equal(nullOriginRes.status, 403);

  // 4. Approving desktop_session + passing desktop_handoff_challenge returns desktop_handoff_token
  const approveRes = await authorize.POST({
    request: new Request(`${baseURL}/api/mcp/oauth/authorize`, {
      method: "POST",
      headers: {
        origin: baseURL,
        cookie: csrfCookie,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        csrf: csrfValue,
        decision: "approve",
        response_type: "code",
        client_id: "client_desktop",
        redirect_uri: "http://127.0.0.1:45555/oauth/callback",
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
        state: "st_1",
        scope: "mcp desktop_session",
      }).toString(),
    }),
  });
  assert.equal(approveRes.status, 302);
  const code = new URL(approveRes.headers.get("location")!).searchParams.get("code")!;
  assert.ok(code.startsWith("oeac1."));

  // Exchange on an independent token handler instance (simulating split worker / restart)
  const separateWorkerTokenHandler = mcpOAuthTokenHandlers(
    () => ({ config: { organizationId, baseURL, secret }, platform: { db: {} as never } }) as never,
    { store: store as never },
  );
  const tokenRes = await separateWorkerTokenHandler.POST({
    request: new Request(`${baseURL}/api/mcp/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: "client_desktop",
        redirect_uri: "http://127.0.0.1:45555/oauth/callback",
        code_verifier: verifier,
        desktop_handoff_challenge: webviewChallenge,
      }).toString(),
    }),
  });
  assert.equal(tokenRes.status, 200);
  const tokenJson = (await tokenRes.json()) as Record<string, unknown>;
  assert.equal(tokenJson["access_token"], "oe_user_issued_secret_123");
  assert.equal(tokenJson["scope"], "mcp desktop_session");
  assert.equal(typeof tokenJson["desktop_handoff_token"], "string");
  assert.equal(
    tokenJson["desktop_handoff_exchange_url"],
    `${baseURL}/api/auth/desktop/handoff`,
  );

  // 5. Ordinary scope=mcp NEVER returns desktop_handoff_token even when desktop_handoff_challenge is passed
  const mcpConsentRes = await authorize.GET({
    request: new Request(
      `${baseURL}/api/mcp/oauth/authorize?response_type=code&client_id=client_desktop&redirect_uri=${encodeURIComponent("http://127.0.0.1:45555/oauth/callback")}&code_challenge=${codeChallenge}&code_challenge_method=S256&scope=mcp`,
    ),
  });
  const mcpCsrfCookie = mcpConsentRes.headers.get("set-cookie")!.split(";")[0]!;
  const mcpCsrfValue = mcpCsrfCookie.split("=")[1]!;
  const mcpApproveRes = await authorize.POST({
    request: new Request(`${baseURL}/api/mcp/oauth/authorize`, {
      method: "POST",
      headers: {
        origin: baseURL,
        cookie: mcpCsrfCookie,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        csrf: mcpCsrfValue,
        decision: "approve",
        response_type: "code",
        client_id: "client_desktop",
        redirect_uri: "http://127.0.0.1:45555/oauth/callback",
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
        scope: "mcp",
      }).toString(),
    }),
  });
  const mcpCode = new URL(mcpApproveRes.headers.get("location")!).searchParams.get("code")!;
  const mcpTokenRes = await tokenHandler.POST({
    request: new Request(`${baseURL}/api/mcp/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: mcpCode,
        client_id: "client_desktop",
        redirect_uri: "http://127.0.0.1:45555/oauth/callback",
        code_verifier: verifier,
        desktop_handoff_challenge: webviewChallenge,
      }).toString(),
    }),
  });
  assert.equal(mcpTokenRes.status, 200);
  const mcpTokenJson = (await mcpTokenRes.json()) as Record<string, unknown>;
  assert.equal(mcpTokenJson["desktop_handoff_token"], undefined);
});
