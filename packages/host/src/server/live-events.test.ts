import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { PLUGIN_API_VERSION } from "@owneverything/contracts";
import {
  ActionError,
  ActionRegistry,
  ActionRuntime,
  PluginRegistry,
  type CommittedMutationEvent,
  type Db,
  type PostgresListenClient,
} from "@owneverything/core";
import { AccessError, type AuthConfig } from "@owneverything/core/auth";
import {
  LIVE_EVENTS_CHANNEL,
  LiveEventsBroker,
  MAX_NOTIFY_BYTES,
  encodeNotifyPayloads,
  handleLiveEvents,
  hintsFromCommittedMutation,
  type InvalidationHint,
} from "./live-events.ts";
import type { Workspace } from "./workspace.ts";

function makeFakeActionRuntimeDb(options: {
  receipt?: { key: string; fingerprint: string; result: unknown } | null;
  approval?: { id: string; fingerprint: string } | null;
  onTxCommit?: () => void;
} = {}): Db {
  return {
    select: () => ({
      from: () => ({
        where: () =>
          Object.assign(Promise.resolve([]), {
            orderBy: () => ({
              limit: async () => [],
            }),
          }),
      }),
    }),
    insert: () => ({
      values: async () => [],
    }),
    async transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
      const fakeTx = {
        execute: async () => [{ now: new Date() }],
        select: () => ({
          from: () => ({
            where: () => {
              const rows = options.receipt
                ? [options.receipt]
                : options.approval
                  ? [options.approval]
                  : [];
              return Object.assign(Promise.resolve(rows), {
                orderBy: () => ({
                  limit: async () => [],
                }),
                for: async () => rows,
                limit: async () => rows,
              });
            },
          }),
        }),
        insert: () => ({
          values: () =>
            Object.assign(Promise.resolve([]), {
              onConflictDoNothing: async () => [],
            }),
        }),
      };
      const out = await fn(fakeTx);
      options.onTxCommit?.();
      return out;
    },
  } as unknown as Db;
}

