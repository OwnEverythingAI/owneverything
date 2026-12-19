import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
  OptimisticUserMessage,
  ThreadInteraction,
  ThreadMessage,
  ThreadSummary,
  ThreadToolCallRecord,
  ThreadTurn,
  ToolExecution,
} from "../types.ts";
import { buildTimelineProjection, buildTimelineRows } from "./timeline.ts";

function makeThread(overrides: Partial<ThreadSummary> = {}): ThreadSummary {
  return {
    id: "th_1",
    title: "Test thread",
    workspaceConnectionId: "ws_1",
    archivedAt: null,
    pinned: false,
    section: "default",
    executionPolicy: {
      workspaceAuthority: {
        read: "allow",
        internal_write: "allow",
        external_effect: "confirm",
        destructive: "confirm",
        admin: "confirm",
      },
      capabilityProfile: "business",
      localApprovalMode: "standard",
    },
    environmentKind: "workspace-only",
    environmentConfig: { providerId: "codex" },
    originKind: "user",
    originRef: null,
    scheduleId: null,
    scheduleRunId: null,
    agentRunId: null,
    threadKey: null,
    createdAt: "2026-12-19T00:00:00.000Z",
    updatedAt: "2026-12-19T00:00:00.000Z",
    status: "idle",
    activeTurnId: null,
    providerId: "codex",
    model: null,
    lastSeq: 1,
    lastReadSeq: 1,
    unreadCount: 0,
    pendingInteractionCount: 0,
    queuedInputCount: 0,
    ...overrides,
  };
}

function makeMessage(overrides: Partial<ThreadMessage> = {}): ThreadMessage {
  return {
    id: "m_1",
    threadId: "th_1",
    turnId: "t_1",
    role: "user",
    content: { text: "Hello" },
    attachments: [],
    blobPath: null,
    seq: 1,
    eventSeq: 1,
    finalized: true,
    createdAt: "2026-12-19T00:00:00.000Z",
    updatedAt: "2026-12-19T00:00:00.000Z",
    ...overrides,
  };
}

function makeTurn(overrides: Partial<ThreadTurn> = {}): ThreadTurn {
  return {
    id: "t_1",
    threadId: "th_1",
    providerSessionId: null,
    turnSeq: 1,
    status: "completed",
    principalKind: "human",
    triggerKind: "user_message",
    errorCode: null,
    errorMessage: null,
    rateLimitResetAt: null,
    startedAt: "2026-12-19T00:00:00.000Z",
    finishedAt: "2026-12-19T00:00:01.000Z",
    ...overrides,
  };
}

