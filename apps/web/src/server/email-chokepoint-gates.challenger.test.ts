import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { and, eq, sql } from "drizzle-orm";
import {
  BulkEmailMessage,
  EmailBulkPort,
  EmailOutboundPort,
  InboxProviderPort,
  OutboundEmail,
  PLUGIN_API_VERSION,
  type EmailBulk,
  type EmailBulkSendResult,
  type EmailOutbound,
  type EmailSendResult,
  type InboxProvider,
} from "@owneverything/contracts";
import {
  PostgresOutboxEventBus,
  coreSchema,
  createDb,
  dispatchBulkEmail,
  dispatchOutboundEmail,
  suppressContactInTx,
  withDnsResolver,
  type DnsResolver,
  type Principal,
  type ServerPlugin,
} from "@owneverything/core";
import { corePlugins } from "@owneverything/host/server";
import { serverPlugin as crm } from "@owneverything/mod-crm/server";
import { credentialKey, sealCredential } from "@owneverything/mod-inbox/credentials";
import {
  mailboxes,
  messages as inboxMessages,
  replies as inboxReplies,
  threads as inboxThreads,
} from "@owneverything/mod-inbox/schema";
import { createInboxServerPlugin } from "@owneverything/mod-inbox/server";
import { runInboxOnce } from "@owneverything/mod-inbox/worker";
import { runSupportEmailOnce } from "@owneverything/mod-support/email-worker";
import { createSupportServerPlugin } from "@owneverything/mod-support/server";
import {
  call,
  createMember,
  createTestPlatform,
  defaultRolePermissions,
  enableApps,
  expectActionError,
  servicePrincipal,
  skipWithoutDatabase,
  type TestPlatform,
} from "@owneverything/testing";

process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"] ??= Buffer.alloc(32, 9).toString(
  "base64",
);
const INBOX_ENC_KEY = Buffer.alloc(32, 7).toString("base64");

const { skip } = skipWithoutDatabase();

const passingDns: DnsResolver = {
  resolveTxt: async (host) => {
    if (host.startsWith("_dmarc.")) return [["v=DMARC1; p=quarantine"]];
    if (host.includes("._domainkey.")) {
      return [["v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A"]];
    }
    return [["v=spf1 include:_spf.example.test -all"]];
  },
  resolveMx: async () => [{ exchange: "mx1.example.test", priority: 10 }],
};

let outboundCalls = 0;
let outboundBehavior: (msg: OutboundEmail) => Promise<EmailSendResult> =
  async () => {
    outboundCalls += 1;
    return {
      status: "sent",
      providerMessageId: `<msg-${outboundCalls}@agentmail.test>`,
      internetMessageId: `<msg-${outboundCalls}@agentmail.test>`,
      providerThreadId: `thd-${outboundCalls}`,
    };
  };

let bulkCalls = 0;
let bulkBehavior: (msg: BulkEmailMessage) => Promise<EmailBulkSendResult> =
  async (msg) => {
    bulkCalls += 1;
    return {
      results: msg.recipients.map((r, i) => ({
        to: r.to,
        idempotencyKey: r.idempotencyKey,
        status: "accepted" as const,
        providerMessageId: `bulk-${bulkCalls}-${i}`,
        internetMessageId: null,
      })),
    };
  };

let gmailSendCalls = 0;
let gmailSyncCalls = 0;
const gmailSendBehavior: () => Promise<{ id: string } | null> = async () => {
  gmailSendCalls += 1;
  return { id: `gmail-sent-${gmailSendCalls}` };
};
const gmailSyncBehavior: () => Promise<{
  reset: boolean;
  cursor: {
    phase: "history";
    historyId: string;
    pageToken: null;
    baseline: null;
  };
  complete: boolean;
  deletedIds: string[];
  messages: Array<{
    id: string;
    threadId: string;
    internetMessageId: string;
    inReplyTo: string | null;
    references: string[];
    from: string;
    to: string;
    subject: string;
    text: string;
    sentAt: string;
    outbound: boolean;
    hasAttachments: boolean;
  }>;
}> = async () => {
  gmailSyncCalls += 1;
  return {
    reset: false,
    cursor: {
      phase: "history",
      historyId: String(100 + gmailSyncCalls),
      pageToken: null,
      baseline: null,
    },
    complete: true,
    deletedIds: [],
    messages: [
      {
        id: `gm-in-${gmailSyncCalls}`,
        threadId: `gt-in-${gmailSyncCalls}`,
        internetMessageId: `<gm-in-${gmailSyncCalls}@gmail.test>`,
        inReplyTo: null,
        references: [],
        from: "customer@outside.test",
        to: "owner@mailbox.test",
        subject: "Sync while barrier active",
        text: "Inbound message during barrier",
        sentAt: new Date().toISOString(),
        outbound: false,
        hasAttachments: false,
      },
    ],
  };
};

