import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";
import { and, eq } from "drizzle-orm";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

// tsx falls back to classic JSX transform for files outside apps/web's package root.
(globalThis as { React?: typeof React }).React ??= React;
import { z } from "zod";
import {
  EmailOutboundPort,
  InboxProviderPort,
  InboxResult,
  InboxSetup,
  InboxSyncPage,
  InboxThread,
  InboxThreadDetail,
  PLUGIN_API_VERSION,
  PendingApprovalOutcome,
  TicketMessagePage,
  TicketRecord,
  TicketReplyResult,
  WorkspaceApproval,
  type EmailOutbound,
  type InboxProvider,
  type OutboundEmail,
} from "@owneverything/contracts";
import {
  emailDispatches,
  type Principal,
  type ServerPlugin,
} from "@owneverything/core";
import { corePlugins } from "@owneverything/host/server";
import {
  ApprovalsPage,
  approvalRequesterLabel,
  buildBatchApproveInput,
} from "@owneverything/host/approvals";
import type { ActionClient } from "@owneverything/core/web";
import { serverPlugin as crm } from "@owneverything/mod-crm/server";
import {
  mailboxes,
  messages as inboxMessages,
  oauthStates,
  replies as inboxReplies,
  threads as inboxThreads,
  tombstones as inboxTombstones,
} from "@owneverything/mod-inbox/schema";
import { createInboxServerPlugin } from "@owneverything/mod-inbox/server";
import { runInboxOnce } from "@owneverything/mod-inbox/worker";
import { createSupportServerPlugin } from "@owneverything/mod-support/server";
import { runSupportEmailOnce } from "@owneverything/mod-support/email-worker";
import {
  SERVICE_ONLY_PERMISSIONS,
  call,
  createMember,
  createTestPlatform,
  defaultRolePermissions,
  enableApps,
  skipWithoutDatabase,
  type TestPlatform,
} from "@owneverything/testing";
import { rolePermissions } from "./role-permissions.ts";

process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"] ??= Buffer.alloc(32, 9).toString(
  "base64",
);
const INBOX_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
const REPO_ROOT = resolve(import.meta.dirname, "../../../..");

interface BoundaryViolation {
  file: string;
  line: number;
  rule: string;
  message: string;
}

interface BoundaryCheckerModule {
  checkSourceText(relPath: string, sourceText: string): BoundaryViolation[];
  checkBoundaries(rootDir?: string): {
    checkedFiles: number;
    ok: boolean;
    violations: BoundaryViolation[];
  };
}

async function loadBoundaryChecker(): Promise<BoundaryCheckerModule> {
  const url = pathToFileURL(resolve(REPO_ROOT, "scripts/check-boundaries.mjs")).href;
  return (await import(url)) as BoundaryCheckerModule;
}

