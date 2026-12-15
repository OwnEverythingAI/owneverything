import { test } from "node:test";
import assert from "node:assert/strict";
import { readAuthConfig } from "./config.ts";
import {
  CONSOLE_SIGN_IN_MAX_TTL_SECONDS,
  signConsoleSignInToken,
  verifyConsoleSignInToken,
} from "./console-sign-in.ts";

const config = {
  secret: "console-vector-secret-0123456789abcdef",
  organizationId: "org_vector",
  baseURL: "https://acme.example.test",
};
const claims = {
  aud: config.baseURL,
  sub: "user_vector",
  email: "owner@example.test",
  name: "Vector Owner",
  jti: "jti-vector-0123456789",
  iat: 1_800_000_000,
  exp: 1_800_000_120,
};
const now = claims.iat * 1000;
/**
 * A hosting console signs tokens in its own codebase. This fixed token pins
 * the wire format there and here; change both together or not at all.
 */
const VECTOR =
  "eyJ2IjoxLCJhdWQiOiJodHRwczovL2FjbWUuZXhhbXBsZS50ZXN0Iiwic3ViIjoidXNlcl92ZWN0b3IiLCJlbWFpbCI6Im93bmVyQGV4YW1wbGUudGVzdCIsIm5hbWUiOiJWZWN0b3IgT3duZXIiLCJqdGkiOiJqdGktdmVjdG9yLTAxMjM0NTY3ODkiLCJpYXQiOjE4MDAwMDAwMDAsImV4cCI6MTgwMDAwMDEyMH0.80iT1gpqRmYNcp6dWm4iHLvBofe2e69M1jPtX8muSsc";

test("console sign-in tokens keep a stable wire format", () => {
  assert.equal(signConsoleSignInToken(config, claims), VECTOR);
  assert.deepEqual(verifyConsoleSignInToken(config, VECTOR, now), {
    v: 1,
    ...claims,
  });
});

test("console sign-in tokens are bound to one installation, one origin and a short life", () => {
  const token = signConsoleSignInToken(config, claims);
  const verify = (overrides: Partial<typeof config>, at = now, value = token) =>
    verifyConsoleSignInToken({ ...config, ...overrides }, value, at);

  assert.ok(verify({}));
  // Another installation's secret, organization or address.
  assert.equal(verify({ secret: "another-secret-0123456789abcdef-xyz" }), null);
  assert.equal(verify({ organizationId: "org_other" }), null);
  assert.equal(verify({ baseURL: "https://other.example.test" }), null);
  // Expired, and not yet valid beyond clock skew.
  assert.equal(verify({}, claims.exp * 1000), null);
  assert.equal(verify({}, (claims.iat - 61) * 1000), null);

  // Tampering with the readable half breaks the signature.
  const [payload, signature] = token.split(".") as [string, string];
  const forged = Buffer.from(
    JSON.stringify({ v: 1, ...claims, email: "attacker@example.test" }),
    "utf8",
  ).toString("base64url");
  assert.equal(verify({}, now, `${forged}.${signature}`), null);
  assert.equal(verify({}, now, payload), null);
  assert.equal(verify({}, now, `${token}.extra`), null);
  assert.equal(verify({}, now, ""), null);
  assert.equal(verify({}, now, "x".repeat(5000)), null);

  // A correctly signed token is still refused when it would live too long,
  // or carries claims this version does not define.
  const longLived = signConsoleSignInToken(config, {
    ...claims,
    exp: claims.iat + CONSOLE_SIGN_IN_MAX_TTL_SECONDS + 600,
  });
  assert.equal(verify({}, now, longLived), null);
  // Lifetime is measured from issue to expiry, not from "now": a day-old token
  // is refused in its last minute, exactly five minutes is allowed, one second
  // more is not, and an expiry at or before issue is never valid.
  const dayOld = signConsoleSignInToken(config, {
    ...claims,
    iat: claims.iat - 86_400,
    exp: claims.iat + 60,
  });
  assert.equal(verify({}, now, dayOld), null);
  const exactlyMax = signConsoleSignInToken(config, {
    ...claims,
    exp: claims.iat + CONSOLE_SIGN_IN_MAX_TTL_SECONDS,
  });
  assert.ok(verify({}, now, exactlyMax));
  const oneOver = signConsoleSignInToken(config, {
    ...claims,
    exp: claims.iat + CONSOLE_SIGN_IN_MAX_TTL_SECONDS + 1,
  });
  assert.equal(verify({}, now, oneOver), null);
  const inverted = signConsoleSignInToken(config, {
    ...claims,
    iat: claims.iat + 30,
    exp: claims.iat + 10,
  });
  assert.equal(verify({}, now, inverted), null);
  const instant = signConsoleSignInToken(config, { ...claims, iat: claims.exp });
  assert.equal(verify({}, now, instant), null);
  const extraClaim = signConsoleSignInToken(config, {
    ...claims,
    role: "owner",
  } as typeof claims);
  assert.equal(verify({}, now, extraClaim), null);
  const badEmail = signConsoleSignInToken(config, { ...claims, email: "nope" });
  assert.equal(verify({}, now, badEmail), null);
});

