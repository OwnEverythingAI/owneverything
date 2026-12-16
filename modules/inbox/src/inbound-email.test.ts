import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import {
  EmailOutboundPort,
  InboundEmail,
  InboxResult,
  InboxSetup,
  InboxThreadDetail,
  IngestInboxEmailResult,
  PLUGIN_API_VERSION,
  type EmailOutbound,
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
  setWorkspaceAppEnabled,
  signStandardWebhook,
  signTimestampedHmac,
  type Principal,
  type ServerPlugin,
} from "@owneverything/core";
import { createInboxServerPlugin } from "./server.ts";
import { parseProviderInboundEmail } from "./inbound-email.ts";
import { createResendEmailOutbound } from "./resend.ts";
import { mailboxes } from "./schema.ts";

const DATABASE_URL = process.env["DATABASE_URL"];
const skip = !DATABASE_URL && "DATABASE_URL not set";
const ENCRYPTION_KEY = Buffer.alloc(32, 9).toString("base64");

const SVIX_SECRET = `whsec_${Buffer.from("0123456789abcdef0123456789abcdef").toString("base64")}`;
const CF_SECRET = "cf-shared-secret-key";
const NOW_MS = 1_793_404_800_000;
const TS = String(Math.floor(NOW_MS / 1000));

test("parseProviderInboundEmail verifies AgentMail Svix signature over exact raw bytes before JSON parse", () => {
  const raw = JSON.stringify({
    event_type: "message.received",
    event_id: "evt_1",
    message: {
      inbox_id: "support@agentmail.example",
      thread_id: "thr_1",
      message_id: "<msg-1@agentmail.example>",
      timestamp: new Date(NOW_MS).toISOString(),
      from: "Customer <customer@example.com>",
      to: ["sponsors@example.com"],
      cc: ["hosts@example.com"],
      subject: "Sponsorship inquiry",
      text: "Hello team",
      headers: { "Delivered-To": "sponsors+vip@example.com" },
    },
  });
  const sig = signStandardWebhook(SVIX_SECRET, "msg_1", TS, raw);
  const ok = parseProviderInboundEmail(
    "agentmail",
    raw,
    {
      "svix-id": "msg_1",
      "svix-timestamp": TS,
      "svix-signature": sig,
    },
    SVIX_SECRET,
    { nowMs: NOW_MS },
  );
  assert.equal(ok.ok, true);
  if (ok.ok && ok.outcome === "message") {
    assert.equal(ok.message.provider, "agentmail");
    assert.equal(ok.message.fromAddress, "customer@example.com");
    assert.deepEqual(ok.deliveredTo, ["sponsors+vip@example.com"]);
    assert.deepEqual(ok.cc, ["hosts@example.com"]);
  }

  // Tampered bytes or malformed JSON with bad signature must fail signature check before parsing.
  const bad = parseProviderInboundEmail(
    "agentmail",
    "{not-json",
    {
      "svix-id": "msg_1",
      "svix-timestamp": TS,
      "svix-signature": sig,
    },
    SVIX_SECRET,
    { nowMs: NOW_MS },
  );
  assert.deepEqual(bad, { ok: false, reason: "invalid_signature" });
});

test("parseProviderInboundEmail accepts live AgentMail payloads with string from_ and null optional fields", () => {
  // Live AgentMail `message.received` payloads include both `from` and `from_`
  // as strings (as well as extra metadata fields like authentication_results
  // and thread).
  const liveRaw = JSON.stringify({
    type: "event",
    event_type: "message.received",
    event_id: "0c3e0a3e79555ffd3d4e846ccfb69cbc",
    message: {
      inbox_id: "owner@example.com",
      thread_id: "3258dc19-fe1e-4c29-a921-85fa35c63003",
      message_id: "<reply-1@mail.example.com>",
      timestamp: "2026-12-16T10:09:34.000Z",
      created_at: "2026-12-16T10:09:47.866Z",
      updated_at: "2026-12-16T10:09:47.866Z",
      from: "Sender Name <sender@example.org>",
      from_: "Sender Name <sender@example.org>",
      to: ["Owner <owner@example.com>"],
      cc: ["team@example.org"],
      subject: "Re: Hello",
      text: "Thanks for reaching out!",
      preview: "Thanks for reaching out!",
      in_reply_to: "<orig-1@email.example.com>",
      references: ["<orig-1@email.example.com>"],
      headers: {
        "In-Reply-To": "<orig-1@email.example.com>",
        References: "<orig-1@email.example.com>",
      },
      labels: ["received", "unread"],
    },
    thread: { thread_id: "3258dc19-fe1e-4c29-a921-85fa35c63003" },
  });
  const liveSig = signStandardWebhook(SVIX_SECRET, "msg_live", TS, liveRaw);
  const live = parseProviderInboundEmail(
    "agentmail",
    liveRaw,
    {
      "svix-id": "msg_live",
      "svix-timestamp": TS,
      "svix-signature": liveSig,
    },
    SVIX_SECRET,
    { nowMs: NOW_MS },
  );
  assert.equal(live.ok, true);
  assert.ok(live.ok && live.outcome === "message");
  assert.equal(live.message.from, "Sender Name <sender@example.org>");
  assert.equal(live.message.fromAddress, "sender@example.org");
  assert.equal(live.message.inReplyTo, "<orig-1@email.example.com>");
  assert.deepEqual(live.message.references, ["<orig-1@email.example.com>"]);
  assert.equal(live.message.truncated, false);

  // Explicit nulls for optional fields and `from_` alone as string or array.
  for (const fromVariant of [
    { from_: "Solo <solo@example.org>" },
    { from_: ["List <list@example.org>"] },
  ]) {
    const nullishRaw = JSON.stringify({
      event_type: "message.received",
      event_id: "evt_nullish",
      message: {
        inbox_id: "owner@example.com",
        thread_id: "thr_nullish",
        message_id: "<nullish-1@mail.example.com>",
        timestamp: "2026-12-16T10:09:34.000Z",
        from: null,
        ...fromVariant,
        to: null,
        cc: null,
        delivered_to: null,
        subject: null,
        text: null,
        preview: "Fallback preview",
        in_reply_to: null,
        references: null,
        attachments: null,
        body_url: null,
      },
    });
    const nullishSig = signStandardWebhook(SVIX_SECRET, "msg_n", TS, nullishRaw);
    const parsed = parseProviderInboundEmail(
      "agentmail",
      nullishRaw,
      {
        "svix-id": "msg_n",
        "svix-timestamp": TS,
        "svix-signature": nullishSig,
      },
      SVIX_SECRET,
      { nowMs: NOW_MS },
    );
    assert.equal(parsed.ok, true);
    assert.ok(parsed.ok && parsed.outcome === "message");
    assert.equal(parsed.message.text, "Fallback preview");
    assert.equal(parsed.message.truncated, true);
    assert.equal(parsed.message.inReplyTo, null);
    assert.deepEqual(parsed.message.references, []);
  }

  // Malformed payload reports sanitized issue paths/codes without values.
  const invalidRaw = JSON.stringify({
    event_type: "message.received",
    message: { inbox_id: "owner@example.com" },
  });
  const invalidSig = signStandardWebhook(SVIX_SECRET, "msg_bad", TS, invalidRaw);
  const invalid = parseProviderInboundEmail(
    "agentmail",
    invalidRaw,
    {
      "svix-id": "msg_bad",
      "svix-timestamp": TS,
      "svix-signature": invalidSig,
    },
    SVIX_SECRET,
    { nowMs: NOW_MS },
  );
  assert.equal(invalid.ok, false);
  assert.ok(!invalid.ok && invalid.reason === "invalid_payload");
  assert.ok(
    invalid.issues?.some((issue) => issue.path === "thread_id"),
    "expected thread_id in validation issues",
  );
});