test("ActionRuntime invokes onMutationCommitted strictly after tx commit and skips reads, rollbacks, and replays", async () => {
  const plugins = new PluginRegistry();
  plugins.register({
    name: "sample",
    version: "0.5.0",
    apiVersion: `^${PLUGIN_API_VERSION}`,
    entities: [],
    permissions: ["sample:read", "sample:write"],
    publishes: [],
    subscribes: [],
    actions: ["sample.item.read", "sample.item.create", "sample.item.approveMe"],
  });
  const actions = new ActionRegistry(plugins);
  const events: string[] = [];

  actions.register("sample", {
    name: "sample.item.read",
    description: "Read",
    permission: "sample:read",
    mutation: false,
    riskTier: "read",
    input: z.strictObject({}),
    output: z.strictObject({ ok: z.boolean() }),
    handler: async () => ({ ok: true }),
  });

  actions.register("sample", {
    name: "sample.item.create",
    description: "Create",
    permission: "sample:write",
    mutation: true,
    riskTier: "internal_write",
    input: z.strictObject({ fail: z.boolean().optional() }),
    output: z.strictObject({ id: z.string() }),
    handler: async (input, ctx) => {
      if (input.fail) {
        throw new ActionError("INVALID_INPUT", "Fail before commit");
      }
      const id = "item-1";
      ctx.touch?.({ module: "sample", type: "item", id });
      return { id };
    },
  });

  actions.register("sample", {
    name: "sample.item.approveMe",
    description: "External effect",
    permission: "sample:write",
    mutation: true,
    riskTier: "external_effect",
    agentInvocable: true,
    input: z.strictObject({}),
    output: z.strictObject({ id: z.string() }),
    handler: async () => ({ id: "never-called" }),
  });

  const committed: CommittedMutationEvent[] = [];
  let hookShouldThrow = false;
  const db = makeFakeActionRuntimeDb({
    onTxCommit: () => events.push("tx:commit"),
  });

  const runtime = new ActionRuntime(db, actions, undefined, undefined, {
    onMutationCommitted: async (ev) => {
      events.push("hook:called");
      committed.push(ev);
      if (hookShouldThrow) {
        throw new Error("notify failed");
      }
    },
  });

  const userPrincipal = {
    organizationId: randomUUID(),
    actor: { kind: "user" as const, id: randomUUID() },
    permissions: ["sample:read", "sample:write"],
  };

  // 1. Read action never calls hook.
  await runtime.execute("sample.item.read", {}, userPrincipal);
  assert.equal(committed.length, 0);

  // 2. Rolled-back mutation never calls hook.
  await assert.rejects(
    () =>
      runtime.execute(
        "sample.item.create",
        { fail: true },
        userPrincipal,
        randomUUID(),
      ),
    (err) => err instanceof ActionError && err.code === "INVALID_INPUT",
  );
  assert.equal(committed.length, 0);

  // 3. Committed mutation calls hook AFTER tx commit.
  events.length = 0;
  const created = await runtime.execute(
    "sample.item.create",
    {},
    userPrincipal,
    randomUUID(),
  );
  assert.deepEqual(created, { id: "item-1" });
  assert.deepEqual(events, ["tx:commit", "hook:called"]);
  assert.equal(committed.length, 1);
  assert.deepEqual(committed[0]!.touched, [
    { module: "sample", type: "item", id: "item-1" },
  ]);

  // 4. Hook throwing does not fail the committed action.
  hookShouldThrow = true;
  const okDespiteHookError = await runtime.execute(
    "sample.item.create",
    {},
    userPrincipal,
    randomUUID(),
  );
  assert.deepEqual(okDespiteHookError, { id: "item-1" });
  hookShouldThrow = false;

  // 5. Agent approval pause calls hook with pendingApprovalId.
  committed.length = 0;
  const agentPrincipal = {
    organizationId: randomUUID(),
    actor: { kind: "agent" as const, id: "agent:test" },
    permissions: ["sample:write"],
    autonomyPolicy: {
      read: "auto" as const,
      internal_write: "auto" as const,
      external_effect: "approve" as const,
      admin: "deny" as const,
      actionOverrides: {},
    },
  };
  const pending = (await runtime.execute(
    "sample.item.approveMe",
    {},
    agentPrincipal,
    randomUUID(),
  )) as { status: string; approvalId: string };
  assert.equal(pending.status, "pending_approval");
  assert.equal(committed.length, 1);
  assert.equal(committed[0]!.pendingApprovalId, pending.approvalId);

  // 6. Idempotent receipt replay never calls hook.
  const replayResult = { id: "replayed-id" };
  const sortedActor = Object.keys(userPrincipal.actor)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${JSON.stringify((userPrincipal.actor as Record<string, unknown>)[k])}`)
    .join(",");
  const replayFingerprint = createHash("sha256")
    .update(`{"action":"sample.item.create","actor":{${sortedActor}},"input":{}}`)
    .digest("hex");
  let replayHookCalls = 0;
  const replayRuntime = new ActionRuntime(
    makeFakeActionRuntimeDb({
      receipt: {
        key: "same-key",
        fingerprint: replayFingerprint,
        result: replayResult,
      },
    }),
    actions,
    undefined,
    undefined,
    {
      onMutationCommitted: () => {
        replayHookCalls += 1;
      },
    },
  );
  const replayed = await replayRuntime.execute(
    "sample.item.create",
    {},
    userPrincipal,
    "same-key",
  );
  assert.deepEqual(replayed, replayResult);
  assert.equal(replayHookCalls, 0);
});

test("hintsFromCommittedMutation maps workspace modules, touched records, verbs, and strips PII", () => {
  const orgId = randomUUID();

  // Pending approval emits approvals hint without touching target module.
  const approvalHints = hintsFromCommittedMutation({
    organizationId: orgId,
    action: "crm.deal.create",
    touched: [],
    input: { name: "Secret Deal", email: "alice@example.test" },
    result: { status: "pending_approval", approvalId: "appr-1" },
    pendingApprovalId: "appr-1",
  });
  assert.deepEqual(approvalHints, [
    {
      organizationId: orgId,
      module: "approvals",
      entity: "approval",
      id: "appr-1",
      kind: "created",
    },
  ]);

  // Touched records are deduplicated and carry no PII.
  const touchedHints = hintsFromCommittedMutation({
    organizationId: orgId,
    action: "projects.task.update",
    touched: [
      { module: "projects", type: "task", id: "t-1" },
      { module: "projects", type: "task", id: "t-1" },
    ],
    input: { id: "t-1", title: "Sensitive Task Title" },
    result: { id: "t-1", title: "Sensitive Task Title" },
  });
  assert.deepEqual(touchedHints, [
    {
      organizationId: orgId,
      module: "projects",
      entity: "task",
      id: "t-1",
      kind: "updated",
    },
  ]);
  assert.equal("title" in touchedHints[0]!, false);

  // Workspace namespace mapping when touched is empty.
  assert.deepEqual(
    hintsFromCommittedMutation({
      organizationId: orgId,
      action: "workspace.agent.register",
      touched: [],
      input: {},
      result: { id: "agent-1", name: "Private Agent Name" },
    }),
    [
      {
        organizationId: orgId,
        module: "agents",
        entity: "agent",
        id: "agent-1",
        kind: "created",
      },
    ],
  );
  assert.equal(
    hintsFromCommittedMutation({
      organizationId: orgId,
      action: "workspace.notification.acknowledge",
      touched: [],
      input: { id: "notif-1" },
      result: {},
    })[0]?.module,
    "notifications",
  );
  assert.equal(
    hintsFromCommittedMutation({
      organizationId: orgId,
      action: "workspace.member.remove",
      touched: [],
      input: { id: "user-1" },
      result: {},
    })[0]?.module,
    "team",
  );
  assert.equal(
    hintsFromCommittedMutation({
      organizationId: orgId,
      action: "workspace.app.update",
      touched: [],
      input: { id: "crm" },
      result: {},
    })[0]?.module,
    "catalog",
  );
  assert.equal(
    hintsFromCommittedMutation({
      organizationId: orgId,
      action: "workspace.approval.approve",
      touched: [],
      input: { id: "appr-2" },
      result: { id: "appr-2" },
    })[0]?.kind,
    "updated",
  );
  assert.equal(
    hintsFromCommittedMutation({
      organizationId: orgId,
      action: "crm.deal.customVerb",
      touched: [],
      input: {},
      result: {},
    })[0]?.kind,
    "unknown",
  );
});

test("encodeNotifyPayloads chunks batches <= 7500 UTF-8 bytes and strips oversized single-hint IDs", () => {
  const hints: InvalidationHint[] = Array.from({ length: 120 }, (_, i) => ({
    organizationId: "org-1",
    module: "projects",
    entity: "task",
    id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    kind: "updated",
  }));

  const payloads = encodeNotifyPayloads("origin-1", hints);
  assert.ok(payloads.length > 1, "expected multiple chunks");
  const roundTripped: InvalidationHint[] = [];
  for (const payload of payloads) {
    assert.ok(Buffer.byteLength(payload, "utf8") <= MAX_NOTIFY_BYTES);
    const parsed = JSON.parse(payload) as { hints: InvalidationHint[] };
    roundTripped.push(...parsed.hints);
  }
  assert.equal(roundTripped.length, hints.length);

  // Single oversized ID is truncated to "" so it never exceeds MAX_NOTIFY_BYTES.
  const hugeIdPayloads = encodeNotifyPayloads("origin-1", [
    {
      organizationId: "org-1",
      module: "documents",
      entity: "document",
      id: "x".repeat(9_000),
      kind: "created",
    },
  ]);
  assert.equal(hugeIdPayloads.length, 1);
  assert.ok(Buffer.byteLength(hugeIdPayloads[0]!, "utf8") <= MAX_NOTIFY_BYTES);
  const parsedHuge = JSON.parse(hugeIdPayloads[0]!) as {
    hints: InvalidationHint[];
  };
  assert.equal(parsedHuge.hints[0]!.id, "");
});

test("LiveEventsBroker is lazy on construction, deduplicates concurrent LISTEN, tears down on idle/close, and scopes by org", async () => {
  let dbExecuteCalls = 0;
  const fakeDb = {
    execute: async () => {
      dbExecuteCalls += 1;
      return [];
    },
  } as unknown as Db;

  let createClientCalls = 0;
  let endCalls = 0;
  let unlistenCalls = 0;
  let resolveListen!: () => void;
  let capturedNotify: ((payload: string) => void) | undefined;

  const broker = new LiveEventsBroker({
    connectionString: "postgres://unused:unused@localhost/unused",
    db: fakeDb,
    idleUnlistenMs: 25,
    createListenClient: (): PostgresListenClient => {
      createClientCalls += 1;
      return {
        listen: async (channel, onNotify) => {
          assert.equal(channel, LIVE_EVENTS_CHANNEL);
          capturedNotify = onNotify;
          await new Promise<void>((resolve) => {
            resolveListen = resolve;
          });
          return {
            unlisten: async () => {
              unlistenCalls += 1;
            },
          };
        },
        end: async () => {
          endCalls += 1;
        },
      };
    },
  });

  // Zero network/DB calls on construction.
  assert.equal(dbExecuteCalls, 0);
  assert.equal(createClientCalls, 0);

  // Concurrent 0 -> 1+ subscriptions create only one LISTEN client.
  const orgAHints: InvalidationHint[] = [];
  const orgBHints: InvalidationHint[] = [];
  const unsubA1 = broker.subscribe("org-a", (h) => orgAHints.push(h));
  const unsubA2 = broker.subscribe("org-a", (h) => orgAHints.push(h));
  const unsubB = broker.subscribe("org-b", (h) => orgBHints.push(h));
  assert.equal(createClientCalls, 1);
  assert.equal(broker.subscriberCount, 3);

  resolveListen();
  await new Promise((r) => setTimeout(r, 10));

  // Publish fans out immediately in-process scoped by organizationId.
  await broker.publish([
    {
      organizationId: "org-a",
      module: "crm",
      entity: "deal",
      id: "d-1",
      kind: "created",
    },
  ]);
  assert.equal(dbExecuteCalls, 1);
  assert.equal(orgAHints.length, 2);
  assert.equal(orgBHints.length, 0);

  // Self-originId messages from pg_notify are ignored (already fanned out in-process).
  capturedNotify?.(
    JSON.stringify({
      originId: broker.originId,
      hints: [
        {
          organizationId: "org-a",
          module: "crm",
          entity: "deal",
          id: "d-1",
          kind: "created",
        },
      ],
    }),
  );
  assert.equal(orgAHints.length, 2);

  // Remote-originId messages from pg_notify are delivered to matching org.
  capturedNotify?.(
    JSON.stringify({
      originId: "other-process",
      hints: [
        {
          organizationId: "org-b",
          module: "projects",
          entity: "task",
          id: "t-1",
          kind: "updated",
        },
      ],
    }),
  );
  assert.equal(orgBHints.length, 1);
  assert.equal(orgBHints[0]!.module, "projects");

  // Unsubscribing all drops subscriberCount to 0 and tears down LISTEN after idleUnlistenMs.
  unsubA1();
  unsubA2();
  unsubB();
  assert.equal(broker.subscriberCount, 0);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(unlistenCalls, 1);
  assert.equal(endCalls, 1);

  await broker.close();
});

test("LiveEventsBroker tears down LISTEN client if all subscribers unsubscribe while connecting and invokes onClose on broker.close()", async () => {
  const fakeDb = {
    execute: async () => [],
  } as unknown as Db;

  let unlistenCalls = 0;
  let endCalls = 0;
  let resolveListen!: () => void;

  const broker = new LiveEventsBroker({
    connectionString: "postgres://unused:unused@localhost/unused",
    db: fakeDb,
    idleUnlistenMs: 1_000,
    createListenClient: (): PostgresListenClient => ({
      listen: async () => {
        await new Promise<void>((resolve) => {
          resolveListen = resolve;
        });
        return {
          unlisten: async () => {
            unlistenCalls += 1;
          },
        };
      },
      end: async () => {
        endCalls += 1;
      },
    }),
  });

  // Unsubscribe while LISTEN connection is still pending.
  const unsub = broker.subscribe("org-a", () => {});
  unsub();
  resolveListen();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(unlistenCalls, 1);
  assert.equal(endCalls, 1);

  // Open another subscriber with onClose callback and close broker.
  let streamClosed = false;
  broker.subscribe(
    "org-a",
    () => {},
    () => {
      streamClosed = true;
    },
  );
  resolveListen();
  await broker.close();
  assert.equal(streamClosed, true);
  assert.equal(broker.subscriberCount, 0);
});

test("handleLiveEvents enforces demo 404, Origin 403, auth 401, org-scoped SSE frames, and cleanup", async () => {
  // 1. Demo mode -> 404
  const demoRes = await handleLiveEvents(
    new Request("http://127.0.0.1:3000/api/events"),
    null,
  );
  assert.equal(demoRes.status, 404);
  assert.equal(demoRes.headers.get("Cache-Control"), "no-store");

  const broker = new LiveEventsBroker({
    connectionString: "postgres://unused:unused@localhost/unused",
    db: { execute: async () => [] } as unknown as Db,
    createListenClient: () => ({
      listen: async () => ({ unlisten: async () => {} }),
      end: async () => {},
    }),
  });

  const config: AuthConfig = {
    mode: "local",
    baseURL: "http://127.0.0.1:3000",
    secret: "test-secret-not-for-production-".repeat(2),
    organizationId: "org-1",
  };

  let authed = false;
  const mockWorkspace = {
    config,
    platform: { liveEvents: broker },
    principal: async () => {
      if (!authed) throw new AccessError(401, "Sign in to continue");
      return {
        organizationId: "org-1",
        actor: { kind: "user", id: "user-1" },
        permissions: [],
      };
    },
  } as unknown as Workspace;

  try {
    // 2. Untrusted Origin -> 403
    const badOrigin = await handleLiveEvents(
      new Request("http://127.0.0.1:3000/api/events", {
        headers: { origin: "https://evil.example" },
      }),
      mockWorkspace,
    );
    assert.equal(badOrigin.status, 403);
    assert.equal(badOrigin.headers.get("Cache-Control"), "no-store");

    // 3. Unauthenticated -> 401
    const unauth = await handleLiveEvents(
      new Request("http://127.0.0.1:3000/api/events", {
        headers: { origin: "http://127.0.0.1:3000" },
      }),
      mockWorkspace,
    );
    assert.equal(unauth.status, 401);

    // 4. Authenticated stream -> 200 SSE
    authed = true;
    const ac = new AbortController();
    const ok = await handleLiveEvents(
      new Request("http://127.0.0.1:3000/api/events", {
        headers: { origin: "http://127.0.0.1:3000" },
        signal: ac.signal,
      }),
      mockWorkspace,
    );
    assert.equal(ok.status, 200);
    assert.equal(
      ok.headers.get("Content-Type"),
      "text/event-stream; charset=utf-8",
    );
    assert.equal(ok.headers.get("Cache-Control"), "no-cache, no-transform");
    assert.equal(broker.subscriberCount, 1);

    const reader = ok.body!.getReader();
    const decoder = new TextDecoder();
    const first = await reader.read();
    assert.equal(
      decoder.decode(first.value),
      ": connected\n\nretry: 5000\n\n",
    );

    // Publish hint for another org (ignored) and matching org (delivered).
    await broker.publish([
      {
        organizationId: "org-other",
        module: "crm",
        entity: "deal",
        id: "d-other",
        kind: "created",
      },
      {
        organizationId: "org-1",
        module: "crm",
        entity: "deal",
        id: "d-1",
        kind: "created",
      },
    ]);

    const second = await reader.read();
    const chunk = decoder.decode(second.value);
    assert.match(chunk, /^event: invalidation\ndata: /);
    const payload = JSON.parse(
      chunk.replace(/^event: invalidation\ndata: /, "").trim(),
    );
    assert.deepEqual(payload, {
      organizationId: "org-1",
      module: "crm",
      entity: "deal",
      id: "d-1",
      kind: "created",
    });

    // Abort cleans up subscription.
    ac.abort();
    const done = await reader.read();
    assert.equal(done.done, true);
    assert.equal(broker.subscriberCount, 0);

    // 5. Browser EventSource GET /api/events without Origin:
    //    - cookie + absent / same-origin / none Sec-Fetch-Site -> 200 SSE
    //    - cookie + cross-site / same-site Sec-Fetch-Site -> 403
    //    - non-oe_user_ Bearer -> 401
    //    - mismatched Origin even with oe_user_ Bearer -> 403
    //    - Origin: null + Bearer oe_user_ -> 200 (cookie stripped)
    for (const extraHeaders of [
      {},
      { "sec-fetch-site": "same-origin" },
      { "sec-fetch-site": "none" },
    ] as const) {
      const acGet = new AbortController();
      const sameOriginGet = await handleLiveEvents(
        new Request("http://127.0.0.1:3000/api/events", {
          headers: {
            cookie: "better-auth.session_token=abc",
            ...extraHeaders,
          },
          signal: acGet.signal,
        }),
        mockWorkspace,
      );
      assert.equal(sameOriginGet.status, 200);
      assert.equal(sameOriginGet.headers.get("Vary"), "Origin");
      acGet.abort();
      await sameOriginGet.body?.cancel();
    }

    for (const badFetchSite of ["cross-site", "same-site"] as const) {
      const rejectedSite = await handleLiveEvents(
        new Request("http://127.0.0.1:3000/api/events", {
          headers: {
            cookie: "better-auth.session_token=abc",
            "sec-fetch-site": badFetchSite,
          },
        }),
        mockWorkspace,
      );
      assert.equal(rejectedSite.status, 403);
      assert.equal(rejectedSite.headers.get("Vary"), "Origin");
    }

    const agentBearerNoOrigin = await handleLiveEvents(
      new Request("http://127.0.0.1:3000/api/events", {
        headers: { authorization: "Bearer oe_agent_notAllowedHere123" },
      }),
      mockWorkspace,
    );
    assert.equal(agentBearerNoOrigin.status, 401);

    const badOriginWithPersonalBearer = await handleLiveEvents(
      new Request("http://127.0.0.1:3000/api/events", {
        headers: {
          origin: "https://evil.example",
          authorization: "Bearer oe_user_testToken1234567890",
        },
      }),
      mockWorkspace,
    );
    assert.equal(badOriginWithPersonalBearer.status, 403);

    const acBearer = new AbortController();
    const bearerOk = await handleLiveEvents(
      new Request("http://127.0.0.1:3000/api/events", {
        headers: {
          authorization: "Bearer oe_user_testToken1234567890",
          cookie: "better-auth.session_token=should_be_stripped",
        },
        signal: acBearer.signal,
      }),
      {
        ...mockWorkspace,
        principal: async (headers: Headers) => {
          assert.equal(headers.get("cookie"), null);
          assert.equal(
            headers.get("authorization"),
            "Bearer oe_user_testToken1234567890",
          );
          return {
            organizationId: "org-1",
            actor: { kind: "user", id: "user-1" },
            permissions: [],
          };
        },
      } as unknown as Workspace,
    );
    assert.equal(bearerOk.status, 200);
    assert.equal(bearerOk.headers.get("Vary"), "Origin");
    acBearer.abort();
    await bearerOk.body?.cancel();
  } finally {
    await broker.close();
  }
});

test("LiveEventsBroker with enablePostgresListen: false opens zero PG LISTEN clients and delivers local hints in RAM", async () => {
  let dbExecuteCalls = 0;
  let createListenCalls = 0;
  const broker = new LiveEventsBroker({
    connectionString: "postgres://unused:unused@localhost/unused",
    db: {
      execute: async () => {
        dbExecuteCalls += 1;
        return [];
      },
    } as unknown as Db,
    enablePostgresListen: false,
    createListenClient: () => {
      createListenCalls += 1;
      return {
        listen: async () => ({ unlisten: async () => {} }),
        end: async () => {},
      };
    },
  });

  try {
    const received: InvalidationHint[] = [];
    const unsub = broker.subscribe("org-1", (hint) => received.push(hint));
    assert.equal(createListenCalls, 0);
    assert.equal(broker.subscriberCount, 1);

    await broker.publish([
      {
        organizationId: "org-1",
        module: "agents",
        entity: "run",
        id: "run-1",
        kind: "created",
      },
    ]);
    assert.equal(createListenCalls, 0);
    assert.equal(received.length, 1);
    assert.equal(received[0]?.module, "agents");
    assert.equal(received[0]?.id, "run-1");

    unsub();
    assert.equal(broker.subscriberCount, 0);
    assert.equal(createListenCalls, 0);
    void dbExecuteCalls;
  } finally {
    await broker.close();
  }
});

test("hintsFromCommittedMutation emits agents hints when enqueueFromEvent/tickHeartbeats touch runs and [] when enqueued is 0", () => {
  const orgId = randomUUID();
  const runId1 = randomUUID();
  const runId2 = randomUUID();

  assert.deepEqual(
    hintsFromCommittedMutation({
      organizationId: orgId,
      action: "agents.worker.enqueueFromEvent",
      touched: [],
      input: {},
      result: { enqueued: 0 },
    }),
    [],
  );
  assert.deepEqual(
    hintsFromCommittedMutation({
      organizationId: orgId,
      action: "agents.worker.tickHeartbeats",
      touched: [],
      input: {},
      result: { enqueued: 0 },
    }),
    [],
  );

  assert.deepEqual(
    hintsFromCommittedMutation({
      organizationId: orgId,
      action: "agents.worker.enqueueFromEvent",
      touched: [{ module: "agents", type: "run", id: runId1 }],
      input: {},
      result: { enqueued: 1 },
    }),
    [
      {
        organizationId: orgId,
        module: "agents",
        entity: "run",
        id: runId1,
        kind: "unknown",
      },
    ],
  );
  assert.deepEqual(
    hintsFromCommittedMutation({
      organizationId: orgId,
      action: "agents.worker.tickHeartbeats",
      touched: [{ module: "agents", type: "run", id: runId2 }],
      input: {},
      result: { enqueued: 1 },
    }),
    [
      {
        organizationId: orgId,
        module: "agents",
        entity: "run",
        id: runId2,
        kind: "unknown",
      },
    ],
  );
});
