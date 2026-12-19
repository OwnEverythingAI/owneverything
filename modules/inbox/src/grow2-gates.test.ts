import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import {
  EmailOutboundPort,
  InboxComposeResult,
  InboxMessageReceivedPayload,
  InboxProviderPort,
  InboxResult,
  InboxSetup,
  InboxSyncPage,
  InboxThreadDetail,
  IngestInboxEmailResult,
  PLUGIN_API_VERSION,
  PendingApprovalOutcome,
  type EmailOutbound,
  type InboxProvider,
  type OutboundEmail,
} from "@owneverything/contracts";
import {
  ActionError,
  ActionRegistry,
  ActionRuntime,
  AttributeRegistry,
  ConfigurationRegistry,
  InMemoryEventBus,
  PluginRegistry,
  PortRegistry,
  ScheduledJobRegistry,
  WorkerLoopRegistry,
  createDb,
  migrateCore,
  personalMcpTokens,
  personalTokenHash,
  setWorkspaceAppEnabled,
  signStandardWebhook,
  signTimestampedHmac,
  withDnsResolver,
  workspaceApprovals,
  workspaceNotificationDeliveries,
  type Principal,
  type ServerPlugin,
} from "@owneverything/core";
import { workspacePlugin } from "@owneverything/core/workspace";
import { createInboxServerPlugin } from "./server.ts";
import { gmailProvider, parseGoogleMessage } from "./gmail.ts";
import { parseProviderInboundEmail } from "./inbound-email.ts";
import {
  DEFAULT_GMAIL_ERROR_BACKOFF_BASE_MS,
  DEFAULT_GMAIL_ERROR_BACKOFF_MAX_MS,
  DEFAULT_GMAIL_IDLE_SYNC_INTERVAL_MS,
  DEFAULT_GMAIL_WATCH_RECONCILE_INTERVAL_MS,
  computeNextGmailSyncAt,
} from "./worker-actions.ts";
import { runInboxOnce } from "./worker.ts";
import { mailboxes, messages, replies, threads } from "./schema.ts";

const DATABASE_URL = process.env["DATABASE_URL"];
const skip = !DATABASE_URL && "DATABASE_URL not set";
const ENCRYPTION_KEY = Buffer.alloc(32, 11).toString("base64");
const SVIX_SECRET = `whsec_${Buffer.from("fedcba9876543210fedcba9876543210").toString("base64")}`;
const CF_SECRET = "cf-grow2-gate-secret";
const NOW_MS = 1_793_500_000_000;
const TS = String(Math.floor(NOW_MS / 1000));

function makeGmailMessage(
  id: string,
  headers: Array<{ name: string; value: string }>,
  opts: { threadId?: string; labelIds?: string[]; text?: string; internalDate?: string } = {},
) {
  return {
    id,
    threadId: opts.threadId ?? "gthr_1",
    internalDate: opts.internalDate ?? String(NOW_MS),
    labelIds: opts.labelIds ?? ["INBOX"],
    payload: {
      mimeType: "text/plain",
      headers,
      body: { data: Buffer.from(opts.text ?? "Body text").toString("base64url") },
    },
  };
}

async function setupInboxModuleDb(options: {
  withWorkspace?: boolean;
  gmailProvider?: InboxProvider;
  resendOutbound?: EmailOutbound;
  agentMailOutbound?: EmailOutbound;
  gmailPubSubTopic?: string;
  gmailWatchRenewBeforeMs?: number;
  gmailIdleSyncIntervalMs?: number;
  gmailWatchReconcileIntervalMs?: number;
  gmailErrorBackoffBaseMs?: number;
  gmailErrorBackoffMaxMs?: number;
} = {}) {
  const connection = createDb(DATABASE_URL!);
  try {
    await migrateCore(connection.db);

    const plugins = new PluginRegistry();
    const configurations = new ConfigurationRegistry();
    const actions = new ActionRegistry(plugins);
    const attributes = new AttributeRegistry(plugins);
    const bus = new InMemoryEventBus();
    const ports = new PortRegistry(plugins);
    const schedules = new ScheduledJobRegistry(plugins);
    const workers = new WorkerLoopRegistry(plugins);
    const runtime = new ActionRuntime(connection.db, actions, bus, ports);

    const rolePermissions = {
      owner: [
        ...(options.withWorkspace ? workspacePlugin.manifest.permissions : []),
        "inbox:read",
        "inbox:write",
        "inbox:send",
        "inbox:manage",
        "member:read",
      ],
      editor: ["inbox:read", "inbox:write", "inbox:send"],
      viewer: ["inbox:read"],
    } as const;

    const inboxPlugin = createInboxServerPlugin({
      rolePermissions,
      encryptionKey: ENCRYPTION_KEY,
      googleClientId: "grow2-client",
      callbackUrl: "https://workspace.test/api/inbox/google/callback",
      ...(options.resendOutbound ? { resendOutbound: options.resendOutbound } : {}),
      ...(options.gmailPubSubTopic ? { gmailPubSubTopic: options.gmailPubSubTopic } : {}),
      ...(options.gmailWatchRenewBeforeMs !== undefined
        ? { gmailWatchRenewBeforeMs: options.gmailWatchRenewBeforeMs }
        : {}),
      ...(options.gmailIdleSyncIntervalMs !== undefined
        ? { gmailIdleSyncIntervalMs: options.gmailIdleSyncIntervalMs }
        : {}),
      ...(options.gmailWatchReconcileIntervalMs !== undefined
        ? { gmailWatchReconcileIntervalMs: options.gmailWatchReconcileIntervalMs }
        : {}),
      ...(options.gmailErrorBackoffBaseMs !== undefined
        ? { gmailErrorBackoffBaseMs: options.gmailErrorBackoffBaseMs }
        : {}),
      ...(options.gmailErrorBackoffMaxMs !== undefined
        ? { gmailErrorBackoffMaxMs: options.gmailErrorBackoffMaxMs }
        : {}),
    });
    await inboxPlugin.migrate?.(connection.db);

    const list: ServerPlugin[] = [
      ...(options.withWorkspace ? [workspacePlugin] : []),
      inboxPlugin,
    ];
    if (options.gmailProvider) {
      const provider = options.gmailProvider;
      list.push({
        manifest: {
          name: "test-gmail",
          version: "1.0.0",
          apiVersion: `^${PLUGIN_API_VERSION}`,
          entities: [],
          permissions: [],
          publishes: [],
          subscribes: [],
          actions: [],
          provides: [InboxProviderPort.key],
        },
        install({ ports: p }) {
          p.provide("test-gmail", InboxProviderPort, provider);
        },
      });
    }
    if (options.agentMailOutbound) {
      const adapter = options.agentMailOutbound;
      list.push({
        manifest: {
          name: "test-agentmail",
          version: "1.0.0",
          apiVersion: `^${PLUGIN_API_VERSION}`,
          entities: [],
          permissions: [],
          publishes: [],
          subscribes: [],
          actions: [],
          provides: [EmailOutboundPort.key],
        },
        install({ ports: p }) {
          p.provide("test-agentmail", EmailOutboundPort, adapter);
        },
      });
    }

    for (const plugin of list) {
      plugins.register(plugin.manifest);
      plugin.install({
        actions,
        configurations,
        attributes,
        bus,
        execute: runtime.execute.bind(runtime),
        ports,
        schedules,
        workers,
      });
    }

    const organizationId = randomUUID();
    const ownerId = randomUUID();
    const editorId = randomUUID();
    const viewerId = randomUUID();
    for (const [id, role] of [
      [ownerId, "owner"],
      [editorId, "editor"],
      [viewerId, "viewer"],
    ] as const) {
      await connection.db.execute(
        sql`insert into auth_user (id, name, email, email_verified, created_at, updated_at) values (${id}, ${`Member ${role}`}, ${`${id}@example.test`}, false, now(), now())`,
      );
      await connection.db.execute(
        sql`insert into memberships (organization_id, user_id, version, role) values (${organizationId}, ${id}, 1, ${role})`,
      );
    }
    await setWorkspaceAppEnabled(connection.db, organizationId, "inbox", true);

    const owner: Principal = {
      organizationId,
      actor: { kind: "user", id: ownerId },
      permissions: [...rolePermissions.owner],
    };
    const editor: Principal = {
      organizationId,
      actor: { kind: "user", id: editorId },
      permissions: [...rolePermissions.editor],
    };
    const viewer: Principal = {
      organizationId,
      actor: { kind: "user", id: viewerId },
      permissions: [...rolePermissions.viewer],
    };
    const workerPrincipal: Principal = {
      organizationId,
      actor: { kind: "service", id: "inbox.worker" },
      permissions: ["inbox:run"],
    };
    const pushService: Principal = {
      organizationId,
      actor: { kind: "service", id: "inbox.push" },
      permissions: ["inbox:run"],
    };
    const inboundService: Principal = {
      organizationId,
      actor: { kind: "service", id: "inbox.inbound" },
      permissions: ["inbox:run"],
    };
    const loop = workers
      .list()
      .find((l) => l.plugin === "inbox" && l.id === "mailbox-sync")!;

    const receivedEvents: Array<ReturnType<typeof InboxMessageReceivedPayload.parse>> =
      [];
    bus.subscribe("inbox.message.received", async (env) => {
      receivedEvents.push(InboxMessageReceivedPayload.parse(env.payload));
    });

    async function connectGmailMailbox(
      email = "support@example.test",
      name = "Gmail Support",
    ): Promise<string> {
      const created = InboxResult.parse(
        await runtime.execute(
          "inbox.mailbox.create",
          { name },
          owner,
          randomUUID(),
        ),
      );
      const oauthStart = (await runtime.execute(
        "inbox.oauth.start",
        { id: created.id, expectedVersion: 1 },
        owner,
        randomUUID(),
      )) as { url: string };
      const stateId = new URL(oauthStart.url).searchParams.get("state")!;
      await runtime.execute(
        "inbox.oauth.consume",
        { id: stateId },
        owner,
        randomUUID(),
      );
      await runtime.execute(
        "inbox.oauth.complete",
        { id: stateId, email, refreshToken: "refresh-token-1" },
        {
          organizationId,
          actor: { kind: "service", id: "inbox.oauth" },
          permissions: ["inbox:run"],
        },
        randomUUID(),
      );
      return created.id;
    }

    return {
      db: connection.db,
      runtime,
      ports,
      loop,
      workers,
      organizationId,
      owner,
      editor,
      viewer,
      ownerId,
      editorId,
      workerPrincipal,
      pushService,
      inboundService,
      receivedEvents,
      connectGmailMailbox,
      close: () => connection.close(),
    };
  } catch (err) {
    await connection.close();
    throw err;
  }
}

// ============================================================================
// 1. Unit Tests (No DB Required)
// ============================================================================

