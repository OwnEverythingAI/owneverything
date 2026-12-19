import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, like } from "drizzle-orm";
import { z } from "zod";
import {
  GitHubInstallation,
  GitHubItem,
  GitHubItemDetail,
  GitHubItemPage,
  GitHubRepository,
  GitHubResult,
  GitHubSummary,
  IngestGitHubResult,
  PLUGIN_API_VERSION,
  ProjectRecord,
  ScmClientPort,
  SelectGitHubInstallationRepositoriesResult,
  SyncGitHubPullRequestsResult,
  TaskRecord,
  TicketRecord,
  type ScmClient,
} from "@owneverything/contracts";
import {
  actionReceipts,
  coreSchema,
  type Principal,
  type ServerPlugin,
} from "@owneverything/core";
import {
  createGitHubServerPlugin,
  serverPlugin as github,
} from "@owneverything/mod-github/server";
import {
  createGitHubAppCallbackHandler,
  createGitHubWebhookHandler,
  signGitHub,
  signGitHubAppState,
} from "@owneverything/mod-github/webhook";
import { serverPlugin as projects } from "@owneverything/mod-projects/server";
import { serverPlugin as support } from "@owneverything/mod-support/server";
import {
  call,
  createMember,
  createTestPlatform,
  enableApps,
  expectActionError,
  servicePrincipal,
  skipWithoutDatabase,
} from "@owneverything/testing";
import { rolePermissions } from "./role-permissions.ts";

const sha = "b".repeat(40);
const repository = { owner: "example-org", name: "example-app" };
const pr = (fields: object = {}) => ({
  kind: "pull_request",
  action: "opened",
  number: 7,
  title: "Export workspace records",
  body: "Private pull request body that stays in GitHub records",
  bodyTruncated: false,
  state: "open",
  merged: false,
  draft: false,
  authorLogin: "octo-dev",
  url: "https://github.com/example-org/example-app/pull/7",
  headRef: "feat/export",
  headSha: sha,
  requestedReviewers: [],
  reviewer: null,
  occurredAt: "2026-10-31T08:00:00Z",
  ...fields,
});
const ingestService = (organizationId: string) =>
  servicePrincipal(organizationId, ["github:ingest", "project:read", "support:read"], "github.events");

async function fixture(plugins: ServerPlugin[] = [github, projects, support]) {
  const t = await createTestPlatform({
    plugins,
    enableApps: ["github", "support"],
  });
  const owner = await createMember(t.platform, t.organizationId, "owner", { rolePermissions });
  const editor = await createMember(t.platform, t.organizationId, "editor", { rolePermissions });
  const viewer = await createMember(t.platform, t.organizationId, "viewer", { rolePermissions });
  const asOwner = call(t.platform, owner.principal);
  const asEditor = call(t.platform, editor.principal);
  const service = ingestService(t.organizationId);
  const ingest = (
    event: object,
    { delivery = randomUUID(), key, repo = repository, hookId = null as string | null } = {} as {
      delivery?: string;
      key?: string;
      repo?: { owner: string; name: string };
      hookId?: string | null;
    },
  ) =>
    t.platform.runtime
      .execute(
        "github.event.ingest",
        { deliveryId: delivery, repository: repo, hookId, event },
        service,
        key ?? `github:${delivery}`,
      )
      .then((value) => IngestGitHubResult.parse(value));
  const connect = async (fields: object = {}) =>
    GitHubResult.parse(await asOwner("github.repository.connect", { ...repository, ...fields }));
  const list = async (input: object = {}, principal: Principal = owner.principal) =>
    GitHubItemPage.parse(await call(t.platform, principal)("github.item.list", input));
  const get = async (id: string) => GitHubItemDetail.parse(await asOwner("github.item.get", { id }));
  const outbox = (pattern: string) =>
    t.platform.db
      .select()
      .from(coreSchema.outbox)
      .where(
        and(
          eq(coreSchema.outbox.organizationId, t.organizationId),
          like(coreSchema.outbox.type, pattern),
        ),
      );
  async function task(title = "Export task") {
    const project = ProjectRecord.parse(await asOwner("projects.project.create", { name: "Delivery" }));
    return TaskRecord.parse(await asOwner("projects.task.create", { projectId: project.id, title }));
  }
  const ticket = async () =>
    TicketRecord.parse(await asOwner("support.ticket.create", { subject: "Customer export request" }));
  return { ...t, owner, editor, viewer, asOwner, asEditor, service, ingest, connect, list, get, outbox, task, ticket };
}