const mockPortsPlugin: ServerPlugin = {
  manifest: {
    name: "challenger-mail-ports",
    version: "1.0.0",
    apiVersion: `^${PLUGIN_API_VERSION}`,
    entities: [],
    permissions: [],
    publishes: [],
    subscribes: [],
    actions: [],
    provides: [EmailOutboundPort.key, EmailBulkPort.key, InboxProviderPort.key],
  },
  install({ ports }) {
    const outbound: EmailOutbound = {
      provider: "agentmail",
      send: ({ message }) => outboundBehavior(message),
    };
    const bulk: EmailBulk = {
      provider: "resend",
      sendBatch: ({ message }) => bulkBehavior(message),
    };
    const gmail: InboxProvider = {
      send: () => gmailSendBehavior(),
      sync: () => gmailSyncBehavior(),
    };
    ports.provide("challenger-mail-ports", EmailOutboundPort, outbound);
    ports.provide("challenger-mail-ports", EmailBulkPort, bulk);
    ports.provide("challenger-mail-ports", InboxProviderPort, gmail);
  },
};

const supportRoles = {
  owner: [
    "support:read",
    "support:write",
    "support:send",
    "support:manage",
    "email:read",
    "email:manage",
  ],
  editor: ["support:read", "support:write", "support:send", "email:read"],
  viewer: ["support:read", "email:read"],
};
const inboxRoles = {
  owner: ["inbox:read", "inbox:write", "inbox:send", "inbox:manage"],
  editor: ["inbox:read", "inbox:write", "inbox:send"],
  viewer: ["inbox:read"],
};

let t: TestPlatform;
let bus: PostgresOutboxEventBus;

before(async () => {
  if (skip) return;
  t = await createTestPlatform({
    plugins: [
      ...corePlugins,
      crm,
      createSupportServerPlugin({ rolePermissions: supportRoles }),
      createInboxServerPlugin({
        rolePermissions: inboxRoles,
        encryptionKey: INBOX_ENC_KEY,
        googleClientId: "g-client",
        callbackUrl: "https://ws.test/cb",
      }),
      mockPortsPlugin,
    ],
  });
  bus = new PostgresOutboxEventBus(t.platform.db);
});

after(async () => {
  await t?.close();
});

async function loadCheckSourceText() {
  const mod = (await import(
    "../../../../scripts/check-boundaries.mjs" as string
  )) as {
    checkSourceText: (
      relPath: string,
      sourceText: string,
    ) => Array<{ file: string; line: number; rule: string; message: string }>;
  };
  return mod.checkSourceText;
}

