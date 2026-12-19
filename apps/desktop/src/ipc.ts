import type {
  ScheduledJob,
  ScheduledJobRun,
  WorkspaceApproval,
} from "@owneverything/contracts";
import type {
  ActiveTurnsPayload,
  ApprovalNotificationEvent,
  ApprovalWithWorkspace,
  ByokCredentialStatus,
  ByokProviderId,
  CapabilityProfile,
  CliProbeResult,
  ComposeDraftState,
  CreateAndSendInput,
  CreateAndSendResult,
  DesktopPrefsResponse,
  DriverCapabilities,
  EnvironmentKind,
  ExecutionPolicy,
  GitDiffResult,
  GitRepoInspection,
  GitStatusResult,
  InlineWebviewBounds,
  LocalApprovalMode,
  LocalModeStatus,
  MigrateLocalToCloudInput,
  MigrateLocalToCloudResponse,
  MigrationProgressEvent,
  NotificationClickedPayload,
  NotificationPrefs,
  OAuthPairingStartResult,
  OAuthPairingStateEvent,
  PairWorkspaceInput,
  PairedRunSummary,
  ProviderModelDiscoveryEntry,
  ProviderOverridesMap,
  ProviderUsageResult,
  RememberedComposerDefaults,
  RunUpdateEvent,
  ScheduledJobWithWorkspace,
  SendTurnResult,
  SetInlineWorkspaceViewInput,
  SidecarStatusEvent,
  StartOAuthPairingInput,
  ThreadAttachment,
  ThreadGetEventsResult,
  ThreadGetMessageBlobResult,
  ThreadGetMessagesResult,
  ThreadSearchHit,
  ThreadSnapshot,
  ThreadStreamEvent,
  ThreadSummary,
  ThreadViewState,
  TrayActionPayload,
  WorktreeInspection,
  WorkspaceRouteTarget,
  WorkspaceApprovalDecision,
  WorkspaceStreamEvent,
  WorkspaceSubscribeResult,
  WorkspaceSummary,
  WorkspaceSyncStateEvent,
} from "./types.ts";

interface TauriInternals {
  invoke: <T = unknown>(
    cmd: string,
    args?: Record<string, unknown>,
  ) => Promise<T>;
  transformCallback?: (
    callback: (payload: unknown) => void,
    once?: boolean,
  ) => number;
  unregisterCallback?: (id: number) => void;
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: TauriInternals;
  }
}

export type DesktopCommandName =
  | "desktop_list_workspaces"
  | "desktop_pair_workspace"
  | "desktop_unpair_workspace"
  | "desktop_open_workspace_window"
  | "desktop_set_inline_workspace_view"
  | "desktop_reload_inline_workspace_view"
  | "desktop_start_oauth_pairing"
  | "desktop_cancel_oauth_pairing"
  | "desktop_list_granted_folders"
  | "desktop_add_granted_folder"
  | "desktop_remove_granted_folder"
  | "desktop_probe_clis"
  | "desktop_list_approvals"
  | "desktop_resolve_approval"
  | "desktop_list_automations"
  | "desktop_list_runs"
  | "desktop_get_local_mode_status"
  | "desktop_start_local_mode"
  | "desktop_stop_local_mode"
  | "desktop_open_local_workspace_window"
  | "desktop_migrate_local_to_cloud"
  | "desktop_set_provider_overrides"
  | "desktop_open_external_url"
  | "desktop_thread_rpc"
  | "desktop_get_notification_prefs"
  | "desktop_set_notification_prefs"
  | "desktop_set_attention_badge"
  | "desktop_list_byok_credentials"
  | "desktop_set_byok_credential"
  | "desktop_delete_byok_credential";

export interface TauriChannelHandle {
  readonly id: number;
  serialize(): string;
  dispose(): void;
}

export function isTauriRuntime(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.__TAURI_INTERNALS__?.invoke === "function"
  );
}

function getInternals(): TauriInternals {
  if (!isTauriRuntime() || !window.__TAURI_INTERNALS__) {
    throw new Error(
      "Tauri desktop runtime is unavailable; launch via the OwnEverything Desktop app.",
    );
  }
  return window.__TAURI_INTERNALS__;
}

async function invokeDesktop<T>(
  command: DesktopCommandName,
  args?: Record<string, unknown>,
): Promise<T> {
  return getInternals().invoke<T>(command, args);
}

