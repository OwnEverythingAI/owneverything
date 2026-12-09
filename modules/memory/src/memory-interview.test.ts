import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateMemoryEntry } from "@owneverything/contracts";
import {
  INTERVIEW_QUESTIONS,
  buildInterviewEntries,
} from "./memory-interview.tsx";

test("buildInterviewEntries filters blank answers and produces valid CreateMemoryEntry payloads", () => {
  const drafts = buildInterviewEntries(
    {
      overview: "  We build scheduling software for repair shops.  ",
      customers: "   ",
      offers: "Two plans, billed monthly per location.",
      voice: "Clear, grounded, never salesy.",
    },
    {
      offers: "Plans & pricing",
    },
  );

  assert.equal(INTERVIEW_QUESTIONS.length, 6);
  assert.equal(drafts.length, 3);
  assert.equal(drafts[0]!.title, "Business overview");
  assert.equal(drafts[0]!.kind, "fact");
  assert.equal(drafts[1]!.title, "Plans & pricing");
  assert.equal(drafts[2]!.kind, "playbook");

  for (const draft of drafts) {
    const parsed = CreateMemoryEntry.parse({
      kind: draft.kind,
      title: draft.title,
      body: draft.body,
      scopeKind: draft.scopeKind,
      tags: draft.tags,
      sourceKind: draft.sourceKind,
    });
    assert.equal(parsed.scopeKind, "workspace");
    assert.equal(parsed.sourceKind, "manual");
  }
});
