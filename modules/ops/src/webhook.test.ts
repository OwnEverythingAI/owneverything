import { test } from "node:test";
import assert from "node:assert/strict";
import { ActionError } from "@owneverything/core";
import {
  createOpsAlertHandler,
  MAX_ALERT_BODY_BYTES,
  signAlert,
} from "./webhook.ts";

const secret = "disposable-alert-secret-for-unit-tests-only";
const config = {
  sources: [
    { key: "production", organizationId: "workspace-a", secret },
    {
      key: "staging",
      organizationId: "workspace-b",
      secret: "another-disposable-alert-secret-for-tests",
    },
  ],
};
const now = 1800000000000;
const alert = {
  version: 1,
  name: "HighErrorRate",
  fingerprint: "api:error-rate",
  severity: "critical",
  status: "firing",
  title: "Error rate above threshold",
  text: "Private sender text",
  labels: { service: "api", release: "2026.10.31" },
  url: "https://monitoring.example.test/alerts/1",
  timestamp: "2027-01-15T08:00:00Z",
};
function request(
  body: string,
  {
    key = secret,
    timestamp = "1800000000",
    signature,
    contentType = "application/json",
  }: {
    key?: string;
    timestamp?: string;
    signature?: string;
    contentType?: string;
  } = {},
) {
  return new Request("https://example.test/api/ops/alerts/production", {
    method: "POST",
    headers: {
      "content-type": contentType,
      "x-owneverything-timestamp": timestamp,
      "x-owneverything-signature":
        signature ?? signAlert(key, timestamp, body),
    },
    body,
  });
}
function recorder(result: unknown = { alertId: null, applied: true }) {
  const calls: unknown[][] = [];
  return {
    calls,
    runtime: {
      async execute(...args: unknown[]) {
        calls.push(args);
        if (result instanceof Error) throw result;
        return result;
      },
    },
  };
}

test("signatures cover the exact bytes, the timestamp window and the bound source", async () => {
  const { calls, runtime } = recorder();
  const handle = createOpsAlertHandler(runtime, config, () => now);
  const body = JSON.stringify(alert);
  assert.equal((await handle(request(body), "production")).status, 200);
  assert.equal(calls.length, 1);
  const [action, input, principal, retryKey] = calls[0]!;
  assert.equal(action, "ops.alert.ingest");
  assert.deepEqual((input as { sourceKey: string }).sourceKey, "production");
  // The workspace comes from host configuration, never the body.
  assert.deepEqual(principal, {
    organizationId: "workspace-a",
    actor: { kind: "service", id: "ops.alerts" },
    permissions: ["ops:ingest", "support:write"],
  });
  assert.match(String(retryKey), /^ops:production:[a-f0-9]{64}$/);

  // A semantically identical body with different bytes fails the original signature.
  const reformatted = JSON.stringify(alert, null, 2);
  assert.equal(
    (
      await handle(
        request(reformatted, { signature: signAlert(secret, "1800000000", body) }),
        "production",
      )
    ).status,
    401,
  );
  assert.equal(
    (await handle(request(body, { key: "wrong-secret-value-for-this-test" }), "production"))
      .status,
    401,
  );
  // Another source's secret cannot write to this source or workspace.
  assert.equal(
    (
      await handle(
        request(body, { key: "another-disposable-alert-secret-for-tests" }),
        "production",
      )
    ).status,
    401,
  );
  assert.equal((await handle(request(body), "unknown")).status, 401);
  assert.equal(
    (await handle(request(body, { timestamp: "1799999000" }), "production")).status,
    401,
  );
  assert.equal(
    (await handle(request(body, { signature: "v1=nothex" }), "production")).status,
    401,
  );
  assert.equal(
    (await handle(request(body, { contentType: "text/plain" }), "production")).status,
    415,
  );
  assert.equal(
    (
      await handle(
        new Request("https://example.test/api/ops/alerts/production"),
        "production",
      )
    ).status,
    405,
  );
  assert.equal(calls.length, 1);

  // Identical bytes, re-signed later, reuse one retry key.
  await handle(request(body, { timestamp: "1800000100" }), "production");
  assert.equal(calls[1]![3], retryKey);
});

test("bodies are bounded and malformed payloads return sanitized 400s", async () => {
  const { calls, runtime } = recorder();
  const handle = createOpsAlertHandler(runtime, config, () => now);
  const large = JSON.stringify({
    ...alert,
    text: "x".repeat(MAX_ALERT_BODY_BYTES),
  });
  assert.equal((await handle(request(large), "production")).status, 413);
  const invalidJson = await handle(request("{not json"), "production");
  assert.equal(invalidJson.status, 400);
  assert.deepEqual(await invalidJson.json(), { error: "Invalid JSON" });
  const secretValue = "do-not-echo-this-value";
  const invalid = await handle(
    request(
      JSON.stringify({
        ...alert,
        severity: secretValue,
        organizationId: "workspace-b",
      }),
    ),
    "production",
  );
  assert.equal(invalid.status, 400);
  const text = await invalid.text();
  assert.ok(!text.includes(secretValue));
  const parsed = JSON.parse(text) as {
    error: string;
    issues: { path: string; code: string }[];
  };
  assert.equal(parsed.error, "Invalid alert payload");
  assert.ok(parsed.issues.some((issue) => issue.path === "severity"));
  // Unknown fields, including an attempted workspace selector, are rejected.
  assert.ok(parsed.issues.some((issue) => issue.code === "unrecognized_keys"));
  assert.equal(calls.length, 0);
});

test("acknowledges only after the action commits and maps failures without leaking them", async () => {
  let release!: (value: unknown) => void;
  const pending = new Promise((resolve) => (release = resolve));
  let settled = false;
  const handle = createOpsAlertHandler(
    { execute: () => pending },
    config,
    () => now,
  );
  const response = handle(request(JSON.stringify(alert)), "production").then(
    (value) => {
      settled = true;
      return value;
    },
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(settled, false);
  release({ alertId: "4f8c0d1e-5c63-4e1a-9b31-2f7d7f0c2a11", applied: true });
  assert.equal((await response).status, 200);

  const failures: [unknown, number][] = [
    [new Error("database password=hunter2 unavailable"), 503],
    [new ActionError("FORBIDDEN", "Alert source is disabled"), 403],
    [new ActionError("NOT_FOUND", "Alert source is not configured"), 404],
  ];
  for (const [error, status] of failures) {
    const failing = createOpsAlertHandler(
      recorder(error).runtime,
      config,
      () => now,
    );
    const result = await failing(request(JSON.stringify(alert)), "production");
    assert.equal(result.status, status);
    const text = await result.text();
    assert.ok(!text.includes("hunter2"));
    assert.ok(!text.includes("Private sender text"));
  }
});
