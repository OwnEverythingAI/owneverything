import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import {
  CompanyRecord,
  EmailOutboundPort,
  InboxResult,
  InboxSetup,
  InboxThread,
  InboxThreadDetail,
  InboxProviderPort,
  PLUGIN_API_VERSION,
  PublishedAutomation,
  type EmailOutbound,
  type InboxProvider,
  type OutboundEmail,
  InboxSyncPage,
} from "@owneverything/contracts";
import {
  actionReceipts,
  coreSchema,
  setWorkspaceAppEnabled,
  signStandardWebhook,
  signTimestampedHmac,
  type Principal,
  type ServerPlugin,
} from "@owneverything/core";
import { user } from "@owneverything/core/auth";
import { setMembership } from "@owneverything/core/auth/admin";
import { createInboxServerPlugin } from "@owneverything/mod-inbox/server";
import { runInboxOnce } from "@owneverything/mod-inbox/worker";
import { createInboxOAuthCallback } from "@owneverything/mod-inbox/oauth";
import { createInboxEmailWebhookHandler } from "./inbox-email.ts";
import {
  createPlatform,
  defaultPlugins,
  resolveInboxEncryptionKey,
} from "./platform.ts";
import { rolePermissions as webRolePermissions } from "./role-permissions.ts";
const url = process.env.DATABASE_URL,
  skip = !url && "DATABASE_URL not set",
  key = Buffer.alloc(32, 7).toString("base64");
const permissions = [
  "inbox:read",
  "inbox:write",
  "inbox:send",
  "inbox:manage",
  "support:read",
  "support:write",
  "project:read",
  "project:write",
  "customer:read",
  "customer:write",
];
const inbound = {
  id: "m1",
  threadId: "t1",
  from: "Customer <customer@example.test>",
  to: "support@example.test",
  subject: "Private onboarding question",
  text: "Private customer context",
  sentAt: "2026-10-30T10:00:00.000Z",
  internetMessageId: "<m1@example.test>",
  outbound: false,
  hasAttachments: false,
};
const page = (fields: object = {}) =>
  InboxSyncPage.parse({
    messages: [inbound],
    deletedIds: [],
    complete: true,
    cursor: {
      phase: "history",
      historyId: "1",
      pageToken: null,
      baseline: null,
    },
    ...fields,
  });
