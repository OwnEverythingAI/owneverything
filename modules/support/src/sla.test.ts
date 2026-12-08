import { test } from "node:test";
import assert from "node:assert/strict";
import {
  addBusinessMinutes,
  businessMinutesBetween,
  dueDates,
  emptySla,
  slaState,
  withCategory,
  withPolicy,
  type Calendar,
} from "./sla.ts";
import { fillPlaceholders } from "./canned-replies.ts";

const weekday = { start: "09:00", end: "17:00" };
const calendar = (timeZone: string): Calendar => ({
  timeZone,
  hours: {
    monday: weekday,
    tuesday: weekday,
    wednesday: weekday,
    thursday: weekday,
    friday: weekday,
    saturday: null,
    sunday: null,
  },
});
const iso = (value: Date) => value.toISOString();

test("business minutes carry across the close of business and the weekend", () => {
  // Friday 2026-10-30 16:00 UTC plus two business hours is Monday 10:00.
  assert.equal(
    iso(addBusinessMinutes("2026-10-30T16:00:00.000Z", 120, calendar("UTC"))),
    "2026-11-02T10:00:00.000Z",
  );
  // Created on Saturday: the clock starts at Monday's opening.
  assert.equal(
    iso(addBusinessMinutes("2026-10-31T12:00:00.000Z", 30, calendar("UTC"))),
    "2026-11-02T09:30:00.000Z",
  );
  // Exactly at closing time the remaining minutes start the next morning.
  assert.equal(
    iso(addBusinessMinutes("2026-11-02T09:00:00.000Z", 480, calendar("UTC"))),
    "2026-11-02T17:00:00.000Z",
  );
  assert.equal(
    iso(addBusinessMinutes("2026-11-02T09:00:00.000Z", 481, calendar("UTC"))),
    "2026-11-03T09:01:00.000Z",
  );
  assert.equal(
    businessMinutesBetween(
      "2026-10-30T16:30:00.000Z",
      "2026-11-02T09:15:00.000Z",
      calendar("UTC"),
    ),
    45,
  );
  assert.equal(
    businessMinutesBetween(
      "2026-11-02T12:00:00.000Z",
      "2026-11-02T11:00:00.000Z",
      calendar("UTC"),
    ),
    0,
  );
});

test("business hours follow the calendar's time zone, including daylight-saving changes", () => {
  // 08:00 in New York (EST, UTC-5) is before opening; 60 minutes lands at 10:00 local.
  assert.equal(
    iso(
      addBusinessMinutes(
        "2026-11-02T13:00:00.000Z",
        60,
        calendar("America/New_York"),
      ),
    ),
    "2026-11-02T15:00:00.000Z",
  );
  // London moves to BST on Sunday 2026-03-29: Friday closes at 17:00Z, Monday opens at 08:00Z.
  assert.equal(
    iso(
      addBusinessMinutes(
        "2026-03-27T16:00:00.000Z",
        120,
        calendar("Europe/London"),
      ),
    ),
    "2026-03-30T09:00:00.000Z",
  );
  // Tokyo is UTC+9 with no daylight saving: Monday 09:00 local is Monday 00:00Z.
  assert.equal(
    iso(
      addBusinessMinutes("2026-11-01T20:00:00.000Z", 1, calendar("Asia/Tokyo")),
    ),
    "2026-11-02T00:01:00.000Z",
  );
  const always: Calendar = {
    timeZone: "UTC",
    hours: {
      monday: null,
      tuesday: null,
      wednesday: null,
      thursday: null,
      friday: null,
      saturday: null,
      sunday: { start: "00:00", end: "24:00" },
    },
  };
  assert.equal(
    iso(addBusinessMinutes("2026-11-01T23:30:00.000Z", 60, always)),
    "2026-11-08T00:30:00.000Z",
  );
});

test("pending pauses due times and resolving stops them; resuming extends by held business time", () => {
  const policy = {
    firstResponseMinutes: 60,
    resolutionMinutes: 480,
    calendar: calendar("UTC"),
    configuration: null,
  };
  const created = "2026-11-02T09:00:00.000Z";
  let sla = withPolicy(emptySla, policy, created);
  assert.deepEqual(dueDates(created, policy, 0), {
    firstResponseDueAt: "2026-11-02T10:00:00.000Z",
    resolutionDueAt: "2026-11-02T17:00:00.000Z",
  });
  assert.equal(sla.firstResponseDueAt, "2026-11-02T10:00:00.000Z");
  sla = withCategory(sla, "pending", "2026-11-02T09:30:00.000Z", created);
  assert.equal(sla.slaPausedAt, "2026-11-02T09:30:00.000Z");
  assert.equal(
    slaState(
      {
        statusCategory: "pending",
        sla: { ...sla, policy, pausedAt: sla.slaPausedAt },
      },
      new Date("2026-11-02T11:00:00.000Z"),
    ),
    "paused",
  );
  // Resumed 90 business minutes later (including time after close is not counted).
  sla = withCategory(sla, "open", "2026-11-02T11:00:00.000Z", created);
  assert.equal(sla.slaPausedAt, null);
  assert.equal(sla.slaPausedMinutes, 90);
  assert.equal(sla.firstResponseDueAt, "2026-11-02T11:30:00.000Z");
  assert.equal(sla.resolutionDueAt, "2026-11-03T10:30:00.000Z");
  sla = withCategory(sla, "resolved", "2026-11-02T16:00:00.000Z", created);
  assert.equal(sla.resolvedAt, "2026-11-02T16:00:00.000Z");
  // Reopened the next morning: the hour before close counts as held time.
  sla = withCategory(sla, "open", "2026-11-03T09:00:00.000Z", created);
  assert.equal(sla.resolvedAt, null);
  assert.equal(sla.slaPausedMinutes, 150);
  assert.equal(sla.resolutionDueAt, "2026-11-03T11:30:00.000Z");
  const view = (at: string, extra = {}) =>
    slaState(
      {
        statusCategory: "open",
        sla: {
          ...sla,
          policy,
          pausedAt: null,
          firstRespondedAt: "2026-11-02T09:10:00.000Z",
          ...extra,
        },
      },
      new Date(at),
    );
  assert.equal(view("2026-11-03T09:00:00.000Z"), "on_track");
  assert.equal(view("2026-11-03T10:45:00.000Z"), "due_soon");
  assert.equal(view("2026-11-03T11:30:00.000Z"), "breached");
  assert.equal(
    view("2026-11-03T09:00:00.000Z", {
      firstResponseBreachedAt: "2026-11-02T10:00:00.000Z",
    }),
    "breached",
  );
});

test("canned reply placeholders fill known values and report missing ones", () => {
  assert.deepEqual(
    fillPlaceholders(
      "Hi {{customer}}, about {{ ticket }}: {{agent}} here. {{other}}",
      { ticket: "Import stops", agent: "Alex" },
    ),
    {
      body: "Hi {{customer}}, about Import stops: Alex here. {{other}}",
      missing: ["customer"],
    },
  );
  assert.deepEqual(fillPlaceholders("No placeholders", {}), {
    body: "No placeholders",
    missing: [],
  });
});
