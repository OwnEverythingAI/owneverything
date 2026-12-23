import { useEffect, useMemo, useRef, useState } from "react";
import { CockpitIcon } from "../../components/Rail.tsx";
import { formatIpcError } from "../../ipc.ts";
import {
  hasCodePanelCapability,
  type DesktopGitHubPrBadge,
  type DesktopGitHubStatusResult,
  type DiffFileEntry,
  type DiffHunkEntry,
  type DiffLineEntry,
  type GitDiffResult,
  type GitStatusFile,
  type GitStatusResult,
  type ThreadSummary,
  type WorktreeInspection,
} from "../../types.ts";

export interface CodePanelChangeSet {
  readonly key: string; // `${authoringThread.id}:${rootIdOrRepoId}`
  readonly authoringThread: ThreadSummary;
  readonly rootId?: string;
  readonly environmentRevisionId?: string | null;
  readonly repositoryId: string;
  readonly repositoryName: string;
  readonly readOnly?: boolean;
  readonly gitStatus?: GitStatusResult | null;
  readonly gitDiff?: GitDiffResult | null;
  readonly busy?: boolean;
  readonly error?: string | null;
  readonly onRefresh?: () => void;
  readonly onStageFile?: (filePath: string) => Promise<void>;
  readonly onUnstageFile?: (filePath: string) => Promise<void>;
  readonly onRevertFile?: (
    filePath: string,
    includeUntracked?: boolean,
  ) => Promise<void>;
  readonly onInspectWorktree?: () => Promise<WorktreeInspection>;
  readonly onRemoveWorktree?: (force?: boolean) => Promise<void>;
}

export interface CodePanelProps {
  readonly thread: ThreadSummary;
  readonly gitStatus?: GitStatusResult | null;
  readonly gitDiff?: GitDiffResult | null;
  readonly busy?: boolean;
  readonly error?: string | null;
  readonly changeSets?: readonly CodePanelChangeSet[];
  readonly selectedChangeKey?: string | null;
  readonly onSelectChangeKey?: (key: string) => void;
  readonly onOpenPeek?: (threadId: string) => void;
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
  readonly onRefresh?: () => void;
  readonly onStageFile?: (filePath: string) => Promise<void>;
  readonly onUnstageFile?: (filePath: string) => Promise<void>;
  readonly onRevertFile?: (
    filePath: string,
    includeUntracked?: boolean,
  ) => Promise<void>;
  readonly onInspectWorktree?: () => Promise<WorktreeInspection>;
  readonly onRemoveWorktree?: (force?: boolean) => Promise<void>;
}

export interface MergedCodeFileEntry {
  readonly path: string;
  readonly additions: number;
  readonly deletions: number;
  readonly binary: boolean;
  readonly hunks: readonly (DiffHunkEntry | string)[];
  readonly statusBadge: "M" | "A" | "D" | "?";
  readonly staged: boolean;
  readonly unstaged: boolean;
  readonly untracked: boolean;
  readonly isBrandNewStaged: boolean;
}

function parseDiffHunk(raw: unknown): DiffHunkEntry | string | null {
  if (typeof raw === "string") return raw;
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  if (typeof rec["header"] !== "string" || !Array.isArray(rec["lines"])) {
    return null;
  }
  const lines: DiffLineEntry[] = [];
  for (const rawLine of rec["lines"]) {
    if (!rawLine || typeof rawLine !== "object") continue;
    const l = rawLine as Record<string, unknown>;
    const rawKind = l["kind"] ?? l["type"];
    const kind: DiffLineEntry["kind"] =
      rawKind === "add" || rawKind === "del" || rawKind === "context"
        ? rawKind
        : "context";
    if (typeof l["content"] !== "string") continue;
    lines.push({
      kind,
      content: l["content"],
      oldLine: typeof l["oldLine"] === "number" ? l["oldLine"] : null,
      newLine: typeof l["newLine"] === "number" ? l["newLine"] : null,
    });
  }
  return {
    header: rec["header"],
    ...(typeof rec["oldStart"] === "number" ? { oldStart: rec["oldStart"] } : {}),
    ...(typeof rec["oldLines"] === "number" ? { oldLines: rec["oldLines"] } : {}),
    ...(typeof rec["newStart"] === "number" ? { newStart: rec["newStart"] } : {}),
    ...(typeof rec["newLines"] === "number" ? { newLines: rec["newLines"] } : {}),
    lines,
  };
}

export function parseDiffFiles(raw: unknown): DiffFileEntry[] {
  if (!Array.isArray(raw)) return [];
  const entries: DiffFileEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec["path"] !== "string") continue;
    const hunks = Array.isArray(rec["hunks"])
      ? rec["hunks"]
          .map((h) => parseDiffHunk(h))
          .filter((h): h is DiffHunkEntry | string => h !== null)
      : [];
    const additions =
      typeof rec["additions"] === "number" ? rec["additions"] : 0;
    const deletions =
      typeof rec["deletions"] === "number" ? rec["deletions"] : 0;
    const binary = rec["binary"] === true;
    entries.push({
      path: rec["path"],
      additions,
      deletions,
      ...(binary ? { binary } : {}),
      hunks,
    });
  }
  return entries;
}

