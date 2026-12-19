import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import {
  ApprovalPolicyConfigurationV2,
  DEFAULT_APPROVAL_POLICY_V2,
  NotificationDelivery,
  OAuthBrokerPort,
  PLUGIN_API_VERSION,
  PendingApprovalOutcome,
  WorkspaceApproval,
  WorkspaceConnectionView,
  type OAuthBroker,
} from "@owneverything/contracts";
import {
  MAX_RATE_LIMITED_ATTEMPTS,
  NOTIFICATION_DELIVER,
  NOTIFICATION_DELIVERY_SERVICE,
  runNotificationDeliveryOnce,
  signTimestampedHmac,
  workspaceNotificationDeliveries,
  type ServerPlugin,
} from "@owneverything/core";
import type { RolePermissions } from "@owneverything/core/auth";
import { setMembership } from "@owneverything/core/auth/admin";
import {
  corePlugins,
  handleSlackInteraction,
  slackApprovalCard,
  slackApprovalDeliveryPlugin,
  type Workspace,
} from "@owneverything/host/server";
import {
  agentPrincipal,
  call,
  createMember,
  createTestPlatform,
  defaultRolePermissions,
  expectActionError,
  servicePrincipal,
  skipWithoutDatabase,
  type Member,
  type TestPlatform,
} from "@owneverything/testing";
import { withTeamApprovals } from "./role-permissions.ts";

// Outbound Slack approval cards (ADR 0063) against a real database and a fake
// Slack HTTP server: an approval is requested, deliveries are queued, the
// worker resolves credentials via OAuthBrokerPort or a local botToken and posts
// the card, and the card's own buttons resolve the approval through
// `POST /api/slack/interactions`. No request leaves this machine.

const { skip } = skipWithoutDatabase();
const signingSecret = "disposable-slack-signing-secret-for-tests";
const BOT_TOKEN = "xoxb-disposable-fixture-token-0123456789";
const OAUTH_TOKEN = "xoxe.xoxb-1-brokered-fixture-token-0123456789";
const TEAM = "T0CARDDELIVERY";
const INBOX_URL = "https://workspace.test/approvals";

const sent: Array<{ organizationId: string; to: string; approvedBy?: string }> =
  [];
const effects = (organizationId: string) =>
  sent.filter((effect) => effect.organizationId === organizationId);

/** One external effect an agent may request; editors hold its permission. */
const plugin: ServerPlugin = {
  manifest: {
    name: "cardtest",
    version: "1.0.0",
    apiVersion: `^${PLUGIN_API_VERSION}`,
    entities: [],
    permissions: ["cardtest:send"],
    publishes: [],
    subscribes: [],
    actions: ["cardtest.message.send", "cardtest.external.send"],
  },
  install({ actions }) {
    actions.register("cardtest", {
      name: "cardtest.message.send",
      description: "Records one external effect",
      permission: "cardtest:send",
      mutation: true,
      riskTier: "external_effect",
      agentInvocable: true,
      input: z.strictObject({ to: z.string().min(1).max(100) }),
      output: z.object({ to: z.string() }),
      handler: async (input, ctx) => {
        sent.push({
          organizationId: ctx.organizationId,
          to: input.to,
          ...(ctx.approvedBy ? { approvedBy: ctx.approvedBy } : {}),
        });
        return { to: input.to };
      },
    });
    actions.register("cardtest", {
      name: "cardtest.external.send",
      description: "Records one categorized external effect",
      permission: "cardtest:send",
      mutation: true,
      riskTier: "external_effect",
      governanceCategories: ["external_send"],
      agentInvocable: true,
      input: z.strictObject({ to: z.string().min(1).max(100) }),
      output: z.object({ to: z.string() }),
      handler: async (input, ctx) => {
        sent.push({
          organizationId: ctx.organizationId,
          to: input.to,
          ...(ctx.approvedBy ? { approvedBy: ctx.approvedBy } : {}),
        });
        return { to: input.to };
      },
    });
  },
};

// ---------------------------------------------------------------------------
// A fake Slack Web API. Request and response shapes follow
// https://docs.slack.dev/reference/methods/chat.postMessage

interface PostedMessage {
  authorization: string | undefined;
  contentType: string | undefined;
  body: {
    channel: string;
    text: string;
    blocks?: Array<Record<string, unknown>>;
    unfurl_links: boolean;
    unfurl_media: boolean;
  };
}
type FakeAnswer =
  | { status: number; json: unknown; headers?: Record<string, string> }
  /** Accept the request, then drop the connection without answering. */
  | "drop";

let slack: Server;
let slackUrl: string;
const posted: PostedMessage[] = [];
let answer: (message: PostedMessage) => FakeAnswer;
let messageCounter = 0;

/** As Slack does: a member ID opens that member's direct message conversation. */
const conversationFor = (channel: string) =>
  /^[UW]/.test(channel) ? `D${channel.slice(1)}` : channel;
const accept = (message: PostedMessage): FakeAnswer => ({
  status: 200,
  json: {
    ok: true,
    channel: conversationFor(message.body.channel),
    ts: `1800000000.${String(++messageCounter).padStart(6, "0")}`,
    message: { type: "message", text: message.body.text, bot_id: "B0FIXTURE" },
  },
});

function resetSlack() {
  posted.length = 0;
  answer = accept;
}

