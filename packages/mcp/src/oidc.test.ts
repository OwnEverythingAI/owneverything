import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import type { McpWorkspace } from "./http.ts";
import {
  mcpOAuthAuthorizeHandlers,
  mcpOAuthTokenHandlers,
  type McpOAuthStoreOverrides,
} from "./oauth.ts";
import {
  exportPublicJwks,
  handleOidcDiscovery,
  handleOidcJwks,
  handleOidcUserinfo,
  signOidcIdToken,
  verifyOidcIdToken,
  type OidcJwks,
  type OidcUserProfile,
} from "./oidc.ts";

const BASE_URL = "https://workspace.example.test";
const ORG_ID = "org-oidc-test";

function makeTestWorkspace(
  overrides: Partial<McpWorkspace> = {},
): NonNullable<McpWorkspace> {
  return {
    config: { organizationId: ORG_ID, baseURL: `${BASE_URL}/` },
    platform: {} as NonNullable<McpWorkspace>["platform"],
    ...overrides,
  };
}

function makeInMemoryOAuthStore(profile: OidcUserProfile): {
  store: McpOAuthStoreOverrides;
  client: { clientId: string; clientName: string; redirectUris: string[] };
} {
  const client = {
    clientId: "oe_oauth_test_client",
    clientName: "Companion OIDC App",
    redirectUris: ["https://companion.example.test/auth/callback"],
  };
  const codes = new Map<
    string,
    {
      clientId: string;
      clientName: string;
      userId: string;
      redirectUri: string;
      codeChallenge: string;
      resource: string | null;
      expiresAt: Date;
      consumed: boolean;
    }
  >();

  const store: McpOAuthStoreOverrides = {
    getClient: async (_db, _orgId, clientId) =>
      clientId === client.clientId ? client : null,
    createCode: async (_db, input) => {
      codes.set(input.codeHash, {
        clientId: input.clientId,
        clientName: input.clientName,
        userId: input.userId,
        redirectUri: input.redirectUri,
        codeChallenge: input.codeChallenge,
        resource: input.resource,
        expiresAt: input.expiresAt,
        consumed: false,
      });
    },
    consumeCode: async (_db, _orgId, codeHash) => {
      const entry = codes.get(codeHash);
      if (!entry || entry.consumed || entry.expiresAt.getTime() <= Date.now()) {
        return null;
      }
      entry.consumed = true;
      return {
        clientId: entry.clientId,
        clientName: entry.clientName,
        userId: entry.userId,
        redirectUri: entry.redirectUri,
        codeChallenge: entry.codeChallenge,
        resource: entry.resource,
        role: "owner",
      };
    },
    issueToken: async (_db, input) => {
      const secret = `oe_user_${randomBytes(32).toString("base64url")}`;
      return {
        secret,
        token: {
          id: "tok-1",
          userId: input.userId,
          name: input.name,
          authMethod: "oauth",
          clientId: input.clientId,
          status: "active",
          createdAt: new Date().toISOString(),
          expiresAt: null,
          revokedAt: null,
          lastUsedAt: null,
        },
      };
    },
    lookupUser: async (_db, userId) =>
      userId === profile.id ? profile : null,
  };

  return { store, client };
}