test(
  "ingest records pull requests, issues, releases and workflow runs with metadata-only events",
  skipWithoutDatabase(),
  async () => {
    const f = await fixture();
    try {
      await f.connect();
      const opened = await f.ingest(pr());
      assert.equal(opened.change, "opened");
      const review = await f.ingest(
        pr({
          action: "review_requested",
          requestedReviewers: ["Reviewer-One"],
          reviewer: "Reviewer-One",
          occurredAt: "2026-10-31T08:05:00Z",
        }),
      );
      assert.equal(review.change, "updated");
      assert.equal(review.itemId, opened.itemId);
      let record = await f.get(opened.itemId!);
      assert.deepEqual(record.requestedReviewers, ["reviewer-one"]);
      assert.equal(record.state, "open");
      assert.equal(record.headRef, "feat/export");
      assert.equal(record.repository, "example-org/example-app");
      const merged = await f.ingest(
        pr({ action: "closed", state: "closed", merged: true, occurredAt: "2026-10-31T09:00:00Z" }),
      );
      assert.equal(merged.change, "merged");
      record = await f.get(opened.itemId!);
      assert.equal(record.state, "merged");
      assert.equal(record.merged, true);
      assert.equal(record.events.length, 3);

      const issue = await f.ingest({
        kind: "issue",
        action: "opened",
        number: 8,
        title: "Exports time out",
        body: "y".repeat(4000),
        bodyTruncated: true,
        state: "open",
        authorLogin: "customer-dev",
        url: "https://github.com/example-org/example-app/issues/8",
        occurredAt: "2026-10-31T08:00:00Z",
      });
      assert.equal(issue.change, "opened");
      const closed = await f.ingest({
        kind: "issue",
        action: "closed",
        number: 8,
        title: "Exports time out",
        body: "",
        bodyTruncated: false,
        state: "closed",
        authorLogin: "customer-dev",
        url: "https://github.com/example-org/example-app/issues/8",
        occurredAt: "2026-10-31T10:00:00Z",
      });
      assert.equal(closed.change, "closed");
      const release = await f.ingest({
        kind: "release",
        action: "published",
        releaseId: 99,
        tag: "v1.2.0",
        title: "Version 1.2.0",
        target: sha,
        authorLogin: "octo-dev",
        url: "https://github.com/example-org/example-app/releases/tag/v1.2.0",
        occurredAt: "2026-10-31T11:00:00Z",
      });
      assert.equal(release.change, "published");
      const releaseRecord = await f.get(release.itemId!);
      assert.equal(releaseRecord.tag, "v1.2.0");
      assert.equal(releaseRecord.target, sha);
      const run = await f.ingest({
        kind: "workflow_run",
        action: "completed",
        runId: 5,
        runNumber: 41,
        workflowName: "CI",
        conclusion: "failure",
        headRef: "main",
        headSha: sha,
        authorLogin: "dependabot[bot]",
        url: "https://github.com/example-org/example-app/actions/runs/5",
        occurredAt: "2026-10-31T12:00:00Z",
      });
      assert.equal(run.change, "completed");
      assert.equal((await f.get(run.itemId!)).conclusion, "failure");

      // Filters over stored kind, state and repository.
      assert.equal((await f.list({ kind: "pull_request" })).rows.length, 1);
      assert.equal((await f.list({ state: "closed" })).rows.length, 1);
      assert.equal((await f.list({ kind: "release", state: "published" })).rows.length, 1);
      const page = await f.list({ limit: 2 });
      assert.ok(page.nextCursor);
      const next = await f.list({ limit: 2, cursor: page.nextCursor });
      assert.equal(new Set([...page.rows, ...next.rows].map((r) => r.id)).size, 4);
      await expectActionError(f.list({ cursor: "bogus" }), "INVALID_INPUT");
      assert.equal((await f.list({}, f.viewer.principal)).rows.length, 4);

      const events = await f.outbox("github.%");
      assert.ok(events.length >= 7);
      const stored = JSON.stringify([
        events,
        await f.platform.db
          .select()
          .from(actionReceipts)
          .where(eq(actionReceipts.organizationId, f.organizationId)),
      ]);
      for (const secret of ["Private pull request body", "Export workspace records", "feat/export", "octo-dev", "github.com"])
        assert.ok(!stored.includes(secret), secret);
    } finally {
      await f.close();
    }
  },
);

