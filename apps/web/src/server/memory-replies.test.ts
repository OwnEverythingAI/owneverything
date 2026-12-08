import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import {
  MemoryChannel,
  MemoryOutboundPort,
  MemoryReply,
  MemoryResult,
  MemoryThread,
  PLUGIN_API_VERSION,
  TicketRecord,
  type MemoryOutbound,
} from "@owneverything/contracts";
import { actionReceipts, type ServerPlugin } from "@owneverything/core";
import { setMembership } from "@owneverything/core/auth/admin";
import { createMemoryServerPlugin } from "@owneverything/mod-memory/server";
import { runMemoryReplyOnce } from "@owneverything/mod-memory/worker";
import { SlackOutboundFailure } from "@owneverything/mod-memory/slack-outbound";
import { serverPlugin as support } from "@owneverything/mod-support/server";
import {
  agentPrincipal,
  call,
  createMember,
  createTestPlatform,
  expectActionError,
  servicePrincipal,
  skipWithoutDatabase,
} from "@owneverything/testing";
import { rolePermissions } from "./role-permissions.ts";

const TEXT = "Private reply: the export ships on Friday.";
type Posted = Parameters<MemoryOutbound["reply"]>[0];

async function setup() {
  const posted: Posted[] = [];
  let respond: (
    input: Posted,
  ) => Promise<{ messageId: string }> = async () => ({
    messageId: "1800000099.000100",
  });
  const adapter: ServerPlugin = {
    manifest: {
      name: "memory-fake-outbound",
      version: "1.0.0",
      apiVersion: `^${PLUGIN_API_VERSION}`,
      entities: [],
      permissions: [],
      actions: [],
      publishes: [],
      subscribes: [],
      provides: [MemoryOutboundPort.key],
    },
    install({ ports }) {
      ports.provide("memory-fake-outbound", MemoryOutboundPort, {
        async reply(input) {
          posted.push(input);
          return respond(input);
        },
      });
    },
  };
  const t = await createTestPlatform({
    plugins: [createMemoryServerPlugin({ rolePermissions }), support, adapter],
    enableApps: ["support"],
  });
  const { platform: p, organizationId } = t;
  const owner = await createMember(p, organizationId, "owner", {
    rolePermissions,
  });
  const as = (principal = owner.principal) => call(p, principal);
  const run = as();
  const channel = MemoryResult.parse(
    await run("memory.channel.create", {
      teamId: "T123",
      channelId: "C123",
      name: "Customer discussion",
      workspaceUrl: "https://example.slack.com",
    }),
  );
  const slack = servicePrincipal(
    organizationId,
    ["memory:capture"],
    "memory.slack",
  );
  let revision = 1;
  const capture = (fields: object = {}) => {
    const ts = `18000000${String(revision++).padStart(2, "0")}.000001`;
    return call(p, slack)("memory.message.capture", {
      teamId: "T123",
      channelId: "C123",
      ts,
      rootTs: "1800000000.000001",
      revision: ts,
      authorId: "UEXTERNAL",
      text: "Customer question",
      deleted: false,
      ...fields,
    });
  };
  await capture({ ts: "1800000000.000001", revision: "1800000000.000001" });
  const thread = z
    .array(MemoryThread)
    .parse(await run("memory.thread.list", { channelId: channel.id }))[0]!;
  const getThread = async () =>
    MemoryThread.parse(await run("memory.thread.get", { id: thread.id }));
  const list = async () =>
    z
      .array(MemoryReply)
      .parse(await run("memory.reply.list", { threadId: thread.id }));
  const get = async (id: string) => (await list()).find((r) => r.id === id)!;
  async function draft(text = TEXT, key?: string) {
    return MemoryResult.parse(
      await run("memory.reply.save", { threadId: thread.id, text }, key),
    );
  }
  async function approve(id: string) {
    const r = await get(id),
      th = await getThread();
    return MemoryResult.parse(
      await run("memory.reply.approve", {
        id,
        expectedVersion: r.version,
        sourceVersion: th.sourceVersion,
      }),
    );
  }
  const worker = () => runMemoryReplyOnce(p, organizationId);
  const service = call(
    p,
    servicePrincipal(organizationId, ["memory:send"], "memory.outbound"),
  );
  return {
    ...t,
    p,
    owner,
    as,
    run,
    channel,
    thread,
    capture,
    getThread,
    list,
    get,
    draft,
    approve,
    worker,
    service,
    posted,
    respond: (fn: typeof respond) => {
      respond = fn;
    },
  };
}

