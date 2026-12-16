import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import {
  ContactRecord,
  EmailConnectionView,
  EmailSender,
  InboxComposeResult,
  InboxResult,
  InboxSetup,
  InboxThreadDetail,
  OutboundDelivery,
  OutboundEnrollment,
  OutboundMailboxView,
  OutboundSequence,
  PrepareSequenceBatchResult,
  ProvisionEmailConnectionWebhookResult,
  type EmailTransportKind,
} from "@owneverything/contracts";
import {
  clearRecipientMxCache,
  emailDispatches,
  emailSenders,
  findActiveSuppression,
  resetSendBarrierCacheForTests,
  signStandardWebhook,
  withDnsResolver,
  workspaceEmailConnections,
  type DnsResolver,
  type Principal,
} from "@owneverything/core";
import { messages as inboxMessages } from "@owneverything/mod-inbox/schema";
import { runInboxOnce } from "@owneverything/mod-inbox/worker";
import {
  outboundEnrollments,
  outboundMailboxes,
} from "@owneverything/mod-outbound/schema";
import { runOutboundSequenceOnce } from "@owneverything/mod-outbound/server";
import {
  call,
  createMember,
  createTestPlatform,
  drainEvents,
  expectActionError,
  skipWithoutDatabase,
  type Platform,
} from "@owneverything/testing";
import {
  createEmailConnectionWebhookHandler,
  MAX_EMAIL_CONNECTION_WEBHOOK_BYTES,
} from "./email-connections.ts";
import { createInboxEmailWebhookHandler } from "./inbox-email.ts";
import { createOutboundEmailWebhookHandler } from "./outbound.ts";
import { createDefaultPlugins, resolveInboxEncryptionKey } from "./platform.ts";
import { rolePermissions } from "./role-permissions.ts";
import { Route as EmailConnectionWebhookRoute } from "../routes/webhooks.email.agentmail.$connectionId.ts";

/*
 * The whole path of ADR 0089 against a real database and a local stand-in for
 * the provider: connect once, register the webhook, link an Inbox mailbox and
 * an Outbound mailbox to the connection, send, and receive every event on one
 * verified webhook. No test here reaches AgentMail.
 */

const { skip } = skipWithoutDatabase();

const CONNECTION_KEY = "am_live_connection_key_0001";
const LEGACY_KEY = "am_live_legacy_mailbox_key";
const SECRET = `whsec_${Buffer.alloc(24, 7).toString("base64")}`;
const OUT_INBOX = "alex@out1.acme.test";
const REPLY_INBOX = "hello@mail.acme.test";
/** The provider's own ID for that inbox: not an address. */
const REPLY_INBOX_ID = "inbox_reply_0001";
const OTHER_INBOX = "private@out1.acme.test";
const PUBLIC_URL = "https://app.example.test";

function dnsResolver(): DnsResolver {
  return {
    async resolveTxt(hostname) {
      if (hostname.startsWith("_dmarc.")) return [["v=DMARC1; p=quarantine"]];
      if (hostname.includes("._domainkey.")) return [["v=DKIM1; k=rsa; p=ABC"]];
      return [["v=spf1 include:agentmail.to ~all"]];
    },
    async resolveMx(hostname) {
      return [{ exchange: `mx.${hostname}`, priority: 10 }];
    },
  };
}

