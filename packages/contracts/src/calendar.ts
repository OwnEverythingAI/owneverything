import { z } from "zod";
import { Actor } from "./entities.ts";
import { definePort } from "./ports.ts";

/** True when the runtime's Intl data knows this IANA zone name. */
function knownTimeZone(value: string) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/** An IANA time zone such as `Europe/Berlin`. Instants are stored in UTC beside it (ADR 0050). */
export const CalendarTimeZone = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z][A-Za-z0-9_+\-/]*$/)
  .refine(knownTimeZone, "Unknown IANA time zone");
/** A calendar date in the event's own time zone, never the server's. */
export const CalendarDate = z.iso.date();
/** A 24-hour wall-clock time in the event's own time zone. */
export const CalendarTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
export const CalendarColor = z.enum([
  "blue",
  "green",
  "amber",
  "rose",
  "violet",
  "slate",
]);
export const CalendarKind = z.enum(["team", "personal"]);
/** Team calendars are always `workspace`; personal calendars start `private`. */
export const CalendarVisibility = z.enum(["workspace", "private"]);
export const CalendarGrantAccess = z.enum(["view", "edit"]);
/** The caller's effective access. A viewer role never receives `edit`. */
export const CalendarAccess = z.enum(["owner", "edit", "view"]);
export const AttendanceResponse = z.enum([
  "needs_action",
  "accepted",
  "tentative",
  "declined",
]);
/** What an attendee may set for themself. */
export const AttendanceChoice = z.enum(["accepted", "tentative", "declined"]);
export const CalendarLinkKind = z.enum([
  "project",
  "deal",
  "ticket",
  "document",
]);
/** ISO weekday: Monday is 1, Sunday is 7. */
export const CalendarWeekday = z.number().int().min(1).max(7);

export const CalendarRecord = z.strictObject({
  id: z.uuid(),
  kind: CalendarKind,
  name: z.string(),
  color: CalendarColor,
  visibility: CalendarVisibility,
  ownerId: z.string().nullable(),
  ownerName: z.string().nullable(),
  access: CalendarAccess,
  version: z.number().int().positive(),
});
export const CalendarList = z.strictObject({
  calendars: z.array(CalendarRecord),
  /** False until someone with write access runs `calendar.calendar.ensure`. */
  hasTeamCalendar: z.boolean(),
  hasPersonalCalendar: z.boolean(),
});
export const EnsureCalendars = z.strictObject({});
export const EnsuredCalendars = z.strictObject({
  teamCalendarId: z.uuid(),
  personalCalendarId: z.uuid(),
});
export const CalendarResult = z.strictObject({
  id: z.uuid(),
  version: z.number().int().positive(),
});
export const UpdateCalendar = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive(),
  name: z.string().trim().min(1).max(100).optional(),
  color: CalendarColor.optional(),
});
export const CalendarGrant = z.strictObject({
  userId: z.string().min(1).max(200),
  access: CalendarGrantAccess,
});
/** Replaces the whole sharing state of a personal calendar. Owner only. */
export const ShareCalendar = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive(),
  visibility: CalendarVisibility,
  grants: z
    .array(CalendarGrant)
    .max(50)
    .refine(
      (grants) => new Set(grants.map((g) => g.userId)).size === grants.length,
      "Grant each member once",
    ),
});
export const GetCalendarSharing = z.strictObject({ id: z.uuid() });
export const CalendarSharing = z.strictObject({
  id: z.uuid(),
  version: z.number().int().positive(),
  visibility: CalendarVisibility,
  grants: z.array(
    z.strictObject({
      userId: z.string(),
      access: CalendarGrantAccess,
      /** Null when the grantee is no longer a workspace member; the grant confers nothing. */
      name: z.string().nullable(),
    }),
  ),
});