let t: TestPlatform;
/** Editors resolve approvals beside owners. */
let teamRoles: RolePermissions;
/** Approvals stay owner-only. */
let ownerOnlyRoles: RolePermissions;
/** A second composition with the owner-only role map, on the same database. */
let ownerOnly: TestPlatform;
let previousKey: string | undefined;

before(async () => {
  if (skip) return;
  previousKey = process.env["OWNEVERYTHING_CONNECTION_ENCRYPTION_KEY"];
  process.env["OWNEVERYTHING_CONNECTION_ENCRYPTION_KEY"] =
    randomBytes(32).toString("base64");
  slack = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      if (request.method !== "POST" || request.url !== "/api/chat.postMessage") {
        response.writeHead(404).end();
        return;
      }
      const message: PostedMessage = {
        authorization: request.headers.authorization,
        contentType: request.headers["content-type"],
        body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
      };
      posted.push(message);
      const reply = answer(message);
      if (reply === "drop") {
        request.socket.destroy();
        return;
      }
      response
        .writeHead(reply.status, {
          "Content-Type": "application/json",
          ...reply.headers,
        })
        .end(JSON.stringify(reply.json));
    });
  });
  await new Promise<void>((resolve) => slack.listen(0, "127.0.0.1", resolve));
  slackUrl = `http://127.0.0.1:${(slack.address() as AddressInfo).port}/api`;
  resetSlack();

  const base = defaultRolePermissions([
    ...corePlugins.map((core) => core.manifest),
    plugin.manifest,
  ]);
  ownerOnlyRoles = base;
  teamRoles = withTeamApprovals(base, true);
  const compose = (rolePermissions: RolePermissions) =>
    createTestPlatform({
      plugins: [
        ...corePlugins,
        plugin,
        slackApprovalDeliveryPlugin({
          rolePermissions,
          inboxUrl: INBOX_URL,
          apiUrl: slackUrl,
          timeoutMs: 2_000,
        }),
      ],
    });
  t = await compose(teamRoles);
  ownerOnly = await compose(ownerOnlyRoles);
});
after(async () => {
  await t?.close();
  await ownerOnly?.close();
  await new Promise<void>((resolve) =>
    slack ? slack.close(() => resolve()) : resolve(),
  );
  if (skip) return;
  if (previousKey === undefined)
    delete process.env["OWNEVERYTHING_CONNECTION_ENCRYPTION_KEY"];
  else process.env["OWNEVERYTHING_CONNECTION_ENCRYPTION_KEY"] = previousKey;
});

// ---------------------------------------------------------------------------
// Fixtures

const slackId = (prefix: string) =>
  `${prefix}${randomUUID().replaceAll("-", "").slice(0, 10).toUpperCase()}`;

/** What the workspace owner does once: store a manual Slack app bot token. */
async function connectSlackApp(
  platform: TestPlatform["platform"],
  owner: Member,
  options: { channel?: string; teamId?: string; token?: string } = {},
) {
  return WorkspaceConnectionView.parse(
    await call(platform, owner.principal)("workspace.connection.create", {
      domain: "chat",
      provider: "slack",
      label: "Slack app",
      kind: "custom",
      scope: "workspace",
      metadata: {
        teamId: options.teamId ?? TEAM,
        ...(options.channel ? { approvalChannelId: options.channel } : {}),
      },
      secrets: { botToken: options.token ?? BOT_TOKEN },
    }),
  );
}

/** Records a member's active linked Slack account (as an OAuth callback does). */
async function linkSlack(
  platform: TestPlatform["platform"],
  member: Member,
  slackUserId: string,
  teamId = TEAM,
) {
  return WorkspaceConnectionView.parse(
    await call(platform, member.principal)("workspace.connection.create", {
      domain: "chat",
      provider: "slack",
      label: "Slack",
      kind: "oauth2",
      scope: "member",
      externalAccountId: slackUserId,
      metadata: { teamId },
    }),
  );
}

async function requestApproval(
  platform: TestPlatform["platform"],
  organizationId: string,
  to = "customer@example.test",
) {
  const agent = agentPrincipal(
    organizationId,
    ["cardtest:send"],
    `agent:card-${randomUUID().slice(0, 8)}`,
    `run-${randomUUID().slice(0, 8)}`,
    { approvalReason: "Follow up with <the customer>" },
  );
  const pending = PendingApprovalOutcome.parse(
    await call(platform, agent)("cardtest.message.send", { to }),
  );
  // Deliver `workspace.approval.requested`: the subscriber queues, nothing posts.
  await platform.events.drain();
  return pending.approvalId;
}

const worker = (organizationId: string) =>
  servicePrincipal(
    organizationId,
    [NOTIFICATION_DELIVER],
    NOTIFICATION_DELIVERY_SERVICE,
  );

/** Run the delivery worker until it finds nothing to do. */
async function deliverAll(
  platform: TestPlatform["platform"],
  organizationId: string,
) {
  for (let i = 0; i < 20; i++)
    if (!(await runNotificationDeliveryOnce(platform, organizationId))) return;
  assert.fail("The delivery worker did not become idle");
}

async function deliveries(
  platform: TestPlatform["platform"],
  owner: Member,
  subjectId: string,
) {
  return z
    .array(NotificationDelivery)
    .parse(
      await call(platform, owner.principal)(
        "workspace.notificationDelivery.list",
        { subjectId },
      ),
    );
}

