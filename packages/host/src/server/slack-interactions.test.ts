import assert from "node:assert/strict";
import { test } from "node:test";
import { signTimestampedHmac } from "@owneverything/core";
import {
  SLACK_APPROVAL_ACTIONS,
  decodeApprovalCardValue,
  encodeApprovalCardValue,
  slackApprovalCard,
  slackResolvedApprovalCard,
} from "./slack-approvals.ts";
import {
  MAX_SLACK_INTERACTION_BYTES,
  handleSlackInteraction,
} from "./slack-interactions.ts";
import type { Workspace } from "./workspace.ts";

// Database-backed behaviour (linked members, permissions, versions, retries)
// is covered in apps/web/src/server/slack-interactions.test.ts.

const signingSecret = "disposable-slack-signing-secret-for-tests";
const nowMs = 1_800_000_000_000;
const approval = {
  id: "0b5f6a0e-8d1c-4c0e-9a55-0d0f4a3b2c1d",
  version: 1,
  action: "inbox.reply.approve",
  riskTier: "external_effect" as const,
  agentId: "agent:support-triager",
  reason: "Customer asked for <a refund> & an update",
};

/** Any database or runtime access fails the test: these paths must not reach them. */
const untouchable = new Proxy(
  {},
  {
    get(_target, property) {
      throw new Error(`Unexpected workspace access: ${String(property)}`);
    },
  },
);
const workspace = {
  config: {
    organizationId: "workspace-under-test",
    baseURL: "https://workspace.test",
  },
  platform: untouchable,
  rolePermissions: { owner: [], editor: [], viewer: [] },
} as unknown as Workspace;

function interaction(
  payload: unknown,
  overrides: {
    secret?: string;
    timestamp?: string;
    signature?: string | null;
    contentType?: string;
    method?: string;
    body?: string | Buffer<ArrayBuffer>;
  } = {},
) {
  const body =
    overrides.body ??
    new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
  const timestamp = overrides.timestamp ?? String(nowMs / 1000);
  const signature =
    overrides.signature === undefined
      ? signTimestampedHmac(
          "v0",
          overrides.secret ?? signingSecret,
          timestamp,
          body,
        )
      : overrides.signature;
  const method = overrides.method ?? "POST";
  return new Request("https://workspace.test/api/slack/interactions", {
    method,
    headers: {
      "Content-Type":
        overrides.contentType ?? "application/x-www-form-urlencoded",
      "X-Slack-Request-Timestamp": timestamp,
      ...(signature === null ? {} : { "X-Slack-Signature": signature }),
    },
    ...(method === "POST" ? { body } : {}),
  });
}

const options = {
  signingSecret,
  // Empty values keep an operator's own Slack binding out of these tests.
  teamId: "",
  appId: "",
  now: () => nowMs,
  fetch: (async () => {
    throw new Error("Unexpected outbound request");
  }) as typeof fetch,
};
const base = {
  team: { id: "T0123456789", domain: "example" },
  user: { id: "U0123456789" },
  api_app_id: "A0123456789",
  response_url: "https://hooks.slack.com/actions/T0123456789/1/abc",
};

