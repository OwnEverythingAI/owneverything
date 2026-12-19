import type { StreamingDeltaState } from "../store/cockpitStore.ts";
import type {
  OptimisticUserMessage,
  ThreadInteraction,
  ThreadMessage,
  ThreadRateLimitState,
  ThreadRecord,
  ThreadSummary,
  ThreadToolCallRecord,
  ThreadTurn,
  ToolExecution,
} from "../types.ts";

export interface TimelineToolStep {
  readonly id?: string;
  readonly name: string;
  readonly inputSummary?: string;
  readonly outputSummary?: string;
  readonly status?: string;
  readonly riskTier?: string;
}

export type TimelineRow =
  | {
      readonly kind: "origin";
      readonly id: string;
      readonly originKind: string;
      readonly originRef: string | null;
    }
  | {
      readonly kind: "unread_divider";
      readonly id: string;
      readonly beforeMessageId: string;
    }
  | {
      readonly kind: "user_message";
      readonly id: string;
      readonly message?: ThreadMessage;
      readonly optimistic?: OptimisticUserMessage;
    }
  | {
      readonly kind: "tool_steps";
      readonly id: string;
      readonly calls: readonly TimelineToolStep[];
    }
  | {
      readonly kind: "assistant_turn";
      readonly id: string;
      readonly message?: ThreadMessage;
      readonly streamingDelta?: StreamingDeltaState | null;
      readonly isRunning: boolean;
    }
  | {
      readonly kind: "streaming_placeholder";
      readonly id: string;
    }
  | {
      readonly kind: "interaction";
      readonly id: string;
      readonly interaction: ThreadInteraction;
    }
  | {
      readonly kind: "recovery";
      readonly id: string;
      readonly recoveryKind:
        | "unknown_outcome"
        | "failed"
        | "rate_limit"
        | "principal_mismatch";
      readonly failedTurn?: ThreadTurn | null;
      readonly uncertainExecutions?: readonly ToolExecution[];
      readonly records?: readonly ThreadRecord[];
      readonly rateLimitState?: ThreadRateLimitState | null;
      readonly isRateLimitWarning?: boolean;
      readonly principalMismatchError?: string | null;
    }
  | {
      readonly kind: "record_chips";
      readonly id: string;
      readonly records: readonly ThreadRecord[];
    };

export interface BuildTimelineRowsParams {
  readonly thread: ThreadSummary | null;
  readonly messages: readonly ThreadMessage[];
  readonly turns: readonly ThreadTurn[];
  readonly streamingDelta: StreamingDeltaState | null;
  readonly interactions: readonly ThreadInteraction[];
  readonly records: readonly ThreadRecord[];
  readonly toolExecutions: readonly ToolExecution[];
  readonly toolCalls: readonly ThreadToolCallRecord[];
  readonly optimisticSends?: readonly OptimisticUserMessage[];
  readonly unreadCutoffSeq: number | null;
  readonly rateLimitState: ThreadRateLimitState | null;
  readonly principalMismatchError: string | null;
}

export interface TimelineProjectionResult {
  readonly rows: readonly TimelineRow[];
  readonly latestFailedTurn: ThreadTurn | null;
  readonly activeRateLimit: ThreadRateLimitState | null;
  readonly isFailedRateLimit: boolean;
  readonly hasUnknownOutcome: boolean;
}

function formatToolInputPairs(raw: unknown): Array<[string, string]> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  const rows: Array<[string, string]> = [];
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (val === undefined) continue;
    const formatted =
      typeof val === "string"
        ? val
        : typeof val === "number" || typeof val === "boolean" || val === null
          ? String(val)
          : JSON.stringify(val);
    rows.push([key, formatted]);
  }
  return rows;
}

