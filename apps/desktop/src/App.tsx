import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { MoveToCloudModal } from "./MoveToCloudModal.tsx";
import {
  AppViewport,
  isLocalWorkspaceRunning,
} from "./components/AppViewport.tsx";
import { AutomationsView } from "./components/AutomationsView.tsx";
import { ContextRail } from "./components/ContextRail.tsx";
import { PairWorkspaceModal } from "./components/PairWorkspaceModal.tsx";
import { CockpitIcon, Rail } from "./components/Rail.tsx";
import { SearchPalette } from "./components/SearchPalette.tsx";
import { SettingsView } from "./components/SettingsView.tsx";
import {
  Sidebar,
  buildWorkspaceOptions,
  isHiddenLegacyEmptyThread,
} from "./components/Sidebar.tsx";
import { ThreadCanvas } from "./components/ThreadCanvas.tsx";
import { desktopIpc, isTauriRuntime } from "./ipc.ts";
import {
  cockpitStore,
  draftOptimisticKey,
  getTotalAttentionCount,
  requiresDirectHumanConfirmation,
} from "./store/cockpitStore.ts";
import {
  formatApprovalStatusLabel,
  formatVetoCountdown,
  isPendingApprovalStatus,
  isPendingVetoStatus,
  type ActiveTurnsPayload,
  type ApprovalNotificationEvent,
  type ApprovalWithWorkspace,
  type InlineView,
  type InlineWebviewBounds,
  type MigrateLocalToCloudResponse,
  type NotificationClickedPayload,
  type OAuthFlowState,
  type OAuthPairingStateEvent,
  type OperationState,
  type PendingAppRoute,
  type RunUpdateEvent,
  type SetInlineWorkspaceViewInput,
  type SidecarStatusEvent,
  type ThreadSummary,
  type TrayActionPayload,
  type WorkspaceApprovalDecision,
  type WorkspaceEnabledAppsEvent,
  type WorkspaceRouteTarget,
  type WorkspaceSyncStateEvent,
} from "./types.ts";

export function computeInlineWebviewSyncInput(params: {
  readonly activeInlineView: InlineView;
  readonly activeWorkspaceId: string;
  readonly overlayActive: boolean;
  readonly oauthFlow: OAuthFlowState | null;
  readonly localRunning: boolean;
  readonly pendingAppRoute: PendingAppRoute | null;
  readonly appBounds: InlineWebviewBounds | null;
}): {
  readonly input: SetInlineWorkspaceViewInput | null;
  readonly consumePendingRoute: boolean;
} {
  if (
    params.activeInlineView !== "app" ||
    params.overlayActive ||
    params.oauthFlow !== null ||
    (params.activeWorkspaceId === "local" && !params.localRunning)
  ) {
    return { input: { visible: false }, consumePendingRoute: false };
  }

  if (
    !params.appBounds ||
    params.appBounds.width < 1 ||
    params.appBounds.height < 1
  ) {
    return { input: null, consumePendingRoute: false };
  }

  const matchesPending =
    params.pendingAppRoute !== null &&
    params.pendingAppRoute.workspaceId === params.activeWorkspaceId;
  const route = matchesPending ? params.pendingAppRoute?.route : undefined;

  return {
    input: {
      visible: true,
      workspaceId: params.activeWorkspaceId,
      ...(route ? { route } : {}),
      bounds: params.appBounds,
    },
    consumePendingRoute: matchesPending,
  };
}

export interface LastInlineSyncState {
  readonly visible: boolean;
  readonly workspaceId?: string;
  readonly bounds?: InlineWebviewBounds;
}

export interface WorkspaceInvalidationHint {
  readonly module?: string;
  readonly entity?: string;
}

export function isWorkspaceAppsInvalidationHint(
  hint: WorkspaceInvalidationHint | null | undefined,
): boolean {
  if (!hint) return false;
  return (
    hint.module === "workspace" ||
    hint.module === "catalog" ||
    hint.entity === "app" ||
    hint.entity === "custom_module" ||
    hint.entity === "workspace"
  );
}

export function shouldSkipRedundantInlineSync(
  prev: LastInlineSyncState | null,
  next: SetInlineWorkspaceViewInput,
): boolean {
  if (!prev) return false;
  if (next.route) return false;
  if (prev.visible !== next.visible) return false;
  if (!next.visible) return true;
  if (prev.workspaceId !== next.workspaceId) return false;
  if (!prev.bounds || !next.bounds) return prev.bounds === next.bounds;
  return (
    prev.bounds.x === next.bounds.x &&
    prev.bounds.y === next.bounds.y &&
    prev.bounds.width === next.bounds.width &&
    prev.bounds.height === next.bounds.height
  );
}

