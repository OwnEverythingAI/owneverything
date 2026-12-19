import { useEffect, useRef, useState } from "react";
import type { ThreadSearchHit, WorkspaceSummary } from "../types.ts";
import { CockpitIcon } from "./Rail.tsx";

export interface SearchPaletteProps {
  readonly open: boolean;
  readonly query: string;
  readonly results: readonly ThreadSearchHit[];
  readonly searching: boolean;
  readonly error?: string | null;
  readonly activeWorkspaceName?: string | null;
  readonly workspacesById: Readonly<Record<string, WorkspaceSummary>>;
  readonly onSearch: (query: string) => void;
  readonly onSelectHit: (hit: ThreadSearchHit) => void;
  readonly onClose: () => void;
}

const MATCH_KIND_LABEL: Record<ThreadSearchHit["matchKind"], string> = {
  title: "Title",
  message: "Message",
  record: "Record",
};

export function SearchPalette({
  open,
  query,
  results,
  searching,
  error,
  activeWorkspaceName,
  workspacesById,
  onSearch,
  onSelectHit,
  onClose,
}: SearchPaletteProps) {
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setSelectedIndex(0);
    const id = requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    return () => cancelAnimationFrame(id);
  }, [open]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [results]);

  if (!open) return null;

  function handleKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (results.length === 0) return;
      setSelectedIndex((prev) => (prev + 1) % results.length);
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      if (results.length === 0) return;
      setSelectedIndex((prev) => (prev - 1 + results.length) % results.length);
      return;
    }
    if (e.key === "Enter") {
      const hit = results[selectedIndex] ?? results[0];
      if (!hit) return;
      e.preventDefault();
      onSelectHit(hit);
    }
  }

  return (
    <div
      className="modal-backdrop search-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Search threads"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="search-palette">
        <div className="search-input-row">
          <span className="search-icon" aria-hidden="true">
            <CockpitIcon name="search" size={15} />
          </span>
          <input
            ref={inputRef}
            type="search"
            className="search-input"
            placeholder={
              activeWorkspaceName
                ? `Search threads in ${activeWorkspaceName}...`
                : "Search threads, messages, and linked records..."
            }
            aria-label="Search threads"
            value={query}
            onChange={(e) => onSearch(e.target.value)}
            onKeyDown={handleKeyDown}
          />
          {searching && <span className="spin" aria-label="Searching" />}
          <button
            type="button"
            className="search-esc"
            onClick={onClose}
            aria-label="Close search"
          >
            Esc
          </button>
        </div>

        <div className="search-results" role="listbox" aria-label="Search results">
          {error ? (
            <div className="search-empty" style={{ color: "var(--danger)" }}>
              {error}
            </div>
          ) : !query.trim() ? (
            <div className="search-empty">
              {activeWorkspaceName
                ? `Type to search threads, messages, and linked records in ${activeWorkspaceName}.`
                : "Type to search thread titles, conversation history, and linked records."}
            </div>
          ) : results.length === 0 && !searching ? (
            <div className="search-empty">
              {activeWorkspaceName
                ? `No matching threads in ${activeWorkspaceName}`
                : "No matching threads"}
            </div>
          ) : (
            results.map((hit, idx) => {
              const wsName =
                hit.thread.workspaceConnectionId === "local"
                  ? "Local Mode"
                  : (workspacesById[hit.thread.workspaceConnectionId]?.name ??
                    hit.thread.workspaceConnectionId);
              const active = idx === selectedIndex;
              return (
                <button
                  key={`${hit.thread.id}:${hit.matchKind}:${idx}`}
                  type="button"
                  role="option"
                  aria-selected={active}
                  className={`search-hit ${active ? "on" : ""}`}
                  onMouseEnter={() => setSelectedIndex(idx)}
                  onClick={() => onSelectHit(hit)}
                >
                  <div className="search-hit-top">
                    <span className="search-hit-title">{hit.thread.title}</span>
                    <span className="badge">{MATCH_KIND_LABEL[hit.matchKind]}</span>
                    <span className="muted" style={{ fontSize: 11 }}>
                      {wsName}
                    </span>
                  </div>
                  {hit.snippet && (
                    <div className="search-hit-snippet">{hit.snippet}</div>
                  )}
                </button>
              );
            })
          )}
        </div>

        <div className="search-foot">
          <span>↑↓ Navigate</span>
          <span>↵ Open</span>
          <span>Esc Close</span>
        </div>
      </div>
    </div>
  );
}