test("check:boundaries catches aliased/namespace/dynamic email port resolution and Cloud env/flag bypasses", async () => {
  const checkSourceText = await loadCheckSourceText();

  const mustFail: Array<[string, string]> = [
    [
      "namespace import + property access ports.get(c.EmailOutboundPort)",
      `import * as c from "@owneverything/contracts";\nexport function f(p: any) { return p.get(c.EmailOutboundPort); }`,
    ],
    [
      "namespace import + property access ports.get(c.EmailBulkPort)",
      `import * as c from "@owneverything/contracts";\nexport function f(p: any) { return p.get(c.EmailBulkPort); }`,
    ],
    [
      "dynamic import of @owneverything/contracts resolving EmailOutboundPort",
      `export async function f(p: any) { const m = await import("@owneverything/contracts"); return p.get(m.EmailOutboundPort); }`,
    ],
    [
      "if (process.env.CLOUD_MODE)",
      `export function f() { if (process.env.CLOUD_MODE) return 1; return 0; }`,
    ],
    [
      "if (process.env['CLOUD_MODE'])",
      `export function f() { if (process.env["CLOUD_MODE"]) return 1; return 0; }`,
    ],
    [
      "aliased process.env: const e = process.env; if (e.OWNEVERYTHING_CLOUD)",
      `export function f() { const e = process.env; if (e.OWNEVERYTHING_CLOUD) return 1; return 0; }`,
    ],
    [
      "short-circuit logical branch: cloud && doThing()",
      `export function f(cloud: boolean) { return cloud && 1; }`,
    ],
  ];

  for (const [label, source] of mustFail) {
    const violations = checkSourceText("modules/probe/src/bypass.ts", source);
    assert.ok(
      violations.length > 0,
      `Expected checkSourceText to flag "${label}", but got 0 violations`,
    );
  }

  // Allowed OSS module patterns must not false-positive
  assert.equal(
    checkSourceText(
      "modules/inbox/src/ok.ts",
      `export function f(m: { provider: string }) { return m.provider === "cloudflare"; }`,
    ).length,
    0,
  );
  assert.equal(
    checkSourceText(
      "modules/agents/src/ok.ts",
      `export function f(r: { executionTarget: string }) { if (r.executionTarget === "cloud") return 1; return 0; }`,
    ).length,
    0,
  );
});

test(
  "dispatchBulkEmail does not falsely report a second recipient sharing an idempotencyKey as accepted when it was never sent",
  { skip },
  async () => {
    const orgId = randomUUID();
    await enableApps(t.platform, orgId, ["support"]);
    const owner = await createMember(t.platform, orgId, "owner", {
      rolePermissions: defaultRolePermissions(t.platform.actions.plugins.list()),
    });
    const ownerCall = call(t.platform, owner.principal);

    const sender = (await withDnsResolver(passingDns, async () => {
      const s = (await ownerCall("workspace.email.sender.register", {
        senderKey: "bcast:dup-key-test",
        module: "broadcasts",
        fromAddress: "news@mail.acme-dup.test",
        mailLane: "broadcast_bulk",
        providerKind: "resend",
        transport: "email.bulk",
        dailyCap: 100,
      })) as { id: string; version: number };
      return (await ownerCall("workspace.email.sender.verifyDns", {
        id: s.id,
        expectedVersion: s.version,
      })) as { id: string };
    })) as { id: string };

    let sentRecipientsCount = 0;
    const prevBulk = bulkBehavior;
    bulkBehavior = async (msg) => {
      sentRecipientsCount = msg.recipients.length;
      return {
        results: msg.recipients.map((r) => ({
          to: r.to,
          idempotencyKey: r.idempotencyKey,
          status: "accepted" as const,
          providerMessageId: "bm-dup-1",
          internetMessageId: null,
        })),
      };
    };

    try {
      const dupKey = `dup-key-${randomUUID()}`;
      const hdrs = {
        "List-Unsubscribe": "<https://unsub.example.test/u/1>",
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" as const,
      };
      const res = await dispatchBulkEmail({
        db: t.platform.db,
        bus,
        ports: t.platform.ports,
        organizationId: orgId,
        sourceModule: "broadcasts",
        senderId: sender.id,
        credentials: { apiKey: "k" },
        dnsResolver: passingDns,
        message: {
          from: "news@mail.acme-dup.test",
          subject: "Dup idempotencyKey test",
          text: "Hello",
          batchIdempotencyKey: `batch-${randomUUID()}`,
          recipients: [
            { to: "dup-a@example.test", idempotencyKey: dupKey, headers: hdrs },
            { to: "dup-b@example.test", idempotencyKey: dupKey, headers: hdrs },
          ],
        },
      });

      assert.equal(sentRecipientsCount, 1);
      assert.equal(res.results[0]?.outcome.status, "accepted");
      assert.notEqual(
        res.results[1]?.outcome.status,
        "accepted",
        "Second unsent recipient sharing the same idempotencyKey must not be reported as accepted",
      );
    } finally {
      bulkBehavior = prevBulk;
    }
  },
);