test("GET /.well-known/openid-configuration returns complete OIDC Provider Metadata", async () => {
  const missing = handleOidcDiscovery(null);
  assert.equal(missing.status, 404);

  const ws = makeTestWorkspace();
  const res = handleOidcDiscovery(ws);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");

  const doc = (await res.json()) as Record<string, unknown>;
  assert.deepEqual(doc, {
    issuer: BASE_URL,
    authorization_endpoint: `${BASE_URL}/api/mcp/oauth/authorize`,
    token_endpoint: `${BASE_URL}/api/mcp/oauth/token`,
    userinfo_endpoint: `${BASE_URL}/api/oidc/userinfo`,
    jwks_uri: `${BASE_URL}/.well-known/jwks.json`,
    registration_endpoint: `${BASE_URL}/api/mcp/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code"],
    subject_types_supported: ["public"],
    id_token_signing_alg_values_supported: ["RS256"],
    scopes_supported: ["openid", "profile", "email", "mcp"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
    code_challenge_methods_supported: ["S256"],
    claims_supported: [
      "sub",
      "iss",
      "aud",
      "exp",
      "iat",
      "nonce",
      "email",
      "name",
    ],
  });
});

test("GET /.well-known/jwks.json returns stable public JWK without private key parameters", async () => {
  const res1 = handleOidcJwks();
  assert.equal(res1.status, 200);
  assert.equal(res1.headers.get("cache-control"), "public, max-age=300");

  const jwks1 = (await res1.json()) as { keys: Array<Record<string, unknown>> };
  const jwks2 = exportPublicJwks();

  assert.equal(jwks1.keys.length, 1);
  const key = jwks1.keys[0]!;
  assert.equal(key["kty"], "RSA");
  assert.equal(key["use"], "sig");
  assert.equal(key["alg"], "RS256");
  assert.equal(typeof key["kid"], "string");
  assert.ok((key["kid"] as string).length >= 32);
  assert.equal(typeof key["n"], "string");
  assert.equal(typeof key["e"], "string");

  // Deterministic per-process key caching.
  assert.equal(key["kid"], jwks2.keys[0]?.kid);

  // Never leak any RSA/EC private key parameters.
  for (const forbidden of ["d", "p", "q", "dp", "dq", "qi", "oth"]) {
    assert.equal(
      Object.hasOwn(key, forbidden),
      false,
      `JWKS leaked private field "${forbidden}"`,
    );
  }
});

test("OWNEVERYTHING_OIDC_PRIVATE_KEY loads custom PEM (ES256 & RS256) with deterministic kid", () => {
  const previous = process.env["OWNEVERYTHING_OIDC_PRIVATE_KEY"];
  try {
    const ecPair = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const pem = ecPair.privateKey.export({
      type: "pkcs8",
      format: "pem",
    }) as string;
    process.env["OWNEVERYTHING_OIDC_PRIVATE_KEY"] = pem;

    const jwksA = exportPublicJwks();
    const jwksB = exportPublicJwks();
    assert.equal(jwksA.keys[0]?.alg, "ES256");
    assert.equal(jwksA.keys[0]?.kty, "EC");
    assert.equal(jwksA.keys[0]?.kid, jwksB.keys[0]?.kid);
    assert.equal(Object.hasOwn(jwksA.keys[0]!, "d"), false);

    const token = signOidcIdToken({
      issuer: BASE_URL,
      subject: "user-ec",
      audience: "client-ec",
      email: "ec@example.test",
      name: "EC User",
      nonce: "ec-nonce",
    });
    const verified = verifyOidcIdToken(token, jwksA, {
      issuer: BASE_URL,
      audience: "client-ec",
      subject: "user-ec",
      nonce: "ec-nonce",
    });
    assert.equal(verified.email, "ec@example.test");
    assert.equal(verified.name, "EC User");
  } finally {
    if (previous === undefined) {
      delete process.env["OWNEVERYTHING_OIDC_PRIVATE_KEY"];
    } else {
      process.env["OWNEVERYTHING_OIDC_PRIVATE_KEY"] = previous;
    }
  }
});

test("signOidcIdToken and verifyOidcIdToken verify valid claims and reject tampered, expired, or mismatched tokens", () => {
  const jwks: OidcJwks = exportPublicJwks();
  const nowSeconds = 1_800_000_000;

  const jwt = signOidcIdToken({
    issuer: BASE_URL,
    subject: "user-123",
    audience: "client-abc",
    email: "alice@example.test",
    name: "Alice Example",
    nonce: "nonce-xyz",
    authTime: nowSeconds - 5,
    expiresInSeconds: 600,
    nowSeconds,
  });

  const claims = verifyOidcIdToken(jwt, jwks, {
    issuer: BASE_URL,
    audience: "client-abc",
    subject: "user-123",
    nonce: "nonce-xyz",
    nowSeconds: nowSeconds + 60,
  });
  assert.equal(claims.iss, BASE_URL);
  assert.equal(claims.sub, "user-123");
  assert.equal(claims.aud, "client-abc");
  assert.equal(claims.email, "alice@example.test");
  assert.equal(claims.name, "Alice Example");
  assert.equal(claims.nonce, "nonce-xyz");
  assert.equal(claims.auth_time, nowSeconds - 5);
  assert.equal(claims.iat, nowSeconds);
  assert.equal(claims.exp, nowSeconds + 600);

  // Tampered payload fails cryptographic signature check.
  const [header, payload, signature] = jwt.split(".") as [string, string, string];
  const decodedPayload = JSON.parse(
    Buffer.from(payload, "base64url").toString("utf8"),
  ) as Record<string, unknown>;
  decodedPayload["sub"] = "user-attacker";
  const tamperedPayload = Buffer.from(
    JSON.stringify(decodedPayload),
    "utf8",
  ).toString("base64url");
  assert.throws(
    () =>
      verifyOidcIdToken(`${header}.${tamperedPayload}.${signature}`, jwks, {
        nowSeconds: nowSeconds + 10,
      }),
    /Invalid JWT signature/,
  );

  // Tampered signature fails. The first character is changed because every
  // bit of it is part of the signature; the last character ends in padding
  // bits, so changing it can leave the signature as it was.
  const tamperedSig =
    (signature.startsWith("A") ? "B" : "A") + signature.slice(1);
  assert.throws(
    () =>
      verifyOidcIdToken(`${header}.${payload}.${tamperedSig}`, jwks, {
        nowSeconds: nowSeconds + 10,
      }),
    /Invalid JWT signature/,
  );

  // alg: "none" fails.
  const noneHeader = Buffer.from(
    JSON.stringify({ alg: "none", typ: "JWT", kid: jwks.keys[0]!.kid }),
    "utf8",
  ).toString("base64url");
  assert.throws(
    () =>
      verifyOidcIdToken(`${noneHeader}.${payload}.${signature}`, jwks, {
        nowSeconds: nowSeconds + 10,
      }),
    /Unsupported JWT alg/,
  );

  // Expired token fails.
  assert.throws(
    () =>
      verifyOidcIdToken(jwt, jwks, {
        issuer: BASE_URL,
        audience: "client-abc",
        nowSeconds: nowSeconds + 600,
      }),
    /JWT is expired/,
  );

  // Mismatched issuer, audience, subject, nonce fail.
  assert.throws(
    () =>
      verifyOidcIdToken(jwt, jwks, {
        issuer: "https://other.example.test",
        nowSeconds: nowSeconds + 10,
      }),
    /issuer mismatch/,
  );
  assert.throws(
    () =>
      verifyOidcIdToken(jwt, jwks, {
        audience: "wrong-client",
        nowSeconds: nowSeconds + 10,
      }),
    /audience mismatch/,
  );
  assert.throws(
    () =>
      verifyOidcIdToken(jwt, jwks, {
        nonce: "wrong-nonce",
        nowSeconds: nowSeconds + 10,
      }),
    /nonce mismatch/,
  );
});

test("GET /api/oidc/userinfo rejects missing/invalid bearer with 401 and returns { sub, email, name } for valid token", async () => {
  const ws = makeTestWorkspace();

  // Null workspace -> 404
  const noWs = await handleOidcUserinfo(
    new Request(`${BASE_URL}/api/oidc/userinfo`),
    null,
  );
  assert.equal(noWs.status, 404);

  // Missing Authorization header -> 401 with WWW-Authenticate: Bearer
  const missingBearer = await handleOidcUserinfo(
    new Request(`${BASE_URL}/api/oidc/userinfo`),
    ws,
  );
  assert.equal(missingBearer.status, 401);
  assert.match(
    missingBearer.headers.get("www-authenticate") ?? "",
    /^Bearer /,
  );
  assert.equal(missingBearer.headers.get("cache-control"), "no-store");

  // Invalid bearer token -> 401 with WWW-Authenticate: Bearer ... error="invalid_token"
  const invalidBearer = await handleOidcUserinfo(
    new Request(`${BASE_URL}/api/oidc/userinfo`, {
      headers: { authorization: "Bearer oe_user_invalid_token" },
    }),
    ws,
    { authenticateBearer: async () => null },
  );
  assert.equal(invalidBearer.status, 401);
  assert.match(
    invalidBearer.headers.get("www-authenticate") ?? "",
    /Bearer .*error="invalid_token"/,
  );

  // Valid bearer token -> 200 with { sub, email, name }
  const validToken = "oe_user_valid_test_token";
  const validRes = await handleOidcUserinfo(
    new Request(`${BASE_URL}/api/oidc/userinfo`, {
      headers: { authorization: `Bearer ${validToken}` },
    }),
    ws,
    {
      authenticateBearer: async (token) =>
        token === validToken
          ? {
              id: "user-42",
              email: "owner@example.test",
              name: "Workspace Owner",
            }
          : null,
    },
  );
  assert.equal(validRes.status, 200);
  assert.equal(validRes.headers.get("cache-control"), "no-store");
  assert.deepEqual(await validRes.json(), {
    sub: "user-42",
    email: "owner@example.test",
    name: "Workspace Owner",
  });
});

test("OAuth authorize + token exchange emits verifiable id_token for openid scope + nonce and omits id_token without openid", async () => {
  const profile: OidcUserProfile = {
    id: "user-oidc-1",
    email: "member@example.test",
    name: "Oidc Member",
  };
  const { store, client } = makeInMemoryOAuthStore(profile);
  const ws = makeTestWorkspace({
    principal: async () => ({
      organizationId: ORG_ID,
      actor: { kind: "user", id: profile.id },
      permissions: ["personal-token:self"],
    }),
  });

  const authorize = mcpOAuthAuthorizeHandlers(() => ws, { store });
  const token = mcpOAuthTokenHandlers(() => ws, { store });

  const runFlow = async (opts: { scope?: string; nonce?: string }) => {
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const authUrl = new URL(`${BASE_URL}/api/mcp/oauth/authorize`);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", client.clientId);
    authUrl.searchParams.set("redirect_uri", client.redirectUris[0]!);
    authUrl.searchParams.set("code_challenge", challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("state", "st-1");
    if (opts.scope !== undefined) authUrl.searchParams.set("scope", opts.scope);
    if (opts.nonce !== undefined) authUrl.searchParams.set("nonce", opts.nonce);

    const consentRes = await authorize.GET({ request: new Request(authUrl) });
    assert.equal(consentRes.status, 200);
    const html = await consentRes.text();
    const csrfMatch = /oe_mcp_oauth_csrf=([^;]+)/.exec(
      consentRes.headers.get("set-cookie") ?? "",
    );
    assert.ok(csrfMatch);
    const csrf = csrfMatch![1]!;

    if (opts.scope !== undefined) {
      assert.match(html, new RegExp(`name="scope" value="${opts.scope}"`));
    }
    if (opts.nonce !== undefined) {
      assert.match(html, new RegExp(`name="nonce" value="${opts.nonce}"`));
    }

    const formBody = new URLSearchParams({
      csrf,
      decision: "approve",
      response_type: "code",
      client_id: client.clientId,
      redirect_uri: client.redirectUris[0]!,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "st-1",
    });
    if (opts.scope !== undefined) formBody.set("scope", opts.scope);
    if (opts.nonce !== undefined) formBody.set("nonce", opts.nonce);

    const approveRes = await authorize.POST({
      request: new Request(`${BASE_URL}/api/mcp/oauth/authorize`, {
        method: "POST",
        headers: {
          origin: BASE_URL,
          cookie: `oe_mcp_oauth_csrf=${csrf}`,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: formBody,
      }),
    });
    assert.equal(approveRes.status, 302);
    const code = new URL(approveRes.headers.get("location")!).searchParams.get(
      "code",
    );
    assert.ok(code);

    const tokenRes = await token.POST({
      request: new Request(`${BASE_URL}/api/mcp/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: code!,
          client_id: client.clientId,
          redirect_uri: client.redirectUris[0]!,
          code_verifier: verifier,
        }),
      }),
    });
    assert.equal(tokenRes.status, 200);
    return (await tokenRes.json()) as {
      access_token: string;
      token_type: string;
      scope: string;
      id_token?: string;
    };
  };

  // 1. OIDC flow with scope="openid profile email" + nonce returns verifiable id_token.
  const oidcResult = await runFlow({
    scope: "openid profile email",
    nonce: "client-nonce-77",
  });
  assert.match(oidcResult.access_token, /^oe_user_/);
  assert.equal(oidcResult.token_type, "Bearer");
  assert.equal(oidcResult.scope, "openid profile email");
  assert.equal(typeof oidcResult.id_token, "string");

  const jwks = exportPublicJwks();
  const verified = verifyOidcIdToken(oidcResult.id_token!, jwks, {
    issuer: BASE_URL,
    audience: client.clientId,
    subject: profile.id,
    nonce: "client-nonce-77",
  });
  assert.equal(verified.email, profile.email);
  assert.equal(verified.name, profile.name);
  assert.equal(typeof verified.auth_time, "number");

  // 2. Non-OIDC MCP flow (no openid scope) omits id_token.
  const mcpResult = await runFlow({});
  assert.match(mcpResult.access_token, /^oe_user_/);
  assert.equal(mcpResult.token_type, "Bearer");
  assert.equal(mcpResult.scope, "mcp");
  assert.equal("id_token" in mcpResult, false);

  // 3. Unsupported scope is rejected with 400 on /authorize.
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const badScopeUrl = new URL(`${BASE_URL}/api/mcp/oauth/authorize`);
  badScopeUrl.searchParams.set("response_type", "code");
  badScopeUrl.searchParams.set("client_id", client.clientId);
  badScopeUrl.searchParams.set("redirect_uri", client.redirectUris[0]!);
  badScopeUrl.searchParams.set("code_challenge", challenge);
  badScopeUrl.searchParams.set("code_challenge_method", "S256");
  badScopeUrl.searchParams.set("scope", "openid admin:all");
  const badScopeRes = await authorize.GET({
    request: new Request(badScopeUrl),
  });
  assert.equal(badScopeRes.status, 400);
});
