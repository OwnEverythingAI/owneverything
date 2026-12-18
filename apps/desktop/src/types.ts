import type {
  AgentRun,
  ScheduledJob,
  ScheduledJobRun,
  WorkspaceApproval,
} from "@owneverything/contracts";

export interface WorkspaceSummary {
  readonly id: string;
  readonly name: string;
  readonly baseUrl: string;
  readonly hasToken: boolean;
  readonly connected: boolean;
  readonly lastSyncAt: string | null;
  readonly lastError: string | null;
}

export interface PairWorkspaceInput {
  readonly name: string;
  readonly baseUrl: string;
  readonly token: string;
}

export interface ApprovalWithWorkspace {
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly approval: WorkspaceApproval;
}

export interface ScheduledJobWithWorkspace {
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly schedule: ScheduledJob;
  readonly threadId?: string | null;
}

export interface PairedRunSummary {
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly kind: "scheduled" | "agent";
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly target: string;
  readonly updatedAt: string;
  readonly summary: string | null;
  readonly error: string | null;
  readonly threadId?: string | null;
  readonly scheduleId?: string | null;
  readonly scheduledRun?: ScheduledJobRun;
  readonly agentRun?: AgentRun;
}

export interface NotificationPrefs {
  readonly enabled: boolean;
  readonly notifyOnCompletion: boolean;
  readonly notifyOnFailure: boolean;
  readonly notifyWhenFocused: boolean;
}

export interface DesktopPrefsResponse {
  readonly prefs: NotificationPrefs;
  readonly keepRunningInTray: boolean;
}

export interface NotificationClickedPayload {
  readonly workspaceId?: string | null;
  readonly threadId?: string | null;
  readonly view?: InlineView | string | null;
}

export interface TrayActionPayload {
  readonly action: "new_thread" | "approvals";
}

export interface CliProbeResult {
  readonly preset: string;
  readonly available: boolean;
  readonly version: string | null;
  readonly command: string;
  readonly error: string | null;
}

export interface ApprovalNotificationEvent {
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly approvalId: string;
  readonly action: string;
  readonly riskTier: string;
  readonly stepTitle?: string;
}

export interface RunUpdateEvent {
  readonly workspaceId: string;
  readonly kind: "scheduled_run" | "agent_run";
  readonly id: string;
  readonly status: string;
  readonly summary?: string | null;
  readonly error?: string | null;
}

export interface WorkspaceSyncStateEvent {
  readonly workspaceId: string;
  readonly connected: boolean;
  readonly lastSyncAt: string | null;
  readonly lastError: string | null;
}

export type DesktopMode = "local" | "paired";

export interface LocalModeStatus {
  readonly mode: DesktopMode;
  readonly initialized: boolean;
  readonly pgRunning: boolean;
  readonly pgPort: number | null;
  readonly localOrigin: string | null;
  readonly mcpUrl: string | null;
  readonly nodeRunning: boolean;
  readonly hasLocalKeys: boolean;
  readonly dataDir: string;
}

export interface MigrateLocalToCloudInput {
  readonly cloudApiUrl: string;
  readonly workspaceId: string;
  readonly cloudAuthToken: string;
  readonly ownerEmail: string;
  readonly ownerPassword: string;
  readonly workspaceName?: string;
}

export interface MigrateLocalToCloudResponse {
  readonly ok: true;
  readonly workspaceId: string;
  readonly workspaceUrl: string;
  readonly organizationId: string;
}

export interface MigrationProgressEvent {
  readonly step: string;
  readonly message: string;
}

export interface WorkspaceRouteTarget {
  readonly module: string;
  readonly recordType?: string;
  readonly recordId?: string;
}

export interface InlineWebviewBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface SetInlineWorkspaceViewInput {
  readonly visible: boolean;
  readonly workspaceId?: string;
  readonly route?: WorkspaceRouteTarget;
  readonly bounds?: InlineWebviewBounds;
}

export interface StartOAuthPairingInput {
  readonly baseUrl: string;
  readonly name?: string;
  readonly bounds?: InlineWebviewBounds;
}

export interface OAuthPairingStartResult {
  readonly flowId: string;
  readonly baseUrl: string;
  readonly authorizeUrl?: string | null;
}