test("Gate 1: scripts/check-boundaries.mjs rejects direct email port resolution and Cloud-only branches in modules/* while allowing cloudflare and executionTarget: cloud", async () => {
  const { checkSourceText, checkBoundaries } = await loadBoundaryChecker();

  const cases: Array<{
    label: string;
    relPath: string;
    source: string;
    expectedRule: string | null;
  }> = [
    {
      label: "rejects importing EmailOutboundPort outside allowlist",
      relPath: "modules/outbound/src/send.ts",
      source: `import { EmailOutboundPort } from "@owneverything/contracts";\nexport const k = EmailOutboundPort;`,
      expectedRule: "email-chokepoint",
    },
    {
      label: "rejects importing EmailBulkPort in modules/*",
      relPath: "modules/broadcasts/src/send.ts",
      source: `import { EmailBulkPort } from "@owneverything/contracts";\nexport const k = EmailBulkPort;`,
      expectedRule: "email-chokepoint",
    },
    {
      label: "rejects ports.get(EmailOutboundPort) in modules/*",
      relPath: "modules/support/src/other.ts",
      source: `export function f(ports: any, EmailOutboundPort: any) { return ports.get(EmailOutboundPort); }`,
      expectedRule: "email-chokepoint",
    },
    {
      label: "rejects raw email.bulk port key literal in modules/*",
      relPath: "modules/capture/src/mail.ts",
      source: `export const key = "email.bulk";`,
      expectedRule: "email-chokepoint",
    },
    {
      label: "allows allowlisted adapter registration in modules/support/src/agentmail.ts",
      relPath: "modules/support/src/agentmail.ts",
      source: `import { EmailOutboundPort } from "@owneverything/contracts";\nexport function install(ports: any, adapter: any) { ports.provide("support", EmailOutboundPort, adapter); }`,
      expectedRule: null,
    },
    {
      label: "rejects @owneverything/cloud static import in modules/*",
      relPath: "modules/outbound/src/cloud.ts",
      source: `import { billing } from "@owneverything/cloud";\nexport const b = billing;`,
      expectedRule: "apache-cloud-guard",
    },
    {
      label: "rejects @owneverything/cloud dynamic import in modules/*",
      relPath: "modules/outbound/src/dyn.ts",
      source: `export async function load() { return import("@owneverything/cloud/plans"); }`,
      expectedRule: "apache-cloud-guard",
    },
    {
      label: "rejects process.env.OWNEVERYTHING_CLOUD in modules/*",
      relPath: "modules/outbound/src/env.ts",
      source: `export const c = process.env.OWNEVERYTHING_CLOUD;`,
      expectedRule: "apache-cloud-guard",
    },
    {
      label: "rejects if (cloud) runtime branch in modules/*",
      relPath: "modules/outbound/src/branch.ts",
      source: `export function f(cloud: boolean) { if (cloud) return 1; return 0; }`,
      expectedRule: "apache-cloud-guard",
    },
    {
      label: "rejects isCloud ? ... : ... conditional in modules/*",
      relPath: "modules/outbound/src/ternary.ts",
      source: `export function f(isCloud: boolean) { return isCloud ? "a" : "b"; }`,
      expectedRule: "apache-cloud-guard",
    },
    {
      label: "allows provider: 'cloudflare' in modules/inbox",
      relPath: "modules/inbox/src/provider.ts",
      source: `export function isCf(provider: string) { if (provider === "cloudflare") return true; return false; }`,
      expectedRule: null,
    },
    {
      label: "allows executionTarget: 'cloud' and aliased checks in modules/agents",
      relPath: "modules/agents/src/run.ts",
      source: `export function f(run: { executionTarget: string }) { const cloud = run.executionTarget === "cloud"; if (cloud) return 1; return 0; }`,
      expectedRule: null,
    },
  ];

  for (const tc of cases) {
    const violations = checkSourceText(tc.relPath, tc.source);
    if (tc.expectedRule === null) {
      assert.equal(
        violations.length,
        0,
        `${tc.label}: unexpected violations ${JSON.stringify(violations)}`,
      );
    } else {
      assert.ok(
        violations.some((v) => v.rule === tc.expectedRule),
        `${tc.label}: expected rule "${tc.expectedRule}", got ${JSON.stringify(violations)}`,
      );
    }
  }

  const repoResult = checkBoundaries(REPO_ROOT);
  assert.equal(repoResult.ok, true, JSON.stringify(repoResult.violations));
  assert.ok(repoResult.checkedFiles > 0);
});

test("GROW-1 rolePermissions & SERVICE_ONLY_PERMISSIONS enforce email:read, owner-only email:manage, and service-only email:dispatch", () => {
  assert.ok(rolePermissions.owner.includes("email:read"));
  assert.ok(rolePermissions.owner.includes("email:manage"));
  assert.ok(rolePermissions.editor.includes("email:read"));
  assert.ok(!rolePermissions.editor.includes("email:manage"));
  assert.ok(rolePermissions.viewer.includes("email:read"));
  assert.ok(!rolePermissions.viewer.includes("email:manage"));

  const defaults = defaultRolePermissions(corePlugins.map((p) => p.manifest));
  assert.ok(defaults.owner.includes("email:read"));
  assert.ok(defaults.owner.includes("email:manage"));
  assert.ok(defaults.editor.includes("email:read"));
  assert.ok(!defaults.editor.includes("email:manage"));
  assert.ok(defaults.viewer.includes("email:read"));
  assert.ok(!defaults.viewer.includes("email:manage"));
  assert.ok(SERVICE_ONLY_PERMISSIONS.includes("email:dispatch"));
});

const { skip } = skipWithoutDatabase();
let t: TestPlatform;
const sentOutbound: OutboundEmail[] = [];
let gmailAuthorizeResult = true;
let gmailSyncCalls = 0;
let gmailSendCalls = 0;
let gmailInboxEmail = "support@example.test";
const createdOrgIds: string[] = [];

