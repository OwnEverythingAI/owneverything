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
import { ContextRail, type ContextRailTab } from "./components/ContextRail.tsx";
import { PairWorkspaceModal } from "./components/PairWorkspaceModal.tsx";
import { CockpitIcon, Rail } from "./components/Rail.tsx";
import { SearchPalette } from "./components/SearchPalette.tsx";
import { SettingsView } from "./components/SettingsView.tsx";
import {
  Sidebar,
  buildWorkspaceOptions,
  isHiddenLegacyEmptyThread,
  resolvePrimaryRepositoryForThread,
} from "./components/Sidebar.tsx";
import { ThreadCanvas } from "./components/ThreadCanvas.tsx";
import { desktopIpc, formatIpcError, isTauriRuntime } from "./ipc.ts";
import {
  cockpitStore,
  draftOptimisticKey,
  getTotalAttentionCount,
  isAttentionThread,
  requiresDirectHumanConfirmation,
} from "./store/cockpitStore.ts";
import {
  formatApprovalStatusLabel,
  formatVetoCountdown,
  hasCodePanelCapability,
  hasThreadChangesPanel,
  isPendingApprovalStatus,
  isPendingVetoStatus,
  type ActiveTurnsPayload,
  type ApprovalNotificationEvent,
  type ApprovalWithWorkspace,
  type InlineView,
  type InlineWebviewBounds,
  type StartThreadDraftEvent,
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
  const [contextTabByThread, setContextTabByThread] = useState<
    Record<string, ContextRailTab>
  >({});
  const [peekThreadId, setPeekThreadId] = useState<string | null>(null);
  const [editEnvNonce, setEditEnvNonce] = useState(0);
  const [newSubthreadNonce, setNewSubthreadNonce] = useState(0);
  const [focusComposerNonce, setFocusComposerNonce] = useState(0);
  const [legacyGlobalFolders, setLegacyGlobalFolders] = useState<string[]>([]);
  const [legacyDismissedByWs, setLegacyDismissedByWs] = useState<
    Record<string, boolean>
  >({});
  const [ambiguousRemoteModal, setAmbiguousRemoteModal] = useState<{
    readonly folderPath: string;
    readonly matches: readonly string[];
    readonly selected: string;
    readonly resolve: (choice: string | null) => void;
  } | null>(null);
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
      desktopIpc.listen<StartThreadDraftEvent>(
        "desktop://start-thread-draft",
        (payload) => {
          if (!active) return;
          setShowSearch(false);
          setPeekThreadId(null);
          setFocusComposerNonce((n) => n + 1);
          void cockpitStore.openNewThreadDraftWithPrompt(
            payload.workspaceId,
            payload.prompt,
          );
        },
      ),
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
  const activeMemberId = useMemo(() => {
    const raw = state.connectionsById[activeWorkspaceId]?.memberId;
    return typeof raw === "string" && raw.trim().length > 0
      ? raw.trim()
      : undefined;
  }, [state.connectionsById, activeWorkspaceId]);
  const legacyAdoptionDismissed = useMemo(() => {
    if (legacyDismissedByWs[activeWorkspaceId]) return true;
    try {
      if (typeof window !== "undefined" && window.localStorage) {
        return (
          window.localStorage.getItem(
            `oe:legacy-adoption-dismissed:${activeWorkspaceId}`,
          ) === "1"
        );
      }
    } catch {
      // ignore storage access issues
    }
    return false;
  }, [legacyDismissedByWs, activeWorkspaceId]);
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
  const activeDraftProject = useMemo(() => {
    if (composeMode !== "draft" || activeThreadId !== null) return null;
    const draftRecs =
      state.draftComposerByWorkspace[activeWorkspaceId]?.linkedRecords ?? [];
    const proj = draftRecs.find(
      (r) =>
        r.entity === "project" &&
        (r.linkRole === "primary" || r.linkRole === "linked"),
    );
    return proj ? { recordId: proj.recordId, label: proj.label } : null;
  }, [
    composeMode,
    activeThreadId,
    state.draftComposerByWorkspace,
    activeWorkspaceId,
  ]);

  const parentThread = useMemo(() => {
    if (!activeThread?.parentThreadId) return null;
    return state.threadsById[activeThread.parentThreadId] ?? null;
  }, [activeThread?.parentThreadId, state.threadsById]);

  const childThreads = useMemo(() => {
    if (!activeThread) return [];
    const seen = new Set<string>();
    const out: ThreadSummary[] = [];
    const pushChild = (c: ThreadSummary) => {
      const live = state.threadsById[c.id] ?? c;
      if (live.archivedAt || seen.has(live.id)) return;
      seen.add(live.id);
      out.push(live);
    };
    const fromMap = state.childThreadsByParent[activeThread.id] ?? [];
    for (const c of fromMap) {
      pushChild(c);
    }
    for (const t of activeThreads) {
      if (t.parentThreadId === activeThread.id) {
        pushChild(t);
      }
    }
    return out;
  }, [activeThread, state.childThreadsByParent, state.threadsById, activeThreads]);

  const panelHasChanges = useMemo(
    () => hasThreadChangesPanel(activeThread, childThreads),
    [activeThread, childThreads],
  );

  const panelRepoCount = useMemo(() => {
    if (!activeThread) return 0;
    const repoIds = new Set<string>();
    const addAuthor = (t: ThreadSummary) => {
      if (!hasCodePanelCapability(t)) return;
      const primary = resolvePrimaryRepositoryForThread(
        t,
        state.workspaceRepositories,
      );
      const primaryRoot = t.environmentRoots?.find((r) => r.role === "primary");
      const repoId =
        primary?.repository.id ??
        primaryRoot?.repositoryId ??
        (typeof t.environmentConfig["repositoryId"] === "string" &&
        t.environmentConfig["repositoryId"].trim()
          ? t.environmentConfig["repositoryId"].trim()
          : typeof t.environmentConfig["cwd"] === "string" &&
              t.environmentConfig["cwd"].trim()
            ? t.environmentConfig["cwd"].trim()
            : "repo");
      repoIds.add(repoId);
    };
    addAuthor(activeThread);
    for (const c of childThreads) {
      if (!c.archivedAt) addAuthor(c);
    }
    return repoIds.size;
  }, [activeThread, childThreads, state.workspaceRepositories]);

  useEffect(() => {
    if (!activeThread) return;
    if (activeThread.isLead || (activeThread.childCount ?? 0) > 0) {
      void cockpitStore.loadChildThreads(activeThread.id);
    }
  }, [activeThread?.id, activeThread?.isLead, activeThread?.childCount]);

  useEffect(() => {
    if (!activeThread) return;
    for (const child of childThreads) {
      if (state.snapshotLoadedByThread[child.id]) continue;
      if (isAttentionThread(child) || hasCodePanelCapability(child)) {
        void cockpitStore.subscribeThread(child.id).catch(() => {});
      }
    }
  }, [activeThread?.id, childThreads, state.snapshotLoadedByThread]);

  useEffect(() => {
    setPeekThreadId(null);
  }, [activeThreadId, activeWorkspaceId]);

  useEffect(() => {
    if (!peekThreadId) return;
    if (state.snapshotLoadedByThread[peekThreadId]) return;
    void cockpitStore.subscribeThread(peekThreadId);
  }, [peekThreadId, state.snapshotLoadedByThread]);

  useEffect(() => {
    if (!inTauri || state.activeInlineView !== "settings" || subNavIndex !== 1) {
      return;
    }
    void cockpitStore.loadGitHubStatus(activeWorkspaceId).catch(() => {});
  }, [inTauri, state.activeInlineView, subNavIndex, activeWorkspaceId]);

  useEffect(() => {
    if (!inTauri || state.activeInlineView !== "automations") return;
    void cockpitStore
      .loadWorkspaceEnvironments(activeWorkspaceId, { includeArchived: true })
      .catch(() => {});
  }, [inTauri, state.activeInlineView, activeWorkspaceId]);

  useEffect(() => {
    if (
      !inTauri ||
      state.activeInlineView !== "settings" ||
      subNavIndex !== 1 ||
      legacyAdoptionDismissed
    ) {
      return;
    }
    let cancelled = false;
    void desktopIpc
      .listGrantedFolders()
      .then((paths) => {
        if (cancelled) return;
        const registeredPaths = new Set(
          state.workspaceRepositories.flatMap((entry) => [
            ...entry.checkouts.map((c) => c.canonicalPath),
            ...(entry.activeCheckout
              ? [entry.activeCheckout.canonicalPath]
              : []),
          ]),
        );
        setLegacyGlobalFolders(
          paths.filter((p) => !registeredPaths.has(p)),
        );
      })
      .catch(() => {
        if (!cancelled) setLegacyGlobalFolders([]);
      });
    return () => {
      cancelled = true;
    };
  }, [
    inTauri,
    state.activeInlineView,
    subNavIndex,
    legacyAdoptionDismissed,
    state.workspaceRepositories,
  ]);

  const handleAddLocalRepo = useCallback(async () => {
    const picked = await cockpitStore.addGrantedFolder(
      activeWorkspaceId,
      activeMemberId,
    );
    if (!picked) return null;
    let res = await cockpitStore.registerLocalRepo({
      workspaceConnectionId: activeWorkspaceId,
      folderPath: picked,
    });
    if (
      res.ambiguousMatches &&
      res.ambiguousMatches.length > 0 &&
      !res.repository
    ) {
      const selectedRemote = await new Promise<string | null>((resolve) => {
        setAmbiguousRemoteModal({
          folderPath: picked,
          matches: res.ambiguousMatches!,
          selected: res.ambiguousMatches![0]!,
          resolve,
        });
      });
      setAmbiguousRemoteModal(null);
      if (!selectedRemote) {
        return null;
      }
      res = await cockpitStore.registerLocalRepo({
        workspaceConnectionId: activeWorkspaceId,
        folderPath: picked,
        confirmAmbiguousRemote: true,
        selectedRemoteName: selectedRemote,
      });
    }
    if (!res.repository) {
      return null;
    }
    return {
      repositoryId: res.repository.id,
      folderPath: picked,
    };
  }, [activeWorkspaceId, activeMemberId]);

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
    setShowMoveToCloud(false);
    if (result.pairingRequired) {
      cockpitStore.beginOAuthPairing(result.workspaceUrl);
      return;
    }
    await cockpitStore.selectWorkspace(result.workspaceId);
    cockpitStore.selectAppModule("team");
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
              recordsByThread={state.recordsByThread}
              workspaceRepositories={state.workspaceRepositories}
              workspaceEnvironments={state.workspaceEnvironments}
              projectDefaultEnvironments={state.projectDefaultEnvironments}
              activeDraftProject={activeDraftProject}
              onCreateProjectThread={(projectRecordId, projectLabel) => {
                setFocusComposerNonce((n) => n + 1);
                void cockpitStore.startProjectThreadDraft({
                  workspaceConnectionId: activeWorkspaceId,
                  projectRecordId,
                  projectLabel,
                });
              }}
              onSetProjectDefault={(projectRecordId, environmentId) =>
                cockpitStore.setProjectDefaultEnvironment({
                  workspaceConnectionId: activeWorkspaceId,
                  projectRecordId,
                  environmentId,
                })
              }
              onOpenProjectRecord={(projectRecordId) => {
                void cockpitStore.openWorkspaceRoute(activeWorkspaceId, {
                  module: "projects",
                  recordType: "project",
                  recordId: projectRecordId,
                });
              }}
              groupMode={state.sidebarGroupMode}
              onChangeGroupMode={(mode) => cockpitStore.setSidebarGroupMode(mode)}
              onOpenReposSettings={() => {
                setSubNavIndex(1);
                cockpitStore.setInlineView("settings");
              }}
              activeTurnsCount={state.activeTurnsCount}
              keepAwakeActive={state.keepAwakeActive}
              onOpenSearch={() => setShowSearch(true)}
              onCreateThread={() => {
                setFocusComposerNonce((n) => n + 1);
                void cockpitStore.startNewThreadDraft(activeWorkspaceId);
              }}
              onSelectThread={(threadId) => {
                setPeekThreadId(null);
                void cockpitStore.selectThread(threadId);
              }}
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
            threads={activeThreads}
            parentThread={parentThread}
            childThreads={childThreads}
            workspaceRepositories={state.workspaceRepositories}
            panelHasChanges={panelHasChanges}
            panelRepoCount={panelRepoCount}
            requestEditEnvironmentNonce={editEnvNonce}
            focusComposerNonce={focusComposerNonce}
            onSelectThread={(threadId) => {
              setPeekThreadId(null);
              void cockpitStore.selectThread(threadId);
            }}
            onOpenPanelTab={(tab) => {
              if (!activeThread) return;
              setContextTabByThread((prev) => ({
                ...prev,
                [activeThread.id]: tab,
              }));
              cockpitStore.setContextRailOpen(activeThread.id, true);
            }}
            onOpenChildPeek={(childId) => {
              setPeekThreadId(childId);
              if (activeThread) {
                cockpitStore.setContextRailOpen(activeThread.id, true);
              }
            }}
            onOpenNewSubthread={() => {
              if (!activeThread) return;
              setContextTabByThread((prev) => ({
                ...prev,
                [activeThread.id]: "subs",
              }));
              cockpitStore.setContextRailOpen(activeThread.id, true);
              setNewSubthreadNonce((n) => n + 1);
            }}
            onSetThreadLead={async (threadId, isLead) => {
              await cockpitStore.setThreadLead(threadId, isLead);
              if (isLead) {
                setContextTabByThread((prev) => ({
                  ...prev,
                  [threadId]: "subs",
                }));
                cockpitStore.setContextRailOpen(threadId, true);
              }
            }}
            onSpawnChildBatch={async ({
              parentThreadId,
              idempotencyKey,
              specs,
            }) => {
              const res = await cockpitStore.spawnChildBatch({
                parentThreadId,
                idempotencyKey,
                specs,
                confirmEscalation: true,
              });
              setContextTabByThread((prev) => ({
                ...prev,
                [parentThreadId]: "subs",
              }));
              setPeekThreadId(null);
              cockpitStore.setContextRailOpen(parentThreadId, true);
              return res;
            }}
            onSetThreadResolution={async (params) => {
              await cockpitStore.setThreadResolution(params);
            }}
            onOpenReposSettings={() => {
              setSubNavIndex(1);
              cockpitStore.setInlineView("settings");
            }}
            onAddLocalRepo={handleAddLocalRepo}
            workspaceEnvironments={state.workspaceEnvironments}
            projectDefaultEnvironments={state.projectDefaultEnvironments}
            projectDefaultDismissals={state.projectDefaultDismissals}
            onSetProjectDefault={(projectRecordId, environmentId) =>
              cockpitStore.setProjectDefaultEnvironment({
                workspaceConnectionId: activeWorkspaceId,
                projectRecordId,
                environmentId,
              })
            }
            onDismissProjectDefaultOffer={(projectRecordId) =>
              cockpitStore.setProjectDefaultDismissal({
                workspaceConnectionId: activeWorkspaceId,
                projectRecordId,
                dismissed: true,
              })
            }
            onCreateEnvironment={(params) =>
              cockpitStore.createWorkspaceEnvironment({
                workspaceConnectionId: activeWorkspaceId,
                ...params,
              })
            }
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
            onPreviewProvider={cockpitStore.previewProviderCatalog}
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
            onConfirmDraftEscalation={(draftId, confirmed = true) => {
              cockpitStore.confirmDraftEscalation(draftId, confirmed);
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
            onRetargetQueuedInput={async (inputId) => {
              if (!activeThread) return;
              await cockpitStore.retargetQueuedInput(activeThread.id, inputId);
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
                  formatIpcError(err, "Blocked external URL"),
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
            onAddGrantedFolder={() =>
              cockpitStore.addGrantedFolder(activeWorkspaceId, activeMemberId)
            }
            onInspectGitRepo={(folderPath) =>
              cockpitStore.inspectGitRepo(folderPath, activeWorkspaceId)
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
            parentThread={parentThread}
            childThreads={childThreads}
            workspaceRepositories={state.workspaceRepositories}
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
            interactionsByThread={state.interactionsByThread}
            messagesByThread={state.messagesByThread}
            turnsByThread={state.turnsByThread}
            streamingDeltaByThread={state.streamingDeltaByThread}
            toolCallsByThread={state.toolCallsByThread}
            operationsByKey={state.operationsByKey}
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
            gitStatusByThread={state.gitStatusByThread}
            gitDiffByThread={state.gitDiffByThread}
            githubAppStatus={state.githubAppStatus}
            githubPrsByThreadRepo={state.githubPrsByThreadRepo}
            onSyncThreadGitHubPr={(params) =>
              cockpitStore.syncThreadGitHubPr({
                workspaceConnectionId: activeWorkspaceId,
                ...params,
              })
            }
            onOpenExternalUrl={(url) => {
              void cockpitStore.openExternalUrl(url).catch((err) => {
                cockpitStore.showToast(
                  formatIpcError(err, "Blocked external URL"),
                );
              });
            }}
            onOpenReposSettings={() => {
              setSubNavIndex(1);
              cockpitStore.setInlineView("settings");
            }}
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
            activeTab={
              activeThread ? (contextTabByThread[activeThread.id] ?? null) : null
            }
            onChangeTab={(tab) => {
              if (!activeThread) return;
              setContextTabByThread((prev) => ({
                ...prev,
                [activeThread.id]: tab,
              }));
            }}
            peekThreadId={peekThreadId}
            onOpenPeek={(childId) => {
              setPeekThreadId(childId);
              if (activeThread) {
                cockpitStore.setContextRailOpen(activeThread.id, true);
              }
            }}
            onClosePeek={() => setPeekThreadId(null)}
            onSelectThread={(threadId) => {
              setPeekThreadId(null);
              void cockpitStore.selectThread(threadId);
            }}
            onMarkRead={(threadId, lastReadSeq) => {
              void cockpitStore.markRead(threadId, lastReadSeq);
            }}
            onOpenApprovalInApp={(wsId, approvalId) => {
              void cockpitStore.openApprovalInApp(wsId, approvalId);
            }}
            onSpawnChildThread={async (spec) => {
              if (!activeThread) return;
              const created = await cockpitStore.spawnChildThread({
                parentThreadId: activeThread.id,
                spec,
                confirmEscalation: true,
              });
              setPeekThreadId(created.thread.id);
              return created;
            }}
            requestNewSubthreadNonce={newSubthreadNonce}
            defaultProviderId={
              activeThread?.providerId ?? providers[0]?.id ?? null
            }
            providers={providers}
            providerCatalogs={state.providerCatalogs}
            onPreviewProvider={cockpitStore.previewProviderCatalog}
            onEditEnvironment={() => setEditEnvNonce((n) => n + 1)}
            onClosePanel={() => {
              if (!activeThread) return;
              cockpitStore.setContextRailOpen(activeThread.id, false);
            }}
            onSendChildReply={async (childId, text) => {
              const child = state.threadsById[childId];
              if (child?.status === "running") {
                await cockpitStore.enqueueFollowUp({ threadId: childId, text });
              } else {
                await cockpitStore.sendTurn({ threadId: childId, text });
              }
            }}
            onSetThreadResolution={async (params) => {
              await cockpitStore.setThreadResolution(params);
            }}
            onResolveChildInteraction={async (
              childId,
              interactionId,
              decision,
              input,
            ) => {
              await cockpitStore.resolveInteraction({
                threadId: childId,
                interactionId,
                decision,
                ...(input ? { input } : {}),
              });
            }}
            onRefreshGit={handleRefreshGit}
            onRefreshThreadGit={(threadId, target) => {
              void cockpitStore.refreshThreadGit(threadId, "all", target);
            }}
            onStageFile={async (filePath) => {
              if (activeThread) {
                await cockpitStore.stageThreadFiles(activeThread.id, [filePath]);
              }
            }}
            onStageThreadFile={async (threadId, filePath, target) => {
              await cockpitStore.stageThreadFiles(
                threadId,
                [filePath],
                undefined,
                target,
              );
            }}
            onUnstageFile={async (filePath) => {
              if (activeThread) {
                await cockpitStore.unstageThreadFiles(activeThread.id, [
                  filePath,
                ]);
              }
            }}
            onUnstageThreadFile={async (threadId, filePath, target) => {
              await cockpitStore.unstageThreadFiles(
                threadId,
                [filePath],
                undefined,
                target,
              );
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
            onRevertThreadFile={async (
              threadId,
              filePath,
              includeUntracked,
              target,
            ) => {
              await cockpitStore.revertThreadFile(
                threadId,
                filePath,
                includeUntracked,
                target,
              );
            }}
            onInspectWorktree={() => {
              if (!activeThread) {
                throw new Error("No active thread");
              }
              return cockpitStore.inspectThreadWorktree(activeThread.id);
            }}
            onInspectThreadWorktree={(threadId, target) =>
              cockpitStore.inspectThreadWorktree(threadId, target)
            }
            onRemoveWorktree={async (force) => {
              if (activeThread) {
                await cockpitStore.removeThreadWorktree(activeThread.id, force);
              }
            }}
            onRemoveThreadWorktree={async (threadId, force, target) => {
              await cockpitStore.removeThreadWorktree(threadId, force, target);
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
          onOpenMoveToCloud={() => setShowMoveToCloud(true)}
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
          activeMemberId={activeMemberId}
          automations={state.automations}
          runs={state.runs}
          subNavIndex={subNavIndex}
          operationsByKey={state.operationsByKey}
          workspaceEnvironments={
            state.allWorkspaceEnvironments.length > 0
              ? state.allWorkspaceEnvironments
              : state.workspaceEnvironments
          }
          workspaceRepositories={state.workspaceRepositories}
          deviceGrants={state.deviceGrants}
          scheduleAuthEvaluations={state.automationAuthByScheduleId}
          providerOverrides={state.providerOverrides}
          onAuthorizeAutomation={(params) =>
            cockpitStore.authorizeAutomationEnvironment(params)
          }
          onRevokeAutomationGrant={(grantId) =>
            cockpitStore.revokeDeviceExecution(grantId)
          }
          onOpenReposSettings={() => {
            setSubNavIndex(1);
            cockpitStore.setInlineView("settings");
          }}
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
            <h2>
              {subNavIndex === 1
                ? "Settings › Repos & folders"
                : subNavIndex === 2
                  ? "Settings › Providers"
                  : "Settings › Local & cloud"}
            </h2>
            <span className="sp" />
            <div className="top-r">
              <button
                type="button"
                className="btn sm"
                onClick={() => cockpitStore.setInlineView("threads")}
              >
                Back to threads
              </button>
            </div>
          </header>
          <SettingsView
            inTauri={inTauri}
            subNavIndex={subNavIndex}
            localStatus={state.localStatus}
            sidecarStatus={state.sidecarStatus}
            activeWorkspaceId={activeWorkspaceId}
            activeWorkspaceName={activeWorkspaceOption.name}
            activeMemberId={activeMemberId}
            workspaces={workspacesList}
            connections={Object.values(state.connectionsById)}
            providers={providers}
            providerHealthById={state.providerHealthById}
            providerCatalogs={state.providerCatalogs}
            providerUsageById={state.providerUsageById}
            grantedFolders={state.grantedFolders}
            workspaceRepositories={state.workspaceRepositories}
            workspaceEnvironments={state.workspaceEnvironments}
            projectDefaultEnvironments={state.projectDefaultEnvironments}
            threads={activeThreads}
            recordsByThread={state.recordsByThread}
            onSetProjectDefault={(projectRecordId, environmentId) =>
              cockpitStore.setProjectDefaultEnvironment({
                workspaceConnectionId: activeWorkspaceId,
                projectRecordId,
                environmentId,
              })
            }
            rememberedDefaults={state.defaultsByWorkspace[activeWorkspaceId] ?? null}
            ghProbeResult={state.ghProbeResult}
            githubStatus={state.githubAppStatus}
            legacyGlobalFolders={
              legacyAdoptionDismissed ? [] : legacyGlobalFolders
            }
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
            onRefreshConnections={async () => {
              await cockpitStore.forceRefreshConnections();
              void cockpitStore.loadGitHubStatus(activeWorkspaceId).catch(() => {});
            }}
            onRetrySidecar={() => cockpitStore.retrySidecar()}
            onAddGrantedFolder={async () => {
              await cockpitStore.addGrantedFolder(
                activeWorkspaceId,
                activeMemberId,
              );
            }}
            onRemoveGrantedFolder={(p) =>
              cockpitStore.removeGrantedFolder(
                p,
                activeWorkspaceId,
                activeMemberId,
              )
            }
            onChooseFolder={() =>
              desktopIpc.pickDirectory("Choose Clone Destination Folder")
            }
            onAddLocalRepo={handleAddLocalRepo}
            onRefreshRepositories={() =>
              cockpitStore.loadWorkspaceRepositories(activeWorkspaceId, {
                refresh: true,
              })
            }
            onRegisterLocalRepo={(folderPath) =>
              cockpitStore.registerLocalRepo({
                workspaceConnectionId: activeWorkspaceId,
                folderPath,
              })
            }
            onCreateEnvironment={(params) =>
              cockpitStore.createWorkspaceEnvironment({
                workspaceConnectionId: activeWorkspaceId,
                ...params,
              })
            }
            onUpdateEnvironment={(params) =>
              cockpitStore.updateWorkspaceEnvironment({
                workspaceConnectionId: activeWorkspaceId,
                ...params,
              })
            }
            onArchiveEnvironment={(environmentId) =>
              cockpitStore.archiveWorkspaceEnvironment({
                workspaceConnectionId: activeWorkspaceId,
                environmentId,
                archived: true,
              })
            }
            onUpdateRepo={({ repositoryId, name, shortTag }) =>
              cockpitStore.updateWorkspaceRepo({
                workspaceConnectionId: activeWorkspaceId,
                repositoryId,
                ...(name !== undefined ? { name } : {}),
                ...(shortTag !== undefined ? { shortTag } : {}),
              })
            }
            onArchiveRepo={(repositoryId) =>
              cockpitStore.updateWorkspaceRepo({
                workspaceConnectionId: activeWorkspaceId,
                repositoryId,
                archive: true,
              })
            }
            onRemoveCheckout={(checkoutId) =>
              cockpitStore.removeRepoCheckout({
                workspaceConnectionId: activeWorkspaceId,
                checkoutId,
              })
            }
            onGhProbe={() => cockpitStore.ghProbe()}
            onGhList={(params) => cockpitStore.ghList(params)}
            onGhClone={async ({ ownerWithName, targetParentDir }) => {
              const parentAlreadyGranted =
                state.grantedFolders.includes(targetParentDir);
              if (parentAlreadyGranted) {
                return cockpitStore.ghClone({
                  workspaceConnectionId: activeWorkspaceId,
                  ownerWithName,
                  targetParentDir,
                });
              }
              const parts = ownerWithName.trim().split("/");
              const repoName = parts.length === 2 ? (parts[1] ?? "").trim() : "";
              if (!repoName) {
                throw new Error(
                  `Invalid GitHub repository format: "${ownerWithName}"`,
                );
              }
              const prepared = await desktopIpc.prepareCloneFolder(
                targetParentDir,
                repoName,
                activeWorkspaceId,
                activeMemberId,
              );
              try {
                const cloned = await cockpitStore.ghClone({
                  workspaceConnectionId: activeWorkspaceId,
                  ownerWithName,
                  targetParentDir,
                  targetDir: prepared.targetDir,
                });
                await cockpitStore.refreshConnections().catch(() => {});
                return cloned;
              } catch (err) {
                await cockpitStore
                  .removeGrantedFolder(
                    prepared.targetDir,
                    activeWorkspaceId,
                    activeMemberId,
                  )
                  .catch(() => {});
                throw err;
              }
            }}
            onAdoptLegacyFolder={async (folderPath) => {
              await desktopIpc.addGrantedFolder(
                folderPath,
                activeWorkspaceId,
                activeMemberId,
              );
              await cockpitStore.registerLocalRepo({
                workspaceConnectionId: activeWorkspaceId,
                folderPath,
                confirmAmbiguousRemote: true,
              });
              setLegacyGlobalFolders((prev) =>
                prev.filter((p) => p !== folderPath),
              );
            }}
            onDismissLegacyAdoption={() => {
              setLegacyDismissedByWs((prev) => ({
                ...prev,
                [activeWorkspaceId]: true,
              }));
              try {
                if (typeof window !== "undefined" && window.localStorage) {
                  window.localStorage.setItem(
                    `oe:legacy-adoption-dismissed:${activeWorkspaceId}`,
                    "1",
                  );
                }
              } catch {
                // ignore storage errors
              }
            }}
            onLoadGitHubStatus={() =>
              cockpitStore.loadGitHubStatus(activeWorkspaceId)
            }
            onDiscoverGitHub={(params) =>
              cockpitStore.discoverGitHub({
                workspaceConnectionId: activeWorkspaceId,
                ...params,
              })
            }
            onConnectGitHubApp={() =>
              cockpitStore.startGitHubConnect({
                workspaceConnectionId: activeWorkspaceId,
              })
            }
            onSelectGitHubRepos={(params) =>
              cockpitStore.selectGitHubRepos({
                workspaceConnectionId: activeWorkspaceId,
                ...params,
              })
            }
            onSetGitHubSync={(syncEnabled) =>
              cockpitStore.setGitHubSync({
                workspaceConnectionId: activeWorkspaceId,
                syncEnabled,
              })
            }
            onDisconnectGitHub={(params) =>
              cockpitStore.disconnectGitHub({
                workspaceConnectionId: activeWorkspaceId,
                ...params,
              })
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
            onImportLegacyKeychain={() =>
              cockpitStore.importLegacyKeychainSecrets()
            }
            onResetSecretStorageRecovery={(confirm) =>
              cockpitStore.resetSecretStorageRecovery(confirm)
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
        {...(state.localStatus?.secretStorageBackend
          ? { secretStorageBackend: state.localStatus.secretStorageBackend }
          : {})}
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
        pending={state.localStatus?.pendingCloudPairing ?? null}
        unconfirmedUrl={state.localStatus?.unconfirmedCloudImportUrl ?? null}
        onPairExisting={(url) => {
          setShowMoveToCloud(false);
          cockpitStore.beginOAuthPairing(url);
        }}
        onRefresh={() => cockpitStore.refreshConnections()}
        onClose={() => setShowMoveToCloud(false)}
        onCompleted={handleMigrationCompleted}
      />

      {ambiguousRemoteModal && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Choose repository remote"
        >
          <div className="modal-card">
            <h2 style={{ marginTop: 0 }}>
              Multiple remotes detected — choose which remote identifies this repo
            </h2>
            <p className="muted">
              Folder <code className="mono">{ambiguousRemoteModal.folderPath}</code>{" "}
              has multiple Git remotes. Pick the remote to register for{" "}
              <strong>{activeWorkspaceOption.name}</strong>:
            </p>
            <div className="row-list" role="radiogroup" aria-label="Git remotes">
              {ambiguousRemoteModal.matches.map((remoteName) => (
                <label key={remoteName} className="toggle-row">
                  <input
                    type="radio"
                    name="ambiguous-remote"
                    checked={ambiguousRemoteModal.selected === remoteName}
                    onChange={() =>
                      setAmbiguousRemoteModal((prev) =>
                        prev ? { ...prev, selected: remoteName } : prev,
                      )
                    }
                  />
                  <span className="mono">{remoteName}</span>
                </label>
              ))}
            </div>
            <div className="acts" style={{ marginTop: 14 }}>
              <button
                type="button"
                className="btn"
                onClick={() => ambiguousRemoteModal.resolve(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn p"
                onClick={() =>
                  ambiguousRemoteModal.resolve(ambiguousRemoteModal.selected)
                }
              >
                Register repository
              </button>
            </div>
          </div>
        </div>
      )}

      <SearchPalette
        open={showSearch}
        query={state.searchQuery}
        results={state.searchResults}
        searching={state.operationsByKey["threads:search"]?.busy ?? false}
        error={state.operationsByKey["threads:search"]?.error ?? null}
        activeWorkspaceName={activeWorkspaceOption.name}
        workspacesById={state.workspacesById}
        onSearch={(q) => void cockpitStore.searchThreads(q, activeWorkspaceId)}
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
