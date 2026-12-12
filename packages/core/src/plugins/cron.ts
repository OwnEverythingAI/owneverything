const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const FOUR_YEAR_SEARCH_DAYS = 4 * 366;

const MONTH_ALIASES: Readonly<Record<string, number>> = {
  JAN: 1,
  FEB: 2,
  MAR: 3,
  APR: 4,
  MAY: 5,
  JUN: 6,
  JUL: 7,
  AUG: 8,
  SEP: 9,
  OCT: 10,
  NOV: 11,
  DEC: 12,
};

const WEEKDAY_ALIASES: Readonly<Record<string, number>> = {
  SUN: 0,
  MON: 1,
  TUE: 2,
  WED: 3,
  THU: 4,
  FRI: 5,
  SAT: 6,
};

const FORMATTER_WEEKDAY_TO_INDEX: Readonly<Record<string, number>> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const formatterCache = new Map<string, Intl.DateTimeFormat>();

const SUPPORTED_IANA_TIMEZONES: ReadonlySet<string> = new Set([
  ...Intl.supportedValuesOf("timeZone"),
  "UTC",
  "Etc/UTC",
]);

function getFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatterCache.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    formatterCache.set(timeZone, formatter);
  }
  return formatter;
}

export interface CronField {
  readonly raw: string;
  readonly isWildcard: boolean;
  readonly values: ReadonlySet<number>;
}

export interface ParsedCronExpression {
  readonly expression: string;
  readonly timeZone: string;
  readonly minute: CronField;
  readonly hour: CronField;
  readonly dayOfMonth: CronField;
  readonly month: CronField;
  readonly dayOfWeek: CronField;
}

interface ZonedParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly weekday: number;
  readonly hour: number;
  readonly minute: number;
}

function getZonedParts(utcMs: number, timeZone: string): ZonedParts {
  const parts = getFormatter(timeZone).formatToParts(new Date(utcMs));
  let year = 0;
  let month = 0;
  let day = 0;
  let weekday = -1;
  let hour = 0;
  let minute = 0;

  for (const part of parts) {
    switch (part.type) {
      case "year":
        year = Number.parseInt(part.value, 10);
        break;
      case "month":
        month = Number.parseInt(part.value, 10);
        break;
      case "day":
        day = Number.parseInt(part.value, 10);
        break;
      case "weekday":
        weekday = FORMATTER_WEEKDAY_TO_INDEX[part.value] ?? -1;
        break;
      case "hour": {
        const parsedHour = Number.parseInt(part.value, 10);
        hour = parsedHour === 24 ? 0 : parsedHour;
        break;
      }
      case "minute":
        minute = Number.parseInt(part.value, 10);
        break;
    }
  }

  if (weekday < 0) {
    throw new Error(`Unable to resolve weekday for timezone "${timeZone}"`);
  }

  return { year, month, day, weekday, hour, minute };
}

/** Returns true when `timeZone` is a valid IANA timezone supported by `Intl`. */
export function isValidIanaTimeZone(timeZone: string): boolean {
  if (
    typeof timeZone !== "string" ||
    timeZone.length === 0 ||
    timeZone.trim() !== timeZone ||
    !SUPPORTED_IANA_TIMEZONES.has(timeZone)
  ) {
    return false;
  }
  try {
    getFormatter(timeZone);
    return true;
  } catch {
    return false;
  }
}

function parseValueToken(
  token: string,
  min: number,
  max: number,
  aliases?: Readonly<Record<string, number>>,
): number {
  const upper = token.toUpperCase();
  if (aliases && Object.hasOwn(aliases, upper)) {
    return aliases[upper]!;
  }
  if (!/^\d+$/.test(token)) {
    throw new Error(`Invalid cron token "${token}"`);
  }
  const value = Number.parseInt(token, 10);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(
      `Cron value ${value} out of range [${min}, ${max}] in "${token}"`,
    );
  }
  return value;
}