async function approvalOf(
  platform: TestPlatform["platform"],
  owner: Member,
  id: string,
) {
  return WorkspaceApproval.parse(
    await call(platform, owner.principal)("workspace.approval.get", { id }),
  );
}

interface CardButton {
  action_id: string;
  value: string;
  text: { text: string };
}
function buttonsOf(message: PostedMessage): CardButton[] {
  const actions = message.body.blocks?.find((block) => block["type"] === "actions");
  return (actions as { elements: CardButton[] }).elements;
}

let clicks = 0;
/**
 * A member presses a button on a card the worker posted. The interaction is
 * built only from that posted card, as Slack builds it, and delivered to the
 * existing interactions endpoint with a valid signature.
 */
async function press(
  platform: TestPlatform["platform"],
  organizationId: string,
  rolePermissions: RolePermissions,
  message: PostedMessage,
  label: "Approve" | "Reject",
  slackUserId: string,
  options: { team?: string; boundTeam?: string } = {},
) {
  const team = options.team ?? TEAM;
  const button = buttonsOf(message).find((item) => item.text.text === label);
  assert.ok(button, `The posted card has no ${label} button`);
  const body = new URLSearchParams({
    payload: JSON.stringify({
      type: "block_actions",
      team: { id: team, domain: "example" },
      user: { id: slackUserId },
      api_app_id: "A0123456789",
      response_url: `https://hooks.slack.com/actions/${team}/1/${randomUUID()}`,
      actions: [
        {
          action_id: button.action_id,
          block_id: "oe_approval",
          value: button.value,
          action_ts: `18000001${String(++clicks).padStart(2, "0")}.000100`,
        },
      ],
    }),
  }).toString();
  const timestamp = String(Math.floor(Date.now() / 1000));
  const replies: Array<{ text: string; replace_original: boolean }> = [];
  const response = await handleSlackInteraction(
    new Request("https://workspace.test/api/slack/interactions", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "X-Slack-Request-Timestamp": timestamp,
        "X-Slack-Signature": signTimestampedHmac(
          "v0",
          signingSecret,
          timestamp,
          body,
        ),
      },
      body,
    }),
    {
      config: { organizationId, baseURL: "https://workspace.test" },
      platform,
      rolePermissions,
    } as unknown as Workspace,
    {
      signingSecret,
      teamId: options.boundTeam ?? TEAM,
      // An empty value keeps an operator's own Slack app binding out of these tests.
      appId: "",
      fetch: (async (_url: URL | RequestInfo, init?: RequestInit) => {
        replies.push(JSON.parse(String(init?.body)));
        return new Response("ok");
      }) as typeof fetch,
    },
  );
  return { response, replies };
}

// ---------------------------------------------------------------------------

