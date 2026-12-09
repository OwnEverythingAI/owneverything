import assert from "node:assert/strict";
import { test } from "node:test";
import { errorText, formatDateTime, formatDay, isUnavailable } from "./web.ts";

const now = new Date("2026-12-05T12:00:00Z");

test("formatDay shortens a day in the current year", () => {
  assert.equal(formatDay("2026-11-07", now), "Nov 7");
  assert.equal(formatDay("2026-12-05T09:30:00.000Z", now), "Dec 5");
});

test("formatDay includes the year outside the current year", () => {
  assert.equal(formatDay("2027-01-16", now), "Jan 16, 2027");
});

test("formatDay shows the viewer's day for a moment", () => {
  assert.equal(formatDay(new Date(2026, 10, 7, 23, 30), now), "Nov 7");
  assert.equal(formatDay(new Date(2027, 0, 16, 0, 5), now), "Jan 16, 2027");
  assert.equal(formatDay(new Date("soon"), now), "Invalid Date");
});

test("formatDay returns unparseable input unchanged", () => {
  assert.equal(formatDay("soon", now), "soon");
  assert.equal(formatDay("2026-13-01", now), "2026-13-01");
});

test("formatDateTime shows a short local date and 12-hour time", () => {
  const local = new Date(2026, 10, 7, 16, 5);
  assert.equal(formatDateTime(local, now), "Nov 7, 4:05 PM");
  assert.equal(formatDateTime(local.toISOString(), now), "Nov 7, 4:05 PM");
  assert.equal(formatDateTime(new Date(2026, 0, 2, 0, 30), now), "Jan 2, 12:30 AM");
  assert.equal(formatDateTime(new Date(2026, 0, 2, 12, 0), now), "Jan 2, 12:00 PM");
});

test("formatDateTime includes the year outside the current year and keeps bad input", () => {
  assert.equal(
    formatDateTime(new Date(2027, 0, 16, 9, 0), now),
    "Jan 16, 2027, 9:00 AM",
  );
  assert.equal(formatDateTime("soon", now), "soon");
});

test("errorText shows an error's message and one sentence for anything else", () => {
  assert.equal(errorText(new Error("Ticket not found")), "Ticket not found");
  assert.equal(errorText(new Error("")), "Something went wrong. Try again.");
  assert.equal(errorText("offline"), "Something went wrong. Try again.");
  assert.equal(errorText(undefined), "Something went wrong. Try again.");
});

test("isUnavailable is true only for a missing record or a refused read", () => {
  const refused = (status: number) =>
    Object.assign(new Error("Message is unavailable"), { status });
  assert.equal(isUnavailable(refused(404)), true);
  assert.equal(isUnavailable(refused(403)), true);
  assert.equal(isUnavailable(refused(400)), false);
  assert.equal(isUnavailable(refused(500)), false);
  assert.equal(isUnavailable(new Error("Message is unavailable")), false);
  assert.equal(isUnavailable(new TypeError("Failed to fetch")), false);
  assert.equal(isUnavailable(undefined), false);
});