test("approval card buttons carry only the approval ID and version, and round-trip", () => {
  const card = slackApprovalCard(approval, {
    inboxUrl: "https://workspace.test/approvals",
  });
  assert.equal(card.text, "Approval requested: inbox.reply.approve");
  const actions = card.blocks.at(-1) as {
    type: string;
    elements: Array<{ action_id: string; value: string; url?: string }>;
  };
  assert.equal(actions.type, "actions");
  assert.deepEqual(
    actions.elements.map((element) => element.action_id),
    [
      SLACK_APPROVAL_ACTIONS.approve,
      SLACK_APPROVAL_ACTIONS.reject,
      SLACK_APPROVAL_ACTIONS.open,
    ],
  );
  for (const element of actions.elements)
    assert.deepEqual(decodeApprovalCardValue(element.value), {
      id: approval.id,
      expectedVersion: 1,
    });
  assert.equal(actions.elements[2]?.url, "https://workspace.test/approvals");
  // Free-text approval.reason is never leaked onto external Slack alerts, and
  // special markup characters in non-PII fields are escaped.
  const text = JSON.stringify(card.blocks);
  assert.ok(!text.includes("Customer asked for"));
  assert.ok(!text.includes("a refund"));
  assert.ok(text.includes("Policy review required — details in Approvals Inbox"));
  const escapedCard = slackApprovalCard(
    {
      ...approval,
      agentId: "agent:<ops>&team",
    },
    { inboxUrl: "https://workspace.test/approvals" },
  );
  const escapedText = JSON.stringify(escapedCard.blocks);
  assert.ok(escapedText.includes("agent:&lt;ops&gt;&amp;team"));
  assert.ok(!escapedText.includes("agent:<ops>&team"));

  assert.equal(
    encodeApprovalCardValue({ id: approval.id, version: 7 }),
    JSON.stringify({ id: approval.id, v: 7 }),
  );
  for (const forged of [
    undefined,
    "",
    "not json",
    JSON.stringify({ id: "not-a-uuid", v: 1 }),
    JSON.stringify({ id: approval.id, v: 0 }),
    JSON.stringify({ id: approval.id, v: 1.5 }),
    JSON.stringify({ id: approval.id, v: 1, input: { to: "attacker" } }),
    JSON.stringify({ id: approval.id }),
    "x".repeat(500),
  ])
    assert.equal(decodeApprovalCardValue(forged), null);
});

test("a resolved card shows the outcome and offers no buttons", () => {
  const card = slackResolvedApprovalCard(
    { ...approval, version: 2, status: "approved" },
    { resolverName: "Ada <Lovelace>", inboxUrl: "https://workspace.test/approvals" },
  );
  assert.equal(card.text, "Approved by Ada <Lovelace>: inbox.reply.approve");
  const text = JSON.stringify(card.blocks);
  assert.ok(text.includes("*Approved by Ada &lt;Lovelace&gt;*"));
  assert.ok(!text.includes('"type":"actions"'));
  assert.ok(!text.includes(SLACK_APPROVAL_ACTIONS.approve));
  const rejected = slackResolvedApprovalCard(
    { ...approval, version: 2, status: "rejected" },
    { resolverName: null, inboxUrl: "https://workspace.test/approvals" },
  );
  assert.equal(rejected.text, "Rejected: inbox.reply.approve");

  const vetoed = slackResolvedApprovalCard(
    { ...approval, version: 2, status: "vetoed" },
    { resolverName: "Ada Lovelace", inboxUrl: "https://workspace.test/approvals" },
  );
  assert.equal(vetoed.text, "Vetoed by Ada Lovelace: inbox.reply.approve");

  const runNow = slackResolvedApprovalCard(
    { ...approval, version: 2, status: "approved" },
    {
      resolverName: "Ada Lovelace",
      inboxUrl: "https://workspace.test/approvals",
      resolutionAction: "run_now",
    },
  );
  assert.equal(
    runNow.text,
    "Executed immediately by Ada Lovelace: inbox.reply.approve",
  );
});

test("veto-window card renders Cancel / Veto, Run Now, and deep-linked Review in Inbox buttons", () => {
  const vetoCard = slackApprovalCard(
    {
      ...approval,
      status: "pending_veto",
      vetoExpiresAt: "2026-12-19T02:30:00.000Z",
    },
    {
      inboxUrl: "https://workspace.test/approvals",
      kind: "approval-veto-window",
    },
  );
  assert.equal(
    vetoCard.text,
    "Auto-runs at 2026-12-19 02:30 UTC unless cancelled: inbox.reply.approve",
  );
  const actions = vetoCard.blocks.at(-1) as {
    type: string;
    elements: Array<{
      action_id: string;
      text: { text: string };
      style?: string;
      value: string;
      url?: string;
    }>;
  };
  assert.equal(actions.type, "actions");
  assert.deepEqual(
    actions.elements.map((e) => [e.action_id, e.text.text]),
    [
      [SLACK_APPROVAL_ACTIONS.veto, "Cancel / Veto"],
      [SLACK_APPROVAL_ACTIONS.runNow, "Run Now"],
      [SLACK_APPROVAL_ACTIONS.open, "Review in Inbox"],
    ],
  );
  assert.equal(
    actions.elements[2]?.url,
    `https://workspace.test/approvals?id=${approval.id}`,
  );
  for (const element of actions.elements) {
    assert.deepEqual(decodeApprovalCardValue(element.value), {
      id: approval.id,
      expectedVersion: 1,
    });
  }
});

