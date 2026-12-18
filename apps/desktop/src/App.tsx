import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { MoveToCloudModal } from "./MoveToCloudModal.tsx";
import { ContextRail } from "./components/ContextRail.tsx";
import { CockpitIcon, Rail, type WorkspaceModuleId } from "./components/Rail.tsx";
import { SearchPalette } from "./components/SearchPalette.tsx";
import { SettingsView } from "./components/SettingsView.tsx";
import { Sidebar, buildWorkspaceOptions } from "./components/Sidebar.tsx";
import { ThreadCanvas } from "./components/ThreadCanvas.tsx";
import { desktopIpc, isTauriRuntime } from "./ipc.ts";
import { cockpitStore } from "./store/cockpitStore.ts";
import type {
  ActiveTurnsPayload,
  ApprovalNotificationEvent,
  ApprovalWithWorkspace,
  MigrateLocalToCloudResponse,
  RunUpdateEvent,
  SidecarStatusEvent,
  ThreadSummary,
  WorkspaceSyncStateEvent,
} from "./types.ts";

export function App() {
  const inTauri = isTauriRuntime();
  const state = useSyncExternalStore(
    cockpitStore.subscribe,
    cockpitStore.getSnapshot,
  );

  const [subNavIndex, setSubNavIndex] = useState(0);
  const [showPairModal, setShowPairModal] = useState(false);
  const [showMoveToCloud, setShowMoveToCloud] = useState(false);
  const [showSearch, setShowSearch] = useState(false);
  const [pairName, setPairName] = useState("");
  const [pairUrl, setPairUrl] = useState("https://workspace.example.com");
  const [pairToken, setPairToken] = useState("");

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
        () => {
          if (!active) return;
          void cockpitStore.refreshOperationalLists(
            cockpitStore.getSnapshot().activeWorkspaceId ?? undefined,
          );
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
      desktopIpc.listen("desktop://invalidation", () => {
        if (!active) return;
        const wsId = cockpitStore.getSnapshot().activeWorkspaceId ?? undefined;
        void cockpitStore.refreshOperationalLists(wsId);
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

  const activeThreadId =
    state.activeThreadIdByWorkspace[activeWorkspaceId] ??
    activeThreads[0]?.id ??
    null;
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

  const pendingApprovalsCount = useMemo(() => {
    const threadPending = activeThreads.reduce(
      (sum, t) => sum + (t.pendingInteractionCount ?? 0),
      0,
    );
    return state.approvals.length + threadPending;
  }, [state.approvals.length, activeThreads]);

  async function handleOpenWorkspaceModule(module: WorkspaceModuleId) {
    if (!inTauri) {
      cockpitStore.showToast(
        `Launch desktop app to open ${module.toUpperCase()}`,
      );
      return;
    }
    try {
      await cockpitStore.openWorkspaceRoute(activeWorkspaceId, { module });
    } catch (err) {
      cockpitStore.showToast(
        err instanceof Error ? err.message : `Failed to open ${module}`,
      );
    }
  }

  async function handlePairSubmit(e: React.FormEvent) {
    e.preventDefault();
    const token = pairToken.trim();
    const name = pairName.trim();
    const baseUrl = pairUrl.trim();
    if (!name || !baseUrl || !token) return;
    setPairToken("");
    try {
      await cockpitStore.pairWorkspace({ name, baseUrl, token });
      setPairName("");
      setShowPairModal(false);
      cockpitStore.showToast(`Paired ${name}`);
    } catch (err) {
      cockpitStore.showToast(
        err instanceof Error ? err.message : "Failed to pair workspace",
      );
    }
  }

  async function handleMigrationCompleted(result: MigrateLocalToCloudResponse) {
    await cockpitStore.refreshConnections();
    await cockpitStore.selectWorkspace(result.workspaceId);
    cockpitStore.setInlineView("threads");
    cockpitStore.showToast(`Migrated workspace to ${result.workspaceUrl}`);
  }

  const pairBusy = state.operationsByKey["pair"]?.busy ?? false;
  const createBusy =
    state.operationsByKey[`thread:create:${activeWorkspaceId}`]?.busy ?? false;

  return (
    <div className="win">
      <div className="left">
        <div className="lbody">
          <Rail
            activeInlineView={state.activeInlineView}
            pendingApprovalsCount={pendingApprovalsCount}
            onSelectInlineView={(view) => {
              setSubNavIndex(0);
              cockpitStore.setInlineView(view);
            }}
            onOpenWorkspaceModule={(mod) => void handleOpenWorkspaceModule(mod)}
          />
          <Sidebar
            activeInlineView={state.activeInlineView}
            workspaces={workspaceOptions}
            activeWorkspaceId={activeWorkspaceId}
            localStatus={state.localStatus}
            threads={activeThreads}
            activeThreadId={activeThreadId}
            creatingThread={createBusy}
            refreshingConnections={
              state.operationsByKey["refresh:connections"]?.busy ?? false
            }
            activeTurnsCount={state.activeTurnsCount}
            keepAwakeActive={state.keepAwakeActive}
            onSelectWorkspace={(wsId) => void cockpitStore.selectWorkspace(wsId)}
            onRefreshConnections={() =>
              void cockpitStore.forceRefreshConnections()
            }
            onOpenPairModal={() => setShowPairModal(true)}
            onOpenSearch={() => setShowSearch(true)}
            onCreateThread={() => {
              const firstAvailable = providers.find(
                (p) => state.providerHealthById[p.id]?.available !== false,
              );
              const firstProviderId = firstAvailable?.id ?? providers[0]?.id;
              void cockpitStore.createThread({
                workspaceConnectionId: activeWorkspaceId,
                ...(firstProviderId ? { providerId: firstProviderId } : {}),
              });
            }}
            onSelectThread={(threadId) =>
              void cockpitStore.selectThread(threadId)
            }
            onArchiveThread={(threadId) =>
              void cockpitStore.archiveThread(threadId, true)
            }
            subNavIndex={subNavIndex}
            onSelectSubNav={setSubNavIndex}
          />
        </div>
      </div>

      {state.activeInlineView === "threads" ? (
        <>
          <ThreadCanvas
            workspaceName={activeWorkspaceOption.name}
            workspaceId={activeWorkspaceId}
            thread={activeThread}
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
                  ...(opts.attachments ? { attachments: opts.attachments } : {}),
                });
              }
            }}
            onSendTurn={async (text, providerId, attachments) => {
              if (!activeThread) return;
              await cockpitStore.sendTurn({
                threadId: activeThread.id,
                text,
                ...(providerId ? { providerId } : {}),
                ...(attachments ? { attachments } : {}),
              });
            }}
            onEnqueueFollowUp={async (text, attachments) => {
              if (!activeThread) return;
              await cockpitStore.enqueueFollowUp({
                threadId: activeThread.id,
                text,
                ...(attachments ? { attachments } : {}),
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
              if (!activeThread) return;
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
            onOpenRecord={(rec) => {
              void cockpitStore.openWorkspaceRoute(activeWorkspaceId, {
                module: rec.module,
                recordType: rec.entity,
                recordId: rec.recordId,
              });
            }}
          />
        </>
      ) : state.activeInlineView === "approvals" ? (
        <ApprovalsInlineView
          workspaceName={activeWorkspaceOption.name}
          approvals={state.approvals}
          subNavIndex={subNavIndex}
          operationsByKey={state.operationsByKey}
          onResolve={(item, decision) =>
            void cockpitStore.resolveWorkspaceApproval(item, decision)
          }
          onRefresh={() =>
            void cockpitStore.refreshOperationalLists(activeWorkspaceId)
          }
        />
      ) : state.activeInlineView === "automations" ? (
        <AutomationsInlineView
          workspaceName={activeWorkspaceOption.name}
          automations={state.automations}
          runs={state.runs}
          subNavIndex={subNavIndex}
          onRefresh={() =>
            void cockpitStore.refreshOperationalLists(activeWorkspaceId)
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
            providerUsageById={state.providerUsageById}
            grantedFolders={state.grantedFolders}
            cliProbes={state.cliProbes}
            providerOverrides={state.providerOverrides}
            deviceGrants={state.deviceGrants}
            operationsByKey={state.operationsByKey}
            onStartLocal={() => cockpitStore.startLocalMode()}
            onStopLocal={() => cockpitStore.stopLocalMode()}
            onOpenLocalWindow={() =>
              cockpitStore.openWorkspaceRoute("local")
            }
            onOpenPairModal={() => setShowPairModal(true)}
            onOpenMoveToCloud={() => setShowMoveToCloud(true)}
            onOpenWorkspaceWindow={(wsId) =>
              cockpitStore.openWorkspaceRoute(wsId)
            }
            onUnpairWorkspace={(wsId) => cockpitStore.unpairWorkspace(wsId)}
            onRefreshConnections={() =>
              cockpitStore.forceRefreshConnections()
            }
            onRetrySidecar={() => cockpitStore.retrySidecar()}
            onAddGrantedFolder={() => cockpitStore.addGrantedFolder()}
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
              ]);
            }}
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

      {showPairModal && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="pair-workspace-title"
        >
          <div className="modal-card">
            <div
              className="actions-inline"
              style={{ justifyContent: "space-between", marginBottom: 12 }}
            >
              <h2 id="pair-workspace-title" style={{ margin: 0 }}>
                Pair Cloud Workspace
              </h2>
              <button
                type="button"
                className="btn"
                onClick={() => setShowPairModal(false)}
              >
                Close
              </button>
            </div>
            <form
              className="row-list"
              onSubmit={(e) => void handlePairSubmit(e)}
            >
              <label className="field-label">
                Workspace Name
                <input
                  type="text"
                  placeholder="Northstar Studio"
                  value={pairName}
                  onChange={(e) => setPairName(e.target.value)}
                  required
                />
              </label>
              <label className="field-label">
                Workspace URL
                <input
                  type="url"
                  placeholder="https://workspace.example.com"
                  value={pairUrl}
                  onChange={(e) => setPairUrl(e.target.value)}
                  required
                />
              </label>
              <label className="field-label">
                Personal AI Token (stored in OS Keychain)
                <input
                  type="password"
                  placeholder="oe_user_..."
                  value={pairToken}
                  onChange={(e) => setPairToken(e.target.value)}
                  autoComplete="off"
                  required
                />
              </label>
              <div className="acts">
                <button
                  type="button"
                  className="btn"
                  onClick={() => setShowPairModal(false)}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="btn p"
                  disabled={!inTauri || pairBusy}
                >
                  {pairBusy ? "Pairing..." : "Pair workspace"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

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

function ApprovalsInlineView({
  workspaceName,
  approvals,
  subNavIndex,
  operationsByKey,
  onResolve,
  onRefresh,
}: {
  readonly workspaceName: string;
  readonly approvals: readonly ApprovalWithWorkspace[];
  readonly subNavIndex: number;
  readonly operationsByKey: Readonly<Record<string, { busy: boolean; error: string | null }>>;
  readonly onResolve: (
    item: ApprovalWithWorkspace,
    decision: "approve" | "reject",
  ) => void;
  readonly onRefresh: () => void;
}) {
  const pending = approvals.filter((a) => a.approval.status === "pending");
  const history = approvals.filter((a) => a.approval.status !== "pending");
  const shown = subNavIndex === 1 ? history : pending;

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
            const isPending = item.approval.status === "pending";
            if (!isPending) {
              return (
                <div key={item.approval.id} className="done">
                  {item.approval.status === "approved" && (
                    <CockpitIcon name="check" size={14} />
                  )}
                  <span>
                    <b>{item.approval.action}</b> · {item.approval.status} (
                    {item.workspaceName})
                  </span>
                </div>
              );
            }
            return (
              <div key={item.approval.id} className="card">
                <div className="lab">
                  <span>Needs your approval</span>
                </div>
                <div className="ct">{item.approval.action}</div>
                <dl className="kv">
                  <dt>Workspace</dt>
                  <dd>{item.workspaceName}</dd>
                  <dt>Risk tier</dt>
                  <dd>{item.approval.riskTier}</dd>
                  {item.approval.reason && (
                    <>
                      <dt>Reason</dt>
                      <dd>{item.approval.reason}</dd>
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
                  <span className="hint">Only you can approve this.</span>
                </div>
              </div>
            );
          })
        )}
      </div>
    </section>
  );
}

function AutomationsInlineView({
  workspaceName,
  automations,
  runs,
  subNavIndex,
  onRefresh,
}: {
  readonly workspaceName: string;
  readonly automations: readonly {
    workspaceId: string;
    workspaceName: string;
    schedule: {
      id: string;
      name: string;
      scheduleKind: string;
      cronExpression: string | null;
      timeZone: string;
      runAt: string | null;
      executionTarget: string;
      mode: string;
      enabled: boolean;
      lastOutcome: string | null;
    };
  }[];
  readonly runs: readonly {
    id: string;
    title: string;
    workspaceName: string;
    status: string;
    target: string;
    summary: string | null;
    error: string | null;
  }[];
  readonly subNavIndex: number;
  readonly onRefresh: () => void;
}) {
  return (
    <section className="main" aria-label="Automations">
      <header className="topbar">
        <h2>
          Automations{" "}
          <span className="crumb">
            / {subNavIndex === 1 ? "Recent runs" : "Schedules"}
          </span>
        </h2>
        <span className="sp" />
        <button type="button" className="btn" onClick={onRefresh}>
          Refresh
        </button>
      </header>
      <div className="page">
        <div className="sub">
          Scheduled work and recent runs across {workspaceName}.
        </div>
        {subNavIndex === 0 ? (
          automations.length === 0 ? (
            <div style={{ color: "var(--muted)", padding: "28px 0", textAlign: "center" }}>
              No scheduled automations found.
            </div>
          ) : (
            <table className="tbl">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Schedule</th>
                  <th>Target</th>
                  <th className="r">Status</th>
                </tr>
              </thead>
              <tbody>
                {automations.map((entry) => (
                  <tr key={entry.schedule.id}>
                    <td>{entry.schedule.name}</td>
                    <td style={{ color: "var(--muted)" }}>
                      {entry.schedule.scheduleKind === "cron"
                        ? `${entry.schedule.cronExpression ?? ""} (${entry.schedule.timeZone})`
                        : `Once at ${entry.schedule.runAt ?? "scheduled"}`}
                    </td>
                    <td style={{ color: "var(--muted)" }}>
                      {entry.schedule.executionTarget}
                    </td>
                    <td className="r">
                      <span className="st">
                        {entry.schedule.lastOutcome ??
                          (entry.schedule.enabled ? "enabled" : "disabled")}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )
        ) : runs.length === 0 ? (
          <div style={{ color: "var(--muted)", padding: "28px 0", textAlign: "center" }}>
            No recent runs recorded.
          </div>
        ) : (
          <table className="tbl">
            <thead>
              <tr>
                <th>Run</th>
                <th>Workspace</th>
                <th>Target</th>
                <th className="r">Status</th>
              </tr>
            </thead>
            <tbody>
              {runs.map((run) => (
                <tr key={run.id}>
                  <td>
                    <div>{run.title}</div>
                    {run.summary && (
                      <div className="muted">{run.summary}</div>
                    )}
                    {run.error && (
                      <div className="muted" style={{ color: "var(--danger)" }}>
                        {run.error}
                      </div>
                    )}
                  </td>
                  <td style={{ color: "var(--muted)" }}>{run.workspaceName}</td>
                  <td style={{ color: "var(--muted)" }}>{run.target}</td>
                  <td className="r">
                    <span className="st">{run.status}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </section>
  );
}