export interface OAuthPairingStateEvent {
  readonly status:
    | "awaiting_user"
    | "exchanging"
    | "completed"
    | "cancelled"
    | "error";
  readonly flowId: string;
  readonly baseUrl: string;
  readonly authorizeUrl?: string | null;
  readonly workspace?: WorkspaceSummary;
  readonly error?: string;
}

export interface OAuthFlowState {
  readonly status: "preparing" | "awaiting_user" | "exchanging" | "error";
  readonly flowId?: string;
  readonly baseUrl: string;
  readonly authorizeUrl?: string | null;
  readonly name?: string;
  readonly error?: string;
}

export interface CustomModuleNavEntry {
  readonly slug: string;
  readonly title: string;
}

export interface WorkspaceEnabledAppsEvent {
  readonly workspaceId: string;
  readonly enabledApps: readonly string[];
  readonly customModules?: readonly CustomModuleNavEntry[];
}

export interface PendingAppRoute {
  readonly workspaceId: string;
  readonly route?: WorkspaceRouteTarget;
}

export interface SidecarStatusEvent {
  readonly status: "starting" | "ready" | "restarting" | "degraded" | "stopped";
  readonly generation: number;
  readonly restartCount?: number;
  readonly error?: string;
  readonly reason?: string;
}

export type ProviderOverridesMap = Record<string, string>;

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

export type PolicyDecision = "allow" | "confirm" | "deny";

export interface WorkspaceAuthorityPolicy {
  readonly read?: PolicyDecision;
  readonly internal_write?: PolicyDecision;
  readonly external_effect?: PolicyDecision;
  readonly destructive?: PolicyDecision;
  readonly admin?: PolicyDecision;
}

export interface ExecutionPolicy {
  readonly workspaceAuthority: WorkspaceAuthorityPolicy;
  readonly capabilityProfile: CapabilityProfile;
}

export interface WorkspaceConnection {
  readonly id: string;
  readonly kind: "local" | "paired";
  readonly name: string;
  readonly baseUrl: string;
  readonly installationId: string;
  readonly memberId: string;
  readonly memberRole: "owner" | "editor" | "viewer";
  readonly generation: number;
  readonly status: "connected" | "offline" | "auth_required" | "revoked";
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
  readonly overridePath?: string | null;
  readonly errorCode?: DriverErrorCode | null;
  readonly error?: string | null;
}

export interface ProbedProviderEntry {
  readonly capabilities: DriverCapabilities;
  readonly health: DriverHealth;
}

export interface ProviderProbeResult {
  readonly probes: Readonly<Record<string, DriverHealth>>;
  readonly providers?: readonly ProbedProviderEntry[];
  readonly overrides?: ProviderOverridesMap;
}

export interface DeviceExecutionGrant {
  readonly id: string;
  readonly workspaceId: string;
  readonly memberId: string;
  readonly scheduleId: string;
  readonly commandIdentity: string;
  readonly workingDir: string;
  readonly configVersion: string;
  readonly status: "active" | "invalidated" | "revoked";
  readonly grantedAt: string;
  readonly invalidatedAt: string | null;
}

export interface AgyUsageBucket {
  readonly id: string;
  readonly name: string;
  readonly window: string;
  readonly remainingFraction: number;
  readonly resetTime: string | null;
}

export interface AgyUsageGroup {
  readonly name: string;
  readonly description: string | null;
  readonly buckets: readonly AgyUsageBucket[];
}

export interface AgyUsageReport {
  readonly description: string | null;
  readonly groups: readonly AgyUsageGroup[];
}

export interface ProviderUsageResult {
  readonly providerId: string;
  readonly report: AgyUsageReport | null;
  readonly snapshot?: ProviderUsageSnapshot | null;
  readonly error?: string | null;
}

export interface ThreadRateLimitState {
  readonly errorCode: string;
  readonly errorMessage: string;
  readonly rateLimitResetAt: string | null;
  readonly providerId?: string;
  readonly status?: "allowed" | "allowed_warning" | "rejected";
  readonly utilization?: number | null;
  readonly limitLabel?: string | null;
}

export interface ThreadSearchHit {
  readonly thread: ThreadSummary;
  readonly matchKind: "title" | "message" | "record";
  readonly snippet: string;
}

export interface ActiveTurnsPayload {
  readonly activeTurnsCount: number;
  readonly keepAwakeActive: boolean;
}