test("parseProviderInboundEmail handles blank fallbacks, recipient merging/capping, Resend received_for, and Cloudflare nulls", () => {
  // 1. Blank `from` falls back to `from_`; blank `text` falls back to `preview` with `truncated: true`;
  //    string `to`/`references` normalize cleanly; 60 repeated Cc addresses in body + headers dedup and cap at 100.
  const manyCc = Array.from({ length: 60 }, (_, idx) => `cc${idx}@example.org`);
  const extraCc = Array.from({ length: 60 }, (_, idx) => `extra${idx}@example.org`);
  const amRaw = JSON.stringify({
    event_type: "message.received",
    event_id: "evt_blank_and_cc",
    message: {
      inbox_id: "owner@example.com",
      thread_id: "thr_cc",
      message_id: "<msg-cc@mail.example.com>",
      timestamp: "2026-12-16T10:09:34.000Z",
      from: "   ",
      from_: "Real Sender <real@example.org>",
      to: "Owner <owner@example.com>",
      cc: manyCc,
      text: "  ",
      preview: "Preview when text is blank",
      references: "<ref1@example.com> <ref2@example.com>",
      headers: {
        Cc: [...manyCc, ...extraCc].join(", "),
      },
    },
  });
  const amSig = signStandardWebhook(SVIX_SECRET, "msg_cc", TS, amRaw);
  const am = parseProviderInboundEmail(
    "agentmail",
    amRaw,
    { "svix-id": "msg_cc", "svix-timestamp": TS, "svix-signature": amSig },
    SVIX_SECRET,
    { nowMs: NOW_MS },
  );
  assert.ok(am.ok && am.outcome === "message");
  assert.equal(am.message.from, "Real Sender <real@example.org>");
  assert.equal(am.message.fromAddress, "real@example.org");
  assert.equal(am.message.text, "Preview when text is blank");
  assert.equal(am.message.truncated, true);
  assert.deepEqual(am.message.to, ["Owner <owner@example.com>"]);
  assert.deepEqual(am.message.references, [
    "<ref1@example.com>",
    "<ref2@example.com>",
  ]);
  assert.equal(am.cc.length, 100);
  assert.equal(new Set(am.cc.map((a) => a.toLowerCase())).size, 100);

  // 2. Resend with empty `to`, populated `received_for`, and explicit null optional fields.
  const reRaw = JSON.stringify({
    type: "email.received",
    created_at: "2026-12-16T10:09:34.000Z",
    data: {
      email_id: "re_forwarded_1",
      from: "Sender <sender@example.org>",
      to: [],
      received_for: ["forwarded@example.com"],
      cc: null,
      delivered_to: null,
      subject: null,
      text: null,
      in_reply_to: null,
      references: null,
      attachments: null,
    },
  });
  const reSig = signStandardWebhook(SVIX_SECRET, "msg_re_rf", TS, reRaw);
  const re = parseProviderInboundEmail(
    "resend",
    reRaw,
    { "svix-id": "msg_re_rf", "svix-timestamp": TS, "svix-signature": reSig },
    SVIX_SECRET,
    { nowMs: NOW_MS },
  );
  assert.ok(re.ok && re.outcome === "message");
  assert.equal(re.message.inbox, "forwarded@example.com");
  assert.deepEqual(re.deliveredTo, ["forwarded@example.com"]);
  assert.equal(re.message.truncated, true);

  // 2b. Resend with BOTH `to` and a different `received_for` preserves `to` as `inbox`
  //     while keeping `received_for` in `deliveredTo` for alias routing.
  const reBothRaw = JSON.stringify({
    type: "email.received",
    created_at: "2026-12-16T10:09:34.000Z",
    data: {
      email_id: "re_forwarded_both",
      from: "Sender <sender@example.org>",
      to: ["inbox@example.com"],
      received_for: ["forwarded@example.com"],
      text: "Forwarded body",
    },
  });
  const reBothSig = signStandardWebhook(SVIX_SECRET, "msg_re_both", TS, reBothRaw);
  const reBoth = parseProviderInboundEmail(
    "resend",
    reBothRaw,
    {
      "svix-id": "msg_re_both",
      "svix-timestamp": TS,
      "svix-signature": reBothSig,
    },
    SVIX_SECRET,
    { nowMs: NOW_MS },
  );
  assert.ok(reBoth.ok && reBoth.outcome === "message");
  assert.equal(reBoth.message.inbox, "inbox@example.com");
  assert.deepEqual(reBoth.deliveredTo, ["forwarded@example.com"]);

  // 3. Cloudflare with explicit null optional fields (`references`, `subject`, `text`, `attachments`).
  const cfRaw = JSON.stringify({
    messageId: "<cf-null@example.org>",
    from: "Sender <sender@example.org>",
    rcptTo: "team@example.com",
    to: null,
    cc: null,
    subject: null,
    text: null,
    inReplyTo: null,
    references: null,
    attachments: null,
    hasAttachments: null,
  });
  const cfSig = signTimestampedHmac("v1", CF_SECRET, TS, cfRaw);
  const cf = parseProviderInboundEmail(
    "cloudflare",
    cfRaw,
    {
      "x-owneverything-timestamp": TS,
      "x-owneverything-signature": cfSig,
    },
    CF_SECRET,
    { nowMs: NOW_MS },
  );
  assert.ok(cf.ok && cf.outcome === "message");
  assert.equal(cf.message.inbox, "team@example.com");
  assert.equal(cf.message.subject, "");
  assert.equal(cf.message.text, "");
  assert.equal(cf.message.truncated, true);
  assert.deepEqual(cf.message.references, []);
});

