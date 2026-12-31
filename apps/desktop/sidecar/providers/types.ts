import type {
  ByokProviderId,
  CapabilityProfile,
  DriverAuthStatus,
  DriverCapabilities,
  DriverDiscoveryStatus,
  DriverErrorCode,
  DriverHealth,
  DriverModelOption,
  DriverReasoningEffortOption,
  EnvironmentKind,
  ExecutionPolicy,
  LocalApprovalMode,
  ProviderModelDiscoveryEntry,
  ProviderUsageSnapshot,
  ProviderUsageWindow,
  ReferenceIsolationKind,
  RiskTier,
  ThreadAttachment,
  TierDecision,
  WorkspaceAuthority,
} from "../../shared/thread-contract.ts";

export type {
  ByokProviderId,
  CapabilityProfile,
  DriverAuthStatus,
  DriverCapabilities,
  DriverDiscoveryStatus,
  DriverErrorCode,
  DriverHealth,
  DriverModelOption,
  DriverReasoningEffortOption,
  EnvironmentKind,
  ExecutionPolicy,
  LocalApprovalMode,
  ProviderModelDiscoveryEntry,
  ProviderUsageSnapshot,
  ProviderUsageWindow,
  ReferenceIsolationKind,
  RiskTier,
  ThreadAttachment,
  TierDecision,
  WorkspaceAuthority,
};

export interface DriverTurnInput {
  readonly turnId: string;
  readonly prompt: string;
  readonly attachments?: readonly ThreadAttachment[];
  readonly model?: string | null;
  readonly effort?: string | null;
  readonly executionPolicy: ExecutionPolicy;
  readonly gatewayUrl?: string | null;
  readonly gatewayToken?: string | null;
  readonly signal?: AbortSignal | undefined;
}

export interface DriverInteractionResolution {
  readonly decision: "approve" | "reject" | "answer";
  readonly input?: Record<string, unknown>;
  readonly note?: string;
}

export interface StartDriverSessionParams {
  readonly sessionId: string;
  readonly threadId: string;
  readonly workspaceConnectionId?: string | null;
  readonly remoteSessionId?: string | null;
  readonly fallbackHistorySummary?: string | null;
  readonly capabilityProfile: CapabilityProfile;
  readonly localApprovalMode?: LocalApprovalMode;
  readonly environmentKind: EnvironmentKind;
  readonly cwd: string;
  readonly writableRoots?: readonly string[];
  readonly readableRoots?: readonly string[];
  readonly model?: string | null;
  readonly effort?: string | null;
  readonly gatewayUrl?: string | null;
  readonly gatewayToken?: string | null;
  readonly systemPromptAppend?: string | null;
  readonly appDataDir?: string;
  readonly resolvedPath?: string;
  readonly overridePath?: string;
  readonly signal?: AbortSignal;
}

export type DriverSessionEvent =
  | { readonly type: "turn_started"; readonly turnId: string }
  | {
      readonly type: "assistant_delta";
      readonly turnId: string;
      readonly delta: string;
      readonly reasoning?: boolean;
    }
  | {
      readonly type: "tool_call";
      readonly turnId: string;
      readonly toolCallId: string;
      readonly toolName: string;
      readonly canonicalAction?: string;
      readonly riskTier?: RiskTier;
      readonly inputSummary: Record<string, unknown>;
      readonly status: "started" | "succeeded" | "failed" | "denied";
      readonly output?: string;
      readonly error?: string;
    }
  | {
      readonly type: "interaction_requested";
      readonly turnId: string;
      readonly interactionId: string;
      readonly kind: "provider_permission" | "user_question";
      readonly title: string;
      readonly payload: Record<string, unknown>;
    }
  | {
      readonly type: "turn_completed";
      readonly turnId: string;
      readonly finalText?: string;
      readonly usage?: {
        readonly inputTokens: number;
        readonly outputTokens: number;
        readonly cachedInputTokens?: number;
      };
    }
  | {
      readonly type: "turn_interrupted";
      readonly turnId: string;
      readonly reason?: string;
    }
  | {
      readonly type: "turn_failed";
      readonly turnId: string;
      readonly errorCode: DriverErrorCode;
      readonly errorMessage: string;
      readonly rateLimitResetAt?: string | null;
    }
  | {
      readonly type: "session_updated";
      readonly remoteSessionId?: string | null;
      readonly providerVersion?: string | null;
    }
  | {
      readonly type: "rate_limit_updated";
      readonly turnId?: string;
      readonly providerId: string;
      readonly status: "allowed" | "allowed_warning" | "rejected";
      readonly rateLimitResetAt: string | null;
      readonly utilization?: number | null;
      readonly limitLabel?: string | null;
    }
  | {
      readonly type: "process_exited";
      readonly code: number | null;
      readonly signal: string | null;
    };

export interface ProviderDiscoveryResult {
  readonly health: DriverHealth;
  readonly models: readonly DriverModelOption[];
  readonly defaultModel: string | null;
  readonly reasoningLevels: readonly DriverReasoningEffortOption[];
  readonly defaultReasoningEffort: string | null;
  readonly source: "live" | "cached" | "fallback" | "static";
  readonly error?: string | null;
}

export interface ProviderSessionHandle {
  readonly sessionId: string;
  readonly remoteSessionId: string | null;
  readonly providerVersion: string | null;
  sendTurn(input: DriverTurnInput): Promise<{ accepted: true }>;
  interrupt(): Promise<void>;
  resolveInteraction(
    interactionId: string,
    resolution: DriverInteractionResolution,
  ): Promise<void>;
  applySelection?(selection: {
    model: string | null;
    effort: string | null;
  }): Promise<boolean>;
  setExternalInteractionWaiting?(turnId: string, waiting: boolean): void;
  close(): Promise<void>;
}

export interface ProviderDriver {
  readonly capabilities: DriverCapabilities;
  probe(resolvedPath: string, overridePath?: string): Promise<DriverHealth>;
  discoverModels?(
    resolvedPath: string,
    overridePath?: string,
    options?: {
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<ProviderDiscoveryResult>;
  getUsageSnapshot?(): ProviderUsageSnapshot | null;
  startOrResumeSession(
    params: StartDriverSessionParams,
    emit: (event: DriverSessionEvent) => void,
  ): Promise<ProviderSessionHandle>;
}
