import assert from "node:assert/strict";
import { test } from "node:test";
import { monthDays, shiftMonth } from "./calendar-dates.ts";

test("deadline months use six complete Monday-based weeks across leap days and year boundaries", () => {
  assert.equal(monthDays("2028-02").length, 42);
  assert.equal(monthDays("2028-02")[0], "2028-01-31");
  assert.ok(monthDays("2028-02").includes("2028-02-29"));
  assert.ok(!monthDays("2027-02").includes("2027-02-29"));
  assert.equal(shiftMonth("2026-12", 1), "2027-01");
  assert.equal(shiftMonth("2026-01", -1), "2025-12");
  for (const month of ["2026-03", "2026-11"]) {
    const days = monthDays(month);
    assert.equal(new Set(days).size, 42);
    for (let n = 1; n < days.length; n++)
      assert.equal(Date.parse(days[n]!) - Date.parse(days[n - 1]!), 86400000);
  }
  assert.throws(() => monthDays("2026-13"));
});
