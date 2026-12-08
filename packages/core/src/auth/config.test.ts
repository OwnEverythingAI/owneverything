import { test } from "node:test";
import assert from "node:assert/strict";
import { readAuthConfig } from "./config.ts";

test("auth configuration fails closed and never exposes secrets", () => {
  assert.equal(readAuthConfig({}), null);
  assert.throws(
    () => readAuthConfig({ OWNEVERYTHING_AUTH_SECRET: "private-test-value" }),
    (error) =>
      error instanceof Error && !error.message.includes("private-test-value"),
  );
  const env = {
    OWNEVERYTHING_AUTH_MODE: "local",
    OWNEVERYTHING_PUBLIC_URL: "http://127.0.0.1:3000",
    OWNEVERYTHING_AUTH_SECRET: "a".repeat(40),
    OWNEVERYTHING_ORGANIZATION_ID: "example",
  };
  assert.equal(readAuthConfig(env)?.mode, "local");
  assert.throws(() =>
    readAuthConfig({ ...env, OWNEVERYTHING_PUBLIC_URL: "http://public.example.com" }),
  );
  assert.throws(() =>
    readAuthConfig({ ...env, OWNEVERYTHING_PUBLIC_URL: "https://example.com/extra" }),
  );
  assert.throws(() => readAuthConfig({ ...env, OWNEVERYTHING_AUTH_MODE: "oidc" }));
});
