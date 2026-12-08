import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import {
  AcknowledgeAllNotificationsResult,
  ChannelRecord,
  CreateNotificationsResult,
  DocumentCommentResult,
  DocumentRecord,
  DocumentSpace,
  EnsuredCalendars,
  EventResult,
  MessageRecord,
  Notification,
  NotificationPage,
  NotificationPreferences,
  NotificationUnreadCount,
  TicketRecord,
} from "@owneverything/contracts";
import {
  workspaceNotifications,
  type Principal,
} from "@owneverything/core";
import { createCalendarServerPlugin } from "@owneverything/mod-calendar/server";
import { serverPlugin as documents } from "@owneverything/mod-documents/server";
import { serverPlugin as memory } from "@owneverything/mod-memory/server";
import { serverPlugin as messaging } from "@owneverything/mod-messaging/server";
import { serverPlugin as ops } from "@owneverything/mod-ops/server";
import { serverPlugin as projects } from "@owneverything/mod-projects/server";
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
import { corePlugins } from "@owneverything/host/server";
import { rolePermissions } from "./role-permissions.ts";

const calendar = createCalendarServerPlugin({ rolePermissions });
const plugins = [
  ...corePlugins,
  projects,
  support,
  documents,
  messaging,
  memory,
  ops,
  calendar,
];

async function fixture() {
  const t = await createTestPlatform({
    plugins,
    enableApps: ["calendar", "messaging", "ops", "support"],
  });
  const member = (role: "owner" | "editor" | "viewer", name?: string) =>
    createMember(t.platform, t.organizationId, role, {
      rolePermissions,
      ...(name ? { name } : {}),
    });
  const owner = await member("owner", "Ada Owner");
  const editor = await member("editor", "Grace Editor");
  const viewer = await member("viewer", "Linus Viewer");
  const producer = servicePrincipal(
    t.organizationId,
    ["notification:create"],
    "test.producer",
  );
  const create = async (
    input: Record<string, unknown>,
    principal: Principal = producer,
    key: string = randomUUID(),
  ) =>
    CreateNotificationsResult.parse(
      await t.platform.runtime.execute(
        "workspace.notification.create",
        {
          source: "projects",
          kind: "assigned",
          title: "You were assigned a task",
          record: { module: "projects", type: "task", id: randomUUID() },
          dedupKey: randomUUID(),
          ...input,
        },
        principal,
        key,
      ),
    );
  const list = async (principal: Principal, input: object = {}) =>
    NotificationPage.parse(
      await call(t.platform, principal)("workspace.notification.list", input),
    );
  const count = async (principal: Principal) =>
    NotificationUnreadCount.parse(
      await call(t.platform, principal)("workspace.notification.count", {}),
    );
  return { ...t, owner, editor, viewer, producer, create, list, count, member };
}