export const MAX_PENDING_FRAMES = 512;
export const FRAME_GAP_TIMEOUT_MS = 2_000;

export interface CreateTauriChannelOptions {
  readonly resetMeta?: Readonly<Record<string, unknown>>;
}

export interface ThreadRpcOptions {
  readonly onChannel?: (handle: TauriChannelHandle) => void;
  readonly resetMeta?: Readonly<Record<string, unknown>>;
}

/**
 * Lightweight Tauri v2 IPC Channel wrapper using `window.__TAURI_INTERNALS__.transformCallback`
 * without requiring `@tauri-apps/api`. Matches `tauri::ipc::Channel` (`__CHANNEL__:<id>`
 * and ordered `{ index, message, end }` envelopes).
 */
export function createTauriChannel<T>(
  onMessage: (payload: T) => void,
  options?: CreateTauriChannelOptions,
): TauriChannelHandle {
  const internals = getInternals();
  if (typeof internals.transformCallback !== "function") {
    throw new Error(
      "Tauri callback bridge unavailable; cannot open streaming Channel.",
    );
  }

  let nextIndex = 0;
  let disposed = false;
  let gapTimer: ReturnType<typeof setTimeout> | null = null;
  const pending = new Map<number, { message?: T; end?: boolean }>();

  const clearGapTimer = () => {
    if (gapTimer !== null) {
      clearTimeout(gapTimer);
      gapTimer = null;
    }
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    clearGapTimer();
    pending.clear();
    if (typeof internals.unregisterCallback === "function") {
      try {
        internals.unregisterCallback(callbackId);
      } catch {
        // Ignore teardown races when WebView is closing.
      }
    }
  };

  const emitGapResetAndDispose = () => {
    if (disposed) return;
    dispose();
    onMessage({
      type: "subscription_reset",
      reason: "channel_gap",
      ...(options?.resetMeta ?? {}),
    } as T);
  };

  const armGapTimer = () => {
    if (disposed || pending.size === 0 || gapTimer !== null) return;
    gapTimer = setTimeout(() => {
      gapTimer = null;
      if (!disposed && pending.size > 0) {
        emitGapResetAndDispose();
      }
    }, FRAME_GAP_TIMEOUT_MS);
  };

  const flush = () => {
    let advanced = false;
    while (!disposed) {
      const entry = pending.get(nextIndex);
      if (!entry) break;
      pending.delete(nextIndex);
      nextIndex += 1;
      advanced = true;
      if (entry.end) {
        dispose();
        break;
      }
      if ("message" in entry && entry.message !== undefined) {
        onMessage(entry.message);
      }
    }
    if (disposed) return;
    if (pending.size === 0) {
      clearGapTimer();
    } else if (advanced || gapTimer === null) {
      clearGapTimer();
      armGapTimer();
    }
  };

  const callbackId = internals.transformCallback((raw: unknown) => {
    if (disposed) return;
    if (
      raw &&
      typeof raw === "object" &&
      typeof (raw as { index?: unknown }).index === "number"
    ) {
      const frame = raw as { index: number; message?: T; end?: boolean };
      if (frame.index < nextIndex) {
        return;
      }
      if (!pending.has(frame.index) && pending.size >= MAX_PENDING_FRAMES) {
        emitGapResetAndDispose();
        return;
      }
      pending.set(frame.index, frame);
      flush();
      return;
    }
    onMessage(raw as T);
  }, false);

  return {
    id: callbackId,
    serialize() {
      return `__CHANNEL__:${callbackId}`;
    },
    dispose,
  };
}

export async function desktopThreadRpc<T, E = ThreadStreamEvent>(
  method: string,
  params: Record<string, unknown> = {},
  onEvent?: (ev: E) => void,
  options?: ThreadRpcOptions,
): Promise<T> {
  if (!onEvent) {
    return invokeDesktop<T>("desktop_thread_rpc", {
      method,
      params,
    });
  }

  const channel = createTauriChannel<E>(
    onEvent,
    options?.resetMeta ? { resetMeta: options.resetMeta } : undefined,
  );
  options?.onChannel?.(channel);
  try {
    return await invokeDesktop<T>("desktop_thread_rpc", {
      method,
      params,
      onEvent: channel.serialize(),
    });
  } catch (error) {
    channel.dispose();
    throw error;
  }
}

