import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import {
  NotificationPage,
  MemoryChannel,
  MemoryEntry,
  MemoryEntryRevision,
  MemoryThread,
  MemoryMessage,
  MemoryResult,
  ListMemoryEntriesResult,
  ListMemoryEntryRevisionsResult,
  SearchMemoryEntriesResult,
  TicketRecord,
  PLUGIN_API_VERSION,
} from "@owneverything/contracts";
import {
  ActionError,
  actionReceipts,
  coreSchema,
  managedAgents,
  setWorkspaceAppEnabled,
  type Principal,
  type ServerPlugin,
} from "@owneverything/core";
import { user } from "@owneverything/core/auth";
import { setMembership } from "@owneverything/core/auth/admin";
import { corePlugins } from "@owneverything/host/server";
import { serverPlugin as memory } from "@owneverything/mod-memory/server";
import { serverPlugin as support } from "@owneverything/mod-support/server";
import { createPlatform } from "./platform.ts";

const url = process.env.DATABASE_URL;
const skip = !url && "DATABASE_URL not set";
const permissions = [
  "memory:read",
  "memory:write",
  "memory:configure",
  "support:read",
  "support:write",
  "record-activity:read",
];
const brief = {
  title: "Customer export",
  problem: "The customer needs workspace export.",
  constraints: "CSV first.",
  acceptanceCriteria: "Export includes every authorized row.",
  openQuestions: "Confirm maximum size.",
};
async function setup(extra: ServerPlugin[] = []) {
  const p = createPlatform(url!, [memory, support, ...extra]);
  await p.migrate();
  const organizationId = randomUUID();
  await setWorkspaceAppEnabled(p.db, organizationId, "support", true);
  const agentId = `reader-${randomUUID()}`;
  async function member(
    role: "owner" | "editor" | "viewer",
    organization = organizationId,
  ): Promise<Principal> {
    if (organization !== organizationId) {
      await setWorkspaceAppEnabled(p.db, organization, "support", true);
    }
    const id = randomUUID(),
      now = new Date();
    await p.db
      .insert(user)
      .values({
        id,
        name: "Memory reviewer",
        email: `${id}@example.test`,
        emailVerified: false,
        createdAt: now,
        updatedAt: now,
      });
    await setMembership(p.db, organization, id, role);
    return {
      organizationId: organization,
      actor: { kind: "user", id },
      permissions,
    };
  }
  const owner = await member("owner");
  const call = (
    name: string,
    input: unknown,
    actor = owner,
    key = randomUUID(),
  ) => p.runtime.execute(name, input, actor, key);
  const source = {
    teamId: "T123",
    channelId: "C123",
    name: "Customer discussion",
    workspaceUrl: "https://example.slack.com",
  };
  const channel = MemoryResult.parse(
    await call("memory.channel.create", source),
  );
  const service: Principal = {
    organizationId,
    actor: { kind: "service", id: "memory.slack" },
    permissions: ["memory:capture"],
  };
  const capture = (fields: object = {}, key = randomUUID()) =>
    call(
      "memory.message.capture",
      {
        teamId: "T123",
        channelId: "C123",
        ts: "1800000000.000001",
        rootTs: "1800000000.000001",
        revision: "1800000000.000001",
        authorId: "UEXTERNAL",
        text: "Private source text",
        deleted: false,
        ...fields,
      },
      service,
      key,
    );
  const getThread = async (id?: string) =>
    id
      ? MemoryThread.parse(await call("memory.thread.get", { id }))
      : z
          .array(MemoryThread)
          .parse(
            await call("memory.thread.list", { channelId: channel.id }),
          )[0]!;
  async function save(id: string) {
    const t = await getThread(id);
    await call("memory.brief.save", { id, expectedVersion: t.version, brief });
    return getThread(id);
  }
  async function approve(id: string, fields: object = {}) {
    const t = await getThread(id);
    await call("memory.brief.approve", {
      id,
      expectedVersion: t.version,
      sourceVersion: t.sourceVersion,
      agentId,
      ...fields,
    });
    return getThread(id);
  }
  return {
    p,
    owner,
    member,
    call,
    channel,
    source,
    agentId,
    service,
    capture,
    getThread,
    save,
    approve,
  };
}
test(
  "capture is private; explicit review creates one linked ticket and exposes only the named agent's current brief",
  { skip },
  async () => {
    const f = await setup();
    const { p, owner, call, channel, capture, getThread, save, approve } = f;
    try {
      const editor = await f.member("editor"),
        viewer = await f.member("viewer"),
        foreign = await f.member("owner", randomUUID());
      const agent: Principal = {
        organizationId: owner.organizationId,
        actor: { kind: "agent", id: f.agentId },
        permissions: ["memory:read"],
      };
      await assert.rejects(
        call(
          "memory.channel.create",
          { ...f.source, channelId: "C999" },
          editor,
        ),
        /owner/,
      );
      await assert.rejects(
        call("memory.message.capture", {}, owner),
        /permission/,
      );
      await capture();
      const initial = await getThread();
      for (const other of [editor, viewer, foreign, agent]) {
        await assert.rejects(
          call("memory.thread.get", { id: initial.id }, other),
          /unavailable|membership/,
        );
        await assert.rejects(
          call("memory.message.list", { id: initial.id }, other),
          /unavailable|membership/,
        );
      }
      await assert.rejects(
        call("memory.brief.get", { id: initial.id }, agent),
        /unavailable/,
      );
      const saved = await save(initial.id);
      await assert.rejects(
        call("memory.brief.approve", {
          id: saved.id,
          expectedVersion: initial.version,
          sourceVersion: saved.sourceVersion,
        }),
        /changed/,
      );
      const input = {
          id: saved.id,
          expectedVersion: saved.version,
          sourceVersion: saved.sourceVersion,
          createTicket: true,
          agentId: f.agentId,
        },
        key = randomUUID();
      const results = await Promise.all([
        call("memory.brief.approve", input, owner, key),
        call("memory.brief.approve", input, owner, key),
      ]);
      assert.deepEqual(results[0], results[1]);
      const published = await getThread(saved.id);
      assert.ok(published.ticketId);
      for (const allowed of [viewer, editor, agent])
        assert.equal(
          MemoryThread.parse(
            await call("memory.brief.get", { id: saved.id }, allowed),
          ).brief?.title,
          brief.title,
        );
      assert.ok(
        !JSON.stringify(
          await call("memory.brief.get", { id: saved.id }, agent),
        ).includes("Private source text"),
      );
      assert.equal(
        ((await call("memory.brief.list", {}, agent)) as { rows: unknown[] })
          .rows.length,
        1,
      );
      for (const denied of [
        foreign,
        { ...agent, actor: { kind: "agent" as const, id: "other-agent" } },
      ]) {
        await assert.rejects(
          call("memory.brief.get", { id: saved.id }, denied),
          /unavailable/,
        );
        assert.equal(
          ((await call("memory.brief.list", {}, denied)) as { rows: unknown[] })
            .rows.length,
          0,
        );
      }
      await approve(saved.id, { createTicket: true });
      const tickets = z
        .array(TicketRecord)
        .parse(await call("support.ticket.list", {}));
      assert.equal(tickets.length, 1);
      assert.match(tickets[0]!.description, new RegExp(saved.id));
      assert.ok(!JSON.stringify(tickets).includes(brief.problem));
      const receipts = await p.db
        .select()
        .from(actionReceipts)
        .where(eq(actionReceipts.organizationId, owner.organizationId));
      assert.ok(!JSON.stringify(receipts).includes("Private source text"));
      assert.ok(!JSON.stringify(receipts).includes(brief.problem));
      const c = z
        .array(MemoryChannel)
        .parse(await call("memory.channel.list", {}))[0]!;
      await call("memory.channel.setEnabled", {
        id: channel.id,
        expectedVersion: c.version,
        enabled: false,
      });
      await assert.rejects(
        call("memory.brief.get", { id: saved.id }, agent),
        /unavailable/,
      );
      await call("memory.channel.setEnabled", {
        id: channel.id,
        expectedVersion: c.version + 1,
        enabled: true,
      });
      await assert.rejects(
        call("memory.brief.get", { id: saved.id }, agent),
        /unavailable/,
      );
      await approve(saved.id);
      await setMembership(p.db, owner.organizationId, owner.actor.id, null);
      await assert.rejects(
        call("memory.brief.get", { id: saved.id }, agent),
        /unavailable/,
      );
      await assert.rejects(
        call("memory.brief.approve", input, owner, key),
        /membership/,
      );
    } finally {
      await p.close();
    }
  },
);

