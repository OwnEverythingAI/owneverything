import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { eq } from "drizzle-orm";
import {
  DEFAULT_AGENT_AUTONOMY_POLICY,
  EmailOutboundPort,
  InboxComposeResult,
  InboxProviderPort,
  InboxResult,
  InboxSyncPage,
  InboxThreadDetail,
  PLUGIN_API_VERSION,
  PendingApprovalOutcome,
  WorkspaceApproval,
  type EmailOutbound,
  type InboxProvider,
  type OutboundEmail,
} from "@owneverything/contracts";
import {
  ActionError,
  coreSchema,
  setWorkspaceAppEnabled,
  signStandardWebhook,
  type Principal,
  type ServerPlugin,
} from "@owneverything/core";
import { user } from "@owneverything/core/auth";
import { setMembership } from "@owneverything/core/auth/admin";
import { createInboxServerPlugin } from "@owneverything/mod-inbox/server";
import {
  createInboxGmailPushHandler,
  INBOX_GMAIL_PUSH_ACTOR,
  MAX_GMAIL_PUSH_BYTES,
} from "./inbox-gmail-push.ts";
import { createInboxEmailWebhookHandler } from "./inbox-email.ts";
import { createPlatform, defaultPlugins } from "./platform.ts";
import { rolePermissions as webRolePermissions } from "./role-permissions.ts";

const DATABASE_URL = process.env["DATABASE_URL"];
const skip = !DATABASE_URL && "DATABASE_URL not set";
const ENCRYPTION_KEY = Buffer.alloc(32, 13).toString("base64");
const PUSH_SECRET = "grow2-super-secret-push-token";

function makePubSubBody(
  data: unknown,
  messageId = `msg-${randomUUID()}`,
  base64Url = false,
): string {
  const encoded = Buffer.from(JSON.stringify(data), "utf8").toString(
    base64Url ? "base64url" : "base64",
  );
  return JSON.stringify({
    message: {
      data: encoded,
      messageId,
    },
  });
}

async function waitFor(
  check: () => Promise<boolean> | boolean,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(25);
  }
  throw new Error("Timed out waiting for async condition");
}

// ============================================================================
// 1. Unit Tests — POST /api/inbox/gmail/push (503 / 401 / 413 / 400 / 200)
// ============================================================================

