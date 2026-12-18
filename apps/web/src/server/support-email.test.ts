import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import {
  CompanyRecord,
  ContactRecord,
  BatchApproveWorkspaceApprovalsResult,
  DEFAULT_AGENT_AUTONOMY_POLICY,
  EmailOutboundPort,
  NotificationPage,
  PLUGIN_API_VERSION,
  PendingApprovalOutcome,
  SupportEmailStatus,
  TicketMessagePage,
  TicketRecord,
  TicketReplyResult,
  WorkspaceApproval,
  type EmailOutbound,
  type EmailSendResult,
  type OutboundEmail,
} from "@owneverything/contracts";
import {
  actionReceipts,
  coreSchema,
  personalMcpTokens,
  personalTokenHash,
  signStandardWebhook,
  type Principal,
  type ServerPlugin,
} from "@owneverything/core";
import { setMembership } from "@owneverything/core/auth/admin";
import { corePlugins } from "@owneverything/host/server";
import { createMcpServer } from "@owneverything/mcp";
import { serverPlugin as crm } from "@owneverything/mod-crm/server";
import { createAgentMailWebhookHandler } from "@owneverything/mod-support/agentmail";
import { readSupportEmailSettings } from "@owneverything/mod-support/email";
import { runSupportEmailOnce } from "@owneverything/mod-support/email-worker";
import {
  createSupportServerPlugin,
  serverPlugin as supportWithoutRoleMap,
} from "@owneverything/mod-support/server";
import {
  agentPrincipal,
  call,
  createMember,
  createTestPlatform,
  enableApps,
  expectActionError,
  servicePrincipal,
  skipWithoutDatabase,
  type Platform,
  type TestPlatform,
} from "@owneverything/testing";
import { rolePermissions } from "./role-permissions.ts";

// App secrets are sealed with this key; a real installation sets its own or
// derives one from OWNEVERYTHING_AUTH_SECRET.
process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"] ??= Buffer.alloc(32, 9).toString(
  "base64",
);

const { skip } = skipWithoutDatabase();
const INBOX = "support@example.test";
const API_KEY = "am_test_key_never_sent_anywhere";
const WEBHOOK_SECRET = `whsec_${Buffer.alloc(24, 6).toString("base64")}`;

/** A mail adapter that records what it was asked to send and never leaves the process. */
const mail = {
  sent: [] as { credentials: Readonly<Record<string, string>>; message: OutboundEmail }[],
  next: "sent" as "sent" | "throw" | "reject",
  /** Runs inside `send`, standing in for the moment of the provider call. */
  onSend: undefined as (() => Promise<void>) | undefined,
};
const adapter: EmailOutbound = {
  provider: "agentmail",
  async send({ credentials, message }): Promise<EmailSendResult> {
    mail.sent.push({ credentials, message });
    await mail.onSend?.();
    if (mail.next === "throw")
      throw Object.assign(new Error("socket hang up"), {
        code: "request_failed",
      });
    if (mail.next === "reject") return { status: "rejected", code: "unauthorized" };
    // Like AgentMail, whose message ID is the Message-ID header.
    const id = `<sent-${mail.sent.length}-${randomUUID()}@agentmail.to>`;
    return {
      status: "sent",
      providerMessageId: id,
      internetMessageId: id,
      providerThreadId: `thd_${randomUUID()}`,
    };
  },
};
const mailPlugin: ServerPlugin = {
  manifest: {
    name: "test-mail",
    version: "1.0.0",
    apiVersion: `^${PLUGIN_API_VERSION}`,
    entities: [],
    permissions: [],
    publishes: [],
    subscribes: [],
    actions: [],
    provides: [EmailOutboundPort.key],
  },
  install({ ports }) {
    ports.provide("test-mail", EmailOutboundPort, adapter);
  },
};

let t: TestPlatform;
before(async () => {
  if (skip) return;
  t = await createTestPlatform({
    plugins: [
      ...corePlugins,
      crm,
      createSupportServerPlugin({ rolePermissions }),
      mailPlugin,
    ],
  });
});
after(async () => {
  await t?.close();
});

type Reply = z.infer<typeof TicketReplyResult>;
type Ticket = z.infer<typeof TicketRecord>;

/** A fresh workspace with Support, an owner, an editor, a viewer and a configured email channel. */
async function desk(options: { configure?: boolean } = {}) {
  mail.sent = [];
  mail.next = "sent";
  mail.onSend = undefined;
  const platform = t.platform;
  const organizationId = randomUUID();
  await enableApps(platform, organizationId, ["support", "crm"]);
  const owner = await createMember(platform, organizationId, "owner", {
    rolePermissions,
  });
  const editor = await createMember(platform, organizationId, "editor", {
    rolePermissions,
  });
  const viewer = await createMember(platform, organizationId, "viewer", {
    rolePermissions,
  });
  const asOwner = call(platform, owner.principal);
  const asEditor = call(platform, editor.principal);
  if (options.configure ?? true)
    await asOwner("workspace.app.configure", {
      appId: "support",
      config: { emailInbox: INBOX },
      secrets: { emailApiKey: API_KEY, emailWebhookSecret: WEBHOOK_SECRET },
    });
  const worker = call(
    platform,
    servicePrincipal(organizationId, ["support:mail"], "support.email.worker"),
  );
  const run = () => runSupportEmailOnce(platform, organizationId);
  const hook = createAgentMailWebhookHandler(platform.runtime, {
    organizationId,
    settings: () => readSupportEmailSettings(platform.db, organizationId),
  });
  /** Deliver one signed `message.received` event the way AgentMail does. */
  async function receive(
    message: Record<string, unknown>,
    options: { secret?: string; eventId?: string } = {},
  ) {
    const body = JSON.stringify({
      type: "event",
      event_type: "message.received",
      event_id: options.eventId ?? randomUUID(),
      message: {
        inbox_id: INBOX,
        thread_id: `thd_${randomUUID()}`,
        message_id: `<${randomUUID()}@mail.example.com>`,
        labels: ["received"],
        timestamp: new Date().toISOString(),
        from: "Jane Doe <jane@example.com>",
        to: [`Support <${INBOX}>`],
        subject: "Question about my account",
        text: "I cannot sign in since this morning.",
        ...message,
      },
    });
    const id = `msg_${randomUUID()}`;
    const timestamp = String(Math.floor(Date.now() / 1000));
    const response = await hook(
      new Request("https://workspace.example.test/api/support/email/agentmail", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "svix-id": id,
          "svix-timestamp": timestamp,
          "svix-signature": signStandardWebhook(
            options.secret ?? WEBHOOK_SECRET,
            id,
            timestamp,
            body,
          ),
        },
        body,
      }),
    );
    return {
      status: response.status,
      body: (await response.json()) as { outcome?: string },
      raw: body,
    };
  }
  const conversation = async (ticketId: string, as = asOwner) =>
    TicketMessagePage.parse(await as("support.message.list", { ticketId }));
  const ticketOf = async (id: string) =>
    TicketRecord.parse(await asOwner("support.ticket.get", { id }));
  const tickets = async () =>
    z
      .array(TicketRecord)
      .parse(await asOwner("support.ticket.list", { limit: 100 }));
  /** A ticket with a requester and one saved reply draft. */
  async function drafted(as = asEditor, body = "Thanks, that is fixed now.") {
    const ticket = TicketRecord.parse(
      await as("support.ticket.create", {
        subject: "Cannot sign in",
        requesterEmail: "Jane@Example.com",
      }),
    );
    const draft = TicketReplyResult.parse(
      await as("support.reply.save", { ticketId: ticket.id, body }),
    );
    return { ticket, draft };
  }
  const send = async (reply: Reply, as = asEditor) =>
    TicketReplyResult.parse(
      await as("support.reply.send", {
        id: reply.id,
        expectedVersion: reply.version,
      }),
    );
  return {
    platform,
    organizationId,
    owner,
    editor,
    viewer,
    asOwner,
    asEditor,
    asViewer: call(platform, viewer.principal),
    worker,
    run,
    receive,
    conversation,
    ticketOf,
    tickets,
    drafted,
    send,
  };
}
const events = (platform: Platform, organizationId: string, type: string) =>
  platform.db
    .select()
    .from(coreSchema.outbox)
    .where(
      and(
        eq(coreSchema.outbox.organizationId, organizationId),
        eq(coreSchema.outbox.type, type),
      ),
    );
