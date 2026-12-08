import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { and, eq, like, sql } from "drizzle-orm";
import { setMembership } from "@owneverything/core/auth/admin";
import { z } from "zod";
import {
  AttendanceResult,
  CalendarExport,
  CalendarFeed,
  CalendarList,
  CalendarSharing,
  CompanyRecord,
  DealRecord,
  DocumentRecord,
  DocumentSpace,
  EnsuredCalendars,
  EventRangeResult,
  EventRecord,
  EventResult,
  IssuedCalendarFeed,
  ProjectRecord,
  TicketRecord,
} from "@owneverything/contracts";
import { actionReceipts, coreSchema, type Principal } from "@owneverything/core";
import { corePlugins } from "@owneverything/host/server";
import { createCalendarServerPlugin } from "@owneverything/mod-calendar/server";
import { createCalendarFeedHandler } from "@owneverything/mod-calendar/feed";
import { serverPlugin as crm } from "@owneverything/mod-crm/server";
import { serverPlugin as projects } from "@owneverything/mod-projects/server";
import { serverPlugin as support } from "@owneverything/mod-support/server";
import { serverPlugin as documents } from "@owneverything/mod-documents/server";
import {
  call,
  createMember,
  createTestPlatform,
  expectActionError,
  skipWithoutDatabase,
  type Platform,
} from "@owneverything/testing";
import { rolePermissions } from "./role-permissions.ts";

const calendar = createCalendarServerPlugin({ rolePermissions });
const plugins = [...corePlugins, crm, projects, support, documents, calendar];

const event = (calendarId: string, fields: object = {}) => ({
  calendarId,
  title: "Delivery review",
  description: "Agenda in **Markdown**",
  timeZone: "America/Denver",
  start: { date: "2026-11-02", time: "09:00" },
  end: { date: "2026-11-02", time: "10:00" },
  location: "North room",
  ...fields,
});
const tomorrow = () => {
  const day = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  return {
    start: { date: day, time: "15:00" },
    end: { date: day, time: "16:00" },
    timeZone: "UTC",
  };
};

async function fixture(organizationId?: string) {
  const t = await createTestPlatform({
    plugins,
    enableApps: ["calendar", "crm", "support"],
    ...(organizationId ? { organizationId } : {}),
  });
  const person = (role: "owner" | "editor" | "viewer", name: string) =>
    createMember(t.platform, t.organizationId, role, { name, rolePermissions });
  const owner = await person("owner", "Avery Owner");
  const alex = await person("editor", "Alex Editor");
  const blair = await person("editor", "Blair Editor");
  const viewer = await person("viewer", "Casey Viewer");
  const as = (who: { principal: Principal }) => call(t.platform, who.principal);
  const ensure = async (who: { principal: Principal }) =>
    EnsuredCalendars.parse(await as(who)("calendar.calendar.ensure", {}));
  const list = async (who: { principal: Principal }) =>
    CalendarList.parse(await as(who)("calendar.calendar.list", {}));
  const get = async (who: { principal: Principal }, id: string) =>
    EventRecord.parse(await as(who)("calendar.event.get", { id }));
  const range = async (
    who: { principal: Principal },
    from: string,
    to: string,
    extra: object = {},
  ) =>
    EventRangeResult.parse(
      await as(who)("calendar.event.range", { from, to, ...extra }),
    );
  const create = async (who: { principal: Principal }, input: object) =>
    EventResult.parse(await as(who)("calendar.event.create", input));
  return { ...t, owner, alex, blair, viewer, as, ensure, list, get, range, create };
}

async function removeMember(platform: Platform, organizationId: string, userId: string) {
  await platform.db
    .delete(coreSchema.memberships)
    .where(
      and(
        eq(coreSchema.memberships.organizationId, organizationId),
        eq(coreSchema.memberships.userId, userId),
      ),
    );
}

async function outbox(platform: Platform, organizationId: string, type: string) {
  return platform.db
    .select()
    .from(coreSchema.outbox)
    .where(
      and(
        eq(coreSchema.outbox.organizationId, organizationId),
        eq(coreSchema.outbox.type, type),
      ),
    );
}