test(
  "deliveries deduplicate by delivery ID, retry key and event identity; stale deliveries never overwrite",
  skipWithoutDatabase(),
  async () => {
    const f = await fixture();
    try {
      await f.connect();
      const delivery = randomUUID();
      const [a, b] = await Promise.all([
        f.ingest(pr(), { delivery }),
        f.ingest(pr(), { delivery }),
      ]);
      assert.deepEqual(a, b);
      // The same delivery ID under a different retry key is still one delivery.
      const again = await f.ingest(pr(), { delivery, key: `other:${delivery}` });
      assert.equal(again.applied, false);
      // A redelivery with a new ID but the same repository, number, action and timestamp.
      const identity = await f.ingest(pr());
      assert.equal(identity.applied, false);
      assert.equal(identity.itemId, a.itemId);
      assert.equal((await f.get(a.itemId!)).events.length, 1);
      // A second review request at the same instant names a different reviewer: a new occurrence.
      await f.ingest(pr({ action: "review_requested", reviewer: "one", requestedReviewers: ["one"], occurredAt: "2026-10-31T08:10:00Z" }));
      const second = await f.ingest(
        pr({ action: "review_requested", reviewer: "two", requestedReviewers: ["one", "two"], occurredAt: "2026-10-31T08:10:00Z" }),
      );
      assert.equal(second.applied, true);
      const stale = await f.ingest(pr({ action: "edited", title: "Stale title", occurredAt: "2026-10-31T07:00:00Z" }));
      assert.equal(stale.applied, false);
      const current = await f.get(a.itemId!);
      assert.equal(current.title, "Export workspace records");
      assert.deepEqual(current.requestedReviewers, ["one", "two"]);
    } finally {
      await f.close();
    }
  },
);

test(
  "references in branches, titles and bodies link automatically after validation; people link and unlink",
  skipWithoutDatabase(),
  async () => {
    const f = await fixture();
    try {
      await f.connect();
      const first = await f.task();
      const ticket = await f.ticket();
      const missing = randomUUID();
      const result = await f.ingest(
        pr({
          title: `Export records ticket:${ticket.id}`,
          body: `Implements task:${first.id}. Also task:${missing}. Tracks ONB-12.`,
          headRef: `feat/task:${first.id}`,
        }),
      );
      // The unknown task and the unresolvable identifier link nothing and fail nothing.
      assert.equal(result.linked, 2);
      let record = await f.get(result.itemId!);
      assert.deepEqual(
        record.links.map((l) => `${l.type}:${l.id}:${l.mode}`).sort(),
        [`task:${first.id}:automatic`, `ticket:${ticket.id}:automatic`].sort(),
      );
      const linked = z
        .array(GitHubItem)
        .parse(await f.asOwner("github.item.linked", { target: { type: "task", id: first.id } }));
      assert.deepEqual(linked.map((i) => i.id), [result.itemId]);

      const second = await f.task("Second task");
      await expectActionError(
        call(f.platform, f.viewer.principal)("github.link.add", {
          itemId: record.id,
          expectedVersion: record.version,
          target: { type: "task", id: second.id },
        }),
        "FORBIDDEN",
      );
      await expectActionError(
        f.asEditor("github.link.add", {
          itemId: record.id,
          expectedVersion: record.version,
          target: { type: "task", id: randomUUID() },
        }),
        "NOT_FOUND",
        /Task/,
      );
      await expectActionError(
        f.asEditor("github.link.add", {
          itemId: record.id,
          expectedVersion: record.version,
          target: { type: "ticket", id: randomUUID() },
        }),
        "NOT_FOUND",
        /Ticket/,
      );
      await expectActionError(
        f.asEditor("github.link.add", {
          itemId: record.id,
          expectedVersion: record.version,
          target: { type: "task", id: first.id },
        }),
        "CONFLICT",
        /already linked/,
      );
      const added = GitHubResult.parse(
        await f.asEditor("github.link.add", {
          itemId: record.id,
          expectedVersion: record.version,
          target: { type: "task", id: second.id },
        }),
      );
      await expectActionError(
        f.asEditor("github.link.remove", {
          itemId: record.id,
          expectedVersion: record.version,
          target: { type: "task", id: first.id },
        }),
        "CONFLICT",
      );
      await f.asEditor("github.link.remove", {
        itemId: record.id,
        expectedVersion: added.version,
        target: { type: "task", id: first.id },
      });
      // A later edit still mentions the task, but a person's unlink stands.
      await f.ingest(
        pr({ action: "edited", body: `Implements task:${first.id}`, occurredAt: "2026-10-31T08:30:00Z" }),
      );
      record = await f.get(result.itemId!);
      assert.ok(!record.links.some((l) => l.id === first.id));
      assert.ok(record.links.some((l) => l.id === second.id && l.mode === "manual"));
      await expectActionError(
        f.asEditor("github.link.remove", {
          itemId: record.id,
          expectedVersion: record.version,
          target: { type: "task", id: first.id },
        }),
        "NOT_FOUND",
      );
      // Relinking by hand is allowed.
      await f.asEditor("github.link.add", {
        itemId: record.id,
        expectedVersion: record.version,
        target: { type: "task", id: first.id },
      });
      assert.ok((await f.get(record.id)).links.some((l) => l.id === first.id));

      // A repository with automatic linking off records references without linking them.
      await f.connect({ name: "quiet-app", autoLink: false });
      const quiet = await f.ingest(pr({ body: `task:${first.id}` }), {
        repo: { owner: "example-org", name: "quiet-app" },
      });
      assert.equal(quiet.linked, 0);
    } finally {
      await f.close();
    }
  },
);