test("handleSlackInteraction refuses other methods and stays off without a signing secret", async () => {
  const get = await handleSlackInteraction(
    interaction({ ...base, type: "block_actions" }, { method: "GET" }),
    workspace,
    options,
  );
  assert.equal(get.status, 405);
  assert.equal(get.headers.get("allow"), "POST");

  const previous = process.env["OWNEVERYTHING_SLACK_SIGNING_SECRET"];
  delete process.env["OWNEVERYTHING_SLACK_SIGNING_SECRET"];
  try {
    for (const configured of [undefined, "", "too-short"]) {
      const response = await handleSlackInteraction(
        interaction({ ...base, type: "block_actions" }),
        workspace,
        { ...options, signingSecret: configured },
      );
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), {
        error: "Slack interactions are not configured",
      });
    }
  } finally {
    if (previous !== undefined)
      process.env["OWNEVERYTHING_SLACK_SIGNING_SECRET"] = previous;
  }
});

test("handleSlackInteraction authenticates the exact bytes before reading the payload", async () => {
  const click = {
    ...base,
    type: "block_actions",
    actions: [
      {
        action_id: SLACK_APPROVAL_ACTIONS.approve,
        value: encodeApprovalCardValue(approval),
        action_ts: "1800000000.000100",
      },
    ],
  };
  const timestamp = String(nowMs / 1000);
  const body = new URLSearchParams({ payload: JSON.stringify(click) }).toString();
  const refused = [
    interaction(click, { signature: null }),
    interaction(click, { secret: "another-slack-signing-secret-for-tests" }),
    interaction(click, { signature: `v0=${"0".repeat(64)}` }),
    // A tick-scheme signature made with the same secret is not a Slack signature.
    interaction(click, {
      signature: signTimestampedHmac("v1", signingSecret, timestamp, body),
    }),
    // Signed for a different body: the approval ID cannot be swapped after signing.
    interaction(click, {
      signature: signTimestampedHmac(
        "v0",
        signingSecret,
        timestamp,
        body.replace("0b5f6a0e", "ffffffff"),
      ),
    }),
    // Replayed outside the five-minute window.
    interaction(click, { timestamp: String(nowMs / 1000 - 301) }),
  ];
  for (const request of refused) {
    const response = await handleSlackInteraction(request, workspace, options);
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), {
      error: "Invalid Slack signature",
    });
  }

  const json = await handleSlackInteraction(
    interaction(click, { contentType: "application/json" }),
    workspace,
    options,
  );
  assert.equal(json.status, 415);

  const tooLarge = await handleSlackInteraction(
    interaction(click, {
      body: Buffer.alloc(MAX_SLACK_INTERACTION_BYTES + 1, "x"),
    }),
    workspace,
    options,
  );
  assert.equal(tooLarge.status, 413);

  const demo = await handleSlackInteraction(interaction(click), null, options);
  assert.equal(demo.status, 503);
});

test("handleSlackInteraction rejects malformed payloads and other installations", async () => {
  const malformed: Array<Parameters<typeof interaction>> = [
    [{}, { body: "payload=%7Bnot-json" }],
    [{}, { body: "nothing=here" }],
    [{ type: "block_actions" }],
    [{ ...base, type: "block_actions", user: { id: "lowercase" } }],
    [{ ...base, type: "block_actions", actions: [] }],
    // An approval button with a forged or missing value, or no click time.
    [
      {
        ...base,
        type: "block_actions",
        actions: [
          {
            action_id: SLACK_APPROVAL_ACTIONS.approve,
            value: JSON.stringify({ id: approval.id, v: 1, input: {} }),
            action_ts: "1800000000.000100",
          },
        ],
      },
    ],
    [
      {
        ...base,
        type: "block_actions",
        actions: [
          {
            action_id: SLACK_APPROVAL_ACTIONS.reject,
            value: encodeApprovalCardValue(approval),
          },
        ],
      },
    ],
    [
      {
        ...base,
        type: "block_actions",
        actions: [
          {
            action_id: SLACK_APPROVAL_ACTIONS.veto,
            value: "bad-json",
            action_ts: "1800000000.000100",
          },
        ],
      },
    ],
    [
      {
        ...base,
        type: "block_actions",
        actions: [
          {
            action_id: SLACK_APPROVAL_ACTIONS.runNow,
            value: encodeApprovalCardValue(approval),
          },
        ],
      },
    ],
    [{ ...base, type: "message_action", callback_id: "x" }],
  ];
  for (const args of malformed) {
    const response = await handleSlackInteraction(
      interaction(...args),
      workspace,
      options,
    );
    assert.equal(response.status, 400, JSON.stringify(args[0]));
  }

  const click = { ...base, type: "block_actions", actions: [{ action_id: "x" }] };
  for (const bound of [{ teamId: "T9999999999" }, { appId: "A9999999999" }]) {
    const response = await handleSlackInteraction(
      interaction(click),
      workspace,
      { ...options, ...bound },
    );
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), {
      error: "Slack installation mismatch",
    });
  }
  const matching = await handleSlackInteraction(interaction(click), workspace, {
    ...options,
    teamId: "T0123456789",
    appId: "A0123456789",
  });
  assert.equal(matching.status, 200);
});

