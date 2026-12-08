import assert from "node:assert/strict";
import { test } from "node:test";
import { readViewState, replaceViewState } from "./view-state.ts";

test("module view state preserves other modules and record addresses", () => {
  const search = {
    recordModule: "projects",
    recordId: "42",
    "view.notes": { sort: "title" },
  };
  const changed = replaceViewState(search, "projects", {
    filters: { due: "overdue" },
  });
  assert.deepEqual(readViewState(changed["view.projects"]), {
    filters: { due: "overdue" },
  });
  assert.deepEqual(replaceViewState(changed, "projects", {}), search);
  assert.equal(search.recordId, "42");
});
test("malformed or oversized view state is ignored on read and rejected on write", () => {
  for (const value of [
    null,
    [],
    "query",
    { query: "x".repeat(12_001) },
    { function: () => null },
  ])
    assert.deepEqual(readViewState(value), {});
  assert.throws(
    () => replaceViewState({}, "notes", { value: "x".repeat(12_001) }),
    /too large/,
  );
  assert.throws(() => replaceViewState({}, "notes", { value: undefined }));
});
