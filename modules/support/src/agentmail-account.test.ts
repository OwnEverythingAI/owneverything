import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, test } from "node:test";
import { agentMailAccount } from "./agentmail-account.ts";

/*
 * No test here reaches AgentMail. The adapter talks to a local HTTP server
 * whose answers copy the shapes of the public API reference:
 * https://docs.agentmail.to/api-reference/inboxes/list,
 * https://docs.agentmail.to/api-reference/domains/list and `/get`,
 * https://docs.agentmail.to/api-reference/webhooks/create, `/list`, `/get`,
 * `/update` and `/delete`.
 */

const KEY = "am_test_key_0123456789";
const SECRET = `whsec_${Buffer.from("local-signing-secret-01").toString("base64")}`;
const URL_OURS = "https://app.example.test/webhooks/email/agentmail/c0ffee";
const CLIENT = "owneverything:c0ffee";
const EVENTS = ["message.received", "message.bounced", "message.complained"];

interface Seen {
  method: string;
  path: string;
  authorization: string | undefined;
  body: unknown;
}
type Reply = { status?: number; body?: unknown; raw?: string; headers?: Record<string, string> };
let seen: Seen[] = [];
let route: (request: Seen) => Reply = () => ({ status: 404, body: {} });
let baseUrl = "";

const read = async (request: IncomingMessage) => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : undefined;
};
const server = createServer(async (request, response) => {
  const entry: Seen = {
    method: request.method ?? "",
    path: request.url ?? "",
    authorization: request.headers.authorization,
    body: await read(request),
  };
  seen.push(entry);
  const reply = route(entry);
  response.writeHead(reply.status ?? 200, {
    "Content-Type": "application/json",
    ...reply.headers,
  });
  response.end(reply.raw ?? JSON.stringify(reply.body ?? {}));
});

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => new Promise<void>((resolve) => server.close(() => resolve())));
beforeEach(() => {
  seen = [];
  route = () => ({ status: 404, body: {} });
});

const account = () => agentMailAccount({ baseUrl, timeoutMs: 2000 });
const credentials = { apiKey: KEY };
const pathOf = (entry: Seen) => entry.path.split("?")[0];

test("a key is only ever sent over TLS", async () => {
  // An installation pointed at plain HTTP still starts; no key leaves it.
  let requests = 0;
  const spy: typeof fetch = async () => {
    requests += 1;
    return Response.json({ inboxes: [], domains: [], webhooks: [] });
  };
  for (const insecure of ["http://api.example.test", "ftp://api.example.test"]) {
    const plain = agentMailAccount({ baseUrl: insecure, fetch: spy });
    assert.deepEqual(await plain.discover({ credentials }), {
      ok: false,
      code: "request_failed",
    });
    assert.deepEqual(
      await plain.ensureWebhook({
        credentials,
        url: URL_OURS,
        eventTypes: EVENTS,
        clientId: CLIENT,
      }),
      { ok: false, code: "request_failed" },
    );
  }
  assert.equal(requests, 0);
  const tls = agentMailAccount({ baseUrl: "https://api.agentmail.eu", fetch: spy });
  assert.ok((await tls.discover({ credentials })).ok);
  assert.ok(requests > 0);
});