test("handleSlackInteraction acknowledges what it does not handle without touching the workspace", async () => {
  const ignored = [
    // Another app's button, and the card's own link button.
    { ...base, type: "block_actions", actions: [{ action_id: "someone_elses" }] },
    {
      ...base,
      type: "block_actions",
      actions: [
        {
          action_id: SLACK_APPROVAL_ACTIONS.open,
          value: encodeApprovalCardValue(approval),
          action_ts: "1800000000.000100",
        },
      ],
    },
    { ...base, type: "shortcut", callback_id: "global" },
    { ...base, type: "view_submission", view: { id: "V1" } },
    // Enterprise installs may omit `team` and name it on the user.
    {
      ...base,
      team: null,
      user: { id: "U0123456789", team_id: "T0123456789" },
      type: "view_closed",
    },
  ];
  for (const payload of ignored) {
    const response = await handleSlackInteraction(
      interaction(payload),
      workspace,
      options,
    );
    assert.equal(response.status, 200, JSON.stringify(payload));
    assert.equal(await response.text(), "");
    assert.equal(response.headers.get("cache-control"), "no-store");
  }
});

test("an unregistered message shortcut is declined privately and resolves nobody", async () => {
  const sent: Array<{ url: string; body: unknown }> = [];
  const shortcut = {
    ...base,
    type: "message_action",
    callback_id: "constructor",
    channel: { id: "C0123456789" },
    message: { ts: "1800000000.000200", text: "Remember this" },
  };
  const response = await handleSlackInteraction(interaction(shortcut), workspace, {
    ...options,
    // A prototype key is not a registered handler.
    shortcuts: {},
    fetch: (async (url: URL | RequestInfo, init?: RequestInit) => {
      sent.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return new Response("ok");
    }) as typeof fetch,
  });
  assert.equal(response.status, 200);
  assert.deepEqual(sent, [
    {
      url: base.response_url,
      body: {
        response_type: "ephemeral",
        replace_original: false,
        text: "This shortcut is not available in this workspace.",
      },
    },
  ]);
});

test("replies are only ever sent to Slack's own response hosts over HTTPS", async () => {
  const shortcut = {
    ...base,
    type: "message_action",
    callback_id: "unknown",
    channel: { id: "C0123456789" },
    message: { ts: "1800000000.000200" },
  };
  for (const response_url of [
    "https://hooks.slack.com.attacker.example/actions/1",
    "http://hooks.slack.com/actions/1",
    "https://169.254.169.254/latest/meta-data/",
    "https://localhost:5432/",
    "not a url",
  ]) {
    const response = await handleSlackInteraction(
      interaction({ ...shortcut, response_url }),
      workspace,
      // `options.fetch` throws if any of these is ever requested.
      options,
    );
    assert.equal(response.status, 200, response_url);
  }
  const gov: string[] = [];
  await handleSlackInteraction(
    interaction({
      ...shortcut,
      response_url: "https://hooks.slack-gov.com/actions/1",
    }),
    workspace,
    {
      ...options,
      fetch: (async (url: URL | RequestInfo) => {
        gov.push(String(url));
        return new Response("ok");
      }) as typeof fetch,
    },
  );
  assert.deepEqual(gov, ["https://hooks.slack-gov.com/actions/1"]);
});