test(
  "notifications deduplicate per recipient, list and acknowledge only your own, and page by keyset",
  skipWithoutDatabase(),
  async () => {
    const f = await fixture();
    try {
      const record = { module: "projects", type: "task", id: randomUUID() };
      const input = {
        recipientIds: [f.editor.userId, f.viewer.userId, f.editor.userId, "not-a-member"],
        record,
        dedupKey: `task:${record.id}`,
        summary: "Prepare the fictional launch checklist",
      };
      assert.deepEqual(await f.create(input), {
        created: 2,
        duplicates: 0,
        skipped: 1,
      });
      // A repeated event with a new retry key produces no second row.
      assert.deepEqual(await f.create(input), {
        created: 0,
        duplicates: 2,
        skipped: 1,
      });
      const [mine] = (await f.list(f.editor.principal)).rows;
      assert.equal(mine?.title, "You were assigned a task");
      assert.equal(mine?.summary, "Prepare the fictional launch checklist");
      assert.deepEqual(mine?.record, record);
      assert.equal((await f.list(f.owner.principal)).rows.length, 0);

      // Own only: another member cannot acknowledge or see it.
      await expectActionError(
        call(f.platform, f.owner.principal)(
          "workspace.notification.acknowledge",
          { id: mine!.id },
        ),
        "NOT_FOUND",
      );
      await expectActionError(
        call(f.platform, f.editor.principal)(
          "workspace.notification.acknowledge",
          { id: mine!.id, expectedVersion: mine!.version + 1 },
        ),
        "CONFLICT",
      );
      const acknowledged = Notification.parse(
        await call(f.platform, f.editor.principal)(
          "workspace.notification.acknowledge",
          { id: mine!.id, expectedVersion: mine!.version },
        ),
      );
      assert.ok(acknowledged.acknowledgedAt);
      assert.equal(acknowledged.version, mine!.version + 1);
      // Idempotent by ID; a stale expected version still conflicts.
      assert.equal(
        Notification.parse(
          await call(f.platform, f.editor.principal)(
            "workspace.notification.acknowledge",
            { id: mine!.id },
          ),
        ).version,
        acknowledged.version,
      );
      await expectActionError(
        call(f.platform, f.editor.principal)(
          "workspace.notification.acknowledge",
          { id: mine!.id, expectedVersion: mine!.version },
        ),
        "CONFLICT",
      );
      assert.equal((await f.list(f.editor.principal)).rows.length, 0);
      assert.equal(
        (await f.list(f.editor.principal, { status: "all" })).rows.length,
        1,
      );
      assert.equal((await f.list(f.viewer.principal)).rows.length, 1);

      // Keyset pages are stable, newest first.
      for (let i = 0; i < 5; i++)
        await f.create({ recipientIds: [f.owner.userId], kind: `k${i % 2}` });
      const first = await f.list(f.owner.principal, { limit: 2 });
      const second = await f.list(f.owner.principal, {
        limit: 2,
        after: first.nextCursor,
      });
      const third = await f.list(f.owner.principal, {
        limit: 2,
        after: second.nextCursor,
      });
      const ids = [...first.rows, ...second.rows, ...third.rows].map((r) => r.id);
      assert.equal(new Set(ids).size, 5);
      assert.equal(third.nextCursor, null);
      assert.equal(
        (await f.list(f.owner.principal, { kind: "k1" })).rows.length,
        2,
      );
      await expectActionError(
        f.list(f.editor.principal, { after: first.nextCursor }),
        "INVALID_INPUT",
      );
    } finally {
      await f.close();
    }
  },
);

test(
  "acknowledge all stops at the newest seen notification and respects source",
  skipWithoutDatabase(),
  async () => {
    const f = await fixture();
    try {
      await f.create({ recipientIds: [f.editor.userId], source: "support" });
      await f.create({ recipientIds: [f.editor.userId] });
      const seen = (await f.list(f.editor.principal)).rows[0]!;
      await f.create({ recipientIds: [f.editor.userId] });
      const all = (id: object) =>
        call(f.platform, f.editor.principal)(
          "workspace.notification.acknowledgeAll",
          id,
        ).then((v) => AcknowledgeAllNotificationsResult.parse(v));
      assert.deepEqual(await all({ source: "projects", through: seen.id }), {
        acknowledged: 1,
      });
      const left = (await f.list(f.editor.principal)).rows;
      assert.deepEqual(
        left.map((r) => r.source).sort(),
        ["projects", "support"],
      );
      assert.deepEqual(await all({}), { acknowledged: 2 });
      assert.deepEqual(await f.count(f.editor.principal), {
        unread: 0,
        more: false,
      });
    } finally {
      await f.close();
    }
  },
);

test(
  "muting a source hides it from listing and counts but still stores it",
  skipWithoutDatabase(),
  async () => {
    const f = await fixture();
    try {
      const asEditor = call(f.platform, f.editor.principal);
      const prefs = NotificationPreferences.parse(
        await asEditor("workspace.notification.preference.get", {}),
      );
      assert.deepEqual(prefs, { mutedSources: [], version: 0 });
      const saved = NotificationPreferences.parse(
        await asEditor("workspace.notification.preference.set", {
          mutedSources: ["support", "support"],
          expectedVersion: 0,
        }),
      );
      assert.deepEqual(saved, { mutedSources: ["support"], version: 1 });
      await expectActionError(
        asEditor("workspace.notification.preference.set", {
          mutedSources: [],
          expectedVersion: 0,
        }),
        "CONFLICT",
      );
      await f.create({ recipientIds: [f.editor.userId], source: "support" });
      await f.create({ recipientIds: [f.editor.userId] });
      assert.deepEqual(
        (await f.list(f.editor.principal)).rows.map((r) => r.source),
        ["projects"],
      );
      assert.equal((await f.count(f.editor.principal)).unread, 1);
      assert.equal(
        (await f.list(f.editor.principal, { includeMuted: true })).rows.length,
        2,
      );
      const stored = await f.platform.db
        .select()
        .from(workspaceNotifications)
        .where(
          and(
            eq(workspaceNotifications.organizationId, f.organizationId),
            eq(workspaceNotifications.recipientId, f.editor.userId),
          ),
        );
      assert.equal(stored.length, 2);
      // Acknowledge all leaves the muted source untouched.
      await asEditor("workspace.notification.acknowledgeAll", {});
      assert.equal(
        (await f.list(f.editor.principal, { includeMuted: true })).rows.length,
        1,
      );
    } finally {
      await f.close();
    }
  },
);