export const CalendarWallTime = z.strictObject({
  date: CalendarDate,
  /** Null for all-day events. */
  time: CalendarTime.nullable(),
});
const Until = CalendarDate.nullable().default(null);
/** Simple recurrence. `until` is an inclusive date in the event's zone. */
export const CalendarRecurrence = z.discriminatedUnion("frequency", [
  z.strictObject({ frequency: z.literal("none") }),
  z.strictObject({ frequency: z.literal("daily"), until: Until }),
  z.strictObject({
    frequency: z.literal("weekly"),
    /** Must include the start date's weekday. */
    weekdays: z
      .array(CalendarWeekday)
      .min(1)
      .max(7)
      .refine(
        (days) => new Set(days).size === days.length,
        "Repeat each weekday once",
      ),
    until: Until,
  }),
  /** On the start date's day of month; months without that day are skipped. */
  z.strictObject({ frequency: z.literal("monthly"), until: Until }),
]);
export const CalendarLink = z.strictObject({
  kind: CalendarLinkKind,
  id: z.uuid(),
});
export const EventFields = z.strictObject({
  calendarId: z.uuid(),
  title: z.string().trim().min(1).max(200),
  /** Markdown source, rendered without HTML. */
  description: z.string().max(8000).default(""),
  allDay: z.boolean().default(false),
  timeZone: CalendarTimeZone,
  /** Wall-clock start in `timeZone`. */
  start: CalendarWallTime,
  /** Wall-clock end in `timeZone`; all-day end dates are inclusive. */
  end: CalendarWallTime,
  location: z.string().trim().max(300).default(""),
  attendees: z
    .strictObject({
      members: z.array(z.string().min(1).max(200)).max(50).default([]),
      /** Shared CRM contacts (core people) by ID; they have no response. */
      contacts: z.array(z.uuid()).max(50).default([]),
    })
    .default({ members: [], contacts: [] }),
  recurrence: CalendarRecurrence.default({ frequency: "none" }),
  /** In-app reminder shown on Home this many minutes before the start. */
  reminderMinutes: z.number().int().min(0).max(10080).nullable().default(null),
  links: z
    .array(CalendarLink)
    .max(10)
    .refine(
      (links) =>
        new Set(links.map((l) => `${l.kind}:${l.id}`)).size === links.length,
      "Link each record once",
    )
    .default([]),
});
export const CreateEvent = EventFields;
export const UpdateEvent = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive(),
  calendarId: z.uuid().optional(),
  title: z.string().trim().min(1).max(200).optional(),
  /** Markdown source, rendered without HTML. */
  description: z.string().max(8000).optional(),
  allDay: z.boolean().optional(),
  timeZone: CalendarTimeZone.optional(),
  /** Wall-clock start in `timeZone`. */
  start: CalendarWallTime.optional(),
  /** Wall-clock end in `timeZone`; all-day end dates are inclusive. */
  end: CalendarWallTime.optional(),
  location: z.string().trim().max(300).optional(),
  attendees: z
    .strictObject({
      members: z.array(z.string().min(1).max(200)).max(50).default([]),
      /** Shared CRM contacts (core people) by ID; they have no response. */
      contacts: z.array(z.uuid()).max(50).default([]),
    })
    .optional(),
  recurrence: CalendarRecurrence.optional(),
  /** In-app reminder shown on Home this many minutes before the start. */
  reminderMinutes: z.number().int().min(0).max(10080).nullable().optional(),
  links: z
    .array(CalendarLink)
    .max(10)
    .refine(
      (links) =>
        new Set(links.map((l) => `${l.kind}:${l.id}`)).size === links.length,
      "Link each record once",
    )
    .optional(),
});
export const DeleteEvent = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive(),
});
export const GetEvent = z.strictObject({ id: z.uuid() });
export const EventResult = CalendarResult;

/** Overrides one generated occurrence of a recurring event, identified by its original date. */
export const UpdateOccurrence = z.strictObject({
  eventId: z.uuid(),
  date: CalendarDate,
  expectedVersion: z.number().int().positive(),
  cancelled: z.boolean().optional(),
  /** Null clears the override back to the series value; omitted keeps existing override. */
  title: z.string().trim().min(1).max(200).nullable().optional(),
  location: z.string().trim().max(300).nullable().optional(),
  /** Both or neither; null clears back to series; the new start is within 31 days of the original date. */
  start: CalendarWallTime.nullable().optional(),
  end: CalendarWallTime.nullable().optional(),
});
export const ResetOccurrence = z.strictObject({
  eventId: z.uuid(),
  date: CalendarDate,
  expectedVersion: z.number().int().positive(),
});
export const RespondToEvent = z.strictObject({
  eventId: z.uuid(),
  response: AttendanceChoice,
  /** The caller's attendance version from `calendar.event.get`. */
  expectedVersion: z.number().int().positive(),
});
export const AttendanceResult = z.strictObject({
  eventId: z.uuid(),
  response: AttendanceResponse,
  version: z.number().int().positive(),
});