test(
  "a merged pull request emits github.pull_request.merged once per linked task",
  skipWithoutDatabase(),
  async () => {
    const f = await fixture();
    try {
      await f.connect();
      const first = await f.task();
      const opened = await f.ingest(pr({ body: `task:${first.id}` }));
      assert.equal((await f.outbox("github.pull_request.merged")).length, 0);
      await f.ingest(pr({ action: "closed", state: "closed", merged: true, body: `task:${first.id}`, occurredAt: "2026-10-31T09:00:00Z" }));
      let merged = await f.outbox("github.pull_request.merged");
      assert.equal(merged.length, 1);
      assert.deepEqual(merged[0]!.payload, {
        pullRequestId: opened.itemId,
        repositoryId: (merged[0]!.payload as { repositoryId: string }).repositoryId,
        number: 7,
        taskId: first.id,
        taskVersion: first.version,
      });
      // Later deliveries for the merged pull request do not repeat it.
      await f.ingest(pr({ action: "edited", state: "closed", merged: true, body: `task:${first.id}`, occurredAt: "2026-10-31T09:10:00Z" }));
      // A late delivery cannot unmerge.
      await f.ingest(pr({ action: "reopened", state: "open", merged: false, occurredAt: "2026-10-31T09:20:00Z" }));
      assert.equal((await f.get(opened.itemId!)).state, "merged");
      let record = await f.get(opened.itemId!);
      // Linking another task after the merge emits for that task only.
      const second = await f.task("Second");
      const added = GitHubResult.parse(
        await f.asEditor("github.link.add", {
          itemId: record.id,
          expectedVersion: record.version,
          target: { type: "task", id: second.id },
        }),
      );
      merged = await f.outbox("github.pull_request.merged");
      assert.deepEqual(
        merged.map((e) => (e.payload as { taskId: string }).taskId).sort(),
        [first.id, second.id].sort(),
      );
      // Unlinking and relinking never emits a second time.
      const removed = GitHubResult.parse(
        await f.asEditor("github.link.remove", {
          itemId: record.id,
          expectedVersion: added.version,
          target: { type: "task", id: first.id },
        }),
      );
      await f.asEditor("github.link.add", {
        itemId: record.id,
        expectedVersion: removed.version,
        target: { type: "task", id: first.id },
      });
      assert.equal((await f.outbox("github.pull_request.merged")).length, 2);
      // Tickets get no merged event.
      const ticket = await f.ticket();
      record = await f.get(opened.itemId!);
      await f.asEditor("github.link.add", {
        itemId: record.id,
        expectedVersion: record.version,
        target: { type: "ticket", id: ticket.id },
      });
      assert.equal((await f.outbox("github.pull_request.merged")).length, 2);
    } finally {
      await f.close();
    }
  },
);

test(
  "only the intake service can ingest; disconnected, disabled and foreign-hook deliveries are rejected",
  skipWithoutDatabase(),
  async () => {
    const f = await fixture();
    try {
      const input = { deliveryId: randomUUID(), repository, hookId: null, event: pr() };
      await expectActionError(f.ingest(pr()), "NOT_FOUND", /not connected/);
      const repo = await f.connect({ hookId: "123" });
      for (const member of [f.owner, f.editor, f.viewer]) {
        assert.ok(!member.principal.permissions.includes("github:ingest"));
        await expectActionError(
          call(f.platform, member.principal)("github.event.ingest", input),
          "FORBIDDEN",
          /github:ingest/,
        );
      }
      await expectActionError(
        call(f.platform, {
          ...f.owner.principal,
          permissions: [...f.owner.principal.permissions, "github:ingest"],
        })("github.event.ingest", input),
        "FORBIDDEN",
        /intake service/,
      );
      await expectActionError(
        call(f.platform, servicePrincipal(f.organizationId, ["github:ingest"], "other.service"))(
          "github.event.ingest",
          input,
        ),
        "FORBIDDEN",
        /intake service/,
      );
      await expectActionError(
        call(f.platform, {
          ...f.editor.principal,
          permissions: [...f.editor.principal.permissions, "github:configure"],
        })("github.repository.connect", { owner: "example-org", name: "other" }),
        "FORBIDDEN",
        /owner/,
      );
      await expectActionError(f.ingest(pr()), "FORBIDDEN", /unexpected hook/);
      assert.equal((await f.ingest(pr(), { hookId: "123" })).applied, true);
      // Repository names match case-insensitively.
      assert.equal(
        (await f.ingest(pr({ number: 9 }), { hookId: "123", repo: { owner: "Example-Org", name: "Example-App" } })).applied,
        true,
      );
      const [current] = z.array(GitHubRepository).parse(await f.asOwner("github.repository.list", {}));
      await f.asOwner("github.repository.update", {
        id: repo.id,
        expectedVersion: current!.version,
        enabled: false,
        autoLink: true,
        hookId: "123",
      });
      await expectActionError(f.ingest(pr({ number: 10 }), { hookId: "123" }), "FORBIDDEN", /disabled/);
      await expectActionError(
        f.asOwner("github.repository.update", {
          id: repo.id,
          expectedVersion: current!.version,
          enabled: true,
          autoLink: true,
          hookId: null,
        }),
        "CONFLICT",
      );
      await expectActionError(f.connect(), "CONFLICT", /already connected/);
    } finally {
      await f.close();
    }
  },
);