function deriveStatusBadge(status?: GitStatusFile): "M" | "A" | "D" | "?" {
  if (!status) return "M";
  if (status.untracked || status.indexStatus === "?") return "?";
  if (status.indexStatus === "A" || status.worktreeStatus === "A") return "A";
  if (status.indexStatus === "D" || status.worktreeStatus === "D") return "D";
  return "M";
}

export function mergeGitFiles(
  thread: ThreadSummary,
  gitStatus?: GitStatusResult | null,
  gitDiff?: GitDiffResult | null,
): MergedCodeFileEntry[] {
  if (!gitStatus && !gitDiff) {
    return parseDiffFiles(thread.environmentConfig["diffs"]).map((d) => ({
      path: d.path,
      additions: d.additions,
      deletions: d.deletions,
      binary: d.binary === true,
      hunks: d.hunks,
      statusBadge: "M",
      staged: false,
      unstaged: true,
      untracked: false,
      isBrandNewStaged: false,
    }));
  }

  const diffByPath = new Map<string, DiffFileEntry>();
  for (const entry of gitDiff?.files ?? []) {
    diffByPath.set(entry.path, entry);
  }

  const seen = new Set<string>();
  const merged: MergedCodeFileEntry[] = [];

  for (const st of gitStatus?.files ?? []) {
    seen.add(st.path);
    const diff = diffByPath.get(st.path);
    merged.push({
      path: st.path,
      additions: diff?.additions ?? st.additions,
      deletions: diff?.deletions ?? st.deletions,
      binary: diff?.binary === true,
      hunks: diff?.hunks ?? [],
      statusBadge: deriveStatusBadge(st),
      staged: st.staged,
      unstaged: st.unstaged,
      untracked: st.untracked,
      isBrandNewStaged: st.indexStatus === "A",
    });
  }

  for (const diff of gitDiff?.files ?? []) {
    if (seen.has(diff.path)) continue;
    merged.push({
      path: diff.path,
      additions: diff.additions,
      deletions: diff.deletions,
      binary: diff.binary === true,
      hunks: diff.hunks,
      statusBadge: "M",
      staged: false,
      unstaged: true,
      untracked: false,
      isBrandNewStaged: false,
    });
  }

  return merged;
}

function inferRepositoryKeyPart(thread: ThreadSummary): string {
  const primaryRoot = thread.environmentRoots?.find((r) => r.role === "primary");
  if (primaryRoot?.repositoryId) return primaryRoot.repositoryId;
  const cfgId = thread.environmentConfig["repositoryId"];
  if (typeof cfgId === "string" && cfgId.trim()) return cfgId.trim();
  const repoDir = thread.environmentConfig["repoDir"] ?? thread.environmentConfig["cwd"];
  if (typeof repoDir === "string" && repoDir.trim()) return repoDir.trim();
  return "repo";
}

function inferRepositoryDisplayName(thread: ThreadSummary): string {
  const repoDir =
    typeof thread.environmentConfig["repoDir"] === "string" &&
    thread.environmentConfig["repoDir"].trim()
      ? thread.environmentConfig["repoDir"].trim()
      : typeof thread.environmentConfig["cwd"] === "string" &&
          thread.environmentConfig["cwd"].trim()
        ? thread.environmentConfig["cwd"].trim()
        : null;
  if (repoDir) {
    return repoDir.split("/").filter(Boolean).pop() ?? repoDir;
  }
  return "Repository";
}

export function buildChangeSetKey(
  authoringThreadId: string,
  repositoryId: string,
): string {
  return `${authoringThreadId}:${repositoryId}`;
}

/**
 * Isolated opt-in code extension panel (`ADR 0092` / `ADR 0097`).
 * Mounts when `hasCodePanelCapability(thread)` holds OR child changeSets exist.
 */
