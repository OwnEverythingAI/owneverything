import type { z } from "zod";
import {
  weekdays,
  type BusinessCalendar,
  type TicketSlaPolicy,
  type TicketStatusCategory,
} from "@owneverything/contracts";

/**
 * Business-hour arithmetic for SLA targets (ADR 0053). Pure and browser-safe.
 * One window per weekday in one IANA time zone; holidays are not modelled.
 */
export type Calendar = z.infer<typeof BusinessCalendar>;
export type SlaPolicy = z.infer<typeof TicketSlaPolicy>;
type Category = z.infer<typeof TicketStatusCategory>;

const MINUTE = 60_000;
const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(timeZone: string) {
  let value = formatters.get(timeZone);
  if (!value) {
    value = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatters.set(timeZone, value);
  }
  return value;
}
function localParts(time: number, timeZone: string) {
  const out: Record<string, number> = {};
  for (const part of formatter(timeZone).formatToParts(new Date(time)))
    if (part.type !== "literal") out[part.type] = Number(part.value);
  return out as Record<
    "year" | "month" | "day" | "hour" | "minute" | "second",
    number
  >;
}
/** Milliseconds the zone is ahead of UTC at an instant. */
function offset(time: number, timeZone: string) {
  const p = localParts(time, timeZone);
  const local = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return local - (time - (((time % 1000) + 1000) % 1000));
}
/** The instant of a local wall-clock time. A time skipped by a daylight-saving gap resolves forward. */
function zoned(
  year: number,
  month: number,
  day: number,
  minutes: number,
  timeZone: string,
) {
  const wall = Date.UTC(year, month - 1, day) + minutes * MINUTE;
  return wall - offset(wall - offset(wall, timeZone), timeZone);
}
const clockMinutes = (value: string) =>
  Number(value.slice(0, 2)) * 60 + Number(value.slice(3, 5));

/** Business windows that end after `from`, clipped to start no earlier than it. */
function* windows(from: number, calendar: Calendar): Generator<[number, number]> {
  const start = localParts(from, calendar.timeZone);
  // About 40 years of days bounds a calendar with very few open hours.
  for (let index = 0; index < 14_700; index++) {
    const date = new Date(Date.UTC(start.year, start.month - 1, start.day + index));
    const day = weekdays[(date.getUTCDay() + 6) % 7]!;
    const hours = calendar.hours[day];
    if (!hours) continue;
    const [y, m, d] = [date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate()];
    const open = zoned(y, m, d, clockMinutes(hours.start), calendar.timeZone);
    const close = zoned(y, m, d, clockMinutes(hours.end), calendar.timeZone);
    if (close <= from || close <= open) continue;
    yield [Math.max(open, from), close];
  }
  throw new Error("The business calendar has no open hours in range");
}

/** The instant `minutes` business minutes after `from`. */
export function addBusinessMinutes(
  from: Date | string,
  minutes: number,
  calendar: Calendar,
): Date {
  const start = new Date(from).getTime();
  let remaining = Math.max(0, minutes) * MINUTE;
  for (const [open, close] of windows(start, calendar)) {
    if (remaining <= close - open) return new Date(open + remaining);
    remaining -= close - open;
  }
  /* c8 ignore next */
  throw new Error("unreachable");
}

/** Whole business minutes between two instants; zero when `to` is not later. */
export function businessMinutesBetween(
  from: Date | string,
  to: Date | string,
  calendar: Calendar,
): number {
  const start = new Date(from).getTime();
  const end = new Date(to).getTime();
  if (end <= start) return 0;
  let total = 0;
  for (const [open, close] of windows(start, calendar)) {
    if (open >= end) break;
    total += Math.min(close, end) - open;
  }
  return Math.floor(total / MINUTE);
}