test(
  "creation is limited to trusted producers, installed sources, current members and one workspace",
  skipWithoutDatabase(),
  async () => {
    const f = await fixture();
    try {
      for (const person of [f.owner, f.editor, f.viewer]) {
        assert.ok(!person.principal.permissions.includes("notification:create"));
        await expectActionError(
          f.create({ recipientIds: [person.userId] }, person.principal),
          "FORBIDDEN",
          /notification:create/,
        );
      }
      await expectActionError(
        f.create({ recipientIds: [f.editor.userId], source: "not-installed" }),
        "INVALID_INPUT",
      );
      await assert.rejects(
        f.create({ recipientIds: [f.editor.userId], title: "Two\nlines" }),
      );
      await assert.rejects(
        f.create({ recipientIds: [f.editor.userId], summary: "x".repeat(281) }),
      );
      // Agents and services never receive notifications or read an inbox.
      const agent = agentPrincipal(f.organizationId, ["notification:read"]);
      await expectActionError(
        call(f.platform, agent)("workspace.notification.list", {}),
        "FORBIDDEN",
      );

      const other = await createTestPlatform({
        plugins,
        enableApps: ["calendar", "messaging", "ops", "support"],
      });
      try {
        const outsider = await createMember(
          other.platform,
          other.organizationId,
          "owner",
          { rolePermissions },
        );
        // A member of another workspace is skipped, not notified.
        assert.equal(
          (await f.create({ recipientIds: [outsider.userId] })).skipped,
          1,
        );
        const record = { module: "projects", type: "task", id: randomUUID() };
        await f.create({ recipientIds: [f.editor.userId], record, dedupKey: "same" });
        const theirs = CreateNotificationsResult.parse(
          await other.platform.runtime.execute(
            "workspace.notification.create",
            {
              source: "projects",
              kind: "assigned",
              title: "Elsewhere",
              record,
              dedupKey: "same",
              recipientIds: [outsider.userId],
            },
            servicePrincipal(other.organizationId, ["notification:create"]),
            randomUUID(),
          ),
        );
        assert.equal(theirs.created, 1);
        const mine = (await f.list(f.editor.principal)).rows[0]!;
        assert.equal(mine.title, "You were assigned a task");
        // The same IDs from another workspace reveal nothing.
        await expectActionError(
          call(other.platform, outsider.principal)(
            "workspace.notification.acknowledge",
            { id: mine.id },
          ),
          "NOT_FOUND",
        );
        assert.equal(
          (await other.platform.runtime.execute(
            "workspace.notification.list",
            {},
            outsider.principal,
          ) as { rows: unknown[] }).rows.length,
          1,
        );
      } finally {
        await other.close();
      }
    } finally {
      await f.close();
    }
  },
);

