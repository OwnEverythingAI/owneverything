import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { InboundEmail, type OutboundEmail } from "@owneverything/contracts";
import { ActionError, signStandardWebhook } from "@owneverything/core";
import {
  AgentMailFailure,
  agentMail,
  createAgentMailWebhookHandler,
  MAX_AGENTMAIL_WEBHOOK_BYTES,
  normalizeAgentMailEvent,
  senderAddress,
} from "./agentmail.ts";

/*
 * No test here reaches AgentMail. The adapter talks to a local HTTP server,
 * and the fixtures below copy the shapes the public documentation records.
 */

/**
 * Response of both send endpoints.
 * https://docs.agentmail.to/api-reference/inboxes/messages/send
 * https://docs.agentmail.to/api-reference/inboxes/messages/reply
 */
const sendResponse = {
  message_id: "<sent789@agentmail.to>",
  thread_id: "thd_789ghi",
};
/**
 * A `message.received` webhook payload, from the example in
 * https://docs.agentmail.to/events with the reply fields listed in
 * https://docs.agentmail.to/api-reference/webhooks/events/message-received
 */
const receivedEvent = {
  type: "event",
  event_type: "message.received",
  event_id: "c81e728d9d4c2f636f067f89cc14862c",
  message: {
    inbox_id: "support@example.test",
    thread_id: "thd_789ghi",
    message_id: "<abc123@agentmail.to>",
    labels: ["received"],
    timestamp: "2023-10-27T10:00:00Z",
    from: "Jane Doe <jane@example.com>",
    to: ["Support Agent <support@example.test>"],
    subject: "Question about my account",
    preview: "A short preview of the email text...",
    text: "The full text body of the email.",
    html: "<html>...</html>",
    in_reply_to: "<parent456@agentmail.to>",
    references: ["<ref001@agentmail.to>", "<parent456@agentmail.to>"],
    size: 2048,
    updated_at: "2023-10-27T10:00:00Z",
    created_at: "2023-10-27T10:00:00Z",
  },
  thread: {
    inbox_id: "support@example.test",
    thread_id: "thd_789ghi",
    labels: ["received"],
    timestamp: "2023-10-27T10:00:00Z",
    senders: ["Jane Doe <jane@example.com>"],
    recipients: ["Support Agent <support@example.test>"],
    subject: "Question about my account",
    preview: "A short preview of the email text...",
    last_message_id: "<abc123@agentmail.to>",
    message_count: 1,
    size: 2048,
    updated_at: "2023-10-27T10:00:00Z",
    created_at: "2023-10-27T10:00:00Z",
  },
};

interface Seen {
  method: string;
  url: string;
  authorization: string | undefined;
  contentType: string | undefined;
  body: unknown;
}
let seen: Seen[] = [];
/** What the fake AgentMail answers next. */
let next: { status: number; body: string; delayMs?: number; location?: string } =
  { status: 200, body: JSON.stringify(sendResponse) };
