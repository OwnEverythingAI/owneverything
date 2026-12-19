import { useEffect, useState } from "react";
import { LocalOnboarding } from "../LocalOnboarding.tsx";
import type {
  ByokCredentialStatus,
  ByokProviderId,
  CliProbeResult,
  DeviceExecutionGrant,
  DriverCapabilities,
  DriverHealth,
  LocalModeStatus,
  NotificationPrefs,
  OperationState,
  ProviderOverridesMap,
  ProviderModelDiscoveryEntry,
  ProviderUsageResult,
  SidecarStatusEvent,
  WorkspaceConnection,
  WorkspaceSummary,
} from "../types.ts";

const BYOK_PROVIDERS: ReadonlyArray<{
  readonly id: ByokProviderId;
  readonly label: string;
  readonly placeholder: string;
}> = [
  { id: "anthropic", label: "Anthropic", placeholder: "sk-ant-..." },
  { id: "openai", label: "OpenAI", placeholder: "sk-..." },
  { id: "google", label: "Google Gemini", placeholder: "AIza..." },
];

const DEFAULT_NOTIFICATION_PREFS: NotificationPrefs = {
  enabled: true,
  notifyOnCompletion: true,
  notifyOnFailure: true,
  notifyWhenFocused: false,
};

const OVERRIDE_PROVIDER_IDS = [
  { id: "codex", label: "Codex CLI (codex)" },
  { id: "agy", label: "Antigravity CLI (agy)" },
  { id: "gemini", label: "Gemini CLI (gemini)" },
  { id: "claude", label: "Claude Code CLI (claude)" },
] as const;

const USAGE_PROVIDER_IDS = [
  { id: "agy", label: "Antigravity (agy)" },
  { id: "codex", label: "Codex (codex)" },
  { id: "claude", label: "Claude Code (claude)" },
] as const;

export interface SettingsViewProps {
  readonly inTauri: boolean;
  readonly localStatus: LocalModeStatus | null;
  readonly sidecarStatus: SidecarStatusEvent | null;
  readonly activeWorkspaceId: string;
  readonly workspaces: readonly WorkspaceSummary[];
  readonly connections: readonly WorkspaceConnection[];
  readonly providers: readonly DriverCapabilities[];
  readonly providerHealthById: Readonly<Record<string, DriverHealth>>;
  readonly providerCatalogs?: Readonly<
    Record<string, ProviderModelDiscoveryEntry>
  >;
  readonly providerUsageById: Readonly<Record<string, ProviderUsageResult>>;
  readonly grantedFolders: readonly string[];
  readonly cliProbes: readonly CliProbeResult[];
  readonly providerOverrides: ProviderOverridesMap;
  readonly byokCredentials: readonly ByokCredentialStatus[];
  readonly deviceGrants: readonly DeviceExecutionGrant[];
  readonly notificationPrefs: NotificationPrefs | null;
  readonly keepRunningInTray: boolean;
  readonly operationsByKey: Readonly<Record<string, OperationState>>;
  readonly onStartLocal: () => Promise<void>;
  readonly onStopLocal: () => Promise<void>;
  readonly onOpenLocalWindow: () => Promise<void>;
  readonly onOpenPairModal: () => void;
  readonly onOpenMoveToCloud: () => void;
  readonly onOpenWorkspaceWindow: (workspaceId: string) => Promise<void>;
  readonly onUnpairWorkspace: (workspaceId: string) => Promise<void>;
  readonly onRefreshConnections: () => Promise<void>;
  readonly onRetrySidecar: () => Promise<void>;
  readonly onAddGrantedFolder: () => Promise<void>;
  readonly onRemoveGrantedFolder: (path: string) => Promise<void>;
  readonly onSaveProviderOverrides: (
    overrides: ProviderOverridesMap,
  ) => Promise<ProviderOverridesMap>;
  readonly onProbeProviders: () => Promise<void>;
  readonly onRefreshProviderModels?: () => Promise<void>;
  readonly onRefreshUsage: (
    providerId?: "agy" | "codex" | "claude",
  ) => Promise<unknown>;
  readonly onRefreshDeviceGrants: () => Promise<void>;
  readonly onGrantDeviceExecution: (params: {
    readonly workspaceId: string;
    readonly memberId: string;
    readonly scheduleId: string;
    readonly commandIdentity: string;
    readonly workingDir: string;
    readonly configVersion: string;
  }) => Promise<unknown>;
  readonly onRevokeDeviceExecution: (grantId: string) => Promise<void>;
  readonly onSaveNotificationPrefs: (
    prefs: NotificationPrefs,
    keepRunningInTray: boolean,
  ) => Promise<unknown>;
  readonly onSaveByokCredential: (
    providerId: ByokProviderId,
    apiKey: string,
  ) => Promise<unknown>;
  readonly onDeleteByokCredential: (providerId: ByokProviderId) => Promise<unknown>;
}

