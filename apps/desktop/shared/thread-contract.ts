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

export type RepositoryKind = "git" | "folder";
export type RepoRootRole = "primary" | "writable" | "nested" | "reference";
export type RepoRootAccess = "ro" | "rw";

export interface WorkspaceRepository {
  readonly id: string;
  readonly workspaceConnectionId: string;
  readonly kind: RepositoryKind;
  readonly name: string;
  readonly shortTag: string;
  readonly normalizedRemoteUrl: string | null;
  readonly scmHost: string | null;
  readonly externalRepoFullName: string | null;
  readonly externalRepoId: string | null;
  readonly archivedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type LocalCheckoutValidationState =
  | "valid"
  | "missing"
  | "grant_revoked"
  | "remote_mismatch";

export interface LocalRepositoryCheckout {
  readonly id: string;
  readonly repositoryId: string;
  readonly workspaceConnectionId: string;
  readonly memberId: string;
  readonly canonicalPath: string;
  readonly grantRef: string;
  readonly isPrimaryCheckout: boolean;
  readonly validationState: LocalCheckoutValidationState;
  readonly detectedRemoteUrl: string | null;
  readonly currentBranch: string | null;
  readonly headSha: string | null;
  readonly dirtyFileCount: number;
  readonly activeWorktreeCount: number;
  readonly lastInspectedAt: string | null;
  readonly autoDiscovered?: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface WorkspaceRepositoryWithCheckout {
  readonly repository: WorkspaceRepository;
  readonly checkouts: readonly LocalRepositoryCheckout[];
  readonly activeCheckout: LocalRepositoryCheckout | null;
  readonly nestedRepositoryIds?: readonly string[];
  readonly excludedChildPaths?: readonly string[];
}

export interface GhRepoEntry {
  readonly nameWithOwner: string;
  readonly url: string;
  readonly isPrivate: boolean;
  readonly defaultBranch: string | null;
}

export interface GhProbeResult {
  readonly installed: boolean;
  readonly authenticated: boolean;
  readonly username: string | null;
  readonly error?: string;
}

export type DesktopGitHubAvailabilityMode =
  | "connected"
  | "disconnected"
  | "local"
  | "module_disabled"
  | "offline";

export interface DesktopGitHubInstallationSummary {
  readonly id: string;
  readonly githubInstallationId: string;
  readonly accountLogin: string | null;
  readonly accountType: "Organization" | "User" | null;
  readonly repositorySelection: "all" | "selected";
  readonly suspendedAt: string | null;
  readonly version: number;
}

export interface DesktopGitHubRepositoryItem {
  readonly id: string;
  readonly owner: string;
  readonly name: string;
  readonly fullName: string;
  readonly enabled: boolean;
  readonly autoLink: boolean;
  readonly installationId: string | null;
  readonly externalId: string | null;
  readonly version: number;
  readonly matchedLocalRepositoryId: string | null;
  readonly matchedLocalCheckoutPath: string | null;
  readonly cloneUrlHttps: string;
}

export interface DesktopGitHubDiscoveredRepositoryItem {
  readonly externalId: string;
  readonly owner: string;
  readonly name: string;
  readonly fullName: string;
  readonly defaultBranch: string | null;
  readonly isPrivate: boolean;
  readonly cloneUrlHttps: string;
  readonly enabled: boolean;
  readonly matchedLocalRepositoryId: string | null;
  readonly matchedLocalCheckoutPath: string | null;
}

export interface DesktopGitHubStatusResult {
  readonly workspaceConnectionId: string;
  readonly available: boolean;
  readonly mode: DesktopGitHubAvailabilityMode;
  readonly connected: boolean;
  readonly syncEnabled: boolean;
  readonly installation: DesktopGitHubInstallationSummary | null;
  readonly repositories: readonly DesktopGitHubRepositoryItem[];
  readonly discoveredRepositories?: readonly DesktopGitHubDiscoveredRepositoryItem[];
  readonly nextCursor?: string | null;
  readonly totalCount?: number;
  readonly message: string | null;
}

export interface DesktopGitHubConnectStartResult {
  readonly workspaceConnectionId: string;
  readonly connectUrl: string;
  readonly returnTo: string;
}

export interface DesktopGitHubPrBadge {
  readonly repositoryId: string;
  readonly repositoryFullName: string;
  readonly number: number;
  readonly title: string;
  readonly state: "open" | "closed" | "merged";
  readonly draft: boolean;
  readonly headRef: string;
  readonly headSha: string;
  readonly url: string;
  readonly checksConclusion: string | null;
  readonly syncedAt: string;
}

export interface DesktopGitHubSyncThreadPrResult {
  readonly workspaceConnectionId: string;
  readonly threadId: string;
  readonly repositoryId: string | null;
  readonly headRef: string | null;
  readonly syncedCount: number;
  readonly pullRequests: readonly DesktopGitHubPrBadge[];
  readonly available: boolean;
  readonly message: string | null;
}

export interface ScopedGrantedFolder {
  readonly workspaceConnectionId: string;
  readonly memberId: string;
  readonly path: string;
}

export type EnvironmentRuntimeKind =
  | "scratch"
  | "local-folder"
  | "git-worktree";

export type WorkspaceEnvironmentSource = "builtin" | "repo" | "custom";

export const BUILTIN_WORKSPACE_ONLY_ENV_ID = "builtin:workspace-only";

export interface WorkspaceEnvironment {
  readonly id: string;
  readonly workspaceConnectionId: string;
  readonly memberId: string;
  readonly source: WorkspaceEnvironmentSource;
  readonly name: string;
  readonly description: string | null;
  readonly runtimeKind: EnvironmentRuntimeKind;
  readonly primaryRepositoryId: string | null;
  readonly writableRepositoryIds?: readonly string[];
  readonly referenceRepositoryIds: readonly string[];
  readonly defaultLocalApprovalMode: "standard" | "accept-edits";
  readonly maxLocalApprovalMode: LocalApprovalMode;
  readonly workspaceAuthorityOverride?: WorkspaceAuthorityPolicy | null;
  readonly archivedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export function getEnvironmentWritableRepositoryIds(env: {
  readonly primaryRepositoryId: string | null;
  readonly writableRepositoryIds?: readonly string[] | null;
}): readonly string[] {
  if (Array.isArray(env.writableRepositoryIds) && env.writableRepositoryIds.length > 0) {
    return env.writableRepositoryIds;
  }
  return env.primaryRepositoryId ? [env.primaryRepositoryId] : [];
}

export interface ProjectDefaultEnvironment {
  readonly workspaceConnectionId: string;
  readonly memberId: string;
  readonly projectRecordId: string;
  readonly environmentId: string;
  readonly consentedAuthorityFingerprint?: string | null;
  readonly currentAuthorityFingerprint?: string | null;
  readonly updatedAt: string;
}

export interface ProjectDefaultDismissal {
  readonly workspaceConnectionId: string;
  readonly memberId: string;
  readonly projectRecordId: string;
  readonly dismissedAt: string;
}

export interface AutomationCommandSpec {
  readonly commandIdentity: string;
  readonly scriptPath?: string;
  readonly workingDir?: string;
}

export interface AutomationScheduleCommandSource {
  readonly mode: string;
  readonly scriptConfig?: {
    readonly commandId?: string | null;
    readonly scriptPath?: string | null;
    readonly workingDir?: string | null;
    readonly steps?: readonly {
      readonly kind: string;
      readonly spec: Readonly<Record<string, unknown>>;
    }[] | null;
  } | null;
}

export function deriveAutomationCommandSpecs(
  schedule: AutomationScheduleCommandSource,
  providerOverrides: Readonly<Record<string, string>> = {},
): AutomationCommandSpec[] {
  const cfg = schedule.scriptConfig;
  const defaultWorkingDir =
    typeof cfg?.workingDir === "string" && cfg.workingDir.trim()
      ? cfg.workingDir.trim()
      : undefined;

  if (schedule.mode === "agent") {
    const preset = cfg?.commandId?.trim() || "claude";
    const resolved = providerOverrides[preset]?.trim() || preset;
    return [
      {
        commandIdentity: resolved,
        ...(defaultWorkingDir ? { workingDir: defaultWorkingDir } : {}),
      },
    ];
  }

  const steps = Array.isArray(cfg?.steps) ? cfg.steps : null;
  if (steps && steps.length > 0) {
    const seen = new Set<string>();
    const out: AutomationCommandSpec[] = [];
    for (const step of steps) {
      const stepWorkingDir =
        typeof step.spec["workingDir"] === "string" &&
        step.spec["workingDir"].trim()
          ? step.spec["workingDir"].trim()
          : defaultWorkingDir;
      if (step.kind === "cli") {
        const rawPreset =
          typeof step.spec["preset"] === "string" && step.spec["preset"].trim()
            ? step.spec["preset"].trim()
            : "claude";
        const resolved = providerOverrides[rawPreset]?.trim() || rawPreset;
        const key = `cmd:${resolved}::${stepWorkingDir ?? ""}`;
        if (!seen.has(key)) {
          seen.add(key);
          out.push({
            commandIdentity: resolved,
            ...(stepWorkingDir ? { workingDir: stepWorkingDir } : {}),
          });
        }
      } else if (step.kind === "script") {
        const cmd =
          typeof step.spec["command"] === "string" &&
          step.spec["command"].trim()
            ? step.spec["command"].trim()
            : null;
        const scriptPath =
          typeof step.spec["scriptPath"] === "string" &&
          step.spec["scriptPath"].trim()
            ? step.spec["scriptPath"].trim()
            : null;
        if (cmd) {
          const key = `cmd:${cmd}::${scriptPath ?? ""}::${stepWorkingDir ?? ""}`;
          if (!seen.has(key)) {
            seen.add(key);
            out.push({
              commandIdentity: cmd,
              ...(scriptPath ? { scriptPath } : {}),
              ...(stepWorkingDir ? { workingDir: stepWorkingDir } : {}),
            });
          }
        } else if (scriptPath) {
          const key = `script:${scriptPath}::${stepWorkingDir ?? ""}`;
          if (!seen.has(key)) {
            seen.add(key);
            out.push({
              commandIdentity: scriptPath,
              scriptPath,
              ...(stepWorkingDir ? { workingDir: stepWorkingDir } : {}),
            });
          }
        }
      }
    }
    if (out.length === 0) {
      return [
        {
          commandIdentity: "pipeline:action",
          ...(defaultWorkingDir ? { workingDir: defaultWorkingDir } : {}),
        },
      ];
    }
    return out;
  }

  const cmdId = cfg?.commandId?.trim();
  const scriptPath = cfg?.scriptPath?.trim();
  if (cmdId) {
    return [
      {
        commandIdentity: cmdId,
        ...(scriptPath ? { scriptPath } : {}),
        ...(defaultWorkingDir ? { workingDir: defaultWorkingDir } : {}),
      },
    ];
  }
  if (scriptPath) {
    return [
      {
        commandIdentity: scriptPath,
        scriptPath,
        ...(defaultWorkingDir ? { workingDir: defaultWorkingDir } : {}),
      },
    ];
  }
  return [
    {
      commandIdentity: "script",
      ...(defaultWorkingDir ? { workingDir: defaultWorkingDir } : {}),
    },
  ];
}

export interface ScheduleDeviceAuthEvaluation {
  readonly scheduleId: string;
  readonly authorized: boolean;
  readonly failClosedReason:
    | "archived"
    | "checkout_missing"
    | "scope_violation"
    | "mixed_environments"
    | "unsupported_environment"
    | null;
  readonly boundEnvironmentId: string | null;
  readonly matchedGrantIds: readonly string[];
}

export interface DraftLinkedRecord {
  readonly module: string;
  readonly entity: string;
  readonly recordId: string;
  readonly label: string;
  readonly linkRole: "primary" | "linked";
}

export interface DraftEnvironmentSelection {
  readonly mode: "workspace" | "repos";
  readonly environmentId?: string | null;
  readonly primaryRepositoryId: string | null;
  readonly writableRepositoryIds?: readonly string[];
  readonly worktree: boolean;
  readonly branchName?: string | null;
  readonly baseRef?: string | null;
  readonly baseRefsByRepositoryId?: Readonly<Record<string, string>>;
  readonly referenceRepositoryIds: readonly string[];
}

export type ManagedWorktreeBundleStatus =
  | "provisioning"
  | "active"
  | "removing"
  | "removed"
  | "failed";

export type ManagedWorktreeMemberStatus =
  | "pending"
  | "created"
  | "removed"
  | "failed";

export interface ManagedWorktreeMember {
  readonly id: string;
  readonly bundleId: string;
  readonly repositoryId: string | null;
  readonly checkoutId: string | null;
  readonly memberDirName: string;
  readonly repoRootPath: string;
  readonly worktreePath: string;
  readonly branchName: string | null;
  readonly branchCreatedByBundle: boolean;
  readonly baseCommitSha: string | null;
  readonly baseRef: string | null;
  readonly status: ManagedWorktreeMemberStatus;
  readonly createdAt: string;
  readonly removedAt: string | null;
}

export interface ManagedWorktreeBundle {
  readonly id: string;
  readonly threadId: string;
  readonly workspaceConnectionId: string;
  readonly memberId: string;
  readonly bundleDir: string;
  readonly status: ManagedWorktreeBundleStatus;
  readonly createdAt: string;
  readonly removedAt: string | null;
  readonly lastError: string | null;
  readonly members: readonly ManagedWorktreeMember[];
}

export interface ParentFolderExclusion {
  readonly workspaceConnectionId: string;
  readonly memberId: string;
  readonly parentCanonicalPath: string;
  readonly childCanonicalPath: string;
  readonly excludedAt: string;
}

export interface ThreadEnvironmentRoot {
  readonly id: string;
  readonly revisionId: string;
  readonly threadId: string;
  readonly repositoryId: string | null;
  readonly checkoutId: string | null;
  readonly role: RepoRootRole;
  readonly access: RepoRootAccess;
  readonly resolvedRootPath: string;
  readonly repoRootPath: string | null;
  readonly worktreePath: string | null;
  readonly worktreeBranch: string | null;
  readonly baseRef: string | null;
  readonly managedWorktree: boolean;
  readonly worktreeRemovedAt: string | null;
  readonly parentRootRepositoryId?: string | null;
  readonly worktreeBundleMemberId?: string | null;
}

export interface ThreadEnvironmentRevision {
  readonly id: string;
  readonly threadId: string;
  readonly revisionNumber: number;
  readonly environmentId?: string | null;
  readonly environmentKind: EnvironmentKind;
  readonly capabilityProfile: CapabilityProfile;
  readonly localApprovalMode: LocalApprovalMode;
  readonly primaryRepositoryId: string | null;
  readonly worktreeBundleId?: string | null;
  readonly selection?: DraftEnvironmentSelection | null;
  readonly roots: readonly ThreadEnvironmentRoot[];
  readonly createdAt: string;
}

export type ReferenceIsolationKind = "host-mediated" | "none";

export interface DriverCapabilities {
  readonly id: string;
  readonly displayName: string;
  readonly supportedProfiles: readonly CapabilityProfile[];
  readonly supportedApprovalModes?: readonly LocalApprovalMode[];
  readonly supportsReferenceRepos?: boolean;
  readonly maxWritableRoots?: number;
  readonly supportsAdditionalWritableRoots?: boolean;
  readonly referenceIsolation?: ReferenceIsolationKind;
  readonly shellSandboxEnforced?: boolean;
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
  | "POLICY_DENIED"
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
  readonly connectionGeneration?: number | null;
  readonly grantEpoch?: number;
  readonly capabilityProfile: CapabilityProfile | null;
  readonly environmentKind: EnvironmentKind;
  readonly cwd: string;
  readonly environmentRevisionId?: string | null;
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
  readonly originatingEnvironmentRevisionId?: string | null;
  readonly triggerKind?: string | null;
  readonly sourceChildThreadId?: string | null;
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

export type ThreadResolutionState = "open" | "resolved" | "reopened";
export type ThreadRecordLinkRole = "primary" | "linked" | "referenced";

export interface ChildOutcomeSummary {
  readonly resolutionState: ThreadResolutionState;
  readonly summary: string;
  readonly artifacts: readonly string[];
  readonly decisions: readonly string[];
  readonly blockers: readonly string[];
  readonly nextActions: readonly string[];
  readonly updatedAt: string;
}

export interface ThreadRecord {
  readonly threadId: string;
  readonly workspaceId: string;
  readonly module: string;
  readonly entity: string;
  readonly recordId: string;
  readonly label: string;
  readonly linkRole?: ThreadRecordLinkRole;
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
  readonly parentThreadId?: string | null;
  readonly originPrompt?: string | null;
  readonly isLead?: boolean;
  readonly resolutionState?: ThreadResolutionState;
  readonly childOutcome?: ChildOutcomeSummary | null;
  readonly activeEnvironmentRevisionId?: string | null;
  readonly activeEnvironmentSelection?: DraftEnvironmentSelection | null;
  readonly environmentRoots?: readonly ThreadEnvironmentRoot[];
  readonly explicitRecords?: readonly ThreadRecord[];
  readonly aggregatedWaitingCount?: number;
  readonly childCount?: number;
}

export interface SpawnChildThreadSpec {
  readonly clientRequestId: string;
  readonly title: string;
  readonly prompt: string;
  readonly providerId?: string;
  readonly model?: string | null;
  readonly effort?: string | null;
  readonly environmentId?: string | null;
  readonly repositoryId?: string | null;
  readonly writableRepositoryIds?: readonly string[];
  readonly useWorktree?: boolean;
  readonly branchName?: string;
  readonly baseRef?: string;
  readonly baseRefsByRepositoryId?: Readonly<Record<string, string>>;
  readonly referenceRepositoryIds?: readonly string[];
  readonly localApprovalMode?: "standard" | "accept-edits";
  readonly linkedRecords?: readonly {
    readonly module: string;
    readonly entity: string;
    readonly recordId: string;
    readonly label: string;
    readonly linkRole: "primary" | "linked";
  }[];
}

export interface DelegationBatchChildStatus {
  readonly status: "pending" | "launched" | "completed" | "failed";
  readonly threadId?: string | null;
  readonly errorCode?: string | null;
  readonly errorMessage?: string | null;
}

export interface DelegationBatch {
  readonly id: string;
  readonly parentThreadId: string;
  readonly workspaceConnectionId: string;
  readonly idempotencyKey: string;
  readonly status: "confirmed" | "launching" | "partial" | "completed" | "failed";
  readonly maxConcurrency: number;
  readonly specsHash?: string | null;
  readonly childSpecs: readonly SpawnChildThreadSpec[];
  readonly childThreadIds: readonly string[];
  readonly perChildStatus?: Readonly<Record<string, DelegationBatchChildStatus>>;
  readonly createdAt: string;
  readonly updatedAt: string;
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
  readonly environmentSelection?: DraftEnvironmentSelection | null;
  readonly linkedRecords?: readonly DraftLinkedRecord[] | null;
  readonly fromProjectDefault?: boolean;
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
  readonly environmentSelection?: DraftEnvironmentSelection | null;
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
  readonly environmentSelection?: DraftEnvironmentSelection | null;
  readonly linkedRecords?: readonly DraftLinkedRecord[];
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
      readonly environmentSelection?: DraftEnvironmentSelection | null;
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
      readonly environmentSelection?: DraftEnvironmentSelection | null;
      readonly linkedRecords?: readonly DraftLinkedRecord[] | null;
      readonly fromProjectDefault?: boolean;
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
      readonly environmentSelection?: DraftEnvironmentSelection | null;
    };
    readonly result: { readonly defaults: RememberedComposerDefaults };
  };
  "repo.list": {
    readonly params: {
      readonly workspaceConnectionId: string;
      readonly refresh?: boolean;
    };
    readonly result: {
      readonly repositories: readonly WorkspaceRepositoryWithCheckout[];
    };
  };
  "env.list": {
    readonly params: {
      readonly workspaceConnectionId: string;
      readonly includeArchived?: boolean;
    };
    readonly result: {
      readonly environments: readonly WorkspaceEnvironment[];
    };
  };
  "env.create": {
    readonly params: {
      readonly workspaceConnectionId: string;
      readonly name: string;
      readonly description?: string | null;
      readonly runtimeKind: EnvironmentRuntimeKind;
      readonly primaryRepositoryId?: string | null;
      readonly writableRepositoryIds?: readonly string[];
      readonly referenceRepositoryIds?: readonly string[];
      readonly defaultLocalApprovalMode?: "standard" | "accept-edits";
      readonly maxLocalApprovalMode?: LocalApprovalMode;
      readonly workspaceAuthorityOverride?: WorkspaceAuthorityPolicy | null;
    };
    readonly result: {
      readonly environment: WorkspaceEnvironment;
    };
  };
  "env.update": {
    readonly params: {
      readonly workspaceConnectionId: string;
      readonly environmentId: string;
      readonly name?: string;
      readonly description?: string | null;
      readonly runtimeKind?: EnvironmentRuntimeKind;
      readonly primaryRepositoryId?: string | null;
      readonly writableRepositoryIds?: readonly string[];
      readonly referenceRepositoryIds?: readonly string[];
      readonly defaultLocalApprovalMode?: "standard" | "accept-edits";
      readonly maxLocalApprovalMode?: LocalApprovalMode;
      readonly workspaceAuthorityOverride?: WorkspaceAuthorityPolicy | null;
    };
    readonly result: {
      readonly environment: WorkspaceEnvironment;
    };
  };
  "env.archive": {
    readonly params: {
      readonly workspaceConnectionId: string;
      readonly environmentId: string;
      readonly archived?: boolean;
    };
    readonly result: {
      readonly environment: WorkspaceEnvironment;
    };
  };
  "env.projectDefault.list": {
    readonly params: {
      readonly workspaceConnectionId: string;
    };
    readonly result: {
      readonly defaults: readonly ProjectDefaultEnvironment[];
    };
  };
  "env.projectDefault.set": {
    readonly params: {
      readonly workspaceConnectionId: string;
      readonly projectRecordId: string;
      readonly environmentId: string | null;
    };
    readonly result: {
      readonly default: ProjectDefaultEnvironment | null;
    };
  };
  "env.projectDefaultDismissal.list": {
    readonly params: {
      readonly workspaceConnectionId: string;
    };
    readonly result: {
      readonly dismissals: readonly ProjectDefaultDismissal[];
    };
  };
  "env.projectDefaultDismissal.set": {
    readonly params: {
      readonly workspaceConnectionId: string;
      readonly projectRecordId: string;
      readonly dismissed: boolean;
    };
    readonly result: {
      readonly dismissal: ProjectDefaultDismissal | null;
    };
  };
  "repo.registerLocal": {
    readonly params: {
      readonly workspaceConnectionId: string;
      readonly folderPath: string;
      readonly name?: string;
      readonly shortTag?: string;
      readonly confirmAmbiguousRemote?: boolean;
      readonly selectedRemoteName?: string;
    };
    readonly result: {
      readonly repository: WorkspaceRepository | null;
      readonly checkout: LocalRepositoryCheckout | null;
      readonly ambiguousMatches?: readonly string[];
    };
  };
  "repo.update": {
    readonly params: {
      readonly workspaceConnectionId: string;
      readonly repositoryId: string;
      readonly name?: string;
      readonly shortTag?: string;
      readonly archive?: boolean;
    };
    readonly result: {
      readonly repository: WorkspaceRepository;
    };
  };
  "repo.removeCheckout": {
    readonly params: {
      readonly workspaceConnectionId: string;
      readonly checkoutId: string;
    };
    readonly result: {
      readonly ok: true;
    };
  };
  "repo.ghProbe": {
    readonly params: Record<string, never>;
    readonly result: GhProbeResult;
  };
  "repo.ghList": {
    readonly params: {
      readonly org?: string;
      readonly query?: string;
      readonly limit?: number;
    };
    readonly result: {
      readonly repositories: readonly GhRepoEntry[];
    };
  };
  "repo.ghClone": {
    readonly params: {
      readonly workspaceConnectionId: string;
      readonly ownerWithName: string;
      readonly targetParentDir: string;
      readonly targetDir?: string;
      readonly name?: string;
      readonly shortTag?: string;
    };
    readonly result: {
      readonly repository: WorkspaceRepository;
      readonly checkout: LocalRepositoryCheckout;
    };
  };
  "thread.spawnChild": {
    readonly params: {
      readonly parentThreadId: string;
      readonly spec: SpawnChildThreadSpec;
      readonly confirmEscalation: true;
    };
    readonly result: CreateAndSendResult;
  };
  "thread.spawnBatch": {
    readonly params: {
      readonly parentThreadId: string;
      readonly idempotencyKey: string;
      readonly specs: readonly SpawnChildThreadSpec[];
      readonly maxConcurrency?: number;
      readonly confirmEscalation: true;
    };
    readonly result: {
      readonly batch: DelegationBatch;
      readonly children: readonly CreateAndSendResult[];
    };
  };
  "thread.setLead": {
    readonly params: {
      readonly threadId: string;
      readonly isLead: boolean;
    };
    readonly result: {
      readonly thread: ThreadSummary;
    };
  };
  "thread.setResolution": {
    readonly params: {
      readonly threadId: string;
      readonly resolutionState: ThreadResolutionState;
      readonly outcome?: Partial<ChildOutcomeSummary>;
    };
    readonly result: {
      readonly thread: ThreadSummary;
    };
  };
  "thread.listChildren": {
    readonly params: {
      readonly parentThreadId: string;
      readonly includeArchived?: boolean;
    };
    readonly result: {
      readonly children: readonly ThreadSummary[];
    };
  };
  "thread.attachRecord": {
    readonly params: {
      readonly threadId: string;
      readonly module: string;
      readonly entity: string;
      readonly recordId: string;
      readonly label: string;
      readonly linkRole: "primary" | "linked";
    };
    readonly result: {
      readonly record: ThreadRecord;
    };
  };
  "thread.retargetQueuedInput": {
    readonly params: {
      readonly threadId: string;
      readonly inputId: string;
    };
    readonly result: {
      readonly queuedInput: QueuedInput;
    };
  };
  "git.inspectRepo": {
    readonly params: {
      readonly folderPath: string;
      readonly includeStatus?: boolean;
      readonly workspaceConnectionId?: string;
    };
    readonly result: Record<string, unknown>;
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
  "github.status": {
    readonly params: {
      readonly workspaceConnectionId: string;
    };
    readonly result: DesktopGitHubStatusResult;
  };
  "github.connectStart": {
    readonly params: {
      readonly workspaceConnectionId: string;
      readonly returnTo?: string;
    };
    readonly result: DesktopGitHubConnectStartResult;
  };
  "github.selectRepos": {
    readonly params: {
      readonly workspaceConnectionId: string;
      readonly installationId?: string;
      readonly expectedVersion?: number;
      readonly repositorySelection?: "all" | "selected";
      readonly externalIds?: readonly string[];
      readonly addRepositoryIds?: readonly string[];
      readonly removeRepositoryIds?: readonly string[];
      readonly autoLink?: boolean;
    };
    readonly result: DesktopGitHubStatusResult;
  };
  "github.setSync": {
    readonly params: {
      readonly workspaceConnectionId: string;
      readonly syncEnabled: boolean;
    };
    readonly result: DesktopGitHubStatusResult;
  };
  "github.disconnect": {
    readonly params: {
      readonly workspaceConnectionId: string;
      readonly installationId: string;
      readonly expectedVersion: number;
    };
    readonly result: DesktopGitHubStatusResult;
  };
  "github.syncThreadPr": {
    readonly params: {
      readonly workspaceConnectionId: string;
      readonly threadId: string;
      readonly environmentRevisionId?: string;
      readonly rootId?: string;
      readonly repositoryId?: string;
      readonly githubRepositoryId?: string;
      readonly headRef?: string;
    };
    readonly result: DesktopGitHubSyncThreadPrResult;
  };
  "github.discover": {
    readonly params: {
      readonly workspaceConnectionId: string;
      readonly installationId?: string;
      readonly cursor?: string | null;
      readonly limit?: number;
    };
    readonly result: DesktopGitHubStatusResult;
  };
  "deviceGrant.evaluate": {
    readonly params: {
      readonly workspaceId: string;
      readonly memberId?: string;
      readonly schedules: readonly (AutomationScheduleCommandSource & {
        readonly id: string;
        readonly version?: number | string | null;
      })[];
      readonly providerOverrides?: Readonly<Record<string, string>>;
    };
    readonly result: {
      readonly evaluations: Readonly<
        Record<string, ScheduleDeviceAuthEvaluation>
      >;
    };
  };
}
