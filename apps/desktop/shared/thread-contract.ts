export type CapabilityProfile =
  | "business"
  | "folder-read"
  | "folder-write"
  | "code-execution";

export type EnvironmentKind =
  | "workspace-only"
  | "granted-folder"
  | "git-worktree";

export type LocalApprovalMode = "standard" | "accept-edits" | "full-access";

export const LOCAL_APPROVAL_MODE_RANK: Readonly<
  Record<LocalApprovalMode, number>
> = {
  standard: 0,
  "accept-edits": 1,
  "full-access": 2,
};

export function clampLocalApprovalMode(
  profile: CapabilityProfile,
  requested?: LocalApprovalMode | null,
): LocalApprovalMode {
  const maxMode: LocalApprovalMode =
    profile === "business" || profile === "folder-read"
      ? "standard"
      : profile === "folder-write"
        ? "accept-edits"
        : "full-access";
  if (!requested) {
    return "standard";
  }
  return LOCAL_APPROVAL_MODE_RANK[requested] <= LOCAL_APPROVAL_MODE_RANK[maxMode]
    ? requested
    : maxMode;
}

export function resolveEffectiveLocalApprovalMode(
  environmentKind: EnvironmentKind,
  localApprovalMode?: LocalApprovalMode | null,
): {
  readonly capabilityProfile: CapabilityProfile;
  readonly localApprovalMode: LocalApprovalMode;
} {
  if (environmentKind === "workspace-only") {
    return {
      capabilityProfile: "business",
      localApprovalMode: "standard",
    };
  }
  if (environmentKind === "granted-folder") {
    if (localApprovalMode === "full-access") {
      return {
        capabilityProfile: "code-execution",
        localApprovalMode: "full-access",
      };
    }
    if (localApprovalMode === "accept-edits") {
      return {
        capabilityProfile: "folder-write",
        localApprovalMode: "accept-edits",
      };
    }
    return {
      capabilityProfile: "folder-read",
      localApprovalMode: "standard",
    };
  }
  return {
    capabilityProfile: "code-execution",
    localApprovalMode: localApprovalMode ?? "standard",
  };
}

export type RiskTier =
  | "read"
  | "internal_write"
  | "external_effect"
  | "destructive"
  | "admin";

export type TierDecision = "allow" | "confirm" | "deny";
export type PolicyDecision = TierDecision;

export interface WorkspaceAuthority {
  readonly read: TierDecision;
  readonly internal_write: TierDecision;
  readonly external_effect: TierDecision;
  readonly destructive: TierDecision;
  readonly admin: TierDecision;
}

export type WorkspaceAuthorityPolicy = Partial<WorkspaceAuthority>;

export interface ExecutionPolicy {
  readonly workspaceAuthority: WorkspaceAuthority;
  readonly capabilityProfile: CapabilityProfile;
  readonly localApprovalMode?: LocalApprovalMode;
}

export interface ThreadAttachment {
  readonly id: string;
  readonly name: string;
  readonly mimeType?: string | null;
  readonly byteLen?: number;
  readonly path?: string | null;
}

export type ByokProviderId = "anthropic" | "openai" | "google";

export interface DriverReasoningEffortOption {
  readonly value: string;
  readonly label: string;
  readonly description?: string | null;
  readonly isDefault?: boolean;
}

export interface DriverModelOption {
  readonly id: string;
  readonly provider: string;
  readonly label: string;
  readonly ready: boolean;
  readonly description?: string | null;
  readonly isDefault?: boolean;
  readonly supportsEffort?: boolean;
  readonly supportedReasoningEfforts?: readonly DriverReasoningEffortOption[];
  readonly defaultReasoningEffort?: string | null;
  readonly source?: "live" | "cached" | "fallback" | "static";
}

export interface DriverCapabilities {
  readonly id: string;
  readonly displayName: string;
  readonly supportedProfiles: readonly CapabilityProfile[];
  readonly supportedApprovalModes?: readonly LocalApprovalMode[];
  readonly streaming: boolean;
  readonly durableResume: boolean;
  readonly cooperativeInterrupt: boolean;
  readonly steerWhileRunning: boolean;
  readonly compaction: boolean;
  readonly supportsMcpHttp: boolean;
  readonly supportsEffort?: boolean;
  readonly defaultModel?: string | null;
  readonly defaultReasoningEffort?: string | null;
  readonly supportedReasoningEfforts?: readonly DriverReasoningEffortOption[];
  readonly discoverySource?: "live" | "cached" | "fallback" | "static";
  readonly models?: readonly DriverModelOption[];
}