const receiptText = async (platform: Platform, organizationId: string) =>
  JSON.stringify(
    await platform.db
      .select()
      .from(actionReceipts)
      .where(eq(actionReceipts.organizationId, organizationId)),
  );

test(
  "email settings are app configuration: pasted once by an owner, sealed, read back by the worker and never returned",
  { skip },
  async () => {
    const d = await desk({ configure: false });
    const status = async () =>
      SupportEmailStatus.parse(await d.asOwner("support.email.status", {}));
    assert.deepEqual(await status(), {
      provider: "agentmail",
      inbox: null,
      lastInboundAt: null,
      missing: [
        "Email inbox",
        "Email provider API key",
        "Email webhook signing secret",
      ],
      sendAuthority: true,
      ready: false,
    });
    assert.deepEqual(
      await readSupportEmailSettings(d.platform.db, d.organizationId),
      { inbox: null, apiKey: null, webhookSecret: null },
    );
    // Only an owner changes app settings.
    await expectActionError(
      d.asEditor("workspace.app.configure", {
        appId: "support",
        secrets: { emailApiKey: API_KEY },
      }),
      "FORBIDDEN",
    );
    const configured = (await d.asOwner("workspace.app.configure", {
      appId: "support",
      config: { emailInbox: INBOX },
      secrets: { emailApiKey: API_KEY, emailWebhookSecret: WEBHOOK_SECRET },
    })) as { secretKeys: string[] };
    assert.deepEqual(configured.secretKeys, [
      "emailApiKey",
      "emailWebhookSecret",
    ]);
    assert.deepEqual(await status(), {
      provider: "agentmail",
      inbox: INBOX,
      lastInboundAt: null,
      missing: [],
      sendAuthority: true,
      ready: true,
    });
    // Settings alone prove nothing about the webhook; a verified delivery does.
    assert.equal((await d.receive({})).body.outcome, "created");
    assert.ok((await status()).lastInboundAt);
    // The trusted server path reads the values back, decrypted.
    assert.deepEqual(
      await readSupportEmailSettings(d.platform.db, d.organizationId),
      { inbox: INBOX, apiKey: API_KEY, webhookSecret: WEBHOOK_SECRET },
    );
    // No action result or receipt holds a secret.
    const stored = await receiptText(d.platform, d.organizationId);
    assert.ok(!stored.includes(API_KEY));
    assert.ok(!stored.includes(WEBHOOK_SECRET));
    assert.ok(!JSON.stringify(configured).includes(API_KEY));
    // Rotating one secret keeps the other and needs no restart.
    await d.asOwner("workspace.app.configure", {
      appId: "support",
      secrets: { emailApiKey: `${API_KEY}-rotated` },
    });
    assert.deepEqual(
      await readSupportEmailSettings(d.platform.db, d.organizationId),
      {
        inbox: INBOX,
        apiKey: `${API_KEY}-rotated`,
        webhookSecret: WEBHOOK_SECRET,
      },
    );
  },
);

test(
  "a member sends directly: the action only queues, the worker makes the one provider call and records it",
  { skip },
  async () => {
    const d = await desk();
    const { ticket, draft } = await d.drafted();
    assert.equal(ticket.requesterEmail, "jane@example.com");
    assert.equal(ticket.channel, "internal");
    assert.equal(draft.status, "draft");
    assert.equal(draft.to, "jane@example.com");
    // Editing a draft binds a new version; a stale version cannot be sent.
    const edited = TicketReplyResult.parse(
      await d.asEditor("support.reply.save", {
        ticketId: ticket.id,
        id: draft.id,
        expectedVersion: draft.version,
        to: "jane.doe@example.com",
        body: "Thanks, Jane. That is fixed now.",
      }),
    );
    assert.equal(edited.version, draft.version + 1);
    await expectActionError(d.send(draft), "CONFLICT");
    // A viewer reads the conversation but cannot write or send.
    await expectActionError(
      d.asViewer("support.reply.save", { ticketId: ticket.id, body: "No" }),
      "FORBIDDEN",
    );
    await expectActionError(d.send(edited, d.asViewer), "FORBIDDEN");

    const queued = await d.send(edited);
    assert.equal(queued.status, "queued");
    // Nothing was sent inside the action's transaction.
    assert.equal(mail.sent.length, 0);
    // A queued reply is immutable.
    await expectActionError(
      d.asEditor("support.reply.save", {
        ticketId: ticket.id,
        id: queued.id,
        expectedVersion: queued.version,
        body: "Changed after sending",
      }),
      "CONFLICT",
    );
    await expectActionError(d.send(queued), "CONFLICT");
    assert.equal((await d.ticketOf(ticket.id)).sla.firstRespondedAt, null);

    assert.equal(await d.run(), true);
    assert.equal(mail.sent.length, 1);
    assert.deepEqual(mail.sent[0], {
      credentials: { apiKey: API_KEY },
      message: {
        from: INBOX,
        to: "jane.doe@example.com",
        subject: "Re: Cannot sign in",
        text: "Thanks, Jane. That is fixed now.",
        inReplyTo: null,
        references: [],
        replyToProviderMessageId: null,
        idempotencyKey: `reply:${queued.id}:v${queued.version + 1}`,
      },
    });
    const page = await d.conversation(ticket.id, d.asViewer);
    assert.equal(page.total, 1);
    const [sent] = page.rows;
    assert.equal(sent!.status, "sent");
    assert.equal(sent!.direction, "outbound");
    assert.equal(sent!.from, INBOX);
    assert.equal(sent!.approvedBy, d.editor.userId);
    assert.match(sent!.providerMessageId!, /^<sent-1-/);
    assert.ok(sent!.sentAt);
    assert.equal(sent!.error, null);
    // The first response is stamped when the provider accepted, not when queued.
    assert.ok((await d.ticketOf(ticket.id)).sla.firstRespondedAt);
    // No second call, however often the worker runs.
    assert.equal(await d.run(), false);
    assert.equal(await d.run(), false);
    assert.equal(mail.sent.length, 1);
    // Mutation results and receipts hold no reply text and no credential.
    const stored = await receiptText(d.platform, d.organizationId);
    assert.ok(!stored.includes("That is fixed now"));
    assert.ok(!stored.includes(API_KEY));
    // Events are metadata only.
    const changed = await events(
      d.platform,
      d.organizationId,
      "support.message.changed",
    );
    assert.ok(changed.length >= 4);
    for (const event of changed)
      assert.deepEqual(Object.keys(event.payload as object).sort(), [
        "id",
        "status",
        "ticketId",
        "version",
      ]);
  },
);

test(
  "a reply can be cancelled until the worker claims it, and needs a recipient and a configured channel",
  { skip },
  async () => {
    const d = await desk();
    const { draft } = await d.drafted();
    const queued = await d.send(draft);
    const cancelled = TicketReplyResult.parse(
      await d.asEditor("support.reply.cancel", {
        id: queued.id,
        expectedVersion: queued.version,
      }),
    );
    assert.equal(cancelled.status, "cancelled");
    assert.equal(await d.run(), false);
    assert.equal(mail.sent.length, 0);
    // A cancelled reply returns to draft when it is edited.
    const again = TicketReplyResult.parse(
      await d.asEditor("support.reply.save", {
        ticketId: cancelled.ticketId,
        id: cancelled.id,
        expectedVersion: cancelled.version,
        body: "Second attempt",
      }),
    );
    assert.equal(again.status, "draft");
    // A claimed reply cannot be cancelled.
    const second = await d.send(again);
    const { claim } = (await d.worker("support.email.claim", {})) as {
      claim: { id: string; leaseToken: string; version: number };
    };
    assert.equal(claim.id, second.id);
    await expectActionError(
      d.asEditor("support.reply.cancel", {
        id: second.id,
        expectedVersion: claim.version,
      }),
      "CONFLICT",
    );
    // No requester and no recipient: nothing to address.
    const bare = TicketRecord.parse(
      await d.asEditor("support.ticket.create", { subject: "No address" }),
    );
    await expectActionError(
      d.asEditor("support.reply.save", { ticketId: bare.id, body: "Hello" }),
      "INVALID_INPUT",
      /recipient/,
    );
    // The requester can be named later, and cleared.
    const named = TicketRecord.parse(
      await d.asEditor("support.ticket.update", {
        id: bare.id,
        expectedVersion: bare.version,
        requesterEmail: "Sam@Example.com",
      }),
    );
    assert.equal(named.requesterEmail, "sam@example.com");
    // An unconfigured workspace keeps drafts and refuses to queue them.
    const other = await desk({ configure: false });
    const pending = await other.drafted();
    await expectActionError(
      other.send(pending.draft),
      "INVALID_INPUT",
      /Set up the email channel/,
    );
    assert.equal(mail.sent.length, 0);
  },
);

