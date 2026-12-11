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

// A workspace behind a forwarding control plane is configured with the signing
// secret alone; the team, app and bot user IDs are optional restrictions.
const secretOnly = {
  organizationId: config.organizationId,
  signingSecret: config.signingSecret,
};
function recorder(configuration: Parameters<typeof createSlackCaptureHandler>[1]) {
  const calls: unknown[][] = [];
  const handle = createSlackCaptureHandler(
    {
      async execute(...args) {
        calls.push(args);
        return {};
      },
    },
    configuration,
    () => now,
  );
  return { calls, handle };
}
// https://docs.slack.dev/apis/events-api/ (callback envelope, `authorizations`).
const botAuthorization = {
  enterprise_id: null,
  team_id: "T123",
  user_id: "UBOT",
  is_bot: true,
  is_enterprise_install: false,
};

test("events are accepted with only the signing secret, and still refused with a bad signature", async () => {
  const { calls, handle } = recorder(secretOnly);
  assert.equal(
    (await handle(request(event, "wrong-signing-secret"))).status,
    401,
  );
  assert.equal(
    (await handle(request(event, config.signingSecret, "1799999000"))).status,
    401,
  );
  const unsigned = request(event);
  unsigned.headers.delete("x-slack-signature");
  assert.equal((await handle(unsigned)).status, 401);
  assert.equal(calls.length, 0);

  assert.equal((await handle(request(event))).status, 200);
  assert.equal(calls[0]?.[0], "memory.message.capture");
  assert.equal(calls[0]?.[3], "slack:T123:Ev123");
  // With no configured team or app the signature alone authenticates, as on
  // the interactions endpoint; the event's own team scopes what is captured.
  assert.equal(
    (
      await handle(
        request({ ...event, team_id: "T999", api_app_id: "A999", event_id: "Ev999" }),
      )
    ).status,
    200,
  );
  assert.equal(
    (calls[1]?.[1] as { teamId: string }).teamId,
    "T999",
  );
  const challenge = await handle(
    request({ type: "url_verification", challenge: "challenge-value" }),
  );
  assert.deepEqual(await challenge.json(), { challenge: "challenge-value" });
});

test("a configured team or app is enforced on its own", async () => {
  const team = recorder({ ...secretOnly, teamId: "T123" });
  assert.equal(
    (await team.handle(request({ ...event, team_id: "T999" }))).status,
    403,
  );
  assert.equal(
    (await team.handle(request({ ...event, api_app_id: "A999" }))).status,
    200,
  );
  const app = recorder({ ...secretOnly, appId: "A123" });
  assert.equal(
    (await app.handle(request({ ...event, api_app_id: "A999" }))).status,
    403,
  );
  assert.equal(
    (await app.handle(request({ ...event, team_id: "T999" }))).status,
    200,
  );
  assert.equal(team.calls.length, 1);
  assert.equal(app.calls.length, 1);
});

test("without a configured bot user, the signed event's authorization identifies the bot", async () => {
  const left = (user: string, authorizations?: unknown) => ({
    ...event,
    ...(authorizations === undefined ? {} : { authorizations }),
    event: { type: "member_left_channel", channel: "C123", user },
  });
  const { calls, handle } = recorder(secretOnly);
  // A person leaving the channel changes nothing.
  assert.equal(
    (await handle(request(left("UHUMAN", [botAuthorization])))).status,
    200,
  );
  assert.equal(calls.length, 0);
  // The bot leaving stops capture for that channel.
  assert.equal(
    (await handle(request(left("UBOT", [botAuthorization])))).status,
    200,
  );
  assert.equal(calls[0]?.[0], "memory.source.disconnect");
  assert.deepEqual(calls[0]?.[1], { teamId: "T123", channelId: "C123" });
  // When nothing identifies the bot (an authorization for another team, a
  // user installation, no authorization or an unreadable one), a departure
  // may be anyone's. Capture and approved briefs are left alone, whoever
  // left. The channel's capture owner is told to check it, and the operator
  // is warned.
  const warnings: string[] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => void warnings.push(args.join(" "));
  try {
    calls.length = 0;
    for (const authorizations of [
      [{ ...botAuthorization, team_id: "T999" }],
      [{ ...botAuthorization, is_bot: false }],
      // A user-token installation listed first and no bot entry for this team.
      [{ ...botAuthorization, is_bot: false, user_id: "UINSTALLER" }],
      undefined,
      "not-a-list",
    ])
      for (const user of ["UHUMAN", "UBOT"])
        assert.equal(
          (await handle(request(left(user, authorizations)))).status,
          200,
        );
    assert.equal(calls.length, 10);
    for (const call of calls) {
      assert.equal(call[0], "memory.source.attention");
      assert.deepEqual(call[1], { teamId: "T123", channelId: "C123" });
      // The event's own retry key: a redelivered event notifies nobody twice.
      assert.equal(call[3], "slack:T123:Ev123");
    }
    assert.ok(!calls.some((call) => call[0] === "memory.source.disconnect"));
    assert.equal(warnings.length, 10);
    assert.ok(
      warnings.every(
        (line) =>
          line.includes("C123") &&
          line.includes("Capture was not changed") &&
          !line.includes(config.signingSecret),
      ),
    );
    // A departure the event does attribute to the bot still pauses the channel, without a warning.
    calls.length = 0;
    assert.equal(
      (await handle(request(left("UBOT", [botAuthorization])))).status,
      200,
    );
    assert.deepEqual(
      calls.map((call) => call[0]),
      ["memory.source.disconnect"],
    );
    assert.equal(warnings.length, 10);
  } finally {
    console.warn = warn;
  }

  // The bot's own messages are never captured, with or without `bot_id`.
  calls.length = 0;
  const own = {
    ...event,
    authorizations: [botAuthorization],
    event: { ...message, user: "UBOT" },
  };
  assert.equal((await handle(request(own))).status, 200);
  assert.equal(
    (
      await handle(
        request({ ...own, event: { ...message, user: "UBOT", bot_id: "B123" } }),
      )
    ).status,
    200,
  );
  assert.equal(
    (await handle(request({ ...event, event: { ...message, bot_id: "B123" } })))
      .status,
    200,
  );
  assert.equal(calls.length, 0);
  // A configured bot user takes precedence over the event's authorization.
  const configured = recorder({ ...secretOnly, botUserId: "U123" });
  assert.equal(
    (await configured.handle(request(left("UBOT", [botAuthorization]))))
      .status,
    200,
  );
  assert.equal(configured.calls.length, 0);
  assert.equal(
    (await configured.handle(request(left("U123", [botAuthorization]))))
      .status,
    200,
  );
  assert.equal(configured.calls.length, 1);
});
