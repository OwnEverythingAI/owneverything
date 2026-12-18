import assert from "node:assert/strict";
import test from "node:test";
import { EmailBulkPort } from "@owneverything/contracts";
import { PortRegistry, PluginRegistry } from "@owneverything/core";
import {
  RESEND_BULK_PROVIDER,
  createResendEmailBulk,
  resendBulkEmailPlugin,
} from "./resend-bulk.ts";

const sampleMessage = {
  from: "news@mail.example.test",
  replyTo: "reply@mail.example.test",
  subject: "Product Release",
  text: "Hello world",
  html: "<p>Hello world</p>",
  batchIdempotencyKey: "batch-key-1",
  recipients: [
    {
      to: "one@recipient.test",
      idempotencyKey: "rec-1",
      headers: {
        "List-Unsubscribe": "<https://example.test/unsub?t=1>",
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" as const,
      },
    },
    {
      to: "two@recipient.test",
      idempotencyKey: "rec-2",
      headers: {
        "List-Unsubscribe": "<https://example.test/unsub?t=2>",
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" as const,
      },
    },
  ],
};

test("createResendEmailBulk maps Resend batch indices, 4xx refusals, 5xx/timeouts, and missing/oversized payloads", async () => {
  const captured: Array<{
    url: string;
    headers: Headers;
    body: unknown;
  }> = [];

  const acceptedAdapter = createResendEmailBulk({
    baseUrl: "https://resend.mock.test",
    fetch: async (input, init) => {
      captured.push({
        url: String(input),
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body ?? "[]")),
      });
      return new Response(
        JSON.stringify({
          data: [{ id: "<msg-1@resend.dev>" }, { id: "msg-2" }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    },
  });

  assert.equal(acceptedAdapter.provider, RESEND_BULK_PROVIDER);
  const okRes = await acceptedAdapter.sendBatch({
    credentials: { apiKey: "re_test_key" },
    message: sampleMessage,
  });
  assert.equal(captured.length, 1);
  assert.equal(captured[0]!.url, "https://resend.mock.test/emails/batch");
  assert.equal(captured[0]!.headers.get("Authorization"), "Bearer re_test_key");
  assert.equal(captured[0]!.headers.get("Idempotency-Key"), "batch-key-1");
  assert.equal(
    (captured[0]!.body as Array<Record<string, unknown>>)[0]?.["from"],
    "news@mail.example.test",
  );

  // When fromName is provided, Resend batch items format RFC 5322 `"Display Name" <addr>`
  const namedRes = await acceptedAdapter.sendBatch({
    credentials: { apiKey: "re_test_key" },
    message: { ...sampleMessage, fromName: 'Orderly "Edge" Briefs' },
  });
  assert.equal(namedRes.results[0]?.status, "accepted");
  assert.equal(
    (captured[1]!.body as Array<Record<string, unknown>>)[0]?.["from"],
    '"Orderly \\"Edge\\" Briefs" <news@mail.example.test>',
  );

  // Unsafe fromName (CR/LF or angle brackets) is rejected before network call
  const badFromNameRes = await acceptedAdapter.sendBatch({
    credentials: { apiKey: "re_test_key" },
    message: { ...sampleMessage, fromName: "Bad <evil@example.test>" },
  });
  assert.equal(badFromNameRes.results[0]?.status, "rejected");
  assert.equal(badFromNameRes.results[0]?.code, "invalid_request");
  assert.equal(captured.length, 2);
  assert.deepEqual(okRes.results, [
    {
      to: "one@recipient.test",
      idempotencyKey: "rec-1",
      status: "accepted",
      providerMessageId: "<msg-1@resend.dev>",
      internetMessageId: "<msg-1@resend.dev>",
    },
    {
      to: "two@recipient.test",
      idempotencyKey: "rec-2",
      status: "accepted",
      providerMessageId: "msg-2",
      internetMessageId: null,
    },
  ]);

  // 422 validation refusal maps all recipients to rejected without retries
  let fetchCalls = 0;
  const refusedAdapter = createResendEmailBulk({
    fetch: async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify({ message: "bad domain" }), {
        status: 422,
      });
    },
  });
  const refusedRes = await refusedAdapter.sendBatch({
    credentials: { apiKey: "re_test_key" },
    message: sampleMessage,
  });
  assert.equal(fetchCalls, 1);
  assert.deepEqual(refusedRes.results, [
    {
      to: "one@recipient.test",
      idempotencyKey: "rec-1",
      status: "rejected",
      code: "validation_error",
    },
    {
      to: "two@recipient.test",
      idempotencyKey: "rec-2",
      status: "rejected",
      code: "validation_error",
    },
  ]);

  // 503 outage -> uncertain (zero retries)
  let unavailableCalls = 0;
  const unavailableAdapter = createResendEmailBulk({
    fetch: async () => {
      unavailableCalls += 1;
      return new Response("down", { status: 503 });
    },
  });
  const unavailableRes = await unavailableAdapter.sendBatch({
    credentials: { apiKey: "re_test_key" },
    message: sampleMessage,
  });
  assert.equal(unavailableCalls, 1);
  assert.equal(unavailableRes.results[0]?.status, "uncertain");
  assert.equal(
    unavailableRes.results[0]?.status === "uncertain"
      ? unavailableRes.results[0].code
      : null,
    "provider_unavailable",
  );

  // Network timeout / fetch error -> uncertain (zero retries)
  const timeoutAdapter = createResendEmailBulk({
    fetch: async () => {
      throw new Error("network timeout");
    },
  });
  const timeoutRes = await timeoutAdapter.sendBatch({
    credentials: { apiKey: "re_test_key" },
    message: sampleMessage,
  });
  assert.equal(timeoutRes.results[0]?.status, "uncertain");
  assert.equal(timeoutRes.results[1]?.status, "uncertain");

  // Mismatched data array length (1 item for 2 recipients) -> all uncertain ("mismatched_batch_response")
  const partialAdapter = createResendEmailBulk({
    fetch: async () =>
      new Response(JSON.stringify({ data: [{ id: "ok-0" }] }), { status: 200 }),
  });
  const partialRes = await partialAdapter.sendBatch({
    credentials: { apiKey: "re_test_key" },
    message: sampleMessage,
  });
  assert.equal(partialRes.results[0]?.status, "uncertain");
  assert.equal(
    partialRes.results[0]?.status === "uncertain"
      ? partialRes.results[0].code
      : null,
    "mismatched_batch_response",
  );
  assert.equal(partialRes.results[1]?.status, "uncertain");
  assert.equal(
    partialRes.results[1]?.status === "uncertain"
      ? partialRes.results[1].code
      : null,
    "mismatched_batch_response",
  );

  // Duplicate IDs returned in batch -> all uncertain ("duplicate_batch_ids")
  const dupAdapter = createResendEmailBulk({
    fetch: async () =>
      new Response(
        JSON.stringify({ data: [{ id: "dup-1" }, { id: "dup-1" }] }),
        { status: 200 },
      ),
  });
  const dupRes = await dupAdapter.sendBatch({
    credentials: { apiKey: "re_test_key" },
    message: sampleMessage,
  });
  assert.equal(dupRes.results[0]?.status, "uncertain");
  assert.equal(
    dupRes.results[0]?.status === "uncertain" ? dupRes.results[0].code : null,
    "duplicate_batch_ids",
  );
  assert.equal(dupRes.results[1]?.status, "uncertain");

  // 429 rate limit -> all rejected with code "rate_limited" (zero retries)
  let rateCalls = 0;
  const rateAdapter = createResendEmailBulk({
    fetch: async () => {
      rateCalls += 1;
      return new Response(JSON.stringify({ message: "too many requests" }), {
        status: 429,
      });
    },
  });
  const rateRes = await rateAdapter.sendBatch({
    credentials: { apiKey: "re_test_key" },
    message: sampleMessage,
  });
  assert.equal(rateCalls, 1);
  assert.deepEqual(rateRes.results, [
    {
      to: "one@recipient.test",
      idempotencyKey: "rec-1",
      status: "rejected",
      code: "rate_limited",
    },
    {
      to: "two@recipient.test",
      idempotencyKey: "rec-2",
      status: "rejected",
      code: "rate_limited",
    },
  ]);

  // Oversized response > 64 KiB -> uncertain ("response_too_large")
  const oversizedAdapter = createResendEmailBulk({
    fetch: async () =>
      new Response("x".repeat(70 * 1024), { status: 200 }),
  });
  const oversizedRes = await oversizedAdapter.sendBatch({
    credentials: { apiKey: "re_test_key" },
    message: sampleMessage,
  });
  assert.equal(oversizedRes.results[0]?.status, "uncertain");
  assert.equal(
    oversizedRes.results[0]?.status === "uncertain"
      ? oversizedRes.results[0].code
      : null,
    "response_too_large",
  );

  // Invalid credentials rejected before calling fetch
  const invalidKeyRes = await refusedAdapter.sendBatch({
    credentials: {},
    message: sampleMessage,
  });
  assert.equal(invalidKeyRes.results[0]?.status, "rejected");
  assert.equal(fetchCalls, 1);
});

test("resendBulkEmailPlugin registers EmailBulkPort cleanly", () => {
  const plugins = new PluginRegistry();
  const ports = new PortRegistry(plugins);
  const plugin = resendBulkEmailPlugin();
  plugins.register(plugin.manifest);
  plugin.install({
    actions: undefined as never,
    configurations: undefined as never,
    attributes: undefined as never,
    bus: undefined as never,
    execute: undefined as never,
    ports,
  });
  const provided = ports.get(EmailBulkPort);
  assert.ok(provided);
  assert.equal(provided.provider, "resend");
});
