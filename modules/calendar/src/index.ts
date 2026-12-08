import {
  AttendanceResponse,
  defineEvent,
  PLUGIN_API_VERSION,
  type PluginManifest,
} from "@owneverything/contracts";
import { z } from "zod";

/** The only actor that may call `calendar.feed.read`. No browser role can hold `calendar:serve`. */
export const CALENDAR_FEED_SERVICE = "calendar.feeds";

/** Metadata only: never titles, descriptions, locations or attendee lists. */
export const CalendarEventChanged = defineEvent(
  "calendar.event.changed",
  z.strictObject({
    id: z.uuid(),
    calendarId: z.uuid(),
    version: z.number().int().positive(),
    change: z.enum(["created", "updated", "deleted", "occurrence"]),
    recurring: z.boolean(),
  }),
);
export const CalendarAttendanceChanged = defineEvent(
  "calendar.attendance.changed",
  z.strictObject({
    eventId: z.uuid(),
    calendarId: z.uuid(),
    memberId: z.string(),
    response: AttendanceResponse,
    version: z.number().int().positive(),
  }),
);
export const CalendarChanged = defineEvent(
  "calendar.calendar.changed",
  z.strictObject({
    id: z.uuid(),
    version: z.number().int().positive(),
    change: z.enum(["created", "updated", "shared"]),
  }),
);
/** Never the token or its hash. */
export const CalendarFeedChanged = defineEvent(
  "calendar.feed.changed",
  z.strictObject({
    calendarId: z.uuid(),
    version: z.number().int().positive(),
    change: z.enum(["issued", "rotated", "revoked"]),
  }),
);
export const events = [
  CalendarEventChanged,
  CalendarAttendanceChanged,
  CalendarChanged,
  CalendarFeedChanged,
];

export const manifest: PluginManifest = {
  name: "calendar",
  version: "0.5.0",
  apiVersion: `^${PLUGIN_API_VERSION}`,
  description:
    "A shared team calendar, private personal calendars, events, attendance and read-only feeds.",
  entities: ["person"],
  permissions: [
    "calendar:read",
    "calendar:write",
    "calendar:feed",
    "calendar:serve",
    "calendar:remind",
  ],
  actions: [
    "calendar.calendar.list",
    "calendar.calendar.ensure",
    "calendar.calendar.update",
    "calendar.calendar.sharing",
    "calendar.calendar.share",
    "calendar.calendar.export",
    "calendar.event.create",
    "calendar.event.update",
    "calendar.event.delete",
    "calendar.event.get",
    "calendar.event.range",
    "calendar.event.listForRecord",
    "calendar.occurrence.update",
    "calendar.occurrence.reset",
    "calendar.attendance.respond",
    "calendar.feed.list",
    "calendar.feed.issue",
    "calendar.feed.rotate",
    "calendar.feed.revoke",
    "calendar.feed.read",
    "calendar.reminder.deliver",
  ],
  publishes: [
    CalendarEventChanged.type,
    CalendarAttendanceChanged.type,
    CalendarChanged.type,
    CalendarFeedChanged.type,
  ],
  subscribes: [],
};