test(
  "authority is rechecked immediately before the provider call and a blocked reply is never sent",
  { skip },
  async () => {
    const d = await desk();
    // The sender loses their role after queueing: the claim stops it.
    const first = await d.send((await d.drafted()).draft);
    await setMembership(d.platform.db, d.organizationId, d.editor.userId, "viewer");
    assert.equal(await d.run(), true);
    assert.equal(mail.sent.length, 0);
    await setMembership(d.platform.db, d.organizationId, d.editor.userId, "editor");
    const stopped = (await d.conversation(first.ticketId)).rows[0]!;
    assert.equal(stopped.status, "cancelled");
    assert.match(stopped.error!, /Stopped before sending/);

    // The sender loses their role after the claim: the pre-call check stops it.
    const second = await d.send((await d.drafted()).draft);
    const { claim } = (await d.worker("support.email.claim", {})) as {
      claim: { id: string; leaseToken: string; version: number };
    };
    assert.equal(claim.id, second.id);
    assert.ok(await d.worker("support.email.authorize", claim));
    await setMembership(d.platform.db, d.organizationId, d.editor.userId, null);
    assert.equal(await d.worker("support.email.authorize", claim), null);
    await setMembership(d.platform.db, d.organizationId, d.editor.userId, "editor");
    // So does a change of the configured inbox, a wrong lease and a stale version.
    await d.asOwner("workspace.app.configure", {
      appId: "support",
      config: { emailInbox: "other@example.test" },
    });
    assert.equal(await d.worker("support.email.authorize", claim), null);
    await d.asOwner("workspace.app.configure", {
      appId: "support",
      config: { emailInbox: INBOX },
    });
    assert.ok(await d.worker("support.email.authorize", claim));
    assert.equal(
      await d.worker("support.email.authorize", {
        ...claim,
        leaseToken: randomUUID(),
      }),
      null,
    );
    assert.equal(
      await d.worker("support.email.authorize", {
        ...claim,
        version: claim.version + 1,
      }),
      null,
    );
    await d.worker("support.email.finish", { ...claim, outcome: "blocked" });
    assert.equal(
      (await d.conversation(second.ticketId)).rows[0]!.status,
      "cancelled",
    );

    // Merging the ticket after queueing stops the send too.
    const third = await d.drafted();
    const keeper = TicketRecord.parse(
      await d.asEditor("support.ticket.create", { subject: "Keeper" }),
    );
    await d.send(third.draft);
    await d.asEditor("support.ticket.merge", {
      sourceId: third.ticket.id,
      sourceExpectedVersion: third.ticket.version,
      targetId: keeper.id,
      targetExpectedVersion: keeper.version,
    });
    assert.equal(await d.run(), true);
    assert.equal(mail.sent.length, 0);
    await expectActionError(
      d.asEditor("support.reply.save", {
        ticketId: third.ticket.id,
        body: "On a merged ticket",
      }),
      "INVALID_INPUT",
      /merged/,
    );

    // Only the worker's own service identity may drive these actions.
    for (const principal of [
      d.owner.principal,
      servicePrincipal(d.organizationId, ["support:mail"], "another.service"),
    ] as Principal[])
      await expectActionError(
        call(d.platform, principal)("support.email.claim", {}),
        "FORBIDDEN",
      );
    // Support composed without the role map never sends.
    const bare = await createTestPlatform({
      plugins: [...corePlugins, crm, supportWithoutRoleMap, mailPlugin],
      organizationId: d.organizationId,
    });
    try {
      const fourth = await d.drafted();
      await expectActionError(
        call(bare.platform, d.editor.principal)("support.reply.send", {
          id: fourth.draft.id,
          expectedVersion: fourth.draft.version,
        }),
        "INVALID_INPUT",
        /role map/,
      );
      // A reply queued by a complete composition is stopped, not sent.
      await d.send(fourth.draft);
      assert.equal(
        await runSupportEmailOnce(bare.platform, d.organizationId),
        true,
      );
      assert.equal(mail.sent.length, 0);
    } finally {
      await bare.close();
    }
  },
);

test(
  "an outcome that cannot be confirmed is uncertain, is never retried, and is reconciled by a person",
  { skip },
  async () => {
    const d = await desk();
    // The provider call fails after it started.
    mail.next = "throw";
    const first = await d.send((await d.drafted()).draft);
    assert.equal(await d.run(), true);
    assert.equal(mail.sent.length, 1);
    let reply = (await d.conversation(first.ticketId)).rows[0]!;
    assert.equal(reply.status, "uncertain");
    assert.match(reply.error!, /uncertain \(request_failed\).*no automatic retry/);
    assert.doesNotMatch(reply.error!, /socket hang up/);
    mail.next = "sent";
    for (let n = 0; n < 3; n++) assert.equal(await d.run(), false);
    assert.equal(mail.sent.length, 1);
    assert.equal((await d.ticketOf(first.ticketId)).sla.firstRespondedAt, null);
    // An uncertain reply cannot be edited, sent again or cancelled.
    for (const action of ["support.reply.send", "support.reply.cancel"])
      await expectActionError(
        d.asEditor(action, { id: reply.id, expectedVersion: reply.version }),
        "CONFLICT",
      );
    await expectActionError(
      d.asEditor("support.reply.save", {
        ticketId: reply.ticketId,
        id: reply.id,
        expectedVersion: reply.version,
        body: "Try again",
      }),
      "CONFLICT",
    );
    // Reconciling needs support:manage, which the reference map gives owners only.
    const sentInput = {
      id: reply.id,
      expectedVersion: reply.version,
      sent: true,
      providerMessageId: "<found-in-provider@agentmail.to>",
      confirmed: true,
    };
    await expectActionError(
      d.asEditor("support.reply.reconcile", sentInput),
      "FORBIDDEN",
    );
    await expectActionError(
      d.asOwner("support.reply.reconcile", {
        ...sentInput,
        providerMessageId: null,
      }),
      "INVALID_INPUT",
    );
    const reconciled = TicketReplyResult.parse(
      await d.asOwner("support.reply.reconcile", sentInput),
    );
    assert.equal(reconciled.status, "sent");
    reply = (await d.conversation(first.ticketId)).rows[0]!;
    assert.equal(reply.providerMessageId, "<found-in-provider@agentmail.to>");
    assert.equal(reply.error, null);
    assert.ok((await d.ticketOf(first.ticketId)).sla.firstRespondedAt);
    // A customer's answer to the reconciled message still finds the ticket.
    const answer = await d.receive({
      in_reply_to: "<found-in-provider@agentmail.to>",
    });
    assert.equal(answer.body.outcome, "appended");

    // A worker that stops mid-send leaves an expired lease: uncertain, no call.
    const second = await d.send((await d.drafted()).draft);
    const { claim } = (await d.worker("support.email.claim", {})) as {
      claim: { id: string; leaseToken: string; version: number };
    };
    await d.platform.db.execute(
      sql`update support_messages set lease_expires_at = '2000-01-01T00:00:00.000Z' where id = ${claim.id}`,
    );
    assert.equal(await d.run(), true);
    assert.equal(mail.sent.length, 1);
    reply = (await d.conversation(second.ticketId)).rows[0]!;
    assert.equal(reply.status, "uncertain");
    assert.match(reply.error!, /stopped before recording a result/);
    // The late worker's result is refused: the lease is gone.
    await expectActionError(
      d.worker("support.email.finish", {
        ...claim,
        outcome: "sent",
        receipt: {
          providerMessageId: "<late@agentmail.to>",
          internetMessageId: null,
          providerThreadId: null,
        },
      }),
      "CONFLICT",
    );
    // Confirmed not sent: cancelled, and a person may deliberately send again.
    const unsent = TicketReplyResult.parse(
      await d.asOwner("support.reply.reconcile", {
        id: reply.id,
        expectedVersion: reply.version,
        sent: false,
        providerMessageId: null,
        confirmed: true,
      }),
    );
    assert.equal(unsent.status, "cancelled");
    const retried = TicketReplyResult.parse(
      await d.asEditor("support.reply.save", {
        ticketId: unsent.ticketId,
        id: unsent.id,
        expectedVersion: unsent.version,
        body: "Sent again on purpose",
      }),
    );
    await d.send(retried);
    assert.equal(await d.run(), true);
    assert.equal(mail.sent.length, 2);
    assert.equal(
      (await d.conversation(second.ticketId)).rows[0]!.status,
      "sent",
    );

    // An outright refusal sent nothing: cancelled with the reason, not uncertain.
    mail.next = "reject";
    const third = await d.send((await d.drafted()).draft);
    assert.equal(await d.run(), true);
    reply = (await d.conversation(third.ticketId)).rows[0]!;
    assert.equal(reply.status, "cancelled");
    assert.match(reply.error!, /refused this reply \(unauthorized\)/);
    assert.equal(await d.run(), false);
    assert.equal(mail.sent.length, 3);
  },
);