function parseField(
  rawField: string,
  fieldName: string,
  min: number,
  max: number,
  options: {
    aliases?: Readonly<Record<string, number>>;
    normalize?: (value: number) => number;
  } = {},
): CronField {
  const raw = rawField.trim();
  if (!raw) {
    throw new Error(`Empty cron ${fieldName} field`);
  }

  const values = new Set<number>();
  const addValue = (v: number) => {
    values.add(options.normalize ? options.normalize(v) : v);
  };

  const segments = raw.split(",");
  for (const segment of segments) {
    if (!segment) {
      throw new Error(`Invalid empty segment in cron ${fieldName}: "${raw}"`);
    }

    const slashParts = segment.split("/");
    if (slashParts.length > 2) {
      throw new Error(`Invalid step syntax in cron ${fieldName}: "${segment}"`);
    }

    const rangePart = slashParts[0]!;
    const stepPart = slashParts[1];
    let step = 1;
    if (stepPart !== undefined) {
      if (!/^\d+$/.test(stepPart)) {
        throw new Error(`Invalid cron step "${stepPart}" in ${fieldName}`);
      }
      step = Number.parseInt(stepPart, 10);
      if (!Number.isSafeInteger(step) || step <= 0) {
        throw new Error(`Cron step must be a positive integer in ${fieldName}`);
      }
    }

    if (rangePart === "*") {
      for (let v = min; v <= max; v += step) {
        addValue(v);
      }
      continue;
    }

    const dashParts = rangePart.split("-");
    if (dashParts.length > 2) {
      throw new Error(
        `Invalid range syntax in cron ${fieldName}: "${rangePart}"`,
      );
    }

    if (dashParts.length === 1) {
      if (stepPart !== undefined) {
        throw new Error(
          `Unsupported step without range or wildcard in cron ${fieldName}: "${segment}"`,
        );
      }
      const single = parseValueToken(
        dashParts[0]!,
        min,
        max,
        options.aliases,
      );
      addValue(single);
      continue;
    }

    const start = parseValueToken(dashParts[0]!, min, max, options.aliases);
    const end = parseValueToken(dashParts[1]!, min, max, options.aliases);
    if (start > end) {
      throw new Error(
        `Invalid descending range "${rangePart}" in cron ${fieldName}`,
      );
    }
    for (let v = start; v <= end; v += step) {
      addValue(v);
    }
  }

  if (values.size === 0) {
    throw new Error(`Cron ${fieldName} field matched no values: "${raw}"`);
  }

  let isFullRangeStep1 = false;
  if (segments.length === 1) {
    const slashParts = segments[0]!.split("/");
    const rangePart = slashParts[0]!;
    const stepPart = slashParts[1];
    const stepIsOne =
      stepPart === undefined || Number.parseInt(stepPart, 10) === 1;
    if (stepIsOne) {
      if (rangePart === "*") {
        isFullRangeStep1 = true;
      } else {
        const dashParts = rangePart.split("-");
        if (dashParts.length === 2) {
          const start = parseValueToken(
            dashParts[0]!,
            min,
            max,
            options.aliases,
          );
          const end = parseValueToken(
            dashParts[1]!,
            min,
            max,
            options.aliases,
          );
          if (start === min && (end === max || (fieldName === "dayOfWeek" && end === 6))) {
            isFullRangeStep1 = true;
          }
        }
      }
    }
  }

  return {
    raw,
    isWildcard: raw === "*" || raw === "*/1" || isFullRangeStep1,
    values,
  };
}

function parseFields(expression: string, timeZone: string): ParsedCronExpression {
  if (!isValidIanaTimeZone(timeZone)) {
    throw new Error(`Invalid IANA timezone: "${timeZone}"`);
  }
  const trimmed = expression.trim();
  if (!trimmed) {
    throw new Error("Cron expression cannot be empty");
  }
  const fields = trimmed.split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(
      `Cron expression must have exactly 5 fields, got ${fields.length}`,
    );
  }

  return {
    expression: trimmed,
    timeZone,
    minute: parseField(fields[0]!, "minute", 0, 59),
    hour: parseField(fields[1]!, "hour", 0, 23),
    dayOfMonth: parseField(fields[2]!, "dayOfMonth", 1, 31),
    month: parseField(fields[3]!, "month", 1, 12, { aliases: MONTH_ALIASES }),
    dayOfWeek: parseField(fields[4]!, "dayOfWeek", 0, 7, {
      aliases: WEEKDAY_ALIASES,
      normalize: (v) => (v === 7 ? 0 : v),
    }),
  };
}

