import { test } from "node:test";
import assert from "node:assert/strict";
import { ActionError, type Principal } from "@owneverything/core";
import {
  createGitHubAppCallbackHandler,
  createGitHubWebhookHandler,
  MAX_GITHUB_BODY_BYTES,
  normalizeGitHubEvent,
  normalizeGitHubInstallationEvent,
  signGitHub,
  signGitHubAppState,
  signGitHubInstallationEntitlementProof,
  verifyGitHubAppState,
  verifyGitHubInstallationEntitlementProof,
} from "./webhook.ts";
import { detectReferences } from "./references.ts";

const secret = "disposable-github-secret-for-unit-tests-only";
const config = { organizationId: "workspace-a", secret };
const sha = "a".repeat(40);
const pullRequest = (fields: object = {}, action = "opened") => ({
  action,
  repository: { name: "example-app", owner: { login: "example-org" } },
  pull_request: {
    number: 7,
    title: "Export records ONB-12",
    body: "Private pull request body",
    state: "open",
    merged: false,
    draft: false,
    user: { login: "octo-dev" },
    html_url: "https://github.com/example-org/example-app/pull/7",
    head: { ref: "feat/onb-12-export", sha },
    requested_reviewers: [{ login: "Reviewer-One" }],
    created_at: "2026-10-31T08:00:00Z",
    updated_at: "2026-10-31T08:00:00Z",
    closed_at: null,
    merged_at: null,
    diff_url: "https://github.com/example-org/example-app/pull/7.diff",
    ...fields,
  },
  sender: { login: "octo-dev" },
  installation: { id: 1 },
});
function request(
  body: string,
  {
    key = secret,
    event = "pull_request",
    delivery = "4f8c0d1e-5c63-11ef-9b31-2f7d7f0c2a11",
    signature,
    contentType = "application/json",
  }: {
    key?: string;
    event?: string;
    delivery?: string;
    signature?: string;
    contentType?: string;
  } = {},
) {
  return new Request("https://example.test/api/github/events", {
    method: "POST",
    headers: {
      "content-type": contentType,
      "x-github-event": event,
      "x-github-delivery": delivery,
      "x-github-hook-id": "123",
      "x-hub-signature-256": signature ?? signGitHub(key, body),
    },
    body,
  });
}
function recorder(result: unknown = { itemId: null, applied: true }) {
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

test("signatures cover the exact bytes and the workspace comes from configuration", async () => {
  const { calls, runtime } = recorder();
  const handle = createGitHubWebhookHandler(runtime, config);
  const body = JSON.stringify(pullRequest());
  assert.equal((await handle(request(body))).status, 200);
  assert.equal(calls.length, 1);
  const [action, input, principal, retryKey] = calls[0]!;
  assert.equal(action, "github.event.ingest");
  assert.deepEqual(principal, {
    organizationId: "workspace-a",
    actor: { kind: "service", id: "github.events" },
    permissions: ["github:ingest", "project:read", "support:read"],
  });
  assert.equal(retryKey, "github:4f8c0d1e-5c63-11ef-9b31-2f7d7f0c2a11");
  const stored = input as { hookId: string; event: Record<string, unknown> };
  assert.equal(stored.hookId, "123");
  // Only the documented fields reach the action: no diff URLs, installation or sender objects.
  assert.ok(!JSON.stringify(input).includes("diff"));
  assert.ok(!JSON.stringify(input).includes("installation"));
  assert.deepEqual(stored.event["requestedReviewers"], ["Reviewer-One"]);

  const reformatted = JSON.stringify(pullRequest(), null, 2);
  assert.equal(
    (await handle(request(reformatted, { signature: signGitHub(secret, body) }))).status,
    401,
  );
  assert.equal(
    (await handle(request(body, { key: "wrong-secret-value-for-this-test-only" }))).status,
    401,
  );
  assert.equal((await handle(request(body, { signature: "sha256=nothex" }))).status, 401);
  assert.equal((await handle(request(body, { signature: "" }))).status, 401);
  assert.equal((await handle(request(body, { contentType: "application/x-www-form-urlencoded" }))).status, 415);
  assert.equal(
    (await handle(new Request("https://example.test/api/github/events"))).status,
    405,
  );
  assert.equal((await handle(request(body, { delivery: "bad delivery" }))).status, 400);
  assert.equal(calls.length, 1);
});

test("unknown events and actions are acknowledged with 202 and never ingested", async () => {
  const { calls, runtime } = recorder();
  const handle = createGitHubWebhookHandler(runtime, config);
  const ping = await handle(request(JSON.stringify({ zen: "Keep it simple" }), { event: "ping" }));
  assert.equal(ping.status, 200);
  for (const [event, body] of [
    ["push", { ref: "refs/heads/main" }],
    ["check_suite", { action: "completed" }],
    ["pull_request", pullRequest({}, "labeled")],
    ["release", { action: "created" }],
    ["workflow_run", { action: "requested" }],
  ] as const) {
    const response = await handle(request(JSON.stringify(body), { event }));
    assert.equal(response.status, 202, event);
    assert.deepEqual(await response.json(), { ok: true, ignored: true });
  }
  // Pull requests also arrive as issue events; only the pull_request event records them.
  const prIssue = {
    action: "opened",
    repository: { name: "example-app", owner: { login: "example-org" } },
    issue: {
      number: 7,
      title: "t",
      body: null,
      state: "open",
      user: null,
      html_url: "https://github.com/example-org/example-app/pull/7",
      pull_request: {},
      created_at: "2026-10-31T08:00:00Z",
      updated_at: "2026-10-31T08:00:00Z",
    },
  };
  assert.equal((await handle(request(JSON.stringify(prIssue), { event: "issues" }))).status, 202);
  assert.equal(calls.length, 0);
});

test("bodies are bounded and malformed payloads return sanitized 400s", async () => {
  const { calls, runtime } = recorder();
  const handle = createGitHubWebhookHandler(runtime, config);
  const large = JSON.stringify(pullRequest({ body: "x".repeat(MAX_GITHUB_BODY_BYTES) }));
  assert.equal((await handle(request(large))).status, 413);
  const invalidJson = await handle(request("{not json"));
  assert.equal(invalidJson.status, 400);
  assert.deepEqual(await invalidJson.json(), { error: "Invalid JSON" });
  const secretValue = "do-not-echo-this-value";
  const invalid = await handle(
    request(JSON.stringify(pullRequest({ state: secretValue, html_url: "http://insecure.example" }))),
  );
  assert.equal(invalid.status, 400);
  const text = await invalid.text();
  assert.ok(!text.includes(secretValue));
  assert.ok(!text.includes("Private pull request body"));
  const parsed = JSON.parse(text) as { error: string; issues: { path: string; code: string }[] };
  assert.equal(parsed.error, "Invalid GitHub payload");
  assert.ok(parsed.issues.some((issue) => issue.path === "pull_request.state"));
  assert.equal(calls.length, 0);

  // Long bodies are truncated to 4,000 characters and marked.
  const long = normalizeGitHubEvent("pull_request", pullRequest({ body: "y".repeat(5000) }));
  assert.ok(!long.ignored);
  if (!long.ignored) {
    assert.equal((long.event as { body: string }).body.length, 4000);
    assert.equal((long.event as { bodyTruncated: boolean }).bodyTruncated, true);
  }
});

test("acknowledges only after the action commits and maps failures without leaking them", async () => {
  let release!: (value: unknown) => void;
  const pending = new Promise((resolve) => (release = resolve));
  let settled = false;
  const handle = createGitHubWebhookHandler({ execute: () => pending }, config);
  const response = handle(request(JSON.stringify(pullRequest()))).then((value) => {
    settled = true;
    return value;
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(settled, false);
  release({ itemId: "4f8c0d1e-5c63-4e1a-9b31-2f7d7f0c2a11", applied: true });
  assert.equal((await response).status, 200);

  const failures: [unknown, number][] = [
    [new Error("database password=hunter2 unavailable"), 503],
    [new ActionError("FORBIDDEN", "Repository is disabled"), 403],
    [new ActionError("NOT_FOUND", "Repository is not connected"), 404],
  ];
  for (const [error, status] of failures) {
    const failing = createGitHubWebhookHandler(recorder(error).runtime, config);
    const result = await failing(request(JSON.stringify(pullRequest())));
    assert.equal(result.status, status);
    const text = await result.text();
    assert.ok(!text.includes("hunter2"));
    assert.ok(!text.includes("Private pull request body"));
  }
});

test("normalization records action timestamps, merge state, releases and workflow runs", () => {
  const merged = normalizeGitHubEvent(
    "pull_request",
    pullRequest(
      {
        state: "closed",
        merged: true,
        merged_at: "2026-10-31T10:00:00Z",
        closed_at: "2026-10-31T10:00:00Z",
        updated_at: "2026-10-31T10:00:01Z",
      },
      "closed",
    ),
  );
  assert.ok(!merged.ignored);
  if (!merged.ignored) {
    assert.equal(merged.event.kind, "pull_request");
    assert.equal((merged.event as { merged: boolean }).merged, true);
    assert.equal(merged.event.occurredAt, "2026-10-31T10:00:00Z");
  }
  const release = normalizeGitHubEvent("release", {
    action: "published",
    repository: { name: "example-app", owner: { login: "example-org" } },
    release: {
      id: 99,
      tag_name: "v1.2.0",
      name: "Version 1.2.0",
      target_commitish: "main",
      author: { login: "octo-dev" },
      html_url: "https://github.com/example-org/example-app/releases/tag/v1.2.0",
      published_at: "2026-10-31T11:00:00Z",
      body: "Release notes are not stored",
    },
  });
  assert.ok(!release.ignored);
  if (!release.ignored) assert.ok(!JSON.stringify(release).includes("Release notes"));
  const run = normalizeGitHubEvent("workflow_run", {
    action: "completed",
    repository: { name: "example-app", owner: { login: "example-org" } },
    workflow_run: {
      id: 5,
      run_number: 41,
      name: "CI",
      conclusion: "failure",
      head_branch: "main",
      head_sha: sha,
      actor: { login: "dependabot[bot]" },
      html_url: "https://github.com/example-org/example-app/actions/runs/5",
      updated_at: "2026-10-31T12:00:00Z",
    },
  });
  assert.ok(!run.ignored);
  if (!run.ignored)
    assert.equal((run.event as { conclusion: string }).conclusion, "failure");
});

test("reference detection finds identifiers and explicit record references", () => {
  const task = "0c4b1a2e-5c63-4e1a-9b31-2f7d7f0c2a11";
  const ticket = "9a8b7c6d-5c63-4e1a-9b31-2f7d7f0c2a11";
  const found = detectReferences({
    branch: "feat/onb-12-export",
    title: "Fix SUP-3 and ops-4",
    body: `Closes task:${task.toUpperCase()} and Ticket:${ticket}. Unrelated: x-onb-99`,
  });
  assert.deepEqual(found.tasks, [task]);
  assert.deepEqual(found.tickets, [ticket]);
  // Lowercase identifiers count only in branch names.
  assert.deepEqual(found.identifiers, ["ONB-12", "SUP-3"]);
  const many = detectReferences({
    branch: null,
    title: "",
    body: Array.from({ length: 30 }, (_, i) => `AB-${i + 1}`).join(" "),
  });
  assert.equal(many.identifiers.length, 10);
});

test("installation and installation_repositories webhooks verify signature and route to github.installation.webhook", async () => {
  const { calls, runtime } = recorder({
    installationId: "11111111-1111-4111-8111-111111111111",
    applied: true,
    change: "suspended",
  });
  const handle = createGitHubWebhookHandler(runtime, config);

  const suspendBody = JSON.stringify({
    action: "suspend",
    installation: {
      id: 987654,
      account: { login: "acme-org", type: "Organization" },
      repository_selection: "selected",
      suspended_at: "2026-12-19T12:00:00Z",
    },
  });
  const res = await handle(
    request(suspendBody, {
      event: "installation",
      delivery: "8b1f2c3d-5c63-11ef-9b31-2f7d7f0c2a22",
    }),
  );
  assert.equal(res.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]![0], "github.installation.webhook");
  assert.equal(calls[0]![3], "github:8b1f2c3d-5c63-11ef-9b31-2f7d7f0c2a22");
  assert.deepEqual(calls[0]![2], {
    organizationId: "workspace-a",
    actor: { kind: "service", id: "github.events" },
    permissions: ["github:ingest"],
  });

  const reposAddedBody = JSON.stringify({
    action: "added",
    repository_selection: "selected",
    installation: { id: 987654 },
    repositories_added: [
      { id: 101, name: "app", full_name: "acme-org/app" },
    ],
    repositories_removed: [],
  });
  const res2 = await handle(
    request(reposAddedBody, {
      event: "installation_repositories",
      delivery: "9c2e3d4f-5c63-11ef-9b31-2f7d7f0c2a33",
    }),
  );
  assert.equal(res2.status, 200);
  assert.equal(calls.length, 2);

  const ignored = await handle(
    request(JSON.stringify({ action: "unknown_action", installation: { id: 1 } }), {
      event: "installation",
      delivery: "1a2b3c4d-5c63-11ef-9b31-2f7d7f0c2a44",
    }),
  );
  assert.equal(ignored.status, 202);
  assert.equal(calls.length, 2);

  const norm = normalizeGitHubInstallationEvent("installation_repositories", {
    action: "removed",
    installation: { id: 987654, repository_selection: "selected" },
    repositories_added: [],
    repositories_removed: [{ id: 101, name: "app", full_name: "acme-org/app" }],
  });
  assert.equal(norm.ignored, false);
  if (!norm.ignored && norm.event.kind === "installation_repositories") {
    assert.equal(norm.event.repositoriesRemoved[0]?.externalId, "101");
  }
});

test("GitHub App callback verifies owner session, HMAC state, installation_id, and deterministic retryKey", async () => {
  const nowMs = Date.UTC(2026, 11, 19, 12, 0, 0);
  const ownerPrincipal: Principal = {
    organizationId: "workspace-a",
    actor: { kind: "user", id: "user-owner-1" },
    permissions: ["github:read", "github:write", "github:configure"],
  };
  const editorPrincipal: Principal = {
    organizationId: "workspace-a",
    actor: { kind: "user", id: "user-editor-1" },
    permissions: ["github:read", "github:write"],
  };
  const state = signGitHubAppState({
    secret,
    organizationId: "workspace-a",
    userId: "user-owner-1",
    nonce: "nonce-value-1234567890",
    returnTo: "https://evil.example/phish",
    nowMs,
  });
  const verified = verifyGitHubAppState({
    secret,
    organizationId: "workspace-a",
    userId: "user-owner-1",
    state,
    nowMs: nowMs + 60_000,
  });
  assert.ok(verified);
  assert.equal(verified?.returnTo, "/github?view=repositories");
  assert.equal(
    verifyGitHubAppState({
      secret,
      organizationId: "workspace-a",
      userId: "user-other",
      state,
      nowMs: nowMs + 60_000,
    }),
    null,
  );
  assert.equal(
    verifyGitHubAppState({
      secret,
      organizationId: "workspace-a",
      userId: "user-owner-1",
      state,
      nowMs: nowMs + 3600_000,
    }),
    null,
  );

  const calls: unknown[][] = [];
  const runtime = {
    async execute(...args: unknown[]) {
      calls.push(args);
      if (args[0] === "github.installation.list") {
        return [];
      }
      return { id: "11111111-1111-4111-8111-111111111111", version: 1 };
    },
  };
  const handler = createGitHubAppCallbackHandler(
    runtime,
    {
      organizationId: "workspace-a",
      secret,
      baseURL: "https://workspace.example.test",
    },
    () => nowMs + 30_000,
    {
      async exchangeUserOAuthCode({ code }) {
        return { accessToken: `tok:${code}` };
      },
      async verifyUserInstallationAccess({ userAccessToken, githubInstallationId }) {
        return userAccessToken === "tok:ok" && githubInstallationId === "456789";
      },
    },
  );

  // Unconfigured OAuth verifier must fail closed with 503 and never call connect
  const unconfiguredHandler = createGitHubAppCallbackHandler(
    runtime,
    {
      organizationId: "workspace-a",
      secret,
      entitlementSecret: "entitlement-hmac-secret-for-tests-32bytes",
      baseURL: "https://workspace.example.test",
    },
    () => nowMs + 30_000,
  );
  const unconfiguredRes = await unconfiguredHandler(
    new Request(`https://workspace.example.test/api/github/app/callback?installation_id=456789&setup_action=install&code=ok&state=${encodeURIComponent(state)}`),
    ownerPrincipal,
  );
  assert.equal(unconfiguredRes.status, 503);
  assert.equal(calls.filter((c) => c[0] === "github.installation.connect").length, 0);

  // Editor rejected
  const editorRes = await handler(
    new Request(`https://workspace.example.test/api/github/app/callback?installation_id=456&code=ok&state=${encodeURIComponent(state)}`),
    editorPrincipal,
  );
  assert.equal(editorRes.status, 403);

  // Invalid state rejected
  const badStateRes = await handler(
    new Request("https://workspace.example.test/api/github/app/callback?installation_id=456&code=ok&state=tampered.sig"),
    ownerPrincipal,
  );
  assert.equal(badStateRes.status, 403);

  // Invalid installation_id rejected
  const badIdRes = await handler(
    new Request(`https://workspace.example.test/api/github/app/callback?installation_id=abc&code=ok&state=${encodeURIComponent(state)}`),
    ownerPrincipal,
  );
  assert.equal(badIdRes.status, 400);

  // Pending approval request handled cleanly
  const reqRes = await handler(
    new Request(`https://workspace.example.test/api/github/app/callback?setup_action=request&state=${encodeURIComponent(state)}`),
    ownerPrincipal,
  );
  assert.equal(reqRes.status, 202);

  // Valid callback connects and produces deterministic retryKey across retries
  const ok1 = await handler(
    new Request(`https://workspace.example.test/api/github/app/callback?installation_id=456789&setup_action=install&code=ok&state=${encodeURIComponent(state)}`),
    ownerPrincipal,
  );
  const ok2 = await handler(
    new Request(`https://workspace.example.test/api/github/app/callback?installation_id=456789&setup_action=install&code=ok&state=${encodeURIComponent(state)}`),
    ownerPrincipal,
  );
  assert.equal(ok1.status, 303);
  assert.equal(
    ok1.headers.get("location"),
    "https://workspace.example.test/github?view=repositories",
  );
  assert.equal(ok2.status, 303);
  const connectCalls = calls.filter((c) => c[0] === "github.installation.connect");
  assert.equal(connectCalls.length, 2);
  assert.equal(connectCalls[0]![3], connectCalls[1]![3]);
  assert.match(String(connectCalls[0]![3]), /^github:app:456789:[0-9a-f]{32}$/);
});

test("GitHub App callback idempotent replay of setup_action=update succeeds with 303 instead of 409 CONFLICT when installation version advances", async () => {
  const nowMs = Date.UTC(2026, 11, 19, 12, 0, 0);
  const ownerPrincipal: Principal = {
    organizationId: "workspace-a",
    actor: { kind: "user", id: "user-owner-1" },
    permissions: ["github:read", "github:write", "github:configure"],
  };
  const state = signGitHubAppState({
    secret,
    organizationId: "workspace-a",
    userId: "user-owner-1",
    nonce: "update-replay-nonce-123456",
    nowMs,
  });

  // Simulate ActionRuntime receipt + input fingerprint check on mutations:
  // a replay with the same retryKey must supply the same action input fingerprint.
  const receipts = new Map<string, { fingerprint: string; result: unknown }>();
  let currentInstallation = {
    id: "11111111-1111-4111-8111-111111111111",
    organizationId: "workspace-a",
    githubInstallationId: "456789",
    accountLogin: "acme-org",
    accountType: "Organization",
    repositorySelection: "selected",
    suspendedAt: null,
    createdAt: "2026-12-19T12:00:00.000Z",
    updatedAt: "2026-12-19T12:00:00.000Z",
    version: 1,
  };

  const runtime = {
    async execute(
      action: string,
      input: unknown,
      _principal: Principal,
      retryKey?: string,
    ) {
      if (action === "github.installation.list") {
        return [currentInstallation];
      }
      if (action === "github.installation.connect") {
        const fp = JSON.stringify({ action, input });
        if (retryKey && receipts.has(retryKey)) {
          const prior = receipts.get(retryKey)!;
          if (prior.fingerprint !== fp) {
            throw new ActionError(
              "CONFLICT",
              "Idempotency key already used for a different request",
            );
          }
          return prior.result;
        }
        currentInstallation = {
          ...currentInstallation,
          version: currentInstallation.version + 1,
        };
        if (retryKey) {
          receipts.set(retryKey, { fingerprint: fp, result: currentInstallation });
        }
        return currentInstallation;
      }
      throw new Error(`Unexpected action ${action}`);
    },
  };

  const handler = createGitHubAppCallbackHandler(
    runtime,
    {
      organizationId: "workspace-a",
      secret,
      baseURL: "https://workspace.example.test",
    },
    () => nowMs + 30_000,
    {
      async exchangeUserOAuthCode({ code }) {
        return { accessToken: `tok:${code}` };
      },
      async verifyUserInstallationAccess({ githubInstallationId }) {
        return githubInstallationId === "456789";
      },
    },
  );
  const url = `https://workspace.example.test/api/github/app/callback?installation_id=456789&setup_action=update&state=${encodeURIComponent(state)}`;

  const first = await handler(new Request(url), ownerPrincipal);
  assert.equal(first.status, 303);

  const replay = await handler(new Request(url), ownerPrincipal);
  assert.equal(
    replay.status,
    303,
    "Replaying setup_action=update callback URL must return 303 instead of 409 CONFLICT when installation version incremented",
  );
});

test("GitHub App callback verifies OAuth installation entitlement and mints user-bound entitlementProof", async () => {
  const nowMs = Date.UTC(2026, 11, 19, 12, 0, 0);
  const entitlementSecret = "entitlement-hmac-secret-for-tests-32bytes";
  const ownerPrincipal: Principal = {
    organizationId: "workspace-a",
    actor: { kind: "user", id: "user-owner-1" },
    permissions: ["github:read", "github:write", "github:configure"],
  };
  const state = signGitHubAppState({
    secret,
    organizationId: "workspace-a",
    userId: "user-owner-1",
    nonce: "oauth-entitlement-nonce-12345",
    nowMs,
  });

  const connectInputs: unknown[] = [];
  const runtime = {
    async execute(action: string, input: unknown) {
      if (action === "github.installation.list") return [];
      if (action === "github.installation.connect") {
        connectInputs.push(input);
        return { id: "11111111-1111-4111-8111-111111111111", version: 1 };
      }
      throw new Error(`Unexpected action ${action}`);
    },
  };

  const handler = createGitHubAppCallbackHandler(
    runtime,
    {
      organizationId: "workspace-a",
      secret,
      entitlementSecret,
      baseURL: "https://workspace.example.test",
    },
    () => nowMs + 30_000,
    {
      requireOnInstall: true,
      async exchangeUserOAuthCode({ code }) {
        if (code === "bad-code") throw new Error("invalid code");
        return { accessToken: `tok:${code}` };
      },
      async verifyUserInstallationAccess({ userAccessToken, githubInstallationId }) {
        return userAccessToken === "tok:good-code" && githubInstallationId === "456789";
      },
    },
  );

  // Missing code on install fails closed
  const noCode = await handler(
    new Request(`https://workspace.example.test/api/github/app/callback?installation_id=456789&setup_action=install&state=${encodeURIComponent(state)}`),
    ownerPrincipal,
  );
  assert.equal(noCode.status, 403);

  // Spoofed installation_id not accessible to user fails closed
  const spoofed = await handler(
    new Request(`https://workspace.example.test/api/github/app/callback?installation_id=999999&setup_action=install&code=good-code&state=${encodeURIComponent(state)}`),
    ownerPrincipal,
  );
  assert.equal(spoofed.status, 403);

  // Valid code & authorized installation succeeds and attaches verifiable entitlementProof
  const ok = await handler(
    new Request(`https://workspace.example.test/api/github/app/callback?installation_id=456789&setup_action=install&code=good-code&state=${encodeURIComponent(state)}`),
    ownerPrincipal,
  );
  assert.equal(ok.status, 303);
  assert.equal(connectInputs.length, 1);
  const proof = (connectInputs[0] as { entitlementProof?: string }).entitlementProof;
  assert.ok(proof);
  const verified = verifyGitHubInstallationEntitlementProof({
    secret: entitlementSecret,
    organizationId: "workspace-a",
    userId: "user-owner-1",
    githubInstallationId: "456789",
    proof,
    nowMs: nowMs + 30_000,
  });
  assert.ok(verified);
  assert.equal(
    verifyGitHubInstallationEntitlementProof({
      secret: entitlementSecret,
      organizationId: "workspace-a",
      userId: "user-owner-1",
      githubInstallationId: "999999",
      proof,
      nowMs: nowMs + 30_000,
    }),
    null,
  );
});
