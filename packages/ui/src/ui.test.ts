import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  AskAi,
  AskAiProvider,
  applyFilterRules,
  avatarInitials,
  avatarTint,
  computeColumnAggregation,
  createIdempotencyKey,
  defaultOperatorsForFieldType,
  filterComboboxOptions,
  isConflictError,
  matchesFilterRule,
  reorderByIds,
  type ComboboxOption,
  type FilterRule,
} from "./index.ts";

test("filterComboboxOptions matches label, description, keywords, and handles empty query", () => {
  const options: ComboboxOption[] = [
    {
      value: "urgent",
      label: "Urgent",
      description: "Needs immediate attention",
      keywords: "p0 critical",
    },
    {
      value: "normal",
      label: "Normal",
      description: "Standard priority",
      keywords: "p2",
    },
  ];

  assert.deepEqual(filterComboboxOptions(options, ""), options);
  assert.deepEqual(filterComboboxOptions(options, "   "), options);
  assert.deepEqual(
    filterComboboxOptions(options, "URG").map((o) => o.value),
    ["urgent"],
  );
  assert.deepEqual(
    filterComboboxOptions(options, "immediate").map((o) => o.value),
    ["urgent"],
  );
  assert.deepEqual(
    filterComboboxOptions(options, "P2").map((o) => o.value),
    ["normal"],
  );
  assert.deepEqual(filterComboboxOptions(options, "nonexistent"), []);
});

test("matchesFilterRule supports all operators and null/missing values", () => {
  assert.equal(
    matchesFilterRule("Open", { id: "1", field: "status", operator: "eq", value: "open" }),
    true,
  );
  assert.equal(
    matchesFilterRule("Closed", { id: "2", field: "status", operator: "neq", value: "open" }),
    true,
  );
  assert.equal(
    matchesFilterRule("Acme Corp", { id: "3", field: "name", operator: "contains", value: "acme" }),
    true,
  );
  assert.equal(
    matchesFilterRule(null, { id: "4", field: "name", operator: "contains", value: "acme" }),
    false,
  );
  assert.equal(
    matchesFilterRule("in_progress", {
      id: "5",
      field: "status",
      operator: "in",
      value: ["open", "in_progress"],
    }),
    true,
  );
  assert.equal(
    matchesFilterRule("done", {
      id: "6",
      field: "status",
      operator: "in",
      value: ["open", "in_progress"],
    }),
    false,
  );
  assert.equal(
    matchesFilterRule(150, { id: "7", field: "amount", operator: "gt", value: 100 }),
    true,
  );
  assert.equal(
    matchesFilterRule(50, { id: "8", field: "amount", operator: "lt", value: 100 }),
    true,
  );
  assert.equal(
    matchesFilterRule(null, { id: "9", field: "amount", operator: "gt", value: 100 }),
    false,
  );
  assert.equal(
    matchesFilterRule("", { id: "10", field: "owner", operator: "is_empty" }),
    true,
  );
  assert.equal(
    matchesFilterRule(undefined, { id: "11", field: "owner", operator: "is_empty" }),
    true,
  );
  assert.equal(
    matchesFilterRule("Ada", { id: "12", field: "owner", operator: "is_not_empty" }),
    true,
  );
  assert.equal(
    matchesFilterRule([], { id: "13", field: "tags", operator: "is_empty" }),
    true,
  );
});

test("applyFilterRules supports AND and OR conjunctions", () => {
  const rows = [
    { id: "1", status: "open", amount: 500, active: true },
    { id: "2", status: "open", amount: 50, active: false },
    { id: "3", status: "won", amount: 1200, active: true },
  ];
  const rules: FilterRule[] = [
    { id: "r1", field: "status", operator: "eq", value: "open" },
    { id: "r2", field: "amount", operator: "gt", value: 100 },
  ];

  assert.deepEqual(
    applyFilterRules(rows, rules, (r, f) => r[f as keyof typeof r], "and").map(
      (r) => r.id,
    ),
    ["1"],
  );
  assert.deepEqual(
    applyFilterRules(rows, rules, (r, f) => r[f as keyof typeof r], "or").map(
      (r) => r.id,
    ),
    ["1", "2", "3"],
  );
  assert.deepEqual(
    defaultOperatorsForFieldType("select"),
    ["eq", "neq", "in", "is_empty", "is_not_empty"],
  );
});

test("computeColumnAggregation computes count, sum, avg, min, max and handles nulls/non-numeric/empty", () => {
  assert.equal(computeColumnAggregation([], "count"), 0);
  assert.equal(computeColumnAggregation([], "sum"), null);
  assert.equal(computeColumnAggregation([], "avg"), null);
  assert.equal(computeColumnAggregation([], "min"), null);
  assert.equal(computeColumnAggregation([], "max"), null);

  const mixed = [10, null, "not-a-number", 20, undefined, "30"];
  assert.equal(computeColumnAggregation(mixed, "count"), 4);
  assert.equal(computeColumnAggregation(mixed, "sum"), 60);
  assert.equal(computeColumnAggregation(mixed, "avg"), 20);
  assert.equal(computeColumnAggregation(mixed, "min"), 10);
  assert.equal(computeColumnAggregation(mixed, "max"), 30);

  assert.equal(computeColumnAggregation([null, "abc"], "sum"), null);
});

