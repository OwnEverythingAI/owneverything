export type CapabilityProfile =
  | "business"
  | "folder-read"
  | "folder-write"
  | "code-execution";

export type EnvironmentKind =
  | "workspace-only"
  | "granted-folder"
  | "git-worktree";

export type RiskTier =
  | "read"
  | "internal_write"
  | "external_effect"
  | "destructive"
  | "admin";

export type TierDecision = "allow" | "confirm" | "deny";

export interface WorkspaceAuthority {
  readonly read: TierDecision;
  readonly internal_write: TierDecision;
  readonly external_effect: TierDecision;
  readonly destructive: TierDecision;
  readonly admin: TierDecision;
}

export interface ExecutionPolicy {
  readonly workspaceAuthority: WorkspaceAuthority;
  readonly capabilityProfile: CapabilityProfile;
}

export interface ThreadAttachment {
  readonly id: string;
  readonly name: string;
  readonly mimeType?: string | null;
  readonly byteLen?: number;
  readonly path?: string | null;
}

export type ByokProviderId = "anthropic" | "openai" | "google";

export interface DriverModelOption {
  readonly id: string;
  readonly provider: string;
  readonly label: string;
  readonly ready: boolean;
}

export interface DriverCapabilities {
  readonly id: string;
  readonly displayName: string;
  readonly supportedProfiles: readonly CapabilityProfile[];
  readonly streaming: boolean;
  readonly durableResume: boolean;
  readonly cooperativeInterrupt: boolean;
  readonly steerWhileRunning: boolean;
  readonly compaction: boolean;
  readonly supportsMcpHttp: boolean;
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

export interface DriverHealth {
  readonly available: boolean;
  readonly version: string | null;
  readonly binaryPath: string | null;
  readonly errorCode?: DriverErrorCode | null;
  readonly error?: string | null;
}

export interface DriverTurnInput {
  readonly turnId: string;
  readonly prompt: string;
  readonly attachments?: readonly ThreadAttachment[];
  readonly model?: string | null;
  readonly effort?: string | null;
  readonly executionPolicy: ExecutionPolicy;
  readonly gatewayUrl?: string | null;
  readonly gatewayToken?: string | null;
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
  readonly environmentKind: EnvironmentKind;
  readonly cwd: string;
  readonly model?: string | null;
  readonly effort?: string | null;
  readonly gatewayUrl?: string | null;
  readonly gatewayToken?: string | null;
  readonly appDataDir?: string;
  readonly resolvedPath?: string;
  readonly overridePath?: string;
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
  close(): Promise<void>;
}

export interface ProviderDriver {
  readonly capabilities: DriverCapabilities;
  probe(resolvedPath: string, overridePath?: string): Promise<DriverHealth>;
  getUsageSnapshot?(): ProviderUsageSnapshot | null;
  startOrResumeSession(
    params: StartDriverSessionParams,
    emit: (event: DriverSessionEvent) => void,
  ): Promise<ProviderSessionHandle>;
}
