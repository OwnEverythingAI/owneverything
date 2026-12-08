import { sql } from "drizzle-orm";
import {
  boolean,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type { Actor } from "@owneverything/contracts";
import type { z } from "zod";

const instant = (name: string) =>
  timestamp(name, { withTimezone: true, mode: "date" });

/** One team calendar per workspace and one personal calendar per member. */
export const calendars = pgTable(
  "calendar_calendars",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    kind: text("kind").$type<"team" | "personal">().notNull(),
    name: text("name").notNull(),
    color: text("color").notNull(),
    /** Null for the team calendar, which belongs to the workspace. */
    ownerId: text("owner_id"),
    visibility: text("visibility").$type<"workspace" | "private">().notNull(),
    createdAt: instant("created_at").notNull().defaultNow(),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    uniqueIndex("calendar_team_idx")
      .on(t.organizationId)
      .where(sql`kind = 'team'`),
    uniqueIndex("calendar_personal_idx")
      .on(t.organizationId, t.ownerId)
      .where(sql`kind = 'personal'`),
  ],
);

/** Explicit per-member grants on a personal calendar (ADR 0011 style). */
export const calendarGrants = pgTable(
  "calendar_grants",
  {
    organizationId: text("organization_id").notNull(),
    calendarId: uuid("calendar_id").notNull(),
    userId: text("user_id").notNull(),
    access: text("access").$type<"view" | "edit">().notNull(),
    grantedBy: text("granted_by").notNull(),
    grantedAt: instant("granted_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.calendarId, t.userId] }),
    foreignKey({
      columns: [t.organizationId, t.calendarId],
      foreignColumns: [calendars.organizationId, calendars.id],
    }).onDelete("cascade"),
    index("calendar_grant_user_idx").on(t.organizationId, t.userId),
  ],
);

export type StoredRecurrence =
  | { frequency: "none" }
  | { frequency: "daily"; until: string | null }
  | { frequency: "weekly"; weekdays: number[]; until: string | null }
  | { frequency: "monthly"; until: string | null };

/**
 * Wall-clock fields in `time_zone` are the source of truth; `start_at` and
 * `end_at` are the matching UTC instants of the first occurrence, and
 * `series_end_at` bounds range queries (null when a series never ends).
 */
export const calendarEvents = pgTable(
  "calendar_events",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    calendarId: uuid("calendar_id").notNull(),
    title: text("title").notNull(),
    description: text("description").notNull(),
    allDay: boolean("all_day").notNull(),
    timeZone: text("time_zone").notNull(),
    startDate: text("start_date").notNull(),
    startTime: text("start_time"),
    endDate: text("end_date").notNull(),
    endTime: text("end_time"),
    startAt: instant("start_at").notNull(),
    endAt: instant("end_at").notNull(),
    seriesEndAt: instant("series_end_at"),
    location: text("location").notNull(),
    recurrence: jsonb("recurrence").$type<StoredRecurrence>().notNull(),
    reminderMinutes: integer("reminder_minutes"),
    links: jsonb("links")
      .$type<{ kind: "project" | "deal" | "ticket" | "document"; id: string }[]>()
      .notNull(),
    organizerId: text("organizer_id").notNull(),
    createdBy: jsonb("created_by").$type<z.infer<typeof Actor>>().notNull(),
    createdAt: instant("created_at").notNull().defaultNow(),
    updatedAt: instant("updated_at").notNull().defaultNow(),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    foreignKey({
      columns: [t.organizationId, t.calendarId],
      foreignColumns: [calendars.organizationId, calendars.id],
    }),
    index("calendar_event_range_idx").on(
      t.organizationId,
      t.calendarId,
      t.startAt,
    ),
    index("calendar_event_series_end_idx").on(t.organizationId, t.seriesEndAt),
  ],
);

/** One row per changed or cancelled occurrence, keyed by its original local date. */
export const calendarOverrides = pgTable(
  "calendar_overrides",
  {
    organizationId: text("organization_id").notNull(),
    eventId: uuid("event_id").notNull(),
    occurrenceDate: text("occurrence_date").notNull(),
    cancelled: boolean("cancelled").notNull().default(false),
    title: text("title"),
    location: text("location"),
    startDate: text("start_date"),
    startTime: text("start_time"),
    endDate: text("end_date"),
    endTime: text("end_time"),
  },
  (t) => [
    primaryKey({
      columns: [t.organizationId, t.eventId, t.occurrenceDate],
    }),
    foreignKey({
      columns: [t.organizationId, t.eventId],
      foreignColumns: [calendarEvents.organizationId, calendarEvents.id],
    }).onDelete("cascade"),
  ],
);

/** Members respond for themselves; contacts are references without a response. */
export const calendarAttendees = pgTable(
  "calendar_attendees",
  {
    organizationId: text("organization_id").notNull(),
    eventId: uuid("event_id").notNull(),
    kind: text("kind").$type<"member" | "contact">().notNull(),
    attendeeId: text("attendee_id").notNull(),
    response: text("response").notNull().default("needs_action"),
    respondedAt: instant("responded_at"),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    primaryKey({
      columns: [t.organizationId, t.eventId, t.kind, t.attendeeId],
    }),
    foreignKey({
      columns: [t.organizationId, t.eventId],
      foreignColumns: [calendarEvents.organizationId, calendarEvents.id],
    }).onDelete("cascade"),
    index("calendar_attendee_idx").on(t.organizationId, t.kind, t.attendeeId),
  ],
);

/** Subscription tokens: one row per version; only the active row keeps a SHA-256 hash. */
export const calendarFeeds = pgTable(
  "calendar_feeds",
  {
    organizationId: text("organization_id").notNull(),
    userId: text("user_id").notNull(),
    calendarId: uuid("calendar_id").notNull(),
    version: integer("version").notNull(),
    tokenHash: text("token_hash"),
    createdAt: instant("created_at").notNull().defaultNow(),
    revokedAt: instant("revoked_at"),
  },
  (t) => [
    primaryKey({
      columns: [t.organizationId, t.userId, t.calendarId, t.version],
    }),
    foreignKey({
      columns: [t.organizationId, t.calendarId],
      foreignColumns: [calendars.organizationId, calendars.id],
    }),
    uniqueIndex("calendar_feed_token_idx").on(t.tokenHash),
    uniqueIndex("calendar_feed_active_idx")
      .on(t.organizationId, t.userId, t.calendarId)
      .where(sql`revoked_at is null`),
  ],
);