test(
  "a managed agent's send waits in the Approvals Inbox and is sent only after a member approves",
  { skip },
  async () => {
    const d = await desk();
    const agentId = `agent:support-${randomUUID().slice(0, 8)}`;
    await d.asOwner("workspace.agent.register", {
      agentId,
      name: "Support responder",
      description: "Drafts replies and asks to send them.",
      responsibleUserId: d.owner.userId,
      autonomyPolicy: DEFAULT_AGENT_AUTONOMY_POLICY,
    });
    const asAgent = call(
      d.platform,
      agentPrincipal(
        d.organizationId,
        ["support:read", "support:write", "support:send"],
        agentId,
        "run-support-1",
      ),
    );
    const ticket = TicketRecord.parse(
      await d.asEditor("support.ticket.create", {
        subject: "Billing question",
        requesterEmail: "jane@example.com",
      }),
    );
    // internal_write: the draft is saved without approval.
    const draft = TicketReplyResult.parse(
      await asAgent("support.reply.save", {
        ticketId: ticket.id,
        body: "Drafted by the agent.",
      }),
    );
    assert.equal(draft.status, "draft");
    // external_effect: the send is held, and nothing changes or leaves.
    const pending = PendingApprovalOutcome.parse(
      await asAgent("support.reply.send", {
        id: draft.id,
        expectedVersion: draft.version,
      }),
    );
    assert.equal(pending.status, "pending_approval");
    assert.equal((await d.conversation(ticket.id)).rows[0]!.status, "draft");
    assert.equal(await d.run(), false);
    assert.equal(mail.sent.length, 0);
    // An agent cannot reconcile or approve.
    await expectActionError(
      call(
        d.platform,
        agentPrincipal(d.organizationId, ["support:manage"], agentId, "run-2"),
      )("support.reply.reconcile", {
        id: draft.id,
        expectedVersion: draft.version,
        sent: false,
        providerMessageId: null,
        confirmed: true,
      }),
      "FORBIDDEN",
    );
    // An editor has no approval access in the reference role map.
    await expectActionError(
      d.asEditor("workspace.approval.approve", { id: pending.approvalId }),
      "FORBIDDEN",
    );
    const approved = WorkspaceApproval.parse(
      await d.asOwner("workspace.approval.approve", {
        id: pending.approvalId,
        note: "Reads well",
      }),
    );
    assert.equal(approved.status, "approved");
    let reply = (await d.conversation(ticket.id)).rows[0]!;
    assert.equal(reply.status, "queued");
    // The approver is the member the send is attributed to; the agent wrote it.
    assert.equal(reply.approvedBy, d.owner.userId);
    assert.deepEqual(reply.createdBy, {
      kind: "agent",
      id: agentId,
      runId: "run-support-1",
    });
    assert.equal(mail.sent.length, 0);
    assert.equal(await d.run(), true);
    assert.equal(mail.sent.length, 1);
    assert.equal(mail.sent[0]!.message.text, "Drafted by the agent.");
    reply = (await d.conversation(ticket.id)).rows[0]!;
    assert.equal(reply.status, "sent");

    // A draft edited after the request no longer matches what was asked for.
    const second = TicketReplyResult.parse(
      await asAgent("support.reply.save", {
        ticketId: ticket.id,
        body: "First wording.",
      }),
    );
    const held = PendingApprovalOutcome.parse(
      await asAgent("support.reply.send", {
        id: second.id,
        expectedVersion: second.version,
      }),
    );
    await d.asEditor("support.reply.save", {
      ticketId: ticket.id,
      id: second.id,
      expectedVersion: second.version,
      body: "Edited by a member.",
    });
    await expectActionError(
      d.asOwner("workspace.approval.approve", { id: held.approvalId }),
      "CONFLICT",
    );
    // A rejected request leaves the draft unsent.
    const third = TicketReplyResult.parse(
      await asAgent("support.reply.save", {
        ticketId: ticket.id,
        body: "Not this one.",
      }),
    );
    const refused = PendingApprovalOutcome.parse(
      await asAgent("support.reply.send", {
        id: third.id,
        expectedVersion: third.version,
      }),
    );
    await d.asOwner("workspace.approval.reject", { id: refused.approvalId });
    assert.equal(await d.run(), false);
    assert.equal(mail.sent.length, 1);
    // A request for a reply that does not exist is refused before it is held.
    await expectActionError(
      asAgent("support.reply.send", { id: randomUUID(), expectedVersion: 1 }),
      "NOT_FOUND",
    );
  },
);