export type ByokProviderId = "anthropic" | "openai" | "google";

export interface ByokCredentialStatus {
  readonly providerId: ByokProviderId | string;
  readonly configured: boolean;
  readonly keyHint: string | null;
}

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

export type TurnStatus =
  | "accepted"
  | "running"
  | "waiting_interaction"
  | "completed"
  | "interrupted"
  | "failed"
  | "unknown_outcome";

export type InteractionKind =
  | "provider_permission"
  | "desktop_confirmation"
  | "user_question"
  | "workspace_approval_link";

export type InteractionStatus = "pending" | "resolved" | "expired" | "cancelled";

export type QueuedInputStatus = "queued" | "dispatched" | "cancelled";

export type ToolExecutionStatus =
  | "intent_logged"
  | "confirmed"
  | "denied"
  | "dispatched"
  | "succeeded"
  | "failed"
  | "unknown_outcome"
  | "pending_approval";

export interface ThreadAttachment {
  readonly id: string;
  readonly name: string;
  readonly mimeType?: string | null;
  readonly byteLen?: number;
  readonly path?: string | null;
}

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
  readonly status: TurnStatus | "idle";
  readonly activeTurnId: string | null;
  readonly providerId: string | null;
  readonly model: string | null;
  readonly lastSeq: number;
  readonly lastReadSeq: number;
  readonly unreadCount: number;
  readonly pendingInteractionCount: number;
  readonly queuedInputCount: number;
}

export interface ThreadTurn {
  readonly id: string;
  readonly threadId: string;
  readonly providerSessionId: string | null;
  readonly turnSeq: number;
  readonly status: TurnStatus;
  readonly principalKind: string;
  readonly triggerKind: string;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
  readonly rateLimitResetAt: string | null;
  readonly startedAt: string;
  readonly finishedAt: string | null;
}

