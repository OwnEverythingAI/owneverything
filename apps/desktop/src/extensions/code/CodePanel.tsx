import { useEffect, useMemo, useRef, useState } from "react";
import { CockpitIcon } from "../../components/Rail.tsx";
import {
  hasCodePanelCapability,
  type DiffFileEntry,
  type DiffHunkEntry,
  type DiffLineEntry,
  type GitDiffResult,
  type GitStatusFile,
  type GitStatusResult,
  type ThreadSummary,
  type WorktreeInspection,
} from "../../types.ts";

export interface CodePanelProps {
  readonly thread: ThreadSummary;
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

/**
 * Isolated opt-in code extension panel (`ADR 0092`).
 * Strictly hidden unless `hasCodePanelCapability(thread)` holds.
 */
export function CodePanel({
  thread,
  gitStatus = null,
  gitDiff = null,
  busy = false,
  error = null,
  onRefresh,
  onStageFile,
  onUnstageFile,
  onRevertFile,
  onInspectWorktree,
  onRemoveWorktree,
}: CodePanelProps) {
  const [openFileIdx, setOpenFileIdx] = useState<number>(0);
  const [revertTarget, setRevertTarget] = useState<MergedCodeFileEntry | null>(
    null,
  );
  const [revertBusy, setRevertBusy] = useState(false);
  const [worktreeModalOpen, setWorktreeModalOpen] = useState(false);
  const [worktreeInspection, setWorktreeInspection] =
    useState<WorktreeInspection | null>(null);
  const [worktreeLoading, setWorktreeLoading] = useState(false);
  const [worktreeError, setWorktreeError] = useState<string | null>(null);
  const [forceRemoveConfirmed, setForceRemoveConfirmed] = useState(false);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;

  const eligible = hasCodePanelCapability(thread);
  const worktreeRemovedAt =
    typeof thread.environmentConfig["worktreeRemovedAt"] === "string"
      ? thread.environmentConfig["worktreeRemovedAt"]
      : null;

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
    thread.id,
    thread.status,
    thread.lastSeq,
  ]);

  const files = useMemo(
    () => (eligible ? mergeGitFiles(thread, gitStatus, gitDiff) : []),
    [eligible, thread, gitStatus, gitDiff],
  );

  if (!eligible) {
    return null;
  }

  const branch =
    gitStatus?.branch ??
    gitDiff?.branch ??
    (typeof thread.environmentConfig["branchName"] === "string"
      ? thread.environmentConfig["branchName"]
      : typeof thread.environmentConfig["branch"] === "string"
        ? thread.environmentConfig["branch"]
        : null);
  const shortSha = gitStatus?.headSha ? gitStatus.headSha.slice(0, 7) : null;
  const totalAdditions = files.reduce((acc, f) => acc + f.additions, 0);
  const totalDeletions = files.reduce((acc, f) => acc + f.deletions, 0);

  async function openWorktreeModal() {
    if (!onInspectWorktree) return;
    setWorktreeModalOpen(true);
    setWorktreeLoading(true);
    setWorktreeError(null);
    setForceRemoveConfirmed(false);
    try {
      const inspected = await onInspectWorktree();
      setWorktreeInspection(inspected);
    } catch (err) {
      setWorktreeError(
        err instanceof Error ? err.message : "Failed to inspect worktree",
      );
    } finally {
      setWorktreeLoading(false);
    }
  }

  async function handleConfirmRevert() {
    if (!revertTarget || !onRevertFile) return;
    setRevertBusy(true);
    try {
      const needsIncludeUntracked =
        revertTarget.untracked || revertTarget.isBrandNewStaged;
      await onRevertFile(revertTarget.path, needsIncludeUntracked);
      setRevertTarget(null);
    } finally {
      setRevertBusy(false);
    }
  }

  async function handleRemoveWorktree() {
    if (!onRemoveWorktree || !worktreeInspection) return;
    const requiresForce = !worktreeInspection.safeToRemove;
    if (requiresForce && !forceRemoveConfirmed) return;
    setWorktreeLoading(true);
    setWorktreeError(null);
    try {
      await onRemoveWorktree(requiresForce);
      setWorktreeModalOpen(false);
    } catch (err) {
      setWorktreeError(
        err instanceof Error ? err.message : "Failed to remove worktree",
      );
    } finally {
      setWorktreeLoading(false);
    }
  }

  return (
    <div className="cc" data-extension="code-panel">
      <h4>
        Changes
        {files.length > 0 && <span className="n">{files.length}</span>}
        <span className="sp" />
        {files.length > 0 && (
          <span className="pm">
            <span className="pl">+{totalAdditions}</span>{" "}
            <span className="mi">&minus;{totalDeletions}</span>
          </span>
        )}
        {onRefresh && !worktreeRemovedAt && (
          <button
            type="button"
            className="btn small"
            disabled={busy}
            title="Refresh git status and diff"
            onClick={onRefresh}
          >
            {busy ? "..." : "Refresh"}
          </button>
        )}
      </h4>

      <div className="wt">
        <CockpitIcon name="branch" size={12} />
        <span className="mono" style={{ fontSize: "11.5px" }}>
          {branch ?? thread.environmentKind}
        </span>
        <span className="badge">
          {thread.environmentKind === "git-worktree" ? "worktree" : "repo"}
        </span>
        {shortSha && (
          <span className="mono muted" style={{ fontSize: "11px" }}>
            {shortSha}
          </span>
        )}
        <span className="sp" />
        {thread.environmentKind === "git-worktree" &&
          onInspectWorktree &&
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

      {worktreeRemovedAt && (
        <div className="cr flat" style={{ color: "var(--warn)" }}>
          Worktree removed ({new Date(worktreeRemovedAt).toLocaleString()}).
          Switch environment or create a new thread.
        </div>
      )}

      {error && (
        <div className="cr flat" style={{ color: "var(--danger)" }}>
          {error}
        </div>
      )}

      {(gitStatus?.truncated || gitDiff?.truncated) && (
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
                  {(onStageFile || onUnstageFile || onRevertFile) && (
                    <div className="code-file-acts">
                      {onStageFile && (file.unstaged || file.untracked) && (
                        <button
                          type="button"
                          className="btn small"
                          disabled={busy}
                          onClick={() => void onStageFile(file.path)}
                        >
                          Stage
                        </button>
                      )}
                      {onUnstageFile && file.staged && (
                        <button
                          type="button"
                          className="btn small"
                          disabled={busy}
                          onClick={() => void onUnstageFile(file.path)}
                        >
                          Unstage
                        </button>
                      )}
                      {onRevertFile && (
                        <button
                          type="button"
                          className="btn small danger"
                          disabled={busy}
                          onClick={() => setRevertTarget(file)}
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
              {revertTarget.untracked || revertTarget.isBrandNewStaged ? (
                <>
                  This will delete new file{" "}
                  <code className="mono">{revertTarget.path}</code> from disk.
                  This cannot be undone.
                </>
              ) : (
                <>
                  This will discard uncommitted changes to{" "}
                  <code className="mono">{revertTarget.path}</code> and restore
                  it to <code className="mono">HEAD</code>.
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
                onClick={() => setWorktreeModalOpen(false)}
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
                  <dt>Path</dt>
                  <dd className="mono">{worktreeInspection.worktreePath ?? "—"}</dd>
                  <dt>Status</dt>
                  <dd>
                    {worktreeInspection.dirtyCount} dirty ·{" "}
                    {worktreeInspection.untrackedCount} untracked ·{" "}
                    {worktreeInspection.unmergedCommitCount} unmerged commit(s)
                  </dd>
                </dl>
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
                onClick={() => setWorktreeModalOpen(false)}
              >
                Keep worktree
              </button>
              {worktreeInspection?.owned && (
                <button
                  type="button"
                  className="btn danger"
                  disabled={
                    worktreeLoading ||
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
