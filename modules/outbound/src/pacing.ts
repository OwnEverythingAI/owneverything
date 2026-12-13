import { isValidIanaTimeZone } from "@owneverything/core";

export const OUTBOUND_RAMP_CAPS = [10, 20, 35, 50] as const;
export const OUTBOUND_CB_MIN_SENDS = 20;
export const OUTBOUND_CB_MAX_BOUNCE_RATE = 0.03;
export const OUTBOUND_CB_MAX_COMPLAINT_RATE = 0.001;
export const OUTBOUND_SUBJECT_MAX_LENGTH = 998;
export const OUTBOUND_BODY_MAX_LENGTH = 20000;
export const OUTBOUND_SUBJECT_PATTERN = /^[^\r\n]{1,998}$/;

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
const SECOND_MS = 1_000;

const zonedFormatterCache = new Map<string, Intl.DateTimeFormat>();

function getZonedFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = zonedFormatterCache.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    zonedFormatterCache.set(timeZone, formatter);
  }
  return formatter;
}

export interface ZonedDateParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
}

export function getZonedDateParts(
  date: Date,
  timeZone: string,
): ZonedDateParts {
  if (!isValidIanaTimeZone(timeZone)) {
    throw new Error(`Invalid IANA time zone: "${timeZone}"`);
  }
  const parts = getZonedFormatter(timeZone).formatToParts(date);
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;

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
      case "hour": {
        const parsed = Number.parseInt(part.value, 10);
        hour = parsed === 24 ? 0 : parsed;
        break;
      }
      case "minute":
        minute = Number.parseInt(part.value, 10);
        break;
      case "second":
        second = Number.parseInt(part.value, 10);
        break;
    }
  }

  return { year, month, day, hour, minute, second };
}

/** Returns the UTC calendar date `"YYYY-MM-DD"` used as `outbound_domain_quotas.window_date`. */
export function utcDayKey(date: Date): string {
  if (Number.isNaN(date.getTime())) {
    throw new Error("Invalid date for utcDayKey");
  }
  return date.toISOString().slice(0, 10);
}

/** Returns the daily send cap for a 1-indexed ramp stage (`[10, 20, 35, 50]`). */
export function dailyCapForRampStage(rampStage: number): number {
  const index = Math.min(
    OUTBOUND_RAMP_CAPS.length - 1,
    Math.max(0, Math.floor(rampStage) - 1),
  );
  return OUTBOUND_RAMP_CAPS[index] ?? OUTBOUND_RAMP_CAPS[0];
}

/**
 * Evaluates natural ramp-up progression without ever lowering an existing stage.
 * Thresholds: stage 1 -> 2 at 25 total sends, 2 -> 3 at 100, 3 -> 4 at 250.
 */
export function evaluateRampProgression(
  currentStage: number,
  sentCountTotal: number,
): { rampStage: number; dailyCap: number } {
  let targetStage = 1;
  if (sentCountTotal >= 250) {
    targetStage = 4;
  } else if (sentCountTotal >= 100) {
    targetStage = 3;
  } else if (sentCountTotal >= 25) {
    targetStage = 2;
  }
  const rampStage = Math.min(
    OUTBOUND_RAMP_CAPS.length,
    Math.max(1, Math.max(Math.floor(currentStage), targetStage)),
  );
  return {
    rampStage,
    dailyCap: dailyCapForRampStage(rampStage),
  };
}

export function isWithinSendWindow(
  date: Date,
  sendWindowStartHour: number,
  sendWindowEndHour: number,
  sendWindowTz: string,
): boolean {
  const parts = getZonedDateParts(date, sendWindowTz);
  return parts.hour >= sendWindowStartHour && parts.hour < sendWindowEndHour;
}

/**
 * Advances `date` to the nearest instant inside `[sendWindowStartHour, sendWindowEndHour)`
 * in `sendWindowTz`. If already inside the window, returns a copy of `date`.
 */