test("hosting console configuration is optional and fails closed", () => {
  const env = {
    OWNEVERYTHING_AUTH_MODE: "local",
    OWNEVERYTHING_PUBLIC_URL: "https://acme.example.test",
    OWNEVERYTHING_AUTH_SECRET: "a".repeat(40),
    OWNEVERYTHING_ORGANIZATION_ID: "example",
  };
  // Unset: a self-hosted installation has no console and no sign-in endpoint.
  assert.equal(readAuthConfig(env)?.console, undefined);
  // The address alone adds links only.
  assert.deepEqual(
    readAuthConfig({
      ...env,
      OWNEVERYTHING_CLOUD_CONSOLE_URL: "https://console.example.test/",
    })?.console,
    { url: "https://console.example.test", signIn: false },
  );
  assert.deepEqual(
    readAuthConfig({
      ...env,
      OWNEVERYTHING_CLOUD_CONSOLE_URL: "https://console.example.test",
      OWNEVERYTHING_CLOUD_CONSOLE_SSO: "1",
    })?.console,
    { url: "https://console.example.test", signIn: true },
  );
  // Any value but "1" leaves sign-in off.
  assert.equal(
    readAuthConfig({
      ...env,
      OWNEVERYTHING_CLOUD_CONSOLE_URL: "https://console.example.test",
      OWNEVERYTHING_CLOUD_CONSOLE_SSO: "true",
    })?.console?.signIn,
    false,
  );
  // Sign-in with no console, a plain-HTTP console, or a path is refused.
  assert.throws(() =>
    readAuthConfig({ ...env, OWNEVERYTHING_CLOUD_CONSOLE_SSO: "1" }),
  );
  assert.throws(() =>
    readAuthConfig({
      ...env,
      OWNEVERYTHING_CLOUD_CONSOLE_URL: "http://console.example.test",
    }),
  );
  assert.throws(() =>
    readAuthConfig({
      ...env,
      OWNEVERYTHING_CLOUD_CONSOLE_URL: "https://console.example.test/app",
    }),
  );
  // Company-SSO-only installations never accept another party's sign-in.
  assert.throws(() =>
    readAuthConfig({
      ...env,
      OWNEVERYTHING_AUTH_MODE: "oidc",
      OWNEVERYTHING_OIDC_DISCOVERY_URL: "https://idp.example.test/.well-known/openid-configuration",
      OWNEVERYTHING_OIDC_CLIENT_ID: "client",
      OWNEVERYTHING_OIDC_CLIENT_SECRET: "client-secret",
      OWNEVERYTHING_CLOUD_CONSOLE_URL: "https://console.example.test",
      OWNEVERYTHING_CLOUD_CONSOLE_SSO: "1",
    }),
  );
});