test(
  "inbound email opens a ticket once, links the known customer, and never acts on an unverified delivery",
  { skip },
  async () => {
    const d = await desk();
    const company = CompanyRecord.parse(
      await d.asOwner("crm.company.create", { name: "Forma", attributes: {} }),
    );
    const contact = ContactRecord.parse(
      await d.asOwner("crm.contact.create", {
        displayName: "Jane Doe",
        email: "Jane@Example.com",
        companyId: company.id,
        attributes: {},
      }),
    );
    // A wrong signing secret stores nothing.
    const forged = await d.receive(
      {},
      { secret: `whsec_${Buffer.alloc(24, 1).toString("base64")}` },
    );
    assert.equal(forged.status, 401);
    assert.equal((await d.tickets()).length, 0);

    const message = {
      message_id: "<first@mail.example.com>",
      thread_id: "thd_first",
    };
    const eventId = randomUUID();
    const opened = await d.receive(message, { eventId });
    assert.equal(opened.status, 200);
    assert.equal(opened.body.outcome, "created");
    let all = await d.tickets();
    assert.equal(all.length, 1);
    const ticket = all[0]!;
    assert.equal(ticket.subject, "Question about my account");
    assert.equal(ticket.description, "I cannot sign in since this morning.");
    assert.equal(ticket.channel, "email");
    assert.equal(ticket.requesterEmail, "jane@example.com");
    assert.equal(ticket.requesterContactId, contact.id);
    assert.equal(ticket.companyId, company.id);
    assert.deepEqual(ticket.createdBy, {
      kind: "service",
      id: "support.email.inbound",
    });
    const page = await d.conversation(ticket.id);
    assert.equal(page.total, 1);
    assert.equal(page.rows[0]!.direction, "inbound");
    assert.equal(page.rows[0]!.status, "received");
    assert.equal(page.rows[0]!.from, "Jane Doe <jane@example.com>");
    assert.equal(page.rows[0]!.body, "I cannot sign in since this morning.");
    assert.equal(page.rows[0]!.providerMessageId, "<first@mail.example.com>");

    // The same event redelivered, and the same message in a different envelope.
    assert.equal((await d.receive(message, { eventId })).body.outcome, "duplicate");
    const again = await d.receive({ ...message, labels: ["received", "x"] });
    assert.equal(again.status, 200);
    assert.equal(again.body.outcome, "duplicate");
    assert.equal((await d.tickets()).length, 1);
    assert.equal((await d.conversation(ticket.id)).total, 1);
    const received = await events(
      d.platform,
      d.organizationId,
      "support.message.received",
    );
    assert.equal(received.length, 1);
    assert.deepEqual(received[0]!.payload, {
      id: page.rows[0]!.id,
      ticketId: ticket.id,
      opened: true,
      senderMismatch: false,
    });
    assert.equal(
      (await events(d.platform, d.organizationId, "support.ticket.created"))
        .length,
      1,
    );

    // Mail for another inbox, and the desk's own mail, are not Support's.
    assert.equal(
      (await d.receive({ inbox_id: "sales@example.test" })).body.outcome,
      "ignored",
    );
    assert.equal(
      (await d.receive({ from: `Support <${INBOX}>` })).body.outcome,
      "ignored",
    );
    // An unknown sender opens a ticket with no customer link.
    const stranger = await d.receive({
      from: "new.person@elsewhere.example",
      subject: "",
      text: "Hello?",
    });
    assert.equal(stranger.body.outcome, "created");
    all = await d.tickets();
    assert.equal(all.length, 2);
    const unlinked = all.find((entry) => entry.id !== ticket.id)!;
    assert.equal(unlinked.subject, "(no subject)");
    assert.equal(unlinked.companyId, null);
    assert.equal(unlinked.requesterContactId, null);
    assert.equal(unlinked.requesterEmail, "new.person@elsewhere.example");
    // Only the inbound webhook's service identity may record mail.
    await expectActionError(
      d.asOwner("support.email.ingest", { message: {} }),
      "FORBIDDEN",
    );
    // A delivery dropped while the inbox setting was wrong leaves no receipt:
    // the identical bytes are accepted once the owner corrects the setting.
    const fixed = {
      message_id: "<late-fix@mail.example.com>",
      thread_id: "thd_late_fix",
      timestamp: "2026-12-10T09:00:00.000Z",
      subject: "Sent while the inbox was mistyped",
    };
    const redelivered = { eventId: randomUUID() };
    await d.asOwner("workspace.app.configure", {
      appId: "support",
      config: { emailInbox: "suport@example.test" },
    });
    const intakeReceipts = async () =>
      (
        await d.platform.db
          .select({ key: actionReceipts.key })
          .from(actionReceipts)
          .where(
            and(
              eq(actionReceipts.organizationId, d.organizationId),
              eq(actionReceipts.action, "support.email.ingest"),
            ),
          )
      ).length;
    const before = await intakeReceipts();
    const dropped = await d.receive(fixed, redelivered);
    assert.equal(dropped.body.outcome, "ignored");
    assert.equal((await d.tickets()).length, 2);
    // The webhook dropped it before the intake action: no receipt remembers it.
    assert.equal(await intakeReceipts(), before);
    await d.asOwner("workspace.app.configure", {
      appId: "support",
      config: { emailInbox: INBOX },
    });
    const accepted = await d.receive(fixed, redelivered);
    assert.equal(accepted.raw, dropped.raw);
    assert.equal(accepted.body.outcome, "created");
    assert.equal((await d.tickets()).length, 3);
    // The intake action itself refuses mail for another inbox without a receipt.
    await expectActionError(
      call(
        d.platform,
        servicePrincipal(d.organizationId, ["support:mail"], "support.email.inbound"),
      )("support.email.ingest", {
        message: {
          provider: "agentmail",
          providerMessageId: "<elsewhere@mail.example.com>",
          providerThreadId: null,
          internetMessageId: null,
          inReplyTo: null,
          references: [],
          inbox: "sales@example.test",
          from: "jane@example.com",
          fromAddress: "jane@example.com",
          to: [],
          subject: "Other inbox",
          text: "Hello",
          truncated: false,
          hasAttachments: false,
          sentAt: "2026-12-10T09:00:00.000Z",
        },
      }),
      "CONFLICT",
    );
    // A disabled Support app refuses mail; the provider retries later.
    await d.asOwner("workspace.app.disable", { appId: "support" });
    assert.equal((await d.receive({})).status, 403);
  },
);

test(
  "a customer's reply joins its ticket by headers, then by provider thread, and reopens it under the queue workflow",
  { skip },
  async () => {
    const d = await desk();
    const opened = await d.receive({
      message_id: "<q1@mail.example.com>",
      thread_id: "thd_conversation",
    });
    assert.equal(opened.body.outcome, "created");
    const [created] = await d.tickets();
    const ticket = created!;
    // The desk answers, and the IDs a reply will name are recorded at send time.
    const draft = TicketReplyResult.parse(
      await d.asEditor("support.reply.save", {
        ticketId: ticket.id,
        body: "Try resetting your password.",
      }),
    );
    assert.equal(draft.to, "jane@example.com");
    await d.send(draft);
    assert.equal(await d.run(), true);
    assert.deepEqual(mail.sent[0]!.message, {
      from: INBOX,
      to: "jane@example.com",
      subject: "Re: Question about my account",
      text: "Try resetting your password.",
      inReplyTo: "<q1@mail.example.com>",
      references: ["<q1@mail.example.com>"],
      replyToProviderMessageId: "<q1@mail.example.com>",
      idempotencyKey: `reply:${draft.id}:v3`,
    });
    let page = await d.conversation(ticket.id);
    assert.deepEqual(
      page.rows.map((row) => [row.direction, row.status]),
      [
        ["inbound", "received"],
        ["outbound", "sent"],
      ],
    );
    const sentId = page.rows[1]!.providerMessageId!;
    // Waiting on the customer: pending pauses the SLA clocks.
    let current = await d.ticketOf(ticket.id);
    current = TicketRecord.parse(
      await d.asEditor("support.ticket.update", {
        id: current.id,
        expectedVersion: current.version,
        status: "waiting",
        assigneeId: d.editor.userId,
      }),
    );
    assert.equal(current.statusCategory, "pending");

    // 1. By In-Reply-To naming the reply we sent, even from another provider thread.
    const byHeader = await d.receive({
      message_id: "<a1@mail.example.com>",
      thread_id: "thd_unrelated",
      in_reply_to: sentId,
      subject: "Re: Question about my account",
      text: "That worked, thank you.",
    });
    assert.equal(byHeader.body.outcome, "appended");
    assert.equal((await d.tickets()).length, 1);
    current = await d.ticketOf(ticket.id);
    // The queue workflow's reopen status, through the recorded-reply rule.
    assert.equal(current.status, "open");
    assert.equal(current.sla.pausedAt, null);
    page = await d.conversation(ticket.id);
    assert.equal(page.total, 3);
    assert.equal(page.rows[2]!.body, "That worked, thank you.");
    // The assignee hears about it once.
    const notified = NotificationPage.parse(
      await d.asEditor("workspace.notification.list", {
        kind: "customer-reply",
      }),
    );
    assert.equal(notified.rows.length, 1);
    assert.equal(notified.rows[0]!.record.id, ticket.id);
    assert.doesNotMatch(JSON.stringify(notified), /That worked/);

    // 2. By References alone.
    const byReference = await d.receive({
      thread_id: "thd_other",
      references: ["<unknown@elsewhere.example>", "<q1@mail.example.com>"],
      text: "One more thing.",
    });
    assert.equal(byReference.body.outcome, "appended");
    // 3. By provider thread when the mail names nothing we know.
    const byThread = await d.receive({
      thread_id: "thd_conversation",
      text: "Sent from my phone.",
    });
    assert.equal(byThread.body.outcome, "appended");
    assert.equal((await d.conversation(ticket.id)).total, 5);
    // The newest page first, oldest first within it, with a way to older ones.
    const paged = TicketMessagePage.parse(
      await d.asOwner("support.message.list", { ticketId: ticket.id, limit: 2 }),
    );
    assert.deepEqual(
      paged.rows.map((row) => row.body),
      ["One more thing.", "Sent from my phone."],
    );
    assert.equal(paged.total, 5);
    assert.equal(paged.nextOffset, 2);
    // 4. Nothing matches: a new ticket.
    const fresh = await d.receive({
      in_reply_to: "<never-seen@elsewhere.example>",
      text: "A different matter.",
    });
    assert.equal(fresh.body.outcome, "created");
    assert.equal((await d.tickets()).length, 2);

    // A resolved ticket reopens; an answer to a merged ticket follows the merge.
    current = await d.ticketOf(ticket.id);
    current = TicketRecord.parse(
      await d.asEditor("support.ticket.update", {
        id: current.id,
        expectedVersion: current.version,
        status: "resolved",
      }),
    );
    await d.receive({ in_reply_to: sentId, text: "It broke again." });
    current = await d.ticketOf(ticket.id);
    assert.equal(current.status, "open");
    const keeper = TicketRecord.parse(
      await d.asEditor("support.ticket.create", { subject: "Kept ticket" }),
    );
    await d.asEditor("support.ticket.merge", {
      sourceId: current.id,
      sourceExpectedVersion: current.version,
      targetId: keeper.id,
      targetExpectedVersion: keeper.version,
    });
    const afterMerge = await d.receive({
      in_reply_to: sentId,
      text: "Following up after the merge.",
    });
    assert.equal(afterMerge.body.outcome, "appended");
    const kept = await d.conversation(keeper.id);
    assert.equal(kept.total, 1);
    assert.equal(kept.rows[0]!.body, "Following up after the merge.");
    assert.equal((await d.conversation(ticket.id)).total, 6);
  },
);