test(
  "team calendars are shared, personal calendars are private until their owner grants access",
  skipWithoutDatabase(),
  async () => {
    const f = await fixture();
    try {
      await expectActionError(f.as(f.viewer)("calendar.calendar.ensure", {}), "FORBIDDEN");
      const alex = await f.ensure(f.alex);
      const again = await f.ensure(f.alex);
      assert.deepEqual(again, alex);
      const mine = await f.ensure(f.owner);
      assert.equal(mine.teamCalendarId, alex.teamCalendarId);

      const viewerList = await f.list(f.viewer);
      assert.deepEqual(viewerList.calendars.map((c) => [c.kind, c.access]), [["team", "view"]]);
      assert.equal(viewerList.hasPersonalCalendar, false);
      const ownerList = await f.list(f.owner);
      assert.deepEqual(
        ownerList.calendars.map((c) => c.id),
        [alex.teamCalendarId, mine.personalCalendarId],
        "workspace ownership confers no access to other personal calendars",
      );

      const created = await f.create(f.alex, event(alex.personalCalendarId));
      await expectActionError(f.as(f.owner)("calendar.event.get", { id: created.id }), "NOT_FOUND");
      await expectActionError(f.as(f.blair)("calendar.event.get", { id: created.id }), "NOT_FOUND");
      assert.equal(
        (await f.range(f.owner, "2026-11-01T00:00:00Z", "2026-11-08T00:00:00Z")).occurrences.length,
        0,
      );
      await expectActionError(
        f.as(f.blair)("calendar.event.create", event(alex.personalCalendarId)),
        "NOT_FOUND",
      );
      await expectActionError(
        f.as(f.owner)("calendar.calendar.share", {
          id: alex.personalCalendarId,
          expectedVersion: 1,
          visibility: "workspace",
          grants: [],
        }),
        "NOT_FOUND",
      );
      await expectActionError(
        f.as(f.alex)("calendar.calendar.share", {
          id: alex.teamCalendarId,
          expectedVersion: 1,
          visibility: "workspace",
          grants: [],
        }),
        "FORBIDDEN",
      );

      // A view grant reads; an edit grant writes; a viewer role never writes through a grant.
      await f.as(f.alex)("calendar.calendar.share", {
        id: alex.personalCalendarId,
        expectedVersion: 1,
        visibility: "private",
        grants: [
          { userId: f.blair.userId, access: "view" },
          { userId: f.viewer.userId, access: "edit" },
        ],
      });
      await expectActionError(
        f.as(f.alex)("calendar.calendar.share", {
          id: alex.personalCalendarId,
          expectedVersion: 1,
          visibility: "private",
          grants: [],
        }),
        "CONFLICT",
      );
      assert.equal((await f.get(f.blair, created.id)).canEdit, false);
      await expectActionError(
        f.as(f.blair)("calendar.event.create", event(alex.personalCalendarId)),
        "FORBIDDEN",
      );
      const viewerShared = (await f.list(f.viewer)).calendars.find(
        (c) => c.id === alex.personalCalendarId,
      );
      assert.equal(viewerShared?.access, "view");
      await f.as(f.alex)("calendar.calendar.share", {
        id: alex.personalCalendarId,
        expectedVersion: 2,
        visibility: "private",
        grants: [{ userId: f.blair.userId, access: "edit" }],
      });
      const byBlair = await f.create(f.blair, event(alex.personalCalendarId, { title: "Blair's" }));
      assert.equal((await f.get(f.blair, byBlair.id)).canEdit, true);
      await expectActionError(f.as(f.viewer)("calendar.event.get", { id: created.id }), "NOT_FOUND");
      const sharing = CalendarSharing.parse(
        await f.as(f.alex)("calendar.calendar.sharing", { id: alex.personalCalendarId }),
      );
      assert.deepEqual(sharing.grants.map((g) => [g.name, g.access]), [["Blair Editor", "edit"]]);
      await expectActionError(
        f.as(f.blair)("calendar.calendar.sharing", { id: alex.personalCalendarId }),
        "FORBIDDEN",
      );

      // Workspace visibility lets everyone read, without write.
      await f.as(f.alex)("calendar.calendar.share", {
        id: alex.personalCalendarId,
        expectedVersion: 3,
        visibility: "workspace",
        grants: [],
      });
      assert.equal((await f.get(f.owner, created.id)).canEdit, false);
      // Blair created an event there; creators keep editing while they can read the calendar.
      assert.equal((await f.get(f.blair, byBlair.id)).canEdit, true);
      await expectActionError(
        f.as(f.blair)("calendar.event.create", event(alex.personalCalendarId)),
        "FORBIDDEN",
      );

      // Removed members lose access immediately; retained rows confer nothing.
      await removeMember(f.platform, f.organizationId, f.blair.userId);
      await expectActionError(f.as(f.blair)("calendar.calendar.list", {}), "FORBIDDEN");
      await expectActionError(f.as(f.blair)("calendar.event.get", { id: byBlair.id }), "FORBIDDEN");

      await expectActionError(
        f.as(f.alex)("calendar.calendar.update", {
          id: alex.teamCalendarId,
          expectedVersion: 1,
          name: "Renamed",
          color: "rose",
        }),
        "FORBIDDEN",
      );
      await f.as(f.owner)("calendar.calendar.update", {
        id: alex.teamCalendarId,
        expectedVersion: 1,
        name: "Company calendar",
        color: "rose",
      });
      const changes = await outbox(f.platform, f.organizationId, "calendar.calendar.changed");
      assert.ok(changes.length >= 4);
      for (const row of changes)
        assert.deepEqual(Object.keys(row.payload as object).sort(), ["change", "id", "version"]);
    } finally {
      await f.close();
    }
  },
);

