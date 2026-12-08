import { and, eq, or } from "drizzle-orm";
import {
  ActionError,
  requireWorkspaceMember,
  type ActionContext,
  type DbExecutor,
  type WorkspaceRole,
} from "@owneverything/core";
import {
  calendarAttendees,
  calendarEvents,
  calendarGrants,
  calendars,
} from "./schema.ts";

export type Calendar = typeof calendars.$inferSelect;
export type CalendarEvent = typeof calendarEvents.$inferSelect;
export type Access = "owner" | "edit" | "view";

/** Workspace ownership confers nothing on personal calendars (ADR 0050). */
export function accessFor(
  calendar: Calendar,
  userId: string,
  role: WorkspaceRole,
  grant: "view" | "edit" | undefined,
): Access | null {
  if (calendar.kind === "team") return role === "viewer" ? "view" : "edit";
  if (calendar.ownerId === userId) return "owner";
  if (grant === "edit") return role === "viewer" ? "view" : "edit";
  if (grant === "view" || calendar.visibility === "workspace") return "view";
  return null;
}

/** May change events: owner or editor role and owner or edit access. */
export const canWrite = (access: Access | null, role: WorkspaceRole) =>
  role !== "viewer" && (access === "owner" || access === "edit");

export const unavailableCalendar = () =>
  new ActionError("NOT_FOUND", "Calendar is not available");
export const unavailableEvent = () =>
  new ActionError("NOT_FOUND", "Event is not available");

/** Every calendar this member can read, with effective access. */
export async function readableCalendars(
  tx: DbExecutor,
  organizationId: string,
  userId: string,
  role: WorkspaceRole,
) {
  const rows = await tx
    .select({ calendar: calendars, grant: calendarGrants.access })
    .from(calendars)
    .leftJoin(
      calendarGrants,
      and(
        eq(calendarGrants.organizationId, calendars.organizationId),
        eq(calendarGrants.calendarId, calendars.id),
        eq(calendarGrants.userId, userId),
      ),
    )
    .where(
      and(
        eq(calendars.organizationId, organizationId),
        or(
          eq(calendars.kind, "team"),
          eq(calendars.ownerId, userId),
          eq(calendars.visibility, "workspace"),
          eq(calendarGrants.userId, userId),
        ),
      ),
    )
    .limit(2000);
  const result = new Map<string, { calendar: Calendar; access: Access }>();
  for (const row of rows) {
    const access = accessFor(row.calendar, userId, role, row.grant ?? undefined);
    if (access) result.set(row.calendar.id, { calendar: row.calendar, access });
  }
  return result;
}

export async function calendarAccess(
  tx: DbExecutor,
  organizationId: string,
  userId: string,
  role: WorkspaceRole,
  calendarId: string,
  lock = false,
) {
  const query = tx
    .select()
    .from(calendars)
    .where(
      and(
        eq(calendars.organizationId, organizationId),
        eq(calendars.id, calendarId),
      ),
    );
  const [calendar] = await (lock ? query.for("update") : query);
  if (!calendar) return null;
  const [grant] = await tx
    .select({ access: calendarGrants.access })
    .from(calendarGrants)
    .where(
      and(
        eq(calendarGrants.organizationId, organizationId),
        eq(calendarGrants.calendarId, calendarId),
        eq(calendarGrants.userId, userId),
      ),
    );
  const access = accessFor(calendar, userId, role, grant?.access);
  return access ? { calendar, access } : null;
}

/** A current person and their role; agents and services are rejected. */
export async function member(ctx: ActionContext) {
  return { userId: ctx.actor.id, role: await requireWorkspaceMember(ctx) };
}

/**
 * Event access for the acting member. Attending an event grants read of that
 * event only, never of its calendar. Creators keep edit rights while they can
 * still read the calendar.
 */
export async function eventAccess(
  ctx: ActionContext,
  eventId: string,
  lock = false,
) {
  const { userId, role } = await member(ctx);
  const query = ctx.tx
    .select()
    .from(calendarEvents)
    .where(
      and(
        eq(calendarEvents.organizationId, ctx.organizationId),
        eq(calendarEvents.id, eventId),
      ),
    );
  const [event] = await (lock ? query.for("update") : query);
  if (!event) throw unavailableEvent();
  const calendar = await calendarAccess(
    ctx.tx,
    ctx.organizationId,
    userId,
    role,
    event.calendarId,
  );
  const [attendance] = await ctx.tx
    .select()
    .from(calendarAttendees)
    .where(
      and(
        eq(calendarAttendees.organizationId, ctx.organizationId),
        eq(calendarAttendees.eventId, eventId),
        eq(calendarAttendees.kind, "member"),
        eq(calendarAttendees.attendeeId, userId),
      ),
    );
  if (!calendar && !attendance) throw unavailableEvent();
  const creator =
    event.createdBy.kind === "user" && event.createdBy.id === userId;
  const editable =
    role !== "viewer" &&
    calendar !== null &&
    (canWrite(calendar.access, role) || creator);
  return { event, calendar, attendance: attendance ?? null, editable, userId, role };
}
