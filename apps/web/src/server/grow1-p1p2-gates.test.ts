import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { and, eq } from "drizzle-orm";
import {
  EmailOutboundPort,
  InboxProviderPort,
  InboxResult,
  InboxThread,
  PLUGIN_API_VERSION,
  WorkspaceApproval,
  type EmailOutbound,
  type InboxProvider,
} from "@owneverything/contracts";
import {
  emailDispatches,
  emailSenders,
  verifySenderDnsPreflight,
  type DnsResolver,
  type ServerPlugin,
} from "@owneverything/core";
import { corePlugins } from "@owneverything/host/server";
import { createInboxServerPlugin } from "@owneverything/mod-inbox/server";
import { runInboxOnce } from "@owneverything/mod-inbox/worker";
import { serverPlugin as crm } from "@owneverything/mod-crm/server";
import { serverPlugin as projects } from "@owneverything/mod-projects/server";
import { createSupportServerPlugin } from "@owneverything/mod-support/server";
import {
  call,
  createMember,
  createTestPlatform,
  enableApps,
  expectActionError,
  servicePrincipal,
  skipWithoutDatabase,
  type TestPlatform,
} from "@owneverything/testing";
import { rolePermissions } from "./role-permissions.ts";

const TEST_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");

const { skip } = skipWithoutDatabase();
let t: TestPlatform;

const inboxAdapterPlugin: ServerPlugin = {
  manifest: {
    name: "test-inbox-mail",
    version: "1.0.0",
    apiVersion: `^${PLUGIN_API_VERSION}`,
    entities: [],
    permissions: [],
    publishes: [],
    subscribes: [],
    actions: [],
    provides: [InboxProviderPort.key, EmailOutboundPort.key],
  },
  install({ ports }) {
    const provider: InboxProvider = {
      sync: async () => ({
        reset: false,
        cursor: {
          phase: "history",
          historyId: "1",
          pageToken: null,
          baseline: null,
        },
        complete: true,
        deletedIds: [],
        messages: [],
      }),
      send: async () => ({ id: `gmail-${randomUUID()}` }),
    };
    const outbound: EmailOutbound = {
      provider: "agentmail",
      send: async () => ({
        status: "sent",
        providerMessageId: `am-${randomUUID()}`,
        internetMessageId: null,
        providerThreadId: null,
      }),
    };
    ports.provide(inboxAdapterPlugin.manifest.name, InboxProviderPort, provider);
    ports.provide(inboxAdapterPlugin.manifest.name, EmailOutboundPort, outbound);
  },
};

function passingDns(domain: string): DnsResolver {
  return {
    async resolveTxt(hostname: string) {
      if (hostname === domain) return [["v=spf1 -all"]];
      if (hostname.includes("._domainkey.")) {
        return [["v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A"]];
      }
      if (hostname === `_dmarc.${domain}`) return [["v=DMARC1; p=reject"]];
      return [];
    },
    async resolveMx() {
      return [{ exchange: "mx.example.test", priority: 10 }];
    },
  };
}

before(async () => {
  if (skip) return;
  process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"] ??= TEST_ENCRYPTION_KEY;
  const inbox = createInboxServerPlugin({
    rolePermissions,
    encryptionKey: TEST_ENCRYPTION_KEY,
    googleClientId: "client",
    callbackUrl: "https://workspace.test/api/inbox/google/callback",
  });
  const support = createSupportServerPlugin({ rolePermissions });
  t = await createTestPlatform({
    plugins: [...corePlugins, crm, projects, support, inbox, inboxAdapterPlugin],
  });
});

after(async () => {
  await t?.close();
});

test("GROW-1 P2 #14: scripts/check-boundaries.mjs catches aliased EmailOutboundPort.get inside allowlisted agentmail.ts", async () => {
  const mod = (await import(
    new URL("../../../../scripts/check-boundaries.mjs", import.meta.url).href
  )) as {
    checkSourceText: (
      relPath: string,
      sourceText: string,
    ) => Array<{ rule: string; message: string }>;
  };
  const aliased = mod.checkSourceText(
    "modules/support/src/agentmail.ts",
    `
    import { EmailOutboundPort as outbound } from "@owneverything/contracts";
    export function bad(ports) { return ports.get(outbound); }
    `,
  );
  assert.ok(aliased.some((v) => v.rule === "email-chokepoint"));

  const directGet = mod.checkSourceText(
    "modules/support/src/agentmail.ts",
    `
    import { EmailOutboundPort } from "@owneverything/contracts";
    export function bad(ports) { return ports.get(EmailOutboundPort); }
    `,
  );
  assert.ok(directGet.some((v) => v.rule === "email-chokepoint"));

  const parenthesizedGet = mod.checkSourceText(
    "modules/support/src/agentmail.ts",
    `
    import { EmailOutboundPort } from "@owneverything/contracts";
    export function bad(ports) { return ports.get((EmailOutboundPort)); }
    `,
  );
  assert.ok(parenthesizedGet.some((v) => v.rule === "email-chokepoint"));

  const castedGet = mod.checkSourceText(
    "modules/inbox/src/worker.ts",
    `
    import { EmailOutboundPort } from "@owneverything/contracts";
    export function bad(ports) { return ports.get((EmailOutboundPort as unknown as any)); }
    `,
  );
  assert.ok(castedGet.some((v) => v.rule === "email-chokepoint"));
});