test(
  "the signed handler binds one workspace; tenants never see each other's records",
  skipWithoutDatabase(),
  async () => {
    const f = await fixture();
    try {
      await f.connect();
      const otherOrganization = randomUUID();
      await enableApps(f.platform, otherOrganization, ["github", "support"]);
      const otherOwner = await createMember(f.platform, otherOrganization, "owner", { rolePermissions });
      await call(f.platform, otherOwner.principal)("github.repository.connect", repository);
      const secret = "disposable-github-secret-for-integration-tests";
      const handle = createGitHubWebhookHandler(f.platform.runtime, {
        organizationId: f.organizationId,
        secret,
      });
      const payload = JSON.stringify({
        action: "opened",
        repository: { name: "example-app", owner: { login: "example-org" }, organization_id: otherOrganization },
        pull_request: {
          number: 21,
          title: "Signed delivery",
          body: null,
          state: "open",
          merged: false,
          draft: false,
          user: { login: "octo-dev" },
          html_url: "https://github.com/example-org/example-app/pull/21",
          head: { ref: "feat/signed", sha },
          requested_reviewers: [],
          created_at: "2026-10-31T08:00:00Z",
          updated_at: "2026-10-31T08:00:00Z",
        },
      });
      const delivery = randomUUID();
      const send = () =>
        handle(
          new Request("https://example.test/api/github/events", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-github-event": "pull_request",
              "x-github-delivery": delivery,
              "x-hub-signature-256": signGitHub(secret, payload),
            },
            body: payload,
          }),
        );
      const response = await send();
      assert.equal(response.status, 200);
      const body = (await response.json()) as { itemId: string };
      // Redelivery of the same delivery ID reuses the receipt.
      assert.deepEqual(await (await send()).json(), { ok: true, ...body, applied: true });
      assert.equal((await f.list()).rows.length, 1);
      assert.equal((await f.list({}, otherOwner.principal)).rows.length, 0);
      await expectActionError(
        f.list({}, { ...otherOwner.principal, organizationId: f.organizationId }),
        "FORBIDDEN",
      );
      await expectActionError(
        call(f.platform, otherOwner.principal)("github.item.get", { id: body.itemId }),
        "NOT_FOUND",
      );
      // A service bound to the other workspace writes only there.
      const crossed = IngestGitHubResult.parse(
        await f.platform.runtime.execute(
          "github.event.ingest",
          { deliveryId: randomUUID(), repository, hookId: null, event: pr({ number: 30 }) },
          ingestService(otherOrganization),
          `github:${randomUUID()}`,
        ),
      );
      assert.ok(!(await f.list()).rows.some((r) => r.id === crossed.itemId));
      assert.equal((await f.list({}, otherOwner.principal)).rows.length, 1);
    } finally {
      await f.close();
    }
  },
);

test(
  "Home counts review requests only for a member's own GitHub login",
  skipWithoutDatabase(),
  async () => {
    const f = await fixture();
    try {
      await f.connect();
      await f.ingest(pr({ requestedReviewers: ["Reviewer-One"] }));
      await f.ingest(pr({ number: 8, requestedReviewers: ["someone-else"] }));
      assert.deepEqual(GitHubSummary.parse(await f.asEditor("github.item.summary", {})), {
        openPullRequests: 2,
        awaitingYourReview: null,
      });
      const asViewer = call(f.platform, f.viewer.principal);
      assert.deepEqual(await asViewer("github.login.set", { login: "reviewer-one" }), {
        login: "reviewer-one",
      });
      assert.deepEqual(await asViewer("github.login.get", {}), { login: "reviewer-one" });
      assert.deepEqual(GitHubSummary.parse(await asViewer("github.item.summary", {})), {
        openPullRequests: 2,
        awaitingYourReview: 1,
      });
      // Another member's view is unaffected.
      assert.equal(GitHubSummary.parse(await f.asEditor("github.item.summary", {})).awaitingYourReview, null);
      await asViewer("github.login.set", { login: null });
      assert.deepEqual(await asViewer("github.login.get", {}), { login: null });
      await expectActionError(
        call(f.platform, f.service)("github.login.set", { login: "service" }),
        "FORBIDDEN",
      );
    } finally {
      await f.close();
    }
  },
);

