import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryOutboundPort } from "@owneverything/contracts";
import {
  escapeSlackText,
  slackOutbound,
  slackOutboundPlugin,
  SlackOutboundFailure,
} from "./slack-outbound.ts";

const token = "xoxb-1234567890-test-token-for-fixtures";
const input = {
  teamId: "T123",
  channelId: "C123",
  threadTs: "1800000000.000001",
  text: "Thanks, we shipped the export.",
};
type Seen = { url: string; init: RequestInit };
function fake(respond: (seen: Seen) => Response | Promise<Response>): {
  fetch: typeof fetch;
  seen: Seen[];
} {
  const seen: Seen[] = [];
  return {
    seen,
    fetch: (async (url: string | URL | Request, init?: RequestInit) => {
      const entry = { url: String(url), init: init ?? {} };
      seen.push(entry);
      return respond(entry);
    }) as typeof fetch,
  };
}
const ok = (body: object, status = 200) => Response.json(body, { status });
async function failure(promise: Promise<unknown>) {
  let caught: unknown;
  await assert.rejects(promise, (error) => {
    caught = error;
    return true;
  });
  assert.ok(caught instanceof SlackOutboundFailure, String(caught));
  return caught;
}

test("posts exactly one threaded chat.postMessage with the bound token", async () => {
  const http = fake(() =>
    ok({ ok: true, channel: "C123", ts: "1800000005.000100" }),
  );
  const adapter = slackOutbound({
    teamId: "T123",
    botToken: token,
    fetch: http.fetch,
  });
  assert.deepEqual(await adapter.reply(input), {
    messageId: "1800000005.000100",
  });
  assert.equal(http.seen.length, 1);
  const [{ url, init }] = http.seen as [Seen];
  assert.equal(url, "https://slack.com/api/chat.postMessage");
  assert.equal(init.method, "POST");
  assert.equal(init.redirect, "error");
  assert.ok(init.signal);
  assert.deepEqual(init.headers, {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json; charset=utf-8",
  });
  assert.deepEqual(JSON.parse(String(init.body)), {
    channel: "C123",
    thread_ts: "1800000000.000001",
    text: "Thanks, we shipped the export.",
    reply_broadcast: false,
    unfurl_links: false,
    unfurl_media: false,
  });
});

test("text is bounded and posted literally, without mentions or links", async () => {
  const http = fake(() =>
    ok({ ok: true, channel: "C123", ts: "1800000005.000100" }),
  );
  const adapter = slackOutbound({
    teamId: "T123",
    botToken: token,
    fetch: http.fetch,
  });
  assert.equal(
    escapeSlackText("<!channel> & <https://x.test|y>"),
    "&lt;!channel&gt; &amp; &lt;https://x.test|y&gt;",
  );
  await adapter.reply({ ...input, text: "  <!here> ok  " });
  assert.equal(
    JSON.parse(String(http.seen[0]!.init.body)).text,
    "&lt;!here&gt; ok",
  );
  for (const bad of [
    { text: "" },
    { text: "   " },
    { text: "x".repeat(4001) },
    { channelId: "D123" },
    { channelId: "not-a-channel" },
    { threadTs: "123" },
  ])
    assert.equal(
      (
        (await failure(
          adapter.reply({ ...input, ...bad }),
        )) as SlackOutboundFailure
      ).code,
      "invalid_request",
    );
  assert.equal(
    (
      (await failure(
        adapter.reply({ ...input, teamId: "T999" }),
      )) as SlackOutboundFailure
    ).code,
    "team_mismatch",
  );
  // Nothing invalid reached the network.
  assert.equal(http.seen.length, 1);
});

test("provider errors are sanitized and never echo provider text or the token", async () => {
  const cases: (() => Response | Promise<Response>)[] = [
    () => ok({ ok: false, error: "not_in_channel" }),
    () => ok({ ok: false, error: `leak ${token} <script>` }),
    () => ok({ ok: false }),
    () => ok({ ok: true, channel: "C999", ts: "1800000005.000100" }),
    () => ok({ ok: true, channel: "C123", ts: "bogus" }),
    () => new Response("rate", { status: 429 }),
    () => new Response(`upstream ${token}`, { status: 502 }),
    () => new Response("nope", { status: 403 }),
    () => new Response("not json", { status: 200 }),
    () =>
      new Response("x".repeat(70 * 1024), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    () => {
      throw new Error(`socket closed ${token}`);
    },
  ];
  const expected = [
    "not_in_channel",
    "provider_error",
    "provider_error",
    "invalid_response",
    "invalid_response",
    "ratelimited",
    "service_unavailable",
    "provider_error",
    "invalid_response",
    "response_too_large",
    "request_failed",
  ];
  for (const [index, respond] of cases.entries()) {
    const adapter = slackOutbound({
      teamId: "T123",
      botToken: token,
      fetch: fake(respond).fetch,
    });
    const error = (await failure(adapter.reply(input))) as SlackOutboundFailure;
    assert.equal(error.code, expected[index]);
    assert.ok(!error.message.includes(token));
    assert.ok(!error.message.includes("script"));
  }
});

test("the adapter plugin provides the port only when configured", () => {
  const provided: unknown[] = [];
  const ports = {
    provide: (...args: unknown[]) => provided.push(args),
  } as never;
  const unconfigured = slackOutboundPlugin();
  assert.deepEqual(unconfigured.manifest.provides, [MemoryOutboundPort.key]);
  unconfigured.install({ ports } as never);
  assert.equal(provided.length, 0);
  slackOutboundPlugin({ teamId: "T123", botToken: token }).install({
    ports,
  } as never);
  assert.equal(provided.length, 1);
  assert.throws(() => slackOutbound({ teamId: "T123", botToken: "xoxp-user" }));
});
