import { CodePanel } from "../extensions/code/CodePanel.tsx";
import {
  hasCodePanelCapability,
  type ThreadInteraction,
  type ThreadRecord,
  type ThreadSummary,
} from "../types.ts";

export interface ContextRailProps {
  readonly open: boolean;
  readonly thread: ThreadSummary | null;
  readonly records: readonly ThreadRecord[];
  readonly interactions: readonly ThreadInteraction[];
  readonly onOpenRecord: (record: ThreadRecord) => void;
}

export function ContextRail({
  open,
  thread,
  records,
  interactions,
  onOpenRecord,
}: ContextRailProps) {
  if (!open || !thread) {
    return null;
  }

  const pending = interactions.filter((ix) => ix.status === "pending");
  const showCodePanel = hasCodePanelCapability(thread);

  return (
    <aside className="ctx" aria-label="Thread context">
      {showCodePanel && <CodePanel thread={thread} />}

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