function connectionBadgeClass(status: WorkspaceConnection["status"]): string {
  if (status === "connected") return "ok";
  if (status === "auth_required" || status === "revoked") return "danger";
  return "warn";
}

function grantBadgeClass(status: DeviceExecutionGrant["status"]): string {
  if (status === "active") return "ok";
  if (status === "revoked") return "danger";
  return "warn";
}

export function SettingsView({
  inTauri,
  localStatus,
  sidecarStatus,
  activeWorkspaceId,
  workspaces,
  connections,
  providers,
  providerHealthById,
  providerCatalogs = {},
  providerUsageById,
  grantedFolders,
  cliProbes,
  providerOverrides,
  byokCredentials,
  deviceGrants,
  notificationPrefs,
  keepRunningInTray,
  operationsByKey,
  onStartLocal,
  onStopLocal,
  onOpenLocalWindow,
  onOpenPairModal,
  onOpenMoveToCloud,
  onOpenWorkspaceWindow,
  onUnpairWorkspace,
  onRefreshConnections,
  onRetrySidecar,
  onAddGrantedFolder,
  onRemoveGrantedFolder,
  onSaveProviderOverrides,
  onProbeProviders,
  onRefreshProviderModels,
  onRefreshUsage,
  onRefreshDeviceGrants,
  onGrantDeviceExecution,
  onRevokeDeviceExecution,
  onSaveNotificationPrefs,
  onSaveByokCredential,
  onDeleteByokCredential,
}: SettingsViewProps) {
  const [draftOverrides, setDraftOverrides] = useState<ProviderOverridesMap>(
    () => ({ ...providerOverrides }),
  );
  const [dirtyOverrides, setDirtyOverrides] = useState(false);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  const [grantScheduleId, setGrantScheduleId] = useState("");
  const [grantCommandIdentity, setGrantCommandIdentity] = useState("");
  const [grantWorkingDir, setGrantWorkingDir] = useState(
    () => grantedFolders[0] ?? "",
  );
  const [grantConfigVersion, setGrantConfigVersion] = useState("1");
  const [byokDraftKeys, setByokDraftKeys] = useState<
    Partial<Record<ByokProviderId, string>>
  >({});

  useEffect(() => {
    if (!dirtyOverrides) {
      setDraftOverrides({ ...providerOverrides });
    }
  }, [providerOverrides, dirtyOverrides]);

  useEffect(() => {
    if (!grantWorkingDir && grantedFolders[0]) {
      setGrantWorkingDir(grantedFolders[0]);
    }
  }, [grantedFolders, grantWorkingDir]);

  const localBusy =
    (operationsByKey["local:start"]?.busy ?? false) ||
    (operationsByKey["local:stop"]?.busy ?? false);
  const foldersBusy = operationsByKey["folders"]?.busy ?? false;
  const overridesOp = operationsByKey["providers:overrides"];
  const probeOp = operationsByKey["providers:probe"];
  const catalogOp = operationsByKey["providers:catalog"];
  const connOp = operationsByKey["refresh:connections"];

  useEffect(() => {
    if (inTauri && onRefreshProviderModels) {
      void onRefreshProviderModels().catch(() => {});
    }
  }, [inTauri]);
  const anyUsageBusy = USAGE_PROVIDER_IDS.some(
    (u) => operationsByKey[`providers:usage:${u.id}`]?.busy ?? false,
  );
  const retryOp = operationsByKey["sidecar:retry"];
  const grantsListOp = operationsByKey["deviceGrants:list"];
  const grantsCreateOp = operationsByKey["deviceGrants:grant"];
  const notifPrefsOp = operationsByKey["prefs:notifications"];

  const prefs = notificationPrefs ?? DEFAULT_NOTIFICATION_PREFS;
  const activeConnection = connections.find((c) => c.id === activeWorkspaceId);

  async function handleSaveOverrides(e: React.FormEvent) {
    e.preventDefault();
    setSavedNotice(null);
    const cleaned: ProviderOverridesMap = {};
    for (const [k, v] of Object.entries(draftOverrides)) {
      if (v.trim()) cleaned[k] = v.trim();
    }
    const saved = await onSaveProviderOverrides(cleaned);
    setDraftOverrides(saved);
    setDirtyOverrides(false);
    setSavedNotice("Provider paths saved.");
  }

  async function handleCreateGrant(e: React.FormEvent) {
    e.preventDefault();
    const scheduleId = grantScheduleId.trim();
    const commandIdentity = grantCommandIdentity.trim();
    const workingDir = grantWorkingDir.trim();
    const configVersion = grantConfigVersion.trim() || "1";
    if (!scheduleId || !commandIdentity || !workingDir) return;
    await onGrantDeviceExecution({
      workspaceId: activeWorkspaceId,
      memberId: activeConnection?.memberId ?? "owner",
      scheduleId,
      commandIdentity,
      workingDir,
      configVersion,
    });
    setGrantScheduleId("");
    setGrantCommandIdentity("");
  }

  return (
    <div className="page">
      <div className="sub">
        Local Mode, workspace connections, granted folders, device execution grants, and provider runtime diagnostics.
      </div>

      {sidecarStatus && sidecarStatus.status === "degraded" && (
        <div className="card recovery-card" style={{ marginBottom: 14 }} role="alert">
          <div
            className="actions-inline"
            style={{ justifyContent: "space-between", marginBottom: 6 }}
          >
            <div className="ct" style={{ margin: 0 }}>
              Thread Host Degraded
            </div>
            <button
              type="button"
              className="btn p"
              disabled={!inTauri || (retryOp?.busy ?? false)}
              onClick={() => void onRetrySidecar()}
            >
              {retryOp?.busy ? "Retrying..." : "Retry sidecar"}
            </button>
          </div>
          <div className="muted">
            {sidecarStatus.error ??
              sidecarStatus.reason ??
              "The desktop thread host stopped after repeated restarts."}
          </div>
          {retryOp?.error && (
            <div className="muted" style={{ color: "var(--danger)", marginTop: 6 }}>
              {retryOp.error}
            </div>
          )}
        </div>
      )}

      <LocalOnboarding
        inTauri={inTauri}
        busy={localBusy}
        status={localStatus}
        onStartLocal={onStartLocal}
        onStopLocal={onStopLocal}
        onOpenLocalWindow={onOpenLocalWindow}
        onOpenPairForm={onOpenPairModal}
        onOpenMoveToCloud={onOpenMoveToCloud}
      />

      <div className="card" style={{ marginTop: 14 }}>
        <div
          className="actions-inline"
          style={{ justifyContent: "space-between", marginBottom: 10 }}
        >
          <div className="ct" style={{ margin: 0 }}>
            Workspace Connections &amp; Paired Workspaces
          </div>
          <div className="actions-inline">
            <button
              type="button"
              className="btn"
              disabled={!inTauri || (connOp?.busy ?? false)}
              onClick={() => void onRefreshConnections()}
            >
              {connOp?.busy ? "Refreshing..." : "Refresh connections"}
            </button>
            <button
              type="button"
              className="btn p"
              onClick={onOpenPairModal}
            >
              + Pair workspace
            </button>
          </div>
        </div>

        {connections.length === 0 && workspaces.length === 0 ? (
          <p className="muted">No workspace connections registered yet.</p>
        ) : (
          <div className="row-list">
            {connections.map((conn) => {
              const ws = workspaces.find((w) => w.id === conn.id);
              const unpairBusy =
                operationsByKey[`unpair:${conn.id}`]?.busy ?? false;
              return (
                <div key={conn.id} className="item-row">
                  <div>
                    <div className="actions-inline">
                      <strong>{conn.name}</strong>
                      <span className={`badge ${connectionBadgeClass(conn.status)}`}>
                        {conn.status}
                      </span>
                      <span className="badge">{conn.kind}</span>
                      <span className="muted">
                        {conn.memberRole} · gen {conn.generation}
                      </span>
                    </div>
                    <div className="muted mono">{conn.baseUrl}</div>
                    {ws?.lastError && (
                      <div className="muted" style={{ color: "var(--danger)" }}>
                        {ws.lastError}
                      </div>
                    )}
                  </div>
                  <div className="actions-inline">
                    <button
                      type="button"
                      className="btn"
                      onClick={() =>
                        conn.kind === "local"
                          ? void onOpenLocalWindow()
                          : void onOpenWorkspaceWindow(conn.id)
                      }
                    >
                      Open Web App
                    </button>
                    {conn.kind === "paired" && (
                      <button
                        type="button"
                        className="btn danger"
                        disabled={unpairBusy}
                        onClick={() => void onUnpairWorkspace(conn.id)}
                      >
                        Unpair
                      </button>
                    )}
                  </div>
                </div>
              );
            })}

            {workspaces
              .filter((ws) => !connections.some((c) => c.id === ws.id))
              .map((ws) => {
                const unpairBusy =
                  operationsByKey[`unpair:${ws.id}`]?.busy ?? false;
                return (
                  <div key={ws.id} className="item-row">
                    <div>
                      <div className="actions-inline">
                        <strong>{ws.name}</strong>
                        <span className={`badge ${ws.connected ? "ok" : "warn"}`}>
                          {ws.connected ? "connected" : "offline"}
                        </span>
                      </div>
                      <div className="muted mono">{ws.baseUrl}</div>
                      {ws.lastError && (
                        <div className="muted" style={{ color: "var(--danger)" }}>
                          {ws.lastError}
                        </div>
                      )}
                    </div>
                    <div className="actions-inline">
                      <button
                        type="button"
                        className="btn"
                        onClick={() => void onOpenWorkspaceWindow(ws.id)}
                      >
                        Open Web App
                      </button>
                      <button
                        type="button"
                        className="btn danger"
                        disabled={unpairBusy}
                        onClick={() => void onUnpairWorkspace(ws.id)}
                      >
                        Unpair
                      </button>
                    </div>
                  </div>
                );
              })}
          </div>
        )}
      </div>

      <div className="card" style={{ marginTop: 14 }}>
        <div
          className="actions-inline"
          style={{ justifyContent: "space-between", marginBottom: 10 }}
        >
          <div className="ct" style={{ margin: 0 }}>
            Granted Local Folders
          </div>
          <button
            type="button"
            className="btn p"
            disabled={!inTauri || foldersBusy}
            onClick={() => void onAddGrantedFolder()}
          >
            + Grant folder
          </button>
        </div>
        {operationsByKey["folders"]?.error && (
          <div
            className="muted"
            style={{ color: "var(--danger)", marginBottom: 8 }}
          >
            {operationsByKey["folders"].error}
          </div>
        )}
        {grantedFolders.length === 0 ? (
          <p className="muted">
            No folders granted yet. Business threads stay confined to an empty
            scratch workspace until you explicitly grant a folder.
          </p>
        ) : (
          <div className="row-list">
            {grantedFolders.map((folder) => (
              <div key={folder} className="item-row">
                <span className="mono">{folder}</span>
                <button
                  type="button"
                  className="btn danger"
                  disabled={foldersBusy}
                  onClick={() => void onRemoveGrantedFolder(folder)}
                >
                  Revoke
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="card" style={{ marginTop: 14 }}>
        <div
          className="actions-inline"
          style={{ justifyContent: "space-between", marginBottom: 10 }}
        >
          <div className="ct" style={{ margin: 0 }}>
            Device Execution Grants
          </div>
          <button
            type="button"
            className="btn"
            disabled={!inTauri || (grantsListOp?.busy ?? false)}
            onClick={() => void onRefreshDeviceGrants()}
          >
            {grantsListOp?.busy ? "Refreshing..." : "Refresh grants"}
          </button>
        </div>
        <p className="muted" style={{ marginBottom: 10 }}>
          Paired local automation runs fail closed unless an active grant matches
          the workspace, member, schedule, command, working folder, and config version.
        </p>

        {deviceGrants.length === 0 ? (
          <p className="muted" style={{ marginBottom: 10 }}>
            No device execution grants recorded yet.
          </p>
        ) : (
          <div className="row-list" style={{ marginBottom: 12 }}>
            {deviceGrants.map((grant) => {
              const revokeBusy =
                operationsByKey[`deviceGrants:revoke:${grant.id}`]?.busy ?? false;
              return (
                <div key={grant.id} className="item-row">
                  <div>
                    <div className="actions-inline">
                      <strong className="mono">{grant.commandIdentity}</strong>
                      <span className={`badge ${grantBadgeClass(grant.status)}`}>
                        {grant.status}
                      </span>
                      <span className="muted mono">
                        schedule {grant.scheduleId} · {grant.configVersion}
                      </span>
                    </div>
                    <div className="muted mono">{grant.workingDir}</div>
                  </div>
                  {grant.status === "active" && (
                    <button
                      type="button"
                      className="btn danger"
                      disabled={revokeBusy}
                      onClick={() => void onRevokeDeviceExecution(grant.id)}
                    >
                      {revokeBusy ? "Revoking..." : "Revoke"}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}

        <form onSubmit={(e) => void handleCreateGrant(e)} className="row-list">
          <div className="onboarding-grid">
            <label className="field-label">
              Schedule ID
              <input
                type="text"
                placeholder="sched_..."
                value={grantScheduleId}
                onChange={(e) => setGrantScheduleId(e.target.value)}
                required
              />
            </label>
            <label className="field-label">
              Command Identity
              <input
                type="text"
                placeholder="e.g. script:build or cli:pnpm"
                value={grantCommandIdentity}
                onChange={(e) => setGrantCommandIdentity(e.target.value)}
                required
              />
            </label>
            <label className="field-label">
              Working Folder
              <input
                type="text"
                placeholder="/Users/.../repo"
                value={grantWorkingDir}
                onChange={(e) => setGrantWorkingDir(e.target.value)}
                required
              />
            </label>
            <label className="field-label">
              Config Version
              <input
                type="text"
                placeholder="1"
                value={grantConfigVersion}
                onChange={(e) => setGrantConfigVersion(e.target.value)}
                required
              />
            </label>
          </div>
          {grantsCreateOp?.error && (
            <div className="muted" style={{ color: "var(--danger)" }}>
              {grantsCreateOp.error}
            </div>
          )}
          <div className="acts" style={{ marginTop: 4 }}>
            <button
              type="submit"
              className="btn p"
              disabled={!inTauri || (grantsCreateOp?.busy ?? false)}
            >
              {grantsCreateOp?.busy ? "Authorizing..." : "Authorize grant"}
            </button>
          </div>
        </form>
      </div>

      <div className="card" style={{ marginTop: 14 }}>
        <div
          className="actions-inline"
          style={{ justifyContent: "space-between", marginBottom: 10 }}
        >
          <div className="ct" style={{ margin: 0 }}>
            Provider Drivers, Binary Overrides &amp; Usage
          </div>
          <div className="actions-inline">
            {onRefreshProviderModels && (
              <button
                type="button"
                className="btn"
                disabled={!inTauri || (catalogOp?.busy ?? false)}
                onClick={() => void onRefreshProviderModels()}
              >
                {catalogOp?.busy ? "Refreshing models..." : "Refresh Models"}
              </button>
            )}
            <button
              type="button"
              className="btn"
              disabled={!inTauri || (probeOp?.busy ?? false) || anyUsageBusy}
              onClick={() => {
                void onProbeProviders();
                for (const u of USAGE_PROVIDER_IDS) {
                  void onRefreshUsage(u.id);
                }
              }}
            >
              {probeOp?.busy || anyUsageBusy
                ? "Probing..."
                : "Probe providers & usage"}
            </button>
          </div>
        </div>

        <form onSubmit={(e) => void handleSaveOverrides(e)} className="row-list">
          {OVERRIDE_PROVIDER_IDS.map((entry) => {
            const catalog = providerCatalogs[entry.id];
            const driverHealth = catalog?.health ?? providerHealthById[entry.id];
            const driverCaps = providers.find((p) => p.id === entry.id);
            const cliProbe = cliProbes.find((p) => p.preset === entry.id);
            const available =
              driverHealth?.available ?? cliProbe?.available ?? false;
            const installed = driverHealth?.installed ?? available;
            const protocolCompatible =
              driverHealth?.protocolCompatible ?? available;
            const authenticated = driverHealth?.authenticated;
            const authLabel =
              authenticated === true
                ? "authenticated"
                : authenticated === false
                  ? driverHealth?.authStatus === "expired"
                    ? "expired"
                    : "sign in required"
                  : driverHealth?.authStatus === "unauthenticated"
                    ? "sign in required"
                    : "auth unknown";
            const usable =
              driverHealth?.usable ??
              (installed && protocolCompatible && authenticated !== false);
            const discoveryStatus =
              driverHealth?.discoveryStatus ??
              (catalog
                ? catalog.source === "static"
                  ? "live"
                  : catalog.source
                : "unavailable");
            const versionText =
              driverHealth?.version ?? cliProbe?.version ?? null;
            const binaryPath =
              driverHealth?.binaryPath ?? cliProbe?.command ?? null;
            const errText =
              driverHealth?.discoveryError ??
              driverHealth?.authMessage ??
              driverHealth?.error ??
              cliProbe?.error ??
              null;

            return (
              <div
                key={entry.id}
                className="item-row"
                style={{ flexDirection: "column", alignItems: "stretch" }}
              >
                <div
                  className="actions-inline"
                  style={{ justifyContent: "space-between" }}
                >
                  <strong>{driverCaps?.displayName ?? entry.label}</strong>
                  <span className={`badge ${usable ? "ok" : available ? "warn" : "danger"}`}>
                    {usable
                      ? versionText ?? "Ready"
                      : !installed
                        ? "Not installed"
                        : !protocolCompatible
                          ? "Incompatible"
                          : authenticated === false
                            ? "Sign in required"
                            : driverHealth?.errorCode ?? "Unavailable"}
                  </span>
                </div>
                <div className="actions-inline" style={{ flexWrap: "wrap", gap: 6 }}>
                  <span className={`badge ${installed ? "ok" : "danger"}`}>
                    {installed ? "installed" : "not installed"}
                  </span>
                  <span className={`badge ${protocolCompatible ? "ok" : "danger"}`}>
                    {protocolCompatible ? "protocolCompatible" : "incompatible"}
                  </span>
                  <span
                    className={`badge ${
                      authenticated === true
                        ? "ok"
                        : authenticated === false
                          ? "warn"
                          : ""
                    }`}
                  >
                    {authLabel}
                  </span>
                  <span className={`badge ${usable ? "ok" : "warn"}`}>
                    {usable ? "usable" : "not usable"}
                  </span>
                  <span
                    className={`badge ${
                      discoveryStatus === "live"
                        ? "ok"
                        : discoveryStatus === "cached" || discoveryStatus === "fallback"
                          ? "warn"
                          : ""
                    }`}
                  >
                    discovery: {discoveryStatus}
                  </span>
                  {catalog && (
                    <span className="muted">
                      {catalog.models.length} model{catalog.models.length === 1 ? "" : "s"}
                    </span>
                  )}
                </div>
                {driverCaps && (
                  <div className="muted">
                    Supported profiles: {driverCaps.supportedProfiles.join(", ")}
                  </div>
                )}
                {binaryPath && (
                  <div className="muted mono">Binary: {binaryPath}</div>
                )}
                {(!usable || !available) && errText ? (
                  <div className="muted" style={{ color: "var(--danger)" }}>
                    {errText}
                  </div>
                ) : discoveryStatus === "fallback" ? (
                  <div className="muted" style={{ color: "var(--warn)" }}>
                    {errText ?? "Showing cached fallback model list."}
                  </div>
                ) : null}
                <input
                  type="text"
                  placeholder={`Optional absolute binary path override for ${entry.id}`}
                  value={draftOverrides[entry.id] ?? ""}
                  onChange={(e) => {
                    setDirtyOverrides(true);
                    setDraftOverrides((prev) => ({
                      ...prev,
                      [entry.id]: e.target.value,
                    }));
                  }}
                />
              </div>
            );
          })}

          {overridesOp?.error && (
            <div className="muted" style={{ color: "var(--danger)" }}>
              {overridesOp.error}
            </div>
          )}
          {savedNotice && (
            <div className="muted" style={{ color: "var(--success)" }}>
              {savedNotice}
            </div>
          )}

          <div className="acts" style={{ marginTop: 4 }}>
            <button
              type="submit"
              className="btn p"
              disabled={!inTauri || (overridesOp?.busy ?? false)}
            >
              {overridesOp?.busy ? "Saving..." : "Save binary overrides"}
            </button>
          </div>
        </form>

        <div style={{ marginTop: 18 }}>
          <div className="field-label" style={{ marginBottom: 8 }}>
            Provider Usage &amp; Rate-Limit Windows
          </div>
          <div className="row-list">
            {USAGE_PROVIDER_IDS.map((entry) => {
              const usage = providerUsageById[entry.id];
              const usageBusy =
                operationsByKey[`providers:usage:${entry.id}`]?.busy ?? false;
              const snapshot = usage?.snapshot ?? null;
              const statusBadge =
                snapshot?.status === "rate_limited"
                  ? "danger"
                  : snapshot?.status === "warning"
                    ? "warn"
                    : snapshot?.status === "ok"
                      ? "ok"
                      : "";
              return (
                <div
                  key={entry.id}
                  className="item-row"
                  style={{ flexDirection: "column", alignItems: "stretch" }}
                >
                  <div
                    className="actions-inline"
                    style={{ justifyContent: "space-between" }}
                  >
                    <div className="actions-inline">
                      <strong>{entry.label}</strong>
                      {snapshot && (
                        <span className={`badge ${statusBadge}`}>
                          {snapshot.status}
                        </span>
                      )}
                    </div>
                    <button
                      type="button"
                      className="btn"
                      disabled={!inTauri || usageBusy}
                      onClick={() => void onRefreshUsage(entry.id)}
                    >
                      {usageBusy ? "Refreshing..." : "Refresh"}
                    </button>
                  </div>

                  {usage?.error && (
                    <div className="muted" style={{ color: "var(--warn)" }}>
                      {usage.error}
                    </div>
                  )}

                  {snapshot?.note && (
                    <div className="muted">{snapshot.note}</div>
                  )}

                  {snapshot && snapshot.windows.length > 0 ? (
                    <div className="quota-buckets">
                      {snapshot.windows.map((win) => {
                        const usedPct =
                          typeof win.usedPercent === "number"
                            ? Math.max(0, Math.min(100, Math.round(win.usedPercent)))
                            : typeof win.remainingFraction === "number"
                              ? Math.max(
                                  0,
                                  Math.min(
                                    100,
                                    Math.round((1 - win.remainingFraction) * 100),
                                  ),
                                )
                              : null;
                        const fillTone =
                          usedPct !== null && usedPct >= 95
                            ? "danger"
                            : usedPct !== null && usedPct >= 75
                              ? "warn"
                              : "ok";
                        return (
                          <div key={win.id} className="usage-window">
                            <div className="quota-row">
                              <span>
                                {win.label} ({win.window})
                              </span>
                              <span className="mono">
                                {usedPct !== null ? `${usedPct}% used` : "—"}
                                {win.resetAt
                                  ? ` · resets ${new Date(win.resetAt).toLocaleString()}`
                                  : ""}
                              </span>
                            </div>
                            {usedPct !== null && (
                              <div className="usage-bar" aria-hidden="true">
                                <div
                                  className={`usage-fill ${fillTone}`}
                                  style={{ width: `${usedPct}%` }}
                                />
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  ) : usage?.report && usage.report.groups.length > 0 ? (
                    <div className="quota-buckets">
                      {usage.report.groups.flatMap((group) =>
                        group.buckets.map((bucket) => {
                          const usedPct = Math.max(
                            0,
                            Math.min(
                              100,
                              Math.round((1 - bucket.remainingFraction) * 100),
                            ),
                          );
                          return (
                            <div key={`${group.name}:${bucket.id}`} className="usage-window">
                              <div className="quota-row">
                                <span>
                                  {group.name} · {bucket.name} ({bucket.window})
                                </span>
                                <span className="mono">
                                  {Math.round(bucket.remainingFraction * 100)}% left
                                  {bucket.resetTime
                                    ? ` · resets ${new Date(bucket.resetTime).toLocaleString()}`
                                    : ""}
                                </span>
                              </div>
                              <div className="usage-bar" aria-hidden="true">
                                <div
                                  className={`usage-fill ${usedPct >= 95 ? "danger" : usedPct >= 75 ? "warn" : "ok"}`}
                                  style={{ width: `${usedPct}%` }}
                                />
                              </div>
                            </div>
                          );
                        }),
                      )}
                    </div>
                  ) : !usage?.error ? (
                    <div className="muted">
                      {usage ? "No active quota windows reported." : "Not queried yet."}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        </div>
      </div>

      <div className="card" style={{ marginTop: 14 }}>
        <div className="ct" style={{ marginBottom: 6 }}>
          Notifications &amp; Background
        </div>
        <p className="muted" style={{ marginBottom: 10 }}>
          OS notification delivery rules and menu bar background lifecycle when closing the main window.
        </p>
        <div className="toggle-list">
          <label className="toggle-row">
            <input
              type="checkbox"
              checked={prefs.enabled}
              disabled={!inTauri || (notifPrefsOp?.busy ?? false)}
              onChange={(e) =>
                void onSaveNotificationPrefs(
                  { ...prefs, enabled: e.target.checked },
                  keepRunningInTray,
                )
              }
            />
            <span>Notifications enabled</span>
          </label>
          <label className="toggle-row">
            <input
              type="checkbox"
              checked={prefs.notifyOnCompletion}
              disabled={!inTauri || !prefs.enabled || (notifPrefsOp?.busy ?? false)}
              onChange={(e) =>
                void onSaveNotificationPrefs(
                  { ...prefs, notifyOnCompletion: e.target.checked },
                  keepRunningInTray,
                )
              }
            />
            <span>Notify on automation completion</span>
          </label>
          <label className="toggle-row">
            <input
              type="checkbox"
              checked={prefs.notifyOnFailure}
              disabled={!inTauri || !prefs.enabled || (notifPrefsOp?.busy ?? false)}
              onChange={(e) =>
                void onSaveNotificationPrefs(
                  { ...prefs, notifyOnFailure: e.target.checked },
                  keepRunningInTray,
                )
              }
            />
            <span>Notify on failure</span>
          </label>
          <label className="toggle-row">
            <input
              type="checkbox"
              checked={prefs.notifyWhenFocused}
              disabled={!inTauri || !prefs.enabled || (notifPrefsOp?.busy ?? false)}
              onChange={(e) =>
                void onSaveNotificationPrefs(
                  { ...prefs, notifyWhenFocused: e.target.checked },
                  keepRunningInTray,
                )
              }
            />
            <span>Notify when app window is focused</span>
          </label>
          <label className="toggle-row">
            <input
              type="checkbox"
              checked={keepRunningInTray}
              disabled={!inTauri || (notifPrefsOp?.busy ?? false)}
              onChange={(e) =>
                void onSaveNotificationPrefs(prefs, e.target.checked)
              }
            />
            <span>Keep running in menu bar when window closes</span>
          </label>
        </div>
        {notifPrefsOp?.error && (
          <div className="muted" style={{ color: "var(--danger)", marginTop: 8 }}>
            {notifPrefsOp.error}
          </div>
        )}
      </div>

      <div className="card" style={{ marginTop: 14 }}>
        <div className="ct" style={{ marginBottom: 6 }}>
          Bring Your Own Key (API)
        </div>
        <p className="muted" style={{ marginBottom: 12 }}>
          Store Anthropic, OpenAI, or Google API keys in the OS Keychain for Workspace-only threads. Keys never touch SQLite, config files, or WebView storage.
        </p>
        <div className="row-list">
          {BYOK_PROVIDERS.map((entry) => {
            const status = byokCredentials.find(
              (c) => c.providerId === entry.id,
            );
            const op = operationsByKey[`byok:${entry.id}`];
            const draftKey = byokDraftKeys[entry.id] ?? "";
            const busy = op?.busy ?? false;
            return (
              <form
                key={entry.id}
                className="item-row"
                style={{ flexDirection: "column", alignItems: "stretch" }}
                onSubmit={(e) => {
                  e.preventDefault();
                  const trimmed = draftKey.trim();
                  if (!trimmed) return;
                  void onSaveByokCredential(entry.id, trimmed).then(() => {
                    setByokDraftKeys((prev) => ({ ...prev, [entry.id]: "" }));
                  });
                }}
              >
                <div
                  className="actions-inline"
                  style={{ justifyContent: "space-between" }}
                >
                  <strong>{entry.label}</strong>
                  <span
                    className={`badge ${status?.configured ? "ok" : ""}`}
                  >
                    {status?.configured
                      ? `Configured${status.keyHint ? ` · ${status.keyHint}` : ""}`
                      : "Not configured"}
                  </span>
                </div>
                <div className="actions-inline" style={{ gap: 8 }}>
                  <input
                    type="password"
                    autoComplete="off"
                    placeholder={entry.placeholder}
                    aria-label={`${entry.label} API key`}
                    value={draftKey}
                    disabled={!inTauri || busy}
                    style={{ flex: 1 }}
                    onChange={(e) => {
                      const val = e.target.value;
                      setByokDraftKeys((prev) => ({
                        ...prev,
                        [entry.id]: val,
                      }));
                    }}
                  />
                  <button
                    type="submit"
                    className="btn p"
                    disabled={!inTauri || busy || !draftKey.trim()}
                  >
                    {busy ? "Saving..." : "Save to Keychain"}
                  </button>
                  {status?.configured && (
                    <button
                      type="button"
                      className="btn danger"
                      disabled={!inTauri || busy}
                      onClick={() => void onDeleteByokCredential(entry.id)}
                    >
                      Remove
                    </button>
                  )}
                </div>
                {op?.error && (
                  <div className="muted" style={{ color: "var(--danger)" }}>
                    {op.error}
                  </div>
                )}
              </form>
            );
          })}
        </div>
      </div>
    </div>
  );
}