test("parseProviderInboundEmail normalizes Resend email.received and ignores non-inbound events", () => {
  const raw = JSON.stringify({
    type: "email.received",
    created_at: new Date(NOW_MS).toISOString(),
    data: {
      email_id: "re_msg_1",
      from: "Host <host@example.com>",
      to: ["hosts@example.com"],
      subject: "Podcast booking",
      text: "Confirmed for Tuesday",
      message_id: "<re-1@resend.example>",
      headers: [{ name: "In-Reply-To", value: "<root@example.com>" }],
    },
  });
  const sig = signStandardWebhook(SVIX_SECRET, "msg_re_1", TS, raw);
  const parsed = parseProviderInboundEmail(
    "resend",
    raw,
    {
      "svix-id": "msg_re_1",
      "svix-timestamp": TS,
      "svix-signature": sig,
    },
    SVIX_SECRET,
    { nowMs: NOW_MS },
  );
  assert.equal(parsed.ok, true);
  if (parsed.ok && parsed.outcome === "message") {
    assert.equal(parsed.message.provider, "resend");
    assert.equal(parsed.message.providerMessageId, "re_msg_1");
    assert.equal(parsed.message.inReplyTo, "<root@example.com>");
  }

  const ignoredRaw = JSON.stringify({ type: "email.delivered", data: {} });
  const ignoredSig = signStandardWebhook(SVIX_SECRET, "msg_re_2", TS, ignoredRaw);
  const ignored = parseProviderInboundEmail(
    "resend",
    ignoredRaw,
    {
      "svix-id": "msg_re_2",
      "svix-timestamp": TS,
      "svix-signature": ignoredSig,
    },
    SVIX_SECRET,
    { nowMs: NOW_MS },
  );
  assert.deepEqual(ignored, { ok: true, outcome: "ignored", reason: "event_type" });
});

test("parseProviderInboundEmail verifies Cloudflare v1 timestamped HMAC and normalizes envelope recipient", () => {
  const raw = JSON.stringify({
    providerMessageId: "cf_msg_1",
    internetMessageId: "<cf-1@example.com>",
    from: "Sponsor <sponsor@brand.example>",
    to: ["team@example.com"],
    deliveredTo: "sponsors+2026@example.com",
    subject: "Renewal",
    text: "Let us renew",
    sentAt: new Date(NOW_MS).toISOString(),
  });
  const sig = signTimestampedHmac("v1", CF_SECRET, TS, raw);
  const parsed = parseProviderInboundEmail(
    "cloudflare",
    raw,
    {
      "X-OwnEverything-Timestamp": TS,
      "X-OwnEverything-Signature": sig,
    },
    CF_SECRET,
    { nowMs: NOW_MS },
  );
  assert.equal(parsed.ok, true);
  if (parsed.ok && parsed.outcome === "message") {
    assert.equal(parsed.message.provider, "cloudflare");
    assert.deepEqual(parsed.deliveredTo, ["sponsors+2026@example.com"]);
    assert.equal(parsed.message.inbox, "sponsors+2026@example.com");
  }

  const stale = parseProviderInboundEmail(
    "cloudflare",
    raw,
    {
      "X-OwnEverything-Timestamp": TS,
      "X-OwnEverything-Signature": sig,
    },
    CF_SECRET,
    { nowMs: NOW_MS + 400_000 },
  );
  assert.deepEqual(stale, { ok: false, reason: "invalid_signature" });
});