test(
  "duplicate and out-of-order deliveries cannot resurrect deleted source or preserve stale approval",
  { skip },
  async () => {
    const f = await setup();
    try {
      const key = randomUUID();
      await Promise.all([f.capture({}, key), f.capture({}, key)]);
      const t = await f.getThread();
      await f.capture(); // A different envelope carrying the same source revision is also a no-op.
      assert.equal((await f.getThread()).version, t.version);
      await f.save(t.id);
      await f.approve(t.id);
      const saved = await f.getThread(t.id);
      await f.capture({
        text: "Corrected source",
        revision: "1800000002.000001",
      });
      await f.capture({ text: "Stale source", revision: "1800000001.000001" });
      let messages = z
        .array(MemoryMessage)
        .parse(await f.call("memory.message.list", { id: t.id }));
      assert.equal(messages.length, 1);
      assert.equal(messages[0]?.text, "Corrected source");
      assert.equal((await f.getThread(t.id)).brief, null);
      await assert.rejects(
        f.call("memory.brief.approve", {
          id: t.id,
          expectedVersion: saved.version,
          sourceVersion: saved.sourceVersion,
        }),
        /changed/,
      );
      await f.save(t.id);
      await f.approve(t.id);
      await f.capture({
        ts: "1800000003.000001",
        revision: "1800000003.000001",
        text: "New question",
      });
      assert.equal((await f.getThread(t.id)).approvedAt, null);
      await f.capture({
        deleted: true,
        text: "Should never persist",
        revision: "1800000004.000001",
      });
      await f.capture({
        text: "Resurrection attempt",
        revision: "1800000005.000001",
      });
      messages = z
        .array(MemoryMessage)
        .parse(await f.call("memory.message.list", { id: t.id }));
      assert.equal(messages[0]?.text, "");
      assert.equal(messages[0]?.authorId, null);
      assert.equal(messages[0]?.deleted, true);
      const page = z
        .array(MemoryMessage)
        .parse(await f.call("memory.message.list", { id: t.id, limit: 1 }));
      const next = z
        .array(MemoryMessage)
        .parse(
          await f.call("memory.message.list", {
            id: t.id,
            limit: 1,
            after: page[0]!.ts,
          }),
        );
      assert.equal(next[0]?.text, "New question");
      // A deletion before its create is a tombstone even without previous_message metadata.
      await f.capture({
        ts: "1800000010.000001",
        rootTs: "1800000010.000001",
        revision: "1800000011.000001",
        deleted: true,
      });
      await f.capture({
        ts: "1800000010.000001",
        rootTs: "1800000010.000001",
        revision: "1800000010.000001",
      });
      const all = z
        .array(MemoryThread)
        .parse(await f.call("memory.thread.list", { channelId: f.channel.id }));
      assert.equal(all.length, 2);
      const tombstone = all.find((row) => row.id !== t.id)!;
      assert.equal(
        z
          .array(MemoryMessage)
          .parse(await f.call("memory.message.list", { id: tombstone.id }))[0]
          ?.text,
        "",
      );
      await f.save(tombstone.id);
      await assert.rejects(f.approve(tombstone.id), /remaining source/);
    } finally {
      await f.p.close();
    }
  },
);