test("reorderByIds handles forward, backward, same-ID, and unknown IDs", () => {
  const items = [{ id: "a" }, { id: "b" }, { id: "c" }];
  const forward = reorderByIds(items, (item) => item.id, "a", "c");
  assert.deepEqual(forward, {
    items: [{ id: "b" }, { id: "c" }, { id: "a" }],
    fromIndex: 0,
    toIndex: 2,
  });

  const backward = reorderByIds(items, (item) => item.id, "c", "a");
  assert.deepEqual(backward, {
    items: [{ id: "c" }, { id: "a" }, { id: "b" }],
    fromIndex: 2,
    toIndex: 0,
  });

  assert.equal(reorderByIds(items, (item) => item.id, "b", "b"), null);
  assert.equal(reorderByIds(items, (item) => item.id, "missing", "a"), null);
  assert.equal(reorderByIds(items, (item) => item.id, "a", "missing"), null);
});

test("createIdempotencyKey and isConflictError behave deterministically", () => {
  const k1 = createIdempotencyKey();
  const k2 = createIdempotencyKey();
  assert.notEqual(k1, k2);
  assert.match(
    k1,
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
  );

  assert.equal(isConflictError({ status: 409 }), true);
  assert.equal(isConflictError({ code: "CONFLICT" }), true);
  assert.equal(isConflictError(new Error("Please refresh before saving")), true);
  assert.equal(isConflictError(new Error("Network timeout")), false);
});

test("avatarInitials uses the first and last word and tolerates empty names", () => {
  assert.equal(avatarInitials("Alex Morgan"), "AM");
  assert.equal(avatarInitials("  maya   de la chen "), "MC");
  assert.equal(avatarInitials("Harbor"), "H");
  assert.equal(avatarInitials(""), "");
  assert.equal(avatarInitials(null), "");
  assert.equal(avatarInitials(undefined), "");
});

test("avatarTint is stable, case-insensitive and within the tint range", () => {
  assert.equal(avatarTint("Alex Morgan"), avatarTint("alex morgan "));
  for (const name of ["Alex Morgan", "Sam Brooks", "Maya Chen", "", null]) {
    const tint = avatarTint(name);
    assert.ok(Number.isInteger(tint) && tint >= 0 && tint < 6);
  }
});

test("AskAi renders Start a thread inside Desktop Thread mode and Copy prompt in standalone browser mode", () => {
  const browserHtml = renderToStaticMarkup(
    createElement(AskAiProvider, {
      connection: { connected: true, href: "/agents?tab=mcp" },
      children: createElement(AskAi, {
        title: "Ask your AI to add them",
        description: "Describe the deals or paste a list.",
        label: "What should it add?",
        placeholder: "Describe them in your own words",
        examples: ["Add a $20,000 deal for Northwind Logistics."],
        prompt: (req) => `Prompt: ${req || "ask"}`,
      }),
    }),
  );
  assert.match(browserHtml, /Copy prompt/);
  assert.match(browserHtml, /Your AI is connected to this workspace\./);
  assert.match(browserHtml, /Show the prompt/);
  assert.doesNotMatch(browserHtml, /Start a thread/);

  const desktopHtml = renderToStaticMarkup(
    createElement(AskAiProvider, {
      connection: undefined,
      startThread: () => {},
      children: createElement(AskAi, {
        title: "Ask your AI to add them",
        description: "Describe the deals or paste a list.",
        label: "What should it add?",
        placeholder: "Describe them in your own words",
        examples: ["Add a $20,000 deal for Northwind Logistics."],
        prompt: (req) => `Prompt: ${req || "ask"}`,
      }),
    }),
  );
  assert.match(desktopHtml, /Start a thread/);
  assert.match(desktopHtml, /Opens a new thread in this workspace\./);
  assert.doesNotMatch(desktopHtml, /Copy prompt/);
  assert.doesNotMatch(desktopHtml, /Show the prompt/);
  assert.doesNotMatch(desktopHtml, /Your AI is connected/);

  const desktopCompactHtml = renderToStaticMarkup(
    createElement(AskAiProvider, {
      connection: undefined,
      startThread: () => {},
      children: createElement(AskAi, {
        title: "Ask your AI to add it",
        label: "What should it add?",
        compact: true,
        prompt: (req) => `Prompt: ${req || "ask"}`,
      }),
    }),
  );
  assert.match(desktopCompactHtml, /Start a thread/);
  assert.doesNotMatch(desktopCompactHtml, /Copy prompt/);
});
