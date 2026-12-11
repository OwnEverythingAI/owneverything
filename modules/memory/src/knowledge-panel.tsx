import { Archive } from "@phosphor-icons/react/Archive";
import { ArrowCounterClockwise } from "@phosphor-icons/react/ArrowCounterClockwise";
import { Brain } from "@phosphor-icons/react/Brain";
import { Hash } from "@phosphor-icons/react/Hash";
import { MagnifyingGlass } from "@phosphor-icons/react/MagnifyingGlass";
import { Plus } from "@phosphor-icons/react/Plus";
import { useEffect, useRef, useState } from "react";
import {
  ListMemoryEntriesResult,
  MemoryEntry,
  MemoryEntryKind,
  MemoryScopeKind,
  SearchMemoryEntriesResult,
  type MemoryEntrySearchHit,
} from "@owneverything/contracts";
import {
  errorText,
  formatDateTime,
  formatDay,
  type ActionClient,
  type ConfirmAction,
  type ModulePageProps,
  type RecordNavigation,
} from "@owneverything/core/web";
import { AskAi, Owen } from "@owneverything/ui";
import { addEntriesPrompt, entryExamples } from "./ask-ai.ts";
import { MemoryInterviewDialog } from "./memory-interview.tsx";
import {
  KIND_LABELS,
  KIND_TITLES,
  SCOPE_LABELS,
  parseTagsInput,
  scopeText,
} from "./web-shared.ts";