test(
  "failed support effects roll back approval; disabled managed agents never fall back to operator access",
  { skip },
  async () => {
    const broken: ServerPlugin = {
      manifest: {
        name: "memory-test-policy",
        version: "1.0.0",
        apiVersion: `^${PLUGIN_API_VERSION}`,
        entities: [],
        permissions: ["support:write"],
        actions: [],
        publishes: [],
        subscribes: [],
      },
      install({ actions }) {
        actions.override({
          plugin: "memory-test-policy",
          action: "support.ticket.create",
          async handler(_, __, next) {
            await next();
            throw new Error("Deliberate rollback");
          },
        });
      },
    };
    const f = await setup([broken]);
    try {
      await f.capture();
      const t = await f.getThread();
      await f.save(t.id);
      await assert.rejects(f.approve(t.id, { createTicket: true }), /rollback/);
      assert.equal((await f.getThread(t.id)).approvedAt, null);
      assert.deepEqual(await f.call("support.ticket.list", {}), []);
      await f.approve(t.id);
      await f.p.db
        .insert(managedAgents)
        .values({
          organizationId: f.owner.organizationId,
          agentId: f.agentId,
          ownerUserId: f.owner.actor.id,
          enabled: false,
        });
      const agent: Principal = {
        organizationId: f.owner.organizationId,
        actor: { kind: "agent", id: f.agentId },
        permissions: ["memory:read"],
      };
      await assert.rejects(
        f.call("memory.brief.get", { id: t.id }, agent),
        /Enabled managed agent/,
      );
      await f.call(
        "memory.source.disconnect",
        { teamId: "T123", channelId: "C123" },
        f.service,
      );
      assert.equal(
        z.array(MemoryChannel).parse(await f.call("memory.channel.list", {}))[0]
          ?.enabled,
        false,
      );
      assert.deepEqual(
        await f.capture({
          ts: "1800000020.000001",
          rootTs: "1800000020.000001",
          revision: "1800000020.000001",
        }),
        { captured: false },
      );
    } finally {
      await f.p.close();
    }
  },
);