test("createInboxGmailPushHandler enforces 405, 503, constant-time 401, 413, 400, and deterministic bounded retryKey on 200", async () => {
  const executed: Array<{
    name: string;
    input: unknown;
    principal: Principal;
    retryKey: string | undefined;
  }> = [];

  const mockRuntime = {
    async execute(
      name: string,
      input: unknown,
      principal: Principal,
      retryKey?: string,
    ) {
      executed.push({ name, input, principal, retryKey });
      return { matched: 1, triggered: 1 };
    },
  };
  const organizationId = randomUUID();

  // 405 on GET
  const unconfiguredHandler = createInboxGmailPushHandler({
    runtime: mockRuntime,
    organizationId,
  });
  const getResp = await unconfiguredHandler(
    new Request("https://app.test/api/inbox/gmail/push", { method: "GET" }),
  );
  assert.equal(getResp.status, 405);

  // 503 when pushSecret is missing or blank
  const missingSecretResp = await unconfiguredHandler(
    new Request("https://app.test/api/inbox/gmail/push", {
      method: "POST",
      headers: { Authorization: `Bearer ${PUSH_SECRET}` },
      body: "{}",
    }),
  );
  assert.equal(missingSecretResp.status, 503);

  const handler = createInboxGmailPushHandler({
    runtime: mockRuntime,
    organizationId,
    pushSecret: PUSH_SECRET,
  });

  // 401 cases: missing token, wrong token, prefix, different length, bad query token
  for (const [url, authHeader] of [
    ["https://app.test/api/inbox/gmail/push", undefined],
    ["https://app.test/api/inbox/gmail/push", "Bearer wrong"],
    ["https://app.test/api/inbox/gmail/push", `Bearer ${PUSH_SECRET.slice(0, -1)}`],
    ["https://app.test/api/inbox/gmail/push", `Bearer ${PUSH_SECRET}x`],
    [`https://app.test/api/inbox/gmail/push?token=wrong-token`, undefined],
  ] as const) {
    const resp = await handler(
      new Request(url, {
        method: "POST",
        headers: authHeader ? { Authorization: authHeader } : {},
        body: "{}",
      }),
    );
    assert.equal(resp.status, 401);
    assert.deepEqual(await resp.json(), { error: "Unauthorized" });
  }

  // 413 when Content-Length exceeds 256 KiB or streamed body exceeds 256 KiB
  const overHeaderResp = await handler(
    new Request("https://app.test/api/inbox/gmail/push", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${PUSH_SECRET}`,
        "Content-Length": String(MAX_GMAIL_PUSH_BYTES + 1),
      },
      body: "{}",
    }),
  );
  assert.equal(overHeaderResp.status, 413);

  const overStreamResp = await handler(
    new Request("https://app.test/api/inbox/gmail/push", {
      method: "POST",
      headers: { Authorization: `Bearer ${PUSH_SECRET}` },
      body: "x".repeat(MAX_GMAIL_PUSH_BYTES + 32),
    }),
  );
  assert.equal(overStreamResp.status, 413);

  // 400 cases: invalid JSON, invalid envelope, invalid base64, invalid Gmail push payload
  for (const badBody of [
    "{not-json",
    JSON.stringify({ message: { data: "", messageId: "m1" } }),
    JSON.stringify({ message: { data: "not!valid!base64!", messageId: "m1" } }),
    makePubSubBody({ emailAddress: "not-an-email", historyId: "123" }),
    makePubSubBody({ emailAddress: "inbox@example.test", historyId: "abc" }),
  ]) {
    const resp = await handler(
      new Request("https://app.test/api/inbox/gmail/push", {
        method: "POST",
        headers: { Authorization: `Bearer ${PUSH_SECRET}` },
        body: badBody,
      }),
    );
    assert.equal(resp.status, 400);
  }

  // 200 via Bearer token + base64url + numeric historyId + long messageId -> bounded retryKey
  const longMessageId = "pub-" + "a".repeat(500);
  const expectedRetryKey = `inbox.gmail.push:${createHash("sha256").update(longMessageId).digest("hex")}`;
  assert.ok(expectedRetryKey.length <= 200);

  const okBearerResp = await handler(
    new Request("https://app.test/api/inbox/gmail/push", {
      method: "POST",
      headers: { Authorization: `Bearer ${PUSH_SECRET}` },
      body: makePubSubBody(
        { emailAddress: "support@example.test", historyId: 9001 },
        longMessageId,
        true,
      ),
    }),
  );
  assert.equal(okBearerResp.status, 200);
  assert.deepEqual(await okBearerResp.json(), {
    ok: true,
    matched: 1,
    triggered: 1,
  });
  assert.equal(executed.length, 1);
  assert.equal(executed[0]?.name, "inbox.gmail.notifyPush");
  assert.deepEqual(executed[0]?.input, {
    emailAddress: "support@example.test",
    historyId: "9001",
  });
  assert.deepEqual(executed[0]?.principal, {
    organizationId,
    actor: { kind: "service", id: INBOX_GMAIL_PUSH_ACTOR },
    permissions: ["inbox:run"],
    allowedActions: ["inbox.gmail.notifyPush"],
  });
  assert.equal(executed[0]?.retryKey, expectedRetryKey);

  // 200 via ?token= query param (Pub/Sub push convention)
  const okQueryResp = await handler(
    new Request(
      `https://app.test/api/inbox/gmail/push?token=${encodeURIComponent(PUSH_SECRET)}`,
      {
        method: "POST",
        body: makePubSubBody(
          { emailAddress: "support@example.test", historyId: "9002" },
          "msg-query-1",
        ),
      },
    ),
  );
  assert.equal(okQueryResp.status, 200);
  assert.equal(executed.length, 2);

  // 200 when Pub/Sub sends an OIDC JWT in Authorization: Bearer alongside valid ?token=
  const okOidcPlusTokenResp = await handler(
    new Request(
      `https://app.test/api/inbox/gmail/push?token=${encodeURIComponent(PUSH_SECRET)}`,
      {
        method: "POST",
        headers: { Authorization: "Bearer eyJhbGciOiJSUzI1NiJ9.oidc-jwt.sig" },
        body: makePubSubBody(
          { emailAddress: "support@example.test", historyId: "9003" },
          "msg-oidc-query-1",
        ),
      },
    ),
  );
  assert.equal(okOidcPlusTokenResp.status, 200);
  assert.equal(executed.length, 3);

  // Non-retryable ActionErrors (FORBIDDEN, NOT_FOUND, INVALID_INPUT) return 202 ACK; CONFLICT returns 409; transient returns 503
  for (const [code, expectedStatus] of [
    ["FORBIDDEN", 202],
    ["NOT_FOUND", 202],
    ["INVALID_INPUT", 202],
    ["CONFLICT", 409],
  ] as const) {
    const errHandler = createInboxGmailPushHandler({
      runtime: {
        async execute() {
          throw new ActionError(code, `err:${code}`);
        },
      },
      organizationId,
      pushSecret: PUSH_SECRET,
    });
    const errResp = await errHandler(
      new Request("https://app.test/api/inbox/gmail/push", {
        method: "POST",
        headers: { Authorization: `Bearer ${PUSH_SECRET}` },
        body: makePubSubBody(
          { emailAddress: "support@example.test", historyId: "9004" },
          `msg-err-${code}`,
        ),
      }),
    );
    assert.equal(errResp.status, expectedStatus);
  }
  const transientHandler = createInboxGmailPushHandler({
    runtime: {
      async execute() {
        throw new Error("db timeout");
      },
    },
    organizationId,
    pushSecret: PUSH_SECRET,
  });
  const transientResp = await transientHandler(
    new Request("https://app.test/api/inbox/gmail/push", {
      method: "POST",
      headers: { Authorization: `Bearer ${PUSH_SECRET}` },
      body: makePubSubBody(
        { emailAddress: "support@example.test", historyId: "9005" },
        "msg-err-transient",
      ),
    }),
  );
  assert.equal(transientResp.status, 503);
});

