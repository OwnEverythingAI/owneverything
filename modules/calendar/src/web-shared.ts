import { z } from "zod";
import {
  CalendarOccurrence,
  CalendarRecord,
} from "@owneverything/contracts";

/**
 * Browser helpers. Display happens in the viewer's own zone, which is the
 * browser's local time; the server never relies on local time (ADR 0050).
 */
export type Occurrence = z.infer<typeof CalendarOccurrence>;
export type Calendar = z.infer<typeof CalendarRecord>;
export type View = "month" | "week" | "agenda";

export const errorText = (cause: unknown) =>
  cause instanceof Error ? cause.message : String(cause);

const pad = (n: number) => String(n).padStart(2, "0");
export function localDay(date: Date = new Date()) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
export function localTime(date: Date) {
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
/** Local midnight of a `YYYY-MM-DD` day. */
export function dayStart(day: string) {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  return new Date(y, m - 1, d);
}
export function shiftDay(day: string, days: number) {
  const date = dayStart(day);
  date.setDate(date.getDate() + days);
  return localDay(date);
}
export function shiftMonth(day: string, months: number) {
  const date = dayStart(day);
  date.setDate(1);
  date.setMonth(date.getMonth() + months);
  return localDay(date);
}
/** Monday of the week containing `day`. */
export function weekStart(day: string) {
  const date = dayStart(day);
  return shiftDay(day, -((date.getDay() + 6) % 7));
}
export function monthGrid(day: string) {
  const first = weekStart(`${day.slice(0, 7)}-01`);
  return Array.from({ length: 42 }, (_, n) => shiftDay(first, n));
}
export const AGENDA_DAYS = 30;
/** The days a view shows. */
export function viewDays(view: View, anchor: string) {
  if (view === "month") return monthGrid(anchor);
  if (view === "week") {
    const first = weekStart(anchor);
    return Array.from({ length: 7 }, (_, n) => shiftDay(first, n));
  }
  return Array.from({ length: AGENDA_DAYS }, (_, n) => shiftDay(anchor, n));
}
export function step(view: View, anchor: string, by: 1 | -1) {
  if (view === "month") return shiftMonth(anchor, by);
  if (view === "week") return shiftDay(anchor, 7 * by);
  return shiftDay(anchor, AGENDA_DAYS * by);
}

/** Local days an occurrence covers in the viewer's zone. All-day events keep their own dates. */
export function coveredDays(o: Occurrence) {
  if (o.allDay) return { first: o.startDate, last: o.endDate };
  const start = new Date(o.start);
  const end = new Date(Date.parse(o.end) - 1);
  return { first: localDay(start), last: localDay(end < start ? start : end) };
}
export function onDay(o: Occurrence, day: string) {
  const { first, last } = coveredDays(o);
  return first <= day && day <= last;
}

export const format = {
  day: (day: string, options: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat(undefined, options).format(dayStart(day)),
  time: (iso: string) =>
    new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(
      new Date(iso),
    ),
};
export function rangeLabel(view: View, anchor: string) {
  if (view === "month") return format.day(anchor, { month: "long", year: "numeric" });
  const days = viewDays(view, anchor);
  const first = days[0]!;
  const last = days.at(-1)!;
  const sameYear = first.slice(0, 4) === last.slice(0, 4);
  return `${format.day(first, { month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }) })} – ${format.day(last, { month: "short", day: "numeric", year: "numeric" })}`;
}
export function whenLabel(o: Occurrence) {
  if (o.allDay)
    return o.startDate === o.endDate
      ? "All day"
      : `All day · until ${format.day(o.endDate, { month: "short", day: "numeric" })}`;
  return `${format.time(o.start)} – ${format.time(o.end)}`;
}

export const responseLabels: Record<string, string> = {
  needs_action: "Not answered",
  accepted: "Going",
  tentative: "Maybe",
  declined: "Not going",
};
export const colors = ["blue", "green", "amber", "rose", "violet", "slate"] as const;

/** The record ID of one occurrence: `<event>` or `<event>@<original date>`. */
export function occurrenceRecordId(o: Pick<Occurrence, "eventId" | "occurrenceDate" | "recurring">) {
  return o.recurring ? `${o.eventId}@${o.occurrenceDate}` : o.eventId;
}
export function parseRecordId(id: string) {
  const [eventId, date] = id.split("@");
  return {
    eventId: eventId ?? "",
    date: date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : null,
  };
}

export const CalendarViewState = z.object({
  view: z.enum(["month", "week", "agenda"]).catch("month"),
  anchor: z.iso.date().optional().catch(undefined),
  hidden: z.array(z.uuid()).max(50).catch([]),
});

export function browserTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}
export function timeZones(): string[] {
  try {
    return (Intl as unknown as { supportedValuesOf(key: string): string[] }).supportedValuesOf(
      "timeZone",
    );
  } catch {
    return ["UTC"];
  }
}