test("discovery lists inboxes and domains with their verification state", async () => {
  route = (request) => {
    if (pathOf(request) === "/v0/inboxes")
      return {
        body: {
          count: 2,
          inboxes: [
            {
              pod_id: "pod_1",
              inbox_id: "Sales@Outreach.Example.test",
              email: "Sales@Outreach.Example.test",
              display_name: "Sales",
              created_at: "2026-01-01T00:00:00Z",
              updated_at: "2026-01-01T00:00:00Z",
            },
            { inbox_id: "inbox_456def" },
          ],
        },
      };
    if (pathOf(request) === "/v0/domains")
      return {
        body: {
          count: 2,
          domains: [
            { domain_id: "dom_1", domain: "Outreach.Example.test" },
            { domain_id: "dom_2", domain: "pending.example.test" },
          ],
        },
      };
    if (request.path === "/v0/domains/dom_1")
      return {
        body: {
          status: "VERIFIED",
          records: [{ type: "TXT", status: "VALID" }],
        },
      };
    if (request.path === "/v0/domains/dom_2")
      return {
        body: {
          status: "PENDING",
          records: [
            { type: "TXT", status: "MISSING" },
            { type: "MX", status: "VALID" },
            { type: "CNAME", status: "INVALID" },
          ],
        },
      };
    return { status: 404 };
  };
  const result = await account().discover({ credentials });
  assert.ok(result.ok);
  assert.deepEqual(result.inboxes, {
    status: "ok",
    code: null,
    truncated: false,
    items: [
      {
        inboxId: "Sales@Outreach.Example.test",
        email: "sales@outreach.example.test",
        displayName: "Sales",
      },
      // An opaque ID is not mistaken for an address.
      { inboxId: "inbox_456def", email: null, displayName: null },
    ],
  });
  assert.deepEqual(result.domains.items, [
    {
      domainId: "dom_1",
      domain: "outreach.example.test",
      status: "verified",
      missingRecords: 0,
    },
    {
      domainId: "dom_2",
      domain: "pending.example.test",
      status: "pending",
      missingRecords: 2,
    },
  ]);
  for (const request of seen) {
    assert.equal(request.method, "GET");
    assert.equal(request.authorization, `Bearer ${KEY}`);
  }
  assert.ok(
    seen.some((request) => request.path === "/v0/inboxes?limit=100"),
    "lists with a bounded page size",
  );
});

test("a key that may not list a resource still connects; a refused key does not", async () => {
  // Scoped key: no domain_read, and no listing of inboxes either.
  route = () => ({
    status: 403,
    body: { name: "ForbiddenError", code: "missing_permission", message: "x" },
  });
  const scoped = await account().discover({ credentials });
  assert.ok(scoped.ok);
  assert.equal(scoped.inboxes.status, "error");
  assert.equal(scoped.inboxes.code, "missing_permission");
  assert.equal(scoped.domains.status, "error");

  route = () => ({ status: 401, body: { message: "Invalid API key am_secret" } });
  assert.deepEqual(await account().discover({ credentials }), {
    ok: false,
    code: "unauthorized",
  });
  route = () => ({ status: 429 });
  assert.deepEqual(await account().discover({ credentials }), {
    ok: false,
    code: "rate_limited",
  });
  route = () => ({ status: 503 });
  assert.deepEqual(await account().discover({ credentials }), {
    ok: false,
    code: "provider_unavailable",
  });
  // A redirect is never followed, wherever it points.
  route = () => ({
    status: 302,
    headers: { Location: "http://169.254.169.254/latest/meta-data" },
  });
  assert.deepEqual(await account().discover({ credentials }), {
    ok: false,
    code: "request_failed",
  });
  // An answer that is not the documented shape, or far too large, is refused.
  route = () => ({ raw: "<html>gateway</html>" });
  assert.deepEqual(await account().discover({ credentials }), {
    ok: false,
    code: "invalid_response",
  });
  route = () => ({ raw: JSON.stringify({ inboxes: [], pad: "x".repeat(300_000) }) });
  assert.deepEqual(await account().discover({ credentials }), {
    ok: false,
    code: "invalid_response",
  });
  // A key that could smuggle a header is never sent.
  seen = [];
  assert.deepEqual(
    await account().discover({ credentials: { apiKey: "bad\r\nX-Evil: 1" } }),
    { ok: false, code: "invalid_request" },
  );
  assert.equal(seen.length, 0);
});

test("a long inbox list is read in bounded pages and reported as cut", async () => {
  route = (request) =>
    pathOf(request) === "/v0/inboxes"
      ? {
          body: {
            inboxes: [{ inbox_id: `box-${seen.length}@example.test` }],
            next_page_token: `page-${seen.length}`,
          },
        }
      : { body: { domains: [] } };
  const result = await account().discover({ credentials });
  assert.ok(result.ok);
  assert.equal(result.inboxes.truncated, true);
  assert.equal(
    seen.filter((request) => pathOf(request) === "/v0/inboxes").length,
    3,
  );
});