export type DriverErrorCode =
  | "BINARY_MISSING"
  | "UNAUTHENTICATED"
  | "UNSUPPORTED_PROFILE"
  | "RESUME_FAILED"
  | "RATE_LIMITED"
  | "OVERLOADED"
  | "PROTOCOL_ERROR"
  | "PROCESS_EXITED";

export interface ProviderUsageWindow {
  readonly id: string;
  readonly label: string;
  readonly window: string;
  readonly remainingFraction: number | null;
  readonly usedPercent: number | null;
  readonly resetAt: string | null;
}

export interface ProviderUsageSnapshot {
  readonly providerId: string;
  readonly status: "ok" | "warning" | "rate_limited" | "unavailable";
  readonly windows: readonly ProviderUsageWindow[];
  readonly note?: string | null;
  readonly updatedAt: string;
}

export type DriverAuthStatus =
  | "authenticated"
  | "unauthenticated"
  | "expired"
  | "unknown";

export type DriverDiscoveryStatus =
  | "live"
  | "cached"
  | "fallback"
  | "unavailable";

export interface DriverHealth {
  readonly available: boolean;
  readonly version: string | null;
  readonly binaryPath: string | null;
  readonly overridePath?: string | null;
  readonly errorCode?: DriverErrorCode | null;
  readonly error?: string | null;
  readonly warning?: string | null;
  readonly installed?: boolean;
  readonly protocolCompatible?: boolean;
  readonly authenticated?: boolean | null;
  readonly usable?: boolean;
  readonly authStatus?: DriverAuthStatus;
  readonly authMessage?: string | null;
  readonly discoveryStatus?: DriverDiscoveryStatus;
  readonly discoveredAt?: string | null;
  readonly discoveryError?: string | null;
}

export interface ProviderModelDiscoveryEntry {
  readonly providerId: string;
  readonly models: readonly DriverModelOption[];
  readonly defaultModel: string | null;
  readonly reasoningLevels: readonly DriverReasoningEffortOption[];
  readonly defaultReasoningEffort: string | null;
  readonly source: "live" | "cached" | "fallback" | "static";
  readonly discoveredAt: string | null;
  readonly stale: boolean;
  readonly error: string | null;
  readonly health: DriverHealth;
}

export interface ProbedProviderEntry {
  readonly capabilities: DriverCapabilities;
  readonly health: DriverHealth;
}

export type ProviderSessionStatus =
  | "active"
  | "idle"
  | "suspended"
  | "closed"
  | "broken";