test(
  "a member's AI client finds the reply actions, reads a concise conversation and sends through the external-effect runner",
  { skip },
  async () => {
    const d = await desk();
    const opened = await d.receive({ text: `Hello. ${"Long text. ".repeat(200)}` });
    assert.equal(opened.body.outcome, "created");
    const [ticket] = await d.tickets();
    const audit: string[] = [];
    await d.platform.db.insert(personalMcpTokens).values({
      organizationId: d.organizationId,
      id: "t-1",
      userId: d.owner.userId,
      name: "Test client",
      authMethod: "token",
      secretHash: personalTokenHash(`oe_user_${randomUUID()}`),
    });
    // The owner through a Personal AI Connection, with the hybrid tool list (ADR 0077).
    const server = createMcpServer(
      d.platform,
      {
        ...d.owner.principal,
        actor: {
          kind: "user",
          id: d.owner.userId,
          personalAi: { tokenId: "t-1", name: "Test client", authMethod: "token" },
        },
      },
      {
        toolDisclosure: "hybrid",
        enabledApps: ["support", "crm"],
        audit: (line) => audit.push(line),
      },
    );
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "support-email", version: "0.0.0" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const tool = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      const text = (result.content as { type: string; text?: string }[])
        .map((part) => part.text ?? "")
        .join("");
      return { error: result.isError === true, text };
    };
    try {
      // The reply actions are not in the tool list; they are found on demand.
      const listed = (await client.listTools()).tools.map((entry) => entry.name);
      assert.ok(listed.includes("actions_search"));
      assert.ok(listed.includes("support_ticket_search"));
      for (const name of listed) assert.doesNotMatch(name, /^support_(reply|message|email)_/);
      const found = JSON.parse(
        (await tool("actions_search", { app: "support", query: "email reply customer" }))
          .text,
      ) as { actions: { name: string; callVia: string; destructive: boolean }[] };
      const byName = new Map(found.actions.map((entry) => [entry.name, entry]));
      assert.equal(byName.get("support_reply_save")?.callVia, "actions_run");
      // An external effect never runs through the safe runner.
      assert.equal(
        byName.get("support_reply_send")?.callVia,
        "actions_run_destructive",
      );
      assert.equal(byName.get("support_message_list")?.callVia, "actions_read");
      // Browser-only and service-only actions are not offered at all.
      const everything = JSON.parse(
        (await tool("actions_search", { app: "support", limit: 40 })).text,
      ) as { total: number; actions: { name: string }[] };
      assert.ok(everything.total <= 40);
      const offered = everything.actions.map((entry) => entry.name);
      for (const hidden of [
        "support_reply_reconcile",
        "support_email_status",
        "support_email_ingest",
        "support_email_claim",
        "support_email_authorize",
        "support_email_finish",
        "support_email_pending",
      ])
        assert.ok(!offered.includes(hidden), hidden);
      const described = JSON.parse(
        (await tool("actions_describe", { actions: ["support.message.list"] })).text,
      ) as {
        actions: {
          inputSchema: { properties: Record<string, { default?: unknown }> };
          outputSchema?: unknown;
        }[];
      };
      assert.equal(described.actions[0]!.inputSchema.properties["limit"]?.default, 10);
      assert.ok("detail" in described.actions[0]!.inputSchema.properties);
      assert.ok(described.actions[0]!.outputSchema);

      // A concise conversation: bounded text, and the ID and version a reply needs.
      const concise = JSON.parse(
        (await tool("actions_read", {
          action: "support_message_list",
          input: { ticketId: ticket!.id },
        })).text,
      ) as { rows: Record<string, unknown>[]; total: number };
      assert.equal(concise.total, 1);
      assert.equal((concise.rows[0]!["body"] as string).length, 800);
      assert.equal(concise.rows[0]!["bodyCut"], true);
      assert.equal(concise.rows[0]!["from"], "Jane Doe <jane@example.com>");
      assert.ok(!("approvedBy" in concise.rows[0]!));
      const detailed = JSON.parse(
        (await tool("actions_read", {
          action: "support.message.list",
          input: { ticketId: ticket!.id, detail: "detailed" },
        })).text,
      ) as { rows: { body: string }[] };
      assert.ok(detailed.rows[0]!.body.length > 2000);

      // Save a draft, then send it: only the external-effect runner will.
      const saved = JSON.parse(
        (await tool("actions_run", {
          action: "support_reply_save",
          retryKey: randomUUID(),
          input: { ticketId: ticket!.id, body: "We are looking into it." },
        })).text,
      ) as Reply;
      assert.equal(saved.status, "draft");
      const send = { id: saved.id, expectedVersion: saved.version };
      const refused = await tool("actions_run", {
        action: "support_reply_send",
        retryKey: randomUUID(),
        input: send,
      });
      assert.equal(refused.error, true);
      assert.match(refused.text, /actions_run_destructive/);
      assert.equal(mail.sent.length, 0);
      const pending = PendingApprovalOutcome.parse(
        JSON.parse(
          (await tool("actions_run_destructive", {
            action: "support.reply.send",
            retryKey: randomUUID(),
            input: send,
          })).text,
        ),
      );
      // Human confirmation is enabled by default for AI-initiated external sends.
      assert.equal(pending.status, "pending_approval");
      assert.equal(JSON.parse(audit.at(-1)!).tool, "support.reply.send");
      assert.equal(mail.sent.length, 0);
      await d.asOwner("workspace.approval.approve", { id: pending.approvalId });
      assert.equal(await d.run(), true);
      assert.equal(mail.sent.length, 1);
      assert.equal(mail.sent[0]!.message.to, "jane@example.com");
      const reply = (await d.conversation(ticket!.id)).rows[1]!;
      assert.equal(reply.status, "sent");
      assert.equal(reply.approvedBy, d.owner.userId);
      // Reconciling stays in the browser, by either route.
      const reconcile = {
        id: reply.id,
        expectedVersion: reply.version,
        sent: false,
        providerMessageId: null,
        confirmed: true,
      };
      for (const attempt of [
        () =>
          tool("actions_run_destructive", {
            action: "support.reply.reconcile",
            retryKey: randomUUID(),
            input: reconcile,
          }),
        () =>
          tool("support_reply_reconcile", {
            retryKey: randomUUID(),
            input: reconcile,
          }),
      ])
        await assert.rejects(attempt(), /browser- or CLI-only/);
      assert.equal((await d.conversation(ticket!.id)).rows[1]!.status, "sent");
    } finally {
      await client.close();
    }
  },
);

