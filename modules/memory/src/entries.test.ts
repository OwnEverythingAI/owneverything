import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateMemoryEntry, UpdateMemoryEntry } from "@owneverything/contracts";
import { events, manifest } from "./index.ts";
import { memoryEntrySearch } from "./search-web.ts";

test("memory manifest, events, and search contribution declare structured knowledge", () => {
  assert.deepEqual(manifest.entities, ["customer"]);
  for (const action of [
    "memory.entry.list",
    "memory.entry.get",
    "memory.entry.search",
    "memory.entry.revisions",
    "memory.entry.create",
    "memory.entry.update",
    "memory.entry.archive",
    "memory.entry.promoteThread",
  ]) {
    assert.ok(manifest.actions.includes(action), `missing action ${action}`);
  }
  for (const evt of [
    "memory.entry.created",
    "memory.entry.updated",
    "memory.entry.archived",
  ]) {
    assert.ok(manifest.publishes.includes(evt), `missing publish ${evt}`);
    assert.ok(events.some((e) => e.type === evt), `missing event ${evt}`);
  }

  assert.equal(memoryEntrySearch.key, "entries");
  assert.equal(memoryEntrySearch.permission, "memory:read");
});

test("memoryEntrySearch maps search results to memory entry record references", async () => {
  const entryId = "11111111-1111-4111-8111-111111111111";
  const page = await memoryEntrySearch.search({
    query: "onboarding",
    limit: 10,
    actions: {
      permissions: ["memory:read"],
      async execute(name, input) {
        assert.equal(name, "memory.entry.search");
        assert.deepEqual(input, {
          query: "onboarding",
          status: "active",
          limit: 10,
        });
        return {
          rows: [
            {
              id: entryId,
              kind: "playbook",
              title: "Harbor onboarding",
              body: "Steps for cutover.",
              scopeKind: "customer",
              scopeId: "harbor",
              scopeLabel: "Harbor Logistics",
              tags: ["onboarding", "sso"],
              status: "active",
              version: 2,
              sourceKind: "manual",
              sourceRef: null,
              threadId: null,
              createdByKind: "user",
              createdById: "u1",
              createdByName: "Alice",
              createdRunId: null,
              updatedByKind: "user",
              updatedById: "u1",
              updatedByName: "Alice",
              updatedRunId: null,
              archivedByKind: null,
              archivedById: null,
              archivedAt: null,
              createdAt: "2026-12-04T00:00:00.000Z",
              updatedAt: "2026-12-04T00:00:00.000Z",
              rank: 0.75,
            },
          ],
          nextAfter: null,
        };
      },
    },
  });
  assert.equal(page.nextCursor, null);
  assert.deepEqual(page.rows, [
    {
      reference: { module: "memory", type: "entry", id: entryId },
      title: "Harbor onboarding",
      description: "playbook · Harbor Logistics · onboarding, sso · v2",
    },
  ]);
});

test("memory entry input schemas reject unknown keys", () => {
  assert.throws(() =>
    CreateMemoryEntry.parse({
      title: "Fact",
      body: "Body",
      extraField: true,
    }),
  );
  assert.throws(() =>
    UpdateMemoryEntry.parse({
      id: "11111111-1111-4111-8111-111111111111",
      expectedVersion: 1,
      extraField: true,
    }),
  );
});
