import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createSlackCaptureHandler, normalizeSlackMessage } from "./slack.ts";

const config = {
  organizationId: "local-workspace",
  teamId: "T123",
  appId: "A123",
  botUserId: "U123",
  signingSecret: "test-signing-secret-for-disposable-fixtures",
};
const now = 1800000000000;
function request(
  value: unknown,
  secret = config.signingSecret,
  timestamp = "1800000000",
) {
  const body = JSON.stringify(value);
  const signature = `v0=${createHmac("sha256", secret).update(`v0:${timestamp}:${body}`).digest("hex")}`;
  return new Request("https://example.test/api/slack/events", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-slack-request-timestamp": timestamp,
      "x-slack-signature": signature,
    },
    body,
  });
}
const message = {
  type: "message",
  channel: "C123",
  user: "UEXTERNAL",
  text: "Customer request",
  ts: "1800000000.000001",
};
const event = {
  type: "event_callback",
  api_app_id: "A123",
  team_id: "T123",
  event_id: "Ev123",
  event: message,
};
test("Slack signatures, replay window, installation binding, challenges and bounded bodies", async () => {
  const calls: unknown[][] = [];
  const handle = createSlackCaptureHandler(
    {
      async execute(...args) {
        calls.push(args);
        return {};
      },
    },
    config,
    () => now,
  );
  assert.equal(
    (await handle(request(event, "wrong-signing-secret"))).status,
    401,
  );
  assert.equal(
    (await handle(request(event, config.signingSecret, "1799999000"))).status,
    401,
  );
  assert.equal(
    (await handle(request(event, config.signingSecret, "1800001000"))).status,
    401,
  );
  assert.equal(
    (await handle(request({ ...event, team_id: "T999" }))).status,
    403,
  );
  assert.equal(
    (await handle(request({ ...event, api_app_id: "A999" }))).status,
    403,
  );
  assert.equal(
    (await handle(request({ ...event, padding: "x".repeat(256 * 1024) })))
      .status,
    413,
  );
  const challenge = await handle(
    request({ type: "url_verification", challenge: "challenge-value" }),
  );
  assert.deepEqual(await challenge.json(), { challenge: "challenge-value" });
  assert.equal(calls.length, 0);
  assert.equal((await handle(request(event))).status, 200);
  assert.equal(calls[0]?.[0], "memory.message.capture");
  assert.deepEqual(calls[0]?.[2], {
    organizationId: config.organizationId,
    actor: { kind: "service", id: "memory.slack" },
    permissions: ["memory:capture"],
  });
  assert.equal(calls[0]?.[3], "slack:T123:Ev123");
  assert.ok(!JSON.stringify(calls[0]?.[1]).includes("signing"));
});
test("Slack normalizes thread edits, deletes and file captions without copying files or bot messages", () => {
  assert.equal(
    normalizeSlackMessage("T123", { ...message, bot_id: "B123" }),
    null,
  );
  assert.equal(
    normalizeSlackMessage("T123", { ...message, subtype: "channel_join" }),
    null,
  );
  const reply = normalizeSlackMessage("T123", {
    ...message,
    thread_ts: "1799999999.000001",
    subtype: "file_share",
    files: [{ url_private: "secret" }],
  });
  assert.equal(reply?.rootTs, "1799999999.000001");
  assert.ok(!JSON.stringify(reply).includes("secret"));
  const edited = normalizeSlackMessage("T123", {
    type: "message",
    channel: "C123",
    subtype: "message_changed",
    event_ts: "1800000002.000001",
    message: {
      ...message,
      text: "Corrected",
      thread_ts: "1799999999.000001",
      edited: { ts: "1800000001.000001" },
    },
  });
  assert.equal(edited?.revision, "1800000001.000001");
  assert.equal(edited?.text, "Corrected");
  const deleted = normalizeSlackMessage("T123", {
    type: "message",
    channel: "C123",
    subtype: "message_deleted",
    deleted_ts: message.ts,
    event_ts: "1800000003.000001",
    previous_message: {
      text: "Never retain deleted text",
      thread_ts: "1799999999.000001",
    },
  });
  assert.equal(deleted?.text, "");
  assert.equal(deleted?.deleted, true);
  assert.equal(deleted?.rootTs, "1799999999.000001");
});
test("lost channel access disables capture; failures are retried without disclosing source content", async () => {
  const calls: unknown[][] = [];
  const handle = createSlackCaptureHandler(
    {
      async execute(...args) {
        calls.push(args);
      },
    },
    config,
    () => now,
  );
  for (const e of [
    { type: "app_uninstalled" },
    { type: "channel_unshared", channel: "C123" },
    { type: "member_left_channel", channel: "C123", user: "U123" },
    {
      type: "channel_id_changed",
      old_channel_id: "G123",
      new_channel_id: "C123",
    },
  ]) {
    assert.equal((await handle(request({ ...event, event: e }))).status, 200);
  }
  assert.equal(calls.length, 4);
  assert.equal(calls[0]?.[0], "memory.source.disconnect");
  assert.deepEqual(calls[0]?.[1], { teamId: "T123", channelId: null });
  const failed = createSlackCaptureHandler(
    {
      async execute() {
        throw new Error("private transcript database password");
      },
    },
    config,
    () => now,
  );
  const response = await failed(request(event));
  assert.equal(response.status, 503);
  assert.ok(!(await response.text()).includes("private"));
});