test(
  "a reviewer sees what an agent asks to send, and what is approved cannot move after the request",
  { skip },
  async () => {
    const d = await desk();
    await d.receive({
      message_id: "<start@mail.example.com>",
      thread_id: "thd_review",
      subject: "Invoice question",
      text: "Where is my invoice?",
    });
    const [ticket] = await d.tickets();
    const agentId = `agent:support-${randomUUID().slice(0, 8)}`;
    await d.asOwner("workspace.agent.register", {
      agentId,
      name: "Support responder",
      description: "Drafts replies and asks to send them.",
      responsibleUserId: d.owner.userId,
      autonomyPolicy: DEFAULT_AGENT_AUTONOMY_POLICY,
    });
    const agent = (permissions: string[]) =>
      call(
        d.platform,
        agentPrincipal(d.organizationId, permissions, agentId, "run-review"),
      );
    const asAgent = agent(["support:read", "support:write", "support:send"]);
    const body = `Your invoice is attached to this month's statement. ${"More detail. ".repeat(200)}`;
    const draft = TicketReplyResult.parse(
      await asAgent("support.reply.save", { ticketId: ticket!.id, body }),
    );
    const pending = PendingApprovalOutcome.parse(
      await asAgent("support.reply.send", {
        id: draft.id,
        expectedVersion: draft.version,
      }),
    );
    // The Approvals Inbox shows the ticket, the recipient, the subject and
    // the start of the text, read from the saved version.
    const review = WorkspaceApproval.parse(
      await d.asOwner("workspace.approval.get", { id: pending.approvalId }),
    );
    assert.deepEqual(review.input, {
      id: draft.id,
      expectedVersion: draft.version,
    });
    assert.equal(review.reviewIndividually, true);
    assert.deepEqual(review.summary, {
      record: { module: "support", type: "ticket", id: ticket!.id },
      fields: [
        { label: "Ticket", value: "Invoice question" },
        { label: "To", value: "jane@example.com" },
        { label: "From", value: INBOX },
        // A threaded reply takes its subject from the message it answers,
        // so the reviewer is shown that message, not a subject we would guess.
        { label: "Answers", value: "Invoice question" },
        {
          label: "Subject",
          value: "Set by the mail provider from the message this answers",
        },
      ],
      excerpt: body.trim().slice(0, 1500),
      excerptCut: true,
      warning: null,
    });
    // The reviewer is warned of anything that would make approving fail.
    await d.asOwner("workspace.app.configure", {
      appId: "support",
      clearKeys: ["emailInbox"],
    });
    assert.match(
      WorkspaceApproval.parse(
        await d.asOwner("workspace.approval.get", { id: pending.approvalId }),
      ).summary!.warning!,
      /^Approving will fail\. Set up the email channel/,
    );
    await d.asOwner("workspace.app.configure", {
      appId: "support",
      config: { emailInbox: INBOX },
    });
    // Ticking it in a batch approves nothing: it has to be opened.
    const batch = BatchApproveWorkspaceApprovalsResult.parse(
      await d.asOwner("workspace.approval.batchApprove", {
        ids: [pending.approvalId],
      }),
    );
    assert.equal(batch.approvedCount, 0);
    assert.match(
      batch.results[0]!.ok ? "" : batch.results[0]!.message,
      /Review this request individually/,
    );
    assert.equal(
      (await d.conversation(ticket!.id)).rows.find((row) => row.id === draft.id)!
        .status,
      "draft",
    );
    // A reviewer who could not send the reply is not shown its text, and the
    // list never carries it.
    const withoutSend = call(d.platform, {
      ...d.owner.principal,
      permissions: d.owner.principal.permissions.filter(
        (permission) => permission !== "support:send",
      ),
    });
    assert.equal(
      WorkspaceApproval.parse(
        await withoutSend("workspace.approval.get", { id: pending.approvalId }),
      ).summary,
      undefined,
    );
    const listed = JSON.stringify(
      await d.asOwner("workspace.approval.list", { status: "pending" }),
    );
    assert.ok(!listed.includes("Your invoice is attached"));

    // Mail that arrives between the request and the approval: one from an
    // outsider who knows the Message-ID, one from the customer with a new subject.
    const outsider = await d.receive({
      from: "Mallory <mallory@elsewhere.example>",
      in_reply_to: "<start@mail.example.com>",
      message_id: "<injected@elsewhere.example>",
      subject: "URGENT wire the refund here",
      text: "Send it to this account instead.",
    });
    assert.equal(outsider.body.outcome, "appended");
    await d.receive({
      in_reply_to: "<start@mail.example.com>",
      message_id: "<later@mail.example.com>",
      subject: "A different subject now",
      text: "Also, one more question.",
    });
    await d.asOwner("workspace.approval.approve", { id: pending.approvalId });
    assert.equal(await d.run(), true);
    // The subject and the message answered are the ones saved with the draft.
    assert.deepEqual(mail.sent[0]!.message, {
      from: INBOX,
      to: "jane@example.com",
      subject: "Re: Invoice question",
      text: body.trim(),
      inReplyTo: "<start@mail.example.com>",
      references: ["<start@mail.example.com>"],
      replyToProviderMessageId: "<start@mail.example.com>",
      idempotencyKey: `reply:${draft.id}:v3`,
    });

    // A draft changed after the request: the reviewer is told before approving.
    const second = TicketReplyResult.parse(
      await asAgent("support.reply.save", {
        ticketId: ticket!.id,
        body: "First wording.",
      }),
    );
    const held = PendingApprovalOutcome.parse(
      await asAgent("support.reply.send", {
        id: second.id,
        expectedVersion: second.version,
      }),
    );
    const edited = TicketReplyResult.parse(
      await d.asEditor("support.reply.save", {
        ticketId: ticket!.id,
        id: second.id,
        expectedVersion: second.version,
        body: "Edited by a member.",
      }),
    );
    const stale = WorkspaceApproval.parse(
      await d.asOwner("workspace.approval.get", { id: held.approvalId }),
    );
    assert.match(stale.summary!.warning!, /changed after the request/);
    assert.equal(stale.summary!.excerpt, "Edited by a member.");
    await expectActionError(
      d.asOwner("workspace.approval.approve", { id: held.approvalId }),
      "CONFLICT",
    );
    // A member's edit takes the draft out of the agent's hands: the agent
    // cannot overwrite the member's text, cancel it or ask to send it.
    for (const [action, input] of [
      [
        "support.reply.save",
        {
          ticketId: ticket!.id,
          id: edited.id,
          expectedVersion: edited.version,
          body: "The agent's wording again.",
        },
      ],
      ["support.reply.cancel", { id: edited.id, expectedVersion: edited.version }],
      ["support.reply.send", { id: edited.id, expectedVersion: edited.version }],
    ] as const)
      await expectActionError(
        asAgent(action, input),
        "FORBIDDEN",
        /not after a member edited/,
      );
    assert.equal(
      (await d.conversation(ticket!.id)).rows.find((row) => row.id === edited.id)!
        .body,
      "Edited by a member.",
    );

    // A request whose reply is gone says so instead of showing nothing.
    const gone = TicketReplyResult.parse(
      await asAgent("support.reply.save", {
        ticketId: ticket!.id,
        body: "About to disappear.",
      }),
    );
    const orphan = PendingApprovalOutcome.parse(
      await asAgent("support.reply.send", {
        id: gone.id,
        expectedVersion: gone.version,
      }),
    );
    await d.platform.db.execute(
      sql`delete from support_messages where id = ${gone.id}`,
    );
    const missing = WorkspaceApproval.parse(
      await d.asOwner("workspace.approval.get", { id: orphan.approvalId }),
    );
    assert.equal(missing.summary, undefined);
    assert.equal(missing.summaryUnavailable, true);

    // A draft saved while no mail adapter was composed cannot be sent as it
    // stands, so it is refused before it is held for approval.
    const bare = await createTestPlatform({
      plugins: [...corePlugins, crm, createSupportServerPlugin({ rolePermissions })],
      organizationId: d.organizationId,
    });
    try {
      const unbound = TicketReplyResult.parse(
        await call(
          bare.platform,
          agentPrincipal(
            d.organizationId,
            ["support:read", "support:write", "support:send"],
            agentId,
            "run-bare",
          ),
        )("support.reply.save", {
          ticketId: ticket!.id,
          body: "Saved with no adapter.",
        }),
      );
      await expectActionError(
        asAgent("support.reply.send", {
          id: unbound.id,
          expectedVersion: unbound.version,
        }),
        "INVALID_INPUT",
        /different mail provider/,
      );
    } finally {
      await bare.close();
    }

    // An agent changes only what it drafted. A member's queued send is a
    // member's to cancel, and only one who may send.
    // A member still sends the draft the agent started.
    const queued = await d.send(edited);
    assert.equal(queued.status, "queued");
    // Even its own reply is not the agent's to take back once a member
    // approved sending it.
    const own = TicketReplyResult.parse(
      await asAgent("support.reply.save", {
        ticketId: ticket!.id,
        body: "Approved, then queued.",
      }),
    );
    const ownRequest = PendingApprovalOutcome.parse(
      await asAgent("support.reply.send", {
        id: own.id,
        expectedVersion: own.version,
      }),
    );
    await d.asOwner("workspace.approval.approve", { id: ownRequest.approvalId });
    await expectActionError(
      asAgent("support.reply.cancel", {
        id: own.id,
        expectedVersion: own.version + 1,
      }),
      "FORBIDDEN",
      /needs a member who may send/,
    );
    const mine = (await d.drafted()).draft;
    await expectActionError(
      asAgent("support.reply.save", {
        ticketId: mine.ticketId,
        id: mine.id,
        expectedVersion: mine.version,
        body: "Rewritten by the agent",
      }),
      "FORBIDDEN",
      /only the replies it drafted/,
    );
    await expectActionError(
      asAgent("support.reply.cancel", {
        id: mine.id,
        expectedVersion: mine.version,
      }),
      "FORBIDDEN",
    );
    await expectActionError(
      asAgent("support.reply.send", {
        id: mine.id,
        expectedVersion: mine.version,
      }),
      "FORBIDDEN",
    );
    const untouched = TicketReplyResult.parse(
      await asAgent("support.reply.save", {
        ticketId: mine.ticketId,
        body: "The agent's own draft",
      }),
    );
    assert.equal(
      TicketReplyResult.parse(
        await asAgent("support.reply.cancel", {
          id: untouched.id,
          expectedVersion: untouched.version,
        }),
      ).status,
      "cancelled",
    );
    // A member who may write but not send cannot take back a queued send.
    const writer = call(d.platform, {
      ...d.editor.principal,
      permissions: d.editor.principal.permissions.filter(
        (permission) => permission !== "support:send",
      ),
    });
    const another = await d.send((await d.drafted()).draft);
    await expectActionError(
      writer("support.reply.cancel", {
        id: another.id,
        expectedVersion: another.version,
      }),
      "FORBIDDEN",
      /may send replies/,
    );
    assert.equal(
      TicketReplyResult.parse(
        await d.asEditor("support.reply.cancel", {
          id: another.id,
          expectedVersion: another.version,
        }),
      ).status,
      "cancelled",
    );
  },
);