function matchesDay(
  parsed: ParsedCronExpression,
  dayOfMonth: number,
  dayOfWeek: number,
): boolean {
  const domMatch = parsed.dayOfMonth.values.has(dayOfMonth);
  const dowMatch = parsed.dayOfWeek.values.has(dayOfWeek);
  const domStar = parsed.dayOfMonth.raw === "*";
  const dowStar = parsed.dayOfWeek.raw === "*";
  if (domStar && dowStar) return true;
  if (domStar) return dowMatch;
  if (dowStar) return domMatch;
  return domMatch || dowMatch;
}

function isSecondFallBackOccurrence(utcMs: number, timeZone: string): boolean {
  const current = getZonedParts(utcMs, timeZone);
  for (const deltaMs of [3_600_000, 1_800_000]) {
    const prev = getZonedParts(utcMs - deltaMs, timeZone);
    if (
      prev.year === current.year &&
      prev.month === current.month &&
      prev.day === current.day &&
      prev.hour === current.hour &&
      prev.minute === current.minute
    ) {
      return true;
    }
  }
  return false;
}

function ceilToNextMinuteMs(after: Date): number {
  const ms = after.getTime();
  if (Number.isNaN(ms)) {
    throw new Error("Invalid reference date for cron evaluation");
  }
  return Math.floor(ms / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
}

function findNextCronRunAt(
  parsed: ParsedCronExpression,
  after: Date,
  searchDays: number,
): Date {
  let cursorMs = ceilToNextMinuteMs(after);
  const limitMs = cursorMs + searchDays * DAY_MS;

  while (cursorMs <= limitMs) {
    const parts = getZonedParts(cursorMs, parsed.timeZone);

    if (
      !parsed.month.values.has(parts.month) ||
      !matchesDay(parsed, parts.day, parts.weekday)
    ) {
      // Advance toward the end of the non-matching zoned day without skipping
      // across the next calendar day even under +/-2h DST transitions.
      let jumpMinutes: number;
      if (parts.hour < 21) {
        jumpMinutes = (21 - parts.hour) * 60;
      } else if (parts.hour < 23) {
        jumpMinutes = 60;
      } else {
        jumpMinutes = Math.max(1, 60 - parts.minute);
      }
      cursorMs += jumpMinutes * MINUTE_MS;
      continue;
    }

    if (
      !parsed.hour.values.has(parts.hour) ||
      !parsed.minute.values.has(parts.minute)
    ) {
      cursorMs += MINUTE_MS;
      continue;
    }

    if (
      !parsed.hour.isWildcard &&
      isSecondFallBackOccurrence(cursorMs, parsed.timeZone)
    ) {
      cursorMs += MINUTE_MS;
      continue;
    }

    return new Date(cursorMs);
  }

  throw new Error(
    `Cron expression "${parsed.expression}" has no valid run within ${searchDays} days in timezone "${parsed.timeZone}"`,
  );
}

/**
 * Parses and validates a 5-field cron expression in `timeZone` (default `"UTC"`),
 * rejecting invalid syntax, invalid IANA timezones, and impossible calendar dates.
 */
export function parseCronExpression(
  expression: string,
  timeZone = "UTC",
): ParsedCronExpression {
  const parsed = parseFields(expression, timeZone);
  findNextCronRunAt(parsed, new Date(), FOUR_YEAR_SEARCH_DAYS);
  return parsed;
}

/**
 * Computes the next scheduled run strictly after `after` (second=0, ms=0)
 * in the given IANA `timeZone`, handling DST spring-forward and fall-back safely.
 */
export function nextCronRunAt(
  expression: string,
  timeZone: string,
  after: Date = new Date(),
): Date {
  const parsed = parseFields(expression, timeZone);
  return findNextCronRunAt(parsed, after, FOUR_YEAR_SEARCH_DAYS);
}