test("the webhook is created once, named for this workspace, with its three events", async () => {
  route = (request) => {
    if (request.method === "GET") return { body: { count: 0, webhooks: [] } };
    return {
      body: {
        webhook_id: "wh_new",
        url: URL_OURS,
        secret: SECRET,
        enabled: true,
        event_types: EVENTS,
        client_id: CLIENT,
      },
    };
  };
  const result = await account().ensureWebhook({
    credentials,
    url: URL_OURS,
    eventTypes: EVENTS,
    clientId: CLIENT,
  });
  assert.deepEqual(result, {
    ok: true,
    outcome: "created",
    webhookId: "wh_new",
    secret: SECRET,
    eventTypes: EVENTS,
  });
  const post = seen.find((request) => request.method === "POST");
  assert.equal(post?.path, "/v0/webhooks");
  assert.deepEqual(post?.body, {
    url: URL_OURS,
    event_types: EVENTS,
    client_id: CLIENT,
  });
});

test("this workspace's own webhook is found and reused, and brought up to date", async () => {
  route = (request) => {
    if (request.method === "GET" && pathOf(request) === "/v0/webhooks")
      return {
        body: {
          webhooks: [
            { webhook_id: "wh_other", url: "https://elsewhere.example.test/h" },
            {
              webhook_id: "wh_ours",
              url: URL_OURS,
              client_id: CLIENT,
              enabled: false,
              event_types: ["message.received"],
            },
          ],
        },
      };
    // The webhook as the provider holds it: read before the change and
    // read again after, when it must show what was asked for.
    const patched = seen.some((entry) => entry.method === "PATCH");
    if (request.method === "GET" || request.method === "PATCH")
      return {
        body: {
          webhook_id: "wh_ours",
          url: URL_OURS,
          secret: SECRET,
          enabled: patched,
          client_id: CLIENT,
          event_types: patched ? EVENTS : ["message.received"],
        },
      };
    return { status: 500 };
  };
  const result = await account().ensureWebhook({
    credentials,
    url: URL_OURS,
    eventTypes: EVENTS,
    clientId: CLIENT,
  });
  assert.ok(result.ok);
  assert.equal(result.outcome, "reused");
  assert.equal(result.webhookId, "wh_ours");
  assert.equal(result.secret, SECRET);
  assert.ok(!seen.some((request) => request.method === "POST"));
  const patch = seen.find((request) => request.method === "PATCH");
  assert.equal(patch?.path, "/v0/webhooks/wh_ours");
  assert.deepEqual(patch?.body, { event_types: EVENTS, enabled: true });

  // A webhook recorded earlier is this workspace's even when the list does
  // not echo the name it was created with.
  seen = [];
  route = (request) => {
    if (request.method === "GET" && pathOf(request) === "/v0/webhooks")
      return { body: { webhooks: [{ webhook_id: "wh_ours", url: URL_OURS }] } };
    return {
      body: {
        webhook_id: "wh_ours",
        url: URL_OURS,
        secret: SECRET,
        enabled: true,
        event_types: EVENTS,
      },
    };
  };
  const known = await account().ensureWebhook({
    credentials,
    url: URL_OURS,
    eventTypes: EVENTS,
    clientId: CLIENT,
    knownWebhookId: "wh_ours",
  });
  assert.ok(known.ok);
  assert.equal(known.outcome, "reused");
  assert.ok(seen.every((request) => request.method === "GET"));

  // Without that record, a webhook that does not carry this workspace's name
  // itself is somebody else's, whatever the list said.
  route = (request) => {
    if (request.method === "GET" && pathOf(request) === "/v0/webhooks")
      return {
        body: {
          webhooks: [{ webhook_id: "wh_ours", url: URL_OURS, client_id: CLIENT }],
        },
      };
    return {
      body: {
        webhook_id: "wh_ours",
        url: URL_OURS,
        secret: SECRET,
        enabled: true,
        event_types: EVENTS,
      },
    };
  };
  assert.deepEqual(
    await account().ensureWebhook({
      credentials,
      url: URL_OURS,
      eventTypes: EVENTS,
      clientId: CLIENT,
    }),
    { ok: false, code: "webhook_conflict" },
  );
});