const read = async (request: IncomingMessage) => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
};
const server = createServer(async (request, response) => {
  const text = await read(request);
  seen.push({
    method: request.method!,
    url: request.url!,
    authorization: request.headers.authorization,
    contentType: request.headers["content-type"],
    body: text ? JSON.parse(text) : null,
  });
  if (next.delayMs) await new Promise((done) => setTimeout(done, next.delayMs));
  response.writeHead(next.status, {
    "Content-Type": "application/json",
    ...(next.location ? { Location: next.location } : {}),
  });
  response.end(next.body);
});
let baseUrl = "";
before(async () => {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => new Promise((done) => server.close(done)));

const message: OutboundEmail = {
  from: "support@example.test",
  to: "jane@example.com",
  subject: "Re: Question about my account",
  text: "Thanks, Jane. That is fixed now.",
  inReplyTo: null,
  references: [],
  replyToProviderMessageId: null,
  idempotencyKey: "4b0a2a5e-5d0d-4a39-9d0f-6c1d1d2f7a10",
};
const apiKey = "am_test_key_never_real";
const credentials = { apiKey };
function adapter(options: { timeoutMs?: number } = {}) {
  seen = [];
  next = { status: 200, body: JSON.stringify(sendResponse) };
  return agentMail({ baseUrl, ...options });
}

test("a new conversation posts to the documented send endpoint and returns the provider's IDs", async () => {
  const mail = adapter();
  assert.equal(mail.provider, "agentmail");
  const result = await mail.send({ credentials, message });
  assert.deepEqual(result, {
    status: "sent",
    providerMessageId: "<sent789@agentmail.to>",
    internetMessageId: "<sent789@agentmail.to>",
    providerThreadId: "thd_789ghi",
  });
  assert.deepEqual(seen, [
    {
      method: "POST",
      url: "/v0/inboxes/support%40example.test/messages/send",
      authorization: `Bearer ${apiKey}`,
      contentType: "application/json",
      body: {
        to: ["jane@example.com"],
        subject: "Re: Question about my account",
        text: "Thanks, Jane. That is fixed now.",
      },
    },
  ]);
});

test("an answer to a message AgentMail holds uses the reply endpoint, with the message ID encoded", async () => {
  const mail = adapter();
  await mail.send({
    credentials,
    message: {
      ...message,
      inReplyTo: "<abc123@agentmail.to>",
      references: ["<abc123@agentmail.to>"],
      replyToProviderMessageId: "<abc123@agentmail.to>",
    },
  });
  assert.equal(seen.length, 1);
  assert.equal(
    seen[0]!.url,
    "/v0/inboxes/support%40example.test/messages/%3Cabc123%40agentmail.to%3E/reply",
  );
  // AgentMail derives the subject and threading headers from the message replied to.
  assert.deepEqual(seen[0]!.body, {
    to: ["jane@example.com"],
    text: "Thanks, Jane. That is fixed now.",
  });
});

test("a conversation that began with another provider keeps its threading headers", async () => {
  const mail = adapter();
  await mail.send({
    credentials,
    message: {
      ...message,
      inReplyTo: "<other2@mail.example.net>",
      references: ["<other1@mail.example.net>"],
    },
  });
  assert.equal(seen[0]!.url, "/v0/inboxes/support%40example.test/messages/send");
  assert.deepEqual((seen[0]!.body as { headers: unknown }).headers, {
    "In-Reply-To": "<other2@mail.example.net>",
    References: "<other1@mail.example.net> <other2@mail.example.net>",
  });
});

test("non-reply sends forward optional RFC 8058 headers and merge safely with threading headers", async () => {
  const mail = adapter();
  await mail.send({
    credentials,
    message: {
      ...message,
      headers: {
        "List-Unsubscribe": "<https://workspace.example.test/api/broadcasts/unsubscribe?token=abc>",
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
      },
    },
  });
  assert.equal(seen[0]!.url, "/v0/inboxes/support%40example.test/messages/send");
  assert.deepEqual((seen[0]!.body as { headers: unknown }).headers, {
    "List-Unsubscribe": "<https://workspace.example.test/api/broadcasts/unsubscribe?token=abc>",
    "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
  });

  // Empty headers object omits the headers key completely.
  await mail.send({
    credentials,
    message: {
      ...message,
      headers: {},
    },
  });
  assert.equal("headers" in (seen[1]!.body as Record<string, unknown>), false);

  // Merged with In-Reply-To / References when both are provided.
  await mail.send({
    credentials,
    message: {
      ...message,
      inReplyTo: "<other2@mail.example.net>",
      references: ["<other1@mail.example.net>"],
      headers: {
        "List-Unsubscribe": "<https://workspace.example.test/api/broadcasts/unsubscribe?token=xyz>",
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
      },
    },
  });
  assert.deepEqual((seen[2]!.body as { headers: unknown }).headers, {
    "List-Unsubscribe": "<https://workspace.example.test/api/broadcasts/unsubscribe?token=xyz>",
    "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    "In-Reply-To": "<other2@mail.example.net>",
    References: "<other1@mail.example.net> <other2@mail.example.net>",
  });
});

test("an outright refusal is rejected with a fixed code and never echoes provider text", async () => {
  const mail = adapter();
  for (const [status, code] of [
    [400, "validation_error"],
    [401, "unauthorized"],
    [403, "message_rejected"],
    [404, "not_found"],
    [422, "validation_error"],
  ] as const) {
    next = {
      status,
      body: JSON.stringify({
        name: "Error",
        message: "private provider detail for jane@example.com",
      }),
    };
    const result = await mail.send({ credentials, message });
    assert.deepEqual(result, { status: "rejected", code });
  }
  assert.equal(seen.length, 5);
});

test("anything that is not a clear refusal or a readable receipt throws, so the caller records an uncertain send", async () => {
  const mail = adapter();
  const fails = async (code: string) => {
    await assert.rejects(
      mail.send({ credentials, message }),
      (error) =>
        error instanceof AgentMailFailure &&
        error.code === code &&
        !/jane|private/.test(error.message),
    );
  };
  next = { status: 500, body: '{"message":"private"}' };
  await fails("provider_unavailable");
  next = { status: 409, body: '{"message":"private"}' };
  await fails("provider_error");
  next = { status: 429, body: "{}" };
  await fails("provider_error");
  next = { status: 200, body: "not json" };
  await fails("invalid_response");
  next = { status: 200, body: JSON.stringify({ thread_id: "thd_1" }) };
  await fails("invalid_response");
  next = { status: 200, body: JSON.stringify("x".repeat(70_000)) };
  await fails("response_too_large");
  // A redirect is never followed: the API key would travel with it.
  next = { status: 307, body: "", location: `${baseUrl}/elsewhere` };
  await fails("request_failed");
  assert.equal(seen.length, 7);
});

test("a timeout and a caller's abort both throw without a second attempt", async () => {
  const slow = adapter({ timeoutMs: 50 });
  next = { status: 200, body: JSON.stringify(sendResponse), delayMs: 300 };
  await assert.rejects(
    slow.send({ credentials, message }),
    (error) => error instanceof AgentMailFailure && error.code === "request_failed",
  );
  assert.equal(seen.length, 1);
  const mail = adapter();
  next = { status: 200, body: JSON.stringify(sendResponse), delayMs: 300 };
  const abort = new AbortController();
  setTimeout(() => abort.abort(), 30);
  await assert.rejects(mail.send({ credentials, message, signal: abort.signal }));
  assert.equal(seen.length, 1);
});

test("an invalid message or key is refused before any request", async () => {
  const mail = adapter();
  assert.deepEqual(
    await mail.send({ credentials, message: { ...message, to: "not an address" } }),
    { status: "rejected", code: "invalid_request" },
  );
  assert.deepEqual(
    await mail.send({
      credentials: { apiKey: "bad\r\nX-Injected: 1" },
      message,
    }),
    { status: "rejected", code: "invalid_request" },
  );
  assert.deepEqual(await mail.send({ credentials: { apiKey: "" }, message }), {
    status: "rejected",
    code: "invalid_request",
  });
  assert.deepEqual(await mail.send({ credentials: {}, message }), {
    status: "rejected",
    code: "invalid_request",
  });
  assert.equal(seen.length, 0);
});

test("an ID that is a dot segment never reaches a URL", async () => {
  const mail = adapter();
  // `encodeURIComponent` leaves `.` and `..` alone, and URL normalization
  // would turn them into a different endpoint.
  for (const override of [
    { replyToProviderMessageId: ".." },
    { replyToProviderMessageId: "." },
    { from: ".." },
    { from: "." },
  ])
    assert.deepEqual(
      await mail.send({ credentials, message: { ...message, ...override } }),
      { status: "rejected", code: "invalid_request" },
    );
  assert.equal(seen.length, 0);
  // Anything else that looks like a path stays one encoded segment.
  await mail.send({
    credentials,
    message: { ...message, replyToProviderMessageId: "../../v0/inboxes" },
  });
  assert.equal(
    seen[0]!.url,
    "/v0/inboxes/support%40example.test/messages/..%2F..%2Fv0%2Finboxes/reply",
  );
});

test("a message.received event becomes a neutral inbound message", () => {
  const result = normalizeAgentMailEvent(receivedEvent);
  assert.ok("message" in result);
  assert.deepEqual(InboundEmail.parse(result.message), {
    provider: "agentmail",
    providerMessageId: "<abc123@agentmail.to>",
    providerThreadId: "thd_789ghi",
    internetMessageId: "<abc123@agentmail.to>",
    inReplyTo: "<parent456@agentmail.to>",
    references: ["<ref001@agentmail.to>", "<parent456@agentmail.to>"],
    inbox: "support@example.test",
    from: "Jane Doe <jane@example.com>",
    fromAddress: "jane@example.com",
    to: ["Support Agent <support@example.test>"],
    subject: "Question about my account",
    text: "The full text body of the email.",
    truncated: false,
    hasAttachments: false,
    sentAt: "2023-10-27T10:00:00.000Z",
  });
});

test("inbound bodies are plain text, bounded and marked when cut or left out", () => {
  const event = (fields: Record<string, unknown>) => {
    const { text: _text, ...rest } = receivedEvent.message;
    const result = normalizeAgentMailEvent({
      ...receivedEvent,
      message: { ...rest, ...fields },
    });
    assert.ok("message" in result);
    return result.message;
  };
  // HTML only: the preview stands in and the message is marked cut.
  const htmlOnly = event({});
  assert.equal(htmlOnly.text, "A short preview of the email text...");
  assert.equal(htmlOnly.truncated, true);
  // Above 64 KiB AgentMail sends body_url instead of the body.
  const large = event({
    preview: undefined,
    body_url: "https://example.test/body",
    body_expires_at: "2023-10-27T11:00:00Z",
  });
  assert.equal(large.text, "");
  assert.equal(large.truncated, true);
  const long = event({ text: "x".repeat(60_000) });
  assert.equal(long.text.length, 50_000);
  assert.equal(long.truncated, true);
  const attached = event({
    text: "See attached",
    attachments: [{ attachment_id: "att_1", size: 10 }],
    subject: "Two\r\nlines",
    from: "not an address",
  });
  assert.equal(attached.hasAttachments, true);
  assert.equal(attached.subject, "Two lines");
  assert.equal(attached.fromAddress, null);
});

test("normalizeAgentMailEvent accepts string from_ alongside from and explicit null optional fields", () => {
  const withStringFromUnderscore = normalizeAgentMailEvent({
    ...receivedEvent,
    message: {
      ...receivedEvent.message,
      from_: "Jane Doe <jane@example.com>",
    },
  });
  assert.ok("message" in withStringFromUnderscore);
  assert.equal(withStringFromUnderscore.message.from, "Jane Doe <jane@example.com>");
  assert.equal(withStringFromUnderscore.message.fromAddress, "jane@example.com");

  const withNulls = normalizeAgentMailEvent({
    ...receivedEvent,
    message: {
      inbox_id: "support@example.test",
      thread_id: "thd_nulls",
      message_id: "<nulls@agentmail.to>",
      timestamp: "2023-10-27T10:00:00Z",
      from: null,
      from_: "Solo Sender <solo@example.com>",
      to: null,
      subject: null,
      text: null,
      preview: "Preview fallback",
      in_reply_to: null,
      references: null,
      attachments: null,
      body_url: null,
    },
  });
  assert.ok("message" in withNulls);
  assert.equal(withNulls.message.fromAddress, "solo@example.com");
  assert.equal(withNulls.message.text, "Preview fallback");
  assert.equal(withNulls.message.truncated, true);
  assert.equal(withNulls.message.inReplyTo, null);
  assert.deepEqual(withNulls.message.references, []);

  // Blank `from` and `text` fall back to `from_` and `preview`, and string `to`/`references` parse cleanly.
  const withBlanks = normalizeAgentMailEvent({
    ...receivedEvent,
    message: {
      inbox_id: "support@example.test",
      thread_id: "thd_blanks",
      message_id: "<blanks@agentmail.to>",
      timestamp: "2023-10-27T10:00:00Z",
      from: "   ",
      from_: "Fallback Sender <fallback@example.com>",
      to: "Support <support@example.test>",
      text: "  ",
      preview: "Blank text preview",
      references: "<r1@example.com> <r2@example.com>",
    },
  });
  assert.ok("message" in withBlanks);
  assert.equal(withBlanks.message.from, "Fallback Sender <fallback@example.com>");
  assert.equal(withBlanks.message.fromAddress, "fallback@example.com");
  assert.equal(withBlanks.message.text, "Blank text preview");
  assert.equal(withBlanks.message.truncated, true);
  assert.deepEqual(withBlanks.message.to, ["Support <support@example.test>"]);
  assert.deepEqual(withBlanks.message.references, [
    "<r1@example.com>",
    "<r2@example.com>",
  ]);
});

test("support webhook logs sanitized outcomes, masks unknown event types, and survives sync/async failing loggers", async () => {
  const logs: Array<{
    status: number;
    outcome: string;
    eventType?: string;
    issues?: readonly { path: string; code: string }[];
  }> = [];
  const runtime = {
    execute: async () => {
      throw new Error("should not run");
    },
  };
  const secret = `whsec_${Buffer.from("support-log-test-secret-bytes-32").toString("base64")}`;
  const nowMs = 1_700_000_000_000;
  const ts = String(Math.floor(nowMs / 1000));
  const handler = createAgentMailWebhookHandler(
    runtime,
    {
      organizationId: "org-1",
      settings: async () => ({ inbox: "support@example.test", webhookSecret: secret }),
      log: (entry) => logs.push(entry),
    },
    () => nowMs,
  );
  const badBody = JSON.stringify({
    event_type: "message.received",
    event_id: "evt_bad",
    message: { inbox_id: "support@example.test" },
  });
  const sig = signStandardWebhook(secret, "msg_1", ts, badBody);
  const res = await handler(
    new Request("https://workspace.test/api/support/email/agentmail", {
      method: "POST",
      headers: {
        "svix-id": "msg_1",
        "svix-timestamp": ts,
        "svix-signature": sig,
      },
      body: badBody,
    }),
  );
  assert.equal(res.status, 400);
  assert.equal(logs[0]?.status, 400);
  assert.equal(logs[0]?.outcome, "invalid_payload");
  assert.equal(logs[0]?.eventType, "message.received");
  assert.ok(logs[0]?.issues?.some((issue) => issue.path === "thread_id"));

  // Untrusted event_type values (an email address or oversized string) are masked to "unknown".
  for (const untrusted of ["private@example.test", "x".repeat(150)]) {
    const body = JSON.stringify({
      event_type: untrusted,
      event_id: "evt_untrusted",
    });
    const eventSig = signStandardWebhook(secret, "msg_u", ts, body);
    const resp = await handler(
      new Request("https://workspace.test/api/support/email/agentmail", {
        method: "POST",
        headers: {
          "svix-id": "msg_u",
          "svix-timestamp": ts,
          "svix-signature": eventSig,
        },
        body,
      }),
    );
    assert.ok(resp.status === 200 || resp.status === 400);
    const last = logs.at(-1);
    assert.equal(last?.eventType, "unknown");
    assert.equal(JSON.stringify(last).includes(untrusted), false);
  }

  const throwingHandler = createAgentMailWebhookHandler(
    runtime,
    {
      organizationId: "org-1",
      settings: async () => ({ inbox: "support@example.test", webhookSecret: secret }),
      log: () => {
        throw new Error("logger exploded");
      },
    },
    () => nowMs,
  );
  const unauth = await throwingHandler(
    new Request("https://workspace.test/api/support/email/agentmail", {
      method: "POST",
      body: "{}",
    }),
  );
  assert.equal(unauth.status, 401);

  const asyncRejectingHandler = createAgentMailWebhookHandler(
    runtime,
    {
      organizationId: "org-1",
      settings: async () => ({ inbox: "support@example.test", webhookSecret: secret }),
      log: () => Promise.reject(new Error("async logger boom")) as unknown as void,
    },
    () => nowMs,
  );
  const asyncUnauth = await asyncRejectingHandler(
    new Request("https://workspace.test/api/support/email/agentmail", {
      method: "POST",
      body: "{}",
    }),
  );
  assert.equal(asyncUnauth.status, 401);
});

test("other event types are ignored and malformed events are invalid", () => {
  for (const event_type of [
    "message.received.spam",
    "message.received.blocked",
    "message.received.unauthenticated",
    "message.sent",
    "message.delivered",
    "domain.verified",
  ])
    assert.deepEqual(normalizeAgentMailEvent({ ...receivedEvent, event_type }), {
      ignored: "event_type",
    });
  assert.ok("invalid" in normalizeAgentMailEvent({}));
  assert.ok("invalid" in normalizeAgentMailEvent(null));
  assert.ok(
    "invalid" in
      normalizeAgentMailEvent({ ...receivedEvent, message: { inbox_id: "x" } }),
  );
  assert.ok(
    "invalid" in
      normalizeAgentMailEvent({
        ...receivedEvent,
        message: { ...receivedEvent.message, timestamp: "yesterday" },
      }),
  );
});

test("senderAddress reads a bare or a named address", () => {
  assert.equal(senderAddress("Jane Doe <Jane@Example.com>"), "jane@example.com");
  assert.equal(senderAddress("jane@example.com"), "jane@example.com");
  assert.equal(senderAddress('"Doe, Jane" <jane@example.com>'), "jane@example.com");
  assert.equal(senderAddress("Jane Doe"), null);
  assert.equal(senderAddress(""), null);
});

/* ---- The inbound webhook ---- */

const secret = `whsec_${Buffer.alloc(24, 3).toString("base64")}`;
const nowMs = 1_800_000_000_000;
const timestamp = String(nowMs / 1000);
function webhook(
  settings: { inbox: string | null; webhookSecret: string | null } = {
    inbox: "support@example.test",
    webhookSecret: secret,
  },
) {
  const calls: { name: string; input: unknown; principal: unknown; key: string }[] = [];
  let outcome: unknown = {
    outcome: "created",
    ticketId: "6f0c9f3e-52a4-4a4e-8a0e-2e3f8f8d9b01",
    messageId: "6f0c9f3e-52a4-4a4e-8a0e-2e3f8f8d9b02",
  };
  let settingsReads = 0;
  const handler = createAgentMailWebhookHandler(
    {
      execute: async (name, input, principal, key) => {
        calls.push({ name, input, principal, key: key! });
        if (outcome instanceof Error) throw outcome;
        return outcome;
      },
    },
    {
      organizationId: "workspace-1",
      settings: async () => {
        settingsReads += 1;
        return settings;
      },
    },
    () => nowMs,
  );
  return {
    calls,
    handler,
    reads: () => settingsReads,
    fail(error: Error) {
      outcome = error;
    },
  };
}
function delivery(
  body: string | Uint8Array,
  overrides: Record<string, string | null> = {},
  method = "POST",
) {
  const headers = new Headers({
    "content-type": "application/json",
    "svix-id": "msg_2b1dYz8Fv3uP0sT",
    "svix-timestamp": timestamp,
    "svix-signature": signStandardWebhook(
      secret,
      "msg_2b1dYz8Fv3uP0sT",
      timestamp,
      body,
    ),
  });
  for (const [name, value] of Object.entries(overrides))
    if (value === null) headers.delete(name);
    else headers.set(name, value);
  return new Request("https://workspace.example.test/api/support/email/agentmail", {
    method,
    headers,
    ...(method === "POST" ? { body: body as BodyInit } : {}),
  });
}
const raw = JSON.stringify(receivedEvent);

test("a signed delivery is normalized and handed to the intake action as the inbound service", async () => {
  const hook = webhook();
  const response = await hook.handler(delivery(raw));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { ok: true, outcome: "created" });
  assert.equal(hook.calls.length, 1);
  const [call] = hook.calls;
  assert.equal(call!.name, "support.email.ingest");
  assert.deepEqual(call!.principal, {
    organizationId: "workspace-1",
    actor: { kind: "service", id: "support.email.inbound" },
    permissions: ["support:mail"],
  });
  assert.equal(
    (call!.input as { message: { providerMessageId: string } }).message
      .providerMessageId,
    "<abc123@agentmail.to>",
  );
  // Identical bytes are one delivery: the same retry key every time.
  await hook.handler(
    delivery(raw, {
      "svix-id": "msg_redelivered",
      "svix-signature": signStandardWebhook(
        secret,
        "msg_redelivered",
        timestamp,
        raw,
      ),
    }),
  );
  assert.equal(hook.calls[1]!.key, call!.key);
  assert.match(call!.key, /^support\.email:agentmail:[a-f0-9]{64}$/);
});

