import { useEffect, useMemo, useRef, useState } from "react";
import {
  CodePanel,
  buildChangeSetKey,
  type CodePanelChangeSet,
} from "../extensions/code/CodePanel.tsx";
import { formatIpcError } from "../ipc.ts";
import { isAttentionThread } from "../store/cockpitStore.ts";
import type { StreamingDeltaState } from "../store/cockpitStore.ts";
import {
  buildGitTargetKey,
  hasCodePanelCapability,
  hasThreadChangesPanel,
  type CapabilityProfile,
  type ChildOutcomeSummary,
  type DesktopGitHubPrBadge,
  type DesktopGitHubStatusResult,
  type DriverCapabilities,
  type GitDiffResult,
  type GitStatusResult,
  type OperationState,
  type ProviderModelDiscoveryEntry,
  type SpawnChildThreadSpec,
  type ThreadGitTargetOptions,
  type ThreadInteraction,
  type ThreadMessage,
  type ThreadRecord,
  type ThreadResolutionState,
  type ThreadSummary,
  type ThreadToolCallRecord,
  type ThreadTurn,
  type WorkspaceRepositoryWithCheckout,
  type WorktreeInspection,
} from "../types.ts";
import { buildProviderModelRows } from "./ModelPicker.tsx";
import { CockpitIcon, providerIconName } from "./Rail.tsx";
import {
  resolvePrimaryRepositoryForThread,
  resolveReferenceRepositoriesForThread,
} from "./Sidebar.tsx";
import { SafeMarkdown } from "./ThreadCanvas.tsx";

export type ContextRailTab = "subs" | "changes" | "context";

export function resolveNewSubthreadPickerState(params: {
  readonly requestedProviderId: string;
  readonly requestedModel: string;
  readonly selectedRepo: WorkspaceRepositoryWithCheckout | null;
  readonly defaultProviderId: string | null;
  readonly providers: readonly DriverCapabilities[];
  readonly providerCatalogs: Readonly<
    Record<string, ProviderModelDiscoveryEntry>
  >;
}) {
  const {
    requestedProviderId,
    requestedModel,
    selectedRepo,
    defaultProviderId,
    providers,
    providerCatalogs,
  } = params;
  const effectiveProfile: CapabilityProfile = selectedRepo
    ? "code-execution"
    : "business";
  const isProviderSupported = (p: DriverCapabilities): boolean => {
    if (!p.supportedProfiles.includes(effectiveProfile)) return false;
    if (p.id === "byok") {
      const models = providerCatalogs[p.id]?.models ?? p.models ?? [];
      return models.some((m) => m.ready);
    }
    return true;
  };
  const eligibleProviders = providers.filter(isProviderSupported);
  const requestedProvider = requestedProviderId.trim()
    ? providers.find((p) => p.id === requestedProviderId.trim()) ?? null
    : null;
  const defaultProvider = defaultProviderId
    ? providers.find((p) => p.id === defaultProviderId) ?? null
    : null;
  const effectiveProvider =
    (requestedProvider && isProviderSupported(requestedProvider)
      ? requestedProvider
      : null) ??
    (defaultProvider && isProviderSupported(defaultProvider)
      ? defaultProvider
      : null) ??
    eligibleProviders[0] ??
    null;
  const effectiveProviderId = effectiveProvider?.id ?? "";
  const modelRowsInfo = effectiveProvider
    ? buildProviderModelRows({
        provider: effectiveProvider,
        catalog: providerCatalogs[effectiveProvider.id],
        profileSupported: isProviderSupported(effectiveProvider),
        effectiveProfile,
      })
    : null;
  const selectableModelRows = (modelRowsInfo?.rows ?? []).filter(
    (row) => row.modelId !== null,
  );
  const readyModelIds = new Set(
    selectableModelRows
      .filter((row) => !row.disabled && row.modelId !== null)
      .map((row) => row.modelId as string),
  );
  const effectiveModel =
    requestedModel.trim() && readyModelIds.has(requestedModel.trim())
      ? requestedModel.trim()
      : "";
  return {
    selectedRepo,
    effectiveProfile,
    isProviderSupported,
    eligibleProviders,
    effectiveProvider,
    effectiveProviderId,
    selectableModelRows,
    effectiveModel,
  };
}

export interface ContextRailProps {
  readonly open: boolean;
  readonly thread: ThreadSummary | null;
  readonly parentThread?: ThreadSummary | null;
  readonly childThreads?: readonly ThreadSummary[];
  readonly workspaceRepositories?: readonly WorkspaceRepositoryWithCheckout[];
  readonly records: readonly ThreadRecord[];
  readonly interactions: readonly ThreadInteraction[];
  readonly interactionsByThread?: Readonly<
    Record<string, readonly ThreadInteraction[]>
  >;
  readonly messagesByThread?: Readonly<Record<string, readonly ThreadMessage[]>>;
  readonly turnsByThread?: Readonly<Record<string, readonly ThreadTurn[]>>;
  readonly streamingDeltaByThread?: Readonly<
    Record<string, StreamingDeltaState | null>
  >;
  readonly toolCallsByThread?: Readonly<
    Record<string, readonly ThreadToolCallRecord[]>
  >;
  readonly operationsByKey?: Readonly<Record<string, OperationState>>;
  readonly gitStatus?: GitStatusResult | null;
  readonly gitDiff?: GitDiffResult | null;
  readonly gitBusy?: boolean;
  readonly gitError?: string | null;
  readonly gitStatusByThread?: Readonly<Record<string, GitStatusResult | null>>;
  readonly gitDiffByThread?: Readonly<Record<string, GitDiffResult | null>>;
  readonly githubAppStatus?: DesktopGitHubStatusResult | null;
  readonly githubPrsByThreadRepo?: Readonly<
    Record<string, readonly DesktopGitHubPrBadge[]>
  >;
  readonly onSyncThreadGitHubPr?: (params: {
    readonly threadId: string;
    readonly environmentRevisionId?: string;
    readonly rootId?: string;
    readonly repositoryId?: string;
    readonly githubRepositoryId?: string;
    readonly headRef?: string;
  }) => void | Promise<unknown>;
  readonly onOpenExternalUrl?: (url: string) => void;
  readonly onOpenReposSettings?: () => void;
  readonly onOpenApprovalInApp?: (
    workspaceId: string,
    approvalId: string,
  ) => void;
  readonly activeTab?: ContextRailTab | null;
  readonly onChangeTab?: (tab: ContextRailTab) => void;
  readonly peekThreadId?: string | null;
  readonly onOpenPeek?: (threadId: string) => void;
  readonly onClosePeek?: () => void;
  readonly onSelectThread?: (threadId: string) => void;
  readonly onMarkRead?: (threadId: string, lastReadSeq: number) => void;
  readonly onEditEnvironment?: () => void;
  readonly onClosePanel?: () => void;
  readonly onSendChildReply?: (threadId: string, text: string) => Promise<void>;
  readonly onSpawnChildThread?: (
    spec: SpawnChildThreadSpec,
  ) => Promise<unknown>;
  readonly requestNewSubthreadNonce?: number;
  readonly defaultProviderId?: string | null;
  readonly providers?: readonly DriverCapabilities[];
  readonly providerCatalogs?: Readonly<
    Record<string, ProviderModelDiscoveryEntry>
  >;
  readonly onPreviewProvider?: (providerId: string) => void;
  readonly onSetThreadResolution?: (params: {
    readonly threadId: string;
    readonly resolutionState: ThreadResolutionState;
    readonly outcome?: Partial<ChildOutcomeSummary>;
  }) => Promise<void>;
  readonly onResolveChildInteraction?: (
    threadId: string,
    interactionId: string,
    decision: "approve" | "reject" | "answer",
    input?: Record<string, unknown>,
  ) => Promise<void>;
  readonly onOpenRecord: (record: ThreadRecord) => void;
  readonly onRefreshGit?: () => void;
  readonly onRefreshThreadGit?: (
    threadId: string,
    target?: ThreadGitTargetOptions,
  ) => void;
  readonly onStageFile?: (filePath: string) => Promise<void>;
  readonly onStageThreadFile?: (
    threadId: string,
    filePath: string,
    target?: ThreadGitTargetOptions,
  ) => Promise<void>;
  readonly onUnstageFile?: (filePath: string) => Promise<void>;
  readonly onUnstageThreadFile?: (
    threadId: string,
    filePath: string,
    target?: ThreadGitTargetOptions,
  ) => Promise<void>;
  readonly onRevertFile?: (
    filePath: string,
    includeUntracked?: boolean,
  ) => Promise<void>;
  readonly onRevertThreadFile?: (
    threadId: string,
    filePath: string,
    includeUntracked?: boolean,
    target?: ThreadGitTargetOptions,
  ) => Promise<void>;
  readonly onInspectWorktree?: () => Promise<WorktreeInspection>;
  readonly onInspectThreadWorktree?: (
    threadId: string,
    target?: ThreadGitTargetOptions,
  ) => Promise<WorktreeInspection>;
  readonly onRemoveWorktree?: (force?: boolean) => Promise<void>;
  readonly onRemoveThreadWorktree?: (
    threadId: string,
    force?: boolean,
    target?: ThreadGitTargetOptions,
  ) => Promise<void>;
}