test(
  "event writes use expected versions, retry receipts and metadata-only events",
  skipWithoutDatabase(),
  async () => {
    const f = await fixture();
    try {
      const { teamCalendarId } = await f.ensure(f.alex);
      const key = randomUUID();
      const input = event(teamCalendarId, { reminderMinutes: 15 });
      const created = EventResult.parse(await f.as(f.alex)("calendar.event.create", input, key));
      assert.deepEqual(
        await f.as(f.alex)("calendar.event.create", input, key),
        created,
        "a retried create returns the original result",
      );
      await expectActionError(
        f.as(f.alex)("calendar.event.create", { ...input, title: "Other" }, key),
        "CONFLICT",
      );
      await expectActionError(
        f.as(f.viewer)("calendar.event.create", input),
        "FORBIDDEN",
      );
      const record = await f.get(f.viewer, created.id);
      assert.equal(record.startAt, "2026-11-02T16:00:00.000Z");
      assert.equal(record.timeZone, "America/Denver");
      assert.equal(record.organizerName, "Alex Editor");
      assert.equal(record.canEdit, false);

      await expectActionError(
        f.as(f.alex)("calendar.event.create", {
          ...input,
          end: { date: "2026-11-02", time: "08:00" },
        }),
        "INVALID_INPUT",
        /end after it starts/,
      );
      await expectActionError(
        f.as(f.alex)("calendar.event.create", {
          ...input,
          recurrence: { frequency: "weekly", weekdays: [2], until: null },
        }),
        "INVALID_INPUT",
        /weekday/,
      );
      await expectActionError(
        f.as(f.alex)("calendar.event.create", {
          ...input,
          allDay: true,
        }),
        "INVALID_INPUT",
        /without times/,
      );
      await assert.rejects(
        f.as(f.alex)("calendar.event.create", { ...input, timeZone: "Mars/Olympus" }),
      );

      const update = { ...input, id: created.id, title: "Delivery review (moved)", expectedVersion: 1 };
      const updated = EventResult.parse(await f.as(f.blair)("calendar.event.update", update));
      assert.equal(updated.version, 2);
      await expectActionError(f.as(f.alex)("calendar.event.update", update), "CONFLICT");
      await expectActionError(
        f.as(f.viewer)("calendar.event.update", { ...update, expectedVersion: 2 }),
        "FORBIDDEN",
      );
      await expectActionError(
        f.as(f.alex)("calendar.event.delete", { id: created.id, expectedVersion: 1 }),
        "CONFLICT",
      );
      await f.as(f.alex)("calendar.event.delete", { id: created.id, expectedVersion: 2 });
      await expectActionError(f.as(f.alex)("calendar.event.get", { id: created.id }), "NOT_FOUND");

      const changes = await outbox(f.platform, f.organizationId, "calendar.event.changed");
      assert.deepEqual(
        changes.map((row) => (row.payload as { change: string }).change).sort(),
        ["created", "deleted", "updated"],
      );
      for (const row of changes) {
        assert.deepEqual(
          Object.keys(row.payload as object).sort(),
          ["calendarId", "change", "id", "recurring", "version"],
        );
        assert.doesNotMatch(JSON.stringify(row), /Delivery review|North room|Markdown/);
      }
    } finally {
      await f.close();
    }
  },
);

test(
  "ranges expand recurrence with cancellations, moved occurrences and until dates",
  skipWithoutDatabase(),
  async () => {
    const f = await fixture();
    try {
      const { teamCalendarId } = await f.ensure(f.alex);
      const standup = await f.create(
        f.alex,
        event(teamCalendarId, {
          title: "Standup",
          start: { date: "2026-10-26", time: "09:00" },
          end: { date: "2026-10-26", time: "09:15" },
          recurrence: { frequency: "weekly", weekdays: [1, 3], until: "2026-11-11" },
        }),
      );
      await f.create(
        f.alex,
        event(teamCalendarId, {
          title: "Offsite",
          allDay: true,
          timeZone: "Pacific/Auckland",
          start: { date: "2026-11-05", time: null },
          end: { date: "2026-11-06", time: null },
        }),
      );
      await f.as(f.alex)("calendar.occurrence.update", {
        eventId: standup.id,
        date: "2026-10-28",
        expectedVersion: 1,
        cancelled: true,
      });
      await expectActionError(
        f.as(f.alex)("calendar.occurrence.update", {
          eventId: standup.id,
          date: "2026-11-04",
          expectedVersion: 1,
          title: "Stale",
        }),
        "CONFLICT",
      );
      await expectActionError(
        f.as(f.alex)("calendar.occurrence.update", {
          eventId: standup.id,
          date: "2026-11-03",
          expectedVersion: 2,
          cancelled: true,
        }),
        "INVALID_INPUT",
        /does not occur/,
      );
      await expectActionError(
        f.as(f.alex)("calendar.occurrence.update", {
          eventId: standup.id,
          date: "2026-11-04",
          expectedVersion: 2,
          start: { date: "2026-12-20", time: "09:00" },
          end: { date: "2026-12-20", time: "09:15" },
        }),
        "INVALID_INPUT",
        /31 days/,
      );
      await f.as(f.alex)("calendar.occurrence.update", {
        eventId: standup.id,
        date: "2026-11-04",
        expectedVersion: 2,
        title: "Standup with design",
        start: { date: "2026-11-05", time: "13:00" },
        end: { date: "2026-11-05", time: "13:30" },
      });
      const result = await f.range(f.viewer, "2026-10-01T00:00:00Z", "2026-11-30T00:00:00Z");
      assert.equal(result.truncated, false);
      const standups = result.occurrences.filter((o) => o.eventId === standup.id);
      assert.deepEqual(
        standups.map((o) => [o.occurrenceDate, o.start, o.title]),
        [
          ["2026-10-26", "2026-10-26T15:00:00.000Z", "Standup"],
          ["2026-11-02", "2026-11-02T16:00:00.000Z", "Standup"],
          ["2026-11-04", "2026-11-05T20:00:00.000Z", "Standup with design"],
          ["2026-11-09", "2026-11-09T16:00:00.000Z", "Standup"],
          ["2026-11-11", "2026-11-11T16:00:00.000Z", "Standup"],
        ],
      );
      assert.equal(standups[2]?.overridden, true);
      const offsite = result.occurrences.find((o) => o.title === "Offsite");
      assert.deepEqual(
        [offsite?.allDay, offsite?.startDate, offsite?.endDate, offsite?.start],
        [true, "2026-11-05", "2026-11-06", "2026-11-04T11:00:00.000Z"],
      );
      const record = await f.get(f.alex, standup.id);
      assert.equal(record.version, 3);
      assert.deepEqual(
        record.overrides.map((o) => [o.date, o.cancelled]),
        [
          ["2026-10-28", true],
          ["2026-11-04", false],
        ],
      );
      await f.as(f.alex)("calendar.occurrence.reset", {
        eventId: standup.id,
        date: "2026-10-28",
        expectedVersion: 3,
      });
      const restored = await f.range(f.alex, "2026-10-28T00:00:00Z", "2026-10-29T00:00:00Z");
      assert.deepEqual(restored.occurrences.map((o) => o.occurrenceDate), ["2026-10-28"]);
      await expectActionError(
        f.as(f.alex)("calendar.occurrence.reset", {
          eventId: standup.id,
          date: "2026-10-28",
          expectedVersion: 4,
        }),
        "NOT_FOUND",
      );
      await expectActionError(
        f.as(f.alex)("calendar.event.range", {
          from: "2026-01-01T00:00:00Z",
          to: "2026-06-01T00:00:00Z",
        }),
        "INVALID_INPUT",
        /62 days/,
      );
      const team = await f.range(f.alex, "2026-10-01T00:00:00Z", "2026-11-30T00:00:00Z", {
        calendarIds: [randomUUID()],
      });
      assert.equal(team.occurrences.length, 0, "a filter never widens access");
    } finally {
      await f.close();
    }
  },
);

