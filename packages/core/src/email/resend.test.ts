import { test } from "node:test";
import assert from "node:assert/strict";
import { formatEmailFromHeader } from "@owneverything/contracts";
import {
  createResendTransactionalOutbound,
  ResendTransactionalFailure,
  resolveResendTransactionalApiUrl,
} from "./resend.ts";

const baseMessage = {
  from: "briefs@updates.example.test",
  to: "reader@example.test",
  replyTo: "hello@example.test",
  subject: "Confirm your subscription",
  text: "Open https://app.example.test/p/f/daily/confirm?token=abc",
  html: '<p><a href="https://app.example.test/p/f/daily/confirm?token=abc">Confirm</a></p>',
  inReplyTo: null,
  references: [],
  replyToProviderMessageId: null,
  idempotencyKey: "capture:doi:token-1",
};

test("createResendTransactionalOutbound sends POST /emails and returns receipt", async () => {
  const seen: Array<{ url: string; init: RequestInit }> = [];
  const adapter = createResendTransactionalOutbound({
    baseUrl: "https://resend.example.test",
    fetch: async (input, init) => {
      seen.push({ url: String(input), init: init ?? {} });
      return new Response(JSON.stringify({ id: "re_msg_123" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });

  const result = await adapter.send({
    credentials: { apiKey: "re_test_key" },
    message: baseMessage,
  });

  assert.deepEqual(result, {
    status: "sent",
    providerMessageId: "re_msg_123",
    internetMessageId: null,
    providerThreadId: null,
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.url, "https://resend.example.test/emails");
  const headers = seen[0]!.init.headers as Record<string, string>;
  assert.equal(headers["Authorization"], "Bearer re_test_key");
  assert.equal(headers["Idempotency-Key"], "capture:doi:token-1");
  const body = JSON.parse(String(seen[0]!.init.body)) as Record<string, unknown>;
  assert.equal(body["from"], "briefs@updates.example.test");
  assert.deepEqual(body["to"], ["reader@example.test"]);
  assert.equal(body["reply_to"], "hello@example.test");
  assert.equal(body["subject"], "Confirm your subscription");
});

test("createResendTransactionalOutbound formats valid fromName as RFC 5322 quoted display name and rejects unsafe fromName", async () => {
  assert.equal(
    formatEmailFromHeader("briefs@updates.example.test", "Acme Updates"),
    '"Acme Updates" <briefs@updates.example.test>',
  );
  assert.equal(
    formatEmailFromHeader("briefs@updates.example.test", 'Acme "Daily" \\ News'),
    '"Acme \\"Daily\\" \\\\ News" <briefs@updates.example.test>',
  );
  assert.equal(
    formatEmailFromHeader("briefs@updates.example.test", null),
    "briefs@updates.example.test",
  );
  assert.equal(
    formatEmailFromHeader("briefs@updates.example.test", "Bad <evil@example.test>"),
    "briefs@updates.example.test",
  );

  const seenBodies: Array<Record<string, unknown>> = [];
  const adapter = createResendTransactionalOutbound({
    baseUrl: "https://resend.example.test",
    fetch: async (_input, init) => {
      seenBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(JSON.stringify({ id: "re_msg_named" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });

  const sent = await adapter.send({
    credentials: { apiKey: "re_test_key" },
    message: { ...baseMessage, fromName: "Acme Updates" },
  });
  assert.equal(sent.status, "sent");
  assert.equal(
    seenBodies[0]?.["from"],
    '"Acme Updates" <briefs@updates.example.test>',
  );

  assert.deepEqual(
    await adapter.send({
      credentials: { apiKey: "re_test_key" },
      message: { ...baseMessage, fromName: "Line1\r\nBcc: evil@example.test" },
    }),
    { status: "rejected", code: "invalid_request" },
  );
  assert.deepEqual(
    await adapter.send({
      credentials: { apiKey: "re_test_key" },
      message: { ...baseMessage, fromName: "Spoof <evil@example.test>" },
    }),
    { status: "rejected", code: "invalid_request" },
  );
  assert.equal(seenBodies.length, 1);
});

test("createResendTransactionalOutbound rejects missing/invalid keys and 4xx refusals without leaking bodies", async () => {
  const adapter = createResendTransactionalOutbound({
    baseUrl: "https://resend.example.test",
    fetch: async () =>
      new Response(JSON.stringify({ message: "secret provider details" }), {
        status: 401,
      }),
  });

  assert.deepEqual(
    await adapter.send({ credentials: {}, message: baseMessage }),
    { status: "rejected", code: "invalid_request" },
  );
  assert.deepEqual(
    await adapter.send({
      credentials: { apiKey: "re_bad\r\nkey" },
      message: baseMessage,
    }),
    { status: "rejected", code: "invalid_request" },
  );
  assert.deepEqual(
    await adapter.send({
      credentials: { apiKey: "re_test_key" },
      message: baseMessage,
    }),
    { status: "rejected", code: "unauthorized" },
  );
});

test("createResendTransactionalOutbound throws sanitized failure on 5xx or network error", async () => {
  const serverErr = createResendTransactionalOutbound({
    baseUrl: "https://resend.example.test",
    fetch: async () => new Response("internal secret stack trace", { status: 503 }),
  });
  await assert.rejects(
    serverErr.send({ credentials: { apiKey: "re_test_key" }, message: baseMessage }),
    (err: unknown) =>
      err instanceof ResendTransactionalFailure &&
      err.code === "provider_unavailable" &&
      !err.message.includes("secret"),
  );

  const networkErr = createResendTransactionalOutbound({
    baseUrl: "https://resend.example.test",
    fetch: async () => {
      throw new Error("socket hang up with re_test_key");
    },
  });
  await assert.rejects(
    networkErr.send({ credentials: { apiKey: "re_test_key" }, message: baseMessage }),
    (err: unknown) =>
      err instanceof ResendTransactionalFailure &&
      err.code === "request_failed" &&
      !err.message.includes("re_test_key"),
  );
});

test("resolveResendTransactionalApiUrl enforces HTTPS outside test/dev loopback", () => {
  assert.equal(resolveResendTransactionalApiUrl({}), "https://api.resend.com");
  assert.equal(
    resolveResendTransactionalApiUrl({
      OWNEVERYTHING_RESEND_API_URL: "https://eu.api.resend.com/",
    }),
    "https://eu.api.resend.com",
  );
  assert.equal(
    resolveResendTransactionalApiUrl({
      NODE_ENV: "test",
      OWNEVERYTHING_RESEND_API_URL: "http://127.0.0.1:4555/",
    }),
    "http://127.0.0.1:4555",
  );
  assert.equal(
    resolveResendTransactionalApiUrl({
      NODE_ENV: "production",
      OWNEVERYTHING_RESEND_API_URL: "http://127.0.0.1:4555",
    }),
    "https://api.resend.com",
  );
  assert.equal(
    resolveResendTransactionalApiUrl({
      NODE_ENV: "test",
      OWNEVERYTHING_RESEND_API_URL: "http://example.com",
    }),
    "https://api.resend.com",
  );
  assert.equal(
    resolveResendTransactionalApiUrl({
      OWNEVERYTHING_RESEND_API_URL: "https://user:pass@api.resend.com",
    }),
    "https://api.resend.com",
  );
});