const testOutboundAdapter: EmailOutbound = {
  provider: "agentmail",
  async send({ message }) {
    sentOutbound.push(message);
    return {
      status: "sent",
      providerMessageId: `am_${sentOutbound.length}`,
      internetMessageId: `<am_${sentOutbound.length}@agentmail.to>`,
      providerThreadId: `thr_${sentOutbound.length}`,
    };
  },
};

const testGmailProvider: InboxProvider = {
  async sync() {
    gmailSyncCalls += 1;
    return InboxSyncPage.parse({
      messages: [
        {
          id: `gm_in_${gmailSyncCalls}`,
          threadId: "gm_thr_1",
          from: "Customer <customer@example.test>",
          to: gmailInboxEmail,
          subject: "Question about order",
          text: "Need help with my order",
          sentAt: "2026-12-01T10:00:00.000Z",
          internetMessageId: `<gm_in_${gmailSyncCalls}@example.test>`,
          outbound: false,
          hasAttachments: false,
        },
      ],
      deletedIds: [],
      complete: true,
      cursor: {
        phase: "history",
        historyId: String(gmailSyncCalls),
        pageToken: null,
        baseline: null,
      },
    });
  },
  async send(input) {
    if (!gmailAuthorizeResult) {
      // Simulate authorize returning false -> null from gmailAdapter.send.
      return null;
    }
    const ok = await input.authorize();
    if (!ok) return null;
    gmailSendCalls += 1;
    return { id: `gm_sent_${gmailSendCalls}` };
  },
};

const testMailPlugin: ServerPlugin = {
  manifest: {
    name: "grow1-test-mail",
    version: "1.0.0",
    apiVersion: `^${PLUGIN_API_VERSION}`,
    entities: [],
    permissions: [],
    publishes: [],
    subscribes: [],
    actions: [],
    provides: [EmailOutboundPort.key, InboxProviderPort.key],
  },
  install({ ports }) {
    ports.provide("grow1-test-mail", EmailOutboundPort, testOutboundAdapter);
    ports.provide("grow1-test-mail", InboxProviderPort, testGmailProvider);
  },
};

before(async () => {
  if (skip) return;
  t = await createTestPlatform({
    plugins: [
      ...corePlugins,
      crm,
      createSupportServerPlugin({ rolePermissions }),
      createInboxServerPlugin({
        rolePermissions,
        encryptionKey: INBOX_ENCRYPTION_KEY,
        googleClientId: "client",
        callbackUrl: "https://workspace.test/api/inbox/google/callback",
      }),
      testMailPlugin,
    ],
  });
});

after(async () => {
  if (!t) return;
  try {
    for (const orgId of createdOrgIds) {
      await t.platform.db
        .delete(inboxReplies)
        .where(eq(inboxReplies.organizationId, orgId));
      await t.platform.db
        .delete(inboxMessages)
        .where(eq(inboxMessages.organizationId, orgId));
      await t.platform.db
        .delete(inboxThreads)
        .where(eq(inboxThreads.organizationId, orgId));
      await t.platform.db
        .delete(inboxTombstones)
        .where(eq(inboxTombstones.organizationId, orgId));
      await t.platform.db
        .delete(oauthStates)
        .where(eq(oauthStates.organizationId, orgId));
      await t.platform.db
        .delete(mailboxes)
        .where(eq(mailboxes.organizationId, orgId));
    }
  } finally {
    await t.close();
  }
});