test(
  "concurrent contact_suppressions write serializes with Tx 1, zero active DB tx during provider HTTP, beforeClaimCheck & blocked retry, send barrier, and approval integrity",
  { skip },
  async () => {
    const orgId = randomUUID();
    await enableApps(t.platform, orgId, ["support", "inbox", "crm"]);
    const perms = defaultRolePermissions(t.platform.actions.plugins.list());
    const owner1 = await createMember(t.platform, orgId, "owner", {
      name: "Owner 1",
      rolePermissions: perms,
    });
    const owner2 = await createMember(t.platform, orgId, "owner", {
      name: "Owner 2",
      rolePermissions: perms,
    });
    const owner1Call = call(t.platform, owner1.principal);
    const owner2Call = call(t.platform, owner2.principal);

    const sender1to1 = (await withDnsResolver(passingDns, async () => {
      const s = (await owner1Call("workspace.email.sender.register", {
        senderKey: "out:gate",
        module: "outbound",
        fromAddress: "rep@out.acme-gate.test",
        mailLane: "outbound_1to1",
        providerKind: "agentmail",
        transport: "email.outbound",
        dailyCap: 50,
      })) as { id: string; version: number };
      return (await owner1Call("workspace.email.sender.verifyDns", {
        id: s.id,
        expectedVersion: s.version,
      })) as { id: string };
    })) as { id: string };

    // 1. Concurrent address suppression racing Tx 1
    {
      let releaseHold!: () => void;
      const holdPromise = new Promise<void>((r) => (releaseHold = r));
      let lockReady!: () => void;
      const readyPromise = new Promise<void>((r) => (lockReady = r));
      const targetAddr = `race-${randomUUID().slice(0, 8)}@example.test`;
      const callsBefore = outboundCalls;

      const suppTx = t.platform.db.transaction(async (tx) => {
        await suppressContactInTx(tx, bus, {
          organizationId: orgId,
          matchKind: "address",
          target: targetAddr,
          scope: "outbound",
          reason: "unsubscribe",
          actor: { kind: "user", id: owner1.userId },
        });
        lockReady();
        await holdPromise;
      });
      await readyPromise;

      const dispPromise = dispatchOutboundEmail({
        db: t.platform.db,
        bus,
        ports: t.platform.ports,
        organizationId: orgId,
        sourceModule: "outbound",
        senderId: sender1to1.id,
        credentials: { apiKey: "k" },
        dnsResolver: passingDns,
        message: {
          from: "rep@out.acme-gate.test",
          to: targetAddr,
          subject: "Race",
          text: "Hi",
          inReplyTo: null,
          references: [],
          replyToProviderMessageId: null,
          idempotencyKey: `race-${randomUUID()}`,
        },
      });
      await new Promise((r) => setTimeout(r, 60));
      releaseHold();
      const [, outcome] = await Promise.all([suppTx, dispPromise]);
      assert.equal(outcome.status, "blocked");
      assert.equal(outcome.blockReason, "suppressed");
      assert.equal(outboundCalls, callsBefore);
    }

    // 2. Zero active DB tx / advisory lock during provider HTTP + timeout -> uncertain + zero blind resend
    {
      const key = `timeout-${randomUUID()}`;
      let observedStatusInSend: string | null = null;
      let idleInTxCount = -1;
      let advisoryLockCount = -1;
      const { db: probeDb, close: closeProbeDb } = createDb(
        process.env["DATABASE_URL"]!,
      );
      const prev = outboundBehavior;
      outboundBehavior = async () => {
        outboundCalls += 1;
        const [claimed] = await probeDb
          .select({ status: coreSchema.emailDispatches.status })
          .from(coreSchema.emailDispatches)
          .where(
            and(
              eq(coreSchema.emailDispatches.organizationId, orgId),
              eq(coreSchema.emailDispatches.idempotencyKey, key),
            ),
          );
        observedStatusInSend = claimed?.status ?? null;
        const idleInTx = await probeDb.execute(sql`
          SELECT count(*)::int AS cnt FROM pg_stat_activity
          WHERE datname = current_database()
            AND pid <> pg_backend_pid()
            AND state = 'idle in transaction'
        `);
        idleInTxCount = Number(
          (idleInTx as unknown as Array<{ cnt: number }>)[0]?.cnt ?? -1,
        );
        const locks = await probeDb.execute(sql`
          SELECT count(*)::int AS cnt FROM pg_locks
          WHERE locktype = 'advisory'
            AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
        `);
        advisoryLockCount = Number(
          (locks as unknown as Array<{ cnt: number }>)[0]?.cnt ?? -1,
        );
        throw Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT" });
      };
      const out = await dispatchOutboundEmail({
        db: t.platform.db,
        bus,
        ports: t.platform.ports,
        organizationId: orgId,
        sourceModule: "outbound",
        senderId: sender1to1.id,
        credentials: { apiKey: "k" },
        dnsResolver: passingDns,
        message: {
          from: "rep@out.acme-gate.test",
          to: "t@example.test",
          subject: "Timeout",
          text: "Body",
          inReplyTo: null,
          references: [],
          replyToProviderMessageId: null,
          idempotencyKey: key,
        },
      }).finally(() => closeProbeDb());
      outboundBehavior = prev;
      assert.equal(observedStatusInSend, "claimed");
      assert.equal(idleInTxCount, 0);
      assert.equal(advisoryLockCount, 0);
      assert.equal(out.status, "uncertain");
      const callsBeforeReplay = outboundCalls;
      const replay = await dispatchOutboundEmail({
        db: t.platform.db,
        bus,
        ports: t.platform.ports,
        organizationId: orgId,
        sourceModule: "outbound",
        senderId: sender1to1.id,
        credentials: { apiKey: "k" },
        dnsResolver: passingDns,
        message: {
          from: "rep@out.acme-gate.test",
          to: "t@example.test",
          subject: "Timeout",
          text: "Body",
          inReplyTo: null,
          references: [],
          replyToProviderMessageId: null,
          idempotencyKey: key,
        },
      });
      assert.equal(replay.status, "uncertain");
      assert.equal(outboundCalls, callsBeforeReplay);
    }

    // 3. beforeClaimCheck returns false -> blocked; retry with same idempotencyKey succeeds
    {
      const key = `before-claim-${randomUUID()}`;
      const blocked = await dispatchOutboundEmail({
        db: t.platform.db,
        bus,
        ports: t.platform.ports,
        organizationId: orgId,
        sourceModule: "outbound",
        senderId: sender1to1.id,
        credentials: { apiKey: "k" },
        dnsResolver: passingDns,
        beforeClaimCheck: async () => ({ ok: false, reason: "reply_received_stop" }),
        message: {
          from: "rep@out.acme-gate.test",
          to: "lead@example.test",
          subject: "Check",
          text: "Body",
          inReplyTo: null,
          references: [],
          replyToProviderMessageId: null,
          idempotencyKey: key,
        },
      });
      assert.equal(blocked.status, "blocked");
      assert.equal(blocked.blockReason, "reply_received_stop");
      const retried = await dispatchOutboundEmail({
        db: t.platform.db,
        bus,
        ports: t.platform.ports,
        organizationId: orgId,
        sourceModule: "outbound",
        senderId: sender1to1.id,
        credentials: { apiKey: "k" },
        dnsResolver: passingDns,
        beforeClaimCheck: async () => ({ ok: true }),
        message: {
          from: "rep@out.acme-gate.test",
          to: "lead@example.test",
          subject: "Check",
          text: "Body",
          inReplyTo: null,
          references: [],
          replyToProviderMessageId: null,
          idempotencyKey: key,
        },
      });
      assert.equal(retried.status, "accepted");
    }

    // 4. Send barrier holds support & inbox replies as queued while Gmail sync runs, then releases on clear
    {
      await owner1Call("workspace.app.configure", {
        appId: "support",
        config: { emailInbox: "support@acme.test" },
        secrets: {
          emailApiKey: "am-key",
          emailWebhookSecret: `whsec_${Buffer.alloc(24, 1).toString("base64")}`,
        },
      });
      const ticket = (await owner1Call("support.ticket.create", {
        subject: "Barrier ticket",
        requesterEmail: "cust@outside.test",
      })) as { id: string };
      const supDraft = (await owner1Call("support.reply.save", {
        ticketId: ticket.id,
        body: "Queued support reply",
      })) as { id: string; version: number };
      const supQueued = (await owner1Call("support.reply.send", {
        id: supDraft.id,
        expectedVersion: supDraft.version,
      })) as { id: string };

      const mbId = randomUUID();
      const thId = randomUUID();
      const sealed = sealCredential(
        "refresh-tok",
        credentialKey(INBOX_ENC_KEY),
        orgId,
        mbId,
        1,
      );
      await t.platform.db.insert(mailboxes).values({
        organizationId: orgId,
        id: mbId,
        ownerId: owner1.userId,
        name: "Gmail",
        provider: "gmail",
        email: "owner@mailbox.test",
        credential: sealed,
        credentialVersion: 1,
        enabled: true,
        captureSince: new Date(0).toISOString(),
        cursor: {
          phase: "history",
          historyId: "1",
          pageToken: null,
          baseline: null,
        },
        syncRequested: true,
        nextSyncAt: new Date(0).toISOString(),
      });
      await t.platform.db.insert(inboxThreads).values({
        organizationId: orgId,
        id: thId,
        mailboxId: mbId,
        providerId: "gt-barrier",
        subject: "Barrier thread",
        snippet: "hi",
        updatedAt: new Date().toISOString(),
      });
      await t.platform.db.insert(inboxMessages).values({
        organizationId: orgId,
        id: randomUUID(),
        mailboxId: mbId,
        threadId: thId,
        providerId: "gm-barrier",
        from: "cust@outside.test",
        to: "owner@mailbox.test",
        subject: "Barrier thread",
        text: "Hello",
        sentAt: new Date().toISOString(),
        direction: "inbound",
        internetMessageId: "<gm-barrier@outside.test>",
      });
      const inbDraft = (await owner1Call("inbox.reply.save", {
        threadId: thId,
        to: "cust@outside.test",
        body: "Queued inbox reply",
      })) as { id: string; version: number };
      const inbQueued = (await owner1Call("inbox.reply.approve", {
        id: inbDraft.id,
        expectedVersion: inbDraft.version,
      })) as { id: string };

      process.env["OWNEVERYTHING_SEND_BARRIER"] = "pending_reconciliation";
      process.env["OWNEVERYTHING_SEND_BARRIER_TOKEN"] = `tok-${orgId}`;
      try {
        const gSyncBefore = gmailSyncCalls;
        assert.equal(await runSupportEmailOnce(t.platform, orgId), false);
        assert.equal(await runInboxOnce(t.platform, orgId, INBOX_ENC_KEY), true);
        assert.equal(gmailSyncCalls, gSyncBefore + 1);
        assert.equal(
          await runInboxOnce(t.platform, orgId, INBOX_ENC_KEY),
          false,
        );

        const supHeldPage = (await owner1Call("support.message.list", {
          ticketId: ticket.id,
        })) as { rows: Array<{ id: string; status: string }> };
        const supHeld = supHeldPage.rows.find((r) => r.id === supQueued.id);
        const [inbHeld] = await t.platform.db
          .select({ status: inboxReplies.status })
          .from(inboxReplies)
          .where(
            and(
              eq(inboxReplies.organizationId, orgId),
              eq(inboxReplies.id, inbQueued.id),
            ),
          );
        assert.equal(supHeld?.status, "queued");
        assert.equal(inbHeld?.status, "queued");

        await owner1Call("workspace.email.barrier.clear", {});
        assert.equal(await runSupportEmailOnce(t.platform, orgId), true);
        assert.equal(await runInboxOnce(t.platform, orgId, INBOX_ENC_KEY), true);

        const supSentPage = (await owner1Call("support.message.list", {
          ticketId: ticket.id,
        })) as { rows: Array<{ id: string; status: string }> };
        const supSent = supSentPage.rows.find((r) => r.id === supQueued.id);
        const [inbSent] = await t.platform.db
          .select({ status: inboxReplies.status })
          .from(inboxReplies)
          .where(
            and(
              eq(inboxReplies.organizationId, orgId),
              eq(inboxReplies.id, inbQueued.id),
            ),
          );
        assert.equal(supSent?.status, "sent");
        assert.equal(inbSent?.status, "sent");
      } finally {
        delete process.env["OWNEVERYTHING_SEND_BARRIER"];
        delete process.env["OWNEVERYTHING_SEND_BARRIER_TOKEN"];
      }
    }

    // 5. Personal AI self-approve block, Four-Eyes, and inline edit invalidating stale queued dispatch
    {
      const ticket = (await owner1Call("support.ticket.create", {
        subject: "Approval gate",
        requesterEmail: "client@outside.test",
      })) as { id: string };
      const d1 = (await owner1Call("support.reply.save", {
        ticketId: ticket.id,
        body: "Draft 1",
      })) as { id: string; version: number };

      const paiPrincipal: Principal = {
        organizationId: orgId,
        actor: {
          kind: "user",
          id: owner1.userId,
          personalAi: {
            tokenId: randomUUID(),
            name: "PAI",
            authMethod: "token",
          },
        },
        permissions: owner1.principal.permissions,
      };
      const paiCall = call(t.platform, paiPrincipal);
      const paiPending = (await paiCall("support.reply.send", {
        id: d1.id,
        expectedVersion: d1.version,
      })) as { status: string; approvalId: string };
      assert.equal(paiPending.status, "pending_approval");
      await expectActionError(
        paiCall("workspace.approval.approve", {
          id: paiPending.approvalId,
          expectedVersion: 1,
        }),
        "FORBIDDEN",
        /Personal AI Connection/,
      );
      await owner1Call("workspace.approval.reject", {
        id: paiPending.approvalId,
        expectedVersion: 1,
      });

      await owner1Call("workspace.approval.policy.publish", {
        content: { humanConfirmationForAiSends: true, fourEyesApproval: true },
        expectedRevision: null,
      });
      const fePending = (await owner1Call("support.reply.send", {
        id: d1.id,
        expectedVersion: d1.version,
      })) as { status: string; approvalId: string };
      assert.equal(fePending.status, "pending_approval");
      await expectActionError(
        owner1Call("workspace.approval.approve", {
          id: fePending.approvalId,
          expectedVersion: 1,
        }),
        "FORBIDDEN",
        /Four-Eyes Approval/,
      );

      const d2 = (await owner1Call("support.reply.save", {
        id: d1.id,
        expectedVersion: d1.version,
        ticketId: ticket.id,
        body: "Draft 2 edited",
      })) as { id: string; version: number };
      await expectActionError(
        owner2Call("workspace.approval.edit", {
          id: fePending.approvalId,
          expectedVersion: 1,
          input: { id: d1.id, expectedVersion: d2.version },
        }),
        "CONFLICT",
      );
      await owner2Call("workspace.approval.reject", {
        id: fePending.approvalId,
        expectedVersion: 1,
      });

      const forceApprovalOwner1Call = call(t.platform, {
        ...owner1.principal,
        forceApproval: true,
      });
      const savePending = (await forceApprovalOwner1Call("support.reply.save", {
        ticketId: ticket.id,
        body: "Draft before approval edit",
      })) as { status: string; approvalId: string };
      assert.equal(savePending.status, "pending_approval");

      const preEdit = (await owner2Call("workspace.approval.get", {
        id: savePending.approvalId,
      })) as { version: number; contentVersion: number; fingerprint: string };
      const edited = (await owner2Call("workspace.approval.edit", {
        id: savePending.approvalId,
        expectedVersion: preEdit.version,
        input: { ticketId: ticket.id, body: "Draft 2 edited" },
      })) as { version: number; contentVersion: number; fingerprint: string };
      assert.equal(edited.contentVersion, preEdit.contentVersion + 1);
      assert.notEqual(edited.fingerprint, preEdit.fingerprint);
      await owner2Call("workspace.approval.approve", {
        id: savePending.approvalId,
        expectedVersion: edited.version,
      });

      const stale = await dispatchOutboundEmail({
        db: t.platform.db,
        bus,
        ports: t.platform.ports,
        organizationId: orgId,
        sourceModule: "outbound",
        senderId: sender1to1.id,
        approvalId: savePending.approvalId,
        approvalContentVersion: preEdit.contentVersion,
        approvalFingerprint: preEdit.fingerprint,
        credentials: { apiKey: "k" },
        dnsResolver: passingDns,
        message: {
          from: "rep@out.acme-gate.test",
          to: "lead@example.test",
          subject: "Stale",
          text: "Old",
          inReplyTo: null,
          references: [],
          replyToProviderMessageId: null,
          idempotencyKey: `stale-${randomUUID()}`,
        },
      });
      assert.equal(stale.status, "blocked");
      assert.equal(stale.blockReason, "approval_stale");
    }
  },
);