test("createResendEmailOutbound sends with Idempotency-Key and sanitizes failures", async () => {
  let seenAuth = "";
  let seenIdempotency = "";
  let seenFrom = "";
  const adapter = createResendEmailOutbound({
    fetch: async (input, init) => {
      assert.equal(String(input), "https://api.resend.com/emails");
      const headers = new Headers(init?.headers);
      seenAuth = headers.get("authorization") ?? "";
      seenIdempotency = headers.get("idempotency-key") ?? "";
      const body = JSON.parse(String(init?.body)) as { from: string };
      seenFrom = body.from;
      return Response.json({ id: "re_sent_123" });
    },
  });

  const sent = await adapter.send({
    credentials: { apiKey: "re_secret_key" },
    message: {
      from: "sponsors@example.com",
      to: "sponsor@brand.example",
      subject: "Re: Renewal",
      text: "Approved",
      inReplyTo: "<cf-1@example.com>",
      references: [],
      replyToProviderMessageId: null,
      idempotencyKey: "reply:1:v1",
    },
  });
  assert.equal(sent.status, "sent");
  if (sent.status === "sent") {
    assert.equal(sent.providerMessageId, "re_sent_123");
  }
  assert.equal(seenAuth, "Bearer re_secret_key");
  assert.equal(seenIdempotency, "reply:1:v1");
  assert.equal(seenFrom, "sponsors@example.com");

  const rejectedAdapter = createResendEmailOutbound({
    fetch: async () => new Response("bad key", { status: 401 }),
  });
  const rejected = await rejectedAdapter.send({
    credentials: { apiKey: "re_bad_key" },
    message: {
      from: "sponsors@example.com",
      to: "sponsor@brand.example",
      subject: "Re: Renewal",
      text: "Approved",
      inReplyTo: null,
      references: [],
      replyToProviderMessageId: null,
      idempotencyKey: "reply:2:v1",
    },
  });
  assert.deepEqual(rejected, { status: "rejected", code: "unauthorized" });

  const failingAdapter = createResendEmailOutbound({
    fetch: async () => new Response("secret-upstream-detail", { status: 503 }),
  });
  await assert.rejects(
    failingAdapter.send({
      credentials: { apiKey: "re_secret_key" },
      message: {
        from: "sponsors@example.com",
        to: "sponsor@brand.example",
        subject: "Re: Renewal",
        text: "Approved",
        inReplyTo: null,
        references: [],
        replyToProviderMessageId: null,
        idempotencyKey: "reply:3:v1",
      },
    }),
    (err: unknown) =>
      err instanceof Error &&
      err.message === "Resend send failed (provider_unavailable)" &&
      !err.message.includes("secret-upstream-detail") &&
      !err.message.includes("re_secret_key"),
  );
});

async function setupInboxDb(options: {
  resendOutbound?: EmailOutbound;
  agentMailOutbound?: EmailOutbound;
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
      ...(options.resendOutbound ? { resendOutbound: options.resendOutbound } : {}),
    });
    await inboxPlugin.migrate?.(connection.db);

    const list: ServerPlugin[] = [inboxPlugin];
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
    for (const [id, role] of [
      [ownerId, "owner"],
      [editorId, "editor"],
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
    const inboundService: Principal = {
      organizationId,
      actor: { kind: "service", id: "inbox.inbound" },
      permissions: ["inbox:run"],
    };
    const loop = workers.list().find((l) => l.plugin === "inbox" && l.id === "mailbox-sync")!;
    const publishedEvents: Array<{ type: string; payload: unknown }> = [];
    bus.subscribe("inbox.message.received", async (env) => {
      publishedEvents.push({ type: env.type, payload: env.payload });
    });
    bus.subscribe("inbox.alias.routed", async (env) => {
      publishedEvents.push({ type: env.type, payload: env.payload });
    });

    return {
      db: connection.db,
      runtime,
      ports,
      loop,
      organizationId,
      owner,
      editorId,
      inboundService,
      publishedEvents,
      close: () => connection.close(),
    };
  } catch (err) {
    await connection.close();
    throw err;
  }
}