async function setup() {
  let sendCount = 0,
    sendError = false,
    syncPage = page();
  const provider: InboxProvider = {
    sync: async () => syncPage,
    send: async (input) => {
      if (!(await input.authorize())) return null;
      sendCount++;
      if (sendError) throw new Error("timeout");
      return { id: "sent-1" };
    },
  };
  const adapter: ServerPlugin = {
    manifest: {
      name: "test-mail",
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
      ports.provide("test-mail", InboxProviderPort, provider);
    },
  };
  const grants = {
    owner: [...permissions],
    editor: [...permissions],
    viewer: ["inbox:read"],
  };
  const p = createPlatform(url!, [
    ...defaultPlugins.filter(
      (x) => !["inbox", "inbox-gmail"].includes(x.manifest.name),
    ),
    createInboxServerPlugin({
      rolePermissions: grants,
      encryptionKey: key,
      googleClientId: "client",
      callbackUrl: "https://workspace.test/api/inbox/google/callback",
    }),
    adapter,
  ]);
  await p.migrate();
  const organizationId = randomUUID();
  for (const appId of ["inbox", "crm", "support"] as const)
    await setWorkspaceAppEnabled(p.db, organizationId, appId, true);
  async function member(
    role: "owner" | "editor" | "viewer",
    org = organizationId,
  ): Promise<Principal> {
    if (org !== organizationId) {
      for (const appId of ["inbox", "crm", "support"] as const)
        await setWorkspaceAppEnabled(p.db, org, appId, true);
    }
    const id = randomUUID(),
      now = new Date();
    await p.db.insert(user).values({
      id,
      name: "Inbox member",
      email: `${id}@example.test`,
      emailVerified: false,
      createdAt: now,
      updatedAt: now,
    });
    await setMembership(p.db, org, id, role);
    return { organizationId: org, actor: { kind: "user", id }, permissions };
  }
  const owner = await member("owner"),
    editor = await member("editor"),
    viewer = await member("viewer"),
    otherOwner = await member("owner");
  const call = (
    name: string,
    input: unknown,
    principal = owner,
    retry = randomUUID(),
  ) => p.runtime.execute(name, input, principal, retry);
  const created = InboxResult.parse(
    await call("inbox.mailbox.create", { name: "Support" }),
  );
  const state = (await call("inbox.oauth.start", {
    id: created.id,
    expectedVersion: 1,
  })) as { url: string };
  const stateId = new URL(state.url).searchParams.get("state")!;
  await call("inbox.oauth.consume", { id: stateId });
  await call(
    "inbox.oauth.complete",
    {
      id: stateId,
      email: "support@example.test",
      refreshToken: "secret-refresh-token",
    },
    {
      organizationId,
      actor: { kind: "service", id: "inbox.oauth" },
      permissions: ["inbox:run"],
    },
  );
  const mailbox = async () =>
    InboxSetup.parse(await call("inbox.setup.get", {})).mailboxes[0]!;
  const share = async (memberIds: string[]) => {
    const m = await mailbox();
    return call("inbox.mailbox.update", {
      id: m.id,
      expectedVersion: m.version,
      name: m.name,
      enabled: true,
      memberIds,
    });
  };
  const sync = async () => {
    const m = await mailbox();
    await call("inbox.mailbox.sync", { id: m.id, expectedVersion: m.version });
    await runInboxOnce(p, organizationId, key);
  };
  await sync();
  const first = z
    .array(InboxThread)
    .parse(await call("inbox.thread.list", { mailboxId: created.id }))[0]!;
  const detail = async (principal = owner) =>
    InboxThreadDetail.parse(
      await call("inbox.thread.get", { id: first.id }, principal),
    );
  const save = async (principal = owner) =>
    InboxResult.parse(
      await call(
        "inbox.reply.save",
        {
          threadId: first.id,
          to: "customer@example.test",
          body: "Reviewed reply",
        },
        principal,
      ),
    );
  const worker: Principal = {
    organizationId,
    actor: { kind: "service", id: "inbox.worker" },
    permissions: ["inbox:run"],
  };
  return {
    grants,
    p,
    call,
    owner,
    editor,
    viewer,
    otherOwner,
    member,
    organizationId,
    mailbox,
    share,
    sync,
    first,
    detail,
    save,
    worker,
    sendCount: () => sendCount,
    setSendError: () => {
      sendError = true;
    },
    setPage: (v: ReturnType<typeof page>) => {
      syncPage = v;
    },
  };
}
test(
  "Inbox access is explicit, current and tenant-scoped, including mutation receipt replay",
  { skip },
  async () => {
    const f = await setup();
    try {
      await assert.rejects(f.detail(f.otherOwner), /unavailable/);
      const outsider = await f.member("owner", randomUUID());
      await assert.rejects(f.detail(outsider), /unavailable/);
      await f.share([f.editor.actor.id, f.viewer.actor.id]);
      assert.equal((await f.detail(f.editor)).messages[0]!.text, inbound.text);
      await assert.rejects(f.save(f.viewer), /owner or editor/);
      const saved = await f.save(f.editor),
        retry = randomUUID();
      await f.call(
        "inbox.reply.approve",
        { id: saved.id, expectedVersion: saved.version },
        f.editor,
        retry,
      );
      await f.share([]);
      await assert.rejects(
        f.call(
          "inbox.reply.approve",
          { id: saved.id, expectedVersion: saved.version },
          f.editor,
          retry,
        ),
        /unavailable/,
      );
      await runInboxOnce(f.p, f.organizationId, key);
      assert.equal(f.sendCount(), 0);
      assert.equal((await f.detail()).replies[0]!.status, "cancelled");
      const receipts = await f.p.db
        .select()
        .from(actionReceipts)
        .where(eq(actionReceipts.organizationId, f.organizationId));
      assert.ok(!JSON.stringify(receipts).includes("secret-refresh-token"));
    } finally {
      await f.p.close();
    }
  },
);
test(
  "Approval binds saved content/version and one send; ambiguous sends require reconciliation",
  { skip },
  async () => {
    const f = await setup();
    try {
      const r = await f.save();
      await assert.rejects(
        f.call("inbox.reply.approve", { id: r.id, expectedVersion: 9 }),
        /changed/,
      );
      await f.call("inbox.reply.approve", {
        id: r.id,
        expectedVersion: r.version,
      });
      await assert.rejects(
        f.call("inbox.reply.save", {
          threadId: f.first.id,
          id: r.id,
          expectedVersion: r.version + 1,
          to: "other@example.test",
          body: "Changed",
        }),
        /changed/,
      );
      f.setSendError();
      await runInboxOnce(f.p, f.organizationId, key);
      assert.equal(f.sendCount(), 1);
      let reply = (await f.detail()).replies[0]!;
      assert.equal(reply.status, "uncertain");
      await runInboxOnce(f.p, f.organizationId, key);
      assert.equal(f.sendCount(), 1);
      await f.call("inbox.reply.reconcile", {
        id: r.id,
        expectedVersion: reply.version,
        sent: false,
        providerId: null,
        confirmed: true,
      });
      reply = (await f.detail()).replies[0]!;
      assert.equal(reply.status, "cancelled");
    } finally {
      await f.p.close();
    }
  },
);
test(
  "Duplicate pages do not duplicate messages; deletion removes previews and cannot resurrect",
  { skip },
  async () => {
    const f = await setup();
    try {
      await f.sync();
      assert.equal((await f.detail()).messages.length, 1);
      f.setPage(page({ messages: [], deletedIds: ["m1"] }));
      await f.sync();
      let d = await f.detail();
      assert.equal(d.messages[0]!.text, "");
      assert.equal(d.thread.subject, "Conversation removed");
      assert.equal(d.thread.snippet, "");
      f.setPage(page());
      await f.sync();
      d = await f.detail();
      assert.equal(d.messages[0]!.deleted, true);
      assert.equal(d.messages[0]!.text, "");
    } finally {
      await f.p.close();
    }
  },
);
test(
  "Inbox creates a reviewed Support ticket atomically and only once",
  { skip },
  async () => {
    const f = await setup();
    try {
      let d = await f.detail();
      const input = {
          id: d.thread.id,
          expectedVersion: d.thread.version,
          title: "Approved support handoff",
          description: "Only reviewed text",
        },
        retry = randomUUID();
      await f.call("inbox.thread.createTicket", input, f.owner, retry);
      await f.call("inbox.thread.createTicket", input, f.owner, retry);
      d = await f.detail();
      assert.ok(d.thread.ticketId);
      const ticket = (await f.call("support.ticket.get", {
        id: d.thread.ticketId,
      })) as { description: string };
      assert.equal(ticket.description, "Only reviewed text");
      await assert.rejects(
        f.call("inbox.thread.createTicket", {
          ...input,
          expectedVersion: d.thread.version,
        }),
        /already/,
      );
    } finally {
      await f.p.close();
    }
  },
);
test(
  "OAuth callback is user-bound, single-use, stores no token in results, and checks grants",
  { skip },
  async () => {
    const f = await setup();
    try {
      const m = await f.mailbox();
      const start = (await f.call("inbox.oauth.start", {
        id: m.id,
        expectedVersion: m.version,
      })) as { url: string };
      const id = new URL(start.url).searchParams.get("state")!;
      let requests = 0;
      const callback = createInboxOAuthCallback(f.p, {
        clientId: "client",
        clientSecret: "secret",
        encryptionKey: key,
        callbackUrl: "https://workspace.test/api/inbox/google/callback",
        fetch: async (input, init) => {
          requests++;
          if (String(input).includes("/token")) {
            const body = new URLSearchParams(String(init?.body));
            assert.ok(body.get("code_verifier"));
            return Response.json({
              access_token: "access",
              refresh_token: "new-refresh",
              scope:
                "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send",
            });
          }
          return Response.json({
            emailAddress: "support@example.test",
            historyId: "200",
          });
        },
      });
      const request = () =>
        new Request(
          `https://workspace.test/api/inbox/google/callback?state=${id}&code=code`,
        );
      assert.equal((await callback(request(), f.otherOwner)).status, 400);
      assert.equal(requests, 0);
      assert.equal((await callback(request(), f.owner)).status, 303);
      assert.equal((await callback(request(), f.owner)).status, 400);
      assert.equal(requests, 2);
    } finally {
      await f.p.close();
    }
  },
);