test("the provider's own answer about a webhook is what counts, and it must show the change", async () => {
  const ensure = () =>
    account().ensureWebhook({
      credentials,
      url: URL_OURS,
      eventTypes: EVENTS,
      clientId: CLIENT,
    });
  const listed = {
    body: { webhooks: [{ webhook_id: "wh_ours", url: URL_OURS, client_id: CLIENT }] },
  };
  const detail = (overrides: Record<string, unknown>) => ({
    body: {
      webhook_id: "wh_ours",
      url: URL_OURS,
      secret: SECRET,
      enabled: true,
      client_id: CLIENT,
      event_types: EVENTS,
      ...overrides,
    },
  });

  // An extra subscription, such as mail flagged as spam, is removed.
  route = (request) => {
    if (pathOf(request) === "/v0/webhooks") return listed;
    return seen.some((entry) => entry.method === "PATCH")
      ? detail({})
      : detail({ event_types: [...EVENTS, "message.received.spam"] });
  };
  const trimmed = await ensure();
  assert.ok(trimmed.ok);
  assert.deepEqual(trimmed.eventTypes, EVENTS);
  assert.deepEqual(
    seen.find((request) => request.method === "PATCH")?.body,
    { event_types: EVENTS },
  );

  // The list said unrestricted; the webhook itself says otherwise.
  seen = [];
  route = (request) =>
    pathOf(request) === "/v0/webhooks"
      ? listed
      : detail({ inbox_ids: ["only@example.test"] });
  assert.deepEqual(await ensure(), { ok: false, code: "webhook_conflict" });
  assert.ok(seen.every((request) => request.method === "GET"));

  // The webhook itself carries somebody else's name.
  route = (request) =>
    pathOf(request) === "/v0/webhooks"
      ? listed
      : detail({ client_id: "someone-else" });
  assert.deepEqual(await ensure(), { ok: false, code: "webhook_conflict" });

  // Asked for one webhook, answered about another, or at another address.
  for (const wrong of [
    { webhook_id: "wh_other" },
    { url: "https://elsewhere.example.test/hook" },
  ]) {
    route = (request) =>
      pathOf(request) === "/v0/webhooks" ? listed : detail(wrong);
    assert.deepEqual(await ensure(), { ok: false, code: "invalid_response" });
  }

  // A change that the answer does not show was not made.
  for (const unchanged of [
    { event_types: ["message.received"] },
    { enabled: false },
    { inbox_ids: ["narrowed@example.test"] },
  ]) {
    seen = [];
    route = (request) => {
      if (pathOf(request) === "/v0/webhooks") return listed;
      // Before the change it needs one; read back afterwards, it still does.
      return seen.some((entry) => entry.method === "PATCH")
        ? detail(unchanged)
        : detail({ enabled: false, event_types: ["message.received"] });
    };
    const result = await ensure();
    assert.equal(result.ok, false, JSON.stringify(unchanged));
  }
  // Nor is silence an answer: enabled and the events must be stated.
  for (const unsaid of [{ enabled: undefined }, { event_types: undefined }]) {
    seen = [];
    route = (request) =>
      pathOf(request) === "/v0/webhooks" ? listed : detail(unsaid);
    assert.equal((await ensure()).ok, false, JSON.stringify(unsaid));
  }

  // A created webhook must be the one that was asked for.
  for (const wrong of [
    { url: "https://elsewhere.example.test/hook" },
    { event_types: ["message.received"] },
    { pod_ids: ["pod_1"] },
    { enabled: false },
    { client_id: "someone-else" },
  ]) {
    route = (request) =>
      request.method === "GET" ? { body: { webhooks: [] } } : detail(wrong);
    assert.deepEqual(await ensure(), { ok: false, code: "invalid_response" });
  }
  // A create answer without the signing secret is read back for it.
  seen = [];
  route = (request) => {
    if (request.method === "POST") return detail({ secret: undefined });
    return pathOf(request) === "/v0/webhooks"
      ? { body: { webhooks: [] } }
      : detail({});
  };
  const readBack = await ensure();
  assert.ok(readBack.ok);
  assert.equal(readBack.secret, SECRET);
  assert.equal(seen.at(-1)?.path, "/v0/webhooks/wh_ours");

  // A create answer that leaves the events unsaid is checked by reading the
  // webhook back, and accepted only when that states them.
  for (const [readBack, ok] of [
    [detail({}), true],
    [detail({ event_types: ["message.received"] }), false],
  ] as const) {
    route = (request) => {
      if (request.method === "POST") return detail({ event_types: undefined });
      return pathOf(request) === "/v0/webhooks"
        ? { body: { webhooks: [] } }
        : readBack;
    };
    assert.equal((await ensure()).ok, ok);
  }
});