test(
  "a requested approval is queued, posted to Slack as a card, and resolved from that card by the linked member",
  { skip },
  async () => {
    resetSlack();
    const organizationId = randomUUID();
    const owner = await createMember(t.platform, organizationId, "owner", {
      rolePermissions: teamRoles,
      name: "Ada Owner",
    });
    const editor = await createMember(t.platform, organizationId, "editor", {
      rolePermissions: teamRoles,
      name: "Grace Editor",
    });
    const viewer = await createMember(t.platform, organizationId, "viewer", {
      rolePermissions: teamRoles,
    });
    const elsewhere = await createMember(t.platform, organizationId, "editor", {
      rolePermissions: teamRoles,
    });
    const channel = slackId("C");
    const ownerSlack = slackId("U");
    const editorSlack = slackId("U");
    const connection = await connectSlackApp(t.platform, owner, { channel });
    // The token is sealed: no view of the connection carries it.
    assert.deepEqual(connection.secretKeys, ["botToken"]);
    assert.ok(!JSON.stringify(connection).includes(BOT_TOKEN));
    await linkSlack(t.platform, owner, ownerSlack);
    await linkSlack(t.platform, editor, editorSlack);
    // A member linked in a different Slack team is never sent cards for this app's team.
    await linkSlack(t.platform, elsewhere, slackId("U"), "T0SOMEONEELSE");
    // A viewer cannot manage connections.
    await expectActionError(
      linkSlack(t.platform, viewer, slackId("U")),
      "FORBIDDEN",
      /connection:manage/,
    );
    assert.equal(posted.length, 0);

    const first = await requestApproval(t.platform, organizationId);
    const pending = await approvalOf(t.platform, owner, first);

    // Queued by the outbox subscriber, one per destination. Nothing is posted yet.
    const queued = await deliveries(t.platform, owner, first);
    assert.equal(posted.length, 0);
    assert.deepEqual(
      queued.map((row) => [row.address, row.recipientId, row.status]).sort(),
      [
        [channel, null, "queued"],
        [editorSlack, editor.userId, "queued"],
        [ownerSlack, owner.userId, "queued"],
      ].sort(),
    );
    assert.ok(queued.every((row) => row.subjectVersion === 1));

    // The registered worker loop posts each card with the workspace's bot token.
    const results = await t.platform.workers.runOnce(organizationId);
    assert.deepEqual(
      results
        .filter((result) => result.id === "notification-delivery")
        .map((result) => [result.plugin, result.status]),
      [["workspace", "ran"]],
    );
    await deliverAll(t.platform, organizationId);
    assert.equal(posted.length, 3);
    assert.deepEqual(
      posted.map((message) => message.body.channel).sort(),
      [channel, editorSlack, ownerSlack].sort(),
    );
    const expected = slackApprovalCard(pending, { inboxUrl: INBOX_URL });
    for (const message of posted) {
      assert.equal(message.authorization, `Bearer ${BOT_TOKEN}`);
      assert.match(message.contentType ?? "", /^application\/json/);
      assert.deepEqual(message.body, {
        channel: message.body.channel,
        text: expected.text,
        blocks: expected.blocks,
        unfurl_links: false,
        unfurl_media: false,
      });
      // The card names the action and closed-set policy copy, never the action's input or free-text reason.
      const text = JSON.stringify(message.body);
      assert.ok(text.includes("cardtest.message.send"));
      assert.ok(text.includes("— details in Approvals Inbox"));
      assert.ok(!text.includes("Follow up with"));
      assert.ok(!text.includes("the customer"));
      assert.ok(!text.includes("customer@example.test"));
    }

    const sentRows = await deliveries(t.platform, owner, first);
    assert.ok(sentRows.every((row) => row.status === "sent" && row.sentAt));
    assert.ok(sentRows.every((row) => /^1800000000\.\d{6}$/.test(row.messageId!)));
    // A member ID is answered with the direct message conversation it opened.
    assert.equal(
      sentRows.find((row) => row.address === editorSlack)?.conversationId,
      `D${editorSlack.slice(1)}`,
    );
    assert.equal(
      sentRows.find((row) => row.address === channel)?.conversationId,
      channel,
    );
    // Neither the queue nor its events ever hold the credential.
    assert.ok(!JSON.stringify(sentRows).includes(BOT_TOKEN));
    const rows = await t.platform.db
      .select()
      .from(workspaceNotificationDeliveries)
      .where(eq(workspaceNotificationDeliveries.organizationId, organizationId));
    assert.ok(!JSON.stringify(rows).includes(BOT_TOKEN));

    // A redelivered event, or a second enqueue, queues and posts nothing twice.
    assert.deepEqual(
      await call(t.platform, worker(organizationId))(
        "workspace.notificationDelivery.enqueue",
        { kind: "approval-requested", subjectId: first },
      ),
      { queued: 0 },
    );
    await deliverAll(t.platform, organizationId);
    assert.equal(posted.length, 3);

    // The editor presses Approve on the card that landed in their own DM.
    const editorCard = posted.find(
      (message) => message.body.channel === editorSlack,
    )!;
    const approved = await press(
      t.platform,
      organizationId,
      teamRoles,
      editorCard,
      "Approve",
      editorSlack,
    );
    assert.equal(approved.response.status, 200);
    assert.equal(approved.replies[0]?.replace_original, true);
    assert.equal(
      approved.replies[0]?.text,
      "Approved by Grace Editor: cardtest.message.send",
    );
    const resolved = await approvalOf(t.platform, owner, first);
    assert.equal(resolved.status, "approved");
    assert.equal(resolved.resolvedBy, editor.userId);
    assert.equal(resolved.resolutionNote, "Approved in Slack");
    assert.deepEqual(effects(organizationId), [
      { organizationId, to: "customer@example.test", approvedBy: editor.userId },
    ]);

    // The same card in the channel is now stale: pressing it changes nothing
    // and shows the real outcome.
    const channelCard = posted.find(
      (message) => message.body.channel === channel,
    )!;
    const late = await press(
      t.platform,
      organizationId,
      teamRoles,
      channelCard,
      "Reject",
      ownerSlack,
    );
    assert.equal(
      late.replies[0]?.text,
      "Approved by Grace Editor: cardtest.message.send",
    );
    assert.equal(effects(organizationId).length, 1);

    // A second request is rejected from the owner's card; nothing runs.
    resetSlack();
    const second = await requestApproval(
      t.platform,
      organizationId,
      "second@example.test",
    );
    await deliverAll(t.platform, organizationId);
    assert.equal(posted.length, 3);
    const ownerCard = posted.find(
      (message) => message.body.channel === ownerSlack,
    )!;
    const rejected = await press(
      t.platform,
      organizationId,
      teamRoles,
      ownerCard,
      "Reject",
      ownerSlack,
    );
    assert.equal(
      rejected.replies[0]?.text,
      "Rejected by Ada Owner: cardtest.message.send",
    );
    const refused = await approvalOf(t.platform, owner, second);
    assert.equal(refused.status, "rejected");
    assert.equal(refused.resolvedBy, owner.userId);
    assert.equal(effects(organizationId).length, 1);

    // A card pressed by a Slack account nobody linked resolves nothing.
    resetSlack();
    const third = await requestApproval(t.platform, organizationId);
    await deliverAll(t.platform, organizationId);
    const stranger = await press(
      t.platform,
      organizationId,
      teamRoles,
      posted.find((message) => message.body.channel === channel)!,
      "Approve",
      slackId("U"),
    );
    assert.equal(stranger.replies[0]?.replace_original, false);
    assert.match(stranger.replies[0]?.text ?? "", /not linked/);
    assert.equal((await approvalOf(t.platform, owner, third)).status, "pending");

    // The same button pressed "from" another Slack team, by the owner's own
    // member ID: the bound endpoint refuses the request outright, and an
    // unbound one finds no link in that team. Neither resolves anything.
    const ownerDm = posted.find((message) => message.body.channel === ownerSlack)!;
    const foreign = await press(
      t.platform,
      organizationId,
      teamRoles,
      ownerDm,
      "Approve",
      ownerSlack,
      { team: "T0SOMEONEELSE" },
    );
    assert.equal(foreign.response.status, 403);
    assert.deepEqual(foreign.replies, []);
    const unbound = await press(
      t.platform,
      organizationId,
      teamRoles,
      ownerDm,
      "Approve",
      ownerSlack,
      { team: "T0SOMEONEELSE", boundTeam: "" },
    );
    assert.equal(unbound.response.status, 200);
    assert.match(unbound.replies[0]?.text ?? "", /not linked/);
    assert.equal((await approvalOf(t.platform, owner, third)).status, "pending");
    assert.equal(effects(organizationId).length, 1);
  },
);

