import { fileURLToPath } from "node:url";
import type { ServerPlugin } from "@owneverything/core";
import { prompts } from "./ask-ai.ts";
import { registerCalendarActions } from "./calendars.ts";
import { registerEventActions } from "./events.ts";
import { registerFeedActions, type CalendarRolePermissions } from "./feeds.ts";
import { CALENDAR_FEED_SERVICE, events, manifest } from "./index.ts";
import { migrateCalendar } from "./migrate.ts";
import { registerReminderActions } from "./reminders.ts";
export { CALENDAR_FEED_SERVICE, events, manifest };
export { calendarFeedHash } from "./feeds.ts";

export interface CalendarPluginOptions {
  /**
   * The host role map. When given, subscription feeds stop working for a
   * member whose current role no longer grants `calendar:read` and
   * `calendar:feed`, without anyone revoking the link.
   */
  rolePermissions?: CalendarRolePermissions;
}

/** The Calendar module (ADR 0050). */
export function createCalendarServerPlugin(
  options: CalendarPluginOptions = {},
): ServerPlugin {
  return {
    manifest,
    migrate: migrateCalendar,
    migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)),
    install({ actions, bus, schedules, prompts: registry }) {
      for (const prompt of prompts) registry?.register("calendar", prompt);
      registerCalendarActions(actions, bus);
      registerEventActions(actions, bus);
      registerFeedActions(actions, bus, options.rolePermissions);
      registerReminderActions({ actions, ...(schedules ? { schedules } : {}) });
    },
  };
}