test("a webhook somebody else made is never changed, duplicated or adopted", async () => {
  const mutated = () =>
    seen.some((request) => request.method !== "GET");
  const ensure = () =>
    account().ensureWebhook({
      credentials,
      url: URL_OURS,
      eventTypes: EVENTS,
      clientId: CLIENT,
    });

  // Same address, not ours.
  route = () => ({
    body: {
      webhooks: [{ webhook_id: "wh_theirs", url: URL_OURS, client_id: "someone" }],
    },
  });
  assert.deepEqual(await ensure(), { ok: false, code: "webhook_conflict" });
  assert.equal(mutated(), false);

  // Ours, but narrowed to some inboxes since.
  seen = [];
  route = () => ({
    body: {
      webhooks: [
        {
          webhook_id: "wh_ours",
          url: URL_OURS,
          client_id: CLIENT,
          inbox_ids: ["only@example.test"],
        },
      ],
    },
  });
  assert.deepEqual(await ensure(), { ok: false, code: "webhook_conflict" });
  assert.equal(mutated(), false);

  // A list too long to search to its end cannot rule out a duplicate.
  seen = [];
  route = () => ({
    body: {
      webhooks: [{ webhook_id: `wh_${seen.length}`, url: "https://x.example.test/" }],
      next_page_token: "more",
    },
  });
  assert.deepEqual(await ensure(), { ok: false, code: "webhook_conflict" });
  assert.equal(mutated(), false);

  // The provider may not be told to deliver over plain HTTP, or with
  // credentials in the address.
  seen = [];
  for (const url of [
    "http://app.example.test/webhooks/email/agentmail/c0ffee",
    "https://user:pass@app.example.test/hook",
    "not a url",
  ])
    assert.deepEqual(
      await account().ensureWebhook({
        credentials,
        url,
        eventTypes: EVENTS,
        clientId: CLIENT,
      }),
      { ok: false, code: "invalid_request" },
    );
  assert.equal(seen.length, 0);
});

test("a secret that is not a signing secret, and a plan limit, are reported as such", async () => {
  route = (request) =>
    request.method === "GET"
      ? { body: { webhooks: [] } }
      : { body: { webhook_id: "wh_new", url: URL_OURS, secret: "hunter2" } };
  const ensure = () =>
    account().ensureWebhook({
      credentials,
      url: URL_OURS,
      eventTypes: EVENTS,
      clientId: CLIENT,
    });
  assert.deepEqual(await ensure(), { ok: false, code: "invalid_response" });

  route = (request) =>
    request.method === "GET"
      ? { body: { webhooks: [] } }
      : { status: 403, body: { code: "limit_exceeded", message: "plan" } };
  assert.deepEqual(await ensure(), { ok: false, code: "limit_exceeded" });

  route = () => ({ status: 403, body: { code: "missing_permission" } });
  assert.deepEqual(await ensure(), { ok: false, code: "missing_permission" });
});

test("only this workspace's webhook is deleted, and one already gone is success", async () => {
  route = (request) =>
    request.method === "GET"
      ? { body: { webhook_id: "wh_ours", url: URL_OURS, client_id: CLIENT } }
      : {};
  assert.deepEqual(
    await account().removeWebhook({
      credentials,
      webhookId: "wh_ours",
      clientId: CLIENT,
    }),
    { ok: true },
  );
  assert.deepEqual(
    seen.map((request) => `${request.method} ${request.path}`),
    ["GET /v0/webhooks/wh_ours", "DELETE /v0/webhooks/wh_ours"],
  );

  seen = [];
  route = () => ({
    body: { webhook_id: "wh_x", url: URL_OURS, client_id: "renamed-by-someone" },
  });
  assert.deepEqual(
    await account().removeWebhook({
      credentials,
      webhookId: "wh_x",
      clientId: CLIENT,
    }),
    { ok: false, code: "webhook_conflict" },
  );
  assert.ok(!seen.some((request) => request.method === "DELETE"));

  route = () => ({ status: 404 });
  assert.deepEqual(
    await account().removeWebhook({
      credentials,
      webhookId: "wh_gone",
      clientId: CLIENT,
    }),
    { ok: true },
  );
  // An ID that would step to another endpoint is never put in a path.
  seen = [];
  assert.deepEqual(
    await account().removeWebhook({
      credentials,
      webhookId: "..",
      clientId: CLIENT,
    }),
    { ok: false, code: "invalid_request" },
  );
  assert.equal(seen.length, 0);
});