function getRepoMetaForThread(
  t: ThreadSummary,
  workspaceRepositories: readonly WorkspaceRepositoryWithCheckout[],
): { readonly id: string; readonly name: string; readonly shortTag: string } {
  const primary = resolvePrimaryRepositoryForThread(t, workspaceRepositories);
  if (primary) {
    return {
      id: primary.repository.id,
      name: primary.repository.name,
      shortTag: primary.repository.shortTag,
    };
  }
  const primaryRoot = t.environmentRoots?.find((r) => r.role === "primary");
  const cfgRepoId =
    primaryRoot?.repositoryId ??
    (typeof t.environmentConfig["repositoryId"] === "string" &&
    t.environmentConfig["repositoryId"].trim()
      ? t.environmentConfig["repositoryId"].trim()
      : null);
  const rawPath =
    primaryRoot?.repoRootPath ??
    primaryRoot?.resolvedRootPath ??
    (typeof t.environmentConfig["repoDir"] === "string" &&
    t.environmentConfig["repoDir"].trim()
      ? t.environmentConfig["repoDir"].trim()
      : typeof t.environmentConfig["cwd"] === "string" &&
          t.environmentConfig["cwd"].trim()
        ? t.environmentConfig["cwd"].trim()
        : null);
  const baseName = rawPath
    ? rawPath.split("/").filter(Boolean).pop() ?? rawPath
    : "Repository";
  return {
    id: cfgRepoId ?? rawPath ?? "repo",
    name: baseName,
    shortTag: baseName,
  };
}

function renderThreadStatusGlyph(t: ThreadSummary) {
  if (t.status === "running") {
    return <span className="spin" aria-label="Running" />;
  }
  if (t.status === "waiting_interaction" || t.pendingInteractionCount > 0) {
    return <span className="ind w" aria-label="Needs approval" />;
  }
  if (t.status === "failed" || t.status === "unknown_outcome") {
    return <span className="ind err" aria-label="Failed" />;
  }
  if (t.resolutionState === "resolved") {
    return (
      <span className="okc" aria-label="Done / Resolved">
        <CockpitIcon name="check" size={12} strokeWidth={1.7} />
      </span>
    );
  }
  if (t.resolutionState === "reopened") {
    return <span className="ind reopened" aria-label="Reopened" />;
  }
  return <span className="ind o" aria-label="Open" />;
}

export function ResolutionBadge({
  resolutionState,
}: {
  readonly resolutionState?: ThreadResolutionState;
}) {
  const state = resolutionState ?? "open";
  const cls =
    state === "resolved"
      ? "badge ok"
      : state === "reopened"
        ? "badge warn"
        : "badge";
  const label =
    state === "resolved"
      ? "Resolved"
      : state === "reopened"
        ? "Reopened"
        : "Open";
  return <span className={cls}>{label}</span>;
}