// ============================================================================
// 2. DB Integration — dispatchMutationWakes + POST /api/inbox/gmail/push
// ============================================================================

test(
  "dispatchMutationWakes wakes inbox:mailbox-sync ONLY when inbox.gmail.notifyPush returns triggered > 0 (no-op push does not wake)",
  { skip },
  async () => {
    let syncCalls = 0;
    const currentHistoryId = "500";

    const mockGmailProvider: InboxProvider = {
      async sync() {
        syncCalls += 1;
        return InboxSyncPage.parse({
          messages: [],
          deletedIds: [],
          complete: true,
          cursor: {
            phase: "history",
            historyId: currentHistoryId,
            pageToken: null,
            baseline: null,
          },
        });
      },
      async send() {
        return { id: "gm_unused" };
      },
    };

    const mockGmailPlugin: ServerPlugin = {
      manifest: {
        name: "test-gmail-wake",
        version: "1.0.0",
        apiVersion: `^${PLUGIN_API_VERSION}`,
        entities: [],
        permissions: [],
        publishes: [],
        subscribes: [],
        actions: [],
        provides: [InboxProviderPort.key],
      },
      install({ ports }) {
        ports.provide("test-gmail-wake", InboxProviderPort, mockGmailProvider);
      },
    };

    const p = createPlatform(
      DATABASE_URL!,
      [
        ...defaultPlugins.filter(
          (x) => !["inbox", "inbox-gmail"].includes(x.manifest.name),
        ),
        createInboxServerPlugin({
          rolePermissions: webRolePermissions,
          encryptionKey: ENCRYPTION_KEY,
          googleClientId: "client-wake",
          callbackUrl: "https://workspace.test/api/inbox/google/callback",
        }),
        mockGmailPlugin,
      ],
      { pollIntervalMs: 60_000 },
    );

    const organizationId = randomUUID();
    const ownerId = randomUUID();
    const now = new Date();

    try {
      await p.migrate();
      await p.db.delete(coreSchema.outbox);
      await setWorkspaceAppEnabled(p.db, organizationId, "inbox", true);

      await p.db.insert(user).values({
        id: ownerId,
        name: "Wake Owner",
        email: `${ownerId}@example.test`,
        emailVerified: false,
        createdAt: now,
        updatedAt: now,
      });
      await setMembership(p.db, organizationId, ownerId, "owner");

      const ownerPrincipal: Principal = {
        organizationId,
        actor: { kind: "user", id: ownerId },
        permissions: [...webRolePermissions.owner],
      };

      const mb = InboxResult.parse(
        await p.runtime.execute(
          "inbox.mailbox.create",
          { name: "Wake Gmail" },
          ownerPrincipal,
          randomUUID(),
        ),
      );
      const oauth = (await p.runtime.execute(
        "inbox.oauth.start",
        { id: mb.id, expectedVersion: 1 },
        ownerPrincipal,
        randomUUID(),
      )) as { url: string };
      const stateId = new URL(oauth.url).searchParams.get("state")!;
      await p.runtime.execute(
        "inbox.oauth.consume",
        { id: stateId },
        ownerPrincipal,
        randomUUID(),
      );
      await p.runtime.execute(
        "inbox.oauth.complete",
        {
          id: stateId,
          email: "wake@example.test",
          refreshToken: "refresh-wake",
        },
        {
          organizationId,
          actor: { kind: "service", id: "inbox.oauth" },
          permissions: ["inbox:run"],
        },
        randomUUID(),
      );

      p.events.start({ mode: "event-driven" });
      p.workers.start(organizationId, { mode: "event-driven" });

      // Boot sync executes once and settles into 15-min idle
      await waitFor(() => syncCalls === 1);
      await sleep(100);
      assert.equal(syncCalls, 1);

      const pushHandler = createInboxGmailPushHandler({
        runtime: p.runtime,
        organizationId,
        pushSecret: PUSH_SECRET,
      });

      // Stale/equal historyId (<= 500) -> triggered: 0 -> MUST NOT wake inbox:mailbox-sync
      const noopResp = await pushHandler(
        new Request("https://workspace.test/api/inbox/gmail/push", {
          method: "POST",
          headers: { Authorization: `Bearer ${PUSH_SECRET}` },
          body: makePubSubBody(
            { emailAddress: "wake@example.test", historyId: "500" },
            `msg-noop-${randomUUID()}`,
          ),
        }),
      );
      assert.equal(noopResp.status, 200);
      assert.deepEqual(await noopResp.json(), {
        ok: true,
        matched: 1,
        triggered: 0,
      });
      await sleep(200);
      assert.equal(
        syncCalls,
        1,
        "No-op Gmail push (triggered=0) must NOT wake inbox:mailbox-sync",
      );

      // Newer historyId (> 500) -> triggered: 1 -> dispatchMutationWakes wakes inbox:mailbox-sync immediately
      const wakeResp = await pushHandler(
        new Request("https://workspace.test/api/inbox/gmail/push", {
          method: "POST",
          headers: { Authorization: `Bearer ${PUSH_SECRET}` },
          body: makePubSubBody(
            { emailAddress: "wake@example.test", historyId: "501" },
            `msg-wake-${randomUUID()}`,
          ),
        }),
      );
      assert.equal(wakeResp.status, 200);
      assert.deepEqual(await wakeResp.json(), {
        ok: true,
        matched: 1,
        triggered: 1,
      });
      await waitFor(() => syncCalls === 2);
    } finally {
      await p.workers.stop();
      await p.events.stop();
      await p.db
        .delete(coreSchema.outbox)
        .where(eq(coreSchema.outbox.organizationId, organizationId));
      await p.close();
    }
  },
);

