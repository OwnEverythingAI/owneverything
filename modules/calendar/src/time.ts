/**
 * Time-zone arithmetic for the server (ADR 0050). Instants are milliseconds
 * since the epoch in UTC; wall-clock values are always interpreted in an
 * explicit IANA zone through Intl, never in the server's local zone. Date-only
 * arithmetic works on `YYYY-MM-DD` strings through UTC noon, so it cannot be
 * affected by daylight-saving transitions.
 */
export const DAY_MS = 86_400_000;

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

function wallClock(ms: number, timeZone: string) {
  const parts: Record<string, number> = {};
  for (const part of formatter(timeZone).formatToParts(new Date(ms)))
    if (part.type !== "literal") parts[part.type] = Number(part.value);
  return {
    year: parts["year"]!,
    month: parts["month"]!,
    day: parts["day"]!,
    hour: parts["hour"]! % 24,
    minute: parts["minute"]!,
    second: parts["second"]!,
  };
}

/** The zone's offset from UTC at an instant, in milliseconds. */
export function zoneOffset(ms: number, timeZone: string): number {
  const p = wallClock(ms, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

const pad = (n: number, width = 2) => String(n).padStart(width, "0");

/** The wall-clock date and minute of an instant in a zone. */
export function zonedWallTime(ms: number, timeZone: string) {
  const p = wallClock(ms, timeZone);
  return {
    date: `${pad(p.year, 4)}-${pad(p.month)}-${pad(p.day)}`,
    time: `${pad(p.hour)}:${pad(p.minute)}`,
  };
}

/**
 * The instant of a wall-clock time in a zone. An ambiguous time (when clocks
 * go back) resolves to its first occurrence; a time skipped when clocks go
 * forward resolves to the same distance after the gap, as RFC 5545 requires.
 */
export function zonedInstant(date: string, time: string, timeZone: string) {
  const [year, month, day] = date.split("-").map(Number) as [
    number,
    number,
    number,
  ];
  const [hour, minute] = time.split(":").map(Number) as [number, number];
  const local = Date.UTC(year, month - 1, day, hour, minute);
  const first = zoneOffset(local, timeZone);
  const guess = local - first;
  const second = zoneOffset(guess, timeZone);
  if (second === first) return guess;
  const retry = local - second;
  if (zoneOffset(retry, timeZone) === second) return retry;
  return Math.max(guess, retry);
}

function noon(date: string) {
  return Date.parse(`${date}T12:00:00Z`);
}
export function isoDate(ms: number) {
  return new Date(ms).toISOString().slice(0, 10);
}
export function addDays(date: string, days: number) {
  return isoDate(noon(date) + days * DAY_MS);
}
export function daysBetween(from: string, to: string) {
  return Math.round((noon(to) - noon(from)) / DAY_MS);
}
/** ISO weekday of a date: Monday 1 … Sunday 7. */
export function weekday(date: string) {
  return ((new Date(noon(date)).getUTCDay() + 6) % 7) + 1;
}
/** The given day of the month `months` after `date`'s month, or null when that month is too short. */
export function monthDay(date: string, months: number, day: number) {
  const [year, month] = date.split("-").map(Number) as [number, number];
  const target = new Date(Date.UTC(year, month - 1 + months, day, 12));
  const expectedMonth = (((month - 1 + months) % 12) + 12) % 12;
  if (target.getUTCMonth() !== expectedMonth) return null;
  return isoDate(target.getTime());
}
export function monthsBetween(from: string, to: string) {
  const [fy, fm] = from.split("-").map(Number) as [number, number];
  const [ty, tm] = to.split("-").map(Number) as [number, number];
  return (ty - fy) * 12 + (tm - fm);
}