test("computeNextGmailSyncAt enforces >=15m idle, >=60m watch, capped exponential backoff, and blocked-reply preservation", () => {
  assert.ok(DEFAULT_GMAIL_IDLE_SYNC_INTERVAL_MS >= 15 * 60 * 1000);
  assert.ok(DEFAULT_GMAIL_WATCH_RECONCILE_INTERVAL_MS >= 60 * 60 * 1000);
  assert.equal(DEFAULT_GMAIL_ERROR_BACKOFF_BASE_MS, 60_000);
  assert.equal(DEFAULT_GMAIL_ERROR_BACKOFF_MAX_MS, 60 * 60 * 1000);

  const nowMs = NOW_MS;
  const topic = "projects/test/topics/gmail-push";

  // Idle without active watch -> >= 15 min
  const idleNoWatch = computeNextGmailSyncAt({
    nowMs,
    ok: true,
    consecutiveErrors: 4,
  });
  assert.equal(idleNoWatch.consecutiveErrors, 0);
  assert.equal(idleNoWatch.hasActiveWatch, false);
  assert.equal(idleNoWatch.syncRequested, false);
  assert.equal(
    Date.parse(idleNoWatch.nextSyncAt) - nowMs,
    DEFAULT_GMAIL_IDLE_SYNC_INTERVAL_MS,
  );

  // Idle with active watch -> >= 60 min
  const idleWatch = computeNextGmailSyncAt({
    nowMs,
    ok: true,
    consecutiveErrors: 2,
    watchTopicName: topic,
    watchExpiration: new Date(nowMs + 5 * 24 * 60 * 60 * 1000).toISOString(),
    config: { gmailPubSubTopic: topic },
  });
  assert.equal(idleWatch.consecutiveErrors, 0);
  assert.equal(idleWatch.hasActiveWatch, true);
  assert.equal(
    Date.parse(idleWatch.nextSyncAt) - nowMs,
    DEFAULT_GMAIL_WATCH_RECONCILE_INTERVAL_MS,
  );

  // Nearly expired watch (<60s left) or mismatched topic falls back to 15 min
  const expiringWatch = computeNextGmailSyncAt({
    nowMs,
    ok: true,
    consecutiveErrors: 0,
    watchTopicName: topic,
    watchExpiration: new Date(nowMs + 30_000).toISOString(),
    config: { gmailPubSubTopic: topic },
  });
  assert.equal(expiringWatch.hasActiveWatch, false);
  assert.equal(
    Date.parse(expiringWatch.nextSyncAt) - nowMs,
    DEFAULT_GMAIL_IDLE_SYNC_INTERVAL_MS,
  );

  const wrongTopicWatch = computeNextGmailSyncAt({
    nowMs,
    ok: true,
    consecutiveErrors: 0,
    watchTopicName: "projects/other/topics/old",
    watchExpiration: new Date(nowMs + 86_400_000).toISOString(),
    config: { gmailPubSubTopic: topic },
  });
  assert.equal(wrongTopicWatch.hasActiveWatch, false);

  // Exponential backoff: 1m, 2m, 4m, 8m, 16m, 32m, 60m, 60m
  const expectedMinutes = [1, 2, 4, 8, 16, 32, 60, 60];
  let errs = 0;
  for (const mins of expectedMinutes) {
    const res = computeNextGmailSyncAt({
      nowMs,
      ok: false,
      blocked: false,
      isReplySend: false,
      consecutiveErrors: errs,
      syncRequested: true,
    });
    errs = res.consecutiveErrors;
    assert.equal(Date.parse(res.nextSyncAt) - nowMs, mins * 60_000);
    assert.equal(res.syncRequested, false);
  }
  assert.equal(errs, expectedMinutes.length);

  // Blocked reply send preserves future nextSyncAt & does not increment consecutiveErrors
  const futureSync = new Date(nowMs + 42 * 60_000).toISOString();
  const blockedFuture = computeNextGmailSyncAt({
    nowMs,
    ok: false,
    blocked: true,
    isReplySend: true,
    consecutiveErrors: 2,
    nextSyncAt: futureSync,
    syncRequested: true,
  });
  assert.equal(blockedFuture.nextSyncAt, futureSync);
  assert.equal(blockedFuture.consecutiveErrors, 2);
  assert.equal(blockedFuture.syncRequested, true);

  // Blocked reply send with past nextSyncAt advances to idle interval (not 60s)
  const blockedPast = computeNextGmailSyncAt({
    nowMs,
    ok: false,
    blocked: true,
    isReplySend: true,
    consecutiveErrors: 0,
    nextSyncAt: new Date(nowMs - 5_000).toISOString(),
    syncRequested: false,
  });
  assert.equal(
    Date.parse(blockedPast.nextSyncAt) - nowMs,
    DEFAULT_GMAIL_IDLE_SYNC_INTERVAL_MS,
  );
  assert.equal(blockedPast.consecutiveErrors, 0);

  // Failed reply send preserves syncRequested: true while backing off
  const failedReply = computeNextGmailSyncAt({
    nowMs,
    ok: false,
    blocked: false,
    isReplySend: true,
    consecutiveErrors: 0,
    syncRequested: true,
  });
  assert.equal(failedReply.consecutiveErrors, 1);
  assert.equal(failedReply.syncRequested, true);
  assert.equal(Date.parse(failedReply.nextSyncAt) - nowMs, 60_000);

  // Successful reply send sets syncRequested: true to capture sent message
  const sentReply = computeNextGmailSyncAt({
    nowMs,
    ok: true,
    isReplySend: true,
    consecutiveErrors: 3,
  });
  assert.equal(sentReply.consecutiveErrors, 0);
  assert.equal(sentReply.syncRequested, true);
});

test("parseGoogleMessage extracts inReplyTo and references while filtering malformed/multiline values", () => {
  const single = parseGoogleMessage(
    makeGmailMessage("m_single", [
      { name: "From", value: "Alice <alice@sender.example>" },
      { name: "To", value: "support@example.test" },
      { name: "Subject", value: "Re: Proposal" },
      { name: "Message-ID", value: "<m-single@sender.example>" },
      { name: "In-Reply-To", value: "  <root-1@example.test>  " },
      {
        name: "References",
        value: `<root-0@example.test>\t <root-1@example.test>   <${"x".repeat(1000)}@too-long.example>`,
      },
    ]),
  );
  assert.equal(single.inReplyTo, "<root-1@example.test>");
  assert.deepEqual(single.references, [
    "<root-0@example.test>",
    "<root-1@example.test>",
  ]);

  const multilineReply = parseGoogleMessage(
    makeGmailMessage("m_bad", [
      { name: "From", value: "Bob <bob@sender.example>" },
      { name: "To", value: "support@example.test" },
      { name: "Subject", value: "Test" },
      { name: "In-Reply-To", value: "<x@y>\r\nBcc: evil@attacker.test" },
      { name: "References", value: "   " },
    ]),
  );
  assert.equal(multilineReply.inReplyTo, null);
  assert.deepEqual(multilineReply.references, []);
});