test(
  "messaging mentions and direct messages create one unified notification per recipient",
  skipWithoutDatabase(),
  async () => {
    const f = await fixture();
    try {
      const asOwner = call(f.platform, f.owner.principal);
      const channel = ChannelRecord.parse(
        await asOwner("messaging.channel.create", {
          name: "launch-room",
          visibility: "private",
        }),
      );
      await asOwner("messaging.channel.share", {
        channelId: channel.id,
        userId: f.editor.userId,
        add: true,
        expectedVersion: channel.version,
      });
      const key = randomUUID();
      const sent = MessageRecord.parse(
        await asOwner(
          "messaging.message.send",
          {
            channelId: channel.id,
            body: "Private launch details that stay in Messaging",
            mentionIds: [f.editor.userId, f.owner.userId],
          },
          key,
        ),
      );
      // A retried send replays its receipt and creates nothing new.
      await asOwner(
        "messaging.message.send",
        {
          channelId: channel.id,
          body: "Private launch details that stay in Messaging",
          mentionIds: [f.editor.userId, f.owner.userId],
        },
        key,
      );
      const [mention, ...rest] = (await f.list(f.editor.principal)).rows;
      assert.equal(rest.length, 0);
      assert.equal(mention?.source, "messaging");
      assert.equal(mention?.kind, "mention");
      assert.equal(mention?.title, "Ada Owner mentioned you in #launch-room");
      assert.equal(mention?.summary, null);
      assert.deepEqual(mention?.record, {
        module: "messaging",
        type: "message",
        id: sent.id,
      });
      // The sender and non-participants receive nothing.
      assert.equal((await f.list(f.owner.principal)).rows.length, 0);
      assert.equal((await f.list(f.viewer.principal)).rows.length, 0);

      // Acknowledging in the unified inbox clears the mention.
      await call(f.platform, f.editor.principal)(
        "workspace.notification.acknowledge",
        { id: mention!.id },
      );
      assert.equal((await f.list(f.editor.principal)).rows.length, 0);

      // Direct messages: one for the peer, and acknowledging resolves it.
      const direct = ChannelRecord.parse(
        await call(f.platform, f.editor.principal)("messaging.direct.open", {
          userId: f.viewer.userId,
        }),
      );
      const owner2 = await f.member("editor", "Mary Editor");
      await call(f.platform, f.editor.principal)("messaging.message.send", {
        channelId: direct.id,
        body: "A quick direct note",
      });
      const [dm] = (await f.list(f.viewer.principal)).rows;
      assert.equal(dm?.kind, "direct");
      assert.equal(dm?.title, "Grace Editor sent you a direct message");
      assert.equal((await f.list(owner2.principal)).rows.length, 0);
      await call(f.platform, f.viewer.principal)(
        "workspace.notification.acknowledge",
        { id: dm!.id },
      );
      assert.equal((await f.list(f.viewer.principal)).rows.length, 0);

      // Mark all read in the conversation resolves its notifications.
      await call(f.platform, f.editor.principal)("messaging.message.send", {
        channelId: direct.id,
        body: "Another note",
      });
      assert.equal((await f.count(f.viewer.principal)).unread, 1);
      const latest = ChannelRecord.parse(
        await call(f.platform, f.viewer.principal)("messaging.channel.get", {
          channelId: direct.id,
        }),
      );
      await call(f.platform, f.viewer.principal)("messaging.channel.read", {
        channelId: direct.id,
        sequence: latest.lastSequence,
      });
      assert.equal((await f.count(f.viewer.principal)).unread, 0);

      // Deleting a message resolves every recipient's notification.
      const second = MessageRecord.parse(
        await asOwner("messaging.message.send", {
          channelId: channel.id,
          body: "Second mention",
          mentionIds: [f.editor.userId],
        }),
      );
      assert.equal((await f.count(f.editor.principal)).unread, 1);
      await asOwner("messaging.message.delete", {
        channelId: channel.id,
        id: second.id,
        expectedVersion: second.version,
      });
      assert.equal((await f.count(f.editor.principal)).unread, 0);
    } finally {
      await f.close();
    }
  },
);

test(
  "a notification grants no access: losing channel access keeps the title but the deep link is refused",
  skipWithoutDatabase(),
  async () => {
    const f = await fixture();
    try {
      const asOwner = call(f.platform, f.owner.principal);
      let channel = ChannelRecord.parse(
        await asOwner("messaging.channel.create", {
          name: "quiet-room",
          visibility: "private",
        }),
      );
      channel = ChannelRecord.parse(
        await asOwner("messaging.channel.share", {
          channelId: channel.id,
          userId: f.editor.userId,
          add: true,
          expectedVersion: channel.version,
        }),
      );
      const sent = MessageRecord.parse(
        await asOwner("messaging.message.send", {
          channelId: channel.id,
          body: "Only for participants",
          mentionIds: [f.editor.userId],
        }),
      );
      await asOwner("messaging.channel.share", {
        channelId: channel.id,
        userId: f.editor.userId,
        add: false,
        expectedVersion: channel.version,
      });
      const [row] = (await f.list(f.editor.principal)).rows;
      assert.equal(row?.title, "Ada Owner mentioned you in #quiet-room");
      assert.ok(!JSON.stringify(row).includes("Only for participants"));
      await expectActionError(
        call(f.platform, f.editor.principal)("messaging.message.resolve", {
          id: row!.record.id,
        }),
        "NOT_FOUND",
      );
      assert.equal(row!.record.id, sent.id);
    } finally {
      await f.close();
    }
  },
);

