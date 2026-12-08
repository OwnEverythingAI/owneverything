import type { z } from "zod";
import type { ReportPeriod, ReportWindow, WeeklyCount } from "@owneverything/contracts";

const DAY = 86_400_000;
export const WEEK = 7 * DAY;

export interface Windows {
  window: z.infer<typeof ReportWindow>;
  previous: z.infer<typeof ReportPeriod>;
  /** Monday dates of the current window's weeks, oldest first. */
  weeks: string[];
}

const iso = (ms: number) => new Date(ms).toISOString();
const date = (ms: number) => iso(ms).slice(0, 10);

/**
 * The current window is `weeks` UTC weeks (Monday 00:00) ending with the week
 * that contains `through`, cut off at `now`. The previous window has the same
 * length and ends where the current one starts, shifted back by whole weeks,
 * so a partial current week is compared with the same part of a past week.
 */
export function reportWindows(
  input: { weeks: number; through?: string | undefined },
  now: Date,
): Windows {
  const today = date(now.getTime());
  const through = input.through ?? today;
  if (through > today) throw new RangeError("The report cannot end in the future");
  const day = Date.parse(`${through}T00:00:00.000Z`);
  const monday = day - ((new Date(day).getUTCDay() + 6) % 7) * DAY;
  const from = monday - (input.weeks - 1) * WEEK;
  const end = monday + WEEK;
  // A window always covers at least one millisecond.
  const to = Math.max(Math.min(end, now.getTime()), from + 1);
  const shift = input.weeks * WEEK;
  return {
    window: { from: iso(from), to: iso(to), weeks: input.weeks, partial: to < end },
    previous: { from: iso(from - shift), to: iso(to - shift) },
    weeks: Array.from({ length: input.weeks }, (_, i) => date(from + i * WEEK)),
  };
}

/**
 * Dense weekly values. A week that ended before the first record existed
 * (`since`), or any week when nothing was ever recorded, is "no data" (null),
 * not zero.
 */
export function fillWeeks(
  weeks: readonly string[],
  counts: readonly z.infer<typeof WeeklyCount>[],
  since: string | null,
): (number | null)[] {
  const byWeek = new Map(counts.map((c) => [c.weekStart, c.count]));
  const first = since === null ? null : Date.parse(since);
  return weeks.map((week) => {
    const start = Date.parse(`${week}T00:00:00.000Z`);
    if (first === null || start + WEEK <= first) return null;
    return byWeek.get(week) ?? 0;
  });
}

/** A windowed total, or null when nothing was recorded before the period ended. */
export function covered(
  value: number | null,
  period: { to: string },
  since: string | null,
): number | null {
  if (since === null || Date.parse(since) >= Date.parse(period.to)) return null;
  return value;
}