test("gmailProvider.watch posts users/me/watch and gmailProvider.send omits threadId when null", async () => {
  const sendBodies: Array<Record<string, unknown>> = [];
  let watchBody: Record<string, unknown> | undefined;
  const p = gmailProvider({
    clientId: "client",
    clientSecret: "secret",
    fetch: async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname === "oauth2.googleapis.com") {
        return Response.json({ access_token: "access" });
      }
      if (url.pathname.endsWith("/profile")) {
        return Response.json({
          emailAddress: "support@example.test",
          historyId: "200",
        });
      }
      if (url.pathname.endsWith("/watch")) {
        watchBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return Response.json({
          historyId: "205",
          expiration: String(NOW_MS + 7 * 86_400_000),
        });
      }
      if (url.pathname.endsWith("/messages/send")) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        sendBodies.push(body);
        return Response.json({
          id: `gm_sent_${sendBodies.length}`,
          threadId: body["threadId"] ?? `gthr_new_${sendBodies.length}`,
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  const watchRes = await p.watch!({
    refreshToken: "r",
    expectedEmail: "support@example.test",
    topicName: "projects/oe/topics/gmail-inbox",
  });
  assert.equal(watchRes.historyId, "205");
  assert.equal(
    watchRes.expiration,
    new Date(NOW_MS + 7 * 86_400_000).toISOString(),
  );
  assert.deepEqual(watchBody, {
    topicName: "projects/oe/topics/gmail-inbox",
    labelIds: ["SPAM", "TRASH"],
    labelFilterBehavior: "exclude",
  });

  const composeSend = await p.send({
    refreshToken: "r",
    expectedEmail: "support@example.test",
    threadId: null,
    replyId: randomUUID(),
    to: "customer@example.test",
    subject: "Welcome aboard",
    body: "Hello!",
    inReplyTo: null,
    authorize: async () => true,
  });
  assert.deepEqual(composeSend, { id: "gm_sent_1", threadId: "gthr_new_1" });
  assert.equal("threadId" in sendBodies[0]!, false);

  const replySend = await p.send({
    refreshToken: "r",
    expectedEmail: "support@example.test",
    threadId: "gthr_existing",
    replyId: randomUUID(),
    to: "customer@example.test",
    subject: "Welcome aboard",
    body: "Follow-up",
    inReplyTo: "<orig@example.test>",
    authorize: async () => true,
  });
  assert.deepEqual(replySend, { id: "gm_sent_2", threadId: "gthr_existing" });
  assert.equal(sendBodies[1]?.["threadId"], "gthr_existing");
});

test("parseProviderInboundEmail preserves inReplyTo, references, providerThreadId, and fromAddress across AgentMail, Resend, and Cloudflare", () => {
  const amRaw = JSON.stringify({
    event_type: "message.received",
    message: {
      inbox_id: "desk@agentmail.example",
      thread_id: "am_thr_9",
      message_id: "<am-9@sender.example>",
      timestamp: new Date(NOW_MS).toISOString(),
      from: "Alice <Alice@Sender.Example>",
      to: ["desk@agentmail.example"],
      subject: "Re: Intro",
      text: "Checking in",
      in_reply_to: "<prev-1@desk.example>",
      references: ["<root@desk.example>", "<prev-1@desk.example>"],
    },
  });
  const amParsed = parseProviderInboundEmail(
    "agentmail",
    amRaw,
    {
      "svix-id": "svix_am_1",
      "svix-timestamp": TS,
      "svix-signature": signStandardWebhook(SVIX_SECRET, "svix_am_1", TS, amRaw),
    },
    SVIX_SECRET,
    { nowMs: NOW_MS },
  );
  assert.equal(amParsed.ok, true);
  if (amParsed.ok && amParsed.outcome === "message") {
    assert.equal(amParsed.message.fromAddress, "alice@sender.example");
    assert.equal(amParsed.message.providerThreadId, "am_thr_9");
    assert.equal(amParsed.message.inReplyTo, "<prev-1@desk.example>");
    assert.deepEqual(amParsed.message.references, [
      "<root@desk.example>",
      "<prev-1@desk.example>",
    ]);
  }

  const reRaw = JSON.stringify({
    type: "email.received",
    created_at: new Date(NOW_MS).toISOString(),
    data: {
      email_id: "re_id_9",
      thread_id: "re_thr_9",
      message_id: "<re-9@sender.example>",
      from: "Bob <bob@resend-sender.example>",
      to: ["team@show.example"],
      subject: "Re: Sponsor",
      text: "Count us in",
      headers: [
        { name: "In-Reply-To", value: "<r-0@show.example>" },
        {
          name: "References",
          value: "<r-00@show.example> <r-0@show.example>",
        },
      ],
    },
  });
  const reParsed = parseProviderInboundEmail(
    "resend",
    reRaw,
    {
      "svix-id": "svix_re_1",
      "svix-timestamp": TS,
      "svix-signature": signStandardWebhook(SVIX_SECRET, "svix_re_1", TS, reRaw),
    },
    SVIX_SECRET,
    { nowMs: NOW_MS },
  );
  assert.equal(reParsed.ok, true);
  if (reParsed.ok && reParsed.outcome === "message") {
    assert.equal(reParsed.message.fromAddress, "bob@resend-sender.example");
    assert.equal(reParsed.message.providerThreadId, "re_thr_9");
    assert.equal(reParsed.message.inReplyTo, "<r-0@show.example>");
    assert.deepEqual(reParsed.message.references, [
      "<r-00@show.example>",
      "<r-0@show.example>",
    ]);
  }

  const cfRaw = JSON.stringify({
    providerMessageId: "cf_id_9",
    providerThreadId: "cf_thr_9",
    internetMessageId: "<cf-9@sender.example>",
    inReplyTo: "<cf-0@show.example>",
    references: "<cf-root@show.example> <cf-0@show.example>",
    from: "Carol <carol@cf-sender.example>",
    to: ["team@cf-show.example"],
    subject: "Re: CF Thread",
    text: "Thanks",
    sentAt: new Date(NOW_MS).toISOString(),
  });
  const cfParsed = parseProviderInboundEmail(
    "cloudflare",
    cfRaw,
    {
      "X-OwnEverything-Timestamp": TS,
      "X-OwnEverything-Signature": signTimestampedHmac("v1", CF_SECRET, TS, cfRaw),
    },
    CF_SECRET,
    { nowMs: NOW_MS },
  );
  assert.equal(cfParsed.ok, true);
  if (cfParsed.ok && cfParsed.outcome === "message") {
    assert.equal(cfParsed.message.fromAddress, "carol@cf-sender.example");
    assert.equal(cfParsed.message.providerThreadId, "cf_thr_9");
    assert.equal(cfParsed.message.inReplyTo, "<cf-0@show.example>");
    assert.deepEqual(cfParsed.message.references, [
      "<cf-root@show.example>",
      "<cf-0@show.example>",
    ]);
  }
});

// ============================================================================
// 2. DB Integration Tests — Gmail Idle Cost, Backoff, Lease Recovery, Push
// ============================================================================

test(
  "Gmail idle cadence (>=15m / >=60m with watch), exponential backoff, blocked reply preservation, expired sync lease recovery, nextWakeAt=null, and notifyPush",
  { skip },
  async () => {
    let watchShouldFail = false;
    let watchCalls = 0;
    let syncHistoryId = "100";
    const topic = "projects/oe/topics/gmail-events";
    const watchExpiration = new Date(
      Date.now() + 7 * 24 * 60 * 60 * 1000,
    ).toISOString();

    const gmailAdapter: InboxProvider = {
      async sync() {
        return InboxSyncPage.parse({
          messages: [],
          deletedIds: [],
          complete: true,
          cursor: {
            phase: "history",
            historyId: syncHistoryId,
            pageToken: null,
            baseline: null,
          },
        });
      },
      async send() {
        return { id: "gm_send_noop", threadId: "gthr_noop" };
      },
      async watch() {
        watchCalls += 1;
        if (watchShouldFail) throw new Error("watch RPC failed");
        return { historyId: syncHistoryId, expiration: watchExpiration };
      },
    };

    // 2a. Without watch topic: idle sync >= 15 min
    const fNoWatch = await setupInboxModuleDb({ gmailProvider: gmailAdapter });
    try {
      // No connected mailboxes yet -> nextWakeAt returns null
      assert.equal(
        await fNoWatch.loop.nextWakeAt?.({
          db: fNoWatch.db,
          organizationId: fNoWatch.organizationId,
          ports: fNoWatch.ports,
        }),
        null,
      );

      const mailboxId = await fNoWatch.connectGmailMailbox();
      // Connected with syncRequested=true -> immediate wake
      const immediateWake = await fNoWatch.loop.nextWakeAt?.({
        db: fNoWatch.db,
        organizationId: fNoWatch.organizationId,
        ports: fNoWatch.ports,
      });
      assert.equal(immediateWake?.getTime(), 0);

      // Run sync -> nextSyncAt >= 15 min in future
      const beforeSyncMs = Date.now();
      assert.equal(
        await runInboxOnce(fNoWatch, fNoWatch.organizationId, ENCRYPTION_KEY),
        true,
      );
      const [rowAfterSync] = await fNoWatch.db
        .select()
        .from(mailboxes)
        .where(
          and(
            eq(mailboxes.organizationId, fNoWatch.organizationId),
            eq(mailboxes.id, mailboxId),
          ),
        );
      assert.equal(rowAfterSync?.consecutiveErrors, 0);
      assert.equal(rowAfterSync?.syncRequested, false);
      const nextSyncMs = Date.parse(rowAfterSync!.nextSyncAt);
      assert.ok(
        nextSyncMs - beforeSyncMs >= 15 * 60 * 1000 - 2000,
        `Expected >= 15m idle delay, got ${nextSyncMs - beforeSyncMs}ms`,
      );
      const wakeAfterSync = await fNoWatch.loop.nextWakeAt?.({
        db: fNoWatch.db,
        organizationId: fNoWatch.organizationId,
        ports: fNoWatch.ports,
      });
      assert.equal(wakeAfterSync?.getTime(), nextSyncMs);

      // Blocked reply finish preserves future nextSyncAt & consecutiveErrors
      const blockedClaim = (await fNoWatch.runtime.execute(
        "inbox.worker.claim",
        {},
        fNoWatch.workerPrincipal,
        randomUUID(),
      )) as { claim: null };
      assert.equal(blockedClaim.claim, null);

      const fakeReplyId = randomUUID();
      const fakeThreadId = randomUUID();
      await fNoWatch.db.insert(threads).values({
        organizationId: fNoWatch.organizationId,
        id: fakeThreadId,
        mailboxId,
        providerId: `compose:${fakeThreadId}`,
        subject: "Blocked check",
        snippet: "Body",
        status: "open",
        version: 1,
        updatedAt: new Date().toISOString(),
      });
      await fNoWatch.db.insert(replies).values({
        organizationId: fNoWatch.organizationId,
        id: fakeReplyId,
        mailboxId,
        threadId: fakeThreadId,
        kind: "compose",
        to: "c@example.test",
        subject: "Blocked check",
        body: "Body",
        status: "sending",
        version: 1,
        createdAt: new Date().toISOString(),
      });
      const manualLease = randomUUID();
      await fNoWatch.db
        .update(mailboxes)
        .set({
          leaseToken: manualLease,
          leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
        })
        .where(
          and(
            eq(mailboxes.organizationId, fNoWatch.organizationId),
            eq(mailboxes.id, mailboxId),
          ),
        );
      await fNoWatch.runtime.execute(
        "inbox.worker.finish",
        {
          id: mailboxId,
          leaseToken: manualLease,
          credentialVersion: rowAfterSync!.credentialVersion,
          replyId: fakeReplyId,
          ok: false,
          blocked: true,
        },
        fNoWatch.workerPrincipal,
        randomUUID(),
      );
      const [rowAfterBlocked] = await fNoWatch.db
        .select()
        .from(mailboxes)
        .where(
          and(
            eq(mailboxes.organizationId, fNoWatch.organizationId),
            eq(mailboxes.id, mailboxId),
          ),
        );
      assert.equal(rowAfterBlocked?.nextSyncAt, rowAfterSync?.nextSyncAt);
      assert.equal(rowAfterBlocked?.consecutiveErrors, 0);

      // Exponential backoff via repeated inbox.worker.finish({ ok: false })
      for (const expectedMin of [1, 2, 4]) {
        const leaseToken = randomUUID();
        const beforeErrMs = Date.now();
        await fNoWatch.db
          .update(mailboxes)
          .set({
            leaseToken,
            leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
          })
          .where(
            and(
              eq(mailboxes.organizationId, fNoWatch.organizationId),
              eq(mailboxes.id, mailboxId),
            ),
          );
        await fNoWatch.runtime.execute(
          "inbox.worker.finish",
          {
            id: mailboxId,
            leaseToken,
            credentialVersion: rowAfterSync!.credentialVersion,
            replyId: null,
            ok: false,
          },
          fNoWatch.workerPrincipal,
          randomUUID(),
        );
        const [errRow] = await fNoWatch.db
          .select()
          .from(mailboxes)
          .where(
            and(
              eq(mailboxes.organizationId, fNoWatch.organizationId),
              eq(mailboxes.id, mailboxId),
            ),
          );
        const deltaMs = Date.parse(errRow!.nextSyncAt) - beforeErrMs;
        assert.ok(
          deltaMs >= expectedMin * 60_000 - 2000 &&
            deltaMs <= expectedMin * 60_000 + 5000,
          `Expected ~${expectedMin}m backoff, got ${deltaMs}ms`,
        );
        const errWake = await fNoWatch.loop.nextWakeAt?.({
          db: fNoWatch.db,
          organizationId: fNoWatch.organizationId,
          ports: fNoWatch.ports,
        });
        assert.equal(errWake?.getTime(), Date.parse(errRow!.nextSyncAt));
      }

      // Expired sync lease recovery updates DB and does NOT immediately re-claim in same claim() pass
      const expiredLease = randomUUID();
      await fNoWatch.db
        .update(mailboxes)
        .set({
          leaseToken: expiredLease,
          leaseExpiresAt: new Date(Date.now() - 10_000).toISOString(),
          syncRequested: true,
          nextSyncAt: new Date(Date.now() - 10_000).toISOString(),
        })
        .where(
          and(
            eq(mailboxes.organizationId, fNoWatch.organizationId),
            eq(mailboxes.id, mailboxId),
          ),
        );
      const beforeExpiredClaimMs = Date.now();
      const recoveryClaim = (await fNoWatch.runtime.execute(
        "inbox.worker.claim",
        {},
        fNoWatch.workerPrincipal,
        randomUUID(),
      )) as { claim: unknown };
      assert.equal(
        recoveryClaim.claim,
        null,
        "Expired sync lease must not immediately re-claim in the same claim() pass",
      );
      const [recoveredRow] = await fNoWatch.db
        .select()
        .from(mailboxes)
        .where(
          and(
            eq(mailboxes.organizationId, fNoWatch.organizationId),
            eq(mailboxes.id, mailboxId),
          ),
        );
      assert.equal(recoveredRow?.leaseToken, null);
      assert.equal(recoveredRow?.leaseExpiresAt, null);
      assert.equal(recoveredRow?.syncRequested, false);
      assert.equal(recoveredRow?.consecutiveErrors, 4);
      assert.ok(Date.parse(recoveredRow!.nextSyncAt) > beforeExpiredClaimMs);

      // Push notification: unauthorized actors rejected; older/equal historyId is no-op; newer historyId wakes
      await assert.rejects(
        fNoWatch.runtime.execute(
          "inbox.gmail.notifyPush",
          { emailAddress: "support@example.test", historyId: "101" },
          fNoWatch.owner,
          randomUUID(),
        ),
      );
      await assert.rejects(
        fNoWatch.runtime.execute(
          "inbox.gmail.notifyPush",
          { emailAddress: "support@example.test", historyId: "101" },
          fNoWatch.workerPrincipal,
          randomUUID(),
        ),
        /Inbox push service required/,
      );

      const noopPush = (await fNoWatch.runtime.execute(
        "inbox.gmail.notifyPush",
        { emailAddress: "SUPPORT@example.test", historyId: "100" },
        fNoWatch.pushService,
        randomUUID(),
      )) as { matched: number; triggered: number };
      assert.deepEqual(noopPush, { matched: 1, triggered: 0 });
      const wakeAfterNoop = await fNoWatch.loop.nextWakeAt?.({
        db: fNoWatch.db,
        organizationId: fNoWatch.organizationId,
        ports: fNoWatch.ports,
      });
      assert.ok(wakeAfterNoop && wakeAfterNoop.getTime() > Date.now());

      const validPush = (await fNoWatch.runtime.execute(
        "inbox.gmail.notifyPush",
        { emailAddress: "SUPPORT@example.test", historyId: "105" },
        fNoWatch.pushService,
        randomUUID(),
      )) as { matched: number; triggered: number };
      assert.deepEqual(validPush, { matched: 1, triggered: 1 });
      const [pushedRow] = await fNoWatch.db
        .select()
        .from(mailboxes)
        .where(
          and(
            eq(mailboxes.organizationId, fNoWatch.organizationId),
            eq(mailboxes.id, mailboxId),
          ),
        );
      assert.equal(pushedRow?.syncRequested, true);
      assert.ok(pushedRow?.lastPushAt);
      const wakeAfterPush = await fNoWatch.loop.nextWakeAt?.({
        db: fNoWatch.db,
        organizationId: fNoWatch.organizationId,
        ports: fNoWatch.ports,
      });
      assert.equal(wakeAfterPush?.getTime(), 0);

      // Sync recovery resets consecutiveErrors to 0
      assert.equal(
        await runInboxOnce(fNoWatch, fNoWatch.organizationId, ENCRYPTION_KEY),
        true,
      );
      const [afterRecoverySync] = await fNoWatch.db
        .select()
        .from(mailboxes)
        .where(
          and(
            eq(mailboxes.organizationId, fNoWatch.organizationId),
            eq(mailboxes.id, mailboxId),
          ),
        );
      assert.equal(afterRecoverySync?.consecutiveErrors, 0);

      // Disabled / disconnected mailbox -> nextWakeAt returns null
      const setupBeforeDisable = InboxSetup.parse(
        await fNoWatch.runtime.execute(
          "inbox.setup.get",
          {},
          fNoWatch.owner,
          randomUUID(),
        ),
      ).mailboxes[0]!;
      await fNoWatch.runtime.execute(
        "inbox.mailbox.update",
        {
          id: mailboxId,
          expectedVersion: setupBeforeDisable.version,
          enabled: false,
        },
        fNoWatch.owner,
        randomUUID(),
      );
      assert.equal(
        await fNoWatch.loop.nextWakeAt?.({
          db: fNoWatch.db,
          organizationId: fNoWatch.organizationId,
          ports: fNoWatch.ports,
        }),
        null,
      );
      await fNoWatch.runtime.execute(
        "inbox.mailbox.disconnect",
        { id: mailboxId, expectedVersion: setupBeforeDisable.version + 1 },
        fNoWatch.owner,
        randomUUID(),
      );
      assert.equal(
        await fNoWatch.loop.nextWakeAt?.({
          db: fNoWatch.db,
          organizationId: fNoWatch.organizationId,
          ports: fNoWatch.ports,
        }),
        null,
      );
    } finally {
      await fNoWatch.close();
    }

    // 2b. With watch topic configured: watch renewal -> >= 60m reconcile; watch failure falls back to >=15m without failing sync
    const fWatch = await setupInboxModuleDb({
      gmailProvider: gmailAdapter,
      gmailPubSubTopic: topic,
    });
    try {
      const mailboxId = await fWatch.connectGmailMailbox("watch@example.test");
      watchShouldFail = true;
      const beforeFailWatchMs = Date.now();
      assert.equal(
        await runInboxOnce(fWatch, fWatch.organizationId, ENCRYPTION_KEY, {
          gmailPubSubTopic: topic,
        }),
        true,
      );
      const [rowWatchFailed] = await fWatch.db
        .select()
        .from(mailboxes)
        .where(
          and(
            eq(mailboxes.organizationId, fWatch.organizationId),
            eq(mailboxes.id, mailboxId),
          ),
        );
      assert.equal(rowWatchFailed?.watchExpiration, null);
      assert.equal(rowWatchFailed?.consecutiveErrors, 0);
      const fallbackDelta = Date.parse(rowWatchFailed!.nextSyncAt) - beforeFailWatchMs;
      assert.ok(fallbackDelta >= 15 * 60 * 1000 - 2000 && fallbackDelta < 20 * 60 * 1000);

      watchShouldFail = false;
      await fWatch.runtime.execute(
        "inbox.mailbox.sync",
        { id: mailboxId, expectedVersion: rowWatchFailed!.version },
        fWatch.owner,
        randomUUID(),
      );
      const beforeWatchOkMs = Date.now();
      assert.equal(
        await runInboxOnce(fWatch, fWatch.organizationId, ENCRYPTION_KEY, {
          gmailPubSubTopic: topic,
        }),
        true,
      );
      const [rowWatchOk] = await fWatch.db
        .select()
        .from(mailboxes)
        .where(
          and(
            eq(mailboxes.organizationId, fWatch.organizationId),
            eq(mailboxes.id, mailboxId),
          ),
        );
      assert.equal(rowWatchOk?.watchTopicName, topic);
      assert.equal(rowWatchOk?.watchExpiration, watchExpiration);
      assert.ok(watchCalls >= 2);
      const watchDelta = Date.parse(rowWatchOk!.nextSyncAt) - beforeWatchOkMs;
      assert.ok(
        watchDelta >= 60 * 60 * 1000 - 2000,
        `Expected >= 60m watch reconcile, got ${watchDelta}ms`,
      );
      const watchWake = await fWatch.loop.nextWakeAt?.({
        db: fWatch.db,
        organizationId: fWatch.organizationId,
        ports: fWatch.ports,
      });
      assert.equal(watchWake?.getTime(), Date.parse(rowWatchOk!.nextSyncAt));
    } finally {
      await fWatch.close();
    }
  },
);

// ============================================================================
// 3. DB Integration Tests — inbox.message.compose E2E (Resend, AgentMail, Gmail)
// ============================================================================

test(
  "inbox.message.compose creates compose drafts, enforces symmetric kind guards & fromAddress ownership/preservation, sends across Resend/AgentMail/Gmail without Re: prefix, updates providerId + outbound message, and threads inbound replies",
  { skip },
  async () => {
    const sentResend: OutboundEmail[] = [];
    const sentAgentMail: OutboundEmail[] = [];
    const sentGmail: Array<{
      threadId: string | null;
      subject: string;
      to: string;
      body: string;
      inReplyTo: string | null;
    }> = [];

    const f = await setupInboxModuleDb({
      resendOutbound: {
        provider: "resend",
        async send({ message }) {
          sentResend.push(message);
          return {
            status: "sent",
            providerMessageId: `<re_compose_${sentResend.length}@resend.example>`,
            internetMessageId: `<re_compose_${sentResend.length}@resend.example>`,
            providerThreadId: null,
          };
        },
      },
      agentMailOutbound: {
        provider: "agentmail",
        async send({ message }) {
          sentAgentMail.push(message);
          return {
            status: "sent",
            providerMessageId: `<am_compose_${sentAgentMail.length}@agentmail.example>`,
            internetMessageId: `<am_compose_${sentAgentMail.length}@agentmail.example>`,
            providerThreadId: `am_thr_composed_${sentAgentMail.length}`,
          };
        },
      },
      gmailProvider: {
        async sync() {
          return InboxSyncPage.parse({
            messages: [],
            deletedIds: [],
            complete: true,
            cursor: {
              phase: "history",
              historyId: "500",
              pageToken: null,
              baseline: null,
            },
          });
        },
        async send(input) {
          if (!(await input.authorize())) return null;
          sentGmail.push({
            threadId: input.threadId,
            subject: input.subject,
            to: input.to,
            body: input.body,
            inReplyTo: input.inReplyTo,
          });
          return {
            id: `gm_msg_composed_${sentGmail.length}`,
            threadId: `gm_thr_composed_${sentGmail.length}`,
          };
        },
      },
    });

    try {
      const aliasRuleId = randomUUID();
      const resendBox = InboxResult.parse(
        await f.runtime.execute(
          "inbox.mailbox.configureWebhook",
          {
            name: "Resend Desk",
            provider: "resend",
            email: "team@resend-desk.example",
            webhookSecret: `whsec_${Buffer.alloc(24, 5).toString("base64")}`,
            apiKey: "re_key_compose",
            memberIds: [f.editorId],
            aliases: [
              {
                id: aliasRuleId,
                pattern: "founders@",
                label: "founders",
                priority: 10,
                enabled: true,
              },
            ],
          },
          f.owner,
          randomUUID(),
        ),
      );
      const agentMailBox = InboxResult.parse(
        await f.runtime.execute(
          "inbox.mailbox.configureWebhook",
          {
            name: "AgentMail Desk",
            provider: "agentmail",
            email: "team@am-desk.example",
            providerInboxId: "am_inbox_compose",
            webhookSecret: `whsec_${Buffer.alloc(24, 6).toString("base64")}`,
            apiKey: "am_key_compose",
            memberIds: [f.editorId],
          },
          f.owner,
          randomUUID(),
        ),
      );
      const gmailBoxId = await f.connectGmailMailbox("founder@gmail-desk.example");
      // Initial Gmail sync clears syncRequested
      assert.equal(await runInboxOnce(f, f.organizationId, ENCRYPTION_KEY), true);

      // Viewer cannot compose
      await assert.rejects(
        f.runtime.execute(
          "inbox.message.compose",
          {
            mailboxId: resendBox.id,
            to: "lead@acme.example",
            subject: "Partnership",
            body: "Hello",
          },
          f.viewer,
          randomUUID(),
        ),
        (err: unknown) => err instanceof ActionError && err.code === "FORBIDDEN",
      );

      // Unowned fromAddress is rejected
      await assert.rejects(
        f.runtime.execute(
          "inbox.message.compose",
          {
            mailboxId: resendBox.id,
            to: "lead@acme.example",
            fromAddress: "spoof@evil.example",
            subject: "Partnership",
            body: "Hello",
          },
          f.owner,
          randomUUID(),
        ),
        (err: unknown) =>
          err instanceof ActionError && err.code === "INVALID_INPUT",
      );

      // Create compose draft with owned alias fromAddress
      const composedRe = InboxComposeResult.parse(
        await f.runtime.execute(
          "inbox.message.compose",
          {
            mailboxId: resendBox.id,
            to: "lead@acme.example",
            fromAddress: "Founders+VIP@Resend-Desk.example",
            subject: "Q1 Partnership Proposal",
            body: "Initial draft body",
          },
          f.owner,
          randomUUID(),
        ),
      );

      const detail1 = InboxThreadDetail.parse(
        await f.runtime.execute(
          "inbox.thread.get",
          { id: composedRe.threadId },
          f.owner,
          randomUUID(),
        ),
      );
      assert.equal(detail1.thread.providerId, `compose:${composedRe.threadId}`);
      assert.equal(detail1.thread.subject, "Q1 Partnership Proposal");
      assert.equal(detail1.replies.length, 1);
      assert.equal(detail1.replies[0]?.kind, "compose");
      assert.equal(detail1.replies[0]?.status, "draft");
      assert.equal(
        detail1.replies[0]?.fromAddress,
        "founders+vip@resend-desk.example",
      );
      const [dbComposeReply] = await f.db
        .select()
        .from(replies)
        .where(
          and(
            eq(replies.organizationId, f.organizationId),
            eq(replies.id, composedRe.id),
          ),
        );
      assert.equal(dbComposeReply?.inReplyTo, null);

      // Symmetric kind guard: inbox.reply.save cannot mutate a compose draft
      await assert.rejects(
        f.runtime.execute(
          "inbox.reply.save",
          {
            threadId: composedRe.threadId,
            id: composedRe.id,
            expectedVersion: composedRe.version,
            to: "lead@acme.example",
            body: "Cross-mutate attempt",
          },
          f.owner,
          randomUUID(),
        ),
        (err: unknown) => err instanceof ActionError && err.code === "CONFLICT",
      );

      // Update compose draft omitting fromAddress -> preserves existing fromAddress; expectedVersion mismatch -> CONFLICT
      await assert.rejects(
        f.runtime.execute(
          "inbox.message.compose",
          {
            mailboxId: resendBox.id,
            id: composedRe.id,
            expectedVersion: 99,
            to: "lead@acme.example",
            subject: "Stale update",
            body: "Should fail",
          },
          f.owner,
          randomUUID(),
        ),
        (err: unknown) => err instanceof ActionError && err.code === "CONFLICT",
      );

      const updatedRe = InboxComposeResult.parse(
        await f.runtime.execute(
          "inbox.message.compose",
          {
            mailboxId: resendBox.id,
            id: composedRe.id,
            expectedVersion: composedRe.version,
            to: "lead@acme.example",
            subject: "Q1 Partnership Intro",
            body: "Updated draft body",
          },
          f.owner,
          randomUUID(),
        ),
      );
      const detail2 = InboxThreadDetail.parse(
        await f.runtime.execute(
          "inbox.thread.get",
          { id: composedRe.threadId },
          f.owner,
          randomUUID(),
        ),
      );
      assert.equal(
        detail2.replies[0]?.fromAddress,
        "founders+vip@resend-desk.example",
      );
      assert.equal(detail2.thread.subject, "Q1 Partnership Intro");

      // Explicit fromAddress: null clears it; re-setting restores it
      const clearedFrom = InboxComposeResult.parse(
        await f.runtime.execute(
          "inbox.message.compose",
          {
            mailboxId: resendBox.id,
            id: updatedRe.id,
            expectedVersion: updatedRe.version,
            to: "lead@acme.example",
            fromAddress: null,
            subject: "Q1 Partnership Intro",
            body: "Cleared fromAddress",
          },
          f.owner,
          randomUUID(),
        ),
      );
      const detailCleared = InboxThreadDetail.parse(
        await f.runtime.execute(
          "inbox.thread.get",
          { id: composedRe.threadId },
          f.owner,
          randomUUID(),
        ),
      );
      assert.equal(detailCleared.replies[0]?.fromAddress, null);

      const restoredFrom = InboxComposeResult.parse(
        await f.runtime.execute(
          "inbox.message.compose",
          {
            mailboxId: resendBox.id,
            id: clearedFrom.id,
            expectedVersion: clearedFrom.version,
            to: "lead@acme.example",
            fromAddress: "founders+vip@resend-desk.example",
            subject: "Q1 Partnership Intro",
            body: "Updated draft body",
          },
          f.owner,
          randomUUID(),
        ),
      );

      // Symmetric kind guard: inbox.message.compose cannot mutate a reply draft
      const ingestedForReply = IngestInboxEmailResult.parse(
        await f.runtime.execute(
          "inbox.email.ingest",
          {
            mailboxId: resendBox.id,
            message: {
              provider: "resend",
              providerMessageId: "re_inbound_for_reply",
              providerThreadId: null,
              internetMessageId: "<in-reply-guard@acme.example>",
              inReplyTo: null,
              references: [],
              inbox: "team@resend-desk.example",
              from: "Customer <cust@acme.example>",
              fromAddress: "cust@acme.example",
              to: ["team@resend-desk.example"],
              subject: "Inbound Question",
              text: "Question",
              truncated: false,
              hasAttachments: false,
              sentAt: new Date(NOW_MS).toISOString(),
            },
          },
          f.inboundService,
          randomUUID(),
        ),
      );
      const replyDraft = InboxResult.parse(
        await f.runtime.execute(
          "inbox.reply.save",
          {
            threadId: ingestedForReply.threadId!,
            to: "cust@acme.example",
            body: "Reply draft",
          },
          f.owner,
          randomUUID(),
        ),
      );
      await assert.rejects(
        f.runtime.execute(
          "inbox.message.compose",
          {
            mailboxId: resendBox.id,
            id: replyDraft.id,
            expectedVersion: replyDraft.version,
            to: "cust@acme.example",
            subject: "Cross-mutate reply",
            body: "Should fail",
          },
          f.owner,
          randomUUID(),
        ),
        (err: unknown) => err instanceof ActionError && err.code === "CONFLICT",
      );

      // Approve & send Resend compose draft
      await f.runtime.execute(
        "inbox.reply.approve",
        { id: restoredFrom.id, expectedVersion: restoredFrom.version },
        f.owner,
        randomUUID(),
      );

      // Create, approve & send AgentMail compose draft
      const composedAm = InboxComposeResult.parse(
        await f.runtime.execute(
          "inbox.message.compose",
          {
            mailboxId: agentMailBox.id,
            to: "partner@am.example",
            subject: "AgentMail Outbound Subject",
            body: "Hello from AgentMail compose",
          },
          f.owner,
          randomUUID(),
        ),
      );
      await f.runtime.execute(
        "inbox.reply.approve",
        { id: composedAm.id, expectedVersion: composedAm.version },
        f.owner,
        randomUUID(),
      );

      // Create, approve & send Gmail compose draft
      const composedGm = InboxComposeResult.parse(
        await f.runtime.execute(
          "inbox.message.compose",
          {
            mailboxId: gmailBoxId,
            to: "vip@gmail-client.example",
            subject: "Gmail Outbound Subject",
            body: "Hello from Gmail compose",
          },
          f.owner,
          randomUUID(),
        ),
      );
      await f.runtime.execute(
        "inbox.reply.approve",
        { id: composedGm.id, expectedVersion: composedGm.version },
        f.owner,
        randomUUID(),
      );

      // Drain all 3 queued compose sends via worker loop (uses configured resendOutbound)
      while (
        await f.loop.runOnce({
          db: f.db,
          runtime: f.runtime,
          ports: f.ports,
          organizationId: f.organizationId,
          signal: new AbortController().signal,
        })
      ) {
        // continue until idle
      }

      // Assert no forced Re: prefix and Gmail threadId: null
      assert.equal(sentResend.length, 1);
      assert.equal(sentResend[0]?.subject, "Q1 Partnership Intro");
      assert.equal(sentResend[0]?.from, "founders+vip@resend-desk.example");
      assert.equal(sentResend[0]?.inReplyTo, null);

      assert.equal(sentAgentMail.length, 1);
      assert.equal(sentAgentMail[0]?.subject, "AgentMail Outbound Subject");
      assert.equal(sentAgentMail[0]?.from, "am_inbox_compose");

      assert.equal(sentGmail.length, 1);
      assert.equal(sentGmail[0]?.threadId, null);
      assert.equal(sentGmail[0]?.subject, "Gmail Outbound Subject");
      assert.equal(sentGmail[0]?.inReplyTo, null);

      // Verify threads.providerId updates & outbound inbox_messages inserted
      const reAfterSend = InboxThreadDetail.parse(
        await f.runtime.execute(
          "inbox.thread.get",
          { id: composedRe.threadId },
          f.owner,
          randomUUID(),
        ),
      );
      assert.equal(reAfterSend.mailboxProvider, "resend");
      assert.equal(reAfterSend.replies[0]?.status, "sent");
      assert.equal(reAfterSend.messages.length, 1);
      assert.equal(reAfterSend.messages[0]?.direction, "outbound");
      assert.equal(
        reAfterSend.messages[0]?.internetMessageId,
        "<re_compose_1@resend.example>",
      );
      assert.equal(reAfterSend.messages[0]?.subject, "Q1 Partnership Intro");

      const amAfterSend = InboxThreadDetail.parse(
        await f.runtime.execute(
          "inbox.thread.get",
          { id: composedAm.threadId },
          f.owner,
          randomUUID(),
        ),
      );
      assert.equal(amAfterSend.mailboxProvider, "agentmail");
      assert.equal(amAfterSend.thread.providerId, "am_thr_composed_1");
      assert.equal(amAfterSend.messages.length, 1);
      assert.equal(amAfterSend.messages[0]?.direction, "outbound");
      assert.equal(
        amAfterSend.messages[0]?.internetMessageId,
        "<am_compose_1@agentmail.example>",
      );

      const gmAfterSend = InboxThreadDetail.parse(
        await f.runtime.execute(
          "inbox.thread.get",
          { id: composedGm.threadId },
          f.owner,
          randomUUID(),
        ),
      );
      assert.equal(gmAfterSend.mailboxProvider, "gmail");
      assert.equal(gmAfterSend.thread.providerId, "gm_thr_composed_1");
      assert.equal(gmAfterSend.messages.length, 1);
      assert.equal(gmAfterSend.messages[0]?.direction, "outbound");
      assert.equal(gmAfterSend.messages[0]?.providerId, "gm_msg_composed_1");

      // Customer inbound replies thread into the composed threads:
      // 1) Resend reply via In-Reply-To matching outbound internetMessageId
      const reReplyIn = IngestInboxEmailResult.parse(
        await f.runtime.execute(
          "inbox.email.ingest",
          {
            mailboxId: resendBox.id,
            message: {
              provider: "resend",
              providerMessageId: "re_cust_reply_1",
              providerThreadId: null,
              internetMessageId: "<cust-re-1@acme.example>",
              inReplyTo: "<re_compose_1@resend.example>",
              references: ["<re_compose_1@resend.example>"],
              inbox: "founders+vip@resend-desk.example",
              from: "Lead <lead@acme.example>",
              fromAddress: "lead@acme.example",
              to: ["founders+vip@resend-desk.example"],
              subject: "Re: Q1 Partnership Intro",
              text: "Yes, let us schedule a call.",
              truncated: false,
              hasAttachments: false,
              sentAt: new Date(NOW_MS + 60_000).toISOString(),
            },
          },
          f.inboundService,
          randomUUID(),
        ),
      );
      assert.equal(reReplyIn.outcome, "recorded");
      assert.equal(reReplyIn.threadId, composedRe.threadId);

      // 2) AgentMail reply via providerThreadId matching updated threads.providerId
      const amReplyIn = IngestInboxEmailResult.parse(
        await f.runtime.execute(
          "inbox.email.ingest",
          {
            mailboxId: agentMailBox.id,
            message: {
              provider: "agentmail",
              providerMessageId: "am_cust_reply_1",
              providerThreadId: "am_thr_composed_1",
              internetMessageId: "<cust-am-1@am.example>",
              inReplyTo: null,
              references: [],
              inbox: "am_inbox_compose",
              from: "Partner <partner@am.example>",
              fromAddress: "partner@am.example",
              to: ["team@am-desk.example"],
              subject: "Re: AgentMail Outbound Subject",
              text: "Got it!",
              truncated: false,
              hasAttachments: false,
              sentAt: new Date(NOW_MS + 60_000).toISOString(),
            },
          },
          f.inboundService,
          randomUUID(),
        ),
      );
      assert.equal(amReplyIn.outcome, "recorded");
      assert.equal(amReplyIn.threadId, composedAm.threadId);
    } finally {
      await f.close();
    }
  },
);

// ============================================================================
// 4. DB Integration Tests — Provider-Independent Deduplicated inbox.message.received
// ============================================================================

test(
  "inbox.message.received carries full headers from webhooks & Gmail sync and deduplicates duplicates, page.reset resyncs, outbound SENT mail, and anti-loop addresses",
  { skip },
  async () => {
    let currentPage = InboxSyncPage.parse({
      messages: [
        {
          id: "gm_in_1",
          threadId: "gm_thr_1",
          from: "Alice <Alice@Client.Example>",
          to: "team@gmail-events.example",
          subject: "Re: Contract",
          text: "Signed",
          sentAt: new Date(NOW_MS).toISOString(),
          internetMessageId: "<gm-in-1@client.example>",
          inReplyTo: "<root-contract@gmail-events.example>",
          references: [
            "<root-0@gmail-events.example>",
            "<root-contract@gmail-events.example>",
          ],
          outbound: false,
          hasAttachments: false,
        },
        // Outbound SENT mail -> must NOT emit inbox.message.received
        {
          id: "gm_sent_1",
          threadId: "gm_thr_1",
          from: "Team <team@gmail-events.example>",
          to: "alice@client.example",
          subject: "Contract",
          text: "Attached",
          sentAt: new Date(NOW_MS - 10_000).toISOString(),
          internetMessageId: "<root-contract@gmail-events.example>",
          inReplyTo: null,
          references: [],
          outbound: true,
          hasAttachments: false,
        },
        // Anti-loop inbound from mailbox's own address -> must NOT emit
        {
          id: "gm_self_1",
          threadId: "gm_thr_1",
          from: "team@gmail-events.example",
          to: "other@client.example",
          subject: "Self loop",
          text: "Echo",
          sentAt: new Date(NOW_MS + 1_000).toISOString(),
          internetMessageId: "<gm-self@gmail-events.example>",
          inReplyTo: null,
          references: [],
          outbound: false,
          hasAttachments: false,
        },
        // Anti-loop inbound from active mailbox alias -> must NOT emit
        {
          id: "gm_alias_echo",
          threadId: "gm_thr_1",
          from: "Sales <sales+vip@gmail-events.example>",
          to: "other@client.example",
          subject: "Alias loop",
          text: "Alias echo",
          sentAt: new Date(NOW_MS + 2_000).toISOString(),
          internetMessageId: "<gm-alias@gmail-events.example>",
          inReplyTo: null,
          references: [],
          outbound: false,
          hasAttachments: false,
        },
        // Duplicate ID within the same sync page -> must emit at most once
        {
          id: "gm_in_1",
          threadId: "gm_thr_1",
          from: "Alice <Alice@Client.Example>",
          to: "team@gmail-events.example",
          subject: "Re: Contract",
          text: "Signed",
          sentAt: new Date(NOW_MS).toISOString(),
          internetMessageId: "<gm-in-1@client.example>",
          inReplyTo: "<root-contract@gmail-events.example>",
          references: [
            "<root-0@gmail-events.example>",
            "<root-contract@gmail-events.example>",
          ],
          outbound: false,
          hasAttachments: false,
        },
      ],
      deletedIds: [],
      complete: true,
      cursor: {
        phase: "history",
        historyId: "200",
        pageToken: null,
        baseline: null,
      },
    });

    const f = await setupInboxModuleDb({
      gmailProvider: {
        async sync() {
          return currentPage;
        },
        async send() {
          return { id: "gm_unused" };
        },
      },
    });

    try {
      // 4a. Webhook paths (Resend, AgentMail, Cloudflare) emit rich payload and deduplicate duplicates
      const webhookBox = InboxResult.parse(
        await f.runtime.execute(
          "inbox.mailbox.configureWebhook",
          {
            name: "Events Webhook",
            provider: "cloudflare",
            email: "desk@events.example",
            webhookSecret: "whsec_events",
            aliases: [
              {
                id: randomUUID(),
                pattern: "sales@",
                label: "sales",
                priority: 10,
                enabled: true,
              },
            ],
          },
          f.owner,
          randomUUID(),
        ),
      );
      assert.equal(
        await f.loop.nextWakeAt?.({
          db: f.db,
          organizationId: f.organizationId,
          ports: f.ports,
        }),
        null,
        "Webhook-only mailbox without queued replies must have nextWakeAt === null",
      );

      for (const [provider, msgId, thrId] of [
        ["cloudflare", "cf_ev_1", "cf_thr_1"],
        ["resend", "re_ev_1", "re_thr_1"],
        ["agentmail", "am_ev_1", "am_thr_1"],
      ] as const) {
        const res = IngestInboxEmailResult.parse(
          await f.runtime.execute(
            "inbox.email.ingest",
            {
              mailboxId: webhookBox.id,
              deliveredTo: ["sales+q2@events.example"],
              message: {
                provider,
                providerMessageId: msgId,
                providerThreadId: thrId,
                internetMessageId: `<${msgId}@sender.example>`,
                inReplyTo: `<parent-${msgId}@events.example>`,
                references: [
                  `<root-${msgId}@events.example>`,
                  `<parent-${msgId}@events.example>`,
                ],
                inbox: "sales+q2@events.example",
                from: `Sender <User.${provider}@Partner.Example>`,
                fromAddress: `user.${provider}@partner.example`,
                to: ["desk@events.example"],
                subject: `Subject ${provider}`,
                text: "Hello",
                truncated: false,
                hasAttachments: false,
                sentAt: new Date(NOW_MS).toISOString(),
              },
            },
            f.inboundService,
            randomUUID(),
          ),
        );
        assert.equal(res.outcome, "recorded");
      }
      assert.equal(f.receivedEvents.length, 3);
      assert.deepEqual(
        {
          fromAddress: f.receivedEvents[0]?.fromAddress,
          fromDomain: f.receivedEvents[0]?.fromDomain,
          inReplyTo: f.receivedEvents[0]?.inReplyTo,
          references: f.receivedEvents[0]?.references,
          providerThreadId: f.receivedEvents[0]?.providerThreadId,
          matchedAlias: f.receivedEvents[0]?.matchedAlias,
          routeTag: f.receivedEvents[0]?.routeTag,
        },
        {
          fromAddress: "user.cloudflare@partner.example",
          fromDomain: "partner.example",
          inReplyTo: "<parent-cf_ev_1@events.example>",
          references: [
            "<root-cf_ev_1@events.example>",
            "<parent-cf_ev_1@events.example>",
          ],
          providerThreadId: "cf_thr_1",
          matchedAlias: "sales+q2@events.example",
          routeTag: "sales",
        },
      );

      // Duplicate webhook delivery must emit zero new events
      const dupWebhook = IngestInboxEmailResult.parse(
        await f.runtime.execute(
          "inbox.email.ingest",
          {
            mailboxId: webhookBox.id,
            message: {
              provider: "cloudflare",
              providerMessageId: "cf_ev_1",
              providerThreadId: "cf_thr_1",
              internetMessageId: "<cf_ev_1@sender.example>",
              inReplyTo: "<parent-cf_ev_1@events.example>",
              references: ["<parent-cf_ev_1@events.example>"],
              inbox: "desk@events.example",
              from: "Sender <user.cloudflare@partner.example>",
              fromAddress: "user.cloudflare@partner.example",
              to: ["desk@events.example"],
              subject: "Subject cloudflare",
              text: "Hello",
              truncated: false,
              hasAttachments: false,
              sentAt: new Date(NOW_MS).toISOString(),
            },
          },
          f.inboundService,
          randomUUID(),
        ),
      );
      assert.equal(dupWebhook.outcome, "duplicate");
      assert.equal(f.receivedEvents.length, 3);

      // 4b. Gmail sync emission & deduplication
      f.receivedEvents.length = 0;
      const gmailBoxId = await f.connectGmailMailbox("team@gmail-events.example");
      const mbSetup = InboxSetup.parse(
        await f.runtime.execute("inbox.setup.get", {}, f.owner, randomUUID()),
      ).mailboxes.find((m) => m.id === gmailBoxId)!;
      await f.runtime.execute(
        "inbox.mailbox.updateAliases",
        {
          id: gmailBoxId,
          expectedVersion: mbSetup.version,
          aliases: [
            {
              id: randomUUID(),
              pattern: "sales@",
              label: "sales",
              priority: 10,
              enabled: true,
            },
          ],
        },
        f.owner,
        randomUUID(),
      );

      // Initial 30-day "full" backfill stores historical messages but emits 0 inbox.message.received events
      const savedIncrementalPage = currentPage;
      currentPage = InboxSyncPage.parse({
        messages: [
          {
            id: "gm_hist_1",
            threadId: "gm_thr_hist",
            from: "Past Customer <past@client.example>",
            to: "team@gmail-events.example",
            subject: "Historical thread",
            text: "From 20 days ago",
            sentAt: new Date(NOW_MS - 20 * 86_400_000).toISOString(),
            internetMessageId: "<hist-1@client.example>",
            inReplyTo: null,
            references: [],
            outbound: false,
            hasAttachments: false,
          },
        ],
        deletedIds: [],
        complete: true,
        cursor: {
          phase: "history",
          historyId: "150",
          pageToken: null,
          baseline: null,
        },
      });
      assert.equal(await runInboxOnce(f, f.organizationId, ENCRYPTION_KEY), true);
      assert.equal(
        f.receivedEvents.length,
        0,
        "Initial full 30-day backfill must NOT emit inbox.message.received",
      );
      const [histStored] = await f.db
        .select()
        .from(messages)
        .where(
          and(
            eq(messages.organizationId, f.organizationId),
            eq(messages.mailboxId, gmailBoxId),
            eq(messages.providerId, "gm_hist_1"),
          ),
        );
      assert.ok(histStored, "Historical message must still be persisted");

      // Subsequent incremental history sync emits inbox.message.received for genuinely new inbound mail
      currentPage = savedIncrementalPage;
      await f.runtime.execute(
        "inbox.mailbox.sync",
        {
          id: gmailBoxId,
          expectedVersion: InboxSetup.parse(
            await f.runtime.execute("inbox.setup.get", {}, f.owner, randomUUID()),
          ).mailboxes.find((m) => m.id === gmailBoxId)!.version,
        },
        f.owner,
        randomUUID(),
      );
      assert.equal(await runInboxOnce(f, f.organizationId, ENCRYPTION_KEY), true);
      assert.equal(
        f.receivedEvents.length,
        1,
        "Expected exactly 1 event for gm_in_1 (excluding SENT, self, alias-loop, and duplicate in page)",
      );
      assert.deepEqual(
        {
          fromAddress: f.receivedEvents[0]?.fromAddress,
          fromDomain: f.receivedEvents[0]?.fromDomain,
          inReplyTo: f.receivedEvents[0]?.inReplyTo,
          references: f.receivedEvents[0]?.references,
          providerThreadId: f.receivedEvents[0]?.providerThreadId,
        },
        {
          fromAddress: "alice@client.example",
          fromDomain: "client.example",
          inReplyTo: "<root-contract@gmail-events.example>",
          references: [
            "<root-0@gmail-events.example>",
            "<root-contract@gmail-events.example>",
          ],
          providerThreadId: "gm_thr_1",
        },
      );

      const currentVersion = async () =>
        InboxSetup.parse(
          await f.runtime.execute("inbox.setup.get", {}, f.owner, randomUUID()),
        ).mailboxes.find((m) => m.id === gmailBoxId)!.version;

      // Replay same page -> zero duplicate events
      await f.runtime.execute(
        "inbox.mailbox.sync",
        { id: gmailBoxId, expectedVersion: await currentVersion() },
        f.owner,
        randomUUID(),
      );
      assert.equal(await runInboxOnce(f, f.organizationId, ENCRYPTION_KEY), true);
      assert.equal(f.receivedEvents.length, 1);

      // page.reset: true resync of previously captured message -> zero duplicate events
      currentPage = InboxSyncPage.parse({
        ...currentPage,
        reset: true,
        messages: [currentPage.messages[0]!],
      });
      await f.runtime.execute(
        "inbox.mailbox.sync",
        { id: gmailBoxId, expectedVersion: await currentVersion() },
        f.owner,
        randomUUID(),
      );
      assert.equal(await runInboxOnce(f, f.organizationId, ENCRYPTION_KEY), true);
      assert.equal(
        f.receivedEvents.length,
        1,
        "page.reset resync must not re-emit inbox.message.received for existing messages",
      );

      // Tombstoned deletion -> subsequent sync with same providerId must NOT insert or emit
      currentPage = InboxSyncPage.parse({
        messages: [],
        deletedIds: ["gm_tombstoned_1"],
        complete: true,
        cursor: {
          phase: "history",
          historyId: "201",
          pageToken: null,
          baseline: null,
        },
      });
      await f.runtime.execute(
        "inbox.mailbox.sync",
        { id: gmailBoxId, expectedVersion: await currentVersion() },
        f.owner,
        randomUUID(),
      );
      assert.equal(await runInboxOnce(f, f.organizationId, ENCRYPTION_KEY), true);

      currentPage = InboxSyncPage.parse({
        messages: [
          {
            id: "gm_tombstoned_1",
            threadId: "gm_thr_tomb",
            from: "Deleted <del@client.example>",
            to: "team@gmail-events.example",
            subject: "Deleted",
            text: "Should stay deleted",
            sentAt: new Date(NOW_MS + 5_000).toISOString(),
            internetMessageId: "<tomb@client.example>",
            inReplyTo: null,
            references: [],
            outbound: false,
            hasAttachments: false,
          },
        ],
        deletedIds: [],
        complete: true,
        cursor: {
          phase: "history",
          historyId: "202",
          pageToken: null,
          baseline: null,
        },
      });
      await f.runtime.execute(
        "inbox.mailbox.sync",
        { id: gmailBoxId, expectedVersion: await currentVersion() },
        f.owner,
        randomUUID(),
      );
      assert.equal(await runInboxOnce(f, f.organizationId, ENCRYPTION_KEY), true);
      assert.equal(f.receivedEvents.length, 1);

      const [tombstonedRow] = await f.db
        .select()
        .from(messages)
        .where(
          and(
            eq(messages.organizationId, f.organizationId),
            eq(messages.mailboxId, gmailBoxId),
            eq(messages.providerId, "gm_tombstoned_1"),
          ),
        );
      assert.equal(tombstonedRow, undefined);
    } finally {
      await f.close();
    }
  },
);

// ============================================================================
// 5. Regression Tests — In-Flight Push, Watch State Reset & Non-Runnable Wake
// ============================================================================

test(
  "In-flight push preservation, disconnect/reconnect/reconfigure watch reset, and non-runnable mailbox nextWakeAt suppression",
  { skip },
  async () => {
    let syncHistoryId = "100";
    let watchCalls = 0;
    const topic = "projects/oe/topics/gmail-regression";
    const watchExpiration = new Date(
      Date.now() + 7 * 24 * 60 * 60 * 1000,
    ).toISOString();

    const f = await setupInboxModuleDb({
      gmailPubSubTopic: topic,
      gmailProvider: {
        async sync() {
          return InboxSyncPage.parse({
            messages: [],
            deletedIds: [],
            complete: true,
            cursor: {
              phase: "history",
              historyId: syncHistoryId,
              pageToken: null,
              baseline: null,
            },
          });
        },
        async send() {
          return { id: "gm_unused" };
        },
        async watch() {
          watchCalls += 1;
          return { historyId: syncHistoryId, expiration: watchExpiration };
        },
      },
    });

    try {
      const mailboxId = await f.connectGmailMailbox("push-inflight@example.test");
      assert.equal(
        await runInboxOnce(f, f.organizationId, ENCRYPTION_KEY, {
          gmailPubSubTopic: topic,
        }),
        true,
      );
      assert.equal(watchCalls, 1);

      // 1. High #1: Push landing while sync is in-flight is NOT dropped by inbox.worker.sync
      const { claim: syncClaim } = (await f.runtime.execute(
        "inbox.worker.claim",
        {},
        f.workerPrincipal,
        randomUUID(),
      )) as { claim: { id: string; leaseToken: string; credentialVersion: number; replyId: null } | null };
      // Force immediate claim by requesting sync first if nextSyncAt was in future
      assert.equal(syncClaim, null);

      const mbSetup1 = InboxSetup.parse(
        await f.runtime.execute("inbox.setup.get", {}, f.owner, randomUUID()),
      ).mailboxes[0]!;
      await f.runtime.execute(
        "inbox.mailbox.sync",
        { id: mailboxId, expectedVersion: mbSetup1.version },
        f.owner,
        randomUUID(),
      );
      const claimed1 = (
        (await f.runtime.execute(
          "inbox.worker.claim",
          {},
          f.workerPrincipal,
          randomUUID(),
        )) as {
          claim: {
            id: string;
            leaseToken: string;
            credentialVersion: number;
            replyId: null;
          };
        }
      ).claim;
      assert.ok(claimed1);

      // While sync is in-flight, push 108 arrives!
      const inflightPush = (await f.runtime.execute(
        "inbox.gmail.notifyPush",
        { emailAddress: "push-inflight@example.test", historyId: "108" },
        f.pushService,
        randomUUID(),
      )) as { matched: number; triggered: number };
      assert.deepEqual(inflightPush, { matched: 1, triggered: 1 });

      // Duplicate push 108 while pending is no-op
      const dupInflightPush = (await f.runtime.execute(
        "inbox.gmail.notifyPush",
        { emailAddress: "push-inflight@example.test", historyId: "108" },
        f.pushService,
        randomUUID(),
      )) as { matched: number; triggered: number };
      assert.deepEqual(dupInflightPush, { matched: 1, triggered: 0 });

      // In-flight sync finishes only up to historyId 104 (< 108) -> syncRequested MUST stay true
      await f.runtime.execute(
        "inbox.worker.sync",
        {
          ...claimed1,
          page: InboxSyncPage.parse({
            messages: [],
            deletedIds: [],
            complete: true,
            cursor: {
              phase: "history",
              historyId: "104",
              pageToken: null,
              baseline: null,
            },
          }),
        },
        f.workerPrincipal,
        randomUUID(),
      );
      const [afterBehindSync] = await f.db
        .select()
        .from(mailboxes)
        .where(
          and(
            eq(mailboxes.organizationId, f.organizationId),
            eq(mailboxes.id, mailboxId),
          ),
        );
      assert.equal(afterBehindSync?.syncRequested, true);
      assert.equal(afterBehindSync?.pushedHistoryId, "108");
      const wakePendingPush = await f.loop.nextWakeAt?.({
        db: f.db,
        organizationId: f.organizationId,
        ports: f.ports,
      });
      assert.equal(wakePendingPush?.getTime(), 0);

      // Catch-up sync reaches historyId 108 -> clears syncRequested and pushedHistoryId
      syncHistoryId = "108";
      assert.equal(
        await runInboxOnce(f, f.organizationId, ENCRYPTION_KEY, {
          gmailPubSubTopic: topic,
        }),
        true,
      );
      const [afterCaughtUpSync] = await f.db
        .select()
        .from(mailboxes)
        .where(
          and(
            eq(mailboxes.organizationId, f.organizationId),
            eq(mailboxes.id, mailboxId),
          ),
        );
      assert.equal(afterCaughtUpSync?.syncRequested, false);
      assert.equal(afterCaughtUpSync?.pushedHistoryId, null);

      // Fresh push during in-flight sync preserved across finish({ ok: false }) and expired lease recovery
      await f.runtime.execute(
        "inbox.mailbox.sync",
        { id: mailboxId, expectedVersion: afterCaughtUpSync!.version },
        f.owner,
        randomUUID(),
      );
      const claimed2 = (
        (await f.runtime.execute(
          "inbox.worker.claim",
          {},
          f.workerPrincipal,
          randomUUID(),
        )) as {
          claim: {
            id: string;
            leaseToken: string;
            credentialVersion: number;
            replyId: null;
          };
        }
      ).claim;
      await new Promise((r) => setTimeout(r, 15));
      await f.runtime.execute(
        "inbox.gmail.notifyPush",
        { emailAddress: "push-inflight@example.test", historyId: "112" },
        f.pushService,
        randomUUID(),
      );
      await f.runtime.execute(
        "inbox.worker.finish",
        { ...claimed2, ok: false },
        f.workerPrincipal,
        randomUUID(),
      );
      const [afterFailedWithPush] = await f.db
        .select()
        .from(mailboxes)
        .where(
          and(
            eq(mailboxes.organizationId, f.organizationId),
            eq(mailboxes.id, mailboxId),
          ),
        );
      assert.equal(afterFailedWithPush?.syncRequested, true);
      assert.equal(afterFailedWithPush?.pushedHistoryId, "112");

      // Simulate lease claim + fresh push + expired lease recovery
      const claimed3 = (
        (await f.runtime.execute(
          "inbox.worker.claim",
          {},
          f.workerPrincipal,
          randomUUID(),
        )) as {
          claim: {
            id: string;
            leaseToken: string;
            credentialVersion: number;
            replyId: null;
          };
        }
      ).claim;
      assert.ok(claimed3);
      await new Promise((r) => setTimeout(r, 15));
      await f.runtime.execute(
        "inbox.gmail.notifyPush",
        { emailAddress: "push-inflight@example.test", historyId: "115" },
        f.pushService,
        randomUUID(),
      );
      await f.db
        .update(mailboxes)
        .set({
          leaseExpiresAt: new Date(Date.now() - 10_000).toISOString(),
        })
        .where(
          and(
            eq(mailboxes.organizationId, f.organizationId),
            eq(mailboxes.id, mailboxId),
          ),
        );
      const expiredClaimRes = (await f.runtime.execute(
        "inbox.worker.claim",
        {},
        f.workerPrincipal,
        randomUUID(),
      )) as { claim: null };
      assert.equal(expiredClaimRes.claim, null);
      const [afterExpiredWithPush] = await f.db
        .select()
        .from(mailboxes)
        .where(
          and(
            eq(mailboxes.organizationId, f.organizationId),
            eq(mailboxes.id, mailboxId),
          ),
        );
      assert.equal(afterExpiredWithPush?.syncRequested, true);
      assert.equal(afterExpiredWithPush?.pushedHistoryId, "115");

      // 2. Medium #2: Disconnect clears watchExpiration, watchTopicName, lastPushAt, pushedHistoryId, consecutiveErrors; reconnect re-registers watch
      await f.runtime.execute(
        "inbox.mailbox.disconnect",
        { id: mailboxId, expectedVersion: afterExpiredWithPush!.version },
        f.owner,
        randomUUID(),
      );
      const [afterDisconnect] = await f.db
        .select()
        .from(mailboxes)
        .where(
          and(
            eq(mailboxes.organizationId, f.organizationId),
            eq(mailboxes.id, mailboxId),
          ),
        );
      assert.equal(afterDisconnect?.watchExpiration, null);
      assert.equal(afterDisconnect?.watchTopicName, null);
      assert.equal(afterDisconnect?.lastPushAt, null);
      assert.equal(afterDisconnect?.pushedHistoryId, null);
      assert.equal(afterDisconnect?.consecutiveErrors, 0);

      // Reconnect via OAuth -> clears stale watch state & re-registers watch on next sync
      const oauthStart = (await f.runtime.execute(
        "inbox.oauth.start",
        { id: mailboxId, expectedVersion: afterDisconnect!.version },
        f.owner,
        randomUUID(),
      )) as { url: string };
      const stateId = new URL(oauthStart.url).searchParams.get("state")!;
      await f.runtime.execute(
        "inbox.oauth.consume",
        { id: stateId },
        f.owner,
        randomUUID(),
      );
      await f.runtime.execute(
        "inbox.oauth.complete",
        {
          id: stateId,
          email: "push-inflight@example.test",
          refreshToken: "refresh-token-2",
        },
        {
          organizationId: f.organizationId,
          actor: { kind: "service", id: "inbox.oauth" },
          permissions: ["inbox:run"],
        },
        randomUUID(),
      );
      syncHistoryId = "120";
      assert.equal(
        await runInboxOnce(f, f.organizationId, ENCRYPTION_KEY, {
          gmailPubSubTopic: topic,
        }),
        true,
      );
      assert.equal(watchCalls, 2);

      // Reconfigure as webhook clears watch state & consecutiveErrors too
      const [beforeReconfig] = await f.db
        .select()
        .from(mailboxes)
        .where(
          and(
            eq(mailboxes.organizationId, f.organizationId),
            eq(mailboxes.id, mailboxId),
          ),
        );
      await f.runtime.execute(
        "inbox.mailbox.configureWebhook",
        {
          id: mailboxId,
          expectedVersion: beforeReconfig!.version,
          name: "Converted Webhook",
          provider: "resend",
          email: "push-inflight@example.test",
          webhookSecret: `whsec_${Buffer.alloc(24, 3).toString("base64")}`,
          apiKey: "re_converted",
        },
        f.owner,
        randomUUID(),
      );
      const [afterReconfig] = await f.db
        .select()
        .from(mailboxes)
        .where(
          and(
            eq(mailboxes.organizationId, f.organizationId),
            eq(mailboxes.id, mailboxId),
          ),
        );
      assert.equal(afterReconfig?.watchExpiration, null);
      assert.equal(afterReconfig?.watchTopicName, null);
      assert.equal(afterReconfig?.lastPushAt, null);
      assert.equal(afterReconfig?.pushedHistoryId, null);
      assert.equal(afterReconfig?.consecutiveErrors, 0);

      // 3. Medium #4: Non-runnable mailbox (demoted owner) does NOT spin nextWakeAt every 2s, and claim clears syncRequested + advances nextSyncAt
      const demotedBoxId = await f.connectGmailMailbox("demoted@example.test");
      await f.db.execute(
        sql`update memberships set role = 'viewer' where organization_id = ${f.organizationId} and user_id = ${f.ownerId}`,
      );
      const wakeDemoted = await f.loop.nextWakeAt?.({
        db: f.db,
        organizationId: f.organizationId,
        ports: f.ports,
      });
      assert.equal(
        wakeDemoted,
        null,
        "Non-runnable mailbox with syncRequested=true must not wake worker in a 2s loop",
      );
      const beforeClaimDemotedMs = Date.now();
      const demotedClaim = (await f.runtime.execute(
        "inbox.worker.claim",
        {},
        f.workerPrincipal,
        randomUUID(),
      )) as { claim: null };
      assert.equal(demotedClaim.claim, null);
      const [demotedRow] = await f.db
        .select()
        .from(mailboxes)
        .where(
          and(
            eq(mailboxes.organizationId, f.organizationId),
            eq(mailboxes.id, demotedBoxId),
          ),
        );
      assert.equal(demotedRow?.syncRequested, false);
      assert.ok(Date.parse(demotedRow!.nextSyncAt) > beforeClaimDemotedMs + 60_000);
    } finally {
      await f.close();
    }
  },
);

test(
  "inbox.reply.approve Trust Grant opt-in pins executionAuthorizationId through worker canSend, beforeClaimCheck, and chokepoint",
  { skip },
  async () => {
    const sentResend: OutboundEmail[] = [];
    const resendAdapter: EmailOutbound = {
      provider: "resend",
      async send({ message }) {
        sentResend.push(message);
        return {
          status: "sent",
          providerMessageId: `<re_tg_${sentResend.length}@resend.example>`,
          internetMessageId: `<re_tg_${sentResend.length}@resend.example>`,
          providerThreadId: null,
        };
      },
    };
    const f = await setupInboxModuleDb({
      withWorkspace: true,
      resendOutbound: resendAdapter,
    });
    try {
      const box = InboxResult.parse(
        await f.runtime.execute(
          "inbox.mailbox.configureWebhook",
          {
            name: "TG Resend Box",
            provider: "resend",
            email: "support@tg-inbox.test",
            webhookSecret: SVIX_SECRET,
            apiKey: "re_tg_inbox_key",
          },
          f.owner,
          randomUUID(),
        ),
      );
      const mailboxId = box.id;

      const tokenId = randomUUID();
      await f.db.insert(personalMcpTokens).values({
        organizationId: f.organizationId,
        id: tokenId,
        userId: f.ownerId,
        name: "Inbox Grant AI",
        authMethod: "token",
        secretHash: personalTokenHash(`oe_user_${randomUUID()}`),
      });
      const personalAiP: Principal = {
        organizationId: f.organizationId,
        actor: {
          kind: "user",
          id: f.ownerId,
          personalAi: {
            tokenId,
            name: "Inbox Grant AI",
            authMethod: "token",
          },
        },
        permissions: [...f.owner.permissions],
      };

      const expiresAt = new Date(Date.now() + 29 * 86_400_000).toISOString();
      await f.runtime.execute(
        "workspace.approval.policy.publish",
        {
          expectedRevision: null,
          content: {
            schemaVersion: 2,
            humanConfirmationForAiSends: true,
            fourEyesApproval: false,
            extraChecks: [],
            trustGrants: [
              {
                id: "tg-inbox-approve",
                name: "Auto Inbox Reply Approve",
                enabled: true,
                actor: { kind: "personal_ai", tokenId },
                action: "inbox.reply.approve",
                mode: "auto",
                duration: "30d",
                expiresAt,
                budget: {
                  maxExecutionsPerWindow: 10,
                  windowHours: 24,
                  maxRecipientsPerExecution: 1,
                },
                pinnedScope: {
                  senderIds: [mailboxId],
                },
                createdByUserId: f.ownerId,
              },
            ],
          },
        },
        f.owner,
        randomUUID(),
      );

      // 1. Grant authorizes compose reply -> worker dispatches cleanly.
      const draft1 = InboxComposeResult.parse(
        await f.runtime.execute(
          "inbox.message.compose",
          {
            mailboxId,
            to: "customer1@buyer.test",
            subject: "Order update",
            body: "Your package shipped.",
          },
          f.owner,
          randomUUID(),
        ),
      );
      await f.runtime.execute(
        "inbox.reply.approve",
        { id: draft1.id, expectedVersion: draft1.version },
        personalAiP,
        randomUUID(),
      );
      const [reply1] = await f.db
        .select()
        .from(replies)
        .where(
          and(
            eq(replies.organizationId, f.organizationId),
            eq(replies.id, draft1.id),
          ),
        );
      assert.ok(reply1?.executionAuthorizationId);

      await withDnsResolver(
        {
          resolveTxt: async () => [],
          resolveMx: async () => [{ exchange: "mx.buyer.test", priority: 10 }],
        },
        () =>
          runInboxOnce(
            { runtime: f.runtime, db: f.db, ports: f.ports },
            f.organizationId,
            ENCRYPTION_KEY,
            { resendOutbound: resendAdapter },
          ),
      );
      assert.equal(sentResend.length, 1);
      assert.equal(sentResend[0]?.to, "customer1@buyer.test");

      // 2. Grant authorizes reply2, then Emergency Pause blocks worker before dispatch.
      const draft2 = InboxComposeResult.parse(
        await f.runtime.execute(
          "inbox.message.compose",
          {
            mailboxId,
            to: "customer2@buyer.test",
            subject: "Follow up",
            body: "Checking in.",
          },
          f.owner,
          randomUUID(),
        ),
      );
      await f.runtime.execute(
        "inbox.reply.approve",
        { id: draft2.id, expectedVersion: draft2.version },
        personalAiP,
        randomUUID(),
      );
      await f.runtime.execute(
        "workspace.approval.emergencyPause.set",
        { paused: true },
        f.owner,
        randomUUID(),
      );

      await withDnsResolver(
        {
          resolveTxt: async () => [],
          resolveMx: async () => [{ exchange: "mx.buyer.test", priority: 10 }],
        },
        () =>
          runInboxOnce(
            { runtime: f.runtime, db: f.db, ports: f.ports },
            f.organizationId,
            ENCRYPTION_KEY,
            { resendOutbound: resendAdapter },
          ),
      );
      assert.equal(sentResend.length, 1);
      const [reply2] = await f.db
        .select()
        .from(replies)
        .where(
          and(
            eq(replies.organizationId, f.organizationId),
            eq(replies.id, draft2.id),
          ),
        );
      assert.equal(reply2?.status, "cancelled");
    } finally {
      await f.close();
    }
  },
);

test(
  "inbox.reply.approve veto_window Trust Grant expires through approval-lifecycle worker and dispatches cleanly",
  { skip },
  async () => {
    const sentResend: OutboundEmail[] = [];
    const resendAdapter: EmailOutbound = {
      provider: "resend",
      async send({ message }) {
        sentResend.push(message);
        return {
          status: "sent",
          providerMessageId: `<re_veto_${sentResend.length}@resend.example>`,
          internetMessageId: `<re_veto_${sentResend.length}@resend.example>`,
          providerThreadId: null,
        };
      },
    };
    const f = await setupInboxModuleDb({
      withWorkspace: true,
      resendOutbound: resendAdapter,
    });
    try {
      const box = InboxResult.parse(
        await f.runtime.execute(
          "inbox.mailbox.configureWebhook",
          {
            name: "Veto Resend Box",
            provider: "resend",
            email: "veto@tg-inbox.test",
            webhookSecret: SVIX_SECRET,
            apiKey: "re_veto_inbox_key",
          },
          f.owner,
          randomUUID(),
        ),
      );
      const mailboxId = box.id;

      const tokenId = randomUUID();
      await f.db.insert(personalMcpTokens).values({
        organizationId: f.organizationId,
        id: tokenId,
        userId: f.ownerId,
        name: "Inbox Veto AI",
        authMethod: "token",
        secretHash: personalTokenHash(`oe_user_${randomUUID()}`),
      });
      const personalAiP: Principal = {
        organizationId: f.organizationId,
        actor: {
          kind: "user",
          id: f.ownerId,
          personalAi: {
            tokenId,
            name: "Inbox Veto AI",
            authMethod: "token",
          },
        },
        permissions: [...f.owner.permissions],
      };

      const expiresAt = new Date(Date.now() + 29 * 86_400_000).toISOString();
      await f.runtime.execute(
        "workspace.approval.policy.publish",
        {
          expectedRevision: null,
          content: {
            schemaVersion: 2,
            humanConfirmationForAiSends: true,
            fourEyesApproval: false,
            extraChecks: [],
            trustGrants: [
              {
                id: "tg-inbox-veto-approve",
                name: "Veto Window Inbox Reply Approve",
                enabled: true,
                actor: { kind: "personal_ai", tokenId },
                action: "inbox.reply.approve",
                mode: "veto_window",
                vetoWindowMinutes: 10,
                duration: "30d",
                expiresAt,
                budget: {
                  maxExecutionsPerWindow: 10,
                  windowHours: 24,
                  maxRecipientsPerExecution: 1,
                },
                pinnedScope: {
                  senderIds: [mailboxId],
                },
                createdByUserId: f.ownerId,
              },
            ],
          },
        },
        f.owner,
        randomUUID(),
      );

      const draft = InboxComposeResult.parse(
        await f.runtime.execute(
          "inbox.message.compose",
          {
            mailboxId,
            to: "veto-customer@buyer.test",
            subject: "Order ETA",
            body: "Arriving tomorrow.",
          },
          f.owner,
          randomUUID(),
        ),
      );
      const pending = PendingApprovalOutcome.parse(
        await f.runtime.execute(
          "inbox.reply.approve",
          { id: draft.id, expectedVersion: draft.version },
          personalAiP,
          randomUUID(),
        ),
      );

      const confirmedAt = new Date(Date.now() - 20 * 60_000);
      await f.db.insert(workspaceNotificationDeliveries).values({
        organizationId: f.organizationId,
        id: randomUUID(),
        kind: "approval-veto-window",
        provider: "slack",
        connectionId: randomUUID(),
        subjectId: pending.approvalId,
        subjectVersion: 1,
        recipientId: null,
        address: `C-${pending.approvalId.slice(0, 8)}`,
        status: "sent",
        messageId: `ts-${pending.approvalId.slice(0, 8)}`,
        sentAt: confirmedAt,
        createdAt: confirmedAt,
        updatedAt: confirmedAt,
      });
      await f.db
        .update(workspaceApprovals)
        .set({ vetoExpiresAt: new Date(Date.now() - 5_000) })
        .where(
          and(
            eq(workspaceApprovals.organizationId, f.organizationId),
            eq(workspaceApprovals.id, pending.approvalId),
          ),
        );

      const lifecycle = f.workers
        .list()
        .find((w) => w.id === "approval-lifecycle")!;
      assert.ok(lifecycle, "workspace approval-lifecycle worker must be registered");
      const ran = await lifecycle.runOnce({
        db: f.db,
        runtime: f.runtime,
        ports: f.ports,
        organizationId: f.organizationId,
        signal: new AbortController().signal,
      });
      assert.equal(ran, true);

      const [queuedReply] = await f.db
        .select()
        .from(replies)
        .where(
          and(
            eq(replies.organizationId, f.organizationId),
            eq(replies.id, draft.id),
          ),
        );
      assert.equal(queuedReply?.status, "queued");
      assert.ok(queuedReply?.executionAuthorizationId);

      await withDnsResolver(
        {
          resolveTxt: async () => [],
          resolveMx: async () => [{ exchange: "mx.buyer.test", priority: 10 }],
        },
        () =>
          runInboxOnce(
            { runtime: f.runtime, db: f.db, ports: f.ports },
            f.organizationId,
            ENCRYPTION_KEY,
            { resendOutbound: resendAdapter },
          ),
      );
      assert.equal(sentResend.length, 1);
      assert.equal(sentResend[0]?.to, "veto-customer@buyer.test");
    } finally {
      await f.close();
    }
  },
);