export function CodePanel({
  thread,
  gitStatus = null,
  gitDiff = null,
  busy = false,
  error = null,
  changeSets,
  selectedChangeKey = null,
  onSelectChangeKey,
  onOpenPeek,
  githubAppStatus = null,
  githubPrsByThreadRepo,
  onSyncThreadGitHubPr,
  onOpenExternalUrl,
  onRefresh,
  onStageFile,
  onUnstageFile,
  onRevertFile,
  onInspectWorktree,
  onRemoveWorktree,
}: CodePanelProps) {
  const [uncontrolledKey, setUncontrolledKey] = useState<string | null>(null);
  const [openFileIdx, setOpenFileIdx] = useState<number>(0);
  const [revertTarget, setRevertTarget] = useState<{
    readonly file: MergedCodeFileEntry;
    readonly threadId: string;
    readonly environmentRevisionId: string | null;
    readonly rootId: string | null;
  } | null>(null);
  const [revertBusy, setRevertBusy] = useState(false);
  const [prSyncBusy, setPrSyncBusy] = useState(false);
  const [worktreeModalContext, setWorktreeModalContext] = useState<{
    readonly threadId: string;
    readonly environmentRevisionId: string | null;
    readonly rootId: string | null;
  } | null>(null);
  const worktreeModalOpen = worktreeModalContext !== null;
  const [worktreeInspection, setWorktreeInspection] =
    useState<WorktreeInspection | null>(null);
  const [worktreeLoading, setWorktreeLoading] = useState(false);
  const [worktreeError, setWorktreeError] = useState<string | null>(null);
  const [forceRemoveConfirmed, setForceRemoveConfirmed] = useState(false);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const resolvedChangeSets: readonly CodePanelChangeSet[] = useMemo(() => {
    if (changeSets && changeSets.length > 0) {
      return changeSets;
    }
    if (!hasCodePanelCapability(thread)) {
      return [];
    }
    const repoId = inferRepositoryKeyPart(thread);
    const readOnly = thread.executionPolicy.capabilityProfile === "folder-read";
    return [
      {
        key: buildChangeSetKey(thread.id, repoId),
        authoringThread: thread,
        environmentRevisionId: thread.activeEnvironmentRevisionId ?? null,
        repositoryId: repoId,
        repositoryName: inferRepositoryDisplayName(thread),
        readOnly,
        gitStatus,
        gitDiff,
        busy,
        error,
        ...(onRefresh ? { onRefresh } : {}),
        ...(onStageFile ? { onStageFile } : {}),
        ...(onUnstageFile ? { onUnstageFile } : {}),
        ...(onRevertFile ? { onRevertFile } : {}),
        ...(onInspectWorktree ? { onInspectWorktree } : {}),
        ...(onRemoveWorktree ? { onRemoveWorktree } : {}),
      },
    ];
  }, [
    changeSets,
    thread,
    gitStatus,
    gitDiff,
    busy,
    error,
    onRefresh,
    onStageFile,
    onUnstageFile,
    onRevertFile,
    onInspectWorktree,
    onRemoveWorktree,
  ]);

  const effectiveSelectedKey = selectedChangeKey ?? uncontrolledKey;
  const activeChangeSet = useMemo(() => {
    if (resolvedChangeSets.length === 0) return null;
    if (effectiveSelectedKey) {
      const hit = resolvedChangeSets.find((cs) => cs.key === effectiveSelectedKey);
      if (hit) return hit;
    }
    return resolvedChangeSets[0]!;
  }, [resolvedChangeSets, effectiveSelectedKey]);

  const selectChangeSetKey = (key: string) => {
    setOpenFileIdx(0);
    if (onSelectChangeKey) {
      onSelectChangeKey(key);
    } else {
      setUncontrolledKey(key);
    }
  };

  const activeThread = activeChangeSet?.authoringThread ?? thread;
  const activeRevisionId =
    activeChangeSet?.environmentRevisionId ??
    activeThread.activeEnvironmentRevisionId ??
    null;
  const activeRootId = activeChangeSet?.rootId ?? null;
  const activeReadOnly =
    activeChangeSet?.readOnly === true ||
    activeThread.executionPolicy.capabilityProfile === "folder-read";
  const activeGitStatus = activeChangeSet?.gitStatus ?? null;
  const activeGitDiff = activeChangeSet?.gitDiff ?? null;
  const activeBusy = activeChangeSet?.busy ?? false;
  const activeError = activeChangeSet?.error ?? null;
  const activeOnRefresh = activeChangeSet?.onRefresh;
  const activeOnStageFile = activeReadOnly
    ? undefined
    : activeChangeSet?.onStageFile;
  const activeOnUnstageFile = activeReadOnly
    ? undefined
    : activeChangeSet?.onUnstageFile;
  const activeOnRevertFile = activeReadOnly
    ? undefined
    : activeChangeSet?.onRevertFile;
  const activeOnInspectWorktree = activeChangeSet?.onInspectWorktree;
  const activeOnRemoveWorktree = activeChangeSet?.onRemoveWorktree;

  const [worktreeInspectedTarget, setWorktreeInspectedTarget] = useState<{
    readonly threadId: string;
    readonly environmentRevisionId: string | null;
    readonly rootId: string | null;
  } | null>(null);
  const worktreeInspectSeqRef = useRef(0);

  const resetWorktreeModalState = () => {
    worktreeInspectSeqRef.current += 1;
    setWorktreeModalContext(null);
    setWorktreeInspection(null);
    setWorktreeInspectedTarget(null);
    setWorktreeLoading(false);
    setWorktreeError(null);
    setForceRemoveConfirmed(false);
  };

  // Cancel any open confirmation modal & drop pending inspection results if
  // the user switches changeSet/thread/revision.
  useEffect(() => {
    setRevertTarget(null);
    resetWorktreeModalState();
  }, [activeChangeSet?.key, activeThread.id, activeRevisionId]);

  const onRefreshRef = useRef(activeOnRefresh);
  onRefreshRef.current = activeOnRefresh;
  const eagerFetchedRef = useRef(new Set<string>());

  const eligible = activeChangeSet !== null;
  const worktreeRemovedAt =
    typeof activeThread.environmentConfig["worktreeRemovedAt"] === "string"
      ? activeThread.environmentConfig["worktreeRemovedAt"]
      : null;

  useEffect(() => {
    for (const cs of resolvedChangeSets) {
      if (cs.gitStatus || cs.busy || cs.error || !cs.onRefresh) continue;
      if (typeof cs.authoringThread.environmentConfig["worktreeRemovedAt"] === "string") {
        continue;
      }
      const fetchToken = `${cs.key}:${cs.authoringThread.lastSeq}`;
      if (eagerFetchedRef.current.has(fetchToken)) continue;
      eagerFetchedRef.current.add(fetchToken);
      cs.onRefresh();
    }
  }, [resolvedChangeSets]);

  useEffect(() => {
    if (!eligible || !onRefreshRef.current || worktreeRemovedAt) return;
    if (refreshTimerRef.current !== null) {
      clearTimeout(refreshTimerRef.current);
    }
    refreshTimerRef.current = setTimeout(() => {
      refreshTimerRef.current = null;
      onRefreshRef.current?.();
    }, 300);
    return () => {
      if (refreshTimerRef.current !== null) {
        clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
    };
  }, [
    eligible,
    worktreeRemovedAt,
    activeChangeSet?.key,
    activeRevisionId,
    activeThread.id,
    activeThread.status,
    activeThread.lastSeq,
  ]);

  const filesByKey = useMemo(() => {
    const map = new Map<string, MergedCodeFileEntry[]>();
    for (const cs of resolvedChangeSets) {
      map.set(
        cs.key,
        mergeGitFiles(cs.authoringThread, cs.gitStatus, cs.gitDiff),
      );
    }
    return map;
  }, [resolvedChangeSets]);

  if (!activeChangeSet) {
    return null;
  }

  const files = filesByKey.get(activeChangeSet.key) ?? [];
  const totalFilesAcrossSets = resolvedChangeSets.reduce(
    (sum, cs) => sum + (filesByKey.get(cs.key)?.length ?? 0),
    0,
  );

  const branch =
    activeGitStatus?.branch ??
    activeGitDiff?.branch ??
    (typeof activeThread.environmentConfig["branchName"] === "string"
      ? activeThread.environmentConfig["branchName"]
      : typeof activeThread.environmentConfig["branch"] === "string"
        ? activeThread.environmentConfig["branch"]
        : null);
  const shortSha = activeGitStatus?.headSha
    ? activeGitStatus.headSha.slice(0, 7)
    : null;
  const totalAdditions = files.reduce((acc, f) => acc + f.additions, 0);
  const totalDeletions = files.reduce((acc, f) => acc + f.deletions, 0);
  const isViaChild = activeThread.id !== thread.id;

  const githubSyncActive = Boolean(
    githubAppStatus?.available &&
      githubAppStatus.connected &&
      githubAppStatus.syncEnabled,
  );
  const matchedGitHubRepo = githubSyncActive
    ? (githubAppStatus?.repositories.find(
        (r) =>
          r.id === activeChangeSet.repositoryId ||
          r.matchedLocalRepositoryId === activeChangeSet.repositoryId,
      ) ?? null)
    : null;
  const rawPrBadges: readonly DesktopGitHubPrBadge[] = githubSyncActive &&
    githubPrsByThreadRepo
    ? (() => {
        if (activeRootId) {
          // For root-aware views, check revision+root and root keys first and treat
          // an existing empty array as authoritative (never leaking another clone's PRs).
          if (activeRevisionId) {
            const revRootKey = `${activeThread.id}:${activeRevisionId}:${activeRootId}`;
            if (revRootKey in githubPrsByThreadRepo) {
              return githubPrsByThreadRepo[revRootKey] ?? [];
            }
          }
          const rootKey = buildChangeSetKey(activeThread.id, activeRootId);
          if (rootKey in githubPrsByThreadRepo) {
            return githubPrsByThreadRepo[rootKey] ?? [];
          }
        }
        const fallbackCandidates: readonly string[] = [
          buildChangeSetKey(activeThread.id, activeChangeSet.repositoryId),
          ...(matchedGitHubRepo &&
          matchedGitHubRepo.id !== activeChangeSet.repositoryId
            ? [buildChangeSetKey(activeThread.id, matchedGitHubRepo.id)]
            : []),
        ];
        for (const candidate of fallbackCandidates) {
          if (candidate in githubPrsByThreadRepo) {
            return githubPrsByThreadRepo[candidate] ?? [];
          }
        }
        return [];
      })()
    : [];
  const visiblePrBadges = branch
    ? rawPrBadges.filter((pr) => pr.headRef === branch)
    : rawPrBadges;

  async function handleSyncPr() {
    if (!onSyncThreadGitHubPr || !branch || prSyncBusy) return;
    setPrSyncBusy(true);
    try {
      await onSyncThreadGitHubPr({
        threadId: activeThread.id,
        ...(activeRevisionId ? { environmentRevisionId: activeRevisionId } : {}),
        ...(activeRootId ? { rootId: activeRootId } : {}),
        repositoryId: activeChangeSet!.repositoryId,
        ...(matchedGitHubRepo?.id
          ? { githubRepositoryId: matchedGitHubRepo.id }
          : {}),
        headRef: branch,
      });
    } finally {
      setPrSyncBusy(false);
    }
  }

  async function openWorktreeModal() {
    if (!activeOnInspectWorktree) return;
    const seq = ++worktreeInspectSeqRef.current;
    const target = {
      threadId: activeThread.id,
      environmentRevisionId: activeRevisionId,
      rootId: activeRootId,
    };
    setWorktreeModalContext(target);
    setWorktreeInspection(null);
    setWorktreeInspectedTarget(null);
    setWorktreeLoading(true);
    setWorktreeError(null);
    setForceRemoveConfirmed(false);
    try {
      const inspected = await activeOnInspectWorktree();
      if (worktreeInspectSeqRef.current !== seq) {
        return;
      }
      setWorktreeInspection(inspected);
      setWorktreeInspectedTarget(target);
    } catch (err) {
      if (worktreeInspectSeqRef.current !== seq) {
        return;
      }
      setWorktreeError(formatIpcError(err, "Failed to inspect worktree"));
    } finally {
      if (worktreeInspectSeqRef.current === seq) {
        setWorktreeLoading(false);
      }
    }
  }

  async function handleConfirmRevert() {
    if (!revertTarget || !activeOnRevertFile) return;
    if (
      revertTarget.threadId !== activeThread.id ||
      revertTarget.environmentRevisionId !== activeRevisionId ||
      revertTarget.rootId !== activeRootId
    ) {
      setRevertTarget(null);
      return;
    }
    setRevertBusy(true);
    try {
      const needsIncludeUntracked =
        revertTarget.file.untracked || revertTarget.file.isBrandNewStaged;
      await activeOnRevertFile(revertTarget.file.path, needsIncludeUntracked);
      setRevertTarget(null);
    } finally {
      setRevertBusy(false);
    }
  }

  const inspectionMatchesActiveTarget = Boolean(
    worktreeInspection &&
      worktreeModalContext &&
      worktreeInspectedTarget &&
      worktreeModalContext.threadId === activeThread.id &&
      worktreeModalContext.environmentRevisionId === activeRevisionId &&
      worktreeModalContext.rootId === activeRootId &&
      worktreeInspectedTarget.threadId === worktreeModalContext.threadId &&
      worktreeInspectedTarget.environmentRevisionId ===
        worktreeModalContext.environmentRevisionId &&
      worktreeInspectedTarget.rootId === worktreeModalContext.rootId,
  );

  async function handleRemoveWorktree() {
    if (
      !activeOnRemoveWorktree ||
      !worktreeInspection ||
      !inspectionMatchesActiveTarget
    ) {
      resetWorktreeModalState();
      return;
    }
    const requiresForce = !worktreeInspection.safeToRemove;
    if (requiresForce && !forceRemoveConfirmed) return;
    setWorktreeLoading(true);
    setWorktreeError(null);
    try {
      await activeOnRemoveWorktree(requiresForce);
      resetWorktreeModalState();
    } catch (err) {
      setWorktreeError(formatIpcError(err, "Failed to remove worktree"));
    } finally {
      setWorktreeLoading(false);
    }
  }

  return (
    <div className="cc" data-extension="code-panel">
      <h4>
        Changes
        {totalFilesAcrossSets > 0 && (
          <span className="n">{totalFilesAcrossSets}</span>
        )}
        <span className="sp" />
        {files.length > 0 && (
          <span className="pm">
            <span className="pl">+{totalAdditions}</span>{" "}
            <span className="mi">&minus;{totalDeletions}</span>
          </span>
        )}
        {activeOnRefresh && !worktreeRemovedAt && (
          <button
            type="button"
            className="btn small"
            disabled={activeBusy}
            title="Refresh git status and diff"
            onClick={activeOnRefresh}
          >
            {activeBusy ? "..." : "Refresh"}
          </button>
        )}
      </h4>

      {resolvedChangeSets.length > 1 && (
        <div className="rsw" role="tablist" aria-label="Changed repositories">
          {(() => {
            const nameCounts = new Map<string, number>();
            for (const item of resolvedChangeSets) {
              nameCounts.set(
                item.repositoryName,
                (nameCounts.get(item.repositoryName) ?? 0) + 1,
              );
            }
            return resolvedChangeSets.map((cs) => {
              const count = filesByKey.get(cs.key)?.length ?? 0;
              const isSelected = cs.key === activeChangeSet.key;
              const needsDisambiguation =
                (nameCounts.get(cs.repositoryName) ?? 0) > 1;
              const label = needsDisambiguation
                ? `${cs.repositoryName} · ${cs.authoringThread.title}`
                : cs.repositoryName;
              return (
                <button
                  key={cs.key}
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  className={isSelected ? "on" : undefined}
                  title={`${cs.repositoryName} (${cs.authoringThread.title})`}
                  onClick={() => selectChangeSetKey(cs.key)}
                >
                  <span>{label}</span>
                  <span className="c">{count}</span>
                </button>
              );
            });
          })()}
        </div>
      )}

      <div className="wt">
        <CockpitIcon name="branch" size={12} />
        <span className="mono" style={{ fontSize: "11.5px" }}>
          {branch ?? activeThread.environmentKind}
        </span>
        <span className="badge">
          {activeThread.environmentKind === "git-worktree" ? "worktree" : "repo"}
        </span>
        {shortSha && (
          <span className="mono muted" style={{ fontSize: "11px" }}>
            {shortSha}
          </span>
        )}
        <span className="sp" />
        {activeThread.environmentKind === "git-worktree" &&
          activeOnInspectWorktree &&
          !worktreeRemovedAt && (
            <button
              type="button"
              className="btn small"
              onClick={() => void openWorktreeModal()}
            >
              Worktree…
            </button>
          )}
      </div>

      {isViaChild && (
        <button
          type="button"
          className="via"
          onClick={() => onOpenPeek?.(activeThread.id)}
          title={`Open subthread ${activeThread.title}`}
        >
          <span className="faint">via subthread ↳</span>
          <span className="tt">{activeThread.title}</span>
          <span className="sp" />
          <span className="st">
            {activeThread.status === "running" ? (
              <span className="spin" aria-hidden="true" />
            ) : activeThread.status === "waiting_interaction" ||
              activeThread.pendingInteractionCount > 0 ? (
              <span className="ind w" aria-hidden="true" />
            ) : (
              <span className="ind o" aria-hidden="true" />
            )}
          </span>
        </button>
      )}

      {githubSyncActive &&
        (visiblePrBadges.length > 0 ? (
          visiblePrBadges.map((pr) => {
            const checksFailed =
              pr.checksConclusion === "failure" ||
              pr.checksConclusion === "timed_out" ||
              pr.checksConclusion === "cancelled" ||
              pr.checksConclusion === "action_required";
            const badgeClass = checksFailed
              ? "badge warn"
              : pr.checksConclusion === "success" || pr.state === "merged"
                ? "badge ok"
                : pr.draft
                  ? "badge warn"
                  : "badge ok";
            const stateLabel = pr.draft ? "draft" : pr.state;
            const checksLabel =
              pr.checksConclusion === "success"
                ? "checks passing"
                : pr.checksConclusion
                  ? `checks ${pr.checksConclusion}`
                  : null;
            return (
              <div
                key={`${pr.repositoryId}:${pr.number}`}
                className="wt"
                data-github-pr={pr.number}
              >
                {onOpenExternalUrl ? (
                  <button
                    type="button"
                    className={badgeClass}
                    title={pr.title}
                    onClick={() => onOpenExternalUrl(pr.url)}
                  >
                    PR #{pr.number} · {stateLabel}
                  </button>
                ) : (
                  <span className={badgeClass} title={pr.title}>
                    PR #{pr.number} · {stateLabel}
                  </span>
                )}
                {checksLabel && <span>{checksLabel}</span>}
                <span className="sp" />
                {onSyncThreadGitHubPr && branch && (
                  <button
                    type="button"
                    className="btn small"
                    disabled={prSyncBusy}
                    onClick={() => void handleSyncPr()}
                  >
                    {prSyncBusy ? "Syncing..." : "Sync PR"}
                  </button>
                )}
              </div>
            );
          })
        ) : onSyncThreadGitHubPr &&
          branch &&
          matchedGitHubRepo?.enabled &&
          matchedGitHubRepo.installationId ? (
          <div className="wt">
            <span className="faint">No PR synced for {branch}</span>
            <span className="sp" />
            <button
              type="button"
              className="btn small"
              disabled={prSyncBusy}
              onClick={() => void handleSyncPr()}
            >
              {prSyncBusy ? "Syncing..." : "Sync PR"}
            </button>
          </div>
        ) : null)}

      {worktreeRemovedAt && (
        <div className="cr flat" style={{ color: "var(--warn)" }}>
          Worktree removed ({new Date(worktreeRemovedAt).toLocaleString()}).
          Switch environment or create a new thread.
        </div>
      )}

      {activeError && (
        <div className="cr flat" style={{ color: "var(--danger)" }}>
          {activeError}
        </div>
      )}

      {(activeGitStatus?.truncated || activeGitDiff?.truncated) && (
        <div className="cr flat" style={{ color: "var(--warn)" }}>
          Diff output truncated to stay within desktop display limits.
        </div>
      )}

      {!worktreeRemovedAt && files.length === 0 ? (
        <div className="cr flat" style={{ color: "var(--faint)" }}>
          No file changes recorded yet
        </div>
      ) : (
        !worktreeRemovedAt &&
        files.map((file, idx) => {
          const isOpen = idx === openFileIdx;
          return (
            <div key={file.path} className="code-file">
              <button
                type="button"
                className={`cr f ${isOpen ? "on" : ""}`}
                title={file.path}
                aria-expanded={isOpen}
                onClick={() => setOpenFileIdx(isOpen ? -1 : idx)}
              >
                <span className={`git-st ${file.statusBadge}`}>
                  {file.statusBadge}
                </span>
                <span className="nm">
                  <bdi>{file.path}</bdi>
                </span>
                {file.binary ? (
                  <span className="muted" style={{ fontSize: "11px" }}>
                    Binary file
                  </span>
                ) : (
                  <>
                    <span className="pl">+{file.additions}</span>
                    {file.deletions > 0 && (
                      <span className="mi">&minus;{file.deletions}</span>
                    )}
                  </>
                )}
              </button>

              {isOpen && (
                <div className="code-file-body">
                  {(activeOnStageFile ||
                    activeOnUnstageFile ||
                    activeOnRevertFile) && (
                    <div className="code-file-acts">
                      {activeOnStageFile && (file.unstaged || file.untracked) && (
                        <button
                          type="button"
                          className="btn small"
                          disabled={activeBusy}
                          onClick={() => void activeOnStageFile(file.path)}
                        >
                          Stage
                        </button>
                      )}
                      {activeOnUnstageFile && file.staged && (
                        <button
                          type="button"
                          className="btn small"
                          disabled={activeBusy}
                          onClick={() => void activeOnUnstageFile(file.path)}
                        >
                          Unstage
                        </button>
                      )}
                      {activeOnRevertFile && (
                        <button
                          type="button"
                          className="btn small danger"
                          disabled={activeBusy}
                          onClick={() =>
                            setRevertTarget({
                              file,
                              threadId: activeThread.id,
                              environmentRevisionId: activeRevisionId,
                              rootId: activeRootId,
                            })
                          }
                        >
                          Revert…
                        </button>
                      )}
                    </div>
                  )}

                  {file.binary ? (
                    <div className="cr flat muted" style={{ fontSize: "11.5px" }}>
                      Binary file — hunk preview omitted
                    </div>
                  ) : (
                    file.hunks.length > 0 && (
                      <div className="diff">
                        <table>
                          <tbody>
                            {file.hunks.flatMap((hunk, hunkIdx) => {
                              if (typeof hunk === "string") {
                                const marker = hunk.charAt(0);
                                const cls =
                                  marker === "@"
                                    ? "hk"
                                    : marker === "+"
                                      ? "pa"
                                      : marker === "-"
                                        ? "pd"
                                        : "";
                                if (marker === "@") {
                                  return [
                                    <tr key={`s-${hunkIdx}`} className="hk">
                                      <td colSpan={2}>{hunk}</td>
                                    </tr>,
                                  ];
                                }
                                return [
                                  <tr key={`s-${hunkIdx}`} className={cls}>
                                    <td className="sg">
                                      {marker === "+"
                                        ? "+"
                                        : marker === "-"
                                          ? "\u2212"
                                          : " "}
                                    </td>
                                    <td>
                                      {marker === "+" ||
                                      marker === "-" ||
                                      marker === " "
                                        ? hunk.slice(1)
                                        : hunk}
                                    </td>
                                  </tr>,
                                ];
                              }
                              return [
                                <tr key={`h-${hunkIdx}`} className="hk">
                                  <td colSpan={2}>{hunk.header}</td>
                                </tr>,
                                ...hunk.lines.map((line, lineIdx) => {
                                  const rawKind =
                                    line.kind ??
                                    (line as unknown as { type?: string }).type;
                                  const cls =
                                    rawKind === "add"
                                      ? "pa"
                                      : rawKind === "del"
                                        ? "pd"
                                        : "";
                                  const sign =
                                    rawKind === "add"
                                      ? "+"
                                      : rawKind === "del"
                                        ? "\u2212"
                                        : " ";
                                  return (
                                    <tr
                                      key={`h-${hunkIdx}-l-${lineIdx}`}
                                      className={cls}
                                    >
                                      <td className="sg">{sign}</td>
                                      <td>{line.content}</td>
                                    </tr>
                                  );
                                }),
                              ];
                            })}
                          </tbody>
                        </table>
                      </div>
                    )
                  )}
                </div>
              )}
            </div>
          );
        })
      )}

      {revertTarget && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Confirm revert file"
        >
          <div className="modal-card">
            <h3 style={{ margin: "0 0 8px" }}>Revert file changes?</h3>
            <p className="muted" style={{ marginBottom: 10 }}>
              {revertTarget.file.untracked ||
              revertTarget.file.isBrandNewStaged ? (
                <>
                  This will delete new file{" "}
                  <code className="mono">{revertTarget.file.path}</code> from
                  disk. This cannot be undone.
                </>
              ) : (
                <>
                  This will discard uncommitted changes to{" "}
                  <code className="mono">{revertTarget.file.path}</code> and
                  restore it to <code className="mono">HEAD</code>.
                </>
              )}
            </p>
            <div className="acts">
              <button
                type="button"
                className="btn"
                disabled={revertBusy}
                onClick={() => setRevertTarget(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn danger"
                disabled={revertBusy}
                onClick={() => void handleConfirmRevert()}
              >
                {revertBusy ? "Reverting..." : "Confirm revert"}
              </button>
            </div>
          </div>
        </div>
      )}

      {worktreeModalOpen && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Manage worktree"
        >
          <div className="modal-card">
            <div
              className="actions-inline"
              style={{ justifyContent: "space-between", marginBottom: 10 }}
            >
              <h3 style={{ margin: 0 }}>Thread Worktree</h3>
              <button
                type="button"
                className="btn"
                onClick={resetWorktreeModalState}
              >
                Close
              </button>
            </div>
            {worktreeLoading && !worktreeInspection ? (
              <p className="muted">Inspecting worktree…</p>
            ) : worktreeInspection ? (
              <div className="row-list">
                <dl className="kv">
                  <dt>Branch</dt>
                  <dd className="mono">{worktreeInspection.branchName ?? "—"}</dd>
                  <dt>{worktreeInspection.bundleId ? "Bundle path" : "Path"}</dt>
                  <dd className="mono">{worktreeInspection.worktreePath ?? "—"}</dd>
                  <dt>Status</dt>
                  <dd>
                    {worktreeInspection.dirtyCount} dirty ·{" "}
                    {worktreeInspection.untrackedCount} untracked ·{" "}
                    {worktreeInspection.unmergedCommitCount} unmerged commit(s)
                  </dd>
                </dl>
                {worktreeInspection.members &&
                  worktreeInspection.members.length > 0 && (
                    <div
                      className="card"
                      style={{ margin: "6px 0", padding: "8px 10px" }}
                    >
                      <div
                        className="ct"
                        style={{ margin: "0 0 6px", fontSize: 11.5 }}
                      >
                        Coordinated bundle repositories (
                        {worktreeInspection.members.length})
                      </div>
                      {worktreeInspection.members.map((m) => (
                        <div
                          key={m.memberId}
                          className="actions-inline"
                          style={{
                            justifyContent: "space-between",
                            fontSize: 11.5,
                            padding: "2px 0",
                          }}
                        >
                          <span className="mono">{m.memberDirName}</span>
                          <span className="muted">
                            {m.dirtyCount} dirty · {m.untrackedCount} untracked
                            · {m.unmergedCommitCount} unmerged
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                {worktreeInspection.looseBundleFiles &&
                  worktreeInspection.looseBundleFiles.length > 0 && (
                    <div
                      className="card recovery-card"
                      style={{ margin: "6px 0", padding: "8px 10px" }}
                    >
                      <div className="muted" style={{ fontSize: 11.5 }}>
                        Loose files in bundle root:{" "}
                        <span className="mono">
                          {worktreeInspection.looseBundleFiles.join(", ")}
                        </span>
                      </div>
                    </div>
                  )}
                {worktreeInspection.warnings.length > 0 && (
                  <div
                    className="card recovery-card"
                    style={{ margin: "6px 0", padding: "10px 12px" }}
                  >
                    {worktreeInspection.warnings.map((w, i) => (
                      <div key={i} className="muted">
                        {w}
                      </div>
                    ))}
                  </div>
                )}
                {!worktreeInspection.safeToRemove && (
                  <label className="toggle-row">
                    <input
                      type="checkbox"
                      checked={forceRemoveConfirmed}
                      onChange={(e) =>
                        setForceRemoveConfirmed(e.target.checked)
                      }
                    />
                    <span>
                      Force remove worktree and discard dirty/unmerged changes
                    </span>
                  </label>
                )}
              </div>
            ) : null}
            {worktreeError && (
              <div
                className="muted"
                style={{ color: "var(--danger)", marginTop: 8 }}
              >
                {worktreeError}
              </div>
            )}
            <div className="acts" style={{ marginTop: 12 }}>
              <button
                type="button"
                className="btn"
                disabled={worktreeLoading}
                onClick={resetWorktreeModalState}
              >
                Keep worktree
              </button>
              {worktreeInspection?.owned && inspectionMatchesActiveTarget && (
                <button
                  type="button"
                  className="btn danger"
                  disabled={
                    worktreeLoading ||
                    !inspectionMatchesActiveTarget ||
                    (!worktreeInspection.safeToRemove && !forceRemoveConfirmed)
                  }
                  onClick={() => void handleRemoveWorktree()}
                >
                  {worktreeLoading ? "Removing..." : "Remove worktree"}
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