test(
  "Webhook mailbox configuration, alias routing, inbound dedup/threading/anti-loop, and Resend/AgentMail worker dispatch",
  { skip },
  async () => {
    const sentViaResend: OutboundEmail[] = [];
    const sentViaAgentMail: OutboundEmail[] = [];

    const f = await setupInboxDb({
      resendOutbound: {
        provider: "resend",
        async send({ message }) {
          sentViaResend.push(message);
          return {
            status: "sent",
            providerMessageId: `re_${sentViaResend.length}`,
            internetMessageId: null,
            providerThreadId: null,
          };
        },
      },
      agentMailOutbound: {
        provider: "agentmail",
        async send({ message }) {
          sentViaAgentMail.push(message);
          return {
            status: "sent",
            providerMessageId: `<am_${sentViaAgentMail.length}@agentmail.example>`,
            internetMessageId: `<am_${sentViaAgentMail.length}@agentmail.example>`,
            providerThreadId: "thr_am_1",
          };
        },
      },
    });

    try {
      // Worker readiness is true even with NO Gmail InboxProviderPort registered.
      assert.deepEqual(f.loop.readiness?.({ ports: f.ports }), { ready: true });

      const ruleSponsorsId = randomUUID();
      const ruleHostsId = randomUUID();

      // Enforce OWNEVERYTHING_MAX_MAILBOX_ALIASES cap.
      const prevCap = process.env["OWNEVERYTHING_MAX_MAILBOX_ALIASES"];
      process.env["OWNEVERYTHING_MAX_MAILBOX_ALIASES"] = "1";
      try {
        await assert.rejects(
          f.runtime.execute(
            "inbox.mailbox.configureWebhook",
            {
              name: "Podcast",
              provider: "cloudflare",
              outboundProvider: "resend",
              email: "team@podcast.example",
              webhookSecret: "cf-secret-1",
              apiKey: "re_key_1",
              memberIds: [f.editorId],
              aliases: [
                {
                  id: ruleSponsorsId,
                  pattern: "sponsors@",
                  label: "sponsors",
                  assigneeId: f.editorId,
                  initialStatus: "open",
                  priority: 10,
                  enabled: true,
                },
                {
                  id: ruleHostsId,
                  pattern: "hosts@podcast.example",
                  label: "hosts",
                  priority: 20,
                  enabled: true,
                },
              ],
            },
            f.owner,
            randomUUID(),
          ),
          (err: unknown) =>
            err instanceof ActionError &&
            err.code === "FORBIDDEN" &&
            /Maximum mailbox aliases limit/.test(err.message),
        );
      } finally {
        if (prevCap === undefined) delete process.env["OWNEVERYTHING_MAX_MAILBOX_ALIASES"];
        else process.env["OWNEVERYTHING_MAX_MAILBOX_ALIASES"] = prevCap;
      }

      // Configure Cloudflare inbound + Resend outbound mailbox with 2 alias rules.
      const created = InboxResult.parse(
        await f.runtime.execute(
          "inbox.mailbox.configureWebhook",
          {
            name: "Podcast",
            provider: "cloudflare",
            outboundProvider: "resend",
            email: "team@podcast.example",
            webhookSecret: "cf-secret-1",
            apiKey: "re_key_1",
            memberIds: [f.editorId],
            aliases: [
              {
                id: ruleSponsorsId,
                pattern: "sponsors@",
                label: "sponsors",
                assigneeId: f.editorId,
                initialStatus: "waiting",
                priority: 10,
                enabled: true,
              },
              {
                id: ruleHostsId,
                pattern: "hosts@podcast.example",
                label: "hosts",
                priority: 20,
                enabled: true,
              },
            ],
          },
          f.owner,
          randomUUID(),
        ),
      );

      // Setup never exposes encrypted secrets.
      const setup = InboxSetup.parse(
        await f.runtime.execute("inbox.setup.get", {}, f.owner, randomUUID()),
      );
      const serialized = JSON.stringify(setup);
      assert.ok(!serialized.includes("cf-secret-1"));
      assert.ok(!serialized.includes("re_key_1"));
      const mb = setup.mailboxes.find((m) => m.id === created.id)!;
      assert.equal(mb.provider, "cloudflare");
      assert.equal(mb.outboundProvider, "resend");
      assert.equal(mb.hasWebhookSecret, true);
      assert.equal(mb.hasApiKey, true);
      assert.equal(mb.connected, true);
      assert.equal(mb.aliases.length, 2);

      // Idle webhook mailbox has nextWakeAt === null (no polling).
      assert.equal(
        await f.loop.nextWakeAt?.({
          db: f.db,
          organizationId: f.organizationId,
          ports: f.ports,
        }),
        null,
      );

      // Unauthorized caller cannot invoke inbox.email.ingest (neither user nor wrong service id).
      const sampleInboundPayload = {
        mailboxId: mb.id,
        message: InboundEmail.parse({
          provider: "cloudflare",
          providerMessageId: "cf-unauth",
          providerThreadId: null,
          internetMessageId: null,
          inReplyTo: null,
          references: [],
          inbox: "sponsors@podcast.example",
          from: "a@b.example",
          fromAddress: "a@b.example",
          to: ["sponsors@podcast.example"],
          subject: "Test",
          text: "Hi",
          truncated: false,
          hasAttachments: false,
          sentAt: "2026-12-01T10:00:00.000Z",
        }),
      };
      await assert.rejects(
        f.runtime.execute("inbox.email.ingest", sampleInboundPayload, f.owner, randomUUID()),
        /Missing permission: inbox:run/,
      );
      await assert.rejects(
        f.runtime.execute(
          "inbox.email.ingest",
          sampleInboundPayload,
          {
            organizationId: f.organizationId,
            actor: { kind: "service", id: "inbox.worker" },
            permissions: ["inbox:run"],
          },
          randomUUID(),
        ),
        /Inbox inbound service required/,
      );

      // Anti-loop guard ignores mail sent from mailbox's own address or active alias.
      const echoed = IngestInboxEmailResult.parse(
        await f.runtime.execute(
          "inbox.email.ingest",
          {
            mailboxId: mb.id,
            message: {
              provider: "cloudflare",
              providerMessageId: "cf-echo-1",
              providerThreadId: null,
              internetMessageId: "<echo@podcast.example>",
              inReplyTo: null,
              references: [],
              inbox: "team@podcast.example",
              from: "sponsors@podcast.example",
              fromAddress: "sponsors@podcast.example",
              to: ["customer@brand.example"],
              subject: "Outbound echo",
              text: "Echo",
              truncated: false,
              hasAttachments: false,
              sentAt: "2026-12-01T10:00:00.000Z",
            },
          },
          f.inboundService,
          randomUUID(),
        ),
      );
      assert.equal(echoed.outcome, "ignored");

      // Ingest inbound email matching `sponsors@` rule -> creates thread with matchedAlias + routeTag + assigneeId + status.
      const first = IngestInboxEmailResult.parse(
        await f.runtime.execute(
          "inbox.email.ingest",
          {
            mailboxId: mb.id,
            deliveredTo: ["sponsors+vip@podcast.example"],
            message: {
              provider: "cloudflare",
              providerMessageId: "cf-in-1",
              providerThreadId: null,
              internetMessageId: "<in-1@brand.example>",
              inReplyTo: null,
              references: [],
              inbox: "sponsors+vip@podcast.example",
              from: "Brand <brand@acme.example>",
              fromAddress: "brand@acme.example",
              to: ["team@podcast.example"],
              subject: "Sponsor package",
              text: "Interested in Q1 sponsorship",
              truncated: false,
              hasAttachments: false,
              sentAt: "2026-12-01T10:01:00.000Z",
            },
          },
          f.inboundService,
          randomUUID(),
        ),
      );
      assert.equal(first.outcome, "recorded");
      assert.equal(first.matchedAlias, "sponsors+vip@podcast.example");
      assert.equal(first.routeTag, "sponsors");
      assert.equal(f.publishedEvents.length, 2);
      assert.equal(f.publishedEvents[0]?.type, "inbox.message.received");
      assert.equal(f.publishedEvents[1]?.type, "inbox.alias.routed");

      // Duplicate providerMessageId is deduplicated.
      const dup = IngestInboxEmailResult.parse(
        await f.runtime.execute(
          "inbox.email.ingest",
          {
            mailboxId: mb.id,
            deliveredTo: ["sponsors+vip@podcast.example"],
            message: {
              provider: "cloudflare",
              providerMessageId: "cf-in-1",
              providerThreadId: null,
              internetMessageId: "<in-1@brand.example>",
              inReplyTo: null,
              references: [],
              inbox: "sponsors+vip@podcast.example",
              from: "Brand <brand@acme.example>",
              fromAddress: "brand@acme.example",
              to: ["team@podcast.example"],
              subject: "Sponsor package",
              text: "Interested in Q1 sponsorship",
              truncated: false,
              hasAttachments: false,
              sentAt: "2026-12-01T10:01:00.000Z",
            },
          },
          f.inboundService,
          randomUUID(),
        ),
      );
      assert.equal(dup.outcome, "duplicate");
      assert.equal(dup.threadId, first.threadId);

      // Follow-up email with In-Reply-To threads into the same conversation.
      const followup = IngestInboxEmailResult.parse(
        await f.runtime.execute(
          "inbox.email.ingest",
          {
            mailboxId: mb.id,
            message: {
              provider: "cloudflare",
              providerMessageId: "cf-in-2",
              providerThreadId: null,
              internetMessageId: "<in-2@brand.example>",
              inReplyTo: "<in-1@brand.example>",
              references: ["<in-1@brand.example>"],
              inbox: "team@podcast.example",
              from: "Brand <brand@acme.example>",
              fromAddress: "brand@acme.example",
              to: ["sponsors+vip@podcast.example"],
              subject: "Re: Sponsor package",
              text: "Following up",
              truncated: false,
              hasAttachments: false,
              sentAt: "2026-12-01T10:02:00.000Z",
            },
          },
          f.inboundService,
          randomUUID(),
        ),
      );
      assert.equal(followup.outcome, "recorded");
      assert.equal(followup.threadId, first.threadId);

      const detail = InboxThreadDetail.parse(
        await f.runtime.execute(
          "inbox.thread.get",
          { id: first.threadId! },
          f.owner,
          randomUUID(),
        ),
      );
      assert.equal(detail.thread.matchedAlias, "sponsors+vip@podcast.example");
      assert.equal(detail.thread.routeTag, "sponsors");
      assert.equal(detail.thread.assigneeId, f.editorId);
      assert.equal(detail.messages.length, 2);

      // Saving reply from an unowned alias fails.
      await assert.rejects(
        f.runtime.execute(
          "inbox.reply.save",
          {
            threadId: detail.thread.id,
            to: "brand@acme.example",
            fromAddress: "spoof@evil.example",
            body: "No",
          },
          f.owner,
          randomUUID(),
        ),
        /active alias/,
      );

      // Saving reply defaults fromAddress to matchedAlias and sends via Resend.
      const savedReply = InboxResult.parse(
        await f.runtime.execute(
          "inbox.reply.save",
          {
            threadId: detail.thread.id,
            to: "brand@acme.example",
            body: "Here is our media kit.",
          },
          f.owner,
          randomUUID(),
        ),
      );
      await f.runtime.execute(
        "inbox.reply.approve",
        { id: savedReply.id, expectedVersion: savedReply.version },
        f.owner,
        randomUUID(),
      );

      // nextWakeAt wakes immediately for queued reply on webhook mailbox.
      const wake = await f.loop.nextWakeAt?.({
        db: f.db,
        organizationId: f.organizationId,
        ports: f.ports,
      });
      assert.equal(wake?.getTime(), 0);

      const worked = await f.loop.runOnce({
        db: f.db,
        runtime: f.runtime,
        ports: f.ports,
        organizationId: f.organizationId,
        signal: new AbortController().signal,
      });
      assert.equal(worked, true);
      assert.equal(sentViaResend.length, 1);
      assert.equal(sentViaResend[0]?.from, "sponsors+vip@podcast.example");
      assert.equal(sentViaResend[0]?.to, "brand@acme.example");

      const afterSend = InboxThreadDetail.parse(
        await f.runtime.execute(
          "inbox.thread.get",
          { id: detail.thread.id },
          f.owner,
          randomUUID(),
        ),
      );
      assert.equal(afterSend.replies[0]?.status, "sent");
      assert.equal(afterSend.replies[0]?.providerId, "re_1");
      assert.equal(afterSend.replies[0]?.fromAddress, "sponsors+vip@podcast.example");

      // Reconfigure to AgentMail (rotating webhookSecret only preserves apiKey via credentialVersion re-sealing) and verify AgentMail dispatch.
      const setupBeforeReconfig = InboxSetup.parse(
        await f.runtime.execute("inbox.setup.get", {}, f.owner, randomUUID()),
      );
      const mbBeforeReconfig = setupBeforeReconfig.mailboxes.find((m) => m.id === mb.id)!;
      const reconfigured = InboxResult.parse(
        await f.runtime.execute(
          "inbox.mailbox.configureWebhook",
          {
            id: mb.id,
            expectedVersion: mbBeforeReconfig.version,
            name: "Podcast",
            provider: "agentmail",
            outboundProvider: "agentmail",
            email: "team@podcast.example",
            webhookSecret: "whsec_rotated",
          },
          f.owner,
          randomUUID(),
        ),
      );
      assert.ok(reconfigured.version > mbBeforeReconfig.version);

      const secondReply = InboxResult.parse(
        await f.runtime.execute(
          "inbox.reply.save",
          {
            threadId: detail.thread.id,
            to: "brand@acme.example",
            fromAddress: "team@podcast.example",
            body: "Sent via AgentMail.",
          },
          f.owner,
          randomUUID(),
        ),
      );
      await f.runtime.execute(
        "inbox.reply.approve",
        { id: secondReply.id, expectedVersion: secondReply.version },
        f.owner,
        randomUUID(),
      );
      await f.loop.runOnce({
        db: f.db,
        runtime: f.runtime,
        ports: f.ports,
        organizationId: f.organizationId,
        signal: new AbortController().signal,
      });
      assert.equal(sentViaAgentMail.length, 1);
      assert.equal(sentViaAgentMail[0]?.from, "team@podcast.example");

      // Duplicate alias rule IDs are rejected in configureWebhook, updateAliases, and update.
      await assert.rejects(
        f.runtime.execute(
          "inbox.mailbox.configureWebhook",
          {
            name: "Dup",
            provider: "resend",
            email: "dup@podcast.example",
            webhookSecret: "whsec_dup",
            aliases: [
              { id: ruleSponsorsId, pattern: "a@", label: "a", priority: 10, enabled: true },
              { id: ruleSponsorsId, pattern: "b@", label: "b", priority: 20, enabled: true },
            ],
          },
          f.owner,
          randomUUID(),
        ),
        /Duplicate alias rule id/,
      );

      // Ensure encrypted columns exist in DB and are distinct from plaintext.
      const [rawRow] = await f.db
        .select()
        .from(mailboxes)
        .where(sql`${mailboxes.id} = ${mb.id}`);
      assert.ok(rawRow?.webhookSecretEncrypted && rawRow.webhookSecretEncrypted !== "whsec_rotated");
      assert.ok(rawRow?.apiKeyEncrypted && rawRow.apiKeyEncrypted !== "re_key_1");

      // Reconfiguring identity (email/provider) bumps credentialVersion and cancels stale queued replies.
      const beforeIdentityChange = InboxSetup.parse(
        await f.runtime.execute("inbox.setup.get", {}, f.owner, randomUUID()),
      ).mailboxes.find((m) => m.id === mb.id)!;
      const staleReply = InboxResult.parse(
        await f.runtime.execute(
          "inbox.reply.save",
          {
            threadId: detail.thread.id,
            to: "brand@acme.example",
            fromAddress: "sponsors+vip@podcast.example",
            body: "Before identity change",
          },
          f.owner,
          randomUUID(),
        ),
      );
      await f.runtime.execute(
        "inbox.reply.approve",
        { id: staleReply.id, expectedVersion: staleReply.version },
        f.owner,
        randomUUID(),
      );
      const credBefore = rawRow.credentialVersion;
      await f.runtime.execute(
        "inbox.mailbox.configureWebhook",
        {
          id: mb.id,
          expectedVersion: beforeIdentityChange.version,
          name: "Podcast",
          provider: "agentmail",
          outboundProvider: "agentmail",
          providerInboxId: "am_inbox_123",
          email: "hello@podcast.example",
        },
        f.owner,
        randomUUID(),
      );
      const [rowAfterIdentity] = await f.db
        .select()
        .from(mailboxes)
        .where(sql`${mailboxes.id} = ${mb.id}`);
      assert.equal(rowAfterIdentity?.credentialVersion, credBefore + 1);

      // Changing providerInboxId alone also increments credentialVersion.
      const beforePidChange = InboxSetup.parse(
        await f.runtime.execute("inbox.setup.get", {}, f.owner, randomUUID()),
      ).mailboxes.find((m) => m.id === mb.id)!;
      await f.runtime.execute(
        "inbox.mailbox.configureWebhook",
        {
          id: mb.id,
          expectedVersion: beforePidChange.version,
          name: "Podcast",
          provider: "agentmail",
          outboundProvider: "agentmail",
          providerInboxId: "am_inbox_456",
          email: "hello@podcast.example",
        },
        f.owner,
        randomUUID(),
      );
      const [rowAfterPidChange] = await f.db
        .select()
        .from(mailboxes)
        .where(sql`${mailboxes.id} = ${mb.id}`);
      assert.equal(rowAfterPidChange?.credentialVersion, credBefore + 2);
      // Restore am_inbox_123 for remaining assertions (which also increments credentialVersion).
      await f.runtime.execute(
        "inbox.mailbox.configureWebhook",
        {
          id: mb.id,
          expectedVersion: beforePidChange.version + 1,
          name: "Podcast",
          provider: "agentmail",
          outboundProvider: "agentmail",
          providerInboxId: "am_inbox_123",
          email: "hello@podcast.example",
        },
        f.owner,
        randomUUID(),
      );
      await f.loop.runOnce({
        db: f.db,
        runtime: f.runtime,
        ports: f.ports,
        organizationId: f.organizationId,
        signal: new AbortController().signal,
      });
      // Stale reply was cancelled by worker rather than sent under changed identity.
      const afterIdentityDetail = InboxThreadDetail.parse(
        await f.runtime.execute(
          "inbox.thread.get",
          { id: detail.thread.id },
          f.owner,
          randomUUID(),
        ),
      );
      assert.equal(
        afterIdentityDetail.replies.find((r) => r.id === staleReply.id)?.status,
        "cancelled",
      );

      // Cross-inbox isolation: mail targeting a different providerInboxId is ignored.
      const wrongInbox = IngestInboxEmailResult.parse(
        await f.runtime.execute(
          "inbox.email.ingest",
          {
            mailboxId: mb.id,
            message: {
              provider: "agentmail",
              providerMessageId: "am-wrong-inbox",
              providerThreadId: "thr-wrong",
              internetMessageId: "<wrong@brand.example>",
              inReplyTo: null,
              references: [],
              inbox: "am_other_inbox",
              from: "Brand <brand@acme.example>",
              fromAddress: "brand@acme.example",
              to: ["hello@podcast.example"],
              subject: "Wrong inbox",
              text: "Should be ignored",
              truncated: false,
              hasAttachments: false,
              sentAt: "2026-12-01T10:03:00.000Z",
            },
          },
          f.inboundService,
          randomUUID(),
        ),
      );
      assert.equal(wrongInbox.outcome, "ignored");

      // Foreign-domain To spoofing does NOT match local-part alias `sponsors@`.
      const spoofedMail = IngestInboxEmailResult.parse(
        await f.runtime.execute(
          "inbox.email.ingest",
          {
            mailboxId: mb.id,
            message: {
              provider: "agentmail",
              providerMessageId: "am-spoof-to",
              providerThreadId: "thr-spoof",
              internetMessageId: "<spoof@evil.example>",
              inReplyTo: null,
              references: [],
              inbox: "am_inbox_123",
              from: "Attacker <attacker@evil.example>",
              fromAddress: "attacker@evil.example",
              to: ["sponsors@evil.example"],
              subject: "Spoofed To",
              text: "Should not route to sponsors",
              truncated: false,
              hasAttachments: false,
              sentAt: "2026-12-01T10:04:00.000Z",
            },
          },
          f.inboundService,
          randomUUID(),
        ),
      );
      assert.equal(spoofedMail.outcome, "recorded");
      assert.equal(spoofedMail.matchedAlias, null);
      assert.equal(spoofedMail.routeTag, null);

      // Outbound AgentMail send uses providerInboxId when configured.
      const amInboxReply = InboxResult.parse(
        await f.runtime.execute(
          "inbox.reply.save",
          {
            threadId: detail.thread.id,
            to: "brand@acme.example",
            fromAddress: "hello@podcast.example",
            body: "Using providerInboxId",
          },
          f.owner,
          randomUUID(),
        ),
      );
      await f.runtime.execute(
        "inbox.reply.approve",
        { id: amInboxReply.id, expectedVersion: amInboxReply.version },
        f.owner,
        randomUUID(),
      );
      await f.loop.runOnce({
        db: f.db,
        runtime: f.runtime,
        ports: f.ports,
        organizationId: f.organizationId,
        signal: new AbortController().signal,
      });
      assert.equal(sentViaAgentMail.length, 2);
      assert.equal(sentViaAgentMail[1]?.from, "am_inbox_123");

      // Disabling an alias after approval blocks/cancels the queued reply in canSend.
      const beforeDisable = InboxSetup.parse(
        await f.runtime.execute("inbox.setup.get", {}, f.owner, randomUUID()),
      ).mailboxes.find((m) => m.id === mb.id)!;
      const aliasReply = InboxResult.parse(
        await f.runtime.execute(
          "inbox.reply.save",
          {
            threadId: detail.thread.id,
            to: "brand@acme.example",
            fromAddress: "sponsors+vip@podcast.example",
            body: "Before alias disabled",
          },
          f.owner,
          randomUUID(),
        ),
      );
      await f.runtime.execute(
        "inbox.reply.approve",
        { id: aliasReply.id, expectedVersion: aliasReply.version },
        f.owner,
        randomUUID(),
      );
      await f.runtime.execute(
        "inbox.mailbox.updateAliases",
        {
          id: mb.id,
          expectedVersion: beforeDisable.version,
          aliases: [],
        },
        f.owner,
        randomUUID(),
      );
      await f.loop.runOnce({
        db: f.db,
        runtime: f.runtime,
        ports: f.ports,
        organizationId: f.organizationId,
        signal: new AbortController().signal,
      });
      assert.equal(sentViaAgentMail.length, 2);
      const afterAliasDisabled = InboxThreadDetail.parse(
        await f.runtime.execute(
          "inbox.thread.get",
          { id: detail.thread.id },
          f.owner,
          randomUUID(),
        ),
      );
      assert.equal(
        afterAliasDisabled.replies.find((r) => r.id === aliasReply.id)?.status,
        "cancelled",
      );
    } finally {
      await f.close();
    }
  },
);

