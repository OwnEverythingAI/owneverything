import assert from "node:assert/strict";
import { test } from "node:test";
import { escapeText, foldLine, renderIcs } from "./ics.ts";

test("iCalendar text is escaped and folded at 75 octets without splitting characters", () => {
  assert.equal(escapeText("a,b;c\\d\nline"), "a\\,b\\;c\\\\d\\nline");
  const folded = foldLine(`SUMMARY:${"é".repeat(60)}`);
  for (const line of folded.split("\r\n"))
    assert.ok(new TextEncoder().encode(line).length <= 75);
  assert.equal(folded.replace(/\r\n /g, ""), `SUMMARY:${"é".repeat(60)}`);
});

test("timed events use UTC instants and all-day events use exclusive end dates", () => {
  const { ics, truncated } = renderIcs({
    calendarName: "Team calendar",
    nowMs: Date.parse("2026-10-31T12:00:00Z"),
    occurrences: [
      {
        uid: "a@owneverything",
        startMs: Date.parse("2026-11-02T16:00:00Z"),
        endMs: Date.parse("2026-11-02T16:30:00Z"),
        allDay: false,
        startDate: "2026-11-02",
        endDate: "2026-11-02",
        title: "Planning, weekly",
        location: "",
        description: "",
        updatedMs: Date.parse("2026-10-30T10:00:00Z"),
        sequence: 0,
      },
      {
        uid: "b@owneverything",
        startMs: 0,
        endMs: 0,
        allDay: true,
        startDate: "2026-11-05",
        endDate: "2026-11-06",
        title: "Offsite",
        location: "North office",
        description: "Bring laptops",
        updatedMs: Date.parse("2026-10-30T10:00:00Z"),
        sequence: 2,
      },
    ],
  });
  assert.equal(truncated, false);
  assert.match(ics, /^BEGIN:VCALENDAR\r\n/);
  assert.match(ics, /DTSTART:20261102T160000Z\r\nDTEND:20261102T163000Z/);
  assert.match(ics, /SUMMARY:Planning\\, weekly/);
  assert.match(ics, /DTSTART;VALUE=DATE:20261105\r\nDTEND;VALUE=DATE:20261107/);
  assert.match(ics, /END:VCALENDAR\r\n$/);
  const bounded = renderIcs({
    calendarName: "x",
    nowMs: 0,
    maxBytes: 600,
    occurrences: Array.from({ length: 10 }, (_, n) => ({
      uid: `${n}@owneverything`,
      startMs: 0,
      endMs: 60_000,
      allDay: false,
      startDate: "1970-01-01",
      endDate: "1970-01-01",
      title: "Event",
      location: "",
      description: "",
      updatedMs: 0,
      sequence: 0,
    })),
  });
  assert.equal(bounded.truncated, true);
  assert.ok(new TextEncoder().encode(bounded.ics).length <= 600);
  assert.match(bounded.ics, /END:VCALENDAR\r\n$/);
});
