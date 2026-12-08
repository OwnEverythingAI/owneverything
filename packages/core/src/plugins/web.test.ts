import assert from "node:assert/strict";
import { test } from "node:test";
import { formatDay } from "./web.ts";

const now = new Date("2026-12-05T12:00:00Z");

test("formatDay shortens a day in the current year", () => {
  assert.equal(formatDay("2026-11-07", now), "Nov 7");
  assert.equal(formatDay("2026-12-05T09:30:00.000Z", now), "Dec 5");
});

test("formatDay includes the year outside the current year", () => {
  assert.equal(formatDay("2027-01-16", now), "Jan 16, 2027");
});

test("formatDay returns unparseable input unchanged", () => {
  assert.equal(formatDay("soon", now), "soon");
  assert.equal(formatDay("2026-13-01", now), "2026-13-01");
});