export function advanceToSendWindow(
  date: Date,
  sendWindowStartHour: number,
  sendWindowEndHour: number,
  sendWindowTz: string,
): Date {
  if (
    !Number.isInteger(sendWindowStartHour) ||
    !Number.isInteger(sendWindowEndHour) ||
    sendWindowStartHour < 0 ||
    sendWindowStartHour > 23 ||
    sendWindowEndHour < 1 ||
    sendWindowEndHour > 24 ||
    sendWindowEndHour <= sendWindowStartHour
  ) {
    throw new Error(
      `Invalid send window [${sendWindowStartHour}, ${sendWindowEndHour})`,
    );
  }
  if (!isValidIanaTimeZone(sendWindowTz)) {
    throw new Error(`Invalid IANA time zone: "${sendWindowTz}"`);
  }

  const parts = getZonedDateParts(date, sendWindowTz);
  if (parts.hour >= sendWindowStartHour && parts.hour < sendWindowEndHour) {
    return new Date(date.getTime());
  }

  const dayOffset = parts.hour >= sendWindowEndHour ? 1 : 0;
  const targetAsUtcMs = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day + dayOffset,
    sendWindowStartHour,
    0,
    0,
  );
  const currentAsUtcMs = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  );
  const currentWholeSecMs = Math.floor(date.getTime() / SECOND_MS) * SECOND_MS;
  const initialOffsetMs = currentAsUtcMs - currentWholeSecMs;

  let candidateMs = targetAsUtcMs - initialOffsetMs;
  for (let i = 0; i < 4; i++) {
    const candidateParts = getZonedDateParts(
      new Date(candidateMs),
      sendWindowTz,
    );
    const candidateAsUtcMs = Date.UTC(
      candidateParts.year,
      candidateParts.month - 1,
      candidateParts.day,
      candidateParts.hour,
      candidateParts.minute,
      candidateParts.second,
    );
    const deltaMs = targetAsUtcMs - candidateAsUtcMs;
    if (deltaMs === 0) break;
    candidateMs += deltaMs;
  }

  // Handle spring-forward DST gaps where `sendWindowStartHour:00` is skipped.
  let guard = 0;
  while (
    !isWithinSendWindow(
      new Date(candidateMs),
      sendWindowStartHour,
      sendWindowEndHour,
      sendWindowTz,
    ) &&
    guard < 180
  ) {
    candidateMs += MINUTE_MS;
    guard++;
  }

  return new Date(candidateMs);
}

export function computeJitterMs(
  minJitterSeconds: number,
  maxJitterSeconds: number,
  rng: () => number = Math.random,
): number {
  const min = Math.max(0, minJitterSeconds);
  const max = Math.max(min, maxJitterSeconds);
  if (max === min) {
    return Math.round(min * SECOND_MS);
  }
  const raw = rng();
  const clamped = Number.isFinite(raw) ? Math.min(1 - Number.EPSILON, Math.max(0, raw)) : 0;
  return Math.floor((min + clamped * (max - min)) * SECOND_MS);
}

export interface ComputeNextSendAtInput {
  readonly baseTime: Date;
  readonly delayDays: number;
  readonly delayHours: number;
  readonly minJitterSeconds: number;
  readonly maxJitterSeconds: number;
  readonly sendWindowStartHour: number;
  readonly sendWindowEndHour: number;
  readonly sendWindowTz: string;
  readonly rng?: () => number;
}

/** Computes a persisted jittered `next_send_at` aligned with the sequence send window. */
export function computeNextSendAt(input: ComputeNextSendAtInput): Date {
  const delayMs =
    (Math.max(0, input.delayDays) * 24 + Math.max(0, input.delayHours)) * HOUR_MS;
  const jitterMs = computeJitterMs(
    input.minJitterSeconds,
    input.maxJitterSeconds,
    input.rng,
  );
  const rawTarget = new Date(input.baseTime.getTime() + delayMs + jitterMs);
  return advanceToSendWindow(
    rawTarget,
    input.sendWindowStartHour,
    input.sendWindowEndHour,
    input.sendWindowTz,
  );
}