test("GROW-1 P1 #4a & #6 & P2 #9: inbox approvalPreview enforces mailbox membership, target ID swap is blocked, Four-Eyes approvedBy propagates, and Gmail worker inspects text hygiene", { skip }, async () => {
  const organizationId = `org-${randomUUID()}`;
  const owner1 = await createMember(t.platform, organizationId, "owner", {
    rolePermissions,
  });
  const owner2 = await createMember(t.platform, organizationId, "owner", {
    rolePermissions,
  });
  await enableApps(t.platform, organizationId, ["inbox", "support"]);

  const asOwner1 = call(t.platform, owner1.principal);
  const asOwner2 = call(t.platform, owner2.principal);

  // Enable Four-Eyes approval policy
  await asOwner1("workspace.approval.policy.publish", {
    content: {
      fourEyesApproval: true,
      humanConfirmationForAiSends: true,
    },
    expectedRevision: null,
  });

  // Create private mailbox owned by owner1 (owner2 is NOT a member yet)
  const mailboxDomain = `mbox-${randomUUID().slice(0, 8)}.example.test`;
  const mailbox = InboxResult.parse(
    await asOwner1("inbox.mailbox.create", { name: "Private Desk" }),
  );
  const oauthStart = (await asOwner1("inbox.oauth.start", {
    id: mailbox.id,
    expectedVersion: 1,
  })) as { url: string };
  const stateId = new URL(oauthStart.url).searchParams.get("state")!;
  await asOwner1("inbox.oauth.consume", { id: stateId });
  await call(
    t.platform,
    servicePrincipal(organizationId, ["inbox:run"], "inbox.oauth"),
  )("inbox.oauth.complete", {
    id: stateId,
    email: `desk@${mailboxDomain}`,
    refreshToken: "refresh-token-value",
  });

  const asWorker = call(
    t.platform,
    servicePrincipal(organizationId, ["inbox:run"], "inbox.worker"),
  );
  const claimRes = (await asWorker("inbox.worker.claim", {})) as {
    claim: {
      id: string;
      leaseToken: string;
      credentialVersion: number;
      replyId: string | null;
    } | null;
  };
  assert.ok(claimRes.claim);
  await asWorker("inbox.worker.sync", {
    ...claimRes.claim,
    page: {
      reset: false,
      cursor: {
        phase: "history",
        historyId: "1",
        pageToken: null,
        baseline: null,
      },
      complete: true,
      deletedIds: [],
      messages: [
        {
          id: "msg-1",
          threadId: "thr-1",
          internetMessageId: "<m1@example.test>",
          from: "lead@example.test",
          to: `desk@${mailboxDomain}`,
          subject: "Question",
          text: "Hi there",
          sentAt: new Date().toISOString(),
          outbound: false,
          hasAttachments: false,
        },
      ],
    },
  });

  const [thread] = (
    (await asOwner1("inbox.thread.list", { mailboxId: mailbox.id })) as unknown[]
  ).map((r) => InboxThread.parse(r));
  assert.ok(thread);

  const d1 = InboxResult.parse(
    await asOwner1("inbox.reply.save", {
      threadId: thread.id,
      to: "lead@example.test",
      body: "Safe reply body",
    }),
  );
  const d2 = InboxResult.parse(
    await asOwner1("inbox.reply.save", {
      threadId: thread.id,
      to: "lead@example.test",
      body: "Second draft",
    }),
  );

  // Under Four-Eyes, owner1's externalSend goes to pending_approval
  const pendingSend = (await asOwner1("inbox.reply.approve", {
    id: d1.id,
    expectedVersion: d1.version,
  })) as { status: string; approvalId: string };
  assert.equal(pendingSend.status, "pending_approval");

  // P1 #4a: Non-member owner2 must NOT see renderedPreview of private mailbox reply!
  const owner2View = WorkspaceApproval.parse(
    await asOwner2("workspace.approval.get", { id: pendingSend.approvalId }),
  );
  assert.equal(owner2View.renderedPreview ?? null, null);

  // P1 #4a: workspace.approval.edit rejects target record ID swap (d1.id -> d2.id)
  await expectActionError(
    asOwner2("workspace.approval.edit", {
      id: pendingSend.approvalId,
      expectedVersion: 1,
      input: { id: d2.id, expectedVersion: d2.version },
    }),
    "CONFLICT",
  );

  // P1 #6: Non-member owner2 cannot approve mailbox send until granted mailbox membership
  await expectActionError(
    asOwner2("workspace.approval.approve", {
      id: pendingSend.approvalId,
      expectedVersion: 1,
    }),
    "NOT_FOUND",
  );

  // Add owner2 to the mailbox -> preview works AND Four-Eyes approval propagates approvedBy = owner2.userId!
  const setup = (await asOwner1("inbox.setup.get", {})) as {
    mailboxes: Array<{ id: string; version: number }>;
  };
  const freshBox = setup.mailboxes.find((b) => b.id === mailbox.id)!;
  await asOwner1("inbox.mailbox.update", {
    id: freshBox.id,
    expectedVersion: freshBox.version,
    memberIds: [owner2.userId],
  });

  const owner2AuthorizedView = WorkspaceApproval.parse(
    await asOwner2("workspace.approval.get", { id: pendingSend.approvalId }),
  );
  assert.ok(owner2AuthorizedView.renderedPreview);
  assert.equal(owner2AuthorizedView.renderedPreview.recipient, "lead@example.test");

  await asOwner2("workspace.approval.approve", {
    id: pendingSend.approvalId,
    expectedVersion: 1,
  });

  // Confirm inbox_replies.approvedBy recorded owner2.userId (the Four-Eyes approver, not owner1)
  const [threadDetail] = [
    (await asOwner1("inbox.thread.get", { id: thread.id })) as {
      replies: Array<{ id: string; approvedBy: string | null; status: string }>;
    },
  ];
  const approvedReply = threadDetail.replies.find((r) => r.id === d1.id);
  assert.ok(approvedReply);
  assert.equal(approvedReply.approvedBy, owner2.userId);

  // P1 #6 Support: Four-Eyes approval propagates approvedBy = owner2.userId onto support_messages
  await asOwner1("workspace.app.configure", {
    appId: "support",
    config: { emailInbox: "support@example.test" },
    secrets: {
      emailApiKey: "am_test_key_never_sent",
      emailWebhookSecret: `whsec_${Buffer.alloc(24, 6).toString("base64")}`,
    },
  });
  const ticket = (await asOwner1("support.ticket.create", {
    subject: "Support ticket",
    requesterEmail: "cust@example.test",
  })) as { id: string };
  const sDraft = (await asOwner1("support.reply.save", {
    ticketId: ticket.id,
    body: "Support reply body",
  })) as { id: string; version: number };
  const sPending = (await asOwner1("support.reply.send", {
    id: sDraft.id,
    expectedVersion: sDraft.version,
  })) as { status: string; approvalId: string };
  assert.equal(sPending.status, "pending_approval");
  await asOwner2("workspace.approval.approve", {
    id: sPending.approvalId,
    expectedVersion: 1,
  });
  const msgPage = (await asOwner1("support.message.list", {
    ticketId: ticket.id,
  })) as { rows: Array<{ id: string; approvedBy?: string | null; authorId?: string | null }> };
  const sentSupportMsg = msgPage.rows.find((m) => m.id === sDraft.id);
  assert.ok(sentSupportMsg);
  assert.equal(sentSupportMsg.approvedBy ?? sentSupportMsg.authorId, owner2.userId);

  // P2 #9: Gmail worker passes text body to dispatchEmailWithTransport so outbound_1to1 hygiene blocks tracking pixel!
  const pixDraft = InboxResult.parse(
    await asOwner1("inbox.reply.save", {
      threadId: thread.id,
      to: "lead@example.test",
      body: 'Hello <img src="https://track.example.test/p.gif" width="1" height="1">',
    }),
  );
  const pixPending = (await asOwner1("inbox.reply.approve", {
    id: pixDraft.id,
    expectedVersion: pixDraft.version,
  })) as { status: string; approvalId: string };
  await asOwner2("workspace.approval.approve", {
    id: pixPending.approvalId,
    expectedVersion: 1,
  });

  // Register outbound_1to1 Gmail sender for inbox:${mailbox.id}
  await t.platform.db.insert(emailSenders).values({
    organizationId,
    id: randomUUID(),
    senderKey: `inbox:${mailbox.id}`,
    module: "inbox",
    fromAddress: `desk@${mailboxDomain}`,
    domain: mailboxDomain,
    mailLane: "outbound_1to1",
    providerKind: "gmail",
    transport: "inbox.mail",
    isRootDomain: false,
    status: "active",
    dailyCap: 10,
    dnsStatusJson: await verifySenderDnsPreflight(mailboxDomain, {
      resolver: passingDns(mailboxDomain),
    }),
    dnsCheckedAt: new Date(),
  });

  // Run Gmail inbox worker: d1 succeeds (or attempts send), pixDraft is blocked with tracking_forbidden!
  await runInboxOnce(t.platform, organizationId, TEST_ENCRYPTION_KEY);
  await runInboxOnce(t.platform, organizationId, TEST_ENCRYPTION_KEY);

  const dispatches = await t.platform.db
    .select()
    .from(emailDispatches)
    .where(eq(emailDispatches.organizationId, organizationId));
  const pixDispatch = dispatches.find((d) => d.sourceRecordId === pixDraft.id);
  assert.ok(pixDispatch);
  assert.equal(pixDispatch.status, "blocked");
  assert.equal(pixDispatch.blockReason, "tracking_forbidden");
});
