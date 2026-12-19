import assert from "node:assert/strict";
import { test } from "node:test";
import { NotificationDeliveryPort } from "@owneverything/contracts";
import {
  SLACK_API_URL,
  SlackDeliveryUncertain,
  approverRolesOf,
  slackApprovalDelivery,
  slackApprovalDeliveryPlugin,
} from "./slack-approval-delivery.ts";
import { slackApprovalCard } from "./slack-approvals.ts";

// The queue, the worker and the loop back through the interactions endpoint
// are covered against a real database and a fake Slack HTTP server in
// apps/web/src/server/slack-approval-delivery.test.ts.

const BOT_TOKEN = "xoxb-disposable-fixture-token-0123456789";
const INBOX_URL = "https://workspace.test/approvals";
const roles = {
  owner: ["approval:read", "approval:manage"],
  editor: ["approval:read", "approval:manage"],
  viewer: ["approval:read", "approval:manage"],
};
const approval = {
  id: "0b5f6a0e-8d1c-4c0e-9a55-0d0f4a3b2c1d",
  version: 3,
  action: "inbox.reply.approve",
  riskTier: "external_effect" as const,
  agentId: "agent:support-triager",
  reason: "Customer asked for an update",
};
const request = (overrides: Record<string, unknown> = {}) => ({
  organizationId: "workspace-under-test",
  deliveryId: "5d0c8a51-3f0e-4c58-8c0e-3f1f2a6f7b10",
  kind: "approval-requested" as const,
  credentials: { botToken: BOT_TOKEN },
  address: "U0123456789",
  approval,
  ...overrides,
});

function adapter(
  respond: (url: string, init: RequestInit) => Response | Promise<Response>,
  config: { apiUrl?: string } = {},
) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const delivery = slackApprovalDelivery({
    rolePermissions: roles,
    inboxUrl: INBOX_URL,
    ...config,
    fetch: (async (url: URL | RequestInfo, init?: RequestInit) => {
      calls.push({ url: String(url), init: init! });
      return respond(String(url), init!);
    }) as typeof fetch,
  });
  return { calls, delivery };
}
// https://docs.slack.dev/reference/methods/chat.postMessage (response examples).
const ok = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

test("the adapter posts exactly one chat.postMessage with the approval card and the workspace's bot token", async () => {
  const { calls, delivery } = adapter(() =>
    ok({ ok: true, channel: "D0123456789", ts: "1800000000.000100" }),
  );
  assert.equal(delivery.provider, "slack");
  assert.deepEqual(await delivery.deliver(request()), {
    status: "sent",
    messageId: "1800000000.000100",
    conversationId: "D0123456789",
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, `${SLACK_API_URL}/chat.postMessage`);
  const init = calls[0]!.init;
  assert.equal(init.method, "POST");
  assert.equal(init.redirect, "error");
  assert.deepEqual(init.headers, {
    Authorization: `Bearer ${BOT_TOKEN}`,
    "Content-Type": "application/json; charset=utf-8",
  });
  const card = slackApprovalCard(approval, { inboxUrl: INBOX_URL });
  assert.deepEqual(JSON.parse(String(init.body)), {
    channel: "U0123456789",
    text: card.text,
    blocks: card.blocks,
    unfurl_links: false,
    unfurl_media: false,
  });
});

test("only answers Slack confirms are outcomes; everything else is thrown as uncertain", async () => {
  const outcome = async (response: () => Response | Promise<Response>) =>
    adapter(response).delivery.deliver(request());
  assert.deepEqual(await outcome(() => ok({ ok: false, error: "not_in_channel" })), {
    status: "rejected",
    code: "not_in_channel",
  });
  // Provider text is never passed on.
  assert.deepEqual(
    await outcome(() => ok({ ok: false, error: "<@everyone> some provider text" })),
    { status: "rejected", code: "provider_error" },
  );
  // A rate limit is a confirmed non-post, reported with Slack's wait so the
  // queue can try again. https://docs.slack.dev/apis/web-api/rate-limits/
  assert.deepEqual(await outcome(() => ok({ ok: false, error: "ratelimited" }, 429)), {
    status: "rejected",
    code: "ratelimited",
  });
  assert.deepEqual(
    await outcome(
      () =>
        new Response(JSON.stringify({ ok: false, error: "ratelimited" }), {
          status: 429,
          headers: { "Retry-After": "7" },
        }),
    ),
    { status: "rejected", code: "ratelimited", retryAfterSeconds: 7 },
  );
  assert.deepEqual(await outcome(() => ok({ ok: false, error: "rate_limited" })), {
    status: "rejected",
    code: "ratelimited",
  });
  for (const [response, code] of [
    [() => Promise.reject(new Error(`socket closed for ${BOT_TOKEN}`)), "request_failed"],
    [() => ok({ ok: false }, 503), "service_unavailable"],
    [() => ok({ ok: false }, 404), "unexpected_status"],
    [() => new Response("<html>", { status: 200 }), "invalid_response"],
    [() => ok(["not", "an", "object"]), "invalid_response"],
    // "Posted" without a message timestamp is not a confirmed message.
    [() => ok({ ok: true, channel: "C0123456789" }), "invalid_response"],
    [() => new Response("x".repeat(70 * 1024), { status: 200 }), "response_too_large"],
  ] as const)
    await assert.rejects(
      outcome(response as () => Promise<Response>),
      (error) => {
        assert.ok(error instanceof SlackDeliveryUncertain);
        assert.equal(error.code, code);
        assert.ok(!error.message.includes(BOT_TOKEN));
        return true;
      },
    );
});

test("the adapter accepts an OAuth accessToken (including rotating xoxe.xoxb- tokens) as well as a manual botToken", async () => {
  const oauthToken = "xoxe.xoxb-1-rotating-fixture-token-0123456789";
  const { calls, delivery } = adapter(() =>
    ok({ ok: true, channel: "C0123456789", ts: "1800000000.000200" }),
  );
  assert.deepEqual(
    await delivery.deliver(
      request({
        credentials: { accessToken: oauthToken },
        address: "C0123456789",
      }),
    ),
    {
      status: "sent",
      messageId: "1800000000.000200",
      conversationId: "C0123456789",
    },
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]!.init.headers, {
    Authorization: `Bearer ${oauthToken}`,
    "Content-Type": "application/json; charset=utf-8",
  });
});