test(
  "invited members read and answer only their own attendance",
  skipWithoutDatabase(),
  async () => {
    const f = await fixture();
    try {
      const { personalCalendarId } = await f.ensure(f.alex);
      const company = CompanyRecord.parse(
        await f.as(f.owner)("crm.company.create", { name: "Fictional Harbor Studio" }),
      );
      const contact = z
        .object({ id: z.uuid() })
        .parse(
          await f.as(f.owner)("crm.contact.create", {
            displayName: "Morgan Client",
            companyId: company.id,
          }),
        );
      await expectActionError(
        f.as(f.alex)("calendar.event.create", {
          ...event(personalCalendarId),
          attendees: { members: [], contacts: [randomUUID()] },
        }),
        "INVALID_INPUT",
        /contact/,
      );
      await expectActionError(
        f.as(f.alex)("calendar.event.create", {
          ...event(personalCalendarId),
          attendees: { members: [randomUUID()], contacts: [] },
        }),
        "INVALID_INPUT",
        /current workspace members/,
      );
      const input = {
        ...event(personalCalendarId),
        attendees: {
          members: [f.blair.userId, f.viewer.userId],
          contacts: [contact.id],
        },
      };
      const created = await f.create(f.alex, input);
      const seen = await f.get(f.blair, created.id);
      assert.equal(seen.calendarName, null, "attending grants the event, not the calendar");
      assert.deepEqual(seen.myAttendance, { response: "needs_action", version: 1 });
      assert.deepEqual(
        seen.attendees.filter((a) => a.kind === "contact").map((a) => [a.name, a.response]),
        [["Morgan Client", null]],
      );
      assert.deepEqual(
        seen.attendees
          .filter((a) => a.kind === "member")
          .map((a) => [a.name, a.response])
          .sort(),
        [
          ["Blair Editor", "needs_action"],
          ["Casey Viewer", "needs_action"],
        ],
      );
      const invited = await f.range(f.blair, "2026-11-01T00:00:00Z", "2026-11-08T00:00:00Z");
      assert.deepEqual(
        invited.occurrences.map((o) => [o.eventId, o.invitation, o.myResponse]),
        [[created.id, true, "needs_action"]],
      );
      assert.equal(
        (
          await f.range(f.blair, "2026-11-01T00:00:00Z", "2026-11-08T00:00:00Z", {
            includeInvitations: false,
          })
        ).occurrences.length,
        0,
      );
      await expectActionError(
        f.as(f.blair)("calendar.event.update", { ...input, id: created.id, expectedVersion: 1 }),
        "NOT_FOUND",
      );
      const accepted = AttendanceResult.parse(
        await f.as(f.blair)("calendar.attendance.respond", {
          eventId: created.id,
          response: "accepted",
          expectedVersion: 1,
        }),
      );
      assert.deepEqual(accepted, { eventId: created.id, response: "accepted", version: 2 });
      await expectActionError(
        f.as(f.blair)("calendar.attendance.respond", {
          eventId: created.id,
          response: "declined",
          expectedVersion: 1,
        }),
        "CONFLICT",
      );
      // Viewers answer their own invitations: responding is not editing the event.
      await f.as(f.viewer)("calendar.attendance.respond", {
        eventId: created.id,
        response: "tentative",
        expectedVersion: 1,
      });
      // The organizer is not an attendee and cannot answer for anyone.
      await expectActionError(
        f.as(f.alex)("calendar.attendance.respond", {
          eventId: created.id,
          response: "accepted",
          expectedVersion: 1,
        }),
        "FORBIDDEN",
      );
      await expectActionError(
        f.as(f.owner)("calendar.attendance.respond", {
          eventId: created.id,
          response: "accepted",
          expectedVersion: 1,
        }),
        "NOT_FOUND",
      );
      const record = await f.get(f.alex, created.id);
      assert.deepEqual(
        record.attendees
          .filter((a) => a.kind === "member")
          .map((a) => [a.id, a.response])
          .sort(),
        [
          [f.blair.userId, "accepted"],
          [f.viewer.userId, "tentative"],
        ].sort(),
      );
      const events = await outbox(f.platform, f.organizationId, "calendar.attendance.changed");
      assert.equal(events.length, 2);
      for (const row of events)
        assert.deepEqual(
          Object.keys(row.payload as object).sort(),
          ["calendarId", "eventId", "memberId", "response", "version"],
        );

      // Removing an attendee keeps other responses and ends the removed member's access.
      await f.as(f.alex)("calendar.event.update", {
        ...input,
        attendees: { members: [f.blair.userId], contacts: [contact.id] },
        id: created.id,
        expectedVersion: 1,
      });
      assert.equal((await f.get(f.blair, created.id)).myAttendance?.response, "accepted");
      await expectActionError(f.as(f.viewer)("calendar.event.get", { id: created.id }), "NOT_FOUND");
    } finally {
      await f.close();
    }
  },
);