test(
  "GitHub composes without Projects and Support; links fail clearly and detection skips",
  skipWithoutDatabase(),
  async () => {
    const f = await fixture([github]);
    try {
      await f.connect();
      const result = await f.ingest(pr({ body: `task:${randomUUID()} ticket:${randomUUID()} ONB-1` }));
      assert.equal(result.applied, true);
      assert.equal(result.linked, 0);
      const record = await f.get(result.itemId!);
      await expectActionError(
        f.asOwner("github.link.add", {
          itemId: record.id,
          expectedVersion: record.version,
          target: { type: "task", id: randomUUID() },
        }),
        "INVALID_INPUT",
        /Projects is not installed/,
      );
      await expectActionError(
        f.asOwner("github.link.add", {
          itemId: record.id,
          expectedVersion: record.version,
          target: { type: "ticket", id: randomUUID() },
        }),
        "INVALID_INPUT",
        /Support is not installed/,
      );
    } finally {
      await f.close();
    }
  },
);

test(
  "github.repository.update preserves omitted fields and clears nullable hookId on explicit null",
  skipWithoutDatabase(),
  async () => {
    const f = await fixture();
    try {
      const repo = await f.connect({ hookId: "998877", autoLink: true });
      const v2 = GitHubResult.parse(
        await f.asOwner("github.repository.update", {
          id: repo.id,
          expectedVersion: repo.version,
          enabled: false,
        }),
      );
      let [current] = z.array(GitHubRepository).parse(await f.asOwner("github.repository.list", {}));
      assert.equal(current?.enabled, false);
      assert.equal(current?.autoLink, true);
      assert.equal(current?.hookId, "998877");

      const v3 = GitHubResult.parse(
        await f.asOwner("github.repository.update", {
          id: repo.id,
          expectedVersion: v2.version,
          autoLink: false,
        }),
      );
      [current] = z.array(GitHubRepository).parse(await f.asOwner("github.repository.list", {}));
      assert.equal(current?.enabled, false);
      assert.equal(current?.autoLink, false);
      assert.equal(current?.hookId, "998877");

      await f.asOwner("github.repository.update", {
        id: repo.id,
        expectedVersion: v3.version,
        hookId: null,
      });
      [current] = z.array(GitHubRepository).parse(await f.asOwner("github.repository.list", {}));
      assert.equal(current?.enabled, false);
      assert.equal(current?.autoLink, false);
      assert.equal(current?.hookId, null);
    } finally {
      await f.close();
    }
  },
);

