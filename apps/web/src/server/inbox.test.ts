import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import {
  InboxResult,
  InboxSetup,
  InboxThread,
  InboxThreadDetail,
  InboxProviderPort,
  PLUGIN_API_VERSION,
  type InboxProvider,
  InboxSyncPage,
} from "@owneverything/contracts";
import {
  actionReceipts,
  setWorkspaceAppEnabled,
  type Principal,
  type ServerPlugin,
} from "@owneverything/core";
import { user } from "@owneverything/core/auth";
import { setMembership } from "@owneverything/core/auth/admin";
import { createInboxServerPlugin } from "@owneverything/mod-inbox/server";
import { runInboxOnce } from "@owneverything/mod-inbox/worker";
import { createInboxOAuthCallback } from "@owneverything/mod-inbox/oauth";
import { createPlatform, defaultPlugins } from "./platform.ts";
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