test(
  "subscription tokens are shown once, stored as hashes and serve one calendar until revoked",
  skipWithoutDatabase(),
  async () => {
    const f = await fixture();
    try {
      const { teamCalendarId, personalCalendarId } = await f.ensure(f.alex);
      await f.create(f.alex, event(personalCalendarId, { title: "Private planning", ...tomorrow() }));
      await f.create(f.alex, event(teamCalendarId, { title: "Team gathering", ...tomorrow() }));
      const { personalCalendarId: blairCalendar } = await f.ensure(f.blair);
      await f.create(f.blair, {
        ...event(blairCalendar, { title: "Invitation elsewhere", ...tomorrow() }),
        attendees: { members: [f.alex.userId], contacts: [] },
      });

      const key = randomUUID();
      const issued = IssuedCalendarFeed.parse(
        await f.as(f.alex)("calendar.feed.issue", { calendarId: personalCalendarId }, key),
      );
      const token = issued.token!;
      assert.match(token, /^oe_cal_/);
      const replay = IssuedCalendarFeed.parse(
        await f.as(f.alex)("calendar.feed.issue", { calendarId: personalCalendarId }, key),
      );
      assert.equal(replay.token, undefined, "a replayed receipt never returns the token");
      await expectActionError(
        f.as(f.alex)("calendar.feed.issue", { calendarId: personalCalendarId }),
        "CONFLICT",
      );
      await expectActionError(
        f.as(f.owner)("calendar.feed.issue", { calendarId: blairCalendar }),
        "NOT_FOUND",
      );
      const receipts = await f.platform.db
        .select()
        .from(actionReceipts)
        .where(
          and(
            eq(actionReceipts.organizationId, f.organizationId),
            like(actionReceipts.action, "calendar.feed.%"),
          ),
        );
      assert.ok(receipts.length >= 1);
      assert.doesNotMatch(JSON.stringify(receipts), new RegExp(token));
      const stored = await f.platform.db.execute<{ token_hash: string | null }>(
        sql`select token_hash from calendar_feeds where organization_id = ${f.organizationId} order by version`,
      );
      assert.deepEqual(
        [...stored].map((r) => r.token_hash),
        [createHash("sha256").update(token).digest("hex")],
      );
      assert.doesNotMatch(JSON.stringify(await outbox(f.platform, f.organizationId, "calendar.feed.changed")), /oe_cal_|[a-f0-9]{64}/);

      const handler = createCalendarFeedHandler(f.platform.runtime, {
        organizationId: f.organizationId,
      });
      const fetchFeed = (value: string, init: RequestInit = {}) =>
        handler(new Request(`http://local/api/calendar/feeds/${value}`, init), value);
      const ok = await fetchFeed(`${token}.ics`);
      assert.equal(ok.status, 200);
      assert.match(ok.headers.get("content-type") ?? "", /^text\/calendar/);
      const body = await ok.text();
      assert.match(body, /SUMMARY:Private planning/);
      assert.doesNotMatch(body, /Team gathering|Invitation elsewhere/);
      for (const bad of ["nope", "oe_cal_" + "A".repeat(43), token.slice(0, -1) + "x"])
        assert.equal((await fetchFeed(bad)).status, 404);
      assert.equal((await fetchFeed(token, { method: "POST", body: "x" })).status, 404);
      const otherWorkspace = createCalendarFeedHandler(f.platform.runtime, {
        organizationId: randomUUID(),
      });
      assert.equal(
        (await otherWorkspace(new Request("http://local/"), token)).status,
        404,
        "the host-bound workspace, not the token, selects the tenant",
      );
      await expectActionError(
        f.as(f.alex)("calendar.feed.read", { token }),
        "FORBIDDEN",
      );

      const rotated = IssuedCalendarFeed.parse(
        await f.as(f.alex)("calendar.feed.rotate", {
          calendarId: personalCalendarId,
          expectedVersion: 1,
        }),
      );
      assert.equal(rotated.version, 2);
      assert.equal((await fetchFeed(token)).status, 404);
      assert.equal((await fetchFeed(rotated.token!)).status, 200);
      const feeds = z
        .array(CalendarFeed)
        .parse(await f.as(f.alex)("calendar.feed.list", {}));
      assert.deepEqual(feeds.map((feed) => [feed.version, feed.status]), [[2, "active"]]);

      // Losing membership disables the link without revoking it.
      await removeMember(f.platform, f.organizationId, f.alex.userId);
      assert.equal((await fetchFeed(rotated.token!)).status, 404);
      await setMembership(f.platform.db, f.organizationId, f.alex.userId, "editor");
      assert.equal((await fetchFeed(rotated.token!)).status, 200);

      await expectActionError(
        f.as(f.alex)("calendar.feed.revoke", { calendarId: personalCalendarId, expectedVersion: 1 }),
        "CONFLICT",
      );
      await f.as(f.alex)("calendar.feed.revoke", { calendarId: personalCalendarId, expectedVersion: 2 });
      assert.equal((await fetchFeed(rotated.token!)).status, 404);
      const cleared = await f.platform.db.execute<{ token_hash: string | null }>(
        sql`select token_hash from calendar_feeds where organization_id = ${f.organizationId} order by version`,
      );
      assert.deepEqual([...cleared].map((r) => r.token_hash), [null, null]);

      // A shared calendar's feed stops when the share is withdrawn; requests are rate limited per token.
      await f.as(f.blair)("calendar.calendar.share", {
        id: blairCalendar,
        expectedVersion: 1,
        visibility: "workspace",
        grants: [],
      });
      const shared = IssuedCalendarFeed.parse(
        await f.as(f.alex)("calendar.feed.issue", { calendarId: blairCalendar }),
      );
      let now = Date.now();
      const limited = createCalendarFeedHandler(f.platform.runtime, {
        organizationId: f.organizationId,
        now: () => now,
      });
      const hit = () => limited(new Request("http://local/"), shared.token!);
      for (let n = 0; n < 30; n++) assert.equal((await hit()).status, 200);
      assert.equal((await hit()).status, 404);
      now += 60 * 60 * 1000;
      assert.equal((await hit()).status, 200);
      await f.as(f.blair)("calendar.calendar.share", {
        id: blairCalendar,
        expectedVersion: 2,
        visibility: "private",
        grants: [],
      });
      assert.equal((await hit()).status, 404);

      const exported = CalendarExport.parse(
        await f.as(f.alex)("calendar.calendar.export", { calendarId: teamCalendarId }),
      );
      assert.equal(exported.fileName, "team-calendar.ics");
      assert.match(exported.ics, /SUMMARY:Team gathering/);
      await expectActionError(
        f.as(f.owner)("calendar.calendar.export", { calendarId: personalCalendarId }),
        "NOT_FOUND",
      );
    } finally {
      await f.close();
    }
  },
);