test(
  "Worker blocks AgentMail mailbox send if EmailOutboundPort provider is not 'agentmail'",
  { skip },
  async () => {
    let called = 0;
    const f = await setupInboxDb({
      agentMailOutbound: {
        provider: "other-provider",
        async send() {
          called++;
          return {
            status: "sent",
            providerMessageId: "bad",
            internetMessageId: null,
            providerThreadId: null,
          };
        },
      },
    });
    try {
      const created = InboxResult.parse(
        await f.runtime.execute(
          "inbox.mailbox.configureWebhook",
          {
            name: "AM",
            provider: "agentmail",
            outboundProvider: "agentmail",
            email: "am@example.com",
            webhookSecret: "whsec_test",
            apiKey: "am_secret_should_not_leak",
          },
          f.owner,
          randomUUID(),
        ),
      );
      const ingested = IngestInboxEmailResult.parse(
        await f.runtime.execute(
          "inbox.email.ingest",
          {
            mailboxId: created.id,
            message: {
              provider: "agentmail",
              providerMessageId: "am-1",
              providerThreadId: "thr-1",
              internetMessageId: "<am-1@example.com>",
              inReplyTo: null,
              references: [],
              inbox: "am@example.com",
              from: "User <u@other.example>",
              fromAddress: "u@other.example",
              to: ["am@example.com"],
              subject: "Hi",
              text: "Hello",
              truncated: false,
              hasAttachments: false,
              sentAt: "2026-12-01T10:00:00.000Z",
            },
          },
          f.inboundService,
          randomUUID(),
        ),
      );
      const reply = InboxResult.parse(
        await f.runtime.execute(
          "inbox.reply.save",
          {
            threadId: ingested.threadId!,
            to: "u@other.example",
            body: "Reply",
          },
          f.owner,
          randomUUID(),
        ),
      );
      await f.runtime.execute(
        "inbox.reply.approve",
        { id: reply.id, expectedVersion: reply.version },
        f.owner,
        randomUUID(),
      );
      await f.loop.runOnce({
        db: f.db,
        runtime: f.runtime,
        ports: f.ports,
        organizationId: f.organizationId,
        signal: new AbortController().signal,
      });
      assert.equal(called, 0);
      const detail = InboxThreadDetail.parse(
        await f.runtime.execute(
          "inbox.thread.get",
          { id: ingested.threadId! },
          f.owner,
          randomUUID(),
        ),
      );
      assert.equal(detail.replies[0]?.status, "cancelled");
      assert.match(
        detail.replies[0]?.error ?? "",
        /AgentMail outbound adapter is not configured/,
      );
    } finally {
      await f.close();
    }
  },
);