export interface ComputeNextMailboxEligibleAtInput {
  readonly now: Date;
  readonly lastSentAt?: Date | null;
  readonly minSpacingSeconds: number;
  readonly minJitterSeconds?: number;
  readonly maxJitterSeconds?: number;
  readonly rng?: () => number;
}

/**
 * Computes the persisted `next_eligible_send_at` floor for a mailbox after a claim,
 * anchoring on `max(now, lastSentAt)` + `minSpacingSeconds` + jitter so restarts never burst.
 */
export function computeNextMailboxEligibleAt(
  input: ComputeNextMailboxEligibleAtInput,
): Date {
  const anchorMs =
    input.lastSentAt && input.lastSentAt.getTime() > input.now.getTime()
      ? input.lastSentAt.getTime()
      : input.now.getTime();
  const spacingMs = Math.max(0, input.minSpacingSeconds) * SECOND_MS;
  const jitterMs = computeJitterMs(
    input.minJitterSeconds ?? 0,
    input.maxJitterSeconds ?? 0,
    input.rng,
  );
  return new Date(anchorMs + spacingMs + jitterMs);
}

/**
 * Evaluates persisted mailbox pacing readiness before claiming or running DNS/Tx 1.
 */
export function isMailboxPacingReady(input: {
  readonly now: Date;
  readonly lastSentAt: Date | null;
  readonly nextEligibleSendAt: Date | null;
  readonly minSpacingSeconds: number;
}): boolean {
  const nowMs = input.now.getTime();
  if (
    input.nextEligibleSendAt !== null &&
    input.nextEligibleSendAt.getTime() > nowMs
  ) {
    return false;
  }
  if (input.lastSentAt !== null) {
    const earliestByLastSent =
      input.lastSentAt.getTime() + Math.max(0, input.minSpacingSeconds) * SECOND_MS;
    if (earliestByLastSent > nowMs) {
      return false;
    }
  }
  return true;
}

export interface CircuitBreakerWindowCounts {
  readonly sends: number;
  readonly bounces: number;
  readonly complaints: number;
}

export interface CircuitBreakerThresholds {
  readonly minSends?: number;
  readonly maxBounceRate?: number;
  readonly maxComplaintRate?: number;
}

export interface CircuitBreakerWindowEvaluation {
  readonly tripped: boolean;
  readonly bounceRate: number;
  readonly complaintRate: number;
  readonly reason: string | null;
}

export function evaluateCircuitBreakerWindow(
  counts: CircuitBreakerWindowCounts,
  thresholds: CircuitBreakerThresholds = {},
): CircuitBreakerWindowEvaluation {
  const minSends = thresholds.minSends ?? OUTBOUND_CB_MIN_SENDS;
  const maxBounceRate = thresholds.maxBounceRate ?? OUTBOUND_CB_MAX_BOUNCE_RATE;
  const maxComplaintRate =
    thresholds.maxComplaintRate ?? OUTBOUND_CB_MAX_COMPLAINT_RATE;

  if (counts.sends <= 0) {
    return {
      tripped: false,
      bounceRate: 0,
      complaintRate: 0,
      reason: null,
    };
  }

  const bounceRate = counts.bounces / counts.sends;
  const complaintRate = counts.complaints / counts.sends;

  if (counts.sends < minSends) {
    return {
      tripped: false,
      bounceRate,
      complaintRate,
      reason: null,
    };
  }

  if (complaintRate > maxComplaintRate) {
    return {
      tripped: true,
      bounceRate,
      complaintRate,
      reason: `complaint_rate_exceeded (${(complaintRate * 100).toFixed(2)}% > ${(maxComplaintRate * 100).toFixed(2)}%)`,
    };
  }

  if (bounceRate > maxBounceRate) {
    return {
      tripped: true,
      bounceRate,
      complaintRate,
      reason: `bounce_rate_exceeded (${(bounceRate * 100).toFixed(2)}% > ${(maxBounceRate * 100).toFixed(2)}%)`,
    };
  }

  return {
    tripped: false,
    bounceRate,
    complaintRate,
    reason: null,
  };
}