export function App() {
  const inTauri = isTauriRuntime();
  const state = useSyncExternalStore(
    cockpitStore.subscribe,
    cockpitStore.getSnapshot,
  );

  const [subNavIndex, setSubNavIndex] = useState(0);
  const [workspaceMenuOpen, setWorkspaceMenuOpen] = useState(false);
  const [showPairModal, setShowPairModal] = useState(false);
  const [pairModalMode, setPairModalMode] = useState<"oauth" | "advanced">(
    "oauth",
  );
  const [pairInitialUrl, setPairInitialUrl] = useState("");
  const [pairInitialName, setPairInitialName] = useState("");
  const [showMoveToCloud, setShowMoveToCloud] = useState(false);
  const [showSearch, setShowSearch] = useState(false);
  const [appBounds, setAppBounds] = useState<InlineWebviewBounds | null>(null);
  const [inlineViewError, setInlineViewError] = useState<string | null>(null);
  const [inlineRetryNonce, setInlineRetryNonce] = useState(0);
  const lastInlineSyncRef = useRef<LastInlineSyncState | null>(null);
  const reloadShortcutAllowedRef = useRef(false);

  useEffect(() => {
    void cockpitStore.initialize();
  }, []);

  useEffect(() => {
    if (!inTauri) return;
    let active = true;
    const unlisteners: Array<() => void> = [];

    void Promise.all([
      desktopIpc.listen<ApprovalNotificationEvent>(
        "desktop://approval-notification",
        (payload) => {
          if (!active) return;
          const activeWs = cockpitStore.getSnapshot().activeWorkspaceId;
          if (payload?.workspaceId) {
            void cockpitStore.refreshWorkspaceApprovals(payload.workspaceId);
          }
          if (!payload?.workspaceId || payload.workspaceId === activeWs) {
            void cockpitStore.refreshOperationalLists(activeWs ?? undefined);
          }
        },
      ),
      desktopIpc.listen<RunUpdateEvent>("desktop://run-update", () => {
        if (!active) return;
        void cockpitStore.refreshOperationalLists(
          cockpitStore.getSnapshot().activeWorkspaceId ?? undefined,
        );
      }),
      desktopIpc.listen<WorkspaceSyncStateEvent>(
        "desktop://sync-state",
        (payload) => {
          if (!active) return;
          cockpitStore.applySyncStateEvent(payload);
        },
      ),
      desktopIpc.listen<
        | {
            readonly workspaceId?: string;
            readonly hint?: WorkspaceInvalidationHint;
          }
        | undefined
      >("desktop://invalidation", (payload) => {
        if (!active) return;
        const activeWs = cockpitStore.getSnapshot().activeWorkspaceId;
        const targetWs = payload?.workspaceId ?? activeWs;
        if (targetWs && isWorkspaceAppsInvalidationHint(payload?.hint)) {
          cockpitStore.scheduleRefreshWorkspaceEnabledApps(targetWs);
        }
        if (payload?.workspaceId && payload.workspaceId !== activeWs) {
          void cockpitStore.refreshWorkspaceApprovals(payload.workspaceId);
          return;
        }
        void cockpitStore.refreshOperationalLists(activeWs ?? undefined);
      }),
      desktopIpc.listen<SidecarStatusEvent>(
        "desktop://sidecar-status",
        (payload) => {
          if (!active) return;
          cockpitStore.setSidecarStatus(payload);
          if (payload.status === "ready") {
            void cockpitStore.initialize();
          }
        },
      ),
      desktopIpc.listen<ActiveTurnsPayload>(
        "desktop://active-turns",
        (payload) => {
          if (!active) return;
          cockpitStore.setActiveTurns(payload);
        },
      ),
      desktopIpc.listen<NotificationClickedPayload>(
        "desktop://notification-clicked",
        (payload) => {
          if (!active) return;
          void cockpitStore.handleNotificationClicked(payload);
        },
      ),
      desktopIpc.listen<TrayActionPayload>(
        "desktop://tray-action",
        (payload) => {
          if (!active) return;
          void cockpitStore.handleTrayAction(payload);
        },
      ),
      desktopIpc.listen<OAuthPairingStateEvent>(
        "desktop://oauth-pairing-state",
        (payload) => {
          if (!active) return;
          void cockpitStore.applyOAuthPairingState(payload);
        },
      ),
      desktopIpc.listen<WorkspaceEnabledAppsEvent>(
        "desktop://workspace-apps",
        (payload) => {
          if (!active) return;
          cockpitStore.applyWorkspaceAppsEvent(payload);
        },
      ),
      desktopIpc.listen("desktop://reload-workspace", () => {
        if (!active || !reloadShortcutAllowedRef.current) return;
        void cockpitStore.reloadActiveWorkspaceView().catch(() => {});
      }),
    ]).then((fns) => {
      if (!active) {
        for (const fn of fns) fn();
      } else {
        unlisteners.push(...fns);
      }
    });

    return () => {
      active = false;
      for (const fn of unlisteners) fn();
    };
  }, [inTauri]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setShowSearch((prev) => {
          if (prev) {
            cockpitStore.clearSearch();
          }
          return !prev;
        });
      } else if (
        inTauri &&
        (e.metaKey || e.ctrlKey) &&
        !e.shiftKey &&
        !e.altKey &&
        e.key.toLowerCase() === "r"
      ) {
        if (reloadShortcutAllowedRef.current) {
          e.preventDefault();
          void cockpitStore.reloadActiveWorkspaceView().catch(() => {});
        }
      }
    };
    const onBeforeUnload = () => {
      cockpitStore.flushPendingViewState();
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("beforeunload", onBeforeUnload);
    };
  }, []);

  const workspaceOptions = useMemo(
    () =>
      buildWorkspaceOptions(
        state.workspacesById,
        state.connectionsById,
        state.workspaceOrder,
        state.localStatus,
      ),
    [
      state.workspacesById,
      state.connectionsById,
      state.workspaceOrder,
      state.localStatus,
    ],
  );

  const activeWorkspaceId =
    state.activeWorkspaceId ?? workspaceOptions[0]?.id ?? "local";
  const activeWorkspaceOption =
    workspaceOptions.find((w) => w.id === activeWorkspaceId) ??
    workspaceOptions[0] ?? {
      id: "local",
      name: "Local Mode",
      subLabel: "PG17",
    };

  const activeThreads: ThreadSummary[] = useMemo(() => {
    const ids = state.threadIdsByWorkspace[activeWorkspaceId] ?? [];
    return ids
      .map((id) => state.threadsById[id])
      .filter((t): t is ThreadSummary => Boolean(t && !t.archivedAt));
  }, [state.threadIdsByWorkspace, state.threadsById, activeWorkspaceId]);

  const visibleActiveThreads = useMemo(
    () =>
      activeThreads.filter(
        (t) =>
          !isHiddenLegacyEmptyThread(t, {
            hasStagedAttachments:
              (state.stagedAttachmentsByThread[t.id]?.length ?? 0) > 0,
            hasDraftText: Boolean(
              state.viewStateByThread[t.id]?.draftText?.trim(),
            ),
          }),
      ),
    [activeThreads, state.stagedAttachmentsByThread, state.viewStateByThread],
  );

  const composeMode =
    state.composeModeByWorkspace[activeWorkspaceId] ?? "thread";
  const candidateActiveId =
    state.activeThreadIdByWorkspace[activeWorkspaceId] ?? null;
  const candidateActiveThread = candidateActiveId
    ? (state.threadsById[candidateActiveId] ?? null)
    : null;
  const candidateHidden =
    candidateActiveThread !== null &&
    isHiddenLegacyEmptyThread(candidateActiveThread, {
      hasStagedAttachments:
        (state.stagedAttachmentsByThread[candidateActiveThread.id]?.length ??
          0) > 0,
      hasDraftText: Boolean(
        state.viewStateByThread[candidateActiveThread.id]?.draftText?.trim(),
      ),
    });
  const activeThreadId =
    composeMode === "draft"
      ? null
      : candidateActiveId && !candidateHidden
        ? candidateActiveId
        : (visibleActiveThreads[0]?.id ?? null);
  const activeThread = activeThreadId
    ? (state.threadsById[activeThreadId] ?? null)
    : null;

  const providers = useMemo(
    () =>
      state.providerOrder
        .map((id) => state.providersById[id])
        .filter((p): p is NonNullable<typeof p> => Boolean(p)),
    [state.providerOrder, state.providersById],
  );

  const workspacesList = useMemo(
    () => Object.values(state.workspacesById),
    [state.workspacesById],
  );

  const totalAttentionCount = useMemo(
    () =>
      getTotalAttentionCount({
        threadsById: state.threadsById,
        interactionsByThread: state.interactionsByThread,
        approvalsByWorkspaceId: state.approvalsByWorkspaceId,
        approvals: state.approvals,
      }),
    [
      state.threadsById,
      state.interactionsByThread,
      state.approvalsByWorkspaceId,
      state.approvals,
    ],
  );

  useEffect(() => {
    if (!inTauri) return;
    void cockpitStore.syncAttentionBadge(totalAttentionCount);
  }, [inTauri, totalAttentionCount]);

  const handleRefreshGit = useCallback(() => {
    if (activeThreadId) {
      void cockpitStore.refreshThreadGit(activeThreadId);
    }
  }, [activeThreadId]);

  const pendingApprovalsCount = useMemo(() => {
    const threadPending = activeThreads.reduce(
      (sum, t) => sum + (t.pendingInteractionCount ?? 0),
      0,
    );
    const activeApprovalsCount = state.approvals.filter((a) =>
      isPendingApprovalStatus(a.approval.status),
    ).length;
    return activeApprovalsCount + threadPending;
  }, [state.approvals, activeThreads]);

  const localRunning = isLocalWorkspaceRunning(state.localStatus);
  const overlayActive =
    showPairModal || showMoveToCloud || showSearch || workspaceMenuOpen;
  reloadShortcutAllowedRef.current =
    inTauri &&
    state.activeInlineView === "app" &&
    !overlayActive &&
    state.oauthFlow === null;
  const activeAppRoute: WorkspaceRouteTarget | null =
    state.pendingAppRoute?.workspaceId === activeWorkspaceId
      ? (state.pendingAppRoute.route ?? null)
      : (state.activeAppRouteByWorkspace[activeWorkspaceId] ?? null);
  const activeWorkspaceBaseUrl =
    state.workspacesById[activeWorkspaceId]?.baseUrl ??
    state.connectionsById[activeWorkspaceId]?.baseUrl ??
    null;

  useEffect(() => {
    if (!inTauri || state.activeInlineView !== "approvals") return;
    void cockpitStore.refreshOperationalLists(activeWorkspaceId);
  }, [inTauri, state.activeInlineView, activeWorkspaceId]);

  useEffect(() => {
    if (state.activeInlineView !== "app") {
      setInlineViewError(null);
    }
  }, [state.activeInlineView, activeWorkspaceId]);

  useEffect(() => {
    if (!inTauri) return;
    const { input, consumePendingRoute } = computeInlineWebviewSyncInput({
      activeInlineView: state.activeInlineView,
      activeWorkspaceId,
      overlayActive,
      oauthFlow: state.oauthFlow,
      localRunning,
      pendingAppRoute: state.pendingAppRoute,
      appBounds,
    });
    if (!input) return;
    if (consumePendingRoute) {
      cockpitStore.clearPendingAppRoute();
    }
    if (shouldSkipRedundantInlineSync(lastInlineSyncRef.current, input)) {
      return;
    }
    setInlineViewError(null);
    lastInlineSyncRef.current = {
      visible: input.visible,
      ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
      ...(input.bounds ? { bounds: input.bounds } : {}),
    };
    void cockpitStore.setInlineWorkspaceView(input).catch((err) => {
      lastInlineSyncRef.current = null;
      if (input.visible) {
        const msg =
          err instanceof Error ? err.message : "Failed to display workspace app";
        setInlineViewError(msg);
        cockpitStore.showToast(msg);
      }
    });
  }, [
    inTauri,
    state.activeInlineView,
    activeWorkspaceId,
    overlayActive,
    state.oauthFlow,
    localRunning,
    state.pendingAppRoute,
    appBounds,
    inlineRetryNonce,
  ]);

  const openPairModal = useCallback(
    (
      mode: "oauth" | "advanced" = "oauth",
      initialUrl = "",
      initialName = "",
    ) => {
      setWorkspaceMenuOpen(false);
      setPairModalMode(mode);
      setPairInitialUrl(initialUrl);
      setPairInitialName(initialName);
      setShowPairModal(true);
    },
    [],
  );

  const handleLaunchOAuth = useCallback((bounds?: InlineWebviewBounds) => {
    void cockpitStore.launchOAuthPairing(bounds);
  }, []);

  const handleOpenOAuthInBrowser = useCallback((url: string) => {
    void cockpitStore.openExternalUrl(url).catch((err) => {
      cockpitStore.showToast(
        err instanceof Error ? err.message : "Could not open browser",
      );
    });
  }, []);

  const handleCancelOAuth = useCallback(() => {
    void cockpitStore.cancelOAuthPairing();
  }, []);

  const handleRetryOAuth = useCallback((baseUrl: string, name?: string) => {
    cockpitStore.beginOAuthPairing(baseUrl, name);
  }, []);

  const handlePasteTokenManually = useCallback(
    (baseUrl: string, name?: string) => {
      void cockpitStore.cancelOAuthPairing();
      openPairModal("advanced", baseUrl, name ?? "");
    },
    [openPairModal],
  );

  async function handleMigrationCompleted(result: MigrateLocalToCloudResponse) {
    await cockpitStore.refreshConnections();
    await cockpitStore.selectWorkspace(result.workspaceId);
    cockpitStore.setInlineView("threads");
    cockpitStore.showToast(`Migrated workspace to ${result.workspaceUrl}`);
  }

  const pairBusy = state.operationsByKey["pair"]?.busy ?? false;
  const refreshingConnections =
    state.operationsByKey["refresh:connections"]?.busy ?? false;

  return (
    <div
      className={`win ${state.activeInlineView === "app" ? "app-active" : ""}`}
    >
      <div className="left">
        <div className="lbody">
          <Rail
            activeInlineView={state.activeInlineView}
            activeAppModule={
              state.activeAppModuleByWorkspace[activeWorkspaceId] ?? "home"
            }
            enabledApps={state.enabledAppsByWorkspace[activeWorkspaceId] ?? null}
            customModules={
              state.customModulesByWorkspace[activeWorkspaceId] ?? []
            }
            pendingApprovalsCount={pendingApprovalsCount}
            workspaces={workspaceOptions}
            activeWorkspaceId={activeWorkspaceId}
            workspaceMenuOpen={workspaceMenuOpen}
            refreshingConnections={refreshingConnections}
            onToggleWorkspaceMenu={() => setWorkspaceMenuOpen((prev) => !prev)}
            onCloseWorkspaceMenu={() => setWorkspaceMenuOpen(false)}
            onSelectWorkspace={(wsId) => void cockpitStore.selectWorkspace(wsId)}
            onRefreshConnections={() =>
              void cockpitStore.forceRefreshConnections()
            }
            onOpenPairModal={() => openPairModal("oauth")}
            onSelectInlineView={(view) => {
              setSubNavIndex(0);
              cockpitStore.setInlineView(view);
            }}
            onSelectAppModule={(mod) => {
              setSubNavIndex(0);
              cockpitStore.selectAppModule(mod);
            }}
          />
          {state.activeInlineView !== "app" && (
            <Sidebar
              activeInlineView={state.activeInlineView}
              workspaces={workspaceOptions}
              activeWorkspaceId={activeWorkspaceId}
              localStatus={state.localStatus}
              threads={activeThreads}
              activeThreadId={activeThreadId}
              stagedAttachmentsByThread={state.stagedAttachmentsByThread}
              viewStateByThread={state.viewStateByThread}
              activeTurnsCount={state.activeTurnsCount}
              keepAwakeActive={state.keepAwakeActive}
              onOpenSearch={() => setShowSearch(true)}
              onCreateThread={() => {
                void cockpitStore.startNewThreadDraft(activeWorkspaceId);
              }}
              onSelectThread={(threadId) =>
                void cockpitStore.selectThread(threadId)
              }
              onArchiveThread={(threadId) =>
                void cockpitStore.archiveThread(threadId, true)
              }
              subNavIndex={subNavIndex}
              onSelectSubNav={setSubNavIndex}
              onSelectInlineView={(view) => {
                setSubNavIndex(0);
                cockpitStore.setInlineView(view);
              }}
            />
          )}
        </div>
      </div>

      {state.activeInlineView === "threads" ? (
        <>
          <ThreadCanvas
            workspaceName={activeWorkspaceOption.name}
            workspaceId={activeWorkspaceId}
            composeMode={composeMode}
            thread={activeThread}
            draftComposer={
              state.draftComposerByWorkspace[activeWorkspaceId] ?? null
            }
            rememberedDefaults={
              state.defaultsByWorkspace[activeWorkspaceId] ?? null
            }
            draftEscalationConfirmedById={state.draftEscalationConfirmedById}
            optimisticSends={
              activeThread
                ? (state.optimisticSendsByThread[activeThread.id] ?? [])
                : (state.optimisticSendsByThread[
                    draftOptimisticKey(activeWorkspaceId)
                  ] ?? [])
            }
            messages={
              activeThread
                ? (state.messagesByThread[activeThread.id] ?? [])
                : []
            }
            turns={
              activeThread ? (state.turnsByThread[activeThread.id] ?? []) : []
            }
            streamingDelta={
              activeThread
                ? (state.streamingDeltaByThread[activeThread.id] ?? null)
                : null
            }
            interactions={
              activeThread
                ? (state.interactionsByThread[activeThread.id] ?? [])
                : []
            }
            queuedInputs={
              activeThread
                ? (state.queuedInputsByThread[activeThread.id] ?? [])
                : []
            }
            records={
              activeThread
                ? (state.recordsByThread[activeThread.id] ?? [])
                : []
            }
            toolExecutions={
              activeThread
                ? (state.toolExecutionsByThread[activeThread.id] ?? [])
                : []
            }
            toolCalls={
              activeThread
                ? (state.toolCallsByThread[activeThread.id] ?? [])
                : []
            }
            hasMoreMessages={
              activeThread
                ? Boolean(state.hasMoreMessagesByThread[activeThread.id])
                : false
            }
            loadingOlderMessages={
              activeThread
                ? (state.operationsByKey[`thread:older:${activeThread.id}`]
                    ?.busy ?? false)
                : false
            }
            rateLimitState={
              activeThread
                ? (state.rateLimitByThread[activeThread.id] ?? null)
                : null
            }
            principalMismatchError={
              activeThread
                ? (state.principalMismatchByThread[activeThread.id] ?? null)
                : null
            }
            draftText={
              activeThread
                ? (state.viewStateByThread[activeThread.id]?.draftText ?? "")
                : ""
            }
            scrollOffset={
              activeThread
                ? (state.viewStateByThread[activeThread.id]?.scrollOffset ?? 0)
                : 0
            }
            snapshotLoaded={
              activeThread
                ? Boolean(state.snapshotLoadedByThread[activeThread.id])
                : false
            }
            unreadCutoffSeq={
              activeThread
                ? (state.unreadCutoffSeqByThread[activeThread.id] ?? null)
                : null
            }
            stagedAttachments={
              activeThread
                ? (state.stagedAttachmentsByThread[activeThread.id] ?? [])
                : []
            }
            contextRailOpen={
              activeThread
                ? Boolean(state.contextRailOpenByThread[activeThread.id])
                : false
            }
            providers={providers}
            providerHealthById={state.providerHealthById}
            providerCatalogs={state.providerCatalogs}
            composerSelection={
              activeThread
                ? (state.composerSelectionByThreadId[activeThread.id] ?? null)
                : null
            }
            onSetComposerSelection={(patch) => {
              if (!activeThread) return;
              cockpitStore.setThreadComposerSelection(activeThread.id, patch);
            }}
            grantedFolders={state.grantedFolders}
            operationsByKey={state.operationsByKey}
            onToggleContextRail={() => {
              if (!activeThread) return;
              cockpitStore.setContextRailOpen(
                activeThread.id,
                !state.contextRailOpenByThread[activeThread.id],
              );
            }}
            onCreateThread={async (opts) => {
              const providerId = opts?.providerId ?? providers[0]?.id;
              const created = await cockpitStore.createThread({
                workspaceConnectionId: activeWorkspaceId,
                ...(providerId ? { providerId } : {}),
                ...(opts?.model ? { model: opts.model } : {}),
                ...(opts?.capabilityProfile
                  ? { capabilityProfile: opts.capabilityProfile }
                  : {}),
                ...(opts?.environmentKind
                  ? { environmentKind: opts.environmentKind }
                  : {}),
                ...(opts?.environmentConfig
                  ? { environmentConfig: opts.environmentConfig }
                  : {}),
              });
              if (opts?.initialText) {
                await cockpitStore.sendTurn({
                  threadId: created.id,
                  text: opts.initialText,
                  ...(opts.providerId ? { providerId: opts.providerId } : {}),
                  ...(opts.model ? { model: opts.model } : {}),
                  ...(opts.attachments ? { attachments: opts.attachments } : {}),
                });
              }
            }}
            onCreateAndSend={async (input) => {
              await cockpitStore.createAndSend({
                workspaceConnectionId: activeWorkspaceId,
                ...input,
              });
            }}
            onUpdateDraftComposer={(patch) => {
              cockpitStore.updateDraftComposer(activeWorkspaceId, patch);
            }}
            onConfirmDraftEscalation={(draftId) => {
              cockpitStore.confirmDraftEscalation(draftId, true);
            }}
            onUpdateRememberedDefaults={(patch) =>
              cockpitStore.updateRememberedDefaults(activeWorkspaceId, patch)
            }
            onRetryOptimisticSend={async (clientRequestId) => {
              const key = activeThread
                ? activeThread.id
                : draftOptimisticKey(activeWorkspaceId);
              await cockpitStore.retryOptimisticSend(key, clientRequestId);
            }}
            onDismissOptimisticSend={(clientRequestId) => {
              const key = activeThread
                ? activeThread.id
                : draftOptimisticKey(activeWorkspaceId);
              cockpitStore.dismissOptimisticSend(key, clientRequestId);
            }}
            onSendTurn={async (
              text,
              providerId,
              attachments,
              model,
              localApprovalMode,
              effort,
            ) => {
              if (!activeThread) return;
              await cockpitStore.sendTurn({
                threadId: activeThread.id,
                text,
                ...(providerId !== undefined ? { providerId } : {}),
                ...(model !== undefined ? { model } : {}),
                ...(effort !== undefined ? { effort } : {}),
                ...(attachments ? { attachments } : {}),
                ...(localApprovalMode ? { localApprovalMode } : {}),
              });
            }}
            onEnqueueFollowUp={async (
              text,
              attachments,
              modelOverride,
              localApprovalMode,
              providerId,
              effort,
            ) => {
              if (!activeThread) return;
              await cockpitStore.enqueueFollowUp({
                threadId: activeThread.id,
                text,
                ...(providerId !== undefined ? { providerId } : {}),
                ...(modelOverride !== undefined ? { modelOverride } : {}),
                ...(effort !== undefined ? { effort } : {}),
                ...(attachments ? { attachments } : {}),
                ...(localApprovalMode ? { localApprovalMode } : {}),
              });
            }}
            onEditQueuedInput={async (inputId, text) => {
              if (!activeThread) return;
              await cockpitStore.editQueuedInput(activeThread.id, inputId, text);
            }}
            onReorderQueuedInput={async (orderedIds) => {
              if (!activeThread) return;
              await cockpitStore.reorderQueuedInput(
                activeThread.id,
                orderedIds,
              );
            }}
            onCancelQueuedInput={async (inputId) => {
              if (!activeThread) return;
              await cockpitStore.cancelQueuedInput(activeThread.id, inputId);
            }}
            onInterruptTurn={async () => {
              if (!activeThread) return;
              await cockpitStore.interruptTurn(activeThread.id);
            }}
            onResolveInteraction={async (interactionId, decision, input) => {
              if (!activeThread) return;
              await cockpitStore.resolveInteraction({
                threadId: activeThread.id,
                interactionId,
                decision,
                ...(input ? { input } : {}),
              });
            }}
            onDraftChange={(draftText) => {
              if (!activeThread) return;
              cockpitStore.setDraft(activeThread.id, draftText);
            }}
            onScrollOffsetChange={(offset) => {
              if (!activeThread) return;
              cockpitStore.setScrollOffset(activeThread.id, offset);
            }}
            onStageAttachment={async (file) => {
              const res = await cockpitStore.stageAttachment({
                threadId:
                  file.threadId !== undefined
                    ? file.threadId
                    : (activeThread?.id ?? null),
                workspaceConnectionId: activeWorkspaceId,
                ...(file.providerId ? { providerId: file.providerId } : {}),
                name: file.name,
                mimeType: file.mimeType,
                byteLen: file.byteLen,
                dataBase64: file.dataBase64,
              });
              return { threadId: res.threadId };
            }}
            onRemoveStagedAttachment={async (attachmentId) => {
              if (!activeThread) {
                await cockpitStore.deleteDraftAttachment(
                  activeWorkspaceId,
                  attachmentId,
                );
                return;
              }
              await cockpitStore.removeStagedAttachment(
                activeThread.id,
                attachmentId,
              );
            }}
            onOpenExternalUrl={(url) => {
              void cockpitStore.openExternalUrl(url).catch((err) => {
                cockpitStore.showToast(
                  err instanceof Error ? err.message : "Blocked external URL",
                );
              });
            }}
            onOpenRecord={(rec) => {
              void cockpitStore.openWorkspaceRoute(activeWorkspaceId, {
                module: rec.module,
                recordType: rec.entity,
                recordId: rec.recordId,
              });
            }}
            onOpenSettings={() => {
              setSubNavIndex(0);
              cockpitStore.setInlineView("settings");
            }}
            onAddGrantedFolder={() => cockpitStore.addGrantedFolder()}
            onInspectGitRepo={(folderPath) =>
              cockpitStore.inspectGitRepo(folderPath)
            }
            onUpdateThreadEnvironment={(params) => {
              if (!activeThread) return Promise.resolve();
              return cockpitStore
                .updateThreadEnvironment({
                  threadId: activeThread.id,
                  ...params,
                })
                .then(() => {});
            }}
            onViewAutomations={() => {
              setSubNavIndex(0);
              cockpitStore.setInlineView("automations");
            }}
            onLoadFullMessage={async (messageId) => {
              if (!activeThread) return;
              await cockpitStore.loadFullMessage(activeThread.id, messageId);
            }}
            onLoadOlderMessages={async () => {
              if (!activeThread) return;
              await cockpitStore.loadOlderMessages(activeThread.id);
            }}
          />

          <ContextRail
            open={
              Boolean(activeThread) &&
              Boolean(
                activeThread && state.contextRailOpenByThread[activeThread.id],
              )
            }
            thread={activeThread}
            records={
              activeThread
                ? (state.recordsByThread[activeThread.id] ?? [])
                : []
            }
            interactions={
              activeThread
                ? (state.interactionsByThread[activeThread.id] ?? [])
                : []
            }
            gitStatus={
              activeThread
                ? (state.gitStatusByThread[activeThread.id] ?? null)
                : null
            }
            gitDiff={
              activeThread
                ? (state.gitDiffByThread[activeThread.id] ?? null)
                : null
            }
            gitBusy={
              activeThread
                ? (state.operationsByKey[`git:thread:${activeThread.id}`]?.busy ??
                    false)
                : false
            }
            gitError={
              activeThread
                ? (state.operationsByKey[`git:thread:${activeThread.id}`]
                    ?.error ?? null)
                : null
            }
            onRefreshGit={handleRefreshGit}
            onStageFile={async (filePath) => {
              if (activeThread) {
                await cockpitStore.stageThreadFiles(activeThread.id, [filePath]);
              }
            }}
            onUnstageFile={async (filePath) => {
              if (activeThread) {
                await cockpitStore.unstageThreadFiles(activeThread.id, [
                  filePath,
                ]);
              }
            }}
            onRevertFile={async (filePath, includeUntracked) => {
              if (activeThread) {
                await cockpitStore.revertThreadFile(
                  activeThread.id,
                  filePath,
                  includeUntracked,
                );
              }
            }}
            onInspectWorktree={() => {
              if (!activeThread) {
                throw new Error("No active thread");
              }
              return cockpitStore.inspectThreadWorktree(activeThread.id);
            }}
            onRemoveWorktree={async (force) => {
              if (activeThread) {
                await cockpitStore.removeThreadWorktree(activeThread.id, force);
              }
            }}
            onOpenRecord={(rec) => {
              void cockpitStore.openWorkspaceRoute(activeWorkspaceId, {
                module: rec.module,
                recordType: rec.entity,
                recordId: rec.recordId,
              });
            }}
          />
        </>
      ) : state.activeInlineView === "app" ? (
        <AppViewport
          inTauri={inTauri}
          activeWorkspaceId={activeWorkspaceId}
          localStatus={state.localStatus}
          localStartBusy={state.operationsByKey["local:start"]?.busy ?? false}
          oauthFlow={state.oauthFlow}
          activeAppRoute={activeAppRoute}
          workspaceName={activeWorkspaceOption.name}
          workspaceBaseUrl={activeWorkspaceBaseUrl}
          inlineViewError={inlineViewError}
          onBoundsChange={setAppBounds}
          onLaunchOAuth={handleLaunchOAuth}
          onOpenOAuthInBrowser={handleOpenOAuthInBrowser}
          onRetryOAuth={handleRetryOAuth}
          onCancelOAuth={handleCancelOAuth}
          onPasteTokenManually={handlePasteTokenManually}
          onStartLocal={() => void cockpitStore.startLocalMode()}
          onOpenExternalUrl={handleOpenOAuthInBrowser}
          onRetryInlineView={() => {
            lastInlineSyncRef.current = null;
            setInlineViewError(null);
            setInlineRetryNonce((n) => n + 1);
          }}
          onBackToApprovals={() => {
            setInlineViewError(null);
            cockpitStore.setInlineView("approvals");
          }}
        />
      ) : state.activeInlineView === "approvals" ? (
        <ApprovalsInlineView
          workspaceName={activeWorkspaceOption.name}
          approvals={state.approvals}
          subNavIndex={subNavIndex}
          operationsByKey={state.operationsByKey}
          onResolve={(item, decision) =>
            void cockpitStore
              .resolveWorkspaceApproval(item, decision)
              .catch(() => {})
          }
          onOpenInApp={(item) =>
            void cockpitStore.openApprovalInApp(
              item.workspaceId,
              item.approval.id,
            )
          }
          onOpenPolicy={() =>
            void cockpitStore.openApprovalPolicyInApp(activeWorkspaceId)
          }
          onRefresh={() =>
            void cockpitStore.refreshOperationalLists(activeWorkspaceId)
          }
        />
      ) : state.activeInlineView === "automations" ? (
        <AutomationsView
          workspaceName={activeWorkspaceOption.name}
          automations={state.automations}
          runs={state.runs}
          subNavIndex={subNavIndex}
          operationsByKey={state.operationsByKey}
          onRefresh={() =>
            void cockpitStore.refreshOperationalLists(activeWorkspaceId)
          }
          onTrigger={(wsId, schedId) =>
            cockpitStore.triggerAutomation(wsId, schedId)
          }
          onPause={(wsId, schedId, expectedVersion) =>
            cockpitStore.pauseAutomation(wsId, schedId, expectedVersion)
          }
          onResume={(wsId, schedId, expectedVersion) =>
            cockpitStore.resumeAutomation(wsId, schedId, expectedVersion)
          }
          onOpenThread={(threadId, wsId) =>
            void cockpitStore.jumpToAutomationThread(threadId, wsId)
          }
        />
      ) : (
        <section className="main" aria-label="Settings">
          <header className="topbar">
            <h2>Settings</h2>
          </header>
          <SettingsView
            inTauri={inTauri}
            localStatus={state.localStatus}
            sidecarStatus={state.sidecarStatus}
            activeWorkspaceId={activeWorkspaceId}
            workspaces={workspacesList}
            connections={Object.values(state.connectionsById)}
            providers={providers}
            providerHealthById={state.providerHealthById}
            providerCatalogs={state.providerCatalogs}
            providerUsageById={state.providerUsageById}
            grantedFolders={state.grantedFolders}
            cliProbes={state.cliProbes}
            providerOverrides={state.providerOverrides}
            deviceGrants={state.deviceGrants}
            notificationPrefs={state.notificationPrefs}
            keepRunningInTray={state.keepRunningInTray}
            operationsByKey={state.operationsByKey}
            onStartLocal={() => cockpitStore.startLocalMode()}
            onStopLocal={() => cockpitStore.stopLocalMode()}
            onOpenLocalWindow={() =>
              cockpitStore.openWorkspaceRoute("local")
            }
            onOpenPairModal={() => openPairModal("oauth")}
            onOpenMoveToCloud={() => setShowMoveToCloud(true)}
            onOpenWorkspaceWindow={(wsId) =>
              cockpitStore.openWorkspaceRoute(wsId)
            }
            onUnpairWorkspace={(wsId) => cockpitStore.unpairWorkspace(wsId)}
            onRefreshConnections={() =>
              cockpitStore.forceRefreshConnections()
            }
            onRetrySidecar={() => cockpitStore.retrySidecar()}
            onAddGrantedFolder={async () => {
              await cockpitStore.addGrantedFolder();
            }}
            onRemoveGrantedFolder={(p) =>
              cockpitStore.removeGrantedFolder(p)
            }
            onSaveProviderOverrides={(o) =>
              cockpitStore.saveProviderOverrides(o)
            }
            onProbeProviders={async () => {
              await Promise.allSettled([
                cockpitStore.probeClis(),
                cockpitStore.probeProviders(),
                cockpitStore.refreshProviderCatalog(undefined, true),
              ]);
            }}
            onRefreshProviderModels={() =>
              cockpitStore.refreshProviderCatalog(undefined, true)
            }
            onRefreshUsage={(providerId) =>
              cockpitStore.refreshProviderUsage(providerId)
            }
            onRefreshDeviceGrants={() =>
              cockpitStore.refreshDeviceGrants(activeWorkspaceId)
            }
            onGrantDeviceExecution={(params) =>
              cockpitStore.grantDeviceExecution(params)
            }
            onRevokeDeviceExecution={(grantId) =>
              cockpitStore.revokeDeviceExecution(grantId)
            }
            onSaveNotificationPrefs={(prefs, keepRunningInTray) =>
              cockpitStore.saveNotificationPrefs(prefs, keepRunningInTray)
            }
            byokCredentials={state.byokCredentials}
            onSaveByokCredential={(providerId, apiKey) =>
              cockpitStore.saveByokCredential(providerId, apiKey)
            }
            onDeleteByokCredential={(providerId) =>
              cockpitStore.removeByokCredential(providerId)
            }
          />
        </section>
      )}

      {state.sidecarStatus &&
        (state.sidecarStatus.status === "degraded" ||
          state.sidecarStatus.status === "restarting") && (
          <div className="sidecar-banner" role="alert">
            <span>
              {state.sidecarStatus.status === "restarting"
                ? "Reconnecting desktop thread host..."
                : `Desktop thread host degraded: ${state.sidecarStatus.error ?? state.sidecarStatus.reason ?? "restart limit reached"}`}
            </span>
            <button
              type="button"
              className="btn"
              disabled={state.operationsByKey["sidecar:retry"]?.busy ?? false}
              onClick={() =>
                void (state.sidecarStatus?.status === "degraded"
                  ? cockpitStore.retrySidecar()
                  : cockpitStore.initialize())
              }
            >
              {state.sidecarStatus.status === "degraded"
                ? "Retry sidecar"
                : "Retry"}
            </button>
          </div>
        )}

      <PairWorkspaceModal
        open={showPairModal}
        initialMode={pairModalMode}
        initialBaseUrl={pairInitialUrl}
        initialName={pairInitialName}
        inTauri={inTauri}
        pairBusy={pairBusy}
        onClose={() => setShowPairModal(false)}
        onStartOAuth={({ baseUrl, name }) => {
          cockpitStore.beginOAuthPairing(baseUrl, name);
        }}
        onSubmitManualPair={async (input) => {
          await cockpitStore.pairWorkspace(input);
          cockpitStore.showToast(`Paired ${input.name}`);
        }}
      />

      <MoveToCloudModal
        open={showMoveToCloud}
        inTauri={inTauri}
        onClose={() => setShowMoveToCloud(false)}
        onCompleted={handleMigrationCompleted}
      />

      <SearchPalette
        open={showSearch}
        query={state.searchQuery}
        results={state.searchResults}
        searching={state.operationsByKey["threads:search"]?.busy ?? false}
        error={state.operationsByKey["threads:search"]?.error ?? null}
        workspacesById={state.workspacesById}
        onSearch={(q) => void cockpitStore.searchThreads(q)}
        onSelectHit={(hit) => {
          setShowSearch(false);
          cockpitStore.clearSearch();
          void cockpitStore.jumpToSearchHit(hit);
        }}
        onClose={() => {
          setShowSearch(false);
          cockpitStore.clearSearch();
        }}
      />

      <div
        className={`toast ${state.toast ? "show" : ""}`}
        role="status"
        aria-live="polite"
      >
        {state.toast ?? ""}
      </div>
    </div>
  );
}

