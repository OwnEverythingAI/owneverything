import assert from "node:assert/strict";
import { test } from "node:test";
import type { WebModule } from "@owneverything/core/web";
import { PLUGIN_API_VERSION } from "@owneverything/contracts";
import { composeModules } from "../compose.ts";
import { checkedSearchPage, searchProviders } from "./providers.ts";

const notes: WebModule = {
  manifest: {
    name: "notes",
    version: "1.0.0",
    apiVersion: `^${PLUGIN_API_VERSION}`,
    description: "Notes",
    entities: [],
    publishes: [],
    subscribes: [],
    actions: [],
    permissions: ["notes:read"],
  },
  title: "Notes",
  description: "Independent notes",
  component: () => null,
  records: [{ type: "note", title: "Note details", component: () => null }],
  search: [
    {
      key: "notes",
      title: "Notes",
      permission: "notes:read",
      async search() {
        return { rows: [], nextCursor: null };
      },
    },
  ],
};
const row = {
  reference: { module: "notes", type: "note", id: "note-1" },
  title: "Release plan",
  description: "Decisions",
};
test("native customer search providers compose with declared permissions and record targets", () => {
  assert.equal(composeModules([notes]).length, 1);
  assert.deepEqual(searchProviders([notes], []), []);
  const [provider] = searchProviders([notes], ["notes:read"]);
  assert.equal(provider!.id, "notes.notes");
  assert.deepEqual(
    checkedSearchPage(provider!, { rows: [row], nextCursor: null }, 20).rows,
    [row],
  );
  assert.throws(
    () =>
      composeModules([
        { ...notes, search: [notes.search![0]!, notes.search![0]!] },
      ]),
    /Duplicate search provider/,
  );
  assert.throws(
    () =>
      composeModules([
        { ...notes, search: [{ ...notes.search![0]!, key: "../escape" }] },
      ]),
    /Invalid search/,
  );
  assert.throws(
    () =>
      composeModules([
        {
          ...notes,
          search: [{ ...notes.search![0]!, permission: "secret:read" }],
        },
      ]),
    /Undeclared search permission/,
  );
});
test("provider pages reject oversized, duplicate, cross-module and unregistered record results", () => {
  const [provider] = searchProviders([notes], ["notes:read"]);
  assert.throws(
    () => checkedSearchPage(provider!, { rows: [row], nextCursor: null }, 0),
    /page limit/,
  );
  assert.throws(
    () =>
      checkedSearchPage(provider!, { rows: [row, row], nextCursor: null }, 20),
    /duplicate record/,
  );
  for (const reference of [
    { ...row.reference, module: "projects" },
    { ...row.reference, type: "unregistered" },
  ])
    assert.throws(
      () =>
        checkedSearchPage(
          provider!,
          { rows: [{ ...row, reference }], nextCursor: null },
          20,
        ),
      /unsupported record target/,
    );
  assert.throws(() =>
    checkedSearchPage(
      provider!,
      { rows: [row], nextCursor: "x".repeat(4001) },
      20,
    ),
  );
  assert.throws(() =>
    checkedSearchPage(
      provider!,
      { rows: [{ ...row, title: "" }], nextCursor: null },
      20,
    ),
  );
});