test(
  "a draft saved between authorization and retrieval is never disclosed",
  { skip },
  async () => {
    let replaceDraft: (() => Promise<void>) | undefined;
    const racing: ServerPlugin = {
      manifest: {
        name: "memory-race-test",
        version: "1.0.0",
        apiVersion: `^${PLUGIN_API_VERSION}`,
        entities: [],
        permissions: ["memory:read"],
        actions: [],
        publishes: [],
        subscribes: [],
      },
      install({ actions }) {
        actions.override({
          plugin: "memory-race-test",
          action: "memory.brief.get",
          async handler(_, __, next) {
            await replaceDraft?.();
            return next();
          },
        });
      },
    };
    const f = await setup([racing]);
    try {
      await f.capture();
      const t = await f.getThread();
      await f.save(t.id);
      await f.approve(t.id);
      replaceDraft = async () => {
        const current = await f.getThread(t.id);
        await f.call("memory.brief.save", {
          id: t.id,
          expectedVersion: current.version,
          brief: {
            ...brief,
            problem: "New private draft that was never published",
          },
        });
      };
      const viewer = await f.member("viewer");
      await assert.rejects(
        f.call("memory.brief.get", { id: t.id }, viewer),
        /unavailable/,
      );
      assert.equal(
        (await f.getThread(t.id)).brief?.problem,
        "New private draft that was never published",
      );
      await f.call("memory.channel.setEnabled", {
        id: f.channel.id,
        expectedVersion: 1,
        enabled: false,
      });
      await f.capture({ deleted: true, revision: "1800000010.000001" });
      assert.equal((await f.getThread(t.id)).brief, null);
      assert.equal(
        z
          .array(MemoryMessage)
          .parse(await f.call("memory.message.list", { id: t.id }))[0]?.text,
        "",
      );
    } finally {
      await f.p.close();
    }
  },
);