test(
  "OAuthBrokerPort resolves tokens for OAuth-backed Slack connections and is preferred over manual botToken",
  { skip },
  async () => {
    resetSlack();
    let brokerCalls = 0;
    const broker: OAuthBroker = {
      id: "fake-nango",
      async startAuthorization() {
        return { authorizationUrl: "https://broker.test/auth" };
      },
      async exchangeCode() {
        return { accessToken: OAUTH_TOKEN };
      },
      async getAccessToken(input) {
        brokerCalls += 1;
        assert.equal(input.provider, "slack");
        assert.equal(input.brokerConnectionId, "nango-slack-conn");
        return {
          accessToken: OAUTH_TOKEN,
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        };
      },
    };
    const brokerPlugin: ServerPlugin = {
      manifest: {
        name: "test-oauth-broker",
        version: "1.0.0",
        apiVersion: `^${PLUGIN_API_VERSION}`,
        entities: [],
        permissions: [],
        publishes: [],
        subscribes: [],
        actions: [],
        provides: [OAuthBrokerPort.key],
      },
      install({ ports }) {
        ports.provide("test-oauth-broker", OAuthBrokerPort, broker);
      },
    };
    const brokered = await createTestPlatform({
      plugins: [
        ...corePlugins,
        plugin,
        brokerPlugin,
        slackApprovalDeliveryPlugin({
          rolePermissions: teamRoles,
          inboxUrl: INBOX_URL,
          apiUrl: slackUrl,
          timeoutMs: 2_000,
        }),
      ],
    });
    try {
      const organizationId = randomUUID();
      const owner = await createMember(brokered.platform, organizationId, "owner", {
        rolePermissions: teamRoles,
      });
      const channel = slackId("C");

      // Create a manual botToken connection first, then an OAuth2 connection
      // with no local secrets (only brokerConnectionId).
      await connectSlackApp(brokered.platform, owner, { channel });
      const oauthConn = WorkspaceConnectionView.parse(
        await call(brokered.platform, owner.principal)("workspace.connection.create", {
          domain: "chat",
          provider: "slack",
          label: "Slack OAuth",
          kind: "oauth2",
          scope: "workspace",
          broker: "fake-nango",
          brokerConnectionId: "nango-slack-conn",
          metadata: { teamId: TEAM, approvalChannelId: channel },
        }),
      );
      assert.deepEqual(oauthConn.secretKeys, []);

      // First approval: worker prefers OAuth2 connection, calls broker once,
      // and posts with the brokered OAuth token.
      const first = await requestApproval(brokered.platform, organizationId);
      await deliverAll(brokered.platform, organizationId);
      assert.equal(brokerCalls, 1);
      assert.equal(posted.length, 1);
      assert.equal(posted[0]?.authorization, `Bearer ${OAUTH_TOKEN}`);
      assert.equal(posted[0]?.body.channel, channel);
      assert.equal((await deliveries(brokered.platform, owner, first))[0]?.status, "sent");

      // Second approval while cached accessToken is fresh: does not hit broker again.
      const second = await requestApproval(brokered.platform, organizationId);
      await deliverAll(brokered.platform, organizationId);
      assert.equal(brokerCalls, 1);
      assert.equal(posted.length, 2);
      assert.equal(posted[1]?.authorization, `Bearer ${OAUTH_TOKEN}`);
      assert.equal((await deliveries(brokered.platform, owner, second))[0]?.status, "sent");

      // Disconnect the OAuth connection (re-fetch version since token refresh bumped it):
      // subsequent approvals fall back to the manual botToken connection.
      const refreshedOauth = WorkspaceConnectionView.parse(
        await call(brokered.platform, owner.principal)("workspace.connection.get", {
          id: oauthConn.id,
        }),
      );
      await call(brokered.platform, owner.principal)("workspace.connection.disconnect", {
        id: refreshedOauth.id,
        expectedVersion: refreshedOauth.version,
      });
      const third = await requestApproval(brokered.platform, organizationId);
      await deliverAll(brokered.platform, organizationId);
      assert.equal(posted.length, 3);
      assert.equal(posted[2]?.authorization, `Bearer ${BOT_TOKEN}`);
      assert.equal((await deliveries(brokered.platform, owner, third))[0]?.status, "sent");
    } finally {
      await brokered.close();
    }
  },
);