test("nothing is parsed or stored before the signature verifies", async () => {
  const hook = webhook();
  // Invalid JSON with a bad signature is a signature failure, not a parse error.
  const forged = await hook.handler(
    delivery("{not json", { "svix-signature": "v1,AAAA" }),
  );
  assert.equal(forged.status, 401);
  for (const overrides of [
    { "svix-signature": null },
    { "svix-id": null },
    { "svix-timestamp": null },
    { "svix-timestamp": String(nowMs / 1000 - 301) },
    { "svix-id": "msg_another" },
    {
      "svix-signature": signStandardWebhook(
        `whsec_${Buffer.alloc(24, 4).toString("base64")}`,
        "msg_2b1dYz8Fv3uP0sT",
        timestamp,
        raw,
      ),
    },
  ]) {
    const response = await hook.handler(delivery(raw, overrides));
    assert.equal(response.status, 401, JSON.stringify(overrides));
    assert.deepEqual(await response.json(), {
      error: "Invalid webhook signature",
    });
  }
  // A body changed after signing.
  const tampered = delivery(raw.replace("jane@", "mallory@"), {
    "svix-signature": signStandardWebhook(
      secret,
      "msg_2b1dYz8Fv3uP0sT",
      timestamp,
      raw,
    ),
  });
  assert.equal((await hook.handler(tampered)).status, 401);
  assert.equal(hook.calls.length, 0);
  // Verified but not JSON, or not an event.
  assert.equal((await hook.handler(delivery("{not json"))).status, 400);
  const shapeless = await hook.handler(delivery(JSON.stringify({ a: 1 })));
  assert.equal(shapeless.status, 400);
  assert.doesNotMatch(await shapeless.text(), /jane/);
  assert.equal(hook.calls.length, 0);
});

