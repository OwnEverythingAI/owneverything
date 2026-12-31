import type {
  AgentRun,
  ScheduledJob,
  ScheduledJobRun,
  WorkspaceApproval,
} from "@owneverything/contracts";
import type {
  CapabilityProfile,
  DraftEnvironmentSelection,
  DraftLinkedRecord,
  DriverCapabilities,
  DriverHealth,
  EnvironmentKind,
  ExecutionPolicy,
  LocalApprovalMode,
  ProviderModelDiscoveryEntry,
  ProviderUsageSnapshot,
  ThreadAttachment,
  ThreadSummary,
} from "../shared/thread-contract.ts";

export {
  ATTENTION_EVENT_KINDS,
  LOCAL_APPROVAL_MODE_RANK,
  clampLocalApprovalMode,
  deriveAutomationCommandSpecs,
  deriveTitleFallback,
  getEnvironmentWritableRepositoryIds,
  resolveEffectiveLocalApprovalMode,
  type AttentionEventKind,
  type AutomationCommandSpec,
  type AutomationScheduleCommandSource,
  type ByokProviderId,
  type CapabilityProfile,
  type ChildOutcomeSummary,
  type ComposeDraftState,
  type CreateAndSendInput,
  type CreateAndSendResult,
  type DelegationBatch,
  type DesktopGitHubAvailabilityMode,
  type DesktopGitHubConnectStartResult,
  type DesktopGitHubDiscoveredRepositoryItem,
  type DesktopGitHubInstallationSummary,
  type DesktopGitHubPrBadge,
  type DesktopGitHubRepositoryItem,
  type DesktopGitHubStatusResult,
  type DesktopGitHubSyncThreadPrResult,
  BUILTIN_WORKSPACE_ONLY_ENV_ID,
  type EnvironmentRuntimeKind,
  type ProjectDefaultDismissal,
  type ProjectDefaultEnvironment,
  type WorkspaceEnvironment,
  type WorkspaceEnvironmentSource,
  type DraftEnvironmentSelection,
  type DraftLinkedRecord,
  type DriverAuthStatus,
  type DriverCapabilities,
  type DriverDiscoveryStatus,
  type DriverErrorCode,
  type DriverHealth,
  type DriverModelOption,
  type DriverReasoningEffortOption,
  type EnvironmentKind,
  type EnvironmentUpdatedEvent,
  type ExecutionPolicy,
  type GhProbeResult,
  type GhRepoEntry,
  type InteractionDecision,
  type InteractionExpiredEvent,
  type InteractionKind,
  type InteractionRequestedEvent,
  type InteractionResolvedEvent,
  type InteractionStatus,
  type LocalApprovalMode,
  type LocalCheckoutValidationState,
  type LocalRepositoryCheckout,
  type MessageBlockKind,
  type MessageContentBlock,
  type MessageRole,
  type PolicyDecision,
  type ProbedProviderEntry,
  type ProviderModelDiscoveryEntry,
  type ProviderSession,
  type ProviderSessionStatus,
  type ProviderUsageSnapshot,
  type ProviderUsageWindow,
  type QueuedInput,
  type QueuedInputAddedEvent,
  type QueuedInputCancelledEvent,
  type QueuedInputDispatchedEvent,
  type QueuedInputStatus,
  type QueuedInputUpdatedEvent,
  type QueuedInputsReorderedEvent,
  type RateLimitUpdatedEvent,
  type RecordAttachedEvent,
  type ReferenceIsolationKind,
  type RememberedComposerDefaults,
  type RepoRootAccess,
  type RepoRootRole,
  type RepositoryKind,
  type RiskTier,
  type ScheduleDeviceAuthEvaluation,
  type ScopedGrantedFolder,
  type SendTurnResult,
  type SpawnChildThreadSpec,
  type StreamDeltaPayload,
  type ThreadArchivedEvent,
  type ThreadAttachment,
  type ThreadCreatedEvent,
  type ThreadEnvironmentRevision,
  type ThreadEnvironmentRoot,
  type ThreadEvent,
  type ThreadEventBase,
  type ThreadGetEventsResult,
  type ThreadGetMessageBlobResult,
  type ThreadGetMessagesResult,
  type ThreadInteraction,
  type ThreadMessage,
  type ThreadMessageContent,
  type ThreadRecord,
  type ThreadRecordLinkRole,
  type ThreadResolutionState,
  type ThreadRpcContractMap,
  type ThreadSearchHit,
  type ThreadSearchMatchKind,
  type ThreadSnapshot,
  type ThreadStreamEvent,
  type ThreadSubscribeResult,
  type ThreadSummary,
  type ThreadSummaryStatus,
  type ThreadToolCallRecord,
  type ThreadTurn,
  type ThreadUpdatedEvent,
  type ThreadViewState,
  type TierDecision,
  type ToolCallThreadEvent,
  type ToolExecution,
  type ToolExecutionStatus,
  type ToolExecutionThreadEvent,
  type ToolSummaryThreadEvent,
  type TurnAcceptedEvent,
  type TurnCompletedEvent,
  type TurnFailedEvent,
  type TurnInterruptedEvent,
  type TurnResumedEvent,
  type TurnStartedEvent,
  type TurnStatus,
  type TurnUnknownOutcomeEvent,
  type TurnWaitingEvent,
  type WorkspaceAuthority,
  type WorkspaceAuthorityPolicy,
  type WorkspaceRepository,
  type WorkspaceRepositoryWithCheckout,
  type WorkspaceStreamEvent,
  type WorkspaceSubscribeResult,
} from "../shared/thread-contract.ts";

