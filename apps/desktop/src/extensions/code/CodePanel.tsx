import { useState } from "react";
import { CockpitIcon } from "../../components/Rail.tsx";
import {
  hasCodePanelCapability,
  type DiffFileEntry,
  type ThreadSummary,
} from "../../types.ts";

export interface CodePanelProps {
  readonly thread: ThreadSummary;
}

function parseDiffFiles(raw: unknown): DiffFileEntry[] {
  if (!Array.isArray(raw)) return [];
  const entries: DiffFileEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec["path"] !== "string") continue;
    const hunks = Array.isArray(rec["hunks"])
      ? rec["hunks"].filter((h): h is string => typeof h === "string")
      : [];
    const additions =
      typeof rec["additions"] === "number" ? rec["additions"] : 0;
    const deletions =
      typeof rec["deletions"] === "number" ? rec["deletions"] : 0;
    entries.push({
      path: rec["path"],
      additions,
      deletions,
      hunks,
    });
  }
  return entries;
}

/**
 * Isolated opt-in code extension panel (`ADR 0092`).
 * Never rendered unless the thread has both `code-execution` capability and an attached `git-worktree`.
 */
export function CodePanel({ thread }: CodePanelProps) {
  const [openFileIdx, setOpenFileIdx] = useState<number>(0);

  if (!hasCodePanelCapability(thread)) {
    return null;
  }

  const branch =
    typeof thread.environmentConfig["branch"] === "string"
      ? thread.environmentConfig["branch"]
      : null;
  const diffs = parseDiffFiles(thread.environmentConfig["diffs"]);
  const totalAdditions = diffs.reduce((acc, f) => acc + f.additions, 0);
  const totalDeletions = diffs.reduce((acc, f) => acc + f.deletions, 0);

  return (
    <div className="cc" data-extension="code-panel">
      <h4>
        Changes
        {diffs.length > 0 && <span className="n">{diffs.length}</span>}
        <span className="sp" />
        {diffs.length > 0 && (
          <span className="pm">
            <span className="pl">+{totalAdditions}</span>{" "}
            <span className="mi">&minus;{totalDeletions}</span>
          </span>
        )}
      </h4>
      <div className="wt">
        <CockpitIcon name="branch" size={12} />
        <span className="mono" style={{ fontSize: "11.5px" }}>
          {branch ?? thread.environmentKind}
        </span>
        <span style={{ flexBasis: "100%" }}>
          {thread.environmentKind === "git-worktree"
            ? "Isolated worktree, kept when archived"
            : "Code execution enabled"}
        </span>
      </div>

      {diffs.length === 0 ? (
        <div className="cr flat" style={{ color: "var(--faint)" }}>
          No file changes recorded yet
        </div>
      ) : (
        diffs.map((file, idx) => {
          const isOpen = idx === openFileIdx;
          return (
            <div key={file.path}>
              <button
                type="button"
                className={`cr f ${isOpen ? "on" : ""}`}
                title={file.path}
                aria-expanded={isOpen}
                onClick={() => setOpenFileIdx(isOpen ? -1 : idx)}
              >
                <span className="nm">
                  <bdi>{file.path}</bdi>
                </span>
                <span className="pl">+{file.additions}</span>
                {file.deletions > 0 && (
                  <span className="mi">&minus;{file.deletions}</span>
                )}
              </button>
              {isOpen && file.hunks.length > 0 && (
                <div className="diff">
                  <table>
                    <tbody>
                      {file.hunks.map((line, lineIdx) => {
                        const marker = line.charAt(0);
                        const cls =
                          marker === "@"
                            ? "hk"
                            : marker === "+"
                              ? "pa"
                              : marker === "-"
                                ? "pd"
                                : "";
                        if (marker === "@") {
                          return (
                            <tr key={lineIdx} className="hk">
                              <td colSpan={2}>{line}</td>
                            </tr>
                          );
                        }
                        return (
                          <tr key={lineIdx} className={cls}>
                            <td className="sg">
                              {marker === "+"
                                ? "+"
                                : marker === "-"
                                  ? "\u2212"
                                  : " "}
                            </td>
                            <td>
                              {marker === "+" || marker === "-" || marker === " "
                                ? line.slice(1)
                                : line}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          );
        })
      )}
    </div>
  );
}
