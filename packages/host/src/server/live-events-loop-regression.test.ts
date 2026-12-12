import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { hintsFromCommittedMutation } from "./live-events.ts";

test("empty paired claim actions must not emit invalidation hints that trigger an infinite SSE feedback loop", () => {
  const orgId = randomUUID();

  // When PairedRunner calls agents.paired.claimRun and no run is queued,
  // result is { claim: null } and touched is []. Emitting a fallback
  // module="agents" hint causes LiveEventsBroker -> SSE -> PairedRunner -> claimRun
  // to loop infinitely while idle.
  const emptyAgentClaimHints = hintsFromCommittedMutation({
    organizationId: orgId,
    action: "agents.paired.claimRun",
    touched: [],
    input: { gatewayUrl: "https://workspace.example.com/api/mcp" },
    result: { claim: null },
  });
  assert.deepEqual(
    emptyAgentClaimHints,
    [],
    "agents.paired.claimRun with { claim: null } must emit zero invalidation hints",
  );

  // Same for automations.schedule.claimPaired returning { runs: [] }.
  const emptyScheduleClaimHints = hintsFromCommittedMutation({
    organizationId: orgId,
    action: "automations.schedule.claimPaired",
    touched: [],
    input: { limit: 5, leaseSeconds: 300 },
    result: { runs: [] },
  });
  assert.deepEqual(
    emptyScheduleClaimHints,
    [],
    "automations.schedule.claimPaired with { runs: [] } must emit zero invalidation hints",
  );
});

test("automations.schedule.reportPaired emits an agents invalidation hint when waking a downstream agent run", () => {
  const orgId = randomUUID();
  const schedRunId = randomUUID();
  const wokenAgentRunId = randomUUID();

  const hints = hintsFromCommittedMutation({
    organizationId: orgId,
    action: "automations.schedule.reportPaired",
    touched: [
      { module: "automations", type: "scheduled_run", id: schedRunId },
    ],
    input: {
      runId: schedRunId,
      leaseToken: randomUUID(),
      exitCode: 0,
      stdout: "wake up",
    },
    result: {
      id: schedRunId,
      status: "succeeded",
      agentRunId: wokenAgentRunId,
    },
  });

  assert.ok(
    hints.some((h) => h.module === "agents"),
    "Expected an agents invalidation hint when reportPaired creates an agentRunId",
  );
});
