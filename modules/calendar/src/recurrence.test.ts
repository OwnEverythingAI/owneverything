import assert from "node:assert/strict";
import { test } from "node:test";
import {
  expand,
  generatesDate,
  seriesEnd,
  type OccurrenceOverride,
  type Series,
} from "./recurrence.ts";
import { addDays, monthDay, weekday, zonedInstant, zonedWallTime } from "./time.ts";

const at = (iso: string) => Date.parse(iso);
const weeklyStandup: Series = {
  allDay: false,
  timeZone: "America/Denver",
  startDate: "2026-10-26",
  startTime: "09:00",
  endDate: "2026-10-26",
  endTime: "09:30",
  recurrence: { frequency: "weekly", weekdays: [1, 3], until: "2026-11-11" },
};

test("wall-clock conversion uses the event's zone across daylight-saving changes", () => {
  assert.equal(
    new Date(zonedInstant("2026-10-30", "09:00", "America/Denver")).toISOString(),
    "2026-10-30T15:00:00.000Z",
  );
  assert.equal(
    new Date(zonedInstant("2026-11-02", "09:00", "America/Denver")).toISOString(),
    "2026-11-02T16:00:00.000Z",
  );
  // 02:30 does not exist on 8 March 2026 in Denver; it moves forward across the gap.
  assert.equal(
    new Date(zonedInstant("2026-03-08", "02:30", "America/Denver")).toISOString(),
    "2026-03-08T09:30:00.000Z",
  );
  // 01:30 happens twice on 1 November 2026; the first (daylight) one is chosen.
  assert.equal(
    new Date(zonedInstant("2026-11-01", "01:30", "America/Denver")).toISOString(),
    "2026-11-01T07:30:00.000Z",
  );
  assert.deepEqual(zonedWallTime(at("2026-11-01T08:30:00Z"), "America/Denver"), {
    date: "2026-11-01",
    time: "01:30",
  });
  assert.equal(
    new Date(zonedInstant("2026-06-01", "00:00", "Asia/Kolkata")).toISOString(),
    "2026-05-31T18:30:00.000Z",
  );
});

test("date-only helpers stay on calendar dates", () => {
  assert.equal(addDays("2028-02-28", 1), "2028-02-29");
  assert.equal(addDays("2026-03-08", 1), "2026-03-09");
  assert.equal(weekday("2026-11-02"), 1);
  assert.equal(weekday("2026-11-01"), 7);
  assert.equal(monthDay("2026-01-31", 1, 31), null);
  assert.equal(monthDay("2026-01-31", 2, 31), "2026-03-31");
  assert.equal(monthDay("2026-11-15", 2, 15), "2027-01-15");
});

test("weekly recurrence keeps local time across the DST change and stops at until", () => {
  const { occurrences, truncated } = expand(
    weeklyStandup,
    at("2026-10-01T00:00:00Z"),
    at("2026-12-01T00:00:00Z"),
  );
  assert.equal(truncated, false);
  assert.deepEqual(
    occurrences.map((o) => o.occurrenceDate),
    ["2026-10-26", "2026-10-28", "2026-11-02", "2026-11-04", "2026-11-09", "2026-11-11"],
  );
  assert.equal(new Date(occurrences[0]!.startMs).toISOString(), "2026-10-26T15:00:00.000Z");
  assert.equal(new Date(occurrences[2]!.startMs).toISOString(), "2026-11-02T16:00:00.000Z");
  assert.equal(occurrences[2]!.endMs - occurrences[2]!.startMs, 30 * 60_000);
  assert.equal(
    new Date(seriesEnd(weeklyStandup)!).toISOString(),
    "2026-11-11T16:30:00.000Z",
  );
});

test("exceptions cancel or move individual occurrences inside the range", () => {
  const overrides = new Map<string, OccurrenceOverride>([
    [
      "2026-10-28",
      { cancelled: true, title: null, location: null, startDate: null, startTime: null, endDate: null, endTime: null },
    ],
    [
      "2026-11-04",
      {
        cancelled: false,
        title: "Standup (moved)",
        location: "Room 2",
        startDate: "2026-11-05",
        startTime: "13:00",
        endDate: "2026-11-05",
        endTime: "13:45",
      },
    ],
  ]);
  const { occurrences } = expand(
    { ...weeklyStandup, overrides },
    at("2026-10-27T00:00:00Z"),
    at("2026-11-08T00:00:00Z"),
  );
  assert.deepEqual(
    occurrences.map((o) => [o.occurrenceDate, o.startDate, o.title]),
    [
      ["2026-11-02", "2026-11-02", null],
      ["2026-11-04", "2026-11-05", "Standup (moved)"],
    ],
  );
  assert.equal(new Date(occurrences[1]!.startMs).toISOString(), "2026-11-05T20:00:00.000Z");
  // A moved occurrence is found from a range that covers only its new date.
  const moved = expand(
    { ...weeklyStandup, overrides },
    at("2026-11-05T00:00:00Z"),
    at("2026-11-06T00:00:00Z"),
  );
  assert.deepEqual(moved.occurrences.map((o) => o.occurrenceDate), ["2026-11-04"]);
});

test("daily, monthly and all-day series expand over a range far from their start", () => {
  const daily: Series = {
    allDay: false,
    timeZone: "Europe/Berlin",
    startDate: "2020-01-01",
    startTime: "23:30",
    endDate: "2020-01-02",
    endTime: "00:15",
    recurrence: { frequency: "daily", until: null },
  };
  const { occurrences } = expand(daily, at("2026-10-31T23:00:00Z"), at("2026-11-04T00:00:00Z"));
  assert.deepEqual(
    occurrences.map((o) => [o.occurrenceDate, o.startDate, o.endDate]),
    [
      ["2026-10-31", "2026-10-31", "2026-11-01"],
      ["2026-11-01", "2026-11-01", "2026-11-02"],
      ["2026-11-02", "2026-11-02", "2026-11-03"],
      ["2026-11-03", "2026-11-03", "2026-11-04"],
    ],
  );
  assert.equal(seriesEnd(daily), null);
  const monthly: Series = {
    allDay: true,
    timeZone: "UTC",
    startDate: "2026-01-31",
    startTime: null,
    endDate: "2026-02-01",
    endTime: null,
    recurrence: { frequency: "monthly", until: "2026-08-31" },
  };
  const months = expand(monthly, at("2026-01-01T00:00:00Z"), at("2026-11-01T00:00:00Z"));
  assert.deepEqual(
    months.occurrences.map((o) => [o.startDate, o.endDate]),
    [
      ["2026-01-31", "2026-02-01"],
      ["2026-03-31", "2026-04-01"],
      ["2026-05-31", "2026-06-01"],
      ["2026-07-31", "2026-08-01"],
      ["2026-08-31", "2026-09-01"],
    ],
  );
  assert.equal(generatesDate(monthly, "2026-03-31"), true);
  assert.equal(generatesDate(monthly, "2026-03-30"), false);
  assert.equal(generatesDate(monthly, "2026-10-31"), false);
  assert.equal(generatesDate(weeklyStandup, "2026-10-27"), false);
});

test("expansion is bounded and reports truncation", () => {
  const daily: Series = {
    allDay: true,
    timeZone: "UTC",
    startDate: "2026-01-01",
    startTime: null,
    endDate: "2026-01-01",
    endTime: null,
    recurrence: { frequency: "daily", until: null },
  };
  const result = expand(daily, at("2026-01-01T00:00:00Z"), at("2026-03-01T00:00:00Z"), 10);
  assert.equal(result.occurrences.length, 10);
  assert.equal(result.truncated, true);
});