test(
  "memory.brief.approve rejects createTicket when support is disabled without writing tickets",
  { skip },
  async () => {
    const f = await setup();
    try {
      await setWorkspaceAppEnabled(f.p.db, f.owner.organizationId, "support", false);
      await f.capture();
      const t = await f.getThread();
      const saved = await f.save(t.id);

      await assert.rejects(
        f.call("memory.brief.approve", {
          id: saved.id,
          expectedVersion: saved.version,
          sourceVersion: saved.sourceVersion,
          agentId: f.agentId,
          createTicket: true,
        }),
        (err: unknown) =>
          err instanceof ActionError &&
          err.code === "FORBIDDEN" &&
          /App "support" is disabled/.test(err.message),
      );
      const [ticketRow] = (await f.p.db.execute(
        sql`select count(*)::int as n from support_tickets where organization_id = ${f.owner.organizationId}`,
      )) as Array<{ n: number }>;
      assert.equal(ticketRow?.n, 0);
      assert.equal((await f.getThread(saved.id)).approvedAt, null);

      await setWorkspaceAppEnabled(f.p.db, f.owner.organizationId, "support", true);
      const approved = await f.approve(saved.id, { createTicket: true });
      assert.ok(approved.approvedAt);
      assert.ok(approved.ticketId);
      const [afterEnableRow] = (await f.p.db.execute(
        sql`select count(*)::int as n from support_tickets where organization_id = ${f.owner.organizationId}`,
      )) as Array<{ n: number }>;
      assert.equal(afterEnableRow?.n, 1);
    } finally {
      await f.p.close();
    }
  },
);