test(
  "calendars, events and feeds are isolated by workspace",
  skipWithoutDatabase(),
  async () => {
    const a = await fixture();
    const b = await fixture();
    try {
      const ours = await a.ensure(a.alex);
      const theirs = await b.ensure(b.alex);
      assert.notEqual(ours.teamCalendarId, theirs.teamCalendarId);
      const created = await a.create(a.alex, event(ours.teamCalendarId));
      await expectActionError(b.as(b.alex)("calendar.event.get", { id: created.id }), "NOT_FOUND");
      await expectActionError(
        b.as(b.alex)("calendar.event.create", event(ours.teamCalendarId)),
        "NOT_FOUND",
      );
      await expectActionError(
        b.as(b.alex)("calendar.feed.issue", { calendarId: ours.teamCalendarId }),
        "NOT_FOUND",
      );
      // A principal for workspace B whose user belongs only to workspace A.
      await expectActionError(
        b.platform.runtime.execute(
          "calendar.event.get",
          { id: created.id },
          { ...a.alex.principal, organizationId: b.organizationId },
        ),
        "FORBIDDEN",
      );
      assert.equal(
        (await b.range(b.alex, "2026-11-01T00:00:00Z", "2026-11-08T00:00:00Z")).occurrences.length,
        0,
      );
    } finally {
      await a.close();
      await b.close();
    }
  },
);