async function setupSupportAndInboxWorkspace() {
  const organizationId = randomUUID();
  createdOrgIds.push(organizationId);
  await enableApps(t.platform, organizationId, ["support", "inbox", "crm"]);

  const owner = await createMember(t.platform, organizationId, "owner", {
    rolePermissions,
  });
  const asOwner = call(t.platform, owner.principal);

  const supportInbox = `support-${organizationId.slice(0, 8)}@example.test`;
  await asOwner("workspace.app.configure", {
    appId: "support",
    config: { emailInbox: supportInbox },
    secrets: {
      emailApiKey: "am_test_key",
      emailWebhookSecret: `whsec_${Buffer.alloc(24, 6).toString("base64")}`,
    },
  });

  gmailInboxEmail = `inbox-${organizationId.slice(0, 8)}@example.test`;
  const createdMailbox = InboxResult.parse(
    await asOwner("inbox.mailbox.create", { name: "Gmail Main" }),
  );
  const oauthStart = (await asOwner("inbox.oauth.start", {
    id: createdMailbox.id,
    expectedVersion: 1,
  })) as { url: string };
  const stateId = new URL(oauthStart.url).searchParams.get("state")!;
  await asOwner("inbox.oauth.consume", { id: stateId });
  await call(t.platform, {
    organizationId,
    actor: { kind: "service", id: "inbox.oauth" },
    permissions: ["inbox:run"],
  })("inbox.oauth.complete", {
    id: stateId,
    email: gmailInboxEmail,
    refreshToken: "refresh-token-1",
  });
  await runInboxOnce(t.platform, organizationId, INBOX_ENCRYPTION_KEY);

  const threads = z
    .array(InboxThread)
    .parse(await asOwner("inbox.thread.list", { mailboxId: createdMailbox.id }));
  const inboxThread = threads[0]!;

  return {
    organizationId,
    owner,
    asOwner,
    supportInbox,
    mailboxId: createdMailbox.id,
    inboxThreadId: inboxThread.id,
  };
}

test(
  "Gate 4 e2e: OWNEVERYTHING_SEND_BARRIER holds support & inbox queued replies without cancellation while keeping Gmail sync active, and gmailAdapter.send returning null maps to blocked",
  { skip },
  async () => {
    sentOutbound.length = 0;
    gmailAuthorizeResult = true;
    const fx = await setupSupportAndInboxWorkspace();

    // Queue a Support reply.
    const ticket = TicketRecord.parse(
      await fx.asOwner("support.ticket.create", {
        subject: "Barrier test ticket",
        requesterEmail: "cust@example.test",
      }),
    );
    const supportDraft = TicketReplyResult.parse(
      await fx.asOwner("support.reply.save", {
        ticketId: ticket.id,
        body: "Support reply body under barrier",
      }),
    );
    await fx.asOwner("support.reply.send", {
      id: supportDraft.id,
      expectedVersion: supportDraft.version,
    });

    // Queue an Inbox reply.
    const inboxDraft = InboxResult.parse(
      await fx.asOwner("inbox.reply.save", {
        threadId: fx.inboxThreadId,
        to: "customer@example.test",
        body: "Inbox reply body under barrier",
      }),
    );
    await fx.asOwner("inbox.reply.approve", {
      id: inboxDraft.id,
      expectedVersion: inboxDraft.version,
    });

    // Activate external send barrier.
    const prevBarrier = process.env["OWNEVERYTHING_SEND_BARRIER"];
    const prevToken = process.env["OWNEVERYTHING_SEND_BARRIER_TOKEN"];
    const barrierToken = `barrier-${randomUUID()}`;
    process.env["OWNEVERYTHING_SEND_BARRIER"] = "pending_reconciliation";
    process.env["OWNEVERYTHING_SEND_BARRIER_TOKEN"] = barrierToken;

    try {
      const sentBefore = sentOutbound.length;
      const gmailSentBefore = gmailSendCalls;

      // Support worker sees no sendable work and leaves reply as 'queued' (never cancelled).
      assert.equal(await runSupportEmailOnce(t.platform, fx.organizationId), false);
      const supportMsgs = TicketMessagePage.parse(
        await fx.asOwner("support.message.list", { ticketId: ticket.id }),
      );
      assert.equal(supportMsgs.rows[0]?.status, "queued");
      assert.equal(sentOutbound.length, sentBefore);

      // Inbox worker leaves reply 'queued' (never cancelled), while Gmail sync STILL runs!
      assert.equal(await runInboxOnce(t.platform, fx.organizationId, INBOX_ENCRYPTION_KEY), false);
      const setupBeforeSync = InboxSetup.parse(
        await fx.asOwner("inbox.setup.get", {}),
      );
      const mbBeforeSync = setupBeforeSync.mailboxes[0]!;
      await fx.asOwner("inbox.mailbox.sync", {
        id: mbBeforeSync.id,
        expectedVersion: mbBeforeSync.version,
      });
      const syncCountBefore = gmailSyncCalls;
      assert.equal(
        await runInboxOnce(t.platform, fx.organizationId, INBOX_ENCRYPTION_KEY),
        true,
      );
      assert.equal(gmailSyncCalls, syncCountBefore + 1);
      assert.equal(gmailSendCalls, gmailSentBefore);

      const detailUnderBarrier = InboxThreadDetail.parse(
        await fx.asOwner("inbox.thread.get", { id: fx.inboxThreadId }),
      );
      const heldInboxReply = detailUnderBarrier.replies.find(
        (r) => r.id === inboxDraft.id,
      );
      assert.equal(heldInboxReply?.status, "queued");

      // Clear barrier via workspace.email.barrier.clear; both queued replies now deliver!
      await fx.asOwner("workspace.email.barrier.clear", { token: barrierToken });
      assert.equal(await runSupportEmailOnce(t.platform, fx.organizationId), true);
      assert.equal(sentOutbound.length, sentBefore + 1);

      assert.equal(
        await runInboxOnce(t.platform, fx.organizationId, INBOX_ENCRYPTION_KEY),
        true,
      );
      assert.equal(gmailSendCalls, gmailSentBefore + 1);
    } finally {
      if (prevBarrier === undefined) delete process.env["OWNEVERYTHING_SEND_BARRIER"];
      else process.env["OWNEVERYTHING_SEND_BARRIER"] = prevBarrier;
      if (prevToken === undefined) delete process.env["OWNEVERYTHING_SEND_BARRIER_TOKEN"];
      else process.env["OWNEVERYTHING_SEND_BARRIER_TOKEN"] = prevToken;
    }

    // gmailAdapter.send returning null maps to 'blocked' in email_dispatches, NOT 'uncertain'.
    gmailAuthorizeResult = false;
    const blockedDraft = InboxResult.parse(
      await fx.asOwner("inbox.reply.save", {
        threadId: fx.inboxThreadId,
        to: "customer@example.test",
        body: "Will be authorization_revoked",
      }),
    );
    await fx.asOwner("inbox.reply.approve", {
      id: blockedDraft.id,
      expectedVersion: blockedDraft.version,
    });
    assert.equal(
      await runInboxOnce(t.platform, fx.organizationId, INBOX_ENCRYPTION_KEY),
      true,
    );
    const [dispatchRow] = await t.platform.db
      .select()
      .from(emailDispatches)
      .where(
        and(
          eq(emailDispatches.organizationId, fx.organizationId),
          eq(emailDispatches.sourceRecordId, blockedDraft.id),
        ),
      );
    assert.equal(dispatchRow?.status, "blocked");
    assert.equal(dispatchRow?.blockReason, "authorization_revoked");
  },
);

