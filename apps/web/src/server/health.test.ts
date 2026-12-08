import { test } from "node:test";
import assert from "node:assert/strict";
import { createWorkspace, healthResponse } from "@owneverything/host/server";
import { serverHost } from "./workspace.ts";

const url = process.env["DATABASE_URL"];
const secret = "health-test-secret-not-for-production-value";
const unreachable = "postgres://health:unused@127.0.0.1:1/unreachable";
const env = (databaseUrl: string) => ({
  OWNEVERYTHING_AUTH_MODE: "local",
  OWNEVERYTHING_PUBLIC_URL: "http://127.0.0.1:3000",
  OWNEVERYTHING_AUTH_SECRET: secret,
  OWNEVERYTHING_ORGANIZATION_ID: "health-test",
  DATABASE_URL: databaseUrl,
});

async function read(response: Response) {
  assert.equal(response.headers.get("cache-control"), "no-store");
  const text = await response.text();
  assert.ok(!text.includes(secret), "health must not expose configuration");
  assert.ok(!text.includes("postgres"), "health must not expose the database");
  return { status: response.status, body: JSON.parse(text) as unknown };
}

test("demo mode is healthy without a database", async () => {
  assert.deepEqual(await read(await healthResponse(() => null)), {
    status: 200,
    body: { status: "ok", mode: "demo" },
  });
});

test("partial configuration reports unavailable without details", async () => {
  const response = await healthResponse(() => {
    throw new Error(`Invalid authentication configuration ${secret}`);
  });
  assert.deepEqual(await read(response), {
    status: 503,
    body: { status: "unavailable", mode: "misconfigured" },
  });
});

test("an unreachable database returns 503", async () => {
  const workspace = createWorkspace(env(unreachable), serverHost);
  try {
    assert.deepEqual(await read(await healthResponse(() => workspace)), {
      status: 503,
      body: { status: "unavailable", mode: "local", database: "unavailable" },
    });
  } finally {
    await workspace?.platform.close();
  }
});

test("a stalled database check times out as unavailable", async () => {
  const workspace = createWorkspace(env(unreachable), serverHost);
  assert.ok(workspace);
  const stalled = {
    ...workspace,
    platform: { ...workspace.platform, db: { execute: () => new Promise(() => {}) } },
  } as unknown as typeof workspace;
  try {
    const response = await healthResponse(() => stalled, 10);
    assert.equal(response.status, 503);
  } finally {
    await workspace.platform.close();
  }
});

test(
  "a configured workspace reports a reachable database",
  { skip: url ? false : "DATABASE_URL not set" },
  async () => {
    const workspace = createWorkspace(env(url!), serverHost);
    try {
      assert.deepEqual(await read(await healthResponse(() => workspace)), {
        status: 200,
        body: { status: "ok", mode: "local", database: "ok" },
      });
    } finally {
      await workspace?.platform.close();
    }
  },
);