/** SLA columns stored on a ticket row. */
export interface SlaColumns {
  slaPolicy: SlaPolicy | null;
  firstResponseDueAt: string | null;
  resolutionDueAt: string | null;
  firstRespondedAt: string | null;
  resolvedAt: string | null;
  slaPausedAt: string | null;
  slaPausedMinutes: number;
  firstResponseBreachedAt: string | null;
  resolutionBreachedAt: string | null;
}
export const emptySla: SlaColumns = {
  slaPolicy: null,
  firstResponseDueAt: null,
  resolutionDueAt: null,
  firstRespondedAt: null,
  resolvedAt: null,
  slaPausedAt: null,
  slaPausedMinutes: 0,
  firstResponseBreachedAt: null,
  resolutionBreachedAt: null,
};
export function pickSla(row: SlaColumns): SlaColumns {
  return {
    slaPolicy: row.slaPolicy,
    firstResponseDueAt: row.firstResponseDueAt,
    resolutionDueAt: row.resolutionDueAt,
    firstRespondedAt: row.firstRespondedAt,
    resolvedAt: row.resolvedAt,
    slaPausedAt: row.slaPausedAt,
    slaPausedMinutes: row.slaPausedMinutes,
    firstResponseBreachedAt: row.firstResponseBreachedAt,
    resolutionBreachedAt: row.resolutionBreachedAt,
  };
}

/** Due times: each target counted from creation, extended by paused business minutes. */
export function dueDates(
  createdAt: string,
  policy: SlaPolicy | null,
  pausedMinutes: number,
) {
  const due = (target: number | null) =>
    policy && target !== null
      ? addBusinessMinutes(createdAt, target + pausedMinutes, policy.calendar).toISOString()
      : null;
  return {
    firstResponseDueAt: due(policy?.firstResponseMinutes ?? null),
    resolutionDueAt: due(policy?.resolutionMinutes ?? null),
  };
}

/** Replace the policy (creation, priority or queue change) and recompute due times. Breach records stay. */
export function withPolicy(
  sla: SlaColumns,
  policy: SlaPolicy | null,
  createdAt: string,
): SlaColumns {
  return {
    ...sla,
    slaPolicy: policy,
    ...dueDates(createdAt, policy, sla.slaPausedMinutes),
  };
}

type Hold = "paused" | "stopped" | null;
const holdFor = (category: Category): Hold =>
  category === "pending"
    ? "paused"
    : category === "resolved" || category === "closed"
      ? "stopped"
      : null;

/**
 * Apply a status-category change. Pending pauses the clocks; resolved and
 * closed stop them. Leaving either adds the held business time to the pause
 * total, which extends both due times.
 */
export function withCategory(
  sla: SlaColumns,
  next: Category,
  now: string,
  createdAt: string,
): SlaColumns {
  const current: Hold = sla.resolvedAt ? "stopped" : sla.slaPausedAt ? "paused" : null;
  const target = holdFor(next);
  if (current === target) return sla;
  let pausedMinutes = sla.slaPausedMinutes;
  const heldSince = sla.resolvedAt ?? sla.slaPausedAt;
  if (current && heldSince && sla.slaPolicy)
    pausedMinutes += businessMinutesBetween(heldSince, now, sla.slaPolicy.calendar);
  const result: SlaColumns = {
    ...sla,
    slaPausedMinutes: pausedMinutes,
    resolvedAt: target === "stopped" ? now : null,
    slaPausedAt: target === "paused" ? now : null,
  };
  return pausedMinutes === sla.slaPausedMinutes
    ? result
    : { ...result, ...dueDates(createdAt, sla.slaPolicy, pausedMinutes) };
}

export type SlaState = "breached" | "due_soon" | "on_track" | "paused" | "none";
/** The SLA state shown in lists and counted on dashboards. */
export function slaState(
  ticket: {
    statusCategory: Category;
    sla: {
      policy: SlaPolicy | null;
      firstResponseDueAt: string | null;
      resolutionDueAt: string | null;
      firstRespondedAt: string | null;
      pausedAt: string | null;
      firstResponseBreachedAt: string | null;
      resolutionBreachedAt: string | null;
    };
  },
  now: Date,
): SlaState {
  const { sla } = ticket;
  if (!sla.policy || ticket.statusCategory === "resolved" || ticket.statusCategory === "closed")
    return "none";
  if (sla.pausedAt) return "paused";
  const active = [
    sla.firstRespondedAt ? null : sla.firstResponseDueAt,
    sla.resolutionDueAt,
  ].filter((value): value is string => value !== null);
  if (
    sla.firstResponseBreachedAt ||
    sla.resolutionBreachedAt ||
    active.some((due) => new Date(due) <= now)
  )
    return "breached";
  if (active.some((due) => new Date(due).getTime() <= now.getTime() + 60 * MINUTE))
    return "due_soon";
  return active.length ? "on_track" : "none";
}