export function ApprovalsInlineView({
  workspaceName,
  approvals,
  subNavIndex,
  operationsByKey,
  onResolve,
  onOpenInApp,
  onOpenPolicy,
  onRefresh,
}: {
  readonly workspaceName: string;
  readonly approvals: readonly ApprovalWithWorkspace[];
  readonly subNavIndex: number;
  readonly operationsByKey: Readonly<Record<string, OperationState>>;
  readonly onResolve: (
    item: ApprovalWithWorkspace,
    decision: WorkspaceApprovalDecision,
  ) => void;
  readonly onOpenInApp: (item: ApprovalWithWorkspace) => void;
  readonly onOpenPolicy: () => void;
  readonly onRefresh: () => void;
}) {
  const pending = approvals.filter((a) =>
    isPendingApprovalStatus(a.approval.status),
  );
  const history = approvals.filter(
    (a) => !isPendingApprovalStatus(a.approval.status),
  );
  const shown = subNavIndex === 1 ? history : pending;
  const hasPendingVetoCountdown = pending.some(
    (a) =>
      isPendingVetoStatus(a.approval.status) &&
      typeof a.approval.vetoExpiresAt === "string" &&
      a.approval.vetoExpiresAt.length > 0,
  );
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!hasPendingVetoCountdown) return;
    setNowMs(Date.now());
    const timer = setInterval(() => {
      setNowMs(Date.now());
    }, 1_000);
    return () => clearInterval(timer);
  }, [hasPendingVetoCountdown]);

  return (
    <section className="main" aria-label="Approvals">
      <header className="topbar">
        <h2>
          Approvals{" "}
          <span className="crumb">
            / {subNavIndex === 1 ? "History" : "Waiting"}
          </span>
        </h2>
        <span className="sp" />
        <button type="button" className="btn" onClick={onOpenPolicy}>
          Approval policy
        </button>
        <button type="button" className="btn" onClick={onRefresh}>
          Refresh
        </button>
      </header>
      <div className="page">
        <div className="sub">
          Actions that reach outside {workspaceName} and wait for a person.
        </div>
        {shown.length === 0 ? (
          <div style={{ color: "var(--muted)", padding: "28px 0", textAlign: "center" }}>
            {subNavIndex === 1 ? "No resolved approvals yet." : "Nothing is waiting."}
          </div>
        ) : (
          shown.map((item) => {
            const cp = item.approval.checkpoint;
            const op = operationsByKey[`approval:${item.approval.id}`];
            const isPending = isPendingApprovalStatus(item.approval.status);
            if (!isPending) {
              const resolutionTag = (
                item.approval as ApprovalWithWorkspace["approval"] & {
                  readonly resolution?: unknown;
                }
              ).resolution;
              const statusLabel = formatApprovalStatusLabel(
                item.approval.status,
                resolutionTag,
              );
              return (
                <div key={item.approval.id} className="done">
                  {item.approval.status === "approved" && (
                    <CockpitIcon name="check" size={14} />
                  )}
                  <span>
                    <b>{item.approval.action}</b> · {statusLabel} (
                    {item.workspaceName})
                  </span>
                </div>
              );
            }
            const isVetoWindow = isPendingVetoStatus(item.approval.status);
            const vetoCountdown = isVetoWindow
              ? formatVetoCountdown(item.approval.vetoExpiresAt, nowMs)
              : null;
            const humanOnly = requiresDirectHumanConfirmation(item.approval);
            const isForbiddenError = op?.errorCode === "FORBIDDEN";
            return (
              <div key={item.approval.id} className="card">
                <div className="lab">
                  <span>
                    {isVetoWindow
                      ? vetoCountdown
                        ? `Veto window active · ${vetoCountdown}`
                        : "Veto window active"
                      : humanOnly
                        ? "Direct human confirmation required"
                        : "Needs your approval"}
                  </span>
                </div>
                <div className="ct">{item.approval.action}</div>
                <dl className="kv">
                  <dt>Workspace</dt>
                  <dd>{item.workspaceName}</dd>
                  <dt>Risk tier</dt>
                  <dd>{item.approval.riskTier}</dd>
                  {isVetoWindow && item.approval.vetoExpiresAt && (
                    <>
                      <dt>Auto-runs</dt>
                      <dd>
                        {vetoCountdown
                          ? `${vetoCountdown} (${item.approval.vetoExpiresAt})`
                          : item.approval.vetoExpiresAt}
                      </dd>
                    </>
                  )}
                  {item.approval.reason && (
                    <>
                      <dt>Reason</dt>
                      <dd>{item.approval.reason}</dd>
                    </>
                  )}
                  {isVetoWindow && item.approval.deliveryEscalationRequired && (
                    <>
                      <dt>Notice</dt>
                      <dd>Delivery escalation active — confirm or veto before window closes.</dd>
                    </>
                  )}
                </dl>
                {cp && (
                  <div style={{ marginTop: 10 }}>
                    <div className="muted" style={{ marginBottom: 4 }}>
                      Checkpoint: {cp.stepTitle} (step {cp.stepIndex + 1}/
                      {cp.totalSteps})
                    </div>
                    <div className="cmd">{cp.commandPreview}</div>
                  </div>
                )}
                {op?.error && (
                  <div className="muted" style={{ color: "var(--danger)", marginTop: 8 }}>
                    {op.error}
                  </div>
                )}
                <div className="acts">
                  {isVetoWindow ? (
                    <>
                      <button
                        type="button"
                        className="btn"
                        disabled={op?.busy}
                        onClick={() => onResolve(item, "veto")}
                      >
                        Cancel / Veto
                      </button>
                      {humanOnly ? (
                        <>
                          <button
                            type="button"
                            className="btn p"
                            disabled={op?.busy}
                            onClick={() => onOpenInApp(item)}
                          >
                            Open in App
                          </button>
                          <span className="hint">
                            Direct human confirmation is required in the workspace app to run now.
                          </span>
                        </>
                      ) : (
                        <>
                          <button
                            type="button"
                            className="btn p"
                            disabled={op?.busy}
                            onClick={() => onResolve(item, "run_now")}
                          >
                            Run now
                          </button>
                          <button
                            type="button"
                            className="btn"
                            disabled={op?.busy}
                            onClick={() => onOpenInApp(item)}
                          >
                            Open in App
                          </button>
                          <span className="hint">
                            Auto-executes when the veto window expires unless vetoed.
                          </span>
                        </>
                      )}
                    </>
                  ) : humanOnly ? (
                    <>
                      <button
                        type="button"
                        className="btn p"
                        disabled={op?.busy}
                        onClick={() => onOpenInApp(item)}
                      >
                        Open in App
                      </button>
                      <button
                        type="button"
                        className="btn"
                        disabled={op?.busy}
                        onClick={() => onResolve(item, "reject")}
                      >
                        Reject
                      </button>
                      <span className="hint">
                        Direct human confirmation is required in the workspace app.
                      </span>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="btn p"
                        disabled={op?.busy}
                        onClick={() => onResolve(item, "approve")}
                      >
                        Approve
                      </button>
                      <button
                        type="button"
                        className="btn"
                        disabled={op?.busy}
                        onClick={() => onResolve(item, "reject")}
                      >
                        Reject
                      </button>
                      <button
                        type="button"
                        className={isForbiddenError ? "btn p" : "btn"}
                        disabled={op?.busy}
                        onClick={() => onOpenInApp(item)}
                      >
                        Open in App
                      </button>
                      <span className="hint">Only you can approve this.</span>
                    </>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>
    </section>
  );
}