test(
  "critical Ops alerts notify owners once per firing",
  skipWithoutDatabase(),
  async () => {
    const f = await fixture();
    try {
      const second = await f.member("owner", "Second Owner");
      await call(f.platform, f.owner.principal)("ops.source.create", {
        key: "production",
        name: "Production monitoring",
      });
      const service = servicePrincipal(
        f.organizationId,
        ["ops:ingest", "support:write"],
        "ops.alerts",
      );
      const ingest = (fields: object) =>
        f.platform.runtime.execute(
          "ops.alert.ingest",
          {
            sourceKey: "production",
            alert: {
              version: 1,
              name: "HighErrorRate",
              fingerprint: "api:error-rate",
              severity: "critical",
              status: "firing",
              title: "Error rate above threshold",
              text: "Sender text that stays in Ops",
              labels: {},
              url: "https://monitoring.example.test/alerts/1",
              timestamp: "2026-10-31T08:00:00Z",
              ...fields,
            },
          },
          service,
          randomUUID(),
        );
      await ingest({});
      await ingest({ timestamp: "2026-10-31T08:01:00Z" });
      for (const person of [f.owner, second]) {
        const rows = (await f.list(person.principal)).rows;
        assert.equal(rows.length, 1);
        assert.equal(rows[0]?.title, "A critical alert is firing");
        assert.equal(rows[0]?.summary, "Error rate above threshold");
        assert.ok(!JSON.stringify(rows).includes("Sender text"));
      }
      assert.equal((await f.list(f.editor.principal)).rows.length, 0);
      await ingest({ status: "resolved", timestamp: "2026-10-31T08:02:00Z" });
      await ingest({ timestamp: "2026-10-31T08:03:00Z" });
      assert.deepEqual(
        (await f.list(f.owner.principal)).rows.map((r) => r.title),
        ["A critical alert fired again", "A critical alert is firing"],
      );
      await ingest({
        fingerprint: "api:latency",
        severity: "warning",
        timestamp: "2026-10-31T08:04:00Z",
      });
      assert.equal((await f.list(f.owner.principal)).rows.length, 2);
    } finally {
      await f.close();
    }
  },
);