export type SidebarGroupMode = "recent" | "repo" | "project";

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

export type WorkspaceApprovalDecision =
  | "approve"
  | "reject"
  | "veto"
  | "run_now";

export function isPendingApprovalStatus(status: unknown): boolean {
  return status === "pending" || status === "pending_veto";
}

export function isPendingVetoStatus(status: unknown): boolean {
  return status === "pending_veto";
}

export function isTerminalApprovalStatus(status: unknown): boolean {
  return (
    status === "approved" ||
    status === "rejected" ||
    status === "vetoed" ||
    status === "expired" ||
    status === "cancelled"
  );
}

export function formatApprovalStatusLabel(
  status: unknown,
  resolution?: unknown,
): string {
  if (resolution === "veto_elapsed") {
    return "Auto-executed (veto elapsed)";
  }
  switch (status) {
    case "pending":
      return "Pending";
    case "pending_veto":
      return "Pending veto";
    case "approved":
      return "Approved";
    case "rejected":
      return "Rejected";
    case "vetoed":
      return "Vetoed";
    case "expired":
      return "Expired";
    case "cancelled":
      return "Cancelled";
    default:
      return typeof status === "string" && status.trim()
        ? status.trim()
        : "Unknown";
  }
}

export function formatVetoCountdown(
  vetoExpiresAt: string | null | undefined,
  nowMs = Date.now(),
): string | null {
  if (!vetoExpiresAt || typeof vetoExpiresAt !== "string") return null;
  const targetMs = Date.parse(vetoExpiresAt);
  if (!Number.isFinite(targetMs)) return null;
  const remainingMs = targetMs - nowMs;
  if (remainingMs <= 0) return "Executing soon";
  const totalSeconds = Math.ceil(remainingMs / 1000);
  if (totalSeconds < 60) {
    return `Runs in ${totalSeconds}s`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) {
    return seconds > 0 ? `Runs in ${minutes}m ${seconds}s` : `Runs in ${minutes}m`;
  }
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return remMinutes > 0 ? `Runs in ${hours}h ${remMinutes}m` : `Runs in ${hours}h`;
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
  readonly environmentId?: string | null;
  readonly environmentName?: string | null;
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

export type SecretStorageBackendKind =
  | "data_protection_keychain"
  | "os_keychain"
  | "local_file";

export type SecretStorageState =
  | "ready"
  | "empty"
  | "recovery_required"
  | "unavailable";

export function formatSecretStorageBackendLabel(
  backend: SecretStorageBackendKind | null | undefined,
): string {
  switch (backend) {
    case "data_protection_keychain":
      return "macOS Data Protection Keychain";
    case "local_file":
      return "Local secret vault (0600, dev/unsigned)";
    case "os_keychain":
    default:
      return "OS Keychain";
  }
}

export interface LegacyImportResult {
  readonly importedKeys: number;
  readonly skippedExisting: number;
  readonly hasLocalSecrets: boolean;
  readonly importedInstallationId: string | null;
}

export interface SecretStorageRecoveryResetResult {
  readonly ok: boolean;
  readonly relaunchRequired: boolean;
  readonly message: string;
  readonly status: LocalModeStatus;
}

export interface DesktopUpdateStatus {
  readonly configured: boolean;
  readonly available: boolean;
  readonly currentVersion: string;
  readonly version?: string | null;
  readonly notes?: string | null;
  readonly pubDate?: string | null;
}

export interface DesktopUpdateInstallResult {
  readonly installed: boolean;
  readonly version?: string | null;
  readonly restarting: boolean;
}

export interface LocalModeStatus {
  readonly pendingCloudPairing?: MigrateLocalToCloudResponse | null;
  readonly unconfirmedCloudImportUrl?: string | null;
  readonly mode: DesktopMode;
  readonly initialized: boolean;
  readonly pgRunning: boolean;
  readonly pgPort: number | null;
  readonly localOrigin: string | null;
  readonly mcpUrl: string | null;
  readonly nodeRunning: boolean;
  readonly hasLocalKeys: boolean;
  readonly dataDir: string;
  readonly secretStorageBackend?: SecretStorageBackendKind;
  readonly secretStorageState?: SecretStorageState;
  readonly secretStorageMessage?: string | null;
}

export type MigrateLocalToCloudInput = { readonly mode: "browser" } | {
  readonly cloudApiUrl: string;
  readonly workspaceId: string;
  readonly cloudAuthToken: string;
  readonly ownerEmail: string;
  readonly ownerPassword: string;
  readonly workspaceName?: string;
};

export interface MigrateLocalToCloudResponse {
  readonly pairingRequired: boolean;
  readonly ok: true;
  readonly workspaceId: string;
  readonly workspaceUrl: string;
  readonly organizationId: string;
}

export interface MigrationProgressEvent {
  readonly flowId?: string;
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

export interface StartThreadDraftEvent {
  readonly workspaceId: string;
  readonly prompt: string;
  readonly title?: string | null;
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
  readonly importedWorkspaceUrl?: string;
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

export interface ProviderProbeResult {
  readonly probes: Readonly<Record<string, DriverHealth>>;
  readonly providers?: readonly import("../shared/thread-contract.ts").ProbedProviderEntry[];
  readonly overrides?: ProviderOverridesMap;
  readonly catalogs?: Readonly<Record<string, ProviderModelDiscoveryEntry>>;
}

export interface ThreadComposerSelection {
  readonly providerId: string;
  readonly model: string | null;
  readonly effort: string | null;
  readonly dirty: boolean;
}

export interface DeviceExecutionGrant {
  readonly id: string;
  readonly workspaceId: string;
  readonly memberId: string;
  readonly scheduleId: string;
  readonly commandIdentity: string;
  readonly workingDir: string;
  readonly environmentId?: string | null;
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

export interface ActiveTurnsPayload {
  readonly activeTurnsCount: number;
  readonly keepAwakeActive: boolean;
}

export interface ByokCredentialStatus {
  readonly providerId: string;
  readonly configured: boolean;
  readonly keyHint: string | null;
}

export interface OperationState {
  readonly busy: boolean;
  readonly error: string | null;
  readonly errorCode?: string | null;
}

export interface OptimisticRetryContext {
  readonly mode: "create" | "send" | "followup";
  readonly workspaceConnectionId?: string;
  readonly draftId?: string;
  readonly title?: string;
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

export interface OptimisticUserMessage {
  readonly clientRequestId: string;
  readonly threadId: string;
  readonly text: string;
  readonly attachments: readonly ThreadAttachment[];
  readonly createdAt: string;
  readonly status: "sending" | "unconfirmed";
  readonly errorMessage?: string | null;
  readonly baseLastSeq?: number;
  readonly retryContext?: OptimisticRetryContext;
}

export function isHiddenLegacyEmptyThread(
  thread: ThreadSummary,
  opts?: {
    readonly hasStagedAttachments?: boolean;
    readonly hasDraftText?: boolean;
  },
): boolean {
  return (
    thread.title === "New thread" &&
    thread.originKind === "user" &&
    thread.environmentKind === "workspace-only" &&
    thread.hasTurns === false &&
    thread.status === "idle" &&
    thread.queuedInputCount === 0 &&
    thread.pendingInteractionCount === 0 &&
    !opts?.hasStagedAttachments &&
    !opts?.hasDraftText
  );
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

export interface WorktreeBundleMemberInspection {
  readonly memberId: string;
  readonly repositoryId: string | null;
  readonly memberDirName: string;
  readonly repoRoot: string | null;
  readonly worktreePath: string;
  readonly branchName: string | null;
  readonly owned: boolean;
  readonly exists: boolean;
  readonly dirtyCount: number;
  readonly untrackedCount: number;
  readonly unmergedCommitCount: number;
  readonly safeToRemove: boolean;
  readonly inspectionFailed?: boolean;
  readonly warnings: readonly string[];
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
  readonly inspectionFailed?: boolean;
  readonly warnings: readonly string[];
  readonly bundleId?: string;
  readonly looseBundleFiles?: readonly string[];
  readonly members?: readonly WorktreeBundleMemberInspection[];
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

export interface ThreadGitTargetOptions {
  readonly environmentRevisionId?: string | undefined;
  readonly rootId?: string | undefined;
  readonly repositoryId?: string | undefined;
  readonly bundleId?: string | undefined;
}

export function buildGitTargetKey(
  threadId: string,
  rootId?: string | null,
): string {
  const trimmed = rootId?.trim();
  return trimmed ? `${threadId}::root::${trimmed}` : threadId;
}

export function hasCodePanelCapability(
  thread: ThreadSummary | null | undefined,
): boolean {
  if (!thread) return false;
  if (
    thread.environmentKind === "workspace-only" ||
    thread.executionPolicy.capabilityProfile === "business" ||
    thread.environmentConfig["zeroPrimary"] === true
  ) {
    return false;
  }
  if (thread.environmentKind === "git-worktree") {
    return true;
  }
  if (thread.environmentKind !== "granted-folder") {
    return false;
  }
  if (Boolean(thread.environmentConfig["isGitRepo"])) {
    return true;
  }
  return (thread.environmentRoots ?? []).some(
    (r) =>
      (r.role === "primary" || r.role === "writable" || r.role === "nested") &&
      (r.repoRootPath !== null || r.worktreePath !== null),
  );
}

export function hasThreadChangesPanel(
  thread: ThreadSummary | null | undefined,
  childThreads?: readonly ThreadSummary[],
): boolean {
  if (hasCodePanelCapability(thread)) return true;
  if (!childThreads || childThreads.length === 0) return false;
  return childThreads.some(
    (child) => !child.archivedAt && hasCodePanelCapability(child),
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
