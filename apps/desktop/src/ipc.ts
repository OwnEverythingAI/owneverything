import type {
  ScheduledJob,
  ScheduledJobRun,
  WorkspaceApproval,
} from "@owneverything/contracts";
import type {
  ActiveTurnsPayload,
  ApprovalNotificationEvent,
  ApprovalWithWorkspace,
  AutomationScheduleCommandSource,
  ByokCredentialStatus,
  ByokProviderId,
  CapabilityProfile,
  CliProbeResult,
  ComposeDraftState,
  CreateAndSendInput,
  CreateAndSendResult,
  DesktopPrefsResponse,
  DesktopUpdateInstallResult,
  DesktopUpdateStatus,
  DraftEnvironmentSelection,
  DraftLinkedRecord,
  DriverCapabilities,
  EnvironmentKind,
  ExecutionPolicy,
  GitDiffResult,
  GitRepoInspection,
  GitStatusResult,
  InlineWebviewBounds,
  LegacyImportResult,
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
  ScheduleDeviceAuthEvaluation,
  ScheduledJobWithWorkspace,
  ScopedGrantedFolder,
  SecretStorageRecoveryResetResult,
  SendTurnResult,
  SetInlineWorkspaceViewInput,
  SidecarStatusEvent,
  StartOAuthPairingInput,
  ThreadAttachment,
  ThreadGetEventsResult,
  ThreadGetMessageBlobResult,
  ThreadGetMessagesResult,
  ThreadRpcContractMap,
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
  | "desktop_list_scoped_granted_folders"
  | "desktop_add_granted_folder"
  | "desktop_prepare_clone_folder"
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
  | "desktop_delete_byok_credential"
  | "desktop_import_legacy_keychain_secrets"
  | "desktop_reset_secret_storage_recovery"
  | "desktop_check_for_update"
  | "desktop_install_update";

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

export function formatIpcError(err: unknown, fallback: string): string {
  if (err instanceof Error) {
    const msg = err.message.trim();
    return msg.length > 0 ? msg : fallback;
  }
  if (typeof err === "string") {
    const msg = err.trim();
    return msg.length > 0 ? msg : fallback;
  }
  if (err && typeof err === "object" && "message" in err) {
    const rawMsg = (err as { message?: unknown }).message;
    if (typeof rawMsg === "string") {
      const msg = rawMsg.trim();
      if (msg.length > 0) return msg;
    }
  }
  return fallback;
}

function extractIpcErrorCode(message: string): string | undefined {
  const bracketed = /^\[([A-Z][A-Z0-9_]+)\]\s*/.exec(message);
  if (bracketed?.[1]) {
    return bracketed[1];
  }
  const prefixed = /^([A-Z][A-Z0-9_]+):\s+/.exec(message);
  if (prefixed?.[1]) {
    return prefixed[1];
  }
  return undefined;
}

function normalizeIpcError(
  err: unknown,
  fallback = "Desktop IPC command failed",
): Error & { code?: string } {
  if (err instanceof Error) {
    const typed = err as Error & { code?: string };
    if (
      (typeof typed.code !== "string" || !typed.code.trim()) &&
      Object.isExtensible(typed)
    ) {
      const extracted = extractIpcErrorCode(typed.message.trim());
      if (extracted) {
        typed.code = extracted;
      }
    }
    return typed;
  }

  const msg = formatIpcError(err, fallback);
  const wrapped = new Error(msg) as Error & { code?: string };
  let code: string | undefined;
  if (err && typeof err === "object" && "code" in err) {
    const rawCode = (err as { code?: unknown }).code;
    if (typeof rawCode === "string" && rawCode.trim()) {
      code = rawCode.trim();
    }
  }
  if (!code) {
    code = extractIpcErrorCode(msg);
  }
  if (code) {
    wrapped.code = code;
  }
  return wrapped;
}

async function invokeDesktop<T>(
  command: DesktopCommandName,
  args?: Record<string, unknown>,
): Promise<T> {
  try {
    return await getInternals().invoke<T>(command, args);
  } catch (err) {
    throw normalizeIpcError(err);
  }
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

  listGrantedFolders(workspaceId?: string, memberId?: string): Promise<string[]> {
    const args: Record<string, unknown> = {};
    if (workspaceId !== undefined) args["workspaceId"] = workspaceId;
    if (memberId !== undefined) args["memberId"] = memberId;
    return invokeDesktop<string[]>(
      "desktop_list_granted_folders",
      Object.keys(args).length > 0 ? args : undefined,
    );
  },

  listScopedGrantedFolders(): Promise<ScopedGrantedFolder[]> {
    return invokeDesktop<ScopedGrantedFolder[]>(
      "desktop_list_scoped_granted_folders",
    );
  },

  addGrantedFolder(
    folderPath: string,
    workspaceId?: string,
    memberId?: string,
  ): Promise<string[]> {
    return invokeDesktop<string[]>("desktop_add_granted_folder", {
      path: folderPath,
      ...(workspaceId !== undefined ? { workspaceId } : {}),
      ...(memberId !== undefined ? { memberId } : {}),
    });
  },

  prepareCloneFolder(
    parentDir: string,
    repoName: string,
    workspaceId?: string,
    memberId?: string,
  ): Promise<{ readonly targetDir: string; readonly grantedFolders: string[] }> {
    return invokeDesktop<{
      readonly targetDir: string;
      readonly grantedFolders: string[];
    }>("desktop_prepare_clone_folder", {
      parentDir,
      repoName,
      ...(workspaceId !== undefined ? { workspaceId } : {}),
      ...(memberId !== undefined ? { memberId } : {}),
    });
  },

  removeGrantedFolder(
    folderPath: string,
    workspaceId?: string,
    memberId?: string,
  ): Promise<string[]> {
    return invokeDesktop<string[]>("desktop_remove_granted_folder", {
      path: folderPath,
      ...(workspaceId !== undefined ? { workspaceId } : {}),
      ...(memberId !== undefined ? { memberId } : {}),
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
    readonly environmentSelection?: DraftEnvironmentSelection | null;
    readonly linkedRecords?: readonly DraftLinkedRecord[] | null;
    readonly fromProjectDefault?: boolean;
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
    readonly environmentSelection?: DraftEnvironmentSelection | null;
  }): Promise<{ readonly defaults: RememberedComposerDefaults }> {
    return desktopThreadRpc<{ readonly defaults: RememberedComposerDefaults }>(
      "defaults.set",
      params,
    );
  },

  listRepositories(
    params: ThreadRpcContractMap["repo.list"]["params"],
  ): Promise<ThreadRpcContractMap["repo.list"]["result"]> {
    return desktopThreadRpc<ThreadRpcContractMap["repo.list"]["result"]>(
      "repo.list",
      params,
    );
  },

  listEnvironments(
    params: ThreadRpcContractMap["env.list"]["params"],
  ): Promise<ThreadRpcContractMap["env.list"]["result"]> {
    return desktopThreadRpc<ThreadRpcContractMap["env.list"]["result"]>(
      "env.list",
      params,
    );
  },

  createEnvironment(
    params: ThreadRpcContractMap["env.create"]["params"],
  ): Promise<ThreadRpcContractMap["env.create"]["result"]> {
    return desktopThreadRpc<ThreadRpcContractMap["env.create"]["result"]>(
      "env.create",
      params,
    );
  },

  updateEnvironment(
    params: ThreadRpcContractMap["env.update"]["params"],
  ): Promise<ThreadRpcContractMap["env.update"]["result"]> {
    return desktopThreadRpc<ThreadRpcContractMap["env.update"]["result"]>(
      "env.update",
      params,
    );
  },

  archiveEnvironment(
    params: ThreadRpcContractMap["env.archive"]["params"],
  ): Promise<ThreadRpcContractMap["env.archive"]["result"]> {
    return desktopThreadRpc<ThreadRpcContractMap["env.archive"]["result"]>(
      "env.archive",
      params,
    );
  },

  listProjectDefaultEnvironments(
    params: ThreadRpcContractMap["env.projectDefault.list"]["params"],
  ): Promise<ThreadRpcContractMap["env.projectDefault.list"]["result"]> {
    return desktopThreadRpc<
      ThreadRpcContractMap["env.projectDefault.list"]["result"]
    >("env.projectDefault.list", params);
  },

  setProjectDefaultEnvironment(
    params: ThreadRpcContractMap["env.projectDefault.set"]["params"],
  ): Promise<ThreadRpcContractMap["env.projectDefault.set"]["result"]> {
    return desktopThreadRpc<
      ThreadRpcContractMap["env.projectDefault.set"]["result"]
    >("env.projectDefault.set", params);
  },

  listProjectDefaultDismissals(
    params: ThreadRpcContractMap["env.projectDefaultDismissal.list"]["params"],
  ): Promise<ThreadRpcContractMap["env.projectDefaultDismissal.list"]["result"]> {
    return desktopThreadRpc<
      ThreadRpcContractMap["env.projectDefaultDismissal.list"]["result"]
    >("env.projectDefaultDismissal.list", params);
  },

  setProjectDefaultDismissal(
    params: ThreadRpcContractMap["env.projectDefaultDismissal.set"]["params"],
  ): Promise<ThreadRpcContractMap["env.projectDefaultDismissal.set"]["result"]> {
    return desktopThreadRpc<
      ThreadRpcContractMap["env.projectDefaultDismissal.set"]["result"]
    >("env.projectDefaultDismissal.set", params);
  },

  registerLocalRepository(
    params: ThreadRpcContractMap["repo.registerLocal"]["params"],
  ): Promise<ThreadRpcContractMap["repo.registerLocal"]["result"]> {
    return desktopThreadRpc<
      ThreadRpcContractMap["repo.registerLocal"]["result"]
    >("repo.registerLocal", params);
  },

  updateRepository(
    params: ThreadRpcContractMap["repo.update"]["params"],
  ): Promise<ThreadRpcContractMap["repo.update"]["result"]> {
    return desktopThreadRpc<ThreadRpcContractMap["repo.update"]["result"]>(
      "repo.update",
      params,
    );
  },

  removeRepositoryCheckout(
    params: ThreadRpcContractMap["repo.removeCheckout"]["params"],
  ): Promise<ThreadRpcContractMap["repo.removeCheckout"]["result"]> {
    return desktopThreadRpc<
      ThreadRpcContractMap["repo.removeCheckout"]["result"]
    >("repo.removeCheckout", params);
  },

  ghProbe(): Promise<ThreadRpcContractMap["repo.ghProbe"]["result"]> {
    return desktopThreadRpc<ThreadRpcContractMap["repo.ghProbe"]["result"]>(
      "repo.ghProbe",
      {},
    );
  },

  ghList(
    params: ThreadRpcContractMap["repo.ghList"]["params"] = {},
  ): Promise<ThreadRpcContractMap["repo.ghList"]["result"]> {
    return desktopThreadRpc<ThreadRpcContractMap["repo.ghList"]["result"]>(
      "repo.ghList",
      params,
    );
  },

  ghClone(
    params: ThreadRpcContractMap["repo.ghClone"]["params"],
  ): Promise<ThreadRpcContractMap["repo.ghClone"]["result"]> {
    return desktopThreadRpc<ThreadRpcContractMap["repo.ghClone"]["result"]>(
      "repo.ghClone",
      params,
    );
  },

  spawnChildThread(
    params: ThreadRpcContractMap["thread.spawnChild"]["params"],
  ): Promise<ThreadRpcContractMap["thread.spawnChild"]["result"]> {
    return desktopThreadRpc<
      ThreadRpcContractMap["thread.spawnChild"]["result"]
    >("thread.spawnChild", params);
  },

  spawnChildBatch(
    params: ThreadRpcContractMap["thread.spawnBatch"]["params"],
  ): Promise<ThreadRpcContractMap["thread.spawnBatch"]["result"]> {
    return desktopThreadRpc<
      ThreadRpcContractMap["thread.spawnBatch"]["result"]
    >("thread.spawnBatch", params);
  },

  setThreadLead(
    params: ThreadRpcContractMap["thread.setLead"]["params"],
  ): Promise<ThreadRpcContractMap["thread.setLead"]["result"]> {
    return desktopThreadRpc<ThreadRpcContractMap["thread.setLead"]["result"]>(
      "thread.setLead",
      params,
    );
  },

  setThreadResolution(
    params: ThreadRpcContractMap["thread.setResolution"]["params"],
  ): Promise<ThreadRpcContractMap["thread.setResolution"]["result"]> {
    return desktopThreadRpc<
      ThreadRpcContractMap["thread.setResolution"]["result"]
    >("thread.setResolution", params);
  },

  listChildThreads(
    params: ThreadRpcContractMap["thread.listChildren"]["params"],
  ): Promise<ThreadRpcContractMap["thread.listChildren"]["result"]> {
    return desktopThreadRpc<
      ThreadRpcContractMap["thread.listChildren"]["result"]
    >("thread.listChildren", params);
  },

  attachThreadRecord(
    params: ThreadRpcContractMap["thread.attachRecord"]["params"],
  ): Promise<ThreadRpcContractMap["thread.attachRecord"]["result"]> {
    return desktopThreadRpc<
      ThreadRpcContractMap["thread.attachRecord"]["result"]
    >("thread.attachRecord", params);
  },

  getGitHubStatus(
    params: ThreadRpcContractMap["github.status"]["params"],
  ): Promise<ThreadRpcContractMap["github.status"]["result"]> {
    return desktopThreadRpc<ThreadRpcContractMap["github.status"]["result"]>(
      "github.status",
      params,
    );
  },

  startGitHubConnect(
    params: ThreadRpcContractMap["github.connectStart"]["params"],
  ): Promise<ThreadRpcContractMap["github.connectStart"]["result"]> {
    return desktopThreadRpc<
      ThreadRpcContractMap["github.connectStart"]["result"]
    >("github.connectStart", params);
  },

  selectGitHubRepos(
    params: ThreadRpcContractMap["github.selectRepos"]["params"],
  ): Promise<ThreadRpcContractMap["github.selectRepos"]["result"]> {
    return desktopThreadRpc<
      ThreadRpcContractMap["github.selectRepos"]["result"]
    >("github.selectRepos", params);
  },

  setGitHubSync(
    params: ThreadRpcContractMap["github.setSync"]["params"],
  ): Promise<ThreadRpcContractMap["github.setSync"]["result"]> {
    return desktopThreadRpc<ThreadRpcContractMap["github.setSync"]["result"]>(
      "github.setSync",
      params,
    );
  },

  disconnectGitHub(
    params: ThreadRpcContractMap["github.disconnect"]["params"],
  ): Promise<ThreadRpcContractMap["github.disconnect"]["result"]> {
    return desktopThreadRpc<
      ThreadRpcContractMap["github.disconnect"]["result"]
    >("github.disconnect", params);
  },

  syncThreadGitHubPr(
    params: ThreadRpcContractMap["github.syncThreadPr"]["params"],
  ): Promise<ThreadRpcContractMap["github.syncThreadPr"]["result"]> {
    return desktopThreadRpc<
      ThreadRpcContractMap["github.syncThreadPr"]["result"]
    >("github.syncThreadPr", params);
  },

  discoverGitHub(
    params: ThreadRpcContractMap["github.discover"]["params"],
  ): Promise<ThreadRpcContractMap["github.discover"]["result"]> {
    return desktopThreadRpc<ThreadRpcContractMap["github.discover"]["result"]>(
      "github.discover",
      params,
    );
  },

  retargetQueuedInput(
    params: ThreadRpcContractMap["thread.retargetQueuedInput"]["params"],
  ): Promise<ThreadRpcContractMap["thread.retargetQueuedInput"]["result"]> {
    return desktopThreadRpc<
      ThreadRpcContractMap["thread.retargetQueuedInput"]["result"]
    >("thread.retargetQueuedInput", params);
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

  inspectGitRepo(
    folderPath: string,
    workspaceConnectionId?: string,
  ): Promise<GitRepoInspection> {
    return desktopThreadRpc<GitRepoInspection>("git.inspectRepo", {
      folderPath,
      ...(workspaceConnectionId ? { workspaceConnectionId } : {}),
    });
  },

  threadGitStatus(
    threadId: string,
    options?: {
      readonly environmentRevisionId?: string;
      readonly rootId?: string;
      readonly repositoryId?: string;
    },
  ): Promise<GitStatusResult> {
    return desktopThreadRpc<GitStatusResult>("thread.gitStatus", {
      threadId,
      ...(options?.environmentRevisionId
        ? { environmentRevisionId: options.environmentRevisionId }
        : {}),
      ...(options?.rootId ? { rootId: options.rootId } : {}),
      ...(options?.repositoryId ? { repositoryId: options.repositoryId } : {}),
    });
  },

  threadGitDiff(params: {
    readonly threadId: string;
    readonly environmentRevisionId?: string;
    readonly rootId?: string;
    readonly repositoryId?: string;
    readonly scope?: "all" | "staged" | "unstaged";
    readonly filePath?: string;
  }): Promise<GitDiffResult> {
    return desktopThreadRpc<GitDiffResult>("thread.gitDiff", params);
  },

  threadGitStage(params: {
    readonly threadId: string;
    readonly environmentRevisionId?: string;
    readonly rootId?: string;
    readonly repositoryId?: string;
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
    readonly environmentRevisionId?: string;
    readonly rootId?: string;
    readonly repositoryId?: string;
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
    readonly environmentRevisionId?: string;
    readonly rootId?: string;
    readonly repositoryId?: string;
    readonly filePath: string;
    readonly includeUntracked?: boolean;
  }): Promise<{ readonly reverted: boolean }> {
    return desktopThreadRpc<{ readonly reverted: boolean }>(
      "thread.gitRevertFile",
      params,
    );
  },

  inspectThreadWorktree(
    threadId: string,
    options?: {
      readonly environmentRevisionId?: string;
      readonly bundleId?: string;
      readonly rootId?: string;
    },
  ): Promise<WorktreeInspection> {
    return desktopThreadRpc<WorktreeInspection>("thread.worktree.inspect", {
      threadId,
      ...(options?.environmentRevisionId
        ? { environmentRevisionId: options.environmentRevisionId }
        : {}),
      ...(options?.bundleId ? { bundleId: options.bundleId } : {}),
      ...(options?.rootId ? { rootId: options.rootId } : {}),
    });
  },

  removeThreadWorktree(params: {
    readonly threadId: string;
    readonly environmentRevisionId?: string;
    readonly bundleId?: string;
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
    readonly environmentSelection?: DraftEnvironmentSelection | null;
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

  evaluateDeviceGrants(params: {
    readonly workspaceId: string;
    readonly memberId?: string;
    readonly schedules: readonly (AutomationScheduleCommandSource & {
      readonly id: string;
      readonly version?: number | string | null;
    })[];
    readonly providerOverrides?: ProviderOverridesMap;
  }): Promise<{
    readonly evaluations: Readonly<Record<string, ScheduleDeviceAuthEvaluation>>;
  }> {
    return desktopThreadRpc<{
      readonly evaluations: Readonly<
        Record<string, ScheduleDeviceAuthEvaluation>
      >;
    }>("deviceGrant.evaluate", params);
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

  importLegacyKeychainSecrets(): Promise<LegacyImportResult> {
    return invokeDesktop<LegacyImportResult>(
      "desktop_import_legacy_keychain_secrets",
    );
  },

  resetSecretStorageRecovery(
    confirm: boolean,
  ): Promise<SecretStorageRecoveryResetResult> {
    return invokeDesktop<SecretStorageRecoveryResetResult>(
      "desktop_reset_secret_storage_recovery",
      { confirm },
    );
  },

  checkForUpdate(): Promise<DesktopUpdateStatus> {
    return invokeDesktop<DesktopUpdateStatus>("desktop_check_for_update");
  },

  installUpdate(): Promise<DesktopUpdateInstallResult> {
    return invokeDesktop<DesktopUpdateInstallResult>("desktop_install_update");
  },

  async pickDirectory(title = "Grant Local Working Folder"): Promise<string | null> {
    const internals = getInternals();
    const selected = await internals.invoke<string | string[] | null>(
      "plugin:dialog|open",
      {
        options: {
          directory: true,
          multiple: false,
          title,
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
      | "desktop://reload-workspace"
      | "desktop://start-thread-draft",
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
