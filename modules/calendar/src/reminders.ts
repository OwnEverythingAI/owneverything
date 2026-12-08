import { and, eq, ne } from "drizzle-orm";
import { z } from "zod";
import {
  ActionError,
  createNotifications,
  workspaceRole,
  type ServerPlugin,
} from "@owneverything/core";
import { calendarAccess } from "./access.ts";
import { loadOccurrences } from "./occurrences.ts";
import { calendarAttendees, calendars } from "./schema.ts";
import { DAY_MS } from "./time.ts";

/** The longest reminder offset events accept: seven days. */
const MAX_OFFSET_MS = 10_080 * 60_000;
/** Due occurrences handled per sweep; the next tick continues. */
const MAX_PER_SWEEP = 500;

export const DeliverReminders = z.strictObject({
  /** The sweep time; defaults to now. Tests pass a fixed instant. */
  at: z.iso.datetime().optional(),
});
export const DeliverRemindersResult = z.object({
  due: z.number().int(),
  created: z.number().int(),
});

const clip = (value: string, max: number) => {
  const line = value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim() || "Event";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

/**
 * Calendar reminders in the unified inbox (ADR 0054). A reminder is due from
 * the occurrence start minus its offset until the occurrence ends. A core
 * scheduled job (ADR 0053) sweeps once a minute in the worker that delivers
 * the outbox, so delivery is about a minute late at most; an occurrence that
 * ended while no worker ran is skipped. Recipients are the
 * organizer while they can still read the calendar, and member attendees who
 * have not declined (attendance grants read of the event). One notification
 * per recipient, occurrence and offset.
 */
export function registerReminderActions({
  actions,
  schedules,
}: Pick<Parameters<ServerPlugin["install"]>[0], "actions" | "schedules">) {
  actions.register("calendar", {
    name: "calendar.reminder.deliver",
    description:
      "Scheduled job only: create in-app notifications for occurrences whose reminder is due and that have not ended. Idempotent per recipient, occurrence and offset; service principals only.",
    permission: "calendar:remind",
    mutation: true,
    riskTier: "admin",
    input: DeliverReminders,
    output: DeliverRemindersResult,
    authorize: async (_input, ctx) => {
      if (ctx.actor.kind !== "service")
        throw new ActionError("FORBIDDEN", "Calendar reminders run as a service");
    },
    handler: async (input, ctx) => {
      const at = input.at ? Date.parse(input.at) : Date.now();
      const ids = (
        await ctx.tx
          .select({ id: calendars.id })
          .from(calendars)
          .where(eq(calendars.organizationId, ctx.organizationId))
      ).map((row) => row.id);
      const { rows } = await loadOccurrences(
        ctx.tx,
        ctx.organizationId,
        { calendarIds: ids, withReminders: true },
        at,
        at + MAX_OFFSET_MS + DAY_MS,
        5000,
      );
      const due = rows
        .filter(
          ({ event, occurrence }) =>
            event.reminderMinutes !== null &&
            at >= occurrence.startMs - event.reminderMinutes * 60_000 &&
            at < occurrence.endMs,
        )
        .slice(0, MAX_PER_SWEEP);
      let created = 0;
      for (const { event, occurrence } of due) {
        const attendees = await ctx.tx
          .select({ id: calendarAttendees.attendeeId })
          .from(calendarAttendees)
          .where(
            and(
              eq(calendarAttendees.organizationId, ctx.organizationId),
              eq(calendarAttendees.eventId, event.id),
              eq(calendarAttendees.kind, "member"),
              ne(calendarAttendees.response, "declined"),
            ),
          );
        const recipients = new Set(attendees.map((a) => a.id));
        const role = await workspaceRole(
          ctx.tx,
          ctx.organizationId,
          event.organizerId,
        );
        if (
          role &&
          (await calendarAccess(
            ctx.tx,
            ctx.organizationId,
            event.organizerId,
            role,
            event.calendarId,
          ))
        )
          recipients.add(event.organizerId);
        if (!recipients.size) continue;
        const starts = new Intl.DateTimeFormat("en-GB", {
          timeZone: event.timeZone,
          dateStyle: "medium",
          timeStyle: "short",
        }).format(occurrence.startMs);
        const result = await createNotifications(actions, ctx, {
          source: "calendar",
          kind: "reminder",
          recipientIds: [...recipients],
          title: `Reminder: ${clip(occurrence.title ?? event.title, 100)}`,
          summary: `Starts ${starts} (${event.timeZone})`,
          record: {
            module: "calendar",
            type: "event",
            id:
              event.recurrence.frequency === "none"
                ? event.id
                : `${event.id}@${occurrence.occurrenceDate}`,
          },
          dedupKey: `reminder:${event.id}:${occurrence.occurrenceDate}:${event.reminderMinutes}`,
        });
        created += result.created;
      }
      return { due: due.length, created };
    },
  });
  schedules?.register("calendar", {
    action: "calendar.reminder.deliver",
    intervalMs: 60_000,
    permissions: ["calendar:remind"],
  });
}
