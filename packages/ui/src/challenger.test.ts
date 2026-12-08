import assert from "node:assert/strict";
import test from "node:test";
import {
  applyFilterRules,
  computeColumnAggregation,
  isConflictError,
  matchesFilterRule,
  resolvePopoverPortalRoot,
  type FilterRule,
} from "./index.ts";
import { needsMarkdownSourceEditor } from "./editor/index.ts";

test("computeColumnAggregation handles large arrays (>150k items) for min and max without stack overflow", () => {
  const values = Array.from({ length: 200_000 }, (_, index) => index + 1);
  assert.equal(computeColumnAggregation(values, "min"), 1);
  assert.equal(computeColumnAggregation(values, "max"), 200_000);
});

test("matchesFilterRule does not treat NaN as greater than or less than finite numbers", () => {
  const gtRule: FilterRule = {
    id: "gt-10",
    field: "amount",
    operator: "gt",
    value: 10,
  };
  const ltRule: FilterRule = {
    id: "lt-100",
    field: "amount",
    operator: "lt",
    value: 100,
  };

  assert.equal(matchesFilterRule(Number.NaN, gtRule), false);
  assert.equal(matchesFilterRule(Number.NaN, ltRule), false);
});

test("isConflictError does not false-positive on numbers containing 409 such as 4096", () => {
  assert.equal(isConflictError(new Error("Payload exceeds 4096 bytes")), false);
  assert.equal(isConflictError("4096 limit reached"), false);
  assert.equal(isConflictError({ status: 409 }), true);
  assert.equal(isConflictError({ code: "CONFLICT" }), true);
  assert.equal(isConflictError(new Error("HTTP 409 Conflict")), true);
});

test("resolvePopoverPortalRoot is safe in SSR when document is undefined and applyFilterRules scales", () => {
  assert.equal(typeof document, "undefined");
  assert.equal(resolvePopoverPortalRoot(null), null);
  assert.equal(
    resolvePopoverPortalRoot({ closest: () => null } as unknown as Element),
    null,
  );
  assert.equal(needsMarkdownSourceEditor("Hello <span>world</span>"), true);

  const rows = Array.from({ length: 500 }, (_, i) => ({ id: i, amount: i }));
  const rules: FilterRule[] = Array.from({ length: 200 }, (_, i) => ({
    id: `r-${i}`,
    field: "amount",
    operator: "gt",
    value: -1,
  }));
  assert.equal(
    applyFilterRules(rows, rules, (row, field) => row[field as keyof typeof row])
      .length,
    500,
  );
});