test(
  "Worker rechecks the configured send grant even while editor membership remains",
  { skip },
  async () => {
    const f = await setup();
    try {
      await f.share([f.editor.actor.id]);
      const r = await f.save(f.editor);
      await f.call(
        "inbox.reply.approve",
        { id: r.id, expectedVersion: r.version },
        f.editor,
      );
      f.grants.editor = f.grants.editor.filter((p) => p !== "inbox:send");
      await runInboxOnce(f.p, f.organizationId, key);
      assert.equal(f.sendCount(), 0);
      assert.equal((await f.detail()).replies[0]!.status, "cancelled");
    } finally {
      await f.p.close();
    }
  },
);

test(
  "Expired sync leases cannot publish, and interrupted sends become uncertain",
  { skip },
  async () => {
    const f = await setup();
    try {
      const m = await f.mailbox();
      await f.call("inbox.mailbox.sync", {
        id: m.id,
        expectedVersion: m.version,
      });
      const { claim } = (await f.call("inbox.worker.claim", {}, f.worker)) as {
        claim: {
          id: string;
          leaseToken: string;
          credentialVersion: number;
          replyId: string | null;
        };
      };
      assert.ok(claim);
      await f.p.db.execute(
        sql`update inbox_mailboxes set lease_expires_at='2000-01-01T00:00:00.000Z' where organization_id=${f.organizationId} and id=${m.id}`,
      );
      await assert.rejects(
        f.call(
          "inbox.worker.sync",
          {
            ...claim,
            page: page({
              messages: [{ ...inbound, text: "Stale worker text" }],
            }),
          },
          f.worker,
        ),
        /changed/,
      );
      assert.equal((await f.detail()).messages[0]!.text, inbound.text);
      await runInboxOnce(f.p, f.organizationId, key);
      const r = await f.save();
      await f.call("inbox.reply.approve", {
        id: r.id,
        expectedVersion: r.version,
      });
      const result = (await f.call("inbox.worker.claim", {}, f.worker)) as {
        claim: { replyId: string };
      };
      assert.equal(result.claim.replyId, r.id);
      await f.p.db.execute(
        sql`update inbox_mailboxes set lease_expires_at='2000-01-01T00:00:00.000Z' where organization_id=${f.organizationId} and id=${m.id}`,
      );
      await runInboxOnce(f.p, f.organizationId, key);
      assert.equal((await f.detail()).replies[0]!.status, "uncertain");
      assert.equal(f.sendCount(), 0);
    } finally {
      await f.p.close();
    }
  },
);

