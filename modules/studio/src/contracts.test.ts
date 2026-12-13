import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import {
  CreateStudioDraft,
  ListStudioCalendar,
  PromoteStudioLearning,
  ProposeStudioLearning,
  StudioChannel,
  StudioExportFormat,
  StudioPromotionStatus,
  studioEvents,
} from "@owneverything/contracts";

const UUID_1 = "11111111-1111-4111-8111-111111111111";
const UUID_2 = "22222222-2222-4222-8222-222222222222";

test("Studio enums and event schemas are JSON-Schema safe", () => {
  assert.deepEqual(StudioChannel.options, [
    "linkedin",
    "x",
    "shorts_script",
    "reddit",
    "newsletter",
    "blog",
    "community",
    "custom",
  ]);
  assert.deepEqual(StudioExportFormat.options, [
    "markdown",
    "json",
    "channel_text",
  ]);
  assert.deepEqual(StudioPromotionStatus.options, [
    "proposed",
    "promoted",
    "rejected",
  ]);
  for (const event of studioEvents) {
    const jsonSchema = z.toJSONSchema(event.payload);
    assert.equal(typeof jsonSchema, "object");
  }
});

test("Offset datetime enforcement on scheduledFor and calendar range", () => {
  assert.throws(() =>
    CreateStudioDraft.parse({
      channel: "linkedin",
      title: "Draft without offset",
      status: "scheduled",
      scheduledFor: "2026-12-20T10:00:00",
    }),
  );

  assert.throws(() =>
    CreateStudioDraft.parse({
      channel: "linkedin",
      title: "Scheduled without timestamp",
      status: "scheduled",
    }),
  );

  const valid = CreateStudioDraft.parse({
    channel: "shorts_script",
    format: "script",
    title: "Short video hook",
    status: "scheduled",
    scheduledFor: "2026-12-20T10:00:00Z",
    timeZone: "America/New_York",
  });
  assert.equal(valid.channel, "shorts_script");

  assert.throws(() =>
    ListStudioCalendar.parse({
      startAt: "2026-12-20T10:00:00",
      endAt: "2026-12-27T10:00:00Z",
    }),
  );
  assert.throws(() =>
    ListStudioCalendar.parse({
      startAt: "2026-12-27T10:00:00Z",
      endAt: "2026-12-20T10:00:00Z",
    }),
  );
});

test("Learning propose & promote enforce CreateMemoryEntry bounds, workspace scopeId rule, and promotionId/direct refinement", () => {
  assert.throws(() =>
    ProposeStudioLearning.parse({
      title: "Workspace scope cannot have scopeId",
      body: "Body text",
      scopeKind: "workspace",
      scopeId: "cust_123",
    }),
  );

  const validProposal = ProposeStudioLearning.parse({
    draftId: UUID_1,
    title: "Customer messaging resonance",
    body: "Prospects responded best to concrete onboarding timelines.",
    scopeKind: "customer",
    scopeId: "cust_123",
    scopeLabel: "Acme",
    tags: ["positioning", "q4"],
  });
  assert.equal(validProposal.kind, "learning");

  // PromoteStudioLearning: requires either (promotionId && expectedVersion) or (title && body)
  assert.throws(() =>
    PromoteStudioLearning.parse({
      promotionId: UUID_1,
    }),
  );
  assert.throws(() =>
    PromoteStudioLearning.parse({
      title: "Missing body",
    }),
  );
  assert.throws(() =>
    PromoteStudioLearning.parse({
      promotionId: UUID_1,
      expectedVersion: 1,
      scopeKind: "workspace",
      scopeId: "bad",
    }),
  );
  assert.throws(() =>
    PromoteStudioLearning.parse({
      title: "Direct promote with workspace scopeId",
      body: "Body",
      scopeId: "bad",
    }),
  );

  const byId = PromoteStudioLearning.parse({
    promotionId: UUID_1,
    expectedVersion: 2,
  });
  assert.equal(byId.promotionId, UUID_1);

  const direct = PromoteStudioLearning.parse({
    draftId: UUID_2,
    title: "Direct learning",
    body: "Verified in Q4 campaign.",
    scopeKind: "workspace",
    tags: ["launch"],
  });
  assert.equal(direct.title, "Direct learning");
});