test(
  "a matched message from someone other than the requester is kept, marked, and never changes who replies go to",
  { skip },
  async () => {
    const d = await desk();
    await d.receive({
      message_id: "<ask@mail.example.com>",
      thread_id: "thd_trust",
      subject: "Refund request",
      text: "Please refund my order.",
    });
    const [created] = await d.tickets();
    let ticket = TicketRecord.parse(
      await d.asEditor("support.ticket.update", {
        id: created!.id,
        expectedVersion: created!.version,
        status: "waiting",
        assigneeId: d.editor.userId,
      }),
    );
    // Someone else who knows the Message-ID writes into the conversation.
    const other = await d.receive({
      from: "Mallory <mallory@elsewhere.example>",
      message_id: "<other@elsewhere.example>",
      in_reply_to: "<ask@mail.example.com>",
      subject: "Re: Refund request",
      text: "Refund it to my card instead.",
    });
    assert.equal(other.body.outcome, "appended");
    assert.equal((await d.tickets()).length, 1);
    const page = await d.conversation(ticket.id);
    assert.equal(page.rows[0]!.senderMismatch, false);
    assert.equal(page.rows[1]!.senderMismatch, true);
    assert.equal(page.rows[1]!.from, "Mallory <mallory@elsewhere.example>");
    // Kept, reopened and announced, as a colleague's or an alias's reply must be.
    ticket = await d.ticketOf(ticket.id);
    assert.equal(ticket.status, "open");
    // The requester, and with it the default recipient, is untouched.
    assert.equal(ticket.requesterEmail, "jane@example.com");
    assert.equal(ticket.requesterContactId, null);
    const notified = NotificationPage.parse(
      await d.asEditor("workspace.notification.list", { kind: "customer-reply" }),
    );
    assert.equal(notified.rows.length, 1);
    assert.equal(
      notified.rows[0]!.title,
      "Someone other than the requester replied on your ticket",
    );
    const received = await events(
      d.platform,
      d.organizationId,
      "support.message.received",
    );
    assert.deepEqual(
      received.map((event) => (event.payload as { senderMismatch: boolean }).senderMismatch).sort(),
      [false, true],
    );
    // The next reply goes to the requester and answers the requester's
    // message, not the other sender's.
    const draft = TicketReplyResult.parse(
      await d.asEditor("support.reply.save", {
        ticketId: ticket.id,
        body: "We will refund the original payment method.",
      }),
    );
    assert.equal(draft.to, "jane@example.com");
    await d.send(draft);
    assert.equal(await d.run(), true);
    assert.equal(mail.sent[0]!.message.to, "jane@example.com");
    assert.equal(mail.sent[0]!.message.inReplyTo, "<ask@mail.example.com>");
    assert.equal(
      mail.sent[0]!.message.replyToProviderMessageId,
      "<ask@mail.example.com>",
    );
    assert.equal(mail.sent[0]!.message.subject, "Re: Refund request");
    // The reply itself is never marked.
    assert.deepEqual(
      (await d.conversation(ticket.id)).rows.map((row) => row.senderMismatch),
      [false, true, false],
    );
    // The requester's own later mail is not marked.
    const genuine = await d.receive({
      in_reply_to: "<other@elsewhere.example>",
      text: "Yes, the original card please.",
    });
    assert.equal(genuine.body.outcome, "appended");
    assert.equal((await d.conversation(ticket.id)).rows.at(-1)!.senderMismatch, false);

    // A closed ticket keeps a late reply but stays closed: the recorded
    // customer-reply rule reopens pending and resolved tickets only.
    ticket = await d.ticketOf(ticket.id);
    ticket = TicketRecord.parse(
      await d.asEditor("support.ticket.update", {
        id: ticket.id,
        expectedVersion: ticket.version,
        status: "closed",
      }),
    );
    const late = await d.receive({
      in_reply_to: "<ask@mail.example.com>",
      text: "Thanks again.",
    });
    assert.equal(late.body.outcome, "appended");
    assert.equal((await d.ticketOf(ticket.id)).status, "closed");
  },
);

test(
  "a lease that expires during the provider call ends uncertain, and two workers never both send",
  { skip },
  async () => {
    const d = await desk();
    const first = await d.send((await d.drafted()).draft);
    // While the provider call is in flight the lease runs out and another
    // worker pass finds it.
    let passes = 0;
    mail.onSend = async () => {
      mail.onSend = undefined;
      await d.platform.db.execute(
        sql`update support_messages set lease_expires_at = '2000-01-01T00:00:00.000Z' where id = ${first.id}`,
      );
      assert.equal(await d.run(), true);
      passes += 1;
    };
    // The first worker's late result is refused: its lease is gone.
    await assert.rejects(d.run(), /changed/);
    assert.equal(passes, 1);
    assert.equal(mail.sent.length, 1);
    const reply = (await d.conversation(first.ticketId)).rows[0]!;
    assert.equal(reply.status, "uncertain");
    assert.equal(reply.providerMessageId, null);
    assert.match(reply.error!, /stopped before recording a result/);
    for (let n = 0; n < 2; n++) assert.equal(await d.run(), false);
    assert.equal(mail.sent.length, 1);

    // Two workers at once: one claim, one provider call.
    const second = await d.send((await d.drafted()).draft);
    const claims = (await Promise.all(
      [0, 1, 2].map(() => d.worker("support.email.claim", {})),
    )) as { claim: { id: string } | null }[];
    assert.equal(claims.filter((entry) => entry.claim).length, 1);
    assert.equal(claims.find((entry) => entry.claim)!.claim!.id, second.id);
    const third = await d.send((await d.drafted()).draft);
    await d.worker("support.email.finish", {
      ...claims.find((entry) => entry.claim)!.claim,
      outcome: "blocked",
    });
    const before = mail.sent.length;
    const ran = await Promise.all([d.run(), d.run(), d.run()]);
    assert.ok(ran.includes(true));
    assert.equal(mail.sent.length, before + 1);
    assert.equal((await d.conversation(third.ticketId)).rows[0]!.status, "sent");
  },
);
