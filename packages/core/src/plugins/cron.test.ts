import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isValidIanaTimeZone,
  nextCronRunAt,
  parseCronExpression,
} from "./cron.ts";

test("isValidIanaTimeZone validates IANA timezone identifiers", () => {
  assert.equal(isValidIanaTimeZone("UTC"), true);
  assert.equal(isValidIanaTimeZone("America/New_York"), true);
  assert.equal(isValidIanaTimeZone("Europe/London"), true);
  assert.equal(isValidIanaTimeZone("Asia/Tokyo"), true);
  assert.equal(isValidIanaTimeZone("Australia/Lord_Howe"), true);

  assert.equal(isValidIanaTimeZone(""), false);
  assert.equal(isValidIanaTimeZone(" America/New_York"), false);
  assert.equal(isValidIanaTimeZone("America/New_York "), false);
  assert.equal(isValidIanaTimeZone("Invalid/Zone"), false);
  assert.equal(isValidIanaTimeZone("UTC+5"), false);
  assert.equal(isValidIanaTimeZone("+05:30"), false);
  assert.equal(isValidIanaTimeZone("-04:00"), false);
  assert.equal(isValidIanaTimeZone("EST"), false);
  assert.equal(isValidIanaTimeZone("Etc/UTC"), true);
});

test("parseCronExpression supports standard syntax, ranges, steps, lists, and aliases", () => {
  const parsed = parseCronExpression(
    "0,30 9-17/2 1-5 JAN,JUN,DEC MON-FRI",
    "UTC",
  );
  assert.deepEqual([...parsed.minute.values], [0, 30]);
  assert.deepEqual([...parsed.hour.values], [9, 11, 13, 15, 17]);
  assert.deepEqual([...parsed.dayOfMonth.values], [1, 2, 3, 4, 5]);
  assert.deepEqual([...parsed.month.values], [1, 6, 12]);
  assert.deepEqual([...parsed.dayOfWeek.values], [1, 2, 3, 4, 5]);
  assert.equal(parsed.hour.isWildcard, false);

  const sundaySeven = parseCronExpression("0 0 * * 7", "UTC");
  assert.deepEqual([...sundaySeven.dayOfWeek.values], [0]);

  const friToSun = parseCronExpression("0 0 * * 5-7", "UTC");
  assert.deepEqual([...friToSun.dayOfWeek.values], [5, 6, 0]);

  const wildcardHour = parseCronExpression("*/15 * * * *", "UTC");
  assert.equal(wildcardHour.hour.isWildcard, true);
  assert.deepEqual([...wildcardHour.minute.values], [0, 15, 30, 45]);

  const stepOneHour = parseCronExpression("0 */1 * * *", "UTC");
  assert.equal(stepOneHour.hour.isWildcard, true);

  const fullRangeHour = parseCronExpression("0 0-23 * * *", "UTC");
  assert.equal(fullRangeHour.hour.isWildcard, true);

  const fullRangeHourStep1 = parseCronExpression("0 0-23/1 * * *", "UTC");
  assert.equal(fullRangeHourStep1.hour.isWildcard, true);

  // Leap day is valid within 4 years.
  assert.doesNotThrow(() => parseCronExpression("0 0 29 2 *", "UTC"));
});

test("parseCronExpression rejects invalid expressions, timezones, and impossible calendar dates", () => {
  const invalidExpressions = [
    "",
    "   ",
    "* * * *",
    "* * * * * *",
    "60 * * * *",
    "0 24 * * *",
    "0 0 0 * *",
    "0 0 32 * *",
    "0 0 * 0 *",
    "0 0 * 13 *",
    "0 0 * * 8",
    "*/0 * * * *",
    "*/-1 * * * *",
    "5/10 * * * *",
    "10-5 * * * *",
    "0 0 * FEB-JAN *",
    "0 0 * * FRI-MON",
    "1,,2 * * * *",
    "0 0 31 2 *",
    "0 0 30 2 *",
    "0 0 31 4 *",
    "0 0 31 6 *",
    "0 0 31 9 *",
    "0 0 31 11 *",
  ];

  for (const expr of invalidExpressions) {
    assert.throws(() => parseCronExpression(expr, "UTC"), expr);
  }

  assert.throws(() => parseCronExpression("* * * * *", "Not/ATimezone"));
});

test("nextCronRunAt returns strictly next minute with zero seconds and milliseconds", () => {
  const exact = nextCronRunAt(
    "* * * * *",
    "UTC",
    new Date("2026-06-15T12:00:00.000Z"),
  );
  assert.equal(exact.toISOString(), "2026-06-15T12:01:00.000Z");

  const oneMsPast = nextCronRunAt(
    "* * * * *",
    "UTC",
    new Date("2026-06-15T12:00:00.001Z"),
  );
  assert.equal(oneMsPast.toISOString(), "2026-06-15T12:01:00.000Z");

  const nearEnd = nextCronRunAt(
    "* * * * *",
    "UTC",
    new Date("2026-06-15T12:00:59.999Z"),
  );
  assert.equal(nearEnd.toISOString(), "2026-06-15T12:01:00.000Z");
});

