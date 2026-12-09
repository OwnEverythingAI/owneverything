import { test } from "node:test";
import assert from "node:assert/strict";
import { covered, fillWeeks, reportWindows } from "./window.ts";
import { delta, formatValue, money, tileValue, ticks } from "./format.ts";

test("a past window covers whole UTC weeks and the previous window precedes it", () => {
  // Wednesday 2026-09-30; its week starts Monday 2026-09-28.
  const w = reportWindows({ weeks: 2, through: "2026-09-30" }, new Date("2026-10-31T12:00:00Z"));
  assert.deepEqual(w.window, {
    from: "2026-09-21T00:00:00.000Z",
    to: "2026-10-05T00:00:00.000Z",
    weeks: 2,
    partial: false,
  });
  assert.deepEqual(w.previous, {
    from: "2026-09-07T00:00:00.000Z",
    to: "2026-09-21T00:00:00.000Z",
  });
  assert.deepEqual(w.weeks, ["2026-09-21", "2026-09-28"]);
});

test("the current window ends now and is compared with the same span a window earlier", () => {
  const now = new Date("2026-10-29T15:30:00Z"); // Thursday
  const w = reportWindows({ weeks: 4 }, now);
  assert.equal(w.window.from, "2026-10-05T00:00:00.000Z");
  assert.equal(w.window.to, now.toISOString());
  assert.equal(w.window.partial, true);
  assert.equal(w.previous.from, "2026-09-07T00:00:00.000Z");
  assert.equal(w.previous.to, "2026-10-01T15:30:00.000Z");
  assert.deepEqual(w.weeks, ["2026-10-05", "2026-10-12", "2026-10-19", "2026-10-26"]);
  // A Sunday belongs to the week that started the Monday before.
  assert.deepEqual(
    reportWindows({ weeks: 1, through: "2026-10-25" }, now).weeks,
    ["2026-10-19"],
  );
  assert.throws(() => reportWindows({ weeks: 1, through: "2026-10-30" }, now), RangeError);
});

test("weeks before the first record are no data, later empty weeks are zero", () => {
  const weeks = ["2026-09-07", "2026-09-14", "2026-09-21", "2026-09-28"];
  const counts = [{ weekStart: "2026-09-28", count: 3 }];
  assert.deepEqual(fillWeeks(weeks, counts, "2026-09-16T10:00:00.000Z"), [null, 0, 0, 3]);
  assert.deepEqual(fillWeeks(weeks, counts, null), [null, null, null, null]);
  assert.equal(covered(5, { to: "2026-09-16T10:00:00.000Z" }, "2026-09-16T10:00:00.000Z"), null);
  assert.equal(covered(0, { to: "2026-09-17T00:00:00.000Z" }, "2026-09-16T10:00:00.000Z"), 0);
});

test("formatting keeps currencies apart and never shows missing data as zero", () => {
  assert.equal(money(125_000, "USD"), "$1,250");
  assert.equal(money(125_050, "USD"), "$1,250.50");
  assert.equal(money(70_000, "JPY"), "¥70,000");
  assert.equal(formatValue(null, "count", null), "No data");
  assert.equal(formatValue(0, "count", null), "0");
  assert.equal(formatValue(36, "hours", null), "36 h");
  assert.equal(formatValue(72, "hours", null), "3.0 days");
  assert.deepEqual(ticks(7), [0, 2, 4, 6, 8]);
  const base = {
    key: "x",
    title: "X",
    definition: "",
    unit: "count",
    currency: null,
    estimate: false,
    windowed: true,
  } as const;
  assert.deepEqual(delta({ ...base, value: 12, previous: 8, better: "higher" }), {
    change: 4,
    tone: "good",
    text: "+4 (50%)",
  });
  assert.equal(delta({ ...base, value: 12, previous: 8, better: "lower" })?.tone, "bad");
  assert.equal(delta({ ...base, value: 12, previous: null, better: null }), null);
  assert.equal(delta({ ...base, windowed: false, value: 3, previous: 1, better: null }), null);
  // A tile keeps small amounts exact, drops cents from 10,000 and shortens from a million.
  const amount = { ...base, unit: "money", currency: "USD", windowed: false, previous: null, better: null } as const;
  assert.equal(tileValue({ ...amount, value: 1_250 }), "$12.50");
  assert.equal(tileValue({ ...amount, value: 3_653_750 }), "$36,538");
  assert.equal(tileValue({ ...amount, value: 99_999_999 }), "$1M");
  assert.equal(tileValue({ ...amount, value: 3_784_175_050 }), "$37.84M");
  assert.equal(tileValue({ ...amount, value: null }), "No data");
  assert.equal(tileValue({ ...base, value: 749, previous: null, better: null }), "749");
});