describe("buildTimelineRows / buildTimelineProjection", () => {
  it("returns empty rows in draft mode with no optimistic sends, and renders optimistic bubbles + placeholder while sending", () => {
    const emptyRows = buildTimelineRows({
      thread: null,
      messages: [],
      turns: [],
      streamingDelta: null,
      interactions: [],
      records: [],
      toolExecutions: [],
      toolCalls: [],
      optimisticSends: [],
      unreadCutoffSeq: null,
      rateLimitState: null,
      principalMismatchError: null,
    });
    assert.deepEqual(emptyRows, []);

    const optSending: OptimisticUserMessage = {
      clientRequestId: "req_1",
      threadId: "__draft__:ws_1",
      text: "Draft prompt",
      attachments: [],
      createdAt: "2026-12-19T00:00:00.000Z",
      status: "sending",
    };
    const sendingRows = buildTimelineRows({
      thread: null,
      messages: [],
      turns: [],
      streamingDelta: null,
      interactions: [],
      records: [],
      toolExecutions: [],
      toolCalls: [],
      optimisticSends: [optSending],
      unreadCutoffSeq: null,
      rateLimitState: null,
      principalMismatchError: null,
    });
    assert.deepEqual(
      sendingRows.map((r) => r.kind),
      ["user_message", "streaming_placeholder"],
    );

    const unconfirmedRows = buildTimelineRows({
      thread: null,
      messages: [],
      turns: [],
      streamingDelta: null,
      interactions: [],
      records: [],
      toolExecutions: [],
      toolCalls: [],
      optimisticSends: [
        {
          ...optSending,
          status: "unconfirmed",
          errorMessage: "Could not confirm delivery — check thread before retrying",
        },
      ],
      unreadCutoffSeq: null,
      rateLimitState: null,
      principalMismatchError: null,
    });
    assert.deepEqual(
      unconfirmedRows.map((r) => r.kind),
      ["user_message"],
    );
  });

  it("places unread_divider using eventSeq (not msg.seq) and emits automation origin", () => {
    const rows = buildTimelineRows({
      thread: makeThread({
        originKind: "automation",
        originRef: "Daily Digest",
      }),
      messages: [
        makeMessage({ id: "m_1", seq: 10, eventSeq: 2, role: "user" }),
        makeMessage({
          id: "m_2",
          seq: 11,
          eventSeq: 6,
          role: "assistant",
          content: { text: "New reply" },
        }),
      ],
      turns: [makeTurn()],
      streamingDelta: null,
      interactions: [],
      records: [],
      toolExecutions: [],
      toolCalls: [],
      unreadCutoffSeq: 4,
      rateLimitState: null,
      principalMismatchError: null,
    });

    assert.deepEqual(
      rows.map((r) => r.kind),
      ["origin", "user_message", "unread_divider", "assistant_turn"],
    );
    const divider = rows[2];
    assert.equal(divider?.kind, "unread_divider");
    if (divider?.kind === "unread_divider") {
      assert.equal(divider.beforeMessageId, "m_2");
    }
  });

  it("merges matching unfinalized assistant message with streamingDelta without duplicate assistant or placeholder rows", () => {
    const rows = buildTimelineRows({
      thread: makeThread({ status: "running", activeTurnId: "t_run" }),
      messages: [
        makeMessage({
          id: "m_a1",
          turnId: "t_run",
          role: "assistant",
          finalized: false,
          content: { text: "Partial " },
        }),
      ],
      turns: [makeTurn({ id: "t_run", status: "running", finishedAt: null })],
      streamingDelta: {
        turnId: "t_run",
        messageId: "m_a1",
        answerText: "delta",
        reasoningText: "thinking",
      },
      interactions: [],
      records: [],
      toolExecutions: [],
      toolCalls: [],
      unreadCutoffSeq: null,
      rateLimitState: null,
      principalMismatchError: null,
    });

    assert.deepEqual(
      rows.map((r) => r.kind),
      ["assistant_turn"],
    );
    const row = rows[0];
    assert.equal(row?.kind, "assistant_turn");
    if (row?.kind === "assistant_turn") {
      assert.equal(row.streamingDelta?.answerText, "delta");
    }
  });

  it("suppresses stale failed turn when a newer turn exists and projects rate_limit / unknown_outcome / interactions / tool_steps", () => {
    const staleCleared = buildTimelineProjection({
      thread: makeThread({ status: "running", activeTurnId: "t_2" }),
      messages: [],
      turns: [
        makeTurn({
          id: "t_1",
          turnSeq: 1,
          status: "failed",
          errorCode: "PROTOCOL_ERROR",
          errorMessage: "Old failure",
        }),
        makeTurn({
          id: "t_2",
          turnSeq: 2,
          status: "running",
          finishedAt: null,
        }),
      ],
      streamingDelta: null,
      interactions: [],
      records: [],
      toolExecutions: [],
      toolCalls: [],
      unreadCutoffSeq: null,
      rateLimitState: null,
      principalMismatchError: null,
    });
    assert.equal(staleCleared.latestFailedTurn, null);
    assert.equal(
      staleCleared.rows.some((r) => r.kind === "recovery"),
      false,
    );

    const interaction: ThreadInteraction = {
      id: "ix_1",
      threadId: "th_1",
      turnId: "t_2",
      kind: "provider_permission",
      status: "pending",
      title: "Allow Edit?",
      payload: {},
      resolution: null,
      createdAt: "2026-12-19T00:00:00.000Z",
      resolvedAt: null,
    };
    const toolCall: ThreadToolCallRecord = {
      toolCallId: "tc_1",
      turnId: "t_2",
      providerSessionId: null,
      toolName: "Edit",
      canonicalAction: null,
      riskTier: "internal_write",
      inputSummary: { file_path: "a.ts" },
      status: "started",
      seq: 3,
      createdAt: "2026-12-19T00:00:00.000Z",
      updatedAt: "2026-12-19T00:00:00.000Z",
    };
    const toolExec: ToolExecution = {
      id: "te_1",
      threadId: "th_1",
      turnId: "t_2",
      workspaceConnectionId: "ws_1",
      canonicalAction: "crm.deal.update",
      viaTool: "actions_run",
      riskTier: "external_effect",
      retryKey: "rk_1",
      inputSummary: {},
      status: "unknown_outcome",
      receipt: null,
      errorMessage: "502",
      actorKind: "user",
      agentId: null,
      runId: null,
      createdAt: "2026-12-19T00:00:00.000Z",
      updatedAt: "2026-12-19T00:00:01.000Z",
    };

    const complex = buildTimelineProjection({
      thread: makeThread({ status: "unknown_outcome" }),
      messages: [],
      turns: [
        makeTurn({
          id: "t_2",
          turnSeq: 2,
          status: "failed",
          errorCode: "RATE_LIMITED",
          errorMessage: "Limit hit",
          rateLimitResetAt: "2026-12-19T01:00:00.000Z",
        }),
      ],
      streamingDelta: null,
      interactions: [interaction],
      records: [
        {
          threadId: "th_1",
          workspaceId: "ws_1",
          module: "crm",
          entity: "deal",
          recordId: "deal_1",
          label: "Acme",
          createdAt: "2026-12-19T00:00:00.000Z",
        },
      ],
      toolExecutions: [toolExec],
      toolCalls: [toolCall],
      unreadCutoffSeq: null,
      rateLimitState: null,
      principalMismatchError: "Revoked",
    });

    assert.equal(complex.isFailedRateLimit, true);
    assert.equal(complex.hasUnknownOutcome, true);
    assert.deepEqual(
      complex.rows.map((r) => r.kind),
      [
        "tool_steps",
        "interaction",
        "recovery",
        "recovery",
        "recovery",
        "record_chips",
      ],
    );
  });
});