test("bodies are bounded before verification, by header and by stream", async () => {
  const hook = webhook();
  const declared = await hook.handler(
    delivery(raw, { "content-length": String(MAX_AGENTMAIL_WEBHOOK_BYTES + 1) }),
  );
  assert.equal(declared.status, 413);
  const big = Buffer.alloc(MAX_AGENTMAIL_WEBHOOK_BYTES + 10, 0x20);
  const streamed = await hook.handler(delivery(big));
  assert.equal(streamed.status, 413);
  assert.equal(hook.calls.length, 0);
});

test("an unconfigured or malformed workspace secret answers 503, other methods 405, and requests without headers never read settings", async () => {
  for (const settings of [
    { inbox: "support@example.test", webhookSecret: null },
    { inbox: null, webhookSecret: secret },
    { inbox: "support@example.test", webhookSecret: "not-a-whsec-secret" },
    { inbox: "support@example.test", webhookSecret: "whsec_tooShort" },
    { inbox: "support@example.test", webhookSecret: `${secret} ` },
  ]) {
    const hook = webhook(settings);
    const response = await hook.handler(delivery(raw));
    assert.equal(response.status, 503);
    assert.equal(hook.calls.length, 0);
  }
  const hook = webhook();
  assert.equal((await hook.handler(delivery(raw, {}, "GET"))).status, 405);
  assert.equal(
    (await hook.handler(delivery(raw, { "svix-signature": null }))).status,
    401,
  );
  assert.equal(hook.reads(), 0);
});