export const EventRange = z.strictObject({
  /** Inclusive instant. */
  from: z.iso.datetime({ offset: true }),
  /** Exclusive instant, at most 62 days after `from`. */
  to: z.iso.datetime({ offset: true }),
  /** Readable calendars to include; omitted means every readable calendar. */
  calendarIds: z.array(z.uuid()).max(50).optional(),
  /** Also include events the caller attends on calendars they cannot read. */
  includeInvitations: z.boolean().default(true),
});
export const CalendarOccurrence = z.strictObject({
  eventId: z.uuid(),
  calendarId: z.uuid(),
  /** The original date of this occurrence in the event's zone; the key for overrides. */
  occurrenceDate: CalendarDate,
  start: z.iso.datetime(),
  end: z.iso.datetime(),
  allDay: z.boolean(),
  /** Inclusive local dates in the event's zone, for all-day display in any viewer zone. */
  startDate: CalendarDate,
  endDate: CalendarDate,
  timeZone: z.string(),
  title: z.string(),
  location: z.string(),
  recurring: z.boolean(),
  overridden: z.boolean(),
  /** True when the event is visible only because the caller attends it. */
  invitation: z.boolean(),
  myResponse: AttendanceResponse.nullable(),
  reminderMinutes: z.number().int().nullable(),
  version: z.number().int().positive(),
});
export const EventRangeResult = z.strictObject({
  occurrences: z.array(CalendarOccurrence),
  /** More events or occurrences matched than one page holds. Narrow the range. */
  truncated: z.boolean(),
});

export const CalendarAttendee = z.strictObject({
  kind: z.enum(["member", "contact"]),
  id: z.string(),
  /** Null when the person left or the reader lacks directory permission. */
  name: z.string().nullable(),
  /** Contacts have no response. */
  response: AttendanceResponse.nullable(),
});
export const CalendarOverride = z.strictObject({
  date: CalendarDate,
  cancelled: z.boolean(),
  title: z.string().nullable(),
  location: z.string().nullable(),
  start: CalendarWallTime.nullable(),
  end: CalendarWallTime.nullable(),
});
export const EventRecord = z.strictObject({
  id: z.uuid(),
  calendarId: z.uuid(),
  /** Null when the reader sees the event only as an attendee. */
  calendarName: z.string().nullable(),
  title: z.string(),
  description: z.string(),
  allDay: z.boolean(),
  timeZone: z.string(),
  start: CalendarWallTime,
  end: CalendarWallTime,
  startAt: z.iso.datetime(),
  endAt: z.iso.datetime(),
  location: z.string(),
  recurrence: CalendarRecurrence,
  reminderMinutes: z.number().int().nullable(),
  organizerId: z.string(),
  organizerName: z.string().nullable(),
  attendees: z.array(CalendarAttendee),
  links: z.array(
    z.strictObject({
      kind: CalendarLinkKind,
      id: z.uuid(),
      /** Null when the linked module is absent or the reader cannot open the record. */
      title: z.string().nullable(),
    }),
  ),
  overrides: z.array(CalendarOverride),
  myAttendance: z
    .strictObject({
      response: AttendanceResponse,
      version: z.number().int().positive(),
    })
    .nullable(),
  canEdit: z.boolean(),
  createdBy: Actor,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  version: z.number().int().positive(),
});

/** The read-only `.ics` export of one calendar for the current member. */
export const ExportCalendar = z.strictObject({ calendarId: z.uuid() });
export const CalendarExport = z.strictObject({
  fileName: z.string(),
  ics: z.string(),
  /** True when the bounded window held more occurrences than were exported. */
  truncated: z.boolean(),
});

export const CalendarFeedStatus = z.enum(["active", "revoked"]);
/** A per-member subscription token for one calendar. Only a SHA-256 hash is stored. */
export const CalendarFeed = z.strictObject({
  calendarId: z.uuid(),
  version: z.number().int().positive(),
  status: CalendarFeedStatus,
  createdAt: z.iso.datetime(),
  revokedAt: z.iso.datetime().nullable(),
});
export const ListCalendarFeeds = z.strictObject({});
export const IssueCalendarFeed = z.strictObject({ calendarId: z.uuid() });
export const ChangeCalendarFeed = z.strictObject({
  calendarId: z.uuid(),
  expectedVersion: z.number().int().positive(),
});
export const CalendarFeedToken = z.string().regex(/^oe_cal_[A-Za-z0-9_-]{43}$/);
export const IssuedCalendarFeed = CalendarFeed.extend({
  /** Returned once to the caller; never stored or replayed from a receipt. */
  token: CalendarFeedToken.optional(),
});
/** Service-only input of the public feed route. */
export const ReadCalendarFeed = z.strictObject({ token: z.string().max(200) });
export const CalendarFeedDocument = z.strictObject({
  ics: z.string(),
  truncated: z.boolean(),
});

/**
 * The future boundary for synchronizing with an external calendar provider
 * (ADR 0050). No adapter ships and no action consumes this port yet; it is
 * experimental and may change additively until a second adapter exists.
 * Adapters run in workers, never inside action transactions (ADR 0023).
 */
export interface CalendarProvider {
  /** Bounded, read-only busy intervals for one connected account. */
  busy(input: {
    organizationId: string;
    accountId: string;
    from: string;
    to: string;
  }): Promise<{
    intervals: { start: string; end: string }[];
    truncated: boolean;
  }>;
}
export const CalendarProviderPort = definePort<CalendarProvider>(
  "calendar.provider",
  "experimental",
);