test(
  "replies are saved, approved as an exact version, sent once by the worker and kept out of events",
  skipWithoutDatabase(),
  async () => {
    const f = await setup();
    try {
      const key = randomUUID();
      const [a, b] = await Promise.all([
        f.draft(TEXT, key),
        f.draft(TEXT, key),
      ]);
      assert.deepEqual(a, b);
      assert.equal((await f.list()).length, 1, "a retry key creates one row");
      const saved = await f.get(a.id);
      assert.equal(saved.status, "draft");
      assert.equal(saved.text, TEXT);
      await expectActionError(
        f.run("memory.reply.save", {
          threadId: f.thread.id,
          id: a.id,
          expectedVersion: saved.version + 1,
          text: "Edited",
        }),
        "CONFLICT",
      );
      const edited = MemoryResult.parse(
        await f.run("memory.reply.save", {
          threadId: f.thread.id,
          id: a.id,
          expectedVersion: saved.version,
          text: `${TEXT} Thanks!`,
        }),
      );
      const th = await f.getThread();
      await expectActionError(
        f.run("memory.reply.approve", {
          id: a.id,
          expectedVersion: saved.version,
          sourceVersion: th.sourceVersion,
        }),
        "CONFLICT",
        /changed/,
      );
      await expectActionError(
        f.run("memory.reply.approve", {
          id: a.id,
          expectedVersion: edited.version,
          sourceVersion: th.sourceVersion - 1,
        }),
        "CONFLICT",
      );
      await expectActionError(
        f.run("memory.reply.save", {
          threadId: f.thread.id,
          text: TEXT,
          ticketId: randomUUID(),
        }),
        "NOT_FOUND",
      );
      const ticket = TicketRecord.parse(
        await f.run("support.ticket.create", { subject: "Export follow-up" }),
      );
      const linked = MemoryResult.parse(
        await f.run("memory.reply.save", {
          threadId: f.thread.id,
          id: a.id,
          expectedVersion: edited.version,
          text: `${TEXT} Thanks!`,
          ticketId: ticket.id,
        }),
      );
      assert.equal((await f.get(a.id)).ticketId, ticket.id);
      const queued = await f.approve(a.id);
      assert.equal(queued.version, linked.version + 1);
      const approved = await f.get(a.id);
      assert.equal(approved.status, "queued");
      assert.equal(approved.approvedBy, f.owner.userId);
      await expectActionError(
        f.run("memory.reply.save", {
          threadId: f.thread.id,
          id: a.id,
          expectedVersion: approved.version,
          text: "Changed after approval",
        }),
        "CONFLICT",
      );

      assert.equal(await f.worker(), true);
      assert.deepEqual(f.posted, [
        {
          teamId: "T123",
          channelId: "C123",
          threadTs: "1800000000.000001",
          text: `${TEXT} Thanks!`,
        },
      ]);
      const sent = await f.get(a.id);
      assert.equal(sent.status, "sent");
      assert.equal(sent.messageId, "1800000099.000100");
      assert.equal(
        sent.messageUrl,
        "https://example.slack.com/archives/C123/p1800000099000100?thread_ts=1800000000.000001&cid=C123",
      );
      assert.ok(sent.sentAt);
      assert.equal(await f.worker(), false, "nothing is resent");
      assert.equal(f.posted.length, 1);
      await expectActionError(
        f.run("memory.reply.cancel", {
          id: a.id,
          expectedVersion: sent.version,
        }),
        "CONFLICT",
      );

      const outbox = await f.p.db.execute(
        sql`select type, payload from outbox where organization_id = ${f.organizationId}`,
      );
      const events = JSON.stringify(outbox);
      assert.match(events, /memory\.reply\.changed/);
      assert.ok(!events.includes("Private reply"));
      const receipts = await f.p.db
        .select()
        .from(actionReceipts)
        .where(eq(actionReceipts.organizationId, f.organizationId));
      assert.ok(!JSON.stringify(receipts).includes("Private reply"));
    } finally {
      await f.close();
    }
  },
);