export interface ThreadMessageContent {
  readonly text?: string;
  readonly reasoning?: string;
  readonly truncated?: boolean;
  readonly byteLen?: number;
  readonly preview?: string;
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
  readonly role: "user" | "assistant" | "system" | "tool_summary";
  readonly content: ThreadMessageContent;
  readonly attachments: readonly ThreadAttachment[];
  readonly blobPath: string | null;
  readonly seq: number;
  readonly finalized: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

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

export interface QueuedInput {
  readonly id: string;
  readonly threadId: string;
  readonly position: number;
  readonly text: string;
  readonly attachments: readonly ThreadAttachment[];
  readonly modelOverride: string | null;
  readonly status: QueuedInputStatus;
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

export interface ToolExecution {
  readonly id: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly workspaceConnectionId: string;
  readonly canonicalAction: string;
  readonly viaTool: string;
  readonly riskTier: RiskTier;
  readonly retryKey: string;
  readonly inputSummary: Record<string, unknown>;
  readonly status: ToolExecutionStatus;
  readonly receipt: Record<string, unknown> | null;
  readonly errorMessage: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ProviderSession {
  readonly id: string;
  readonly threadId: string;
  readonly providerId: string;
  readonly providerVersion: string | null;
  readonly remoteSessionId: string | null;
  readonly model: string | null;
  readonly effort: string | null;
  readonly configGeneration: number;
  readonly environmentKind: EnvironmentKind;
  readonly cwd: string;
  readonly status: "active" | "idle" | "suspended" | "closed" | "broken";
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ThreadEvent {
  readonly threadId: string;
  readonly seq: number;
  readonly eventId: string;
  readonly turnId: string | null;
  readonly providerSessionId: string | null;
  readonly kind: string;
  readonly payload: Record<string, unknown>;
  readonly createdAt: string;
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
  readonly providerSessions: readonly ProviderSession[];
  readonly lastSeq: number;
}

export interface StreamDeltaPayload {
  readonly threadId: string;
  readonly turnId: string;
  readonly messageId: string;
  readonly delta: string;
  readonly fullText?: string;
  readonly reasoning?: boolean | string;
}

export type ThreadStreamEvent =
  | {
      readonly type: "stream_delta";
      readonly threadId?: string;
      readonly subscriptionId?: string;
      readonly payload: StreamDeltaPayload;
    }
  | {
      readonly type: "thread_event";
      readonly threadId?: string;
      readonly subscriptionId?: string;
      readonly payload: ThreadEvent;
    }
  | {
      readonly type: "subscription_reset";
      readonly reason: string;
      readonly generation?: number;
      readonly threadId: string;
      readonly subscriptionId?: string;
    }
  | {
      readonly event: "stream_delta";
      readonly payload: StreamDeltaPayload;
    }
  | {
      readonly event: "thread_event";
      readonly payload: ThreadEvent;
    };

export interface SendTurnResult {
  readonly threadId: string;
  readonly turnId: string;
  readonly acceptedSeq: number;
  readonly queued?: boolean;
  readonly queuedInputId?: string;
}

export interface ThreadSubscribeResult {
  readonly subscriptionId: string;
  readonly snapshot: ThreadSnapshot;
  readonly events: readonly ThreadEvent[];
  readonly gapDetected: boolean;
}

export interface OperationState {
  readonly busy: boolean;
  readonly error: string | null;
  readonly errorCode?: string | null;
}

export type InlineView =
  | "threads"
  | "app"
  | "approvals"
  | "automations"
  | "settings";

export interface DiffLineEntry {
  readonly kind: "context" | "add" | "del";
  readonly content: string;
  readonly oldLine?: number | null;
  readonly newLine?: number | null;
}

export interface DiffHunkEntry {
  readonly header: string;
  readonly oldStart?: number;
  readonly oldLines?: number;
  readonly newStart?: number;
  readonly newLines?: number;
  readonly lines: readonly DiffLineEntry[];
}

export interface DiffFileEntry {
  readonly path: string;
  readonly additions: number;
  readonly deletions: number;
  readonly binary?: boolean;
  readonly hunks: readonly (DiffHunkEntry | string)[];
}

export interface GitRepoInspection {
  readonly isGitRepo: boolean;
  readonly repoRoot: string | null;
  readonly currentBranch: string | null;
  readonly headSha: string | null;
  readonly isDetached: boolean;
  readonly dirtyFileCount: number;
  readonly branches: readonly string[];
}

export interface GitStatusFile {
  readonly path: string;
  readonly indexStatus: string;
  readonly worktreeStatus: string;
  readonly staged: boolean;
  readonly unstaged: boolean;
  readonly untracked: boolean;
  readonly additions: number;
  readonly deletions: number;
}

export interface GitStatusResult {
  readonly isGitRepo: boolean;
  readonly repoRoot: string | null;
  readonly worktreePath: string | null;
  readonly branch: string | null;
  readonly headSha: string | null;
  readonly isDetached: boolean;
  readonly isWorktree: boolean;
  readonly files: readonly GitStatusFile[];
  readonly truncated: boolean;
}

export interface GitDiffResult {
  readonly branch: string | null;
  readonly worktreePath: string | null;
  readonly files: readonly DiffFileEntry[];
  readonly truncated: boolean;
  readonly totalBytes: number;
}

export interface WorktreeInspection {
  readonly owned: boolean;
  readonly exists: boolean;
  readonly repoRoot: string | null;
  readonly worktreePath: string | null;
  readonly branchName: string | null;
  readonly dirtyCount: number;
  readonly untrackedCount: number;
  readonly unmergedCommitCount: number;
  readonly safeToRemove: boolean;
  readonly warnings: readonly string[];
}

export function hasFolderGrant(
  thread: ThreadSummary | null | undefined,
): boolean {
  if (!thread) return false;
  return (
    thread.environmentKind === "granted-folder" ||
    thread.executionPolicy.capabilityProfile === "folder-read" ||
    thread.executionPolicy.capabilityProfile === "folder-write"
  );
}

export function hasCodePanelCapability(
  thread: ThreadSummary | null | undefined,
): boolean {
  if (!thread) return false;
  if (thread.executionPolicy.capabilityProfile !== "code-execution") {
    return false;
  }
  return (
    thread.environmentKind === "git-worktree" ||
    (thread.environmentKind === "granted-folder" &&
      Boolean(thread.environmentConfig["isGitRepo"]))
  );
}

export function getCapabilityBadgeLabel(
  profile: CapabilityProfile,
): string | null {
  switch (profile) {
    case "folder-read":
      return "read-only";
    case "folder-write":
      return "read & write";
    case "code-execution":
      return "code execution";
    case "business":
    default:
      return null;
  }
}