test(
  "two installations isolate selection (101+ repos), preserve workspaceSelected across removal/re-addition, guard webhook intake, reject stale PR snapshots, and replay setup_action=update",
  skipWithoutDatabase(),
  async () => {
    const entitlementSecret = "web-test-entitlement-secret-32-bytes";
    const callbackSecret = "web-test-callback-secret-32-bytes-long";
    let injectFresherWebhook: (() => Promise<void>) | null = null;
    let currentPrTitle = "Stale title from before webhook";
    const reposInst1 = Array.from({ length: 102 }, (_, i) => ({
      externalId: String(10000 + i),
      owner: "org-one",
      name: `app-${String(i).padStart(3, "0")}`,
      fullName: `org-one/app-${String(i).padStart(3, "0")}`,
      defaultBranch: "main",
      isPrivate: true,
      cloneUrlHttps: `https://github.com/org-one/app-${String(i).padStart(3, "0")}.git`,
    }));
    const reposInst2 = [
      {
        externalId: "20001",
        owner: "org-two",
        name: "service-b",
        fullName: "org-two/service-b",
        defaultBranch: "main",
        isPrivate: false,
        cloneUrlHttps: "https://github.com/org-two/service-b.git",
      },
    ];
    const scm: ScmClient = {
      async comment() {
        return { url: "https://github.com/org-one/app-000/pull/1#issuecomment-1" };
      },
      async listInstallationRepositories({ installationId }) {
        return installationId === "111001" ? reposInst1 : reposInst2;
      },
      async listPullRequestsByBranch({ headRef }) {
        if (injectFresherWebhook) {
          const fn = injectFresherWebhook;
          injectFresherWebhook = null;
          await fn();
        }
        return [
          {
            number: 7,
            title: currentPrTitle,
            state: "open",
            draft: false,
            headRef,
            headSha: sha,
            url: "https://github.com/org-one/app-000/pull/7",
            checksConclusion: "pending",
          },
        ];
      },
    };
    const scmPlugin: ServerPlugin = {
      manifest: {
        name: "web-scm-test",
        version: "0.1.0",
        apiVersion: `^${PLUGIN_API_VERSION}`,
        entities: [],
        publishes: [],
        subscribes: [],
        actions: [],
        permissions: [],
        provides: [ScmClientPort.key],
      },
      install(ctx) {
        ctx.ports.provide("web-scm-test", ScmClientPort, scm);
      },
    };
    const f = await fixture([
      createGitHubServerPlugin({ entitlementSecret }),
      scmPlugin,
      projects,
      support,
    ]);
    try {
      const cb = createGitHubAppCallbackHandler(
        f.platform.runtime,
        {
          organizationId: f.organizationId,
          secret: callbackSecret,
          entitlementSecret,
          baseURL: "https://workspace.example.test",
        },
        () => Date.now(),
        {
          async exchangeUserOAuthCode({ code }) {
            return { accessToken: `tok:${code}` };
          },
          async verifyUserInstallationAccess({ userAccessToken, githubInstallationId }) {
            return (
              userAccessToken === "tok:ok" &&
              (githubInstallationId === "111001" || githubInstallationId === "222002")
            );
          },
        },
      );

      // Connect Installation 1 via callback, then replay setup_action=update
      const s1 = signGitHubAppState({
        secret: callbackSecret,
        organizationId: f.organizationId,
        userId: f.owner.principal.actor.id,
        nonce: "inst1-install-nonce-123456",
      });
      assert.equal(
        (
          await cb(
            new Request(
              `https://workspace.example.test/api/github/app/callback?installation_id=111001&setup_action=install&code=ok&state=${encodeURIComponent(s1)}`,
            ),
            f.owner.principal,
          )
        ).status,
        303,
      );

      const updateState = signGitHubAppState({
        secret: callbackSecret,
        organizationId: f.organizationId,
        userId: f.owner.principal.actor.id,
        nonce: "inst1-update-nonce-123456",
      });
      const updateUrl = `https://workspace.example.test/api/github/app/callback?installation_id=111001&setup_action=update&state=${encodeURIComponent(updateState)}`;
      assert.equal((await cb(new Request(updateUrl), f.owner.principal)).status, 303);
      assert.equal((await cb(new Request(updateUrl), f.owner.principal)).status, 303);

      // Connect Installation 2 via callback
      const s2 = signGitHubAppState({
        secret: callbackSecret,
        organizationId: f.organizationId,
        userId: f.owner.principal.actor.id,
        nonce: "inst2-install-nonce-123456",
      });
      assert.equal(
        (
          await cb(
            new Request(
              `https://workspace.example.test/api/github/app/callback?installation_id=222002&setup_action=install&code=ok&state=${encodeURIComponent(s2)}`,
            ),
            f.owner.principal,
          )
        ).status,
        303,
      );

      const installations = z
        .array(GitHubInstallation)
        .parse(await f.asOwner("github.installation.list", {}));
      const inst1 = installations.find((i) => i.githubInstallationId === "111001")!;
      const inst2 = installations.find((i) => i.githubInstallationId === "222002")!;
      assert.ok(inst1 && inst2);

      // Select repo on Inst 2 first
      const selInst2 = SelectGitHubInstallationRepositoriesResult.parse(
        await f.asOwner("github.installation.selectRepositories", {
          id: inst2.id,
          expectedVersion: inst2.version,
          externalIds: ["20001"],
        }),
      );
      assert.equal(selInst2.repositories.length, 1);

      // Select all 102 repos on Inst 1; Inst 2's repo must remain enabled and untouched
      const selInst1All = SelectGitHubInstallationRepositoriesResult.parse(
        await f.asOwner("github.installation.selectRepositories", {
          id: inst1.id,
          expectedVersion: inst1.version,
          repositorySelection: "all",
        }),
      );
      assert.equal(selInst1All.repositories.length, 102);

      // Patch-deselect app-001 on Inst 1, then verify webhook removal/re-addition preserves workspaceSelected=false
      const selInst1Patch = SelectGitHubInstallationRepositoriesResult.parse(
        await f.asOwner("github.installation.selectRepositories", {
          id: inst1.id,
          expectedVersion: selInst1All.installation.version,
          removeRepositoryIds: ["10001"],
        }),
      );
      assert.equal(selInst1Patch.repositories.length, 101);

      let allRepos = z
        .array(GitHubRepository)
        .parse(await f.asOwner("github.repository.list", {}));
      assert.equal(allRepos.length, 103);
      assert.equal(
        allRepos.find((r) => r.externalId === "20001")?.enabled,
        true,
      );
      const repo001AfterDeselect = allRepos.find((r) => r.externalId === "10001")!;
      assert.equal(repo001AfterDeselect.workspaceSelected, false);
      assert.equal(repo001AfterDeselect.enabled, false);

      // Webhook removes & re-adds app-001 -> must NOT overwrite workspaceSelected=false
      await f.platform.runtime.execute(
        "github.installation.webhook",
        {
          deliveryId: randomUUID(),
          event: {
            kind: "installation_repositories",
            action: "removed",
            githubInstallationId: "111001",
            repositorySelection: "selected",
            repositoriesAdded: [],
            repositoriesRemoved: [
              { externalId: "10001", owner: "org-one", name: "app-001", fullName: "org-one/app-001" },
            ],
          },
        },
        f.service,
        randomUUID(),
      );
      await f.platform.runtime.execute(
        "github.installation.webhook",
        {
          deliveryId: randomUUID(),
          event: {
            kind: "installation_repositories",
            action: "added",
            githubInstallationId: "111001",
            repositorySelection: "selected",
            repositoriesAdded: [
              { externalId: "10001", owner: "org-one", name: "app-001", fullName: "org-one/app-001" },
            ],
            repositoriesRemoved: [],
          },
        },
        f.service,
        randomUUID(),
      );
      allRepos = z
        .array(GitHubRepository)
        .parse(await f.asOwner("github.repository.list", {}));
      const repo001AfterRestore = allRepos.find((r) => r.externalId === "10001")!;
      assert.equal(repo001AfterRestore.installationAvailable, true);
      assert.equal(repo001AfterRestore.workspaceSelected, false);
      assert.equal(repo001AfterRestore.enabled, false);

      // Webhook adding a new repo under repositorySelection="all" records availability without auto-enabling workspaceSelected
      await f.platform.runtime.execute(
        "github.installation.webhook",
        {
          deliveryId: randomUUID(),
          event: {
            kind: "installation_repositories",
            action: "added",
            githubInstallationId: "111001",
            repositorySelection: "all",
            repositoriesAdded: [
              { externalId: "10999", owner: "org-one", name: "app-999", fullName: "org-one/app-999" },
            ],
            repositoriesRemoved: [],
          },
        },
        f.service,
        randomUUID(),
      );
      const afterNewAdded = z
        .array(GitHubRepository)
        .parse(await f.asOwner("github.repository.list", {}))
        .find((r) => r.externalId === "10999")!;
      assert.equal(afterNewAdded.installationAvailable, true);
      assert.equal(afterNewAdded.workspaceSelected, false);
      assert.equal(afterNewAdded.enabled, false);

      // Webhook intake rejects disabled/unselected repo (app-001)
      await expectActionError(
        f.ingest(pr({ number: 77 }), { repo: { owner: "org-one", name: "app-001" } }),
        "FORBIDDEN",
        /disabled/,
      );

      // Webhook intake rejects suspended installation even on enabled repo (app-000)
      await f.platform.runtime.execute(
        "github.installation.webhook",
        {
          deliveryId: randomUUID(),
          event: {
            kind: "installation",
            action: "suspend",
            githubInstallationId: "111001",
            accountLogin: "org-one",
            accountType: "Organization",
            repositorySelection: "selected",
            suspendedAt: new Date().toISOString(),
          },
        },
        f.service,
        randomUUID(),
      );
      await expectActionError(
        f.ingest(pr({ number: 78 }), { repo: { owner: "org-one", name: "app-000" } }),
        "FORBIDDEN",
        /suspended/,
      );
      await f.platform.runtime.execute(
        "github.installation.webhook",
        {
          deliveryId: randomUUID(),
          event: {
            kind: "installation",
            action: "unsuspend",
            githubInstallationId: "111001",
            accountLogin: "org-one",
            accountType: "Organization",
            repositorySelection: "selected",
            suspendedAt: null,
          },
        },
        f.service,
        randomUUID(),
      );

      // Stale PR snapshot guard: fresher webhook commits while syncPrs fetch is in flight -> syncPrs must not overwrite it
      const repo000 = allRepos.find((r) => r.externalId === "10000")!;
      await f.ingest(
        pr({
          number: 7,
          title: "Initial PR",
          headRef: "feat/stale-check",
          occurredAt: "2026-12-19T10:00:00Z",
        }),
        { repo: { owner: "org-one", name: "app-000" } },
      );
      currentPrTitle = "Stale title from before webhook";
      injectFresherWebhook = async () => {
        await f.ingest(
          pr({
            action: "edited",
            number: 7,
            title: "Fresher webhook title",
            headRef: "feat/stale-check",
            occurredAt: new Date(Date.now() + 60_000).toISOString(),
          }),
          { repo: { owner: "org-one", name: "app-000" } },
        );
      };
      const staleSyncRes = SyncGitHubPullRequestsResult.parse(
        await f.asEditor("github.installation.syncPrs", {
          repositoryId: repo000.id,
          headRef: "feat/stale-check",
        }),
      );
      assert.equal(staleSyncRes.syncedCount, 0);
      const listedPr = (await f.list({ repositoryId: repo000.id })).rows[0]!;
      assert.equal(listedPr.title, "Fresher webhook title");
    } finally {
      await f.close();
    }
  },
);
