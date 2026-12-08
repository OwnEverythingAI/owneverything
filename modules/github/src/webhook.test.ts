import { test } from "node:test";
import assert from "node:assert/strict";
import { ActionError } from "@owneverything/core";
import {
  createGitHubWebhookHandler,
  MAX_GITHUB_BODY_BYTES,
  normalizeGitHubEvent,
  signGitHub,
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