export function ChildOutcomeCard({
  thread,
  busy = false,
  error = null,
  onSetThreadResolution,
}: {
  readonly thread: ThreadSummary;
  readonly busy?: boolean;
  readonly error?: string | null;
  readonly onSetThreadResolution?: (params: {
    readonly threadId: string;
    readonly resolutionState: ThreadResolutionState;
    readonly outcome?: Partial<ChildOutcomeSummary>;
  }) => Promise<void>;
}) {
  const outcome = thread.childOutcome ?? null;
  const resolutionState: ThreadResolutionState =
    thread.resolutionState ?? "open";

  if (!outcome && !onSetThreadResolution) {
    return null;
  }

  return (
    <div className="cc outcome-card">
      <h4>
        <span>Outcome</span>
        <ResolutionBadge resolutionState={resolutionState} />
        <span className="sp" />
        {onSetThreadResolution && (
          <button
            type="button"
            className={`btn small ${resolutionState !== "resolved" ? "p" : ""}`}
            disabled={busy}
            onClick={() =>
              void onSetThreadResolution({
                threadId: thread.id,
                resolutionState:
                  resolutionState === "resolved" ? "reopened" : "resolved",
                ...(outcome ? { outcome } : {}),
              })
            }
          >
            {resolutionState === "resolved" ? "Reopen" : "Mark resolved"}
          </button>
        )}
      </h4>
      {outcome ? (
        <div className="outcome-body">
          {outcome.summary && <p className="outcome-sum">{outcome.summary}</p>}
          {outcome.artifacts.length > 0 && (
            <div className="outcome-sec">
              <div className="outcome-lbl">Artifacts</div>
              <ul className="outcome-list">
                {outcome.artifacts.map((item, idx) => (
                  <li key={`art-${idx}`}>
                    <code>{item}</code>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {outcome.decisions.length > 0 && (
            <div className="outcome-sec">
              <div className="outcome-lbl">Decisions</div>
              <ul className="outcome-list">
                {outcome.decisions.map((item, idx) => (
                  <li key={`dec-${idx}`}>{item}</li>
                ))}
              </ul>
            </div>
          )}
          {outcome.blockers.length > 0 && (
            <div className="outcome-sec">
              <div className="outcome-lbl">Blockers</div>
              <ul className="outcome-list">
                {outcome.blockers.map((item, idx) => (
                  <li key={`blk-${idx}`}>{item}</li>
                ))}
              </ul>
            </div>
          )}
          {outcome.nextActions.length > 0 && (
            <div className="outcome-sec">
              <div className="outcome-lbl">Next actions</div>
              <ul className="outcome-list">
                {outcome.nextActions.map((item, idx) => (
                  <li key={`nxt-${idx}`}>{item}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      ) : (
        <div className="cr note">No structured outcome recorded yet.</div>
      )}
      {error && (
        <div className="cr note" style={{ color: "var(--danger)" }}>
          {error}
        </div>
      )}
    </div>
  );
}

function formatChildLastLine(
  t: ThreadSummary,
  childInteractions: readonly ThreadInteraction[],
): string {
  const pending = childInteractions.find((ix) => ix.status === "pending");
  if (pending) return `Needs approval: ${pending.title}`;
  if (t.status === "running") return "Working…";
  if (t.childOutcome?.summary) return t.childOutcome.summary;
  if (t.resolutionState === "resolved") return "Resolved";
  if (t.resolutionState === "reopened") return "Reopened";
  if (t.hasTurns && t.status === "idle") return "Turn completed · open";
  return "Idle";
}

function formatProviderDisplayName(providerId: string | null | undefined): string {
  if (providerId === "claude") return "Claude Code";
  if (providerId === "codex") return "Codex";
  if (providerId === "gemini") return "Gemini";
  if (providerId === "agy") return "Antigravity";
  if (providerId === "byok") return "API Keys";
  return providerId ?? "Agent";
}

function formatPermissionDisplay(t: ThreadSummary): string {
  if (
    t.environmentKind === "workspace-only" ||
    t.environmentConfig["zeroPrimary"] === true
  ) {
    return "Read-only";
  }
  const mode = t.executionPolicy.localApprovalMode ?? "standard";
  if (mode === "full-access") return "Full access";
  if (mode === "accept-edits") return "Accept edits";
  return "Standard";
}

function renderChildRtag(
  t: ThreadSummary,
  workspaceRepositories: readonly WorkspaceRepositoryWithCheckout[],
) {
  if (t.environmentKind === "workspace-only") return null;
  const primary = resolvePrimaryRepositoryForThread(t, workspaceRepositories);
  const refs = resolveReferenceRepositoriesForThread(t, workspaceRepositories);
  const isWt = t.environmentKind === "git-worktree";
  if (!primary) {
    if (refs.length === 1) {
      return (
        <span className="rtag">
          {refs[0]!.repository.shortTag}
          <span className="k">ro</span>
        </span>
      );
    }
    if (refs.length > 1) {
      return <span className="rtag">{refs.length} repos</span>;
    }
    return null;
  }
  return (
    <span className="rtag">
      {isWt && <CockpitIcon name="branch" size={9} strokeWidth={1.5} />}
      {primary.repository.shortTag}
    </span>
  );
}

export function ContextRail({
  open,
  thread,
  parentThread = null,
  childThreads = [],
  workspaceRepositories = [],
  records,
  interactions,
  interactionsByThread = {},
  messagesByThread = {},
  streamingDeltaByThread = {},
  toolCallsByThread = {},
  operationsByKey = {},
  gitStatus = null,
  gitDiff = null,
  gitBusy = false,
  gitError = null,
  gitStatusByThread = {},
  gitDiffByThread = {},
  githubAppStatus = null,
  githubPrsByThreadRepo = {},
  onSyncThreadGitHubPr,
  onOpenExternalUrl,
  onOpenReposSettings,
  onOpenApprovalInApp,
  activeTab: controlledTab = null,
  onChangeTab,
  peekThreadId: controlledPeekId = null,
  onOpenPeek,
  onClosePeek,
  onSelectThread,
  onMarkRead,
  onEditEnvironment,
  onClosePanel,
  onSendChildReply,
  onSpawnChildThread,
  requestNewSubthreadNonce = 0,
  defaultProviderId = null,
  providers = [],
  providerCatalogs = {},
  onPreviewProvider,
  onSetThreadResolution,
  onResolveChildInteraction,
  onOpenRecord,
  onRefreshGit,
  onRefreshThreadGit,
  onStageFile,
  onStageThreadFile,
  onUnstageFile,
  onUnstageThreadFile,
  onRevertFile,
  onRevertThreadFile,
  onInspectWorktree,
  onInspectThreadWorktree,
  onRemoveWorktree,
  onRemoveThreadWorktree,
}: ContextRailProps) {
  const [uncontrolledTab, setUncontrolledTab] =
    useState<ContextRailTab | null>(null);
  const [uncontrolledPeekId, setUncontrolledPeekId] = useState<string | null>(
    null,
  );
  const [selectedChangeKey, setSelectedChangeKey] = useState<string | null>(
    null,
  );
  const [showReferencedRecords, setShowReferencedRecords] = useState(false);
  const [peekDraftByThread, setPeekDraftByThread] = useState<
    Readonly<Record<string, string>>
  >({});
  const [peekSending, setPeekSending] = useState(false);
  const [peekSendError, setPeekSendError] = useState<string | null>(null);
  const [peekQuestionAnswers, setPeekQuestionAnswers] = useState<
    Readonly<Record<string, string>>
  >({});
interface NewSubthreadFormState {
  readonly open: boolean;
  readonly title: string;
  readonly prompt: string;
  readonly providerId: string;
  readonly model: string;
  readonly repoId: string;
  readonly worktree: boolean;
  readonly approvalMode: "standard" | "accept-edits";
  readonly busy: boolean;
  readonly error: string | null;
}

const DEFAULT_NEW_SUB_FORM: NewSubthreadFormState = {
  open: false,
  title: "",
  prompt: "",
  providerId: "",
  model: "",
  repoId: "",
  worktree: true,
  approvalMode: "standard",
  busy: false,
  error: null,
};

  const [newSubFormByThread, setNewSubFormByThread] = useState<
    Readonly<Record<string, NewSubthreadFormState>>
  >({});
  const peekBodyRef = useRef<HTMLDivElement | null>(null);
  const prevNewSubNonceRef = useRef(requestNewSubthreadNonce);

  const curThreadId = thread?.id ?? null;
  const curNewSub: NewSubthreadFormState = curThreadId
    ? (newSubFormByThread[curThreadId] ?? DEFAULT_NEW_SUB_FORM)
    : DEFAULT_NEW_SUB_FORM;
  const patchNewSubForm = (
    tid: string,
    patch: Partial<NewSubthreadFormState>,
  ) => {
    setNewSubFormByThread((prev) => ({
      ...prev,
      [tid]: {
        ...(prev[tid] ?? DEFAULT_NEW_SUB_FORM),
        ...patch,
      },
    }));
  };

  const activeChildren = useMemo(
    () => childThreads.filter((c) => !c.archivedAt),
    [childThreads],
  );
  const activeWorkspaceRepos = useMemo(
    () => workspaceRepositories.filter((r) => !r.repository.archivedAt),
    [workspaceRepositories],
  );

  const activePeekId = controlledPeekId ?? uncontrolledPeekId;
  const activePeekThread = activePeekId
    ? activeChildren.find((c) => c.id === activePeekId) ?? null
    : null;

  const getNewSubPickerState = (form: NewSubthreadFormState) => {
    const selectedRepo = form.repoId
      ? activeWorkspaceRepos.find((r) => r.repository.id === form.repoId) ??
        null
      : null;
    return resolveNewSubthreadPickerState({
      requestedProviderId: form.providerId,
      requestedModel: form.model,
      selectedRepo,
      defaultProviderId,
      providers,
      providerCatalogs,
    });
  };

  useEffect(() => {
    if (requestNewSubthreadNonce !== prevNewSubNonceRef.current) {
      prevNewSubNonceRef.current = requestNewSubthreadNonce;
      if (requestNewSubthreadNonce > 0 && curThreadId) {
        patchNewSubForm(curThreadId, { open: true, error: null });
      }
    }
  }, [requestNewSubthreadNonce, curThreadId]);

  useEffect(() => {
    if (!open || !curNewSub.open || !onPreviewProvider) return;
    const { effectiveProviderId } = getNewSubPickerState(curNewSub);
    if (effectiveProviderId) {
      onPreviewProvider(effectiveProviderId);
    }
  }, [
    open,
    curNewSub.open,
    curNewSub.providerId,
    curNewSub.repoId,
    defaultProviderId,
    providers,
    onPreviewProvider,
  ]);

  useEffect(() => {
    if (!open || !activePeekThread) return;
    setPeekSendError(null);
    if (activePeekThread.unreadCount > 0 && onMarkRead) {
      onMarkRead(activePeekThread.id, activePeekThread.lastSeq);
    }
  }, [open, activePeekThread?.id, activePeekThread?.unreadCount, activePeekThread?.lastSeq, onMarkRead]);

  useEffect(() => {
    if (!open || !activePeekThread) return;
    const el = peekBodyRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [
    open,
    activePeekThread?.id,
    activePeekThread ? (messagesByThread[activePeekThread.id]?.length ?? 0) : 0,
    activePeekThread ? (streamingDeltaByThread[activePeekThread.id]?.answerText.length ?? 0) : 0,
  ]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (
        typeof document !== "undefined" &&
        document.querySelector(".modal-backdrop, .search-backdrop, .pop")
      ) {
        return;
      }
      if (activePeekThread) {
        if (onClosePeek) onClosePeek();
        else setUncontrolledPeekId(null);
        return;
      }
      if (
        onClosePanel &&
        (typeof window === "undefined" || window.innerWidth < 940)
      ) {
        onClosePanel();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, activePeekThread, onClosePeek, onClosePanel]);

  const changeSets: readonly CodePanelChangeSet[] = useMemo(() => {
    if (!thread) return [];
    const authoringThreads: ThreadSummary[] = [];
    if (hasCodePanelCapability(thread)) {
      authoringThreads.push(thread);
    }
    for (const child of activeChildren) {
      if (hasCodePanelCapability(child)) {
        authoringThreads.push(child);
      }
    }
    const repoById = new Map(
      workspaceRepositories.map((r) => [r.repository.id, r]),
    );
    const sets: CodePanelChangeSet[] = [];
    for (const by of authoringThreads) {
      const isOwn = by.id === thread.id;
      const revId = by.activeEnvironmentRevisionId ?? null;
      const gitCapableRoots = (by.environmentRoots ?? []).filter(
        (r) =>
          (r.role === "primary" ||
            r.role === "writable" ||
            r.role === "nested") &&
          (r.repoRootPath !== null || r.worktreePath !== null),
      );
      if (gitCapableRoots.length > 0) {
        const baseNameCounts = new Map<string, number>();
        for (const root of gitCapableRoots) {
          const entry = root.repositoryId
            ? repoById.get(root.repositoryId)
            : undefined;
          const base =
            entry?.repository.name ??
            (root.repoRootPath ?? root.resolvedRootPath)
              .split(/[\\/]/)
              .filter(Boolean)
              .pop() ??
            "Repository";
          baseNameCounts.set(base, (baseNameCounts.get(base) ?? 0) + 1);
        }
        for (const root of gitCapableRoots) {
          const entry = root.repositoryId
            ? repoById.get(root.repositoryId)
            : undefined;
          const rawPath = root.repoRootPath ?? root.resolvedRootPath;
          const dirBase =
            rawPath.split(/[\\/]/).filter(Boolean).pop() ?? "Repository";
          const baseName = entry?.repository.name ?? dirBase;
          const displayName =
            (baseNameCounts.get(baseName) ?? 0) > 1
              ? `${baseName} (${dirBase})`
              : baseName;
          const storageKey = buildGitTargetKey(by.id, root.id);
          const singleRootFallback = gitCapableRoots.length === 1;
          const status =
            gitStatusByThread[storageKey] ??
            (singleRootFallback
              ? (gitStatusByThread[by.id] ?? (isOwn ? gitStatus : null))
              : null);
          const diff =
            gitDiffByThread[storageKey] ??
            (singleRootFallback
              ? (gitDiffByThread[by.id] ?? (isOwn ? gitDiff : null))
              : null);
          const op =
            operationsByKey[`git:thread:${by.id}:${root.id}`] ??
            (singleRootFallback
              ? operationsByKey[`git:thread:${by.id}`]
              : undefined);
          const busy =
            op?.busy ?? (singleRootFallback && isOwn ? gitBusy : false);
          const err =
            op?.error ?? (singleRootFallback && isOwn ? gitError : null);
          const target: ThreadGitTargetOptions = {
            ...(revId ? { environmentRevisionId: revId } : {}),
            rootId: root.id,
            ...(root.repositoryId ? { repositoryId: root.repositoryId } : {}),
          };
          const readOnly =
            by.executionPolicy.capabilityProfile === "folder-read" ||
            root.access === "ro";
          sets.push({
            key: buildChangeSetKey(by.id, root.id),
            authoringThread: by,
            rootId: root.id,
            environmentRevisionId: revId,
            repositoryId: root.repositoryId ?? root.id,
            repositoryName: displayName,
            readOnly,
            gitStatus: status,
            gitDiff: diff,
            busy,
            error: err,
            ...(onRefreshThreadGit
              ? { onRefresh: () => onRefreshThreadGit(by.id, target) }
              : isOwn && singleRootFallback && onRefreshGit
                ? { onRefresh: onRefreshGit }
                : {}),
            ...(!readOnly && onStageThreadFile
              ? {
                  onStageFile: (p: string) =>
                    onStageThreadFile(by.id, p, target),
                }
              : !readOnly && isOwn && singleRootFallback && onStageFile
                ? { onStageFile }
                : {}),
            ...(!readOnly && onUnstageThreadFile
              ? {
                  onUnstageFile: (p: string) =>
                    onUnstageThreadFile(by.id, p, target),
                }
              : !readOnly && isOwn && singleRootFallback && onUnstageFile
                ? { onUnstageFile }
                : {}),
            ...(!readOnly && onRevertThreadFile
              ? {
                  onRevertFile: (p: string, inc?: boolean) =>
                    onRevertThreadFile(by.id, p, inc, target),
                }
              : !readOnly && isOwn && singleRootFallback && onRevertFile
                ? { onRevertFile }
                : {}),
            ...(onInspectThreadWorktree
              ? {
                  onInspectWorktree: () =>
                    onInspectThreadWorktree(by.id, target),
                }
              : isOwn && onInspectWorktree
                ? { onInspectWorktree }
                : {}),
            ...(onRemoveThreadWorktree
              ? {
                  onRemoveWorktree: (force?: boolean) =>
                    onRemoveThreadWorktree(by.id, force, target),
                }
              : isOwn && onRemoveWorktree
                ? { onRemoveWorktree }
                : {}),
          });
        }
        continue;
      }

      const repoMeta = getRepoMetaForThread(by, workspaceRepositories);
      const status = gitStatusByThread[by.id] ?? (isOwn ? gitStatus : null);
      const diff = gitDiffByThread[by.id] ?? (isOwn ? gitDiff : null);
      const op = operationsByKey[`git:thread:${by.id}`];
      const busy = op?.busy ?? (isOwn ? gitBusy : false);
      const err = op?.error ?? (isOwn ? gitError : null);
      const readOnly = by.executionPolicy.capabilityProfile === "folder-read";
      const legacyTarget: ThreadGitTargetOptions = {
        ...(revId ? { environmentRevisionId: revId } : {}),
      };
      sets.push({
        key: buildChangeSetKey(by.id, repoMeta.id),
        authoringThread: by,
        environmentRevisionId: revId,
        repositoryId: repoMeta.id,
        repositoryName: repoMeta.name,
        readOnly,
        gitStatus: status,
        gitDiff: diff,
        busy,
        error: err,
        ...(onRefreshThreadGit
          ? { onRefresh: () => onRefreshThreadGit(by.id, legacyTarget) }
          : isOwn && onRefreshGit
            ? { onRefresh: onRefreshGit }
            : {}),
        ...(!readOnly && onStageThreadFile
          ? {
              onStageFile: (p: string) =>
                onStageThreadFile(by.id, p, legacyTarget),
            }
          : !readOnly && isOwn && onStageFile
            ? { onStageFile }
            : {}),
        ...(!readOnly && onUnstageThreadFile
          ? {
              onUnstageFile: (p: string) =>
                onUnstageThreadFile(by.id, p, legacyTarget),
            }
          : !readOnly && isOwn && onUnstageFile
            ? { onUnstageFile }
            : {}),
        ...(!readOnly && onRevertThreadFile
          ? {
              onRevertFile: (p: string, inc?: boolean) =>
                onRevertThreadFile(by.id, p, inc, legacyTarget),
            }
          : !readOnly && isOwn && onRevertFile
            ? { onRevertFile }
            : {}),
        ...(onInspectThreadWorktree
          ? {
              onInspectWorktree: () =>
                onInspectThreadWorktree(by.id, legacyTarget),
            }
          : isOwn && onInspectWorktree
            ? { onInspectWorktree }
            : {}),
        ...(onRemoveThreadWorktree
          ? {
              onRemoveWorktree: (force?: boolean) =>
                onRemoveThreadWorktree(by.id, force, legacyTarget),
            }
          : isOwn && onRemoveWorktree
            ? { onRemoveWorktree }
            : {}),
      });
    }
    return sets;
  }, [
    thread,
    activeChildren,
    workspaceRepositories,
    gitStatusByThread,
    gitDiffByThread,
    gitStatus,
    gitDiff,
    gitBusy,
    gitError,
    operationsByKey,
    onRefreshThreadGit,
    onRefreshGit,
    onStageThreadFile,
    onStageFile,
    onUnstageThreadFile,
    onUnstageFile,
    onRevertThreadFile,
    onRevertFile,
    onInspectThreadWorktree,
    onInspectWorktree,
    onRemoveThreadWorktree,
    onRemoveWorktree,
  ]);

  if (!open || !thread) {
    return null;
  }

  const showChangesTab =
    hasThreadChangesPanel(thread, activeChildren) || changeSets.length > 0;
  const distinctRepoIds = new Set(changeSets.map((cs) => cs.repositoryId));
  const changesRepoCount = distinctRepoIds.size;

  const tabs: Array<{
    readonly id: ContextRailTab;
    readonly label: string;
    readonly badge?: string;
  }> = [];
  const canCreateSubthreads = !thread.parentThreadId;
  const showSubsTab =
    Boolean(thread.isLead) ||
    (canCreateSubthreads && (activeChildren.length > 0 || curNewSub.open));
  if (showSubsTab) {
    tabs.push({
      id: "subs",
      label: "Subthreads",
      badge: String(activeChildren.length),
    });
  }
  if (showChangesTab) {
    tabs.push({
      id: "changes",
      label: "Changes",
      ...(changesRepoCount > 1
        ? { badge: `${changesRepoCount} repos` }
        : changesRepoCount === 1 && thread.isLead
          ? { badge: "1 repo" }
          : {}),
    });
  }
  tabs.push({ id: "context", label: "Context" });

  const requestedTab = controlledTab ?? uncontrolledTab;
  const activeTab: ContextRailTab = tabs.some((t) => t.id === requestedTab)
    ? requestedTab!
    : tabs[0]!.id;

  const setTab = (next: ContextRailTab) => {
    if (onChangeTab) onChangeTab(next);
    else setUncontrolledTab(next);
  };

  const peekThread = activePeekThread;

  const openPeek = (childId: string) => {
    setPeekSendError(null);
    if (onOpenPeek) onOpenPeek(childId);
    else setUncontrolledPeekId(childId);
  };

  const closePeek = () => {
    setPeekSendError(null);
    if (onClosePeek) onClosePeek();
    else setUncontrolledPeekId(null);
  };

  const ownPending = interactions.filter((ix) => ix.status === "pending");
  const childPendingList: Array<{
    readonly child: ThreadSummary;
    readonly interaction: ThreadInteraction;
  }> = [];
  const waitingUnloadedChildren: ThreadSummary[] = [];
  for (const child of activeChildren) {
    const childIxs = interactionsByThread[child.id] ?? [];
    const pendingForChild = childIxs.filter((ix) => ix.status === "pending");
    for (const ix of pendingForChild) {
      childPendingList.push({ child, interaction: ix });
    }
    if (pendingForChild.length === 0 && isAttentionThread(child)) {
      waitingUnloadedChildren.push(child);
    }
  }

  const explicitRecords = records.filter(
    (r) => r.linkRole === "primary" || r.linkRole === "linked",
  );
  const referencedRecords = records.filter(
    (r) => r.linkRole !== "primary" && r.linkRole !== "linked",
  );

  const primaryRepo = resolvePrimaryRepositoryForThread(
    thread,
    workspaceRepositories,
  );
  const referenceRepos = resolveReferenceRepositoriesForThread(
    thread,
    workspaceRepositories,
  );
  const isZeroPrimary =
    thread.environmentKind !== "workspace-only" &&
    !primaryRepo &&
    (thread.environmentConfig["zeroPrimary"] === true ||
      referenceRepos.length > 0);
  const attachedRepoCount =
    (primaryRepo ? 1 : 0) +
    referenceRepos.length +
    (!primaryRepo && !isZeroPrimary && thread.environmentKind !== "workspace-only"
      ? 1
      : 0);

  const waitingSubs = activeChildren.filter((c) => isAttentionThread(c));
  const workingSubs = activeChildren.filter(
    (c) => !isAttentionThread(c) && c.status === "running",
  );
  const reopenedSubs = activeChildren.filter(
    (c) =>
      !isAttentionThread(c) &&
      c.status !== "running" &&
      c.resolutionState === "reopened",
  );
  const openSubs = activeChildren.filter(
    (c) =>
      !isAttentionThread(c) &&
      c.status !== "running" &&
      c.resolutionState !== "resolved" &&
      c.resolutionState !== "reopened",
  );
  const resolvedSubs = activeChildren.filter(
    (c) =>
      !isAttentionThread(c) &&
      c.status !== "running" &&
      c.resolutionState === "resolved",
  );

  const handleSpawnSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!onSpawnChildThread || curNewSub.busy || !canCreateSubthreads) return;
    const tid = thread.id;
    const title = curNewSub.title.trim();
    const prompt = curNewSub.prompt.trim();
    if (!title || !prompt) {
      patchNewSubForm(tid, {
        error: "Enter both a title and prompt for the subthread.",
      });
      return;
    }
    const {
      selectedRepo: chosenRepo,
      effectiveProviderId,
      effectiveModel,
    } = getNewSubPickerState(curNewSub);
    if (providers.length > 0 && !effectiveProviderId) {
      patchNewSubForm(tid, {
        error: "No compatible provider is available for this environment.",
      });
      return;
    }
    const isGit = chosenRepo?.repository.kind === "git";
    const chosenProviderId =
      effectiveProviderId || defaultProviderId || undefined;
    const chosenModel = effectiveModel || undefined;
    const spec: SpawnChildThreadSpec = {
      clientRequestId: `sub-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      title,
      prompt,
      ...(chosenProviderId ? { providerId: chosenProviderId } : {}),
      ...(chosenModel ? { model: chosenModel } : {}),
      ...(chosenRepo ? { repositoryId: chosenRepo.repository.id } : {}),
      useWorktree: Boolean(chosenRepo && isGit && curNewSub.worktree),
      localApprovalMode: chosenRepo ? curNewSub.approvalMode : "standard",
    };
    patchNewSubForm(tid, { busy: true, error: null });
    try {
      await onSpawnChildThread(spec);
      patchNewSubForm(tid, {
        open: false,
        title: "",
        prompt: "",
        providerId: "",
        model: "",
        busy: false,
        error: null,
      });
    } catch (err) {
      patchNewSubForm(tid, {
        busy: false,
        error: formatIpcError(err, "Failed to create subthread"),
      });
    }
  };

  const renderSubsTab = () => {
    const {
      selectedRepo: selectedNewSubRepo,
      isProviderSupported,
      effectiveProviderId: effectiveNewSubProviderId,
      selectableModelRows,
      effectiveModel: effectiveNewSubModel,
    } = getNewSubPickerState(curNewSub);

    const creatorForm = curNewSub.open && canCreateSubthreads && onSpawnChildThread && (
      <form
        className="card"
        style={{ margin: "0 0 10px", padding: "10px 12px" }}
        onSubmit={(e) => void handleSpawnSubmit(e)}
      >
        <div
          className="actions-inline"
          style={{ justifyContent: "space-between", marginBottom: 8 }}
        >
          <span className="ct" style={{ margin: 0, fontSize: 12.5 }}>
            New subthread
          </span>
          <button
            type="button"
            className="btn small"
            disabled={curNewSub.busy}
            onClick={() => patchNewSubForm(thread.id, { open: false })}
          >
            Cancel
          </button>
        </div>
        <div className="row-list" style={{ gap: 8 }}>
          <label className="field-label">
            Title
            <input
              type="text"
              placeholder="e.g. Fix auth token refresh"
              value={curNewSub.title}
              disabled={curNewSub.busy}
              onChange={(e) =>
                patchNewSubForm(thread.id, { title: e.target.value })
              }
            />
          </label>
          <label className="field-label">
            Prompt
            <textarea
              rows={3}
              placeholder="Instructions for this subthread…"
              value={curNewSub.prompt}
              disabled={curNewSub.busy}
              onChange={(e) =>
                patchNewSubForm(thread.id, { prompt: e.target.value })
              }
            />
          </label>
          {providers.length > 0 && (
            <label className="field-label">
              Provider
              <select
                value={effectiveNewSubProviderId}
                disabled={curNewSub.busy}
                onChange={(e) => {
                  const nextProviderId = e.target.value;
                  patchNewSubForm(thread.id, {
                    providerId: nextProviderId,
                    model: "",
                  });
                  if (nextProviderId) {
                    onPreviewProvider?.(nextProviderId);
                  }
                }}
              >
                {!effectiveNewSubProviderId && (
                  <option value="" disabled>
                    No compatible provider
                  </option>
                )}
                {providers.map((p) => {
                  const supported = isProviderSupported(p);
                  return (
                    <option key={p.id} value={p.id} disabled={!supported}>
                      {p.displayName}
                      {!supported
                        ? p.id === "byok" &&
                          p.supportedProfiles.includes(
                            selectedNewSubRepo ? "code-execution" : "business",
                          )
                          ? " (add API key)"
                          : " (unsupported)"
                        : ""}
                    </option>
                  );
                })}
              </select>
            </label>
          )}
          {selectableModelRows.length > 0 && (
            <label className="field-label">
              Model
              <select
                value={effectiveNewSubModel}
                disabled={curNewSub.busy || !effectiveNewSubProviderId}
                onChange={(e) =>
                  patchNewSubForm(thread.id, { model: e.target.value })
                }
              >
                <option value="">Provider default</option>
                {selectableModelRows.map((row) => (
                  <option
                    key={row.key}
                    value={row.modelId!}
                    disabled={row.disabled}
                  >
                    {row.base}
                    {row.tag ? ` (${row.tag})` : ""}
                    {row.qualifier ? ` — ${row.qualifier}` : ""}
                  </option>
                ))}
              </select>
            </label>
          )}
          {activeWorkspaceRepos.length > 0 && (
            <label className="field-label">
              Repository
              <select
                value={curNewSub.repoId}
                disabled={curNewSub.busy}
                onChange={(e) => {
                  const next = e.target.value;
                  const repo = activeWorkspaceRepos.find(
                    (r) => r.repository.id === next,
                  );
                  if (repo?.repository.kind === "git") {
                    patchNewSubForm(thread.id, {
                      repoId: next,
                      worktree: true,
                    });
                  } else {
                    patchNewSubForm(thread.id, {
                      repoId: next,
                      worktree: false,
                      approvalMode: "standard",
                    });
                  }
                }}
              >
                <option value="">Workspace only (no local repo)</option>
                {activeWorkspaceRepos.map((r) => (
                  <option key={r.repository.id} value={r.repository.id}>
                    {r.repository.name} ({r.repository.shortTag})
                  </option>
                ))}
              </select>
            </label>
          )}
          {selectedNewSubRepo?.repository.kind === "git" && (
            <label className="toggle-row">
              <input
                type="checkbox"
                checked={curNewSub.worktree}
                disabled={curNewSub.busy}
                onChange={(e) =>
                  patchNewSubForm(thread.id, { worktree: e.target.checked })
                }
              />
              <span>Use isolated Git worktree</span>
            </label>
          )}
          {selectedNewSubRepo && (
            <label className="field-label">
              Permission mode
              <select
                value={curNewSub.approvalMode}
                disabled={curNewSub.busy}
                onChange={(e) =>
                  patchNewSubForm(thread.id, {
                    approvalMode:
                      e.target.value === "accept-edits"
                        ? "accept-edits"
                        : "standard",
                  })
                }
              >
                <option value="standard">Standard</option>
                <option value="accept-edits">Accept edits</option>
              </select>
            </label>
          )}
          {curNewSub.error && (
            <div className="muted" role="alert" style={{ color: "var(--danger)" }}>
              {curNewSub.error}
            </div>
          )}
          <div className="acts" style={{ marginTop: 4 }}>
            <button
              type="submit"
              className="btn p"
              disabled={
                curNewSub.busy ||
                !curNewSub.title.trim() ||
                !curNewSub.prompt.trim()
              }
            >
              {curNewSub.busy ? "Creating…" : "Create & run"}
            </button>
          </div>
        </div>
      </form>
    );

    if (activeChildren.length === 0) {
      return (
        <div className="cc">
          <h4>
            Subthreads
            <span className="sp" />
            {canCreateSubthreads && onSpawnChildThread && !curNewSub.open && (
              <button
                type="button"
                className="btn small"
                onClick={() =>
                  patchNewSubForm(thread.id, { open: true, error: null })
                }
              >
                + New subthread
              </button>
            )}
          </h4>
          {creatorForm}
          {!curNewSub.open && (
            <div className="cr note">No subthreads started yet.</div>
          )}
        </div>
      );
    }
    const renderSubGroup = (
      heading: string,
      items: readonly ThreadSummary[],
    ) => {
      if (items.length === 0) return null;
      return (
        <>
          <div className="sub-g">
            {heading} · {items.length}
          </div>
          {items.map((k) => {
            const kIxs = interactionsByThread[k.id] ?? [];
            const resState = k.resolutionState ?? "open";
            const resBusy =
              operationsByKey[`thread:setResolution:${k.id}`]?.busy ?? false;
            return (
              <div key={k.id} className="sub-item">
                <button
                  type="button"
                  className="sub-row"
                  onClick={() => openPeek(k.id)}
                >
                  <span className="st">{renderThreadStatusGlyph(k)}</span>
                  <span className="sub-b">
                    <span className="sub-t">{k.title}</span>
                    <span className="sub-s">{formatChildLastLine(k, kIxs)}</span>
                  </span>
                  <ResolutionBadge resolutionState={resState} />
                  {renderChildRtag(k, workspaceRepositories)}
                </button>
                {onSetThreadResolution && (
                  <div className="sub-res-acts">
                    <button
                      type="button"
                      className="btn small"
                      disabled={resBusy}
                      onClick={() =>
                        void onSetThreadResolution({
                          threadId: k.id,
                          resolutionState:
                            resState === "resolved" ? "reopened" : "resolved",
                          ...(k.childOutcome ? { outcome: k.childOutcome } : {}),
                        })
                      }
                    >
                      {resState === "resolved" ? "Reopen" : "Mark resolved"}
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </>
      );
    };
    return (
      <div className="subs">
        {canCreateSubthreads && onSpawnChildThread && !curNewSub.open && (
          <div
            className="actions-inline"
            style={{ justifyContent: "flex-end", marginBottom: 8 }}
          >
            <button
              type="button"
              className="btn small"
              onClick={() =>
                patchNewSubForm(thread.id, { open: true, error: null })
              }
            >
              + New subthread
            </button>
          </div>
        )}
        {creatorForm}
        {renderSubGroup("Needs you", waitingSubs)}
        {renderSubGroup("Working", workingSubs)}
        {renderSubGroup("Reopened", reopenedSubs)}
        {renderSubGroup("Open", openSubs)}
        {renderSubGroup("Done / Resolved", resolvedSubs)}
      </div>
    );
  };

  const renderContextTab = () => {
    const legacyFolderPath =
      !primaryRepo &&
      !isZeroPrimary &&
      thread.environmentKind !== "workspace-only"
        ? typeof thread.environmentConfig["repoDir"] === "string"
          ? thread.environmentConfig["repoDir"]
          : typeof thread.environmentConfig["folderPath"] === "string"
            ? thread.environmentConfig["folderPath"]
            : typeof thread.environmentConfig["cwd"] === "string"
              ? thread.environmentConfig["cwd"]
              : null
        : null;

    const threadPrBadges: DesktopGitHubPrBadge[] = (() => {
      if (
        !githubAppStatus?.available ||
        !githubAppStatus.connected ||
        !githubAppStatus.syncEnabled
      ) {
        return [];
      }
      const seen = new Set<string>();
      const out: DesktopGitHubPrBadge[] = [];
      const prefix = `${thread.id}:`;
      for (const [key, list] of Object.entries(githubPrsByThreadRepo)) {
        if (!key.startsWith(prefix)) continue;
        for (const pr of list) {
          const dedupeKey = `${pr.repositoryId}:${pr.number}`;
          if (seen.has(dedupeKey)) continue;
          seen.add(dedupeKey);
          out.push(pr);
        }
      }
      return out;
    })();
    const showGitHubDisconnectedNote = Boolean(
      githubAppStatus?.available &&
        !githubAppStatus.connected &&
        (showChangesTab || thread.environmentKind === "git-worktree"),
    );
    const hasLinkedContent =
      explicitRecords.length > 0 ||
      referencedRecords.length > 0 ||
      threadPrBadges.length > 0 ||
      showGitHubDisconnectedNote;

    return (
      <>
        <div className="cc">
          <h4>
            Linked records{" "}
            {explicitRecords.length + threadPrBadges.length > 0 && (
              <span className="n">
                {explicitRecords.length + threadPrBadges.length}
              </span>
            )}
          </h4>
          {!hasLinkedContent ? (
            <div className="cr note">None yet</div>
          ) : (
            <>
              {explicitRecords.map((rec) => (
                <button
                  key={`${rec.workspaceId}:${rec.module}:${rec.entity}:${rec.recordId}`}
                  type="button"
                  className="cr"
                  title={`${rec.entity} · ${rec.label}`}
                  onClick={() => onOpenRecord(rec)}
                >
                  <span className="ty">{rec.entity}</span>
                  <span className="nm">{rec.label}</span>
                </button>
              ))}
              {threadPrBadges.map((pr) => {
                const stateLabel = pr.draft ? "draft" : pr.state;
                const checksLabel =
                  pr.checksConclusion === "success"
                    ? " · checks passing"
                    : pr.checksConclusion
                      ? ` · checks ${pr.checksConclusion}`
                      : "";
                const label = `#${pr.number} · ${stateLabel}${checksLabel}`;
                return onOpenExternalUrl ? (
                  <button
                    key={`pr:${pr.repositoryId}:${pr.number}`}
                    type="button"
                    className="cr"
                    title={pr.title}
                    onClick={() => onOpenExternalUrl(pr.url)}
                  >
                    <span className="ty">pull request</span>
                    <span className="nm">{label}</span>
                  </button>
                ) : (
                  <div
                    key={`pr:${pr.repositoryId}:${pr.number}`}
                    className="cr flat"
                    title={pr.title}
                  >
                    <span className="ty">pull request</span>
                    <span className="nm">{label}</span>
                  </div>
                );
              })}
              {showGitHubDisconnectedNote &&
                (onOpenReposSettings ? (
                  <button
                    type="button"
                    className="cr note"
                    onClick={onOpenReposSettings}
                  >
                    PR and CI status show here when GitHub is connected
                  </button>
                ) : (
                  <div className="cr note">
                    PR and CI status show here when GitHub is connected
                  </div>
                ))}
              {referencedRecords.length > 0 && (
                <>
                  <button
                    type="button"
                    className="cr"
                    aria-expanded={showReferencedRecords}
                    onClick={() =>
                      setShowReferencedRecords((prev) => !prev)
                    }
                  >
                    <span className="ty">referenced</span>
                    <span className="nm faint">
                      {referencedRecords.length} incidental read
                      {referencedRecords.length === 1 ? "" : "s"}
                    </span>
                  </button>
                  {showReferencedRecords &&
                    referencedRecords.map((rec) => (
                      <button
                        key={`ref:${rec.workspaceId}:${rec.module}:${rec.entity}:${rec.recordId}`}
                        type="button"
                        className="cr"
                        style={{ opacity: 0.78 }}
                        title={`${rec.entity} · ${rec.label}`}
                        onClick={() => onOpenRecord(rec)}
                      >
                        <span className="ty">{rec.entity}</span>
                        <span className="nm">{rec.label}</span>
                      </button>
                    ))}
                </>
              )}
            </>
          )}
        </div>

        {parentThread && (
          <div className="cc">
            <h4>Parent thread</h4>
            <button
              type="button"
              className="cr"
              onClick={() => onSelectThread?.(parentThread.id)}
            >
              <span className="gl">
                <CockpitIcon
                  name={providerIconName(parentThread.providerId)}
                  size={14}
                />
              </span>
              <span className="nm">{parentThread.title}</span>
            </button>
          </div>
        )}

        {(thread.parentThreadId || thread.childOutcome) && (
          <ChildOutcomeCard
            thread={thread}
            busy={
              operationsByKey[`thread:setResolution:${thread.id}`]?.busy ??
              false
            }
            error={
              operationsByKey[`thread:setResolution:${thread.id}`]?.error ??
              null
            }
            {...(onSetThreadResolution ? { onSetThreadResolution } : {})}
          />
        )}

        <div className="cc">
          <h4>
            Repos
            {attachedRepoCount > 0 && (
              <span className="n">{attachedRepoCount}</span>
            )}
            <span className="sp" />
            {onEditEnvironment && (
              <button
                type="button"
                className="btn small"
                onClick={onEditEnvironment}
              >
                Edit…
              </button>
            )}
          </h4>
          {thread.environmentKind === "workspace-only" ? (
            <div className="cr note">
              Workspace only. No local files or commands.
            </div>
          ) : (
            <>
              {primaryRepo && (
                <div className="cr flat">
                  <span className="nm mono">{primaryRepo.repository.name}</span>
                  <span className="ty">
                    Primary
                    {thread.environmentKind === "git-worktree"
                      ? " · worktree"
                      : ""}
                  </span>
                </div>
              )}
              {legacyFolderPath && (
                <div className="cr flat">
                  <span className="nm mono" title={legacyFolderPath}>
                    {legacyFolderPath.split("/").filter(Boolean).pop() ??
                      legacyFolderPath}
                  </span>
                  <span className="ty">
                    Primary
                    {thread.environmentKind === "git-worktree"
                      ? " · worktree"
                      : ""}
                  </span>
                </div>
              )}
              {referenceRepos.map((ref) => (
                <div key={ref.repository.id} className="cr flat">
                  <span className="nm mono">{ref.repository.name}</span>
                  <span className="ty">Read-only</span>
                </div>
              ))}
              {isZeroPrimary && (
                <div className="cr note">
                  No primary. Runs in a scratch folder and reads the repos
                  above.
                </div>
              )}
            </>
          )}
        </div>

        {canCreateSubthreads &&
          !thread.isLead &&
          (activeChildren.length > 0 || onSpawnChildThread) && (
            <div className="cc">
              <h4>
                Subthreads{" "}
                {activeChildren.length > 0 && (
                  <span className="n">{activeChildren.length}</span>
                )}
                <span className="sp" />
                {onSpawnChildThread && (
                  <button
                    type="button"
                    className="btn small"
                    onClick={() => {
                      patchNewSubForm(thread.id, { open: true, error: null });
                      setTab("subs");
                    }}
                  >
                    + New subthread
                  </button>
                )}
              </h4>
              {activeChildren.length === 0 ? (
                <div className="cr note">No subthreads started yet.</div>
              ) : (
                activeChildren.map((k) => (
                  <button
                    key={k.id}
                    type="button"
                    className="cr"
                    onClick={() => openPeek(k.id)}
                  >
                    <span className="st">{renderThreadStatusGlyph(k)}</span>
                    <span className="nm">{k.title}</span>
                    {renderChildRtag(k, workspaceRepositories)}
                  </button>
                ))
              )}
            </div>
          )}

        {(ownPending.length > 0 ||
          childPendingList.length > 0 ||
          waitingUnloadedChildren.length > 0) && (
          <div className="cc">
            <h4>
              Waiting on you{" "}
              <span className="n">
                {ownPending.length +
                  childPendingList.length +
                  waitingUnloadedChildren.length}
              </span>
            </h4>
            {ownPending.map((ix) => (
              <div key={ix.id} className="cr flat">
                <span className="nm" title={ix.title}>
                  {ix.title}
                </span>
              </div>
            ))}
            {childPendingList.map(({ child, interaction }) => (
              <button
                key={`${child.id}:${interaction.id}`}
                type="button"
                className="cr"
                onClick={() => openPeek(child.id)}
              >
                <span className="st">
                  <span className="ind w" aria-hidden="true" />
                </span>
                <span className="nm" title={interaction.title}>
                  {interaction.title}
                </span>
                <span className="ty">↳ subthread</span>
              </button>
            ))}
            {waitingUnloadedChildren.map((child) => (
              <button
                key={`waiting-child:${child.id}`}
                type="button"
                className="cr"
                onClick={() => openPeek(child.id)}
              >
                <span className="st">
                  <span className="ind w" aria-hidden="true" />
                </span>
                <span className="nm" title={child.title}>
                  {child.title}
                </span>
                <span className="ty">↳ subthread</span>
              </button>
            ))}
          </div>
        )}
      </>
    );
  };

  const renderPeekDrawer = (child: ThreadSummary) => {
    const childMessages = [...(messagesByThread[child.id] ?? [])].sort(
      (a, b) => a.seq - b.seq,
    );
    const childInteractions = interactionsByThread[child.id] ?? [];
    const childToolCalls = toolCallsByThread[child.id] ?? [];
    const childDelta = streamingDeltaByThread[child.id] ?? null;
    const childPrimary = resolvePrimaryRepositoryForThread(
      child,
      workspaceRepositories,
    );
    const childBranch =
      typeof child.environmentConfig["branchName"] === "string"
        ? child.environmentConfig["branchName"]
        : typeof child.environmentConfig["branch"] === "string"
          ? child.environmentConfig["branch"]
          : null;
    const childPendingIxs = childInteractions.filter(
      (ix) => ix.status === "pending",
    );
    const childPeekDraft = peekDraftByThread[child.id] ?? "";

    const handleSendReply = async () => {
      const trimmed = childPeekDraft.trim();
      if (!trimmed || !onSendChildReply || peekSending) return;
      setPeekSending(true);
      setPeekSendError(null);
      try {
        await onSendChildReply(child.id, trimmed);
        setPeekDraftByThread((prev) => ({ ...prev, [child.id]: "" }));
      } catch (err) {
        setPeekSendError(formatIpcError(err, "Failed to send reply"));
      } finally {
        setPeekSending(false);
      }
    };

    return (
      <div className="peek on anim" role="region" aria-label={`Subthread ${child.title}`}>
        <div className="peek-h">
          <button
            type="button"
            className="ib"
            aria-label="Back"
            onClick={closePeek}
          >
            <CockpitIcon name="cl" size={15} />
          </button>
          <span className="tt" title={child.title}>
            {child.title}
          </span>
          <span className="st">{renderThreadStatusGlyph(child)}</span>
        </div>

        <div className="peek-meta">
          {childPrimary ? (
            <span className="rtag">
              {child.environmentKind === "git-worktree" && (
                <CockpitIcon name="branch" size={9} strokeWidth={1.5} />
              )}
              {childPrimary.repository.name}
            </span>
          ) : (
            renderChildRtag(child, workspaceRepositories)
          )}
          {child.environmentKind === "git-worktree" && childBranch && (
            <span className="mono" style={{ fontSize: 10.5 }}>
              {childBranch}
            </span>
          )}
          <span className="prov">
            <CockpitIcon name={providerIconName(child.providerId)} size={12} />
            {formatProviderDisplayName(child.providerId)}
          </span>
          <span>{formatPermissionDisplay(child)}</span>
          <ResolutionBadge resolutionState={child.resolutionState ?? "open"} />
        </div>

        <div className="peek-body" ref={peekBodyRef}>
          {(child.childOutcome || onSetThreadResolution) && (
            <ChildOutcomeCard
              thread={child}
              busy={
                operationsByKey[`thread:setResolution:${child.id}`]?.busy ??
                false
              }
              error={
                operationsByKey[`thread:setResolution:${child.id}`]?.error ??
                null
              }
              {...(onSetThreadResolution ? { onSetThreadResolution } : {})}
            />
          )}
          {childMessages.length === 0 && !childDelta && childPendingIxs.length === 0 ? (
            <div className="muted" style={{ padding: "8px 0" }}>
              {child.status === "running" ? "Working…" : "No messages yet."}
            </div>
          ) : (
            <>
              {childMessages.map((m) =>
                m.role === "user" ? (
                  <div key={m.id} className="u">
                    <div className="bub">{m.content.text ?? ""}</div>
                  </div>
                ) : (
                  <div key={m.id} className="a">
                    <SafeMarkdown
                      text={m.content.text ?? m.content.preview ?? ""}
                      onOpenExternalUrl={onOpenExternalUrl ?? (() => {})}
                    />
                  </div>
                ),
              )}
              {childToolCalls.length > 0 && (
                <div className="tlist" style={{ marginBottom: 12 }}>
                  {childToolCalls.slice(-6).map((tc) => (
                    <div key={`${tc.turnId ?? ""}:${tc.toolCallId}`}>
                      <code>{tc.canonicalAction ?? tc.toolName}</code>{" "}
                      <span className="x">{tc.status}</span>
                    </div>
                  ))}
                </div>
              )}
              {childDelta?.answerText && (
                <div className="a">
                  <SafeMarkdown
                    text={childDelta.answerText}
                    onOpenExternalUrl={onOpenExternalUrl ?? (() => {})}
                  />
                </div>
              )}
            </>
          )}

          {childPendingIxs.map((ix) => {
            const payload = ix.payload ?? {};
            const cmd =
              typeof payload["command"] === "string"
                ? payload["command"]
                : typeof payload["commandPreview"] === "string"
                  ? payload["commandPreview"]
                  : null;
            const ixBusy = operationsByKey[`interaction:${ix.id}`]?.busy ?? false;

            if (ix.kind === "user_question") {
              const qPrompt =
                typeof payload["prompt"] === "string"
                  ? payload["prompt"]
                  : typeof payload["question"] === "string"
                    ? payload["question"]
                    : ix.title;
              const options = Array.isArray(payload["options"])
                ? payload["options"].filter(
                    (o): o is string => typeof o === "string" && o.trim().length > 0,
                  )
                : [];
              const answerVal = peekQuestionAnswers[ix.id] ?? "";
              return (
                <div key={ix.id} className="card">
                  <div className="lab">
                    <span>Question</span>
                  </div>
                  <div className="ct">{qPrompt}</div>
                  {options.length > 0 && onResolveChildInteraction && (
                    <div className="acts" style={{ marginBottom: 8 }}>
                      {options.map((opt) => (
                        <button
                          key={opt}
                          type="button"
                          className="btn small"
                          disabled={ixBusy}
                          onClick={() =>
                            void onResolveChildInteraction(
                              child.id,
                              ix.id,
                              "answer",
                              { answer: opt, text: opt },
                            )
                          }
                        >
                          {opt}
                        </button>
                      ))}
                    </div>
                  )}
                  {onResolveChildInteraction && (
                    <form
                      className="actions-inline"
                      style={{ marginTop: 6 }}
                      onSubmit={(e) => {
                        e.preventDefault();
                        const trimmed = answerVal.trim();
                        if (!trimmed) return;
                        void onResolveChildInteraction(
                          child.id,
                          ix.id,
                          "answer",
                          { answer: trimmed, text: trimmed },
                        ).then(() => {
                          setPeekQuestionAnswers((prev) => ({
                            ...prev,
                            [ix.id]: "",
                          }));
                        });
                      }}
                    >
                      <input
                        type="text"
                        placeholder="Type your answer…"
                        aria-label={`Answer ${qPrompt}`}
                        value={answerVal}
                        disabled={ixBusy}
                        style={{ flex: 1 }}
                        onChange={(e) => {
                          const v = e.target.value;
                          setPeekQuestionAnswers((prev) => ({
                            ...prev,
                            [ix.id]: v,
                          }));
                        }}
                      />
                      <button
                        type="submit"
                        className="btn p"
                        disabled={ixBusy || !answerVal.trim()}
                      >
                        Send answer
                      </button>
                    </form>
                  )}
                </div>
              );
            }

            if (ix.kind === "workspace_approval_link") {
              const wsId =
                typeof payload["workspaceId"] === "string"
                  ? payload["workspaceId"]
                  : child.workspaceConnectionId;
              const approvalId =
                typeof payload["approvalId"] === "string"
                  ? payload["approvalId"]
                  : null;
              const actionName =
                typeof payload["action"] === "string"
                  ? payload["action"]
                  : ix.title;
              const riskTier =
                typeof payload["riskTier"] === "string"
                  ? payload["riskTier"]
                  : null;
              return (
                <div key={ix.id} className="card">
                  <div className="lab">
                    <span>
                      Workspace approval{riskTier ? ` · ${riskTier}` : ""}
                    </span>
                  </div>
                  <div className="ct">{actionName}</div>
                  <div className="acts">
                    {approvalId && onOpenApprovalInApp && (
                      <button
                        type="button"
                        className="btn"
                        onClick={() => onOpenApprovalInApp(wsId, approvalId)}
                      >
                        Open in Workspace App
                      </button>
                    )}
                    {onResolveChildInteraction && (
                      <>
                        <button
                          type="button"
                          className="btn p"
                          disabled={ixBusy}
                          onClick={() =>
                            void onResolveChildInteraction(
                              child.id,
                              ix.id,
                              "approve",
                            )
                          }
                        >
                          Approve
                        </button>
                        <button
                          type="button"
                          className="btn"
                          disabled={ixBusy}
                          onClick={() =>
                            void onResolveChildInteraction(
                              child.id,
                              ix.id,
                              "reject",
                            )
                          }
                        >
                          Reject
                        </button>
                      </>
                    )}
                  </div>
                </div>
              );
            }

            return (
              <div key={ix.id} className="card">
                <div className="lab">
                  <span>
                    {ix.kind === "provider_permission"
                      ? "Permission requested"
                      : "Needs your approval"}
                  </span>
                </div>
                <div className="ct">{ix.title}</div>
                {cmd && <div className="cmd">{cmd}</div>}
                {onResolveChildInteraction && (
                  <div className="acts">
                    <button
                      type="button"
                      className="btn p"
                      disabled={ixBusy}
                      onClick={() =>
                        void onResolveChildInteraction(
                          child.id,
                          ix.id,
                          "approve",
                          ix.kind === "provider_permission"
                            ? { scope: "once" }
                            : undefined,
                        )
                      }
                    >
                      {ix.kind === "provider_permission"
                        ? "Approve once"
                        : "Approve"}
                    </button>
                    <button
                      type="button"
                      className="btn"
                      disabled={ixBusy}
                      onClick={() =>
                        void onResolveChildInteraction(child.id, ix.id, "reject")
                      }
                    >
                      Deny
                    </button>
                  </div>
                )}
              </div>
            );
          })}

          {child.status === "running" && !childDelta && (
            <div className="stream">
              <span className="spin" aria-hidden="true" />
              <span>Working…</span>
            </div>
          )}
        </div>

        <div className="peek-comp">
          {peekSendError && (
            <div
              className="muted"
              role="alert"
              style={{ color: "var(--danger)", marginBottom: 6 }}
            >
              {peekSendError}
            </div>
          )}
          {onSendChildReply && (
            <div className="peek-box">
              <input
                type="text"
                className="peek-in"
                placeholder="Reply in subthread"
                aria-label="Reply in subthread"
                value={childPeekDraft}
                disabled={peekSending}
                onChange={(e) => {
                  const val = e.target.value;
                  setPeekDraftByThread((prev) => ({
                    ...prev,
                    [child.id]: val,
                  }));
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    void handleSendReply();
                  }
                }}
              />
              <button
                type="button"
                className="send"
                aria-label="Send reply"
                disabled={peekSending || !childPeekDraft.trim()}
                onClick={() => void handleSendReply()}
              >
                <CockpitIcon name="up" size={14} strokeWidth={1.6} />
              </button>
            </div>
          )}
          <div className="peek-foot">
            {onSelectThread && (
              <button
                type="button"
                className="btn small"
                onClick={() => {
                  closePeek();
                  onSelectThread(child.id);
                }}
              >
                Open full thread
              </button>
            )}
            <span className="sp" />
            {childMessages.length > 0 && (
              <button
                type="button"
                className="lnk"
                onClick={() => {
                  if (peekBodyRef.current) {
                    peekBodyRef.current.scrollTop =
                      peekBodyRef.current.scrollHeight;
                  }
                }}
              >
                Latest
              </button>
            )}
            <span>Stays in this subthread</span>
          </div>
        </div>
      </div>
    );
  };

  const singleTabOnly = tabs.length === 1;

  return (
    <>
      {onClosePanel && (
        <div
          className="ctx-backdrop"
          aria-hidden="true"
          onClick={onClosePanel}
        />
      )}
      <aside className="ctx" aria-label="Thread context">
      {!singleTabOnly || onClosePanel ? (
        <div className="ptabs" role="tablist" aria-label="Thread panel tabs">
          {tabs.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={activeTab === t.id}
              className={`ptab ${activeTab === t.id ? "on" : ""}`}
              onClick={() => setTab(t.id)}
            >
              <span>{t.label}</span>
              {t.badge && <span className="n">{t.badge}</span>}
            </button>
          ))}
          <span className="sp" />
          {onClosePanel && (
            <button
              type="button"
              className="ib"
              aria-label="Hide panel"
              title="Hide panel"
              onClick={onClosePanel}
            >
              <CockpitIcon name="cr" size={14} />
            </button>
          )}
        </div>
      ) : null}

      <div className="pbody">
        {activeTab === "subs"
          ? renderSubsTab()
          : activeTab === "changes"
            ? showChangesTab && (
                <CodePanel
                  thread={thread}
                  changeSets={changeSets}
                  selectedChangeKey={selectedChangeKey}
                  onSelectChangeKey={setSelectedChangeKey}
                  onOpenPeek={openPeek}
                  githubAppStatus={githubAppStatus}
                  githubPrsByThreadRepo={githubPrsByThreadRepo}
                  {...(onSyncThreadGitHubPr ? { onSyncThreadGitHubPr } : {})}
                  {...(onOpenExternalUrl ? { onOpenExternalUrl } : {})}
                />
              )
            : renderContextTab()}
      </div>

      {peekThread && renderPeekDrawer(peekThread)}
      </aside>
    </>
  );
}