export function buildTimelineProjection(
  params: BuildTimelineRowsParams,
): TimelineProjectionResult {
  const {
    thread,
    messages,
    turns,
    streamingDelta,
    interactions,
    records,
    toolExecutions,
    toolCalls,
    optimisticSends = [],
    unreadCutoffSeq,
    rateLimitState,
    principalMismatchError,
  } = params;

  const isRunning = thread?.status === "running";

  const uncertainExecutions = toolExecutions.filter(
    (te) => te.status === "unknown_outcome",
  );
  const hasUnknownOutcome =
    thread?.status === "unknown_outcome" ||
    uncertainExecutions.length > 0 ||
    turns.some((t) => t.status === "unknown_outcome");

  const orderedTurns = [...turns].sort((a, b) => a.turnSeq - b.turnSeq);
  let latestFailedTurn: ThreadTurn | null = null;
  for (let i = orderedTurns.length - 1; i >= 0; i -= 1) {
    const t = orderedTurns[i];
    if (!t) continue;
    if (t.status !== "failed") break;
    latestFailedTurn = t;
    break;
  }

  const activeRateLimit: ThreadRateLimitState | null =
    rateLimitState ??
    (latestFailedTurn &&
    (latestFailedTurn.errorCode === "RATE_LIMITED" ||
      latestFailedTurn.rateLimitResetAt)
      ? {
          errorCode: latestFailedTurn.errorCode ?? "RATE_LIMITED",
          errorMessage:
            latestFailedTurn.errorMessage ?? "Provider rate limit reached",
          rateLimitResetAt: latestFailedTurn.rateLimitResetAt,
        }
      : null);
  const isFailedRateLimit = Boolean(
    latestFailedTurn &&
      activeRateLimit &&
      (latestFailedTurn.errorCode === "RATE_LIMITED" ||
        latestFailedTurn.rateLimitResetAt !== null),
  );

  const rows: TimelineRow[] = [];

  if (!thread) {
    for (const opt of optimisticSends) {
      rows.push({
        kind: "user_message",
        id: `opt-${opt.clientRequestId}`,
        optimistic: opt,
      });
    }
    if (optimisticSends.some((opt) => opt.status === "sending")) {
      rows.push({
        kind: "streaming_placeholder",
        id: "streaming-placeholder",
      });
    }
    if (principalMismatchError) {
      rows.push({
        kind: "recovery",
        id: "recovery-principal-mismatch",
        recoveryKind: "principal_mismatch",
        principalMismatchError,
      });
    }
    return {
      rows,
      latestFailedTurn: null,
      activeRateLimit: null,
      isFailedRateLimit: false,
      hasUnknownOutcome: false,
    };
  }

  if (
    thread.originKind === "automation" ||
    thread.originKind === "schedule" ||
    thread.originKind === "agent_run" ||
    (thread.originKind !== "user" && thread.originRef)
  ) {
    rows.push({
      kind: "origin",
      id: `origin-${thread.id}`,
      originKind: thread.originKind,
      originRef: thread.originRef,
    });
  }

  const firstUnreadIdx =
    unreadCutoffSeq !== null
      ? messages.findIndex((m) => {
          if (typeof m.eventSeq === "number") {
            return m.eventSeq > unreadCutoffSeq;
          }
          if (m.turnId) {
            const turnIdx = turns.findIndex((t) => t.id === m.turnId);
            if (turnIdx >= 0) {
              const lastReadTurnId = [...messages]
                .reverse()
                .find(
                  (prev) =>
                    typeof prev.eventSeq === "number" &&
                    prev.eventSeq <= unreadCutoffSeq,
                )?.turnId;
              if (lastReadTurnId) {
                const readTurnIdx = turns.findIndex(
                  (t) => t.id === lastReadTurnId,
                );
                if (readTurnIdx >= 0) return turnIdx > readTurnIdx;
              }
            }
          }
          return false;
        })
      : -1;

  let streamingMergedIntoMessage = false;

  messages.forEach((msg, msgIdx) => {
    if (msgIdx === firstUnreadIdx) {
      rows.push({
        kind: "unread_divider",
        id: `unread-divider-${msg.id}`,
        beforeMessageId: msg.id,
      });
    }

    if (msg.role === "user") {
      rows.push({
        kind: "user_message",
        id: msg.id,
        message: msg,
      });
      return;
    }

    if (msg.role === "tool_summary") {
      rows.push({
        kind: "tool_steps",
        id: msg.id,
        calls: msg.content.toolCalls ?? [
          {
            name: "tool",
            outputSummary: msg.content.preview ?? msg.content.text ?? "",
          },
        ],
      });
      return;
    }

    const matchingDelta =
      streamingDelta && !msg.finalized && msg.id === streamingDelta.messageId
        ? streamingDelta
        : null;
    if (matchingDelta) {
      streamingMergedIntoMessage = true;
    }

    rows.push({
      kind: "assistant_turn",
      id: msg.id,
      message: msg,
      streamingDelta: matchingDelta,
      isRunning,
    });
  });

  for (const opt of optimisticSends) {
    rows.push({
      kind: "user_message",
      id: `opt-${opt.clientRequestId}`,
      optimistic: opt,
    });
  }

  const coveredToolCallIds = new Set<string>();
  for (const m of messages) {
    for (const tc of m.content.toolCalls ?? []) {
      if (tc.id) coveredToolCallIds.add(tc.id);
    }
  }
  const unrenderedToolCalls = toolCalls.filter(
    (tc) => !coveredToolCallIds.has(tc.toolCallId),
  );

  if (unrenderedToolCalls.length > 0) {
    rows.push({
      kind: "tool_steps",
      id: "live-tool-calls",
      calls: unrenderedToolCalls.map((tc) => {
        const inputPairs = formatToolInputPairs(tc.inputSummary);
        const inputStr =
          inputPairs.length > 0
            ? inputPairs.map(([k, v]) => `${k}=${v}`).join(", ")
            : undefined;
        const outputStr = tc.error ?? tc.output;
        return {
          id: tc.toolCallId,
          name: tc.canonicalAction ?? tc.toolName,
          ...(inputStr ? { inputSummary: inputStr } : {}),
          ...(outputStr ? { outputSummary: outputStr } : {}),
          status: tc.status,
          ...(tc.riskTier ? { riskTier: tc.riskTier } : {}),
        };
      }),
    });
  } else if (
    toolExecutions.length > 0 &&
    messages.every(
      (m) => m.role !== "tool_summary" && !m.content.toolCalls?.length,
    )
  ) {
    rows.push({
      kind: "tool_steps",
      id: "tool-executions-fallback",
      calls: toolExecutions.map((te) => ({
        id: te.id,
        name: te.canonicalAction,
        status: te.status,
        riskTier: te.riskTier,
      })),
    });
  }

  if (
    !streamingMergedIntoMessage &&
    streamingDelta &&
    (streamingDelta.reasoningText || streamingDelta.answerText)
  ) {
    rows.push({
      kind: "assistant_turn",
      id: `stream-${streamingDelta.messageId}`,
      streamingDelta,
      isRunning,
    });
  } else if (!streamingMergedIntoMessage && isRunning) {
    rows.push({
      kind: "streaming_placeholder",
      id: "streaming-placeholder",
    });
  }

  for (const ix of interactions) {
    rows.push({
      kind: "interaction",
      id: `ix-${ix.id}`,
      interaction: ix,
    });
  }

  if (hasUnknownOutcome) {
    rows.push({
      kind: "recovery",
      id: "recovery-unknown-outcome",
      recoveryKind: "unknown_outcome",
      uncertainExecutions,
      records,
    });
  }

  if (latestFailedTurn && !isFailedRateLimit) {
    rows.push({
      kind: "recovery",
      id: "recovery-failed",
      recoveryKind: "failed",
      failedTurn: latestFailedTurn,
    });
  }

  if (activeRateLimit) {
    rows.push({
      kind: "recovery",
      id: "recovery-rate-limit",
      recoveryKind: "rate_limit",
      rateLimitState: activeRateLimit,
      isRateLimitWarning: activeRateLimit.status === "allowed_warning",
    });
  }

  if (principalMismatchError) {
    rows.push({
      kind: "recovery",
      id: "recovery-principal-mismatch",
      recoveryKind: "principal_mismatch",
      principalMismatchError,
    });
  }

  if (records.length > 0) {
    rows.push({
      kind: "record_chips",
      id: "record-chips",
      records,
    });
  }

  return {
    rows,
    latestFailedTurn,
    activeRateLimit,
    isFailedRateLimit,
    hasUnknownOutcome,
  };
}

export function buildTimelineRows(
  params: BuildTimelineRowsParams,
): readonly TimelineRow[] {
  return buildTimelineProjection(params).rows;
}