export function desktopOpenWorkspaceWindow(
  workspaceId: string,
  route?: WorkspaceRouteTarget,
): Promise<void> {
  return invokeDesktop<void>("desktop_open_workspace_window", {
    workspaceId,
    ...(route ? { route } : {}),
  });
}

export function desktopOpenLocalWorkspaceWindow(
  route?: WorkspaceRouteTarget,
): Promise<void> {
  return invokeDesktop<void>(
    "desktop_open_local_workspace_window",
    route ? { route } : undefined,
  );
}

export function desktopOpenExternalUrl(url: string): Promise<void> {
  return invokeDesktop<void>("desktop_open_external_url", { url });
}

export function desktopSetProviderOverrides(
  overrides: ProviderOverridesMap,
): Promise<ProviderOverridesMap> {
  return invokeDesktop<ProviderOverridesMap>("desktop_set_provider_overrides", {
    overrides,
  });
}

export const desktopIpc = {
  listWorkspaces(): Promise<WorkspaceSummary[]> {
    return invokeDesktop<WorkspaceSummary[]>("desktop_list_workspaces");
  },

  pairWorkspace(input: PairWorkspaceInput): Promise<WorkspaceSummary> {
    return invokeDesktop<WorkspaceSummary>("desktop_pair_workspace", { input });
  },

  unpairWorkspace(workspaceId: string): Promise<void> {
    return invokeDesktop<void>("desktop_unpair_workspace", { workspaceId });
  },

  openWorkspaceWindow(
    workspaceId: string,
    route?: WorkspaceRouteTarget,
  ): Promise<void> {
    return desktopOpenWorkspaceWindow(workspaceId, route);
  },

  setInlineWorkspaceView(input: SetInlineWorkspaceViewInput): Promise<void> {
    return invokeDesktop<void>("desktop_set_inline_workspace_view", { input });
  },

  reloadInlineWorkspaceView(workspaceId: string): Promise<void> {
    return invokeDesktop<void>("desktop_reload_inline_workspace_view", {
      workspaceId,
    });
  },

  startOAuthPairing(
    input: StartOAuthPairingInput,
  ): Promise<OAuthPairingStartResult> {
    return invokeDesktop<OAuthPairingStartResult>(
      "desktop_start_oauth_pairing",
      { input },
    );
  },

  cancelOAuthPairing(flowId?: string): Promise<boolean> {
    return invokeDesktop<boolean>("desktop_cancel_oauth_pairing", { flowId });
  },

  listGrantedFolders(): Promise<string[]> {
    return invokeDesktop<string[]>("desktop_list_granted_folders");
  },

  addGrantedFolder(folderPath: string): Promise<string[]> {
    return invokeDesktop<string[]>("desktop_add_granted_folder", {
      path: folderPath,
    });
  },

  removeGrantedFolder(folderPath: string): Promise<string[]> {
    return invokeDesktop<string[]>("desktop_remove_granted_folder", {
      path: folderPath,
    });
  },

  probeClis(): Promise<CliProbeResult[]> {
    return invokeDesktop<CliProbeResult[]>("desktop_probe_clis");
  },

  setProviderOverrides(
    overrides: ProviderOverridesMap,
  ): Promise<ProviderOverridesMap> {
    return desktopSetProviderOverrides(overrides);
  },

  openExternalUrl(url: string): Promise<void> {
    return desktopOpenExternalUrl(url);
  },

  threadRpc<T, E = ThreadStreamEvent>(
    method: string,
    params: Record<string, unknown> = {},
    onEvent?: (ev: E) => void,
    options?: ThreadRpcOptions,
  ): Promise<T> {
    return desktopThreadRpc<T, E>(method, params, onEvent, options);
  },

  workspaceSubscribe(
    params: {
      readonly workspaceConnectionId: string;
      readonly subscriptionId?: string;
    },
    onEvent: (ev: WorkspaceStreamEvent) => void,
    options?: ThreadRpcOptions,
  ): Promise<WorkspaceSubscribeResult> {
    return desktopThreadRpc<WorkspaceSubscribeResult, WorkspaceStreamEvent>(
      "workspace.subscribe",
      params,
      onEvent,
      {
        resetMeta: { workspaceConnectionId: params.workspaceConnectionId },
        ...options,
      },
    );
  },

  workspaceUnsubscribe(params: {
    readonly workspaceConnectionId: string;
    readonly subscriptionId?: string;
  }): Promise<{ readonly ok: true }> {
    return desktopThreadRpc<{ readonly ok: true }>(
      "workspace.unsubscribe",
      params,
    );
  },

  getThreadEvents(params: {
    readonly threadId: string;
    readonly afterSeq: number;
    readonly limit?: number;
  }): Promise<ThreadGetEventsResult> {
    return desktopThreadRpc<ThreadGetEventsResult>("thread.getEvents", params);
  },

  getThreadMessages(params: {
    readonly threadId: string;
    readonly beforeSeq: number;
    readonly limit?: number;
  }): Promise<ThreadGetMessagesResult> {
    return desktopThreadRpc<ThreadGetMessagesResult>(
      "thread.getMessages",
      params,
    );
  },

  getMessageBlob(params: {
    readonly threadId: string;
    readonly messageId: string;
    readonly field?: "text" | "reasoning";
    readonly offset?: number;
    readonly maxBytes?: number;
  }): Promise<ThreadGetMessageBlobResult> {
    return desktopThreadRpc<ThreadGetMessageBlobResult>(
      "thread.getMessageBlob",
      params,
    );
  },

  setViewState(params: {
    readonly threadId: string;
    readonly draftText?: string;
    readonly lastReadSeq?: number;
    readonly scrollOffset?: number;
    readonly contextRailOpen?: boolean;
  }): Promise<{ readonly viewState: ThreadViewState }> {
    return desktopThreadRpc<{ readonly viewState: ThreadViewState }>(
      "thread.setViewState",
      params,
    );
  },

  searchThreads(params: {
    readonly query: string;
    readonly workspaceConnectionId?: string;
    readonly includeArchived?: boolean;
    readonly limit?: number;
  }): Promise<{ readonly results: ThreadSearchHit[] }> {
    return desktopThreadRpc<{ readonly results: ThreadSearchHit[] }>(
      "thread.search",
      params,
    );
  },

  saveThreadAttachment(params: {
    readonly threadId: string;
    readonly name: string;
    readonly mimeType: string;
    readonly dataBase64: string;
  }): Promise<{ readonly attachment: ThreadAttachment }> {
    return desktopThreadRpc<{ readonly attachment: ThreadAttachment }>(
      "thread.attachment.save",
      params,
    );
  },

  deleteThreadAttachment(params: {
    readonly threadId: string;
    readonly attachmentId: string;
  }): Promise<{ readonly ok: true }> {
    return desktopThreadRpc<{ readonly ok: true }>(
      "thread.attachment.delete",
      params,
    );
  },

  createAndSendThread(params: CreateAndSendInput): Promise<CreateAndSendResult> {
    return desktopThreadRpc<CreateAndSendResult>(
      "thread.createAndSend",
      params as unknown as Record<string, unknown>,
    );
  },

  sendTurn(params: {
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
    return desktopThreadRpc<SendTurnResult>("thread.sendTurn", {
      threadId: params.threadId,
      text: params.text,
      ...(params.attachments !== undefined
        ? { attachments: params.attachments }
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
      ...(params.clientRequestId !== undefined
        ? { clientRequestId: params.clientRequestId }
        : {}),
    });
  },

  enqueueFollowUp(params: {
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
    return desktopThreadRpc<SendTurnResult>("thread.enqueueFollowUp", {
      threadId: params.threadId,
      text: params.text,
      ...(params.attachments !== undefined
        ? { attachments: params.attachments }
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
      ...(params.clientRequestId !== undefined
        ? { clientRequestId: params.clientRequestId }
        : {}),
    });
  },

  listProviderModels(params?: {
    readonly providerId?: string;
    readonly forceRefresh?: boolean;
  }): Promise<{
    readonly catalogs: Readonly<Record<string, ProviderModelDiscoveryEntry>>;
    readonly providers: readonly DriverCapabilities[];
  }> {
    return desktopThreadRpc<{
      readonly catalogs: Readonly<Record<string, ProviderModelDiscoveryEntry>>;
      readonly providers: readonly DriverCapabilities[];
    }>("provider.listModels", params ?? {});
  },

  getDraft(
    workspaceConnectionId: string,
  ): Promise<{ readonly draft: ComposeDraftState | null }> {
    return desktopThreadRpc<{ readonly draft: ComposeDraftState | null }>(
      "draft.get",
      { workspaceConnectionId },
    );
  },

  setDraft(params: {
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
  }): Promise<{ readonly draft: ComposeDraftState }> {
    return desktopThreadRpc<{ readonly draft: ComposeDraftState }>(
      "draft.set",
      params,
    );
  },

  saveDraftAttachment(params: {
    readonly workspaceConnectionId: string;
    readonly draftId: string;
    readonly name: string;
    readonly mimeType: string;
    readonly dataBase64: string;
  }): Promise<{ readonly draftId: string; readonly attachment: ThreadAttachment }> {
    return desktopThreadRpc<{
      readonly draftId: string;
      readonly attachment: ThreadAttachment;
    }>("draft.attachment.save", params);
  },

  deleteDraftAttachment(params: {
    readonly workspaceConnectionId: string;
    readonly draftId: string;
    readonly attachmentId: string;
  }): Promise<{ readonly ok: true }> {
    return desktopThreadRpc<{ readonly ok: true }>(
      "draft.attachment.delete",
      params,
    );
  },

  getComposerDefaults(
    workspaceConnectionId: string,
  ): Promise<{ readonly defaults: RememberedComposerDefaults }> {
    return desktopThreadRpc<{
      readonly defaults: RememberedComposerDefaults;
    }>("defaults.get", { workspaceConnectionId });
  },

  setComposerDefaults(params: {
    readonly workspaceConnectionId: string;
    readonly providerId?: string | null;
    readonly model?: string | null;
    readonly effort?: string | null;
    readonly environmentKind?: EnvironmentKind;
    readonly folderPath?: string | null;
    readonly preferWorktree?: boolean;
    readonly localApprovalMode?: LocalApprovalMode;
    readonly autoAcceptEditsOptIn?: boolean;
  }): Promise<{ readonly defaults: RememberedComposerDefaults }> {
    return desktopThreadRpc<{ readonly defaults: RememberedComposerDefaults }>(
      "defaults.set",
      params,
    );
  },

  getProviderUsage(
    providerId?: "agy" | "codex" | "claude",
  ): Promise<ProviderUsageResult> {
    return desktopThreadRpc<ProviderUsageResult>(
      "provider.usage",
      providerId ? { providerId } : {},
    );
  },

  triggerAutomation(params: {
    readonly workspaceId: string;
    readonly scheduleId: string;
  }): Promise<{ readonly run: ScheduledJobRun; readonly threadId: string | null }> {
    return desktopThreadRpc<{
      readonly run: ScheduledJobRun;
      readonly threadId: string | null;
    }>("automation.trigger", params);
  },

  pauseAutomation(params: {
    readonly workspaceId: string;
    readonly scheduleId: string;
    readonly expectedVersion: number;
    readonly reason?: string;
  }): Promise<{ readonly schedule: ScheduledJob }> {
    return desktopThreadRpc<{ readonly schedule: ScheduledJob }>(
      "automation.pause",
      params,
    );
  },

  resumeAutomation(params: {
    readonly workspaceId: string;
    readonly scheduleId: string;
    readonly expectedVersion: number;
  }): Promise<{ readonly schedule: ScheduledJob }> {
    return desktopThreadRpc<{ readonly schedule: ScheduledJob }>(
      "automation.resume",
      params,
    );
  },

  listAutomationRuns(params?: {
    readonly workspaceId?: string;
    readonly scheduleId?: string;
    readonly limit?: number;
  }): Promise<{ readonly runs: PairedRunSummary[] }> {
    return desktopThreadRpc<{ readonly runs: PairedRunSummary[] }>(
      "automation.runs",
      params ?? {},
    );
  },

  getNotificationPrefs(): Promise<DesktopPrefsResponse> {
    return invokeDesktop<DesktopPrefsResponse>("desktop_get_notification_prefs");
  },

  setNotificationPrefs(
    prefs: NotificationPrefs,
    keepRunningInTray?: boolean,
  ): Promise<DesktopPrefsResponse> {
    return invokeDesktop<DesktopPrefsResponse>(
      "desktop_set_notification_prefs",
      {
        prefs,
        ...(keepRunningInTray !== undefined ? { keepRunningInTray } : {}),
      },
    );
  },

  setAttentionBadge(count: number): Promise<void> {
    return invokeDesktop<void>("desktop_set_attention_badge", { count });
  },

  listByokCredentials(): Promise<ByokCredentialStatus[]> {
    return invokeDesktop<ByokCredentialStatus[]>("desktop_list_byok_credentials");
  },

  setByokCredential(
    providerId: ByokProviderId,
    apiKey: string,
  ): Promise<ByokCredentialStatus> {
    return invokeDesktop<ByokCredentialStatus>("desktop_set_byok_credential", {
      providerId,
      apiKey,
    });
  },

  deleteByokCredential(providerId: ByokProviderId): Promise<void> {
    return invokeDesktop<void>("desktop_delete_byok_credential", {
      providerId,
    });
  },

  inspectGitRepo(folderPath: string): Promise<GitRepoInspection> {
    return desktopThreadRpc<GitRepoInspection>("git.inspectRepo", {
      folderPath,
    });
  },

  threadGitStatus(threadId: string): Promise<GitStatusResult> {
    return desktopThreadRpc<GitStatusResult>("thread.gitStatus", { threadId });
  },

  threadGitDiff(params: {
    readonly threadId: string;
    readonly scope?: "all" | "staged" | "unstaged";
    readonly filePath?: string;
  }): Promise<GitDiffResult> {
    return desktopThreadRpc<GitDiffResult>("thread.gitDiff", params);
  },

  threadGitStage(params: {
    readonly threadId: string;
    readonly filePaths?: readonly string[];
    readonly all?: boolean;
  }): Promise<{ readonly staged: boolean }> {
    return desktopThreadRpc<{ readonly staged: boolean }>(
      "thread.gitStage",
      params,
    );
  },

  threadGitUnstage(params: {
    readonly threadId: string;
    readonly filePaths?: readonly string[];
    readonly all?: boolean;
  }): Promise<{ readonly unstaged: boolean }> {
    return desktopThreadRpc<{ readonly unstaged: boolean }>(
      "thread.gitUnstage",
      params,
    );
  },

  threadGitRevertFile(params: {
    readonly threadId: string;
    readonly filePath: string;
    readonly includeUntracked?: boolean;
  }): Promise<{ readonly reverted: boolean }> {
    return desktopThreadRpc<{ readonly reverted: boolean }>(
      "thread.gitRevertFile",
      params,
    );
  },

  inspectThreadWorktree(threadId: string): Promise<WorktreeInspection> {
    return desktopThreadRpc<WorktreeInspection>("thread.worktree.inspect", {
      threadId,
    });
  },

  removeThreadWorktree(params: {
    readonly threadId: string;
    readonly force?: boolean;
  }): Promise<{
    readonly inspection: WorktreeInspection;
    readonly thread: ThreadSummary;
  }> {
    return desktopThreadRpc<{
      readonly inspection: WorktreeInspection;
      readonly thread: ThreadSummary;
    }>("thread.worktree.remove", params);
  },

  updateThreadEnvironment(params: {
    readonly threadId: string;
    readonly capabilityProfile: CapabilityProfile;
    readonly environmentKind: EnvironmentKind;
    readonly localApprovalMode?: LocalApprovalMode;
    readonly environmentConfig?: Record<string, unknown>;
    readonly confirmEscalation?: boolean;
  }): Promise<{
    readonly thread: ThreadSummary;
    readonly snapshot?: ThreadSnapshot;
  }> {
    return desktopThreadRpc<{
      readonly thread: ThreadSummary;
      readonly snapshot?: ThreadSnapshot;
    }>("thread.updateEnvironment", params);
  },

  listApprovals(workspaceId?: string): Promise<ApprovalWithWorkspace[]> {
    return invokeDesktop<ApprovalWithWorkspace[]>("desktop_list_approvals", {
      ...(workspaceId ? { workspaceId } : {}),
    });
  },

  resolveApproval(params: {
    readonly workspaceId: string;
    readonly approvalId: string;
    readonly decision: WorkspaceApprovalDecision;
    readonly expectedVersion?: number;
    readonly note?: string;
  }): Promise<WorkspaceApproval> {
    return invokeDesktop<WorkspaceApproval>("desktop_resolve_approval", {
      input: params,
    });
  },

  listAutomations(workspaceId?: string): Promise<ScheduledJobWithWorkspace[]> {
    return invokeDesktop<ScheduledJobWithWorkspace[]>(
      "desktop_list_automations",
      {
        ...(workspaceId ? { workspaceId } : {}),
      },
    );
  },

  listRuns(workspaceId?: string): Promise<PairedRunSummary[]> {
    return invokeDesktop<PairedRunSummary[]>("desktop_list_runs", {
      ...(workspaceId ? { workspaceId } : {}),
    });
  },

  getLocalModeStatus(): Promise<LocalModeStatus> {
    return invokeDesktop<LocalModeStatus>("desktop_get_local_mode_status");
  },

  startLocalMode(preferredPort?: number): Promise<LocalModeStatus> {
    return invokeDesktop<LocalModeStatus>(
      "desktop_start_local_mode",
      preferredPort !== undefined ? { preferredPort } : undefined,
    );
  },

  stopLocalMode(): Promise<LocalModeStatus> {
    return invokeDesktop<LocalModeStatus>("desktop_stop_local_mode");
  },

  openLocalWorkspaceWindow(route?: WorkspaceRouteTarget): Promise<void> {
    return desktopOpenLocalWorkspaceWindow(route);
  },

  migrateLocalToCloud(
    input: MigrateLocalToCloudInput,
  ): Promise<MigrateLocalToCloudResponse> {
    return invokeDesktop<MigrateLocalToCloudResponse>(
      "desktop_migrate_local_to_cloud",
      { input },
    );
  },

  async pickDirectory(): Promise<string | null> {
    const internals = getInternals();
    const selected = await internals.invoke<string | string[] | null>(
      "plugin:dialog|open",
      {
        options: {
          directory: true,
          multiple: false,
          title: "Grant Local Working Folder",
        },
      },
    );
    if (typeof selected === "string") return selected;
    if (Array.isArray(selected) && typeof selected[0] === "string") {
      return selected[0];
    }
    return null;
  },

  async notifyApproval(event: ApprovalNotificationEvent): Promise<void> {
    if (!isTauriRuntime()) return;
    const internals = getInternals();
    try {
      let granted = await internals.invoke<boolean | null>(
        "plugin:notification|is_permission_granted",
      );
      if (granted === false) {
        const res = await internals.invoke<string>(
          "plugin:notification|request_permission",
        );
        granted = res === "granted";
      }
      if (granted === false) return;
      await internals.invoke("plugin:notification|notify", {
        options: {
          title: `Approval needed: ${event.workspaceName}`,
          body: event.stepTitle
            ? `${event.stepTitle} (${event.action})`
            : `${event.action} [${event.riskTier}]`,
        },
      });
    } catch {
      // Notification permissions may be denied by the OS.
    }
  },

  async listen<T>(
    eventName:
      | "desktop://approval-notification"
      | "desktop://run-update"
      | "desktop://sync-state"
      | "desktop://invalidation"
      | "desktop://migration-progress"
      | "desktop://sidecar-status"
      | "desktop://active-turns"
      | "desktop://notification-clicked"
      | "desktop://tray-action"
      | "desktop://oauth-pairing-state"
      | "desktop://workspace-apps"
      | "desktop://reload-workspace",
    handler: (payload: T) => void,
  ): Promise<() => void> {
    if (!isTauriRuntime()) return () => {};
    const internals = getInternals();
    if (typeof internals.transformCallback !== "function") {
      return () => {};
    }
    const callbackId = internals.transformCallback((raw: unknown) => {
      if (
        raw &&
        typeof raw === "object" &&
        Object.hasOwn(raw, "payload")
      ) {
        handler((raw as { payload: T }).payload);
      }
    });
    const eventId = await internals.invoke<number>("plugin:event|listen", {
      event: eventName,
      target: { kind: "Any" },
      handler: callbackId,
    });
    return () => {
      void internals
        .invoke("plugin:event|unlisten", {
          event: eventName,
          eventId,
        })
        .catch(() => {});
    };
  },
};

export type DesktopNotificationHandler = (
  payload: ApprovalNotificationEvent,
) => void;
export type DesktopRunUpdateHandler = (payload: RunUpdateEvent) => void;
export type DesktopSyncStateHandler = (payload: WorkspaceSyncStateEvent) => void;
export type DesktopMigrationProgressHandler = (
  payload: MigrationProgressEvent,
) => void;
export type DesktopSidecarStatusHandler = (payload: SidecarStatusEvent) => void;
export type DesktopActiveTurnsHandler = (payload: ActiveTurnsPayload) => void;
export type DesktopNotificationClickedHandler = (
  payload: NotificationClickedPayload,
) => void;
export type DesktopTrayActionHandler = (payload: TrayActionPayload) => void;
export type DesktopOAuthPairingStateHandler = (
  payload: OAuthPairingStateEvent,
) => void;
export type { InlineWebviewBounds };