test(
  "only the capture owner can manage replies; agents, other members and browsers cannot send",
  skipWithoutDatabase(),
  async () => {
    const f = await setup();
    try {
      const reply = await f.draft();
      const editor = await createMember(f.p, f.organizationId, "editor", {
        rolePermissions,
      });
      const otherOwner = await createMember(f.p, f.organizationId, "owner", {
        rolePermissions,
      });
      const viewer = await createMember(f.p, f.organizationId, "viewer", {
        rolePermissions,
      });
      for (const member of [editor, otherOwner]) {
        await expectActionError(
          f.as(member.principal)("memory.reply.save", {
            threadId: f.thread.id,
            text: TEXT,
          }),
          "NOT_FOUND",
        );
        await expectActionError(
          f.as(member.principal)("memory.reply.list", {
            threadId: f.thread.id,
          }),
          "NOT_FOUND",
        );
        await expectActionError(
          f.as(member.principal)("memory.reply.approve", {
            id: reply.id,
            expectedVersion: 1,
            sourceVersion: 1,
          }),
          "NOT_FOUND",
        );
      }
      await expectActionError(
        f.as(viewer.principal)("memory.reply.save", {
          threadId: f.thread.id,
          text: TEXT,
        }),
        "FORBIDDEN",
      );
      const agent = agentPrincipal(f.organizationId, [
        "memory:read",
        "memory:write",
        "memory:reply",
      ]);
      for (const [name, input] of [
        ["memory.reply.save", { threadId: f.thread.id, text: TEXT }],
        [
          "memory.reply.approve",
          { id: reply.id, expectedVersion: 1, sourceVersion: 1 },
        ],
        ["memory.reply.cancel", { id: reply.id, expectedVersion: 1 }],
      ] as const)
        await expectActionError(
          f.as(agent)(name, input),
          "FORBIDDEN",
          /membership/,
        );
      // Browser principals never hold memory:send, and other services are refused.
      await expectActionError(
        f.run("memory.worker.claim", {}),
        "FORBIDDEN",
        /permission/,
      );
      await expectActionError(
        call(
          f.p,
          servicePrincipal(
            f.organizationId,
            ["memory:send"],
            "another-service",
          ),
        )("memory.worker.claim", {}),
        "FORBIDDEN",
      );
      assert.equal((await f.get(reply.id)).status, "draft");
    } finally {
      await f.close();
    }
  },
);

test(
  "paused channels, new source messages, cancellation and revoked members block sends",
  skipWithoutDatabase(),
  async () => {
    const f = await setup();
    try {
      // Cancellation before claim.
      const cancelled = await f.draft();
      await f.approve(cancelled.id);
      const queued = await f.get(cancelled.id);
      await f.run("memory.reply.cancel", {
        id: cancelled.id,
        expectedVersion: queued.version,
      });
      assert.equal(await f.worker(), false);

      // A paused channel blocks the send and cannot be approved while paused.
      const paused = await f.draft();
      await f.approve(paused.id);
      const c = z
        .array(MemoryChannel)
        .parse(await f.run("memory.channel.list", {}))[0]!;
      await f.run("memory.channel.setEnabled", {
        id: f.channel.id,
        expectedVersion: c.version,
        enabled: false,
      });
      assert.equal(await f.worker(), true);
      const blocked = await f.get(paused.id);
      assert.equal(blocked.status, "cancelled");
      assert.match(blocked.error ?? "", /Stopped before posting/);
      const again = MemoryResult.parse(
        await f.run("memory.reply.save", {
          threadId: f.thread.id,
          id: paused.id,
          expectedVersion: blocked.version,
          text: TEXT,
        }),
      );
      await expectActionError(
        f.approve(again.id),
        "CONFLICT",
        /Resume capture/,
      );
      await f.run("memory.channel.setEnabled", {
        id: f.channel.id,
        expectedVersion: c.version + 1,
        enabled: true,
      });

      // A new source message after approval requires fresh review.
      await f.approve(again.id);
      await f.capture({ text: "Actually, one more thing" });
      assert.equal(await f.worker(), true);
      assert.equal((await f.get(again.id)).status, "cancelled");

      // Source disconnection from the inbound adapter blocks sends too.
      const disconnected = await f.draft();
      await f.approve(disconnected.id);
      await call(
        f.p,
        servicePrincipal(f.organizationId, ["memory:capture"], "memory.slack"),
      )("memory.source.disconnect", { teamId: "T123", channelId: "C123" });
      assert.equal(await f.worker(), true);
      assert.equal((await f.get(disconnected.id)).status, "cancelled");
      assert.equal(f.posted.length, 0);
    } finally {
      await f.close();
    }
  },
);

