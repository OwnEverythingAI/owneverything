import { and, eq, gt, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import type { DbExecutor } from "@owneverything/core";
import type { CalendarEvent } from "./access.ts";
import { renderIcs } from "./ics.ts";
import {
  expand,
  MOVE_LIMIT_DAYS,
  type Occurrence,
  type OccurrenceOverride,
  type Series,
} from "./recurrence.ts";
import {
  calendarAttendees,
  calendarEvents,
  calendarOverrides,
} from "./schema.ts";
import { DAY_MS } from "./time.ts";

/** Events loaded for one range; more mark the result truncated. */
export const MAX_RANGE_EVENTS = 1000;
/** Occurrences returned for one range. */
export const MAX_RANGE_OCCURRENCES = 1000;

export function seriesOfRow(
  row: CalendarEvent,
  overrides?: ReadonlyMap<string, OccurrenceOverride>,
): Series {
  return {
    allDay: row.allDay,
    timeZone: row.timeZone,
    startDate: row.startDate,
    startTime: row.startTime,
    endDate: row.endDate,
    endTime: row.endTime,
    recurrence: row.recurrence,
    ...(overrides ? { overrides } : {}),
  };
}

export async function overridesFor(
  tx: DbExecutor,
  organizationId: string,
  eventIds: string[],
) {
  const map = new Map<string, Map<string, OccurrenceOverride>>();
  if (!eventIds.length) return map;
  const rows = await tx
    .select()
    .from(calendarOverrides)
    .where(
      and(
        eq(calendarOverrides.organizationId, organizationId),
        inArray(calendarOverrides.eventId, eventIds),
      ),
    );
  for (const row of rows) {
    const forEvent = map.get(row.eventId) ?? new Map();
    forEvent.set(row.occurrenceDate, row);
    map.set(row.eventId, forEvent);
  }
  return map;
}

/**
 * Expanded occurrences in `[fromMs, toMs)` for events on the given calendars
 * and, when `invitedUserId` is set, events that member attends. Callers pass
 * only calendars the reader may see; no access decision is made here.
 */
export async function loadOccurrences(
  tx: DbExecutor,
  organizationId: string,
  scope: {
    calendarIds: string[];
    invitedUserId?: string;
    /** Only timed events with a reminder offset, for the reminder worker. */
    withReminders?: boolean;
  },
  fromMs: number,
  toMs: number,
  limit = MAX_RANGE_OCCURRENCES,
) {
  const margin = MOVE_LIMIT_DAYS * DAY_MS;
  const visible = [
    scope.calendarIds.length
      ? inArray(calendarEvents.calendarId, scope.calendarIds)
      : undefined,
    scope.invitedUserId
      ? sql`exists (select 1 from ${calendarAttendees} where ${calendarAttendees.organizationId} = ${calendarEvents.organizationId} and ${calendarAttendees.eventId} = ${calendarEvents.id} and ${calendarAttendees.kind} = 'member' and ${calendarAttendees.attendeeId} = ${scope.invitedUserId})`
      : undefined,
  ].filter((part) => part !== undefined);
  if (!visible.length) return { rows: [], truncated: false };
  const events = await tx
    .select()
    .from(calendarEvents)
    .where(
      and(
        eq(calendarEvents.organizationId, organizationId),
        or(...visible),
        scope.withReminders
          ? and(
              isNotNull(calendarEvents.reminderMinutes),
              eq(calendarEvents.allDay, false),
            )
          : undefined,
        lt(calendarEvents.startAt, new Date(toMs + margin)),
        or(
          isNull(calendarEvents.seriesEndAt),
          gt(calendarEvents.seriesEndAt, new Date(fromMs - margin)),
        ),
      ),
    )
    .orderBy(calendarEvents.startAt, calendarEvents.id)
    .limit(MAX_RANGE_EVENTS + 1);
  let truncated = events.length > MAX_RANGE_EVENTS;
  const loaded = events.slice(0, MAX_RANGE_EVENTS);
  const overrides = await overridesFor(
    tx,
    organizationId,
    loaded.filter((e) => e.recurrence.frequency !== "none").map((e) => e.id),
  );
  const rows: { event: CalendarEvent; occurrence: Occurrence }[] = [];
  for (const event of loaded) {
    const result = expand(
      seriesOfRow(event, overrides.get(event.id)),
      fromMs,
      toMs,
      limit,
    );
    truncated ||= result.truncated;
    for (const occurrence of result.occurrences) rows.push({ event, occurrence });
  }
  rows.sort(
    (a, b) =>
      a.occurrence.startMs - b.occurrence.startMs ||
      a.event.id.localeCompare(b.event.id),
  );
  if (rows.length > limit) {
    truncated = true;
    rows.length = limit;
  }
  return { rows, truncated };
}

/** The exported window: 60 days back to a year ahead. */
export const EXPORT_PAST_DAYS = 60;
export const EXPORT_FUTURE_DAYS = 365;
export const MAX_EXPORT_OCCURRENCES = 2000;

/** Renders one calendar's events (never invitations from other calendars) as iCalendar text. */
export async function calendarIcs(
  tx: DbExecutor,
  organizationId: string,
  calendar: { id: string; name: string },
  nowMs = Date.now(),
) {
  const loaded = await loadOccurrences(
    tx,
    organizationId,
    { calendarIds: [calendar.id] },
    nowMs - EXPORT_PAST_DAYS * DAY_MS,
    nowMs + EXPORT_FUTURE_DAYS * DAY_MS,
    MAX_EXPORT_OCCURRENCES,
  );
  const rendered = renderIcs({
    calendarName: calendar.name,
    nowMs,
    occurrences: loaded.rows.map(({ event, occurrence }) => ({
      uid:
        event.recurrence.frequency === "none"
          ? `${event.id}@owneverything`
          : `${event.id}-${occurrence.occurrenceDate}@owneverything`,
      startMs: occurrence.startMs,
      endMs: occurrence.endMs,
      allDay: event.allDay,
      startDate: occurrence.startDate,
      endDate: occurrence.endDate,
      title: occurrence.title ?? event.title,
      location: occurrence.location ?? event.location,
      description: event.description,
      updatedMs: event.updatedAt.getTime(),
      sequence: event.version - 1,
    })),
  });
  return { ics: rendered.ics, truncated: loaded.truncated || rendered.truncated };
}