test("mail for another inbox and the desk's own mail are dropped before the intake action, so nothing remembers the decision", async () => {
  const other = webhook({ inbox: "sales@example.test", webhookSecret: secret });
  const response = await other.handler(delivery(raw));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, outcome: "ignored" });
  assert.equal(other.calls.length, 0);
  // The same bytes are accepted once the inbox setting matches.
  const corrected = webhook();
  assert.equal((await corrected.handler(delivery(raw))).status, 200);
  assert.equal(corrected.calls.length, 1);
  const own = JSON.stringify({
    ...receivedEvent,
    message: { ...receivedEvent.message, from: "Desk <Support@Example.test>" },
  });
  const hook = webhook();
  assert.deepEqual(await (await hook.handler(delivery(own))).json(), {
    ok: true,
    outcome: "ignored",
  });
  assert.equal(hook.calls.length, 0);
});

test("other event types are acknowledged without calling the intake action", async () => {
  const hook = webhook();
  for (const event_type of ["message.received.spam", "message.sent"]) {
    const body = JSON.stringify({ ...receivedEvent, event_type });
    const response = await hook.handler(delivery(body));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, outcome: "ignored" });
  }
  assert.equal(hook.calls.length, 0);
});

test("intake failures map to retryable statuses without echoing detail", async () => {
  for (const [error, status] of [
    [new ActionError("FORBIDDEN", "App support is disabled: secret detail"), 403],
    [new ActionError("CONFLICT", "secret detail"), 409],
    [new ActionError("INVALID_INPUT", "secret detail"), 400],
    [new Error("connection refused: secret detail"), 503],
  ] as const) {
    const hook = webhook();
    hook.fail(error);
    const response = await hook.handler(delivery(raw));
    assert.equal(response.status, status);
    assert.doesNotMatch(await response.text(), /secret detail/);
  }
});
