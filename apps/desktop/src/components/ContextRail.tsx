import { CodePanel } from "../extensions/code/CodePanel.tsx";
import {
  hasCodePanelCapability,
  type GitDiffResult,
  type GitStatusResult,
  type ThreadInteraction,
  type ThreadRecord,
  type ThreadSummary,
  type WorktreeInspection,
} from "../types.ts";

export interface ContextRailProps {
  readonly open: boolean;
  readonly thread: ThreadSummary | null;
  readonly records: readonly ThreadRecord[];
  readonly interactions: readonly ThreadInteraction[];
  readonly gitStatus?: GitStatusResult | null;
  readonly gitDiff?: GitDiffResult | null;
  readonly gitBusy?: boolean;
  readonly gitError?: string | null;
  readonly onOpenRecord: (record: ThreadRecord) => void;
  readonly onRefreshGit?: () => void;
  readonly onStageFile?: (filePath: string) => Promise<void>;
  readonly onUnstageFile?: (filePath: string) => Promise<void>;
  readonly onRevertFile?: (
    filePath: string,
    includeUntracked?: boolean,
  ) => Promise<void>;
  readonly onInspectWorktree?: () => Promise<WorktreeInspection>;
  readonly onRemoveWorktree?: (force?: boolean) => Promise<void>;
}

export function ContextRail({
  open,
  thread,
  records,
  interactions,
  gitStatus = null,
  gitDiff = null,
  gitBusy = false,
  gitError = null,
  onOpenRecord,
  onRefreshGit,
  onStageFile,
  onUnstageFile,
  onRevertFile,
  onInspectWorktree,
  onRemoveWorktree,
}: ContextRailProps) {
  if (!open || !thread) {
    return null;
  }

  const pending = interactions.filter((ix) => ix.status === "pending");
  const showCodePanel = hasCodePanelCapability(thread);

  return (
    <aside className="ctx" aria-label="Thread context">
      {showCodePanel && (
        <CodePanel
          thread={thread}
          gitStatus={gitStatus}
          gitDiff={gitDiff}
          busy={gitBusy}
          error={gitError}
          {...(onRefreshGit ? { onRefresh: onRefreshGit } : {})}
          {...(onStageFile ? { onStageFile } : {})}
          {...(onUnstageFile ? { onUnstageFile } : {})}
          {...(onRevertFile ? { onRevertFile } : {})}
          {...(onInspectWorktree ? { onInspectWorktree } : {})}
          {...(onRemoveWorktree ? { onRemoveWorktree } : {})}
        />
      )}

      {records.length > 0 && (
        <div className="cc">
          <h4>
            Linked records <span className="n">{records.length}</span>
          </h4>
          {records.map((rec) => (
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
        </div>
      )}

      {pending.length > 0 && (
        <div className="cc">
          <h4>
            Waiting on you <span className="n">{pending.length}</span>
          </h4>
          {pending.map((ix) => (
            <div key={ix.id} className="cr flat">
              <span className="nm" title={ix.title}>
                {ix.title}
              </span>
            </div>
          ))}
        </div>
      )}

      {!showCodePanel && records.length === 0 && pending.length === 0 && (
        <div className="cc">
          <h4>Linked records</h4>
          <div className="cr flat" style={{ color: "var(--faint)" }}>
            None yet
          </div>
        </div>
      )}
    </aside>
  );
}