test(
  "links are checked through each module's public read action and show titles to readers",
  skipWithoutDatabase(),
  async () => {
    const f = await fixture();
    try {
      const { teamCalendarId } = await f.ensure(f.alex);
      const project = ProjectRecord.parse(
        await f.as(f.alex)("projects.project.create", { name: "Harbor rollout", tasks: [] }),
      );
      const company = CompanyRecord.parse(
        await f.as(f.alex)("crm.company.create", { name: "Fictional Linden Works" }),
      );
      const deal = DealRecord.parse(
        await f.as(f.alex)("crm.deal.create", {
          name: "Linden renewal",
          companyId: company.id,
          valueMinor: 120000,
          currency: "USD",
        }),
      );
      const ticket = TicketRecord.parse(
        await f.as(f.alex)("support.ticket.create", {
          subject: "Import question",
          description: "Fictional",
        }),
      );
      const space = DocumentSpace.parse(
        await f.as(f.alex)("documents.space.create", { name: "Private notes", visibility: "private" }),
      );
      const doc = DocumentRecord.parse(
        await f.as(f.alex)("documents.document.create", {
          spaceId: space.id,
          title: "Kickoff brief",
          body: "Fictional",
        }),
      );
      const links = [
        { kind: "project", id: project.id },
        { kind: "deal", id: deal.id },
        { kind: "ticket", id: ticket.id },
        { kind: "document", id: doc.id },
      ];
      const created = await f.create(f.alex, event(teamCalendarId, { links }));
      assert.deepEqual(
        (await f.get(f.alex, created.id)).links.map((l) => [l.kind, l.title]),
        [
          ["project", "Harbor rollout"],
          ["deal", "Linden renewal"],
          ["ticket", "Import question"],
          ["document", "Kickoff brief"],
        ],
      );
      // A reader who cannot open the private document sees the reference without its title.
      assert.deepEqual(
        (await f.get(f.blair, created.id)).links.map((l) => [l.kind, l.title]),
        [
          ["project", "Harbor rollout"],
          ["deal", "Linden renewal"],
          ["ticket", "Import question"],
          ["document", null],
        ],
      );
      // Blair cannot add a link to that document, but can edit the event while keeping it.
      await expectActionError(
        f.as(f.blair)("calendar.event.create", event(teamCalendarId, { links: [{ kind: "document", id: doc.id }] })),
        "INVALID_INPUT",
        /document is unavailable/,
      );
      await f.as(f.blair)("calendar.event.update", {
        ...event(teamCalendarId, { links, title: "Renamed by Blair" }),
        id: created.id,
        expectedVersion: 1,
      });
      for (const kind of ["project", "deal", "ticket", "document"])
        await expectActionError(
          f.as(f.alex)("calendar.event.create", event(teamCalendarId, { links: [{ kind, id: randomUUID() }] })),
          "INVALID_INPUT",
          new RegExp(`${kind} is unavailable`),
        );

      const bare = await createTestPlatform({
        plugins: [...corePlugins, createCalendarServerPlugin()],
        enableApps: ["calendar"],
      });
      try {
        const member = await createMember(bare.platform, bare.organizationId, "editor", {
          rolePermissions,
        });
        const ensured = EnsuredCalendars.parse(
          await call(bare.platform, member.principal)("calendar.calendar.ensure", {}),
        );
        await expectActionError(
          call(bare.platform, member.principal)(
            "calendar.event.create",
            event(ensured.teamCalendarId, { links: [{ kind: "project", id: project.id }] }),
          ),
          "INVALID_INPUT",
          /Projects is not enabled/,
        );
      } finally {
        await bare.close();
      }
    } finally {
      await f.close();
    }
  },
);