test(
  "calendar reminders notify the organizer and attendees who have not declined, once per occurrence",
  skipWithoutDatabase(),
  async () => {
    const f = await fixture();
    try {
      const outsider = await f.member("editor", "Outside Editor");
      const asOwner = call(f.platform, f.owner.principal);
      const { teamCalendarId } = EnsuredCalendars.parse(
        await asOwner("calendar.calendar.ensure", {}),
      );
      const day = new Date(Date.now() + 2 * 86_400_000)
        .toISOString()
        .slice(0, 10);
      const start = Date.parse(`${day}T15:00:00Z`);
      const created = EventResult.parse(
        await asOwner("calendar.event.create", {
          calendarId: teamCalendarId,
          title: "Fictional delivery review",
          description: "Private agenda that stays in Calendar",
          timeZone: "UTC",
          start: { date: day, time: "15:00" },
          end: { date: day, time: "16:00" },
          attendees: { members: [f.editor.userId, f.viewer.userId] },
          reminderMinutes: 30,
        }),
      );
      await call(f.platform, f.editor.principal)("calendar.attendance.respond", {
        eventId: created.id,
        response: "declined",
        expectedVersion: 1,
      });
      // The scheduled job runs this as a service once a minute; tests fix the time.
      const sweep = async (at: number) =>
        (await f.platform.runtime.execute(
          "calendar.reminder.deliver",
          { at: new Date(at).toISOString() },
          servicePrincipal(f.organizationId, ["calendar:remind"]),
          randomUUID(),
        )) as { due: number; created: number };

      assert.deepEqual(await sweep(start - 31 * 60_000), { due: 0, created: 0 });
      assert.deepEqual(await sweep(start - 30 * 60_000), { due: 1, created: 2 });
      // Later ticks before the end find it due again but create nothing new.
      assert.deepEqual(await sweep(start + 10 * 60_000), { due: 1, created: 0 });
      assert.deepEqual(await sweep(start + 61 * 60_000), { due: 0, created: 0 });

      for (const person of [f.owner, f.viewer]) {
        const rows = (await f.list(person.principal)).rows;
        assert.equal(rows.length, 1);
        assert.equal(rows[0]?.source, "calendar");
        assert.equal(rows[0]?.kind, "reminder");
        assert.equal(rows[0]?.title, "Reminder: Fictional delivery review");
        assert.match(rows[0]?.summary ?? "", /15:00 \(UTC\)$/);
        assert.deepEqual(rows[0]?.record, {
          module: "calendar",
          type: "event",
          id: created.id,
        });
        assert.ok(!JSON.stringify(rows).includes("Private agenda"));
      }
      // Declined attendees and other calendar readers get nothing.
      assert.equal((await f.list(f.editor.principal)).rows.length, 0);
      assert.equal((await f.list(outsider.principal)).rows.length, 0);

      // A recurring event reminds once per occurrence, keyed by its date.
      const daily = EventResult.parse(
        await call(f.platform, outsider.principal)("calendar.event.create", {
          calendarId: teamCalendarId,
          title: "Fictional stand-up",
          timeZone: "UTC",
          start: { date: day, time: "09:00" },
          end: { date: day, time: "09:15" },
          recurrence: { frequency: "daily", until: null },
          reminderMinutes: 5,
        }),
      );
      const nine = Date.parse(`${day}T09:00:00Z`);
      await sweep(nine - 5 * 60_000);
      await sweep(nine + 86_400_000 - 60_000);
      const standups = (await f.list(outsider.principal)).rows;
      assert.deepEqual(
        standups.map((r) => r.record.id).sort(),
        [
          `${daily.id}@${day}`,
          `${daily.id}@${new Date(nine + 86_400_000).toISOString().slice(0, 10)}`,
        ].sort(),
      );

      // Only a service principal holding calendar:remind may sweep.
      await expectActionError(
        asOwner("calendar.reminder.deliver", {}),
        "FORBIDDEN",
        /calendar:remind/,
      );
      await expectActionError(
        call(f.platform, {
          ...f.owner.principal,
          permissions: [...f.owner.principal.permissions, "calendar:remind"],
        })("calendar.reminder.deliver", {}),
        "FORBIDDEN",
      );
      assert.ok(
        f.platform.jobs
          .list()
          .some((job) => job.action === "calendar.reminder.deliver"),
      );
    } finally {
      await f.close();
    }
  },
);

test(
  "document comment mentions notify readers once, without the comment text",
  skipWithoutDatabase(),
  async () => {
    const f = await fixture();
    try {
      const asOwner = call(f.platform, f.owner.principal);
      const asEditor = call(f.platform, f.editor.principal);
      let space = DocumentSpace.parse(
        await asOwner("documents.space.create", {
          name: "Fictional launch",
          visibility: "private",
        }),
      );
      space = DocumentSpace.parse(
        await asOwner("documents.space.share", {
          id: space.id,
          userId: f.editor.userId,
          role: "editor",
          expectedVersion: space.version,
        }),
      );
      const doc = DocumentRecord.parse(
        await asOwner("documents.document.create", {
          spaceId: space.id,
          title: "Launch runbook",
          body: "Body",
        }),
      );
      const comment = (body: string, extra: object = {}) =>
        asOwner("documents.comment.create", {
          documentId: doc.id,
          body,
          mentionIds: [f.editor.userId],
          ...extra,
        }).then((v) => DocumentCommentResult.parse(v));
      // Mentions never reach people who cannot read the page.
      await expectActionError(
        asOwner("documents.comment.create", {
          documentId: doc.id,
          body: "Hidden",
          mentionIds: [f.viewer.userId],
        }),
        "INVALID_INPUT",
      );
      const first = await comment("Private comment text for the runbook");
      const [row, ...rest] = (await f.list(f.editor.principal)).rows;
      assert.equal(rest.length, 0);
      assert.equal(row?.source, "documents");
      assert.equal(row?.kind, "comment-mention");
      assert.equal(row?.title, "Ada Owner mentioned you in a comment");
      assert.equal(row?.summary, "Launch runbook");
      assert.deepEqual(row?.record, {
        module: "documents",
        type: "document",
        id: doc.id,
      });
      assert.ok(!JSON.stringify(row).includes("Private comment text"));
      assert.equal((await f.list(f.owner.principal)).rows.length, 0);
      assert.equal((await f.list(f.viewer.principal)).rows.length, 0);

      await asEditor("workspace.notification.acknowledge", { id: row!.id });
      assert.equal((await f.count(f.editor.principal)).unread, 0);

      // A second comment mention notifies again and can be acknowledged.
      await comment("Second mention", {
        threadId: first.thread.id,
      });
      const [secondRow] = (await f.list(f.editor.principal)).rows;
      assert.equal((await f.count(f.editor.principal)).unread, 1);
      await asEditor("workspace.notification.acknowledge", { id: secondRow!.id });
      assert.equal((await f.count(f.editor.principal)).unread, 0);

      // Deleting the comment resolves it too; resolving a thread does not.
      const third = await comment("Third mention");
      assert.equal((await f.count(f.editor.principal)).unread, 1);
      await asOwner("documents.comment.delete", {
        id: third.comment.id,
        expectedVersion: third.comment.version,
      });
      assert.equal((await f.count(f.editor.principal)).unread, 0);
      const fourth = await comment("Fourth mention");
      await asOwner("documents.thread.resolve", {
        id: fourth.thread.id,
        resolved: true,
        expectedVersion: fourth.thread.version,
      });
      assert.equal((await f.count(f.editor.principal)).unread, 1);
    } finally {
      await f.close();
    }
  },
);