test(
  "cards go only to members who may resolve approvals, and to nobody without a Slack app connection",
  { skip },
  async () => {
    resetSlack();
    // Owner-only approvals: a linked editor is never sent a card.
    const organizationId = randomUUID();
    const owner = await createMember(ownerOnly.platform, organizationId, "owner", {
      rolePermissions: ownerOnlyRoles,
    });
    const editor = await createMember(ownerOnly.platform, organizationId, "editor", {
      rolePermissions: ownerOnlyRoles,
    });
    const ownerSlack = slackId("U");
    // No Slack app yet: a request queues nothing.
    const before = await requestApproval(ownerOnly.platform, organizationId);
    assert.deepEqual(await deliveries(ownerOnly.platform, owner, before), []);
    assert.equal(
      await runNotificationDeliveryOnce(ownerOnly.platform, organizationId),
      false,
    );

    const app = await connectSlackApp(ownerOnly.platform, owner);
    await linkSlack(ownerOnly.platform, owner, ownerSlack);
    await linkSlack(ownerOnly.platform, editor, slackId("U"));
    const id = await requestApproval(ownerOnly.platform, organizationId);
    await deliverAll(ownerOnly.platform, organizationId);
    assert.deepEqual(
      posted.map((message) => message.body.channel),
      [ownerSlack],
    );

    // Only an owner manages the workspace's Slack app connection: an editor,
    // who holds `connection:manage` for their own connections, can neither
    // create one, nor read, change or disconnect the owner's.
    const asEditor = call(ownerOnly.platform, editor.principal);
    await expectActionError(
      asEditor("workspace.connection.create", {
        domain: "chat",
        provider: "slack",
        label: "Slack app",
        kind: "custom",
        scope: "workspace",
        metadata: { teamId: TEAM },
        secrets: { botToken: "xoxb-an-editor-supplied-token-0123456789" },
      }),
      "FORBIDDEN",
      /Only workspace owners/,
    );
    await expectActionError(
      asEditor("workspace.connection.get", { id: app.id }),
      "NOT_FOUND",
    );
    await expectActionError(
      asEditor("workspace.connection.update", {
        id: app.id,
        expectedVersion: app.version,
        metadata: { approvalChannelId: slackId("C") },
        secrets: { botToken: "xoxb-an-editor-supplied-token-0123456789" },
      }),
      "FORBIDDEN",
      /Only workspace owners/,
    );
    await expectActionError(
      asEditor("workspace.connection.disconnect", {
        id: app.id,
        expectedVersion: app.version,
      }),
      "FORBIDDEN",
      /Only workspace owners/,
    );
    assert.deepEqual(
      WorkspaceConnectionView.parse(
        await call(ownerOnly.platform, owner.principal)(
          "workspace.connection.get",
          { id: app.id },
        ),
      ).version,
      app.version,
    );

    // Delivery rows are for approvers only, and the worker actions for the worker only.
    await expectActionError(
      call(ownerOnly.platform, editor.principal)(
        "workspace.notificationDelivery.list",
        { subjectId: id },
      ),
      "FORBIDDEN",
    );
    const claim = { id, leaseToken: randomUUID(), version: 1 };
    for (const [action, input] of [
      ["workspace.notificationDelivery.enqueue", { kind: "approval-requested", subjectId: id }],
      ["workspace.notificationDelivery.claim", {}],
      ["workspace.notificationDelivery.pending", {}],
      ["workspace.notificationDelivery.authorize", claim],
      [
        "workspace.notificationDelivery.finish",
        { ...claim, outcome: "sent", messageId: "1800000000.000001" },
      ],
    ] as const) {
      await expectActionError(
        call(ownerOnly.platform, owner.principal)(action, input),
        "FORBIDDEN",
        /notification:deliver/,
      );
      // The permission alone is not enough: only the delivery worker's identity.
      await expectActionError(
        call(
          ownerOnly.platform,
          servicePrincipal(organizationId, [NOTIFICATION_DELIVER], "another-service"),
        )(action, input),
        "FORBIDDEN",
        /delivery worker/,
      );
    }
  },
);

test(
  "a card is not posted once the approval is resolved, the member's link or role is gone, or the Slack app is disconnected",
  { skip },
  async () => {
    resetSlack();
    const organizationId = randomUUID();
    const owner = await createMember(t.platform, organizationId, "owner", {
      rolePermissions: teamRoles,
    });
    const editor = await createMember(t.platform, organizationId, "editor", {
      rolePermissions: teamRoles,
    });
    const demoted = await createMember(t.platform, organizationId, "editor", {
      rolePermissions: teamRoles,
    });
    const ownerSlack = slackId("U");
    const app = await connectSlackApp(t.platform, owner);
    await linkSlack(t.platform, owner, ownerSlack);
    const editorLink = await linkSlack(t.platform, editor, slackId("U"));
    await linkSlack(t.platform, demoted, slackId("U"));

    // Between queueing and sending: one member unlinks, another loses the role.
    const id = await requestApproval(t.platform, organizationId);
    assert.equal((await deliveries(t.platform, owner, id)).length, 3);
    await call(t.platform, editor.principal)("workspace.connection.disconnect", {
      id: editorLink.id,
      expectedVersion: editorLink.version,
    });
    await setMembership(t.platform.db, organizationId, demoted.userId, "viewer");
    await deliverAll(t.platform, organizationId);
    assert.deepEqual(
      posted.map((message) => message.body.channel),
      [ownerSlack],
    );
    const after = await deliveries(t.platform, owner, id);
    assert.deepEqual(
      after.map((row) => row.status).sort(),
      ["cancelled", "cancelled", "sent"],
    );
    assert.ok(
      after
        .filter((row) => row.status === "cancelled")
        .every((row) => row.error?.startsWith("Not sent") && !row.messageId),
    );

    // Resolved in the Approvals Inbox before the worker ran: nothing is posted.
    resetSlack();
    const resolvedFirst = await requestApproval(t.platform, organizationId);
    await call(t.platform, owner.principal)("workspace.approval.reject", {
      id: resolvedFirst,
      expectedVersion: 1,
    });
    await deliverAll(t.platform, organizationId);
    assert.equal(posted.length, 0);
    assert.deepEqual(
      (await deliveries(t.platform, owner, resolvedFirst)).map((row) => row.status),
      ["cancelled"],
    );

    // The owner disconnects the Slack app: queued cards are cancelled and no
    // later request queues any.
    const queuedThenDisconnected = await requestApproval(t.platform, organizationId);
    await call(t.platform, owner.principal)("workspace.connection.disconnect", {
      id: app.id,
      expectedVersion: app.version,
    });
    await deliverAll(t.platform, organizationId);
    assert.equal(posted.length, 0);
    assert.deepEqual(
      (await deliveries(t.platform, owner, queuedThenDisconnected)).map(
        (row) => row.status,
      ),
      ["cancelled"],
    );
    const afterDisconnect = await requestApproval(t.platform, organizationId);
    assert.deepEqual(await deliveries(t.platform, owner, afterDisconnect), []);
  },
);