test(
  "Gate 5 e2e: support.reply.send & inbox.reply.approve externalSend interception, full-body approvalPreview & Host Batch Approve/Reject UI",
  { skip },
  async () => {
    const fx = await setupSupportAndInboxWorkspace();
    const agentId = `agent:grow1-e2e-${randomUUID().slice(0, 8)}`;

    await fx.asOwner("workspace.agent.register", {
      agentId,
      name: "E2E Outbound Agent",
      description: "Tests externalSend and approvalPreview",
      responsibleUserId: fx.owner.principal.actor.id,
    });
    await fx.asOwner("workspace.agent.setPolicy", {
      agentId,
      autonomyPolicy: {
        read: "auto",
        internal_write: "auto",
        external_effect: "auto",
        admin: "deny",
        actionOverrides: {
          "support.reply.send": "auto",
          "inbox.reply.approve": "auto",
        },
      },
      expectedVersion: 1,
    });

    const batchId = randomUUID();
    const batchLabel = "Customer Follow-ups";
    const agentPrincipal: Principal = {
      organizationId: fx.organizationId,
      actor: { kind: "agent", id: agentId },
      permissions: [
        "support:read",
        "support:write",
        "support:send",
        "inbox:read",
        "inbox:write",
        "inbox:send",
      ],
      approvalBatch: { id: batchId, label: batchLabel },
    };

    const fullSupportBody = `Hello customer,\n\n${"Detailed resolution line. ".repeat(30)}End of message.`;
    const ticket = TicketRecord.parse(
      await fx.asOwner("support.ticket.create", {
        subject: "Full preview check",
        requesterEmail: "vip@example.test",
      }),
    );
    const supportDraft = TicketReplyResult.parse(
      await call(t.platform, agentPrincipal)(
        "support.reply.save",
        { ticketId: ticket.id, body: fullSupportBody },
      ),
    );
    const supportPending = PendingApprovalOutcome.parse(
      await call(t.platform, agentPrincipal)(
        "support.reply.send",
        { id: supportDraft.id, expectedVersion: supportDraft.version },
      ),
    );

    const fullInboxBody = `Hi from Inbox,\n\n${"Full context line. ".repeat(25)}Signature.`;
    const inboxDraft = InboxResult.parse(
      await call(t.platform, agentPrincipal)(
        "inbox.reply.save",
        {
          threadId: fx.inboxThreadId,
          to: "vip@example.test",
          body: fullInboxBody,
        },
      ),
    );
    const inboxPending = PendingApprovalOutcome.parse(
      await call(t.platform, agentPrincipal)(
        "inbox.reply.approve",
        { id: inboxDraft.id, expectedVersion: inboxDraft.version },
      ),
    );

    const supportApproval = WorkspaceApproval.parse(
      await fx.asOwner("workspace.approval.get", {
        id: supportPending.approvalId,
      }),
    );
    assert.equal(supportApproval.renderedPreview?.sender, fx.supportInbox);
    assert.equal(supportApproval.renderedPreview?.recipient, "vip@example.test");
    assert.equal(supportApproval.renderedPreview?.subject, "Re: Full preview check");
    assert.equal(supportApproval.renderedPreview?.body, fullSupportBody);
    assert.equal(supportApproval.batchId, batchId);
    assert.equal(supportApproval.batchLabel, batchLabel);

    const inboxApproval = WorkspaceApproval.parse(
      await fx.asOwner("workspace.approval.get", {
        id: inboxPending.approvalId,
      }),
    );
    assert.equal(inboxApproval.renderedPreview?.sender, gmailInboxEmail);
    assert.equal(inboxApproval.renderedPreview?.recipient, "vip@example.test");
    assert.equal(inboxApproval.renderedPreview?.body, fullInboxBody);

    // Host UI helpers & SSR verification.
    assert.equal(
      approvalRequesterLabel({ agentId: "u1", requesterKind: "user" }),
      "User",
    );
    assert.equal(
      approvalRequesterLabel({
        agentId: "personal-ai:t1",
        requesterKind: "personal_ai",
      }),
      "Personal AI",
    );
    assert.equal(
      approvalRequesterLabel({
        agentId: "automation:a1",
        requesterKind: "automation",
      }),
      "Automation",
    );
    assert.equal(
      approvalRequesterLabel({ agentId: "agent:x", requesterKind: "agent" }),
      "Agent",
    );

    const batchPayload = buildBatchApproveInput(
      [supportApproval, inboxApproval],
      "Verified full bodies",
    );
    assert.deepEqual(
      batchPayload.expectedVersions,
      {
        [supportApproval.id]: supportApproval.version,
        [inboxApproval.id]: inboxApproval.version,
      },
    );
    assert.deepEqual(
      batchPayload.expectedContentVersions,
      {
        [supportApproval.id]: supportApproval.contentVersion ?? 1,
        [inboxApproval.id]: inboxApproval.contentVersion ?? 1,
      },
    );

    const client: ActionClient = {
      permissions: ["approval:read", "approval:manage"],
      async execute() {
        return { rows: [supportApproval, inboxApproval], nextAfter: null };
      },
    };
    const ssrHtml = renderToStaticMarkup(
      createElement(ApprovalsPage, { actions: client }),
    );
    assert.match(ssrHtml, /aria-label="Requester kind"/);
    assert.match(ssrHtml, /aria-label="Batch review and approve"/);

    // Confirm packages/host/src/approvals.tsx renders full renderedPreview fields & Batch Reject without clipping.
    const approvalsSource = readFileSync(
      resolve(REPO_ROOT, "packages/host/src/approvals.tsx"),
      "utf8",
    );
    assert.match(approvalsSource, /workspace\.approval\.batchReject/);
    assert.match(approvalsSource, /item\.renderedPreview\.sender/);
    assert.match(approvalsSource, /item\.renderedPreview\.recipient/);
    assert.match(approvalsSource, /item\.renderedPreview\.subject/);
    assert.match(
      approvalsSource,
      /<RenderedPreviewBody preview=\{item\.renderedPreview\} \/>/,
    );
    assert.match(approvalsSource, /sandbox=""/);
    assert.match(approvalsSource, /preview\.body/);
  },
);
