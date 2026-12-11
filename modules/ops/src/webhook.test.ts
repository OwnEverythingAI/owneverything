import { test } from "node:test";
import assert from "node:assert/strict";
import { ActionError } from "@owneverything/core";
import {
  createOpsAlertHandler,
  MAX_ALERT_BODY_BYTES,
  OPS_ALERT_SERVICE_PERMISSIONS,
  signAlert,
  type StoredAlertSecret,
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
    permissions: ["ops:ingest", "project:read", "project:write", "support:write"],
  });
  assert.deepEqual(
    (principal as { permissions: string[] }).permissions,
    [...OPS_ALERT_SERVICE_PERMISSIONS],
  );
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

test("a stored secret verifies its source and takes precedence over a host binding", async () => {
  const storedSecret = "oeops_stored-secret-for-unit-tests-0123456789abcdef";
  const lookups: string[] = [];
  const stored = {
    organizationId: "workspace-stored",
    async secret(sourceKey: string): Promise<StoredAlertSecret> {
      lookups.push(sourceKey);
      return sourceKey === "production" || sourceKey === "selfserve"
        ? { status: "stored", secret: storedSecret }
        : { status: "none" };
    },
  };
  const body = JSON.stringify(alert);
  const { calls, runtime } = recorder();

  // Stored secrets alone are a complete configuration.
  const selfServe = createOpsAlertHandler(runtime, { stored }, () => now);
  assert.equal(
    (await selfServe(request(body, { key: storedSecret }), "selfserve")).status,
    200,
  );
  assert.equal(
    (calls[0]![2] as { organizationId: string }).organizationId,
    "workspace-stored",
  );
  assert.equal((await selfServe(request(body), "selfserve")).status, 401);
  assert.equal(
    (await selfServe(request(body, { key: storedSecret }), "unknown")).status,
    401,
  );
  // A malformed key or signature is refused before any lookup.
  lookups.length = 0;
  assert.equal(
    (await selfServe(request(body, { key: storedSecret }), "Not A Key")).status,
    401,
  );
  assert.equal(
    (await selfServe(request(body, { signature: "v1=nothex" }), "selfserve")).status,
    401,
  );
  assert.deepEqual(lookups, []);

  // "production" is in both places: only the stored secret verifies it.
  const both = createOpsAlertHandler(runtime, { ...config, stored }, () => now);
  assert.equal((await both(request(body), "production")).status, 401);
  assert.equal(
    (await both(request(body, { key: storedSecret }), "production")).status,
    200,
  );
  // "staging" has no stored secret, so its host binding still applies.
  assert.equal(
    (
      await both(
        request(body, { key: "another-disposable-alert-secret-for-tests" }),
        "staging",
      )
    ).status,
    200,
  );
  assert.equal(
    (calls.at(-1)![2] as { organizationId: string }).organizationId,
    "workspace-b",
  );

  // A store that cannot be read is retryable and echoes nothing.
  const failing = createOpsAlertHandler(
    runtime,
    {
      stored: {
        organizationId: "workspace-stored",
        secret: async () => {
          throw new Error("database password=hunter2 unavailable");
        },
      },
    },
    () => now,
  );
  const unavailable = await failing(request(body), "production");
  assert.equal(unavailable.status, 503);
  assert.ok(!(await unavailable.text()).includes("hunter2"));
  // Neither host bindings nor stored secrets is not a configuration.
  assert.throws(() => createOpsAlertHandler(runtime, {} as never));
});

test("a stored secret that cannot be opened never falls back to the host binding", async () => {
  const body = JSON.stringify(alert);
  const { calls, runtime } = recorder();
  const logged: string[] = [];
  let clock = now;
  // "production" has a host binding and a stored secret that no longer opens,
  // as after a rotation followed by a change of encryption key.
  const handle = createOpsAlertHandler(
    runtime,
    {
      ...config,
      stored: {
        organizationId: "workspace-a",
        secret: async (sourceKey) =>
          sourceKey === "production" ? { status: "unreadable" } : { status: "none" },
      },
      log: (message) => logged.push(message),
    },
    () => clock,
  );
  // The host secret the owner believes is retired does not verify.
  const refused = await handle(request(body), "production");
  assert.equal(refused.status, 401);
  // It answers exactly as an unknown key does.
  const unknown = await handle(request(body), "unknown");
  assert.equal(unknown.status, 401);
  assert.equal(await refused.text(), await unknown.text());
  assert.equal(calls.length, 0);
  // The operator is told once per interval, without any secret.
  assert.equal((await handle(request(body), "production")).status, 401);
  assert.equal(logged.length, 1);
  assert.match(logged[0]!, /"production".*cannot be opened/);
  assert.ok(!logged[0]!.includes(secret));
  clock += 61_000;
  assert.equal(
    (await handle(request(body, { timestamp: "1800000061" }), "production")).status,
    401,
  );
  assert.equal(logged.length, 2);
  // A key with no stored secret keeps its host binding.
  assert.equal(
    (
      await handle(
        request(body, {
          key: "another-disposable-alert-secret-for-tests",
          timestamp: "1800000061",
        }),
        "staging",
      )
    ).status,
    200,
  );
});

test("until the signature verifies, a known key answers exactly as an unknown one", async () => {
  const { calls, runtime } = recorder();
  const storedSecret = "oeops_stored-secret-for-unit-tests-0123456789abcdef";
  const handle = createOpsAlertHandler(
    runtime,
    {
      ...config,
      stored: {
        organizationId: "workspace-stored",
        secret: async (sourceKey) =>
          sourceKey === "selfserve"
            ? { status: "stored", secret: storedSecret }
            : { status: "none" },
      },
    },
    () => now,
  );
  const guess = `v1=${"0".repeat(64)}`;
  const probes: Record<string, () => Request> = {
    "wrong content type": () =>
      request(JSON.stringify(alert), { signature: guess, contentType: "text/plain" }),
    "empty body": () => request("", { signature: guess }),
    "not JSON": () => request("{not json", { signature: guess }),
    "invalid payload": () =>
      request(JSON.stringify({ ...alert, severity: "nope" }), { signature: guess }),
    "no body at all": () =>
      new Request("https://example.test/api/ops/alerts/production", {
        method: "POST",
        headers: {
          "x-owneverything-timestamp": "1800000000",
          "x-owneverything-signature": guess,
        },
      }),
    oversized: () =>
      request(JSON.stringify({ ...alert, text: "x".repeat(MAX_ALERT_BODY_BYTES) }), {
        signature: guess,
      }),
  };
  for (const [name, probe] of Object.entries(probes)) {
    const answers: string[] = [];
    // A host-bound key, a key with a stored secret, and a key nobody registered.
    for (const sourceKey of ["production", "selfserve", "unknown"]) {
      const response = await handle(probe(), sourceKey);
      answers.push(`${response.status} ${await response.text()}`);
    }
    assert.equal(new Set(answers).size, 1, `${name}: ${answers.join(" | ")}`);
    assert.match(answers[0]!, name === "oversized" ? /^413 / : /^401 /, name);
  }
  assert.equal(calls.length, 0);
  // Once the signature verifies, the request is judged on its content.
  assert.equal(
    (
      await handle(
        request(JSON.stringify(alert), { key: storedSecret, contentType: "text/plain" }),
        "selfserve",
      )
    ).status,
    415,
  );
  assert.equal(
    (await handle(request("{not json", { key: storedSecret }), "selfserve")).status,
    400,
  );
});