test(
  "Hermes shared business memory supports CRUD, partial updates, optimistic locking, FTS + fallback search, provenance, revisions, audit, and role/agent permissions",
  { skip },
  async () => {
    const f = await setup([...corePlugins]);
    try {
      const editor = await f.member("editor");
      const viewer = await f.member("viewer");
      const foreign = await f.member("owner", randomUUID());

      // Workspace-scoped entry cannot specify scopeId
      await assert.rejects(
        f.call(
          "memory.entry.create",
          {
            kind: "fact",
            title: "Invalid scope",
            body: "Should reject scopeId on workspace scope.",
            scopeKind: "workspace",
            scopeId: "cust-123",
          },
          editor,
        ),
        /scopeId/,
      );

      // Viewer cannot create entries
      await assert.rejects(
        f.call(
          "memory.entry.create",
          {
            kind: "fact",
            title: "Viewer attempt",
            body: "Denied",
          },
          viewer,
        ),
        (err: unknown) => err instanceof ActionError && err.code === "FORBIDDEN",
      );

      // Editor creates customer-scoped playbook
      const playbook = MemoryEntry.parse(
        await f.call(
          "memory.entry.create",
          {
            kind: "playbook",
            title: "Harbor Logistics SSO onboarding",
            body: "Configure SAML metadata and verify Okta group claims before cutover.",
            scopeKind: "customer",
            scopeId: "harbor-1",
            scopeLabel: "Harbor Logistics",
            tags: ["Onboarding", "SSO", "sso"],
            sourceRef: "https://docs.example.test/sso",
            changeNote: "Initial playbook",
          },
          editor,
        ),
      );
      assert.equal(playbook.version, 1);
      assert.deepEqual(playbook.tags, ["onboarding", "sso"]);
      assert.equal(playbook.createdByKind, "user");
      assert.equal(playbook.createdByName, "Memory reviewer");
      assert.equal(playbook.sourceKind, "manual");

      // Create additional entries for ranking and pagination tests
      const bodyMatch = MemoryEntry.parse(
        await f.call(
          "memory.entry.create",
          {
            kind: "decision",
            title: "Regional failover policy",
            body: "During onboarding, Harbor Logistics requested automated DNS failover.",
            scopeKind: "workspace",
            tags: ["infrastructure"],
          },
          f.owner,
        ),
      );
      const wildcardMatch = MemoryEntry.parse(
        await f.call(
          "memory.entry.create",
          {
            kind: "learning",
            title: "100% uptime SLA verification",
            body: "Pure punctuation --- and stopword the should still fall back safely.",
            scopeKind: "project",
            scopeId: "proj-sla",
            scopeLabel: "SLA Hardening",
            tags: ["sla"],
          },
          f.owner,
        ),
      );

      // Partial update preserves omitted fields and increments version
      const updated = MemoryEntry.parse(
        await f.call(
          "memory.entry.update",
          {
            id: playbook.id,
            expectedVersion: 1,
            body: "Configure SAML 2.0 metadata and verify Okta group claims with security lead.",
            changeNote: "Specify SAML 2.0",
          },
          f.owner,
        ),
      );
      assert.equal(updated.version, 2);
      assert.equal(updated.title, playbook.title);
      assert.deepEqual(updated.tags, ["onboarding", "sso"]);
      assert.equal(updated.scopeLabel, "Harbor Logistics");

      // Stale expectedVersion triggers CONFLICT
      await assert.rejects(
        f.call(
          "memory.entry.update",
          {
            id: playbook.id,
            expectedVersion: 1,
            title: "Stale overwrite",
          },
          editor,
        ),
        (err: unknown) => err instanceof ActionError && err.code === "CONFLICT",
      );

      // Viewer can read, list, search, and inspect revisions
      const gotByViewer = MemoryEntry.parse(
        await f.call("memory.entry.get", { id: playbook.id }, viewer),
      );
      assert.equal(gotByViewer.version, 2);

      // Foreign org cannot read
      await assert.rejects(
        f.call("memory.entry.get", { id: playbook.id }, foreign),
        (err: unknown) => err instanceof ActionError && err.code === "NOT_FOUND",
      );

      // FTS ranked search: title weight (A) outranks body weight (C)
      const ftsHits = SearchMemoryEntriesResult.parse(
        await f.call(
          "memory.entry.search",
          { query: "Harbor onboarding", limit: 10 },
          viewer,
        ),
      );
      assert.equal(ftsHits.rows.length, 2);
      assert.equal(ftsHits.rows[0]!.id, playbook.id);
      assert.equal(ftsHits.rows[1]!.id, bodyMatch.id);
      assert.ok(ftsHits.rows[0]!.rank >= ftsHits.rows[1]!.rank);

      // FTS cursor pagination (limit 1 across 2 pages)
      const ftsPage1 = SearchMemoryEntriesResult.parse(
        await f.call(
          "memory.entry.search",
          { query: "Harbor onboarding", limit: 1 },
          viewer,
        ),
      );
      assert.equal(ftsPage1.rows.length, 1);
      assert.ok(ftsPage1.nextAfter);
      const ftsPage2 = SearchMemoryEntriesResult.parse(
        await f.call(
          "memory.entry.search",
          { query: "Harbor onboarding", limit: 1, after: ftsPage1.nextAfter! },
          viewer,
        ),
      );
      assert.equal(ftsPage2.rows.length, 1);
      assert.notEqual(ftsPage2.rows[0]!.id, ftsPage1.rows[0]!.id);
      assert.equal(ftsPage2.nextAfter, null);

      // Stopword, punctuation, and LIKE-wildcard fallback never crash PG17
      const stopwordHits = SearchMemoryEntriesResult.parse(
        await f.call("memory.entry.search", { query: "the" }, viewer),
      );
      assert.ok(stopwordHits.rows.some((r) => r.id === wildcardMatch.id));
      const punctHits = SearchMemoryEntriesResult.parse(
        await f.call("memory.entry.search", { query: "---" }, viewer),
      );
      assert.ok(punctHits.rows.some((r) => r.id === wildcardMatch.id));
      const pctHits = SearchMemoryEntriesResult.parse(
        await f.call("memory.entry.search", { query: "100%" }, viewer),
      );
      assert.equal(pctHits.rows.length, 1);
      assert.equal(pctHits.rows[0]!.id, wildcardMatch.id);

      // Structured filters (kind, scopeKind, scopeId, tag)
      const filtered = ListMemoryEntriesResult.parse(
        await f.call(
          "memory.entry.list",
          {
            kind: "playbook",
            scopeKind: "customer",
            scopeId: "harbor-1",
            tag: "SSO",
          },
          viewer,
        ),
      );
      assert.equal(filtered.rows.length, 1);
      assert.equal(filtered.rows[0]!.id, playbook.id);

      // Archive & restore
      const archived = MemoryEntry.parse(
        await f.call(
          "memory.entry.archive",
          { id: playbook.id, expectedVersion: 2, archived: true },
          editor,
        ),
      );
      assert.equal(archived.status, "archived");
      assert.equal(archived.version, 3);
      assert.ok(archived.archivedAt);

      const activeList = ListMemoryEntriesResult.parse(
        await f.call("memory.entry.list", { status: "active" }, viewer),
      );
      assert.ok(!activeList.rows.some((r) => r.id === playbook.id));

      const archivedList = ListMemoryEntriesResult.parse(
        await f.call("memory.entry.list", { status: "archived" }, viewer),
      );
      assert.ok(archivedList.rows.some((r) => r.id === playbook.id));

      const restored = MemoryEntry.parse(
        await f.call(
          "memory.entry.archive",
          { id: playbook.id, expectedVersion: 3, archived: false },
          f.owner,
        ),
      );
      assert.equal(restored.status, "active");
      assert.equal(restored.version, 4);
      assert.equal(restored.archivedAt, null);

      // Managed agent with briefs: false can search, create, and update shared memory
      const managedAgentId = `agent:triager-${randomUUID().slice(0, 8)}`;
      await f.p.db.insert(managedAgents).values({
        organizationId: f.owner.organizationId,
        agentId: managedAgentId,
        ownerUserId: f.owner.actor.id,
        enabled: true,
        kind: "registered",
        name: "Support Triager",
        briefs: false,
      });
      const agentRunPrincipal: Principal = {
        organizationId: f.owner.organizationId,
        actor: {
          kind: "agent",
          id: managedAgentId,
          runId: "run-memory-test-1",
        },
        permissions: ["memory:read", "memory:write"],
      };
      const agentEntry = MemoryEntry.parse(
        await f.call(
          "memory.entry.create",
          {
            kind: "fact",
            title: "Agent captured escalation rule",
            body: "Escalate P1 tickets within 15 minutes.",
            scopeKind: "workspace",
            tags: ["escalation"],
          },
          agentRunPrincipal,
        ),
      );
      assert.equal(agentEntry.sourceKind, "agent");
      assert.equal(agentEntry.createdByKind, "agent");
      assert.equal(agentEntry.createdByName, "Support Triager");
      assert.equal(agentEntry.createdRunId, "run-memory-test-1");

      // Disabled managed agent is rejected
      await f.p.db
        .update(managedAgents)
        .set({ enabled: false })
        .where(eq(managedAgents.agentId, managedAgentId));
      await assert.rejects(
        f.call(
          "memory.entry.search",
          { query: "escalation" },
          agentRunPrincipal,
        ),
        /Enabled managed agent/,
      );

      // Promote Slack thread to knowledge entry
      await f.capture({
        ts: "1800000099.000001",
        rootTs: "1800000099.000001",
        revision: "1800000099.000001",
        text: "Private Slack detail: customer prefers Tuesday cutovers.",
      });
      const slackThread = await f.getThread();
      const promoted = MemoryEntry.parse(
        await f.call(
          "memory.entry.promoteThread",
          {
            threadId: slackThread.id,
            kind: "decision",
            scopeKind: "customer",
            scopeLabel: "Harbor Logistics",
            tags: ["cutover"],
          },
          f.owner,
        ),
      );
      assert.equal(promoted.sourceKind, "slack_thread");
      assert.equal(promoted.threadId, slackThread.id);
      assert.match(promoted.body, /Tuesday cutovers/);

      // Revisions history reflects all 4 versions of playbook
      const revPage = ListMemoryEntryRevisionsResult.parse(
        await f.call(
          "memory.entry.revisions",
          { id: playbook.id, limit: 10 },
          viewer,
        ),
      );
      assert.deepEqual(
        revPage.rows.map((r) => [r.version, r.changeKind]),
        [
          [4, "restored"],
          [3, "archived"],
          [2, "updated"],
          [1, "created"],
        ],
      );

      // Same-tx outbox events + action_receipts touches for audit
      const entryEvents = await f.p.db
        .select({
          type: coreSchema.outbox.type,
          aggregateId: coreSchema.outbox.aggregateId,
        })
        .from(coreSchema.outbox)
        .where(eq(coreSchema.outbox.organizationId, f.owner.organizationId));
      assert.ok(
        entryEvents.some(
          (e) => e.type === "memory.entry.created" && e.aggregateId === playbook.id,
        ),
      );
      assert.ok(
        entryEvents.some(
          (e) => e.type === "memory.entry.updated" && e.aggregateId === playbook.id,
        ),
      );
      assert.ok(
        entryEvents.some(
          (e) => e.type === "memory.entry.archived" && e.aggregateId === playbook.id,
        ),
      );

      const touchedReceipts = await f.p.db
        .select({ action: actionReceipts.action, touched: actionReceipts.touched })
        .from(actionReceipts)
        .where(eq(actionReceipts.organizationId, f.owner.organizationId));
      const promoteReceipt = touchedReceipts.find(
        (r) => r.action === "memory.entry.promoteThread",
      );
      assert.ok(promoteReceipt);
      assert.deepEqual(promoteReceipt.touched, [
        { module: "memory", type: "entry", id: promoted.id },
        { module: "memory", type: "thread", id: slackThread.id },
      ]);

      // workspace.audit.forRecord works for memory.entry
      const auditPage = (await f.call(
        "workspace.audit.forRecord",
        {
          record: { module: "memory", type: "entry", id: playbook.id },
          limit: 20,
        },
        viewer,
      )) as { rows: Array<{ kind: string }> };
      assert.ok(auditPage.rows.length >= 4);
    } finally {
      await f.p.close();
    }
  },
);