test("a missing or malformed token or destination is refused before any request", async () => {
  const { calls, delivery } = adapter(() => {
    throw new Error("Unexpected outbound request");
  });
  for (const credentials of [
    {},
    { botToken: "xoxp-a-user-token-0123456789" },
    { accessToken: "xoxp-a-user-token-0123456789" },
    { otherSecret: BOT_TOKEN },
  ])
    assert.deepEqual(await delivery.deliver(request({ credentials })), {
      status: "rejected",
      code: "invalid_credential",
    });
  for (const address of ["", "#general", "general", "U01 23", "https://example.test"])
    assert.deepEqual(await delivery.deliver(request({ address })), {
      status: "rejected",
      code: "invalid_destination",
    });
  assert.equal(calls.length, 0);
});

test("the bot token is only ever sent over HTTPS, or to a loopback test server", () => {
  const config = { rolePermissions: roles, inboxUrl: INBOX_URL };
  for (const apiUrl of [
    "http://slack.example.test/api",
    "ftp://slack.com/api",
    "https://user:password@slack.com/api",
    "https://slack.com/api?token=1",
  ])
    assert.throws(() => slackApprovalDelivery({ ...config, apiUrl }));
  assert.throws(() => slackApprovalDelivery({ ...config, inboxUrl: "/approvals" }));
  const local = adapter(
    () => ok({ ok: true, channel: "C0123456789", ts: "1800000000.000100" }),
    { apiUrl: "http://127.0.0.1:4010/api/" },
  );
  return local.delivery
    .deliver(request({ address: "C0123456789" }))
    .then(() =>
      assert.equal(local.calls[0]?.url, "http://127.0.0.1:4010/api/chat.postMessage"),
    );
});

test("cards go to roles the role map lets resolve approvals, and never to viewers", () => {
  // `roles` grants viewers both permissions; they are still left out.
  assert.deepEqual(approverRolesOf(roles), ["owner", "editor"]);
  assert.deepEqual(
    approverRolesOf({ ...roles, editor: ["approval:read"] }),
    ["owner"],
  );
  assert.deepEqual(approverRolesOf({ owner: [], editor: [], viewer: [] }), []);
  assert.deepEqual(
    slackApprovalDelivery({
      rolePermissions: { ...roles, editor: [] },
      inboxUrl: INBOX_URL,
    }).approverRoles,
    ["owner"],
  );
});

