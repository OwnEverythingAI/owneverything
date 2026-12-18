import type { ScheduledJob, ScheduledJobRun } from "@owneverything/contracts";
import { desktopIpc, isTauriRuntime } from "../ipc.ts";
import {
  hasCodePanelCapability,
  type ActiveTurnsPayload,
  type ApprovalWithWorkspace,
  type ByokCredentialStatus,
  type ByokProviderId,
  type CapabilityProfile,
  type CliProbeResult,
  type CustomModuleNavEntry,
  type DesktopPrefsResponse,
  type DeviceExecutionGrant,
  type DriverCapabilities,
  type DriverHealth,
  type EnvironmentKind,
  type GitDiffResult,
  type GitRepoInspection,
  type GitStatusResult,
  type InlineView,
  type InlineWebviewBounds,
  type LocalModeStatus,
  type NotificationClickedPayload,
  type NotificationPrefs,
  type OAuthFlowState,
  type OAuthPairingStartResult,
  type OAuthPairingStateEvent,
  type OperationState,
  type PairWorkspaceInput,
  type PairedRunSummary,
  type PendingAppRoute,
  type ProviderOverridesMap,
  type ProviderProbeResult,
  type ProviderSession,
  type ProviderUsageResult,
  type QueuedInput,
  type ScheduledJobWithWorkspace,
  type SendTurnResult,
  type SetInlineWorkspaceViewInput,
  type SidecarStatusEvent,
  type StartOAuthPairingInput,
  type StreamDeltaPayload,
  type ThreadAttachment,
  type ThreadEvent,
  type ThreadInteraction,
  type ThreadMessage,
  type ThreadRateLimitState,
  type ThreadRecord,
  type ThreadSearchHit,
  type ThreadSnapshot,
  type ThreadStreamEvent,
  type ThreadSubscribeResult,
  type ThreadSummary,
  type ThreadTurn,
  type ThreadViewState,
  type ToolExecution,
  type TrayActionPayload,
  type WorktreeInspection,
  type WorkspaceConnection,
  type WorkspaceEnabledAppsEvent,
  type WorkspaceRouteTarget,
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
      if (item.approval.status === "pending") {
        pendingApprovalKeys.add(`${item.workspaceId}:${item.approval.id}`);
      }
    }
  }
  for (const item of state.approvals) {
    if (item.approval.status === "pending") {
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

export interface StreamingDeltaState {
  readonly turnId: string;
  readonly messageId: string;
  readonly text: string;
  readonly reasoning?: boolean | string;
}

export interface ChannelSubState {
  readonly subscriptionId: string;
  readonly afterSeq: number;
}

export interface CockpitState {
  readonly workspacesById: Readonly<Record<string, WorkspaceSummary>>;
  readonly connectionsById: Readonly<Record<string, WorkspaceConnection>>;
  readonly workspaceOrder: readonly string[];
  readonly activeWorkspaceId: string | null;

  readonly providersById: Readonly<Record<string, DriverCapabilities>>;
  readonly providerOrder: readonly string[];
  readonly providerHealthById: Readonly<Record<string, DriverHealth>>;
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
  readonly providerSessionsByThread: Readonly<
    Record<string, readonly ProviderSession[]>
  >;
  readonly viewStateByThread: Readonly<Record<string, ThreadViewState>>;
  readonly draftRevisionByThread: Readonly<Record<string, number>>;
  readonly snapshotLoadedByThread: Readonly<Record<string, boolean>>;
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
  readonly grantedFolders: readonly string[];
  readonly cliProbes: readonly CliProbeResult[];
  readonly providerOverrides: ProviderOverridesMap;
  readonly byokCredentials: readonly ByokCredentialStatus[];
  readonly gitStatusByThread: Readonly<Record<string, GitStatusResult | null>>;
  readonly gitDiffByThread: Readonly<Record<string, GitDiffResult | null>>;
  readonly deviceGrants: readonly DeviceExecutionGrant[];
  readonly localStatus: LocalModeStatus | null;
  readonly sidecarStatus: SidecarStatusEvent | null;
  readonly notificationPrefs: NotificationPrefs | null;
  readonly keepRunningInTray: boolean;
  readonly toast: string | null;
}

export interface CockpitTransport {
  isTauri(): boolean;
  threadRpc<T>(
    method: string,
    params?: Record<string, unknown>,
    onEvent?: (ev: ThreadStreamEvent) => void,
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
  listGrantedFolders(): Promise<string[]>;
  addGrantedFolder(folderPath: string): Promise<string[]>;
  removeGrantedFolder(folderPath: string): Promise<string[]>;
  probeClis(): Promise<CliProbeResult[]>;
  setProviderOverrides(
    overrides: ProviderOverridesMap,
  ): Promise<ProviderOverridesMap>;
  listApprovals(workspaceId?: string): Promise<ApprovalWithWorkspace[]>;
  resolveApproval(params: {
    readonly workspaceId: string;
    readonly approvalId: string;
    readonly decision: "approve" | "reject";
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
}

const defaultTransport: CockpitTransport = {
  isTauri: isTauriRuntime,
  threadRpc: (method, params, onEvent) =>
    desktopIpc.threadRpc(method, params, onEvent),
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
  listGrantedFolders: () => desktopIpc.listGrantedFolders(),
  addGrantedFolder: (folderPath) => desktopIpc.addGrantedFolder(folderPath),
  removeGrantedFolder: (folderPath) =>
    desktopIpc.removeGrantedFolder(folderPath),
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
    providerSessionsByThread: {},
    viewStateByThread: {},
    draftRevisionByThread: {},
    snapshotLoadedByThread: {},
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
    activeTurnsCount: 0,
    keepAwakeActive: false,
    searchQuery: "",
    searchResults: [],
    approvals: [],
    approvalsByWorkspaceId: {},
    automations: [],
    runs: [],
    grantedFolders: [],
    cliProbes: [],
    providerOverrides: {},
    byokCredentials: [],
    gitStatusByThread: {},
    gitDiffByThread: {},
    deviceGrants: [],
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

function sortThreads(threads: readonly ThreadSummary[]): string[] {
  return [...threads]
    .filter((t) => !t.archivedAt)
    .sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return b.updatedAt.localeCompare(a.updatedAt);
    })
    .map((t) => t.id);
}

function unwrapStreamEvent(raw: ThreadStreamEvent): {
  kind: "stream_delta" | "thread_event" | "subscription_reset";
  threadId?: string;
  subscriptionId?: string;
  payload?: unknown;
  reason?: string;
  generation?: number;
} {
  if ("type" in raw) {
    if (raw.type === "subscription_reset") {
      return {
        kind: "subscription_reset",
        threadId: raw.threadId,
        reason: raw.reason,
        ...(raw.subscriptionId !== undefined
          ? { subscriptionId: raw.subscriptionId }
          : {}),
        ...(raw.generation !== undefined ? { generation: raw.generation } : {}),
      };
    }
    return {
      kind: raw.type,
      payload: raw.payload,
      ...(raw.threadId !== undefined ? { threadId: raw.threadId } : {}),
      ...(raw.subscriptionId !== undefined
        ? { subscriptionId: raw.subscriptionId }
        : {}),
    };
  }
  return {
    kind: raw.event,
    payload: raw.payload,
  };
}

function extractErrorInfo(err: unknown): {
  message: string;
  errorCode: string | null;
} {
  const message = err instanceof Error ? err.message : String(err);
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
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let toastTimer: ReturnType<typeof setTimeout> | null = null;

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
    "activeWorkspaceId" | "approvals" | "automations" | "runs"
  > =>
    prev.activeWorkspaceId === targetWs
      ? {
          activeWorkspaceId: targetWs,
          approvals: prev.approvals,
          automations: prev.automations,
          runs: prev.runs,
        }
      : {
          activeWorkspaceId: targetWs,
          approvals: prev.approvalsByWorkspaceId[targetWs] ?? [],
          automations: [],
          runs: [],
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
    opContext?: { readonly threadId?: string },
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
        ...(errorCode === "PRINCIPAL_MISMATCH" && opContext?.threadId
          ? {
              principalMismatchByThread: {
                ...prev.principalMismatchByThread,
                [opContext.threadId]: message,
              },
            }
          : {}),
      }));
      if (
        errorCode === "PRINCIPAL_MISMATCH" ||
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

    const sameMessage = existing && existing.messageId === payload.messageId;
    const text =
      payload.fullText !== undefined
        ? payload.fullText
        : `${sameMessage ? existing.text : ""}${payload.delta}`;
    const reasoning =
      payload.reasoning !== undefined
        ? payload.reasoning
        : sameMessage
          ? existing.reasoning
          : undefined;

    pendingDeltas.set(payload.threadId, {
      turnId: payload.turnId,
      messageId: payload.messageId,
      text,
      ...(reasoning !== undefined ? { reasoning } : {}),
    });
    scheduleDeltaFlush();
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
    const defaultRailOpen =
      existingRailOpen !== undefined
        ? existingRailOpen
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
      lastSeqByThread: {
        ...prev.lastSeqByThread,
        [tid]: Math.max(prev.lastSeqByThread[tid] ?? 0, snapshot.lastSeq),
      },
      contextRailOpenByThread: {
        ...prev.contextRailOpenByThread,
        [tid]: defaultRailOpen,
      },
    };
  };

  const applyEventsToState = (
    prev: CockpitState,
    threadId: string,
    events: readonly ThreadEvent[],
  ): CockpitState => {
    if (events.length === 0) return prev;

    let currentLastSeq = prev.lastSeqByThread[threadId] ?? 0;
    let thread = prev.threadsById[threadId];
    let messages = prev.messagesByThread[threadId] ?? [];
    let turns = prev.turnsByThread[threadId] ?? [];
    let interactions = prev.interactionsByThread[threadId] ?? [];
    let queuedInputs = prev.queuedInputsByThread[threadId] ?? [];
    let records = prev.recordsByThread[threadId] ?? [];
    let toolExecutions = prev.toolExecutionsByThread[threadId] ?? [];
    let streamingDelta = prev.streamingDeltaByThread[threadId] ?? null;
    let rateLimit = prev.rateLimitByThread[threadId] ?? null;
    let changed = false;

    const sorted = [...events].sort((a, b) => a.seq - b.seq);

    for (const ev of sorted) {
      if (ev.seq <= currentLastSeq) continue;
      changed = true;
      currentLastSeq = ev.seq;

      const payload = ev.payload ?? {};

      if (payload["thread"] && typeof payload["thread"] === "object") {
        thread = payload["thread"] as ThreadSummary;
      }

      if (payload["message"] && typeof payload["message"] === "object") {
        messages = upsertMessage(messages, payload["message"] as ThreadMessage);
      }

      if (payload["userMessage"] && typeof payload["userMessage"] === "object") {
        messages = upsertMessage(
          messages,
          payload["userMessage"] as ThreadMessage,
        );
      }

      if (payload["turn"] && typeof payload["turn"] === "object") {
        turns = upsertById(turns, payload["turn"] as ThreadTurn);
      }

      if (payload["interaction"] && typeof payload["interaction"] === "object") {
        interactions = upsertById(
          interactions,
          payload["interaction"] as ThreadInteraction,
        );
      }

      if (payload["queuedInput"] && typeof payload["queuedInput"] === "object") {
        const qi = payload["queuedInput"] as QueuedInput;
        queuedInputs = upsertById(queuedInputs, qi).sort(
          (a, b) => a.position - b.position,
        );
      }

      if (Array.isArray(payload["queuedInputs"])) {
        queuedInputs = [
          ...(payload["queuedInputs"] as readonly QueuedInput[]),
        ].sort((a, b) => a.position - b.position);
      }

      if (payload["record"] && typeof payload["record"] === "object") {
        records = upsertRecord(records, payload["record"] as ThreadRecord);
      }

      if (
        payload["toolExecution"] &&
        typeof payload["toolExecution"] === "object"
      ) {
        toolExecutions = upsertById(
          toolExecutions,
          payload["toolExecution"] as ToolExecution,
        );
      }

      switch (ev.kind) {
        case "turn_accepted":
        case "turn_started": {
          rateLimit = null;
          if (thread) {
            thread = {
              ...thread,
              status: "running",
              activeTurnId: ev.turnId ?? thread.activeTurnId,
              updatedAt: ev.createdAt,
            };
          }
          break;
        }
        case "rate_limit_updated": {
          const rawStatus = payload["status"];
          const rlStatus =
            rawStatus === "allowed" ||
            rawStatus === "allowed_warning" ||
            rawStatus === "rejected"
              ? rawStatus
              : undefined;
          if (rlStatus === "allowed") {
            rateLimit = null;
            break;
          }
          const resetAt =
            typeof payload["rateLimitResetAt"] === "string"
              ? payload["rateLimitResetAt"]
              : typeof payload["resetsAt"] === "string"
                ? payload["resetsAt"]
                : null;
          const isWarning = rlStatus === "allowed_warning";
          const errMsg =
            typeof payload["errorMessage"] === "string"
              ? payload["errorMessage"]
              : isWarning
                ? "Approaching provider usage limit"
                : "Provider rate limit reached";
          const provId =
            typeof payload["providerId"] === "string"
              ? payload["providerId"]
              : undefined;
          const utilization =
            typeof payload["utilization"] === "number"
              ? payload["utilization"]
              : undefined;
          const limitLabel =
            typeof payload["limitLabel"] === "string"
              ? payload["limitLabel"]
              : undefined;
          rateLimit = {
            errorCode: isWarning ? "RATE_LIMIT_WARNING" : "RATE_LIMITED",
            errorMessage: errMsg,
            rateLimitResetAt: resetAt,
            status: rlStatus ?? "rejected",
            ...(utilization !== undefined ? { utilization } : {}),
            ...(limitLabel !== undefined ? { limitLabel } : {}),
            ...(provId ? { providerId: provId } : {}),
          };
          break;
        }
        case "interaction_requested": {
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
          const ixId =
            typeof payload["interactionId"] === "string"
              ? payload["interactionId"]
              : null;
          if (ixId && !(payload["interaction"] && typeof payload["interaction"] === "object")) {
            const nextStatus =
              ev.kind === "interaction_expired" ? "expired" : "resolved";
            interactions = interactions.map((ix) =>
              ix.id === ixId
                ? {
                    ...ix,
                    status: nextStatus,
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
        case "turn_completed":
        case "turn_interrupted":
        case "turn_failed":
        case "turn_unknown_outcome": {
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

          const errorCode =
            typeof payload["errorCode"] === "string"
              ? payload["errorCode"]
              : null;
          const errorMessage =
            typeof payload["errorMessage"] === "string"
              ? payload["errorMessage"]
              : null;
          const rateLimitResetAt =
            typeof payload["rateLimitResetAt"] === "string"
              ? payload["rateLimitResetAt"]
              : null;

          if (ev.kind === "turn_failed" && (errorCode === "RATE_LIMITED" || rateLimitResetAt)) {
            rateLimit = {
              errorCode: errorCode ?? "RATE_LIMITED",
              errorMessage: errorMessage ?? "Provider rate limit reached",
              rateLimitResetAt,
            };
          } else if (ev.kind === "turn_completed") {
            rateLimit = null;
          }

          if (ev.turnId && !(payload["turn"] && typeof payload["turn"] === "object")) {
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
          if (thread) {
            thread = {
              ...thread,
              status: terminalStatus,
              activeTurnId: null,
              updatedAt: ev.createdAt,
            };
          }
          break;
        }
        case "queued_input_cancelled": {
          const inputId =
            typeof payload["inputId"] === "string" ? payload["inputId"] : null;
          if (inputId) {
            queuedInputs = queuedInputs.map((q) =>
              q.id === inputId ? { ...q, status: "cancelled" } : q,
            );
          }
          break;
        }
        case "queued_input_dispatched": {
          const inputId =
            typeof payload["inputId"] === "string" ? payload["inputId"] : null;
          if (inputId) {
            queuedInputs = queuedInputs.map((q) =>
              q.id === inputId ? { ...q, status: "dispatched" } : q,
            );
          }
          break;
        }
        case "queued_inputs_reordered": {
          if (Array.isArray(payload["orderedIds"])) {
            const orderMap = new Map(
              (payload["orderedIds"] as string[]).map((id, idx) => [id, idx]),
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
        case "thread_archived": {
          if (thread) {
            const archivedAt =
              typeof payload["archivedAt"] === "string" ||
              payload["archivedAt"] === null
                ? (payload["archivedAt"] as string | null)
                : ev.createdAt;
            thread = {
              ...thread,
              archivedAt,
              updatedAt: ev.createdAt,
            };
          }
          break;
        }
        default:
          break;
      }
    }

    if (!changed) return prev;

    const queuedActiveCount = queuedInputs.filter(
      (q) => q.status === "queued",
    ).length;

    const nextThreadsById = thread
      ? {
          ...prev.threadsById,
          [threadId]: {
            ...thread,
            lastSeq: currentLastSeq,
            queuedInputCount: queuedActiveCount,
            unreadCount:
              prev.activeThreadIdByWorkspace[thread.workspaceConnectionId] ===
                threadId && prev.activeInlineView === "threads"
                ? 0
                : Math.max(
                    0,
                    currentLastSeq -
                      (prev.viewStateByThread[threadId]?.lastReadSeq ??
                        thread.lastReadSeq),
                  ),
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
      streamingDeltaByThread: {
        ...prev.streamingDeltaByThread,
        [threadId]: streamingDelta,
      },
      rateLimitByThread: {
        ...prev.rateLimitByThread,
        [threadId]: rateLimit,
      },
      lastSeqByThread: {
        ...prev.lastSeqByThread,
        [threadId]: currentLastSeq,
      },
    };
  };

  const handleStreamEvent = (raw: ThreadStreamEvent) => {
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
      return;
    }

    if (ev.kind === "subscription_reset" && ev.threadId) {
      const threadId = ev.threadId;
      const isRevoked = ev.reason === "principal_revoked";
      setState((prev) => ({
        ...prev,
        channelSubByThread: {
          ...prev.channelSubByThread,
          [threadId]: null,
        },
        ...(isRevoked
          ? {
              principalMismatchByThread: {
                ...prev.principalMismatchByThread,
                [threadId]:
                  "Thread subscription revoked after workspace credential change (PRINCIPAL_MISMATCH)",
              },
            }
          : {}),
      }));
      if (isRevoked) {
        actions.clearSearch();
      } else {
        void actions.subscribeThread(threadId).catch(() => {
          // Subscription errors are recorded in operationsByKey.
        });
      }
    }
  };

  const actions = {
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
          actions.probeProviders().catch(() => {}),
          actions.refreshProviderUsage("agy").catch(() => null),
          actions.refreshWorkspaceMetadata(),
          actions.refreshDeviceGrants().catch(() => {}),
          actions.refreshNotificationPrefs().catch(() => null),
          actions.refreshByokCredentials().catch(() => []),
        ]);

        const wsId = state.activeWorkspaceId;
        if (wsId) {
          await actions.refreshThreads(wsId);
          await actions.refreshOperationalLists(wsId);
          void actions.refreshWorkspaceEnabledApps(wsId);
        } else {
          await actions.refreshOperationalLists();
        }
        await actions.refreshApprovalsAcrossWorkspaces().catch(() => {});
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

    async refreshDeviceGrants(workspaceId?: string): Promise<void> {
      if (!transport.isTauri()) return;
      await runOperation("deviceGrants:list", async () => {
        const res = await transport.threadRpc<{
          grants: DeviceExecutionGrant[];
        }>("deviceGrant.list", workspaceId ? { workspaceId } : {});
        setState((prev) => ({
          ...prev,
          deviceGrants: res.grants ?? [],
        }));
      });
    },

    async grantDeviceExecution(params: {
      readonly workspaceId: string;
      readonly memberId: string;
      readonly scheduleId: string;
      readonly commandIdentity: string;
      readonly workingDir: string;
      readonly configVersion: string;
    }): Promise<DeviceExecutionGrant> {
      return runOperation("deviceGrants:grant", async () => {
        const res = await transport.threadRpc<{ grant: DeviceExecutionGrant }>(
          "deviceGrant.grant",
          params,
        );
        setState((prev) => ({
          ...prev,
          deviceGrants: upsertById(prev.deviceGrants, res.grant),
        }));
        return res.grant;
      });
    },

    async revokeDeviceExecution(grantId: string): Promise<void> {
      await runOperation(`deviceGrants:revoke:${grantId}`, async () => {
        const res = await transport.threadRpc<{
          grant?: DeviceExecutionGrant;
        }>("deviceGrant.revoke", { grantId });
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

          return {
            ...prev,
            workspacesById,
            connectionsById,
            workspaceOrder: orderedIds,
            activeWorkspaceId,
            localStatus,
          };
        });
        if (
          connRes.connections.some(
            (c) => c.status === "revoked" || c.status === "auth_required",
          )
        ) {
          actions.clearSearch();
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
          return {
            ...prev,
            workspacesById,
            connectionsById,
            workspaceOrder: orderedIds,
            activeWorkspaceId,
            localStatus,
          };
        });
        if (
          connRes.connections.some(
            (c) => c.status === "revoked" || c.status === "auth_required",
          )
        ) {
          actions.clearSearch();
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
      await runOperation("refresh:providers", async () => {
        const res = await transport.threadRpc<{
          providers: DriverCapabilities[];
        }>("provider.list", {});
        const providersList = res.providers ?? [];
        setState((prev) => {
          const providersById: Record<string, DriverCapabilities> = {};
          for (const p of providersList) {
            providersById[p.id] = p;
          }
          return {
            ...prev,
            providersById,
            providerOrder: providersList.map((p) => p.id),
          };
        });
      });
    },

    async probeProviders(providerId?: string): Promise<void> {
      if (!transport.isTauri()) return;
      await runOperation("providers:probe", async () => {
        const res = await transport.threadRpc<ProviderProbeResult>(
          "provider.probe",
          providerId ? { providerId } : {},
        );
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

          if (res.probes) {
            for (const [id, health] of Object.entries(res.probes)) {
              nextHealth[id] = health;
              if (typeof health.overridePath === "string" && health.overridePath) {
                nextOverrides[id] = health.overridePath;
              }
            }
          }
          if (Array.isArray(res.providers)) {
            for (const entry of res.providers) {
              nextProvidersById[entry.capabilities.id] = entry.capabilities;
              nextHealth[entry.capabilities.id] = entry.health;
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

          return {
            ...prev,
            providersById: nextProvidersById,
            providerOrder: nextOrder,
            providerHealthById: nextHealth,
            providerOverrides: nextOverrides,
          };
        });
      });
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

    async refreshWorkspaceMetadata(): Promise<void> {
      if (!transport.isTauri()) return;
      await runOperation("refresh:metadata", async () => {
        const [folders, probes] = await Promise.all([
          transport.listGrantedFolders().catch(() => [] as string[]),
          transport.probeClis().catch(() => [] as CliProbeResult[]),
        ]);
        setState((prev) => ({
          ...prev,
          grantedFolders: folders,
          cliProbes: probes,
        }));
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
        actions.setInlineView("threads");
        const wsId =
          state.activeWorkspaceId ?? state.workspaceOrder[0] ?? "local";
        const firstHealthy = state.providerOrder.find(
          (id) => state.providerHealthById[id]?.available !== false,
        );
        const providerId = firstHealthy ?? state.providerOrder[0];
        await actions.createThread({
          workspaceConnectionId: wsId,
          ...(providerId ? { providerId } : {}),
        });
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
          if (targetWs) {
            const ids = nextThreadIdsByWorkspace[targetWs] ?? [];
            const currentActive = nextActiveByWs[targetWs];
            if (!currentActive || !ids.includes(currentActive)) {
              nextActiveByWs[targetWs] = ids[0] ?? null;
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
        await Promise.all([
          actions.refreshThreads(workspaceId),
          actions.refreshOperationalLists(workspaceId),
        ]);
        if (
          switchSeq !== workspaceSwitchSeq ||
          state.activeWorkspaceId !== workspaceId
        ) {
          return;
        }
        const activeTid = state.activeThreadIdByWorkspace[workspaceId];
        if (activeTid) {
          await actions.selectThread(activeTid);
        }
      }
    },

    async searchThreads(
      query: string,
      workspaceConnectionId?: string,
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
      return runOperation("threads:search", async () => {
        const res = await transport.threadRpc<{
          results: ThreadSearchHit[];
        }>("thread.search", {
          query: query.trim(),
          ...(workspaceConnectionId ? { workspaceConnectionId } : {}),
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
      const existingVs = state.viewStateByThread[threadId];
      const prevWs =
        existingThread?.workspaceConnectionId ?? state.activeWorkspaceId;
      const prevThreadId = prevWs
        ? state.activeThreadIdByWorkspace[prevWs]
        : null;
      if (prevThreadId && prevThreadId !== threadId) {
        void actions.flushDraft(prevThreadId);
        void actions.flushScrollOffset(prevThreadId);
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
          unreadCutoffSeqByThread: {
            ...prev.unreadCutoffSeqByThread,
            [threadId]: initialCutoff,
          },
        }));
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
      return runOperation(
        `thread:load:${threadId}`,
        async () => {
          const res = await transport.threadRpc<{ snapshot: ThreadSnapshot }>(
            "thread.get",
            { threadId },
          );
          setState((prev) => applySnapshotToState(prev, res.snapshot));
          return res.snapshot;
        },
        { threadId },
      );
    },

    async subscribeThread(threadId: string): Promise<ThreadSubscribeResult> {
      return runOperation(
        `thread:sub:${threadId}`,
        async () => {
          const hasLoadedThread = Boolean(state.messagesByThread[threadId]);
          const afterSeq = hasLoadedThread
            ? (state.lastSeqByThread[threadId] ?? 0)
            : undefined;

          const res = await transport.threadRpc<ThreadSubscribeResult>(
            "thread.subscribe",
            {
              threadId,
              ...(afterSeq !== undefined ? { afterSeq } : {}),
            },
            handleStreamEvent,
          );

          setState((prev) => {
            let next = prev;
            if (!hasLoadedThread || res.gapDetected) {
              next = applySnapshotToState(next, res.snapshot);
            }
            if (res.events.length > 0) {
              next = applyEventsToState(next, threadId, res.events);
            }
            return {
              ...next,
              channelSubByThread: {
                ...next.channelSubByThread,
                [threadId]: {
                  subscriptionId: res.subscriptionId,
                  afterSeq: next.lastSeqByThread[threadId] ?? res.snapshot.lastSeq,
                },
              },
            };
          });

          return res;
        },
        { threadId },
      );
    },

    async unsubscribeThread(threadId: string): Promise<void> {
      const sub = state.channelSubByThread[threadId];
      setState((prev) => ({
        ...prev,
        channelSubByThread: {
          ...prev.channelSubByThread,
          [threadId]: null,
        },
      }));
      if (!transport.isTauri() || !sub) return;
      await transport.threadRpc("thread.unsubscribe", {
        threadId,
        subscriptionId: sub.subscriptionId,
      });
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

          setState((prev) => {
            const withSnap = applySnapshotToState(prev, res.snapshot);
            return {
              ...withSnap,
              activeWorkspaceId: res.thread.workspaceConnectionId,
              activeInlineView: "threads",
              activeThreadIdByWorkspace: {
                ...withSnap.activeThreadIdByWorkspace,
                [res.thread.workspaceConnectionId]: res.thread.id,
              },
            };
          });

          await actions.subscribeThread(res.thread.id);
          return res.thread;
        },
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
          const nextActive: string | null =
            prev.activeThreadIdByWorkspace[wsId] === threadId
              ? (nextWsIds[0] ?? null)
              : (prev.activeThreadIdByWorkspace[wsId] ?? null);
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
      readonly model?: string;
    }): Promise<SendTurnResult> {
      const trimmed = params.text.trim();
      if (!trimmed) {
        throw new Error("Message text cannot be empty");
      }
      const submittedDraftRev = state.draftRevisionByThread[params.threadId] ?? 0;
      // Cancel any pending debounced draft write before sending.
      const pendingTimer = pendingDraftTimers.get(params.threadId);
      if (pendingTimer !== undefined) {
        clearTimeout(pendingTimer);
        pendingDraftTimers.delete(params.threadId);
      }
      pendingDraftValues.delete(params.threadId);

      return runOperation(
        `thread:send:${params.threadId}`,
        async () => {
          const res = await transport.threadRpc<SendTurnResult>(
            "thread.sendTurn",
            {
              threadId: params.threadId,
              text: trimmed,
              ...(params.attachments?.length
                ? { attachments: params.attachments }
                : {}),
              ...(params.providerId ? { providerId: params.providerId } : {}),
              ...(params.model ? { model: params.model } : {}),
            },
          );
          // Clear unread divider and staged attachments; only clear draft if no newer edit occurred while awaiting.
          const noNewDraftEdits =
            (state.draftRevisionByThread[params.threadId] ?? 0) ===
            submittedDraftRev;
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
            const shouldClearDraft =
              (prev.draftRevisionByThread[params.threadId] ?? 0) ===
              submittedDraftRev;
            const nextVs =
              vs && shouldClearDraft
                ? { ...vs, draftText: "", updatedAt: new Date().toISOString() }
                : vs;
            return {
              ...prev,
              unreadCutoffSeqByThread: {
                ...prev.unreadCutoffSeqByThread,
                [params.threadId]: null,
              },
              stagedAttachmentsByThread: {
                ...prev.stagedAttachmentsByThread,
                [params.threadId]: [],
              },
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
          if (
            noNewDraftEdits &&
            transport.isTauri()
          ) {
            await transport
              .threadRpc("thread.setDraft", {
                threadId: params.threadId,
                draftText: "",
              })
              .catch(() => {});
          }
          return res;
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
      readonly modelOverride?: string;
    }): Promise<QueuedInput> {
      const submittedDraftRev = state.draftRevisionByThread[params.threadId] ?? 0;
      const pendingTimer = pendingDraftTimers.get(params.threadId);
      if (pendingTimer !== undefined) {
        clearTimeout(pendingTimer);
        pendingDraftTimers.delete(params.threadId);
      }
      pendingDraftValues.delete(params.threadId);

      return runOperation(
        `queue:${params.threadId}`,
        async () => {
          const res = await transport.threadRpc<{ queuedInput: QueuedInput }>(
            "thread.enqueueFollowUp",
            {
              threadId: params.threadId,
              text: params.text.trim(),
              ...(params.attachments?.length
                ? { attachments: params.attachments }
                : {}),
              ...(params.modelOverride
                ? { modelOverride: params.modelOverride }
                : {}),
            },
          );
          const noNewDraftEdits =
            (state.draftRevisionByThread[params.threadId] ?? 0) ===
            submittedDraftRev;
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
            const shouldClearDraft =
              (prev.draftRevisionByThread[params.threadId] ?? 0) ===
              submittedDraftRev;
            const nextVs =
              vs && shouldClearDraft
                ? { ...vs, draftText: "", updatedAt: new Date().toISOString() }
                : vs;
            return {
              ...prev,
              stagedAttachmentsByThread: {
                ...prev.stagedAttachmentsByThread,
                [params.threadId]: [],
              },
              queuedInputsByThread: {
                ...prev.queuedInputsByThread,
                [params.threadId]: upsertById(
                  prev.queuedInputsByThread[params.threadId] ?? [],
                  res.queuedInput,
                ).sort((a, b) => a.position - b.position),
              },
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
          return res.queuedInput;
        },
        { threadId: params.threadId },
      );
    },

    async editQueuedInput(
      threadId: string,
      inputId: string,
      text: string,
    ): Promise<QueuedInput> {
      return runOperation(`queue:${threadId}`, async () => {
        const res = await transport.threadRpc<{ queuedInput: QueuedInput }>(
          "thread.editQueuedInput",
          { threadId, inputId, text: text.trim() },
        );
        setState((prev) => ({
          ...prev,
          queuedInputsByThread: {
            ...prev.queuedInputsByThread,
            [threadId]: upsertById(
              prev.queuedInputsByThread[threadId] ?? [],
              res.queuedInput,
            ).sort((a, b) => a.position - b.position),
          },
        }));
        return res.queuedInput;
      });
    },

    async reorderQueuedInput(
      threadId: string,
      orderedIds: readonly string[],
    ): Promise<void> {
      await runOperation(`queue:${threadId}`, async () => {
        await transport.threadRpc("thread.reorderQueuedInput", {
          threadId,
          orderedIds,
        });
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
      });
    },

    async cancelQueuedInput(threadId: string, inputId: string): Promise<void> {
      await runOperation(`queue:${threadId}`, async () => {
        await transport.threadRpc("thread.cancelQueuedInput", {
          threadId,
          inputId,
        });
        setState((prev) => ({
          ...prev,
          queuedInputsByThread: {
            ...prev.queuedInputsByThread,
            [threadId]: (prev.queuedInputsByThread[threadId] ?? []).map((q) =>
              q.id === inputId ? { ...q, status: "cancelled" } : q,
            ),
          },
        }));
      });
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

      let targetThreadId = params.threadId;
      if (!targetThreadId) {
        const wsId = params.workspaceConnectionId ?? state.activeWorkspaceId;
        if (!wsId) {
          throw new Error("Select a workspace before attaching files.");
        }
        const created = await actions.createThread({
          workspaceConnectionId: wsId,
          title: "New thread",
          ...(params.providerId ? { providerId: params.providerId } : {}),
          ...(params.model ? { model: params.model } : {}),
        });
        targetThreadId = created.id;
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
          setState((prev) => ({
            ...prev,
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
        { threadId: targetThreadId },
      );
    },

    async removeStagedAttachment(
      threadId: string,
      attachmentId: string,
    ): Promise<void> {
      await runOperation(
        `attachment:delete:${attachmentId}`,
        async () => {
          if (transport.isTauri()) {
            await transport.threadRpc("thread.attachment.delete", {
              threadId,
              attachmentId,
            });
          }
          setState((prev) => ({
            ...prev,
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

            try {
              await transport.resolveApproval({
                workspaceId,
                approvalId,
                decision: params.decision,
                expectedVersion,
                ...(params.note ? { note: params.note } : {}),
              });
            } catch (err) {
              const payloadRequiresHuman =
                payload["externalSend"] === true ||
                payload["requireFourEyes"] === true ||
                payload["requiredApproverRole"] === "owner_only" ||
                payload["humanConfirmationRequired"] === true;
              if (
                isHumanOnlyApprovalError(err) ||
                (params.decision === "approve" &&
                  payloadRequiresHuman &&
                  extractErrorInfo(err).errorCode === "FORBIDDEN")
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

            setState((prev) => {
              const list = (
                prev.interactionsByThread[params.threadId] ?? []
              ).map((ix) =>
                ix.id === params.interactionId
                  ? {
                      ...ix,
                      status: "resolved" as const,
                      resolution: {
                        decision: params.decision,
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
        return {
          ...prev,
          draftRevisionByThread: {
            ...prev.draftRevisionByThread,
            [threadId]: (prev.draftRevisionByThread[threadId] ?? 0) + 1,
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
        const summary = await transport.pairWorkspace(input);
        await actions.refreshConnections();
        setState((prev) => ({
          ...prev,
          activeWorkspaceId: summary.id,
          activeAppModuleByWorkspace: {
            ...prev.activeAppModuleByWorkspace,
            [summary.id]: "home",
          },
        }));
        pendingRecoveryRetry.delete(summary.id);
        attemptedEnabledAppsWhenConnected.delete(summary.id);
        void actions.refreshWorkspaceEnabledApps(summary.id);
        await actions.refreshThreads(summary.id);
        await actions.refreshOperationalLists(summary.id);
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
          pendingAppRoute: null,
          ...(ws
            ? {
                activeAppModuleByWorkspace: {
                  ...prev.activeAppModuleByWorkspace,
                  [ws.id]: "home",
                },
                activeAppRouteByWorkspace: {
                  ...prev.activeAppRouteByWorkspace,
                  [ws.id]: { module: "home" },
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
      decision: "approve" | "reject",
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
          if (
            isHumanOnlyApprovalError(err) ||
            (decision === "approve" &&
              requiresDirectHumanConfirmation(item.approval) &&
              extractErrorInfo(err).errorCode === "FORBIDDEN")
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

    async addGrantedFolder(): Promise<string | null> {
      return runOperation("folders", async () => {
        const picked = await transport.pickDirectory();
        if (!picked) return null;
        const updated = await transport.addGrantedFolder(picked);
        setState((prev) => ({ ...prev, grantedFolders: updated }));
        return picked;
      });
    },

    async removeGrantedFolder(folderPath: string): Promise<void> {
      await runOperation("folders", async () => {
        const updated = await transport.removeGrantedFolder(folderPath);
        setState((prev) => ({ ...prev, grantedFolders: updated }));
      });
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
          actions.probeProviders(),
          actions.refreshProviders(),
        ]);
        return saved;
      });
    },

    async removeByokCredential(providerId: ByokProviderId): Promise<void> {
      await runOperation(`byok:${providerId}`, async () => {
        await transport.deleteByokCredential(providerId);
        await Promise.allSettled([
          actions.refreshByokCredentials(),
          actions.probeProviders(),
          actions.refreshProviders(),
        ]);
      });
    },

    async inspectGitRepo(folderPath: string): Promise<GitRepoInspection> {
      return runOperation("git:inspectRepo", async () =>
        transport.threadRpc<GitRepoInspection>("git.inspectRepo", {
          folderPath,
        }),
      );
    },

    async updateThreadEnvironment(params: {
      readonly threadId: string;
      readonly capabilityProfile: CapabilityProfile;
      readonly environmentKind: EnvironmentKind;
      readonly environmentConfig?: Record<string, unknown>;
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
            ...(params.environmentConfig
              ? { environmentConfig: params.environmentConfig }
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
            next = {
              ...next,
              contextRailOpenByThread: {
                ...next.contextRailOpenByThread,
                [params.threadId]: codeEligible
                  ? true
                  : Boolean(next.contextRailOpenByThread[params.threadId]),
              },
              ...(!codeEligible
                ? {
                    gitStatusByThread: {
                      ...next.gitStatusByThread,
                      [params.threadId]: null,
                    },
                    gitDiffByThread: {
                      ...next.gitDiffByThread,
                      [params.threadId]: null,
                    },
                  }
                : {}),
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
    ): Promise<{ readonly status: GitStatusResult; readonly diff: GitDiffResult } | null> {
      if (!transport.isTauri()) return null;
      const thread = state.threadsById[threadId];
      if (!hasCodePanelCapability(thread)) {
        return null;
      }
      return runOperation(
        `git:thread:${threadId}`,
        async () => {
          const [status, diff] = await Promise.all([
            transport.threadRpc<GitStatusResult>("thread.gitStatus", {
              threadId,
            }),
            transport.threadRpc<GitDiffResult>("thread.gitDiff", {
              threadId,
              scope,
            }),
          ]);
          setState((prev) => ({
            ...prev,
            gitStatusByThread: {
              ...prev.gitStatusByThread,
              [threadId]: status,
            },
            gitDiffByThread: {
              ...prev.gitDiffByThread,
              [threadId]: diff,
            },
          }));
          return { status, diff };
        },
        { threadId },
      );
    },

    async stageThreadFiles(
      threadId: string,
      filePaths?: readonly string[],
      all?: boolean,
    ): Promise<void> {
      await runOperation(
        `git:thread:${threadId}`,
        async () => {
          await transport.threadRpc("thread.gitStage", {
            threadId,
            ...(filePaths ? { filePaths } : {}),
            ...(all !== undefined ? { all } : {}),
          });
          await actions.refreshThreadGit(threadId);
        },
        { threadId },
      );
    },

    async unstageThreadFiles(
      threadId: string,
      filePaths?: readonly string[],
      all?: boolean,
    ): Promise<void> {
      await runOperation(
        `git:thread:${threadId}`,
        async () => {
          await transport.threadRpc("thread.gitUnstage", {
            threadId,
            ...(filePaths ? { filePaths } : {}),
            ...(all !== undefined ? { all } : {}),
          });
          await actions.refreshThreadGit(threadId);
        },
        { threadId },
      );
    },

    async revertThreadFile(
      threadId: string,
      filePath: string,
      includeUntracked = false,
    ): Promise<void> {
      await runOperation(
        `git:thread:${threadId}`,
        async () => {
          await transport.threadRpc("thread.gitRevertFile", {
            threadId,
            filePath,
            includeUntracked,
          });
          await actions.refreshThreadGit(threadId);
        },
        { threadId },
      );
    },

    async inspectThreadWorktree(threadId: string): Promise<WorktreeInspection> {
      return runOperation(
        `git:worktree:${threadId}`,
        async () =>
          transport.threadRpc<WorktreeInspection>("thread.worktree.inspect", {
            threadId,
          }),
        { threadId },
      );
    },

    async removeThreadWorktree(
      threadId: string,
      force = false,
    ): Promise<void> {
      await runOperation(
        `git:worktree:${threadId}`,
        async () => {
          await transport.threadRpc("thread.worktree.remove", {
            threadId,
            force,
          });
          await actions.loadThread(threadId);
          setState((prev) => ({
            ...prev,
            gitStatusByThread: {
              ...prev.gitStatusByThread,
              [threadId]: null,
            },
            gitDiffByThread: {
              ...prev.gitDiffByThread,
              [threadId]: null,
            },
          }));
        },
        { threadId },
      );
    },

    async saveProviderOverrides(
      overrides: ProviderOverridesMap,
    ): Promise<ProviderOverridesMap> {
      return runOperation("providers:overrides", async () => {
        const saved = await transport.setProviderOverrides(overrides);
        setState((prev) => ({ ...prev, providerOverrides: saved }));
        await Promise.allSettled([
          actions.probeClis(),
          actions.refreshProviders(),
          actions.probeProviders(),
          actions.refreshProviderUsage("agy"),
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