test(
  "a departure nobody can attribute to the bot tells the capture owner once a day and changes nothing else",
  { skip },
  async () => {
    const f = await setup([...corePlugins]);
    try {
      const attention = (channelId = "C123", actor = f.service) =>
        f.call(
          "memory.source.attention",
          { teamId: "T123", channelId },
          actor,
        );
      // Slack reported a member leaving the selected channel, and the event
      // did not identify the app's bot (see modules/memory/src/slack.test.ts).
      assert.deepEqual(await attention(), { notified: 1 });
      // More people leave the same day: the owner is not told again.
      assert.deepEqual(await attention(), { notified: 0 });
      assert.deepEqual(await attention(), { notified: 0 });
      // A channel nobody selected concerns nobody.
      assert.deepEqual(await attention("C999"), { notified: 0 });

      const inbox = NotificationPage.parse(
        await f.p.runtime.execute(
          "workspace.notification.list",
          {},
          { ...f.owner, permissions: ["notification:read"] },
        ),
      );
      assert.equal(inbox.rows.length, 1);
      const [notice] = inbox.rows;
      assert.equal(notice?.source, "memory");
      assert.equal(notice?.kind, "capture-attention");
      assert.equal(notice?.title, "Check a Slack capture channel");
      assert.match(notice?.summary ?? "", /Customer discussion/);
      assert.match(notice?.summary ?? "", /bot user ID/);
      assert.deepEqual(notice?.record, {
        module: "memory",
        type: "channel",
        id: f.channel.id,
      });

      // Capture is untouched: the channel stays connected and still captures.
      assert.equal(
        z.array(MemoryChannel).parse(await f.call("memory.channel.list", {}))[0]
          ?.enabled,
        true,
      );
      await f.capture();
      assert.equal((await f.getThread()).channelId, f.channel.id);

      // Only the Slack capture adapter may raise it.
      await assert.rejects(attention("C123", f.owner), /memory:capture/);
      await assert.rejects(
        attention("C123", {
          ...f.service,
          actor: { kind: "service", id: "another-service" },
        }),
        /Slack capture service required/,
      );
    } finally {
      await f.p.close();
    }
  },
);