test(
  "a revoked capture owner blocks the claim and the pre-call recheck",
  skipWithoutDatabase(),
  async () => {
    const f = await setup();
    try {
      const first = await f.draft();
      await f.approve(first.id);
      const second = await f.draft("Second reply");
      await f.approve(second.id);
      // Claim one, then revoke before the provider call.
      const { claim } = z
        .object({
          claim: z.object({
            id: z.uuid(),
            leaseToken: z.uuid(),
            version: z.number(),
          }),
        })
        .parse(await f.service("memory.worker.claim", {}));
      assert.ok(await f.service("memory.worker.authorize", claim));
      await setMembership(f.p.db, f.organizationId, f.owner.userId, "viewer");
      assert.equal(await f.service("memory.worker.authorize", claim), null);
      await f.service("memory.worker.finish", { ...claim, outcome: "blocked" });
      // The other queued reply is cancelled at claim time.
      assert.equal(await f.worker(), true);
      await setMembership(f.p.db, f.organizationId, f.owner.userId, "owner");
      for (const r of await f.list()) assert.equal(r.status, "cancelled");
      assert.equal(f.posted.length, 0);
      // Offboarding entirely also blocks.
      const third = await f.draft("Third reply");
      await f.approve(third.id);
      await setMembership(f.p.db, f.organizationId, f.owner.userId, null);
      assert.equal(await f.worker(), true);
      await setMembership(f.p.db, f.organizationId, f.owner.userId, "owner");
      assert.equal((await f.get(third.id)).status, "cancelled");
      assert.equal(f.posted.length, 0);
    } finally {
      await f.close();
    }
  },
);

test(
  "provider errors and expired leases leave replies uncertain until explicit reconciliation",
  skipWithoutDatabase(),
  async () => {
    const f = await setup();
    try {
      f.respond(async () => {
        throw new SlackOutboundFailure("not_in_channel");
      });
      const failed = await f.draft();
      await f.approve(failed.id);
      assert.equal(await f.worker(), true);
      const uncertain = await f.get(failed.id);
      assert.equal(uncertain.status, "uncertain");
      assert.match(uncertain.error ?? "", /not_in_channel/);
      assert.equal(
        await f.worker(),
        false,
        "uncertain sends are never retried",
      );
      assert.equal(f.posted.length, 1);
      await expectActionError(
        f.run("memory.reply.cancel", {
          id: failed.id,
          expectedVersion: uncertain.version,
        }),
        "CONFLICT",
      );
      await expectActionError(
        f.run("memory.reply.reconcile", {
          id: failed.id,
          expectedVersion: uncertain.version - 1,
          sent: false,
          messageId: null,
          confirmed: true,
        }),
        "CONFLICT",
      );
      await expectActionError(
        f.run("memory.reply.reconcile", {
          id: failed.id,
          expectedVersion: uncertain.version,
          sent: true,
          messageId: null,
          confirmed: true,
        }),
        "INVALID_INPUT",
      );
      await f.run("memory.reply.reconcile", {
        id: failed.id,
        expectedVersion: uncertain.version,
        sent: true,
        messageId: "1800000077.000100",
        confirmed: true,
      });
      const reconciled = await f.get(failed.id);
      assert.equal(reconciled.status, "sent");
      assert.equal(reconciled.messageId, "1800000077.000100");

      // A worker that stops after claiming leaves the reply uncertain once its lease expires.
      f.respond(async () => ({ messageId: "1800000088.000100" }));
      const lost = await f.draft("Lost response");
      await f.approve(lost.id);
      const { claim } = (await f.service("memory.worker.claim", {})) as {
        claim: { id: string; leaseToken: string; version: number };
      };
      assert.equal(claim.id, lost.id);
      await f.p.db.execute(
        sql`update memory_replies set lease_expires_at = ${new Date(Date.now() - 1000).toISOString()} where organization_id = ${f.organizationId} and id = ${lost.id}`,
      );
      assert.equal(await f.service("memory.worker.authorize", claim), null);
      assert.equal(await f.worker(), true);
      const expired = await f.get(lost.id);
      assert.equal(expired.status, "uncertain");
      await expectActionError(
        f.service("memory.worker.finish", {
          ...claim,
          outcome: "sent",
          messageId: "1800000088.000100",
        }),
        "CONFLICT",
      );
      await f.run("memory.reply.reconcile", {
        id: lost.id,
        expectedVersion: expired.version,
        sent: false,
        messageId: null,
        confirmed: true,
      });
      assert.equal((await f.get(lost.id)).status, "cancelled");
      assert.equal(f.posted.length, 1);
    } finally {
      await f.close();
    }
  },
);