test(
  "a refused post is recorded as failed, an unconfirmed one as uncertain, and neither is sent again",
  { skip },
  async () => {
    resetSlack();
    const organizationId = randomUUID();
    const owner = await createMember(t.platform, organizationId, "owner", {
      rolePermissions: teamRoles,
    });
    const refusedChannel = slackId("C");
    await connectSlackApp(t.platform, owner, { channel: refusedChannel });
    const lost = slackId("U");
    await linkSlack(t.platform, owner, lost);

    // Slack answers that the bot is not in the channel, and drops the
    // connection on the direct message after receiving it.
    answer = (message) =>
      message.body.channel === refusedChannel
        ? { status: 200, json: { ok: false, error: "not_in_channel" } }
        : "drop";
    const id = await requestApproval(t.platform, organizationId);
    await deliverAll(t.platform, organizationId);
    assert.equal(posted.length, 2);
    const outcome = await deliveries(t.platform, owner, id);
    const failed = outcome.find((row) => row.address === refusedChannel)!;
    const uncertain = outcome.find((row) => row.address === lost)!;
    assert.equal(failed.status, "failed");
    assert.match(failed.error ?? "", /not_in_channel/);
    assert.equal(uncertain.status, "uncertain");
    assert.match(uncertain.error ?? "", /request_failed/);
    assert.match(uncertain.error ?? "", /not sent again/);
    assert.equal(uncertain.messageId, null);

    // Slack works again; the worker has nothing to do and posts nothing more.
    answer = accept;
    await deliverAll(t.platform, organizationId);
    assert.equal(
      await runNotificationDeliveryOnce(t.platform, organizationId),
      false,
    );
    assert.equal(posted.length, 2);
    assert.equal((await approvalOf(t.platform, owner, id)).status, "pending");

    // A server error, an unreadable answer and unknown error text are not confirmations either.
    for (const [reply, status, pattern] of [
      [{ status: 503, json: { ok: false } }, "uncertain", /service_unavailable/],
      [{ status: 200, json: ["not", "an", "object"] }, "uncertain", /invalid_response/],
      [{ status: 200, json: { ok: true } }, "uncertain", /invalid_response/],
      [
        { status: 200, json: { ok: false, error: "<@everyone> leaked provider text" } },
        "failed",
        /provider_error/,
      ],
    ] as const) {
      resetSlack();
      answer = (message) =>
        message.body.channel === lost ? reply : { status: 200, json: { ok: false, error: "not_in_channel" } };
      const next = await requestApproval(t.platform, organizationId);
      await deliverAll(t.platform, organizationId);
      const row = (await deliveries(t.platform, owner, next)).find(
        (delivery) => delivery.address === lost,
      )!;
      assert.equal(row.status, status);
      assert.match(row.error ?? "", pattern);
      assert.ok(!row.error?.includes("leaked"));
    }

    // A worker that died mid-call: its lease expires and the delivery becomes
    // uncertain. It is not claimed and posted a second time.
    resetSlack();
    const abandoned = await requestApproval(t.platform, organizationId);
    const asWorker = call(t.platform, worker(organizationId));
    const { claim } = (await asWorker(
      "workspace.notificationDelivery.claim",
      {},
    )) as { claim: { id: string; leaseToken: string; version: number } };
    assert.ok(claim);
    await t.platform.db
      .update(workspaceNotificationDeliveries)
      .set({ leaseExpiresAt: new Date(Date.now() - 1_000) })
      .where(
        and(
          eq(workspaceNotificationDeliveries.organizationId, organizationId),
          eq(workspaceNotificationDeliveries.id, claim.id),
        ),
      );
    // The dead worker's late result is refused.
    assert.equal(
      await asWorker("workspace.notificationDelivery.authorize", claim),
      null,
    );
    await deliverAll(t.platform, organizationId);
    const expired = (await deliveries(t.platform, owner, abandoned)).find(
      (row) => row.id === claim.id,
    )!;
    assert.equal(expired.status, "uncertain");
    assert.match(expired.error ?? "", /stopped before recording/);
    assert.ok(!posted.some((message) => message.body.channel === expired.address));
    await expectActionError(
      asWorker("workspace.notificationDelivery.finish", {
        ...claim,
        outcome: "sent",
        messageId: "1800000000.000001",
      }),
      "CONFLICT",
    );
  },
);

