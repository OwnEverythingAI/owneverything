import { useEffect, useRef, useState } from "react";
import {
  ListMemoryEntryRevisionsResult,
  MemoryEntry,
  MemoryEntryKind,
  MemoryScopeKind,
  type MemoryEntryRevision,
} from "@owneverything/contracts";
import type { RecordPageProps } from "@owneverything/core/web";
import "./memory.css";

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

const ACTOR_LABELS: Record<MemoryEntry["createdByKind"], string> = {
  user: "User",
  agent: "Agent",
  service: "Service",
};

const CHANGE_LABELS: Record<MemoryEntryRevision["changeKind"], string> = {
  created: "Created",
  updated: "Updated",
  archived: "Archived",
  restored: "Restored",
  promoted: "Promoted from Slack",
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

interface DraftState {
  title: string;
  kind: MemoryEntry["kind"];
  scopeKind: MemoryEntry["scopeKind"];
  scopeId: string;
  scopeLabel: string;
  tagsText: string;
  body: string;
  sourceRef: string;
  changeNote: string;
}

function draftFromEntry(entry: MemoryEntry): DraftState {
  return {
    title: entry.title,
    kind: entry.kind,
    scopeKind: entry.scopeKind,
    scopeId: entry.scopeId ?? "",
    scopeLabel: entry.scopeLabel ?? "",
    tagsText: entry.tags.join(", "),
    body: entry.body,
    sourceRef: entry.sourceRef ?? "",
    changeNote: "",
  };
}

export function EntryRecord({
  reference,
  actions,
  onChanged,
  draft,
  confirm,
}: RecordPageProps) {
  const [entry, setEntry] = useState<MemoryEntry | null>(null);
  const [revisions, setRevisions] = useState<MemoryEntryRevision[]>([]);
  const [form, setForm] = useState<DraftState | null>(null);
  const [error, setError] = useState("");
  const [conflictError, setConflictError] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const mutationKey = useRef<{ fingerprint: string; key: string } | null>(null);
  const epoch = useRef(0);

  const canWrite = Boolean(actions?.permissions.includes("memory:write"));

  const dirty =
    entry !== null &&
    form !== null &&
    (form.title !== entry.title ||
      form.kind !== entry.kind ||
      form.scopeKind !== entry.scopeKind ||
      form.scopeId !== (entry.scopeId ?? "") ||
      form.scopeLabel !== (entry.scopeLabel ?? "") ||
      JSON.stringify(parseTagsInput(form.tagsText)) !==
        JSON.stringify(entry.tags) ||
      form.body !== entry.body ||
      form.sourceRef !== (entry.sourceRef ?? "") ||
      form.changeNote.trim() !== "");

  useEffect(() => {
    draft?.report({ dirty, pending: busy });
  }, [dirty, busy, draft]);

  useEffect(
    () => () => draft?.report({ dirty: false, pending: false }),
    [draft],
  );

  async function loadEntry() {
    if (!actions) return;
    const current = ++epoch.current;
    setLoading(true);
    try {
      const [loadedRaw, revisionsRaw] = await Promise.all([
        actions.execute("memory.entry.get", { id: reference.id }),
        actions.execute("memory.entry.revisions", {
          id: reference.id,
          limit: 50,
        }),
      ]);
      if (current !== epoch.current) return;
      const loaded = MemoryEntry.parse(loadedRaw);
      const revPage = ListMemoryEntryRevisionsResult.parse(revisionsRaw);
      setEntry(loaded);
      setRevisions(revPage.rows);
      setForm(draftFromEntry(loaded));
      setError("");
      setConflictError("");
    } catch (cause) {
      if (current === epoch.current) {
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      if (current === epoch.current) setLoading(false);
    }
  }

  useEffect(() => {
    setEntry(null);
    setRevisions([]);
    setForm(null);
    setError("");
    setConflictError("");
    void loadEntry();
    return () => {
      epoch.current++;
    };
  }, [reference.id, actions]);

  async function runMutation(name: string, input: object) {
    if (!actions || busy) return;
    setBusy(true);
    setError("");
    setConflictError("");
    const fingerprint = JSON.stringify({ name, input });
    if (mutationKey.current?.fingerprint !== fingerprint) {
      mutationKey.current = { fingerprint, key: crypto.randomUUID() };
    }
    try {
      const updated = MemoryEntry.parse(
        await actions.execute(name, input, mutationKey.current.key),
      );
      mutationKey.current = null;
      const revPage = ListMemoryEntryRevisionsResult.parse(
        await actions.execute("memory.entry.revisions", {
          id: updated.id,
          limit: 50,
        }),
      );
      setEntry(updated);
      setRevisions(revPage.rows);
      setForm(draftFromEntry(updated));
      onChanged();
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      if (/changed|conflict/i.test(message)) {
        setConflictError(message);
      } else {
        setError(message);
      }
    } finally {
      setBusy(false);
    }
  }

  if (loading && !entry) {
    return (
      <div className="record-body memory-record">
        <p role="status" className="record-caption">
          Loading knowledge entry…
        </p>
      </div>
    );
  }

  return (
    <div className="record-body memory-record">
      {error && <p role="alert">{error}</p>}
      {conflictError && (
        <div className="memory-conflict-banner" role="alert">
          <p>{conflictError}</p>
          <button
            className="quiet"
            type="button"
            disabled={busy}
            onClick={async () => {
              if (
                dirty &&
                !(await (draft?.confirmDiscard() ??
                  Promise.resolve(
                    window.confirm("Discard your unsaved edits and reload?"),
                  )))
              ) {
                return;
              }
              await loadEntry();
            }}
          >
            Reload latest entry
          </button>
        </div>
      )}

      {entry && form && (
        <>
          <div className="memory-entry-badges">
            <span className={`memory-badge memory-kind-${entry.kind}`}>
              {KIND_LABELS[entry.kind]}
            </span>
            <span className={`memory-badge memory-scope-${entry.scopeKind}`}>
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
            <span className="memory-badge">Version {entry.version}</span>
          </div>

          <h3>{entry.title}</h3>

          {canWrite ? (
            <form
              className="record-edit-form"
              onSubmit={(e) => {
                e.preventDefault();
                if (!entry || !form) return;
                const tags = parseTagsInput(form.tagsText);
                void runMutation("memory.entry.update", {
                  id: entry.id,
                  expectedVersion: entry.version,
                  kind: form.kind,
                  title: form.title,
                  body: form.body,
                  scopeKind: form.scopeKind,
                  scopeId:
                    form.scopeKind === "workspace"
                      ? null
                      : form.scopeId.trim() || null,
                  scopeLabel: form.scopeLabel.trim() || null,
                  tags,
                  sourceRef: form.sourceRef.trim() || null,
                  ...(form.changeNote.trim()
                    ? { changeNote: form.changeNote.trim() }
                    : {}),
                });
              }}
            >
              <fieldset className="record-fields" disabled={busy}>
                <label>
                  Title
                  <input
                    value={form.title}
                    required
                    maxLength={200}
                    onChange={(e) =>
                      setForm({ ...form, title: e.target.value })
                    }
                  />
                </label>
                <div className="record-field-pair">
                  <div className="memory-form-field">
                    <label htmlFor="memory-edit-kind">Kind</label>
                    <select
                      id="memory-edit-kind"
                      value={form.kind}
                      onChange={(e) =>
                        setForm({
                          ...form,
                          kind: MemoryEntryKind.parse(e.target.value),
                        })
                      }
                    >
                      <option value="fact">Fact</option>
                      <option value="decision">Decision</option>
                      <option value="playbook">Playbook</option>
                      <option value="learning">Learning</option>
                    </select>
                  </div>
                  <div className="memory-form-field">
                    <label htmlFor="memory-edit-scope">Scope</label>
                    <select
                      id="memory-edit-scope"
                      value={form.scopeKind}
                      onChange={(e) => {
                        const nextKind = MemoryScopeKind.parse(e.target.value);
                        setForm({
                          ...form,
                          scopeKind: nextKind,
                          scopeId:
                            nextKind === "workspace" ? "" : form.scopeId,
                        });
                      }}
                    >
                      <option value="workspace">Workspace</option>
                      <option value="customer">Customer</option>
                      <option value="project">Project</option>
                    </select>
                  </div>
                </div>
                {form.scopeKind !== "workspace" && (
                  <div className="record-field-pair">
                    <label>
                      Scope ID (optional)
                      <input
                        value={form.scopeId}
                        maxLength={200}
                        placeholder="Customer or project ID"
                        onChange={(e) =>
                          setForm({ ...form, scopeId: e.target.value })
                        }
                      />
                    </label>
                    <label>
                      Scope label (optional)
                      <input
                        value={form.scopeLabel}
                        maxLength={200}
                        placeholder="e.g. Harbor Logistics"
                        onChange={(e) =>
                          setForm({ ...form, scopeLabel: e.target.value })
                        }
                      />
                    </label>
                  </div>
                )}
                {form.scopeKind === "workspace" && (
                  <label>
                    Scope label (optional)
                    <input
                      value={form.scopeLabel}
                      maxLength={200}
                      placeholder="e.g. Engineering, Security"
                      onChange={(e) =>
                        setForm({ ...form, scopeLabel: e.target.value })
                      }
                    />
                  </label>
                )}
                <div className="record-field-pair">
                  <label>
                    Tags (comma-separated)
                    <input
                      value={form.tagsText}
                      placeholder="onboarding, auth, billing"
                      onChange={(e) =>
                        setForm({ ...form, tagsText: e.target.value })
                      }
                    />
                  </label>
                  <label>
                    Source reference (optional)
                    <input
                      value={form.sourceRef}
                      maxLength={500}
                      placeholder="URL, ticket, or Slack thread"
                      onChange={(e) =>
                        setForm({ ...form, sourceRef: e.target.value })
                      }
                    />
                  </label>
                </div>
                <div className="memory-form-field">
                  <label htmlFor="memory-edit-body">Content</label>
                  <textarea
                    id="memory-edit-body"
                    value={form.body}
                    required
                    rows={7}
                    maxLength={20000}
                    onChange={(e) =>
                      setForm({ ...form, body: e.target.value })
                    }
                  />
                </div>
                <label>
                  Change note (optional)
                  <input
                    value={form.changeNote}
                    maxLength={500}
                    placeholder="Why are you updating this entry?"
                    onChange={(e) =>
                      setForm({ ...form, changeNote: e.target.value })
                    }
                  />
                </label>
              </fieldset>
              <div className="record-form-actions memory-record-actions">
                <button
                  type="submit"
                  className="primary"
                  disabled={busy || !dirty}
                >
                  Save entry
                </button>
                {entry.status === "active" ? (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={async () => {
                      const req = {
                        title: "Archive knowledge entry",
                        message: `Archive "${entry.title}"? Archived entries remain inspectable in history and under the Archived filter.`,
                        confirmLabel: "Archive",
                      };
                      const ok = confirm
                        ? await confirm(req)
                        : window.confirm(req.message);
                      if (ok) {
                        await runMutation("memory.entry.archive", {
                          id: entry.id,
                          expectedVersion: entry.version,
                          archived: true,
                        });
                      }
                    }}
                  >
                    Archive entry
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void runMutation("memory.entry.archive", {
                        id: entry.id,
                        expectedVersion: entry.version,
                        archived: false,
                      })
                    }
                  >
                    Restore entry
                  </button>
                )}
                <button
                  className="quiet"
                  type="button"
                  disabled={busy}
                  onClick={async () => {
                    if (
                      dirty &&
                      !(await (draft?.confirmDiscard() ??
                        Promise.resolve(
                          window.confirm(
                            "Discard your unsaved edits and reload?",
                          ),
                        )))
                    ) {
                      return;
                    }
                    await loadEntry();
                  }}
                >
                  Reload entry
                </button>
              </div>
            </form>
          ) : (
            <section aria-label="Knowledge content">
              <p className="memory-entry-body">{entry.body}</p>
              {entry.tags.length > 0 && (
                <div className="memory-tags">
                  {entry.tags.map((tag) => (
                    <span key={tag} className="memory-tag">
                      #{tag}
                    </span>
                  ))}
                </div>
              )}
            </section>
          )}

          <section className="memory-provenance" aria-label="Provenance">
            <h4>Provenance</h4>
            <dl className="memory-provenance-grid">
              <dt>Source</dt>
              <dd>
                <span className="memory-badge">
                  {SOURCE_LABELS[entry.sourceKind]}
                </span>{" "}
                {entry.sourceRef ? (
                  /^https?:\/\//i.test(entry.sourceRef) ? (
                    <a
                      href={entry.sourceRef}
                      target="_blank"
                      rel="noreferrer"
                      className="memory-source-link"
                    >
                      {entry.sourceRef}
                    </a>
                  ) : (
                    <code>{entry.sourceRef}</code>
                  )
                ) : (
                  <span className="record-caption">None</span>
                )}
              </dd>
              <dt>Created by</dt>
              <dd>
                <span>{entry.createdByName ?? entry.createdById}</span>{" "}
                <span className="memory-badge">
                  {ACTOR_LABELS[entry.createdByKind]}
                </span>
                {entry.createdRunId && (
                  <>
                    {" "}
                    <code title="Agent run ID">{entry.createdRunId}</code>
                  </>
                )}
                <span className="record-caption">
                  {" "}
                  · {new Date(entry.createdAt).toLocaleString()}
                </span>
              </dd>
              <dt>Last updated</dt>
              <dd>
                <span>{entry.updatedByName ?? entry.updatedById}</span>{" "}
                <span className="memory-badge">
                  {ACTOR_LABELS[entry.updatedByKind]}
                </span>
                {entry.updatedRunId && (
                  <>
                    {" "}
                    <code title="Agent run ID">{entry.updatedRunId}</code>
                  </>
                )}
                <span className="record-caption">
                  {" "}
                  · {new Date(entry.updatedAt).toLocaleString()} (v{entry.version})
                </span>
              </dd>
              {entry.archivedAt && (
                <>
                  <dt>Archived</dt>
                  <dd>
                    <span>
                      {entry.archivedById ?? "Unknown"} ({entry.archivedByKind})
                    </span>
                    <span className="record-caption">
                      {" "}
                      · {new Date(entry.archivedAt).toLocaleString()}
                    </span>
                  </dd>
                </>
              )}
            </dl>
          </section>

          <section
            className="memory-revisions"
            aria-label="Revision history"
          >
            <h4>Revision history</h4>
            {revisions.length === 0 ? (
              <p className="record-caption">No revision history recorded.</p>
            ) : (
              <ol className="memory-revision-list">
                {revisions.map((rev, index) => {
                  const prev = revisions[index + 1];
                  return (
                    <li key={rev.version} className="memory-revision-item">
                      <div className="memory-revision-head">
                        <span className="memory-badge">v{rev.version}</span>
                        <strong>{CHANGE_LABELS[rev.changeKind]}</strong>
                        <span>
                          {rev.authorName ?? rev.authorActorId} (
                          {ACTOR_LABELS[rev.authorActorKind]})
                        </span>
                        <span className="memory-badge">
                          {SOURCE_LABELS[rev.sourceKind]}
                        </span>
                        {rev.runId && <code>{rev.runId}</code>}
                        <small>
                          {new Date(rev.createdAt).toLocaleString()}
                        </small>
                      </div>
                      {rev.changeNote && (
                        <p className="record-caption">Note: {rev.changeNote}</p>
                      )}
                      <details className="memory-revision-diff">
                        <summary>Inspect snapshot</summary>
                        <div className="memory-revision-snapshot">
                          {prev ? (
                            <div className="memory-diff-grid">
                              <div>
                                <small>Previous (v{prev.version})</small>
                                <p>
                                  <strong>{prev.title}</strong> ({prev.kind} ·{" "}
                                  {prev.scopeKind} · {prev.status})
                                </p>
                                <p className="memory-diff-body">{prev.body}</p>
                                {prev.tags.length > 0 && (
                                  <p className="record-caption">
                                    Tags: {prev.tags.join(", ")}
                                  </p>
                                )}
                              </div>
                              <div>
                                <small>Recorded (v{rev.version})</small>
                                <p>
                                  <strong>{rev.title}</strong> ({rev.kind} ·{" "}
                                  {rev.scopeKind} · {rev.status})
                                </p>
                                <p className="memory-diff-body">{rev.body}</p>
                                {rev.tags.length > 0 && (
                                  <p className="record-caption">
                                    Tags: {rev.tags.join(", ")}
                                  </p>
                                )}
                              </div>
                            </div>
                          ) : (
                            <div>
                              <p>
                                <strong>{rev.title}</strong> ({rev.kind} ·{" "}
                                {rev.scopeKind} · {rev.status})
                              </p>
                              <p className="memory-diff-body">{rev.body}</p>
                              {rev.tags.length > 0 && (
                                <p className="record-caption">
                                  Tags: {rev.tags.join(", ")}
                                </p>
                              )}
                            </div>
                          )}
                        </div>
                      </details>
                    </li>
                  );
                })}
              </ol>
            )}
          </section>
        </>
      )}
    </div>
  );
}