test(
  "support assignments and SLA breaches notify the assignee once",
  skipWithoutDatabase(),
  async () => {
    const f = await fixture();
    try {
      const asOwner = call(f.platform, f.owner.principal);
      const ticket = TicketRecord.parse(
        await asOwner("support.ticket.create", {
          subject: "Fictional export question",
          assigneeId: f.editor.userId,
        }),
      );
      const [assigned] = (await f.list(f.editor.principal)).rows;
      assert.equal(assigned?.source, "support");
      assert.equal(assigned?.kind, "assigned");
      assert.equal(assigned?.summary, "Fictional export question");
      assert.deepEqual(assigned?.record, {
        module: "support",
        type: "ticket",
        id: ticket.id,
      });
      // Reassignment notifies the new assignee; other edits notify nobody.
      const edit = (t: typeof ticket, changes: object) => ({
        id: t.id,
        expectedVersion: t.version,
        subject: t.subject,
        description: t.description,
        companyId: t.companyId,
        projectId: t.projectId,
        status: t.status,
        priority: t.priority,
        queue: t.queue,
        assigneeId: t.assigneeId,
        ...changes,
      });
      let current = TicketRecord.parse(
        await asOwner("support.ticket.update", edit(ticket, { priority: "high" })),
      );
      assert.equal((await f.list(f.editor.principal)).rows.length, 1);
      current = TicketRecord.parse(
        await asOwner(
          "support.ticket.update",
          edit(current, { assigneeId: f.viewer.userId }),
        ),
      );
      assert.equal((await f.list(f.viewer.principal)).rows.length, 1);
      // Taking a ticket yourself is not news to you.
      await asOwner(
        "support.ticket.update",
        edit(current, { assigneeId: f.owner.userId }),
      );
      assert.equal((await f.list(f.owner.principal)).rows.length, 0);

      const unassigned = TicketRecord.parse(
        await asOwner("support.ticket.create", { subject: "Nobody owns this" }),
      );
      await f.platform.db.execute(
        sql`update support_tickets set first_response_due_at = ${new Date(Date.now() - 300_000).toISOString()}, resolution_due_at = ${new Date(Date.now() - 60_000).toISOString()} where organization_id = ${f.organizationId}`,
      );
      const sweep = call(
        f.platform,
        servicePrincipal(f.organizationId, ["support:sla"]),
      );
      await sweep("support.sla.sweep", {});
      await sweep("support.sla.sweep", {});
      const breaches = (await f.list(f.owner.principal)).rows;
      assert.deepEqual(breaches.map((r) => r.title).sort(), [
        "A ticket missed its first-response target",
        "A ticket missed its resolution target",
      ]);
      assert.ok(breaches.every((r) => r.kind === "sla-breach"));
      assert.ok(!breaches.some((r) => r.record.id === unassigned.id));
    } finally {
      await f.close();
    }
  },
);