test(
  "partial-patch updates on calendars, events, and occurrences preserve omitted fields and responses",
  skipWithoutDatabase(),
  async () => {
    const f = await fixture();
    try {
      const { teamCalendarId } = await f.ensure(f.alex);
      // 1. calendar.calendar.update
      await f.as(f.owner)("calendar.calendar.update", {
        id: teamCalendarId,
        expectedVersion: 1,
        name: "Renamed Team",
      });
      let cals = CalendarList.parse(await f.as(f.owner)("calendar.calendar.list", {}));
      const team = cals.calendars.find((c) => c.id === teamCalendarId)!;
      assert.equal(team.name, "Renamed Team");
      assert.equal(team.color, "blue");

      await f.as(f.owner)("calendar.calendar.update", {
        id: teamCalendarId,
        expectedVersion: team.version,
        color: "amber",
      });
      cals = CalendarList.parse(await f.as(f.owner)("calendar.calendar.list", {}));
      assert.equal(cals.calendars.find((c) => c.id === teamCalendarId)?.name, "Renamed Team");
      assert.equal(cals.calendars.find((c) => c.id === teamCalendarId)?.color, "amber");

      // 2. calendar.event.update: preserves fields, attendees & responses, clears reminderMinutes on null
      const project = ProjectRecord.parse(
        await f.as(f.alex)("projects.project.create", { name: "Calendar Proj" }),
      );
      const created = await f.create(
        f.alex,
        event(teamCalendarId, {
          title: "Weekly Sync",
          description: "Keep this agenda",
          location: "Room A",
          reminderMinutes: 15,
          attendees: { members: [f.blair.userId], contacts: [] },
          links: [{ kind: "project", id: project.id }],
          start: { date: "2026-10-26", time: "09:00" },
          end: { date: "2026-10-26", time: "09:30" },
          recurrence: { frequency: "weekly", weekdays: [1], until: "2026-11-30" },
        }),
      );
      await f.as(f.blair)("calendar.attendance.respond", {
        eventId: created.id,
        response: "accepted",
        expectedVersion: 1,
      });
      const retitled = EventResult.parse(
        await f.as(f.alex)("calendar.event.update", {
          id: created.id,
          expectedVersion: 1,
          title: "Weekly Sync v2",
        }),
      );
      let record = await f.get(f.alex, created.id);
      assert.equal(record.title, "Weekly Sync v2");
      assert.equal(record.description, "Keep this agenda");
      assert.equal(record.location, "Room A");
      assert.equal(record.reminderMinutes, 15);
      assert.equal(record.links.length, 1);
      assert.equal(record.recurrence.frequency, "weekly");
      assert.equal(
        record.attendees.find((a) => a.id === f.blair.userId)?.response,
        "accepted",
      );
      // Clearing reminderMinutes with explicit null
      const clearedReminder = EventResult.parse(
        await f.as(f.alex)("calendar.event.update", {
          id: created.id,
          expectedVersion: retitled.version,
          reminderMinutes: null,
        }),
      );
      record = await f.get(f.alex, created.id);
      assert.equal(record.reminderMinutes, null);
      assert.equal(record.title, "Weekly Sync v2");
      assert.equal(record.description, "Keep this agenda");
      // Invalid merged states rejected in authorize
      await expectActionError(
        f.as(f.alex)("calendar.event.update", {
          id: created.id,
          expectedVersion: clearedReminder.version,
          allDay: true,
        }),
        "INVALID_INPUT",
        /without times/,
      );
      await expectActionError(
        f.as(f.alex)("calendar.event.update", {
          id: created.id,
          expectedVersion: clearedReminder.version,
          end: { date: "2026-10-26", time: "08:00" },
        }),
        "INVALID_INPUT",
        /end after it starts/,
      );

      // 3. calendar.occurrence.update: preserves omitted override columns, clears on null, handles empty patch
      const occ1 = EventResult.parse(
        await f.as(f.alex)("calendar.occurrence.update", {
          eventId: created.id,
          date: "2026-11-02",
          expectedVersion: clearedReminder.version,
          title: "Special Session",
          location: "Room B",
          start: { date: "2026-11-02", time: "10:00" },
          end: { date: "2026-11-02", time: "10:45" },
        }),
      );
      // Update only location -> preserves title, start, end, cancelled
      const occ2 = EventResult.parse(
        await f.as(f.alex)("calendar.occurrence.update", {
          eventId: created.id,
          date: "2026-11-02",
          expectedVersion: occ1.version,
          location: "Room C",
        }),
      );
      record = await f.get(f.alex, created.id);
      let ov = record.overrides.find((o) => o.date === "2026-11-02")!;
      assert.equal(ov.title, "Special Session");
      assert.equal(ov.location, "Room C");
      assert.deepEqual(ov.start, { date: "2026-11-02", time: "10:00" });
      assert.equal(ov.cancelled, false);

      // Clear title back to series via explicit null while keeping location & time
      const occ3 = EventResult.parse(
        await f.as(f.alex)("calendar.occurrence.update", {
          eventId: created.id,
          date: "2026-11-02",
          expectedVersion: occ2.version,
          title: null,
        }),
      );
      record = await f.get(f.alex, created.id);
      ov = record.overrides.find((o) => o.date === "2026-11-02")!;
      assert.equal(ov.title, null);
      assert.equal(ov.location, "Room C");
      assert.deepEqual(ov.start, { date: "2026-11-02", time: "10:00" });

      // Empty patch does not throw Drizzle error and preserves existing override
      const occ4 = EventResult.parse(
        await f.as(f.alex)("calendar.occurrence.update", {
          eventId: created.id,
          date: "2026-11-02",
          expectedVersion: occ3.version,
        }),
      );
      record = await f.get(f.alex, created.id);
      assert.equal(record.overrides.find((o) => o.date === "2026-11-02")?.location, "Room C");

      // Clear start/end back to series via explicit null pair
      await f.as(f.alex)("calendar.occurrence.update", {
        eventId: created.id,
        date: "2026-11-02",
        expectedVersion: occ4.version,
        start: null,
        end: null,
      });
      record = await f.get(f.alex, created.id);
      ov = record.overrides.find((o) => o.date === "2026-11-02")!;
      assert.equal(ov.start, null);
      assert.equal(ov.end, null);
      assert.equal(ov.location, "Room C");

      // Mismatched start/end undefined or null rejected
      await expectActionError(
        f.as(f.alex)("calendar.occurrence.update", {
          eventId: created.id,
          date: "2026-11-09",
          expectedVersion: occ4.version + 1,
          start: { date: "2026-11-09", time: "11:00" },
        }),
        "INVALID_INPUT",
        /Change both the start and the end/,
      );
      await expectActionError(
        f.as(f.alex)("calendar.occurrence.update", {
          eventId: created.id,
          date: "2026-11-09",
          expectedVersion: occ4.version + 1,
          start: null,
        }),
        "INVALID_INPUT",
        /Change both the start and the end/,
      );
    } finally {
      await f.close();
    }
  },
);