export interface CircuitBreakerEvaluation {
  readonly tripped: boolean;
  readonly triggerWindow: "since_reset" | "rolling_7d" | null;
  readonly bounceRate: number;
  readonly complaintRate: number;
  readonly reason: string | null;
  readonly sinceReset: CircuitBreakerWindowEvaluation;
  readonly rolling7d: CircuitBreakerWindowEvaluation;
}

/**
 * Evaluates BOTH the cumulative-since-reset counters and the bounded 7-day rolling window
 * so aged domains cannot mask a sudden deliverability spike.
 */
export function evaluateCircuitBreaker(input: {
  readonly sinceReset: CircuitBreakerWindowCounts;
  readonly rolling7d: CircuitBreakerWindowCounts;
  readonly thresholds?: CircuitBreakerThresholds;
}): CircuitBreakerEvaluation {
  const sinceReset = evaluateCircuitBreakerWindow(
    input.sinceReset,
    input.thresholds,
  );
  const rolling7d = evaluateCircuitBreakerWindow(
    input.rolling7d,
    input.thresholds,
  );

  if (rolling7d.tripped) {
    return {
      tripped: true,
      triggerWindow: "rolling_7d",
      bounceRate: rolling7d.bounceRate,
      complaintRate: rolling7d.complaintRate,
      reason: `rolling_7d:${rolling7d.reason}`,
      sinceReset,
      rolling7d,
    };
  }

  if (sinceReset.tripped) {
    return {
      tripped: true,
      triggerWindow: "since_reset",
      bounceRate: sinceReset.bounceRate,
      complaintRate: sinceReset.complaintRate,
      reason: `since_reset:${sinceReset.reason}`,
      sinceReset,
      rolling7d,
    };
  }

  return {
    tripped: false,
    triggerWindow: null,
    bounceRate: Math.max(sinceReset.bounceRate, rolling7d.bounceRate),
    complaintRate: Math.max(sinceReset.complaintRate, rolling7d.complaintRate),
    reason: null,
    sinceReset,
    rolling7d,
  };
}

/** Strips CR, LF, and all ASCII control characters from interpolated variable values. */
export function stripVariableControlChars(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]/g, "");
}

/**
 * Replaces `{{key}}` placeholders with CRLF-stripped and control-char-stripped variable values.
 * Only reads own properties of `variables`.
 */
export function interpolateTemplate(
  template: string,
  variables: Readonly<Record<string, string>>,
): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_match, key: string) => {
    if (!Object.hasOwn(variables, key)) return "";
    const raw = variables[key];
    return typeof raw === "string" ? stripVariableControlChars(raw) : "";
  });
}

export function validateRenderedSubject(subject: string): string {
  const trimmed = subject.trim();
  if (!OUTBOUND_SUBJECT_PATTERN.test(trimmed)) {
    throw new Error(
      `Rendered email subject must be 1–${OUTBOUND_SUBJECT_MAX_LENGTH} single-line characters without CR/LF`,
    );
  }
  return trimmed;
}

export function renderEmailTemplate(input: {
  readonly subjectTemplate: string;
  readonly bodyTemplate: string;
  readonly variables: Readonly<Record<string, string>>;
}): { subject: string; body: string } {
  const rawSubject = interpolateTemplate(input.subjectTemplate, input.variables);
  const subject = validateRenderedSubject(rawSubject);

  const interpolatedBody = interpolateTemplate(input.bodyTemplate, input.variables);
  const body = interpolatedBody
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .trim();

  if (!body || body.length > OUTBOUND_BODY_MAX_LENGTH) {
    throw new Error(
      `Rendered plain-text email body must be 1–${OUTBOUND_BODY_MAX_LENGTH} characters`,
    );
  }

  return { subject, body };
}