export interface ProviderSession {
  readonly id: string;
  readonly threadId: string;
  readonly providerId: string;
  readonly providerVersion: string | null;
  readonly remoteSessionId: string | null;
  readonly model: string | null;
  readonly effort: string | null;
  readonly configGeneration: number;
  readonly capabilityProfile: CapabilityProfile | null;
  readonly environmentKind: EnvironmentKind;
  readonly cwd: string;
  readonly status: ProviderSessionStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type TurnStatus =
  | "accepted"
  | "running"
  | "waiting_interaction"
  | "completed"
  | "interrupted"
  | "failed"
  | "unknown_outcome";

export type TurnTriggerKind =
  | "user_message"
  | "queued_follow_up"
  | "scheduled"
  | "agent_run";

export interface ThreadTurn {
  readonly id: string;
  readonly threadId: string;
  readonly providerSessionId: string | null;
  readonly turnSeq: number;
  readonly status: TurnStatus;
  readonly principalKind: string;
  readonly triggerKind: string;
  readonly providerId?: string | null;
  readonly model?: string | null;
  readonly effort?: string | null;
  readonly errorCode: DriverErrorCode | string | null;
  readonly errorMessage: string | null;
  readonly rateLimitResetAt: string | null;
  readonly startedAt: string;
  readonly finishedAt: string | null;
}

export type MessageRole = "user" | "assistant" | "system" | "tool_summary";
export type MessageBlockKind = "reasoning" | "answer";

export interface StreamDeltaPayload {
  readonly threadId: string;
  readonly turnId: string;
  readonly messageId: string;
  readonly blockId: string;
  readonly blockKind: MessageBlockKind;
  readonly delta: string;
}

export type MessageContentBlock =
  | { readonly id: string; readonly kind: "reasoning"; readonly text: string }
  | { readonly id: string; readonly kind: "answer"; readonly text: string }
  | {
      readonly id: string;
      readonly kind: "tool_call";
      readonly toolCallId: string;
      readonly name: string;
      readonly status: string;
      readonly inputSummary?: string;
      readonly outputSummary?: string;
      readonly riskTier?: string;
    };

export interface ThreadToolCallRecord {
  readonly toolCallId: string;
  readonly turnId: string | null;
  readonly providerSessionId: string | null;
  readonly toolName: string;
  readonly canonicalAction: string | null;
  readonly riskTier: string | null;
  readonly inputSummary: Record<string, unknown>;
  readonly status: "started" | "succeeded" | "failed" | "denied";
  readonly output?: string;
  readonly outputBlobPath?: string | null;
  readonly outputByteLen?: number;
  readonly outputTruncated?: boolean;
  readonly error?: string;
  readonly seq: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ThreadMessageContent {
  readonly text?: string;
  readonly reasoning?: string;
  readonly truncated?: boolean;
  readonly byteLen?: number;
  readonly preview?: string;
  readonly reasoningTruncated?: boolean;
  readonly reasoningByteLen?: number;
  readonly reasoningPreview?: string;
  readonly blocks?: readonly MessageContentBlock[];
  readonly toolCalls?: readonly {
    readonly id?: string;
    readonly name: string;
    readonly inputSummary?: string;
    readonly outputSummary?: string;
    readonly status?: string;
    readonly riskTier?: string;
  }[];
  readonly [key: string]: unknown;
}

export interface ThreadMessage {
  readonly id: string;
  readonly threadId: string;
  readonly turnId: string | null;
  readonly role: MessageRole;
  readonly content: ThreadMessageContent;
  readonly attachments: readonly ThreadAttachment[];
  readonly blobPath: string | null;
  readonly seq: number;
  readonly eventSeq?: number | null;
  readonly finalized: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type InteractionKind =
  | "provider_permission"
  | "desktop_confirmation"
  | "user_question"
  | "workspace_approval_link";

export type InteractionDecision =
  | "approve"
  | "reject"
  | "answer"
  | "confirm"
  | "cancel"
  | "allow_once"
  | "allow_session"
  | "deny";

export type InteractionStatus =
  | "pending"
  | "resolved"
  | "expired"
  | "cancelled";

export interface ThreadInteraction {
  readonly id: string;
  readonly threadId: string;
  readonly turnId: string | null;
  readonly kind: InteractionKind;
  readonly status: InteractionStatus;
  readonly title: string;
  readonly payload: Record<string, unknown>;
  readonly resolution: Record<string, unknown> | null;
  readonly createdAt: string;
  readonly resolvedAt: string | null;
}

export type QueuedInputStatus = "queued" | "dispatched" | "cancelled";

export interface QueuedInput {
  readonly id: string;
  readonly threadId: string;
  readonly position: number;
  readonly text: string;
  readonly attachments: readonly ThreadAttachment[];
  readonly modelOverride: string | null;
  readonly providerId?: string | null;
  readonly effort?: string | null;
  readonly providerSpecified?: boolean;
  readonly modelSpecified?: boolean;
  readonly effortSpecified?: boolean;
  readonly executionPolicy?: ExecutionPolicy | null;
  readonly status: QueuedInputStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type ToolExecutionStatus =
  | "intent_logged"
  | "confirmed"
  | "denied"
  | "dispatched"
  | "succeeded"
  | "failed"
  | "unknown_outcome"
  | "pending_approval";

export interface ToolExecution {
  readonly id: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly workspaceConnectionId: string;
  readonly canonicalAction: string;
  readonly viaTool: string;
  readonly riskTier: RiskTier | string;
  readonly retryKey: string;
  readonly argsHash?: string | null;
  readonly inputSummary: Record<string, unknown>;
  readonly status: ToolExecutionStatus;
  readonly receipt: Record<string, unknown> | null;
  readonly errorMessage: string | null;
  readonly actorKind: "user" | "agent";
  readonly agentId: string | null;
  readonly runId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ThreadRecord {
  readonly threadId: string;
  readonly workspaceId: string;
  readonly module: string;
  readonly entity: string;
  readonly recordId: string;
  readonly label: string;
  readonly createdAt: string;
}

export interface ThreadViewState {
  readonly threadId: string;
  readonly draftText: string;
  readonly lastReadSeq: number;
  readonly scrollOffset: number;
  readonly contextRailOpen: boolean;
  readonly updatedAt: string;
}

export type ThreadSummaryStatus =
  | "idle"
  | "running"
  | "waiting_interaction"
  | "interrupted"
  | "failed"
  | "unknown_outcome";

export interface ThreadSummary {
  readonly id: string;
  readonly title: string;
  readonly workspaceConnectionId: string;
  readonly archivedAt: string | null;
  readonly pinned: boolean;
  readonly section: string;
  readonly executionPolicy: ExecutionPolicy;
  readonly environmentKind: EnvironmentKind;
  readonly environmentConfig: Record<string, unknown>;
  readonly originKind: string;
  readonly originRef: string | null;
  readonly scheduleId: string | null;
  readonly scheduleRunId: string | null;
  readonly agentRunId: string | null;
  readonly threadKey: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly status: ThreadSummaryStatus;
  readonly activeTurnId: string | null;
  readonly providerId: string | null;
  readonly model: string | null;
  readonly effort?: string | null;
  readonly lastSeq: number;
  readonly lastReadSeq: number;
  readonly unreadCount: number;
  readonly pendingInteractionCount: number;
  readonly queuedInputCount: number;
  readonly hasTurns?: boolean;
}

export interface ComposeDraftState {
  readonly workspaceConnectionId: string;
  readonly draftId: string;
  readonly text: string;
  readonly attachments: readonly ThreadAttachment[];
  readonly providerId: string | null;
  readonly model: string | null;
  readonly effort: string | null;
  readonly environmentKind: EnvironmentKind;
  readonly folderPath: string | null;
  readonly useWorktree: boolean;
  readonly localApprovalMode: LocalApprovalMode;
  readonly updatedAt: string;
}

export interface RememberedComposerDefaults {
  readonly workspaceConnectionId: string;
  readonly memberId: string;
  readonly connectionGeneration: number;
  readonly providerId: string | null;
  readonly model: string | null;
  readonly effort: string | null;
  readonly environmentKind: EnvironmentKind;
  readonly folderPath: string | null;
  readonly preferWorktree: boolean;
  readonly localApprovalMode: "standard" | "accept-edits";
  readonly autoAcceptEditsOptIn: boolean;
  readonly folderStaleReason?: string | null;
  readonly updatedAt: string;
}

export interface CreateAndSendInput {
  readonly clientRequestId: string;
  readonly workspaceConnectionId: string;
  readonly draftId?: string;
  readonly title?: string;
  readonly text: string;
  readonly attachments?: readonly ThreadAttachment[];
  readonly providerId?: string;
  readonly model?: string | null;
  readonly effort?: string | null;
  readonly capabilityProfile?: CapabilityProfile;
  readonly localApprovalMode?: LocalApprovalMode;
  readonly executionPolicy?: ExecutionPolicy;
  readonly environmentKind?: EnvironmentKind;
  readonly environmentConfig?: Record<string, unknown>;
  readonly confirmEscalation?: boolean;
  readonly originKind?: string;
  readonly originRef?: string | null;
}

export interface CreateAndSendResult {
  readonly thread: ThreadSummary;
  readonly snapshot: ThreadSnapshot;
  readonly sendResult: SendTurnResult;
  readonly idempotentHit: boolean;
}

export type ThreadSearchMatchKind = "title" | "message" | "record";

export interface ThreadSearchHit {
  readonly thread: ThreadSummary;
  readonly matchKind: ThreadSearchMatchKind;
  readonly snippet: string;
}

export interface ThreadSnapshot {
  readonly thread: ThreadSummary;
  readonly viewState: ThreadViewState;
  readonly messages: readonly ThreadMessage[];
  readonly turns: readonly ThreadTurn[];
  readonly interactions: readonly ThreadInteraction[];
  readonly queuedInputs: readonly QueuedInput[];
  readonly records: readonly ThreadRecord[];
  readonly toolExecutions: readonly ToolExecution[];
  readonly toolCalls: readonly ThreadToolCallRecord[];
  readonly providerSessions: readonly ProviderSession[];
  readonly lastSeq: number;
  readonly hasMoreMessages: boolean;
  readonly oldestMessageSeq: number | null;
}

export const ATTENTION_EVENT_KINDS = [
  "turn_completed",
  "turn_failed",
  "turn_interrupted",
  "turn_unknown_outcome",
  "interaction_requested",
] as const;

export type AttentionEventKind = (typeof ATTENTION_EVENT_KINDS)[number];

export function deriveTitleFallback(rawText: string): string {
  const lines = rawText.split(/\r?\n/);
  let firstLine = "";
  for (const line of lines) {
    const cleaned = line
      .replace(/^\s*(?:#{1,6}\s+|>\s+|[-*+]\s+|\d+\.\s+|`{3,}.*$)/, "")
      .replace(/[*_`~]+/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (cleaned.length > 0) {
      firstLine = cleaned;
      break;
    }
  }
  if (!firstLine) {
    return "New thread";
  }
  const maxLen = 60;
  if (firstLine.length <= maxLen) {
    return firstLine;
  }
  const slice = firstLine.slice(0, maxLen - 1);
  const lastSpace = slice.lastIndexOf(" ");
  const boundary = lastSpace > 20 ? slice.slice(0, lastSpace) : slice;
  return `${boundary.trimEnd()}…`;
}

export interface ThreadEventBase {
  readonly threadId: string;
  readonly seq: number;
  readonly eventId: string;
  readonly turnId: string | null;
  readonly providerSessionId: string | null;
  readonly createdAt: string;
}

export interface ThreadCreatedEvent extends ThreadEventBase {
  readonly kind: "thread_created";
  readonly payload: {
    readonly title: string;
    readonly workspaceConnectionId: string;
    readonly environmentKind: EnvironmentKind | string;
    readonly capabilityProfile: CapabilityProfile | string;
    readonly thread: ThreadSummary;
  };
}

export interface ThreadUpdatedEvent extends ThreadEventBase {
  readonly kind: "thread_updated";
  readonly payload: {
    readonly thread: ThreadSummary;
    readonly reason?: "title" | "status" | "metadata";
    readonly triggerKind?: TurnTriggerKind | string;
  };
}

export interface ThreadArchivedEvent extends ThreadEventBase {
  readonly kind: "thread_archived";
  readonly payload: {
    readonly archived: boolean;
    readonly archivedAt: string | null;
  };
}

export interface EnvironmentUpdatedEvent extends ThreadEventBase {
  readonly kind: "environment_updated";
  readonly payload: {
    readonly capabilityProfile: CapabilityProfile | string;
    readonly environmentKind: EnvironmentKind | string;
    readonly localApprovalMode?: LocalApprovalMode;
    readonly cwd: string | null;
    readonly isGitRepo: boolean;
    readonly worktreeRemovedAt?: string;
    readonly thread?: ThreadSummary;
  };
}

export interface TurnAcceptedEvent extends ThreadEventBase {
  readonly kind: "turn_accepted";
  readonly payload: {
    readonly turnId: string;
    readonly turnSeq: number;
    readonly userMessageId: string;
    readonly text: string;
    readonly turn: ThreadTurn;
    readonly userMessage: ThreadMessage;
    readonly queuedInputId?: string;
    readonly clientRequestId?: string;
  };
}

export interface TurnStartedEvent extends ThreadEventBase {
  readonly kind: "turn_started";
  readonly payload: {
    readonly turnId: string;
    readonly providerSessionId?: string | null;
    readonly turn?: ThreadTurn;
  };
}

export interface TurnWaitingEvent extends ThreadEventBase {
  readonly kind: "turn_waiting";
  readonly payload: {
    readonly turnId: string;
    readonly turn?: ThreadTurn;
  };
}

export interface TurnResumedEvent extends ThreadEventBase {
  readonly kind: "turn_resumed";
  readonly payload: {
    readonly turnId: string;
    readonly turn?: ThreadTurn;
  };
}

export interface TurnCompletedEvent extends ThreadEventBase {
  readonly kind: "turn_completed";
  readonly payload: {
    readonly turnId: string;
    readonly turn: ThreadTurn;
    readonly message?: ThreadMessage;
  };
}

export interface TurnInterruptedEvent extends ThreadEventBase {
  readonly kind: "turn_interrupted";
  readonly payload: {
    readonly turnId: string;
    readonly reason: string | null;
    readonly turn: ThreadTurn;
    readonly message?: ThreadMessage;
  };
}

export interface TurnFailedEvent extends ThreadEventBase {
  readonly kind: "turn_failed";
  readonly payload: {
    readonly turnId?: string | null;
    readonly errorCode: string;
    readonly errorMessage: string;
    readonly rateLimitResetAt?: string | null;
    readonly queuedInputId?: string;
    readonly turn?: ThreadTurn;
    readonly message?: ThreadMessage;
  };
}

export interface TurnUnknownOutcomeEvent extends ThreadEventBase {
  readonly kind: "turn_unknown_outcome";
  readonly payload: {
    readonly turnId: string;
    readonly errorMessage?: string | null;
    readonly reconciledOnBoot?: boolean;
    readonly turn: ThreadTurn;
    readonly message?: ThreadMessage;
  };
}

export interface ToolCallThreadEvent extends ThreadEventBase {
  readonly kind: "tool_call";
  readonly payload: {
    readonly toolCallId: string;
    readonly toolName: string;
    readonly canonicalAction: string | null;
    readonly riskTier: string | null;
    readonly inputSummary: Record<string, unknown>;
    readonly status: "started" | "succeeded" | "failed" | "denied";
    readonly output?: string;
    readonly outputBlobPath?: string | null;
    readonly outputByteLen?: number;
    readonly outputTruncated?: boolean;
    readonly error?: string;
  };
}

export interface ToolExecutionThreadEvent extends ThreadEventBase {
  readonly kind: "tool_execution";
  readonly payload: {
    readonly toolExecution: ToolExecution;
  };
}

export interface ToolSummaryThreadEvent extends ThreadEventBase {
  readonly kind: "tool_summary";
  readonly payload: {
    readonly turnId: string;
    readonly messageId: string;
    readonly text: string;
    readonly message?: ThreadMessage;
    readonly [key: string]: unknown;
  };
}

export interface InteractionRequestedEvent extends ThreadEventBase {
  readonly kind: "interaction_requested";
  readonly payload: {
    readonly interactionId: string;
    readonly kind: InteractionKind;
    readonly title: string;
    readonly payload: Record<string, unknown>;
    readonly interaction: ThreadInteraction;
  };
}

export interface InteractionResolvedEvent extends ThreadEventBase {
  readonly kind: "interaction_resolved";
  readonly payload: {
    readonly interactionId: string;
    readonly status: "resolved" | "cancelled";
    readonly resolution: Record<string, unknown> | null;
    readonly interaction: ThreadInteraction;
  };
}

export interface InteractionExpiredEvent extends ThreadEventBase {
  readonly kind: "interaction_expired";
  readonly payload: {
    readonly interactionId: string;
    readonly status: "expired";
    readonly resolution: Record<string, unknown> | null;
    readonly interaction: ThreadInteraction;
  };
}

export interface QueuedInputAddedEvent extends ThreadEventBase {
  readonly kind: "queued_input_added";
  readonly payload: {
    readonly inputId: string;
    readonly position: number;
    readonly text: string;
    readonly queuedInput: QueuedInput;
    readonly clientRequestId?: string;
  };
}

export interface QueuedInputUpdatedEvent extends ThreadEventBase {
  readonly kind: "queued_input_updated";
  readonly payload: {
    readonly inputId: string;
    readonly text: string;
    readonly queuedInput: QueuedInput;
  };
}

export interface QueuedInputDispatchedEvent extends ThreadEventBase {
  readonly kind: "queued_input_dispatched";
  readonly payload: {
    readonly inputId: string;
    readonly queuedInput?: QueuedInput;
  };
}

export interface QueuedInputsReorderedEvent extends ThreadEventBase {
  readonly kind: "queued_inputs_reordered";
  readonly payload: {
    readonly orderedIds: readonly string[];
    readonly queuedInputs: readonly QueuedInput[];
  };
}

export interface QueuedInputCancelledEvent extends ThreadEventBase {
  readonly kind: "queued_input_cancelled";
  readonly payload: {
    readonly inputId: string;
    readonly queuedInput?: QueuedInput;
    readonly reason?: string;
    readonly errorCode?: string;
    readonly errorMessage?: string;
  };
}

export interface RecordAttachedEvent extends ThreadEventBase {
  readonly kind: "record_attached";
  readonly payload: {
    readonly workspaceId: string;
    readonly module: string;
    readonly entity: string;
    readonly recordId: string;
    readonly label: string;
    readonly record: ThreadRecord;
  };
}

export interface RateLimitUpdatedEvent extends ThreadEventBase {
  readonly kind: "rate_limit_updated";
  readonly payload: {
    readonly providerId: string;
    readonly status: "allowed" | "allowed_warning" | "rejected";
    readonly rateLimitResetAt: string | null;
    readonly utilization: number | null;
    readonly limitLabel: string | null;
    readonly errorMessage?: string;
  };
}

export type ThreadEvent =
  | ThreadCreatedEvent
  | ThreadUpdatedEvent
  | ThreadArchivedEvent
  | EnvironmentUpdatedEvent
  | TurnAcceptedEvent
  | TurnStartedEvent
  | TurnWaitingEvent
  | TurnResumedEvent
  | TurnCompletedEvent
  | TurnInterruptedEvent
  | TurnFailedEvent
  | TurnUnknownOutcomeEvent
  | ToolCallThreadEvent
  | ToolExecutionThreadEvent
  | ToolSummaryThreadEvent
  | InteractionRequestedEvent
  | InteractionResolvedEvent
  | InteractionExpiredEvent
  | QueuedInputAddedEvent
  | QueuedInputUpdatedEvent
  | QueuedInputDispatchedEvent
  | QueuedInputsReorderedEvent
  | QueuedInputCancelledEvent
  | RecordAttachedEvent
  | RateLimitUpdatedEvent;

export type ThreadStreamEvent =
  | {
      readonly type: "stream_delta";
      readonly threadId: string;
      readonly subscriptionId: string;
      readonly payload: StreamDeltaPayload;
    }
  | {
      readonly type: "thread_event";
      readonly threadId: string;
      readonly subscriptionId: string;
      readonly payload: ThreadEvent;
    }
  | {
      readonly type: "subscription_reset";
      readonly threadId: string;
      readonly subscriptionId?: string;
      readonly reason: string;
      readonly generation?: number;
    };

export type WorkspaceStreamEvent =
  | {
      readonly type: "workspace_thread_updated";
      readonly workspaceConnectionId: string;
      readonly subscriptionId: string;
      readonly thread: ThreadSummary;
    }
  | {
      readonly type: "workspace_thread_removed";
      readonly workspaceConnectionId: string;
      readonly subscriptionId: string;
      readonly threadId: string;
    }
  | {
      readonly type: "subscription_reset";
      readonly workspaceConnectionId: string;
      readonly subscriptionId?: string;
      readonly reason: string;
      readonly generation?: number;
    };

export interface SendTurnResult {
  readonly threadId: string;
  readonly turnId: string | null;
  readonly acceptedSeq: number;
  readonly queued: boolean;
  readonly queuedInput?: QueuedInput;
  readonly queuedInputId?: string;
  readonly clientRequestId?: string;
}

export interface ThreadSubscribeResult {
  readonly subscriptionId: string;
  readonly epoch: number;
  readonly snapshot: ThreadSnapshot;
  readonly events: readonly ThreadEvent[];
  readonly hasMoreEvents: boolean;
  readonly nextAfterSeq: number;
  readonly gapDetected: boolean;
}

export interface ThreadGetMessagesResult {
  readonly messages: readonly ThreadMessage[];
  readonly toolCalls: readonly ThreadToolCallRecord[];
  readonly hasMore: boolean;
  readonly oldestSeq: number | null;
}

export interface ThreadGetEventsResult {
  readonly events: readonly ThreadEvent[];
  readonly hasMore: boolean;
  readonly nextAfterSeq: number;
  readonly minSeq: number;
  readonly maxSeq: number;
}

export interface ThreadGetMessageBlobResult {
  readonly messageId: string;
  readonly text: string;
  readonly reasoning?: string;
  readonly byteLen: number;
  readonly totalByteLen: number;
  readonly nextOffset: number | null;
  readonly hasMore: boolean;
  readonly reasoningHasMore?: boolean;
  readonly reasoningTotalByteLen?: number;
}

export interface WorkspaceSubscribeResult {
  readonly subscriptionId: string;
  readonly epoch: number;
  readonly threads: readonly ThreadSummary[];
}

export interface ThreadRpcContractMap {
  "thread.createAndSend": {
    readonly params: CreateAndSendInput;
    readonly result: CreateAndSendResult;
  };
  "thread.updateEnvironment": {
    readonly params: {
      readonly threadId: string;
      readonly capabilityProfile: CapabilityProfile;
      readonly environmentKind: EnvironmentKind;
      readonly localApprovalMode?: LocalApprovalMode;
      readonly environmentConfig?: Record<string, unknown>;
      readonly confirmEscalation?: boolean;
    };
    readonly result: { readonly thread: ThreadSummary };
  };
  "thread.sendTurn": {
    readonly params: {
      readonly threadId: string;
      readonly text: string;
      readonly attachments?: readonly ThreadAttachment[];
      readonly providerId?: string;
      readonly model?: string | null;
      readonly effort?: string | null;
      readonly localApprovalMode?: LocalApprovalMode;
      readonly executionPolicy?: ExecutionPolicy;
      readonly clientRequestId?: string;
    };
    readonly result: SendTurnResult;
  };
  "thread.enqueueFollowUp": {
    readonly params: {
      readonly threadId: string;
      readonly text: string;
      readonly attachments?: readonly ThreadAttachment[];
      readonly providerId?: string;
      readonly modelOverride?: string | null;
      readonly effort?: string | null;
      readonly localApprovalMode?: LocalApprovalMode;
      readonly executionPolicy?: ExecutionPolicy;
      readonly clientRequestId?: string;
    };
    readonly result: SendTurnResult;
  };
  "draft.get": {
    readonly params: {
      readonly workspaceConnectionId: string;
    };
    readonly result: { readonly draft: ComposeDraftState | null };
  };
  "draft.set": {
    readonly params: {
      readonly workspaceConnectionId: string;
      readonly draftId: string;
      readonly text?: string;
      readonly attachments?: readonly ThreadAttachment[];
      readonly providerId?: string | null;
      readonly model?: string | null;
      readonly effort?: string | null;
      readonly environmentKind?: EnvironmentKind;
      readonly folderPath?: string | null;
      readonly useWorktree?: boolean;
      readonly localApprovalMode?: LocalApprovalMode;
    };
    readonly result: { readonly draft: ComposeDraftState };
  };
  "draft.attachment.save": {
    readonly params: {
      readonly workspaceConnectionId: string;
      readonly draftId: string;
      readonly name: string;
      readonly mimeType: string;
      readonly dataBase64: string;
    };
    readonly result: { readonly draftId: string; readonly attachment: ThreadAttachment };
  };
  "draft.attachment.delete": {
    readonly params: {
      readonly workspaceConnectionId: string;
      readonly draftId: string;
      readonly attachmentId: string;
    };
    readonly result: { readonly ok: true };
  };
  "defaults.get": {
    readonly params: {
      readonly workspaceConnectionId: string;
    };
    readonly result: { readonly defaults: RememberedComposerDefaults };
  };
  "defaults.set": {
    readonly params: {
      readonly workspaceConnectionId: string;
      readonly providerId?: string | null;
      readonly model?: string | null;
      readonly effort?: string | null;
      readonly environmentKind?: EnvironmentKind;
      readonly folderPath?: string | null;
      readonly preferWorktree?: boolean;
      readonly localApprovalMode?: LocalApprovalMode;
      readonly autoAcceptEditsOptIn?: boolean;
    };
    readonly result: { readonly defaults: RememberedComposerDefaults };
  };
  "thread.subscribe": {
    readonly params: {
      readonly threadId: string;
      readonly afterSeq?: number;
      readonly subscriptionId?: string;
      readonly eventLimit?: number;
      readonly messageLimit?: number;
    };
    readonly result: ThreadSubscribeResult;
  };
  "thread.unsubscribe": {
    readonly params: {
      readonly threadId: string;
      readonly subscriptionId?: string;
    };
    readonly result: { readonly ok: true };
  };
  "thread.get": {
    readonly params: {
      readonly threadId: string;
      readonly messageLimit?: number;
    };
    readonly result: { readonly snapshot: ThreadSnapshot };
  };
  "thread.getMessages": {
    readonly params: {
      readonly threadId: string;
      readonly beforeSeq: number;
      readonly limit?: number;
    };
    readonly result: ThreadGetMessagesResult;
  };
  "thread.getEvents": {
    readonly params: {
      readonly threadId: string;
      readonly afterSeq: number;
      readonly limit?: number;
    };
    readonly result: ThreadGetEventsResult;
  };
  "thread.getMessageBlob": {
    readonly params: {
      readonly threadId: string;
      readonly messageId: string;
      readonly field?: "text" | "reasoning";
      readonly offset?: number;
      readonly maxBytes?: number;
    };
    readonly result: ThreadGetMessageBlobResult;
  };
  "workspace.subscribe": {
    readonly params: {
      readonly workspaceConnectionId: string;
      readonly subscriptionId?: string;
    };
    readonly result: WorkspaceSubscribeResult;
  };
  "workspace.unsubscribe": {
    readonly params: {
      readonly workspaceConnectionId: string;
      readonly subscriptionId?: string;
    };
    readonly result: { readonly ok: true };
  };
  "provider.list": {
    readonly params: Record<string, never>;
    readonly result: {
      readonly providers: readonly DriverCapabilities[];
      readonly catalogs?: Readonly<Record<string, ProviderModelDiscoveryEntry>>;
    };
  };
  "provider.probe": {
    readonly params: {
      readonly providerId?: string;
      readonly forceRefresh?: boolean;
    };
    readonly result: {
      readonly probes: Readonly<Record<string, DriverHealth>>;
      readonly providers: readonly ProbedProviderEntry[];
      readonly overrides?: Readonly<Record<string, string>>;
      readonly catalogs?: Readonly<Record<string, ProviderModelDiscoveryEntry>>;
    };
  };
  "provider.listModels": {
    readonly params: {
      readonly providerId?: string;
      readonly forceRefresh?: boolean;
    };
    readonly result: {
      readonly catalogs: Readonly<Record<string, ProviderModelDiscoveryEntry>>;
      readonly providers: readonly DriverCapabilities[];
    };
  };
}
