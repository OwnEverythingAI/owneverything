import { randomUUID } from "node:crypto";
import { and, count, desc, eq, inArray, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import {
  ActionError,
  contacts,
  workspaceMemberNames,
  type ActionContext,
  type ActionRegistry,
  type EventBus,
} from "@owneverything/core";
import {
  AttendanceResult,
  CreateEvent,
  DeleteEvent,
  EventRange,
  EventRangeResult,
  EventRecord,
  EventResult,
  GetEvent,
  ResetOccurrence,
  RespondToEvent,
  UpdateEvent,
  UpdateOccurrence,
} from "@owneverything/contracts";
import {
  calendarAccess,
  canWrite,
  eventAccess,
  member,
  readableCalendars,
  unavailableCalendar,
  unavailableEvent,
  type CalendarEvent,
} from "./access.ts";
import { CalendarAttendanceChanged, CalendarEventChanged } from "./index.ts";
import { loadOccurrences, overridesFor, seriesOfRow } from "./occurrences.ts";
import { generatesDate, MOVE_LIMIT_DAYS, wallInstants } from "./recurrence.ts";
import {
  calendarAttendees,
  calendarEvents,
  calendarOverrides,
} from "./schema.ts";
import {
  checkReferences,
  checkTimes,
  eventInstants,
  optionalLinkTitle,
  publisher,
  recurrenceOf,
  type EventInput,
} from "./shared.ts";
import { DAY_MS, daysBetween } from "./time.ts";

/** Records an event mutation touched (ADR 0060). */
const eventTouches = (_: unknown, event: { id: string }) => [
  { module: "calendar", type: "event", id: event.id },
];

/** Overrides kept per recurring event. */
const MAX_OVERRIDES = 500;
const MAX_RANGE_DAYS = 62;

const conflict = () =>
  new ActionError("CONFLICT", "Event changed; reload before saving");
const forbidden = () =>
  new ActionError("FORBIDDEN", "You cannot change events on this calendar");

export function registerEventActions(actions: ActionRegistry, bus: EventBus) {
  const publish = publisher(bus);
  const eventChanged = (
    row: CalendarEvent,
    change: "created" | "updated" | "deleted" | "occurrence",
    ctx: ActionContext,
    version = row.version,
  ) =>
    publish(
      CalendarEventChanged.type,
      row.id,
      {
        id: row.id,
        calendarId: row.calendarId,
        version,
        change,
        recurring: row.recurrence.frequency !== "none",
      },
      ctx,
    );

  async function writableCalendar(calendarId: string, ctx: ActionContext) {
    const { userId, role } = await member(ctx);
    const found = await calendarAccess(ctx.tx, ctx.organizationId, userId, role, calendarId);
    if (!found) throw unavailableCalendar();
    if (!canWrite(found.access, role)) throw forbidden();
    return found;
  }
  async function editableEvent(id: string, ctx: ActionContext, lock = false) {
    const found = await eventAccess(ctx, id, lock);
    if (!found.editable) {
      if (!found.calendar) throw unavailableEvent();
      throw forbidden();
    }
    return found;
  }
  async function attendeesOf(eventId: string, ctx: ActionContext) {
    return ctx.tx
      .select()
      .from(calendarAttendees)
      .where(
        and(
          eq(calendarAttendees.organizationId, ctx.organizationId),
          eq(calendarAttendees.eventId, eventId),
        ),
      );
  }
  function storedFields(input: EventInput) {
    const instants = eventInstants(input);
    return {
      calendarId: input.calendarId,
      title: input.title,
      description: input.description,
      allDay: input.allDay,
      timeZone: input.timeZone,
      startDate: input.start.date,
      startTime: input.allDay ? null : input.start.time,
      endDate: input.end.date,
      endTime: input.allDay ? null : input.end.time,
      startAt: new Date(instants.startMs),
      endAt: new Date(instants.endMs),
      seriesEndAt:
        instants.seriesEndMs === null ? null : new Date(instants.seriesEndMs),
      location: input.location,
      recurrence: recurrenceOf(input),
      reminderMinutes: input.reminderMinutes,
      links: input.links,
    };
  }
  async function addAttendees(
    eventId: string,
    input: EventInput,
    ctx: ActionContext,
    except: { kind: string; attendeeId: string }[] = [],
  ) {
    const has = new Set(except.map((a) => `${a.kind}:${a.attendeeId}`));
    const rows = [
      ...input.attendees.members.map((id) => ({ kind: "member" as const, attendeeId: id })),
      ...input.attendees.contacts.map((id) => ({ kind: "contact" as const, attendeeId: id })),
    ].filter((a) => !has.has(`${a.kind}:${a.attendeeId}`));
    if (rows.length)
      await ctx.tx.insert(calendarAttendees).values(
        rows.map((a) => ({
          organizationId: ctx.organizationId,
          eventId,
          ...a,
          response: a.kind === "member" ? "needs_action" : "none",
        })),
      );
  }

  actions.register("calendar", {
    name: "calendar.event.create",
    description:
      "Create an event on a calendar the caller can edit. Times are wall-clock values in the event's IANA time zone; members and CRM contacts attend by reference; project, deal, ticket and document links are checked through their modules' public actions.",
    permission: "calendar:write",
    mutation: true,
    riskTier: "internal_write",
    input: CreateEvent,
    output: EventResult,
    touches: eventTouches,
    validate: (input) => void eventInstants(input),
    authorize: async (input, ctx) => {
      await writableCalendar(input.calendarId, ctx);
      await checkReferences(actions, input, ctx);
    },
    handler: async (input, ctx) => {
      await writableCalendar(input.calendarId, ctx);
      const now = new Date();
      const [row] = await ctx.tx
        .insert(calendarEvents)
        .values({
          organizationId: ctx.organizationId,
          id: randomUUID(),
          ...storedFields(input),
          organizerId: ctx.actor.id,
          createdBy: ctx.actor,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      await addAttendees(row!.id, input, ctx);
      await eventChanged(row!, "created", ctx);
      return { id: row!.id, version: row!.version };
    },
  });

  function mergeEventInput(
    event: CalendarEvent,
    input: Omit<z.infer<typeof UpdateEvent>, "id" | "expectedVersion">,
    currentAttendees: { kind: string; attendeeId: string }[],
  ): EventInput {
    return {
      calendarId: input.calendarId ?? event.calendarId,
      title: input.title ?? event.title,
      description: input.description ?? event.description,
      allDay: input.allDay ?? event.allDay,
      timeZone: input.timeZone ?? event.timeZone,
      start: input.start ?? { date: event.startDate, time: event.startTime },
      end: input.end ?? { date: event.endDate, time: event.endTime },
      location: input.location ?? event.location,
      attendees: input.attendees ?? {
        members: currentAttendees
          .filter((a) => a.kind === "member")
          .map((a) => a.attendeeId),
        contacts: currentAttendees
          .filter((a) => a.kind === "contact")
          .map((a) => a.attendeeId),
      },
      recurrence: input.recurrence ?? event.recurrence,
      reminderMinutes:
        input.reminderMinutes !== undefined
          ? input.reminderMinutes
          : event.reminderMinutes,
      links: input.links ?? event.links,
    };
  }

  actions.register("calendar", {
    name: "calendar.event.update",
    description:
      "Edit an event's fields with an expected version. Event creators and calendar editors may update; moving an event requires edit access to the target calendar. Responses of attendees who remain are kept.",
    permission: "calendar:write",
    mutation: true,
    riskTier: "internal_write",
    input: UpdateEvent,
    output: EventResult,
    touches: eventTouches,
    authorize: async (input, ctx) => {
      const { event } = await editableEvent(input.id, ctx);
      if (input.calendarId !== undefined && input.calendarId !== event.calendarId)
        await writableCalendar(input.calendarId, ctx);
      const current = await attendeesOf(event.id, ctx);
      const merged = mergeEventInput(event, input, current);
      eventInstants(merged);
      await checkReferences(actions, merged, ctx, {
        links: event.links,
        members: current.filter((a) => a.kind === "member").map((a) => a.attendeeId),
        contacts: current.filter((a) => a.kind === "contact").map((a) => a.attendeeId),
      });
    },
    handler: async ({ id, expectedVersion, ...input }, ctx) => {
      const { event } = await editableEvent(id, ctx, true);
      if (event.version !== expectedVersion) throw conflict();
      const current = await attendeesOf(id, ctx);
      const merged = mergeEventInput(event, input, current);
      const [row] = await ctx.tx
        .update(calendarEvents)
        .set({ ...storedFields(merged), updatedAt: new Date(), version: event.version + 1 })
        .where(and(eq(calendarEvents.organizationId, ctx.organizationId), eq(calendarEvents.id, id)))
        .returning();
      if (input.attendees !== undefined) {
        const wanted = new Set([
          ...merged.attendees.members.map((m) => `member:${m}`),
          ...merged.attendees.contacts.map((c) => `contact:${c}`),
        ]);
        const removed = current.filter((a) => !wanted.has(`${a.kind}:${a.attendeeId}`));
        for (const a of removed)
          await ctx.tx
            .delete(calendarAttendees)
            .where(
              and(
                eq(calendarAttendees.organizationId, ctx.organizationId),
                eq(calendarAttendees.eventId, id),
                eq(calendarAttendees.kind, a.kind),
                eq(calendarAttendees.attendeeId, a.attendeeId),
              ),
            );
        await addAttendees(id, merged, ctx, current);
      }
      await eventChanged(row!, "updated", ctx);
      return { id: row!.id, version: row!.version };
    },
  });

  actions.register("calendar", {
    name: "calendar.event.delete",
    description:
      "Delete an event, its occurrence overrides and attendance, with an expected version.",
    permission: "calendar:write",
    mutation: true,
    riskTier: "internal_write",
    input: DeleteEvent,
    output: EventResult,
    touches: eventTouches,
    authorize: async (input, ctx) => void (await editableEvent(input.id, ctx)),
    handler: async (input, ctx) => {
      const { event } = await editableEvent(input.id, ctx, true);
      if (event.version !== input.expectedVersion) throw conflict();
      await ctx.tx
        .delete(calendarEvents)
        .where(
          and(eq(calendarEvents.organizationId, ctx.organizationId), eq(calendarEvents.id, event.id)),
        );
      await eventChanged(event, "deleted", ctx, event.version + 1);
      return { id: event.id, version: event.version + 1 };
    },
  });

  actions.register("calendar", {
    name: "calendar.event.get",
    description:
      "Read one event with attendees, links, occurrence overrides and the caller's own attendance. Attendees can read an event they are invited to without access to its calendar.",
    permission: "calendar:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: GetEvent,
    output: EventRecord,
    authorize: async (input, ctx) => void (await eventAccess(ctx, input.id)),
    handler: async (input, ctx) => {
      const { event, calendar, attendance, editable } = await eventAccess(ctx, input.id);
      const attendees = await attendeesOf(event.id, ctx);
      const memberIds = [
        event.organizerId,
        ...attendees.filter((a) => a.kind === "member").map((a) => a.attendeeId),
      ];
      const names = new Map(
        (await workspaceMemberNames(ctx.tx, ctx.organizationId, memberIds)).map((m) => [
          m.id,
          m.name,
        ]),
      );
      const contactIds = attendees.filter((a) => a.kind === "contact").map((a) => a.attendeeId);
      const contactNames = new Map<string, string>();
      if (contactIds.length && ctx.permissions.includes("person:read"))
        for (const c of await ctx.tx
          .select({ id: contacts.id, name: contacts.displayName })
          .from(contacts)
          .where(and(eq(contacts.organizationId, ctx.organizationId), inArray(contacts.id, contactIds))))
          contactNames.set(c.id, c.name);
      const overrides = (await overridesFor(ctx.tx, ctx.organizationId, [event.id])).get(event.id);
      const links = [];
      for (const link of event.links)
        links.push({ ...link, title: await optionalLinkTitle(actions, link, ctx) });
      return EventRecord.parse({
        id: event.id,
        calendarId: event.calendarId,
        calendarName: calendar?.calendar.name ?? null,
        title: event.title,
        description: event.description,
        allDay: event.allDay,
        timeZone: event.timeZone,
        start: { date: event.startDate, time: event.startTime },
        end: { date: event.endDate, time: event.endTime },
        startAt: event.startAt.toISOString(),
        endAt: event.endAt.toISOString(),
        location: event.location,
        recurrence: event.recurrence,
        reminderMinutes: event.reminderMinutes,
        organizerId: event.organizerId,
        organizerName: names.get(event.organizerId) ?? null,
        attendees: attendees
          .sort((a, b) => a.kind.localeCompare(b.kind) || a.attendeeId.localeCompare(b.attendeeId))
          .map((a) => ({
            kind: a.kind,
            id: a.attendeeId,
            name:
              (a.kind === "member" ? names.get(a.attendeeId) : contactNames.get(a.attendeeId)) ??
              null,
            response: a.kind === "member" ? a.response : null,
          })),
        links,
        overrides: [...(overrides?.entries() ?? [])]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([date, o]) => ({
            date,
            cancelled: o.cancelled,
            title: o.title,
            location: o.location,
            start: o.startDate ? { date: o.startDate, time: o.startTime } : null,
            end: o.endDate ? { date: o.endDate, time: o.endTime } : null,
          })),
        myAttendance: attendance
          ? { response: attendance.response, version: attendance.version }
          : null,
        canEdit: editable,
        createdBy: event.createdBy,
        createdAt: event.createdAt.toISOString(),
        updatedAt: event.updatedAt.toISOString(),
        version: event.version,
      });
    },
  });

  actions.register("calendar", {
    name: "calendar.event.range",
    description:
      "Expanded occurrences overlapping [from, to) (at most 62 days) on readable calendars, plus events the caller attends unless includeInvitations is false. Recurrence, cancellations and overrides are applied; ordered by start. Check truncated and narrow the range when set.",
    permission: "calendar:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: EventRange,
    output: EventRangeResult,
    validate: (input) => {
      const from = Date.parse(input.from);
      const to = Date.parse(input.to);
      if (to <= from) throw new ActionError("INVALID_INPUT", "The range must end after it starts");
      if (to - from > MAX_RANGE_DAYS * DAY_MS)
        throw new ActionError("INVALID_INPUT", `Ranges cover at most ${MAX_RANGE_DAYS} days`);
    },
    authorize: async (_, ctx) => void (await member(ctx)),
    handler: async (input, ctx) => {
      const { userId, role } = await member(ctx);
      const readable = await readableCalendars(ctx.tx, ctx.organizationId, userId, role);
      const wanted = input.calendarIds ? new Set(input.calendarIds) : null;
      const calendarIds = [...readable.keys()].filter((id) => !wanted || wanted.has(id));
      const loaded = await loadOccurrences(
        ctx.tx,
        ctx.organizationId,
        { calendarIds, ...(input.includeInvitations ? { invitedUserId: userId } : {}) },
        Date.parse(input.from),
        Date.parse(input.to),
      );
      const eventIds = [...new Set(loaded.rows.map((r) => r.event.id))];
      const mine = new Map<string, string>();
      if (eventIds.length)
        for (const a of await ctx.tx
          .select({ eventId: calendarAttendees.eventId, response: calendarAttendees.response })
          .from(calendarAttendees)
          .where(
            and(
              eq(calendarAttendees.organizationId, ctx.organizationId),
              inArray(calendarAttendees.eventId, eventIds),
              eq(calendarAttendees.kind, "member"),
              eq(calendarAttendees.attendeeId, userId),
            ),
          ))
          mine.set(a.eventId, a.response);
      return {
        truncated: loaded.truncated,
        occurrences: loaded.rows
          .filter(({ event }) => !wanted || wanted.has(event.calendarId) || !readable.has(event.calendarId))
          .map(({ event, occurrence }) => ({
            eventId: event.id,
            calendarId: event.calendarId,
            occurrenceDate: occurrence.occurrenceDate,
            start: new Date(occurrence.startMs).toISOString(),
            end: new Date(occurrence.endMs).toISOString(),
            allDay: event.allDay,
            startDate: occurrence.startDate,
            endDate: occurrence.endDate,
            timeZone: event.timeZone,
            title: occurrence.title ?? event.title,
            location: occurrence.location ?? event.location,
            recurring: event.recurrence.frequency !== "none",
            overridden: occurrence.overridden,
            invitation: !readable.has(event.calendarId),
            myResponse: (mine.get(event.id) as never) ?? null,
            reminderMinutes: event.reminderMinutes,
            version: event.version,
          })),
      };
    },
  });

  function checkOccurrence(event: CalendarEvent, date: string) {
    if (event.recurrence.frequency === "none")
      throw new ActionError("INVALID_INPUT", "Only recurring events have occurrences to change");
    if (!generatesDate(seriesOfRow(event), date))
      throw new ActionError("INVALID_INPUT", "The event does not occur on that date");
  }
  async function bump(event: CalendarEvent, ctx: ActionContext) {
    const [row] = await ctx.tx
      .update(calendarEvents)
      .set({ version: event.version + 1, updatedAt: new Date() })
      .where(and(eq(calendarEvents.organizationId, ctx.organizationId), eq(calendarEvents.id, event.id)))
      .returning();
    await eventChanged(row!, "occurrence", ctx);
    return { id: row!.id, version: row!.version };
  }

  actions.register("calendar", {
    name: "calendar.occurrence.update",
    description:
      "Cancel or change one occurrence of a recurring event, identified by its original date in the event's zone, with the event's expected version. A moved occurrence starts within 31 days of its original date.",
    permission: "calendar:write",
    mutation: true,
    riskTier: "internal_write",
    input: UpdateOccurrence,
    output: EventResult,
    touches: eventTouches,
    authorize: async (input, ctx) => {
      const { event } = await editableEvent(input.eventId, ctx);
      checkOccurrence(event, input.date);
      if (
        (input.start === undefined) !== (input.end === undefined) ||
        (input.start === null) !== (input.end === null)
      )
        throw new ActionError("INVALID_INPUT", "Change both the start and the end, or neither");
      if (input.start && input.end) {
        checkTimes(event.allDay, input.start, input.end, wallInstants(event, input.start, input.end));
        if (Math.abs(daysBetween(input.date, input.start.date)) > MOVE_LIMIT_DAYS)
          throw new ActionError(
            "INVALID_INPUT",
            `Move an occurrence at most ${MOVE_LIMIT_DAYS} days from its original date`,
          );
      }
    },
    handler: async (input, ctx) => {
      const { event } = await editableEvent(input.eventId, ctx, true);
      if (event.version !== input.expectedVersion) throw conflict();
      const where = and(
        eq(calendarOverrides.organizationId, ctx.organizationId),
        eq(calendarOverrides.eventId, event.id),
        eq(calendarOverrides.occurrenceDate, input.date),
      );
      const [existing] = await ctx.tx.select().from(calendarOverrides).where(where);
      if (existing) {
        const patch = {
          ...(input.cancelled !== undefined ? { cancelled: input.cancelled } : {}),
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.location !== undefined ? { location: input.location } : {}),
          ...(input.start !== undefined && input.end !== undefined
            ? {
                startDate: input.start?.date ?? null,
                startTime: input.start?.time ?? null,
                endDate: input.end?.date ?? null,
                endTime: input.end?.time ?? null,
              }
            : {}),
        };
        if (Object.keys(patch).length > 0)
          await ctx.tx.update(calendarOverrides).set(patch).where(where);
      } else {
        const [stored] = await ctx.tx
          .select({ n: count() })
          .from(calendarOverrides)
          .where(
            and(eq(calendarOverrides.organizationId, ctx.organizationId), eq(calendarOverrides.eventId, event.id)),
          );
        if ((stored?.n ?? 0) >= MAX_OVERRIDES)
          throw new ActionError(
            "INVALID_INPUT",
            `A recurring event keeps at most ${MAX_OVERRIDES} changed occurrences; split the series`,
          );
        await ctx.tx.insert(calendarOverrides).values({
          organizationId: ctx.organizationId,
          eventId: event.id,
          occurrenceDate: input.date,
          cancelled: input.cancelled ?? false,
          title: input.title ?? null,
          location: input.location ?? null,
          startDate: input.start?.date ?? null,
          startTime: input.start?.time ?? null,
          endDate: input.end?.date ?? null,
          endTime: input.end?.time ?? null,
        });
      }
      return bump(event, ctx);
    },
  });

  actions.register("calendar", {
    name: "calendar.occurrence.reset",
    description:
      "Remove the change or cancellation recorded for one occurrence, restoring the series values, with the event's expected version.",
    permission: "calendar:write",
    mutation: true,
    riskTier: "internal_write",
    input: ResetOccurrence,
    output: EventResult,
    touches: eventTouches,
    authorize: async (input, ctx) => {
      const { event } = await editableEvent(input.eventId, ctx);
      checkOccurrence(event, input.date);
    },
    handler: async (input, ctx) => {
      const { event } = await editableEvent(input.eventId, ctx, true);
      if (event.version !== input.expectedVersion) throw conflict();
      const removed = await ctx.tx
        .delete(calendarOverrides)
        .where(
          and(
            eq(calendarOverrides.organizationId, ctx.organizationId),
            eq(calendarOverrides.eventId, event.id),
            eq(calendarOverrides.occurrenceDate, input.date),
          ),
        )
        .returning();
      if (!removed.length)
        throw new ActionError("NOT_FOUND", "No change is recorded for that occurrence");
      return bump(event, ctx);
    },
  });

  actions.register("calendar", {
    name: "calendar.attendance.respond",
    description:
      "Accept, tentatively accept or decline the caller's own attendance at an event, with their attendance's expected version. Only invited members may respond, and only for themselves.",
    permission: "calendar:read",
    mutation: true,
    riskTier: "internal_write",
    input: RespondToEvent,
    output: AttendanceResult,
    touches: (_, r) => [{ module: "calendar", type: "event", id: r.eventId }],
    authorize: async (input, ctx) => {
      const { attendance } = await eventAccess(ctx, input.eventId);
      if (!attendance)
        throw new ActionError("FORBIDDEN", "Only invited members can respond to this event");
    },
    handler: async (input, ctx) => {
      const { event, userId } = await eventAccess(ctx, input.eventId);
      const where = and(
        eq(calendarAttendees.organizationId, ctx.organizationId),
        eq(calendarAttendees.eventId, event.id),
        eq(calendarAttendees.kind, "member"),
        eq(calendarAttendees.attendeeId, userId),
      );
      const [current] = await ctx.tx.select().from(calendarAttendees).where(where).for("update");
      if (!current)
        throw new ActionError("FORBIDDEN", "Only invited members can respond to this event");
      if (current.version !== input.expectedVersion)
        throw new ActionError("CONFLICT", "Your response changed; reload before responding");
      const [row] = await ctx.tx
        .update(calendarAttendees)
        .set({ response: input.response, respondedAt: new Date(), version: current.version + 1 })
        .where(where)
        .returning();
      await publish(
        CalendarAttendanceChanged.type,
        event.id,
        {
          eventId: event.id,
          calendarId: event.calendarId,
          memberId: userId,
          response: row!.response,
          version: row!.version,
        },
        ctx,
      );
      return { eventId: event.id, response: row!.response as never, version: row!.version };
    },
  });

  actions.register("calendar", {
    name: "calendar.event.listForRecord",
    description:
      "List visible calendar events linked to a CRM deal, attended by a CRM contact, or associated with a CRM company.",
    permission: "calendar:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: z.strictObject({
      recordModule: z.literal("crm"),
      recordType: z.enum(["company", "contact", "deal"]),
      recordId: z.uuid(),
      limit: z.number().int().min(1).max(50).optional(),
    }),
    output: z.array(
      z.strictObject({
        id: z.uuid(),
        calendarId: z.uuid(),
        title: z.string(),
        startAt: z.iso.datetime(),
        endAt: z.iso.datetime(),
        allDay: z.boolean(),
        location: z.string(),
      }),
    ),
    authorize: async (_input, ctx) => void (await member(ctx)),
    handler: async (input, ctx) => {
      const { userId, role } = await member(ctx);
      const readable = await readableCalendars(
        ctx.tx,
        ctx.organizationId,
        userId,
        role,
      );
      const calendarIds = [...readable.keys()];
      const invitedSql = sql`exists (
        select 1 from ${calendarAttendees} ca
        where ca.organization_id = ${ctx.organizationId}
          and ca.event_id = ${calendarEvents.id}
          and ca.kind = 'member'
          and ca.attendee_id = ${userId}
      )`;
      const accessSql = calendarIds.length
        ? or(inArray(calendarEvents.calendarId, calendarIds), invitedSql)!
        : invitedSql;

      let matchSql: SQL | undefined;
      if (input.recordType === "deal") {
        matchSql = sql`${calendarEvents.links} @> ${JSON.stringify([{ kind: "deal", id: input.recordId }])}::jsonb`;
      } else if (input.recordType === "contact") {
        matchSql = sql`exists (
          select 1 from ${calendarAttendees} ca
          where ca.organization_id = ${ctx.organizationId}
            and ca.event_id = ${calendarEvents.id}
            and ca.kind = 'contact'
            and ca.attendee_id = ${input.recordId}
        )`;
      } else {
        const companyBranches: SQL[] = [];
        if (ctx.permissions.includes("person:read")) {
          companyBranches.push(sql`exists (
            select 1 from ${calendarAttendees} ca
            inner join ${contacts} ct
              on ct.organization_id = ca.organization_id
              and ct.id::text = ca.attendee_id
            where ca.organization_id = ${ctx.organizationId}
              and ca.event_id = ${calendarEvents.id}
              and ca.kind = 'contact'
              and ct.company_id = ${input.recordId}::uuid
          )`);
        }
        if (ctx.permissions.includes("deal:read")) {
          try {
            actions.get("crm.deal.search");
            const dealPage = z
              .object({ rows: z.array(z.object({ id: z.uuid() })) })
              .parse(
                await actions.invoke(
                  "crm.deal.search",
                  { companyId: input.recordId, limit: 100 },
                  ctx,
                ),
              );
            for (const deal of dealPage.rows) {
              companyBranches.push(
                sql`${calendarEvents.links} @> ${JSON.stringify([{ kind: "deal", id: deal.id }])}::jsonb`,
              );
            }
          } catch {
            // CRM may not be installed when composing Calendar standalone.
          }
        }
        if (!companyBranches.length) return [];
        matchSql =
          companyBranches.length === 1
            ? companyBranches[0]!
            : or(...companyBranches)!;
      }

      const rows = await ctx.tx
        .select({
          id: calendarEvents.id,
          calendarId: calendarEvents.calendarId,
          title: calendarEvents.title,
          startAt: calendarEvents.startAt,
          endAt: calendarEvents.endAt,
          allDay: calendarEvents.allDay,
          location: calendarEvents.location,
        })
        .from(calendarEvents)
        .where(
          and(
            eq(calendarEvents.organizationId, ctx.organizationId),
            accessSql,
            matchSql,
          ),
        )
        .orderBy(desc(calendarEvents.startAt), desc(calendarEvents.id))
        .limit(input.limit ?? 25);

      return rows.map((row) => ({
        id: row.id,
        calendarId: row.calendarId,
        title: row.title,
        startAt: row.startAt.toISOString(),
        endAt: row.endAt.toISOString(),
        allDay: row.allDay,
        location: row.location,
      }));
    },
  });
}