/** One knowledge view: every entry, or the entries of the kind chosen in the sidebar. */
export function KnowledgePanel({
  actions,
  kind,
  records,
  confirm,
  Dialog = "dialog",
}: {
  actions: ActionClient;
  kind: MemoryEntry["kind"] | null;
  records?: RecordNavigation | undefined;
  confirm?: ConfirmAction | undefined;
  Dialog?: ModulePageProps["Dialog"];
}) {
  const [searchInput, setSearchInput] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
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
  const [loading, setLoading] = useState(true);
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
  const activeTag = tagFilter.trim().toLowerCase();

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(searchInput), 180);
    return () => clearTimeout(timer);
  }, [searchInput]);

  // The dialog stays mounted so closing it returns focus to the button that opened it.
  useEffect(() => {
    const node = dialogRef.current;
    if (!node) return;
    if (createOpen) {
      if (!node.open) node.showModal();
    } else if (node.open) {
      node.close();
    }
  }, [createOpen]);

  const hasFilters = Boolean(
    searchInput.trim() ||
      scopeFilter ||
      scopeIdFilter.trim() ||
      activeTag ||
      statusFilter !== "active",
  );

  function clearFilters() {
    setSearchInput("");
    setDebouncedQuery("");
    setScopeFilter("");
    setScopeIdFilter("");
    setTagFilter("");
    setStatusFilter("active");
  }

  // A cancelled entry is discarded, so the dialog opens empty the next time.
  function closeCreate() {
    setCreateTitle("");
    setCreateKind("fact");
    setCreateScopeKind("workspace");
    setCreateScopeId("");
    setCreateScopeLabel("");
    setCreateTags("");
    setCreateSourceRef("");
    setCreateBody("");
    setCreateError("");
    setCreateOpen(false);
  }

  function openInterview() {
    setInterviewNotice("");
    setInterviewOpen(true);
  }

  function buildQueryPayload(cursor?: string) {
    const query = debouncedQuery.trim();
    const payload: Record<string, unknown> = {
      status: statusFilter,
      limit: 20,
    };
    if (query) payload.query = query;
    if (kind) payload.kind = kind;
    if (scopeFilter) payload.scopeKind = scopeFilter;
    if (scopeIdFilter.trim()) payload.scopeId = scopeIdFilter.trim();
    if (activeTag) payload.tag = activeTag;
    if (cursor) payload.after = cursor;
    return { isSearch: Boolean(query), payload };
  }

  // Another kind is another list: do not show the previous view's rows under its title.
  useEffect(() => {
    setEntries([]);
    setAfter(null);
  }, [kind]);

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
        if (current === epoch.current) setError(errorText(cause));
      })
      .finally(() => {
        if (current === epoch.current) setLoading(false);
      });
    return () => {
      epoch.current++;
    };
  }, [
    actions,
    kind,
    debouncedQuery,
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
      if (current === epoch.current) setError(errorText(cause));
    } finally {
      if (current === epoch.current) setLoading(false);
    }
  }

  async function toggleArchive(entry: MemoryEntry, archived: boolean) {
    if (busy) return;
    if (
      archived &&
      !(await confirm?.({
        title: "Archive knowledge entry",
        message: `Archive "${entry.title}"? It stays available under the Archived status and can be restored.`,
        confirmLabel: "Archive",
      }))
    )
      return;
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
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  const kindOptions = MemoryEntryKind.options.map((value) => (
    <option key={value} value={value}>
      {KIND_LABELS[value]}
    </option>
  ));
  const scopeOptions = MemoryScopeKind.options.map((value) => (
    <option key={value} value={value}>
      {SCOPE_LABELS[value]}
    </option>
  ));

  return (
    <>
      <header className="view-header">
        <div className="view-header-title">
          <h1 id="memory-title">{kind ? KIND_TITLES[kind] : "All entries"}</h1>
          {(entries.length > 0 || (!loading && !error)) && (
            <span className="count">
              {entries.length}
              {after ? "+" : ""}
            </span>
          )}
        </div>
        <div className="toolbar-actions">
          <button
            type="button"
            className="quiet"
            aria-disabled={loading}
            aria-busy={loading}
            onClick={() => {
              if (!loading) setRevision((v) => v + 1);
            }}
          >
            Refresh
          </button>
          {canWrite && (
            <>
              <button type="button" className="quiet" onClick={openInterview}>
                Interview me
              </button>
              <button
                type="button"
                className="primary"
                onClick={() => {
                  // An entry created from a kind's view starts as that kind.
                  if (kind) setCreateKind(kind);
                  setCreateOpen(true);
                }}
              >
                <Plus size={14} weight="bold" aria-hidden="true" />
                New entry
              </button>
            </>
          )}
        </div>
      </header>

      <div className="view-toolbar memory-toolbar">
        <div className="view-toolbar-group">
          <label className="search memory-search">
            <MagnifyingGlass size={14} aria-hidden="true" />
            <input
              type="search"
              aria-label="Search memory"
              placeholder="Search entries…"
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
        </div>
        <div className="view-toolbar-group memory-filters">
          <select
            aria-label="Scope"
            className={`quiet${scopeFilter ? " is-active" : ""}`}
            value={scopeFilter}
            onChange={(e) => {
              const next = e.target.value
                ? MemoryScopeKind.parse(e.target.value)
                : "";
              setScopeFilter(next);
              // Only a customer or a project scope carries an ID.
              if (next === "" || next === "workspace") setScopeIdFilter("");
            }}
          >
            <option value="">All scopes</option>
            {scopeOptions}
          </select>
          {(scopeFilter === "customer" || scopeFilter === "project") && (
            <label className="search memory-filter-field">
              <input
                aria-label="Scope ID"
                placeholder={`${SCOPE_LABELS[scopeFilter]} ID`}
                maxLength={200}
                value={scopeIdFilter}
                onChange={(e) => setScopeIdFilter(e.target.value)}
              />
            </label>
          )}
          <label className="search memory-filter-field">
            <Hash size={14} aria-hidden="true" />
            <input
              aria-label="Tag"
              placeholder="Any tag"
              maxLength={60}
              value={tagFilter}
              onChange={(e) => setTagFilter(e.target.value)}
            />
          </label>
          <label className="select-prefixed">
            <span>Status</span>
            <select
              className="quiet"
              aria-label="Status"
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
          </label>
          {hasFilters && (
            <button type="button" className="quiet" onClick={clearFilters}>
              Clear filters
            </button>
          )}
        </div>
      </div>

      {error && (
        <p className="notice danger" role="alert">
          {error}
        </p>
      )}
      {interviewNotice && (
        <p className="notice success" role="status">
          {interviewNotice}
        </p>
      )}
      {loading && entries.length === 0 && (
        <p role="status" className="module-status">
          <Owen state="spin" className="oe-owen-inline" />
          Loading entries…
        </p>
      )}

      <div className="view-body" aria-busy={loading}>
        {entries.length > 0 ? (
          <table className="list-table memory-entries" aria-label="Knowledge entries">
            <thead>
              <tr>
                <th>Entry</th>
                {!kind && <th className="memory-col-kind">Kind</th>}
                <th className="memory-col-medium">Scope</th>
                <th className="memory-col-wide">Tags</th>
                <th className="memory-col-narrow">Updated</th>
                {canWrite && (
                  <th className="actions-col">
                    <span className="sr-only">Actions</span>
                  </th>
                )}
              </tr>
            </thead>
            <tbody>
              {entries.map((entry) => (
                <tr key={entry.id}>
                  <td className="memory-title-cell">
                    <div>
                      <span className="memory-title-main">
                        <button
                          type="button"
                          className="record-link"
                          disabled={!records}
                          onClick={() =>
                            records?.open({
                              module: "memory",
                              type: "entry",
                              id: entry.id,
                            })
                          }
                        >
                          <span>{entry.title}</span>
                        </button>
                        {entry.status === "archived" && (
                          <span className="badge">Archived</span>
                        )}
                      </span>
                      <span className="memory-entry-excerpt">
                        {entry.body.slice(0, 200)}
                      </span>
                    </div>
                  </td>
                  {!kind && (
                    <td className="memory-col-kind">
                      <span className="badge">{KIND_LABELS[entry.kind]}</span>
                    </td>
                  )}
                  <td className="muted memory-col-medium">{scopeText(entry)}</td>
                  <td className="memory-col-wide">
                    {entry.tags.length > 0 && (
                      <span className="label-chips">
                        {entry.tags.slice(0, 3).map((tag) => (
                          <button
                            key={tag}
                            type="button"
                            className="label-chip memory-tag"
                            title={`Filter by tag: ${tag}`}
                            aria-pressed={activeTag === tag}
                            onClick={() =>
                              setTagFilter(activeTag === tag ? "" : tag)
                            }
                          >
                            {tag}
                          </button>
                        ))}
                        {entry.tags.length > 3 && (
                          <span className="count">
                            +{entry.tags.length - 3}
                          </span>
                        )}
                      </span>
                    )}
                  </td>
                  <td className="memory-col-narrow">
                    <time
                      dateTime={entry.updatedAt}
                      title={formatDateTime(entry.updatedAt)}
                    >
                      {formatDay(new Date(entry.updatedAt))}
                    </time>
                  </td>
                  {canWrite && (
                    <td className="actions-col">
                      {entry.status === "active" ? (
                        <button
                          type="button"
                          className="icon-button"
                          aria-label={`Archive ${entry.title}`}
                          title="Archive"
                          disabled={busy}
                          onClick={() => void toggleArchive(entry, true)}
                        >
                          <Archive size={16} aria-hidden="true" />
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="icon-button"
                          aria-label={`Restore ${entry.title}`}
                          title="Restore"
                          disabled={busy}
                          onClick={() => void toggleArchive(entry, false)}
                        >
                          <ArrowCounterClockwise size={16} aria-hidden="true" />
                        </button>
                      )}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          !loading &&
          !error && (
            <div className="empty-state">
              <Brain size={20} aria-hidden="true" />
              <h2>
                {hasFilters
                  ? "No entries match"
                  : kind
                    ? `No ${KIND_TITLES[kind].toLowerCase()} yet`
                    : "No knowledge entries yet"}
              </h2>
              <p>
                {hasFilters
                  ? "Change the search or clear the filters to see more."
                  : kind
                    ? `Entries saved as ${KIND_TITLES[kind].toLowerCase()} appear here.`
                    : canWrite
                      ? "Facts, decisions, playbooks and learnings appear here for people and agents to use. A short interview adds the first ones."
                      : "Facts, decisions, playbooks and learnings appear here when an owner or editor adds them."}
              </p>
              {!hasFilters && !kind && canWrite && (
                <button
                  type="button"
                  className="primary"
                  onClick={openInterview}
                >
                  Interview me
                </button>
              )}
            </div>
          )
        )}
        {!entries.length && !loading && !error && !hasFilters && canWrite && (
          <AskAi
            title="Ask your AI to fill it in"
            description="Tell it what to remember, or paste what you already have written down. Your AI saves each fact, decision and playbook, and they appear here."
            label="What should it remember?"
            placeholder="Describe it in your own words"
            examples={entryExamples}
            prompt={addEntriesPrompt.render}
            copiedHint="Copied. Paste it into your AI client. New entries appear here."
          />
        )}
      </div>

      {after && (
        <div className="view-footer">
          <span>{entries.length}+ entries</span>
          <button
            type="button"
            className="quiet"
            aria-disabled={loading}
            onClick={() => void loadMore()}
          >
            Load more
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
            `Saved ${createdCount} ${createdCount === 1 ? "entry" : "entries"} from your interview.`,
          );
          setRevision((v) => v + 1);
        }}
      />

      <Dialog
        ref={dialogRef}
        aria-label="New entry"
        aria-busy={busy}
        onCancel={(e) => {
          e.preventDefault();
          if (!busy) closeCreate();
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
              closeCreate();
              setRevision((v) => v + 1);
            } catch (cause) {
              setCreateError(errorText(cause));
            } finally {
              setBusy(false);
            }
          }}
        >
          <h2>New entry</h2>
          <p>
            Workspace members and authorized agents can read and update this
            entry.
          </p>
          <AskAi
            compact
            title="Ask your AI to add it"
            label="Describe what to remember"
            placeholder={entryExamples[0]}
            prompt={addEntriesPrompt.render}
            copiedHint="Copied. Paste it into your AI client. The entry appears in the list."
          />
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
                  {kindOptions}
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
                  {scopeOptions}
                </select>
              </div>
            </div>
            {createScopeKind !== "workspace" && (
              <div className="record-field-pair">
                <label>
                  Scope ID
                  <input
                    maxLength={200}
                    value={createScopeId}
                    onChange={(e) => setCreateScopeId(e.target.value)}
                    placeholder="Customer or project ID"
                  />
                </label>
                <label>
                  Scope label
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
                Scope label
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
                Source reference
                <input
                  maxLength={500}
                  value={createSourceRef}
                  onChange={(e) => setCreateSourceRef(e.target.value)}
                  placeholder="A link or a ticket reference"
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
                placeholder="The fact, the decision and its reasons, the steps of the playbook, or what you learned."
              />
            </div>
          </fieldset>
          {createError && (
            <p className="notice danger" role="alert">
              {createError}
            </p>
          )}
          <div className="dialog-actions">
            <button
              className="quiet"
              type="button"
              disabled={busy}
              onClick={closeCreate}
            >
              Cancel
            </button>
            <button type="submit" className="primary" disabled={busy}>
              Create entry
            </button>
          </div>
        </form>
      </Dialog>
    </>
  );
}
