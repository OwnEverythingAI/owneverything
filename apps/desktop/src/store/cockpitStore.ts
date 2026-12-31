import type { ScheduledJob, ScheduledJobRun } from "@owneverything/contracts";
import {
  desktopIpc,
  formatIpcError,
  isTauriRuntime,
  type TauriChannelHandle,
  type ThreadRpcOptions,
} from "../ipc.ts";
import {
  ATTENTION_EVENT_KINDS,
  BUILTIN_WORKSPACE_ONLY_ENV_ID,
  LOCAL_APPROVAL_MODE_RANK,
  clampLocalApprovalMode,
  deriveAutomationCommandSpecs as sharedDeriveAutomationCommandSpecs,
  buildGitTargetKey,
  getEnvironmentWritableRepositoryIds,
  hasCodePanelCapability,
  type ThreadGitTargetOptions,
  isHiddenLegacyEmptyThread,
  isPendingApprovalStatus,
  resolveEffectiveLocalApprovalMode,
  type ActiveTurnsPayload,
  type ApprovalWithWorkspace,
  type AutomationCommandSpec,
  type AutomationScheduleCommandSource,
  type ByokCredentialStatus,
  type ByokProviderId,
  type CapabilityProfile,
  type ChildOutcomeSummary,
  type CliProbeResult,
  type ComposeDraftState,
  type CreateAndSendInput,
  type CreateAndSendResult,
  type CustomModuleNavEntry,
  type DelegationBatch,
  type DesktopGitHubConnectStartResult,
  type DesktopGitHubDiscoveredRepositoryItem,
  type DesktopGitHubPrBadge,
  type DesktopGitHubStatusResult,
  type DesktopGitHubSyncThreadPrResult,
  type DesktopPrefsResponse,
  type DeviceExecutionGrant,
  type DraftEnvironmentSelection,
  type DraftLinkedRecord,
  type DriverCapabilities,
  type DriverHealth,
  type EnvironmentKind,
  type EnvironmentRuntimeKind,
  type ExecutionPolicy,
  type GhProbeResult,
  type GhRepoEntry,
  type GitDiffResult,
  type GitRepoInspection,
  type GitStatusResult,
  type InlineView,
  type InlineWebviewBounds,
  type LegacyImportResult,
  type LocalApprovalMode,
  type LocalModeStatus,
  type NotificationClickedPayload,
  type NotificationPrefs,
  type OAuthFlowState,
  type OAuthPairingStartResult,
  type OAuthPairingStateEvent,
  type SecretStorageRecoveryResetResult,
  type OperationState,
  type OptimisticUserMessage,
  type PairWorkspaceInput,
  type PairedRunSummary,
  type PendingAppRoute,
  type ProjectDefaultDismissal,
  type ProjectDefaultEnvironment,
  type ProviderModelDiscoveryEntry,
  type ProviderOverridesMap,
  type ProviderProbeResult,
  type ProviderSession,
  type ProviderUsageResult,
  type QueuedInput,
  type RememberedComposerDefaults,
  type ScheduleDeviceAuthEvaluation,
  type ScheduledJobWithWorkspace,
  type ScopedGrantedFolder,
  type SendTurnResult,
  type SetInlineWorkspaceViewInput,
  type SidebarGroupMode,
  type SidecarStatusEvent,
  type SpawnChildThreadSpec,
  type StartOAuthPairingInput,
  type StreamDeltaPayload,
  type ThreadAttachment,
  type ThreadComposerSelection,
  type ThreadEvent,
  type ThreadGetEventsResult,
  type ThreadGetMessageBlobResult,
  type ThreadGetMessagesResult,
  type ThreadInteraction,
  type ThreadMessage,
  type ThreadRateLimitState,
  type ThreadRecord,
  type ThreadResolutionState,
  type ThreadRpcContractMap,
  type ThreadSearchHit,
  type ThreadSnapshot,
  type ThreadStreamEvent,
  type ThreadSubscribeResult,
  type ThreadSummary,
  type ThreadToolCallRecord,
  type ThreadTurn,
  type ThreadViewState,
  type ToolExecution,
  type TrayActionPayload,
  type WorktreeInspection,
  type WorkspaceApprovalDecision,
  type WorkspaceAuthorityPolicy,
  type WorkspaceConnection,
  type WorkspaceEnabledAppsEvent,
  type WorkspaceEnvironment,
  type WorkspaceRepository,
  type WorkspaceRepositoryWithCheckout,
  type WorkspaceRouteTarget,
  type WorkspaceStreamEvent,
  type WorkspaceSubscribeResult,
  type WorkspaceSummary,
  type WorkspaceSyncStateEvent,
} from "../types.ts";

export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_TURN = 8;
export const ALLOWED_ATTACHMENT_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "application/pdf",
  "text/plain",
  "text/markdown",
  "text/csv",
  "application/json",
]);

const EXTENSION_MIME_MAP: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".csv": "text/csv",
  ".json": "application/json",
};

export function inferAttachmentMimeType(
  name: string,
  mimeType?: string | null,
): string {
  const normalized = (mimeType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (normalized && ALLOWED_ATTACHMENT_MIME_TYPES.has(normalized)) {
    return normalized;
  }
  const lowerName = name.toLowerCase();
  const dotIdx = lowerName.lastIndexOf(".");
  if (dotIdx >= 0) {
    const ext = lowerName.slice(dotIdx);
    const mapped = EXTENSION_MIME_MAP[ext];
    if (mapped) return mapped;
  }
  return normalized;
}

export function draftOptimisticKey(workspaceId: string): string {
  return `__draft__:${workspaceId}`;
}

export function isUncertainDeliveryError(err: unknown): boolean {
  const code =
    err && typeof err === "object" && "code" in err
      ? String((err as { code?: unknown }).code ?? "")
      : "";
  const msg = formatIpcError(err, "");
  if (
    /^(POLICY_DENIED|ESCALATION_CONFIRMATION_REQUIRED|UNSUPPORTED_PROFILE|INVALID_ARGUMENT|INVALID_ATTACHMENT|PRINCIPAL_MISMATCH|WORKSPACE_REVOKED|RATE_LIMITED|UNAUTHENTICATED|BINARY_MISSING)$/.test(
      code,
    ) ||
    /\b(POLICY_DENIED|ESCALATION_CONFIRMATION_REQUIRED|UNSUPPORTED_PROFILE|INVALID_ARGUMENT|INVALID_ATTACHMENT|PRINCIPAL_MISMATCH|WORKSPACE_REVOKED|RATE_LIMITED|UNAUTHENTICATED|BINARY_MISSING)\b/i.test(
      msg,
    )
  ) {
    return false;
  }
  return /timeout|timed out|sidecar|restarting|exited|broken pipe|eof|channel closed|connection closed|unavailable|ECONN/i.test(
    msg,
  );
}

export function isAttentionThread(thread: ThreadSummary): boolean {
  if (thread.archivedAt) return false;
  return (
    thread.status === "waiting_interaction" ||
    thread.pendingInteractionCount > 0 ||
    thread.status === "failed" ||
    thread.status === "unknown_outcome" ||
    thread.unreadCount > 0
  );
}

export function getTotalAttentionCount(
  state: Pick<
    CockpitState,
    "threadsById" | "interactionsByThread" | "approvalsByWorkspaceId" | "approvals"
  >,
): number {
  const pendingApprovalKeys = new Set<string>();
  for (const list of Object.values(state.approvalsByWorkspaceId)) {
    for (const item of list) {
      if (isPendingApprovalStatus(item.approval.status)) {
        pendingApprovalKeys.add(`${item.workspaceId}:${item.approval.id}`);
      }
    }
  }
  for (const item of state.approvals) {
    if (isPendingApprovalStatus(item.approval.status)) {
      pendingApprovalKeys.add(`${item.workspaceId}:${item.approval.id}`);
    }
  }

  let attentionThreads = 0;
  for (const thread of Object.values(state.threadsById)) {
    if (!isAttentionThread(thread)) continue;

    const hasIndependentAttention =
      thread.unreadCount > 0 ||
      thread.status === "failed" ||
      thread.status === "unknown_outcome";
    if (hasIndependentAttention) {
      attentionThreads += 1;
      continue;
    }

    const pendingIx = (state.interactionsByThread[thread.id] ?? []).filter(
      (ix) => ix.status === "pending",
    );
    const coveredSolelyByCountedApprovals =
      pendingIx.length > 0 &&
      pendingIx.every((ix) => {
        if (ix.kind !== "workspace_approval_link") return false;
        const payload = ix.payload ?? {};
        const wsId =
          typeof payload["workspaceId"] === "string" &&
          payload["workspaceId"].trim()
            ? payload["workspaceId"]
            : thread.workspaceConnectionId;
        const approvalId =
          typeof payload["approvalId"] === "string"
            ? payload["approvalId"]
            : "";
        return (
          approvalId !== "" &&
          pendingApprovalKeys.has(`${wsId}:${approvalId}`)
        );
      });

    if (!coveredSolelyByCountedApprovals) {
      attentionThreads += 1;
    }
  }

  return pendingApprovalKeys.size + attentionThreads;
}

export {
  type AutomationCommandSpec,
  type AutomationScheduleCommandSource,
};

export function deriveAutomationCommandSpecs(
  schedule: ScheduledJob | AutomationScheduleCommandSource,
  providerOverrides: ProviderOverridesMap = {},
): AutomationCommandSpec[] {
  return sharedDeriveAutomationCommandSpecs(
    schedule as unknown as AutomationScheduleCommandSource,
    providerOverrides,
  );
}

export interface StreamingDeltaState {
  readonly turnId: string;
  readonly messageId: string;
  readonly answerText: string;
  readonly reasoningText: string;
}

export interface ChannelSubState {
  readonly subscriptionId: string;
  readonly afterSeq: number;
  readonly epoch?: number;
}

export interface WorkspaceSubState {
  readonly subscriptionId: string;
  readonly epoch: number;
}

export interface CockpitState {
  readonly workspacesById: Readonly<Record<string, WorkspaceSummary>>;
  readonly connectionsById: Readonly<Record<string, WorkspaceConnection>>;
  readonly workspaceOrder: readonly string[];
  readonly activeWorkspaceId: string | null;

  readonly providersById: Readonly<Record<string, DriverCapabilities>>;
  readonly providerOrder: readonly string[];
  readonly providerHealthById: Readonly<Record<string, DriverHealth>>;
  readonly providerCatalogs: Readonly<
    Record<string, ProviderModelDiscoveryEntry>
  >;
  readonly providerUsageById: Readonly<Record<string, ProviderUsageResult>>;
  readonly rateLimitByThread: Readonly<
    Record<string, ThreadRateLimitState | null>
  >;
  readonly principalMismatchByThread: Readonly<Record<string, string | null>>;

  readonly threadIdsByWorkspace: Readonly<Record<string, readonly string[]>>;
  readonly activeThreadIdByWorkspace: Readonly<Record<string, string | null>>;
  readonly threadsById: Readonly<Record<string, ThreadSummary>>;

  readonly messagesByThread: Readonly<Record<string, readonly ThreadMessage[]>>;
  readonly turnsByThread: Readonly<Record<string, readonly ThreadTurn[]>>;
  readonly streamingDeltaByThread: Readonly<
    Record<string, StreamingDeltaState | null>
  >;
  readonly interactionsByThread: Readonly<
    Record<string, readonly ThreadInteraction[]>
  >;
  readonly queuedInputsByThread: Readonly<
    Record<string, readonly QueuedInput[]>
  >;
  readonly recordsByThread: Readonly<Record<string, readonly ThreadRecord[]>>;
  readonly toolExecutionsByThread: Readonly<
    Record<string, readonly ToolExecution[]>
  >;
  readonly toolCallsByThread: Readonly<
    Record<string, readonly ThreadToolCallRecord[]>
  >;
  readonly providerSessionsByThread: Readonly<
    Record<string, readonly ProviderSession[]>
  >;
  readonly viewStateByThread: Readonly<Record<string, ThreadViewState>>;
  readonly draftRevisionByThread: Readonly<Record<string, number>>;
  readonly draftRevisionByKey: Readonly<Record<string, number>>;
  readonly composeModeByWorkspace: Readonly<
    Record<string, "draft" | "thread">
  >;
  readonly draftComposerByWorkspace: Readonly<
    Record<string, ComposeDraftState>
  >;
  readonly defaultsByWorkspace: Readonly<
    Record<string, RememberedComposerDefaults>
  >;
  readonly draftEscalationConfirmedById: Readonly<Record<string, boolean>>;
  readonly composerSelectionByThreadId: Readonly<
    Record<string, ThreadComposerSelection>
  >;
  readonly optimisticSendsByThread: Readonly<
    Record<string, readonly OptimisticUserMessage[]>
  >;
  readonly snapshotLoadedByThread: Readonly<Record<string, boolean>>;
  readonly hasMoreMessagesByThread: Readonly<Record<string, boolean>>;
  readonly oldestMessageSeqByThread: Readonly<Record<string, number | null>>;
  readonly lastSeqByThread: Readonly<Record<string, number>>;
  readonly unreadCutoffSeqByThread: Readonly<Record<string, number | null>>;
  readonly stagedAttachmentsByThread: Readonly<
    Record<string, readonly ThreadAttachment[]>
  >;

  readonly operationsByKey: Readonly<Record<string, OperationState>>;
  readonly activeInlineView: InlineView;
  readonly activeAppModuleByWorkspace: Readonly<Record<string, string>>;
  readonly activeAppRouteByWorkspace: Readonly<
    Record<string, WorkspaceRouteTarget>
  >;
  readonly enabledAppsByWorkspace: Readonly<Record<string, readonly string[]>>;
  readonly customModulesByWorkspace: Readonly<
    Record<string, readonly CustomModuleNavEntry[]>
  >;
  readonly oauthFlow: OAuthFlowState | null;
  readonly pendingAppRoute: PendingAppRoute | null;
  readonly contextRailOpenByThread: Readonly<Record<string, boolean>>;
  readonly channelSubByThread: Readonly<Record<string, ChannelSubState | null>>;
  readonly workspaceSubByWorkspace: Readonly<
    Record<string, WorkspaceSubState | null>
  >;

  readonly activeTurnsCount: number;
  readonly keepAwakeActive: boolean;
  readonly searchQuery: string;
  readonly searchResults: readonly ThreadSearchHit[];

  readonly approvals: readonly ApprovalWithWorkspace[];
  readonly approvalsByWorkspaceId: Readonly<
    Record<string, readonly ApprovalWithWorkspace[]>
  >;
  readonly automations: readonly ScheduledJobWithWorkspace[];
  readonly runs: readonly PairedRunSummary[];
  readonly sidebarGroupMode: SidebarGroupMode;
  readonly workspaceRepositories: readonly WorkspaceRepositoryWithCheckout[];
  readonly workspaceRepositoriesByWorkspace: Readonly<
    Record<string, readonly WorkspaceRepositoryWithCheckout[]>
  >;
  readonly workspaceEnvironments: readonly WorkspaceEnvironment[];
  readonly workspaceEnvironmentsByWorkspace: Readonly<
    Record<string, readonly WorkspaceEnvironment[]>
  >;
  readonly allWorkspaceEnvironments: readonly WorkspaceEnvironment[];
  readonly allWorkspaceEnvironmentsByWorkspace: Readonly<
    Record<string, readonly WorkspaceEnvironment[]>
  >;
  readonly projectDefaultEnvironments: readonly ProjectDefaultEnvironment[];
  readonly projectDefaultEnvironmentsByWorkspace: Readonly<
    Record<string, readonly ProjectDefaultEnvironment[]>
  >;
  readonly projectDefaultDismissals: readonly ProjectDefaultDismissal[];
  readonly projectDefaultDismissalsByWorkspace: Readonly<
    Record<string, readonly ProjectDefaultDismissal[]>
  >;
  readonly grantedFolders: readonly string[];
  readonly grantedFoldersByWorkspace: Readonly<
    Record<string, readonly string[]>
  >;
  readonly childThreadsByParent: Readonly<
    Record<string, readonly ThreadSummary[]>
  >;
  readonly ghProbeResult: GhProbeResult | null;
  readonly githubAppStatus: DesktopGitHubStatusResult | null;
  readonly githubAppStatusByWorkspace: Readonly<
    Record<string, DesktopGitHubStatusResult | null>
  >;
  readonly githubPrsByThreadRepo: Readonly<
    Record<string, readonly DesktopGitHubPrBadge[]>
  >;
  readonly cliProbes: readonly CliProbeResult[];
  readonly providerOverrides: ProviderOverridesMap;
  readonly byokCredentials: readonly ByokCredentialStatus[];
  readonly gitStatusByThread: Readonly<Record<string, GitStatusResult | null>>;
  readonly gitDiffByThread: Readonly<Record<string, GitDiffResult | null>>;
  readonly deviceGrants: readonly DeviceExecutionGrant[];
  readonly automationAuthByScheduleId: Readonly<
    Record<string, ScheduleDeviceAuthEvaluation>
  >;
  readonly localStatus: LocalModeStatus | null;
  readonly sidecarStatus: SidecarStatusEvent | null;
  readonly notificationPrefs: NotificationPrefs | null;
  readonly keepRunningInTray: boolean;
  readonly toast: string | null;
}

export interface CockpitTransport {
  isTauri(): boolean;
  threadRpc<T, E = ThreadStreamEvent>(
    method: string,
    params?: Record<string, unknown>,
    onEvent?: (ev: E) => void,
    options?: ThreadRpcOptions,
  ): Promise<T>;
  listWorkspaces(): Promise<WorkspaceSummary[]>;
  pairWorkspace(input: PairWorkspaceInput): Promise<WorkspaceSummary>;
  unpairWorkspace(workspaceId: string): Promise<void>;
  openWorkspaceWindow(
    workspaceId: string,
    route?: WorkspaceRouteTarget,
  ): Promise<void>;
  openLocalWorkspaceWindow(route?: WorkspaceRouteTarget): Promise<void>;
  setInlineWorkspaceView?: (input: SetInlineWorkspaceViewInput) => Promise<void>;
  reloadInlineWorkspaceView?: (workspaceId: string) => Promise<void>;
  startOAuthPairing?: (
    input: StartOAuthPairingInput,
  ) => Promise<OAuthPairingStartResult>;
  cancelOAuthPairing?: (flowId?: string) => Promise<boolean | void>;
  openExternalUrl(url: string): Promise<void>;
  listGrantedFolders(workspaceId?: string, memberId?: string): Promise<string[]>;
  listScopedGrantedFolders?: () => Promise<ScopedGrantedFolder[]>;
  addGrantedFolder(
    folderPath: string,
    workspaceId?: string,
    memberId?: string,
  ): Promise<string[]>;
  removeGrantedFolder(
    folderPath: string,
    workspaceId?: string,
    memberId?: string,
  ): Promise<string[]>;
  probeClis(): Promise<CliProbeResult[]>;
  setProviderOverrides(
    overrides: ProviderOverridesMap,
  ): Promise<ProviderOverridesMap>;
  listApprovals(workspaceId?: string): Promise<ApprovalWithWorkspace[]>;
  resolveApproval(params: {
    readonly workspaceId: string;
    readonly approvalId: string;
    readonly decision: WorkspaceApprovalDecision;
    readonly expectedVersion?: number;
    readonly note?: string;
  }): Promise<unknown>;
  listAutomations(workspaceId?: string): Promise<ScheduledJobWithWorkspace[]>;
  listRuns(workspaceId?: string): Promise<PairedRunSummary[]>;
  getLocalModeStatus(): Promise<LocalModeStatus>;
  startLocalMode(preferredPort?: number): Promise<LocalModeStatus>;
  stopLocalMode(): Promise<LocalModeStatus>;
  pickDirectory(): Promise<string | null>;
  getNotificationPrefs(): Promise<DesktopPrefsResponse>;
  setNotificationPrefs(
    prefs: NotificationPrefs,
    keepRunningInTray?: boolean,
  ): Promise<DesktopPrefsResponse>;
  setAttentionBadge(count: number): Promise<void>;
  listByokCredentials(): Promise<ByokCredentialStatus[]>;
  setByokCredential(
    providerId: ByokProviderId,
    apiKey: string,
  ): Promise<ByokCredentialStatus>;
  deleteByokCredential(providerId: ByokProviderId): Promise<void>;
  importLegacyKeychainSecrets?(): Promise<LegacyImportResult>;
  resetSecretStorageRecovery?(
    confirm: boolean,
  ): Promise<SecretStorageRecoveryResetResult>;
}

const defaultTransport: CockpitTransport = {
  isTauri: isTauriRuntime,
  threadRpc: (method, params, onEvent, options) =>
    desktopIpc.threadRpc(method, params, onEvent, options),
  listWorkspaces: () => desktopIpc.listWorkspaces(),
  pairWorkspace: (input) => desktopIpc.pairWorkspace(input),
  unpairWorkspace: (workspaceId) => desktopIpc.unpairWorkspace(workspaceId),
  openWorkspaceWindow: (workspaceId, route) =>
    desktopIpc.openWorkspaceWindow(workspaceId, route),
  openLocalWorkspaceWindow: (route) =>
    desktopIpc.openLocalWorkspaceWindow(route),
  setInlineWorkspaceView: (input) => desktopIpc.setInlineWorkspaceView(input),
  reloadInlineWorkspaceView: (workspaceId) =>
    desktopIpc.reloadInlineWorkspaceView(workspaceId),
  startOAuthPairing: (input) => desktopIpc.startOAuthPairing(input),
  cancelOAuthPairing: (flowId) => desktopIpc.cancelOAuthPairing(flowId),
  openExternalUrl: (url) => desktopIpc.openExternalUrl(url),
  listGrantedFolders: (workspaceId, memberId) =>
    desktopIpc.listGrantedFolders(workspaceId, memberId),
  listScopedGrantedFolders: () => desktopIpc.listScopedGrantedFolders(),
  addGrantedFolder: (folderPath, workspaceId, memberId) =>
    desktopIpc.addGrantedFolder(folderPath, workspaceId, memberId),
  removeGrantedFolder: (folderPath, workspaceId, memberId) =>
    desktopIpc.removeGrantedFolder(folderPath, workspaceId, memberId),
  probeClis: () => desktopIpc.probeClis(),
  setProviderOverrides: (overrides) =>
    desktopIpc.setProviderOverrides(overrides),
  listApprovals: (workspaceId) => desktopIpc.listApprovals(workspaceId),
  resolveApproval: (params) => desktopIpc.resolveApproval(params),
  listAutomations: (workspaceId) => desktopIpc.listAutomations(workspaceId),
  listRuns: (workspaceId) => desktopIpc.listRuns(workspaceId),
  getLocalModeStatus: () => desktopIpc.getLocalModeStatus(),
  startLocalMode: (preferredPort) => desktopIpc.startLocalMode(preferredPort),
  stopLocalMode: () => desktopIpc.stopLocalMode(),
  pickDirectory: () => desktopIpc.pickDirectory(),
  getNotificationPrefs: () => desktopIpc.getNotificationPrefs(),
  setNotificationPrefs: (prefs, keepRunningInTray) =>
    desktopIpc.setNotificationPrefs(prefs, keepRunningInTray),
  setAttentionBadge: (count) => desktopIpc.setAttentionBadge(count),
  listByokCredentials: () => desktopIpc.listByokCredentials(),
  setByokCredential: (providerId, apiKey) =>
    desktopIpc.setByokCredential(providerId, apiKey),
  deleteByokCredential: (providerId) =>
    desktopIpc.deleteByokCredential(providerId),
  importLegacyKeychainSecrets: () => desktopIpc.importLegacyKeychainSecrets(),
  resetSecretStorageRecovery: (confirm) =>
    desktopIpc.resetSecretStorageRecovery(confirm),
};

export interface CreateCockpitStoreOptions {
  readonly flushIntervalMs?: number;
  readonly draftDebounceMs?: number;
}

function createInitialState(): CockpitState {
  return {
    workspacesById: {},
    connectionsById: {},
    workspaceOrder: [],
    activeWorkspaceId: null,
    providersById: {},
    providerOrder: [],
    providerHealthById: {},
    providerCatalogs: {},
    providerUsageById: {},
    rateLimitByThread: {},
    principalMismatchByThread: {},
    threadIdsByWorkspace: {},
    activeThreadIdByWorkspace: {},
    threadsById: {},
    messagesByThread: {},
    turnsByThread: {},
    streamingDeltaByThread: {},
    interactionsByThread: {},
    queuedInputsByThread: {},
    recordsByThread: {},
    toolExecutionsByThread: {},
    toolCallsByThread: {},
    providerSessionsByThread: {},
    viewStateByThread: {},
    draftRevisionByThread: {},
    draftRevisionByKey: {},
    composeModeByWorkspace: {},
    draftComposerByWorkspace: {},
    defaultsByWorkspace: {},
    draftEscalationConfirmedById: {},
    composerSelectionByThreadId: {},
    optimisticSendsByThread: {},
    snapshotLoadedByThread: {},
    hasMoreMessagesByThread: {},
    oldestMessageSeqByThread: {},
    lastSeqByThread: {},
    unreadCutoffSeqByThread: {},
    stagedAttachmentsByThread: {},
    operationsByKey: {},
    activeInlineView: "threads",
    activeAppModuleByWorkspace: {},
    activeAppRouteByWorkspace: {},
    enabledAppsByWorkspace: {},
    customModulesByWorkspace: {},
    oauthFlow: null,
    pendingAppRoute: null,
    contextRailOpenByThread: {},
    channelSubByThread: {},
    workspaceSubByWorkspace: {},
    activeTurnsCount: 0,
    keepAwakeActive: false,
    searchQuery: "",
    searchResults: [],
    approvals: [],
    approvalsByWorkspaceId: {},
    automations: [],
    runs: [],
    sidebarGroupMode: "recent",
    workspaceRepositories: [],
    workspaceRepositoriesByWorkspace: {},
    workspaceEnvironments: [],
    workspaceEnvironmentsByWorkspace: {},
    allWorkspaceEnvironments: [],
    allWorkspaceEnvironmentsByWorkspace: {},
    projectDefaultEnvironments: [],
    projectDefaultEnvironmentsByWorkspace: {},
    projectDefaultDismissals: [],
    projectDefaultDismissalsByWorkspace: {},
    grantedFolders: [],
    grantedFoldersByWorkspace: {},
    childThreadsByParent: {},
    ghProbeResult: null,
    githubAppStatus: null,
    githubAppStatusByWorkspace: {},
    githubPrsByThreadRepo: {},
    cliProbes: [],
    providerOverrides: {},
    byokCredentials: [],
    gitStatusByThread: {},
    gitDiffByThread: {},
    deviceGrants: [],
    automationAuthByScheduleId: {},
    localStatus: null,
    sidecarStatus: null,
    notificationPrefs: null,
    keepRunningInTray: true,
    toast: null,
  };
}

function upsertById<T extends { readonly id: string }>(
  list: readonly T[],
  item: T,
): T[] {
  const idx = list.findIndex((existing) => existing.id === item.id);
  if (idx === -1) return [...list, item];
  const next = list.slice();
  next[idx] = item;
  return next;
}

function upsertMessage(
  list: readonly ThreadMessage[],
  msg: ThreadMessage,
): readonly ThreadMessage[] {
  const idx = list.findIndex((existing) => existing.id === msg.id);
  const next = idx === -1 ? [...list, msg] : list.map((m, i) => (i === idx ? msg : m));
  return next.sort((a, b) => a.seq - b.seq);
}

function upsertRecord(
  list: readonly ThreadRecord[],
  record: ThreadRecord,
): readonly ThreadRecord[] {
  const exists = list.some(
    (r) =>
      r.workspaceId === record.workspaceId &&
      r.module === record.module &&
      r.entity === record.entity &&
      r.recordId === record.recordId,
  );
  if (exists) {
    return list.map((r) =>
      r.workspaceId === record.workspaceId &&
      r.module === record.module &&
      r.entity === record.entity &&
      r.recordId === record.recordId
        ? record
        : r,
    );
  }
  return [...list, record];
}

function toolCallKey(tc: {
  readonly turnId: string | null;
  readonly toolCallId: string;
}): string {
  return `${tc.turnId ?? ""}::${tc.toolCallId}`;
}

function mergeToolCallRecord(
  existing: ThreadToolCallRecord,
  incoming: ThreadToolCallRecord,
): ThreadToolCallRecord {
  const hasIncomingInput =
    incoming.inputSummary && Object.keys(incoming.inputSummary).length > 0;
  return {
    ...existing,
    providerSessionId: incoming.providerSessionId ?? existing.providerSessionId,
    toolName: incoming.toolName || existing.toolName,
    canonicalAction: incoming.canonicalAction ?? existing.canonicalAction,
    riskTier: incoming.riskTier ?? existing.riskTier,
    inputSummary: hasIncomingInput ? incoming.inputSummary : existing.inputSummary,
    status: incoming.status,
    ...(incoming.output !== undefined
      ? { output: incoming.output }
      : existing.output !== undefined
        ? { output: existing.output }
        : {}),
    ...(incoming.outputBlobPath !== undefined
      ? { outputBlobPath: incoming.outputBlobPath }
      : existing.outputBlobPath !== undefined
        ? { outputBlobPath: existing.outputBlobPath }
        : {}),
    ...(incoming.outputByteLen !== undefined
      ? { outputByteLen: incoming.outputByteLen }
      : existing.outputByteLen !== undefined
        ? { outputByteLen: existing.outputByteLen }
        : {}),
    ...(incoming.outputTruncated !== undefined
      ? { outputTruncated: incoming.outputTruncated }
      : existing.outputTruncated !== undefined
        ? { outputTruncated: existing.outputTruncated }
        : {}),
    ...(incoming.error !== undefined
      ? { error: incoming.error }
      : existing.error !== undefined
        ? { error: existing.error }
        : {}),
    seq: incoming.seq,
    updatedAt: incoming.updatedAt,
  };
}

function upsertToolCall(
  list: readonly ThreadToolCallRecord[],
  tc: ThreadToolCallRecord,
): readonly ThreadToolCallRecord[] {
  const key = toolCallKey(tc);
  const idx = list.findIndex((existing) => toolCallKey(existing) === key);
  const next =
    idx === -1
      ? [...list, tc]
      : list.map((existing, i) =>
          i === idx ? mergeToolCallRecord(existing, tc) : existing,
        );
  return next.sort((a, b) => a.seq - b.seq);
}

function mergeMessages(
  existing: readonly ThreadMessage[],
  incoming: readonly ThreadMessage[],
): readonly ThreadMessage[] {
  const byId = new Map<string, ThreadMessage>();
  for (const m of existing) byId.set(m.id, m);
  for (const m of incoming) byId.set(m.id, m);
  return Array.from(byId.values()).sort((a, b) => a.seq - b.seq);
}

function mergeToolCalls(
  existing: readonly ThreadToolCallRecord[],
  incoming: readonly ThreadToolCallRecord[],
): readonly ThreadToolCallRecord[] {
  const byKey = new Map<string, ThreadToolCallRecord>();
  for (const tc of existing) byKey.set(toolCallKey(tc), tc);
  for (const tc of incoming) {
    const key = toolCallKey(tc);
    const prev = byKey.get(key);
    byKey.set(key, prev ? mergeToolCallRecord(prev, tc) : tc);
  }
  return Array.from(byKey.values()).sort((a, b) => a.seq - b.seq);
}

const ATTENTION_EVENT_KIND_SET = new Set<string>(ATTENTION_EVENT_KINDS);

function sortThreads(threads: readonly ThreadSummary[]): string[] {
  return [...threads]
    .filter((t) => !t.archivedAt)
    .sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return b.updatedAt.localeCompare(a.updatedAt);
    })
    .map((t) => t.id);
}

function unwrapStreamEvent(raw: ThreadStreamEvent | Record<string, unknown>): {
  kind: "stream_delta" | "thread_event" | "subscription_reset";
  threadId?: string;
  subscriptionId?: string;
  payload?: unknown;
  reason?: string;
  generation?: number;
} {
  if ("type" in raw && typeof raw.type === "string") {
    if (raw.type === "subscription_reset") {
      const r = raw as Extract<ThreadStreamEvent, { type: "subscription_reset" }>;
      return {
        kind: "subscription_reset",
        reason: r.reason,
        ...(r.threadId !== undefined ? { threadId: r.threadId } : {}),
        ...(r.subscriptionId !== undefined
          ? { subscriptionId: r.subscriptionId }
          : {}),
        ...(r.generation !== undefined ? { generation: r.generation } : {}),
      };
    }
    const r = raw as Exclude<ThreadStreamEvent, { type: "subscription_reset" }>;
    return {
      kind: r.type,
      payload: r.payload,
      ...(r.threadId !== undefined ? { threadId: r.threadId } : {}),
      ...(r.subscriptionId !== undefined
        ? { subscriptionId: r.subscriptionId }
        : {}),
    };
  }
  const legacy = raw as { event?: string; payload?: unknown };
  return {
    kind:
      legacy.event === "stream_delta" || legacy.event === "thread_event"
        ? legacy.event
        : "thread_event",
    payload: legacy.payload,
  };
}

function extractErrorInfo(err: unknown): {
  message: string;
  errorCode: string | null;
} {
  const message = formatIpcError(err, String(err));
  let errorCode: string | null = null;
  if (err && typeof err === "object" && "code" in err) {
    const rawCode = (err as { code?: unknown }).code;
    if (typeof rawCode === "string" && rawCode.trim()) {
      errorCode = rawCode.trim();
    }
  }
  if (!errorCode) {
    const bracketed = /^\[([A-Z0-9_]+)\]\s*/.exec(message);
    if (bracketed?.[1]) {
      errorCode = bracketed[1];
    }
  }
  if (!errorCode) {
    const prefixed = /^([A-Z][A-Z0-9_]+):\s+/.exec(message);
    if (prefixed?.[1]) {
      errorCode = prefixed[1];
    }
  }
  if (
    !errorCode &&
    (message.includes("PRINCIPAL_MISMATCH") ||
      message.includes("different workspace principal"))
  ) {
    errorCode = "PRINCIPAL_MISMATCH";
  }
  return { message, errorCode };
}

export function selectInitialActiveWorkspaceId(params: {
  readonly prevActiveWorkspaceId: string | null;
  readonly orderedIds: readonly string[];
  readonly connectionsById: Readonly<Record<string, WorkspaceConnection>>;
  readonly workspacesById: Readonly<Record<string, WorkspaceSummary>>;
  readonly localStatus: LocalModeStatus | null;
}): string {
  const {
    prevActiveWorkspaceId,
    orderedIds,
    connectionsById,
    workspacesById,
    localStatus,
  } = params;
  const isRevoked = (id: string) => connectionsById[id]?.status === "revoked";
  const hasPairedRecords = Object.keys(workspacesById).length > 0;
  const hasActivePairing = (id: string) =>
    id === "local" ||
    Boolean(workspacesById[id]) ||
    (!hasPairedRecords && connectionsById[id]?.status === "connected");
  if (
    prevActiveWorkspaceId &&
    orderedIds.includes(prevActiveWorkspaceId) &&
    !isRevoked(prevActiveWorkspaceId) &&
    hasActivePairing(prevActiveWorkspaceId)
  ) {
    return prevActiveWorkspaceId;
  }
  const localRunning = Boolean(
    localStatus?.nodeRunning && localStatus?.localOrigin,
  );
  const firstConnected = orderedIds.find((id) => {
    if (isRevoked(id) || !hasActivePairing(id)) return false;
    if (id === "local") {
      return localRunning || connectionsById[id]?.status === "connected";
    }
    return (
      connectionsById[id]?.status === "connected" ||
      workspacesById[id]?.connected === true
    );
  });
  if (firstConnected) return firstConnected;
  const firstPaired = orderedIds.find(
    (id) => id !== "local" && !isRevoked(id) && hasActivePairing(id),
  );
  if (firstPaired) return firstPaired;
  if (orderedIds.includes("local") && !isRevoked("local")) {
    return "local";
  }
  const firstNonRevoked = orderedIds.find((id) => !isRevoked(id));
  return firstNonRevoked ?? "local";
}

export function requiresDirectHumanConfirmation(
  approval: ApprovalWithWorkspace["approval"],
): boolean {
  const extra = approval as ApprovalWithWorkspace["approval"] & {
    readonly requireFourEyes?: unknown;
    readonly requiredApproverRole?: unknown;
    readonly humanConfirmationRequired?: unknown;
  };
  return (
    approval.externalSend === true ||
    extra.requireFourEyes === true ||
    extra.requiredApproverRole === "owner_only" ||
    extra.humanConfirmationRequired === true
  );
}

export function isHumanOnlyApprovalError(err: unknown): boolean {
  const { message, errorCode } = extractErrorInfo(err);
  const isForbidden =
    errorCode === "FORBIDDEN" || /\b403\b|\[?FORBIDDEN\]?/i.test(message);
  if (!isForbidden) return false;
  return /personal\s*ai|direct human confirmation|human confirmation|human[- ]only|browser or cli|four[- ]eyes|owner[-_ ]only|only workspace owners/i.test(
    message,
  );
}

export function createCockpitStore(
  transport: CockpitTransport = defaultTransport,
  options: CreateCockpitStoreOptions = {},
) {
  const flushIntervalMs = options.flushIntervalMs ?? 150;
  const draftDebounceMs = options.draftDebounceMs ?? 250;
  let state: CockpitState = createInitialState();
  const listeners = new Set<() => void>();

  // Internal streaming delta buffer flushed at most once every 150ms.
  const pendingDeltas = new Map<string, StreamingDeltaState>();
  const pendingDraftTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const pendingDraftValues = new Map<string, string>();
  const pendingScrollTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const pendingScrollValues = new Map<string, number>();
  const pendingEnabledAppsTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  let searchRequestSeq = 0;
  let operationalListRequestSeq = 0;
  let connectionsRequestSeq = 0;
  let workspaceSwitchSeq = 0;
  let threadSelectSeq = 0;
  let oauthGeneration = 0;
  let oauthStartInFlight = false;
  const enabledAppsSeqByWorkspace = new Map<string, number>();
  const attemptedEnabledAppsWhenConnected = new Set<string>();
  const pendingRecoveryRetry = new Set<string>();
  const subEpochByThread = new Map<string, number>();
  const channelHandlesByThread = new Map<string, TauriChannelHandle>();
  const subEpochByWorkspace = new Map<string, number>();
  const channelHandlesByWorkspace = new Map<string, TauriChannelHandle>();
  const revocationSeqByThread = new Map<string, number>();
  const revocationSeqByWorkspace = new Map<string, number>();
  const pendingDraftComposerTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  const draftLoadSeqByWorkspace = new Map<string, number>();
  let globalRevocationSeq = 0;
  let nextCatalogSeq = 0;
  let appliedAllCatalogSeq = 0;
  const appliedCatalogSeqByProvider = new Map<string, number>();

  const canApplyProviderCatalog = (pid: string, reqSeq: number): boolean =>
    reqSeq >= appliedAllCatalogSeq &&
    reqSeq >= (appliedCatalogSeqByProvider.get(pid) ?? 0);

  const markCatalogApplied = (
    providerId: string | undefined,
    reqSeq: number,
  ) => {
    if (providerId) {
      appliedCatalogSeqByProvider.set(
        providerId,
        Math.max(appliedCatalogSeqByProvider.get(providerId) ?? 0, reqSeq),
      );
    } else {
      appliedAllCatalogSeq = Math.max(appliedAllCatalogSeq, reqSeq);
    }
  };
  let clientRequestCounter = 0;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let toastTimer: ReturnType<typeof setTimeout> | null = null;

  const getThreadRevocationToken = (threadId: string, wsId?: string): string => {
    const resolvedWs =
      wsId ?? state.threadsById[threadId]?.workspaceConnectionId ?? "";
    return `${globalRevocationSeq}:${revocationSeqByThread.get(threadId) ?? 0}:${
      resolvedWs ? (revocationSeqByWorkspace.get(resolvedWs) ?? 0) : 0
    }`;
  };

  const isThreadRevokedSince = (
    threadId: string,
    tokenAtStart: string,
    wsId?: string,
  ): boolean =>
    Boolean(state.principalMismatchByThread[threadId]) ||
    getThreadRevocationToken(threadId, wsId) !== tokenAtStart;

  const getWorkspaceRevocationToken = (wsId: string): string =>
    `${globalRevocationSeq}:${revocationSeqByWorkspace.get(wsId) ?? 0}`;

  const githubRequestSeqByWorkspace = new Map<string, number>();
  const bumpGitHubRequestSeq = (wsId: string): number => {
    const next = (githubRequestSeqByWorkspace.get(wsId) ?? 0) + 1;
    githubRequestSeqByWorkspace.set(wsId, next);
    return next;
  };

  const isWorkspaceRevokedSince = (
    wsId: string,
    tokenAtStart: string,
  ): boolean => getWorkspaceRevocationToken(wsId) !== tokenAtStart;

  const makeClientRequestId = (): string => {
    if (typeof globalThis.crypto?.randomUUID === "function") {
      return globalThis.crypto.randomUUID();
    }
    clientRequestCounter += 1;
    return `req-${Date.now()}-${clientRequestCounter}`;
  };

  const isThreadSelectable = (
    s: Pick<
      CockpitState,
      "threadsById" | "stagedAttachmentsByThread" | "viewStateByThread"
    >,
    id: string,
  ): boolean => {
    const t = s.threadsById[id];
    if (!t || t.archivedAt) return false;
    return !isHiddenLegacyEmptyThread(t, {
      hasStagedAttachments: (s.stagedAttachmentsByThread[id]?.length ?? 0) > 0,
      hasDraftText: Boolean(s.viewStateByThread[id]?.draftText?.trim()),
    });
  };

  const findFirstVisibleThreadId = (
    s: Pick<
      CockpitState,
      "threadsById" | "stagedAttachmentsByThread" | "viewStateByThread"
    >,
    ids: readonly string[],
  ): string | null => {
    for (const id of ids) {
      if (isThreadSelectable(s, id)) return id;
    }
    return null;
  };

  const getFirstHealthyProviderId = (s: CockpitState): string | null => {
    const healthy = s.providerOrder.find(
      (id) => s.providerHealthById[id]?.available !== false,
    );
    return healthy ?? s.providerOrder[0] ?? null;
  };

  const clampDefaultApprovalMode = (
    envKind: EnvironmentKind,
    mode?: LocalApprovalMode | null,
    autoAcceptEditsOptIn = false,
  ): "standard" | "accept-edits" => {
    if (envKind === "workspace-only") return "standard";
    if (mode === "accept-edits") return "accept-edits";
    if (mode === "full-access") {
      return autoAcceptEditsOptIn ? "accept-edits" : "standard";
    }
    return "standard";
  };

  const buildDefaultComposeDraft = (
    wsId: string,
    s: CockpitState,
  ): ComposeDraftState => {
    const existing = s.draftComposerByWorkspace[wsId];
    if (existing) return existing;
    const defaults = s.defaultsByWorkspace[wsId];
    return {
      workspaceConnectionId: wsId,
      draftId: `draft-${makeClientRequestId()}`,
      text: "",
      attachments: [],
      providerId: defaults?.providerId ?? getFirstHealthyProviderId(s),
      model: defaults?.model ?? null,
      effort: defaults?.effort ?? null,
      environmentKind: "workspace-only",
      folderPath: null,
      useWorktree: false,
      localApprovalMode: "standard",
      environmentSelection: null,
      linkedRecords: null,
      fromProjectDefault: false,
      updatedAt: new Date().toISOString(),
    };
  };

  const getActiveWorkspaceScope = (
    workspaceIdOverride?: string,
  ): {
    readonly workspaceId: string | undefined;
    readonly memberId: string | undefined;
  } => {
    const wsId =
      workspaceIdOverride ?? state.activeWorkspaceId ?? undefined;
    const rawMemberId = wsId
      ? state.connectionsById[wsId]?.memberId
      : undefined;
    const memberId =
      typeof rawMemberId === "string" && rawMemberId.trim().length > 0
        ? rawMemberId.trim()
        : undefined;
    return { workspaceId: wsId, memberId };
  };

  const loadWorkspaceDraftAndDefaults = async (
    workspaceConnectionId: string,
  ): Promise<void> => {
    if (!transport.isTauri() || !workspaceConnectionId) return;
    const wsRevToken = getWorkspaceRevocationToken(workspaceConnectionId);
    const loadSeq = (draftLoadSeqByWorkspace.get(workspaceConnectionId) ?? 0) + 1;
    draftLoadSeqByWorkspace.set(workspaceConnectionId, loadSeq);
    const draftKey = `__draft__:${workspaceConnectionId}`;
    const revAtStart = state.draftRevisionByKey[draftKey] ?? 0;

    const [defaultsSettled, draftSettled] = await Promise.allSettled([
      transport.threadRpc<{ readonly defaults: RememberedComposerDefaults }>(
        "defaults.get",
        { workspaceConnectionId },
      ),
      transport.threadRpc<{ readonly draft: ComposeDraftState | null }>(
        "draft.get",
        { workspaceConnectionId },
      ),
    ]);

    if (
      draftLoadSeqByWorkspace.get(workspaceConnectionId) !== loadSeq ||
      isWorkspaceRevokedSince(workspaceConnectionId, wsRevToken)
    ) {
      return;
    }

    const rawDefaults =
      defaultsSettled.status === "fulfilled"
        ? (defaultsSettled.value?.defaults ?? null)
        : null;
    const rawDraft =
      draftSettled.status === "fulfilled"
        ? (draftSettled.value?.draft ?? null)
        : null;

    if (!rawDefaults && !rawDraft) return;

    setState((prev) => {
      let nextDefaultsByWs = prev.defaultsByWorkspace;
      if (rawDefaults) {
        const clampedMode = clampDefaultApprovalMode(
          rawDefaults.environmentKind,
          rawDefaults.localApprovalMode,
          Boolean(rawDefaults.autoAcceptEditsOptIn),
        );
        const sanitizedDefaults: RememberedComposerDefaults = {
          ...rawDefaults,
          localApprovalMode: clampedMode,
        };
        nextDefaultsByWs = {
          ...prev.defaultsByWorkspace,
          [workspaceConnectionId]: sanitizedDefaults,
        };
      }

      const activeOptIn = Boolean(
        nextDefaultsByWs[workspaceConnectionId]?.autoAcceptEditsOptIn,
      );
      const noLocalDraftEdits =
        (prev.draftRevisionByKey[draftKey] ?? 0) === revAtStart;
      let nextDraftByWs = prev.draftComposerByWorkspace;
      if (noLocalDraftEdits) {
        if (rawDraft) {
          nextDraftByWs = {
            ...prev.draftComposerByWorkspace,
            [workspaceConnectionId]: {
              ...rawDraft,
              localApprovalMode: clampDefaultApprovalMode(
                rawDraft.environmentKind,
                rawDraft.localApprovalMode,
                activeOptIn,
              ),
            },
          };
        } else if (rawDefaults && !prev.draftComposerByWorkspace[workspaceConnectionId]) {
          const base = buildDefaultComposeDraft(workspaceConnectionId, {
            ...prev,
            defaultsByWorkspace: nextDefaultsByWs,
          });
          nextDraftByWs = {
            ...prev.draftComposerByWorkspace,
            [workspaceConnectionId]: {
              ...base,
              providerId: rawDefaults.providerId ?? base.providerId,
              model: rawDefaults.model ?? null,
              effort: rawDefaults.effort ?? null,
              environmentKind: "workspace-only",
              folderPath: null,
              useWorktree: false,
              localApprovalMode: "standard",
              environmentSelection: null,
            },
          };
        }
      }

      return {
        ...prev,
        defaultsByWorkspace: nextDefaultsByWs,
        draftComposerByWorkspace: nextDraftByWs,
      };
    });
  };

  const disposeThreadChannel = (threadId: string) => {
    const handle = channelHandlesByThread.get(threadId);
    if (handle) {
      channelHandlesByThread.delete(threadId);
      handle.dispose();
    }
  };

  const disposeWorkspaceChannel = (wsId: string) => {
    const handle = channelHandlesByWorkspace.get(wsId);
    if (handle) {
      channelHandlesByWorkspace.delete(wsId);
      handle.dispose();
    }
  };

  const disposeAllChannelsAndBumpEpochs = () => {
    globalRevocationSeq += 1;
    for (const [tid, handle] of channelHandlesByThread.entries()) {
      channelHandlesByThread.delete(tid);
      handle.dispose();
      subEpochByThread.set(tid, (subEpochByThread.get(tid) ?? 0) + 1);
      revocationSeqByThread.set(tid, (revocationSeqByThread.get(tid) ?? 0) + 1);
    }
    for (const tid of Object.keys(state.channelSubByThread)) {
      subEpochByThread.set(tid, (subEpochByThread.get(tid) ?? 0) + 1);
      revocationSeqByThread.set(tid, (revocationSeqByThread.get(tid) ?? 0) + 1);
    }
    for (const [wsId, handle] of channelHandlesByWorkspace.entries()) {
      channelHandlesByWorkspace.delete(wsId);
      handle.dispose();
      subEpochByWorkspace.set(wsId, (subEpochByWorkspace.get(wsId) ?? 0) + 1);
      revocationSeqByWorkspace.set(
        wsId,
        (revocationSeqByWorkspace.get(wsId) ?? 0) + 1,
      );
    }
    for (const wsId of Object.keys(state.workspaceSubByWorkspace)) {
      subEpochByWorkspace.set(wsId, (subEpochByWorkspace.get(wsId) ?? 0) + 1);
      revocationSeqByWorkspace.set(
        wsId,
        (revocationSeqByWorkspace.get(wsId) ?? 0) + 1,
      );
    }
    workspaceSwitchSeq += 1;
    threadSelectSeq += 1;
    searchRequestSeq += 1;
    operationalListRequestSeq += 1;
    connectionsRequestSeq += 1;
  };

  const omitKeys = <V>(
    rec: Readonly<Record<string, V>>,
    keys: ReadonlySet<string>,
  ): Record<string, V> => {
    const out: Record<string, V> = {};
    for (const [k, v] of Object.entries(rec)) {
      if (!keys.has(k)) {
        out[k] = v;
      }
    }
    return out;
  };

  const omitThreadPrefixedKeys = <V>(
    rec: Readonly<Record<string, V>>,
    threadIds: ReadonlySet<string>,
  ): Record<string, V> => {
    const out: Record<string, V> = {};
    for (const [k, v] of Object.entries(rec)) {
      const sepIdx = k.indexOf(":");
      const baseTid = sepIdx === -1 ? k : k.slice(0, sepIdx);
      if (!threadIds.has(k) && !threadIds.has(baseTid)) {
        out[k] = v;
      }
    }
    return out;
  };

  const revokePrincipalAccess = (opts: {
    readonly threadIds?: readonly string[];
    readonly workspaceId?: string;
    readonly mismatchMessage?: string;
    readonly removeWorkspaceThreads?: boolean;
  }) => {
    const affectedThreadIds = new Set<string>(opts.threadIds ?? []);
    if (opts.workspaceId) {
      for (const tid of state.threadIdsByWorkspace[opts.workspaceId] ?? []) {
        affectedThreadIds.add(tid);
      }
      for (const t of Object.values(state.threadsById)) {
        if (t.workspaceConnectionId === opts.workspaceId) {
          affectedThreadIds.add(t.id);
        }
      }
    }
    const clearAll = !opts.workspaceId && affectedThreadIds.size === 0;

    if (clearAll) {
      disposeAllChannelsAndBumpEpochs();
      if (flushTimer !== null) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      pendingDeltas.clear();
      for (const timer of pendingDraftTimers.values()) clearTimeout(timer);
      pendingDraftTimers.clear();
      pendingDraftValues.clear();
      for (const timer of pendingDraftComposerTimers.values()) {
        clearTimeout(timer);
      }
      pendingDraftComposerTimers.clear();
      draftLoadSeqByWorkspace.clear();
      for (const timer of pendingScrollTimers.values()) clearTimeout(timer);
      pendingScrollTimers.clear();
      pendingScrollValues.clear();
    } else {
      if (opts.workspaceId) {
        disposeWorkspaceChannel(opts.workspaceId);
        subEpochByWorkspace.set(
          opts.workspaceId,
          (subEpochByWorkspace.get(opts.workspaceId) ?? 0) + 1,
        );
        revocationSeqByWorkspace.set(
          opts.workspaceId,
          (revocationSeqByWorkspace.get(opts.workspaceId) ?? 0) + 1,
        );
        const dtc = pendingDraftComposerTimers.get(opts.workspaceId);
        if (dtc !== undefined) {
          clearTimeout(dtc);
          pendingDraftComposerTimers.delete(opts.workspaceId);
        }
        draftLoadSeqByWorkspace.set(
          opts.workspaceId,
          (draftLoadSeqByWorkspace.get(opts.workspaceId) ?? 0) + 1,
        );
        if (state.activeWorkspaceId === opts.workspaceId) {
          workspaceSwitchSeq += 1;
          operationalListRequestSeq += 1;
        }
      }
      for (const tid of affectedThreadIds) {
        disposeThreadChannel(tid);
        subEpochByThread.set(tid, (subEpochByThread.get(tid) ?? 0) + 1);
        revocationSeqByThread.set(
          tid,
          (revocationSeqByThread.get(tid) ?? 0) + 1,
        );
        pendingDeltas.delete(tid);
        const dt = pendingDraftTimers.get(tid);
        if (dt !== undefined) {
          clearTimeout(dt);
          pendingDraftTimers.delete(tid);
        }
        pendingDraftValues.delete(tid);
        const st = pendingScrollTimers.get(tid);
        if (st !== undefined) {
          clearTimeout(st);
          pendingScrollTimers.delete(tid);
        }
        pendingScrollValues.delete(tid);
        if (
          opts.workspaceId &&
          state.activeThreadIdByWorkspace[opts.workspaceId] === tid
        ) {
          threadSelectSeq += 1;
        }
      }
      searchRequestSeq += 1;
      connectionsRequestSeq += 1;
    }

    setState((prev) => {
      const nextMismatch = { ...prev.principalMismatchByThread };
      if (opts.mismatchMessage) {
        for (const tid of affectedThreadIds) {
          nextMismatch[tid] = opts.mismatchMessage;
        }
      }

      let nextThreadsById = prev.threadsById;
      let nextThreadIdsByWorkspace = prev.threadIdsByWorkspace;
      let nextActiveThreadIdByWorkspace = prev.activeThreadIdByWorkspace;
      if (opts.removeWorkspaceThreads && opts.workspaceId) {
        const wsId = opts.workspaceId;
        const filteredThreads: Record<string, ThreadSummary> = {};
        for (const [id, t] of Object.entries(prev.threadsById)) {
          if (t.workspaceConnectionId !== wsId) {
            filteredThreads[id] = t;
          }
        }
        nextThreadsById = filteredThreads;
        const nextWsMap = { ...prev.threadIdsByWorkspace };
        delete nextWsMap[wsId];
        nextThreadIdsByWorkspace = nextWsMap;
        const nextActiveMap = { ...prev.activeThreadIdByWorkspace };
        delete nextActiveMap[wsId];
        nextActiveThreadIdByWorkspace = nextActiveMap;
      }

      const nextWsSubs = clearAll
        ? {}
        : opts.workspaceId
          ? omitKeys(prev.workspaceSubByWorkspace, new Set([opts.workspaceId]))
          : prev.workspaceSubByWorkspace;

      return {
        ...prev,
        threadsById: nextThreadsById,
        threadIdsByWorkspace: nextThreadIdsByWorkspace,
        activeThreadIdByWorkspace: nextActiveThreadIdByWorkspace,
        principalMismatchByThread: nextMismatch,
        messagesByThread: clearAll
          ? {}
          : omitKeys(prev.messagesByThread, affectedThreadIds),
        turnsByThread: clearAll
          ? {}
          : omitKeys(prev.turnsByThread, affectedThreadIds),
        streamingDeltaByThread: clearAll
          ? {}
          : omitKeys(prev.streamingDeltaByThread, affectedThreadIds),
        interactionsByThread: clearAll
          ? {}
          : omitKeys(prev.interactionsByThread, affectedThreadIds),
        queuedInputsByThread: clearAll
          ? {}
          : omitKeys(prev.queuedInputsByThread, affectedThreadIds),
        recordsByThread: clearAll
          ? {}
          : omitKeys(prev.recordsByThread, affectedThreadIds),
        toolExecutionsByThread: clearAll
          ? {}
          : omitKeys(prev.toolExecutionsByThread, affectedThreadIds),
        toolCallsByThread: clearAll
          ? {}
          : omitKeys(prev.toolCallsByThread, affectedThreadIds),
        providerSessionsByThread: clearAll
          ? {}
          : omitKeys(prev.providerSessionsByThread, affectedThreadIds),
        viewStateByThread: clearAll
          ? {}
          : omitKeys(prev.viewStateByThread, affectedThreadIds),
        draftRevisionByThread: clearAll
          ? {}
          : omitKeys(prev.draftRevisionByThread, affectedThreadIds),
        draftRevisionByKey: clearAll
          ? {}
          : omitKeys(
              prev.draftRevisionByKey,
              new Set([
                ...affectedThreadIds,
                ...(opts.workspaceId
                  ? [`__draft__:${opts.workspaceId}`]
                  : []),
              ]),
            ),
        composeModeByWorkspace: clearAll
          ? {}
          : opts.workspaceId
            ? omitKeys(prev.composeModeByWorkspace, new Set([opts.workspaceId]))
            : prev.composeModeByWorkspace,
        draftComposerByWorkspace: clearAll
          ? {}
          : opts.workspaceId
            ? omitKeys(
                prev.draftComposerByWorkspace,
                new Set([opts.workspaceId]),
              )
            : prev.draftComposerByWorkspace,
        defaultsByWorkspace: clearAll
          ? {}
          : opts.workspaceId
            ? omitKeys(prev.defaultsByWorkspace, new Set([opts.workspaceId]))
            : prev.defaultsByWorkspace,
        draftEscalationConfirmedById: clearAll
          ? {}
          : opts.workspaceId && prev.draftComposerByWorkspace[opts.workspaceId]
            ? omitKeys(
                prev.draftEscalationConfirmedById,
                new Set([prev.draftComposerByWorkspace[opts.workspaceId]!.draftId]),
              )
            : prev.draftEscalationConfirmedById,
        composerSelectionByThreadId: clearAll
          ? {}
          : omitKeys(prev.composerSelectionByThreadId, affectedThreadIds),
        optimisticSendsByThread: clearAll
          ? {}
          : omitKeys(
              prev.optimisticSendsByThread,
              new Set([
                ...affectedThreadIds,
                ...(opts.workspaceId
                  ? [`__draft__:${opts.workspaceId}`]
                  : []),
              ]),
            ),
        stagedAttachmentsByThread: clearAll
          ? {}
          : omitKeys(prev.stagedAttachmentsByThread, affectedThreadIds),
        snapshotLoadedByThread: clearAll
          ? {}
          : omitKeys(prev.snapshotLoadedByThread, affectedThreadIds),
        hasMoreMessagesByThread: clearAll
          ? {}
          : omitKeys(prev.hasMoreMessagesByThread, affectedThreadIds),
        oldestMessageSeqByThread: clearAll
          ? {}
          : omitKeys(prev.oldestMessageSeqByThread, affectedThreadIds),
        lastSeqByThread: clearAll
          ? {}
          : omitKeys(prev.lastSeqByThread, affectedThreadIds),
        unreadCutoffSeqByThread: clearAll
          ? {}
          : omitKeys(prev.unreadCutoffSeqByThread, affectedThreadIds),
        rateLimitByThread: clearAll
          ? {}
          : omitKeys(prev.rateLimitByThread, affectedThreadIds),
        contextRailOpenByThread: clearAll
          ? {}
          : omitKeys(prev.contextRailOpenByThread, affectedThreadIds),
        gitStatusByThread: clearAll
          ? {}
          : omitThreadPrefixedKeys(prev.gitStatusByThread, affectedThreadIds),
        gitDiffByThread: clearAll
          ? {}
          : omitThreadPrefixedKeys(prev.gitDiffByThread, affectedThreadIds),
        deviceGrants: clearAll
          ? []
          : opts.workspaceId
            ? prev.deviceGrants.filter(
                (g) => g.workspaceId !== opts.workspaceId,
              )
            : prev.deviceGrants,
        ...(clearAll ||
        (opts.workspaceId && prev.activeWorkspaceId === opts.workspaceId)
          ? { automationAuthByScheduleId: {} }
          : {}),
        channelSubByThread: clearAll
          ? {}
          : omitKeys(prev.channelSubByThread, affectedThreadIds),
        workspaceSubByWorkspace: nextWsSubs,
        workspaceRepositoriesByWorkspace: clearAll
          ? {}
          : opts.workspaceId
            ? omitKeys(
                prev.workspaceRepositoriesByWorkspace,
                new Set([opts.workspaceId]),
              )
            : prev.workspaceRepositoriesByWorkspace,
        ...(clearAll ||
        (opts.workspaceId && prev.activeWorkspaceId === opts.workspaceId)
          ? { workspaceRepositories: [] }
          : {}),
        workspaceEnvironmentsByWorkspace: clearAll
          ? {}
          : opts.workspaceId
            ? omitKeys(
                prev.workspaceEnvironmentsByWorkspace,
                new Set([opts.workspaceId]),
              )
            : prev.workspaceEnvironmentsByWorkspace,
        ...(clearAll ||
        (opts.workspaceId && prev.activeWorkspaceId === opts.workspaceId)
          ? { workspaceEnvironments: [] }
          : {}),
        allWorkspaceEnvironmentsByWorkspace: clearAll
          ? {}
          : opts.workspaceId
            ? omitKeys(
                prev.allWorkspaceEnvironmentsByWorkspace,
                new Set([opts.workspaceId]),
              )
            : prev.allWorkspaceEnvironmentsByWorkspace,
        ...(clearAll ||
        (opts.workspaceId && prev.activeWorkspaceId === opts.workspaceId)
          ? { allWorkspaceEnvironments: [] }
          : {}),
        projectDefaultEnvironmentsByWorkspace: clearAll
          ? {}
          : opts.workspaceId
            ? omitKeys(
                prev.projectDefaultEnvironmentsByWorkspace,
                new Set([opts.workspaceId]),
              )
            : prev.projectDefaultEnvironmentsByWorkspace,
        ...(clearAll ||
        (opts.workspaceId && prev.activeWorkspaceId === opts.workspaceId)
          ? { projectDefaultEnvironments: [] }
          : {}),
        projectDefaultDismissalsByWorkspace: clearAll
          ? {}
          : opts.workspaceId
            ? omitKeys(
                prev.projectDefaultDismissalsByWorkspace,
                new Set([opts.workspaceId]),
              )
            : prev.projectDefaultDismissalsByWorkspace,
        ...(clearAll ||
        (opts.workspaceId && prev.activeWorkspaceId === opts.workspaceId)
          ? { projectDefaultDismissals: [] }
          : {}),
        grantedFoldersByWorkspace: clearAll
          ? {}
          : opts.workspaceId
            ? omitKeys(
                prev.grantedFoldersByWorkspace,
                new Set([opts.workspaceId]),
              )
            : prev.grantedFoldersByWorkspace,
        ...(clearAll ||
        (opts.workspaceId && prev.activeWorkspaceId === opts.workspaceId)
          ? { grantedFolders: [] }
          : {}),
        childThreadsByParent: clearAll
          ? {}
          : omitKeys(prev.childThreadsByParent, affectedThreadIds),
        githubAppStatusByWorkspace: clearAll
          ? {}
          : opts.workspaceId
            ? omitKeys(
                prev.githubAppStatusByWorkspace,
                new Set([opts.workspaceId]),
              )
            : prev.githubAppStatusByWorkspace,
        ...(clearAll ||
        (opts.workspaceId && prev.activeWorkspaceId === opts.workspaceId)
          ? { githubAppStatus: null }
          : {}),
        githubPrsByThreadRepo: clearAll
          ? {}
          : (() => {
              const next: Record<string, readonly DesktopGitHubPrBadge[]> = {};
              for (const [key, value] of Object.entries(
                prev.githubPrsByThreadRepo,
              )) {
                const sepIdx = key.indexOf(":");
                const tid = sepIdx === -1 ? key : key.slice(0, sepIdx);
                if (!affectedThreadIds.has(tid)) {
                  next[key] = value;
                }
              }
              return next;
            })(),
        searchQuery: "",
        searchResults: [],
      };
    });
  };

  const emit = () => {
    for (const listener of listeners) {
      listener();
    }
  };

  const setState = (updater: (prev: CockpitState) => CockpitState) => {
    const next = updater(state);
    if (next !== state) {
      state = next;
      emit();
    }
  };

  const applyWorkspaceSwitchSlice = (
    prev: CockpitState,
    targetWs: string,
  ): Pick<
    CockpitState,
    | "activeWorkspaceId"
    | "approvals"
    | "automations"
    | "runs"
    | "automationAuthByScheduleId"
    | "workspaceRepositories"
    | "workspaceEnvironments"
    | "allWorkspaceEnvironments"
    | "projectDefaultEnvironments"
    | "projectDefaultDismissals"
    | "grantedFolders"
    | "githubAppStatus"
  > =>
    prev.activeWorkspaceId === targetWs
      ? {
          activeWorkspaceId: targetWs,
          approvals: prev.approvals,
          automations: prev.automations,
          runs: prev.runs,
          automationAuthByScheduleId: prev.automationAuthByScheduleId,
          workspaceRepositories: prev.workspaceRepositories,
          workspaceEnvironments: prev.workspaceEnvironments,
          allWorkspaceEnvironments: prev.allWorkspaceEnvironments,
          projectDefaultEnvironments: prev.projectDefaultEnvironments,
          projectDefaultDismissals: prev.projectDefaultDismissals,
          grantedFolders: prev.grantedFolders,
          githubAppStatus: prev.githubAppStatus,
        }
      : {
          activeWorkspaceId: targetWs,
          approvals: prev.approvalsByWorkspaceId[targetWs] ?? [],
          automations: [],
          runs: [],
          automationAuthByScheduleId: {},
          workspaceRepositories:
            prev.workspaceRepositoriesByWorkspace[targetWs] ?? [],
          workspaceEnvironments:
            prev.workspaceEnvironmentsByWorkspace[targetWs] ?? [],
          allWorkspaceEnvironments:
            prev.allWorkspaceEnvironmentsByWorkspace[targetWs] ?? [],
          projectDefaultEnvironments:
            prev.projectDefaultEnvironmentsByWorkspace[targetWs] ?? [],
          projectDefaultDismissals:
            prev.projectDefaultDismissalsByWorkspace[targetWs] ?? [],
          grantedFolders: prev.grantedFoldersByWorkspace[targetWs] ?? [],
          githubAppStatus: prev.githubAppStatusByWorkspace[targetWs] ?? null,
        };

  const setOperation = (key: string, op: OperationState) => {
    setState((prev) => ({
      ...prev,
      operationsByKey: {
        ...prev.operationsByKey,
        [key]: op,
      },
    }));
  };

  async function runOperation<T>(
    key: string,
    fn: () => Promise<T>,
    opContext?: { readonly threadId?: string; readonly workspaceId?: string },
  ): Promise<T> {
    setOperation(key, { busy: true, error: null, errorCode: null });
    try {
      const result = await fn();
      setOperation(key, { busy: false, error: null, errorCode: null });
      return result;
    } catch (err) {
      const { message, errorCode } = extractErrorInfo(err);
      setState((prev) => ({
        ...prev,
        operationsByKey: {
          ...prev.operationsByKey,
          [key]: { busy: false, error: message, errorCode },
        },
      }));
      if (
        errorCode === "PRINCIPAL_MISMATCH" ||
        errorCode === "WORKSPACE_REVOKED"
      ) {
        const inferredWsId =
          opContext?.workspaceId ??
          (opContext?.threadId
            ? state.threadsById[opContext.threadId]?.workspaceConnectionId
            : undefined);
        revokePrincipalAccess({
          ...(opContext?.threadId ? { threadIds: [opContext.threadId] } : {}),
          ...(inferredWsId ? { workspaceId: inferredWsId } : {}),
          mismatchMessage: message,
        });
      } else if (
        errorCode === "UNAUTHENTICATED" ||
        message.toLowerCase().includes("auth_error")
      ) {
        actions.clearSearch();
      }
      if (errorCode === "PRINCIPAL_MISMATCH") {
        actions.showToast(
          "Thread belongs to a different workspace principal (PRINCIPAL_MISMATCH)",
        );
      }
      throw err;
    }
  }

  const flushStreamingDeltas = () => {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (pendingDeltas.size === 0) return;

    const entries = Array.from(pendingDeltas.entries());
    pendingDeltas.clear();

    setState((prev) => {
      const nextDeltas = { ...prev.streamingDeltaByThread };
      for (const [threadId, delta] of entries) {
        const turn = (prev.turnsByThread[threadId] ?? []).find(
          (t) => t.id === delta.turnId,
        );
        if (
          turn &&
          (turn.status === "completed" ||
            turn.status === "interrupted" ||
            turn.status === "failed" ||
            turn.status === "unknown_outcome")
        ) {
          continue;
        }
        nextDeltas[threadId] = delta;
      }
      return {
        ...prev,
        streamingDeltaByThread: nextDeltas,
      };
    });
  };

  const scheduleDeltaFlush = () => {
    if (flushTimer !== null) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flushStreamingDeltas();
    }, flushIntervalMs);
  };

  const bufferStreamDelta = (payload: StreamDeltaPayload) => {
    const existing =
      pendingDeltas.get(payload.threadId) ??
      state.streamingDeltaByThread[payload.threadId] ??
      null;

    const sameMessage =
      existing !== null &&
      existing.messageId === payload.messageId &&
      existing.turnId === payload.turnId;

    const prevAnswer = sameMessage ? existing.answerText : "";
    const prevReasoning = sameMessage ? existing.reasoningText : "";

    const answerText =
      payload.blockKind === "answer"
        ? `${prevAnswer}${payload.delta}`
        : prevAnswer;
    const reasoningText =
      payload.blockKind === "reasoning"
        ? `${prevReasoning}${payload.delta}`
        : prevReasoning;

    pendingDeltas.set(payload.threadId, {
      turnId: payload.turnId,
      messageId: payload.messageId,
      answerText,
      reasoningText,
    });
    scheduleDeltaFlush();
  };

  const LAZY_CLI_PROVIDER_IDS = new Set(["agy", "gemini", "claude", "codex"]);

  const resolveThreadProviderId = (
    thread: ThreadSummary | null | undefined,
  ): string | null => {
    if (!thread) return null;
    const envProv = thread.environmentConfig["providerId"];
    if (typeof envProv === "string" && envProv.trim()) {
      return envProv.trim();
    }
    return thread.providerId ?? null;
  };

  // Preserve ADR 0099 startup hygiene: discover only the active provider (first)
  // and non-CLI providers (e.g. BYOK) on boot; inactive CLIs display persisted
  // snapshots immediately and refresh lazily on tab preview or selection.
  const resolveStartupProviderDiscoveryIds = (
    snapshot: CockpitState,
    wsId: string | null,
  ): string[] => {
    const targets: string[] = [];
    const activeTid = wsId ? snapshot.activeThreadIdByWorkspace[wsId] : null;
    const activeThread = activeTid ? snapshot.threadsById[activeTid] : undefined;
    const activeProvider =
      (activeTid
        ? snapshot.composerSelectionByThreadId[activeTid]?.providerId
        : undefined) ??
      resolveThreadProviderId(activeThread) ??
      (wsId ? snapshot.draftComposerByWorkspace[wsId]?.providerId : undefined) ??
      (wsId ? snapshot.defaultsByWorkspace[wsId]?.providerId : undefined) ??
      snapshot.providerOrder[0];
    if (activeProvider && snapshot.providersById[activeProvider]) {
      targets.push(activeProvider);
    }
    for (const id of snapshot.providerOrder) {
      if (!LAZY_CLI_PROVIDER_IDS.has(id) && !targets.includes(id)) {
        targets.push(id);
      }
    }
    return targets;
  };

  const sameJsonValue = (a: unknown, b: unknown): boolean => {
    if (a === b) return true;
    if (a === undefined || b === undefined) return false;
    return JSON.stringify(a) === JSON.stringify(b);
  };

  const fetchProviderCatalog = async (
    providerId?: string,
    forceRefresh?: boolean,
  ): Promise<void> => {
    if (!transport.isTauri()) return;
    const reqSeq = ++nextCatalogSeq;
    const res = await transport.threadRpc<{
      readonly catalogs: Readonly<
        Record<string, ProviderModelDiscoveryEntry>
      >;
      readonly providers?: readonly DriverCapabilities[];
    }>("provider.listModels", {
      ...(providerId !== undefined ? { providerId } : {}),
      ...(forceRefresh !== undefined ? { forceRefresh } : {}),
    });
    if (!providerId && reqSeq < appliedAllCatalogSeq) return;
    if (providerId && !canApplyProviderCatalog(providerId, reqSeq)) {
      return;
    }
    setState((prev) => {
      let providersChanged = false;
      let orderChanged = false;
      let catalogsChanged = false;
      let healthChanged = false;

      let nextProvidersById: Record<string, DriverCapabilities> | null = null;
      let nextOrder: string[] | null = null;
      let nextCatalogs: Record<string, ProviderModelDiscoveryEntry> | null =
        null;
      let nextHealth: Record<string, DriverHealth> | null = null;

      for (const p of res.providers ?? []) {
        if (
          canApplyProviderCatalog(p.id, reqSeq) &&
          !sameJsonValue(prev.providersById[p.id], p)
        ) {
          if (!nextProvidersById) {
            nextProvidersById = { ...prev.providersById };
            providersChanged = true;
          }
          nextProvidersById[p.id] = p;
        }
        const currentOrder = nextOrder ?? prev.providerOrder;
        if (!currentOrder.includes(p.id)) {
          if (!nextOrder) {
            nextOrder = [...prev.providerOrder];
            orderChanged = true;
          }
          nextOrder.push(p.id);
        }
      }
      for (const [id, entry] of Object.entries(res.catalogs ?? {})) {
        if (canApplyProviderCatalog(id, reqSeq)) {
          if (!sameJsonValue(prev.providerCatalogs[id], entry)) {
            if (!nextCatalogs) {
              nextCatalogs = { ...prev.providerCatalogs };
              catalogsChanged = true;
            }
            nextCatalogs[id] = entry;
          }
          if (
            entry.health &&
            !sameJsonValue(prev.providerHealthById[id], entry.health)
          ) {
            if (!nextHealth) {
              nextHealth = { ...prev.providerHealthById };
              healthChanged = true;
            }
            nextHealth[id] = entry.health;
          }
        }
      }
      if (
        !providersChanged &&
        !orderChanged &&
        !catalogsChanged &&
        !healthChanged
      ) {
        return prev;
      }
      return {
        ...prev,
        ...(nextCatalogs ? { providerCatalogs: nextCatalogs } : {}),
        ...(nextProvidersById ? { providersById: nextProvidersById } : {}),
        ...(nextOrder ? { providerOrder: nextOrder } : {}),
        ...(nextHealth ? { providerHealthById: nextHealth } : {}),
      };
    });
    markCatalogApplied(providerId, reqSeq);
  };

  // The sidecar owns catalog freshness. Bound concurrent CLI launches, keep
  // background/preview refreshes out of Settings' manual refresh busy state,
  // and let the visible tab jump ahead of queued providers.
  const pendingCatalogs: string[] = [];
  const runningCatalogs = new Set<string>();
  const drainCatalogQueue = (): void => {
    while (runningCatalogs.size < 2 && pendingCatalogs.length) {
      const id = pendingCatalogs.shift()!;
      runningCatalogs.add(id);
      void fetchProviderCatalog(id)
        .catch(() => {})
        .finally(() => {
          runningCatalogs.delete(id);
          drainCatalogQueue();
        });
    }
  };

  const scheduleProviderCatalog = (
    providerId: string | null | undefined,
  ): void => {
    const id = providerId?.trim();
    if (!transport.isTauri() || !id || !state.providersById[id]) return;
    if (runningCatalogs.has(id)) return;
    const queued = pendingCatalogs.indexOf(id);
    if (queued >= 0) pendingCatalogs.splice(queued, 1);
    pendingCatalogs.unshift(id);
    drainCatalogQueue();
  };

  const applySnapshotToState = (
    prev: CockpitState,
    snapshot: ThreadSnapshot,
  ): CockpitState => {
    const thread = snapshot.thread;
    const tid = thread.id;
    const wsId = thread.workspaceConnectionId;
    const nextThreadsById = {
      ...prev.threadsById,
      [tid]: thread,
    };

    const existingWsIds = prev.threadIdsByWorkspace[wsId] ?? [];
    const wsThreads = Array.from(new Set([...existingWsIds, tid]))
      .map((id) => nextThreadsById[id])
      .filter((t): t is ThreadSummary => Boolean(t));

    const existingRailOpen = prev.contextRailOpenByThread[tid];
    const isNarrowViewport =
      typeof window !== "undefined" && window.innerWidth < 940;
    const defaultRailOpen =
      existingRailOpen !== undefined
        ? existingRailOpen
        : isNarrowViewport
          ? false
          : snapshot.viewState.contextRailOpen || hasCodePanelCapability(thread);

    const latestRateLimitTurn = [...snapshot.turns]
      .reverse()
      .find(
        (t) =>
          t.errorCode === "RATE_LIMITED" ||
          (t.rateLimitResetAt !== null && t.status === "failed"),
      );
    const rateLimitState: ThreadRateLimitState | null = latestRateLimitTurn
      ? {
          errorCode: latestRateLimitTurn.errorCode ?? "RATE_LIMITED",
          errorMessage:
            latestRateLimitTurn.errorMessage ?? "Provider rate limit reached",
          rateLimitResetAt: latestRateLimitTurn.rateLimitResetAt,
          ...(thread.providerId ? { providerId: thread.providerId } : {}),
        }
      : null;

    const existingComposerSelection = prev.composerSelectionByThreadId[tid];
    const latestTurn = snapshot.turns.reduce<ThreadTurn | null>(
      (best, t) => (!best || t.turnSeq > best.turnSeq ? t : best),
      null,
    );
    const shouldSyncComposerSelection =
      !existingComposerSelection ||
      (!existingComposerSelection.dirty &&
        latestTurn?.triggerKind !== "queued_follow_up");

    return {
      ...prev,
      threadsById: nextThreadsById,
      threadIdsByWorkspace: {
        ...prev.threadIdsByWorkspace,
        [wsId]: sortThreads(wsThreads),
      },
      messagesByThread: {
        ...prev.messagesByThread,
        [tid]: [...snapshot.messages].sort((a, b) => a.seq - b.seq),
      },
      turnsByThread: {
        ...prev.turnsByThread,
        [tid]: snapshot.turns,
      },
      rateLimitByThread: {
        ...prev.rateLimitByThread,
        [tid]: rateLimitState,
      },
      interactionsByThread: {
        ...prev.interactionsByThread,
        [tid]: snapshot.interactions,
      },
      queuedInputsByThread: {
        ...prev.queuedInputsByThread,
        [tid]: [...snapshot.queuedInputs].sort((a, b) => a.position - b.position),
      },
      recordsByThread: {
        ...prev.recordsByThread,
        [tid]: snapshot.records,
      },
      toolExecutionsByThread: {
        ...prev.toolExecutionsByThread,
        [tid]: snapshot.toolExecutions,
      },
      toolCallsByThread: {
        ...prev.toolCallsByThread,
        [tid]: [...(snapshot.toolCalls ?? [])].sort((a, b) => a.seq - b.seq),
      },
      providerSessionsByThread: {
        ...prev.providerSessionsByThread,
        [tid]: snapshot.providerSessions,
      },
      viewStateByThread: {
        ...prev.viewStateByThread,
        [tid]: snapshot.viewState,
      },
      snapshotLoadedByThread: {
        ...prev.snapshotLoadedByThread,
        [tid]: true,
      },
      hasMoreMessagesByThread: {
        ...prev.hasMoreMessagesByThread,
        [tid]: Boolean(snapshot.hasMoreMessages),
      },
      oldestMessageSeqByThread: {
        ...prev.oldestMessageSeqByThread,
        [tid]: snapshot.oldestMessageSeq ?? null,
      },
      lastSeqByThread: {
        ...prev.lastSeqByThread,
        [tid]: snapshot.lastSeq,
      },
      contextRailOpenByThread: {
        ...prev.contextRailOpenByThread,
        [tid]: defaultRailOpen,
      },
      ...(shouldSyncComposerSelection
        ? {
            composerSelectionByThreadId: {
              ...prev.composerSelectionByThreadId,
              [tid]: {
                providerId:
                  resolveThreadProviderId(thread) ??
                  existingComposerSelection?.providerId ??
                  "",
                model: thread.model ?? null,
                effort: thread.effort ?? null,
                dirty: false,
              },
            },
          }
        : {}),
      ...(prev.optimisticSendsByThread[tid]?.length
        ? {
            optimisticSendsByThread: {
              ...prev.optimisticSendsByThread,
              [tid]: prev.optimisticSendsByThread[tid]!.filter((opt) => {
                const matchedTurn = snapshot.turns.some(
                  (t) =>
                    (t as { readonly clientRequestId?: string })
                      .clientRequestId === opt.clientRequestId,
                );
                if (matchedTurn) return false;
                const matchedQueued = snapshot.queuedInputs.some(
                  (q) =>
                    (q as { readonly clientRequestId?: string })
                      .clientRequestId === opt.clientRequestId,
                );
                if (matchedQueued) return false;
                const optText = opt.text.trim();
                const matchedMsg = snapshot.messages.some((m) => {
                  if (m.role !== "user") return false;
                  if ((m.content.text ?? "").trim() !== optText) return false;
                  if (
                    typeof m.eventSeq === "number" &&
                    typeof opt.baseLastSeq === "number"
                  ) {
                    return m.eventSeq > opt.baseLastSeq;
                  }
                  if (typeof opt.baseLastSeq === "number") {
                    return snapshot.thread.lastSeq > opt.baseLastSeq;
                  }
                  const msgTs = Date.parse(m.createdAt);
                  const optTs = Date.parse(opt.createdAt);
                  return (
                    !Number.isNaN(msgTs) &&
                    !Number.isNaN(optTs) &&
                    msgTs >= optTs - 5000
                  );
                });
                return !matchedMsg;
              }),
            },
          }
        : {}),
    };
  };

  const isThreadCurrentlyVisible = (
    s: CockpitState,
    threadId: string,
    wsId: string,
  ): boolean =>
    s.activeInlineView === "threads" &&
    s.activeWorkspaceId === wsId &&
    s.activeThreadIdByWorkspace[wsId] === threadId;

  const applyEventsToState = (
    prev: CockpitState,
    threadId: string,
    events: readonly ThreadEvent[],
  ): CockpitState => {
    if (events.length === 0) return prev;

    let currentLastSeq = prev.lastSeqByThread[threadId] ?? 0;
    const prevThreadSeq = prev.threadsById[threadId]?.lastSeq ?? 0;
    let thread = prev.threadsById[threadId];
    let messages = prev.messagesByThread[threadId] ?? [];
    let turns = prev.turnsByThread[threadId] ?? [];
    let interactions = prev.interactionsByThread[threadId] ?? [];
    let queuedInputs = prev.queuedInputsByThread[threadId] ?? [];
    let records = prev.recordsByThread[threadId] ?? [];
    let toolExecutions = prev.toolExecutionsByThread[threadId] ?? [];
    let toolCalls = prev.toolCallsByThread[threadId] ?? [];
    let viewState = prev.viewStateByThread[threadId];
    let streamingDelta = prev.streamingDeltaByThread[threadId] ?? null;
    let rateLimit = prev.rateLimitByThread[threadId] ?? null;
    let composerSelection = prev.composerSelectionByThreadId[threadId];
    let composerSelectionChanged = false;
    let optimisticSends = prev.optimisticSendsByThread[threadId];
    let optimisticChanged = false;
    let operationsByKey = prev.operationsByKey;
    let operationsChanged = false;
    let unreadCount = thread?.unreadCount ?? 0;
    let summaryIncorporatedUpToSeq = prevThreadSeq;
    let changed = false;

    const sorted = [...events].sort((a, b) => a.seq - b.seq);

    for (const ev of sorted) {
      if (ev.seq <= currentLastSeq) continue;
      changed = true;
      currentLastSeq = ev.seq;

      const effectiveReadSeq = Math.max(
        viewState?.lastReadSeq ?? 0,
        thread?.lastReadSeq ?? 0,
      );
      const isAttentionEv =
        ATTENTION_EVENT_KIND_SET.has(ev.kind) &&
        ev.seq > effectiveReadSeq &&
        ev.seq > summaryIncorporatedUpToSeq;

      switch (ev.kind) {
        case "thread_created": {
          thread = ev.payload.thread;
          unreadCount = thread.unreadCount;
          summaryIncorporatedUpToSeq = Math.max(
            summaryIncorporatedUpToSeq,
            thread.lastSeq,
          );
          if (!composerSelection || !composerSelection.dirty) {
            composerSelection = {
              providerId:
                resolveThreadProviderId(thread) ??
                composerSelection?.providerId ??
                "",
              model: thread.model ?? null,
              effort: thread.effort ?? null,
              dirty: false,
            };
            composerSelectionChanged = true;
          }
          break;
        }
        case "thread_updated": {
          thread = ev.payload.thread;
          unreadCount = thread.unreadCount;
          summaryIncorporatedUpToSeq = Math.max(
            summaryIncorporatedUpToSeq,
            thread.lastSeq,
          );
          if (
            ev.payload.triggerKind !== "queued_follow_up" &&
            (!composerSelection || !composerSelection.dirty)
          ) {
            composerSelection = {
              providerId:
                resolveThreadProviderId(thread) ??
                composerSelection?.providerId ??
                "",
              model: thread.model ?? null,
              effort: thread.effort ?? null,
              dirty: false,
            };
            composerSelectionChanged = true;
          }
          break;
        }
        case "thread_archived": {
          if (thread) {
            thread = {
              ...thread,
              archivedAt: ev.payload.archivedAt ?? (ev.payload.archived ? ev.createdAt : null),
              updatedAt: ev.createdAt,
            };
          }
          break;
        }
        case "environment_updated": {
          if (ev.payload.thread) {
            thread = ev.payload.thread;
            unreadCount = thread.unreadCount;
            summaryIncorporatedUpToSeq = Math.max(
              summaryIncorporatedUpToSeq,
              thread.lastSeq,
            );
            if (!composerSelection || !composerSelection.dirty) {
              composerSelection = {
                providerId:
                  resolveThreadProviderId(thread) ??
                  composerSelection?.providerId ??
                  "",
                model: thread.model ?? null,
                effort: thread.effort ?? null,
                dirty: false,
              };
              composerSelectionChanged = true;
            }
          } else if (thread) {
            thread = {
              ...thread,
              environmentKind: ev.payload.environmentKind as EnvironmentKind,
              executionPolicy: {
                ...thread.executionPolicy,
                capabilityProfile: ev.payload.capabilityProfile as CapabilityProfile,
              },
              environmentConfig: {
                ...thread.environmentConfig,
                ...(ev.payload.cwd !== null ? { cwd: ev.payload.cwd } : {}),
                isGitRepo: ev.payload.isGitRepo,
                ...(ev.payload.worktreeRemovedAt !== undefined
                  ? { worktreeRemovedAt: ev.payload.worktreeRemovedAt }
                  : {}),
              },
              updatedAt: ev.createdAt,
            };
          }
          break;
        }
        case "turn_accepted": {
          rateLimit = null;
          const sendKey = `thread:send:${threadId}`;
          const existingSendOp = operationsByKey[sendKey];
          if (existingSendOp && !existingSendOp.busy && existingSendOp.error) {
            operationsByKey = {
              ...operationsByKey,
              [sendKey]: { busy: false, error: null },
            };
            operationsChanged = true;
          }
          if (ev.payload.turn) {
            turns = upsertById(turns, ev.payload.turn);
            if (
              ev.payload.turn.triggerKind !== "queued_follow_up" &&
              (!composerSelection || !composerSelection.dirty)
            ) {
              composerSelection = {
                providerId:
                  ev.payload.turn.providerId ??
                  resolveThreadProviderId(thread) ??
                  composerSelection?.providerId ??
                  "",
                model:
                  ev.payload.turn.model !== undefined
                    ? (ev.payload.turn.model ?? null)
                    : (thread?.model ?? null),
                effort:
                  ev.payload.turn.effort !== undefined
                    ? (ev.payload.turn.effort ?? null)
                    : (thread?.effort ?? null),
                dirty: false,
              };
              composerSelectionChanged = true;
            }
          }
          if (ev.payload.userMessage) {
            messages = upsertMessage(messages, ev.payload.userMessage);
          }
          if (ev.payload.queuedInputId) {
            queuedInputs = queuedInputs.map((q) =>
              q.id === ev.payload.queuedInputId
                ? { ...q, status: "dispatched" }
                : q,
            );
          }
          if (ev.payload.clientRequestId && optimisticSends?.length) {
            const nextOpt = optimisticSends.filter(
              (o) => o.clientRequestId !== ev.payload.clientRequestId,
            );
            if (nextOpt.length !== optimisticSends.length) {
              optimisticSends = nextOpt;
              optimisticChanged = true;
            }
          }
          if (thread) {
            thread = {
              ...thread,
              status: "running",
              activeTurnId: ev.payload.turnId ?? ev.turnId ?? thread.activeTurnId,
              updatedAt: ev.createdAt,
            };
          }
          break;
        }
        case "turn_started": {
          rateLimit = null;
          if (ev.payload.turn) {
            turns = upsertById(turns, ev.payload.turn);
          } else if (ev.turnId) {
            turns = turns.map((turn) =>
              turn.id === ev.turnId
                ? {
                    ...turn,
                    status: "running",
                    ...(ev.payload.providerSessionId !== undefined
                      ? { providerSessionId: ev.payload.providerSessionId }
                      : {}),
                  }
                : turn,
            );
          }
          if (thread) {
            thread = {
              ...thread,
              status: "running",
              activeTurnId: ev.payload.turnId ?? ev.turnId ?? thread.activeTurnId,
              updatedAt: ev.createdAt,
            };
          }
          break;
        }
        case "turn_waiting": {
          if (ev.payload.turn) {
            turns = upsertById(turns, ev.payload.turn);
          } else if (ev.turnId) {
            turns = turns.map((turn) =>
              turn.id === ev.turnId
                ? { ...turn, status: "waiting_interaction" }
                : turn,
            );
          }
          if (thread) {
            thread = {
              ...thread,
              status: "waiting_interaction",
              updatedAt: ev.createdAt,
            };
          }
          break;
        }
        case "turn_resumed": {
          if (ev.payload.turn) {
            turns = upsertById(turns, ev.payload.turn);
          } else if (ev.turnId) {
            turns = turns.map((turn) =>
              turn.id === ev.turnId ? { ...turn, status: "running" } : turn,
            );
          }
          if (thread) {
            thread = {
              ...thread,
              status: "running",
              updatedAt: ev.createdAt,
            };
          }
          break;
        }
        case "turn_completed":
        case "turn_interrupted":
        case "turn_failed":
        case "turn_unknown_outcome": {
          if (ev.kind === "turn_failed" && !ev.turnId) {
            if (
              ev.payload.errorCode === "RATE_LIMITED" ||
              ev.payload.rateLimitResetAt
            ) {
              rateLimit = {
                errorCode: ev.payload.errorCode || "RATE_LIMITED",
                errorMessage:
                  ev.payload.errorMessage || "Provider rate limit reached",
                rateLimitResetAt: ev.payload.rateLimitResetAt ?? null,
              };
            } else if (ev.payload.errorMessage) {
              operationsByKey = {
                ...operationsByKey,
                [`thread:send:${threadId}`]: {
                  busy: false,
                  error: ev.payload.errorMessage,
                  errorCode: ev.payload.errorCode ?? null,
                },
              };
              operationsChanged = true;
            }
            break;
          }

          pendingDeltas.delete(threadId);
          streamingDelta = null;
          const terminalStatus =
            ev.kind === "turn_completed"
              ? "completed"
              : ev.kind === "turn_interrupted"
                ? "interrupted"
                : ev.kind === "turn_failed"
                  ? "failed"
                  : "unknown_outcome";

          if (ev.payload.message) {
            messages = upsertMessage(messages, ev.payload.message);
          }
          if (ev.payload.turn) {
            turns = upsertById(turns, ev.payload.turn);
          } else if (ev.turnId) {
            const errorCode =
              ev.kind === "turn_failed" ? ev.payload.errorCode : null;
            const errorMessage =
              ev.kind === "turn_failed" || ev.kind === "turn_unknown_outcome"
                ? (ev.payload.errorMessage ?? null)
                : null;
            const rateLimitResetAt =
              ev.kind === "turn_failed"
                ? (ev.payload.rateLimitResetAt ?? null)
                : null;
            turns = turns.map((turn) =>
              turn.id === ev.turnId
                ? {
                    ...turn,
                    status: terminalStatus,
                    finishedAt: ev.createdAt,
                    ...(errorCode !== null ? { errorCode } : {}),
                    ...(errorMessage !== null ? { errorMessage } : {}),
                    ...(rateLimitResetAt !== null ? { rateLimitResetAt } : {}),
                  }
                : turn,
            );
          }

          if (ev.kind === "turn_failed") {
            if (
              ev.payload.errorCode === "RATE_LIMITED" ||
              ev.payload.rateLimitResetAt
            ) {
              rateLimit = {
                errorCode: ev.payload.errorCode || "RATE_LIMITED",
                errorMessage:
                  ev.payload.errorMessage || "Provider rate limit reached",
                rateLimitResetAt: ev.payload.rateLimitResetAt ?? null,
              };
            }
          } else if (ev.kind === "turn_completed") {
            rateLimit = null;
          }

          if (thread) {
            thread = {
              ...thread,
              status:
                terminalStatus === "completed" ? "idle" : terminalStatus,
              activeTurnId: null,
              updatedAt: ev.createdAt,
            };
          }
          break;
        }
        case "tool_call": {
          const p = ev.payload;
          const existingTc = toolCalls.find(
            (tc) => tc.turnId === ev.turnId && tc.toolCallId === p.toolCallId,
          );
          const nextTc: ThreadToolCallRecord = {
            toolCallId: p.toolCallId,
            turnId: ev.turnId,
            providerSessionId: ev.providerSessionId,
            toolName: p.toolName,
            canonicalAction: p.canonicalAction,
            riskTier: p.riskTier,
            inputSummary: p.inputSummary,
            status: p.status,
            ...(p.output !== undefined ? { output: p.output } : {}),
            ...(p.outputBlobPath !== undefined
              ? { outputBlobPath: p.outputBlobPath }
              : {}),
            ...(p.outputByteLen !== undefined
              ? { outputByteLen: p.outputByteLen }
              : {}),
            ...(p.outputTruncated !== undefined
              ? { outputTruncated: p.outputTruncated }
              : {}),
            ...(p.error !== undefined ? { error: p.error } : {}),
            seq: ev.seq,
            createdAt: existingTc?.createdAt ?? ev.createdAt,
            updatedAt: ev.createdAt,
          };
          toolCalls = upsertToolCall(toolCalls, nextTc);
          break;
        }
        case "tool_execution": {
          toolExecutions = upsertById(toolExecutions, ev.payload.toolExecution);
          break;
        }
        case "tool_summary": {
          if (ev.payload.message) {
            messages = upsertMessage(messages, ev.payload.message);
          }
          break;
        }
        case "interaction_requested": {
          if (ev.payload.interaction) {
            interactions = upsertById(interactions, ev.payload.interaction);
          }
          if (thread) {
            const pendingCount = interactions.filter(
              (i) => i.status === "pending",
            ).length;
            thread = {
              ...thread,
              status: "waiting_interaction",
              pendingInteractionCount: pendingCount,
              updatedAt: ev.createdAt,
            };
          }
          break;
        }
        case "interaction_resolved":
        case "interaction_expired": {
          if (ev.payload.interaction) {
            interactions = upsertById(interactions, ev.payload.interaction);
          } else {
            const nextStatus =
              ev.kind === "interaction_expired" ? "expired" : "resolved";
            interactions = interactions.map((ix) =>
              ix.id === ev.payload.interactionId
                ? {
                    ...ix,
                    status: nextStatus,
                    resolution: ev.payload.resolution ?? ix.resolution,
                    resolvedAt: ev.createdAt,
                  }
                : ix,
            );
          }
          if (thread) {
            const pendingCount = interactions.filter(
              (i) => i.status === "pending",
            ).length;
            thread = {
              ...thread,
              pendingInteractionCount: pendingCount,
              status:
                pendingCount === 0 && thread.status === "waiting_interaction"
                  ? "running"
                  : thread.status,
              updatedAt: ev.createdAt,
            };
          }
          break;
        }
        case "queued_input_added":
        case "queued_input_updated": {
          if (ev.payload.queuedInput) {
            queuedInputs = upsertById(
              queuedInputs,
              ev.payload.queuedInput,
            ).sort((a, b) => a.position - b.position);
          }
          if (
            ev.kind === "queued_input_added" &&
            ev.payload.clientRequestId &&
            optimisticSends?.length
          ) {
            const nextOpt = optimisticSends.filter(
              (o) => o.clientRequestId !== ev.payload.clientRequestId,
            );
            if (nextOpt.length !== optimisticSends.length) {
              optimisticSends = nextOpt;
              optimisticChanged = true;
            }
          }
          break;
        }
        case "queued_input_cancelled": {
          if (ev.payload.queuedInput) {
            queuedInputs = upsertById(
              queuedInputs,
              ev.payload.queuedInput,
            ).sort((a, b) => a.position - b.position);
          } else {
            queuedInputs = queuedInputs.map((q) =>
              q.id === ev.payload.inputId ? { ...q, status: "cancelled" } : q,
            );
          }
          if (ev.payload.reason === "rejected" && ev.payload.errorMessage) {
            operationsByKey = {
              ...operationsByKey,
              [`thread:send:${threadId}`]: {
                busy: false,
                error: ev.payload.errorMessage,
                errorCode: ev.payload.errorCode ?? null,
              },
            };
            operationsChanged = true;
          }
          break;
        }
        case "queued_input_dispatched": {
          if (ev.payload.queuedInput) {
            queuedInputs = upsertById(
              queuedInputs,
              ev.payload.queuedInput,
            ).sort((a, b) => a.position - b.position);
          } else {
            queuedInputs = queuedInputs.map((q) =>
              q.id === ev.payload.inputId ? { ...q, status: "dispatched" } : q,
            );
          }
          break;
        }
        case "queued_inputs_reordered": {
          if (Array.isArray(ev.payload.queuedInputs)) {
            queuedInputs = [...ev.payload.queuedInputs].sort(
              (a, b) => a.position - b.position,
            );
          } else if (Array.isArray(ev.payload.orderedIds)) {
            const orderMap = new Map(
              ev.payload.orderedIds.map((id, idx) => [id, idx]),
            );
            queuedInputs = [...queuedInputs]
              .map((q) => ({
                ...q,
                position: orderMap.get(q.id) ?? q.position,
              }))
              .sort((a, b) => a.position - b.position);
          }
          break;
        }
        case "record_attached": {
          if (ev.payload.record) {
            records = upsertRecord(records, ev.payload.record);
          }
          break;
        }
        case "rate_limit_updated": {
          const p = ev.payload;
          if (p.status === "allowed") {
            rateLimit = null;
            break;
          }
          const isWarning = p.status === "allowed_warning";
          rateLimit = {
            errorCode: isWarning ? "RATE_LIMIT_WARNING" : "RATE_LIMITED",
            errorMessage:
              p.errorMessage ??
              (isWarning
                ? "Approaching provider usage limit"
                : "Provider rate limit reached"),
            rateLimitResetAt: p.rateLimitResetAt,
            status: p.status,
            ...(p.utilization !== null ? { utilization: p.utilization } : {}),
            ...(p.limitLabel !== null ? { limitLabel: p.limitLabel } : {}),
            ...(p.providerId ? { providerId: p.providerId } : {}),
          };
          break;
        }
        default:
          break;
      }

      if (isAttentionEv) {
        unreadCount += 1;
      }
    }

    if (!changed) return prev;

    const queuedActiveCount = queuedInputs.filter(
      (q) => q.status === "queued",
    ).length;

    const visibleNow = Boolean(
      thread && isThreadCurrentlyVisible(prev, threadId, thread.workspaceConnectionId),
    );
    const monotonicLastReadSeq = thread
      ? Math.max(
          viewState?.lastReadSeq ?? 0,
          thread.lastReadSeq,
          visibleNow ? currentLastSeq : 0,
        )
      : 0;
    if (visibleNow && viewState) {
      viewState = {
        ...viewState,
        lastReadSeq: monotonicLastReadSeq,
      };
    }

    const nextThreadsById = thread
      ? {
          ...prev.threadsById,
          [threadId]: {
            ...thread,
            lastSeq: currentLastSeq,
            queuedInputCount: queuedActiveCount,
            lastReadSeq: monotonicLastReadSeq,
            unreadCount:
              visibleNow || monotonicLastReadSeq >= currentLastSeq
                ? 0
                : unreadCount,
          },
        }
      : prev.threadsById;

    let nextThreadIdsByWorkspace = prev.threadIdsByWorkspace;
    if (thread) {
      const wsId = thread.workspaceConnectionId;
      const existingIds = prev.threadIdsByWorkspace[wsId] ?? [];
      const wsThreads = Array.from(new Set([...existingIds, threadId]))
        .map((id) => nextThreadsById[id])
        .filter((t): t is ThreadSummary => Boolean(t));
      nextThreadIdsByWorkspace = {
        ...prev.threadIdsByWorkspace,
        [wsId]: sortThreads(wsThreads),
      };
    }

    return {
      ...prev,
      threadsById: nextThreadsById,
      threadIdsByWorkspace: nextThreadIdsByWorkspace,
      messagesByThread: {
        ...prev.messagesByThread,
        [threadId]: messages,
      },
      turnsByThread: {
        ...prev.turnsByThread,
        [threadId]: turns,
      },
      interactionsByThread: {
        ...prev.interactionsByThread,
        [threadId]: interactions,
      },
      queuedInputsByThread: {
        ...prev.queuedInputsByThread,
        [threadId]: queuedInputs,
      },
      recordsByThread: {
        ...prev.recordsByThread,
        [threadId]: records,
      },
      toolExecutionsByThread: {
        ...prev.toolExecutionsByThread,
        [threadId]: toolExecutions,
      },
      toolCallsByThread: {
        ...prev.toolCallsByThread,
        [threadId]: toolCalls,
      },
      ...(viewState
        ? {
            viewStateByThread: {
              ...prev.viewStateByThread,
              [threadId]: viewState,
            },
          }
        : {}),
      streamingDeltaByThread: {
        ...prev.streamingDeltaByThread,
        [threadId]: streamingDelta,
      },
      rateLimitByThread: {
        ...prev.rateLimitByThread,
        [threadId]: rateLimit,
      },
      ...(composerSelectionChanged && composerSelection
        ? {
            composerSelectionByThreadId: {
              ...prev.composerSelectionByThreadId,
              [threadId]: composerSelection,
            },
          }
        : {}),
      ...(optimisticChanged
        ? {
            optimisticSendsByThread: {
              ...prev.optimisticSendsByThread,
              [threadId]: optimisticSends ?? [],
            },
          }
        : {}),
      ...(operationsChanged ? { operationsByKey } : {}),
      lastSeqByThread: {
        ...prev.lastSeqByThread,
        [threadId]: currentLastSeq,
      },
    };
  };

  const maybeSyncVisibleMarkRead = (
    threadId: string,
    events: readonly ThreadEvent[],
  ) => {
    if (!transport.isTauri() || events.length === 0) return;
    const thread = state.threadsById[threadId];
    if (!thread) return;
    if (!isThreadCurrentlyVisible(state, threadId, thread.workspaceConnectionId)) {
      return;
    }
    if (!events.some((ev) => ATTENTION_EVENT_KIND_SET.has(ev.kind))) {
      return;
    }
    const seq = state.lastSeqByThread[threadId] ?? thread.lastSeq;
    if (seq > 0) {
      void transport
        .threadRpc("thread.markRead", { threadId, lastReadSeq: seq })
        .catch(() => {});
    }
  };

  const handleStreamEvent = (
    raw: ThreadStreamEvent,
    fallbackThreadId?: string,
  ) => {
    const ev = unwrapStreamEvent(raw);
    if (ev.kind === "stream_delta") {
      const payload = ev.payload as StreamDeltaPayload | undefined;
      if (!payload || !payload.threadId) return;
      bufferStreamDelta(payload);
      return;
    }

    if (ev.kind === "thread_event") {
      const threadEv = ev.payload as ThreadEvent | undefined;
      if (!threadEv || !threadEv.threadId) return;
      setState((prev) => applyEventsToState(prev, threadEv.threadId, [threadEv]));
      if (
        threadEv.kind === "queued_input_cancelled" &&
        threadEv.payload.reason === "rejected" &&
        threadEv.payload.errorMessage
      ) {
        actions.showToast(threadEv.payload.errorMessage);
      }
      maybeSyncVisibleMarkRead(threadEv.threadId, [threadEv]);
      return;
    }

    if (ev.kind === "subscription_reset") {
      const threadId = ev.threadId ?? fallbackThreadId;
      if (!threadId) return;
      disposeThreadChannel(threadId);
      subEpochByThread.set(threadId, (subEpochByThread.get(threadId) ?? 0) + 1);
      if (ev.reason === "principal_revoked") {
        revokePrincipalAccess({
          threadIds: [threadId],
          ...(state.threadsById[threadId]?.workspaceConnectionId
            ? {
                workspaceId: state.threadsById[threadId].workspaceConnectionId,
              }
            : {}),
          mismatchMessage:
            "Thread subscription revoked after workspace credential change (PRINCIPAL_MISMATCH)",
        });
      } else {
        setState((prev) => ({
          ...prev,
          channelSubByThread: {
            ...prev.channelSubByThread,
            [threadId]: null,
          },
        }));
        if (ev.reason === "channel_gap") {
          const status = state.sidecarStatus?.status;
          if (status !== "restarting" && status !== "degraded" && status !== "stopped") {
            void actions.subscribeThread(threadId).catch(() => {
              // Subscription errors are recorded in operationsByKey.
            });
          }
        }
      }
    }
  };

  const handleWorkspaceStreamEvent = (
    wsId: string,
    ev: WorkspaceStreamEvent,
  ) => {
    if (ev.type === "workspace_thread_updated") {
      const incoming = ev.thread;
      setState((prev) => {
        const existing = prev.threadsById[incoming.id];
        const monotonicLastReadSeq = Math.max(
          existing?.lastReadSeq ?? 0,
          prev.viewStateByThread[incoming.id]?.lastReadSeq ?? 0,
          incoming.lastReadSeq,
        );
        const visibleNow = isThreadCurrentlyVisible(
          prev,
          incoming.id,
          incoming.workspaceConnectionId,
        );
        if (existing && incoming.lastSeq < existing.lastSeq) {
          const clampedSeq = visibleNow
            ? Math.max(monotonicLastReadSeq, existing.lastSeq)
            : monotonicLastReadSeq;
          if (
            clampedSeq === existing.lastReadSeq &&
            (!visibleNow && clampedSeq < existing.lastSeq
              ? true
              : existing.unreadCount === 0)
          ) {
            return prev;
          }
          return {
            ...prev,
            threadsById: {
              ...prev.threadsById,
              [existing.id]: {
                ...existing,
                lastReadSeq: clampedSeq,
                unreadCount:
                  visibleNow || clampedSeq >= existing.lastSeq
                    ? 0
                    : existing.unreadCount,
              },
            },
          };
        }
        const effectiveLastReadSeq = visibleNow
          ? Math.max(monotonicLastReadSeq, incoming.lastSeq)
          : monotonicLastReadSeq;
        const merged: ThreadSummary = {
          ...incoming,
          lastReadSeq: effectiveLastReadSeq,
          unreadCount:
            visibleNow || effectiveLastReadSeq >= incoming.lastSeq
              ? 0
              : incoming.unreadCount,
        };
        const nextThreadsById = {
          ...prev.threadsById,
          [merged.id]: merged,
        };
        const existingIds =
          prev.threadIdsByWorkspace[merged.workspaceConnectionId] ?? [];
        const wsThreads = Array.from(new Set([...existingIds, merged.id]))
          .map((id) => nextThreadsById[id])
          .filter((t): t is ThreadSummary => Boolean(t));
        return {
          ...prev,
          threadsById: nextThreadsById,
          threadIdsByWorkspace: {
            ...prev.threadIdsByWorkspace,
            [merged.workspaceConnectionId]: sortThreads(wsThreads),
          },
        };
      });
      return;
    }

    if (ev.type === "workspace_thread_removed") {
      setState((prev) => {
        const nextThreadsById = { ...prev.threadsById };
        delete nextThreadsById[ev.threadId];
        const nextIds = (prev.threadIdsByWorkspace[wsId] ?? []).filter(
          (id) => id !== ev.threadId,
        );
        const inDraftMode = prev.composeModeByWorkspace[wsId] === "draft";
        const currentActive = prev.activeThreadIdByWorkspace[wsId];
        const nextView = {
          threadsById: nextThreadsById,
          stagedAttachmentsByThread: prev.stagedAttachmentsByThread,
          viewStateByThread: prev.viewStateByThread,
        };
        const nextActive = inDraftMode
          ? null
          : currentActive &&
              currentActive !== ev.threadId &&
              isThreadSelectable(nextView, currentActive)
            ? currentActive
            : findFirstVisibleThreadId(nextView, nextIds);
        return {
          ...prev,
          threadsById: nextThreadsById,
          threadIdsByWorkspace: {
            ...prev.threadIdsByWorkspace,
            [wsId]: nextIds,
          },
          activeThreadIdByWorkspace: {
            ...prev.activeThreadIdByWorkspace,
            [wsId]: nextActive,
          },
        };
      });
      return;
    }

    if (ev.type === "subscription_reset") {
      const targetWs = ev.workspaceConnectionId || wsId;
      disposeWorkspaceChannel(targetWs);
      subEpochByWorkspace.set(
        targetWs,
        (subEpochByWorkspace.get(targetWs) ?? 0) + 1,
      );
      if (ev.reason === "principal_revoked") {
        revokePrincipalAccess({
          workspaceId: targetWs,
          mismatchMessage:
            "Workspace subscription revoked after credential change (PRINCIPAL_MISMATCH)",
        });
      } else {
        setState((prev) => ({
          ...prev,
          workspaceSubByWorkspace: {
            ...prev.workspaceSubByWorkspace,
            [targetWs]: null,
          },
        }));
        if (ev.reason === "channel_gap") {
          const status = state.sidecarStatus?.status;
          if (status !== "restarting" && status !== "degraded" && status !== "stopped") {
            void actions.subscribeWorkspace(targetWs).catch(() => {});
          }
        }
      }
    }
  };

  const actions = {
    previewProviderCatalog: scheduleProviderCatalog,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    getSnapshot(): CockpitState {
      return state;
    },

    flushStreamingDeltas,

    showToast(message: string) {
      if (toastTimer !== null) {
        clearTimeout(toastTimer);
      }
      setState((prev) => ({ ...prev, toast: message }));
      toastTimer = setTimeout(() => {
        toastTimer = null;
        setState((prev) => ({ ...prev, toast: null }));
      }, 2400);
    },

    setInlineView(view: InlineView) {
      setState((prev) => ({ ...prev, activeInlineView: view }));
    },

    selectAppModule(module: string) {
      const normalized = module === "docs" ? "documents" : module.trim() || "home";
      const wsId =
        state.activeWorkspaceId ?? state.workspaceOrder[0] ?? "local";
      const route: WorkspaceRouteTarget = { module: normalized };
      setState((prev) => ({
        ...prev,
        activeInlineView: "app",
        activeAppModuleByWorkspace: {
          ...prev.activeAppModuleByWorkspace,
          [wsId]: normalized,
        },
        activeAppRouteByWorkspace: {
          ...prev.activeAppRouteByWorkspace,
          [wsId]: route,
        },
        pendingAppRoute: {
          workspaceId: wsId,
          route,
        },
      }));
    },

    applyWorkspaceAppsEvent(ev: WorkspaceEnabledAppsEvent) {
      if (!ev?.workspaceId || !Array.isArray(ev.enabledApps)) return;
      setState((prev) => ({
        ...prev,
        enabledAppsByWorkspace: {
          ...prev.enabledAppsByWorkspace,
          [ev.workspaceId]: ev.enabledApps,
        },
        ...(Array.isArray(ev.customModules)
          ? {
              customModulesByWorkspace: {
                ...prev.customModulesByWorkspace,
                [ev.workspaceId]: ev.customModules,
              },
            }
          : {}),
      }));
    },

    scheduleRefreshWorkspaceEnabledApps(workspaceId: string, delayMs = 1500): void {
      if (!transport.isTauri() || !workspaceId) return;
      const existing = pendingEnabledAppsTimers.get(workspaceId);
      if (existing) {
        clearTimeout(existing);
      }
      const timer = setTimeout(() => {
        pendingEnabledAppsTimers.delete(workspaceId);
        void actions.refreshWorkspaceEnabledApps(workspaceId);
      }, delayMs);
      pendingEnabledAppsTimers.set(workspaceId, timer);
    },

    async refreshWorkspaceEnabledApps(workspaceId: string): Promise<void> {
      if (!transport.isTauri() || !workspaceId) return;
      const reqSeq = (enabledAppsSeqByWorkspace.get(workspaceId) ?? 0) + 1;
      enabledAppsSeqByWorkspace.set(workspaceId, reqSeq);
      try {
        const res = await transport.threadRpc<{
          workspaceId?: string;
          enabledApps?: readonly string[] | null;
          customModules?: readonly CustomModuleNavEntry[] | null;
          attempted?: boolean;
          connectionStatus?: WorkspaceConnection["status"] | null;
        }>("workspace.enabledApps", { workspaceId });
        if (enabledAppsSeqByWorkspace.get(workspaceId) !== reqSeq) {
          return;
        }
        if (res?.attempted === false) {
          attemptedEnabledAppsWhenConnected.delete(workspaceId);
          pendingRecoveryRetry.add(workspaceId);
        } else {
          pendingRecoveryRetry.delete(workspaceId);
        }
        const recoveredStatus = res?.connectionStatus ?? null;
        const hasApps = Array.isArray(res?.enabledApps);
        if (hasApps || recoveredStatus) {
          const nextEnabled = hasApps ? res!.enabledApps! : null;
          const nextCustom = Array.isArray(res?.customModules)
            ? res.customModules
            : [];
          setState((prev) => {
            const existingConn = prev.connectionsById[workspaceId];
            const shouldUpdateConn =
              Boolean(existingConn) &&
              recoveredStatus !== null &&
              existingConn!.status !== recoveredStatus;
            if (!hasApps && !shouldUpdateConn) {
              return prev;
            }
            return {
              ...prev,
              ...(shouldUpdateConn
                ? {
                    connectionsById: {
                      ...prev.connectionsById,
                      [workspaceId]: {
                        ...existingConn!,
                        status: recoveredStatus!,
                      },
                    },
                  }
                : {}),
              ...(hasApps && nextEnabled
                ? {
                    enabledAppsByWorkspace: {
                      ...prev.enabledAppsByWorkspace,
                      [workspaceId]: nextEnabled,
                    },
                    customModulesByWorkspace: {
                      ...prev.customModulesByWorkspace,
                      [workspaceId]: nextCustom,
                    },
                  }
                : {}),
            };
          });
        }
      } catch {
        attemptedEnabledAppsWhenConnected.delete(workspaceId);
        pendingRecoveryRetry.add(workspaceId);
        // Non-fatal: rail gracefully falls back to starter modules.
      }
    },

    setContextRailOpen(threadId: string, open: boolean) {
      setState((prev) => {
        const existingVs = prev.viewStateByThread[threadId];
        return {
          ...prev,
          contextRailOpenByThread: {
            ...prev.contextRailOpenByThread,
            [threadId]: open,
          },
          ...(existingVs
            ? {
                viewStateByThread: {
                  ...prev.viewStateByThread,
                  [threadId]: {
                    ...existingVs,
                    contextRailOpen: open,
                    updatedAt: new Date().toISOString(),
                  },
                },
              }
            : {}),
        };
      });
      if (transport.isTauri()) {
        void transport
          .threadRpc("thread.setViewState", {
            threadId,
            contextRailOpen: open,
          })
          .catch(() => {});
      }
    },

    setActiveTurns(payload: ActiveTurnsPayload) {
      setState((prev) => {
        if (
          prev.activeTurnsCount === payload.activeTurnsCount &&
          prev.keepAwakeActive === payload.keepAwakeActive
        ) {
          return prev;
        }
        return {
          ...prev,
          activeTurnsCount: payload.activeTurnsCount,
          keepAwakeActive: payload.keepAwakeActive,
        };
      });
    },

    setSidecarStatus(status: SidecarStatusEvent) {
      setState((prev) => ({ ...prev, sidecarStatus: status }));
    },

    applySyncStateEvent(ev: WorkspaceSyncStateEvent) {
      let authRevoked = false;
      let shouldRefreshEnabledApps = false;
      if (!ev.connected) {
        attemptedEnabledAppsWhenConnected.delete(ev.workspaceId);
        pendingRecoveryRetry.delete(ev.workspaceId);
      }
      setState((prev) => {
        const ws = prev.workspacesById[ev.workspaceId];
        const wasConnected = ws?.connected === true;
        const hasEnabledApps = Array.isArray(
          prev.enabledAppsByWorkspace[ev.workspaceId],
        );
        if (
          ev.connected &&
          ((ws && !wasConnected) ||
            pendingRecoveryRetry.has(ev.workspaceId) ||
            (!hasEnabledApps &&
              !attemptedEnabledAppsWhenConnected.has(ev.workspaceId) &&
              (Boolean(ws) || ev.workspaceId === prev.activeWorkspaceId)))
        ) {
          shouldRefreshEnabledApps = true;
        }
        if (!ws) return prev;
        if (
          !ev.connected &&
          ev.lastError &&
          /revok|unauthoriz|auth_error|auth_required|401/i.test(ev.lastError)
        ) {
          authRevoked = true;
        }
        return {
          ...prev,
          workspacesById: {
            ...prev.workspacesById,
            [ev.workspaceId]: {
              ...ws,
              connected: ev.connected,
              lastSyncAt: ev.lastSyncAt,
              lastError: ev.lastError,
            },
          },
        };
      });
      if (authRevoked) {
        actions.clearSearch();
      }
      if (shouldRefreshEnabledApps) {
        pendingRecoveryRetry.delete(ev.workspaceId);
        attemptedEnabledAppsWhenConnected.add(ev.workspaceId);
        void actions.refreshWorkspaceEnabledApps(ev.workspaceId);
      }
    },

    async initialize(): Promise<void> {
      if (!transport.isTauri()) return;
      await runOperation("init", async () => {
        await Promise.all([
          actions.refreshConnections(),
          actions.refreshProviders(),
          actions.refreshNotificationPrefs().catch(() => null),
          actions.refreshByokCredentials().catch(() => []),
        ]);

        const wsId = state.activeWorkspaceId;
        const activeConn = wsId ? state.connectionsById[wsId] : undefined;
        if (wsId) {
          await Promise.allSettled([
            actions.refreshWorkspaceMetadata(wsId),
            actions.loadWorkspaceRepositories(wsId),
            actions.loadWorkspaceEnvironments(wsId),
            actions.loadProjectDefaultEnvironments(wsId),
            actions.loadProjectDefaultDismissals(wsId),
            ...(activeConn?.status === "connected" && activeConn.memberId
              ? [actions.refreshDeviceGrants(wsId, activeConn.memberId)]
              : [
                  Promise.resolve().then(() => {
                    setState((prev) => ({
                      ...prev,
                      deviceGrants: [],
                      automationAuthByScheduleId: {},
                    }));
                  }),
                ]),
          ]);
          await actions.refreshThreads(wsId);
          await actions.subscribeWorkspace(wsId).catch(() => null);
          await loadWorkspaceDraftAndDefaults(wsId).catch(() => null);
          const activeTid =
            state.composeModeByWorkspace[wsId] === "draft"
              ? null
              : state.activeThreadIdByWorkspace[wsId] &&
                  isThreadSelectable(
                    state,
                    state.activeThreadIdByWorkspace[wsId]!,
                  )
                ? state.activeThreadIdByWorkspace[wsId]!
                : findFirstVisibleThreadId(
                    state,
                    state.threadIdsByWorkspace[wsId] ?? [],
                  );
          if (activeTid) {
            if (state.activeInlineView === "threads") {
              await actions.selectThread(activeTid).catch(() => null);
            } else {
              await actions.subscribeThread(activeTid).catch(() => null);
            }
          }
          await actions.refreshOperationalLists(wsId);
          void actions.refreshWorkspaceEnabledApps(wsId);
          void actions.loadGitHubStatus(wsId).catch(() => null);
        } else {
          setState((prev) => ({
            ...prev,
            deviceGrants: [],
            automationAuthByScheduleId: {},
          }));
          await actions.refreshWorkspaceMetadata().catch(() => {});
          await actions.refreshOperationalLists();
        }
        await actions.refreshApprovalsAcrossWorkspaces().catch(() => {});
        if (transport.isTauri()) {
          for (const id of resolveStartupProviderDiscoveryIds(state, wsId)) {
            if (!runningCatalogs.has(id) && !pendingCatalogs.includes(id)) {
              pendingCatalogs.push(id);
            }
          }
          drainCatalogQueue();
        }
      });
    },

    async retrySidecar(): Promise<void> {
      if (!transport.isTauri()) return;
      await runOperation("sidecar:retry", async () => {
        await transport.threadRpc("sidecar.retry", {});
        setState((prev) => ({
          ...prev,
          sidecarStatus: prev.sidecarStatus
            ? { ...prev.sidecarStatus, status: "starting" }
            : null,
        }));
      });
      await actions.initialize();
    },

    async refreshDeviceGrants(
      workspaceId?: string,
      memberId?: string,
    ): Promise<void> {
      if (!transport.isTauri()) return;
      const targetWorkspaceId =
        workspaceId?.trim() || state.activeWorkspaceId?.trim() || "";
      const conn = targetWorkspaceId
        ? state.connectionsById[targetWorkspaceId]
        : undefined;
      const resolvedMemberId =
        memberId?.trim() || conn?.memberId?.trim() || "";
      if (
        !targetWorkspaceId ||
        !conn ||
        conn.status !== "connected" ||
        !resolvedMemberId
      ) {
        setState((prev) => ({
          ...prev,
          deviceGrants: targetWorkspaceId
            ? prev.deviceGrants.filter(
                (g) => g.workspaceId !== targetWorkspaceId,
              )
            : [],
          automationAuthByScheduleId:
            !targetWorkspaceId ||
            prev.activeWorkspaceId === targetWorkspaceId
              ? {}
              : prev.automationAuthByScheduleId,
        }));
        return;
      }
      await runOperation("deviceGrants:list", async () => {
        const res = await transport.threadRpc<{
          grants: DeviceExecutionGrant[];
        }>("deviceGrant.list", {
          workspaceId: targetWorkspaceId,
          memberId: resolvedMemberId,
        });
        setState((prev) => ({
          ...prev,
          deviceGrants: [
            ...prev.deviceGrants.filter(
              (g) => g.workspaceId !== targetWorkspaceId,
            ),
            ...(res.grants ?? []),
          ],
        }));
      });
      if (
        state.automations.some((a) => a.workspaceId === targetWorkspaceId)
      ) {
        void actions
          .evaluateAutomationGrants(
            targetWorkspaceId,
            undefined,
            resolvedMemberId,
          )
          .catch(() => {});
      }
    },

    async evaluateAutomationGrants(
      workspaceId?: string,
      schedules?: readonly ScheduledJob[],
      memberId?: string,
    ): Promise<Readonly<Record<string, ScheduleDeviceAuthEvaluation>>> {
      if (!transport.isTauri()) return {};
      const targetWorkspaceId =
        workspaceId?.trim() || state.activeWorkspaceId?.trim() || "";
      const conn = targetWorkspaceId
        ? state.connectionsById[targetWorkspaceId]
        : undefined;
      const resolvedMemberId =
        memberId?.trim() || conn?.memberId?.trim() || "";
      const targetSchedules =
        schedules ??
        state.automations
          .filter(
            (a) => !targetWorkspaceId || a.workspaceId === targetWorkspaceId,
          )
          .map((a) => a.schedule);
      if (
        !targetWorkspaceId ||
        !conn ||
        conn.status !== "connected" ||
        !resolvedMemberId ||
        targetSchedules.length === 0
      ) {
        if (
          !targetWorkspaceId ||
          state.activeWorkspaceId === targetWorkspaceId
        ) {
          setState((prev) => ({
            ...prev,
            automationAuthByScheduleId: {},
          }));
        }
        return {};
      }
      const res = await transport.threadRpc<{
        readonly evaluations?: Readonly<
          Record<string, ScheduleDeviceAuthEvaluation>
        >;
      }>("deviceGrant.evaluate", {
        workspaceId: targetWorkspaceId,
        memberId: resolvedMemberId,
        schedules: targetSchedules.map((s) => ({
          id: s.id,
          version: s.version,
          mode: s.mode,
          scriptConfig: s.scriptConfig ?? null,
        })),
        providerOverrides: state.providerOverrides,
      });
      const evaluations = res?.evaluations ?? {};
      setState((prev) => {
        if (
          prev.activeWorkspaceId !== null &&
          prev.activeWorkspaceId !== targetWorkspaceId
        ) {
          return prev;
        }
        return {
          ...prev,
          automationAuthByScheduleId: evaluations,
        };
      });
      return evaluations;
    },

    async grantDeviceExecution(params: {
      readonly workspaceId: string;
      readonly memberId: string;
      readonly scheduleId: string;
      readonly commandIdentity: string;
      readonly workingDir: string;
      readonly configVersion: string;
      readonly environmentId?: string | null;
      readonly scriptPath?: string;
      readonly replaceForSchedule?: boolean;
      readonly batchSpecs?: readonly {
        readonly id?: string;
        readonly commandIdentity: string;
        readonly workingDir: string;
        readonly scriptPath?: string;
      }[];
    }): Promise<DeviceExecutionGrant> {
      return runOperation("deviceGrants:grant", async () => {
        const res = await transport.threadRpc<{
          grant?: DeviceExecutionGrant;
          grants?: readonly DeviceExecutionGrant[];
        }>("deviceGrant.grant", params);
        const grantedList =
          res.grants && res.grants.length > 0
            ? res.grants
            : res.grant
              ? [res.grant]
              : [];
        setState((prev) => {
          let next = params.replaceForSchedule
            ? prev.deviceGrants.map((g) =>
                g.workspaceId === params.workspaceId &&
                g.memberId === params.memberId &&
                g.scheduleId === params.scheduleId &&
                g.status === "active"
                  ? {
                      ...g,
                      status: "invalidated" as const,
                      invalidatedAt: new Date().toISOString(),
                    }
                  : g,
              )
            : prev.deviceGrants;
          for (const g of grantedList) {
            next = upsertById(next, g);
          }
          return {
            ...prev,
            deviceGrants: next,
          };
        });
        return (res.grant ?? grantedList[0])!;
      });
    },

    async authorizeAutomationEnvironment(params: {
      readonly workspaceId: string;
      readonly memberId?: string;
      readonly schedule: ScheduledJob;
      readonly providerOverrides?: ProviderOverridesMap;
      readonly environmentId: string | null;
      readonly workingDir?: string;
    }): Promise<readonly DeviceExecutionGrant[]> {
      const wsId = params.workspaceId;
      const resolvedConn =
        state.connectionsById[wsId] ??
        Object.values(state.connectionsById).find((c) => c.id === wsId);
      const memberId =
        params.memberId?.trim() || resolvedConn?.memberId || "owner";
      const overrides = params.providerOverrides ?? state.providerOverrides;
      const specs = deriveAutomationCommandSpecs(params.schedule, overrides);
      const configVersion = String(params.schedule.version ?? 1);
      const baseWorkingDir =
        params.workingDir ?? params.schedule.scriptConfig?.workingDir ?? "";
      const primarySpec = specs[0] ?? { commandIdentity: "script" };
      const primaryWorkingDir = primarySpec.workingDir ?? baseWorkingDir;
      const batchSpecs = specs.map((spec) => ({
        commandIdentity: spec.commandIdentity,
        workingDir: spec.workingDir ?? baseWorkingDir,
        ...(spec.scriptPath ? { scriptPath: spec.scriptPath } : {}),
      }));

      const granted = await runOperation("deviceGrants:grant", async () => {
        const res = await transport.threadRpc<{
          grant?: DeviceExecutionGrant;
          grants?: readonly DeviceExecutionGrant[];
        }>("deviceGrant.grant", {
          workspaceId: wsId,
          memberId,
          scheduleId: params.schedule.id,
          commandIdentity: primarySpec.commandIdentity,
          workingDir: primaryWorkingDir,
          configVersion,
          environmentId: params.environmentId,
          ...(primarySpec.scriptPath
            ? { scriptPath: primarySpec.scriptPath }
            : {}),
          replaceForSchedule: true,
          batchSpecs,
        });
        const grantedList =
          res.grants && res.grants.length > 0
            ? res.grants
            : res.grant
              ? [res.grant]
              : [];
        setState((prev) => {
          let next = prev.deviceGrants.map((g) =>
            g.workspaceId === wsId &&
            g.memberId === memberId &&
            g.scheduleId === params.schedule.id &&
            g.status === "active"
              ? {
                  ...g,
                  status: "invalidated" as const,
                  invalidatedAt: new Date().toISOString(),
                }
              : g,
          );
          for (const g of grantedList) {
            next = upsertById(next, g);
          }
          return {
            ...prev,
            deviceGrants: next,
          };
        });
        return grantedList;
      });

      const postAuthTasks: Promise<unknown>[] = [
        actions.loadWorkspaceEnvironments(wsId, { includeArchived: true }),
      ];
      if (resolvedConn?.status === "connected" && resolvedConn.memberId) {
        postAuthTasks.push(actions.refreshDeviceGrants(wsId, memberId));
        postAuthTasks.push(
          actions.evaluateAutomationGrants(wsId, undefined, memberId),
        );
      }
      await Promise.allSettled(postAuthTasks);
      return granted;
    },

    async revokeDeviceExecution(grantId: string): Promise<void> {
      let revokedWorkspaceId: string | undefined;
      await runOperation(`deviceGrants:revoke:${grantId}`, async () => {
        const res = await transport.threadRpc<{
          grant?: DeviceExecutionGrant;
        }>("deviceGrant.revoke", { grantId });
        revokedWorkspaceId =
          res.grant?.workspaceId ??
          state.deviceGrants.find((g) => g.id === grantId)?.workspaceId ??
          state.activeWorkspaceId ??
          undefined;
        setState((prev) => ({
          ...prev,
          deviceGrants: res.grant
            ? upsertById(prev.deviceGrants, res.grant)
            : prev.deviceGrants.map((g) =>
                g.id === grantId
                  ? {
                      ...g,
                      status: "revoked" as const,
                      invalidatedAt: new Date().toISOString(),
                    }
                  : g,
              ),
        }));
      });
      if (revokedWorkspaceId && state.automations.length > 0) {
        void actions
          .evaluateAutomationGrants(revokedWorkspaceId)
          .catch(() => {});
      }
    },

    async refreshConnections(connectionId?: string): Promise<void> {
      if (!transport.isTauri()) return;
      const reqSeq = ++connectionsRequestSeq;
      await runOperation("refresh:connections", async () => {
        const rpcMethod = connectionId ? "connection.refresh" : "connection.list";
        const [wsList, localStatus, connRes] = await Promise.all([
          transport.listWorkspaces().catch(() => [] as WorkspaceSummary[]),
          transport.getLocalModeStatus().catch(() => null),
          transport
            .threadRpc<{ connections: WorkspaceConnection[] }>(
              rpcMethod,
              connectionId ? { connectionId } : {},
            )
            .catch(() => ({ connections: [] as WorkspaceConnection[] })),
        ]);

        if (reqSeq !== connectionsRequestSeq) {
          return;
        }

        let workspaceChangedTo: string | null = null;
        setState((prev) => {
          const workspacesById: Record<string, WorkspaceSummary> = {};
          for (const ws of wsList) {
            workspacesById[ws.id] = ws;
          }
          const connectionsById: Record<string, WorkspaceConnection> = {};
          for (const conn of connRes.connections) {
            connectionsById[conn.id] = conn;
          }

          const orderedIds = Array.from(
            new Set([
              ...connRes.connections.map((c) => c.id),
              ...wsList.map((w) => w.id),
              ...(localStatus?.initialized ||
              localStatus?.pgRunning ||
              localStatus?.nodeRunning
                ? ["local"]
                : []),
            ]),
          );

          const activeWorkspaceId = selectInitialActiveWorkspaceId({
            prevActiveWorkspaceId: prev.activeWorkspaceId,
            orderedIds,
            connectionsById,
            workspacesById,
            localStatus,
          });
          if (activeWorkspaceId !== prev.activeWorkspaceId) {
            workspaceChangedTo = activeWorkspaceId;
          }

          return {
            ...prev,
            workspacesById,
            connectionsById,
            workspaceOrder: orderedIds,
            localStatus,
            ...(activeWorkspaceId !== prev.activeWorkspaceId
              ? applyWorkspaceSwitchSlice(prev, activeWorkspaceId)
              : { activeWorkspaceId }),
          };
        });
        if (
          connRes.connections.some(
            (c) => c.status === "revoked" || c.status === "auth_required",
          )
        ) {
          actions.clearSearch();
        }
        if (workspaceChangedTo) {
          void actions.loadWorkspaceRepositories(workspaceChangedTo).catch(() => {});
          void actions.loadWorkspaceEnvironments(workspaceChangedTo).catch(() => {});
          void actions
            .loadProjectDefaultEnvironments(workspaceChangedTo)
            .catch(() => {});
          void actions
            .loadProjectDefaultDismissals(workspaceChangedTo)
            .catch(() => {});
          void actions.loadGitHubStatus(workspaceChangedTo).catch(() => null);
        }
        if (state.activeWorkspaceId) {
          void actions.refreshWorkspaceEnabledApps(state.activeWorkspaceId);
        }
      });
    },

    async forceRefreshConnections(connectionId?: string): Promise<void> {
      if (!transport.isTauri()) return;
      const reqSeq = ++connectionsRequestSeq;
      const initialActiveWs = state.activeWorkspaceId;
      const initialSwitchSeq = workspaceSwitchSeq;
      const reloadTargetWs = connectionId ?? initialActiveWs;
      await runOperation("refresh:connections", async () => {
        const [wsList, localStatus, connRes] = await Promise.all([
          transport.listWorkspaces().catch(() => [] as WorkspaceSummary[]),
          transport.getLocalModeStatus().catch(() => null),
          transport.threadRpc<{ connections: WorkspaceConnection[] }>(
            "connection.refresh",
            connectionId ? { connectionId } : {},
          ),
        ]);

        if (reqSeq !== connectionsRequestSeq) {
          return;
        }

        let workspaceChangedTo: string | null = null;
        setState((prev) => {
          const workspacesById: Record<string, WorkspaceSummary> = {};
          for (const ws of wsList) {
            workspacesById[ws.id] = ws;
          }
          const connectionsById: Record<string, WorkspaceConnection> = {};
          for (const conn of connRes.connections) {
            connectionsById[conn.id] = conn;
          }
          const orderedIds = Array.from(
            new Set([
              ...connRes.connections.map((c) => c.id),
              ...wsList.map((w) => w.id),
              ...(localStatus?.initialized ||
              localStatus?.pgRunning ||
              localStatus?.nodeRunning
                ? ["local"]
                : []),
            ]),
          );
          const activeWorkspaceId = selectInitialActiveWorkspaceId({
            prevActiveWorkspaceId: prev.activeWorkspaceId,
            orderedIds,
            connectionsById,
            workspacesById,
            localStatus,
          });
          if (activeWorkspaceId !== prev.activeWorkspaceId) {
            workspaceChangedTo = activeWorkspaceId;
          }
          return {
            ...prev,
            workspacesById,
            connectionsById,
            workspaceOrder: orderedIds,
            localStatus,
            ...(activeWorkspaceId !== prev.activeWorkspaceId
              ? applyWorkspaceSwitchSlice(prev, activeWorkspaceId)
              : { activeWorkspaceId }),
          };
        });
        if (
          connRes.connections.some(
            (c) => c.status === "revoked" || c.status === "auth_required",
          )
        ) {
          actions.clearSearch();
        }
        if (workspaceChangedTo) {
          void actions.loadWorkspaceRepositories(workspaceChangedTo).catch(() => {});
          void actions.loadWorkspaceEnvironments(workspaceChangedTo).catch(() => {});
          void actions
            .loadProjectDefaultEnvironments(workspaceChangedTo)
            .catch(() => {});
          void actions
            .loadProjectDefaultDismissals(workspaceChangedTo)
            .catch(() => {});
          void actions.loadGitHubStatus(workspaceChangedTo).catch(() => null);
        }
        const appsTargetWs = connectionId ?? state.activeWorkspaceId;
        if (appsTargetWs) {
          pendingRecoveryRetry.delete(appsTargetWs);
          attemptedEnabledAppsWhenConnected.delete(appsTargetWs);
          void actions.refreshWorkspaceEnabledApps(appsTargetWs);
        }
        if (
          reloadTargetWs &&
          workspaceSwitchSeq === initialSwitchSeq &&
          state.activeWorkspaceId === reloadTargetWs &&
          state.activeInlineView === "app" &&
          state.oauthFlow === null
        ) {
          void transport.reloadInlineWorkspaceView?.(reloadTargetWs).catch(() => {});
        }
      });
    },

    async refreshProviders(): Promise<void> {
      if (!transport.isTauri()) return;
      const reqSeq = ++nextCatalogSeq;
      await runOperation("refresh:providers", async () => {
        const res = await transport.threadRpc<{
          providers: DriverCapabilities[];
          catalogs?: Readonly<Record<string, ProviderModelDiscoveryEntry>>;
          overrides?: ProviderOverridesMap;
        }>("provider.list", {});
        if (reqSeq < appliedAllCatalogSeq) return;
        const providersList = res.providers ?? [];
        setState((prev) => {
          const providersById: Record<string, DriverCapabilities> = {
            ...prev.providersById,
          };
          const providerOrder: string[] = [];
          for (const p of providersList) {
            providerOrder.push(p.id);
            if (canApplyProviderCatalog(p.id, reqSeq)) {
              providersById[p.id] = p;
            }
          }
          for (const existingId of prev.providerOrder) {
            if (!providerOrder.includes(existingId)) {
              providerOrder.push(existingId);
            }
          }
          const nextCatalogs = { ...prev.providerCatalogs };
          const nextHealth = { ...prev.providerHealthById };
          const nextOverrides: ProviderOverridesMap = {
            ...prev.providerOverrides,
            ...(res.overrides ?? {}),
          };
          let catalogsUpdated = false;
          if (res.catalogs) {
            for (const [id, entry] of Object.entries(res.catalogs)) {
              if (canApplyProviderCatalog(id, reqSeq)) {
                nextCatalogs[id] = entry;
                if (entry.health) {
                  nextHealth[id] = entry.health;
                }
                catalogsUpdated = true;
              }
            }
          }
          return {
            ...prev,
            providersById,
            providerOrder,
            providerHealthById: nextHealth,
            providerOverrides: nextOverrides,
            ...(catalogsUpdated ? { providerCatalogs: nextCatalogs } : {}),
          };
        });
        markCatalogApplied(undefined, reqSeq);
      });
    },

    async probeProviders(providerId?: string): Promise<void> {
      if (!transport.isTauri()) return;
      const reqSeq = ++nextCatalogSeq;
      await runOperation("providers:probe", async () => {
        const res = await transport.threadRpc<ProviderProbeResult>(
          "provider.probe",
          providerId ? { providerId } : {},
        );
        if (!providerId && reqSeq < appliedAllCatalogSeq) return;
        if (
          providerId &&
          !canApplyProviderCatalog(providerId, reqSeq)
        ) {
          return;
        }
        setState((prev) => {
          const nextHealth: Record<string, DriverHealth> = {
            ...prev.providerHealthById,
          };
          const nextProvidersById = { ...prev.providersById };
          const nextOrder = [...prev.providerOrder];
          const nextOverrides: ProviderOverridesMap = {
            ...prev.providerOverrides,
            ...(res.overrides ?? {}),
          };
          const nextCatalogs = { ...prev.providerCatalogs };
          let catalogsUpdated = false;

          if (res.probes) {
            for (const [id, health] of Object.entries(res.probes)) {
              if (canApplyProviderCatalog(id, reqSeq)) {
                nextHealth[id] = health;
              }
              if (typeof health.overridePath === "string" && health.overridePath) {
                nextOverrides[id] = health.overridePath;
              }
            }
          }
          if (Array.isArray(res.providers)) {
            for (const entry of res.providers) {
              if (canApplyProviderCatalog(entry.capabilities.id, reqSeq)) {
                nextProvidersById[entry.capabilities.id] = entry.capabilities;
                nextHealth[entry.capabilities.id] = entry.health;
              }
              if (
                typeof entry.health.overridePath === "string" &&
                entry.health.overridePath
              ) {
                nextOverrides[entry.capabilities.id] = entry.health.overridePath;
              }
              if (!nextOrder.includes(entry.capabilities.id)) {
                nextOrder.push(entry.capabilities.id);
              }
            }
          }
          if (res.catalogs) {
            for (const [id, entry] of Object.entries(res.catalogs)) {
              if (canApplyProviderCatalog(id, reqSeq)) {
                nextCatalogs[id] = entry;
                if (entry.health) {
                  nextHealth[id] = entry.health;
                }
                catalogsUpdated = true;
              }
            }
          }

          return {
            ...prev,
            providersById: nextProvidersById,
            providerOrder: nextOrder,
            providerHealthById: nextHealth,
            providerOverrides: nextOverrides,
            ...(catalogsUpdated ? { providerCatalogs: nextCatalogs } : {}),
          };
        });
        markCatalogApplied(providerId, reqSeq);
      });
    },

    async refreshProviderCatalog(
      providerId?: string,
      forceRefresh?: boolean,
    ): Promise<void> {
      if (!transport.isTauri()) return;
      await runOperation("providers:catalog", () =>
        fetchProviderCatalog(providerId, forceRefresh),
      );
    },

    async refreshProviderUsage(
      providerId: "agy" | "codex" | "claude" = "agy",
    ): Promise<ProviderUsageResult | null> {
      if (!transport.isTauri()) return null;
      return runOperation(`providers:usage:${providerId}`, async () => {
        const res = await transport.threadRpc<ProviderUsageResult>(
          "provider.usage",
          { providerId },
        );
        setState((prev) => ({
          ...prev,
          providerUsageById: {
            ...prev.providerUsageById,
            [res.providerId]: res,
          },
        }));
        return res;
      });
    },

    async refreshWorkspaceMetadata(workspaceId?: string): Promise<void> {
      if (!transport.isTauri()) return;
      await runOperation("refresh:metadata", async () => {
        const { workspaceId: wsId, memberId } =
          getActiveWorkspaceScope(workspaceId);
        const [folders, probes] = await Promise.all([
          transport.listGrantedFolders(wsId, memberId).catch(() => [] as string[]),
          transport.probeClis().catch(() => [] as CliProbeResult[]),
        ]);
        setState((prev) => {
          const nextFoldersByWs = wsId
            ? {
                ...prev.grantedFoldersByWorkspace,
                [wsId]: folders,
              }
            : prev.grantedFoldersByWorkspace;
          const isTargetActive = !wsId || prev.activeWorkspaceId === wsId;
          return {
            ...prev,
            grantedFoldersByWorkspace: nextFoldersByWs,
            ...(isTargetActive ? { grantedFolders: folders } : {}),
            cliProbes: probes,
          };
        });
      });
    },

    async refreshNotificationPrefs(): Promise<DesktopPrefsResponse | null> {
      if (!transport.isTauri()) return null;
      return runOperation("prefs:notifications", async () => {
        const res = await transport.getNotificationPrefs();
        setState((prev) => ({
          ...prev,
          notificationPrefs: res.prefs,
          keepRunningInTray: res.keepRunningInTray,
        }));
        return res;
      });
    },

    async saveNotificationPrefs(
      prefs: NotificationPrefs,
      keepRunningInTray?: boolean,
    ): Promise<DesktopPrefsResponse> {
      return runOperation("prefs:notifications", async () => {
        const res = await transport.setNotificationPrefs(
          prefs,
          keepRunningInTray,
        );
        setState((prev) => ({
          ...prev,
          notificationPrefs: res.prefs,
          keepRunningInTray: res.keepRunningInTray,
        }));
        return res;
      });
    },

    async syncAttentionBadge(count: number): Promise<void> {
      if (!transport.isTauri()) return;
      await transport.setAttentionBadge(count).catch(() => {});
    },

    async refreshWorkspaceApprovals(workspaceId: string): Promise<void> {
      if (!transport.isTauri()) return;
      const fetched = await transport.listApprovals(workspaceId).catch(() => null);
      if (!fetched) return;
      const scoped = fetched.filter((a) => a.workspaceId === workspaceId);
      setState((prev) => ({
        ...prev,
        approvalsByWorkspaceId: {
          ...prev.approvalsByWorkspaceId,
          [workspaceId]: scoped,
        },
        ...(prev.activeWorkspaceId === workspaceId ? { approvals: scoped } : {}),
      }));
    },

    async refreshApprovalsAcrossWorkspaces(
      workspaceIds?: readonly string[],
    ): Promise<void> {
      if (!transport.isTauri()) return;
      const targets = Array.from(
        new Set(workspaceIds ?? state.workspaceOrder),
      ).filter(Boolean);
      if (targets.length === 0) return;
      await Promise.allSettled(
        targets.map((wsId) => actions.refreshWorkspaceApprovals(wsId)),
      );
    },

    async refreshOperationalLists(workspaceId?: string): Promise<void> {
      if (!transport.isTauri()) return;
      const filterId = workspaceId ?? state.activeWorkspaceId ?? undefined;
      const reqSeq = ++operationalListRequestSeq;
      await runOperation("refresh:ops", async () => {
        const [rawApprovals, rawAutomations, rawRuns] = await Promise.all([
          transport.listApprovals(filterId).catch(() => []),
          transport.listAutomations(filterId).catch(() => []),
          transport.listRuns(filterId).catch(() => []),
        ]);
        if (filterId) {
          void actions
            .loadWorkspaceEnvironments(filterId, { includeArchived: true })
            .catch(() => {});
        }

        const approvals = filterId
          ? rawApprovals.filter((a) => a.workspaceId === filterId)
          : rawApprovals;
        const automations = filterId
          ? rawAutomations.filter((a) => a.workspaceId === filterId)
          : rawAutomations;
        const runs = filterId
          ? rawRuns.filter((r) => r.workspaceId === filterId)
          : rawRuns;

        setState((prev) => {
          const nextApprovalsByWs = { ...prev.approvalsByWorkspaceId };
          if (filterId) {
            nextApprovalsByWs[filterId] = approvals;
          } else {
            const grouped: Record<string, ApprovalWithWorkspace[]> = {};
            for (const item of approvals) {
              const list = grouped[item.workspaceId] ?? [];
              list.push(item);
              grouped[item.workspaceId] = list;
            }
            for (const [wsId, list] of Object.entries(grouped)) {
              nextApprovalsByWs[wsId] = list;
            }
          }

          const isStale =
            reqSeq !== operationalListRequestSeq ||
            (filterId !== undefined &&
              prev.activeWorkspaceId !== null &&
              prev.activeWorkspaceId !== filterId);
          if (isStale) {
            return {
              ...prev,
              approvalsByWorkspaceId: nextApprovalsByWs,
            };
          }

          return {
            ...prev,
            approvals,
            approvalsByWorkspaceId: nextApprovalsByWs,
            automations,
            runs,
          };
        });
        const evalWorkspaceId = filterId ?? state.activeWorkspaceId ?? undefined;
        if (evalWorkspaceId && automations.length > 0) {
          const wsSchedules = automations
            .filter((a) => a.workspaceId === evalWorkspaceId)
            .map((a) => a.schedule);
          if (wsSchedules.length > 0) {
            void actions
              .evaluateAutomationGrants(evalWorkspaceId, wsSchedules)
              .catch(() => {});
          }
        } else if (evalWorkspaceId) {
          setState((prev) =>
            prev.activeWorkspaceId === evalWorkspaceId
              ? { ...prev, automationAuthByScheduleId: {} }
              : prev,
          );
        }
      });
    },

    async triggerAutomation(
      workspaceId: string,
      scheduleId: string,
    ): Promise<{ readonly run: ScheduledJobRun; readonly threadId: string | null }> {
      return runOperation(`automation:trigger:${scheduleId}`, async () => {
        const res = await transport.threadRpc<{
          run: ScheduledJobRun;
          threadId: string | null;
        }>("automation.trigger", { workspaceId, scheduleId });
        actions.showToast("Automation triggered");
        await actions
          .refreshOperationalLists(state.activeWorkspaceId ?? workspaceId)
          .catch(() => {});
        if (res.threadId) {
          void actions.refreshThreads(workspaceId).catch(() => {});
        }
        return res;
      });
    },

    async pauseAutomation(
      workspaceId: string,
      scheduleId: string,
      expectedVersion: number,
      reason?: string,
    ): Promise<ScheduledJob> {
      return runOperation(`automation:pause:${scheduleId}`, async () => {
        const res = await transport.threadRpc<{ schedule: ScheduledJob }>(
          "automation.pause",
          {
            workspaceId,
            scheduleId,
            expectedVersion,
            ...(reason ? { reason } : {}),
          },
        );
        setState((prev) => ({
          ...prev,
          automations: prev.automations.map((item) =>
            item.workspaceId === workspaceId &&
            item.schedule.id === scheduleId
              ? { ...item, schedule: res.schedule }
              : item,
          ),
        }));
        await actions
          .refreshOperationalLists(state.activeWorkspaceId ?? workspaceId)
          .catch(() => {});
        return res.schedule;
      });
    },

    async resumeAutomation(
      workspaceId: string,
      scheduleId: string,
      expectedVersion: number,
    ): Promise<ScheduledJob> {
      return runOperation(`automation:resume:${scheduleId}`, async () => {
        const res = await transport.threadRpc<{ schedule: ScheduledJob }>(
          "automation.resume",
          { workspaceId, scheduleId, expectedVersion },
        );
        setState((prev) => ({
          ...prev,
          automations: prev.automations.map((item) =>
            item.workspaceId === workspaceId &&
            item.schedule.id === scheduleId
              ? { ...item, schedule: res.schedule }
              : item,
          ),
        }));
        await actions
          .refreshOperationalLists(state.activeWorkspaceId ?? workspaceId)
          .catch(() => {});
        return res.schedule;
      });
    },

    async jumpToAutomationThread(
      threadId: string,
      workspaceId?: string,
    ): Promise<void> {
      const prevWs = state.activeWorkspaceId;
      const targetWs =
        workspaceId ??
        state.threadsById[threadId]?.workspaceConnectionId ??
        prevWs ??
        "local";
      const prevThreadId = prevWs ? state.activeThreadIdByWorkspace[prevWs] : null;
      if (prevThreadId && prevThreadId !== threadId) {
        void actions.flushDraft(prevThreadId);
        void actions.flushScrollOffset(prevThreadId);
      }
      const switchSeq =
        prevWs !== targetWs ? ++workspaceSwitchSeq : workspaceSwitchSeq;
      if (prevWs !== targetWs) {
        actions.clearSearch();
        operationalListRequestSeq += 1;
      }
      setState((prev) => ({
        ...prev,
        ...applyWorkspaceSwitchSlice(prev, targetWs),
        activeInlineView: "threads",
        activeThreadIdByWorkspace: {
          ...prev.activeThreadIdByWorkspace,
          [targetWs]: threadId,
        },
      }));
      if (transport.isTauri() && prevWs !== targetWs) {
        await Promise.allSettled([
          actions.refreshThreads(targetWs),
          actions.refreshOperationalLists(targetWs),
        ]);
      }
      if (
        switchSeq !== workspaceSwitchSeq ||
        state.activeWorkspaceId !== targetWs
      ) {
        return;
      }
      await actions.selectThread(threadId);
    },

    async handleNotificationClicked(
      payload: NotificationClickedPayload,
    ): Promise<void> {
      const targetWs = payload.workspaceId ?? undefined;
      if (payload.threadId) {
        await actions.jumpToAutomationThread(payload.threadId, targetWs);
        return;
      }
      if (targetWs && targetWs !== state.activeWorkspaceId) {
        await actions.selectWorkspace(targetWs);
      }
      if (
        payload.view === "approvals" ||
        payload.view === "automations" ||
        payload.view === "settings" ||
        payload.view === "threads" ||
        payload.view === "app"
      ) {
        actions.setInlineView(payload.view);
      }
    },

    async handleTrayAction(payload: TrayActionPayload): Promise<void> {
      if (payload.action === "approvals") {
        actions.setInlineView("approvals");
        return;
      }
      if (payload.action === "new_thread") {
        const wsId =
          state.activeWorkspaceId ?? state.workspaceOrder[0] ?? "local";
        await actions.startNewThreadDraft(wsId);
      }
    },

    async refreshThreads(workspaceConnectionId?: string): Promise<void> {
      if (!transport.isTauri()) return;
      const targetWs = workspaceConnectionId ?? state.activeWorkspaceId ?? undefined;
      const opKey = `refresh:threads:${targetWs ?? "all"}`;
      await runOperation(opKey, async () => {
        const res = await transport.threadRpc<{ threads: ThreadSummary[] }>(
          "thread.list",
          targetWs ? { workspaceConnectionId: targetWs } : {},
        );
        const threadsList = res.threads ?? [];
        setState((prev) => {
          const nextThreadsById = { ...prev.threadsById };
          const grouped: Record<string, ThreadSummary[]> = {};

          for (const t of threadsList) {
            nextThreadsById[t.id] = t;
            const list = grouped[t.workspaceConnectionId] ?? [];
            list.push(t);
            grouped[t.workspaceConnectionId] = list;
          }

          const nextThreadIdsByWorkspace = { ...prev.threadIdsByWorkspace };
          if (targetWs) {
            nextThreadIdsByWorkspace[targetWs] = sortThreads(
              grouped[targetWs] ?? [],
            );
          } else {
            for (const [wsId, list] of Object.entries(grouped)) {
              nextThreadIdsByWorkspace[wsId] = sortThreads(list);
            }
          }

          const nextActiveByWs = { ...prev.activeThreadIdByWorkspace };
          if (targetWs && prev.composeModeByWorkspace[targetWs] !== "draft") {
            const ids = nextThreadIdsByWorkspace[targetWs] ?? [];
            const currentActive = nextActiveByWs[targetWs];
            const nextView = {
              threadsById: nextThreadsById,
              stagedAttachmentsByThread: prev.stagedAttachmentsByThread,
              viewStateByThread: prev.viewStateByThread,
            };
            if (
              !currentActive ||
              !ids.includes(currentActive) ||
              !isThreadSelectable(nextView, currentActive)
            ) {
              nextActiveByWs[targetWs] = findFirstVisibleThreadId(
                nextView,
                ids,
              );
            }
          }

          return {
            ...prev,
            threadsById: nextThreadsById,
            threadIdsByWorkspace: nextThreadIdsByWorkspace,
            activeThreadIdByWorkspace: nextActiveByWs,
          };
        });
      });
    },

    async selectWorkspace(workspaceId: string): Promise<void> {
      const prevWs = state.activeWorkspaceId;
      const prevThreadId =
        prevWs && prevWs !== workspaceId
          ? state.activeThreadIdByWorkspace[prevWs]
          : null;
      if (prevThreadId) {
        void actions.flushDraft(prevThreadId);
        void actions.flushScrollOffset(prevThreadId);
        if (transport.isTauri()) {
          void actions.unsubscribeThread(prevThreadId).catch(() => {});
        }
      }
      if (prevWs && prevWs !== workspaceId && transport.isTauri()) {
        void actions.unsubscribeWorkspace(prevWs).catch(() => {});
      }
      actions.clearSearch();
      const switchSeq = ++workspaceSwitchSeq;
      operationalListRequestSeq += 1;
      setState((prev) => ({
        ...prev,
        ...applyWorkspaceSwitchSlice(prev, workspaceId),
      }));
      if (transport.isTauri()) {
        void actions.refreshWorkspaceEnabledApps(workspaceId);
        void loadWorkspaceDraftAndDefaults(workspaceId).catch(() => null);
        void actions.refreshWorkspaceMetadata(workspaceId).catch(() => {});
        void actions.loadWorkspaceRepositories(workspaceId).catch(() => {});
        void actions.loadWorkspaceEnvironments(workspaceId).catch(() => {});
        void actions
          .loadProjectDefaultEnvironments(workspaceId)
          .catch(() => {});
        void actions
          .loadProjectDefaultDismissals(workspaceId)
          .catch(() => {});
        void actions.loadGitHubStatus(workspaceId).catch(() => null);
        await Promise.all([
          actions.refreshThreads(workspaceId),
          actions.subscribeWorkspace(workspaceId).catch(() => null),
          actions.refreshOperationalLists(workspaceId),
        ]);
        if (
          switchSeq !== workspaceSwitchSeq ||
          state.activeWorkspaceId !== workspaceId
        ) {
          return;
        }
        if (state.composeModeByWorkspace[workspaceId] !== "draft") {
          const curActive = state.activeThreadIdByWorkspace[workspaceId];
          const activeTid =
            curActive && isThreadSelectable(state, curActive)
              ? curActive
              : findFirstVisibleThreadId(
                  state,
                  state.threadIdsByWorkspace[workspaceId] ?? [],
                );
          if (activeTid) {
            await actions.selectThread(activeTid);
          }
        }
      }
    },

    async searchThreads(
      query: string,
      workspaceConnectionId: string | null | undefined = state.activeWorkspaceId,
    ): Promise<readonly ThreadSearchHit[]> {
      const reqSeq = ++searchRequestSeq;
      setState((prev) => ({
        ...prev,
        searchQuery: query,
        ...(query.trim() ? {} : { searchResults: [] }),
      }));
      if (!query.trim()) {
        return [];
      }
      if (!transport.isTauri()) {
        return state.searchResults;
      }
      const scopedWsId =
        typeof workspaceConnectionId === "string" &&
        workspaceConnectionId.trim().length > 0
          ? workspaceConnectionId.trim()
          : undefined;
      return runOperation("threads:search", async () => {
        const res = await transport.threadRpc<{
          results: ThreadSearchHit[];
        }>("thread.search", {
          query: query.trim(),
          ...(scopedWsId ? { workspaceConnectionId: scopedWsId } : {}),
          limit: 25,
        });
        if (reqSeq !== searchRequestSeq) {
          return [];
        }
        const results = res.results ?? [];
        setState((prev) => {
          if (reqSeq !== searchRequestSeq) return prev;
          return {
            ...prev,
            searchResults: results,
          };
        });
        return results;
      });
    },

    clearSearch() {
      searchRequestSeq += 1;
      setState((prev) => {
        if (prev.searchQuery === "" && prev.searchResults.length === 0) {
          return prev;
        }
        return {
          ...prev,
          searchQuery: "",
          searchResults: [],
        };
      });
    },

    async jumpToSearchHit(hit: ThreadSearchHit): Promise<void> {
      const prevWs = state.activeWorkspaceId;
      const wsId = hit.thread.workspaceConnectionId;
      const prevThreadId = prevWs ? state.activeThreadIdByWorkspace[prevWs] : null;
      if (prevThreadId && prevThreadId !== hit.thread.id) {
        void actions.flushDraft(prevThreadId);
        void actions.flushScrollOffset(prevThreadId);
      }
      const ensureHitInState = () => {
        setState((prev) => {
          const nextThreadsById = {
            ...prev.threadsById,
            [hit.thread.id]: prev.threadsById[hit.thread.id] ?? hit.thread,
          };
          const existingIds = prev.threadIdsByWorkspace[wsId] ?? [];
          const wsThreads = Array.from(new Set([...existingIds, hit.thread.id]))
            .map((id) => nextThreadsById[id])
            .filter((t): t is ThreadSummary => Boolean(t));
          return {
            ...prev,
            ...applyWorkspaceSwitchSlice(prev, wsId),
            activeInlineView: "threads",
            composeModeByWorkspace: {
              ...prev.composeModeByWorkspace,
              [wsId]: "thread",
            },
            threadsById: nextThreadsById,
            threadIdsByWorkspace: {
              ...prev.threadIdsByWorkspace,
              [wsId]: sortThreads(wsThreads),
            },
            activeThreadIdByWorkspace: {
              ...prev.activeThreadIdByWorkspace,
              [wsId]: hit.thread.id,
            },
          };
        });
      };

      const switchSeq = prevWs !== wsId ? ++workspaceSwitchSeq : workspaceSwitchSeq;
      if (prevWs !== wsId) {
        actions.clearSearch();
        operationalListRequestSeq += 1;
      }
      ensureHitInState();
      if (transport.isTauri() && prevWs !== wsId) {
        await Promise.allSettled([
          actions.refreshThreads(wsId),
          actions.refreshOperationalLists(wsId),
        ]);
        if (switchSeq !== workspaceSwitchSeq || state.activeWorkspaceId !== wsId) {
          return;
        }
        ensureHitInState();
      }
      if (switchSeq !== workspaceSwitchSeq || state.activeWorkspaceId !== wsId) {
        return;
      }
      await actions.selectThread(hit.thread.id);
    },

    async selectThread(threadId: string): Promise<void> {
      const switchSeqAtStart = workspaceSwitchSeq;
      const selectSeq = ++threadSelectSeq;
      const existingThread = state.threadsById[threadId];
      scheduleProviderCatalog(resolveThreadProviderId(existingThread));
      const existingVs = state.viewStateByThread[threadId];
      const prevWs =
        existingThread?.workspaceConnectionId ?? state.activeWorkspaceId;
      const prevThreadId = prevWs
        ? state.activeThreadIdByWorkspace[prevWs]
        : null;
      if (prevThreadId && prevThreadId !== threadId) {
        void actions.flushDraft(prevThreadId);
        void actions.flushScrollOffset(prevThreadId);
        if (transport.isTauri()) {
          void actions.unsubscribeThread(prevThreadId).catch(() => {});
        }
      }

      const preOpenReadSeq =
        existingVs?.lastReadSeq ?? existingThread?.lastReadSeq;
      const preOpenLastSeq =
        state.lastSeqByThread[threadId] ?? existingThread?.lastSeq ?? 0;
      const initialCutoff =
        preOpenReadSeq !== undefined && preOpenLastSeq > preOpenReadSeq
          ? preOpenReadSeq
          : null;

      if (existingThread) {
        const targetWs = existingThread.workspaceConnectionId;
        const changingWorkspace =
          state.activeWorkspaceId !== null && state.activeWorkspaceId !== targetWs;
        if (changingWorkspace) {
          if (state.activeWorkspaceId && transport.isTauri()) {
            void actions
              .unsubscribeWorkspace(state.activeWorkspaceId)
              .catch(() => {});
          }
          actions.clearSearch();
          operationalListRequestSeq += 1;
        }
        setState((prev) => ({
          ...prev,
          ...applyWorkspaceSwitchSlice(prev, targetWs),
          activeInlineView: "threads",
          composeModeByWorkspace: {
            ...prev.composeModeByWorkspace,
            [targetWs]: "thread",
          },
          activeThreadIdByWorkspace: {
            ...prev.activeThreadIdByWorkspace,
            [targetWs]: threadId,
          },
          unreadCutoffSeqByThread: {
            ...prev.unreadCutoffSeqByThread,
            [threadId]: initialCutoff,
          },
        }));
        if (changingWorkspace && transport.isTauri()) {
          void actions.subscribeWorkspace(targetWs).catch(() => {});
        }
      }

      if (!transport.isTauri()) return;
      await actions.subscribeThread(threadId);
      if (
        switchSeqAtStart !== workspaceSwitchSeq ||
        selectSeq !== threadSelectSeq
      ) {
        return;
      }
      const snapVs = state.viewStateByThread[threadId];
      const snapThread = state.threadsById[threadId];
      const baselineReadSeq =
        preOpenReadSeq ?? snapVs?.lastReadSeq ?? snapThread?.lastReadSeq ?? 0;
      const lastSeq =
        state.lastSeqByThread[threadId] ?? snapThread?.lastSeq ?? 0;
      const hasUnread =
        lastSeq > baselineReadSeq || (snapThread?.unreadCount ?? 0) > 0;

      setState((prev) => ({
        ...prev,
        unreadCutoffSeqByThread: {
          ...prev.unreadCutoffSeqByThread,
          [threadId]: lastSeq > baselineReadSeq ? baselineReadSeq : null,
        },
      }));

      if (lastSeq > 0 && hasUnread) {
        await actions.markRead(threadId, lastSeq);
      }
    },

    async loadThread(threadId: string): Promise<ThreadSnapshot> {
      const revToken = getThreadRevocationToken(threadId);
      return runOperation(
        `thread:load:${threadId}`,
        async () => {
          const res = await transport.threadRpc<{ snapshot: ThreadSnapshot }>(
            "thread.get",
            { threadId },
          );
          if (
            isThreadRevokedSince(
              threadId,
              revToken,
              res.snapshot.thread.workspaceConnectionId,
            )
          ) {
            return res.snapshot;
          }
          setState((prev) => applySnapshotToState(prev, res.snapshot));
          return res.snapshot;
        },
        { threadId },
      );
    },

    async loadOlderMessages(
      threadId: string,
    ): Promise<ThreadGetMessagesResult | null> {
      const beforeSeq = state.oldestMessageSeqByThread[threadId];
      if (
        beforeSeq === null ||
        beforeSeq === undefined ||
        !state.hasMoreMessagesByThread[threadId]
      ) {
        return null;
      }
      const revToken = getThreadRevocationToken(threadId);
      return runOperation(
        `thread:older:${threadId}`,
        async () => {
          const res = await transport.threadRpc<ThreadGetMessagesResult>(
            "thread.getMessages",
            { threadId, beforeSeq, limit: 200 },
          );
          if (isThreadRevokedSince(threadId, revToken)) {
            return res;
          }
          setState((prev) => ({
            ...prev,
            messagesByThread: {
              ...prev.messagesByThread,
              [threadId]: mergeMessages(
                prev.messagesByThread[threadId] ?? [],
                res.messages,
              ),
            },
            toolCallsByThread: {
              ...prev.toolCallsByThread,
              [threadId]: mergeToolCalls(
                prev.toolCallsByThread[threadId] ?? [],
                res.toolCalls ?? [],
              ),
            },
            hasMoreMessagesByThread: {
              ...prev.hasMoreMessagesByThread,
              [threadId]: res.hasMore,
            },
            oldestMessageSeqByThread: {
              ...prev.oldestMessageSeqByThread,
              [threadId]: res.oldestSeq,
            },
          }));
          return res;
        },
        { threadId },
      );
    },

    async loadFullMessage(
      threadId: string,
      messageId: string,
    ): Promise<ThreadGetMessageBlobResult> {
      const revToken = getThreadRevocationToken(threadId);
      const existingMsg = state.messagesByThread[threadId]?.find(
        (m) => m.id === messageId,
      );
      return runOperation(
        `thread:blob:${messageId}`,
        async () => {
          const firstRes = await transport.threadRpc<ThreadGetMessageBlobResult>(
            "thread.getMessageBlob",
            { threadId, messageId, field: "text" },
          );
          if (isThreadRevokedSince(threadId, revToken)) {
            return firstRes;
          }
          let fullText = firstRes.text ?? "";
          let totalByteLen = firstRes.totalByteLen ?? firstRes.byteLen;
          let hasMore = Boolean(firstRes.hasMore);
          let nextOffset = firstRes.nextOffset ?? null;

          while (hasMore && nextOffset !== null && nextOffset !== undefined) {
            if (isThreadRevokedSince(threadId, revToken)) {
              return firstRes;
            }
            const chunk = await transport.threadRpc<ThreadGetMessageBlobResult>(
              "thread.getMessageBlob",
              { threadId, messageId, field: "text", offset: nextOffset },
            );
            if (isThreadRevokedSince(threadId, revToken)) {
              return firstRes;
            }
            if (chunk.text) {
              fullText += chunk.text;
            }
            if (chunk.totalByteLen !== undefined) {
              totalByteLen = chunk.totalByteLen;
            }
            hasMore = Boolean(chunk.hasMore);
            const prevOffset = nextOffset;
            nextOffset = chunk.nextOffset ?? null;
            if (nextOffset !== null && nextOffset <= prevOffset) {
              break;
            }
          }
          const textComplete = !hasMore;

          let fullReasoning = firstRes.reasoning;
          let reasoningTotalByteLen = firstRes.reasoningTotalByteLen;
          let reasoningComplete =
            firstRes.reasoning !== undefined &&
            firstRes.reasoningHasMore !== true;

          const shouldFetchReasoning =
            firstRes.reasoningHasMore === true ||
            (Boolean(existingMsg?.content.reasoningTruncated) &&
              firstRes.reasoning === undefined);

          if (shouldFetchReasoning) {
            let rOffset: number | null = 0;
            let rHasMore = true;
            let rAcc = "";
            while (rHasMore && rOffset !== null && rOffset !== undefined) {
              if (isThreadRevokedSince(threadId, revToken)) {
                return firstRes;
              }
              const rChunk: ThreadGetMessageBlobResult =
                await transport.threadRpc<ThreadGetMessageBlobResult>(
                  "thread.getMessageBlob",
                  {
                    threadId,
                    messageId,
                    field: "reasoning",
                    ...(rOffset > 0 ? { offset: rOffset } : {}),
                  },
                );
              if (isThreadRevokedSince(threadId, revToken)) {
                return firstRes;
              }
              if (rChunk.reasoning !== undefined) {
                rAcc += rChunk.reasoning;
              }
              if (rChunk.reasoningTotalByteLen !== undefined) {
                reasoningTotalByteLen = rChunk.reasoningTotalByteLen;
              } else if (rChunk.totalByteLen !== undefined) {
                reasoningTotalByteLen = rChunk.totalByteLen;
              }
              rHasMore = Boolean(rChunk.reasoningHasMore ?? rChunk.hasMore);
              const prevROffset = rOffset;
              rOffset = rChunk.nextOffset ?? null;
              if (rOffset !== null && rOffset <= prevROffset) {
                break;
              }
            }
            fullReasoning = rAcc;
            reasoningComplete = !rHasMore;
          }

          if (isThreadRevokedSince(threadId, revToken)) {
            return firstRes;
          }

          setState((prev) => {
            const list = prev.messagesByThread[threadId] ?? [];
            const nextList = list.map((m) =>
              m.id === messageId
                ? {
                    ...m,
                    content: {
                      ...m.content,
                      text: fullText,
                      ...(textComplete ? { truncated: false } : {}),
                      byteLen: totalByteLen,
                      ...(fullReasoning !== undefined
                        ? {
                            reasoning: fullReasoning,
                            ...(reasoningComplete
                              ? { reasoningTruncated: false }
                              : {}),
                            ...(reasoningTotalByteLen !== undefined
                              ? { reasoningByteLen: reasoningTotalByteLen }
                              : {}),
                          }
                        : {}),
                    },
                  }
                : m,
            );
            return {
              ...prev,
              messagesByThread: {
                ...prev.messagesByThread,
                [threadId]: nextList,
              },
            };
          });
          return {
            ...firstRes,
            text: fullText,
            ...(fullReasoning !== undefined ? { reasoning: fullReasoning } : {}),
            byteLen: totalByteLen,
            totalByteLen,
            nextOffset: null,
            hasMore: !textComplete,
            ...(reasoningTotalByteLen !== undefined
              ? { reasoningTotalByteLen }
              : {}),
            ...(shouldFetchReasoning || firstRes.reasoningHasMore !== undefined
              ? { reasoningHasMore: !reasoningComplete }
              : {}),
          };
        },
        { threadId },
      );
    },

    async subscribeWorkspace(
      workspaceConnectionId: string,
    ): Promise<WorkspaceSubscribeResult> {
      const wsRevToken = getWorkspaceRevocationToken(workspaceConnectionId);
      return runOperation(
        `ws:sub:${workspaceConnectionId}`,
        async () => {
          const epoch =
            (subEpochByWorkspace.get(workspaceConnectionId) ?? 0) + 1;
          subEpochByWorkspace.set(workspaceConnectionId, epoch);

          let localHandle: TauriChannelHandle | null = null;
          const disposeLocalChannel = () => {
            if (localHandle) {
              if (
                channelHandlesByWorkspace.get(workspaceConnectionId) ===
                localHandle
              ) {
                channelHandlesByWorkspace.delete(workspaceConnectionId);
              }
              localHandle.dispose();
              localHandle = null;
            }
          };

          disposeWorkspaceChannel(workspaceConnectionId);
          const prevSub = state.workspaceSubByWorkspace[workspaceConnectionId];
          if (prevSub) {
            setState((prev) => ({
              ...prev,
              workspaceSubByWorkspace: {
                ...prev.workspaceSubByWorkspace,
                [workspaceConnectionId]: null,
              },
            }));
            if (transport.isTauri()) {
              await transport
                .threadRpc("workspace.unsubscribe", {
                  workspaceConnectionId,
                  subscriptionId: prevSub.subscriptionId,
                })
                .catch(() => {});
              if (
                subEpochByWorkspace.get(workspaceConnectionId) !== epoch ||
                isWorkspaceRevokedSince(workspaceConnectionId, wsRevToken)
              ) {
                return {
                  subscriptionId: prevSub.subscriptionId,
                  epoch,
                  threads: [],
                };
              }
            }
          }

          let buffering = true;
          const buffered: WorkspaceStreamEvent[] = [];

          const res = await transport.threadRpc<
            WorkspaceSubscribeResult,
            WorkspaceStreamEvent
          >(
            "workspace.subscribe",
            { workspaceConnectionId },
            (ev) => {
              if (
                subEpochByWorkspace.get(workspaceConnectionId) !== epoch ||
                isWorkspaceRevokedSince(workspaceConnectionId, wsRevToken)
              ) {
                return;
              }
              if (
                ev.type === "subscription_reset" &&
                ev.reason === "principal_revoked"
              ) {
                buffering = false;
                buffered.length = 0;
                disposeLocalChannel();
                handleWorkspaceStreamEvent(workspaceConnectionId, ev);
                return;
              }
              if (buffering) {
                buffered.push(ev);
                return;
              }
              handleWorkspaceStreamEvent(workspaceConnectionId, ev);
            },
            {
              resetMeta: { workspaceConnectionId },
              onChannel: (handle) => {
                localHandle = handle;
                if (
                  subEpochByWorkspace.get(workspaceConnectionId) !== epoch ||
                  isWorkspaceRevokedSince(workspaceConnectionId, wsRevToken)
                ) {
                  handle.dispose();
                  localHandle = null;
                  return;
                }
                channelHandlesByWorkspace.set(workspaceConnectionId, handle);
              },
            },
          );

          if (
            subEpochByWorkspace.get(workspaceConnectionId) !== epoch ||
            isWorkspaceRevokedSince(workspaceConnectionId, wsRevToken)
          ) {
            disposeLocalChannel();
            return res;
          }

          setState((prev) => {
            const threadsList = res.threads ?? [];
            const nextThreadsById = { ...prev.threadsById };
            for (const t of threadsList) {
              const existing = nextThreadsById[t.id];
              nextThreadsById[t.id] =
                existing && existing.lastSeq > t.lastSeq ? existing : t;
            }
            const sortedIds = sortThreads(
              threadsList.map((t) => nextThreadsById[t.id] ?? t),
            );
            const inDraftMode =
              prev.composeModeByWorkspace[workspaceConnectionId] === "draft";
            const currentActive =
              prev.activeThreadIdByWorkspace[workspaceConnectionId];
            const nextView = {
              threadsById: nextThreadsById,
              stagedAttachmentsByThread: prev.stagedAttachmentsByThread,
              viewStateByThread: prev.viewStateByThread,
            };
            const nextActive = inDraftMode
              ? null
              : currentActive &&
                  sortedIds.includes(currentActive) &&
                  isThreadSelectable(nextView, currentActive)
                ? currentActive
                : findFirstVisibleThreadId(nextView, sortedIds);
            return {
              ...prev,
              threadsById: nextThreadsById,
              threadIdsByWorkspace: {
                ...prev.threadIdsByWorkspace,
                [workspaceConnectionId]: sortedIds,
              },
              activeThreadIdByWorkspace: {
                ...prev.activeThreadIdByWorkspace,
                [workspaceConnectionId]: nextActive,
              },
              workspaceSubByWorkspace: {
                ...prev.workspaceSubByWorkspace,
                [workspaceConnectionId]: {
                  subscriptionId: res.subscriptionId,
                  epoch: res.epoch ?? epoch,
                },
              },
            };
          });

          while (buffered.length > 0) {
            if (
              subEpochByWorkspace.get(workspaceConnectionId) !== epoch ||
              isWorkspaceRevokedSince(workspaceConnectionId, wsRevToken)
            ) {
              disposeLocalChannel();
              break;
            }
            const batch = buffered.splice(0, buffered.length);
            for (const ev of batch) {
              if (
                subEpochByWorkspace.get(workspaceConnectionId) !== epoch ||
                isWorkspaceRevokedSince(workspaceConnectionId, wsRevToken)
              ) {
                disposeLocalChannel();
                break;
              }
              handleWorkspaceStreamEvent(workspaceConnectionId, ev);
            }
          }
          buffering = false;

          return res;
        },
        { workspaceId: workspaceConnectionId },
      );
    },

    async unsubscribeWorkspace(workspaceConnectionId: string): Promise<void> {
      subEpochByWorkspace.set(
        workspaceConnectionId,
        (subEpochByWorkspace.get(workspaceConnectionId) ?? 0) + 1,
      );
      disposeWorkspaceChannel(workspaceConnectionId);
      const sub = state.workspaceSubByWorkspace[workspaceConnectionId];
      setState((prev) => ({
        ...prev,
        workspaceSubByWorkspace: {
          ...prev.workspaceSubByWorkspace,
          [workspaceConnectionId]: null,
        },
      }));
      if (!transport.isTauri() || !sub) return;
      await transport
        .threadRpc("workspace.unsubscribe", {
          workspaceConnectionId,
          subscriptionId: sub.subscriptionId,
        })
        .catch(() => {});
    },

    async subscribeThread(threadId: string): Promise<ThreadSubscribeResult> {
      const revToken = getThreadRevocationToken(threadId);
      return runOperation(
        `thread:sub:${threadId}`,
        async () => {
          const epoch = (subEpochByThread.get(threadId) ?? 0) + 1;
          subEpochByThread.set(threadId, epoch);

          let localHandle: TauriChannelHandle | null = null;
          const disposeLocalChannel = () => {
            if (localHandle) {
              if (channelHandlesByThread.get(threadId) === localHandle) {
                channelHandlesByThread.delete(threadId);
              }
              localHandle.dispose();
              localHandle = null;
            }
          };

          disposeThreadChannel(threadId);
          const prevSub = state.channelSubByThread[threadId];
          if (prevSub) {
            setState((prev) => ({
              ...prev,
              channelSubByThread: {
                ...prev.channelSubByThread,
                [threadId]: null,
              },
            }));
            if (transport.isTauri()) {
              await transport
                .threadRpc("thread.unsubscribe", {
                  threadId,
                  subscriptionId: prevSub.subscriptionId,
                })
                .catch(() => {});
              if (
                subEpochByThread.get(threadId) !== epoch ||
                isThreadRevokedSince(threadId, revToken)
              ) {
                const fallbackThread = state.threadsById[threadId];
                return {
                  subscriptionId: prevSub.subscriptionId,
                  epoch,
                  snapshot: {
                    thread: fallbackThread ?? ({ id: threadId } as ThreadSummary),
                    viewState: state.viewStateByThread[threadId] ?? {
                      threadId,
                      draftText: "",
                      lastReadSeq: 0,
                      scrollOffset: 0,
                      contextRailOpen: false,
                      updatedAt: new Date().toISOString(),
                    },
                    messages: state.messagesByThread[threadId] ?? [],
                    turns: state.turnsByThread[threadId] ?? [],
                    interactions: state.interactionsByThread[threadId] ?? [],
                    queuedInputs: state.queuedInputsByThread[threadId] ?? [],
                    records: state.recordsByThread[threadId] ?? [],
                    toolExecutions: state.toolExecutionsByThread[threadId] ?? [],
                    toolCalls: state.toolCallsByThread[threadId] ?? [],
                    providerSessions:
                      state.providerSessionsByThread[threadId] ?? [],
                    lastSeq: state.lastSeqByThread[threadId] ?? 0,
                    hasMoreMessages: Boolean(
                      state.hasMoreMessagesByThread[threadId],
                    ),
                    oldestMessageSeq:
                      state.oldestMessageSeqByThread[threadId] ?? null,
                  },
                  events: [],
                  hasMoreEvents: false,
                  nextAfterSeq: state.lastSeqByThread[threadId] ?? 0,
                  gapDetected: false,
                };
              }
            }
          }

          const hasLoadedThread = Boolean(state.snapshotLoadedByThread[threadId]);
          const afterSeq = hasLoadedThread
            ? (state.lastSeqByThread[threadId] ?? 0)
            : undefined;

          let buffering = true;
          const bufferedEvents: ThreadStreamEvent[] = [];

          const res = await transport.threadRpc<
            ThreadSubscribeResult,
            ThreadStreamEvent
          >(
            "thread.subscribe",
            {
              threadId,
              ...(afterSeq !== undefined ? { afterSeq } : {}),
            },
            (ev) => {
              if (
                subEpochByThread.get(threadId) !== epoch ||
                isThreadRevokedSince(threadId, revToken)
              ) {
                return;
              }
              const unwrapped = unwrapStreamEvent(ev);
              if (
                unwrapped.kind === "subscription_reset" &&
                unwrapped.reason === "principal_revoked"
              ) {
                buffering = false;
                bufferedEvents.length = 0;
                disposeLocalChannel();
                handleStreamEvent(ev, threadId);
                return;
              }
              if (buffering) {
                bufferedEvents.push(ev);
                return;
              }
              handleStreamEvent(ev, threadId);
            },
            {
              resetMeta: { threadId },
              onChannel: (handle) => {
                localHandle = handle;
                if (
                  subEpochByThread.get(threadId) !== epoch ||
                  isThreadRevokedSince(threadId, revToken)
                ) {
                  handle.dispose();
                  localHandle = null;
                  return;
                }
                channelHandlesByThread.set(threadId, handle);
              },
            },
          );

          if (
            subEpochByThread.get(threadId) !== epoch ||
            isThreadRevokedSince(
              threadId,
              revToken,
              res.snapshot?.thread?.workspaceConnectionId,
            )
          ) {
            disposeLocalChannel();
            return res;
          }

          const appliedEvents: ThreadEvent[] = [];
          setState((prev) => {
            let next = prev;
            if ((!hasLoadedThread || res.gapDetected) && res.snapshot) {
              next = applySnapshotToState(next, res.snapshot);
            }
            if (res.events.length > 0) {
              next = applyEventsToState(next, threadId, res.events);
              appliedEvents.push(...res.events);
            }
            return next;
          });

          let cursorAfterSeq = res.nextAfterSeq ?? res.snapshot.lastSeq;
          let hasMoreEvents = Boolean(res.hasMoreEvents);
          while (
            hasMoreEvents &&
            subEpochByThread.get(threadId) === epoch &&
            !isThreadRevokedSince(threadId, revToken)
          ) {
            const page = await transport.threadRpc<ThreadGetEventsResult>(
              "thread.getEvents",
              {
                threadId,
                afterSeq: cursorAfterSeq,
                limit: 200,
              },
            );
            if (
              subEpochByThread.get(threadId) !== epoch ||
              isThreadRevokedSince(threadId, revToken)
            ) {
              disposeLocalChannel();
              return res;
            }
            if (page.events.length > 0) {
              appliedEvents.push(...page.events);
              setState((prev) => applyEventsToState(prev, threadId, page.events));
            }
            hasMoreEvents = page.hasMore;
            if (page.nextAfterSeq <= cursorAfterSeq) break;
            cursorAfterSeq = page.nextAfterSeq;
          }

          if (
            subEpochByThread.get(threadId) !== epoch ||
            isThreadRevokedSince(threadId, revToken)
          ) {
            disposeLocalChannel();
            return res;
          }

          // Drain buffered live events in a loop until empty (including any events arriving during async gap backfill)
          // before synchronously disabling buffering.
          const bufferedDeltas: StreamDeltaPayload[] = [];
          let bufferedReset: { reason: string } | null = null;

          while (bufferedEvents.length > 0) {
            if (
              subEpochByThread.get(threadId) !== epoch ||
              isThreadRevokedSince(threadId, revToken)
            ) {
              disposeLocalChannel();
              return res;
            }

            const batch = bufferedEvents.splice(0, bufferedEvents.length);
            const batchThreadEvents: ThreadEvent[] = [];

            for (const rawEv of batch) {
              const unwrapped = unwrapStreamEvent(rawEv);
              if (unwrapped.kind === "subscription_reset") {
                bufferedReset = { reason: unwrapped.reason ?? "channel_gap" };
                if (unwrapped.reason === "principal_revoked") break;
              } else if (unwrapped.kind === "thread_event") {
                const tev = unwrapped.payload as ThreadEvent | undefined;
                if (tev && tev.threadId === threadId) {
                  batchThreadEvents.push(tev);
                }
              } else if (unwrapped.kind === "stream_delta") {
                const delta = unwrapped.payload as StreamDeltaPayload | undefined;
                if (delta && delta.threadId === threadId) {
                  bufferedDeltas.push(delta);
                }
              }
            }

            if (bufferedReset?.reason === "principal_revoked") {
              buffering = false;
              bufferedEvents.length = 0;
              disposeLocalChannel();
              handleStreamEvent(
                {
                  type: "subscription_reset",
                  threadId,
                  reason: "principal_revoked",
                },
                threadId,
              );
              return res;
            }

            const seqAfterInit =
              state.lastSeqByThread[threadId] ?? res.snapshot.lastSeq;
            const sortedBufferedEvents = batchThreadEvents
              .filter((e) => e.seq > seqAfterInit)
              .sort((a, b) => a.seq - b.seq);

            if (
              sortedBufferedEvents.length > 0 &&
              sortedBufferedEvents[0]!.seq > seqAfterInit + 1
            ) {
              let gapCursor = seqAfterInit;
              let gapMore = true;
              while (
                gapMore &&
                subEpochByThread.get(threadId) === epoch &&
                !isThreadRevokedSince(threadId, revToken)
              ) {
                const gapPage = await transport.threadRpc<ThreadGetEventsResult>(
                  "thread.getEvents",
                  {
                    threadId,
                    afterSeq: gapCursor,
                    limit: 200,
                  },
                );
                if (
                  subEpochByThread.get(threadId) !== epoch ||
                  isThreadRevokedSince(threadId, revToken)
                ) {
                  disposeLocalChannel();
                  return res;
                }
                if (gapPage.events.length > 0) {
                  appliedEvents.push(...gapPage.events);
                  setState((prev) =>
                    applyEventsToState(prev, threadId, gapPage.events),
                  );
                }
                gapMore = gapPage.hasMore;
                if (gapPage.nextAfterSeq <= gapCursor) break;
                gapCursor = gapPage.nextAfterSeq;
              }
            }

            if (
              subEpochByThread.get(threadId) !== epoch ||
              isThreadRevokedSince(threadId, revToken)
            ) {
              disposeLocalChannel();
              return res;
            }

            if (sortedBufferedEvents.length > 0) {
              appliedEvents.push(...sortedBufferedEvents);
              setState((prev) =>
                applyEventsToState(prev, threadId, sortedBufferedEvents),
              );
            }
          }

          buffering = false;

          const activeTurnIdAfterDrain = state.threadsById[threadId]?.activeTurnId;
          for (const delta of bufferedDeltas) {
            if (
              activeTurnIdAfterDrain &&
              delta.turnId === activeTurnIdAfterDrain
            ) {
              bufferStreamDelta(delta);
            }
          }

          setState((prev) => ({
            ...prev,
            channelSubByThread: {
              ...prev.channelSubByThread,
              [threadId]: {
                subscriptionId: res.subscriptionId,
                afterSeq: prev.lastSeqByThread[threadId] ?? res.snapshot.lastSeq,
                ...(res.epoch !== undefined ? { epoch: res.epoch } : {}),
              },
            },
          }));

          if (bufferedReset) {
            handleStreamEvent(
              {
                type: "subscription_reset",
                threadId,
                reason: bufferedReset.reason,
              },
              threadId,
            );
          }

          maybeSyncVisibleMarkRead(threadId, appliedEvents);
          return res;
        },
        { threadId },
      );
    },

    async unsubscribeThread(threadId: string): Promise<void> {
      subEpochByThread.set(
        threadId,
        (subEpochByThread.get(threadId) ?? 0) + 1,
      );
      disposeThreadChannel(threadId);
      const sub = state.channelSubByThread[threadId];
      setState((prev) => ({
        ...prev,
        channelSubByThread: {
          ...prev.channelSubByThread,
          [threadId]: null,
        },
      }));
      if (!transport.isTauri() || !sub) return;
      await transport
        .threadRpc("thread.unsubscribe", {
          threadId,
          subscriptionId: sub.subscriptionId,
        })
        .catch(() => {});
    },

    async startNewThreadDraft(workspaceId: string): Promise<ComposeDraftState> {
      const wsId =
        workspaceId || state.activeWorkspaceId || state.workspaceOrder[0] || "local";
      const existingDraft = state.draftComposerByWorkspace[wsId];
      const shouldClearProjectLink = Boolean(
        existingDraft?.linkedRecords?.length &&
          !existingDraft.text.trim() &&
          existingDraft.attachments.length === 0,
      );
      const nextDraft = buildDefaultComposeDraft(wsId, state);
      const activeDraft: ComposeDraftState = shouldClearProjectLink
        ? {
            ...nextDraft,
            environmentKind: "workspace-only",
            folderPath: null,
            useWorktree: false,
            localApprovalMode: "standard",
            environmentSelection: null,
            linkedRecords: null,
            fromProjectDefault: false,
          }
        : (existingDraft ?? nextDraft);
      setState((prev) => ({
        ...prev,
        ...applyWorkspaceSwitchSlice(prev, wsId),
        activeInlineView: "threads",
        composeModeByWorkspace: {
          ...prev.composeModeByWorkspace,
          [wsId]: "draft",
        },
        activeThreadIdByWorkspace: {
          ...prev.activeThreadIdByWorkspace,
          [wsId]: null,
        },
        draftComposerByWorkspace: {
          ...prev.draftComposerByWorkspace,
          [wsId]: activeDraft,
        },
      }));
      if (transport.isTauri()) {
        if (shouldClearProjectLink) {
          await transport
            .threadRpc("draft.set", {
              workspaceConnectionId: wsId,
              draftId: activeDraft.draftId,
              environmentKind: "workspace-only",
              folderPath: null,
              useWorktree: false,
              localApprovalMode: "standard",
              environmentSelection: null,
              linkedRecords: null,
              fromProjectDefault: false,
            })
            .catch(() => null);
        } else {
          await loadWorkspaceDraftAndDefaults(wsId).catch(() => null);
        }
      }
      return state.draftComposerByWorkspace[wsId] ?? activeDraft;
    },

    async openNewThreadDraftWithPrompt(
      workspaceId: string,
      prompt: string,
    ): Promise<ComposeDraftState> {
      const wsId =
        workspaceId || state.activeWorkspaceId || state.workspaceOrder[0] || "local";
      const draftKey = draftOptimisticKey(wsId);
      const prevTimer = pendingDraftComposerTimers.get(wsId);
      if (prevTimer !== undefined) {
        clearTimeout(prevTimer);
        pendingDraftComposerTimers.delete(wsId);
      }
      const normalizedPrompt = prompt.trim();
      let createdDraft!: ComposeDraftState;
      setState((prev) => {
        const base = buildDefaultComposeDraft(wsId, prev);
        createdDraft = {
          ...base,
          text: normalizedPrompt,
          attachments: [],
          environmentKind: "workspace-only",
          folderPath: null,
          useWorktree: false,
          localApprovalMode: "standard",
          environmentSelection: null,
          linkedRecords: null,
          fromProjectDefault: false,
          updatedAt: new Date().toISOString(),
        };
        return {
          ...prev,
          ...applyWorkspaceSwitchSlice(prev, wsId),
          activeInlineView: "threads",
          composeModeByWorkspace: {
            ...prev.composeModeByWorkspace,
            [wsId]: "draft",
          },
          activeThreadIdByWorkspace: {
            ...prev.activeThreadIdByWorkspace,
            [wsId]: null,
          },
          draftRevisionByKey: {
            ...prev.draftRevisionByKey,
            [draftKey]: (prev.draftRevisionByKey[draftKey] ?? 0) + 1,
          },
          draftComposerByWorkspace: {
            ...prev.draftComposerByWorkspace,
            [wsId]: createdDraft,
          },
        };
      });
      if (transport.isTauri()) {
        await transport
          .threadRpc("draft.set", {
            workspaceConnectionId: wsId,
            draftId: createdDraft.draftId,
            text: createdDraft.text,
            attachments: [],
            providerId: createdDraft.providerId,
            model: createdDraft.model,
            effort: createdDraft.effort,
            environmentKind: "workspace-only",
            folderPath: null,
            useWorktree: false,
            localApprovalMode: "standard",
            environmentSelection: null,
            linkedRecords: null,
            fromProjectDefault: false,
          })
          .catch(() => null);
      }
      return state.draftComposerByWorkspace[wsId] ?? createdDraft;
    },

    async startProjectThreadDraft(params: {
      readonly workspaceConnectionId: string;
      readonly projectRecordId: string;
      readonly projectLabel: string;
    }): Promise<ComposeDraftState> {
      const wsId =
        params.workspaceConnectionId ||
        state.activeWorkspaceId ||
        state.workspaceOrder[0] ||
        "local";
      const defaultsList =
        state.projectDefaultEnvironmentsByWorkspace[wsId] ??
        (state.activeWorkspaceId === wsId
          ? state.projectDefaultEnvironments
          : []);
      const envsList =
        state.workspaceEnvironmentsByWorkspace[wsId] ??
        (state.activeWorkspaceId === wsId ? state.workspaceEnvironments : []);
      const reposList = (
        state.workspaceRepositoriesByWorkspace[wsId] ??
        (state.activeWorkspaceId === wsId ? state.workspaceRepositories : [])
      ).filter((r) => !r.repository.archivedAt);

      const defaultEntry = defaultsList.find(
        (d) => d.projectRecordId === params.projectRecordId,
      );
      let resolvedEnv: WorkspaceEnvironment | null = null;
      if (
        defaultEntry &&
        defaultEntry.environmentId !== BUILTIN_WORKSPACE_ONLY_ENV_ID
      ) {
        resolvedEnv =
          envsList.find(
            (e) => e.id === defaultEntry.environmentId && !e.archivedAt,
          ) ?? null;
        if (!resolvedEnv && defaultEntry.environmentId.startsWith("repo:")) {
          const repoId = defaultEntry.environmentId.slice("repo:".length);
          const repoEntry = reposList.find((r) => r.repository.id === repoId);
          if (repoEntry) {
            const isGit = repoEntry.repository.kind === "git";
            resolvedEnv = {
              id: defaultEntry.environmentId,
              workspaceConnectionId: wsId,
              memberId:
                defaultEntry.memberId ||
                state.connectionsById[wsId]?.memberId ||
                "",
              source: "repo",
              name: repoEntry.repository.name,
              description: isGit
                ? "Isolated Git worktree for this repository"
                : "Local folder checkout",
              runtimeKind: isGit ? "git-worktree" : "local-folder",
              primaryRepositoryId: repoEntry.repository.id,
              referenceRepositoryIds: [],
              defaultLocalApprovalMode: "standard",
              maxLocalApprovalMode: "full-access",
              workspaceAuthorityOverride: null,
              archivedAt: null,
              createdAt: repoEntry.repository.createdAt,
              updatedAt: repoEntry.repository.updatedAt,
            };
          }
        }
      }

      const baseDraft = buildDefaultComposeDraft(wsId, state);
      const existingDefaults = state.defaultsByWorkspace[wsId];
      const nextDraftId = `draft-${makeClientRequestId()}`;
      const linkedRecords: readonly DraftLinkedRecord[] = [
        {
          module: "projects",
          entity: "project",
          recordId: params.projectRecordId,
          label: params.projectLabel,
          linkRole: "primary",
        },
      ];

      let environmentKind: EnvironmentKind = "workspace-only";
      let folderPath: string | null = null;
      let useWorktree = false;
      let localApprovalMode: LocalApprovalMode = "standard";
      let environmentSelection: DraftEnvironmentSelection | null = null;
      let fromProjectDefault = false;

      if (resolvedEnv && resolvedEnv.runtimeKind !== "scratch") {
        const writableIds = getEnvironmentWritableRepositoryIds(resolvedEnv);
        const writableEntries = writableIds
          .map((id) => reposList.find((r) => r.repository.id === id) ?? null)
          .filter((r): r is WorkspaceRepositoryWithCheckout => Boolean(r));
        const primEntry = writableEntries[0] ?? null;
        const primaryCheckoutPath =
          primEntry?.activeCheckout?.canonicalPath ??
          primEntry?.checkouts[0]?.canonicalPath ??
          null;
        const isZeroPrimary =
          writableIds.length === 0 &&
          resolvedEnv.referenceRepositoryIds.length > 0;
        const allWritablesAvailable =
          writableIds.length > 0 &&
          writableEntries.length === writableIds.length &&
          writableEntries.every((e) =>
            Boolean(e.activeCheckout?.canonicalPath ?? e.checkouts[0]?.canonicalPath),
          );
        const canActivate = isZeroPrimary || allWritablesAvailable;
        if (canActivate) {
          const worktreeEligible = writableEntries.every(
            (e) =>
              e.repository.kind === "git" ||
              (e.repository.kind === "folder" &&
                (e.nestedRepositoryIds?.length ?? 0) > 0),
          );
          const wantsWorktree =
            writableEntries.length > 0 &&
            resolvedEnv.runtimeKind === "git-worktree";
          // Never silently downgrade an isolated git-worktree environment into
          // direct writable access when discovery currently reports 0 nested repos.
          const useWt = wantsWorktree;
          environmentKind = useWt ? "git-worktree" : "granted-folder";
          folderPath = isZeroPrimary ? null : primaryCheckoutPath;
          useWorktree = useWt;
          const clampedDefault: "standard" | "accept-edits" = isZeroPrimary
            ? "standard"
            : LOCAL_APPROVAL_MODE_RANK[resolvedEnv.defaultLocalApprovalMode] <=
                LOCAL_APPROVAL_MODE_RANK[resolvedEnv.maxLocalApprovalMode]
              ? resolvedEnv.defaultLocalApprovalMode
              : resolvedEnv.maxLocalApprovalMode === "standard"
                ? "standard"
                : "accept-edits";
          localApprovalMode = clampedDefault;
          environmentSelection = {
            mode: "repos",
            environmentId: resolvedEnv.id,
            primaryRepositoryId: primEntry?.repository.id ?? null,
            writableRepositoryIds: writableEntries.map((e) => e.repository.id),
            worktree: useWt,
            referenceRepositoryIds: [...resolvedEnv.referenceRepositoryIds],
          };
          const defaultConsentStillValid = (() => {
            if (!defaultEntry) return false;
            if (wantsWorktree && !worktreeEligible) return false;
            if (
              defaultEntry.consentedAuthorityFingerprint !== undefined ||
              defaultEntry.currentAuthorityFingerprint !== undefined
            ) {
              return Boolean(
                defaultEntry.consentedAuthorityFingerprint &&
                  defaultEntry.currentAuthorityFingerprint &&
                  defaultEntry.consentedAuthorityFingerprint ===
                    defaultEntry.currentAuthorityFingerprint,
              );
            }
            return true;
          })();
          fromProjectDefault = defaultConsentStillValid;
        }
      }

      const nextDraft: ComposeDraftState = {
        workspaceConnectionId: wsId,
        draftId: nextDraftId,
        text: "",
        attachments: [],
        providerId:
          baseDraft.providerId ??
          existingDefaults?.providerId ??
          getFirstHealthyProviderId(state),
        model: baseDraft.model ?? existingDefaults?.model ?? null,
        effort: baseDraft.effort ?? existingDefaults?.effort ?? null,
        environmentKind,
        folderPath,
        useWorktree,
        localApprovalMode,
        environmentSelection,
        linkedRecords,
        fromProjectDefault,
        updatedAt: new Date().toISOString(),
      };

      const draftKey = draftOptimisticKey(wsId);
      setState((prev) => ({
        ...prev,
        ...applyWorkspaceSwitchSlice(prev, wsId),
        activeInlineView: "threads",
        composeModeByWorkspace: {
          ...prev.composeModeByWorkspace,
          [wsId]: "draft",
        },
        activeThreadIdByWorkspace: {
          ...prev.activeThreadIdByWorkspace,
          [wsId]: null,
        },
        draftRevisionByKey: {
          ...prev.draftRevisionByKey,
          [draftKey]: (prev.draftRevisionByKey[draftKey] ?? 0) + 1,
        },
        draftComposerByWorkspace: {
          ...prev.draftComposerByWorkspace,
          [wsId]: nextDraft,
        },
      }));

      if (transport.isTauri()) {
        const pendingTimer = pendingDraftComposerTimers.get(wsId);
        if (pendingTimer !== undefined) {
          clearTimeout(pendingTimer);
          pendingDraftComposerTimers.delete(wsId);
        }
        await transport
          .threadRpc("draft.set", {
            workspaceConnectionId: wsId,
            draftId: nextDraft.draftId,
            text: nextDraft.text,
            attachments: nextDraft.attachments,
            providerId: nextDraft.providerId,
            model: nextDraft.model,
            effort: nextDraft.effort,
            environmentKind: nextDraft.environmentKind,
            folderPath: nextDraft.folderPath,
            useWorktree: nextDraft.useWorktree,
            localApprovalMode: nextDraft.localApprovalMode,
            environmentSelection: nextDraft.environmentSelection,
            linkedRecords: nextDraft.linkedRecords,
            fromProjectDefault: nextDraft.fromProjectDefault,
          })
          .catch(() => {});
      }

      return nextDraft;
    },

    confirmDraftEscalation(draftId: string, confirmed = true): void {
      if (!draftId) return;
      setState((prev) => {
        if (confirmed) {
          if (prev.draftEscalationConfirmedById[draftId]) return prev;
          return {
            ...prev,
            draftEscalationConfirmedById: {
              ...prev.draftEscalationConfirmedById,
              [draftId]: true,
            },
          };
        }
        if (!(draftId in prev.draftEscalationConfirmedById)) return prev;
        const nextMap = { ...prev.draftEscalationConfirmedById };
        delete nextMap[draftId];
        return { ...prev, draftEscalationConfirmedById: nextMap };
      });
    },

    setThreadComposerSelection(
      threadId: string,
      patch: {
        readonly providerId?: string;
        readonly model?: string | null;
        readonly effort?: string | null;
      },
    ): void {
      setState((prev) => {
        const thread = prev.threadsById[threadId];
        const existing = prev.composerSelectionByThreadId[threadId];
        const fallbackProviderId =
          resolveThreadProviderId(thread) ??
          prev.providerOrder.find(
            (id) => prev.providerHealthById[id]?.available !== false,
          ) ??
          prev.providerOrder[0] ??
          "codex";
        const cur: ThreadComposerSelection = existing ?? {
          providerId: fallbackProviderId,
          model: thread?.model ?? null,
          effort: thread?.effort ?? null,
          dirty: false,
        };
        const nextProviderId =
          patch.providerId !== undefined ? patch.providerId : cur.providerId;
        const providerChanged = nextProviderId !== cur.providerId;
        const nextModel = providerChanged
          ? patch.model !== undefined
            ? patch.model
            : null
          : patch.model !== undefined
            ? patch.model
            : cur.model;
        const nextEffort = providerChanged
          ? patch.effort !== undefined
            ? patch.effort
            : null
          : patch.effort !== undefined
            ? patch.effort
            : cur.effort;
        return {
          ...prev,
          composerSelectionByThreadId: {
            ...prev.composerSelectionByThreadId,
            [threadId]: {
              providerId: nextProviderId,
              model: nextModel,
              effort: nextEffort,
              dirty: true,
            },
          },
        };
      });
      if (patch.providerId !== undefined) {
        scheduleProviderCatalog(patch.providerId);
      }
    },

    updateDraftComposer(
      workspaceId: string,
      patch: Partial<
        Pick<
          ComposeDraftState,
          | "text"
          | "attachments"
          | "providerId"
          | "model"
          | "effort"
          | "environmentKind"
          | "folderPath"
          | "useWorktree"
          | "localApprovalMode"
          | "environmentSelection"
          | "linkedRecords"
          | "fromProjectDefault"
        >
      >,
    ): void {
      const wsId =
        workspaceId || state.activeWorkspaceId || state.workspaceOrder[0] || "local";
      const draftKey = draftOptimisticKey(wsId);
      setState((prev) => {
        const current = buildDefaultComposeDraft(wsId, prev);
        const nextEnvKind = patch.environmentKind ?? current.environmentKind;
        const nextFolderPath =
          nextEnvKind === "workspace-only"
            ? null
            : patch.folderPath !== undefined
              ? patch.folderPath
              : current.folderPath;
        const nextUseWorktree =
          nextEnvKind === "workspace-only"
            ? false
            : patch.useWorktree !== undefined
              ? patch.useWorktree
              : nextEnvKind === "git-worktree"
                ? true
                : current.useWorktree;
        const requestedMode =
          patch.localApprovalMode ?? current.localApprovalMode;
        const nextMode: LocalApprovalMode =
          nextEnvKind === "workspace-only" ? "standard" : requestedMode;
        const nextEnvironmentSelection =
          patch.environmentSelection !== undefined
            ? patch.environmentSelection
            : nextEnvKind === "workspace-only"
              ? null
              : (current.environmentSelection ?? null);
        const providerChanged =
          patch.providerId !== undefined &&
          patch.providerId !== current.providerId;
        const selectionFingerprint = (
          s: DraftEnvironmentSelection | null | undefined,
        ): string =>
          s
            ? JSON.stringify({
                mode: s.mode,
                primaryRepositoryId: s.primaryRepositoryId ?? null,
                writableRepositoryIds: s.writableRepositoryIds ?? [],
                referenceRepositoryIds: s.referenceRepositoryIds ?? [],
                worktree: Boolean(s.worktree),
                environmentId: s.environmentId ?? null,
              })
            : "";
        const envChanged =
          nextEnvKind !== current.environmentKind ||
          nextFolderPath !== current.folderPath ||
          nextUseWorktree !== current.useWorktree ||
          nextMode !== current.localApprovalMode ||
          selectionFingerprint(nextEnvironmentSelection) !==
            selectionFingerprint(current.environmentSelection) ||
          (patch.fromProjectDefault === false &&
            current.fromProjectDefault === true);
        const nextDraft: ComposeDraftState = {
          ...current,
          ...patch,
          ...(providerChanged
            ? {
                model: patch.model !== undefined ? patch.model : null,
                effort: patch.effort !== undefined ? patch.effort : null,
              }
            : {}),
          environmentKind: nextEnvKind,
          folderPath: nextFolderPath,
          useWorktree: nextUseWorktree,
          localApprovalMode: nextMode,
          environmentSelection: nextEnvironmentSelection,
          updatedAt: new Date().toISOString(),
        };
        let nextConfirmedById = prev.draftEscalationConfirmedById;
        if (envChanged && current.draftId in prev.draftEscalationConfirmedById) {
          const mutableConfirmed: Record<string, boolean> = {
            ...prev.draftEscalationConfirmedById,
          };
          delete mutableConfirmed[current.draftId];
          nextConfirmedById = mutableConfirmed;
        }
        return {
          ...prev,
          draftEscalationConfirmedById: nextConfirmedById,
          draftRevisionByKey: {
            ...prev.draftRevisionByKey,
            [draftKey]: (prev.draftRevisionByKey[draftKey] ?? 0) + 1,
          },
          draftComposerByWorkspace: {
            ...prev.draftComposerByWorkspace,
            [wsId]: nextDraft,
          },
        };
      });
      if (patch.providerId !== undefined) {
        scheduleProviderCatalog(patch.providerId);
      }

      if (!transport.isTauri()) return;
      const prevTimer = pendingDraftComposerTimers.get(wsId);
      if (prevTimer !== undefined) {
        clearTimeout(prevTimer);
      }
      const timer = setTimeout(() => {
        pendingDraftComposerTimers.delete(wsId);
        const latest = state.draftComposerByWorkspace[wsId];
        if (!latest) return;
        void transport
          .threadRpc("draft.set", {
            workspaceConnectionId: wsId,
            draftId: latest.draftId,
            text: latest.text,
            attachments: latest.attachments,
            providerId: latest.providerId,
            model: latest.model,
            effort: latest.effort,
            environmentKind: latest.environmentKind,
            folderPath: latest.folderPath,
            useWorktree: latest.useWorktree,
            localApprovalMode: clampDefaultApprovalMode(
              latest.environmentKind,
              latest.localApprovalMode,
              Boolean(
                state.defaultsByWorkspace[wsId]?.autoAcceptEditsOptIn,
              ),
            ),
            ...(latest.environmentSelection !== undefined
              ? { environmentSelection: latest.environmentSelection }
              : {}),
            ...(latest.linkedRecords !== undefined
              ? { linkedRecords: latest.linkedRecords }
              : {}),
            ...(latest.fromProjectDefault !== undefined
              ? { fromProjectDefault: latest.fromProjectDefault }
              : {}),
          })
          .catch(() => {});
      }, draftDebounceMs);
      pendingDraftComposerTimers.set(wsId, timer);
    },

    async updateRememberedDefaults(
      workspaceId: string,
      patch: Partial<
        Pick<
          RememberedComposerDefaults,
          | "providerId"
          | "model"
          | "effort"
          | "environmentKind"
          | "folderPath"
          | "preferWorktree"
          | "autoAcceptEditsOptIn"
          | "environmentSelection"
        > & { readonly localApprovalMode?: LocalApprovalMode }
      >,
    ): Promise<RememberedComposerDefaults> {
      const wsId =
        workspaceId || state.activeWorkspaceId || state.workspaceOrder[0] || "local";
      const wsRevToken = getWorkspaceRevocationToken(wsId);
      const current = state.defaultsByWorkspace[wsId];
      const nextEnvKind =
        patch.environmentKind ?? current?.environmentKind ?? "workspace-only";
      const nextFolderPath =
        nextEnvKind === "workspace-only"
          ? null
          : patch.folderPath !== undefined
            ? patch.folderPath
            : (current?.folderPath ?? null);
      const nextPreferWorktree =
        nextEnvKind === "workspace-only"
          ? false
          : patch.preferWorktree !== undefined
            ? patch.preferWorktree
            : nextEnvKind === "git-worktree"
              ? true
              : (current?.preferWorktree ?? false);
      const nextEnvironmentSelection =
        patch.environmentSelection !== undefined
          ? patch.environmentSelection
          : nextEnvKind === "workspace-only"
            ? null
            : (current?.environmentSelection ?? null);
      const requestedMode: LocalApprovalMode | undefined =
        patch.localApprovalMode ?? current?.localApprovalMode;
      const prevOptIn = Boolean(current?.autoAcceptEditsOptIn);
      const nextAutoAccept =
        nextEnvKind === "workspace-only"
          ? false
          : patch.autoAcceptEditsOptIn !== undefined
            ? patch.autoAcceptEditsOptIn
            : requestedMode === "standard"
              ? false
              : prevOptIn;
      const clampedMode: "standard" | "accept-edits" =
        nextEnvKind === "workspace-only"
          ? "standard"
          : nextAutoAccept &&
              (requestedMode === "accept-edits" ||
                requestedMode === "full-access")
            ? "accept-edits"
            : "standard";
      const prevProviderId = current?.providerId ?? null;
      const nextProviderId =
        patch.providerId !== undefined ? patch.providerId : prevProviderId;
      const providerChanged =
        patch.providerId !== undefined && patch.providerId !== prevProviderId;
      const nextLocalDefaults: RememberedComposerDefaults = {
        workspaceConnectionId: wsId,
        memberId:
          current?.memberId ?? state.connectionsById[wsId]?.memberId ?? "",
        connectionGeneration:
          current?.connectionGeneration ??
          state.connectionsById[wsId]?.generation ??
          0,
        providerId: nextProviderId,
        model:
          patch.model !== undefined
            ? patch.model
            : providerChanged
              ? null
              : (current?.model ?? null),
        effort:
          patch.effort !== undefined
            ? patch.effort
            : providerChanged
              ? null
              : (current?.effort ?? null),
        environmentKind: nextEnvKind,
        folderPath: nextFolderPath,
        preferWorktree: nextPreferWorktree,
        localApprovalMode: clampedMode,
        autoAcceptEditsOptIn: nextAutoAccept,
        environmentSelection: nextEnvironmentSelection,
        updatedAt: new Date().toISOString(),
      };
      setState((prev) => ({
        ...prev,
        defaultsByWorkspace: {
          ...prev.defaultsByWorkspace,
          [wsId]: nextLocalDefaults,
        },
      }));
      if (!transport.isTauri()) {
        return nextLocalDefaults;
      }
      try {
        const res = await transport.threadRpc<{
          readonly defaults: RememberedComposerDefaults;
        }>("defaults.set", {
          workspaceConnectionId: wsId,
          providerId: nextLocalDefaults.providerId,
          model: nextLocalDefaults.model,
          effort: nextLocalDefaults.effort,
          environmentKind: nextLocalDefaults.environmentKind,
          folderPath: nextLocalDefaults.folderPath,
          preferWorktree: nextLocalDefaults.preferWorktree,
          localApprovalMode: nextLocalDefaults.localApprovalMode,
          autoAcceptEditsOptIn: nextLocalDefaults.autoAcceptEditsOptIn,
          ...(nextLocalDefaults.environmentSelection !== undefined
            ? { environmentSelection: nextLocalDefaults.environmentSelection }
            : {}),
        });
        if (!isWorkspaceRevokedSince(wsId, wsRevToken) && res?.defaults) {
          setState((prev) => ({
            ...prev,
            defaultsByWorkspace: {
              ...prev.defaultsByWorkspace,
              [wsId]: {
                ...res.defaults,
                localApprovalMode: clampDefaultApprovalMode(
                  res.defaults.environmentKind,
                  res.defaults.localApprovalMode,
                  Boolean(res.defaults.autoAcceptEditsOptIn),
                ),
              },
            },
          }));
          return res.defaults;
        }
      } catch {
        // Non-fatal: local optimistic defaults remain available.
      }
      return nextLocalDefaults;
    },

    async createAndSend(
      params: Omit<CreateAndSendInput, "clientRequestId"> & {
        readonly clientRequestId?: string;
      },
    ): Promise<CreateAndSendResult> {
      const wsId = params.workspaceConnectionId;
      const trimmed = params.text.trim();
      if (!trimmed) {
        throw new Error("Message text cannot be empty");
      }
      const wsRevToken = getWorkspaceRevocationToken(wsId);
      const draftKey = draftOptimisticKey(wsId);
      const clientRequestId = params.clientRequestId ?? makeClientRequestId();
      const submittedDraftRev = state.draftRevisionByKey[draftKey] ?? 0;
      const prevDraft = buildDefaultComposeDraft(wsId, state);
      const submittedDraftId = params.draftId ?? prevDraft.draftId;
      const attachmentsToSend =
        params.attachments !== undefined
          ? params.attachments
          : prevDraft.attachments;

      const pendingTimer = pendingDraftComposerTimers.get(wsId);
      if (pendingTimer !== undefined) {
        clearTimeout(pendingTimer);
        pendingDraftComposerTimers.delete(wsId);
      }

      const environmentKind =
        params.environmentKind ?? prevDraft.environmentKind;
      const requestedMode =
        params.localApprovalMode ?? prevDraft.localApprovalMode;
      const resolvedEnv = resolveEffectiveLocalApprovalMode(
        environmentKind,
        requestedMode,
      );
      const capabilityProfile =
        params.capabilityProfile ?? resolvedEnv.capabilityProfile;
      const localApprovalMode = clampLocalApprovalMode(
        capabilityProfile,
        requestedMode,
      );
      const environmentSelection =
        params.environmentSelection !== undefined
          ? params.environmentSelection
          : (prevDraft.environmentSelection ?? null);
      const linkedRecords =
        params.linkedRecords !== undefined
          ? params.linkedRecords
          : (prevDraft.linkedRecords ?? undefined);
      const resolvedEnvironmentConfig =
        params.environmentConfig ??
        (prevDraft.folderPath && environmentKind !== "workspace-only"
          ? {
              cwd: prevDraft.folderPath,
              folderPath: prevDraft.folderPath,
              ...(environmentKind === "git-worktree"
                ? { repoDir: prevDraft.folderPath }
                : {}),
            }
          : undefined);
      const resolvedProviderId =
        params.providerId ?? prevDraft.providerId ?? undefined;
      const resolvedModel =
        params.model !== undefined ? params.model : prevDraft.model;
      const resolvedEffort =
        params.effort !== undefined ? params.effort : prevDraft.effort;

      const optimistic: OptimisticUserMessage = {
        clientRequestId,
        threadId: draftKey,
        text: trimmed,
        attachments: attachmentsToSend,
        createdAt: new Date().toISOString(),
        status: "sending",
        retryContext: {
          mode: "create",
          workspaceConnectionId: wsId,
          draftId: submittedDraftId,
          ...(params.title ? { title: params.title } : {}),
          ...(resolvedProviderId ? { providerId: resolvedProviderId } : {}),
          ...(resolvedModel !== undefined ? { model: resolvedModel } : {}),
          ...(resolvedEffort !== undefined ? { effort: resolvedEffort } : {}),
          capabilityProfile,
          localApprovalMode,
          ...(params.executionPolicy
            ? { executionPolicy: params.executionPolicy }
            : {}),
          environmentKind,
          ...(resolvedEnvironmentConfig
            ? { environmentConfig: resolvedEnvironmentConfig }
            : {}),
          ...(environmentSelection !== null
            ? { environmentSelection }
            : {}),
          ...(linkedRecords && linkedRecords.length > 0
            ? { linkedRecords }
            : {}),
          ...(params.confirmEscalation !== undefined
            ? { confirmEscalation: params.confirmEscalation }
            : {}),
          ...(params.originKind ? { originKind: params.originKind } : {}),
          ...(params.originRef !== undefined
            ? { originRef: params.originRef }
            : {}),
        },
      };

      setState((prev) => {
        const curDraft = buildDefaultComposeDraft(wsId, prev);
        const existingOpt = (prev.optimisticSendsByThread[draftKey] ?? []).filter(
          (o) => o.clientRequestId !== clientRequestId,
        );
        return {
          ...prev,
          optimisticSendsByThread: {
            ...prev.optimisticSendsByThread,
            [draftKey]: [...existingOpt, optimistic],
          },
          ...(curDraft.draftId === submittedDraftId
            ? {
                draftComposerByWorkspace: {
                  ...prev.draftComposerByWorkspace,
                  [wsId]: {
                    ...curDraft,
                    text: "",
                    attachments: [],
                    updatedAt: new Date().toISOString(),
                  },
                },
              }
            : {}),
        };
      });

      return runOperation(
        `thread:create:${wsId}`,
        async () => {
          try {
            const payload: CreateAndSendInput = {
              workspaceConnectionId: wsId,
              draftId: submittedDraftId,
              text: trimmed,
              clientRequestId,
              ...(attachmentsToSend.length > 0
                ? { attachments: attachmentsToSend }
                : {}),
              ...(params.title ? { title: params.title } : {}),
              ...(resolvedProviderId ? { providerId: resolvedProviderId } : {}),
              ...(resolvedModel !== undefined ? { model: resolvedModel } : {}),
              ...(resolvedEffort !== undefined ? { effort: resolvedEffort } : {}),
              capabilityProfile,
              localApprovalMode,
              ...(params.executionPolicy
                ? { executionPolicy: params.executionPolicy }
                : {}),
              environmentKind,
              ...(resolvedEnvironmentConfig
                ? { environmentConfig: resolvedEnvironmentConfig }
                : {}),
              ...(environmentSelection !== null
                ? { environmentSelection }
                : {}),
              ...(linkedRecords && linkedRecords.length > 0
                ? { linkedRecords }
                : {}),
              ...(params.confirmEscalation !== undefined
                ? { confirmEscalation: params.confirmEscalation }
                : {}),
              ...(params.originKind ? { originKind: params.originKind } : {}),
              ...(params.originRef !== undefined
                ? { originRef: params.originRef }
                : {}),
            };

            const res = await transport.threadRpc<CreateAndSendResult>(
              "thread.createAndSend",
              payload as unknown as Record<string, unknown>,
            );

            if (
              isWorkspaceRevokedSince(wsId, wsRevToken) ||
              Boolean(state.principalMismatchByThread[res.thread.id])
            ) {
              setState((prev) => {
                const nextOpt = { ...prev.optimisticSendsByThread };
                delete nextOpt[draftKey];
                return { ...prev, optimisticSendsByThread: nextOpt };
              });
              return res;
            }

            setState((prev) => {
              const withSnap = applySnapshotToState(prev, res.snapshot);
              const nextOpt = { ...withSnap.optimisticSendsByThread };
              delete nextOpt[draftKey];
              const nextThreadOpt = (nextOpt[res.thread.id] ?? []).filter(
                (o) => o.clientRequestId !== clientRequestId,
              );
              if (nextThreadOpt.length > 0) {
                nextOpt[res.thread.id] = nextThreadOpt;
              } else {
                delete nextOpt[res.thread.id];
              }
              const nextDraftByWs = { ...withSnap.draftComposerByWorkspace };
              if (nextDraftByWs[wsId]?.draftId === submittedDraftId) {
                delete nextDraftByWs[wsId];
              }
              const nextConfirmedById = {
                ...withSnap.draftEscalationConfirmedById,
              };
              delete nextConfirmedById[submittedDraftId];

              const folderFromThread =
                typeof res.thread.environmentConfig["repoDir"] === "string"
                  ? res.thread.environmentConfig["repoDir"]
                  : typeof res.thread.environmentConfig["folderPath"] ===
                      "string"
                    ? res.thread.environmentConfig["folderPath"]
                    : typeof res.thread.environmentConfig["cwd"] === "string"
                      ? res.thread.environmentConfig["cwd"]
                      : null;

              const resolvedMode =
                res.thread.executionPolicy.localApprovalMode ??
                localApprovalMode;
              const prevOptIn = Boolean(
                prev.defaultsByWorkspace[wsId]?.autoAcceptEditsOptIn,
              );
              const nextAutoAcceptOptIn =
                res.thread.environmentKind === "workspace-only"
                  ? false
                  : resolvedMode === "standard"
                    ? false
                    : prevOptIn;
              const nextDefaultMode: "standard" | "accept-edits" =
                nextAutoAcceptOptIn &&
                (resolvedMode === "accept-edits" ||
                  resolvedMode === "full-access")
                  ? "accept-edits"
                  : "standard";
              const updatedDefaults: RememberedComposerDefaults = {
                workspaceConnectionId: wsId,
                memberId:
                  prev.defaultsByWorkspace[wsId]?.memberId ??
                  prev.connectionsById[wsId]?.memberId ??
                  "",
                connectionGeneration:
                  prev.defaultsByWorkspace[wsId]?.connectionGeneration ??
                  prev.connectionsById[wsId]?.generation ??
                  0,
                providerId:
                  payload.providerId ??
                  res.thread.providerId ??
                  prev.defaultsByWorkspace[wsId]?.providerId ??
                  null,
                model:
                  payload.model !== undefined
                    ? payload.model
                    : (res.thread.model ?? null),
                effort:
                  payload.effort !== undefined
                    ? payload.effort
                    : (res.thread.effort ?? null),
                environmentKind: res.thread.environmentKind,
                folderPath:
                  res.thread.environmentKind === "workspace-only"
                    ? null
                    : folderFromThread,
                preferWorktree: res.thread.environmentKind === "git-worktree",
                localApprovalMode: nextDefaultMode,
                autoAcceptEditsOptIn: nextAutoAcceptOptIn,
                ...(environmentSelection !== undefined
                  ? {
                      environmentSelection:
                        res.thread.environmentKind === "workspace-only"
                          ? null
                          : environmentSelection,
                    }
                  : {}),
                updatedAt: new Date().toISOString(),
              };

              return {
                ...withSnap,
                activeWorkspaceId: res.thread.workspaceConnectionId,
                activeInlineView: "threads",
                composeModeByWorkspace: {
                  ...withSnap.composeModeByWorkspace,
                  [wsId]: "thread",
                },
                activeThreadIdByWorkspace: {
                  ...withSnap.activeThreadIdByWorkspace,
                  [wsId]: res.thread.id,
                },
                optimisticSendsByThread: nextOpt,
                draftComposerByWorkspace: nextDraftByWs,
                draftEscalationConfirmedById: nextConfirmedById,
                defaultsByWorkspace: {
                  ...withSnap.defaultsByWorkspace,
                  [wsId]: updatedDefaults,
                },
              };
            });

            await actions.subscribeThread(res.thread.id);
            return res;
          } catch (err) {
            if (!isWorkspaceRevokedSince(wsId, wsRevToken)) {
              const uncertain = isUncertainDeliveryError(err);
              setState((prev) => {
                const curList = prev.optimisticSendsByThread[draftKey] ?? [];
                if (uncertain) {
                  return {
                    ...prev,
                    optimisticSendsByThread: {
                      ...prev.optimisticSendsByThread,
                      [draftKey]: curList.map((o) =>
                        o.clientRequestId === clientRequestId
                          ? {
                              ...o,
                              status: "unconfirmed" as const,
                              errorMessage:
                                "Could not confirm delivery — check thread before retrying",
                            }
                          : o,
                      ),
                    },
                  };
                }
                const remaining = curList.filter(
                  (o) => o.clientRequestId !== clientRequestId,
                );
                const noNewEdits =
                  (prev.draftRevisionByKey[draftKey] ?? 0) ===
                  submittedDraftRev;
                const curDraft = buildDefaultComposeDraft(wsId, prev);
                return {
                  ...prev,
                  optimisticSendsByThread: {
                    ...prev.optimisticSendsByThread,
                    [draftKey]: remaining,
                  },
                  ...(noNewEdits
                    ? {
                        draftComposerByWorkspace: {
                          ...prev.draftComposerByWorkspace,
                          [wsId]: {
                            ...curDraft,
                            ...(curDraft.text === "" ? { text: trimmed } : {}),
                            ...(curDraft.attachments.length === 0 &&
                            attachmentsToSend.length > 0
                              ? { attachments: attachmentsToSend }
                              : {}),
                            updatedAt: new Date().toISOString(),
                          },
                        },
                      }
                    : {}),
                };
              });
            }
            throw err;
          }
        },
        { workspaceId: wsId },
      );
    },

    async createThread(params: {
      readonly workspaceConnectionId: string;
      readonly title?: string;
      readonly providerId?: string;
      readonly model?: string;
      readonly capabilityProfile?: CapabilityProfile;
      readonly environmentKind?: EnvironmentKind;
      readonly environmentConfig?: Record<string, unknown>;
    }): Promise<ThreadSummary> {
      const wsRevToken = getWorkspaceRevocationToken(
        params.workspaceConnectionId,
      );
      return runOperation(
        `thread:create:${params.workspaceConnectionId}`,
        async () => {
          const res = await transport.threadRpc<{
            thread: ThreadSummary;
            snapshot: ThreadSnapshot;
          }>("thread.create", {
            title: params.title?.trim() || "New thread",
            workspaceConnectionId: params.workspaceConnectionId,
            ...(params.providerId ? { providerId: params.providerId } : {}),
            ...(params.model ? { model: params.model } : {}),
            ...(params.capabilityProfile
              ? { capabilityProfile: params.capabilityProfile }
              : {}),
            ...(params.environmentKind
              ? { environmentKind: params.environmentKind }
              : {}),
            ...(params.environmentConfig
              ? { environmentConfig: params.environmentConfig }
              : {}),
          });

          if (
            isWorkspaceRevokedSince(params.workspaceConnectionId, wsRevToken) ||
            Boolean(state.principalMismatchByThread[res.thread.id])
          ) {
            return res.thread;
          }

          setState((prev) => {
            const withSnap = applySnapshotToState(prev, res.snapshot);
            return {
              ...withSnap,
              activeWorkspaceId: res.thread.workspaceConnectionId,
              activeInlineView: "threads",
              composeModeByWorkspace: {
                ...withSnap.composeModeByWorkspace,
                [res.thread.workspaceConnectionId]: "thread",
              },
              activeThreadIdByWorkspace: {
                ...withSnap.activeThreadIdByWorkspace,
                [res.thread.workspaceConnectionId]: res.thread.id,
              },
            };
          });

          await actions.subscribeThread(res.thread.id);
          return res.thread;
        },
        { workspaceId: params.workspaceConnectionId },
      );
    },

    async archiveThread(threadId: string, archived = true): Promise<void> {
      await runOperation(`thread:archive:${threadId}`, async () => {
        await transport.threadRpc("thread.archive", { threadId, archived });
        await actions.unsubscribeThread(threadId);
        setState((prev) => {
          const existing = prev.threadsById[threadId];
          if (!existing) return prev;
          const wsId = existing.workspaceConnectionId;
          const updatedThread: ThreadSummary = {
            ...existing,
            archivedAt: archived ? new Date().toISOString() : null,
          };
          const nextThreadsById = {
            ...prev.threadsById,
            [threadId]: updatedThread,
          };
          const nextWsIds = sortThreads(
            (prev.threadIdsByWorkspace[wsId] ?? [])
              .map((id) => nextThreadsById[id])
              .filter((t): t is ThreadSummary => Boolean(t)),
          );
          const inDraftMode = prev.composeModeByWorkspace[wsId] === "draft";
          const nextView = {
            threadsById: nextThreadsById,
            stagedAttachmentsByThread: prev.stagedAttachmentsByThread,
            viewStateByThread: prev.viewStateByThread,
          };
          const currentActive = prev.activeThreadIdByWorkspace[wsId];
          const nextActive: string | null = inDraftMode
            ? null
            : currentActive &&
                currentActive !== threadId &&
                isThreadSelectable(nextView, currentActive)
              ? currentActive
              : findFirstVisibleThreadId(nextView, nextWsIds);
          return {
            ...prev,
            threadsById: nextThreadsById,
            threadIdsByWorkspace: {
              ...prev.threadIdsByWorkspace,
              [wsId]: nextWsIds,
            },
            activeThreadIdByWorkspace: {
              ...prev.activeThreadIdByWorkspace,
              [wsId]: nextActive,
            },
          };
        });
      });
    },

    async sendTurn(params: {
      readonly threadId: string;
      readonly text: string;
      readonly attachments?: readonly ThreadAttachment[];
      readonly providerId?: string;
      readonly model?: string | null;
      readonly effort?: string | null;
      readonly localApprovalMode?: LocalApprovalMode;
      readonly executionPolicy?: ExecutionPolicy;
      readonly clientRequestId?: string;
    }): Promise<SendTurnResult> {
      const trimmed = params.text.trim();
      if (!trimmed) {
        throw new Error("Message text cannot be empty");
      }
      const revToken = getThreadRevocationToken(params.threadId);
      const submittedDraftRev =
        state.draftRevisionByKey[params.threadId] ??
        state.draftRevisionByThread[params.threadId] ??
        0;
      const submittedComposerSelection =
        state.composerSelectionByThreadId[params.threadId];
      const clientRequestId = params.clientRequestId ?? makeClientRequestId();
      const attachmentsToSend =
        params.attachments ?? state.stagedAttachmentsByThread[params.threadId] ?? [];
      // Cancel any pending debounced draft write before sending.
      const pendingTimer = pendingDraftTimers.get(params.threadId);
      if (pendingTimer !== undefined) {
        clearTimeout(pendingTimer);
        pendingDraftTimers.delete(params.threadId);
      }
      pendingDraftValues.delete(params.threadId);

      const optimistic: OptimisticUserMessage = {
        clientRequestId,
        threadId: params.threadId,
        text: trimmed,
        attachments: attachmentsToSend,
        createdAt: new Date().toISOString(),
        status: "sending",
        baseLastSeq:
          state.lastSeqByThread[params.threadId] ??
          state.threadsById[params.threadId]?.lastSeq ??
          0,
        retryContext: {
          mode: "send",
          ...(params.providerId ? { providerId: params.providerId } : {}),
          ...(params.model !== undefined ? { model: params.model } : {}),
          ...(params.effort !== undefined ? { effort: params.effort } : {}),
          ...(params.localApprovalMode
            ? { localApprovalMode: params.localApprovalMode }
            : {}),
          ...(params.executionPolicy
            ? { executionPolicy: params.executionPolicy }
            : {}),
        },
      };

      setState((prev) => {
        const vs = prev.viewStateByThread[params.threadId];
        const existingOpt = (
          prev.optimisticSendsByThread[params.threadId] ?? []
        ).filter((o) => o.clientRequestId !== clientRequestId);
        return {
          ...prev,
          optimisticSendsByThread: {
            ...prev.optimisticSendsByThread,
            [params.threadId]: [...existingOpt, optimistic],
          },
          stagedAttachmentsByThread: {
            ...prev.stagedAttachmentsByThread,
            [params.threadId]: [],
          },
          ...(vs
            ? {
                viewStateByThread: {
                  ...prev.viewStateByThread,
                  [params.threadId]: {
                    ...vs,
                    draftText: "",
                    updatedAt: new Date().toISOString(),
                  },
                },
              }
            : {}),
        };
      });

      return runOperation(
        `thread:send:${params.threadId}`,
        async () => {
          try {
            const res = await transport.threadRpc<SendTurnResult>(
              "thread.sendTurn",
              {
                threadId: params.threadId,
                text: trimmed,
                clientRequestId,
                ...(attachmentsToSend.length
                  ? { attachments: attachmentsToSend }
                  : {}),
                ...(params.providerId !== undefined
                  ? { providerId: params.providerId }
                  : {}),
                ...(params.model !== undefined ? { model: params.model } : {}),
                ...(params.effort !== undefined ? { effort: params.effort } : {}),
                ...(params.localApprovalMode !== undefined
                  ? { localApprovalMode: params.localApprovalMode }
                  : {}),
                ...(params.executionPolicy !== undefined
                  ? { executionPolicy: params.executionPolicy }
                  : {}),
              },
            );
            if (isThreadRevokedSince(params.threadId, revToken)) {
              return res;
            }
            const currentRev =
              state.draftRevisionByKey[params.threadId] ??
              state.draftRevisionByThread[params.threadId] ??
              0;
            const noNewDraftEdits = currentRev === submittedDraftRev;
            if (noNewDraftEdits) {
              const postTimer = pendingDraftTimers.get(params.threadId);
              if (postTimer !== undefined) {
                clearTimeout(postTimer);
                pendingDraftTimers.delete(params.threadId);
              }
              pendingDraftValues.delete(params.threadId);
            }
            setState((prev) => {
              const vs = prev.viewStateByThread[params.threadId];
              const revNow =
                prev.draftRevisionByKey[params.threadId] ??
                prev.draftRevisionByThread[params.threadId] ??
                0;
              const shouldClearDraft = revNow === submittedDraftRev;
              const nextVs =
                vs && shouldClearDraft
                  ? { ...vs, draftText: "", updatedAt: new Date().toISOString() }
                  : vs;
              const nextQueuedInputs = res.queuedInput
                ? upsertById(
                    prev.queuedInputsByThread[params.threadId] ?? [],
                    res.queuedInput,
                  ).sort((a, b) => a.position - b.position)
                : (prev.queuedInputsByThread[params.threadId] ?? []);
              const userMessagePersisted =
                Boolean(res.turnId) &&
                (prev.messagesByThread[params.threadId] ?? []).some(
                  (m) => m.role === "user" && m.turnId === res.turnId,
                );
              const queuedInputPersisted =
                res.queued &&
                (Boolean(res.queuedInput) ||
                  nextQueuedInputs.some(
                    (q) =>
                      (Boolean(res.queuedInputId) &&
                        q.id === res.queuedInputId) ||
                      (q as { readonly clientRequestId?: string })
                        .clientRequestId === clientRequestId,
                  ));
              const shouldClearOptimistic =
                userMessagePersisted || queuedInputPersisted;
              const remainingOpt = shouldClearOptimistic
                ? (prev.optimisticSendsByThread[params.threadId] ?? []).filter(
                    (o) => o.clientRequestId !== clientRequestId,
                  )
                : (prev.optimisticSendsByThread[params.threadId] ?? []);
              const curComposerSel =
                prev.composerSelectionByThreadId[params.threadId];
              const canSyncComposerSel =
                !res.queued &&
                (curComposerSel === submittedComposerSelection ||
                  !curComposerSel?.dirty);
              const existingThread = prev.threadsById[params.threadId];
              const prevProv =
                submittedComposerSelection?.providerId ??
                resolveThreadProviderId(existingThread) ??
                "";
              const nextProv = params.providerId ?? prevProv;
              const switchedProvider =
                params.providerId !== undefined &&
                prevProv !== "" &&
                params.providerId !== prevProv;
              const nextComposerSel: ThreadComposerSelection = {
                providerId: nextProv,
                model:
                  params.model !== undefined
                    ? params.model
                    : switchedProvider
                      ? null
                      : (submittedComposerSelection?.model ??
                        existingThread?.model ??
                        null),
                effort:
                  params.effort !== undefined
                    ? params.effort
                    : switchedProvider
                      ? null
                      : (submittedComposerSelection?.effort ??
                        existingThread?.effort ??
                        null),
                dirty: false,
              };
              return {
                ...prev,
                optimisticSendsByThread: {
                  ...prev.optimisticSendsByThread,
                  [params.threadId]: remainingOpt,
                },
                ...(canSyncComposerSel
                  ? {
                      composerSelectionByThreadId: {
                        ...prev.composerSelectionByThreadId,
                        [params.threadId]: nextComposerSel,
                      },
                    }
                  : {}),
                ...(!res.queued
                  ? {
                      unreadCutoffSeqByThread: {
                        ...prev.unreadCutoffSeqByThread,
                        [params.threadId]: null,
                      },
                    }
                  : {}),
                ...(res.queuedInput
                  ? {
                      queuedInputsByThread: {
                        ...prev.queuedInputsByThread,
                        [params.threadId]: nextQueuedInputs,
                      },
                    }
                  : {}),
                ...(nextVs
                  ? {
                      viewStateByThread: {
                        ...prev.viewStateByThread,
                        [params.threadId]: nextVs,
                      },
                    }
                  : {}),
              };
            });
            if (noNewDraftEdits && transport.isTauri()) {
              await transport
                .threadRpc("thread.setDraft", {
                  threadId: params.threadId,
                  draftText: "",
                })
                .catch(() => {});
            }
            return res;
          } catch (err) {
            if (!isThreadRevokedSince(params.threadId, revToken)) {
              const uncertain = isUncertainDeliveryError(err);
              setState((prev) => {
                const curOpt =
                  prev.optimisticSendsByThread[params.threadId] ?? [];
                if (uncertain) {
                  return {
                    ...prev,
                    optimisticSendsByThread: {
                      ...prev.optimisticSendsByThread,
                      [params.threadId]: curOpt.map((o) =>
                        o.clientRequestId === clientRequestId
                          ? {
                              ...o,
                              status: "unconfirmed" as const,
                              errorMessage:
                                "Could not confirm delivery — check thread before retrying",
                            }
                          : o,
                      ),
                    },
                  };
                }
                const remainingOpt = curOpt.filter(
                  (o) => o.clientRequestId !== clientRequestId,
                );
                const revNow =
                  prev.draftRevisionByKey[params.threadId] ??
                  prev.draftRevisionByThread[params.threadId] ??
                  0;
                const noNewEdits = revNow === submittedDraftRev;
                const vs = prev.viewStateByThread[params.threadId];
                const curAtts =
                  prev.stagedAttachmentsByThread[params.threadId] ?? [];
                return {
                  ...prev,
                  optimisticSendsByThread: {
                    ...prev.optimisticSendsByThread,
                    [params.threadId]: remainingOpt,
                  },
                  ...(noNewEdits && curAtts.length === 0 && attachmentsToSend.length > 0
                    ? {
                        stagedAttachmentsByThread: {
                          ...prev.stagedAttachmentsByThread,
                          [params.threadId]: attachmentsToSend,
                        },
                      }
                    : {}),
                  ...(noNewEdits && vs && vs.draftText === ""
                    ? {
                        viewStateByThread: {
                          ...prev.viewStateByThread,
                          [params.threadId]: {
                            ...vs,
                            draftText: trimmed,
                            updatedAt: new Date().toISOString(),
                          },
                        },
                      }
                    : {}),
                };
              });
            }
            throw err;
          }
        },
        { threadId: params.threadId },
      );
    },

    async interruptTurn(threadId: string): Promise<void> {
      await runOperation(
        `thread:interrupt:${threadId}`,
        async () => {
          await transport.threadRpc("thread.interrupt", { threadId });
        },
        { threadId },
      );
    },

    async enqueueFollowUp(params: {
      readonly threadId: string;
      readonly text: string;
      readonly attachments?: readonly ThreadAttachment[];
      readonly providerId?: string;
      readonly modelOverride?: string | null;
      readonly effort?: string | null;
      readonly localApprovalMode?: LocalApprovalMode;
      readonly executionPolicy?: ExecutionPolicy;
      readonly clientRequestId?: string;
    }): Promise<SendTurnResult> {
      const trimmed = params.text.trim();
      if (!trimmed) {
        throw new Error("Message text cannot be empty");
      }
      const revToken = getThreadRevocationToken(params.threadId);
      const submittedDraftRev =
        state.draftRevisionByKey[params.threadId] ??
        state.draftRevisionByThread[params.threadId] ??
        0;
      const clientRequestId = params.clientRequestId ?? makeClientRequestId();
      const attachmentsToSend =
        params.attachments ?? state.stagedAttachmentsByThread[params.threadId] ?? [];
      const pendingTimer = pendingDraftTimers.get(params.threadId);
      if (pendingTimer !== undefined) {
        clearTimeout(pendingTimer);
        pendingDraftTimers.delete(params.threadId);
      }
      pendingDraftValues.delete(params.threadId);

      const optimistic: OptimisticUserMessage = {
        clientRequestId,
        threadId: params.threadId,
        text: trimmed,
        attachments: attachmentsToSend,
        createdAt: new Date().toISOString(),
        status: "sending",
        baseLastSeq:
          state.lastSeqByThread[params.threadId] ??
          state.threadsById[params.threadId]?.lastSeq ??
          0,
        retryContext: {
          mode: "followup",
          ...(params.providerId ? { providerId: params.providerId } : {}),
          ...(params.modelOverride !== undefined
            ? { model: params.modelOverride }
            : {}),
          ...(params.effort !== undefined ? { effort: params.effort } : {}),
          ...(params.localApprovalMode
            ? { localApprovalMode: params.localApprovalMode }
            : {}),
          ...(params.executionPolicy
            ? { executionPolicy: params.executionPolicy }
            : {}),
        },
      };

      setState((prev) => {
        const vs = prev.viewStateByThread[params.threadId];
        const existingOpt = (
          prev.optimisticSendsByThread[params.threadId] ?? []
        ).filter((o) => o.clientRequestId !== clientRequestId);
        return {
          ...prev,
          optimisticSendsByThread: {
            ...prev.optimisticSendsByThread,
            [params.threadId]: [...existingOpt, optimistic],
          },
          stagedAttachmentsByThread: {
            ...prev.stagedAttachmentsByThread,
            [params.threadId]: [],
          },
          ...(vs
            ? {
                viewStateByThread: {
                  ...prev.viewStateByThread,
                  [params.threadId]: {
                    ...vs,
                    draftText: "",
                    updatedAt: new Date().toISOString(),
                  },
                },
              }
            : {}),
        };
      });

      return runOperation(
        `queue:${params.threadId}`,
        async () => {
          try {
            const res = await transport.threadRpc<SendTurnResult>(
              "thread.enqueueFollowUp",
              {
                threadId: params.threadId,
                text: trimmed,
                clientRequestId,
                ...(attachmentsToSend.length
                  ? { attachments: attachmentsToSend }
                  : {}),
                ...(params.providerId !== undefined
                  ? { providerId: params.providerId }
                  : {}),
                ...(params.modelOverride !== undefined
                  ? { modelOverride: params.modelOverride }
                  : {}),
                ...(params.effort !== undefined ? { effort: params.effort } : {}),
                ...(params.localApprovalMode !== undefined
                  ? { localApprovalMode: params.localApprovalMode }
                  : {}),
                ...(params.executionPolicy !== undefined
                  ? { executionPolicy: params.executionPolicy }
                  : {}),
              },
            );
            if (isThreadRevokedSince(params.threadId, revToken)) {
              return res;
            }
            const revNow =
              state.draftRevisionByKey[params.threadId] ??
              state.draftRevisionByThread[params.threadId] ??
              0;
            const noNewDraftEdits = revNow === submittedDraftRev;
            if (noNewDraftEdits) {
              const postTimer = pendingDraftTimers.get(params.threadId);
              if (postTimer !== undefined) {
                clearTimeout(postTimer);
                pendingDraftTimers.delete(params.threadId);
              }
              pendingDraftValues.delete(params.threadId);
            }
            setState((prev) => {
              const vs = prev.viewStateByThread[params.threadId];
              const curRev =
                prev.draftRevisionByKey[params.threadId] ??
                prev.draftRevisionByThread[params.threadId] ??
                0;
              const shouldClearDraft = curRev === submittedDraftRev;
              const nextVs =
                vs && shouldClearDraft
                  ? { ...vs, draftText: "", updatedAt: new Date().toISOString() }
                  : vs;
              const nextQueuedInputs = res.queuedInput
                ? upsertById(
                    prev.queuedInputsByThread[params.threadId] ?? [],
                    res.queuedInput,
                  ).sort((a, b) => a.position - b.position)
                : (prev.queuedInputsByThread[params.threadId] ?? []);
              const userMessagePersisted =
                Boolean(res.turnId) &&
                (prev.messagesByThread[params.threadId] ?? []).some(
                  (m) => m.role === "user" && m.turnId === res.turnId,
                );
              const queuedInputPersisted =
                res.queued &&
                (Boolean(res.queuedInput) ||
                  nextQueuedInputs.some(
                    (q) =>
                      (Boolean(res.queuedInputId) &&
                        q.id === res.queuedInputId) ||
                      (q as { readonly clientRequestId?: string })
                        .clientRequestId === clientRequestId,
                  ));
              const shouldClearOptimistic =
                userMessagePersisted || queuedInputPersisted;
              const remainingOpt = shouldClearOptimistic
                ? (prev.optimisticSendsByThread[params.threadId] ?? []).filter(
                    (o) => o.clientRequestId !== clientRequestId,
                  )
                : (prev.optimisticSendsByThread[params.threadId] ?? []);
              return {
                ...prev,
                optimisticSendsByThread: {
                  ...prev.optimisticSendsByThread,
                  [params.threadId]: remainingOpt,
                },
                ...(!res.queued
                  ? {
                      unreadCutoffSeqByThread: {
                        ...prev.unreadCutoffSeqByThread,
                        [params.threadId]: null,
                      },
                    }
                  : {}),
                ...(res.queuedInput
                  ? {
                      queuedInputsByThread: {
                        ...prev.queuedInputsByThread,
                        [params.threadId]: nextQueuedInputs,
                      },
                    }
                  : {}),
                ...(nextVs
                  ? {
                      viewStateByThread: {
                        ...prev.viewStateByThread,
                        [params.threadId]: nextVs,
                      },
                    }
                  : {}),
              };
            });
            if (noNewDraftEdits && transport.isTauri()) {
              await transport
                .threadRpc("thread.setDraft", {
                  threadId: params.threadId,
                  draftText: "",
                })
                .catch(() => {});
            }
            return res;
          } catch (err) {
            if (!isThreadRevokedSince(params.threadId, revToken)) {
              const uncertain = isUncertainDeliveryError(err);
              setState((prev) => {
                const curOpt =
                  prev.optimisticSendsByThread[params.threadId] ?? [];
                if (uncertain) {
                  return {
                    ...prev,
                    optimisticSendsByThread: {
                      ...prev.optimisticSendsByThread,
                      [params.threadId]: curOpt.map((o) =>
                        o.clientRequestId === clientRequestId
                          ? {
                              ...o,
                              status: "unconfirmed" as const,
                              errorMessage:
                                "Could not confirm delivery — check thread before retrying",
                            }
                          : o,
                      ),
                    },
                  };
                }
                const remainingOpt = curOpt.filter(
                  (o) => o.clientRequestId !== clientRequestId,
                );
                const revNow =
                  prev.draftRevisionByKey[params.threadId] ??
                  prev.draftRevisionByThread[params.threadId] ??
                  0;
                const noNewEdits = revNow === submittedDraftRev;
                const vs = prev.viewStateByThread[params.threadId];
                const curAtts =
                  prev.stagedAttachmentsByThread[params.threadId] ?? [];
                return {
                  ...prev,
                  optimisticSendsByThread: {
                    ...prev.optimisticSendsByThread,
                    [params.threadId]: remainingOpt,
                  },
                  ...(noNewEdits && curAtts.length === 0 && attachmentsToSend.length > 0
                    ? {
                        stagedAttachmentsByThread: {
                          ...prev.stagedAttachmentsByThread,
                          [params.threadId]: attachmentsToSend,
                        },
                      }
                    : {}),
                  ...(noNewEdits && vs && vs.draftText === ""
                    ? {
                        viewStateByThread: {
                          ...prev.viewStateByThread,
                          [params.threadId]: {
                            ...vs,
                            draftText: trimmed,
                            updatedAt: new Date().toISOString(),
                          },
                        },
                      }
                    : {}),
                };
              });
            }
            throw err;
          }
        },
        { threadId: params.threadId },
      );
    },

    dismissOptimisticSend(key: string, clientRequestId: string): void {
      setState((prev) => {
        const list = prev.optimisticSendsByThread[key];
        if (!list?.length) return prev;
        const remaining = list.filter(
          (o) => o.clientRequestId !== clientRequestId,
        );
        if (remaining.length === list.length) return prev;
        const nextMap = { ...prev.optimisticSendsByThread };
        if (remaining.length > 0) {
          nextMap[key] = remaining;
        } else {
          delete nextMap[key];
        }
        return {
          ...prev,
          optimisticSendsByThread: nextMap,
        };
      });
    },

    async retryOptimisticSend(
      key: string,
      clientRequestId: string,
    ): Promise<void> {
      const opt = (state.optimisticSendsByThread[key] ?? []).find(
        (o) => o.clientRequestId === clientRequestId,
      );
      if (!opt) return;
      const ctx = opt.retryContext;
      if (key.startsWith("__draft__:") || ctx?.mode === "create") {
        const wsId =
          ctx?.workspaceConnectionId ??
          (key.startsWith("__draft__:")
            ? key.slice("__draft__:".length)
            : (state.activeWorkspaceId ?? "local"));
        await actions.createAndSend({
          workspaceConnectionId: wsId,
          text: opt.text,
          attachments: opt.attachments,
          clientRequestId: opt.clientRequestId,
          ...(ctx?.draftId ? { draftId: ctx.draftId } : {}),
          ...(ctx?.title ? { title: ctx.title } : {}),
          ...(ctx?.providerId ? { providerId: ctx.providerId } : {}),
          ...(ctx?.model !== undefined ? { model: ctx.model } : {}),
          ...(ctx?.effort !== undefined ? { effort: ctx.effort } : {}),
          ...(ctx?.capabilityProfile
            ? { capabilityProfile: ctx.capabilityProfile }
            : {}),
          ...(ctx?.localApprovalMode
            ? { localApprovalMode: ctx.localApprovalMode }
            : {}),
          ...(ctx?.executionPolicy
            ? { executionPolicy: ctx.executionPolicy }
            : {}),
          ...(ctx?.environmentKind
            ? { environmentKind: ctx.environmentKind }
            : {}),
          ...(ctx?.environmentConfig
            ? { environmentConfig: ctx.environmentConfig }
            : {}),
          ...(ctx?.environmentSelection !== undefined
            ? { environmentSelection: ctx.environmentSelection }
            : {}),
          ...(ctx?.linkedRecords && ctx.linkedRecords.length > 0
            ? { linkedRecords: ctx.linkedRecords }
            : {}),
          ...(ctx?.confirmEscalation !== undefined
            ? { confirmEscalation: ctx.confirmEscalation }
            : {}),
          ...(ctx?.originKind ? { originKind: ctx.originKind } : {}),
          ...(ctx?.originRef !== undefined ? { originRef: ctx.originRef } : {}),
        });
        return;
      }
      if (ctx?.mode === "followup") {
        await actions.enqueueFollowUp({
          threadId: key,
          text: opt.text,
          attachments: opt.attachments,
          clientRequestId: opt.clientRequestId,
          ...(ctx.providerId ? { providerId: ctx.providerId } : {}),
          ...(ctx.model !== undefined ? { modelOverride: ctx.model } : {}),
          ...(ctx.effort !== undefined ? { effort: ctx.effort } : {}),
          ...(ctx.localApprovalMode
            ? { localApprovalMode: ctx.localApprovalMode }
            : {}),
          ...(ctx.executionPolicy
            ? { executionPolicy: ctx.executionPolicy }
            : {}),
        });
        return;
      }
      await actions.sendTurn({
        threadId: key,
        text: opt.text,
        attachments: opt.attachments,
        clientRequestId: opt.clientRequestId,
        ...(ctx?.providerId ? { providerId: ctx.providerId } : {}),
        ...(ctx?.model !== undefined ? { model: ctx.model } : {}),
        ...(ctx?.effort !== undefined ? { effort: ctx.effort } : {}),
        ...(ctx?.localApprovalMode
          ? { localApprovalMode: ctx.localApprovalMode }
          : {}),
        ...(ctx?.executionPolicy
          ? { executionPolicy: ctx.executionPolicy }
          : {}),
      });
    },

    async retargetQueuedInput(
      threadId: string,
      inputId: string,
    ): Promise<QueuedInput> {
      const revToken = getThreadRevocationToken(threadId);
      return runOperation(
        `queue:${threadId}`,
        async () => {
          const res = await transport.threadRpc<{ queuedInput: QueuedInput }>(
            "thread.retargetQueuedInput",
            { threadId, inputId },
          );
          if (isThreadRevokedSince(threadId, revToken)) {
            return res.queuedInput;
          }
          setState((prev) => {
            const sendKey = `thread:send:${threadId}`;
            const curSendOp = prev.operationsByKey[sendKey];
            const shouldClearEnvSendErr =
              curSendOp?.errorCode === "ENVIRONMENT_CHANGED";
            return {
              ...prev,
              queuedInputsByThread: {
                ...prev.queuedInputsByThread,
                [threadId]: upsertById(
                  prev.queuedInputsByThread[threadId] ?? [],
                  res.queuedInput,
                ).sort((a, b) => a.position - b.position),
              },
              ...(shouldClearEnvSendErr
                ? {
                    operationsByKey: {
                      ...prev.operationsByKey,
                      [sendKey]: { busy: false, error: null, errorCode: null },
                    },
                  }
                : {}),
            };
          });
          return res.queuedInput;
        },
        { threadId },
      );
    },

    async editQueuedInput(
      threadId: string,
      inputId: string,
      text: string,
    ): Promise<QueuedInput> {
      const revToken = getThreadRevocationToken(threadId);
      return runOperation(
        `queue:${threadId}`,
        async () => {
          const res = await transport.threadRpc<{ queuedInput: QueuedInput }>(
            "thread.editQueuedInput",
            { threadId, inputId, text: text.trim() },
          );
          if (isThreadRevokedSince(threadId, revToken)) {
            return res.queuedInput;
          }
          setState((prev) => {
            const sendKey = `thread:send:${threadId}`;
            const curSendOp = prev.operationsByKey[sendKey];
            const shouldClearEnvSendErr =
              curSendOp?.errorCode === "ENVIRONMENT_CHANGED";
            return {
              ...prev,
              queuedInputsByThread: {
                ...prev.queuedInputsByThread,
                [threadId]: upsertById(
                  prev.queuedInputsByThread[threadId] ?? [],
                  res.queuedInput,
                ).sort((a, b) => a.position - b.position),
              },
              ...(shouldClearEnvSendErr
                ? {
                    operationsByKey: {
                      ...prev.operationsByKey,
                      [sendKey]: { busy: false, error: null, errorCode: null },
                    },
                  }
                : {}),
            };
          });
          return res.queuedInput;
        },
        { threadId },
      );
    },

    async reorderQueuedInput(
      threadId: string,
      orderedIds: readonly string[],
    ): Promise<void> {
      const revToken = getThreadRevocationToken(threadId);
      await runOperation(
        `queue:${threadId}`,
        async () => {
          await transport.threadRpc("thread.reorderQueuedInput", {
            threadId,
            orderedIds,
          });
          if (isThreadRevokedSince(threadId, revToken)) {
            return;
          }
          const orderMap = new Map(orderedIds.map((id, idx) => [id, idx]));
          setState((prev) => ({
            ...prev,
            queuedInputsByThread: {
              ...prev.queuedInputsByThread,
              [threadId]: [...(prev.queuedInputsByThread[threadId] ?? [])]
                .map((item) => ({
                  ...item,
                  position: orderMap.get(item.id) ?? item.position,
                }))
                .sort((a, b) => a.position - b.position),
            },
          }));
        },
        { threadId },
      );
    },

    async cancelQueuedInput(threadId: string, inputId: string): Promise<void> {
      const revToken = getThreadRevocationToken(threadId);
      await runOperation(
        `queue:${threadId}`,
        async () => {
          await transport.threadRpc("thread.cancelQueuedInput", {
            threadId,
            inputId,
          });
          if (isThreadRevokedSince(threadId, revToken)) {
            return;
          }
          setState((prev) => ({
            ...prev,
            queuedInputsByThread: {
              ...prev.queuedInputsByThread,
              [threadId]: (prev.queuedInputsByThread[threadId] ?? []).map((q) =>
                q.id === inputId ? { ...q, status: "cancelled" } : q,
              ),
            },
          }));
        },
        { threadId },
      );
    },

    async saveDraftAttachment(params: {
      readonly workspaceConnectionId: string;
      readonly draftId?: string;
      readonly name: string;
      readonly mimeType?: string | null;
      readonly byteLen: number;
      readonly dataBase64: string;
    }): Promise<{ readonly attachment: ThreadAttachment }> {
      if (params.byteLen > MAX_ATTACHMENT_BYTES) {
        throw new Error(`Attachment "${params.name}" exceeds the 5 MiB limit.`);
      }
      const normalizedMime = inferAttachmentMimeType(
        params.name,
        params.mimeType,
      );
      if (!ALLOWED_ATTACHMENT_MIME_TYPES.has(normalizedMime)) {
        throw new Error(
          `Unsupported attachment type "${normalizedMime || "unknown"}" for "${params.name}".`,
        );
      }
      const wsId = params.workspaceConnectionId;
      const wsRevToken = getWorkspaceRevocationToken(wsId);
      const draftKey = draftOptimisticKey(wsId);
      const currentDraft = buildDefaultComposeDraft(wsId, state);
      const draftId = params.draftId ?? currentDraft.draftId;
      if (!state.draftComposerByWorkspace[wsId]) {
        setState((prev) => ({
          ...prev,
          draftComposerByWorkspace: {
            ...prev.draftComposerByWorkspace,
            [wsId]: currentDraft,
          },
        }));
      }
      const existing = currentDraft.attachments;
      if (existing.length >= MAX_ATTACHMENTS_PER_TURN) {
        throw new Error(
          `You can attach up to ${MAX_ATTACHMENTS_PER_TURN} files per message.`,
        );
      }

      return runOperation(
        `attachment:save:${draftKey}`,
        async () => {
          const res = await transport.threadRpc<{
            draftId?: string;
            attachment: ThreadAttachment;
          }>("draft.attachment.save", {
            workspaceConnectionId: wsId,
            draftId,
            name: params.name,
            mimeType: normalizedMime,
            dataBase64: params.dataBase64,
          });
          if (isWorkspaceRevokedSince(wsId, wsRevToken)) {
            return { attachment: res.attachment };
          }
          setState((prev) => {
            const curDraft = buildDefaultComposeDraft(wsId, prev);
            return {
              ...prev,
              draftRevisionByKey: {
                ...prev.draftRevisionByKey,
                [draftKey]: (prev.draftRevisionByKey[draftKey] ?? 0) + 1,
              },
              draftComposerByWorkspace: {
                ...prev.draftComposerByWorkspace,
                [wsId]: {
                  ...curDraft,
                  ...(res.draftId ? { draftId: res.draftId } : {}),
                  attachments: [...curDraft.attachments, res.attachment],
                  updatedAt: new Date().toISOString(),
                },
              },
            };
          });
          return { attachment: res.attachment };
        },
        { workspaceId: wsId },
      );
    },

    async deleteDraftAttachment(
      workspaceConnectionId: string,
      attachmentId: string,
      draftId?: string,
    ): Promise<void> {
      const wsRevToken = getWorkspaceRevocationToken(workspaceConnectionId);
      const draftKey = draftOptimisticKey(workspaceConnectionId);
      const resolvedDraftId =
        draftId ??
        state.draftComposerByWorkspace[workspaceConnectionId]?.draftId ??
        buildDefaultComposeDraft(workspaceConnectionId, state).draftId;
      await runOperation(
        `attachment:delete:${attachmentId}`,
        async () => {
          if (transport.isTauri()) {
            await transport.threadRpc("draft.attachment.delete", {
              workspaceConnectionId,
              draftId: resolvedDraftId,
              attachmentId,
            });
          }
          if (isWorkspaceRevokedSince(workspaceConnectionId, wsRevToken)) {
            return;
          }
          setState((prev) => {
            const curDraft = buildDefaultComposeDraft(
              workspaceConnectionId,
              prev,
            );
            return {
              ...prev,
              draftRevisionByKey: {
                ...prev.draftRevisionByKey,
                [draftKey]: (prev.draftRevisionByKey[draftKey] ?? 0) + 1,
              },
              draftComposerByWorkspace: {
                ...prev.draftComposerByWorkspace,
                [workspaceConnectionId]: {
                  ...curDraft,
                  attachments: curDraft.attachments.filter(
                    (a) => a.id !== attachmentId,
                  ),
                  updatedAt: new Date().toISOString(),
                },
              },
            };
          });
        },
        { workspaceId: workspaceConnectionId },
      );
    },

    async stageAttachment(params: {
      readonly threadId: string | null;
      readonly workspaceConnectionId?: string;
      readonly providerId?: string;
      readonly model?: string;
      readonly name: string;
      readonly mimeType?: string | null;
      readonly byteLen: number;
      readonly dataBase64: string;
    }): Promise<{ readonly threadId: string; readonly attachment: ThreadAttachment }> {
      if (params.byteLen > MAX_ATTACHMENT_BYTES) {
        throw new Error(`Attachment "${params.name}" exceeds the 5 MiB limit.`);
      }
      const normalizedMime = inferAttachmentMimeType(
        params.name,
        params.mimeType,
      );
      if (!ALLOWED_ATTACHMENT_MIME_TYPES.has(normalizedMime)) {
        throw new Error(
          `Unsupported attachment type "${normalizedMime || "unknown"}" for "${params.name}".`,
        );
      }

      const wsIdForStage =
        params.workspaceConnectionId ??
        (params.threadId
          ? state.threadsById[params.threadId]?.workspaceConnectionId
          : undefined) ??
        state.activeWorkspaceId ??
        undefined;
      if (!params.threadId || params.threadId.startsWith("__draft__:")) {
        if (!wsIdForStage) {
          throw new Error("Select a workspace before attaching files.");
        }
        const saved = await actions.saveDraftAttachment({
          workspaceConnectionId: wsIdForStage,
          name: params.name,
          mimeType: normalizedMime,
          byteLen: params.byteLen,
          dataBase64: params.dataBase64,
        });
        return {
          threadId: draftOptimisticKey(wsIdForStage),
          attachment: saved.attachment,
        };
      }

      const targetThreadId = params.threadId;
      const revToken = getThreadRevocationToken(targetThreadId, wsIdForStage);
      if (state.principalMismatchByThread[targetThreadId]) {
        throw new Error(
          state.principalMismatchByThread[targetThreadId] ??
            "PRINCIPAL_MISMATCH",
        );
      }

      const existing = state.stagedAttachmentsByThread[targetThreadId] ?? [];
      if (existing.length >= MAX_ATTACHMENTS_PER_TURN) {
        throw new Error(
          `You can attach up to ${MAX_ATTACHMENTS_PER_TURN} files per message.`,
        );
      }

      return runOperation(
        `attachment:save:${targetThreadId}`,
        async () => {
          const res = await transport.threadRpc<{
            attachment: ThreadAttachment;
          }>("thread.attachment.save", {
            threadId: targetThreadId,
            name: params.name,
            mimeType: normalizedMime,
            dataBase64: params.dataBase64,
          });
          if (isThreadRevokedSince(targetThreadId, revToken, wsIdForStage)) {
            return { threadId: targetThreadId, attachment: res.attachment };
          }
          setState((prev) => ({
            ...prev,
            draftRevisionByKey: {
              ...prev.draftRevisionByKey,
              [targetThreadId]:
                (prev.draftRevisionByKey[targetThreadId] ??
                  prev.draftRevisionByThread[targetThreadId] ??
                  0) + 1,
            },
            stagedAttachmentsByThread: {
              ...prev.stagedAttachmentsByThread,
              [targetThreadId]: [
                ...(prev.stagedAttachmentsByThread[targetThreadId] ?? []),
                res.attachment,
              ],
            },
          }));
          return { threadId: targetThreadId, attachment: res.attachment };
        },
        { threadId: targetThreadId, ...(wsIdForStage ? { workspaceId: wsIdForStage } : {}) },
      );
    },

    async removeStagedAttachment(
      threadId: string,
      attachmentId: string,
    ): Promise<void> {
      if (threadId.startsWith("__draft__:")) {
        const wsId = threadId.slice("__draft__:".length);
        await actions.deleteDraftAttachment(wsId, attachmentId);
        return;
      }
      const revToken = getThreadRevocationToken(threadId);
      await runOperation(
        `attachment:delete:${attachmentId}`,
        async () => {
          if (transport.isTauri()) {
            await transport.threadRpc("thread.attachment.delete", {
              threadId,
              attachmentId,
            });
          }
          if (isThreadRevokedSince(threadId, revToken)) {
            return;
          }
          setState((prev) => ({
            ...prev,
            draftRevisionByKey: {
              ...prev.draftRevisionByKey,
              [threadId]:
                (prev.draftRevisionByKey[threadId] ??
                  prev.draftRevisionByThread[threadId] ??
                  0) + 1,
            },
            stagedAttachmentsByThread: {
              ...prev.stagedAttachmentsByThread,
              [threadId]: (
                prev.stagedAttachmentsByThread[threadId] ?? []
              ).filter((a) => a.id !== attachmentId),
            },
          }));
        },
        { threadId },
      );
    },

    async resolveInteraction(params: {
      readonly threadId: string;
      readonly interactionId: string;
      readonly decision: "approve" | "reject" | "answer";
      readonly input?: Record<string, unknown>;
      readonly note?: string;
    }): Promise<void> {
      const revToken = getThreadRevocationToken(params.threadId);
      const interaction = (
        state.interactionsByThread[params.threadId] ?? []
      ).find((ix) => ix.id === params.interactionId);

      await runOperation(
        `interaction:${params.interactionId}`,
        async () => {
          if (interaction?.kind === "workspace_approval_link") {
            if (params.decision !== "approve" && params.decision !== "reject") {
              throw new Error(
                "Workspace approvals require an approve or reject decision.",
              );
            }
            const payload = interaction.payload ?? {};
            const workspaceId =
              typeof payload["workspaceId"] === "string" &&
              payload["workspaceId"].trim()
                ? payload["workspaceId"]
                : (state.threadsById[params.threadId]?.workspaceConnectionId ??
                  "");
            const approvalId =
              typeof payload["approvalId"] === "string"
                ? payload["approvalId"]
                : "";
            if (!workspaceId || !approvalId) {
              throw new Error(
                "Workspace approval card is missing workspaceId or approvalId.",
              );
            }
            const expectedVersion =
              typeof payload["expectedVersion"] === "number" &&
              Number.isFinite(payload["expectedVersion"])
                ? payload["expectedVersion"]
                : undefined;
            if (expectedVersion === undefined) {
              throw new Error(
                "Refresh approvals before resolving — missing approval version",
              );
            }

            const isPendingVeto =
              payload["approvalStatus"] === "pending_veto" ||
              (typeof payload["vetoExpiresAt"] === "string" &&
                payload["vetoExpiresAt"].trim().length > 0) ||
              (typeof payload["autoRunsAt"] === "string" &&
                payload["autoRunsAt"].trim().length > 0);
            const effectiveDecision: WorkspaceApprovalDecision =
              isPendingVeto
                ? params.decision === "reject"
                  ? "veto"
                  : params.decision === "approve"
                    ? "run_now"
                    : params.decision
                : params.decision;

            try {
              await transport.resolveApproval({
                workspaceId,
                approvalId,
                decision: effectiveDecision,
                expectedVersion,
                ...(params.note ? { note: params.note } : {}),
              });
            } catch (err) {
              const payloadRequiresHuman =
                payload["externalSend"] === true ||
                payload["requireFourEyes"] === true ||
                payload["requiredApproverRole"] === "owner_only" ||
                payload["humanConfirmationRequired"] === true;
              const { errorCode } = extractErrorInfo(err);
              if (
                (effectiveDecision === "veto" ||
                  effectiveDecision === "run_now") &&
                errorCode === "UNSUPPORTED_ACTION"
              ) {
                actions.showToast(
                  "Workspace server does not support this approval action yet",
                );
              } else if (
                isHumanOnlyApprovalError(err) ||
                ((effectiveDecision === "approve" ||
                  effectiveDecision === "run_now") &&
                  payloadRequiresHuman &&
                  errorCode === "FORBIDDEN")
              ) {
                actions.showToast(
                  "Direct human confirmation required — opening in Workspace App",
                );
                await actions.openApprovalInApp(workspaceId, approvalId);
                void Promise.allSettled([
                  actions.refreshOperationalLists(workspaceId),
                  actions.loadThread(params.threadId),
                ]);
                throw err;
              }
              await Promise.allSettled([
                actions.refreshOperationalLists(workspaceId),
                actions.loadThread(params.threadId),
              ]);
              throw err;
            }

            if (isThreadRevokedSince(params.threadId, revToken, workspaceId)) {
              return;
            }
            setState((prev) => {
              const list = (
                prev.interactionsByThread[params.threadId] ?? []
              ).map((ix) =>
                ix.id === params.interactionId
                  ? {
                      ...ix,
                      status: "resolved" as const,
                      resolution: {
                        decision:
                          effectiveDecision === "veto"
                            ? "veto"
                            : effectiveDecision === "run_now"
                              ? "approve"
                              : params.decision,
                        ...(effectiveDecision === "veto"
                          ? { resolution: "vetoed" }
                          : effectiveDecision === "run_now"
                            ? { resolution: "approved" }
                            : {}),
                        ...(params.note ? { note: params.note } : {}),
                      },
                      resolvedAt: new Date().toISOString(),
                    }
                  : ix,
              );
              const pendingCount = list.filter(
                (i) => i.status === "pending",
              ).length;
              const existingThread = prev.threadsById[params.threadId];
              const wsApprovals = (
                prev.approvalsByWorkspaceId[workspaceId] ?? []
              ).filter((item) => item.approval.id !== approvalId);
              return {
                ...prev,
                approvals: prev.approvals.filter(
                  (item) => item.approval.id !== approvalId,
                ),
                approvalsByWorkspaceId: {
                  ...prev.approvalsByWorkspaceId,
                  [workspaceId]: wsApprovals,
                },
                interactionsByThread: {
                  ...prev.interactionsByThread,
                  [params.threadId]: list,
                },
                ...(existingThread
                  ? {
                      threadsById: {
                        ...prev.threadsById,
                        [params.threadId]: {
                          ...existingThread,
                          pendingInteractionCount: pendingCount,
                        },
                      },
                    }
                  : {}),
              };
            });
            await actions
              .refreshOperationalLists(
                state.activeWorkspaceId ?? workspaceId,
              )
              .catch(() => {});
            if (state.activeWorkspaceId && state.activeWorkspaceId !== workspaceId) {
              void actions.refreshWorkspaceApprovals(workspaceId).catch(() => {});
            }
            return;
          }

          await transport.threadRpc("thread.interaction.resolve", {
            threadId: params.threadId,
            interactionId: params.interactionId,
            decision: params.decision,
            ...(params.input ? { input: params.input } : {}),
            ...(params.note ? { note: params.note } : {}),
          });
          if (isThreadRevokedSince(params.threadId, revToken)) {
            return;
          }
          setState((prev) => {
            const list = (prev.interactionsByThread[params.threadId] ?? []).map(
              (ix) =>
                ix.id === params.interactionId
                  ? {
                      ...ix,
                      status: "resolved" as const,
                      resolution: {
                        decision: params.decision,
                        ...(params.input ?? {}),
                        ...(params.note ? { note: params.note } : {}),
                      },
                      resolvedAt: new Date().toISOString(),
                    }
                  : ix,
            );
            const pendingCount = list.filter((i) => i.status === "pending").length;
            const existingThread = prev.threadsById[params.threadId];
            return {
              ...prev,
              interactionsByThread: {
                ...prev.interactionsByThread,
                [params.threadId]: list,
              },
              ...(existingThread
                ? {
                    threadsById: {
                      ...prev.threadsById,
                      [params.threadId]: {
                        ...existingThread,
                        pendingInteractionCount: pendingCount,
                      },
                    },
                  }
                : {}),
            };
          });
        },
        { threadId: params.threadId },
      );
    },

    async flushDraft(threadId: string): Promise<void> {
      const existingTimer = pendingDraftTimers.get(threadId);
      if (existingTimer !== undefined) {
        clearTimeout(existingTimer);
        pendingDraftTimers.delete(threadId);
      }
      if (!pendingDraftValues.has(threadId)) return;
      const draftText = pendingDraftValues.get(threadId) ?? "";
      pendingDraftValues.delete(threadId);
      if (!transport.isTauri()) return;
      await transport.threadRpc("thread.setDraft", { threadId, draftText });
    },

    setDraft(threadId: string, draftText: string): void {
      setState((prev) => {
        const existing = prev.viewStateByThread[threadId];
        const nextRev = (prev.draftRevisionByThread[threadId] ?? 0) + 1;
        return {
          ...prev,
          draftRevisionByThread: {
            ...prev.draftRevisionByThread,
            [threadId]: nextRev,
          },
          draftRevisionByKey: {
            ...prev.draftRevisionByKey,
            [threadId]: nextRev,
          },
          viewStateByThread: {
            ...prev.viewStateByThread,
            [threadId]: existing
              ? { ...existing, draftText, updatedAt: new Date().toISOString() }
              : {
                  threadId,
                  draftText,
                  lastReadSeq: prev.lastSeqByThread[threadId] ?? 0,
                  scrollOffset: 0,
                  contextRailOpen: Boolean(
                    prev.contextRailOpenByThread[threadId],
                  ),
                  updatedAt: new Date().toISOString(),
                },
          },
        };
      });
      if (!transport.isTauri()) return;
      pendingDraftValues.set(threadId, draftText);
      const prevTimer = pendingDraftTimers.get(threadId);
      if (prevTimer !== undefined) {
        clearTimeout(prevTimer);
      }
      const timer = setTimeout(() => {
        pendingDraftTimers.delete(threadId);
        void actions.flushDraft(threadId).catch(() => {});
      }, draftDebounceMs);
      pendingDraftTimers.set(threadId, timer);
    },

    async flushScrollOffset(threadId: string): Promise<void> {
      const existingTimer = pendingScrollTimers.get(threadId);
      if (existingTimer !== undefined) {
        clearTimeout(existingTimer);
        pendingScrollTimers.delete(threadId);
      }
      if (!pendingScrollValues.has(threadId)) return;
      const scrollOffset = pendingScrollValues.get(threadId) ?? 0;
      pendingScrollValues.delete(threadId);
      if (!transport.isTauri()) return;
      await transport.threadRpc("thread.setViewState", {
        threadId,
        scrollOffset,
      });
    },

    setScrollOffset(threadId: string, scrollOffset: number): void {
      const normalized = Math.max(0, Math.round(scrollOffset));
      setState((prev) => {
        const existing = prev.viewStateByThread[threadId];
        return {
          ...prev,
          viewStateByThread: {
            ...prev.viewStateByThread,
            [threadId]: existing
              ? {
                  ...existing,
                  scrollOffset: normalized,
                  updatedAt: new Date().toISOString(),
                }
              : {
                  threadId,
                  draftText: "",
                  lastReadSeq: prev.lastSeqByThread[threadId] ?? 0,
                  scrollOffset: normalized,
                  contextRailOpen: Boolean(
                    prev.contextRailOpenByThread[threadId],
                  ),
                  updatedAt: new Date().toISOString(),
                },
          },
        };
      });
      if (!transport.isTauri()) return;
      pendingScrollValues.set(threadId, normalized);
      const prevTimer = pendingScrollTimers.get(threadId);
      if (prevTimer !== undefined) {
        clearTimeout(prevTimer);
      }
      const timer = setTimeout(() => {
        pendingScrollTimers.delete(threadId);
        void actions.flushScrollOffset(threadId).catch(() => {});
      }, draftDebounceMs);
      pendingScrollTimers.set(threadId, timer);
    },

    flushPendingViewState(): void {
      for (const tid of Array.from(pendingDraftValues.keys())) {
        void actions.flushDraft(tid).catch(() => {});
      }
      for (const tid of Array.from(pendingScrollValues.keys())) {
        void actions.flushScrollOffset(tid).catch(() => {});
      }
    },

    async markRead(threadId: string, lastReadSeq: number): Promise<void> {
      setState((prev) => {
        const existingThread = prev.threadsById[threadId];
        const existingVs = prev.viewStateByThread[threadId];
        return {
          ...prev,
          ...(existingThread
            ? {
                threadsById: {
                  ...prev.threadsById,
                  [threadId]: {
                    ...existingThread,
                    lastReadSeq,
                    unreadCount: 0,
                  },
                },
              }
            : {}),
          ...(existingVs
            ? {
                viewStateByThread: {
                  ...prev.viewStateByThread,
                  [threadId]: { ...existingVs, lastReadSeq },
                },
              }
            : {}),
        };
      });
      if (!transport.isTauri()) return;
      await transport.threadRpc("thread.markRead", { threadId, lastReadSeq });
    },

    async pairWorkspace(input: PairWorkspaceInput): Promise<WorkspaceSummary> {
      return runOperation("pair", async () => {
        const imported = state.localStatus?.pendingCloudPairing?.workspaceUrl ?? state.localStatus?.unconfirmedCloudImportUrl;
        const summary = await transport.pairWorkspace(input);
        await actions.refreshConnections();
        setState((prev) => ({
          ...prev,
          ...applyWorkspaceSwitchSlice(prev, summary.id),
          activeAppModuleByWorkspace: {
            ...prev.activeAppModuleByWorkspace,
            [summary.id]: "home",
          },
        }));
        if (imported === summary.baseUrl) actions.selectAppModule("team");
        pendingRecoveryRetry.delete(summary.id);
        attemptedEnabledAppsWhenConnected.delete(summary.id);
        void actions.refreshWorkspaceEnabledApps(summary.id);
        void loadWorkspaceDraftAndDefaults(summary.id).catch(() => null);
        await Promise.allSettled([
          actions.loadWorkspaceRepositories(summary.id),
          actions.loadWorkspaceEnvironments(summary.id),
          actions.loadProjectDefaultEnvironments(summary.id),
          actions.loadProjectDefaultDismissals(summary.id),
          actions.loadGitHubStatus(summary.id),
          actions.refreshThreads(summary.id),
          actions.refreshOperationalLists(summary.id),
        ]);
        return summary;
      });
    },

    async unpairWorkspace(workspaceId: string): Promise<void> {
      actions.clearSearch();
      await runOperation(`unpair:${workspaceId}`, async () => {
        // Cancel any coalesced apps refresh and bump sequence to discard in-flight responses.
        const pendingAppsTimer = pendingEnabledAppsTimers.get(workspaceId);
        if (pendingAppsTimer) {
          clearTimeout(pendingAppsTimer);
          pendingEnabledAppsTimers.delete(workspaceId);
        }
        enabledAppsSeqByWorkspace.set(
          workspaceId,
          (enabledAppsSeqByWorkspace.get(workspaceId) ?? 0) + 1,
        );
        pendingRecoveryRetry.delete(workspaceId);
        attemptedEnabledAppsWhenConnected.delete(workspaceId);
        await transport.unpairWorkspace(workspaceId);
        revokePrincipalAccess({
          workspaceId,
          removeWorkspaceThreads: true,
        });
        setState((prev) => {
          const nextApprovalsByWs = { ...prev.approvalsByWorkspaceId };
          delete nextApprovalsByWs[workspaceId];
          const nextEnabledAppsByWs = { ...prev.enabledAppsByWorkspace };
          delete nextEnabledAppsByWs[workspaceId];
          const nextCustomModulesByWs = { ...prev.customModulesByWorkspace };
          delete nextCustomModulesByWs[workspaceId];
          const nextActiveAppModuleByWs = { ...prev.activeAppModuleByWorkspace };
          delete nextActiveAppModuleByWs[workspaceId];
          const nextActiveAppRouteByWs = { ...prev.activeAppRouteByWorkspace };
          delete nextActiveAppRouteByWs[workspaceId];
          return {
            ...prev,
            approvalsByWorkspaceId: nextApprovalsByWs,
            enabledAppsByWorkspace: nextEnabledAppsByWs,
            customModulesByWorkspace: nextCustomModulesByWs,
            activeAppModuleByWorkspace: nextActiveAppModuleByWs,
            activeAppRouteByWorkspace: nextActiveAppRouteByWs,
            ...(prev.activeWorkspaceId === workspaceId
              ? { approvals: [], automations: [], runs: [] }
              : {}),
          };
        });
        await actions.refreshConnections();
        const nextActiveWs = state.activeWorkspaceId;
        if (nextActiveWs && nextActiveWs !== workspaceId) {
          void actions.subscribeWorkspace(nextActiveWs).catch(() => {});
          if (state.composeModeByWorkspace[nextActiveWs] !== "draft") {
            const curActive = state.activeThreadIdByWorkspace[nextActiveWs];
            const nextActiveTid =
              curActive && isThreadSelectable(state, curActive)
                ? curActive
                : findFirstVisibleThreadId(
                    state,
                    state.threadIdsByWorkspace[nextActiveWs] ?? [],
                  );
            if (
              nextActiveTid &&
              (!state.channelSubByThread[nextActiveTid] ||
                !state.snapshotLoadedByThread[nextActiveTid])
            ) {
              void actions.subscribeThread(nextActiveTid).catch(() => {});
            }
          }
        }
      });
    },

    async openWorkspaceRoute(
      workspaceId: string,
      route?: WorkspaceRouteTarget,
    ): Promise<void> {
      if (transport.setInlineWorkspaceView) {
        const prevWs = state.activeWorkspaceId;
        const prevThreadId =
          prevWs && prevWs !== workspaceId
            ? state.activeThreadIdByWorkspace[prevWs]
            : null;
        if (prevThreadId) {
          void actions.flushDraft(prevThreadId);
          void actions.flushScrollOffset(prevThreadId);
        }
        if (prevWs !== workspaceId) {
          actions.clearSearch();
          workspaceSwitchSeq += 1;
          operationalListRequestSeq += 1;
        }
        const normalizedMod =
          route?.module === "docs" ? "documents" : (route?.module ?? "home");
        const nextRoute: WorkspaceRouteTarget = route
          ? {
              ...route,
              module: normalizedMod,
            }
          : { module: "home" };
        setState((prev) => ({
          ...prev,
          ...applyWorkspaceSwitchSlice(prev, workspaceId),
          activeInlineView: "app",
          activeAppModuleByWorkspace: {
            ...prev.activeAppModuleByWorkspace,
            [workspaceId]: normalizedMod,
          },
          activeAppRouteByWorkspace: {
            ...prev.activeAppRouteByWorkspace,
            [workspaceId]: nextRoute,
          },
          pendingAppRoute: {
            workspaceId,
            ...(route ? { route } : {}),
          },
        }));
        if (transport.isTauri() && prevWs !== workspaceId) {
          void Promise.allSettled([
            actions.refreshThreads(workspaceId),
            actions.refreshOperationalLists(workspaceId),
            actions.refreshWorkspaceEnabledApps(workspaceId),
          ]);
        }
        return;
      }

      await runOperation(`window:${workspaceId}`, async () => {
        if (workspaceId === "local") {
          await transport.openLocalWorkspaceWindow(route);
        } else {
          await transport.openWorkspaceWindow(workspaceId, route);
        }
      });
    },

    async setInlineWorkspaceView(
      input: SetInlineWorkspaceViewInput,
    ): Promise<void> {
      if (!transport.setInlineWorkspaceView) return;
      await transport.setInlineWorkspaceView(input);
    },

    async reloadActiveWorkspaceView(): Promise<void> {
      if (!transport.isTauri()) return;
      if (state.activeInlineView !== "app" || state.oauthFlow !== null) return;
      const wsId = state.activeWorkspaceId;
      if (!wsId) return;
      attemptedEnabledAppsWhenConnected.delete(wsId);
      void actions.refreshWorkspaceEnabledApps(wsId);
      if (transport.reloadInlineWorkspaceView) {
        await transport.reloadInlineWorkspaceView(wsId);
      }
    },

    clearPendingAppRoute(): void {
      setState((prev) =>
        prev.pendingAppRoute ? { ...prev, pendingAppRoute: null } : prev,
      );
    },

    beginOAuthPairing(baseUrl: string, name?: string): void {
      const trimmedUrl = baseUrl.trim();
      const trimmedName = name?.trim();
      if (!trimmedUrl) return;
      // Native pairing clears the saved destination before the completion event.
      const imported = state.localStatus?.pendingCloudPairing?.workspaceUrl ?? state.localStatus?.unconfirmedCloudImportUrl;
      const prevFlow = state.oauthFlow;
      oauthStartInFlight = false;
      oauthGeneration += 1;
      if (prevFlow) {
        void transport.cancelOAuthPairing?.(prevFlow.flowId).catch(() => {});
      }
      setState((prev) => ({
        ...prev,
        activeInlineView: "app",
        oauthFlow: {
          status: "preparing",
          baseUrl: trimmedUrl,
          ...(trimmedUrl === imported ? { importedWorkspaceUrl: imported } : {}),
          ...(trimmedName ? { name: trimmedName } : {}),
        },
      }));
    },

    async launchOAuthPairing(bounds?: InlineWebviewBounds): Promise<void> {
      const flow = state.oauthFlow;
      if (!flow || flow.status !== "preparing" || flow.flowId || oauthStartInFlight) {
        return;
      }
      if (!transport.startOAuthPairing) {
        setState((prev) =>
          prev.oauthFlow
            ? {
                ...prev,
                oauthFlow: {
                  ...prev.oauthFlow,
                  status: "error",
                  authorizeUrl: null,
                  error: "OAuth pairing is unavailable in this runtime.",
                },
              }
            : prev,
        );
        return;
      }
      const gen = oauthGeneration;
      oauthStartInFlight = true;
      try {
        const res = await transport.startOAuthPairing({
          baseUrl: flow.baseUrl,
          ...(flow.name ? { name: flow.name } : {}),
          ...(bounds ? { bounds } : {}),
        });
        if (gen !== oauthGeneration || !state.oauthFlow) {
          return;
        }
        setState((prev) => {
          if (!prev.oauthFlow) return prev;
          return {
            ...prev,
            oauthFlow: {
              ...prev.oauthFlow,
              status:
                prev.oauthFlow.status === "preparing"
                  ? "awaiting_user"
                  : prev.oauthFlow.status,
              flowId: prev.oauthFlow.flowId ?? res.flowId,
              baseUrl: res.baseUrl || prev.oauthFlow.baseUrl,
              authorizeUrl:
                res.authorizeUrl ?? prev.oauthFlow.authorizeUrl ?? null,
            },
          };
        });
      } catch (err) {
        oauthStartInFlight = false;
        if (gen !== oauthGeneration || !state.oauthFlow) {
          return;
        }
        const { message } = extractErrorInfo(err);
        setState((prev) =>
          prev.oauthFlow
            ? {
                ...prev,
                oauthFlow: {
                  ...prev.oauthFlow,
                  status: "error",
                  authorizeUrl: null,
                  error: message,
                },
              }
            : prev,
        );
      }
    },

    async cancelOAuthPairing(): Promise<void> {
      const current = state.oauthFlow;
      const flowId = current?.flowId;
      if (current?.status === "exchanging" && transport.cancelOAuthPairing) {
        const cancelled = await transport
          .cancelOAuthPairing(flowId)
          .catch(() => true);
        if (cancelled === false) {
          // Commit point already claimed the flow in Rust; keep UI in exchanging
          // until the imminent `completed` (or `error`) event arrives.
          return;
        }
      } else if (transport.cancelOAuthPairing) {
        oauthStartInFlight = false;
        oauthGeneration += 1;
        setState((prev) =>
          prev.oauthFlow ? { ...prev, oauthFlow: null } : prev,
        );
        await transport.cancelOAuthPairing(flowId).catch(() => {});
        return;
      }
      oauthStartInFlight = false;
      oauthGeneration += 1;
      setState((prev) => (prev.oauthFlow ? { ...prev, oauthFlow: null } : prev));
    },

    async applyOAuthPairingState(
      event: OAuthPairingStateEvent,
    ): Promise<void> {
      const current = state.oauthFlow;
      if (event.status === "completed") {
        const ws = event.workspace;
        const belongsToNewerFlow =
          current !== null &&
          (current.flowId !== event.flowId ||
            (current.status === "preparing" && !current.flowId));
        if (belongsToNewerFlow) {
          // A newer OAuth flow B is already active; reconcile the older committed
          // workspace into state without clobbering flow B or stealing focus.
          if (ws) {
            pendingRecoveryRetry.delete(ws.id);
            attemptedEnabledAppsWhenConnected.delete(ws.id);
            setState((prev) => ({
              ...prev,
              workspacesById: {
                ...prev.workspacesById,
                [ws.id]: ws,
              },
              workspaceOrder: prev.workspaceOrder.includes(ws.id)
                ? prev.workspaceOrder
                : [...prev.workspaceOrder, ws.id],
            }));
            actions.showToast(`Signed in to ${ws.name}`);
            void actions.refreshConnections();
          }
          return;
        }
        const destination = current?.importedWorkspaceUrl ?? state.localStatus?.pendingCloudPairing?.workspaceUrl;
        const pairedModule = ws && destination === ws.baseUrl ? "team" : "home";
        oauthStartInFlight = false;
        const gen = oauthGeneration;
        if (ws) {
          pendingRecoveryRetry.delete(ws.id);
          attemptedEnabledAppsWhenConnected.delete(ws.id);
        }
        setState((prev) => ({
          ...prev,
          oauthFlow: null,
          activeInlineView: "app",
          pendingAppRoute: ws && pairedModule === "team"
            ? { workspaceId: ws.id, route: { module: "team" } }
            : null,
          ...(ws
            ? {
                activeAppModuleByWorkspace: {
                  ...prev.activeAppModuleByWorkspace,
                  [ws.id]: pairedModule,
                },
                activeAppRouteByWorkspace: {
                  ...prev.activeAppRouteByWorkspace,
                  [ws.id]: { module: pairedModule },
                },
                workspacesById: {
                  ...prev.workspacesById,
                  [ws.id]: ws,
                },
                workspaceOrder: prev.workspaceOrder.includes(ws.id)
                  ? prev.workspaceOrder
                  : [...prev.workspaceOrder, ws.id],
                ...applyWorkspaceSwitchSlice(prev, ws.id),
              }
            : {}),
        }));
        if (ws) {
          actions.showToast(`Signed in to ${ws.name}`);
        }
        await actions.refreshConnections();
        if (ws && gen === oauthGeneration && state.activeWorkspaceId === ws.id) {
          await Promise.allSettled([
            actions.refreshThreads(ws.id),
            actions.refreshOperationalLists(ws.id),
            actions.refreshWorkspaceEnabledApps(ws.id),
          ]);
        }
        return;
      }

      if (!current) return;
      if (current.flowId && current.flowId !== event.flowId) {
        return;
      }

      if (event.status === "awaiting_user" || event.status === "exchanging") {
        const nextStatus = event.status;
        setState((prev) =>
          prev.oauthFlow
            ? {
                ...prev,
                oauthFlow: {
                  status: nextStatus,
                  flowId: event.flowId,
                  ...(prev.oauthFlow.importedWorkspaceUrl
                    ? { importedWorkspaceUrl: prev.oauthFlow.importedWorkspaceUrl } : {}),
                  baseUrl: event.baseUrl || prev.oauthFlow.baseUrl,
                  authorizeUrl:
                    event.authorizeUrl ?? prev.oauthFlow.authorizeUrl ?? null,
                  ...(prev.oauthFlow.name ? { name: prev.oauthFlow.name } : {}),
                },
              }
            : prev,
        );
        return;
      }

      if (event.status === "cancelled") {
        if (current?.status === "preparing" && !current.flowId) {
          return;
        }
        oauthStartInFlight = false;
        setState((prev) => (prev.oauthFlow ? { ...prev, oauthFlow: null } : prev));
        return;
      }

      if (event.status === "error") {
        oauthStartInFlight = false;
        setState((prev) =>
          prev.oauthFlow
            ? {
                ...prev,
                oauthFlow: {
                  status: "error",
                  flowId: event.flowId,
                  baseUrl: event.baseUrl || prev.oauthFlow.baseUrl,
                  authorizeUrl: null,
                  ...(prev.oauthFlow.name ? { name: prev.oauthFlow.name } : {}),
                  error: event.error ?? "Sign-in failed",
                },
              }
            : prev,
        );
        return;
      }
    },

    async openExternalUrl(url: string): Promise<void> {
      await transport.openExternalUrl(url);
    },

    async openApprovalInApp(
      workspaceId: string,
      approvalId: string,
    ): Promise<void> {
      await actions.openWorkspaceRoute(workspaceId, {
        module: "approvals",
        recordType: "approval",
        recordId: approvalId,
      });
    },

    async openApprovalPolicyInApp(workspaceId?: string): Promise<void> {
      const targetWs =
        workspaceId ??
        state.activeWorkspaceId ??
        state.workspaceOrder[0] ??
        "local";
      await actions.openWorkspaceRoute(targetWs, {
        module: "approvals",
        recordType: "view",
        recordId: "policy",
      });
    },

    async resolveWorkspaceApproval(
      item: ApprovalWithWorkspace,
      decision: WorkspaceApprovalDecision,
    ): Promise<void> {
      await runOperation(`approval:${item.approval.id}`, async () => {
        try {
          await transport.resolveApproval({
            workspaceId: item.workspaceId,
            approvalId: item.approval.id,
            decision,
            expectedVersion: item.approval.version,
          });
        } catch (err) {
          const { errorCode } = extractErrorInfo(err);
          if (
            (decision === "veto" || decision === "run_now") &&
            errorCode === "UNSUPPORTED_ACTION"
          ) {
            actions.showToast(
              "Workspace server does not support this approval action yet",
            );
          } else if (
            isHumanOnlyApprovalError(err) ||
            ((decision === "approve" || decision === "run_now") &&
              requiresDirectHumanConfirmation(item.approval) &&
              errorCode === "FORBIDDEN")
          ) {
            actions.showToast(
              "Direct human confirmation required — opening in Workspace App",
            );
            await actions.openApprovalInApp(item.workspaceId, item.approval.id);
          }
          throw err;
        }
        await actions.refreshOperationalLists(item.workspaceId);
        if (state.activeWorkspaceId && state.activeWorkspaceId !== item.workspaceId) {
          await actions.refreshOperationalLists(state.activeWorkspaceId);
        }
      });
    },

    async startLocalMode(): Promise<void> {
      await runOperation("local:start", async () => {
        const next = await transport.startLocalMode();
        workspaceSwitchSeq += 1;
        operationalListRequestSeq += 1;
        setState((prev) => ({
          ...prev,
          localStatus: next,
          ...applyWorkspaceSwitchSlice(prev, "local"),
        }));
        await actions.refreshConnections();
        await Promise.all([
          actions.refreshThreads("local"),
          actions.refreshOperationalLists("local"),
        ]);
      });
    },

    async stopLocalMode(): Promise<void> {
      await runOperation("local:stop", async () => {
        const next = await transport.stopLocalMode();
        setState((prev) => ({ ...prev, localStatus: next }));
        await actions.refreshConnections();
      });
    },

    async importLegacyKeychainSecrets(): Promise<LegacyImportResult> {
      return runOperation("secrets:importLegacy", async () => {
        const fn =
          transport.importLegacyKeychainSecrets ??
          (() => desktopIpc.importLegacyKeychainSecrets());
        const result = await fn();
        await Promise.allSettled([
          actions.refreshConnections(),
          actions.refreshByokCredentials(),
        ]);
        const summary =
          result.importedKeys > 0
            ? `Imported ${result.importedKeys} secret${result.importedKeys === 1 ? "" : "s"} from legacy macOS Keychain.`
            : "No new secrets found to import from legacy macOS Keychain.";
        actions.showToast(summary);
        return result;
      });
    },

    async resetSecretStorageRecovery(
      confirm: boolean,
    ): Promise<SecretStorageRecoveryResetResult> {
      return runOperation("secrets:resetRecovery", async () => {
        const fn =
          transport.resetSecretStorageRecovery ??
          ((c: boolean) => desktopIpc.resetSecretStorageRecovery(c));
        const result = await fn(confirm);
        setState((prev) => ({ ...prev, localStatus: result.status }));
        await actions.refreshConnections().catch(() => {});
        actions.showToast(result.message);
        return result;
      });
    },

    async addGrantedFolder(
      workspaceId?: string,
      memberIdOverride?: string,
    ): Promise<string | null> {
      return runOperation("folders", async () => {
        const picked = await transport.pickDirectory();
        if (!picked) return null;
        const scoped = getActiveWorkspaceScope(workspaceId);
        const wsId = scoped.workspaceId;
        const memberId = memberIdOverride ?? scoped.memberId;
        const updated = await transport.addGrantedFolder(
          picked,
          wsId,
          memberId,
        );
        setState((prev) => ({
          ...prev,
          ...(wsId
            ? {
                grantedFoldersByWorkspace: {
                  ...prev.grantedFoldersByWorkspace,
                  [wsId]: updated,
                },
              }
            : {}),
          ...(!wsId || prev.activeWorkspaceId === wsId
            ? { grantedFolders: updated }
            : {}),
        }));
        return picked;
      });
    },

    async removeGrantedFolder(
      folderPath: string,
      workspaceId?: string,
      memberIdOverride?: string,
    ): Promise<void> {
      await runOperation("folders", async () => {
        const scoped = getActiveWorkspaceScope(workspaceId);
        const wsId = scoped.workspaceId;
        const memberId = memberIdOverride ?? scoped.memberId;
        const updated = await transport.removeGrantedFolder(
          folderPath,
          wsId,
          memberId,
        );
        setState((prev) => ({
          ...prev,
          ...(wsId
            ? {
                grantedFoldersByWorkspace: {
                  ...prev.grantedFoldersByWorkspace,
                  [wsId]: updated,
                },
              }
            : {}),
          ...(!wsId || prev.activeWorkspaceId === wsId
            ? { grantedFolders: updated }
            : {}),
        }));
      });
    },

    setSidebarGroupMode(mode: SidebarGroupMode): void {
      setState((prev) =>
        prev.sidebarGroupMode === mode ? prev : { ...prev, sidebarGroupMode: mode },
      );
    },

    async loadWorkspaceEnvironments(
      workspaceConnectionId?: string,
      options?: { readonly includeArchived?: boolean },
    ): Promise<readonly WorkspaceEnvironment[]> {
      if (!transport.isTauri()) return [];
      const wsId =
        workspaceConnectionId ?? state.activeWorkspaceId ?? undefined;
      if (!wsId) return [];
      const wsRevToken = getWorkspaceRevocationToken(wsId);
      return runOperation(
        `env:list:${wsId}`,
        async () => {
          const res = await transport.threadRpc<{
            environments?: readonly WorkspaceEnvironment[];
          }>("env.list", {
            workspaceConnectionId: wsId,
            ...(options?.includeArchived !== undefined
              ? { includeArchived: options.includeArchived }
              : {}),
          });
          const rawEnvironments = Array.isArray(res?.environments)
            ? res.environments
            : [];
          const activeEnvironments = rawEnvironments.filter(
            (e) => e.archivedAt === null || e.archivedAt === undefined,
          );
          if (isWorkspaceRevokedSince(wsId, wsRevToken)) {
            return options?.includeArchived
              ? rawEnvironments
              : activeEnvironments;
          }
          setState((prev) => ({
            ...prev,
            workspaceEnvironmentsByWorkspace: {
              ...prev.workspaceEnvironmentsByWorkspace,
              [wsId]: activeEnvironments,
            },
            ...(prev.activeWorkspaceId === wsId
              ? { workspaceEnvironments: activeEnvironments }
              : {}),
            ...(options?.includeArchived
              ? {
                  allWorkspaceEnvironmentsByWorkspace: {
                    ...prev.allWorkspaceEnvironmentsByWorkspace,
                    [wsId]: rawEnvironments,
                  },
                  ...(prev.activeWorkspaceId === wsId
                    ? { allWorkspaceEnvironments: rawEnvironments }
                    : {}),
                }
              : {}),
          }));
          return options?.includeArchived
            ? rawEnvironments
            : activeEnvironments;
        },
        { workspaceId: wsId },
      );
    },

    async createWorkspaceEnvironment(params: {
      readonly workspaceConnectionId?: string;
      readonly name: string;
      readonly description?: string | null;
      readonly runtimeKind: EnvironmentRuntimeKind;
      readonly primaryRepositoryId?: string | null;
      readonly writableRepositoryIds?: readonly string[];
      readonly referenceRepositoryIds?: readonly string[];
      readonly defaultLocalApprovalMode?: "standard" | "accept-edits";
      readonly maxLocalApprovalMode?: LocalApprovalMode;
      readonly workspaceAuthorityOverride?: WorkspaceAuthorityPolicy | null;
    }): Promise<WorkspaceEnvironment> {
      const wsId =
        params.workspaceConnectionId ?? state.activeWorkspaceId ?? "";
      return runOperation(
        `env:create:${wsId}`,
        async () => {
          const res = await transport.threadRpc<
            ThreadRpcContractMap["env.create"]["result"]
          >("env.create", {
            workspaceConnectionId: wsId,
            name: params.name,
            ...(params.description !== undefined
              ? { description: params.description }
              : {}),
            runtimeKind: params.runtimeKind,
            ...(params.primaryRepositoryId !== undefined
              ? { primaryRepositoryId: params.primaryRepositoryId }
              : {}),
            ...(params.writableRepositoryIds !== undefined
              ? { writableRepositoryIds: params.writableRepositoryIds }
              : {}),
            ...(params.referenceRepositoryIds !== undefined
              ? { referenceRepositoryIds: params.referenceRepositoryIds }
              : {}),
            ...(params.defaultLocalApprovalMode !== undefined
              ? { defaultLocalApprovalMode: params.defaultLocalApprovalMode }
              : {}),
            ...(params.maxLocalApprovalMode !== undefined
              ? { maxLocalApprovalMode: params.maxLocalApprovalMode }
              : {}),
            ...(params.workspaceAuthorityOverride !== undefined
              ? {
                  workspaceAuthorityOverride: params.workspaceAuthorityOverride,
                }
              : {}),
          });
          await actions.loadWorkspaceEnvironments(wsId).catch(() => []);
          await actions
            .loadWorkspaceEnvironments(wsId, { includeArchived: true })
            .catch(() => []);
          await actions.loadProjectDefaultEnvironments(wsId).catch(() => []);
          return res.environment;
        },
        ...(wsId ? [{ workspaceId: wsId }] : []),
      );
    },

    async updateWorkspaceEnvironment(params: {
      readonly workspaceConnectionId?: string;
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
    }): Promise<WorkspaceEnvironment> {
      const wsId =
        params.workspaceConnectionId ?? state.activeWorkspaceId ?? "";
      return runOperation(
        `env:update:${params.environmentId}`,
        async () => {
          const res = await transport.threadRpc<
            ThreadRpcContractMap["env.update"]["result"]
          >("env.update", {
            workspaceConnectionId: wsId,
            environmentId: params.environmentId,
            ...(params.name !== undefined ? { name: params.name } : {}),
            ...(params.description !== undefined
              ? { description: params.description }
              : {}),
            ...(params.runtimeKind !== undefined
              ? { runtimeKind: params.runtimeKind }
              : {}),
            ...(params.primaryRepositoryId !== undefined
              ? { primaryRepositoryId: params.primaryRepositoryId }
              : {}),
            ...(params.writableRepositoryIds !== undefined
              ? { writableRepositoryIds: params.writableRepositoryIds }
              : {}),
            ...(params.referenceRepositoryIds !== undefined
              ? { referenceRepositoryIds: params.referenceRepositoryIds }
              : {}),
            ...(params.defaultLocalApprovalMode !== undefined
              ? { defaultLocalApprovalMode: params.defaultLocalApprovalMode }
              : {}),
            ...(params.maxLocalApprovalMode !== undefined
              ? { maxLocalApprovalMode: params.maxLocalApprovalMode }
              : {}),
            ...(params.workspaceAuthorityOverride !== undefined
              ? {
                  workspaceAuthorityOverride: params.workspaceAuthorityOverride,
                }
              : {}),
          });
          await actions.loadWorkspaceEnvironments(wsId).catch(() => []);
          await actions
            .loadWorkspaceEnvironments(wsId, { includeArchived: true })
            .catch(() => []);
          await actions.loadProjectDefaultEnvironments(wsId).catch(() => []);
          // Invalidate remembered draft escalation confirmation & project-default
          // auto-consent on any open compose draft bound to the edited environment.
          setState((prev) => {
            let changed = false;
            const nextConfirmed = { ...prev.draftEscalationConfirmedById };
            const nextDraftsByWs = { ...prev.draftComposerByWorkspace };
            for (const [draftWsId, draft] of Object.entries(nextDraftsByWs)) {
              if (
                draft?.environmentSelection?.environmentId ===
                params.environmentId
              ) {
                if (draft.draftId in nextConfirmed) {
                  delete nextConfirmed[draft.draftId];
                  changed = true;
                }
                if (draft.fromProjectDefault) {
                  nextDraftsByWs[draftWsId] = {
                    ...draft,
                    fromProjectDefault: false,
                  };
                  changed = true;
                }
              }
            }
            if (!changed) return prev;
            return {
              ...prev,
              draftEscalationConfirmedById: nextConfirmed,
              draftComposerByWorkspace: nextDraftsByWs,
              ...(prev.activeWorkspaceId &&
              nextDraftsByWs[prev.activeWorkspaceId]
                ? { draftComposer: nextDraftsByWs[prev.activeWorkspaceId]! }
                : {}),
            };
          });
          return res.environment;
        },
        ...(wsId ? [{ workspaceId: wsId }] : []),
      );
    },

    async archiveWorkspaceEnvironment(params: {
      readonly workspaceConnectionId?: string;
      readonly environmentId: string;
      readonly archived?: boolean;
    }): Promise<WorkspaceEnvironment> {
      const wsId =
        params.workspaceConnectionId ?? state.activeWorkspaceId ?? "";
      return runOperation(
        `env:archive:${params.environmentId}`,
        async () => {
          const res = await transport.threadRpc<
            ThreadRpcContractMap["env.archive"]["result"]
          >("env.archive", {
            workspaceConnectionId: wsId,
            environmentId: params.environmentId,
            ...(params.archived !== undefined
              ? { archived: params.archived }
              : {}),
          });
          await actions.loadWorkspaceEnvironments(wsId).catch(() => []);
          await actions
            .loadWorkspaceEnvironments(wsId, { includeArchived: true })
            .catch(() => []);
          await actions.loadProjectDefaultEnvironments(wsId).catch(() => []);
          // Invalidate remembered draft escalation confirmation & project-default
          // auto-consent on any open compose draft bound to the edited environment.
          setState((prev) => {
            let changed = false;
            const nextConfirmed = { ...prev.draftEscalationConfirmedById };
            const nextDraftsByWs = { ...prev.draftComposerByWorkspace };
            for (const [draftWsId, draft] of Object.entries(nextDraftsByWs)) {
              if (
                draft?.environmentSelection?.environmentId ===
                params.environmentId
              ) {
                if (draft.draftId in nextConfirmed) {
                  delete nextConfirmed[draft.draftId];
                  changed = true;
                }
                if (draft.fromProjectDefault) {
                  nextDraftsByWs[draftWsId] = {
                    ...draft,
                    fromProjectDefault: false,
                  };
                  changed = true;
                }
              }
            }
            if (!changed) return prev;
            return {
              ...prev,
              draftEscalationConfirmedById: nextConfirmed,
              draftComposerByWorkspace: nextDraftsByWs,
              ...(prev.activeWorkspaceId &&
              nextDraftsByWs[prev.activeWorkspaceId]
                ? { draftComposer: nextDraftsByWs[prev.activeWorkspaceId]! }
                : {}),
            };
          });
          return res.environment;
        },
        ...(wsId ? [{ workspaceId: wsId }] : []),
      );
    },

    async loadProjectDefaultEnvironments(
      workspaceConnectionId?: string,
    ): Promise<readonly ProjectDefaultEnvironment[]> {
      if (!transport.isTauri()) return [];
      const wsId =
        workspaceConnectionId ?? state.activeWorkspaceId ?? undefined;
      if (!wsId) return [];
      const wsRevToken = getWorkspaceRevocationToken(wsId);
      return runOperation(
        `env:projectDefault:list:${wsId}`,
        async () => {
          const res = await transport.threadRpc<{
            defaults?: readonly ProjectDefaultEnvironment[];
          }>("env.projectDefault.list", { workspaceConnectionId: wsId });
          const defaults = Array.isArray(res?.defaults) ? res.defaults : [];
          if (isWorkspaceRevokedSince(wsId, wsRevToken)) {
            return defaults;
          }
          setState((prev) => ({
            ...prev,
            projectDefaultEnvironmentsByWorkspace: {
              ...prev.projectDefaultEnvironmentsByWorkspace,
              [wsId]: defaults,
            },
            ...(prev.activeWorkspaceId === wsId
              ? { projectDefaultEnvironments: defaults }
              : {}),
          }));
          return defaults;
        },
        { workspaceId: wsId },
      );
    },

    async setProjectDefaultEnvironment(params: {
      readonly workspaceConnectionId?: string;
      readonly projectRecordId: string;
      readonly environmentId: string | null;
    }): Promise<ProjectDefaultEnvironment | null> {
      const wsId =
        params.workspaceConnectionId ?? state.activeWorkspaceId ?? "";
      return runOperation(
        `env:projectDefault:set:${params.projectRecordId}`,
        async () => {
          const res = await transport.threadRpc<
            ThreadRpcContractMap["env.projectDefault.set"]["result"]
          >("env.projectDefault.set", {
            workspaceConnectionId: wsId,
            projectRecordId: params.projectRecordId,
            environmentId: params.environmentId,
          });
          await actions.loadProjectDefaultEnvironments(wsId).catch(() => []);
          return res.default;
        },
        ...(wsId ? [{ workspaceId: wsId }] : []),
      );
    },

    async loadProjectDefaultDismissals(
      workspaceConnectionId?: string,
    ): Promise<readonly ProjectDefaultDismissal[]> {
      if (!transport.isTauri()) return [];
      const wsId =
        workspaceConnectionId ?? state.activeWorkspaceId ?? undefined;
      if (!wsId) return [];
      const wsRevToken = getWorkspaceRevocationToken(wsId);
      return runOperation(
        `env:projectDefaultDismissal:list:${wsId}`,
        async () => {
          const res = await transport.threadRpc<{
            dismissals?: readonly ProjectDefaultDismissal[];
          }>("env.projectDefaultDismissal.list", {
            workspaceConnectionId: wsId,
          });
          const dismissals = Array.isArray(res?.dismissals)
            ? res.dismissals
            : [];
          if (isWorkspaceRevokedSince(wsId, wsRevToken)) {
            return dismissals;
          }
          setState((prev) => ({
            ...prev,
            projectDefaultDismissalsByWorkspace: {
              ...prev.projectDefaultDismissalsByWorkspace,
              [wsId]: dismissals,
            },
            ...(prev.activeWorkspaceId === wsId
              ? { projectDefaultDismissals: dismissals }
              : {}),
          }));
          return dismissals;
        },
        { workspaceId: wsId },
      );
    },

    async setProjectDefaultDismissal(params: {
      readonly workspaceConnectionId?: string;
      readonly projectRecordId: string;
      readonly dismissed: boolean;
    }): Promise<ProjectDefaultDismissal | null> {
      const wsId =
        params.workspaceConnectionId ?? state.activeWorkspaceId ?? "";
      return runOperation(
        `env:projectDefaultDismissal:set:${params.projectRecordId}`,
        async () => {
          const res = await transport.threadRpc<
            ThreadRpcContractMap["env.projectDefaultDismissal.set"]["result"]
          >("env.projectDefaultDismissal.set", {
            workspaceConnectionId: wsId,
            projectRecordId: params.projectRecordId,
            dismissed: params.dismissed,
          });
          await actions.loadProjectDefaultDismissals(wsId).catch(() => []);
          return res.dismissal;
        },
        ...(wsId ? [{ workspaceId: wsId }] : []),
      );
    },

    async loadWorkspaceRepositories(
      workspaceConnectionId?: string,
      options?: { readonly refresh?: boolean },
    ): Promise<readonly WorkspaceRepositoryWithCheckout[]> {
      if (!transport.isTauri()) return [];
      const wsId =
        workspaceConnectionId ?? state.activeWorkspaceId ?? undefined;
      if (!wsId) return [];
      const wsRevToken = getWorkspaceRevocationToken(wsId);
      return runOperation(
        `repo:list:${wsId}`,
        async () => {
          const res = await transport.threadRpc<{
            repositories?: readonly WorkspaceRepositoryWithCheckout[];
          }>("repo.list", {
            workspaceConnectionId: wsId,
            ...(options?.refresh === true ? { refresh: true } : {}),
          });
          const repositories = Array.isArray(res?.repositories)
            ? res.repositories
            : [];
          if (isWorkspaceRevokedSince(wsId, wsRevToken)) {
            return repositories;
          }
          setState((prev) => ({
            ...prev,
            workspaceRepositoriesByWorkspace: {
              ...prev.workspaceRepositoriesByWorkspace,
              [wsId]: repositories,
            },
            ...(prev.activeWorkspaceId === wsId
              ? { workspaceRepositories: repositories }
              : {}),
          }));
          return repositories;
        },
        { workspaceId: wsId },
      );
    },

    async registerLocalRepo(params: {
      readonly workspaceConnectionId?: string;
      readonly folderPath: string;
      readonly name?: string;
      readonly shortTag?: string;
      readonly confirmAmbiguousRemote?: boolean;
      readonly selectedRemoteName?: string;
    }): Promise<ThreadRpcContractMap["repo.registerLocal"]["result"]> {
      const wsId =
        params.workspaceConnectionId ?? state.activeWorkspaceId ?? "";
      return runOperation(
        `repo:register:${wsId}`,
        async () => {
          const res = await transport.threadRpc<
            ThreadRpcContractMap["repo.registerLocal"]["result"]
          >("repo.registerLocal", {
            workspaceConnectionId: wsId,
            folderPath: params.folderPath,
            ...(params.name !== undefined ? { name: params.name } : {}),
            ...(params.shortTag !== undefined
              ? { shortTag: params.shortTag }
              : {}),
            ...(params.confirmAmbiguousRemote !== undefined
              ? { confirmAmbiguousRemote: params.confirmAmbiguousRemote }
              : {}),
            ...(params.selectedRemoteName !== undefined
              ? { selectedRemoteName: params.selectedRemoteName }
              : {}),
          });
          if (res.repository) {
            await actions.loadWorkspaceRepositories(wsId).catch(() => []);
            await actions.loadWorkspaceEnvironments(wsId).catch(() => []);
            await actions.refreshWorkspaceMetadata(wsId).catch(() => {});
            void actions.loadGitHubStatus(wsId).catch(() => null);
          }
          return res;
        },
        ...(wsId ? [{ workspaceId: wsId }] : []),
      );
    },

    async updateWorkspaceRepo(params: {
      readonly workspaceConnectionId?: string;
      readonly repositoryId: string;
      readonly name?: string;
      readonly shortTag?: string;
      readonly archive?: boolean;
    }): Promise<WorkspaceRepository> {
      const wsId =
        params.workspaceConnectionId ?? state.activeWorkspaceId ?? "";
      return runOperation(
        `repo:update:${params.repositoryId}`,
        async () => {
          const res = await transport.threadRpc<
            ThreadRpcContractMap["repo.update"]["result"]
          >("repo.update", {
            workspaceConnectionId: wsId,
            repositoryId: params.repositoryId,
            ...(params.name !== undefined ? { name: params.name } : {}),
            ...(params.shortTag !== undefined
              ? { shortTag: params.shortTag }
              : {}),
            ...(params.archive !== undefined
              ? { archive: params.archive }
              : {}),
          });
          await actions.loadWorkspaceRepositories(wsId).catch(() => []);
          await actions.loadWorkspaceEnvironments(wsId).catch(() => []);
          if (params.archive) {
            await actions
              .loadWorkspaceEnvironments(wsId, { includeArchived: true })
              .catch(() => []);
            await actions.loadProjectDefaultEnvironments(wsId).catch(() => []);
          }
          return res.repository;
        },
        ...(wsId ? [{ workspaceId: wsId }] : []),
      );
    },

    async removeRepoCheckout(params: {
      readonly workspaceConnectionId?: string;
      readonly checkoutId: string;
    }): Promise<{ readonly ok: true }> {
      const wsId =
        params.workspaceConnectionId ?? state.activeWorkspaceId ?? "";
      return runOperation(
        `repo:removeCheckout:${params.checkoutId}`,
        async () => {
          const res = await transport.threadRpc<
            ThreadRpcContractMap["repo.removeCheckout"]["result"]
          >("repo.removeCheckout", {
            workspaceConnectionId: wsId,
            checkoutId: params.checkoutId,
          });
          await actions.loadWorkspaceRepositories(wsId).catch(() => []);
          await actions.loadWorkspaceEnvironments(wsId).catch(() => []);
          void actions.loadGitHubStatus(wsId).catch(() => null);
          return res;
        },
        ...(wsId ? [{ workspaceId: wsId }] : []),
      );
    },

    async ghProbe(): Promise<GhProbeResult> {
      return runOperation("repo:ghProbe", async () => {
        const res = await transport.threadRpc<GhProbeResult>(
          "repo.ghProbe",
          {},
        );
        setState((prev) => ({
          ...prev,
          ghProbeResult: res,
        }));
        return res;
      });
    },

    async ghList(
      params: ThreadRpcContractMap["repo.ghList"]["params"] = {},
    ): Promise<readonly GhRepoEntry[]> {
      return runOperation("repo:ghList", async () => {
        const res = await transport.threadRpc<
          ThreadRpcContractMap["repo.ghList"]["result"]
        >("repo.ghList", params);
        return res.repositories ?? [];
      });
    },

    async ghClone(params: {
      readonly workspaceConnectionId?: string;
      readonly ownerWithName: string;
      readonly targetParentDir: string;
      readonly targetDir?: string;
      readonly name?: string;
      readonly shortTag?: string;
    }): Promise<ThreadRpcContractMap["repo.ghClone"]["result"]> {
      const wsId =
        params.workspaceConnectionId ?? state.activeWorkspaceId ?? "";
      return runOperation(
        `repo:ghClone:${wsId}`,
        async () => {
          const res = await transport.threadRpc<
            ThreadRpcContractMap["repo.ghClone"]["result"]
          >("repo.ghClone", {
            workspaceConnectionId: wsId,
            ownerWithName: params.ownerWithName,
            targetParentDir: params.targetParentDir,
            ...(params.targetDir !== undefined
              ? { targetDir: params.targetDir }
              : {}),
            ...(params.name !== undefined ? { name: params.name } : {}),
            ...(params.shortTag !== undefined
              ? { shortTag: params.shortTag }
              : {}),
          });
          await actions.loadWorkspaceRepositories(wsId).catch(() => []);
          await actions.loadWorkspaceEnvironments(wsId).catch(() => []);
          void actions.loadGitHubStatus(wsId).catch(() => null);
          return res;
        },
        ...(wsId ? [{ workspaceId: wsId }] : []),
      );
    },

    async loadGitHubStatus(
      workspaceConnectionId?: string,
    ): Promise<DesktopGitHubStatusResult | null> {
      if (!transport.isTauri()) return null;
      const wsId =
        workspaceConnectionId ?? state.activeWorkspaceId ?? undefined;
      if (!wsId) return null;
      const wsRevToken = getWorkspaceRevocationToken(wsId);
      const ghReqSeq = bumpGitHubRequestSeq(wsId);
      return runOperation(
        `github:status:${wsId}`,
        async () => {
          const status = await transport.threadRpc<DesktopGitHubStatusResult>(
            "github.status",
            { workspaceConnectionId: wsId },
          );
          if (
            isWorkspaceRevokedSince(wsId, wsRevToken) ||
            githubRequestSeqByWorkspace.get(wsId) !== ghReqSeq
          ) {
            return status;
          }
          setState((prev) => ({
            ...prev,
            githubAppStatusByWorkspace: {
              ...prev.githubAppStatusByWorkspace,
              [wsId]: status,
            },
            ...(prev.activeWorkspaceId === wsId
              ? { githubAppStatus: status }
              : {}),
          }));
          return status;
        },
        { workspaceId: wsId },
      );
    },

    async startGitHubConnect(params?: {
      readonly workspaceConnectionId?: string;
      readonly returnTo?: string;
      readonly openBrowser?: boolean;
    }): Promise<DesktopGitHubConnectStartResult> {
      const wsId =
        params?.workspaceConnectionId ?? state.activeWorkspaceId ?? "";
      return runOperation(
        `github:connect:${wsId}`,
        async () => {
          const res =
            await transport.threadRpc<DesktopGitHubConnectStartResult>(
              "github.connectStart",
              {
                workspaceConnectionId: wsId,
                ...(params?.returnTo !== undefined
                  ? { returnTo: params.returnTo }
                  : {}),
              },
            );
          if (params?.openBrowser !== false) {
            await transport.openExternalUrl(res.connectUrl);
          }
          return res;
        },
        ...(wsId ? [{ workspaceId: wsId }] : []),
      );
    },

    async selectGitHubRepos(params: {
      readonly workspaceConnectionId?: string;
      readonly installationId?: string;
      readonly expectedVersion?: number;
      readonly repositorySelection?: "all" | "selected";
      readonly externalIds?: readonly string[];
      readonly addRepositoryIds?: readonly string[];
      readonly removeRepositoryIds?: readonly string[];
      readonly autoLink?: boolean;
    }): Promise<DesktopGitHubStatusResult> {
      const wsId =
        params.workspaceConnectionId ?? state.activeWorkspaceId ?? "";
      const wsRevToken = getWorkspaceRevocationToken(wsId);
      const ghReqSeq = bumpGitHubRequestSeq(wsId);
      return runOperation(
        `github:selectRepos:${wsId}`,
        async () => {
          const status = await transport.threadRpc<DesktopGitHubStatusResult>(
            "github.selectRepos",
            {
              workspaceConnectionId: wsId,
              ...(params.installationId !== undefined
                ? { installationId: params.installationId }
                : {}),
              ...(params.expectedVersion !== undefined
                ? { expectedVersion: params.expectedVersion }
                : {}),
              ...(params.repositorySelection !== undefined
                ? { repositorySelection: params.repositorySelection }
                : {}),
              ...(params.externalIds !== undefined
                ? { externalIds: [...params.externalIds] }
                : {}),
              ...(params.addRepositoryIds !== undefined
                ? { addRepositoryIds: [...params.addRepositoryIds] }
                : {}),
              ...(params.removeRepositoryIds !== undefined
                ? { removeRepositoryIds: [...params.removeRepositoryIds] }
                : {}),
              ...(params.autoLink !== undefined
                ? { autoLink: params.autoLink }
                : {}),
            },
          );
          if (
            isWorkspaceRevokedSince(wsId, wsRevToken) ||
            githubRequestSeqByWorkspace.get(wsId) !== ghReqSeq
          ) {
            return status;
          }
          setState((prev) => {
            const prevStatus =
              prev.githubAppStatusByWorkspace[wsId] ??
              (prev.activeWorkspaceId === wsId ? prev.githubAppStatus : null);
            const prevInstallationId = prevStatus?.installation?.id ?? null;
            const nextInstallationId = status.installation?.id ?? null;
            const installationChanged = prevInstallationId !== nextInstallationId;
            const addedSet = new Set(params.addRepositoryIds ?? []);
            const removedSet = new Set(params.removeRepositoryIds ?? []);
            const prevDiscovered = installationChanged
              ? undefined
              : prevStatus?.discoveredRepositories;
            const mergedDiscovered =
              status.discoveredRepositories ??
              (prevDiscovered
                ? prevDiscovered.map((d) =>
                    addedSet.has(d.externalId)
                      ? { ...d, enabled: true }
                      : removedSet.has(d.externalId)
                        ? { ...d, enabled: false }
                        : d,
                  )
                : undefined);
            const nextStatus: DesktopGitHubStatusResult = {
              ...status,
              ...(mergedDiscovered !== undefined
                ? { discoveredRepositories: mergedDiscovered }
                : {}),
              ...(status.nextCursor === undefined &&
              !installationChanged &&
              prevStatus?.nextCursor !== undefined
                ? { nextCursor: prevStatus.nextCursor }
                : {}),
              ...(status.totalCount === undefined &&
              !installationChanged &&
              prevStatus?.totalCount !== undefined
                ? { totalCount: prevStatus.totalCount }
                : {}),
            };
            return {
              ...prev,
              githubAppStatusByWorkspace: {
                ...prev.githubAppStatusByWorkspace,
                [wsId]: nextStatus,
              },
              ...(prev.activeWorkspaceId === wsId
                ? { githubAppStatus: nextStatus }
                : {}),
            };
          });
          return status;
        },
        ...(wsId ? [{ workspaceId: wsId }] : []),
      );
    },

    async setGitHubSync(params: {
      readonly workspaceConnectionId?: string;
      readonly syncEnabled: boolean;
    }): Promise<DesktopGitHubStatusResult> {
      const wsId =
        params.workspaceConnectionId ?? state.activeWorkspaceId ?? "";
      const wsRevToken = getWorkspaceRevocationToken(wsId);
      return runOperation(
        `github:setSync:${wsId}`,
        async () => {
          const status = await transport.threadRpc<DesktopGitHubStatusResult>(
            "github.setSync",
            {
              workspaceConnectionId: wsId,
              syncEnabled: params.syncEnabled,
            },
          );
          if (isWorkspaceRevokedSince(wsId, wsRevToken)) {
            return status;
          }
          setState((prev) => ({
            ...prev,
            githubAppStatusByWorkspace: {
              ...prev.githubAppStatusByWorkspace,
              [wsId]: status,
            },
            ...(prev.activeWorkspaceId === wsId
              ? { githubAppStatus: status }
              : {}),
          }));
          return status;
        },
        ...(wsId ? [{ workspaceId: wsId }] : []),
      );
    },

    async disconnectGitHub(params: {
      readonly workspaceConnectionId?: string;
      readonly installationId: string;
      readonly expectedVersion: number;
    }): Promise<DesktopGitHubStatusResult> {
      const wsId =
        params.workspaceConnectionId ?? state.activeWorkspaceId ?? "";
      const wsRevToken = getWorkspaceRevocationToken(wsId);
      return runOperation(
        `github:disconnect:${wsId}`,
        async () => {
          const status = await transport.threadRpc<DesktopGitHubStatusResult>(
            "github.disconnect",
            {
              workspaceConnectionId: wsId,
              installationId: params.installationId,
              expectedVersion: params.expectedVersion,
            },
          );
          if (isWorkspaceRevokedSince(wsId, wsRevToken)) {
            return status;
          }
          setState((prev) => {
            const wsThreadIds = new Set(prev.threadIdsByWorkspace[wsId] ?? []);
            const nextPrs: Record<string, readonly DesktopGitHubPrBadge[]> = {};
            for (const [key, value] of Object.entries(
              prev.githubPrsByThreadRepo,
            )) {
              const sepIdx = key.indexOf(":");
              const tid = sepIdx === -1 ? key : key.slice(0, sepIdx);
              if (!wsThreadIds.has(tid)) {
                nextPrs[key] = value;
              }
            }
            return {
              ...prev,
              githubAppStatusByWorkspace: {
                ...prev.githubAppStatusByWorkspace,
                [wsId]: status,
              },
              ...(prev.activeWorkspaceId === wsId
                ? { githubAppStatus: status }
                : {}),
              githubPrsByThreadRepo: nextPrs,
            };
          });
          return status;
        },
        ...(wsId ? [{ workspaceId: wsId }] : []),
      );
    },

    async syncThreadGitHubPr(params: {
      readonly workspaceConnectionId?: string;
      readonly threadId: string;
      readonly environmentRevisionId?: string;
      readonly rootId?: string;
      readonly repositoryId?: string;
      readonly githubRepositoryId?: string;
      readonly headRef?: string;
    }): Promise<DesktopGitHubSyncThreadPrResult | null> {
      if (!transport.isTauri()) return null;
      const thread = state.threadsById[params.threadId];
      const wsId =
        params.workspaceConnectionId ??
        thread?.workspaceConnectionId ??
        state.activeWorkspaceId ??
        "";
      const revToken = getThreadRevocationToken(params.threadId, wsId);
      const expectedRevId =
        params.environmentRevisionId ??
        thread?.activeEnvironmentRevisionId ??
        null;
      return runOperation(
        `github:syncPr:${params.threadId}`,
        async () => {
          const res =
            await transport.threadRpc<DesktopGitHubSyncThreadPrResult>(
              "github.syncThreadPr",
              {
                workspaceConnectionId: wsId,
                threadId: params.threadId,
                ...(expectedRevId
                  ? { environmentRevisionId: expectedRevId }
                  : {}),
                ...(params.rootId !== undefined ? { rootId: params.rootId } : {}),
                ...(params.repositoryId !== undefined
                  ? { repositoryId: params.repositoryId }
                  : {}),
                ...(params.githubRepositoryId !== undefined
                  ? { githubRepositoryId: params.githubRepositoryId }
                  : {}),
                ...(params.headRef !== undefined
                  ? { headRef: params.headRef }
                  : {}),
              },
            );
          if (isThreadRevokedSince(params.threadId, revToken, wsId)) {
            return res;
          }
          setState((prev) => {
            const latestThread = prev.threadsById[params.threadId];
            if (!latestThread) return prev;
            const currentRevId =
              latestThread.activeEnvironmentRevisionId ?? null;
            if (expectedRevId !== currentRevId) {
              return prev;
            }
            const nextPrs = { ...prev.githubPrsByThreadRepo };
            if (params.rootId) {
              // For root-scoped requests, store strictly under revision+root and root
              // keys so sibling clones sharing a repoId never overwrite each other.
              if (expectedRevId) {
                nextPrs[
                  `${params.threadId}:${expectedRevId}:${params.rootId}`
                ] = res.pullRequests;
              }
              nextPrs[`${params.threadId}:${params.rootId}`] = res.pullRequests;
            } else {
              if (res.repositoryId) {
                nextPrs[`${params.threadId}:${res.repositoryId}`] =
                  res.pullRequests;
              }
              if (
                params.repositoryId &&
                params.repositoryId !== res.repositoryId
              ) {
                nextPrs[`${params.threadId}:${params.repositoryId}`] =
                  res.pullRequests;
              }
            }
            return {
              ...prev,
              githubPrsByThreadRepo: nextPrs,
            };
          });
          return res;
        },
        {
          threadId: params.threadId,
          ...(wsId ? { workspaceId: wsId } : {}),
        },
      );
    },

    async discoverGitHub(
      params?:
        | string
        | {
            readonly workspaceConnectionId?: string;
            readonly installationId?: string;
            readonly cursor?: string | null;
            readonly limit?: number;
          },
    ): Promise<DesktopGitHubStatusResult | null> {
      if (!transport.isTauri()) return null;
      const opts =
        typeof params === "string" ? { workspaceConnectionId: params } : (params ?? {});
      const wsId =
        opts.workspaceConnectionId ?? state.activeWorkspaceId ?? undefined;
      if (!wsId) return null;
      const targetInstallationId =
        opts.installationId ??
        state.githubAppStatusByWorkspace[wsId]?.installation?.id ??
        (state.activeWorkspaceId === wsId
          ? state.githubAppStatus?.installation?.id
          : undefined) ??
        undefined;
      const wsRevToken = getWorkspaceRevocationToken(wsId);
      const ghReqSeq = bumpGitHubRequestSeq(wsId);
      return runOperation(
        `github:discover:${wsId}`,
        async () => {
          const status = await transport.threadRpc<DesktopGitHubStatusResult>(
            "github.discover",
            {
              workspaceConnectionId: wsId,
              ...(targetInstallationId !== undefined
                ? { installationId: targetInstallationId }
                : {}),
              ...(opts.cursor !== undefined ? { cursor: opts.cursor } : {}),
              ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
            },
          );
          if (
            isWorkspaceRevokedSince(wsId, wsRevToken) ||
            githubRequestSeqByWorkspace.get(wsId) !== ghReqSeq
          ) {
            return status;
          }
          let mergedResult: DesktopGitHubStatusResult = status;
          setState((prev) => {
            const prevStatus =
              prev.githubAppStatusByWorkspace[wsId] ??
              (prev.activeWorkspaceId === wsId ? prev.githubAppStatus : null);
            const currentActiveId = prevStatus?.installation?.id ?? null;
            const returnedActiveId = status.installation?.id ?? null;
            if (
              targetInstallationId &&
              (returnedActiveId !== targetInstallationId ||
                (opts.cursor &&
                  currentActiveId !== null &&
                  currentActiveId !== targetInstallationId))
            ) {
              return prev;
            }
            if (
              opts.cursor &&
              prevStatus?.discoveredRepositories &&
              status.discoveredRepositories
            ) {
              const seen = new Set<string>();
              const combined: DesktopGitHubDiscoveredRepositoryItem[] = [];
              for (const item of [
                ...prevStatus.discoveredRepositories,
                ...status.discoveredRepositories,
              ]) {
                if (seen.has(item.externalId)) continue;
                seen.add(item.externalId);
                combined.push(item);
              }
              mergedResult = {
                ...status,
                discoveredRepositories: combined,
              };
            }
            return {
              ...prev,
              githubAppStatusByWorkspace: {
                ...prev.githubAppStatusByWorkspace,
                [wsId]: mergedResult,
              },
              ...(prev.activeWorkspaceId === wsId
                ? { githubAppStatus: mergedResult }
                : {}),
            };
          });
          return mergedResult;
        },
        { workspaceId: wsId },
      );
    },

    async spawnChildThread(params: {
      readonly parentThreadId: string;
      readonly spec: SpawnChildThreadSpec;
      readonly confirmEscalation?: true;
    }): Promise<CreateAndSendResult> {
      const parent = state.threadsById[params.parentThreadId];
      const wsId =
        parent?.workspaceConnectionId ?? state.activeWorkspaceId ?? undefined;
      const revToken = getThreadRevocationToken(params.parentThreadId, wsId);
      return runOperation(
        `thread:spawnChild:${params.parentThreadId}`,
        async () => {
          const res = await transport.threadRpc<CreateAndSendResult>(
            "thread.spawnChild",
            {
              parentThreadId: params.parentThreadId,
              spec: params.spec,
              confirmEscalation: params.confirmEscalation ?? true,
            },
          );
          if (
            isThreadRevokedSince(
              params.parentThreadId,
              revToken,
              res.thread.workspaceConnectionId,
            )
          ) {
            return res;
          }
          setState((prev) => {
            const withSnap = applySnapshotToState(prev, res.snapshot);
            const existingChildren =
              withSnap.childThreadsByParent[params.parentThreadId] ?? [];
            const nextChildren = upsertById(existingChildren, res.thread);
            const existingParent = withSnap.threadsById[params.parentThreadId];
            return {
              ...withSnap,
              childThreadsByParent: {
                ...withSnap.childThreadsByParent,
                [params.parentThreadId]: nextChildren,
              },
              ...(existingParent
                ? {
                    threadsById: {
                      ...withSnap.threadsById,
                      [params.parentThreadId]: {
                        ...existingParent,
                        childCount: nextChildren.filter((c) => !c.archivedAt)
                          .length,
                      },
                    },
                  }
                : {}),
            };
          });
          return res;
        },
        {
          threadId: params.parentThreadId,
          ...(wsId ? { workspaceId: wsId } : {}),
        },
      );
    },

    async spawnChildBatch(params: {
      readonly parentThreadId: string;
      readonly idempotencyKey?: string;
      readonly specs: readonly SpawnChildThreadSpec[];
      readonly maxConcurrency?: number;
      readonly confirmEscalation?: true;
    }): Promise<{
      readonly batch: DelegationBatch;
      readonly children: readonly CreateAndSendResult[];
    }> {
      const parent = state.threadsById[params.parentThreadId];
      const wsId =
        parent?.workspaceConnectionId ?? state.activeWorkspaceId ?? undefined;
      const revToken = getThreadRevocationToken(params.parentThreadId, wsId);
      const idempotencyKey = params.idempotencyKey ?? makeClientRequestId();
      return runOperation(
        `thread:spawnBatch:${params.parentThreadId}`,
        async () => {
          const res = await transport.threadRpc<{
            readonly batch: DelegationBatch;
            readonly children: readonly CreateAndSendResult[];
          }>("thread.spawnBatch", {
            parentThreadId: params.parentThreadId,
            idempotencyKey,
            specs: params.specs,
            ...(params.maxConcurrency !== undefined
              ? { maxConcurrency: params.maxConcurrency }
              : {}),
            confirmEscalation: params.confirmEscalation ?? true,
          });
          if (isThreadRevokedSince(params.parentThreadId, revToken, wsId)) {
            return res;
          }
          setState((prev) => {
            let next = prev;
            let nextChildren =
              prev.childThreadsByParent[params.parentThreadId] ?? [];
            for (const childRes of res.children ?? []) {
              if (childRes.snapshot) {
                next = applySnapshotToState(next, childRes.snapshot);
              }
              nextChildren = upsertById(nextChildren, childRes.thread);
            }
            const existingParent = next.threadsById[params.parentThreadId];
            return {
              ...next,
              childThreadsByParent: {
                ...next.childThreadsByParent,
                [params.parentThreadId]: nextChildren,
              },
              ...(existingParent
                ? {
                    threadsById: {
                      ...next.threadsById,
                      [params.parentThreadId]: {
                        ...existingParent,
                        childCount: nextChildren.filter((c) => !c.archivedAt)
                          .length,
                      },
                    },
                  }
                : {}),
            };
          });
          return res;
        },
        {
          threadId: params.parentThreadId,
          ...(wsId ? { workspaceId: wsId } : {}),
        },
      );
    },

    async setThreadLead(
      threadId: string,
      isLead: boolean,
    ): Promise<ThreadSummary> {
      const revToken = getThreadRevocationToken(threadId);
      return runOperation(
        `thread:setLead:${threadId}`,
        async () => {
          const res = await transport.threadRpc<{
            readonly thread: ThreadSummary;
          }>("thread.setLead", { threadId, isLead });
          if (isThreadRevokedSince(threadId, revToken)) {
            return res.thread;
          }
          setState((prev) => ({
            ...prev,
            threadsById: {
              ...prev.threadsById,
              [threadId]: res.thread,
            },
          }));
          return res.thread;
        },
        { threadId },
      );
    },

    async setThreadResolution(params: {
      readonly threadId: string;
      readonly resolutionState: ThreadResolutionState;
      readonly outcome?: Partial<ChildOutcomeSummary>;
    }): Promise<ThreadSummary> {
      const revToken = getThreadRevocationToken(params.threadId);
      return runOperation(
        `thread:setResolution:${params.threadId}`,
        async () => {
          const res = await transport.threadRpc<{
            readonly thread: ThreadSummary;
          }>("thread.setResolution", {
            threadId: params.threadId,
            resolutionState: params.resolutionState,
            ...(params.outcome !== undefined ? { outcome: params.outcome } : {}),
          });
          if (isThreadRevokedSince(params.threadId, revToken)) {
            return res.thread;
          }
          setState((prev) => {
            const parentId = res.thread.parentThreadId ?? null;
            const existingChildren = parentId
              ? prev.childThreadsByParent[parentId]
              : undefined;
            return {
              ...prev,
              threadsById: {
                ...prev.threadsById,
                [params.threadId]: res.thread,
              },
              ...(parentId && existingChildren
                ? {
                    childThreadsByParent: {
                      ...prev.childThreadsByParent,
                      [parentId]: upsertById(existingChildren, res.thread),
                    },
                  }
                : {}),
            };
          });
          return res.thread;
        },
        { threadId: params.threadId },
      );
    },

    async loadChildThreads(
      parentThreadId: string,
      includeArchived = false,
    ): Promise<readonly ThreadSummary[]> {
      const revToken = getThreadRevocationToken(parentThreadId);
      return runOperation(
        `thread:listChildren:${parentThreadId}`,
        async () => {
          const res = await transport.threadRpc<{
            readonly children: readonly ThreadSummary[];
          }>("thread.listChildren", {
            parentThreadId,
            ...(includeArchived ? { includeArchived } : {}),
          });
          const children = res.children ?? [];
          if (isThreadRevokedSince(parentThreadId, revToken)) {
            return children;
          }
          setState((prev) => {
            const nextThreadsById = { ...prev.threadsById };
            for (const child of children) {
              nextThreadsById[child.id] = child;
            }
            return {
              ...prev,
              threadsById: nextThreadsById,
              childThreadsByParent: {
                ...prev.childThreadsByParent,
                [parentThreadId]: children,
              },
            };
          });
          return children;
        },
        { threadId: parentThreadId },
      );
    },

    async attachThreadRecord(params: {
      readonly threadId: string;
      readonly module: string;
      readonly entity: string;
      readonly recordId: string;
      readonly label: string;
      readonly linkRole: "primary" | "linked";
    }): Promise<ThreadRecord> {
      const revToken = getThreadRevocationToken(params.threadId);
      return runOperation(
        `thread:attachRecord:${params.threadId}`,
        async () => {
          const res = await transport.threadRpc<{
            readonly record: ThreadRecord;
          }>("thread.attachRecord", params);
          if (isThreadRevokedSince(params.threadId, revToken)) {
            return res.record;
          }
          setState((prev) => ({
            ...prev,
            recordsByThread: {
              ...prev.recordsByThread,
              [params.threadId]: upsertRecord(
                prev.recordsByThread[params.threadId] ?? [],
                res.record,
              ),
            },
          }));
          return res.record;
        },
        { threadId: params.threadId },
      );
    },

    async refreshByokCredentials(): Promise<ByokCredentialStatus[]> {
      if (!transport.isTauri()) return [];
      return runOperation("byok:list", async () => {
        const list = await transport.listByokCredentials();
        setState((prev) => ({ ...prev, byokCredentials: list }));
        return list;
      });
    },

    async saveByokCredential(
      providerId: ByokProviderId,
      apiKey: string,
    ): Promise<ByokCredentialStatus> {
      return runOperation(`byok:${providerId}`, async () => {
        const saved = await transport.setByokCredential(providerId, apiKey);
        await Promise.allSettled([
          actions.refreshByokCredentials(),
          actions.probeProviders("byok"),
          actions.refreshProviders(),
          actions.refreshProviderCatalog("byok", true),
        ]);
        return saved;
      });
    },

    async removeByokCredential(providerId: ByokProviderId): Promise<void> {
      await runOperation(`byok:${providerId}`, async () => {
        await transport.deleteByokCredential(providerId);
        await Promise.allSettled([
          actions.refreshByokCredentials(),
          actions.probeProviders("byok"),
          actions.refreshProviders(),
          actions.refreshProviderCatalog("byok", true),
        ]);
      });
    },

    async inspectGitRepo(
      folderPath: string,
      workspaceConnectionId?: string,
    ): Promise<GitRepoInspection> {
      const wsId =
        workspaceConnectionId ?? state.activeWorkspaceId ?? undefined;
      return runOperation("git:inspectRepo", async () =>
        transport.threadRpc<GitRepoInspection>("git.inspectRepo", {
          folderPath,
          ...(wsId ? { workspaceConnectionId: wsId } : {}),
        }),
      );
    },

    async updateThreadEnvironment(params: {
      readonly threadId: string;
      readonly capabilityProfile: CapabilityProfile;
      readonly environmentKind: EnvironmentKind;
      readonly localApprovalMode?: LocalApprovalMode;
      readonly environmentConfig?: Record<string, unknown>;
      readonly environmentSelection?: DraftEnvironmentSelection | null;
      readonly confirmEscalation?: boolean;
    }): Promise<ThreadSummary> {
      return runOperation(
        `thread:env:${params.threadId}`,
        async () => {
          const res = await transport.threadRpc<{
            thread: ThreadSummary;
            snapshot?: ThreadSnapshot;
          }>("thread.updateEnvironment", {
            threadId: params.threadId,
            capabilityProfile: params.capabilityProfile,
            environmentKind: params.environmentKind,
            ...(params.localApprovalMode !== undefined
              ? { localApprovalMode: params.localApprovalMode }
              : {}),
            ...(params.environmentConfig
              ? { environmentConfig: params.environmentConfig }
              : {}),
            ...(params.environmentSelection !== undefined
              ? { environmentSelection: params.environmentSelection }
              : {}),
            ...(params.confirmEscalation !== undefined
              ? { confirmEscalation: params.confirmEscalation }
              : {}),
          });
          setState((prev) => {
            let next = res.snapshot
              ? applySnapshotToState(prev, res.snapshot)
              : {
                  ...prev,
                  threadsById: {
                    ...prev.threadsById,
                    [params.threadId]: res.thread,
                  },
                };
            const codeEligible = hasCodePanelCapability(res.thread);
            const clearThreadGitKeys = <T>(
              rec: Readonly<Record<string, T | null>>,
            ): Record<string, T | null> => {
              const out: Record<string, T | null> = {};
              const prefix = `${params.threadId}::root::`;
              for (const [k, v] of Object.entries(rec)) {
                if (k === params.threadId || k.startsWith(prefix)) continue;
                out[k] = v;
              }
              if (!codeEligible) {
                out[params.threadId] = null;
              }
              return out;
            };
            next = {
              ...next,
              contextRailOpenByThread: {
                ...next.contextRailOpenByThread,
                [params.threadId]: codeEligible
                  ? true
                  : Boolean(next.contextRailOpenByThread[params.threadId]),
              },
              gitStatusByThread: clearThreadGitKeys(next.gitStatusByThread),
              gitDiffByThread: clearThreadGitKeys(next.gitDiffByThread),
            };
            return next;
          });
          return res.thread;
        },
        { threadId: params.threadId },
      );
    },

    async refreshThreadGit(
      threadId: string,
      scope: "all" | "staged" | "unstaged" = "all",
      target?: ThreadGitTargetOptions,
    ): Promise<{ readonly status: GitStatusResult; readonly diff: GitDiffResult } | null> {
      if (!transport.isTauri()) return null;
      const thread = state.threadsById[threadId];
      if (!hasCodePanelCapability(thread)) {
        return null;
      }
      const expectedRevId =
        target?.environmentRevisionId ??
        thread?.activeEnvironmentRevisionId ??
        null;
      const wsId = thread?.workspaceConnectionId;
      const revToken = getThreadRevocationToken(threadId, wsId);
      const storageKey = buildGitTargetKey(threadId, target?.rootId);
      const opKey = target?.rootId
        ? `git:thread:${threadId}:${target.rootId}`
        : `git:thread:${threadId}`;
      return runOperation(
        opKey,
        async () => {
          const [status, diff] = await Promise.all([
            transport.threadRpc<GitStatusResult>("thread.gitStatus", {
              threadId,
              ...(expectedRevId ? { environmentRevisionId: expectedRevId } : {}),
              ...(target?.rootId ? { rootId: target.rootId } : {}),
              ...(target?.repositoryId
                ? { repositoryId: target.repositoryId }
                : {}),
            }),
            transport.threadRpc<GitDiffResult>("thread.gitDiff", {
              threadId,
              scope,
              ...(expectedRevId ? { environmentRevisionId: expectedRevId } : {}),
              ...(target?.rootId ? { rootId: target.rootId } : {}),
              ...(target?.repositoryId
                ? { repositoryId: target.repositoryId }
                : {}),
            }),
          ]);
          if (isThreadRevokedSince(threadId, revToken, wsId)) {
            return { status, diff };
          }
          setState((prev) => {
            const latestThread = prev.threadsById[threadId];
            if (!latestThread) {
              return prev;
            }
            const currentRevId =
              latestThread.activeEnvironmentRevisionId ?? null;
            if (currentRevId !== expectedRevId) {
              // Drop stale async response from a previous environment revision
              return prev;
            }
            const nextStatus: Record<string, GitStatusResult | null> = {
              ...prev.gitStatusByThread,
              [storageKey]: status,
            };
            const nextDiff: Record<string, GitDiffResult | null> = {
              ...prev.gitDiffByThread,
              [storageKey]: diff,
            };
            const firstGitRoot = (latestThread?.environmentRoots ?? []).find(
              (r) =>
                (r.role === "primary" ||
                  r.role === "writable" ||
                  r.role === "nested") &&
                (r.repoRootPath !== null || r.worktreePath !== null),
            );
            if (!target?.rootId || firstGitRoot?.id === target.rootId) {
              nextStatus[threadId] = status;
              nextDiff[threadId] = diff;
            }
            return {
              ...prev,
              gitStatusByThread: nextStatus,
              gitDiffByThread: nextDiff,
            };
          });
          return { status, diff };
        },
        { threadId },
      );
    },

    async stageThreadFiles(
      threadId: string,
      filePaths?: readonly string[],
      all?: boolean,
      target?: ThreadGitTargetOptions,
    ): Promise<void> {
      const thread = state.threadsById[threadId];
      const expectedRevId =
        target?.environmentRevisionId ??
        thread?.activeEnvironmentRevisionId ??
        undefined;
      const opKey = target?.rootId
        ? `git:thread:${threadId}:${target.rootId}`
        : `git:thread:${threadId}`;
      await runOperation(
        opKey,
        async () => {
          await transport.threadRpc("thread.gitStage", {
            threadId,
            ...(expectedRevId ? { environmentRevisionId: expectedRevId } : {}),
            ...(target?.rootId ? { rootId: target.rootId } : {}),
            ...(target?.repositoryId
              ? { repositoryId: target.repositoryId }
              : {}),
            ...(filePaths ? { filePaths } : {}),
            ...(all !== undefined ? { all } : {}),
          });
          await actions.refreshThreadGit(threadId, "all", target);
        },
        { threadId },
      );
    },

    async unstageThreadFiles(
      threadId: string,
      filePaths?: readonly string[],
      all?: boolean,
      target?: ThreadGitTargetOptions,
    ): Promise<void> {
      const thread = state.threadsById[threadId];
      const expectedRevId =
        target?.environmentRevisionId ??
        thread?.activeEnvironmentRevisionId ??
        undefined;
      const opKey = target?.rootId
        ? `git:thread:${threadId}:${target.rootId}`
        : `git:thread:${threadId}`;
      await runOperation(
        opKey,
        async () => {
          await transport.threadRpc("thread.gitUnstage", {
            threadId,
            ...(expectedRevId ? { environmentRevisionId: expectedRevId } : {}),
            ...(target?.rootId ? { rootId: target.rootId } : {}),
            ...(target?.repositoryId
              ? { repositoryId: target.repositoryId }
              : {}),
            ...(filePaths ? { filePaths } : {}),
            ...(all !== undefined ? { all } : {}),
          });
          await actions.refreshThreadGit(threadId, "all", target);
        },
        { threadId },
      );
    },

    async revertThreadFile(
      threadId: string,
      filePath: string,
      includeUntracked = false,
      target?: ThreadGitTargetOptions,
    ): Promise<void> {
      const thread = state.threadsById[threadId];
      const expectedRevId =
        target?.environmentRevisionId ??
        thread?.activeEnvironmentRevisionId ??
        undefined;
      const opKey = target?.rootId
        ? `git:thread:${threadId}:${target.rootId}`
        : `git:thread:${threadId}`;
      await runOperation(
        opKey,
        async () => {
          await transport.threadRpc("thread.gitRevertFile", {
            threadId,
            ...(expectedRevId ? { environmentRevisionId: expectedRevId } : {}),
            ...(target?.rootId ? { rootId: target.rootId } : {}),
            ...(target?.repositoryId
              ? { repositoryId: target.repositoryId }
              : {}),
            filePath,
            includeUntracked,
          });
          await actions.refreshThreadGit(threadId, "all", target);
        },
        { threadId },
      );
    },

    async inspectThreadWorktree(
      threadId: string,
      target?: ThreadGitTargetOptions,
    ): Promise<WorktreeInspection> {
      const thread = state.threadsById[threadId];
      const expectedRevId =
        target?.environmentRevisionId ??
        thread?.activeEnvironmentRevisionId ??
        undefined;
      return runOperation(
        `git:worktree:${threadId}`,
        async () =>
          transport.threadRpc<WorktreeInspection>("thread.worktree.inspect", {
            threadId,
            ...(expectedRevId ? { environmentRevisionId: expectedRevId } : {}),
            ...(target?.bundleId ? { bundleId: target.bundleId } : {}),
            ...(target?.rootId ? { rootId: target.rootId } : {}),
          }),
        { threadId },
      );
    },

    async removeThreadWorktree(
      threadId: string,
      force = false,
      target?: ThreadGitTargetOptions,
    ): Promise<void> {
      const thread = state.threadsById[threadId];
      const expectedRevId =
        target?.environmentRevisionId ??
        thread?.activeEnvironmentRevisionId ??
        undefined;
      await runOperation(
        `git:worktree:${threadId}`,
        async () => {
          await transport.threadRpc("thread.worktree.remove", {
            threadId,
            ...(expectedRevId ? { environmentRevisionId: expectedRevId } : {}),
            ...(target?.bundleId ? { bundleId: target.bundleId } : {}),
            force,
          });
          await actions.loadThread(threadId);
          setState((prev) => {
            const prefix = `${threadId}::root::`;
            const nextStatus: Record<string, GitStatusResult | null> = {};
            const nextDiff: Record<string, GitDiffResult | null> = {};
            for (const [k, v] of Object.entries(prev.gitStatusByThread)) {
              if (k === threadId || k.startsWith(prefix)) continue;
              nextStatus[k] = v;
            }
            for (const [k, v] of Object.entries(prev.gitDiffByThread)) {
              if (k === threadId || k.startsWith(prefix)) continue;
              nextDiff[k] = v;
            }
            nextStatus[threadId] = null;
            nextDiff[threadId] = null;
            return {
              ...prev,
              gitStatusByThread: nextStatus,
              gitDiffByThread: nextDiff,
            };
          });
        },
        { threadId },
      );
    },

    async saveProviderOverrides(
      overrides: ProviderOverridesMap,
    ): Promise<ProviderOverridesMap> {
      return runOperation("providers:overrides", async () => {
        const prevOverrides = state.providerOverrides;
        const saved = await transport.setProviderOverrides(overrides);
        setState((prev) => ({ ...prev, providerOverrides: saved }));
        const changedProviderIds = Array.from(
          new Set([
            ...Object.keys(prevOverrides),
            ...Object.keys(saved),
          ]),
        ).filter(
          (id) =>
            (prevOverrides[id] ?? "") !== (saved[id] ?? "") &&
            Boolean(state.providersById[id]),
        );
        const agyChanged =
          (prevOverrides["agy"] ?? "") !== (saved["agy"] ?? "");
        const catalogRefreshes =
          changedProviderIds.length > 0
            ? changedProviderIds.map((id) =>
                actions.refreshProviderCatalog(id, true),
              )
            : [actions.refreshProviderCatalog(undefined, true)];
        await Promise.allSettled([
          actions.probeClis(),
          actions.refreshProviders(),
          ...catalogRefreshes,
          ...(agyChanged ? [actions.refreshProviderUsage("agy")] : []),
        ]);
        return saved;
      });
    },

    async probeClis(): Promise<void> {
      await runOperation("providers:probe", async () => {
        const probes = await transport.probeClis();
        setState((prev) => ({ ...prev, cliProbes: probes }));
      });
    },

    // Exposed strictly for tests/cleanup.
    _injectStreamEventForTest: handleStreamEvent,
    _applySnapshotForTest(snapshot: ThreadSnapshot) {
      setState((prev) => applySnapshotToState(prev, snapshot));
    },
    _disposeTimers() {
      pendingCatalogs.length = 0;
      disposeAllChannelsAndBumpEpochs();
      if (flushTimer !== null) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      if (toastTimer !== null) {
        clearTimeout(toastTimer);
        toastTimer = null;
      }
      for (const timer of pendingDraftTimers.values()) {
        clearTimeout(timer);
      }
      pendingDraftTimers.clear();
      pendingDraftValues.clear();
      for (const timer of pendingDraftComposerTimers.values()) {
        clearTimeout(timer);
      }
      pendingDraftComposerTimers.clear();
      for (const timer of pendingScrollTimers.values()) {
        clearTimeout(timer);
      }
      pendingScrollTimers.clear();
      pendingScrollValues.clear();
      for (const timer of pendingEnabledAppsTimers.values()) {
        clearTimeout(timer);
      }
      pendingEnabledAppsTimers.clear();
    },
  };

  return actions;
}

export type CockpitStore = ReturnType<typeof createCockpitStore>;

export const cockpitStore = createCockpitStore();