// ============================================================================
// 3. DB Integration — Agent compose approval -> event-driven dispatch -> inbound reply threading
// ============================================================================

test(
  "Managed agent inbox.message.compose routes through workspace_approvals, dispatches via event-driven worker without Re:, and threads inbound Resend reply",
  { skip },
  async () => {
    const sentResend: OutboundEmail[] = [];
    const mockResendOutbound: EmailOutbound = {
      provider: "resend",
      async send({ message }) {
        sentResend.push(message);
        return {
          status: "sent",
          providerMessageId: `<re_agent_compose_${sentResend.length}@resend.example>`,
          internetMessageId: `<re_agent_compose_${sentResend.length}@resend.example>`,
          providerThreadId: null,
        };
      },
    };

    const p = createPlatform(
      DATABASE_URL!,
      [
        ...defaultPlugins.filter(
          (x) =>
            !["inbox", "inbox-gmail", "support-agentmail"].includes(
              x.manifest.name,
            ),
        ),
        createInboxServerPlugin({
          rolePermissions: webRolePermissions,
          encryptionKey: ENCRYPTION_KEY,
          resendOutbound: mockResendOutbound,
        }),
      ],
      { pollIntervalMs: 60_000 },
    );

    const organizationId = randomUUID();
    const ownerId = randomUUID();
    const now = new Date();

    try {
      await p.migrate();
      await p.db.delete(coreSchema.outbox);
      await setWorkspaceAppEnabled(p.db, organizationId, "inbox", true);

      await p.db.insert(user).values({
        id: ownerId,
        name: "Compose Owner",
        email: `${ownerId}@example.test`,
        emailVerified: false,
        createdAt: now,
        updatedAt: now,
      });
      await setMembership(p.db, organizationId, ownerId, "owner");

      const ownerPrincipal: Principal = {
        organizationId,
        actor: { kind: "user", id: ownerId },
        permissions: [...webRolePermissions.owner],
      };
      const callOwner = (name: string, input: unknown) =>
        p.runtime.execute(name, input, ownerPrincipal, randomUUID());

      const reSecret = `whsec_${Buffer.alloc(24, 9).toString("base64")}`;
      const reBox = InboxResult.parse(
        await callOwner("inbox.mailbox.configureWebhook", {
          name: "Agent Compose Resend",
          provider: "resend",
          email: "founders@company.example",
          webhookSecret: reSecret,
          apiKey: "re_agent_key",
        }),
      );

      const agentId = `agent:compose-${randomUUID().slice(0, 8)}`;
      await callOwner("workspace.agent.register", {
        agentId,
        name: "Outreach Agent",
        description: "Composes outbound introductions for human approval.",
        responsibleUserId: ownerId,
        autonomyPolicy: DEFAULT_AGENT_AUTONOMY_POLICY,
      });
      const agentPrincipal: Principal = {
        organizationId,
        actor: { kind: "agent", id: agentId, runId: "run-compose-1" },
        permissions: ["inbox:read", "inbox:write", "inbox:send"],
      };
      const callAgent = (name: string, input: unknown) =>
        p.runtime.execute(name, input, agentPrincipal, randomUUID());

      p.events.start({ mode: "event-driven" });
      p.workers.start(organizationId, { mode: "event-driven" });

      // Agent saves compose draft (internal_write) -> succeeds immediately
      const composed = InboxComposeResult.parse(
        await callAgent("inbox.message.compose", {
          mailboxId: reBox.id,
          to: "prospect@partner.example",
          subject: "Intro from Founders",
          body: "Would love to connect next week.",
        }),
      );

      // Agent calls inbox.reply.approve (external_effect) -> intercepted into workspace_approvals
      const pending = PendingApprovalOutcome.parse(
        await callAgent("inbox.reply.approve", {
          id: composed.id,
          expectedVersion: composed.version,
        }),
      );
      assert.equal(pending.status, "pending_approval");
      assert.equal(sentResend.length, 0);

      // Owner approves -> queues and event-driven worker dispatches
      const approved = WorkspaceApproval.parse(
        await callOwner("workspace.approval.approve", {
          id: pending.approvalId,
          note: "Looks good",
        }),
      );
      assert.equal(approved.status, "approved");

      await waitFor(() => sentResend.length === 1);
      assert.equal(sentResend[0]?.subject, "Intro from Founders");
      assert.equal(sentResend[0]?.to, "prospect@partner.example");
      assert.equal(sentResend[0]?.from, "founders@company.example");

      await waitFor(async () => {
        const d = InboxThreadDetail.parse(
          await callOwner("inbox.thread.get", { id: composed.threadId }),
        );
        return d.replies[0]?.status === "sent" && d.messages.length === 1;
      });

      const sentDetail = InboxThreadDetail.parse(
        await callOwner("inbox.thread.get", { id: composed.threadId }),
      );
      assert.equal(sentDetail.mailboxProvider, "resend");
      assert.equal(sentDetail.messages[0]?.direction, "outbound");
      assert.equal(
        sentDetail.messages[0]?.internetMessageId,
        "<re_agent_compose_1@resend.example>",
      );

      // Inbound customer reply via signed Resend webhook threads into the composed thread
      const nowMs = Date.now();
      const ts = String(Math.floor(nowMs / 1000));
      const hook = createInboxEmailWebhookHandler({
        db: p.db,
        runtime: p.runtime,
        organizationId,
        encryptionKey: ENCRYPTION_KEY,
        now: () => nowMs,
      });
      const replyPayload = JSON.stringify({
        type: "email.received",
        created_at: new Date(nowMs).toISOString(),
        data: {
          email_id: "re_prospect_reply_1",
          message_id: "<prospect-1@partner.example>",
          from: "Prospect <prospect@partner.example>",
          to: ["founders@company.example"],
          subject: "Re: Intro from Founders",
          text: "Tuesday at 2pm works.",
          headers: [
            {
              name: "In-Reply-To",
              value: "<re_agent_compose_1@resend.example>",
            },
          ],
        },
      });
      const svixId = `msg_${randomUUID()}`;
      const hookResp = await hook(
        new Request(`https://workspace.test/api/inbox/email/resend/${reBox.id}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "svix-id": svixId,
            "svix-timestamp": ts,
            "svix-signature": signStandardWebhook(reSecret, svixId, ts, replyPayload),
          },
          body: replyPayload,
        }),
        "resend",
        reBox.id,
      );
      assert.equal(hookResp.status, 200);
      const hookJson = (await hookResp.json()) as {
        ok: boolean;
        outcome: string;
        threadId: string;
      };
      assert.equal(hookJson.ok, true);
      assert.equal(hookJson.outcome, "recorded");
      assert.equal(hookJson.threadId, composed.threadId);

      const finalDetail = InboxThreadDetail.parse(
        await callOwner("inbox.thread.get", { id: composed.threadId }),
      );
      assert.equal(finalDetail.messages.length, 2);
      assert.equal(finalDetail.messages[0]?.direction, "outbound");
      assert.equal(finalDetail.messages[1]?.direction, "inbound");
    } finally {
      await p.workers.stop();
      await p.events.stop();
      await p.db
        .delete(coreSchema.outbox)
        .where(eq(coreSchema.outbox.organizationId, organizationId));
      await p.close();
    }
  },
);
