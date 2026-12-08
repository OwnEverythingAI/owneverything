import { Brain } from "@phosphor-icons/react/Brain";
import { useEffect, useRef, useState } from "react";
import {
  ListMemoryEntriesResult,
  MemoryEntry,
  MemoryEntryKind,
  MemoryScopeKind,
  SearchMemoryEntriesResult,
  type MemoryEntrySearchHit,
} from "@owneverything/contracts";
import type {
  ActionClient,
  ConfirmAction,
  ModulePageProps,
  RecordNavigation,
} from "@owneverything/core/web";
import { MemoryInterviewDialog } from "./memory-interview.tsx";

const KIND_LABELS: Record<MemoryEntry["kind"], string> = {
  fact: "Fact",
  decision: "Decision",
  playbook: "Playbook",
  learning: "Learning",
};

const SCOPE_LABELS: Record<MemoryEntry["scopeKind"], string> = {
  workspace: "Workspace",
  customer: "Customer",
  project: "Project",
};

const SOURCE_LABELS: Record<MemoryEntry["sourceKind"], string> = {
  manual: "Manual",
  agent: "Agent",
  slack_thread: "Slack thread",
  external: "External",
};

function parseTagsInput(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(",")) {
    const clean = part.trim().toLowerCase();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

export function KnowledgePanel({
  actions,
  records,
  confirm,
  Dialog = "dialog",
}: {
  actions: ActionClient;
  records?: RecordNavigation | undefined;
  confirm?: ConfirmAction | undefined;
  Dialog?: ModulePageProps["Dialog"];
}) {
  const [searchInput, setSearchInput] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [kindFilter, setKindFilter] = useState<"" | MemoryEntry["kind"]>("");
  const [scopeFilter, setScopeFilter] = useState<
    "" | MemoryEntry["scopeKind"]
  >("");
  const [scopeIdFilter, setScopeIdFilter] = useState("");
  const [tagFilter, setTagFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState<
    "active" | "archived" | "all"
  >("active");

  const [entries, setEntries] = useState<
    Array<MemoryEntry | MemoryEntrySearchHit>
  >([]);
  const [after, setAfter] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);

  // Create dialog state
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [interviewOpen, setInterviewOpen] = useState(false);
  const [interviewNotice, setInterviewNotice] = useState("");
  const [createTitle, setCreateTitle] = useState("");
  const [createKind, setCreateKind] = useState<MemoryEntry["kind"]>("fact");
  const [createScopeKind, setCreateScopeKind] =
    useState<MemoryEntry["scopeKind"]>("workspace");
  const [createScopeId, setCreateScopeId] = useState("");
  const [createScopeLabel, setCreateScopeLabel] = useState("");
  const [createTags, setCreateTags] = useState("");
  const [createSourceRef, setCreateSourceRef] = useState("");
  const [createBody, setCreateBody] = useState("");
  const [createError, setCreateError] = useState("");
  const createKeyRef = useRef<{ fingerprint: string; key: string } | null>(
    null,
  );
  const rowMutationKey = useRef<{ fingerprint: string; key: string } | null>(
    null,
  );

  const epoch = useRef(0);
  const canWrite = actions.permissions.includes("memory:write");

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(searchInput), 180);
    return () => clearTimeout(timer);
  }, [searchInput]);

  useEffect(() => {
    if (createOpen) {
      dialogRef.current?.showModal();
    } else {
      dialogRef.current?.close();
    }
  }, [createOpen]);

  const hasFilters = Boolean(
    searchInput.trim() ||
      kindFilter ||
      scopeFilter ||
      scopeIdFilter.trim() ||
      tagFilter.trim() ||
      statusFilter !== "active",
  );

  function buildQueryPayload(cursor?: string) {
    const query = debouncedQuery.trim();
    const payload: Record<string, unknown> = {
      status: statusFilter,
      limit: 20,
    };
    if (query) payload.query = query;
    if (kindFilter) payload.kind = kindFilter;
    if (scopeFilter) payload.scopeKind = scopeFilter;
    if (scopeIdFilter.trim()) payload.scopeId = scopeIdFilter.trim();
    if (tagFilter.trim()) payload.tag = tagFilter.trim().toLowerCase();
    if (cursor) payload.after = cursor;
    return { isSearch: Boolean(query), payload };
  }

  useEffect(() => {
    const current = ++epoch.current;
    setLoading(true);
    setError("");
    const { isSearch, payload } = buildQueryPayload();
    void actions
      .execute(isSearch ? "memory.entry.search" : "memory.entry.list", payload)
      .then((raw) => {
        if (current !== epoch.current) return;
        const page = isSearch
          ? SearchMemoryEntriesResult.parse(raw)
          : ListMemoryEntriesResult.parse(raw);
        setEntries(page.rows);
        setAfter(page.nextAfter);
      })
      .catch((cause) => {
        if (current === epoch.current) {
          setError(cause instanceof Error ? cause.message : String(cause));
        }
      })
      .finally(() => {
        if (current === epoch.current) setLoading(false);
      });
    return () => {
      epoch.current++;
    };
  }, [
    actions,
    debouncedQuery,
    kindFilter,
    scopeFilter,
    scopeIdFilter,
    tagFilter,
    statusFilter,
    revision,
    records?.revision,
  ]);

  async function loadMore() {
    if (!after || loading) return;
    const current = epoch.current;
    setLoading(true);
    try {
      const { isSearch, payload } = buildQueryPayload(after);
      const raw = await actions.execute(
        isSearch ? "memory.entry.search" : "memory.entry.list",
        payload,
      );
      if (current !== epoch.current) return;
      const page = isSearch
        ? SearchMemoryEntriesResult.parse(raw)
        : ListMemoryEntriesResult.parse(raw);
      setEntries((prev) => [
        ...prev,
        ...page.rows.filter((r) => !prev.some((old) => old.id === r.id)),
      ]);
      setAfter(page.nextAfter);
    } catch (cause) {
      if (current === epoch.current) {
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      if (current === epoch.current) setLoading(false);
    }
  }

  async function toggleArchive(entry: MemoryEntry, archived: boolean) {
    if (busy) return;
    if (archived) {
      const req = {
        title: "Archive knowledge entry",
        message: `Archive "${entry.title}"?`,
        confirmLabel: "Archive",
      };
      const ok = confirm ? await confirm(req) : window.confirm(req.message);
      if (!ok) return;
    }
    const input = {
      id: entry.id,
      expectedVersion: entry.version,
      archived,
    };
    const fingerprint = JSON.stringify(input);
    if (rowMutationKey.current?.fingerprint !== fingerprint) {
      rowMutationKey.current = { fingerprint, key: crypto.randomUUID() };
    }
    setBusy(true);
    setError("");
    try {
      await actions.execute("memory.entry.archive", input, rowMutationKey.current.key);
      rowMutationKey.current = null;
      setRevision((v) => v + 1);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="memory-knowledge">
      <div className="module-toolbar memory-knowledge-toolbar">
        <label className="memory-search-label">
          Search memory
          <input
            type="search"
            aria-label="Search memory"
            placeholder="Search facts, decisions, playbooks, learnings…"
            maxLength={300}
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                setDebouncedQuery(searchInput);
              }
            }}
          />
        </label>
        <button
          className="quiet"
          type="button"
          disabled={loading}
          onClick={() => setRevision((v) => v + 1)}
        >
          Refresh
        </button>
        {canWrite && (
          <>
            <button
              type="button"
              onClick={() => {
                setInterviewNotice("");
                setInterviewOpen(true);
              }}
            >
              Interview me
            </button>
            <button
              type="button"
              className="primary"
              onClick={() => {
                setCreateError("");
                setCreateOpen(true);
              }}
            >
              New knowledge entry
            </button>
          </>
        )}
      </div>

      <div className="notification-filters memory-filters">
        <div className="memory-filter-field">
          <label htmlFor="memory-filter-kind">Kind</label>
          <select
            id="memory-filter-kind"
            value={kindFilter}
            onChange={(e) =>
              setKindFilter(
                e.target.value ? MemoryEntryKind.parse(e.target.value) : "",
              )
            }
          >
            <option value="">All kinds</option>
            <option value="fact">Fact</option>
            <option value="decision">Decision</option>
            <option value="playbook">Playbook</option>
            <option value="learning">Learning</option>
          </select>
        </div>
        <div className="memory-filter-field">
          <label htmlFor="memory-filter-scope">Scope</label>
          <select
            id="memory-filter-scope"
            value={scopeFilter}
            onChange={(e) =>
              setScopeFilter(
                e.target.value ? MemoryScopeKind.parse(e.target.value) : "",
              )
            }
          >
            <option value="">All scopes</option>
            <option value="workspace">Workspace</option>
            <option value="customer">Customer</option>
            <option value="project">Project</option>
          </select>
        </div>
        <label>
          Scope ID
          <input
            aria-label="Scope ID"
            placeholder="Filter by scope ID"
            value={scopeIdFilter}
            onChange={(e) => setScopeIdFilter(e.target.value)}
          />
        </label>
        <label>
          Tag
          <input
            aria-label="Tag"
            placeholder="Filter by tag"
            value={tagFilter}
            onChange={(e) => setTagFilter(e.target.value)}
          />
        </label>
        <div className="memory-filter-field">
          <label htmlFor="memory-filter-status">Status</label>
          <select
            id="memory-filter-status"
            value={statusFilter}
            onChange={(e) =>
              setStatusFilter(
                e.target.value as "active" | "archived" | "all",
              )
            }
          >
            <option value="active">Active</option>
            <option value="archived">Archived</option>
            <option value="all">All</option>
          </select>
        </div>
        {hasFilters && (
          <button
            type="button"
            onClick={() => {
              setSearchInput("");
              setDebouncedQuery("");
              setKindFilter("");
              setScopeFilter("");
              setScopeIdFilter("");
              setTagFilter("");
              setStatusFilter("active");
            }}
          >
            Clear filters
          </button>
        )}
      </div>

      {error && <p role="alert">{error}</p>}
      {interviewNotice && (
        <p role="status" className="record-caption">
          {interviewNotice}
        </p>
      )}
      {loading && (
        <p role="status" className="module-status">
          Loading business memory…
        </p>
      )}

      {entries.length > 0 ? (
        <ul className="memory-entry-list" aria-label="Knowledge entries">
          {entries.map((entry) => (
            <li
              key={entry.id}
              className={`memory-entry-card${
                entry.status === "archived" ? " archived" : ""
              }`}
            >
              <div className="memory-entry-card-head">
                <button
                  type="button"
                  className="record-link memory-entry-title"
                  disabled={!records}
                  onClick={() =>
                    records?.open({
                      module: "memory",
                      type: "entry",
                      id: entry.id,
                    })
                  }
                >
                  {entry.title}
                </button>
                <div className="memory-entry-badges">
                  <span className={`memory-badge memory-kind-${entry.kind}`}>
                    {KIND_LABELS[entry.kind]}
                  </span>
                  <span
                    className={`memory-badge memory-scope-${entry.scopeKind}`}
                  >
                    {SCOPE_LABELS[entry.scopeKind]}
                    {entry.scopeLabel || entry.scopeId
                      ? `: ${entry.scopeLabel ?? entry.scopeId}`
                      : ""}
                  </span>
                  <span
                    className={`memory-badge ${
                      entry.status === "archived"
                        ? "memory-badge-archived"
                        : "memory-badge-active"
                    }`}
                  >
                    {entry.status === "archived" ? "Archived" : "Active"}
                  </span>
                </div>
              </div>

              <p className="memory-entry-excerpt">{entry.body}</p>

              {entry.tags.length > 0 && (
                <div className="memory-tags">
                  {entry.tags.map((tag) => (
                    <button
                      key={tag}
                      type="button"
                      className={`memory-tag${
                        tagFilter.trim().toLowerCase() === tag ? " active" : ""
                      }`}
                      onClick={() =>
                        setTagFilter((prev) =>
                          prev.trim().toLowerCase() === tag ? "" : tag,
                        )
                      }
                    >
                      #{tag}
                    </button>
                  ))}
                </div>
              )}

              <div className="memory-entry-card-foot">
                <span className="record-caption">
                  {SOURCE_LABELS[entry.sourceKind]} ·{" "}
                  {entry.updatedByName ?? entry.updatedById} ({entry.updatedByKind}) ·
                  v{entry.version} · Updated{" "}
                  {new Date(entry.updatedAt).toLocaleDateString()}
                </span>
                <div className="memory-entry-row-actions">
                  <button
                    type="button"
                    disabled={!records}
                    onClick={() =>
                      records?.open({
                        module: "memory",
                        type: "entry",
                        id: entry.id,
                      })
                    }
                  >
                    Inspect & history
                  </button>
                  {canWrite &&
                    (entry.status === "active" ? (
                      <button
                        className="danger"
                        type="button"
                        disabled={busy}
                        onClick={() => void toggleArchive(entry, true)}
                      >
                        Archive
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void toggleArchive(entry, false)}
                      >
                        Restore
                      </button>
                    ))}
                </div>
              </div>
            </li>
          ))}
        </ul>
      ) : (
        !loading && (
          <div className="empty-state">
            <Brain size={20} aria-hidden />
            <h3>
              {hasFilters
                ? "No knowledge entries match your current search or filters."
                : "No knowledge entries yet."}
            </h3>
            <p>
              {hasFilters
                ? "Reset the filters to see every active entry."
                : "Capture a fact, decision, playbook, or learning so people and agents share the same context."}
            </p>
            {hasFilters ? (
              <p>
                <button
                  type="button"
                  onClick={() => {
                    setSearchInput("");
                    setDebouncedQuery("");
                    setKindFilter("");
                    setScopeFilter("");
                    setScopeIdFilter("");
                    setTagFilter("");
                    setStatusFilter("active");
                  }}
                >
                  Reset search &amp; filters
                </button>
              </p>
            ) : (
              canWrite && (
                <div className="empty-state-actions">
                  <button
                    type="button"
                    className="primary"
                    onClick={() => {
                      setInterviewNotice("");
                      setInterviewOpen(true);
                    }}
                  >
                    Interview me
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setCreateError("");
                      setCreateOpen(true);
                    }}
                  >
                    Create first entry
                  </button>
                </div>
              )
            )}
          </div>
        )
      )}

      {after && (
        <div className="module-section-footer">
          <button type="button" disabled={loading} onClick={() => void loadMore()}>
            Load more entries
          </button>
        </div>
      )}

      <MemoryInterviewDialog
        open={interviewOpen}
        actions={actions}
        Dialog={Dialog}
        onClose={() => setInterviewOpen(false)}
        onSaved={(createdCount) => {
          setInterviewOpen(false);
          setInterviewNotice(
            `Saved ${createdCount} business memory ${createdCount === 1 ? "entry" : "entries"} from your interview.`,
          );
          setRevision((v) => v + 1);
        }}
      />

      {createOpen && (
        <Dialog
          ref={dialogRef}
          aria-label="New knowledge entry"
          aria-busy={busy}
          onCancel={(e) => {
            e.preventDefault();
            if (!busy) setCreateOpen(false);
          }}
        >
          <form
            className="record-edit-form"
            onSubmit={async (e) => {
              e.preventDefault();
              if (busy) return;
              const input = {
                kind: createKind,
                title: createTitle.trim(),
                body: createBody.trim(),
                scopeKind: createScopeKind,
                ...(createScopeKind !== "workspace" && createScopeId.trim()
                  ? { scopeId: createScopeId.trim() }
                  : {}),
                ...(createScopeLabel.trim()
                  ? { scopeLabel: createScopeLabel.trim() }
                  : {}),
                tags: parseTagsInput(createTags),
                sourceKind: "manual" as const,
                ...(createSourceRef.trim()
                  ? { sourceRef: createSourceRef.trim() }
                  : {}),
              };
              const fingerprint = JSON.stringify(input);
              if (createKeyRef.current?.fingerprint !== fingerprint) {
                createKeyRef.current = {
                  fingerprint,
                  key: crypto.randomUUID(),
                };
              }
              setBusy(true);
              setCreateError("");
              try {
                await actions.execute(
                  "memory.entry.create",
                  input,
                  createKeyRef.current.key,
                );
                createKeyRef.current = null;
                setCreateTitle("");
                setCreateKind("fact");
                setCreateScopeKind("workspace");
                setCreateScopeId("");
                setCreateScopeLabel("");
                setCreateTags("");
                setCreateSourceRef("");
                setCreateBody("");
                setCreateOpen(false);
                setRevision((v) => v + 1);
              } catch (cause) {
                setCreateError(
                  cause instanceof Error ? cause.message : String(cause),
                );
              } finally {
                setBusy(false);
              }
            }}
          >
            <h2>New knowledge entry</h2>
            <p className="record-caption">
              Record structured company knowledge readable and updatable by
              workspace members and authorized agents.
            </p>
            <fieldset className="record-fields" disabled={busy}>
              <label>
                Title
                <input
                  required
                  maxLength={200}
                  value={createTitle}
                  onChange={(e) => setCreateTitle(e.target.value)}
                  placeholder="e.g. Harbor Logistics SSO requirement"
                />
              </label>
              <div className="record-field-pair">
                <div className="memory-form-field">
                  <label htmlFor="memory-create-kind">Kind</label>
                  <select
                    id="memory-create-kind"
                    value={createKind}
                    onChange={(e) =>
                      setCreateKind(MemoryEntryKind.parse(e.target.value))
                    }
                  >
                    <option value="fact">Fact</option>
                    <option value="decision">Decision</option>
                    <option value="playbook">Playbook</option>
                    <option value="learning">Learning</option>
                  </select>
                </div>
                <div className="memory-form-field">
                  <label htmlFor="memory-create-scope">Scope</label>
                  <select
                    id="memory-create-scope"
                    value={createScopeKind}
                    onChange={(e) => {
                      const next = MemoryScopeKind.parse(e.target.value);
                      setCreateScopeKind(next);
                      if (next === "workspace") setCreateScopeId("");
                    }}
                  >
                    <option value="workspace">Workspace</option>
                    <option value="customer">Customer</option>
                    <option value="project">Project</option>
                  </select>
                </div>
              </div>
              {createScopeKind !== "workspace" && (
                <div className="record-field-pair">
                  <label>
                    Scope ID (optional)
                    <input
                      maxLength={200}
                      value={createScopeId}
                      onChange={(e) => setCreateScopeId(e.target.value)}
                      placeholder="Customer or project ID"
                    />
                  </label>
                  <label>
                    Scope label (optional)
                    <input
                      maxLength={200}
                      value={createScopeLabel}
                      onChange={(e) => setCreateScopeLabel(e.target.value)}
                      placeholder="e.g. Harbor Logistics"
                    />
                  </label>
                </div>
              )}
              {createScopeKind === "workspace" && (
                <label>
                  Scope label (optional)
                  <input
                    maxLength={200}
                    value={createScopeLabel}
                    onChange={(e) => setCreateScopeLabel(e.target.value)}
                    placeholder="e.g. Security, Onboarding"
                  />
                </label>
              )}
              <div className="record-field-pair">
                <label>
                  Tags (comma-separated)
                  <input
                    value={createTags}
                    onChange={(e) => setCreateTags(e.target.value)}
                    placeholder="onboarding, auth, billing"
                  />
                </label>
                <label>
                  Source reference (optional)
                  <input
                    maxLength={500}
                    value={createSourceRef}
                    onChange={(e) => setCreateSourceRef(e.target.value)}
                    placeholder="https://... or ticket reference"
                  />
                </label>
              </div>
              <div className="memory-form-field">
                <label htmlFor="memory-create-body">Content</label>
                <textarea
                  id="memory-create-body"
                  required
                  rows={6}
                  maxLength={20000}
                  value={createBody}
                  onChange={(e) => setCreateBody(e.target.value)}
                  placeholder="Write the verified fact, decision rationale, playbook steps, or learning..."
                />
              </div>
            </fieldset>
            {createError && <p role="alert">{createError}</p>}
            <div className="record-form-actions">
              <button
                className="quiet"
                type="button"
                disabled={busy}
                onClick={() => setCreateOpen(false)}
              >
                Cancel
              </button>
              <button type="submit" className="primary" disabled={busy}>
                Save knowledge entry
              </button>
            </div>
          </form>
        </Dialog>
      )}
    </div>
  );
}
