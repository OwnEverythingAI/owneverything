import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { LocalOnboarding } from "../LocalOnboarding.tsx";
import { desktopIpc, formatIpcError } from "../ipc.ts";
import { cockpitStore } from "../store/cockpitStore.ts";
import {
  BUILTIN_WORKSPACE_ONLY_ENV_ID,
  formatSecretStorageBackendLabel,
  getEnvironmentWritableRepositoryIds,
  type ByokCredentialStatus,
  type ByokProviderId,
  type CliProbeResult,
  type DesktopGitHubStatusResult,
  type DesktopUpdateStatus,
  type DeviceExecutionGrant,
  type DriverCapabilities,
  type DriverHealth,
  type EnvironmentRuntimeKind,
  type GhProbeResult,
  type GhRepoEntry,
  type LegacyImportResult,
  type LocalApprovalMode,
  type LocalModeStatus,
  type NotificationPrefs,
  type OperationState,
  type ProjectDefaultEnvironment,
  type ProviderOverridesMap,
  type ProviderModelDiscoveryEntry,
  type ProviderUsageResult,
  type RememberedComposerDefaults,
  type SecretStorageRecoveryResetResult,
  type SidecarStatusEvent,
  type ThreadRecord,
  type ThreadSummary,
  type WorkspaceConnection,
  type WorkspaceEnvironment,
  type WorkspaceRepositoryWithCheckout,
  type WorkspaceSummary,
} from "../types.ts";
import { CockpitIcon } from "./Rail.tsx";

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
  readonly subNavIndex?: number;
  readonly localStatus: LocalModeStatus | null;
  readonly sidecarStatus: SidecarStatusEvent | null;
  readonly activeWorkspaceId: string;
  readonly activeWorkspaceName?: string;
  readonly activeMemberId?: string | undefined;
  readonly workspaces: readonly WorkspaceSummary[];
  readonly connections: readonly WorkspaceConnection[];
  readonly providers: readonly DriverCapabilities[];
  readonly providerHealthById: Readonly<Record<string, DriverHealth>>;
  readonly providerCatalogs?: Readonly<
    Record<string, ProviderModelDiscoveryEntry>
  >;
  readonly providerUsageById: Readonly<Record<string, ProviderUsageResult>>;
  readonly grantedFolders: readonly string[];
  readonly workspaceRepositories?: readonly WorkspaceRepositoryWithCheckout[];
  readonly workspaceEnvironments?: readonly WorkspaceEnvironment[];
  readonly projectDefaultEnvironments?: readonly ProjectDefaultEnvironment[];
  readonly threads?: readonly ThreadSummary[];
  readonly recordsByThread?: Readonly<Record<string, readonly ThreadRecord[]>>;
  readonly onSetProjectDefault?: (
    projectRecordId: string,
    environmentId: string | null,
  ) => Promise<unknown>;
  readonly rememberedDefaults?: RememberedComposerDefaults | null;
  readonly ghProbeResult?: GhProbeResult | null;
  readonly githubStatus?: DesktopGitHubStatusResult | null;
  readonly legacyGlobalFolders?: readonly string[];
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
  readonly onAddLocalRepo?: () => Promise<unknown>;
  readonly onRefreshRepositories?: () => Promise<unknown>;
  readonly onRegisterLocalRepo?: (folderPath: string) => Promise<unknown>;
  readonly onCreateEnvironment?: (params: {
    readonly name: string;
    readonly description?: string | null;
    readonly runtimeKind: EnvironmentRuntimeKind;
    readonly primaryRepositoryId?: string | null;
    readonly writableRepositoryIds?: readonly string[];
    readonly referenceRepositoryIds?: readonly string[];
    readonly defaultLocalApprovalMode?: "standard" | "accept-edits";
    readonly maxLocalApprovalMode?: LocalApprovalMode;
  }) => Promise<unknown>;
  readonly onUpdateEnvironment?: (params: {
    readonly environmentId: string;
    readonly name?: string;
    readonly description?: string | null;
    readonly runtimeKind?: EnvironmentRuntimeKind;
    readonly primaryRepositoryId?: string | null;
    readonly writableRepositoryIds?: readonly string[];
    readonly referenceRepositoryIds?: readonly string[];
    readonly defaultLocalApprovalMode?: "standard" | "accept-edits";
    readonly maxLocalApprovalMode?: LocalApprovalMode;
  }) => Promise<unknown>;
  readonly onArchiveEnvironment?: (environmentId: string) => Promise<unknown>;
  readonly onUpdateRepo?: (params: {
    readonly repositoryId: string;
    readonly name?: string;
    readonly shortTag?: string;
  }) => Promise<unknown>;
  readonly onArchiveRepo?: (repositoryId: string) => Promise<unknown>;
  readonly onRemoveCheckout?: (checkoutId: string) => Promise<unknown>;
  readonly onChooseFolder?: () => Promise<string | null>;
  readonly onGhProbe?: () => Promise<GhProbeResult>;
  readonly onGhList?: (params?: {
    readonly org?: string;
    readonly query?: string;
  }) => Promise<readonly GhRepoEntry[]>;
  readonly onGhClone?: (params: {
    readonly ownerWithName: string;
    readonly targetParentDir: string;
  }) => Promise<unknown>;
  readonly onAdoptLegacyFolder?: (folderPath: string) => Promise<unknown>;
  readonly onDismissLegacyAdoption?: () => void;
  readonly onLoadGitHubStatus?: () => Promise<unknown>;
  readonly onDiscoverGitHub?: (params?: {
    readonly installationId?: string;
    readonly cursor?: string | null;
    readonly limit?: number;
  }) => Promise<unknown>;
  readonly onConnectGitHubApp?: () => Promise<unknown>;
  readonly onSelectGitHubRepos?: (params: {
    readonly installationId?: string;
    readonly expectedVersion?: number;
    readonly repositorySelection?: "all" | "selected";
    readonly externalIds?: readonly string[];
    readonly addRepositoryIds?: readonly string[];
    readonly removeRepositoryIds?: readonly string[];
    readonly autoLink?: boolean;
  }) => Promise<unknown>;
  readonly onSetGitHubSync?: (syncEnabled: boolean) => Promise<unknown>;
  readonly onDisconnectGitHub?: (params: {
    readonly installationId: string;
    readonly expectedVersion: number;
  }) => Promise<unknown>;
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
  readonly onImportLegacyKeychain?: () => Promise<LegacyImportResult | void>;
  readonly onResetSecretStorageRecovery?: (
    confirm: boolean,
  ) => Promise<SecretStorageRecoveryResetResult | void>;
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
  subNavIndex,
  localStatus,
  sidecarStatus,
  activeWorkspaceId,
  activeWorkspaceName,
  activeMemberId,
  workspaces,
  connections,
  providers,
  providerHealthById,
  providerCatalogs = {},
  providerUsageById,
  grantedFolders,
  workspaceRepositories = [],
  workspaceEnvironments = [],
  projectDefaultEnvironments = [],
  threads = [],
  recordsByThread = {},
  onSetProjectDefault,
  rememberedDefaults = null,
  ghProbeResult = null,
  githubStatus,
  legacyGlobalFolders = [],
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
  onAddLocalRepo,
  onRefreshRepositories,
  onRegisterLocalRepo,
  onCreateEnvironment,
  onUpdateEnvironment,
  onArchiveEnvironment,
  onUpdateRepo,
  onArchiveRepo,
  onRemoveCheckout,
  onChooseFolder,
  onGhProbe,
  onGhList,
  onGhClone,
  onAdoptLegacyFolder,
  onDismissLegacyAdoption,
  onLoadGitHubStatus,
  onDiscoverGitHub,
  onConnectGitHubApp,
  onSelectGitHubRepos,
  onSetGitHubSync,
  onDisconnectGitHub,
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
  onImportLegacyKeychain,
  onResetSecretStorageRecovery,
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
  const [editingRepoId, setEditingRepoId] = useState<string | null>(null);
  const [editRepoName, setEditRepoName] = useState("");
  const [editRepoTag, setEditRepoTag] = useState("");
  const [confirmRemoveCheckoutId, setConfirmRemoveCheckoutId] = useState<
    string | null
  >(null);
  const [confirmArchiveRepoId, setConfirmArchiveRepoId] = useState<string | null>(
    null,
  );
  const [envFormOpen, setEnvFormOpen] = useState(false);
  const [editingEnvId, setEditingEnvId] = useState<string | null>(null);
  const [envFormName, setEnvFormName] = useState("");
  const [envFormDescription, setEnvFormDescription] = useState("");
  const [envFormWritableRepoIds, setEnvFormWritableRepoIds] = useState<
    readonly string[]
  >([]);
  const [envFormRefRepoIds, setEnvFormRefRepoIds] = useState<readonly string[]>(
    [],
  );
  const [rescanBusy, setRescanBusy] = useState(false);
  const [envFormRuntimeKind, setEnvFormRuntimeKind] =
    useState<EnvironmentRuntimeKind>("git-worktree");
  const [envFormDefaultMode, setEnvFormDefaultMode] = useState<
    "standard" | "accept-edits"
  >("standard");
  const [envFormMaxMode, setEnvFormMaxMode] =
    useState<LocalApprovalMode>("full-access");
  const [envFormBusy, setEnvFormBusy] = useState(false);
  const [envActionError, setEnvActionError] = useState<string | null>(null);
  const [confirmArchiveEnvId, setConfirmArchiveEnvId] = useState<string | null>(
    null,
  );
  const [openDefaultChangeProjId, setOpenDefaultChangeProjId] = useState<
    string | null
  >(null);
  const changeDefaultMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setEnvFormOpen(false);
    setEditingEnvId(null);
    setConfirmArchiveEnvId(null);
    setEnvActionError(null);
    setOpenDefaultChangeProjId(null);
  }, [activeWorkspaceId]);

  useEffect(() => {
    if (!openDefaultChangeProjId) return;
    const onPointerDown = (ev: PointerEvent) => {
      if (
        changeDefaultMenuRef.current &&
        !changeDefaultMenuRef.current.contains(ev.target as Node)
      ) {
        setOpenDefaultChangeProjId(null);
      }
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") setOpenDefaultChangeProjId(null);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [openDefaultChangeProjId]);
  const [repoActionError, setRepoActionError] = useState<string | null>(null);
  const [ghCloneOpen, setGhCloneOpen] = useState(false);
  const [ghRepos, setGhRepos] = useState<readonly GhRepoEntry[]>([]);
  const [ghQuery, setGhQuery] = useState("");
  const [ghTargetDir, setGhTargetDir] = useState("");
  const [ghCloneError, setGhCloneError] = useState<string | null>(null);
  const [ghAppFilter, setGhAppFilter] = useState("");
  const [ghAppLimit, setGhAppLimit] = useState(25);
  const [githubActionError, setGithubActionError] = useState<string | null>(null);
  const [githubConnectingBrowser, setGithubConnectingBrowser] = useState(false);
  const [cloningRepoFullName, setCloningRepoFullName] = useState<string | null>(null);
  const [updateStatus, setUpdateStatus] = useState<DesktopUpdateStatus | null>(null);
  const [updateChecking, setUpdateChecking] = useState(false);
  const [updateInstalling, setUpdateInstalling] = useState(false);
  const [updateError, setUpdateError] = useState<string | null>(null);

  async function handleCheckForUpdate() {
    if (!inTauri || updateChecking || updateInstalling) return;
    setUpdateChecking(true);
    setUpdateError(null);
    try {
      const result = await desktopIpc.checkForUpdate();
      setUpdateStatus(result);
    } catch (err) {
      setUpdateError(formatIpcError(err, "Failed to check for updates"));
    } finally {
      setUpdateChecking(false);
    }
  }

  async function handleInstallUpdate() {
    if (!inTauri || updateInstalling) return;
    setUpdateInstalling(true);
    setUpdateError(null);
    try {
      await desktopIpc.installUpdate();
    } catch (err) {
      setUpdateError(formatIpcError(err, "Failed to install update"));
      setUpdateInstalling(false);
    }
  }

  const storeSnapshot = useSyncExternalStore(
    cockpitStore.subscribe,
    cockpitStore.getSnapshot,
    cockpitStore.getSnapshot,
  );
  const effectiveOps: Readonly<Record<string, OperationState>> = {
    ...storeSnapshot.operationsByKey,
    ...operationsByKey,
  };
  const resolvedGitHubStatus =
    githubStatus !== undefined
      ? githubStatus
      : storeSnapshot.githubAppStatus?.workspaceConnectionId === activeWorkspaceId
        ? storeSnapshot.githubAppStatus
        : storeSnapshot.githubAppStatusByWorkspace[activeWorkspaceId] ?? null;

  const showLocalSection = subNavIndex === undefined || subNavIndex === 0;
  const showReposSection = subNavIndex === undefined || subNavIndex === 1;
  const showProvidersSection = subNavIndex === undefined || subNavIndex === 2;

  const handleLoadGitHubStatus = () =>
    onLoadGitHubStatus
      ? onLoadGitHubStatus()
      : cockpitStore.loadGitHubStatus(activeWorkspaceId);

  const handleDiscoverGitHub = (params?: {
    readonly installationId?: string;
    readonly cursor?: string | null;
    readonly limit?: number;
  }) =>
    onDiscoverGitHub
      ? onDiscoverGitHub(params)
      : cockpitStore.discoverGitHub({
          workspaceConnectionId: activeWorkspaceId,
          ...params,
        });

  const handleChooseCloneFolder = async (): Promise<string | null> => {
    const picked = onChooseFolder
      ? await onChooseFolder()
      : await cockpitStore.addGrantedFolder(activeWorkspaceId);
    if (picked) {
      setGhTargetDir(picked);
    }
    return picked;
  };

  const handleConnectGitHubApp = () =>
    onConnectGitHubApp
      ? onConnectGitHubApp()
      : cockpitStore.startGitHubConnect({
          workspaceConnectionId: activeWorkspaceId,
        });

  const handleSelectGitHubRepos = (params: {
    readonly installationId?: string;
    readonly expectedVersion?: number;
    readonly repositorySelection?: "all" | "selected";
    readonly externalIds?: readonly string[];
    readonly addRepositoryIds?: readonly string[];
    readonly removeRepositoryIds?: readonly string[];
    readonly autoLink?: boolean;
  }) =>
    onSelectGitHubRepos
      ? onSelectGitHubRepos(params)
      : cockpitStore.selectGitHubRepos({
          workspaceConnectionId: activeWorkspaceId,
          ...params,
        });

  const handleSetGitHubSync = (syncEnabled: boolean) =>
    onSetGitHubSync
      ? onSetGitHubSync(syncEnabled)
      : cockpitStore.setGitHubSync({
          workspaceConnectionId: activeWorkspaceId,
          syncEnabled,
        });

  const handleDisconnectGitHub = (params: {
    readonly installationId: string;
    readonly expectedVersion: number;
  }) =>
    onDisconnectGitHub
      ? onDisconnectGitHub(params)
      : cockpitStore.disconnectGitHub({
          workspaceConnectionId: activeWorkspaceId,
          ...params,
        });

  const handleCloneGitHubRepo = (
    ownerWithName: string,
    targetParentDir: string,
  ) =>
    onGhClone
      ? onGhClone({ ownerWithName, targetParentDir })
      : cockpitStore.ghClone({
          workspaceConnectionId: activeWorkspaceId,
          ownerWithName,
          targetParentDir,
        });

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

  useEffect(() => {
    setGhTargetDir("");
    setConfirmRemoveCheckoutId(null);
    setConfirmArchiveRepoId(null);
  }, [activeWorkspaceId]);

  useEffect(() => {
    if (inTauri && showReposSection && onGhProbe) {
      void onGhProbe().catch(() => {});
    }
    if (
      inTauri &&
      showReposSection &&
      (onLoadGitHubStatus || githubStatus === undefined)
    ) {
      void handleLoadGitHubStatus().catch(() => {});
    }
  }, [inTauri, showReposSection, activeWorkspaceId]);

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
  const resolvedMemberId =
    activeMemberId?.trim() || activeConnection?.memberId?.trim() || undefined;
  const scopedDeviceGrants = useMemo(
    () =>
      deviceGrants.filter(
        (g) =>
          g.workspaceId === activeWorkspaceId &&
          (!resolvedMemberId || g.memberId === resolvedMemberId),
      ),
    [deviceGrants, activeWorkspaceId, resolvedMemberId],
  );
  const resolvedWorkspaceName =
    activeWorkspaceName ??
    activeConnection?.name ??
    workspaces.find((w) => w.id === activeWorkspaceId)?.name ??
    (activeWorkspaceId === "local" ? "Local Mode" : activeWorkspaceId);
  const activeRepos = workspaceRepositories.filter(
    (r) => !r.repository.archivedAt,
  );
  const activeSelectableEnvironments = useMemo<readonly WorkspaceEnvironment[]>(
    () => {
      const activeCustom = workspaceEnvironments.filter(
        (e) => e.source === "custom" && !e.archivedAt,
      );
      const activeRepoEnvsFromProp = workspaceEnvironments.filter(
        (e) => e.source === "repo" && !e.archivedAt,
      );
      const activeRepoEnvs: WorkspaceEnvironment[] =
        activeRepoEnvsFromProp.length > 0
          ? activeRepoEnvsFromProp
          : activeRepos.map((entry) => ({
              id: `repo:${entry.repository.id}`,
              workspaceConnectionId: activeWorkspaceId,
              memberId: "",
              source: "repo",
              name: entry.repository.name,
              description: null,
              runtimeKind:
                entry.repository.kind === "git"
                  ? "git-worktree"
                  : "local-folder",
              primaryRepositoryId: entry.repository.id,
              referenceRepositoryIds: [],
              defaultLocalApprovalMode: "standard",
              maxLocalApprovalMode: "full-access",
              workspaceAuthorityOverride: null,
              archivedAt: null,
              createdAt: entry.repository.createdAt,
              updatedAt: entry.repository.updatedAt,
            }));
      return [...activeCustom, ...activeRepoEnvs];
    },
    [workspaceEnvironments, activeRepos, activeWorkspaceId],
  );
  const projectLabelById = useMemo(() => {
    const map = new Map<string, string>();
    for (const t of threads) {
      const combined = [
        ...(recordsByThread[t.id] ?? []),
        ...(t.explicitRecords ?? []),
      ];
      for (const rec of combined) {
        if (
          rec.entity === "project" &&
          (rec.linkRole === "primary" || rec.linkRole === "linked") &&
          !map.has(rec.recordId)
        ) {
          map.set(rec.recordId, rec.label);
        }
      }
      for (const rec of combined) {
        if (rec.entity === "project" && !map.has(rec.recordId)) {
          map.set(rec.recordId, rec.label);
        }
      }
    }
    for (const list of Object.values(recordsByThread)) {
      for (const rec of list) {
        if (rec.entity === "project" && !map.has(rec.recordId)) {
          map.set(rec.recordId, rec.label);
        }
      }
    }
    return map;
  }, [threads, recordsByThread]);
  const visibleProjectDefaults = projectDefaultEnvironments.filter(
    (d) =>
      d.environmentId &&
      d.environmentId !== BUILTIN_WORKSPACE_ONLY_ENV_ID,
  );
  const registeredPaths = new Set<string>();
  for (const entry of activeRepos) {
    for (const c of entry.checkouts) {
      registeredPaths.add(c.canonicalPath);
      registeredPaths.add(c.grantRef);
    }
  }
  const pendingLegacyFolders = legacyGlobalFolders.filter(
    (p) => !grantedFolders.includes(p) && !registeredPaths.has(p),
  );
  const repoRegisterBusy =
    operationsByKey[`repo:register:${activeWorkspaceId}`]?.busy ?? false;
  const ghProbeBusy = effectiveOps["repo:ghProbe"]?.busy ?? false;
  const ghListBusy = effectiveOps["repo:ghList"]?.busy ?? false;
  const ghCloneBusy =
    effectiveOps[`repo:ghClone:${activeWorkspaceId}`]?.busy ?? false;
  const githubStatusBusy =
    effectiveOps[`github:status:${activeWorkspaceId}`]?.busy ?? false;
  const githubDiscoverBusy =
    effectiveOps[`github:discover:${activeWorkspaceId}`]?.busy ?? false;
  const githubConnectBusy =
    effectiveOps[`github:connect:${activeWorkspaceId}`]?.busy ?? false;
  const githubSelectReposBusy =
    effectiveOps[`github:selectRepos:${activeWorkspaceId}`]?.busy ?? false;
  const githubSyncBusy =
    effectiveOps[`github:setSync:${activeWorkspaceId}`]?.busy ?? false;
  const githubDisconnectBusy =
    effectiveOps[`github:disconnect:${activeWorkspaceId}`]?.busy ?? false;
  const isLocalWorkspace =
    resolvedGitHubStatus?.mode === "local" ||
    activeConnection?.kind === "local" ||
    activeWorkspaceId === "local";
  const githubOpError =
    githubActionError ??
    effectiveOps[`github:connect:${activeWorkspaceId}`]?.error ??
    effectiveOps[`github:selectRepos:${activeWorkspaceId}`]?.error ??
    effectiveOps[`github:setSync:${activeWorkspaceId}`]?.error ??
    effectiveOps[`github:disconnect:${activeWorkspaceId}`]?.error ??
    effectiveOps[`github:discover:${activeWorkspaceId}`]?.error ??
    effectiveOps[`github:status:${activeWorkspaceId}`]?.error ??
    null;

  const rememberedLastUsedSummary = (() => {
    if (!rememberedDefaults) return null;
    const sel = rememberedDefaults.environmentSelection;
    if (sel?.mode === "repos") {
      const prim = sel.primaryRepositoryId
        ? activeRepos.find((r) => r.repository.id === sel.primaryRepositoryId)
            ?.repository.name ?? sel.primaryRepositoryId
        : null;
      const refs = sel.referenceRepositoryIds
        .map(
          (id) =>
            activeRepos.find((r) => r.repository.id === id)?.repository.name ??
            id,
        )
        .filter(Boolean);
      if (prim) {
        return `${prim}${sel.worktree ? " in a worktree" : ""}${
          refs.length > 0 ? `, plus ${refs.join(", ")} read-only` : ""
        }`;
      }
      if (refs.length > 0) {
        return `${refs.join(", ")} read-only`;
      }
    }
    if (
      rememberedDefaults.environmentKind !== "workspace-only" &&
      rememberedDefaults.folderPath
    ) {
      return `${rememberedDefaults.folderPath}${
        rememberedDefaults.preferWorktree ? " in a worktree" : ""
      }`;
    }
    return null;
  })();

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
      {showLocalSection && (
        <>
          <div className="sub">
            Local Mode, workspace connections, device execution grants, and notification settings.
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
            importBusy={effectiveOps["secrets:importLegacy"]?.busy ?? false}
            resetBusy={effectiveOps["secrets:resetRecovery"]?.busy ?? false}
            onStartLocal={onStartLocal}
            onStopLocal={onStopLocal}
            onOpenLocalWindow={onOpenLocalWindow}
            onOpenPairForm={onOpenPairModal}
            onOpenMoveToCloud={onOpenMoveToCloud}
            {...(onImportLegacyKeychain
              ? { onImportLegacyKeychain }
              : {})}
            {...(onResetSecretStorageRecovery
              ? { onResetSecretStorageRecovery }
              : {})}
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

          {inTauri && (
            <div className="card" style={{ marginTop: 14 }}>
              <div
                className="actions-inline"
                style={{ justifyContent: "space-between", marginBottom: 6 }}
              >
                <div className="ct" style={{ margin: 0 }}>
                  App Updates
                </div>
                <div className="actions-inline">
                  {updateStatus?.available && (
                    <button
                      type="button"
                      className="btn p"
                      disabled={updateInstalling}
                      onClick={() => void handleInstallUpdate()}
                    >
                      {updateInstalling
                        ? "Installing…"
                        : `Install v${updateStatus.version} & Restart`}
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn"
                    disabled={updateChecking || updateInstalling}
                    onClick={() => void handleCheckForUpdate()}
                  >
                    {updateChecking ? "Checking…" : "Check for updates"}
                  </button>
                </div>
              </div>
              {updateStatus ? (
                updateStatus.configured ? (
                  updateStatus.available ? (
                    <div className="muted">
                      Version <strong>v{updateStatus.version}</strong> is ready (current: v
                      {updateStatus.currentVersion}). Installing cleanly stops Local Mode before
                      restarting.
                    </div>
                  ) : (
                    <div className="muted">
                      You are up to date (v{updateStatus.currentVersion}).
                    </div>
                  )
                ) : (
                  <div className="muted">
                    Automatic updates are enabled on signed release builds (current: v
                    {updateStatus.currentVersion}).
                  </div>
                )
              ) : (
                <div className="muted">
                  Verify whether a newer signed release of OwnEverything Desktop is available.
                </div>
              )}
              {updateError && (
                <div className="muted" style={{ color: "var(--danger)", marginTop: 6 }}>
                  {updateError}
                </div>
              )}
            </div>
          )}
        </>
      )}

      {showReposSection && (
        <div style={{ marginTop: showLocalSection ? 18 : 0 }}>
          <h1>Repos &amp; folders</h1>
          <div className="sub">
            Attach the repos and folders that matter to {resolvedWorkspaceName} once. Threads pick from this list. Nothing reaches a thread until you attach it there.
          </div>

          {pendingLegacyFolders.length > 0 && (
            <div className="card" style={{ marginTop: 12 }}>
              <div className="actions-inline" style={{ justifyContent: "space-between", marginBottom: 8 }}>
                <div className="ct" style={{ margin: 0 }}>
                  Existing device folders — assign to this workspace?
                </div>
                {onDismissLegacyAdoption && (
                  <button
                    type="button"
                    className="btn small"
                    onClick={onDismissLegacyAdoption}
                  >
                    Dismiss
                  </button>
                )}
              </div>
              <p className="muted" style={{ marginBottom: 10 }}>
                Folders granted in an earlier version stay unshared until you explicitly assign them to {resolvedWorkspaceName}.
              </p>
              <div className="row-list">
                {pendingLegacyFolders.map((legacyPath) => (
                  <div key={legacyPath} className="item-row">
                    <span className="mono">{legacyPath}</span>
                    {onAdoptLegacyFolder && (
                      <button
                        type="button"
                        className="btn small p"
                        disabled={foldersBusy || repoRegisterBusy}
                        onClick={() => {
                          setRepoActionError(null);
                          void onAdoptLegacyFolder(legacyPath).catch((err) => {
                            setRepoActionError(
                              formatIpcError(err, "Failed to assign legacy folder"),
                            );
                          });
                        }}
                      >
                        Assign to workspace
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          <h3>
            <span>
              In {resolvedWorkspaceName} · {activeRepos.length}
            </span>
            <span className="sp" />
            {ghProbeResult?.installed && ghProbeResult.authenticated && onGhList && onGhClone && (
              <button
                type="button"
                className="btn small"
                disabled={!inTauri || ghListBusy || ghCloneBusy}
                onClick={() => {
                  setGhCloneError(null);
                  setGhCloneOpen((prev) => !prev);
                  if (!ghCloneOpen) {
                    void onGhList()
                      .then((list) => setGhRepos(list))
                      .catch((err) => {
                        setGhCloneError(
                          formatIpcError(err, "Failed to list GitHub repos via gh"),
                        );
                      });
                  }
                }}
              >
                + Clone with gh
              </button>
            )}
            <button
              type="button"
              className="btn small"
              disabled={!inTauri || foldersBusy || repoRegisterBusy}
              onClick={() => {
                setRepoActionError(null);
                const run = onAddLocalRepo
                  ? onAddLocalRepo()
                  : onAddGrantedFolder();
                void run.catch((err) => {
                  setRepoActionError(
                    formatIpcError(err, "Failed to add local folder"),
                  );
                });
              }}
            >
              <CockpitIcon name="plus" size={11} strokeWidth={1.6} />
              Add local folder
            </button>
          </h3>

          {(repoActionError || operationsByKey["folders"]?.error) && (
            <div
              className="muted"
              style={{ color: "var(--danger)", marginBottom: 8 }}
              role="alert"
            >
              {repoActionError ?? operationsByKey["folders"]?.error}
            </div>
          )}

          {ghCloneOpen && ghProbeResult?.installed && ghProbeResult.authenticated && (
            <div className="card" style={{ marginBottom: 12 }}>
              <div className="actions-inline" style={{ justifyContent: "space-between", marginBottom: 8 }}>
                <div className="ct" style={{ margin: 0 }}>
                  Clone from GitHub CLI ({ghProbeResult.username ?? "authenticated"})
                </div>
                <button
                  type="button"
                  className="btn small"
                  onClick={() => setGhCloneOpen(false)}
                >
                  Close
                </button>
              </div>
              <div className="actions-inline" style={{ alignItems: "flex-end", gap: 8, marginBottom: 10 }}>
                <label className="field-label" style={{ flex: 1 }}>
                  Destination parent folder (only the cloned repo folder will be granted)
                  <select
                    value={ghTargetDir}
                    onChange={(e) => setGhTargetDir(e.target.value)}
                  >
                    <option value="">Choose a destination folder…</option>
                    {ghTargetDir && !grantedFolders.includes(ghTargetDir) && (
                      <option value={ghTargetDir}>{ghTargetDir}</option>
                    )}
                    {grantedFolders.map((f) => (
                      <option key={f} value={f}>
                        {f}
                      </option>
                    ))}
                  </select>
                </label>
                <button
                  type="button"
                  className="btn small"
                  disabled={!inTauri || foldersBusy}
                  onClick={() => {
                    setGhCloneError(null);
                    void handleChooseCloneFolder().catch((err) => {
                      setGhCloneError(
                        formatIpcError(err, "Failed to pick destination folder"),
                      );
                    });
                  }}
                >
                  Choose folder…
                </button>
              </div>
              <label className="field-label" style={{ marginBottom: 10 }}>
                Filter repositories
                <input
                  type="search"
                  placeholder="Search org/repo…"
                  value={ghQuery}
                  onChange={(e) => setGhQuery(e.target.value)}
                />
              </label>
              {ghCloneError && (
                <div className="muted" style={{ color: "var(--danger)", marginBottom: 8 }}>
                  {ghCloneError}
                </div>
              )}
              {ghListBusy ? (
                <div className="muted">Loading repositories via gh…</div>
              ) : (() => {
                const needle = ghQuery.trim().toLowerCase();
                const filteredGhRepos = needle
                  ? ghRepos.filter((entry) =>
                      entry.nameWithOwner.toLowerCase().includes(needle),
                    )
                  : ghRepos;
                if (filteredGhRepos.length === 0) {
                  return (
                    <div className="muted">
                      {ghRepos.length === 0
                        ? "No repositories returned by gh repo list."
                        : `No repositories match "${ghQuery.trim()}".`}
                    </div>
                  );
                }
                return (
                  <div className="row-list" style={{ maxHeight: 280, overflowY: "auto" }}>
                    {filteredGhRepos.map((entry) => (
                      <div key={entry.nameWithOwner} className="item-row">
                        <div>
                          <div className="mono">{entry.nameWithOwner}</div>
                          <div className="muted">
                            {entry.isPrivate ? "Private" : "Public"}
                            {entry.defaultBranch ? ` · ${entry.defaultBranch}` : ""}
                          </div>
                        </div>
                        <button
                          type="button"
                          className="btn small p"
                          disabled={ghCloneBusy || !ghTargetDir}
                          onClick={() => {
                            if (!onGhClone || !ghTargetDir) return;
                            setGhCloneError(null);
                            void onGhClone({
                              ownerWithName: entry.nameWithOwner,
                              targetParentDir: ghTargetDir,
                            })
                              .then(() => {
                                setGhCloneOpen(false);
                              })
                              .catch((err) => {
                                setGhCloneError(
                                  formatIpcError(err, "Failed to clone repository"),
                                );
                              });
                          }}
                        >
                          {ghCloneBusy ? "Cloning..." : "Clone"}
                        </button>
                      </div>
                    ))}
                  </div>
                );
              })()}
            </div>
          )}

          {activeRepos.length === 0 ? (
            <div className="card" style={{ marginBottom: 0 }}>
              <p className="muted" style={{ marginBottom: 0 }}>
                No repositories or folders attached to {resolvedWorkspaceName} yet. Click{" "}
                <strong>Add local folder</strong> to register a checkout or folder.
              </p>
            </div>
          ) : (
            <div className="rl">
              {activeRepos.map((entry) => {
                const r = entry.repository;
                const checkout = entry.activeCheckout ?? entry.checkouts[0] ?? null;
                const isGit = r.kind === "git";
                const isEditing = editingRepoId === r.id;
                const updateBusy =
                  operationsByKey[`repo:update:${r.id}`]?.busy ?? false;
                const removeBusy = checkout
                  ? (operationsByKey[`repo:removeCheckout:${checkout.id}`]?.busy ?? false)
                  : false;

                return (
                  <div key={r.id} className="rl-row">
                    <span className="rl-ic">
                      <CockpitIcon name={isGit ? "branch" : "folder"} size={15} />
                    </span>
                    <div className="rl-b">
                      {isEditing ? (
                        <form
                          className="actions-inline"
                          onSubmit={(e) => {
                            e.preventDefault();
                            if (!onUpdateRepo) return;
                            setRepoActionError(null);
                            void onUpdateRepo({
                              repositoryId: r.id,
                              name: editRepoName.trim() || r.name,
                              shortTag: editRepoTag.trim() || r.shortTag,
                            })
                              .then(() => setEditingRepoId(null))
                              .catch((err) => {
                                setRepoActionError(
                                  formatIpcError(err, "Failed to update repository"),
                                );
                              });
                          }}
                        >
                          <input
                            type="text"
                            aria-label="Repository name"
                            value={editRepoName}
                            onChange={(e) => setEditRepoName(e.target.value)}
                            style={{ width: 170 }}
                          />
                          <input
                            type="text"
                            aria-label="Short tag"
                            value={editRepoTag}
                            onChange={(e) => setEditRepoTag(e.target.value)}
                            style={{ width: 90 }}
                          />
                          <button
                            type="submit"
                            className="btn small p"
                            disabled={updateBusy}
                          >
                            Save
                          </button>
                          <button
                            type="button"
                            className="btn small"
                            onClick={() => setEditingRepoId(null)}
                          >
                            Cancel
                          </button>
                        </form>
                      ) : (
                        <div className="rl-n">
                          <span className="nm">{r.name}</span>
                          <span
                            className="rtag"
                            title="Short tag used in the sidebar"
                          >
                            {r.shortTag}
                          </span>
                          {checkout && checkout.validationState !== "valid" && (
                            <span className="badge warn">
                              {checkout.validationState === "missing"
                                ? "Missing on disk"
                                : checkout.validationState === "grant_revoked"
                                  ? "Access revoked"
                                  : checkout.validationState === "remote_mismatch"
                                    ? "Remote changed"
                                    : checkout.validationState}
                            </span>
                          )}
                          {onUpdateRepo && (
                            <button
                              type="button"
                              className="lnk"
                              onClick={() => {
                                setEditingRepoId(r.id);
                                setEditRepoName(r.name);
                                setEditRepoTag(r.shortTag);
                              }}
                            >
                              Edit tag
                            </button>
                          )}
                        </div>
                      )}
                      {isGit ? (
                        <div className="rl-s mono">
                          {r.normalizedRemoteUrl ? (
                            <>
                              {r.normalizedRemoteUrl}
                              <span className="det">remote detected</span>
                            </>
                          ) : (
                            "Local Git repository"
                          )}
                        </div>
                      ) : (
                        <div className="rl-s">
                          {(entry.nestedRepositoryIds?.length ?? 0) > 0
                            ? `Folder · ${entry.nestedRepositoryIds!.length} Git ${
                                entry.nestedRepositoryIds!.length === 1
                                  ? "repo"
                                  : "repos"
                              }`
                            : "Folder · no Git"}
                        </div>
                      )}
                      {checkout && (
                        <div className="rl-s mono">{checkout.canonicalPath}</div>
                      )}
                      {!isGit &&
                        (entry.excludedChildPaths?.length ?? 0) > 0 && (
                          <div
                            className="rl-s"
                            style={{ marginTop: 4, display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center" }}
                          >
                            <span className="faint">Excluded:</span>
                            {entry.excludedChildPaths!.map((exPath) => {
                              const baseName =
                                exPath.split(/[\\/]/).filter(Boolean).pop() ??
                                exPath;
                              return (
                                <span
                                  key={exPath}
                                  className="actions-inline"
                                  style={{ gap: 4 }}
                                >
                                  <span className="mono">{baseName}</span>
                                  {onRegisterLocalRepo && (
                                    <button
                                      type="button"
                                      className="lnk"
                                      onClick={() => {
                                        setRepoActionError(null);
                                        void onRegisterLocalRepo(exPath).catch(
                                          (err) =>
                                            setRepoActionError(
                                              formatIpcError(
                                                err,
                                                "Failed to re-include repository",
                                              ),
                                            ),
                                        );
                                      }}
                                    >
                                      Re-include
                                    </button>
                                  )}
                                </span>
                              );
                            })}
                          </div>
                        )}
                    </div>
                    <div className="rl-st">
                      {isGit && checkout ? (
                        <>
                          <span className="mono">
                            {checkout.currentBranch ?? "detached"} ·{" "}
                            {checkout.dirtyFileCount > 0
                              ? `${checkout.dirtyFileCount} uncommitted`
                              : "clean"}
                          </span>
                          <span className="faint">
                            {checkout.activeWorktreeCount}{" "}
                            {checkout.activeWorktreeCount === 1
                              ? "worktree"
                              : "worktrees"}
                          </span>
                        </>
                      ) : (
                        <span className="faint">Read-only by default</span>
                      )}
                      {checkout && onRemoveCheckout && (
                        confirmRemoveCheckoutId === checkout.id ? (
                          <div className="actions-inline" style={{ marginTop: 4 }}>
                            <button
                              type="button"
                              className="btn small danger"
                              disabled={removeBusy}
                              onClick={() => {
                                setRepoActionError(null);
                                void onRemoveCheckout(checkout.id)
                                  .then(() => setConfirmRemoveCheckoutId(null))
                                  .catch((err) => {
                                    setRepoActionError(
                                      formatIpcError(err, "Failed to remove checkout"),
                                    );
                                  });
                              }}
                            >
                              {removeBusy ? "Removing..." : "Confirm remove"}
                            </button>
                            <button
                              type="button"
                              className="btn small"
                              disabled={removeBusy}
                              onClick={() => setConfirmRemoveCheckoutId(null)}
                            >
                              Cancel
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            className="btn small danger"
                            disabled={removeBusy}
                            style={{ marginTop: 4 }}
                            onClick={() =>
                              setConfirmRemoveCheckoutId(checkout.id)
                            }
                          >
                            Remove checkout
                          </button>
                        )
                      )}
                      {!checkout &&
                        entry.checkouts.length === 0 &&
                        (onArchiveRepo || onUpdateRepo) && (
                          confirmArchiveRepoId === r.id ? (
                            <div className="actions-inline" style={{ marginTop: 4 }}>
                              <button
                                type="button"
                                className="btn small danger"
                                disabled={updateBusy}
                                onClick={() => {
                                  setRepoActionError(null);
                                  const run = onArchiveRepo
                                    ? onArchiveRepo(r.id)
                                    : cockpitStore.updateWorkspaceRepo({
                                        workspaceConnectionId: activeWorkspaceId,
                                        repositoryId: r.id,
                                        archive: true,
                                      });
                                  void run
                                    .then(() => setConfirmArchiveRepoId(null))
                                    .catch((err) => {
                                      setRepoActionError(
                                        formatIpcError(
                                          err,
                                          "Failed to remove repository",
                                        ),
                                      );
                                    });
                                }}
                              >
                                {updateBusy ? "Removing..." : "Confirm remove"}
                              </button>
                              <button
                                type="button"
                                className="btn small"
                                disabled={updateBusy}
                                onClick={() => setConfirmArchiveRepoId(null)}
                              >
                                Cancel
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              className="btn small danger"
                              disabled={updateBusy}
                              style={{ marginTop: 4 }}
                              onClick={() => setConfirmArchiveRepoId(r.id)}
                            >
                              Remove repo
                            </button>
                          )
                        )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          <div className="note">
            <b>New threads start with Business data only.</b>{" "}
            {rememberedLastUsedSummary ? (
              <>
                Switch environments directly under any thread composer, or use
                your last-used set:{" "}
                <span className="mono" style={{ fontSize: 11.5 }}>
                  {rememberedLastUsedSummary}
                </span>
                .
              </>
            ) : (
              "Every registered repository above is automatically available as a 1-click environment under the thread composer."
            )}
          </div>

          <h3>
            <span>Environments</span>
            <span style={{ flex: 1 }} />
            {onRefreshRepositories &&
              activeRepos.some((r) => r.repository.kind === "folder") && (
                <button
                  type="button"
                  className="btn small"
                  disabled={!inTauri || rescanBusy}
                  onClick={() => {
                    setRescanBusy(true);
                    setRepoActionError(null);
                    void onRefreshRepositories()
                      .catch((err) =>
                        setRepoActionError(
                          formatIpcError(err, "Failed to rescan folders"),
                        ),
                      )
                      .finally(() => setRescanBusy(false));
                  }}
                >
                  {rescanBusy ? "Rescanning…" : "Rescan folders"}
                </button>
              )}
            {onCreateEnvironment && activeRepos.length > 0 && (
              <button
                type="button"
                className="btn small"
                disabled={!inTauri || envFormBusy}
                onClick={() => {
                  const firstGit = activeRepos.find(
                    (r) => r.repository.kind === "git",
                  );
                  const firstAny = firstGit ?? activeRepos[0] ?? null;
                  setEditingEnvId(null);
                  setEnvFormName("");
                  setEnvFormDescription("");
                  setEnvFormWritableRepoIds(
                    firstAny ? [firstAny.repository.id] : [],
                  );
                  setEnvFormRefRepoIds([]);
                  setEnvFormRuntimeKind(
                    firstAny?.repository.kind === "git"
                      ? "git-worktree"
                      : "local-folder",
                  );
                  setEnvFormDefaultMode("standard");
                  setEnvFormMaxMode("full-access");
                  setEnvActionError(null);
                  setEnvFormOpen((prev) => !prev);
                }}
              >
                {envFormOpen && !editingEnvId ? "Close form" : "+ New environment"}
              </button>
            )}
          </h3>

          {envActionError && (
            <div className="muted" style={{ color: "var(--danger)", marginBottom: 8 }}>
              {envActionError}
            </div>
          )}

          {envFormOpen && (() => {
            const writableEntries = envFormWritableRepoIds
              .map((id) => activeRepos.find((r) => r.repository.id === id))
              .filter((r): r is WorkspaceRepositoryWithCheckout => Boolean(r));
            const coveredByWritableParent = new Map<string, string>();
            for (const entry of writableEntries) {
              if (entry.repository.kind !== "folder") continue;
              for (const childId of entry.nestedRepositoryIds ?? []) {
                if (!coveredByWritableParent.has(childId)) {
                  coveredByWritableParent.set(childId, entry.repository.name);
                }
              }
            }
            const worktreeEligible =
              writableEntries.length > 0 &&
              writableEntries.every(
                (e) =>
                  e.repository.kind === "git" ||
                  (e.repository.kind === "folder" &&
                    (e.nestedRepositoryIds?.length ?? 0) > 0),
              );
            const primaryId = writableEntries[0]?.repository.id ?? null;

            return (
            <form
              className="card"
              style={{ marginBottom: 12 }}
              onSubmit={(e) => {
                e.preventDefault();
                const trimmedName = envFormName.trim();
                if (!trimmedName) {
                  setEnvActionError("Environment name is required.");
                  return;
                }
                const writableIds = writableEntries.map((r) => r.repository.id);
                const writableSet = new Set(writableIds);
                const refIds = envFormRefRepoIds.filter(
                  (id) =>
                    !writableSet.has(id) && !coveredByWritableParent.has(id),
                );
                if (writableIds.length === 0 && refIds.length === 0) {
                  setEnvActionError(
                    "Choose at least one writable repository or read-only reference repository.",
                  );
                  return;
                }
                const effectiveRuntime: EnvironmentRuntimeKind =
                  !worktreeEligible
                    ? "local-folder"
                    : envFormRuntimeKind === "git-worktree"
                      ? "git-worktree"
                      : "local-folder";
                const effectiveMax: LocalApprovalMode =
                  writableIds.length === 0 ? "standard" : envFormMaxMode;
                const effectiveDefault: "standard" | "accept-edits" =
                  writableIds.length === 0 || effectiveMax === "standard"
                    ? "standard"
                    : envFormDefaultMode;

                setEnvFormBusy(true);
                setEnvActionError(null);
                const run = editingEnvId
                  ? onUpdateEnvironment?.({
                      environmentId: editingEnvId,
                      name: trimmedName,
                      description: envFormDescription.trim() || null,
                      runtimeKind: effectiveRuntime,
                      primaryRepositoryId: primaryId,
                      writableRepositoryIds: writableIds,
                      referenceRepositoryIds: refIds,
                      defaultLocalApprovalMode: effectiveDefault,
                      maxLocalApprovalMode: effectiveMax,
                    })
                  : onCreateEnvironment?.({
                      name: trimmedName,
                      description: envFormDescription.trim() || null,
                      runtimeKind: effectiveRuntime,
                      primaryRepositoryId: primaryId,
                      writableRepositoryIds: writableIds,
                      referenceRepositoryIds: refIds,
                      defaultLocalApprovalMode: effectiveDefault,
                      maxLocalApprovalMode: effectiveMax,
                    });
                void Promise.resolve(run)
                  .then(() => {
                    setEnvFormOpen(false);
                    setEditingEnvId(null);
                    setEnvFormName("");
                    setEnvFormDescription("");
                  })
                  .catch((err) => {
                    setEnvActionError(
                      formatIpcError(err, "Failed to save environment"),
                    );
                  })
                  .finally(() => setEnvFormBusy(false));
              }}
            >
              <div className="ct" style={{ marginBottom: 8 }}>
                {editingEnvId ? "Edit environment" : "New reusable environment"}
              </div>
              <div className="onboarding-grid">
                <label className="field-label">
                  Name
                  <input
                    type="text"
                    placeholder="e.g. Full-stack release"
                    value={envFormName}
                    onChange={(e) => setEnvFormName(e.target.value)}
                  />
                </label>
                <label className="field-label">
                  Description (optional)
                  <input
                    type="text"
                    placeholder="Writable repos plus read-only context"
                    value={envFormDescription}
                    onChange={(e) => setEnvFormDescription(e.target.value)}
                  />
                </label>
              </div>
              <div style={{ marginTop: 10 }}>
                <div className="field-label" style={{ marginBottom: 6 }}>
                  Repositories &amp; folders
                </div>
                <div className="erl">
                  {activeRepos.map((entry) => {
                    const r = entry.repository;
                    const coveredBy = coveredByWritableParent.get(r.id) ?? null;
                    const isWritable =
                      !coveredBy && envFormWritableRepoIds.includes(r.id);
                    const isRef =
                      !coveredBy &&
                      !isWritable &&
                      envFormRefRepoIds.includes(r.id);
                    const nestedCount = entry.nestedRepositoryIds?.length ?? 0;
                    return (
                      <div
                        key={r.id}
                        className={`er ${isWritable ? "prim" : ""} ${
                          !isWritable && !isRef && !coveredBy ? "off" : ""
                        }`}
                      >
                        <div className="er-b">
                          <div className="er-n">
                            <span className="mono">{r.name}</span>
                            {r.kind === "folder" && nestedCount > 0 && (
                              <span className="badge">
                                {nestedCount} Git{" "}
                                {nestedCount === 1 ? "repo" : "repos"}
                              </span>
                            )}
                          </div>
                        </div>
                        {coveredBy ? (
                          <span className="er-inc">
                            Included via {coveredBy}
                          </span>
                        ) : (
                          <div
                            className="seg sm"
                            role="group"
                            aria-label={`Access for ${r.name}`}
                          >
                            <button
                              type="button"
                              className={!isWritable && !isRef ? "on" : ""}
                              aria-pressed={!isWritable && !isRef}
                              onClick={() => {
                                setEnvFormWritableRepoIds((prev) =>
                                  prev.filter((id) => id !== r.id),
                                );
                                setEnvFormRefRepoIds((prev) =>
                                  prev.filter((id) => id !== r.id),
                                );
                              }}
                            >
                              Off
                            </button>
                            <button
                              type="button"
                              className={isRef ? "on" : ""}
                              aria-pressed={isRef}
                              onClick={() => {
                                setEnvFormWritableRepoIds((prev) =>
                                  prev.filter((id) => id !== r.id),
                                );
                                setEnvFormRefRepoIds((prev) =>
                                  prev.includes(r.id) ? prev : [...prev, r.id],
                                );
                              }}
                            >
                              Read-only
                            </button>
                            <button
                              type="button"
                              className={isWritable ? "on wr" : ""}
                              aria-pressed={isWritable}
                              onClick={() => {
                                const childSet = new Set(
                                  r.kind === "folder"
                                    ? (entry.nestedRepositoryIds ?? [])
                                    : [],
                                );
                                setEnvFormRefRepoIds((prev) =>
                                  prev.filter(
                                    (id) => id !== r.id && !childSet.has(id),
                                  ),
                                );
                                setEnvFormWritableRepoIds((prev) => {
                                  const cleaned = prev.filter(
                                    (id) => !childSet.has(id),
                                  );
                                  return cleaned.includes(r.id)
                                    ? cleaned
                                    : [...cleaned, r.id];
                                });
                              }}
                            >
                              Writable
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
              <div className="onboarding-grid" style={{ marginTop: 8 }}>
                <label className="field-label">
                  Runtime
                  <select
                    value={
                      worktreeEligible ? envFormRuntimeKind : "local-folder"
                    }
                    disabled={!worktreeEligible}
                    onChange={(e) =>
                      setEnvFormRuntimeKind(
                        e.target.value as EnvironmentRuntimeKind,
                      )
                    }
                  >
                    <option value="git-worktree">
                      {writableEntries.length > 1 ||
                      writableEntries.some((e) => e.repository.kind === "folder")
                        ? "Isolated Git worktrees (bundle)"
                        : "Isolated Git worktree"}
                    </option>
                    <option value="local-folder">Local folder checkout</option>
                  </select>
                </label>
                {writableEntries.length > 1 &&
                  (!worktreeEligible ||
                    envFormRuntimeKind !== "git-worktree") && (
                    <label className="field-label">
                      Starting directory (cwd)
                      <select
                        value={primaryId ?? ""}
                        onChange={(e) => {
                          const nextPrimary = e.target.value;
                          setEnvFormWritableRepoIds((prev) => [
                            nextPrimary,
                            ...prev.filter((id) => id !== nextPrimary),
                          ]);
                        }}
                      >
                        {writableEntries.map((entry) => (
                          <option
                            key={entry.repository.id}
                            value={entry.repository.id}
                          >
                            {entry.repository.name}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
              </div>
              <div className="onboarding-grid" style={{ marginTop: 8 }}>
                <label className="field-label">
                  Default permission
                  <select
                    value={
                      writableEntries.length === 0 ||
                      envFormMaxMode === "standard"
                        ? "standard"
                        : envFormDefaultMode
                    }
                    disabled={
                      writableEntries.length === 0 ||
                      envFormMaxMode === "standard"
                    }
                    onChange={(e) =>
                      setEnvFormDefaultMode(
                        e.target.value as "standard" | "accept-edits",
                      )
                    }
                  >
                    <option value="standard">Standard</option>
                    <option value="accept-edits">Accept edits</option>
                  </select>
                </label>
                <label className="field-label">
                  Max permission ceiling
                  <select
                    value={
                      writableEntries.length === 0 ? "standard" : envFormMaxMode
                    }
                    disabled={writableEntries.length === 0}
                    onChange={(e) => {
                      const nextMax = e.target.value as LocalApprovalMode;
                      setEnvFormMaxMode(nextMax);
                      if (nextMax === "standard") {
                        setEnvFormDefaultMode("standard");
                      }
                    }}
                  >
                    <option value="standard">Standard</option>
                    <option value="accept-edits">Accept edits</option>
                    <option value="full-access">Full access</option>
                  </select>
                </label>
              </div>
              <div className="acts" style={{ marginTop: 10 }}>
                <button
                  type="submit"
                  className="btn small p"
                  disabled={envFormBusy || !envFormName.trim()}
                >
                  {envFormBusy
                    ? "Saving…"
                    : editingEnvId
                      ? "Save changes"
                      : "Create environment"}
                </button>
                <button
                  type="button"
                  className="btn small"
                  disabled={envFormBusy}
                  onClick={() => {
                    setEnvFormOpen(false);
                    setEditingEnvId(null);
                    setEnvActionError(null);
                  }}
                >
                  Cancel
                </button>
              </div>
            </form>
            );
          })()}

          <div className="rl">
            <div className="rl-row">
              <span className="rl-ic">
                <CockpitIcon name="home" size={15} />
              </span>
              <div className="rl-b">
                <div className="rl-n">
                  <span className="nm">Business data only</span>
                  <span className="rtag">Built-in</span>
                </div>
                <div className="rl-s">
                  {resolvedWorkspaceName} data only — no local files or commands
                </div>
              </div>
              <div className="rl-st">
                <span className="faint">Default for new threads</span>
              </div>
            </div>

            {workspaceEnvironments
              .filter((env) => env.source === "custom" && !env.archivedAt)
              .map((env) => {
                const writableIds = getEnvironmentWritableRepositoryIds(env);
                const writableRepos = writableIds
                  .map((id) => activeRepos.find((r) => r.repository.id === id))
                  .filter(
                    (r): r is WorkspaceRepositoryWithCheckout => Boolean(r),
                  );
                const refRepos = env.referenceRepositoryIds
                  .map((id) => activeRepos.find((r) => r.repository.id === id))
                  .filter(
                    (r): r is WorkspaceRepositoryWithCheckout => Boolean(r),
                  );
                const archiveBusy =
                  operationsByKey[`env:archive:${env.id}`]?.busy ?? false;
                return (
                  <div key={env.id} className="rl-row">
                    <span className="rl-ic">
                      <CockpitIcon
                        name={
                          env.runtimeKind === "git-worktree"
                            ? "branch"
                            : "folder"
                        }
                        size={15}
                      />
                    </span>
                    <div className="rl-b">
                      <div className="rl-n">
                        <span className="nm">{env.name}</span>
                        <span className="rtag">
                          {env.runtimeKind === "git-worktree"
                            ? "worktree"
                            : "local"}
                        </span>
                        <span className="badge">
                          max{" "}
                          {env.maxLocalApprovalMode === "full-access"
                            ? "Full access"
                            : env.maxLocalApprovalMode === "accept-edits"
                              ? "Accept edits"
                              : "Standard"}
                        </span>
                      </div>
                      {env.description && (
                        <div className="rl-s">{env.description}</div>
                      )}
                      <div className="rl-s mono">
                        {writableRepos.length > 0
                          ? `${writableRepos.map((r) => r.repository.name).join(", ")}${
                              refRepos.length > 0
                                ? ` + ${refRepos
                                    .map((r) => `${r.repository.shortTag} (ro)`)
                                    .join(", ")}`
                                : ""
                            }`
                          : refRepos.length > 0
                            ? `Read-only: ${refRepos
                                .map((r) => r.repository.name)
                                .join(", ")}`
                            : "No repositories bound"}
                      </div>
                    </div>
                    <div className="rl-st">
                      <div className="actions-inline">
                        {onUpdateEnvironment && (
                          <button
                            type="button"
                            className="btn small"
                            disabled={envFormBusy || archiveBusy}
                            onClick={() => {
                              setEditingEnvId(env.id);
                              setEnvFormName(env.name);
                              setEnvFormDescription(env.description ?? "");
                              setEnvFormWritableRepoIds(writableIds);
                              setEnvFormRefRepoIds([
                                ...env.referenceRepositoryIds,
                              ]);
                              setEnvFormRuntimeKind(env.runtimeKind);
                              setEnvFormDefaultMode(
                                env.defaultLocalApprovalMode,
                              );
                              setEnvFormMaxMode(env.maxLocalApprovalMode);
                              setEnvActionError(null);
                              setEnvFormOpen(true);
                            }}
                          >
                            Edit
                          </button>
                        )}
                        {onArchiveEnvironment &&
                          (confirmArchiveEnvId === env.id ? (
                            <>
                              <button
                                type="button"
                                className="btn small danger"
                                disabled={archiveBusy}
                                onClick={() => {
                                  setEnvActionError(null);
                                  void onArchiveEnvironment(env.id)
                                    .then(() => setConfirmArchiveEnvId(null))
                                    .catch((err) => {
                                      setEnvActionError(
                                        formatIpcError(
                                          err,
                                          "Failed to archive environment",
                                        ),
                                      );
                                    });
                                }}
                              >
                                {archiveBusy ? "Archiving…" : "Confirm"}
                              </button>
                              <button
                                type="button"
                                className="btn small"
                                disabled={archiveBusy}
                                onClick={() => setConfirmArchiveEnvId(null)}
                              >
                                Cancel
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              className="btn small danger"
                              disabled={archiveBusy}
                              onClick={() => setConfirmArchiveEnvId(env.id)}
                            >
                              Archive
                            </button>
                          ))}
                      </div>
                    </div>
                  </div>
                );
              })}
          </div>

          {visibleProjectDefaults.length > 0 && (
            <>
              <h3>
                <span>Project defaults</span>
              </h3>
              <div className="list-card" ref={changeDefaultMenuRef}>
                {visibleProjectDefaults.map((def) => {
                  const env =
                    activeSelectableEnvironments.find(
                      (e) => e.id === def.environmentId,
                    ) ??
                    workspaceEnvironments.find(
                      (e) => e.id === def.environmentId,
                    );
                  const envName = env?.name ?? "Removed environment";
                  const projLabel =
                    projectLabelById.get(def.projectRecordId) ??
                    "Unknown project";
                  const isOpen =
                    openDefaultChangeProjId === def.projectRecordId;
                  return (
                    <div key={def.projectRecordId} className="lrow">
                      <span className="ic">
                        <CockpitIcon
                          name={
                            env?.runtimeKind === "git-worktree"
                              ? "branch"
                              : env?.runtimeKind === "scratch"
                                ? "home"
                                : "folder"
                          }
                          size={14}
                        />
                      </span>
                      <div className="cp">
                        <div className="nm">{projLabel}</div>
                        <div className="sub">New threads start in {envName}</div>
                      </div>
                      <div style={{ position: "relative" }}>
                        <button
                          type="button"
                          className="btn small"
                          aria-haspopup="menu"
                          aria-expanded={isOpen}
                          onClick={() =>
                            setOpenDefaultChangeProjId((prev) =>
                              prev === def.projectRecordId
                                ? null
                                : def.projectRecordId,
                            )
                          }
                        >
                          Change <CockpitIcon name="chev" size={10} />
                        </button>
                        {isOpen && (
                          <div
                            className="pop change-pop"
                            role="menu"
                            aria-label={`Change default environment for ${projLabel}`}
                          >
                            <div className="pop-sec">Default environment</div>
                            <button
                              type="button"
                              className="pi"
                              role="menuitemradio"
                              aria-checked={false}
                              onClick={() => {
                                setOpenDefaultChangeProjId(null);
                                void onSetProjectDefault?.(
                                  def.projectRecordId,
                                  null,
                                );
                              }}
                            >
                              <span className="ic">
                                <CockpitIcon name="home" size={13} />
                              </span>
                              <span className="nm">
                                Business data only (clears default)
                              </span>
                            </button>
                            {activeSelectableEnvironments.map((opt) => {
                              const checked = def.environmentId === opt.id;
                              return (
                                <button
                                  key={opt.id}
                                  type="button"
                                  className="pi"
                                  role="menuitemradio"
                                  aria-checked={checked}
                                  onClick={() => {
                                    setOpenDefaultChangeProjId(null);
                                    void onSetProjectDefault?.(
                                      def.projectRecordId,
                                      opt.id,
                                    );
                                  }}
                                >
                                  <span className="ic">
                                    <CockpitIcon
                                      name={
                                        opt.runtimeKind === "git-worktree"
                                          ? "branch"
                                          : "folder"
                                      }
                                      size={13}
                                    />
                                  </span>
                                  <span className="nm">{opt.name}</span>
                                  {checked && (
                                    <span className="ck">
                                      <CockpitIcon name="check" size={13} />
                                    </span>
                                  )}
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </div>
                      <button
                        type="button"
                        className="btn small"
                        onClick={() => {
                          setOpenDefaultChangeProjId(null);
                          void onSetProjectDefault?.(def.projectRecordId, null);
                        }}
                      >
                        Clear
                      </button>
                    </div>
                  );
                })}
              </div>
              <div className="note">
                Only projects you’ve explicitly set appear here. Also editable
                from a project’s <b>···</b> menu in the sidebar.
              </div>
            </>
          )}

          {(() => {
            const unattachedGrantedFolders = grantedFolders.filter(
              (f) => !registeredPaths.has(f),
            );
            const showGrantedCard =
              activeRepos.length === 0
                ? grantedFolders.length > 0
                : unattachedGrantedFolders.length > 0;
            if (!showGrantedCard) return null;
            const list =
              activeRepos.length === 0
                ? grantedFolders
                : unattachedGrantedFolders;
            return (
              <div className="card" style={{ marginTop: 14 }}>
                <div
                  className="actions-inline"
                  style={{ justifyContent: "space-between", marginBottom: 10 }}
                >
                  <div className="ct" style={{ margin: 0 }}>
                    {activeRepos.length === 0
                      ? `Granted Local Folders (${resolvedWorkspaceName})`
                      : `Additional unattached folder grants (${resolvedWorkspaceName})`}
                  </div>
                  <button
                    type="button"
                    className="btn small"
                    disabled={!inTauri || foldersBusy}
                    onClick={() => void onAddGrantedFolder()}
                  >
                    + Grant folder
                  </button>
                </div>
                <div className="row-list">
                  {list.map((folder) => (
                    <div key={folder} className="item-row">
                      <span className="mono">{folder}</span>
                      <button
                        type="button"
                        className="btn small danger"
                        disabled={foldersBusy}
                        onClick={() => void onRemoveGrantedFolder(folder)}
                      >
                        Revoke
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            );
          })()}

          {!ghProbeResult?.installed && onGhProbe && (
            <div className="note" style={{ marginTop: 12 }}>
              <b>GitHub CLI optional.</b> Local folders and Git work offline. Install or sign in to{" "}
              <code>gh</code> if you want to clone org repositories from Desktop.{" "}
              <button
                type="button"
                className="lnk"
                disabled={!inTauri || ghProbeBusy}
                onClick={() => void onGhProbe()}
              >
                {ghProbeBusy ? "Checking gh…" : "Re-check gh"}
              </button>
            </div>
          )}

          <h3>
            <span>GitHub · optional</span>
          </h3>
          {(() => {
            if (isLocalWorkspace || (resolvedGitHubStatus && !resolvedGitHubStatus.available)) {
              const title = isLocalWorkspace
                ? "GitHub · Local Mode"
                : resolvedGitHubStatus?.mode === "module_disabled"
                  ? "GitHub module not enabled"
                  : "GitHub · Offline";
              const copy = isLocalWorkspace
                ? "GitHub App sync is available in paired Cloud / self-hosted workspaces. Local folders and Git work without it."
                : resolvedGitHubStatus?.message ??
                  "Connect to this workspace to check or manage its GitHub App installation. Local folders and Git work without it.";
              return (
                <div className="card gh">
                  <div className="gh-h">
                    <span className="gh-ic">
                      <CockpitIcon name="branch" size={15} />
                    </span>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div className="ct">{title}</div>
                      <div className="muted">{copy}</div>
                    </div>
                    {!isLocalWorkspace && (
                      <button
                        type="button"
                        className="btn small"
                        disabled={!inTauri || githubStatusBusy}
                        onClick={() => {
                          setGithubActionError(null);
                          void handleLoadGitHubStatus().catch((err) => {
                            setGithubActionError(
                              formatIpcError(err, "Failed to refresh GitHub status"),
                            );
                          });
                        }}
                      >
                        {githubStatusBusy ? "Checking..." : "Refresh status"}
                      </button>
                    )}
                  </div>
                  {githubOpError && (
                    <div
                      className="muted"
                      style={{ color: "var(--danger)", marginTop: 8 }}
                      role="alert"
                    >
                      {githubOpError}
                    </div>
                  )}
                </div>
              );
            }

            if (
              resolvedGitHubStatus?.available &&
              resolvedGitHubStatus.connected &&
              resolvedGitHubStatus.installation
            ) {
              const inst = resolvedGitHubStatus.installation;
              const ghRepoList = resolvedGitHubStatus.repositories.filter(
                (r) => r.installationId == null || r.installationId === inst.id,
              );
              const matchedLocalIds = new Set(
                ghRepoList
                  .map((r) => r.matchedLocalRepositoryId)
                  .filter((id): id is string => Boolean(id)),
              );
              const unmatchedLocalGitRepos = activeRepos.filter(
                (r) =>
                  r.repository.kind === "git" &&
                  !matchedLocalIds.has(r.repository.id),
              );
              const cloneTarget = ghTargetDir;
              const appNeedle = ghAppFilter.trim().toLowerCase();
              const filteredGhAppRepos = appNeedle
                ? ghRepoList.filter((r) =>
                    r.fullName.toLowerCase().includes(appNeedle),
                  )
                : ghRepoList;
              const visibleGhAppRepos = filteredGhAppRepos.slice(0, ghAppLimit);
              const hasMoreGhAppRepos =
                filteredGhAppRepos.length > visibleGhAppRepos.length;
              const knownExternalIds = new Set(
                ghRepoList
                  .map((r) => r.externalId)
                  .filter((id): id is string => Boolean(id)),
              );
              const discoveredRepos = (
                resolvedGitHubStatus.discoveredRepositories ?? []
              ).filter(
                (d) =>
                  !knownExternalIds.has(d.externalId) &&
                  (!appNeedle || d.fullName.toLowerCase().includes(appNeedle)),
              );
              const nextDiscoverCursor = resolvedGitHubStatus.nextCursor ?? null;

              return (
                <div className="card gh">
                  <div className="gh-h">
                    <span className="gh-ic">
                      <CockpitIcon name="branch" size={15} />
                    </span>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div className="ct">
                        <span>
                          GitHub ·{" "}
                          {inst.accountLogin ?? `#${inst.githubInstallationId}`}
                        </span>
                        <span
                          className={`badge ${inst.suspendedAt ? "warn" : "ok"}`}
                        >
                          {inst.suspendedAt ? "Suspended" : "Connected"}
                        </span>
                      </div>
                      <div className="muted">
                        {ghRepoList.length}{" "}
                        {ghRepoList.length === 1
                          ? "repository"
                          : "repositories"}{" "}
                        visible to the App. Tick the ones that belong to this
                        workspace.
                      </div>
                    </div>
                    <div className="actions-inline">
                      <button
                        type="button"
                        className="btn small"
                        disabled={!inTauri || githubDiscoverBusy || githubStatusBusy}
                        onClick={() => {
                          setGithubActionError(null);
                          void handleDiscoverGitHub({
                            installationId: inst.id,
                          }).catch((err) => {
                            setGithubActionError(
                              formatIpcError(
                                err,
                                "Failed to discover GitHub repositories",
                              ),
                            );
                          });
                        }}
                      >
                        {githubDiscoverBusy ? "Discovering..." : "Discover repos"}
                      </button>
                      <button
                        type="button"
                        className="btn small"
                        disabled={!inTauri || githubDisconnectBusy}
                        onClick={() => {
                          setGithubActionError(null);
                          void handleDisconnectGitHub({
                            installationId: inst.id,
                            expectedVersion: inst.version,
                          }).catch((err) => {
                            setGithubActionError(
                              formatIpcError(err, "Failed to disconnect GitHub App"),
                            );
                          });
                        }}
                      >
                        {githubDisconnectBusy ? "Disconnecting..." : "Disconnect"}
                      </button>
                    </div>
                  </div>

                  {githubOpError && (
                    <div
                      className="muted"
                      style={{ color: "var(--danger)", marginTop: 8 }}
                      role="alert"
                    >
                      {githubOpError}
                    </div>
                  )}

                  {(ghRepoList.length > 8 || discoveredRepos.length > 8) && (
                    <div style={{ marginTop: 10 }}>
                      <input
                        type="search"
                        placeholder="Filter App repositories…"
                        aria-label="Filter GitHub App repositories"
                        value={ghAppFilter}
                        onChange={(e) => setGhAppFilter(e.target.value)}
                        style={{ width: "100%" }}
                      />
                    </div>
                  )}

                  <div
                    className="row-list"
                    style={{
                      marginTop: 12,
                      paddingTop: 8,
                      borderTop: "1px solid var(--border)",
                      gap: 4,
                    }}
                  >
                    {ghRepoList.length === 0 &&
                    discoveredRepos.length === 0 &&
                    unmatchedLocalGitRepos.length === 0 ? (
                      <div className="muted">
                        No repositories visible to this installation yet.
                      </div>
                    ) : (
                      <>
                        {visibleGhAppRepos.map((repo) => {
                          const hasLocal = Boolean(
                            repo.matchedLocalRepositoryId ||
                              repo.matchedLocalCheckoutPath,
                          );
                          const isCloningThis =
                            ghCloneBusy && cloningRepoFullName === repo.fullName;
                          const canToggle = Boolean(
                            inTauri &&
                              repo.externalId &&
                              !githubSelectReposBusy &&
                              !inst.suspendedAt,
                          );
                          return (
                            <div
                              key={repo.id}
                              className="item-row"
                              style={{ minHeight: 34, padding: "4px 6px" }}
                            >
                              <button
                                type="button"
                                className="actions-inline"
                                style={{ flex: 1, minWidth: 0, gap: 10 }}
                                aria-pressed={repo.enabled}
                                disabled={!canToggle}
                                onClick={() => {
                                  if (!repo.externalId) return;
                                  setGithubActionError(null);
                                  void handleSelectGitHubRepos({
                                    installationId: inst.id,
                                    expectedVersion: inst.version,
                                    ...(repo.enabled
                                      ? { removeRepositoryIds: [repo.externalId] }
                                      : { addRepositoryIds: [repo.externalId] }),
                                  }).catch((err) => {
                                    setGithubActionError(
                                      formatIpcError(
                                        err,
                                        "Failed to update repository selection",
                                      ),
                                    );
                                  });
                                }}
                              >
                                <span className={`ck${repo.enabled ? " on" : ""}`}>
                                  <CockpitIcon name="check" size={11} strokeWidth={2} />
                                </span>
                                <span
                                  className="mono"
                                  style={{
                                    overflow: "hidden",
                                    textOverflow: "ellipsis",
                                    whiteSpace: "nowrap",
                                  }}
                                >
                                  <span className="faint">{repo.owner}/</span>
                                  {repo.name}
                                </span>
                              </button>
                              {hasLocal ? (
                                repo.enabled ? (
                                  <span className="badge ok">Matched local</span>
                                ) : (
                                  <span className="badge">Local only</span>
                                )
                              ) : repo.enabled ? (
                                <button
                                  type="button"
                                  className="btn small"
                                  disabled={!inTauri || ghCloneBusy}
                                  onClick={async () => {
                                    setGithubActionError(null);
                                    const targetDir =
                                      cloneTarget ||
                                      (await handleChooseCloneFolder().catch(
                                        (err) => {
                                          setGithubActionError(
                                            formatIpcError(
                                              err,
                                              "Failed to choose clone destination",
                                            ),
                                          );
                                          return null;
                                        },
                                      ));
                                    if (!targetDir) return;
                                    setCloningRepoFullName(repo.fullName);
                                    void handleCloneGitHubRepo(
                                      repo.fullName,
                                      targetDir,
                                    )
                                      .catch((err) => {
                                        setGithubActionError(
                                          formatIpcError(
                                            err,
                                            `Failed to clone ${repo.fullName}`,
                                          ),
                                        );
                                      })
                                      .finally(() => {
                                        setCloningRepoFullName(null);
                                      });
                                  }}
                                >
                                  {isCloningThis ? "Cloning..." : "Clone locally"}
                                </button>
                              ) : (
                                <span className="faint" style={{ fontSize: 11 }}>
                                  Not on this Mac
                                </span>
                              )}
                            </div>
                          );
                        })}

                        {hasMoreGhAppRepos && (
                          <div style={{ marginTop: 6 }}>
                            <button
                              type="button"
                              className="btn small"
                              onClick={() =>
                                setGhAppLimit((prev) => prev + 25)
                              }
                            >
                              Show more (
                              {filteredGhAppRepos.length -
                                visibleGhAppRepos.length}{" "}
                              remaining)
                            </button>
                          </div>
                        )}

                        {discoveredRepos.length > 0 && (
                          <div
                            style={{
                              marginTop: 8,
                              paddingTop: 8,
                              borderTop: "1px dashed var(--border)",
                            }}
                          >
                            <div className="faint" style={{ fontSize: 11, marginBottom: 4 }}>
                              Discovered installation repositories
                            </div>
                            {discoveredRepos.map((disc) => {
                              const canToggle = Boolean(
                                inTauri &&
                                  !githubSelectReposBusy &&
                                  !inst.suspendedAt,
                              );
                              return (
                                <div
                                  key={`disc:${disc.externalId}`}
                                  className="item-row"
                                  style={{ minHeight: 34, padding: "4px 6px" }}
                                >
                                  <button
                                    type="button"
                                    className="actions-inline"
                                    style={{ flex: 1, minWidth: 0, gap: 10 }}
                                    aria-pressed={disc.enabled}
                                    disabled={!canToggle}
                                    onClick={() => {
                                      setGithubActionError(null);
                                      void handleSelectGitHubRepos({
                                        installationId: inst.id,
                                        expectedVersion: inst.version,
                                        ...(disc.enabled
                                          ? { removeRepositoryIds: [disc.externalId] }
                                          : { addRepositoryIds: [disc.externalId] }),
                                      }).catch((err) => {
                                        setGithubActionError(
                                          formatIpcError(
                                            err,
                                            "Failed to update repository selection",
                                          ),
                                        );
                                      });
                                    }}
                                  >
                                    <span className={`ck${disc.enabled ? " on" : ""}`}>
                                      <CockpitIcon name="check" size={11} strokeWidth={2} />
                                    </span>
                                    <span
                                      className="mono"
                                      style={{
                                        overflow: "hidden",
                                        textOverflow: "ellipsis",
                                        whiteSpace: "nowrap",
                                      }}
                                    >
                                      <span className="faint">{disc.owner}/</span>
                                      {disc.name}
                                    </span>
                                  </button>
                                  <span className="faint" style={{ fontSize: 11 }}>
                                    {disc.isPrivate ? "Private" : "Public"}
                                    {disc.defaultBranch ? ` · ${disc.defaultBranch}` : ""}
                                  </span>
                                </div>
                              );
                            })}
                          </div>
                        )}

                        {nextDiscoverCursor && (
                          <div style={{ marginTop: 6 }}>
                            <button
                              type="button"
                              className="btn small"
                              disabled={!inTauri || githubDiscoverBusy}
                              onClick={() => {
                                setGithubActionError(null);
                                void handleDiscoverGitHub({
                                  installationId: inst.id,
                                  cursor: nextDiscoverCursor,
                                }).catch((err) => {
                                  setGithubActionError(
                                    formatIpcError(
                                      err,
                                      "Failed to load more repositories",
                                    ),
                                  );
                                });
                              }}
                            >
                              {githubDiscoverBusy ? "Loading..." : "Load more"}
                            </button>
                          </div>
                        )}

                        {unmatchedLocalGitRepos.map((localEntry) => (
                          <div
                            key={`local-only:${localEntry.repository.id}`}
                            className="item-row"
                            style={{ minHeight: 34, padding: "4px 6px" }}
                          >
                            <span
                              className="mono"
                              style={{
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                              }}
                            >
                              {localEntry.repository.externalRepoFullName ??
                                localEntry.repository.name}
                            </span>
                            <span className="badge">Local only</span>
                          </div>
                        ))}
                      </>
                    )}
                  </div>

                  <div
                    style={{
                      marginTop: 10,
                      paddingTop: 10,
                      borderTop: "1px solid var(--border)",
                    }}
                  >
                    <label className="toggle-row">
                      <input
                        type="checkbox"
                        checked={resolvedGitHubStatus.syncEnabled}
                        disabled={!inTauri || githubSyncBusy}
                        onChange={(e) => {
                          setGithubActionError(null);
                          void handleSetGitHubSync(e.target.checked).catch(
                            (err) => {
                              setGithubActionError(
                                formatIpcError(
                                  err,
                                  "Failed to update PR & CI sync setting",
                                ),
                              );
                            },
                          );
                        }}
                      />
                      <span>
                        <strong>Sync PRs and CI to the GitHub module</strong>
                        <div className="muted" style={{ fontSize: 11.5 }}>
                          Threads and linked tasks show pull request and check
                          status. Webhook intake keeps working without the App.
                        </div>
                      </span>
                    </label>
                  </div>
                </div>
              );
            }

            return (
              <div className="card gh">
                <div className="gh-h">
                  <span className="gh-ic">
                    <CockpitIcon name="branch" size={15} />
                  </span>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div className="ct">
                      {githubConnectingBrowser
                        ? "Waiting for GitHub in your browser…"
                        : "Connect GitHub"}
                    </div>
                    <div className="muted">
                      {githubConnectingBrowser
                        ? "Choose the organization and the repositories the App can see, then click Refresh status."
                        : "Pick repos from your organization, match them to checkouts on this Mac, share the repo list with your team, and show PR and CI status on threads and tasks. Local folders and Git work without it."}
                    </div>
                  </div>
                </div>
                {githubOpError && (
                  <div
                    className="muted"
                    style={{ color: "var(--danger)", marginTop: 8 }}
                    role="alert"
                  >
                    {githubOpError}
                  </div>
                )}
                <div className="acts">
                  <button
                    type="button"
                    className="btn p"
                    disabled={!inTauri || githubConnectBusy}
                    onClick={() => {
                      setGithubActionError(null);
                      setGithubConnectingBrowser(true);
                      void handleConnectGitHubApp().catch((err) => {
                        setGithubConnectingBrowser(false);
                        setGithubActionError(
                          formatIpcError(
                            err,
                            "Failed to open GitHub App setup",
                          ),
                        );
                      });
                    }}
                  >
                    {githubConnectBusy
                      ? "Opening browser..."
                      : "Connect GitHub App"}
                  </button>
                  <button
                    type="button"
                    className="btn"
                    disabled={!inTauri || githubStatusBusy}
                    onClick={() => {
                      setGithubActionError(null);
                      void handleLoadGitHubStatus()
                        .then(() => {
                          setGithubConnectingBrowser(false);
                        })
                        .catch((err) => {
                          setGithubActionError(
                            formatIpcError(
                              err,
                              "Failed to refresh GitHub status",
                            ),
                          );
                        });
                    }}
                  >
                    {githubStatusBusy ? "Refreshing..." : "Refresh status"}
                  </button>
                  <span className="hint">Opens your browser</span>
                </div>
              </div>
            );
          })()}
        </div>
      )}

      {showLocalSection && (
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

        {scopedDeviceGrants.length === 0 ? (
          <p className="muted" style={{ marginBottom: 10 }}>
            No device execution grants recorded yet.
          </p>
        ) : (
          <div className="row-list" style={{ marginBottom: 12 }}>
            {scopedDeviceGrants.map((grant) => {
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
      )}

      {showProvidersSection && (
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
      )}

      {showLocalSection && (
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
      )}

      {showProvidersSection && (
      <div className="card" style={{ marginTop: 14 }}>
        <div className="ct" style={{ marginBottom: 6 }}>
          Bring Your Own Key (API)
        </div>
        <p className="muted" style={{ marginBottom: 12 }}>
          {localStatus?.secretStorageBackend === "local_file"
            ? "Store Anthropic, OpenAI, or Google API keys in this build's private local secret vault (0600 file in app data, used for debug and unsigned builds). Keys never touch SQLite, config files, or WebView storage. Note: other local processes running as your user (including code-execution threads) can read 0600 files."
            : `Store Anthropic, OpenAI, or Google API keys in ${formatSecretStorageBackendLabel(localStatus?.secretStorageBackend)} for Workspace-only threads. Keys never touch SQLite, config files, or WebView storage.`}
        </p>
        <div className="row-list">
          {BYOK_PROVIDERS.map((entry) => {
            const status = byokCredentials.find(
              (c) => c.providerId === entry.id,
            );
            const op = operationsByKey[`byok:${entry.id}`];
            const draftKey = byokDraftKeys[entry.id] ?? "";
            const busy = op?.busy ?? false;
            const saveLabel =
              localStatus?.secretStorageBackend === "local_file"
                ? "Save to Local Vault"
                : "Save to Keychain";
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
                    {busy ? "Saving..." : saveLabel}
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
      )}
    </div>
  );
}