test("the plugin provides notifications.delivery only when configured", () => {
  const configured = slackApprovalDeliveryPlugin({
    rolePermissions: roles,
    inboxUrl: INBOX_URL,
  });
  assert.deepEqual(configured.manifest.provides, [NotificationDeliveryPort.key]);
  assert.deepEqual(configured.manifest.actions, []);
  assert.deepEqual(configured.manifest.permissions, []);
  const provided: string[] = [];
  const ports = {
    provide: (_plugin: string, port: { key: string }) => provided.push(port.key),
  };
  configured.install({ ports } as never);
  assert.deepEqual(provided, ["notifications.delivery"]);
  slackApprovalDeliveryPlugin().install({ ports } as never);
  assert.equal(provided.length, 1);
});

test("the adapter delivers veto-window cards with status=pending_veto and vetoExpiresAt", async () => {
  const vetoApproval = {
    ...approval,
    action: "broadcasts.campaign.schedule",
    status: "pending_veto" as const,
    vetoExpiresAt: "2026-12-19T02:30:00.000Z",
  };
  const { calls, delivery } = adapter(() =>
    ok({ ok: true, channel: "D0123456789", ts: "1800000000.000300" }),
  );
  assert.deepEqual(
    await delivery.deliver(
      request({
        kind: "approval-veto-window" as const,
        approval: vetoApproval,
      }),
    ),
    {
      status: "sent",
      messageId: "1800000000.000300",
      conversationId: "D0123456789",
    },
  );
  assert.equal(calls.length, 1);
  const posted = JSON.parse(String(calls[0]!.init.body)) as {
    text: string;
    blocks: unknown[];
  };
  const expected = slackApprovalCard(vetoApproval, {
    inboxUrl: INBOX_URL,
    kind: "approval-veto-window",
  });
  assert.equal(posted.text, expected.text);
  assert.deepEqual(posted.blocks, expected.blocks);
  assert.match(posted.text, /Auto-runs at 2026-12-19 02:30 UTC unless cancelled/);
});