test("nextCronRunAt follows Vixie DOM/DOW OR semantics when both are restricted", () => {
  // 2026-06-15 is Monday (DOW=1), 2026-06-17 is Wednesday (DOW=3).
  // Restrict DOM=15 and DOW=WED -> matches Mon Jun 15 AND Wed Jun 17.
  const first = nextCronRunAt(
    "0 9 15 * WED",
    "UTC",
    new Date("2026-06-14T00:00:00Z"),
  );
  assert.equal(first.toISOString(), "2026-06-15T09:00:00.000Z");

  const second = nextCronRunAt("0 9 15 * WED", "UTC", first);
  assert.equal(second.toISOString(), "2026-06-17T09:00:00.000Z");

  // When DOM is '*', only DOW restricts.
  const dowOnly = nextCronRunAt(
    "0 9 * * WED",
    "UTC",
    new Date("2026-06-14T00:00:00Z"),
  );
  assert.equal(dowOnly.toISOString(), "2026-06-17T09:00:00.000Z");
});

test("nextCronRunAt skips non-existent wall times on DST spring-forward", () => {
  // America/New_York springs forward on 2026-03-08: 01:59 EST (06:59Z) -> 03:00 EDT (07:00Z).
  // 02:30 does not exist on 2026-03-08, so 30 2 * * * skips to 2026-03-09 02:30 EDT (06:30Z).
  const next = nextCronRunAt(
    "30 2 * * *",
    "America/New_York",
    new Date("2026-03-08T06:00:00.000Z"),
  );
  assert.equal(next.toISOString(), "2026-03-09T06:30:00.000Z");

  // 03:00 EDT exists and fires immediately after 01:59 EST.
  const threeAm = nextCronRunAt(
    "0 3 * * *",
    "America/New_York",
    new Date("2026-03-08T06:59:00.000Z"),
  );
  assert.equal(threeAm.toISOString(), "2026-03-08T07:00:00.000Z");
});

test("nextCronRunAt prevents double-firing on fall-back when hour is fixed, while firing every interval when hour is wildcard", () => {
  // America/New_York falls back on 2026-11-01: 01:59 EDT (05:59Z) -> 01:00 EST (06:00Z).
  // Fixed hour: 01:30 fires once at 05:30Z (EDT), then skips 06:30Z (EST) until 2026-11-02T06:30Z.
  const firstFixed = nextCronRunAt(
    "30 1 * * *",
    "America/New_York",
    new Date("2026-11-01T05:00:00.000Z"),
  );
  assert.equal(firstFixed.toISOString(), "2026-11-01T05:30:00.000Z");

  const secondFixed = nextCronRunAt(
    "30 1 * * *",
    "America/New_York",
    firstFixed,
  );
  assert.equal(secondFixed.toISOString(), "2026-11-02T06:30:00.000Z");

  // Wildcard hour: */15 * * * * fires every 15 real minutes across fall-back.
  const t1 = nextCronRunAt(
    "*/15 * * * *",
    "America/New_York",
    new Date("2026-11-01T05:45:00.000Z"),
  );
  assert.equal(t1.toISOString(), "2026-11-01T06:00:00.000Z");

  const t2 = nextCronRunAt("*/15 * * * *", "America/New_York", t1);
  assert.equal(t2.toISOString(), "2026-11-01T06:15:00.000Z");

  const t3 = nextCronRunAt("*/15 * * * *", "America/New_York", t2);
  assert.equal(t3.toISOString(), "2026-11-01T06:30:00.000Z");

  // */1 and 0-23 hour expressions also fire on both 01:00 EDT (05:00Z) and 01:00 EST (06:00Z).
  for (const expr of ["0 */1 * * *", "0 0-23 * * *"]) {
    const edtHour = nextCronRunAt(
      expr,
      "America/New_York",
      new Date("2026-11-01T04:30:00.000Z"),
    );
    assert.equal(edtHour.toISOString(), "2026-11-01T05:00:00.000Z", expr);
    const estHour = nextCronRunAt(expr, "America/New_York", edtHour);
    assert.equal(estHour.toISOString(), "2026-11-01T06:00:00.000Z", expr);
  }
});

test("nextCronRunAt prevents double-firing on 30-minute fall-back (Australia/Lord_Howe)", () => {
  // Australia/Lord_Howe falls back 30 min on 2026-04-05: 02:00 +11:00 (2026-04-04T15:00Z) -> 01:30 +10:30 (15:00Z).
  // 01:45 occurs twice: 2026-04-04T14:45Z (+11:00) and 2026-04-04T15:15Z (+10:30).
  const first = nextCronRunAt(
    "45 1 * * *",
    "Australia/Lord_Howe",
    new Date("2026-04-04T14:00:00.000Z"),
  );
  assert.equal(first.toISOString(), "2026-04-04T14:45:00.000Z");

  const second = nextCronRunAt("45 1 * * *", "Australia/Lord_Howe", first);
  assert.equal(second.toISOString(), "2026-04-05T15:15:00.000Z");
});