test(
  "a rate-limited post is tried again after Slack's wait, a bounded number of times, and never posts twice",
  { skip },
  async () => {
    resetSlack();
    const organizationId = randomUUID();
    const owner = await createMember(t.platform, organizationId, "owner", {
      rolePermissions: teamRoles,
    });
    const ownerSlack = slackId("U");
    await connectSlackApp(t.platform, owner);
    await linkSlack(t.platform, owner, ownerSlack);
    /** Make a waiting delivery due now, instead of sleeping through Slack's wait. */
    const due = () =>
      t.platform.db
        .update(workspaceNotificationDeliveries)
        .set({ nextAttemptAt: new Date(Date.now() - 1_000) })
        .where(eq(workspaceNotificationDeliveries.organizationId, organizationId));
    // https://docs.slack.dev/apis/web-api/rate-limits/ (HTTP 429 with Retry-After).
    const limited: FakeAnswer = {
      status: 429,
      headers: { "Retry-After": "30" },
      json: { ok: false, error: "ratelimited" },
    };

    // Limited once, then accepted: one card, sent on the second call.
    let calls = 0;
    answer = (message) => (++calls === 1 ? limited : accept(message));
    const first = await requestApproval(t.platform, organizationId);
    await deliverAll(t.platform, organizationId);
    const [waiting] = await deliveries(t.platform, owner, first);
    assert.equal(waiting?.status, "queued");
    assert.match(waiting?.error ?? "", /Rate limited/);
    assert.equal(posted.length, 1);
    // Not due for another thirty seconds: the worker leaves it alone.
    assert.equal(
      await runNotificationDeliveryOnce(t.platform, organizationId),
      false,
    );
    const [row] = await t.platform.db
      .select()
      .from(workspaceNotificationDeliveries)
      .where(
        and(
          eq(workspaceNotificationDeliveries.organizationId, organizationId),
          eq(workspaceNotificationDeliveries.id, waiting!.id),
        ),
      );
    assert.ok(row!.nextAttemptAt.getTime() > Date.now() + 20_000);
    assert.equal(row!.attempts, 1);
    await due();
    await deliverAll(t.platform, organizationId);
    assert.equal((await deliveries(t.platform, owner, first))[0]?.status, "sent");
    assert.equal(posted.length, 2);
    await due();
    await deliverAll(t.platform, organizationId);
    assert.equal(posted.length, 2);

    // Limited every time: it stops after the bound and is recorded as failed.
    resetSlack();
    answer = () => limited;
    const second = await requestApproval(t.platform, organizationId);
    for (let attempt = 1; attempt <= MAX_RATE_LIMITED_ATTEMPTS + 2; attempt++) {
      await deliverAll(t.platform, organizationId);
      await due();
    }
    const [gaveUp] = await deliveries(t.platform, owner, second);
    assert.equal(gaveUp?.status, "failed");
    assert.match(gaveUp?.error ?? "", /ratelimited/);
    assert.equal(posted.length, MAX_RATE_LIMITED_ATTEMPTS);
    assert.equal((await approvalOf(t.platform, owner, second)).status, "pending");
  },
);

test(
  "extra check rule names and PII never leak into delivered Slack cards; closed-set categories and rule counts appear",
  { skip },
  async () => {
    resetSlack();
    const organizationId = randomUUID();
    const owner = await createMember(t.platform, organizationId, "owner", {
      rolePermissions: teamRoles,
      name: "Ada Owner",
    });
    const channel = slackId("C");
    await connectSlackApp(t.platform, owner, { channel });

    await call(t.platform, owner.principal)("workspace.approval.policy.publish", {
      content: ApprovalPolicyConfigurationV2.parse({
        ...DEFAULT_APPROVAL_POLICY_V2,
        extraChecks: [
          {
            id: "check-jane-doe-555-0100",
            name: "Jane Doe 555-0100 <jane@victim.test>",
            enabled: true,
            actions: ["cardtest.external.send"],
            effect: "require_approval",
          },
        ],
      }),
      expectedRevision: null,
    });

    const agent = agentPrincipal(
      organizationId,
      ["cardtest:send"],
      `agent:ext-${randomUUID().slice(0, 8)}`,
      `run-${randomUUID().slice(0, 8)}`,
      { approvalReason: "Notify Jane Doe at jane@victim.test" },
    );
    const pending = PendingApprovalOutcome.parse(
      await call(t.platform, agent)("cardtest.external.send", {
        to: "jane@victim.test",
      }),
    );
    await t.platform.events.drain();
    await deliverAll(t.platform, organizationId);

    assert.equal(posted.length, 1);
    const payloadText = JSON.stringify(posted[0]!.body);
    assert.ok(pending.approvalId);
    assert.ok(payloadText.includes("cardtest.external.send"));
    assert.ok(payloadText.includes("Categories: External send"));
    assert.ok(payloadText.includes("Policy: Extra check (1 rule)"));

    for (const leaked of ["Jane", "Doe", "555-0100", "jane", "victim.test", "Notify"]) {
      assert.ok(
        !payloadText.includes(leaked),
        `Expected Slack payload to exclude ${leaked}, got: ${payloadText}`,
      );
    }
  },
);