test("slackApprovalCard and slackApprovalDelivery enrich cards with closed-set governance metadata once and never leak rule names, rule IDs, reason, input, renderedPreview, or redraftFeedback", async () => {
  const enrichedApproval = {
    ...approval,
    action: "billing.invoice.send",
    riskTier: "external_effect" as const,
    reason: "Send refund to alice@victim.test: <script>body</script>",
    redraftAttempt: 2,
    redraftFeedback: "Remove the customer discount mention for acme@customer.example",
    input: {
      customerEmail: "vip@secret-client.example",
      invoiceNumber: "INV-9999",
      amountCents: 495000,
    },
    renderedPreview: {
      sender: "billing@company.example",
      recipient: "vip@secret-client.example",
      subject: "Invoice INV-9999 for $4,950.00",
      body: "<p>Secret HTML invoice details</p>",
      bodyFormat: "html" as const,
    },
    governanceCategories: ["money_movement" as const, "external_send" as const],
    matchedRuleNames: ["Jane Doe 555-0100", "secret@leaked-rule.example"],
    policyDecision: {
      outcome: "require_approval" as const,
      matchedExtraCheckIds: ["check-jane-doe-555-0100"],
      matchedExtraCheckCount: 1,
      matchedGrantId: null,
      decidingLayer: "extra_check_approval" as const,
      requiredApproverRole: "owner_only" as const,
      requireFourEyes: true,
      vetoWindowMinutes: 15,
      factsSnapshot: {
        recipientEmail: "vip@secret-client.example",
      },
    },
    grantSummary: {
      mode: "veto_window" as const,
      vetoWindowMinutes: 15,
      budgetSummary: "max 10/day",
    },
  };

  const card = slackApprovalCard(enrichedApproval, {
    inboxUrl: INBOX_URL,
  });
  const serialized = JSON.stringify(card);

  // Non-PII closed-set governance metadata is included cleanly; Redraft #N appears only once (header only)
  assert.equal(serialized.match(/Redraft #2/g)?.length ?? 0, 1);
  assert.match(serialized, /Extra check — details in Approvals Inbox/);
  assert.match(serialized, /Categories: Money movement, External send/);
  assert.match(serialized, /Policy: Extra check \(1 rule\)/);
  assert.match(serialized, /Grant: Veto window \(15m\) · max 10\/day/);

  // Multi-rule count pluralizes cleanly via matchedExtraCheckCount and never leaks rule IDs
  const multiRuleApproval = {
    ...approval,
    policyDecision: {
      decidingLayer: "extra_check_approval" as const,
      matchedExtraCheckCount: 2,
      matchedExtraCheckIds: ["Jane Doe 555-0100", "Bob Smith 555-0199"],
    },
  };
  const multiRuleCard = slackApprovalCard(multiRuleApproval, {
    inboxUrl: INBOX_URL,
  });
  const multiSerialized = JSON.stringify(multiRuleCard);
  assert.match(multiSerialized, /Policy: Extra check \(2 rules\)/);
  assert.doesNotMatch(multiSerialized, /Jane|Doe|555-0100|Bob|Smith|555-0199/);

  // Guard budgetSummary against undefinedh and arbitrary/non-ISO currency strings
  const unsafeBudgetCard = slackApprovalCard(
    {
      ...approval,
      grantSummary: {
        mode: "auto",
        budgetSummary: "5 runs/undefinedh, 5000 BITCOIN/24h, 1000 JaneDoe/24h",
      },
    },
    { inboxUrl: INBOX_URL },
  );
  const unsafeBudgetSerialized = JSON.stringify(unsafeBudgetCard);
  assert.match(unsafeBudgetSerialized, /Grant: Auto-allow/);
  assert.doesNotMatch(unsafeBudgetSerialized, /undefinedh|BITCOIN|JaneDoe/);

  const safeIsoBudgetCard = slackApprovalCard(
    {
      ...approval,
      grantSummary: {
        mode: "auto",
        budgetSummary: "5 runs/24h, 5000 USD/24h",
      },
    },
    { inboxUrl: INBOX_URL },
  );
  assert.match(
    JSON.stringify(safeIsoBudgetCard),
    /Grant: Auto-allow · 5 runs\/24h, 5000 USD\/24h/,
  );

  // Free-text reason, rule names/IDs, PII, inputs, HTML previews, redraftFeedback, and email-like strings are strictly excluded
  assert.doesNotMatch(serialized, /Jane Doe/);
  assert.doesNotMatch(serialized, /555-0100/);
  assert.doesNotMatch(serialized, /check-jane-doe/);
  assert.doesNotMatch(serialized, /Send refund/);
  assert.doesNotMatch(serialized, /alice@victim\.test/);
  assert.doesNotMatch(serialized, /<script>body<\/script>/);
  assert.doesNotMatch(serialized, /vip@secret-client\.example/);
  assert.doesNotMatch(serialized, /billing@company\.example/);
  assert.doesNotMatch(serialized, /INV-9999/);
  assert.doesNotMatch(serialized, /495000/);
  assert.doesNotMatch(serialized, /Secret HTML invoice details/);
  assert.doesNotMatch(serialized, /Remove the customer discount/);
  assert.doesNotMatch(serialized, /acme@customer\.example/);
  assert.doesNotMatch(serialized, /secret@leaked-rule\.example/);

  // Verify the adapter passes through closed-set metadata and drops free-text reason end-to-end
  const { calls, delivery } = adapter(() =>
    ok({ ok: true, channel: "C0123456789", ts: "1800000000.000400" }),
  );
  await delivery.deliver(
    request({
      approval: {
        ...approval,
        reason: "Send refund to alice@victim.test: <script>body</script>",
        redraftAttempt: 2,
        policyDecision: {
          outcome: "require_approval",
          decidingLayer: "extra_check_approval",
          matchedExtraCheckCount: 1,
          requiredApproverRole: "owner_only",
          requireFourEyes: true,
          vetoWindowMinutes: 15,
        },
        governanceCategories: ["money_movement", "external_send"],
        grantSummary: {
          mode: "veto_window",
          vetoWindowMinutes: 15,
          budgetSummary: "5 runs/undefinedh, 5000 BITCOIN/24h, max 10/day",
        },
      },
    }),
  );
  assert.equal(calls.length, 1);
  const postedBody = String(calls[0]!.init.body);
  assert.equal(postedBody.match(/Redraft #2/g)?.length ?? 0, 1);
  assert.match(postedBody, /Categories: Money movement, External send/);
  assert.match(postedBody, /Policy: Extra check \(1 rule\)/);
  assert.match(postedBody, /Grant: Veto window \(15m\) · max 10\/day/);
  assert.doesNotMatch(postedBody, /alice@victim\.test/);
  assert.doesNotMatch(postedBody, /Send refund/);
  assert.doesNotMatch(
    postedBody,
    /Jane|555-0100|check-jane-doe|grant-secret-999|matchedGrantId|matchedExtraCheckIds|undefinedh|BITCOIN/,
  );
});
