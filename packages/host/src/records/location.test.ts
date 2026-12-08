import assert from "node:assert/strict";
import { test } from "node:test";
import { readRecordLocation, withRecord } from "./location.ts";

test("record links preserve module context and round trip opaque identities", () => {
  const reference = {
    module: "notes",
    type: "page",
    id: "external:42/section",
  };
  const base = { query: "weekly review", projectId: "project-a", owner: "me" };
  const opened = withRecord(base, reference);
  assert.deepEqual(readRecordLocation(opened), {
    state: "open",
    reference,
    expanded: false,
  });
  const expanded = withRecord(opened, reference, true);
  assert.deepEqual(readRecordLocation(expanded), {
    state: "open",
    reference,
    expanded: true,
  });
  assert.deepEqual(withRecord(expanded, null), base);
  assert.deepEqual(base, {
    query: "weekly review",
    projectId: "project-a",
    owner: "me",
  });
});

test("partial and malformed addresses never resolve a contribution", () => {
  assert.deepEqual(readRecordLocation({ query: "work" }), { state: "closed" });
  for (const search of [
    { recordId: "42" },
    { recordView: "full" },
    { recordModule: "../notes", recordType: "page", recordId: "42" },
    { recordModule: "notes", recordType: "page", recordId: ["42"] },
    { recordModule: "notes", recordType: "page", recordId: "\n42" },
    {
      recordModule: "notes",
      recordType: "page",
      recordId: "42",
      recordView: "popup",
    },
  ])
    assert.deepEqual(readRecordLocation(search), { state: "invalid" });
});