test(
  "inbox.mailbox.update and inbox.thread.update support partial patches and enforce cross-field invariants",
  { skip },
  async () => {
    const f = await setup();
    try {
      // Mailbox partial patch
      await f.share([f.editor.actor.id]);
      let m = await f.mailbox();
      assert.deepEqual(m.memberIds, [f.editor.actor.id]);
      await f.call("inbox.mailbox.update", {
        id: m.id,
        expectedVersion: m.version,
        name: "Support Desk",
      });
      m = await f.mailbox();
      assert.equal(m.name, "Support Desk");
      assert.equal(m.enabled, true);
      assert.deepEqual(m.memberIds, [f.editor.actor.id]);

      await f.call("inbox.mailbox.update", {
        id: m.id,
        expectedVersion: m.version,
        enabled: false,
      });
      m = await f.mailbox();
      assert.equal(m.name, "Support Desk");
      assert.equal(m.enabled, false);
      assert.deepEqual(m.memberIds, [f.editor.actor.id]);

      // Thread partial patch & cross-field checks
      const companyA = z.object({ id: z.uuid() }).parse(
        await f.call("crm.company.create", { name: "Inbox Co A" }),
      );
      const companyB = z.object({ id: z.uuid() }).parse(
        await f.call("crm.company.create", { name: "Inbox Co B" }),
      );
      const projectA = z.object({ id: z.uuid() }).parse(
        await f.call("projects.project.create", {
          name: "Inbox Proj A",
          companyId: companyA.id,
        }),
      );
      const ticketA = z.object({ id: z.uuid() }).parse(
        await f.call("support.ticket.create", {
          subject: "Inbox Ticket A",
          companyId: companyA.id,
          projectId: projectA.id,
        }),
      );
      let d = await f.detail();
      await f.call("inbox.thread.update", {
        id: d.thread.id,
        expectedVersion: d.thread.version,
        status: "open",
        assigneeId: f.editor.actor.id,
        companyId: companyA.id,
        projectId: projectA.id,
        ticketId: ticketA.id,
      });
      d = await f.detail();
      // Status-only partial update preserves assigneeId and all links
      await f.call("inbox.thread.update", {
        id: d.thread.id,
        expectedVersion: d.thread.version,
        status: "waiting",
      });
      d = await f.detail();
      assert.equal(d.thread.status, "waiting");
      assert.equal(d.thread.assigneeId, f.editor.actor.id);
      assert.equal(d.thread.companyId, companyA.id);
      assert.equal(d.thread.projectId, projectA.id);
      assert.equal(d.thread.ticketId, ticketA.id);

      // Changing companyId to mismatch existing projectId fails against merged state
      await assert.rejects(
        f.call("inbox.thread.update", {
          id: d.thread.id,
          expectedVersion: d.thread.version,
          companyId: companyB.id,
        }),
        /project's company/,
      );
      // Clearing projectId while ticketId still points to ticketA fails against merged state
      await assert.rejects(
        f.call("inbox.thread.update", {
          id: d.thread.id,
          expectedVersion: d.thread.version,
          projectId: null,
        }),
        /Ticket company and project/,
      );
      // Explicit null clears assigneeId while keeping status & links
      await f.call("inbox.thread.update", {
        id: d.thread.id,
        expectedVersion: d.thread.version,
        assigneeId: null,
      });
      d = await f.detail();
      assert.equal(d.thread.assigneeId, null);
      assert.equal(d.thread.status, "waiting");
      assert.equal(d.thread.companyId, companyA.id);
      assert.equal(d.thread.projectId, projectA.id);
      assert.equal(d.thread.ticketId, ticketA.id);

      // Linked task invariant: status update works, changing projectId fails
      await f.call("inbox.thread.createTask", {
        id: d.thread.id,
        expectedVersion: d.thread.version,
        title: "Follow up",
        description: "Created from inbox",
      });
      d = await f.detail();
      await f.call("inbox.thread.update", {
        id: d.thread.id,
        expectedVersion: d.thread.version,
        status: "resolved",
      });
      d = await f.detail();
      assert.equal(d.thread.status, "resolved");
      await assert.rejects(
        f.call("inbox.thread.update", {
          id: d.thread.id,
          expectedVersion: d.thread.version,
          ticketId: null,
          projectId: null,
        }),
        /retain its project/,
      );
      await assert.rejects(
        f.call("inbox.thread.update", {
          id: d.thread.id,
          expectedVersion: 1,
          status: "open",
        }),
        /changed/,
      );
    } finally {
      await f.p.close();
    }
  },
);

