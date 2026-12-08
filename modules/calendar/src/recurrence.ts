import type { StoredRecurrence } from "./schema.ts";
import {
  addDays,
  DAY_MS,
  daysBetween,
  isoDate,
  monthDay,
  monthsBetween,
  weekday,
  zonedInstant,
  zonedWallTime,
} from "./time.ts";

/** An occurrence may be moved at most this far from its original date. */
export const MOVE_LIMIT_DAYS = 31;
/** Events and their occurrences last at most this long. */
export const MAX_DURATION_DAYS = 31;
/** Candidate dates examined per series in one expansion. */
const SCAN_LIMIT = 10_000;

export interface OccurrenceOverride {
  cancelled: boolean;
  title: string | null;
  location: string | null;
  startDate: string | null;
  startTime: string | null;
  endDate: string | null;
  endTime: string | null;
}
export interface Series {
  allDay: boolean;
  timeZone: string;
  startDate: string;
  startTime: string | null;
  /** Inclusive for all-day events. */
  endDate: string;
  endTime: string | null;
  recurrence: StoredRecurrence;
  overrides?: ReadonlyMap<string, OccurrenceOverride>;
}
export interface Occurrence {
  occurrenceDate: string;
  startMs: number;
  endMs: number;
  /** Local dates in the event's zone; the end date is inclusive. */
  startDate: string;
  endDate: string;
  overridden: boolean;
  title: string | null;
  location: string | null;
}

/** Instants of an event that starts and ends at these wall-clock values. */
export function wallInstants(
  series: Pick<Series, "allDay" | "timeZone">,
  start: { date: string; time: string | null },
  end: { date: string; time: string | null },
) {
  if (series.allDay)
    return {
      startMs: zonedInstant(start.date, "00:00", series.timeZone),
      endMs: zonedInstant(addDays(end.date, 1), "00:00", series.timeZone),
    };
  return {
    startMs: zonedInstant(start.date, start.time!, series.timeZone),
    endMs: zonedInstant(end.date, end.time!, series.timeZone),
  };
}

function firstInstants(series: Series) {
  return wallInstants(
    series,
    { date: series.startDate, time: series.startTime },
    { date: series.endDate, time: series.endTime },
  );
}

/** The unmodified occurrence on a generated date: same wall-clock start and exact duration. */
function defaultOccurrence(series: Series, date: string, durationMs: number) {
  if (series.allDay) {
    const endDate = addDays(date, daysBetween(series.startDate, series.endDate));
    return {
      startMs: zonedInstant(date, "00:00", series.timeZone),
      endMs: zonedInstant(addDays(endDate, 1), "00:00", series.timeZone),
      startDate: date,
      endDate,
    };
  }
  const startMs = zonedInstant(date, series.startTime!, series.timeZone);
  const endMs = startMs + durationMs;
  return {
    startMs,
    endMs,
    startDate: date,
    endDate: zonedWallTime(endMs - 1, series.timeZone).date,
  };
}

function until(series: Series) {
  return series.recurrence.frequency === "none"
    ? series.startDate
    : series.recurrence.until;
}

/** Whether the series rule produces an occurrence on this local date. */
export function generatesDate(series: Series, date: string): boolean {
  const last = until(series);
  if (date < series.startDate || (last !== null && date > last)) return false;
  const rule = series.recurrence;
  switch (rule.frequency) {
    case "none":
      return date === series.startDate;
    case "daily":
      return true;
    case "weekly":
      return rule.weekdays.includes(weekday(date));
    case "monthly":
      return date.slice(8) === series.startDate.slice(8);
  }
}

/** Candidate dates on or after `from`, in order. */
function* candidates(series: Series, from: string): Generator<string> {
  const rule = series.recurrence;
  const begin = from > series.startDate ? from : series.startDate;
  if (rule.frequency === "none") {
    yield series.startDate;
    return;
  }
  if (rule.frequency === "monthly") {
    const day = Number(series.startDate.slice(8));
    for (let m = Math.max(0, monthsBetween(series.startDate, begin) - 1); ; m++) {
      const date = monthDay(series.startDate, m, day);
      if (date && date >= begin) yield date;
    }
  }
  for (let date = begin; ; date = addDays(date, 1))
    if (rule.frequency === "daily" || rule.weekdays.includes(weekday(date)))
      yield date;
}

/** The last instant any occurrence can end, or null for an unending series. Used to bound queries. */
export function seriesEnd(series: Series): number | null {
  const first = firstInstants(series);
  const last = until(series);
  if (last === null) return null;
  return defaultOccurrence(series, last, first.endMs - first.startMs).endMs;
}

export function firstOccurrence(series: Series) {
  return firstInstants(series);
}

/**
 * Occurrences overlapping `[fromMs, toMs)`, ordered by start, with overrides
 * and cancellations applied. Returns at most `limit`; `truncated` reports more.
 */
export function expand(
  series: Series,
  fromMs: number,
  toMs: number,
  limit = 1000,
): { occurrences: Occurrence[]; truncated: boolean } {
  const first = firstInstants(series);
  const duration = first.endMs - first.startMs;
  const margin = MOVE_LIMIT_DAYS * DAY_MS;
  const scanFrom = isoDate(fromMs - duration - margin - 2 * DAY_MS);
  const stopAt = toMs + margin;
  const last = until(series);
  const found: Occurrence[] = [];
  let scanned = 0;
  let truncated = false;
  for (const date of candidates(series, scanFrom)) {
    if (last !== null && date > last) break;
    if (++scanned > SCAN_LIMIT) {
      truncated = true;
      break;
    }
    const base = defaultOccurrence(series, date, duration);
    if (base.startMs >= stopAt) break;
    const override = series.overrides?.get(date);
    if (override?.cancelled) continue;
    let times = base;
    if (override?.startDate && override.endDate) {
      const moved = wallInstants(
        series,
        { date: override.startDate, time: override.startTime },
        { date: override.endDate, time: override.endTime },
      );
      times = {
        ...moved,
        startDate: override.startDate,
        endDate: series.allDay
          ? override.endDate
          : zonedWallTime(moved.endMs - 1, series.timeZone).date,
      };
    }
    if (times.startMs < toMs && times.endMs > fromMs)
      found.push({
        occurrenceDate: date,
        ...times,
        overridden: Boolean(override),
        title: override?.title ?? null,
        location: override?.location ?? null,
      });
    if (found.length > limit * 2) break;
  }
  found.sort((a, b) => a.startMs - b.startMs || a.occurrenceDate.localeCompare(b.occurrenceDate));
  if (found.length > limit) {
    truncated = true;
    found.length = limit;
  }
  return { occurrences: found, truncated };
}
