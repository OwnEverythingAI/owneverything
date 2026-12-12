import { useCallback, useEffect, useMemo, useState } from "react";
import { LocalOnboarding } from "./LocalOnboarding.tsx";
import { MoveToCloudModal } from "./MoveToCloudModal.tsx";
import { desktopIpc, isTauriRuntime } from "./ipc.ts";
import type {
  ApprovalNotificationEvent,
  ApprovalWithWorkspace,
  CliProbeResult,
  LocalModeStatus,
  MigrateLocalToCloudResponse,
  PairedRunSummary,
  RunUpdateEvent,
  ScheduledJobWithWorkspace,
  WorkspaceSummary,
  WorkspaceSyncStateEvent,
} from "./types.ts";

type CockpitTab = "approvals" | "automations" | "local" | "settings";

export function App() {
  const inTauri = isTauriRuntime();
  const [activeTab, setActiveTab] = useState<CockpitTab>("approvals");
  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[]>([]);
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string>("all");
  const [approvals, setApprovals] = useState<ApprovalWithWorkspace[]>([]);
  const [automations, setAutomations] = useState<ScheduledJobWithWorkspace[]>([]);
  const [runs, setRuns] = useState<PairedRunSummary[]>([]);
  const [grantedFolders, setGrantedFolders] = useState<string[]>([]);
  const [cliProbes, setCliProbes] = useState<CliProbeResult[]>([]);
  const [localStatus, setLocalStatus] = useState<LocalModeStatus | null>(null);
  const [busy, setBusy] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [migrationBanner, setMigrationBanner] = useState<string | null>(null);

  const [showPairForm, setShowPairForm] = useState<boolean>(false);
  const [showMoveToCloud, setShowMoveToCloud] = useState<boolean>(false);
  const [pairName, setPairName] = useState<string>("");
  const [pairUrl, setPairUrl] = useState<string>("https://workspace.example.com");
  const [pairToken, setPairToken] = useState<string>("");

  const filterWorkspaceId =
    selectedWorkspaceId === "all" || selectedWorkspaceId === "local"
      ? undefined
      : selectedWorkspaceId;

  const refreshData = useCallback(async () => {
    if (!inTauri) return;
    setBusy(true);
    setError(null);
    try {
      const [wsList, folders, local] = await Promise.all([
        desktopIpc.listWorkspaces(),
        desktopIpc.listGrantedFolders(),
        desktopIpc.getLocalModeStatus().catch(() => null),
      ]);
      setWorkspaces(wsList);
      setGrantedFolders(folders);
      setLocalStatus(local);

      if (wsList.length > 0) {
        const [approvalRows, automationRows, runRows] = await Promise.all([
          desktopIpc.listApprovals(filterWorkspaceId),
          desktopIpc.listAutomations(filterWorkspaceId),
          desktopIpc.listRuns(filterWorkspaceId),
        ]);
        setApprovals(approvalRows);
        setAutomations(automationRows);
        setRuns(runRows);
      } else {
        setApprovals([]);
        setAutomations([]);
        setRuns([]);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to refresh Cockpit");
    } finally {
      setBusy(false);
    }
  }, [filterWorkspaceId, inTauri]);

  const refreshCliProbes = useCallback(async () => {
    if (!inTauri) return;
    try {
      const probes = await desktopIpc.probeClis();
      setCliProbes(probes);
    } catch (err) {
      setError(err instanceof Error ? err.message : "CLI probe failed");
    }
  }, [inTauri]);

  useEffect(() => {
    void refreshData();
    void refreshCliProbes();
  }, [refreshData, refreshCliProbes]);

  useEffect(() => {
    if (!inTauri) return;
    let active = true;
    const unlisteners: Array<() => void> = [];

    void Promise.all([
      desktopIpc.listen<ApprovalNotificationEvent>(
        "desktop://approval-notification",
        () => {
          if (!active) return;
          void refreshData();
        },
      ),
      desktopIpc.listen<RunUpdateEvent>("desktop://run-update", () => {
        if (!active) return;
        void refreshData();
      }),
      desktopIpc.listen<WorkspaceSyncStateEvent>(
        "desktop://sync-state",
        (payload) => {
          if (!active) return;
          setWorkspaces((prev) =>
            prev.map((ws) =>
              ws.id === payload.workspaceId
                ? {
                    ...ws,
                    connected: payload.connected,
                    lastSyncAt: payload.lastSyncAt,
                    lastError: payload.lastError,
                  }
                : ws,
            ),
          );
        },
      ),
      desktopIpc.listen("desktop://invalidation", () => {
        if (!active) return;
        void refreshData();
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
  }, [inTauri, refreshData]);

  const activeWorkspace = useMemo(
    () => workspaces.find((w) => w.id === selectedWorkspaceId) ?? null,
    [selectedWorkspaceId, workspaces],
  );

  async function handlePairSubmit(e: React.FormEvent) {
    e.preventDefault();
    const token = pairToken.trim();
    const name = pairName.trim();
    const baseUrl = pairUrl.trim();
    if (!name || !baseUrl || !token) return;

    setBusy(true);
    setError(null);
    // Clear raw token from React state immediately before/during IPC send.
    setPairToken("");
    try {
      const paired = await desktopIpc.pairWorkspace({ name, baseUrl, token });
      setPairName("");
      setShowPairForm(false);
      setSelectedWorkspaceId(paired.id);
      await refreshData();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to pair workspace");
    } finally {
      setBusy(false);
    }
  }

  async function handleUnpair(workspaceId: string) {
    setBusy(true);
    setError(null);
    try {
      await desktopIpc.unpairWorkspace(workspaceId);
      if (selectedWorkspaceId === workspaceId) {
        setSelectedWorkspaceId("all");
      }
      await refreshData();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to unpair");
    } finally {
      setBusy(false);
    }
  }

  async function handleResolveApproval(
    item: ApprovalWithWorkspace,
    decision: "approve" | "reject",
  ) {
    setBusy(true);
    setError(null);
    try {
      await desktopIpc.resolveApproval({
        workspaceId: item.workspaceId,
        approvalId: item.approval.id,
        decision,
        expectedVersion: item.approval.version,
      });
      await refreshData();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to resolve approval",
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleAddFolder() {
    setError(null);
    try {
      const picked = await desktopIpc.pickDirectory();
      if (!picked) return;
      const updated = await desktopIpc.addGrantedFolder(picked);
      setGrantedFolders(updated);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to add folder");
    }
  }

  async function handleRemoveFolder(folderPath: string) {
    setError(null);
    try {
      const updated = await desktopIpc.removeGrantedFolder(folderPath);
      setGrantedFolders(updated);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to remove folder");
    }
  }

  async function handleStartLocal() {
    setBusy(true);
    setError(null);
    try {
      const next = await desktopIpc.startLocalMode();
      setLocalStatus(next);
      setSelectedWorkspaceId("local");
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to start Local Mode",
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleStopLocal() {
    setBusy(true);
    setError(null);
    try {
      const next = await desktopIpc.stopLocalMode();
      setLocalStatus(next);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to stop Local Mode",
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleOpenLocalWindow() {
    setError(null);
    try {
      await desktopIpc.openLocalWorkspaceWindow();
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Failed to open Local Workspace window",
      );
    }
  }

  async function handleMigrationCompleted(result: MigrateLocalToCloudResponse) {
    setMigrationBanner(
      `Migrated Local Workspace to ${result.workspaceUrl} (${result.organizationId}) and switched Desktop to Paired Mode.`,
    );
    setSelectedWorkspaceId(result.workspaceId);
    setActiveTab("approvals");
    await refreshData();
  }

  const localIsRunning = Boolean(
    localStatus?.pgRunning && localStatus?.nodeRunning,
  );

  return (
    <div className="cockpit-shell">
      <aside className="workspace-rail">
        <div className="rail-header">
          <h1 className="rail-title">OwnEverything</h1>
          <button
            type="button"
            className="small"
            onClick={() => setShowPairForm((v) => !v)}
          >
            {showPairForm ? "Cancel" : "+ Pair"}
          </button>
        </div>

        {showPairForm && (
          <form className="pair-form" onSubmit={(e) => void handlePairSubmit(e)}>
            <label className="field-label">
              Workspace Name
              <input
                type="text"
                placeholder="Studio Workspace"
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
            <button type="submit" className="primary" disabled={busy}>
              Pair Workspace
            </button>
          </form>
        )}

        <div className="workspace-list">
          <div
            className={`workspace-card ${selectedWorkspaceId === "all" ? "active" : ""}`}
            onClick={() => setSelectedWorkspaceId("all")}
          >
            <div className="workspace-card-top">
              <span className="workspace-name">All Workspaces</span>
              <span className="badge">
                {workspaces.length + (localStatus?.initialized ? 1 : 0)}
              </span>
            </div>
            <span className="workspace-url">
              Unified Approvals &amp; Local Runner
            </span>
          </div>

          <div
            className={`workspace-card ${selectedWorkspaceId === "local" ? "active" : ""}`}
            onClick={() => {
              setSelectedWorkspaceId("local");
              setActiveTab("local");
            }}
          >
            <div className="workspace-card-top">
              <span className="workspace-name">Local Workspace</span>
              <span
                className={`status-dot ${localIsRunning ? "connected" : ""}`}
                title={localIsRunning ? "Local PG 17 + Node running" : "Stopped"}
              />
            </div>
            <span className="workspace-url">
              {localStatus?.localOrigin ?? "Embedded PG 17 (127.0.0.1)"}
            </span>
            <div className="workspace-meta">
              <span>mode: local</span>
              <span>{localIsRunning ? "Running" : "Stopped"}</span>
            </div>
            <div
              className="actions-inline"
              onClick={(e) => e.stopPropagation()}
            >
              {localIsRunning ? (
                <>
                  <button
                    type="button"
                    className="small"
                    disabled={!inTauri || busy}
                    onClick={() => void handleOpenLocalWindow()}
                  >
                    Open Web App
                  </button>
                  <button
                    type="button"
                    className="small"
                    disabled={!inTauri || busy}
                    onClick={() => void handleStopLocal()}
                  >
                    Stop
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="small primary"
                  disabled={!inTauri || busy}
                  onClick={() => void handleStartLocal()}
                >
                  Start Local
                </button>
              )}
              {localStatus?.initialized && (
                <button
                  type="button"
                  className="small"
                  disabled={!inTauri || busy}
                  onClick={() => setShowMoveToCloud(true)}
                >
                  Move to Cloud
                </button>
              )}
            </div>
          </div>

          {workspaces.map((ws) => (
            <div
              key={ws.id}
              className={`workspace-card ${selectedWorkspaceId === ws.id ? "active" : ""}`}
              onClick={() => setSelectedWorkspaceId(ws.id)}
            >
              <div className="workspace-card-top">
                <span className="workspace-name">{ws.name}</span>
                <span
                  className={`status-dot ${ws.connected ? "connected" : ""}`}
                  title={ws.connected ? "SSE connected" : "Disconnected"}
                />
              </div>
              <span className="workspace-url">{ws.baseUrl}</span>
              <div className="workspace-meta">
                <span>{ws.hasToken ? "Keychain OK" : "No Token"}</span>
                <span>{ws.connected ? "Synced" : "Offline"}</span>
              </div>
              {ws.lastError && (
                <div className="muted" style={{ color: "var(--danger)" }}>
                  {ws.lastError}
                </div>
              )}
              <div
                className="actions-inline"
                onClick={(e) => e.stopPropagation()}
              >
                <button
                  type="button"
                  className="small"
                  onClick={() => void desktopIpc.openWorkspaceWindow(ws.id)}
                >
                  Open Web App
                </button>
                <button
                  type="button"
                  className="small danger"
                  onClick={() => void handleUnpair(ws.id)}
                >
                  Unpair
                </button>
              </div>
            </div>
          ))}
        </div>
      </aside>

      <main className="main-pane">
        <header className="topbar">
          <div className="tabs">
            <button
              type="button"
              className={`tab-btn ${activeTab === "approvals" ? "active" : ""}`}
              onClick={() => setActiveTab("approvals")}
            >
              Approvals Inbox ({approvals.length})
            </button>
            <button
              type="button"
              className={`tab-btn ${activeTab === "automations" ? "active" : ""}`}
              onClick={() => setActiveTab("automations")}
            >
              Threads &amp; Automations ({automations.length})
            </button>
            <button
              type="button"
              className={`tab-btn ${activeTab === "local" ? "active" : ""}`}
              onClick={() => setActiveTab("local")}
            >
              Local Workspace
            </button>
            <button
              type="button"
              className={`tab-btn ${activeTab === "settings" ? "active" : ""}`}
              onClick={() => setActiveTab("settings")}
            >
              Local Runner &amp; Folders
            </button>
          </div>
          <div className="actions-inline">
            {selectedWorkspaceId === "local" && localIsRunning && (
              <button
                type="button"
                onClick={() => void handleOpenLocalWindow()}
              >
                Open Local Web App
              </button>
            )}
            {activeWorkspace && (
              <button
                type="button"
                onClick={() =>
                  void desktopIpc.openWorkspaceWindow(activeWorkspace.id)
                }
              >
                Open {activeWorkspace.name}
              </button>
            )}
            <button
              type="button"
              onClick={() => void refreshData()}
              disabled={busy || !inTauri}
            >
              {busy ? "Syncing..." : "Refresh"}
            </button>
          </div>
        </header>

        <section className="content">
          {!inTauri && (
            <div className="banner error">
              Tauri desktop runtime not detected. Remote workspace sync, OS
              Keychain storage, and local CLI execution are disabled outside the
              OwnEverything Desktop shell.
            </div>
          )}

          {error && <div className="banner error">{error}</div>}
          {migrationBanner && <div className="banner">{migrationBanner}</div>}

          {(activeTab === "local" ||
            (activeTab === "approvals" && workspaces.length === 0)) && (
            <LocalOnboarding
              inTauri={inTauri}
              busy={busy}
              status={localStatus}
              onStartLocal={handleStartLocal}
              onStopLocal={handleStopLocal}
              onOpenLocalWindow={handleOpenLocalWindow}
              onOpenPairForm={() => setShowPairForm(true)}
              onOpenMoveToCloud={() => setShowMoveToCloud(true)}
            />
          )}

          {activeTab === "approvals" && (
            <div className="card">
              <h2>Pending Approvals &amp; Resumable Checkpoints</h2>
              {approvals.length === 0 ? (
                <p className="muted">
                  No pending approvals across selected paired workspaces.
                </p>
              ) : (
                <div className="row-list">
                  {approvals.map((item) => {
                    const cp = item.approval.checkpoint;
                    return (
                      <div key={item.approval.id} className="item-row">
                        <div>
                          <div className="actions-inline">
                            <strong>{item.approval.action}</strong>
                            <span className="badge warn">
                              {item.approval.riskTier}
                            </span>
                            <span className="badge">{item.workspaceName}</span>
                          </div>
                          {item.approval.reason && (
                            <div className="muted">{item.approval.reason}</div>
                          )}
                          {cp && (
                            <div style={{ marginTop: 6 }}>
                              <div>
                                <strong>Checkpoint:</strong> {cp.stepTitle}{" "}
                                (step {cp.stepIndex + 1}/{cp.totalSteps})
                              </div>
                              <div className="mono">{cp.commandPreview}</div>
                              {cp.workingDir && (
                                <div className="muted mono">
                                  cwd: {cp.workingDir}
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                        <div className="actions-inline">
                          <button
                            type="button"
                            className="primary small"
                            disabled={busy}
                            onClick={() =>
                              void handleResolveApproval(item, "approve")
                            }
                          >
                            Approve
                          </button>
                          <button
                            type="button"
                            className="danger small"
                            disabled={busy}
                            onClick={() =>
                              void handleResolveApproval(item, "reject")
                            }
                          >
                            Reject
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {activeTab === "automations" && (
            <>
              <div className="card">
                <h2>Scheduled Automations</h2>
                {automations.length === 0 ? (
                  <p className="muted">
                    No scheduled automations found for selected workspaces.
                  </p>
                ) : (
                  <div className="row-list">
                    {automations.map((entry) => (
                      <div key={entry.schedule.id} className="item-row">
                        <div>
                          <div className="actions-inline">
                            <strong>{entry.schedule.name}</strong>
                            <span className="badge">{entry.workspaceName}</span>
                            <span className="badge">
                              {entry.schedule.executionTarget}
                            </span>
                            <span className="badge">{entry.schedule.mode}</span>
                          </div>
                          <div className="muted">
                            {entry.schedule.scheduleKind === "cron"
                              ? `${entry.schedule.cronExpression} (${entry.schedule.timeZone})`
                              : `Once at ${entry.schedule.runAt ?? "scheduled"}`}
                            {entry.schedule.nextRunAt
                              ? ` • Next: ${entry.schedule.nextRunAt}`
                              : ""}
                          </div>
                        </div>
                        <span
                          className={`badge ${entry.schedule.lastOutcome === "failed" ? "danger" : "ok"}`}
                        >
                          {entry.schedule.lastOutcome ??
                            (entry.schedule.enabled ? "enabled" : "disabled")}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="card">
                <h2>Recent Runs &amp; Threads</h2>
                {runs.length === 0 ? (
                  <p className="muted">No recent runs recorded.</p>
                ) : (
                  <div className="row-list">
                    {runs.map((run) => (
                      <div key={run.id} className="item-row">
                        <div>
                          <div className="actions-inline">
                            <strong>{run.title}</strong>
                            <span className="badge">{run.workspaceName}</span>
                            <span className="badge">{run.target}</span>
                          </div>
                          {run.summary && (
                            <div className="muted">{run.summary}</div>
                          )}
                          {run.error && (
                            <div
                              className="muted"
                              style={{ color: "var(--danger)" }}
                            >
                              {run.error}
                            </div>
                          )}
                        </div>
                        <span
                          className={`badge ${run.status === "failed" ? "danger" : run.status === "paused_approval" ? "warn" : "ok"}`}
                        >
                          {run.status}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}

          {activeTab === "settings" && (
            <>
              <div className="card">
                <div className="actions-inline" style={{ justifyContent: "space-between", marginBottom: 10 }}>
                  <h2 style={{ margin: 0 }}>Granted Local Folders</h2>
                  <button
                    type="button"
                    className="primary small"
                    disabled={!inTauri}
                    onClick={() => void handleAddFolder()}
                  >
                    + Grant Folder
                  </button>
                </div>
                {grantedFolders.length === 0 ? (
                  <p className="muted">
                    No folders granted yet. Local CLI and script runners fail
                    closed until you explicitly grant a working folder.
                  </p>
                ) : (
                  <div className="row-list">
                    {grantedFolders.map((folder) => (
                      <div key={folder} className="item-row">
                        <span className="mono">{folder}</span>
                        <button
                          type="button"
                          className="small danger"
                          onClick={() => void handleRemoveFolder(folder)}
                        >
                          Revoke
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="card">
                <div className="actions-inline" style={{ justifyContent: "space-between", marginBottom: 10 }}>
                  <h2 style={{ margin: 0 }}>Local CLI Runner Presets</h2>
                  <button
                    type="button"
                    className="small"
                    disabled={!inTauri}
                    onClick={() => void refreshCliProbes()}
                  >
                    Re-probe CLIs
                  </button>
                </div>
                <div className="row-list">
                  {cliProbes.map((probe) => (
                    <div key={probe.preset} className="item-row">
                      <div>
                        <div className="actions-inline">
                          <strong>{probe.preset}</strong>
                          <span className="mono muted">{probe.command}</span>
                        </div>
                        <div className="muted">
                          {probe.available
                            ? probe.version ?? "Available"
                            : probe.error ?? "Not installed"}
                        </div>
                      </div>
                      <span
                        className={`badge ${probe.available ? "ok" : "warn"}`}
                      >
                        {probe.available ? "Ready" : "Unavailable"}
                      </span>
                    </div>
                  ))}
                </div>
              </div>

              <div className="card">
                <h3>Security Isolation</h3>
                <div className="muted">
                  Cockpit CSP locks network egress to <code>self</code>; remote
                  workspace WebViews run with zero Tauri IPC and pinned{" "}
                  <code>on_navigation</code> origins; tokens stay in OS Keychain
                  and are piped only to the Node sidecar over stdin/stdout.
                </div>
              </div>
            </>
          )}
        </section>
      </main>

      <MoveToCloudModal
        open={showMoveToCloud}
        inTauri={inTauri}
        onClose={() => setShowMoveToCloud(false)}
        onCompleted={handleMigrationCompleted}
      />
    </div>
  );
}
