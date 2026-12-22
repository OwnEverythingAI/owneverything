import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_SESSION_TTL_SECONDS,
  DEFAULT_SESSION_UPDATE_AGE_SECONDS,
  MAX_SESSION_TTL_SECONDS,
  MIN_SESSION_TTL_SECONDS,
  readAuthConfig,
  resolveSessionConfig,
} from "./config.ts";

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

test("session TTL defaults to 30 days sliding and validates OWNEVERYTHING_SESSION_TTL_SECONDS fail-closed", () => {
  const baseEnv = {
    OWNEVERYTHING_AUTH_MODE: "local",
    OWNEVERYTHING_PUBLIC_URL: "http://127.0.0.1:3000",
    OWNEVERYTHING_AUTH_SECRET: "a".repeat(40),
    OWNEVERYTHING_ORGANIZATION_ID: "example",
  };

  const defaultCfg = readAuthConfig(baseEnv)!;
  assert.equal(defaultCfg.sessionTtlSeconds, undefined);
  assert.deepEqual(resolveSessionConfig(defaultCfg), {
    expiresIn: DEFAULT_SESSION_TTL_SECONDS,
    updateAge: DEFAULT_SESSION_UPDATE_AGE_SECONDS,
  });
  assert.equal(DEFAULT_SESSION_TTL_SECONDS, 60 * 60 * 24 * 30);
  assert.equal(DEFAULT_SESSION_UPDATE_AGE_SECONDS, 60 * 60 * 24);

  const oneDayCfg = readAuthConfig({
    ...baseEnv,
    OWNEVERYTHING_SESSION_TTL_SECONDS: "86400",
  })!;
  assert.equal(oneDayCfg.sessionTtlSeconds, 86400);
  assert.deepEqual(resolveSessionConfig(oneDayCfg), {
    expiresIn: 86400,
    updateAge: 21600,
  });

  const minCfg = readAuthConfig({
    ...baseEnv,
    OWNEVERYTHING_SESSION_TTL_SECONDS: String(MIN_SESSION_TTL_SECONDS),
  })!;
  assert.deepEqual(resolveSessionConfig(minCfg), {
    expiresIn: MIN_SESSION_TTL_SECONDS,
    updateAge: Math.floor(MIN_SESSION_TTL_SECONDS / 4),
  });

  const maxCfg = readAuthConfig({
    ...baseEnv,
    OWNEVERYTHING_SESSION_TTL_SECONDS: String(MAX_SESSION_TTL_SECONDS),
  })!;
  assert.deepEqual(resolveSessionConfig(maxCfg), {
    expiresIn: MAX_SESSION_TTL_SECONDS,
    updateAge: DEFAULT_SESSION_UPDATE_AGE_SECONDS,
  });

  for (const invalid of [
    "0",
    "-3600",
    "abc",
    "3600.5",
    String(MIN_SESSION_TTL_SECONDS - 1),
    String(MAX_SESSION_TTL_SECONDS + 1),
  ]) {
    assert.throws(
      () =>
        readAuthConfig({
          ...baseEnv,
          OWNEVERYTHING_SESSION_TTL_SECONDS: invalid,
        }),
      /sessionTtlSeconds/,
      `Expected OWNEVERYTHING_SESSION_TTL_SECONDS=${invalid} to fail closed`,
    );
  }
});