async function waitFor(
  check: () => Promise<boolean>,
  timeoutMs = 4000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting after ${timeoutMs}ms`);
    }
    await sleep(25);
  }
}

test(
  "resolveInboxEncryptionKey throws on invalid explicit key and domain-separates fallback keys via HKDF",
  () => {
    assert.equal(resolveInboxEncryptionKey({}), undefined);
    assert.equal(
      resolveInboxEncryptionKey({
        OWNEVERYTHING_INBOX_ENCRYPTION_KEY: "",
        OWNEVERYTHING_APP_ENCRYPTION_KEY: "",
        OWNEVERYTHING_AUTH_SECRET: "",
      }),
      undefined,
    );

    assert.throws(
      () =>
        resolveInboxEncryptionKey({
          OWNEVERYTHING_INBOX_ENCRYPTION_KEY: "not-a-valid-32-byte-key",
        }),
      /Inbox encryption key/,
    );

    const appKey = Buffer.alloc(32, 11).toString("base64");
    const fromAppKey = resolveInboxEncryptionKey({
      OWNEVERYTHING_APP_ENCRYPTION_KEY: appKey,
    });
    assert.ok(fromAppKey);
    assert.notEqual(fromAppKey, appKey);
    assert.equal(Buffer.from(fromAppKey, "base64").length, 32);

    const fromAuth = resolveInboxEncryptionKey({
      OWNEVERYTHING_AUTH_SECRET: "test-auth-secret-for-inbox-hkdf",
    });
    assert.ok(fromAuth);
    assert.notEqual(fromAuth, fromAppKey);
    assert.equal(Buffer.from(fromAuth, "base64").length, 32);

    const explicitKey = Buffer.alloc(32, 12).toString("base64");
    assert.equal(
      resolveInboxEncryptionKey({
        OWNEVERYTHING_INBOX_ENCRYPTION_KEY: explicitKey,
        OWNEVERYTHING_APP_ENCRYPTION_KEY: appKey,
        OWNEVERYTHING_AUTH_SECRET: "ignored",
      }),
      explicitKey,
    );
  },
);

test(
  "defaultPlugins composes Inbox + AgentMail + Gmail without PortRegistry collision",
  async () => {
    const p = createPlatform(
      "postgres://unused:unused@127.0.0.1:5432/unused",
      defaultPlugins,
    );
    try {
      assert.ok(p.ports.get(EmailOutboundPort));
      assert.ok(p.actions.get("inbox.email.ingest"));
      assert.ok(p.actions.get("inbox.mailbox.configureWebhook"));
      assert.ok(p.actions.get("inbox.mailbox.updateAliases"));
    } finally {
      await p.close();
    }
  },
);

test(
  "Signed webhook route ingests AgentMail/Resend/Cloudflare mail, enforces uniform 401/413/400, routes aliases to automations, and sends replies in embedded event-driven mode without Gmail OAuth",
  { skip },
  async () => {
    const sentAgentMail: OutboundEmail[] = [];
    const sentResend: OutboundEmail[] = [];

    const mockAgentMailPlugin: ServerPlugin = {
      manifest: {
        name: "test-agentmail-outbound",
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
        ports.provide("test-agentmail-outbound", EmailOutboundPort, {
          provider: "agentmail",
          async send({ message }) {
            sentAgentMail.push(message);
            const id = `<am-sent-${sentAgentMail.length}@agentmail.example>`;
            return {
              status: "sent",
              providerMessageId: id,
              internetMessageId: id,
              providerThreadId: "thr_am_reply",
            };
          },
        });
      },
    };

    const mockResendOutbound: EmailOutbound = {
      provider: "resend",
      async send({ message }) {
        sentResend.push(message);
        return {
          status: "sent",
          providerMessageId: `re_sent_${sentResend.length}`,
          internetMessageId: null,
          providerThreadId: null,
        };
      },
    };

    // Compose defaultPlugins WITHOUT Gmail OAuth or real AgentMail network calls.
    const p = createPlatform(
      url!,
      [
        ...defaultPlugins.filter(
          (x) =>
            !["inbox", "inbox-gmail", "support-agentmail"].includes(
              x.manifest.name,
            ),
        ),
        createInboxServerPlugin({
          rolePermissions: webRolePermissions,
          encryptionKey: key,
          resendOutbound: mockResendOutbound,
        }),
        mockAgentMailPlugin,
      ],
      { pollIntervalMs: 60_000 },
    );

    const organizationId = randomUUID();
    const ownerId = randomUUID();
    const editorId = randomUUID();
    const now = new Date();

    try {
      await p.migrate();
      await p.db.delete(coreSchema.outbox);

      for (const appId of ["inbox", "automations", "crm"] as const) {
        await setWorkspaceAppEnabled(p.db, organizationId, appId, true);
      }

      for (const [id, role, name] of [
        [ownerId, "owner", "Webhook Owner"],
        [editorId, "editor", "Webhook Editor"],
      ] as const) {
        await p.db.insert(user).values({
          id,
          name,
          email: `${id}@example.test`,
          emailVerified: false,
          createdAt: now,
          updatedAt: now,
        });
        await setMembership(p.db, organizationId, id, role);
      }

      const ownerPrincipal: Principal = {
        organizationId,
        actor: { kind: "user", id: ownerId },
        permissions: [...webRolePermissions.owner],
      };
      const callOwner = (name: string, input: unknown) =>
        p.runtime.execute(name, input, ownerPrincipal, randomUUID());

      // Verify OWNEVERYTHING_MAX_MAILBOX_ALIASES cap blocks exceeding alias count.
      const prevMaxAliases = process.env["OWNEVERYTHING_MAX_MAILBOX_ALIASES"];
      process.env["OWNEVERYTHING_MAX_MAILBOX_ALIASES"] = "2";
      try {
        await assert.rejects(
          callOwner("inbox.mailbox.configureWebhook", {
            name: "Capped Mailbox",
            provider: "resend",
            email: "hello@show.example",
            webhookSecret: `whsec_${Buffer.alloc(24, 1).toString("base64")}`,
            apiKey: "re_test_key",
            aliases: [
              { id: randomUUID(), pattern: "sponsors@", label: "sponsors", priority: 10, enabled: true },
              { id: randomUUID(), pattern: "hosts@", label: "hosts", priority: 20, enabled: true },
              { id: randomUUID(), pattern: "support@", label: "support", priority: 30, enabled: true },
            ],
          }),
          /Maximum mailbox aliases limit/,
        );
      } finally {
        if (prevMaxAliases === undefined) {
          delete process.env["OWNEVERYTHING_MAX_MAILBOX_ALIASES"];
        } else {
          process.env["OWNEVERYTHING_MAX_MAILBOX_ALIASES"] = prevMaxAliases;
        }
      }

      const amSecret = `whsec_${Buffer.alloc(24, 2).toString("base64")}`;
      const reSecret = `whsec_${Buffer.alloc(24, 3).toString("base64")}`;
      const cfSecret = "cf-webhook-secret-key-2026";

      const aliases = [
        {
          id: randomUUID(),
          pattern: "sponsors@",
          label: "sponsors",
          assigneeId: editorId,
          initialStatus: "waiting" as const,
          priority: 10,
          enabled: true,
        },
        {
          id: randomUUID(),
          pattern: "hosts@show.example",
          label: "hosts",
          assigneeId: ownerId,
          initialStatus: "open" as const,
          priority: 20,
          enabled: true,
        },
        {
          id: randomUUID(),
          pattern: "support@",
          label: "support",
          priority: 30,
          enabled: true,
        },
        {
          id: randomUUID(),
          pattern: "sales@",
          label: "sales",
          assigneeId: editorId,
          priority: 40,
          enabled: true,
        },
      ];

      const amBox = InboxResult.parse(
        await callOwner("inbox.mailbox.configureWebhook", {
          name: "AgentMail Desk",
          provider: "agentmail",
          email: "desk@agentmail.example",
          providerInboxId: "desk@agentmail.example",
          webhookSecret: amSecret,
          apiKey: "am_api_key_1",
          memberIds: [editorId],
          aliases,
        }),
      );

      const reBox = InboxResult.parse(
        await callOwner("inbox.mailbox.configureWebhook", {
          name: "Resend Show",
          provider: "resend",
          email: "team@show.example",
          webhookSecret: reSecret,
          apiKey: "re_api_key_1",
          memberIds: [editorId],
          aliases,
        }),
      );

      const cfBox = InboxResult.parse(
        await callOwner("inbox.mailbox.configureWebhook", {
          name: "Cloudflare Routing",
          provider: "cloudflare",
          outboundProvider: "resend",
          email: "team@cf-show.example",
          webhookSecret: cfSecret,
          apiKey: "re_cf_api_key_1",
          memberIds: [editorId],
          aliases,
        }),
      );

      const disabledBox = InboxResult.parse(
        await callOwner("inbox.mailbox.configureWebhook", {
          name: "Disabled Resend",
          provider: "resend",
          email: "off@show.example",
          webhookSecret: reSecret,
          apiKey: "re_off",
          enabled: false,
        }),
      );

      // Publish an automation rule subscribing to `inbox.alias.routed`.
      PublishedAutomation.parse(
        await callOwner("automations.automation.create", {
          name: "Create CRM company for routed sponsor alias",
          event: "inbox.alias.routed",
          conditions: [
            { field: "routeTag", operator: "equals", value: "sponsors" },
          ],
          action: "crm.company.create",
          input: [{ property: "name", field: "matchedAlias" }],
        }),
      );

      // Start embedded event-driven outbox + worker loops (no polling, no Gmail OAuth).
      p.events.start({ mode: "event-driven" });
      p.workers.start(organizationId, { mode: "event-driven" });

      let nowMs = Date.now();
      const hook = createInboxEmailWebhookHandler({
        db: p.db,
        runtime: p.runtime,
        organizationId,
        encryptionKey: key,
        now: () => nowMs,
      });

      const ts = () => String(Math.floor(nowMs / 1000));

      // 1. Validation & uniform 401 enumeration protection checks
      const invalidProvider = await hook(
        new Request("https://workspace.example.test/api/inbox/email/gmail/" + reBox.id, {
          method: "POST",
          body: "{}",
        }),
        "gmail",
        reBox.id,
      );
      assert.equal(invalidProvider.status, 400);

      const invalidMailboxId = await hook(
        new Request("https://workspace.example.test/api/inbox/email/resend/not-a-uuid", {
          method: "POST",
          body: "{}",
        }),
        "resend",
        "not-a-uuid",
      );
      assert.equal(invalidMailboxId.status, 400);

      const oversized = await hook(
        new Request(`https://workspace.example.test/api/inbox/email/cloudflare/${cfBox.id}`, {
          method: "POST",
          body: "x".repeat(1024 * 1024 + 10),
        }),
        "cloudflare",
        cfBox.id,
      );
      assert.equal(oversized.status, 413);

      const unknownMailboxResp = await hook(
        new Request(`https://workspace.example.test/api/inbox/email/resend/${randomUUID()}`, {
          method: "POST",
          body: "{}",
        }),
        "resend",
        randomUUID(),
      );
      assert.equal(unknownMailboxResp.status, 401);
      assert.deepEqual(await unknownMailboxResp.json(), {
        error: "Invalid webhook signature",
      });

      const disabledResp = await hook(
        new Request(`https://workspace.example.test/api/inbox/email/resend/${disabledBox.id}`, {
          method: "POST",
          body: "{}",
        }),
        "resend",
        disabledBox.id,
      );
      assert.equal(disabledResp.status, 401);
      assert.deepEqual(await disabledResp.json(), {
        error: "Invalid webhook signature",
      });

      const mismatchedProviderResp = await hook(
        new Request(`https://workspace.example.test/api/inbox/email/resend/${amBox.id}`, {
          method: "POST",
          body: "{}",
        }),
        "resend",
        amBox.id,
      );
      assert.equal(mismatchedProviderResp.status, 401);
      assert.deepEqual(await mismatchedProviderResp.json(), {
        error: "Invalid webhook signature",
      });

      const badSigResp = await hook(
        new Request(`https://workspace.example.test/api/inbox/email/cloudflare/${cfBox.id}`, {
          method: "POST",
          headers: {
            "X-OwnEverything-Timestamp": ts(),
            "X-OwnEverything-Signature": "v1=deadbeef",
          },
          body: JSON.stringify({ from: "a@b.example" }),
        }),
        "cloudflare",
        cfBox.id,
      );
      assert.equal(badSigResp.status, 401);
      assert.deepEqual(await badSigResp.json(), {
        error: "Invalid webhook signature",
      });

      // 2. Non-inbound event is ignored cleanly with 200
      const ignoredBody = JSON.stringify({ type: "email.delivered", data: {} });
      const ignoredId = `msg_${randomUUID()}`;
      const ignoredResp = await hook(
        new Request(`https://workspace.example.test/api/inbox/email/resend/${reBox.id}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "svix-id": ignoredId,
            "svix-timestamp": ts(),
            "svix-signature": signStandardWebhook(reSecret, ignoredId, ts(), ignoredBody),
          },
          body: ignoredBody,
        }),
        "resend",
        reBox.id,
      );
      assert.equal(ignoredResp.status, 200);
      assert.deepEqual(await ignoredResp.json(), { ok: true, outcome: "ignored" });

      // 3. Anti-loop guard ignores outbound echoes from mailbox.email or active alias
      for (const [idx, echoFrom] of [
        "team@cf-show.example",
        "sponsors@cf-show.example",
      ].entries()) {
        const echoBody = JSON.stringify({
          from: echoFrom,
          to: ["external@brand.example"],
          subject: "Echoed outbound",
          text: "Should be ignored",
          providerMessageId: `cf-echo-${idx + 1}`,
        });
        const echoResp = await hook(
          new Request(`https://workspace.example.test/api/inbox/email/cloudflare/${cfBox.id}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "X-OwnEverything-Timestamp": ts(),
              "X-OwnEverything-Signature": signTimestampedHmac("v1", cfSecret, ts(), echoBody),
            },
            body: echoBody,
          }),
          "cloudflare",
          cfBox.id,
        );
        assert.equal(echoResp.status, 200);
        assert.equal(((await echoResp.json()) as { outcome: string }).outcome, "ignored");
      }

      // 4. Valid signed Resend webhook -> ingests thread, matches `sponsors@`, fires `inbox.alias.routed` automation
      const reBody = JSON.stringify({
        type: "email.received",
        created_at: new Date(nowMs).toISOString(),
        data: {
          email_id: "re_in_1",
          message_id: "<re-in-1@brand.example>",
          from: "Acme Sponsor <sponsor@acme.example>",
          to: ["team@show.example"],
          delivered_to: ["sponsors+q1@show.example"],
          subject: "Q1 Sponsorship",
          text: "Let us partner on Q1.",
        },
      });
      const reSvixId = `msg_${randomUUID()}`;
      const reReq = () =>
        new Request(`https://workspace.example.test/api/inbox/email/resend/${reBox.id}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "svix-id": reSvixId,
            "svix-timestamp": ts(),
            "svix-signature": signStandardWebhook(reSecret, reSvixId, ts(), reBody),
          },
          body: reBody,
        });
      const reResp = await hook(reReq(), "resend", reBox.id);
      assert.equal(reResp.status, 200);
      const reJson = (await reResp.json()) as {
        ok: boolean;
        outcome: string;
        threadId: string;
        matchedAlias: string;
        routeTag: string;
      };
      assert.equal(reJson.ok, true);
      assert.equal(reJson.outcome, "recorded");
      assert.equal(reJson.matchedAlias, "sponsors+q1@show.example");
      assert.equal(reJson.routeTag, "sponsors");

      // Redelivery with same svix-id replays deterministically without duplicate messages.
      const reReplay = await hook(reReq(), "resend", reBox.id);
      assert.equal(reReplay.status, 200);
      assert.equal(
        ((await reReplay.json()) as { threadId: string }).threadId,
        reJson.threadId,
      );

      // Automation rule subscribed to `inbox.alias.routed` ran via event-driven outbox!
      await waitFor(async () => {
        const companies = (await callOwner("crm.company.list", {
          limit: 20,
        })) as Array<{ name: string }>;
        return companies.some((c) => c.name === "sponsors+q1@show.example");
      });

      // 5. Valid signed AgentMail webhook -> ingests thread, matches `hosts@show.example`
      const amBody = JSON.stringify({
        event_type: "message.received",
        event_id: "evt_am_1",
        message: {
          inbox_id: "desk@agentmail.example",
          thread_id: "thr_am_inbound_1",
          message_id: "<am-in-1@guest.example>",
          timestamp: new Date(nowMs).toISOString(),
          from: "Guest <guest@podcast.example>",
          to: ["hosts@show.example"],
          subject: "Interview slot",
          text: "Thursday works for me.",
        },
      });
      const amSvixId = `msg_${randomUUID()}`;
      const amResp = await hook(
        new Request(`https://workspace.example.test/api/inbox/email/agentmail/${amBox.id}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "svix-id": amSvixId,
            "svix-timestamp": ts(),
            "svix-signature": signStandardWebhook(amSecret, amSvixId, ts(), amBody),
          },
          body: amBody,
        }),
        "agentmail",
        amBox.id,
      );
      assert.equal(amResp.status, 200);
      const amJson = (await amResp.json()) as {
        ok: boolean;
        outcome: string;
        threadId: string;
        matchedAlias: string;
        routeTag: string;
      };
      assert.equal(amJson.ok, true);
      assert.equal(amJson.outcome, "recorded");
      assert.equal(amJson.matchedAlias, "hosts@show.example");
      assert.equal(amJson.routeTag, "hosts");

      // 6. Valid signed Cloudflare webhook -> ingests thread, matches `support@`
      const cfBody = JSON.stringify({
        providerMessageId: "cf-in-1",
        internetMessageId: "<cf-in-1@listener.example>",
        from: "Listener <listener@example.net>",
        to: ["support@cf-show.example"],
        subject: "Feed URL issue",
        text: "RSS feed link is returning 404.",
        sentAt: new Date(nowMs).toISOString(),
      });
      const cfResp = await hook(
        new Request(`https://workspace.example.test/api/inbox/email/cloudflare/${cfBox.id}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "X-OwnEverything-Timestamp": ts(),
            "X-OwnEverything-Signature": signTimestampedHmac("v1", cfSecret, ts(), cfBody),
          },
          body: cfBody,
        }),
        "cloudflare",
        cfBox.id,
      );
      assert.equal(cfResp.status, 200);
      const cfJson = (await cfResp.json()) as {
        ok: boolean;
        outcome: string;
        threadId: string;
        matchedAlias: string;
        routeTag: string;
      };
      assert.equal(cfJson.ok, true);
      assert.equal(cfJson.outcome, "recorded");
      assert.equal(cfJson.matchedAlias, "support@cf-show.example");
      assert.equal(cfJson.routeTag, "support");

      // 6b. Anti-spoofing: foreign-domain `To: sales@evil.example` (even with `sales@` local-part rule) must NOT match `sales`.
      const spoofedForeignBody = JSON.stringify({
        type: "email.received",
        created_at: new Date(nowMs).toISOString(),
        data: {
          email_id: "re_spoof_1",
          message_id: "<re-spoof-1@evil.example>",
          from: "Attacker <attacker@evil.example>",
          to: ["sales@evil.example"],
          subject: "Spoofed foreign domain alias",
          text: "Should not route to sales",
        },
      });
      const spoofSvixId = `msg_${randomUUID()}`;
      const spoofResp = await hook(
        new Request(`https://workspace.example.test/api/inbox/email/resend/${reBox.id}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "svix-id": spoofSvixId,
            "svix-timestamp": ts(),
            "svix-signature": signStandardWebhook(reSecret, spoofSvixId, ts(), spoofedForeignBody),
          },
          body: spoofedForeignBody,
        }),
        "resend",
        reBox.id,
      );
      assert.equal(spoofResp.status, 200);
      const spoofJson = (await spoofResp.json()) as {
        ok: boolean;
        outcome: string;
        threadId: string;
        matchedAlias: string | null;
        routeTag: string | null;
      };
      assert.equal(spoofJson.ok, true);
      assert.equal(spoofJson.outcome, "recorded");
      assert.equal(spoofJson.matchedAlias, null);
      assert.equal(spoofJson.routeTag, null);
      const spoofDetail = InboxThreadDetail.parse(
        await callOwner("inbox.thread.get", { id: spoofJson.threadId }),
      );
      assert.equal(spoofDetail.thread.matchedAlias, null);
      assert.equal(spoofDetail.thread.routeTag, null);
      assert.equal(spoofDetail.thread.assigneeId, null);

      // 7. Outbound replies on Resend and AgentMail mailboxes use matchedAlias and dispatch in embedded event-driven mode without Gmail OAuth.
      const reReply = InboxResult.parse(
        await callOwner("inbox.reply.save", {
          threadId: reJson.threadId,
          to: "sponsor@acme.example",
          body: "Sending our Q1 sponsorship deck.",
        }),
      );
      await callOwner("inbox.reply.approve", {
        id: reReply.id,
        expectedVersion: reReply.version,
      });

      const amReply = InboxResult.parse(
        await callOwner("inbox.reply.save", {
          threadId: amJson.threadId,
          to: "guest@podcast.example",
          body: "Calendar invite sent for Thursday.",
        }),
      );
      await callOwner("inbox.reply.approve", {
        id: amReply.id,
        expectedVersion: amReply.version,
      });

      await waitFor(async () => sentResend.length === 1 && sentAgentMail.length === 1);
      assert.equal(sentResend[0]?.from, "sponsors+q1@show.example");
      assert.equal(sentResend[0]?.to, "sponsor@acme.example");
      assert.equal(sentAgentMail[0]?.from, "desk@agentmail.example");
      assert.equal(sentAgentMail[0]?.to, "guest@podcast.example");

      await waitFor(async () => {
        const reDetail = InboxThreadDetail.parse(
          await callOwner("inbox.thread.get", { id: reJson.threadId }),
        );
        const amDetail = InboxThreadDetail.parse(
          await callOwner("inbox.thread.get", { id: amJson.threadId }),
        );
        return (
          reDetail.replies[0]?.status === "sent" &&
          amDetail.replies[0]?.status === "sent"
        );
      });

      const reDetail = InboxThreadDetail.parse(
        await callOwner("inbox.thread.get", { id: reJson.threadId }),
      );
      assert.equal(reDetail.thread.matchedAlias, "sponsors+q1@show.example");
      assert.equal(reDetail.thread.routeTag, "sponsors");
      assert.equal(reDetail.thread.assigneeId, editorId);
      assert.equal(reDetail.replies[0]?.fromAddress, "sponsors+q1@show.example");
      assert.equal(reDetail.replies[0]?.providerId, "re_sent_1");
      assert.equal(reDetail.messages.length, 1);

      const amDetail = InboxThreadDetail.parse(
        await callOwner("inbox.thread.get", { id: amJson.threadId }),
      );
      assert.equal(amDetail.thread.matchedAlias, "hosts@show.example");
      assert.equal(amDetail.thread.routeTag, "hosts");
      assert.equal(amDetail.thread.assigneeId, ownerId);
      assert.equal(amDetail.replies[0]?.fromAddress, "hosts@show.example");

      const cfDetail = InboxThreadDetail.parse(
        await callOwner("inbox.thread.get", { id: cfJson.threadId }),
      );
      assert.equal(cfDetail.thread.matchedAlias, "support@cf-show.example");
      assert.equal(cfDetail.thread.routeTag, "support");

      // Verify OWNEVERYTHING_MAX_MAILBOX_ALIASES also blocks inbox.mailbox.updateAliases.
      const setup = InboxSetup.parse(await callOwner("inbox.setup.get", {}));
      const cfMailbox = setup.mailboxes.find((m) => m.id === cfBox.id)!;
      process.env["OWNEVERYTHING_MAX_MAILBOX_ALIASES"] = "1";
      try {
        await assert.rejects(
          callOwner("inbox.mailbox.updateAliases", {
            id: cfMailbox.id,
            expectedVersion: cfMailbox.version,
            aliases,
          }),
          /Maximum mailbox aliases limit/,
        );
      } finally {
        if (prevMaxAliases === undefined) {
          delete process.env["OWNEVERYTHING_MAX_MAILBOX_ALIASES"];
        } else {
          process.env["OWNEVERYTHING_MAX_MAILBOX_ALIASES"] = prevMaxAliases;
        }
      }
    } finally {
      await p.workers.stop();
      await p.events.stop();
      await p.db
        .delete(coreSchema.configurationRevisions)
        .where(
          eq(coreSchema.configurationRevisions.organizationId, organizationId),
        );
      await p.db
        .delete(coreSchema.outbox)
        .where(eq(coreSchema.outbox.organizationId, organizationId));
      await p.close();
    }
  },
);