/** A stand-in for AgentMail: the account endpoints and the two send endpoints. */
async function startProvider() {
  const requests: {
    method: string;
    path: string;
    authorization: string | undefined;
    body: Record<string, unknown>;
  }[] = [];
  const webhooks: Record<string, unknown>[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      const path = (req.url ?? "").split("?")[0] ?? "";
      requests.push({
        method: req.method ?? "",
        path,
        authorization: req.headers.authorization,
        body,
      });
      const json = (status: number, payload: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      if (req.method === "GET" && path === "/v0/inboxes")
        return json(200, {
          count: 3,
          inboxes: [
            { inbox_id: OUT_INBOX, email: OUT_INBOX },
            { inbox_id: REPLY_INBOX_ID, email: REPLY_INBOX },
            { inbox_id: OTHER_INBOX, email: OTHER_INBOX },
          ],
        });
      if (req.method === "GET" && path === "/v0/domains")
        return json(200, {
          count: 1,
          domains: [{ domain_id: "dom_1", domain: "out1.acme.test" }],
        });
      if (req.method === "GET" && path === "/v0/domains/dom_1")
        return json(200, { status: "VERIFIED", records: [] });
      if (req.method === "GET" && path === "/v0/webhooks")
        return json(200, { count: webhooks.length, webhooks });
      if (req.method === "POST" && path === "/v0/webhooks") {
        const created = {
          webhook_id: `wh_${webhooks.length + 1}`,
          url: body["url"],
          event_types: body["event_types"],
          client_id: body["client_id"],
          enabled: true,
          secret: SECRET,
        };
        webhooks.push(created);
        return json(200, created);
      }
      if (req.method === "GET" && path.startsWith("/v0/webhooks/")) {
        const found = webhooks.find(
          (hook) => hook["webhook_id"] === path.split("/").pop(),
        );
        return found ? json(200, found) : json(404, {});
      }
      if (req.method === "DELETE" && path.startsWith("/v0/webhooks/")) {
        const index = webhooks.findIndex(
          (hook) => hook["webhook_id"] === path.split("/").pop(),
        );
        if (index >= 0) webhooks.splice(index, 1);
        return json(200, {});
      }
      if (req.method === "POST" && /\/messages\/(send|.+\/reply)$/.test(path))
        return json(200, {
          message_id: `<am-${randomUUID()}@out1.acme.test>`,
          thread_id: `thr-${randomUUID()}`,
        });
      return json(404, {});
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    webhooks,
    sends: () =>
      requests.filter(
        (request) => request.method === "POST" && request.path.endsWith("/send"),
      ),
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections?.();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

function signed(
  path: string,
  payload: unknown,
  options: { secret?: string; deliveryId?: string; nowMs?: number } = {},
) {
  const body = JSON.stringify(payload);
  const id = options.deliveryId ?? `msg_${randomUUID()}`;
  const timestamp = String(Math.floor((options.nowMs ?? Date.now()) / 1000));
  return new Request(`${PUBLIC_URL}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "svix-id": id,
      "svix-timestamp": timestamp,
      "svix-signature": signStandardWebhook(
        options.secret ?? SECRET,
        id,
        timestamp,
        body,
      ),
    },
    body,
  });
}

const received = (
  inbox: string,
  options: { eventId: string; messageId: string; inReplyTo?: string },
) => ({
  type: "event",
  event_type: "message.received",
  event_id: options.eventId,
  message: {
    inbox_id: inbox,
    thread_id: `thd_${options.messageId}`,
    message_id: options.messageId,
    timestamp: new Date().toISOString(),
    from: "Pat Prospect <pat@prospects.test>",
    to: [inbox],
    subject: "Re: Hi Pat",
    text: "Sounds good, let's talk.",
    ...(options.inReplyTo
      ? { in_reply_to: options.inReplyTo, references: [options.inReplyTo] }
      : {}),
  },
});

async function setUp() {
  const provider = await startProvider();
  const saved: Record<string, string | undefined> = {};
  const env = {
    OWNEVERYTHING_APP_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    OWNEVERYTHING_CONNECTION_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    OWNEVERYTHING_OUTBOUND_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    OWNEVERYTHING_PUBLIC_URL: PUBLIC_URL,
  };
  for (const [name, value] of Object.entries(env)) {
    saved[name] = process.env[name];
    process.env[name] = value;
  }
  const plugins = createDefaultPlugins({
    ...process.env,
    OWNEVERYTHING_AGENTMAIL_API_URL: provider.baseUrl,
  });
  const { platform, organizationId, close } = await createTestPlatform({
    plugins,
    enableApps: ["crm", "outbound", "inbox"],
  });
  clearRecipientMxCache();
  resetSendBarrierCacheForTests();
  const owner = (
    await createMember(platform, organizationId, "owner", { rolePermissions })
  ).principal;
  return {
    provider,
    platform,
    organizationId,
    owner,
    outboundKey: env.OWNEVERYTHING_OUTBOUND_ENCRYPTION_KEY,
    inboxKey: resolveInboxEncryptionKey(process.env)!,
    async close() {
      await close();
      await provider.close();
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    },
  };
}

async function connectAndProvision(platform: Platform, owner: Principal) {
  const ownerCall = call(platform, owner);
  const connected = EmailConnectionView.parse(
    await ownerCall("workspace.email.connection.connect", {
      provider: "agentmail",
      apiKey: CONNECTION_KEY,
    }),
  );
  const provisioned = ProvisionEmailConnectionWebhookResult.parse(
    await ownerCall("workspace.email.connection.provisionWebhook", {
      id: connected.id,
      expectedVersion: connected.version,
    }),
  );
  return provisioned.connection;
}

async function linkedOutboundMailbox(
  platform: Platform,
  owner: Principal,
  connectionId: string,
) {
  const ownerCall = call(platform, owner);
  const sender = EmailSender.parse(
    await ownerCall("workspace.email.sender.register", {
      senderKey: `outbound:${OUT_INBOX}`,
      module: "outbound",
      fromAddress: OUT_INBOX,
      mailLane: "outbound_1to1",
      providerKind: "agentmail",
      transport: ("email" + ".outbound") as EmailTransportKind,
    }),
  );
  await withDnsResolver(dnsResolver(), () =>
    ownerCall("workspace.email.sender.verifyDns", {
      id: sender.id,
      expectedVersion: sender.version,
    }),
  );
  return OutboundMailboxView.parse(
    await ownerCall("outbound.mailbox.register", {
      emailSenderId: sender.id,
      label: "Alex",
      providerKind: "agentmail",
      fromAddress: OUT_INBOX,
      providerInboxId: OUT_INBOX,
      emailConnectionId: connectionId,
      minSpacingSeconds: 10,
    }),
  );
}

/** A first step prepared and approved for each recipient, not yet sent. */
async function prepareApproved(
  context: Awaited<ReturnType<typeof setUp>>,
  mailboxId: string,
  recipients: readonly string[],
) {
  const { platform, owner } = context;
  const ownerCall = call(platform, owner);
  const seq = OutboundSequence.parse(
    await ownerCall("outbound.sequence.create", {
      name: `Sequence ${randomUUID().slice(0, 6)}`,
      senderMailboxIds: [mailboxId],
      approvalMode: "full_batch",
      minJitterSeconds: 0,
      maxJitterSeconds: 0,
      sendWindowStartHour: 0,
      sendWindowEndHour: 24,
      sendWindowTz: "UTC",
    }),
  );
  await ownerCall("outbound.sequence.step.upsert", {
    sequenceId: seq.id,
    stepOrder: 1,
    subjectTemplate: "Hi {{firstName}}",
    bodyTemplate: "Plain text body for {{firstName}}",
  });
  await ownerCall("outbound.sequence.step.upsert", {
    sequenceId: seq.id,
    stepOrder: 2,
    delayDays: 2,
    subjectTemplate: "Follow up {{firstName}}",
    bodyTemplate: "Checking back {{firstName}}",
  });
  const loaded = OutboundSequence.parse(
    await ownerCall("outbound.sequence.get", { id: seq.id }),
  );
  await ownerCall("outbound.sequence.setStatus", {
    id: seq.id,
    expectedVersion: loaded.version,
    status: "active",
  });
  const contactIds: string[] = [];
  for (const email of recipients)
    contactIds.push(
      ContactRecord.parse(
        await ownerCall("crm.contact.create", {
          displayName: email.split("@")[0],
          email,
        }),
      ).id,
    );
  await ownerCall("outbound.sequence.enrollContacts", {
    sequenceId: seq.id,
    contactIds,
  });
  const prepared = PrepareSequenceBatchResult.parse(
    await ownerCall("outbound.sequence.prepareBatch", {
      sequenceId: seq.id,
      stepOrder: 1,
      limit: 10,
    }),
  );
  await drainEvents(platform);
  for (const delivery of z
    .array(OutboundDelivery)
    .parse(
      await ownerCall("outbound.delivery.list", { ids: prepared.deliveryIds }),
    ))
    await ownerCall("workspace.approval.approve", { id: delivery.approvalId! });
  await drainEvents(platform);
  return { sequenceId: seq.id };
}

/** Runs the Outbound worker `times` times and returns the sequence's deliveries. */
async function dispatch(
  context: Awaited<ReturnType<typeof setUp>>,
  sequenceId: string,
  times: number,
) {
  const { platform, organizationId, owner, outboundKey } = context;
  const resolver = dnsResolver();
  for (let index = 0; index < times; index += 1) {
    await platform.db
      .update(outboundMailboxes)
      .set({ lastSentAt: null, nextEligibleSendAt: null })
      .where(eq(outboundMailboxes.organizationId, organizationId));
    await withDnsResolver(resolver, () =>
      runOutboundSequenceOnce(platform, organizationId, {
        encryptionKey: outboundKey,
        dnsResolver: resolver,
      }),
    );
  }
  return z.array(OutboundDelivery).parse(
    await call(platform, owner)("outbound.delivery.list", { sequenceId }),
  );
}

/** One approved, sent first step to each recipient, in order. */
async function sendSequence(
  context: Awaited<ReturnType<typeof setUp>>,
  mailboxId: string,
  recipients: readonly string[],
) {
  const { sequenceId } = await prepareApproved(context, mailboxId, recipients);
  return {
    sequenceId,
    deliveries: await dispatch(context, sequenceId, recipients.length),
  };
}

test(
  "one connection wires Outbound and Inbox: sends use its key, and one verified webhook feeds replies, stop-on-reply, bounces and complaints",
  { skip },
  async () => {
    assert.ok(EmailConnectionWebhookRoute);
    const context = await setUp();
    const { platform, organizationId, owner, provider, inboxKey } = context;
    const ownerCall = call(platform, owner);
    try {
      const connection = await connectAndProvision(platform, owner);
      const hookPath = `/webhooks/email/agentmail/${connection.id}`;
      assert.equal(connection.hasWebhookSecret, true);
      assert.equal(connection.webhookMode, "auto");
      assert.deepEqual(
        connection.discovery?.inboxes.items.map((inbox) => [
          inbox.inboxId,
          inbox.email,
        ]),
        [
          [OUT_INBOX, OUT_INBOX],
          [REPLY_INBOX_ID, REPLY_INBOX],
          [OTHER_INBOX, OTHER_INBOX],
        ],
      );
      // The provider was told to deliver to this workspace's own address.
      assert.equal(provider.webhooks.length, 1);
      assert.equal(provider.webhooks[0]!["url"], `${PUBLIC_URL}${hookPath}`);
      assert.deepEqual(provider.webhooks[0]!["event_types"], [
        "message.received",
        "message.bounced",
        "message.complained",
      ]);

      /* ---- Inbox: a linked mailbox, private to a member who holds the key ---- */
      const inboxMailbox = InboxResult.parse(
        await ownerCall("inbox.mailbox.configureWebhook", {
          name: "Alex replies",
          provider: "agentmail",
          email: OUT_INBOX,
          providerInboxId: OUT_INBOX,
          emailConnectionId: connection.id,
        }),
      );
      const setup = InboxSetup.parse(await ownerCall("inbox.setup.get", {}));
      const linked = setup.mailboxes.find((m) => m.id === inboxMailbox.id)!;
      assert.equal(linked.connected, true);
      assert.equal(linked.emailConnectionId, connection.id);
      assert.equal(linked.hasApiKey, false);
      assert.equal(linked.hasWebhookSecret, false);

      // Another owner did not supply the key, so cannot point a mailbox at
      // the account and read mail that is not theirs.
      const second = (
        await createMember(platform, organizationId, "owner", {
          rolePermissions,
        })
      ).principal;
      await expectActionError(
        call(platform, second)("inbox.mailbox.configureWebhook", {
          name: "Someone else's mail",
          provider: "agentmail",
          email: OTHER_INBOX,
          providerInboxId: OTHER_INBOX,
          emailConnectionId: connection.id,
        }),
        "INVALID_INPUT",
        /not available to you/,
      );
      // Nor replace the signing secret, which would let them sign deliveries
      // into the mailbox above; nor re-register the webhook.
      const forged = `whsec_${Buffer.alloc(24, 3).toString("base64")}`;
      for (const [name, extra] of [
        ["workspace.email.connection.setWebhookSecret", { webhookSecret: forged }],
        ["workspace.email.connection.provisionWebhook", {}],
      ] as const)
        await expectActionError(
          call(platform, second)(name, {
            id: connection.id,
            expectedVersion: connection.version,
            ...extra,
          }),
          "FORBIDDEN",
          /API key/,
        );
      // One provider inbox feeds one mailbox.
      await expectActionError(
        ownerCall("inbox.mailbox.configureWebhook", {
          name: "Duplicate",
          provider: "agentmail",
          email: OUT_INBOX,
          providerInboxId: OUT_INBOX.toUpperCase(),
          emailConnectionId: connection.id,
        }),
        "CONFLICT",
      );
      // A mailbox has one source for its secrets.
      await expectActionError(
        ownerCall("inbox.mailbox.configureWebhook", {
          name: "Both",
          provider: "agentmail",
          email: REPLY_INBOX,
          providerInboxId: REPLY_INBOX_ID,
          emailConnectionId: connection.id,
          apiKey: LEGACY_KEY,
        }),
        "INVALID_INPUT",
        /not both/,
      );

      /* ---- Outbound: a linked mailbox that stores no key ---- */
      const box = await linkedOutboundMailbox(platform, owner, connection.id);
      assert.equal(box.emailConnectionId, connection.id);
      assert.equal(box.hasApiKey, false);
      const [boxRow] = await platform.db
        .select()
        .from(outboundMailboxes)
        .where(eq(outboundMailboxes.id, box.id));
      assert.equal(boxRow?.apiKeyEncrypted, null);
      await expectActionError(
        ownerCall("outbound.mailbox.update", {
          id: box.id,
          expectedVersion: box.version,
          apiKey: LEGACY_KEY,
        }),
        "INVALID_INPUT",
        /Unlink/,
      );
      // Sending policy judges the address; the provider sends from the inbox.
      // The two must be one inbox, so a mailbox cannot be pointed at another
      // inbox of the account, by itself or along with anything else.
      await expectActionError(
        ownerCall("outbound.mailbox.update", {
          id: box.id,
          expectedVersion: box.version,
          providerInboxId: OTHER_INBOX,
        }),
        "INVALID_INPUT",
        /not the inbox of this mailbox's address/,
      );
      await expectActionError(
        ownerCall("inbox.mailbox.configureWebhook", {
          name: "Crossed",
          provider: "agentmail",
          email: REPLY_INBOX,
          providerInboxId: OTHER_INBOX,
          emailConnectionId: connection.id,
        }),
        "INVALID_INPUT",
        /not the inbox of this mailbox's address/,
      );
      // A delivery verified for one connection is not recorded into a
      // mailbox linked to another, or through the route for unlinked ones.
      for (const emailConnectionId of [randomUUID(), undefined])
        assert.equal(
          (
            (await platform.runtime.execute(
              "inbox.email.ingest",
              {
                mailboxId: inboxMailbox.id,
                ...(emailConnectionId ? { emailConnectionId } : {}),
                message: {
                  provider: "agentmail",
                  providerMessageId: `<crossed-${randomUUID()}@prospects.test>`,
                  providerThreadId: null,
                  internetMessageId: null,
                  inReplyTo: null,
                  references: [],
                  inbox: OUT_INBOX,
                  from: "Pat <pat@prospects.test>",
                  fromAddress: "pat@prospects.test",
                  to: [OUT_INBOX],
                  subject: "Hello",
                  text: "Hi",
                  truncated: false,
                  hasAttachments: false,
                  sentAt: new Date().toISOString(),
                },
              },
              {
                organizationId,
                actor: { kind: "service", id: "inbox.inbound" },
                permissions: ["inbox:run"],
              },
              randomUUID(),
            )) as { outcome: string }
          ).outcome,
          "ignored",
        );

      const sent = await sendSequence(context, box.id, [
        "pat@prospects.test",
        "bounce@prospects.test",
        "complain@prospects.test",
      ]);
      const accepted = sent.deliveries.filter(
        (delivery) => delivery.status === "accepted",
      );
      assert.equal(accepted.length, 3);
      // Every send carried the connection's key and went out from its inbox.
      assert.equal(provider.sends().length, 3);
      for (const send of provider.sends()) {
        assert.equal(send.authorization, `Bearer ${CONNECTION_KEY}`);
        assert.equal(
          send.path,
          `/v0/inboxes/${encodeURIComponent(OUT_INBOX)}/messages/send`,
        );
      }
      const byRecipient = (email: string) =>
        accepted.find((delivery) => delivery.recipientNormalized === email)!;
      const toPat = byRecipient("pat@prospects.test");
      const toBounce = byRecipient("bounce@prospects.test");
      const toComplain = byRecipient("complain@prospects.test");

      const hook = createEmailConnectionWebhookHandler({
        db: platform.db,
        runtime: platform.runtime,
        organizationId,
      });
      const post = async (request: Request, id = connection.id) => {
        const response = await hook(request, "agentmail", id);
        return {
          status: response.status,
          body: (await response.json()) as {
            ok?: boolean;
            outcome?: string;
            consumers?: { consumer: string; outcome: string }[];
          },
        };
      };

      /* ---- The webhook answers nothing it cannot verify, all alike ---- */
      const reply = received(OUT_INBOX, {
        eventId: "evt_reply_1",
        messageId: "<reply-1@prospects.test>",
        inReplyTo: toPat.internetMessageId ?? toPat.providerMessageId!,
      });
      const unsigned = await hook(
        new Request(`${PUBLIC_URL}${hookPath}`, {
          method: "POST",
          body: JSON.stringify(reply),
        }),
        "agentmail",
        connection.id,
      );
      assert.equal(unsigned.status, 401);
      const refusals = [
        // Signed with another secret.
        await post(
          signed(hookPath, reply, {
            secret: `whsec_${Buffer.alloc(24, 9).toString("base64")}`,
          }),
        ),
        // A connection that does not exist.
        await post(signed(hookPath, reply), randomUUID()),
        // Not a connection ID at all.
        await post(signed(hookPath, reply), "not-a-uuid"),
        // Outside the replay window.
        await post(
          signed(hookPath, reply, { nowMs: Date.now() - 10 * 60 * 1000 }),
        ),
      ];
      for (const refusal of refusals) {
        assert.equal(refusal.status, 401);
        assert.deepEqual(refusal.body, { error: "Invalid webhook signature" });
      }
      assert.equal((await hook(signed(hookPath, reply), "resend", connection.id)).status, 401);
      // Too large is too large whether or not the connection exists.
      const huge = { ...reply, pad: "x".repeat(MAX_EMAIL_CONNECTION_WEBHOOK_BYTES) };
      assert.equal((await post(signed(hookPath, huge))).status, 413);
      assert.equal((await post(signed(hookPath, huge), randomUUID())).status, 413);
      assert.equal(
        (
          await hook(
            new Request(`${PUBLIC_URL}${hookPath}`, { method: "GET" }),
            "agentmail",
            connection.id,
          )
        ).status,
        405,
      );
      // Nothing above was recorded.
      // Mail that was received, as opposed to replies this workspace sent.
      const stored = () =>
        platform.db
          .select()
          .from(inboxMessages)
          .where(
            and(
              eq(inboxMessages.organizationId, organizationId),
              eq(inboxMessages.direction, "inbound"),
            ),
          );
      assert.equal((await stored()).length, 0);
      const [unverified] = await platform.db
        .select()
        .from(workspaceEmailConnections)
        .where(eq(workspaceEmailConnections.id, connection.id));
      assert.equal(unverified?.webhookVerifiedAt, null);

      /* ---- A reply: recorded in Inbox, and it stops the sequence ---- */
      const recorded = await post(signed(hookPath, reply));
      assert.equal(recorded.status, 200);
      assert.deepEqual(recorded.body.consumers, [
        { consumer: "inbox", outcome: "recorded" },
      ]);
      assert.equal((await stored()).length, 1);
      await drainEvents(platform);
      const halted = OutboundEnrollment.parse(
        await ownerCall("outbound.enrollment.get", { id: toPat.enrollmentId }),
      );
      assert.equal(halted.status, "halted_reply");
      const [verified] = await platform.db
        .select()
        .from(workspaceEmailConnections)
        .where(eq(workspaceEmailConnections.id, connection.id));
      assert.ok(verified?.webhookVerifiedAt, "a signed delivery proves the webhook");

      // The provider delivers at least once: the same event under a new
      // delivery ID is the same event.
      const again = await post(signed(hookPath, reply));
      assert.equal(again.status, 200);
      assert.equal((await stored()).length, 1);

      // Mail for another inbox of the same account has nowhere to go: no
      // mailbox is linked for it, and it is not put in somebody else's.
      const elsewhere = await post(
        signed(
          hookPath,
          received(OTHER_INBOX, {
            eventId: "evt_other_1",
            messageId: "<other-1@prospects.test>",
          }),
        ),
      );
      assert.equal(elsewhere.status, 200);
      assert.equal(elsewhere.body.outcome, "ignored");
      assert.equal((await stored()).length, 1);
      // Spam and unauthenticated mail arrive as their own event types.
      const spam = await post(
        signed(hookPath, {
          ...received(OUT_INBOX, {
            eventId: "evt_spam_1",
            messageId: "<spam-1@prospects.test>",
          }),
          event_type: "message.received.spam",
        }),
      );
      assert.equal(spam.body.outcome, "ignored");
      assert.equal((await stored()).length, 1);

      /* ---- A bounce and a complaint: Outbound feedback and suppressions ---- */
      // A bounce that names another inbox does not touch this delivery.
      const misattributed = await post(
        signed(hookPath, {
          event_type: "message.bounced",
          event_id: "evt_bounce_wrong_inbox",
          bounce: {
            inbox_id: OTHER_INBOX,
            type: "Permanent",
            message_id: toBounce.providerMessageId,
            recipients: [{ address: "bounce@prospects.test", status: "bounced" }],
          },
        }),
      );
      assert.deepEqual(misattributed.body.consumers, [
        { consumer: "outbound", outcome: "unmatched" },
      ]);
      assert.equal(
        await findActiveSuppression(
          platform.db,
          organizationId,
          "bounce@prospects.test",
          ["marketing_all"],
        ),
        null,
      );

      // Nor does a bounce that names no inbox at all.
      const anonymous = await post(
        signed(hookPath, {
          event_type: "message.bounced",
          event_id: "evt_bounce_no_inbox",
          bounce: { type: "Permanent", message_id: toBounce.providerMessageId },
        }),
      );
      assert.deepEqual(anonymous.body.consumers, [
        { consumer: "outbound", outcome: "unmatched" },
      ]);

      const bounce = {
        event_type: "message.bounced",
        event_id: "evt_bounce_1",
        bounce: {
          inbox_id: OUT_INBOX,
          type: "Permanent",
          sub_type: "General",
          message_id: toBounce.providerMessageId,
          recipients: [{ address: "bounce@prospects.test", status: "bounced" }],
        },
      };
      const bounced = await post(signed(hookPath, bounce));
      assert.equal(bounced.status, 200);
      assert.deepEqual(bounced.body.consumers, [
        { consumer: "outbound", outcome: "recorded" },
      ]);
      assert.ok(
        await findActiveSuppression(
          platform.db,
          organizationId,
          "bounce@prospects.test",
          ["marketing_all"],
        ),
      );
      assert.equal(
        OutboundEnrollment.parse(
          await ownerCall("outbound.enrollment.get", {
            id: toBounce.enrollmentId,
          }),
        ).status,
        "halted_bounced",
      );
      // Delivered again, it is answered from the first delivery's receipt:
      // the same answer, and the bounce is counted once.
      const senderBounces = async () =>
        (
          await platform.db
            .select({ total: emailSenders.bouncedCountTotal })
            .from(emailSenders)
            .where(eq(emailSenders.organizationId, organizationId))
        ).reduce((sum, row) => sum + row.total, 0);
      const bouncesBefore = await senderBounces();
      assert.deepEqual((await post(signed(hookPath, bounce))).body.consumers, [
        { consumer: "outbound", outcome: "recorded" },
      ]);
      assert.equal(await senderBounces(), bouncesBefore);
      assert.equal(bouncesBefore, 1);
      // A soft bounce is not feedback.
      assert.equal(
        (
          await post(
            signed(hookPath, {
              event_type: "message.bounced",
              event_id: "evt_soft_1",
              bounce: {
                inbox_id: OUT_INBOX,
                type: "Transient",
                message_id: toComplain.providerMessageId,
              },
            }),
          )
        ).body.outcome,
        "ignored",
      );
      const complained = await post(
        signed(hookPath, {
          event_type: "message.complained",
          event_id: "evt_complaint_1",
          complaint: {
            inbox_id: OUT_INBOX,
            type: "abuse",
            message_id: toComplain.providerMessageId,
            recipients: ["complain@prospects.test"],
          },
        }),
      );
      assert.deepEqual(complained.body.consumers, [
        { consumer: "outbound", outcome: "recorded" },
      ]);
      assert.ok(
        await findActiveSuppression(
          platform.db,
          organizationId,
          "complain@prospects.test",
          ["marketing_all"],
        ),
      );

      /* ---- Inbox replies from a linked mailbox use the connection's key ---- */
      // The provider lists this address under its own inbox ID. The address
      // standing in for that ID is refused: events name the inbox by ID, so
      // a mailbox linked by address would receive nothing.
      await expectActionError(
        ownerCall("inbox.mailbox.configureWebhook", {
          name: "By address",
          provider: "agentmail",
          email: REPLY_INBOX,
          providerInboxId: REPLY_INBOX,
          emailConnectionId: connection.id,
        }),
        "INVALID_INPUT",
        /not the inbox of this mailbox's address/,
      );
      const replyBox = InboxResult.parse(
        await ownerCall("inbox.mailbox.configureWebhook", {
          name: "Hello",
          provider: "agentmail",
          email: REPLY_INBOX,
          providerInboxId: REPLY_INBOX_ID,
          emailConnectionId: connection.id,
        }),
      );
      const composed = InboxComposeResult.parse(
        await ownerCall("inbox.message.compose", {
          mailboxId: replyBox.id,
          to: "customer@clients.test",
          subject: "Welcome",
          body: "Glad to have you.",
        }),
      );
      await ownerCall("inbox.reply.approve", {
        id: composed.id,
        expectedVersion: composed.version,
      });
      const before = provider.sends().length;
      await runInboxOnce(platform, organizationId, inboxKey);
      assert.equal(provider.sends().length, before + 1);
      const inboxSend = provider.sends().at(-1)!;
      assert.equal(inboxSend.authorization, `Bearer ${CONNECTION_KEY}`);
      // The provider is addressed by its own inbox ID; sending policy and the
      // ledger were given the mailbox's address, not that opaque ID.
      assert.equal(
        inboxSend.path,
        `/v0/inboxes/${REPLY_INBOX_ID}/messages/send`,
      );
      const [ledger] = await platform.db
        .select({ fromAddress: emailDispatches.fromAddress })
        .from(emailDispatches)
        .where(
          and(
            eq(emailDispatches.organizationId, organizationId),
            eq(emailDispatches.sourceRecordId, composed.id),
          ),
        );
      assert.equal(ledger?.fromAddress, REPLY_INBOX);
      assert.equal(
        InboxThreadDetail.parse(
          await ownerCall("inbox.thread.get", { id: composed.threadId }),
        ).replies[0]?.status,
        "sent",
      );

      /* ---- Disconnected: nothing is received and nothing is sent ---- */
      const queued = InboxComposeResult.parse(
        await ownerCall("inbox.message.compose", {
          mailboxId: replyBox.id,
          to: "customer@clients.test",
          subject: "One more thing",
          body: "This one is approved but never leaves.",
        }),
      );
      await ownerCall("inbox.reply.approve", {
        id: queued.id,
        expectedVersion: queued.version,
      });
      const [current] = z
        .array(EmailConnectionView)
        .parse(await ownerCall("workspace.email.connection.list", {}));
      const gone = EmailConnectionView.parse(
        await ownerCall("workspace.email.connection.disconnect", {
          id: connection.id,
          expectedVersion: current!.version,
        }),
      );
      assert.equal(gone.status, "disconnected");
      // The webhook this server registered was removed at the provider.
      assert.equal(provider.webhooks.length, 0);

      const afterDisconnect = await post(
        signed(
          hookPath,
          received(OUT_INBOX, {
            eventId: "evt_reply_2",
            messageId: "<reply-2@prospects.test>",
          }),
        ),
      );
      assert.equal(afterDisconnect.status, 401);
      assert.equal((await stored()).length, 1);

      const sendsBefore = provider.sends().length;
      await runInboxOnce(platform, organizationId, inboxKey);
      assert.equal(provider.sends().length, sendsBefore);
      assert.notEqual(
        InboxThreadDetail.parse(
          await ownerCall("inbox.thread.get", { id: queued.threadId }),
        ).replies[0]?.status,
        "sent",
      );
    } finally {
      await context.close();
    }
  },
);

test(
  "a disconnected connection pauses Outbound instead of sending, and legacy mailboxes and routes are untouched",
  { skip },
  async () => {
    const context = await setUp();
    const { platform, organizationId, owner, provider, inboxKey } = context;
    const ownerCall = call(platform, owner);
    try {
      // Until the connection has a webhook, a mailbox is not moved to it:
      // linking erases the mailbox's own signing secret.
      const unready = EmailConnectionView.parse(
        await ownerCall("workspace.email.connection.connect", {
          provider: "agentmail",
          apiKey: CONNECTION_KEY,
        }),
      );
      await expectActionError(
        ownerCall("inbox.mailbox.configureWebhook", {
          name: "Too early",
          provider: "agentmail",
          email: OUT_INBOX,
          providerInboxId: OUT_INBOX,
          emailConnectionId: unready.id,
        }),
        "INVALID_INPUT",
        /webhook/,
      );
      const connection = await connectAndProvision(platform, owner);
      assert.equal(connection.id, unready.id);
      const hookPath = `/webhooks/email/agentmail/${connection.id}`;
      const hook = createEmailConnectionWebhookHandler({
        db: platform.db,
        runtime: platform.runtime,
        organizationId,
      });

      /* ---- A mailbox with its own key keeps sending with it ---- */
      const legacySender = EmailSender.parse(
        await ownerCall("workspace.email.sender.register", {
          senderKey: "legacy-out",
          module: "outbound",
          fromAddress: "legacy@out2.acme.test",
          mailLane: "outbound_1to1",
          providerKind: "agentmail",
          transport: ("email" + ".outbound") as EmailTransportKind,
        }),
      );
      await withDnsResolver(dnsResolver(), () =>
        ownerCall("workspace.email.sender.verifyDns", {
          id: legacySender.id,
          expectedVersion: legacySender.version,
        }),
      );
      const legacyBox = OutboundMailboxView.parse(
        await ownerCall("outbound.mailbox.register", {
          emailSenderId: legacySender.id,
          label: "Legacy",
          providerKind: "agentmail",
          fromAddress: "legacy@out2.acme.test",
          apiKey: LEGACY_KEY,
          minSpacingSeconds: 10,
        }),
      );
      assert.equal(legacyBox.emailConnectionId, null);
      assert.equal(legacyBox.hasApiKey, true);
      const legacySent = await sendSequence(context, legacyBox.id, [
        "old@prospects.test",
      ]);
      assert.equal(legacySent.deliveries[0]?.status, "accepted");
      assert.equal(provider.sends().at(-1)!.authorization, `Bearer ${LEGACY_KEY}`);

      // A bounce on the connection's webhook says nothing about mail the
      // connection did not send.
      const crossed = await hook(
        signed(hookPath, {
          event_type: "message.bounced",
          event_id: "evt_cross_1",
          bounce: {
            inbox_id: "legacy@out2.acme.test",
            type: "Permanent",
            message_id: legacySent.deliveries[0]!.providerMessageId,
          },
        }),
        "agentmail",
        connection.id,
      );
      assert.deepEqual(
        ((await crossed.json()) as { consumers: unknown }).consumers,
        [{ consumer: "outbound", outcome: "unmatched" }],
      );
      assert.equal(
        await findActiveSuppression(
          platform.db,
          organizationId,
          "old@prospects.test",
          ["marketing_all"],
        ),
        null,
      );

      // A bounce notice that arrives as mail in a linked mailbox is evidence
      // about that connection's own mail only: naming the legacy delivery's
      // Message-ID suppresses nobody.
      const linkedInbox = InboxResult.parse(
        await ownerCall("inbox.mailbox.configureWebhook", {
          name: "Linked",
          provider: "agentmail",
          email: OUT_INBOX,
          providerInboxId: OUT_INBOX,
          emailConnectionId: connection.id,
        }),
      );
      const legacyMessageId =
        legacySent.deliveries[0]!.internetMessageId ??
        legacySent.deliveries[0]!.providerMessageId!;
      const notice = await hook(
        signed(hookPath, {
          type: "event",
          event_type: "message.received",
          event_id: "evt_dsn_1",
          message: {
            inbox_id: OUT_INBOX,
            thread_id: "thd_dsn_1",
            message_id: "<dsn-1@mail.example.net>",
            timestamp: new Date().toISOString(),
            from: "Mail Delivery Subsystem <mailer-daemon@mail.example.net>",
            to: [OUT_INBOX],
            subject: "Undelivered Mail Returned to Sender",
            text: "The address was not found.",
            in_reply_to: legacyMessageId,
            references: [legacyMessageId],
          },
        }),
        "agentmail",
        connection.id,
      );
      assert.equal(notice.status, 200);
      await drainEvents(platform);
      assert.equal(
        await findActiveSuppression(
          platform.db,
          organizationId,
          "old@prospects.test",
          ["marketing_all"],
        ),
        null,
      );
      // It is still mail that answers the sequence, so it stops it, as any
      // reply does. It is not recorded as a bounce.
      assert.equal(
        OutboundEnrollment.parse(
          await ownerCall("outbound.enrollment.get", {
            id: legacySent.deliveries[0]!.enrollmentId,
          }),
        ).status,
        "halted_reply",
      );

      /* ---- The legacy outbound webhook still records it ---- */
      const legacySecret = `whsec_${randomBytes(24).toString("base64")}`;
      await ownerCall("workspace.app.configure", {
        appId: "outbound",
        secrets: { emailWebhookSigningSecret: legacySecret },
      });
      const legacyHook = createOutboundEmailWebhookHandler(
        { runtime: platform.runtime, db: platform.db },
        { organizationId },
      );
      const legacyResponse = await legacyHook(
        signed(
          "/webhooks/email/outbound",
          {
            event_type: "message.bounced",
            event_id: "evt_legacy_1",
            bounce: {
              type: "Permanent",
              message_id: legacySent.deliveries[0]!.providerMessageId,
            },
          },
          { secret: legacySecret },
        ),
      );
      assert.equal(legacyResponse.status, 200);
      assert.equal(
        ((await legacyResponse.json()) as { recorded: boolean }).recorded,
        true,
      );

      /* ---- The legacy per-mailbox inbox webhook still works ---- */
      const mailboxSecret = `whsec_${randomBytes(24).toString("base64")}`;
      const legacyInbox = InboxResult.parse(
        await ownerCall("inbox.mailbox.configureWebhook", {
          name: "Legacy inbox",
          provider: "agentmail",
          email: "legacy@out2.acme.test",
          providerInboxId: "legacy@out2.acme.test",
          webhookSecret: mailboxSecret,
          apiKey: LEGACY_KEY,
        }),
      );
      const legacyInboxHook = createInboxEmailWebhookHandler({
        db: platform.db,
        runtime: platform.runtime,
        organizationId,
        encryptionKey: inboxKey,
      });
      const legacyPath = `/api/inbox/email/agentmail/${legacyInbox.id}`;
      const legacyMail = received("legacy@out2.acme.test", {
        eventId: "evt_legacy_mail_1",
        messageId: "<legacy-mail-1@prospects.test>",
      });
      const viaLegacy = await legacyInboxHook(
        signed(legacyPath, legacyMail, { secret: mailboxSecret }),
        "agentmail",
        legacyInbox.id,
      );
      assert.equal(viaLegacy.status, 200);
      // The connection's webhook does not feed a mailbox that is not linked
      // to it, even for the same account's mail.
      const viaConnection = await hook(
        signed(hookPath, legacyMail),
        "agentmail",
        connection.id,
      );
      assert.equal(
        ((await viaConnection.json()) as { outcome: string }).outcome,
        "ignored",
      );
      // And a linked mailbox cannot be reached through the per-mailbox route:
      // it holds no secret of its own.
      const viaWrongRoute = await legacyInboxHook(
        signed(
          `/api/inbox/email/agentmail/${linkedInbox.id}`,
          received(OUT_INBOX, {
            eventId: "evt_wrong_route",
            messageId: "<wrong-route@prospects.test>",
          }),
        ),
        "agentmail",
        linkedInbox.id,
      );
      assert.equal(viaWrongRoute.status, 401);

      /* ---- A step approved for one key is not sent with another ---- */
      // Prepared and approved while the mailbox held its own key...
      const approvedEarlier = await prepareApproved(context, legacyBox.id, [
        "queued@prospects.test",
      ]);

      /* ---- Moving a legacy mailbox to the connection erases its copy ---- */
      const moved = OutboundMailboxView.parse(
        await ownerCall("outbound.mailbox.update", {
          id: legacyBox.id,
          expectedVersion: (
            OutboundMailboxView.parse(
              await ownerCall("outbound.mailbox.get", { id: legacyBox.id }),
            )
          ).version,
          providerInboxId: "legacy@out2.acme.test",
          emailConnectionId: connection.id,
        }),
      );
      assert.equal(moved.emailConnectionId, connection.id);
      assert.equal(moved.hasApiKey, false);
      assert.equal(moved.credentialVersion, legacyBox.credentialVersion + 1);
      // ...so after the move it is refused, not sent with the connection's
      // key, and needs preparing and approving again.
      const sendsBeforeMove = provider.sends().length;
      const stale = await dispatch(context, approvedEarlier.sequenceId, 1);
      assert.equal(provider.sends().length, sendsBeforeMove);
      assert.equal(stale[0]?.status, "blocked");
      assert.equal(stale[0]?.blockReason, "mailbox_credential_changed");
      // Prepared and approved again, the same step is bound to the mailbox
      // as it is linked now and goes out with the connection's key.
      const again = PrepareSequenceBatchResult.parse(
        await ownerCall("outbound.sequence.prepareBatch", {
          sequenceId: approvedEarlier.sequenceId,
          stepOrder: 1,
          limit: 10,
        }),
      );
      assert.deepEqual(again.deliveryIds, [stale[0]!.id]);
      await drainEvents(platform);
      for (const delivery of z
        .array(OutboundDelivery)
        .parse(
          await ownerCall("outbound.delivery.list", { ids: again.deliveryIds }),
        ))
        await ownerCall("workspace.approval.approve", {
          id: delivery.approvalId!,
        });
      await drainEvents(platform);
      const recovered = await dispatch(context, approvedEarlier.sequenceId, 1);
      assert.equal(recovered[0]?.status, "accepted");
      assert.equal(
        provider.sends().at(-1)!.authorization,
        `Bearer ${CONNECTION_KEY}`,
      );
      const movedSent = await sendSequence(context, legacyBox.id, [
        "new@prospects.test",
      ]);
      assert.equal(movedSent.deliveries[0]?.status, "accepted");
      assert.equal(
        provider.sends().at(-1)!.authorization,
        `Bearer ${CONNECTION_KEY}`,
      );

      /* ---- Disconnect: an approved step is paused, never sent keyless ---- */
      const [current] = z
        .array(EmailConnectionView)
        .parse(await ownerCall("workspace.email.connection.list", {}));
      await ownerCall("workspace.email.connection.disconnect", {
        id: connection.id,
        expectedVersion: current!.version,
      });
      const sendsBefore = provider.sends().length;
      const blocked = await sendSequence(context, legacyBox.id, [
        "never@prospects.test",
      ]);
      assert.equal(provider.sends().length, sendsBefore);
      assert.equal(blocked.deliveries[0]?.status, "blocked");
      assert.equal(blocked.deliveries[0]?.blockReason, "credential_unavailable");
      const [enrollment] = await platform.db
        .select()
        .from(outboundEnrollments)
        .where(
          and(
            eq(outboundEnrollments.organizationId, organizationId),
            eq(outboundEnrollments.sequenceId, blocked.sequenceId),
          ),
        );
      assert.equal(enrollment?.status, "paused");
      assert.equal(enrollment?.haltReason, "credential_unavailable");
      // A disconnected connection cannot be linked to.
      await expectActionError(
        ownerCall("outbound.mailbox.update", {
          id: legacyBox.id,
          expectedVersion: OutboundMailboxView.parse(
            await ownerCall("outbound.mailbox.get", { id: legacyBox.id }),
          ).version,
          emailConnectionId: connection.id,
        }),
        "INVALID_INPUT",
        /not available/,
      );
    } finally {
      await context.close();
    }
  },
);
