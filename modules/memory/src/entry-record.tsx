import { useEffect, useRef, useState } from "react";
import {
  ListMemoryEntryRevisionsResult,
  MemoryEntry,
  MemoryEntryKind,
  MemoryScopeKind,
  type MemoryEntryRevision,
} from "@owneverything/contracts";
import {
  errorText,
  formatDateTime,
  isUnavailable,
  type RecordPageProps,
} from "@owneverything/core/web";
import {
  KIND_LABELS,
  SCOPE_LABELS,
  SOURCE_LABELS,
  parseTagsInput,
  scopeText,
} from "./web-shared.ts";
import { Owen } from "@owneverything/ui";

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

/** Who did something and when. People are named plainly; agents and services are marked. */
function Actor({
  name,
  kind,
  runId,
  at,
}: {
  name: string;
  kind: MemoryEntry["createdByKind"];
  runId: string | null;
  at: string;
}) {
  return (
    <>
      {name}
      {kind !== "user" && (
        <>
          {" "}
          <span className="badge">{ACTOR_LABELS[kind]}</span>
        </>
      )}
      {runId && (
        <>
          {" "}
          <code title="Agent run ID">{runId}</code>
        </>
      )}
      <span className="record-caption">
        {" · "}
        <time dateTime={at}>{formatDateTime(at)}</time>
      </span>
    </>
  );
}

/** One recorded version of an entry, as it read at the time. */
function Snapshot({
  label,
  revision,
}: {
  label?: string;
  revision: MemoryEntryRevision;
}) {
  return (
    <div>
      {label && <small>{label}</small>}
      <p>
        <strong>{revision.title}</strong>
      </p>
      <p className="record-caption">
        {KIND_LABELS[revision.kind]} · {scopeText(revision)} ·{" "}
        {revision.status === "archived" ? "Archived" : "Active"} ·{" "}
        {SOURCE_LABELS[revision.sourceKind]}
      </p>
      <p className="memory-entry-body">{revision.body}</p>
      {revision.tags.length > 0 && (
        <p className="record-caption">Tags: {revision.tags.join(", ")}</p>
      )}
    </div>
  );
}

export function EntryRecord({
  reference,
  actions,
  onChanged,
  onUnavailable,
  draft,
  confirm,
  presentation,
}: RecordPageProps) {
  const [entry, setEntry] = useState<MemoryEntry | null>(null);
  const [revisions, setRevisions] = useState<MemoryEntryRevision[]>([]);
  const [olderRevisions, setOlderRevisions] = useState(false);
  const [form, setForm] = useState<DraftState | null>(null);
  const [error, setError] = useState("");
  // What a save, an archive or a restore answered: shown beside the buttons that ran it.
  const [saveError, setSaveError] = useState("");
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

  function showRevisions(raw: unknown) {
    const page = ListMemoryEntryRevisionsResult.parse(raw);
    setRevisions(page.rows);
    setOlderRevisions(page.nextAfter !== null);
  }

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
      showRevisions(revisionsRaw);
      setEntry(loaded);
      setForm(draftFromEntry(loaded));
      setError("");
      setSaveError("");
      setConflictError("");
      onUnavailable?.(false);
    } catch (cause) {
      if (current !== epoch.current) return;
      setError(errorText(cause));
      if (isUnavailable(cause)) onUnavailable?.();
    } finally {
      if (current === epoch.current) setLoading(false);
    }
  }

  useEffect(() => {
    setEntry(null);
    setRevisions([]);
    setForm(null);
    setError("");
    setSaveError("");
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
    setSaveError("");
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
      showRevisions(
        await actions.execute("memory.entry.revisions", {
          id: updated.id,
          limit: 50,
        }),
      );
      setEntry(updated);
      setForm(draftFromEntry(updated));
      onChanged();
    } catch (cause) {
      const message = errorText(cause);
      if (/changed|conflict/i.test(message)) {
        setConflictError(message);
      } else {
        setSaveError(message);
      }
    } finally {
      setBusy(false);
    }
  }

  async function reload() {
    if (dirty && !(await draft?.confirmDiscard())) return;
    await loadEntry();
  }

  if (!actions) {
    return (
      <p role="status" className="module-status">
        Knowledge entries require a configured workspace. Sign in to read this
        one.
      </p>
    );
  }

  if (loading && !entry) {
    return (
      <p role="status" className="module-status">
        <Owen state="spin" className="oe-owen-inline" />
        Loading knowledge entry…
      </p>
    );
  }

  // Nothing to show on the entry's own page: the message carries the page's heading.
  if (!entry && error && presentation === "full") {
    return (
      <div className="empty-state page-message" role="alert">
        <h1>This knowledge entry is unavailable</h1>
        <p>{error}</p>
      </div>
    );
  }

  const archived = revisions.find((r) => r.changeKind === "archived");
  // On its own page the record supplies the page's heading; in the panel the host does.
  const [Title, Heading] =
    presentation === "full" ? (["h1", "h2"] as const) : (["h3", "h4"] as const);

  return (
    <div className="memory-record">
      {error && (
        <p className="notice danger" role="alert">
          {error}
        </p>
      )}

      {entry && form && (
        <>
          <p className="record-caption memory-record-meta">
            <span className="badge">{KIND_LABELS[entry.kind]}</span>
            <span
              className={`badge${entry.status === "active" ? " success" : ""}`}
            >
              {entry.status === "archived" ? "Archived" : "Active"}
            </span>
            <span>{scopeText(entry)}</span>
            <span>Version {entry.version}</span>
          </p>

          {/* An editor's title is the Title field below; the heading stays for the outline. */}
          <Title className={canWrite ? "sr-only" : undefined}>
            {entry.title}
          </Title>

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
                      {MemoryEntryKind.options.map((value) => (
                        <option key={value} value={value}>
                          {KIND_LABELS[value]}
                        </option>
                      ))}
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
                      {MemoryScopeKind.options.map((value) => (
                        <option key={value} value={value}>
                          {SCOPE_LABELS[value]}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
                {form.scopeKind !== "workspace" && (
                  <div className="record-field-pair">
                    <label>
                      Scope ID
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
                      Scope label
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
                    Scope label
                    <input
                      value={form.scopeLabel}
                      maxLength={200}
                      placeholder="e.g. Security, Onboarding"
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
                    Source reference
                    <input
                      value={form.sourceRef}
                      maxLength={500}
                      placeholder="A link or a ticket reference"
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
                    rows={10}
                    maxLength={20000}
                    onChange={(e) =>
                      setForm({ ...form, body: e.target.value })
                    }
                  />
                </div>
                <label>
                  Change note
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
              <div className="record-form-actions">
                <button
                  className="quiet"
                  type="button"
                  disabled={busy}
                  onClick={() => void reload()}
                >
                  Reload entry
                </button>
                {entry.status === "active" ? (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={async () => {
                      if (
                        !(await confirm?.({
                          title: "Archive knowledge entry",
                          message: `Archive "${entry.title}"? It stays available under the Archived status and can be restored.`,
                          confirmLabel: "Archive",
                        }))
                      )
                        return;
                      await runMutation("memory.entry.archive", {
                        id: entry.id,
                        expectedVersion: entry.version,
                        archived: true,
                      });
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
                  type="submit"
                  className="primary"
                  disabled={busy || !dirty}
                >
                  Save entry
                </button>
                {saveError && (
                  <p className="notice danger" role="alert">
                    {saveError}
                  </p>
                )}
                {conflictError && (
                  <p className="notice warn" role="alert">
                    <span>{conflictError}</span>
                    <button
                      className="quiet"
                      type="button"
                      disabled={busy}
                      onClick={() => void reload()}
                    >
                      Reload latest entry
                    </button>
                  </p>
                )}
              </div>
            </form>
          ) : (
            <section aria-label="Knowledge content">
              <p className="memory-entry-body">{entry.body}</p>
              {entry.tags.length > 0 && (
                <p className="label-chips">
                  {entry.tags.map((tag) => (
                    <span key={tag} className="label-chip">
                      {tag}
                    </span>
                  ))}
                </p>
              )}
            </section>
          )}

          <section className="memory-record-section" aria-label="Provenance">
            <Heading>Provenance</Heading>
            <dl className="record-properties">
              <dt>Source</dt>
              <dd>
                {SOURCE_LABELS[entry.sourceKind]}
                {entry.sourceRef && (
                  <>
                    {" · "}
                    {/^https?:\/\//i.test(entry.sourceRef) ? (
                      <a
                        href={entry.sourceRef}
                        target="_blank"
                        rel="noreferrer"
                        className="text-link"
                      >
                        {entry.sourceRef}
                      </a>
                    ) : (
                      <code>{entry.sourceRef}</code>
                    )}
                  </>
                )}
              </dd>
              <dt>Created</dt>
              <dd>
                <Actor
                  name={entry.createdByName ?? entry.createdById}
                  kind={entry.createdByKind}
                  runId={entry.createdRunId}
                  at={entry.createdAt}
                />
              </dd>
              <dt>Updated</dt>
              <dd>
                <Actor
                  name={entry.updatedByName ?? entry.updatedById}
                  kind={entry.updatedByKind}
                  runId={entry.updatedRunId}
                  at={entry.updatedAt}
                />
              </dd>
              {entry.archivedAt && (
                <>
                  <dt>Archived</dt>
                  <dd>
                    <Actor
                      name={
                        archived?.authorName ?? entry.archivedById ?? "Unknown"
                      }
                      kind={entry.archivedByKind ?? "user"}
                      runId={null}
                      at={entry.archivedAt}
                    />
                  </dd>
                </>
              )}
            </dl>
          </section>

          <section
            className="memory-record-section"
            aria-label="Revision history"
          >
            <Heading>Revision history</Heading>
            {revisions.length === 0 ? (
              <p className="record-caption">No revisions recorded.</p>
            ) : (
              <ol className="memory-revisions">
                {revisions.map((rev, index) => {
                  const prev = revisions[index + 1];
                  return (
                    <li key={rev.version}>
                      <p className="memory-revision-head">
                        <span className="badge">v{rev.version}</span>
                        <strong>{CHANGE_LABELS[rev.changeKind]}</strong>
                        <span>
                          <Actor
                            name={rev.authorName ?? rev.authorActorId}
                            kind={rev.authorActorKind}
                            runId={rev.runId}
                            at={rev.createdAt}
                          />
                        </span>
                      </p>
                      {rev.changeNote && (
                        <p className="memory-revision-note">{rev.changeNote}</p>
                      )}
                      <details>
                        <summary>Inspect snapshot</summary>
                        {prev ? (
                          <div className="memory-revision-snapshot memory-revision-diff">
                            <Snapshot
                              label={`Previous (v${prev.version})`}
                              revision={prev}
                            />
                            <Snapshot
                              label={`Recorded (v${rev.version})`}
                              revision={rev}
                            />
                          </div>
                        ) : (
                          <div className="memory-revision-snapshot">
                            <Snapshot revision={rev} />
                          </div>
                        )}
                      </details>
                    </li>
                  );
                })}
              </ol>
            )}
            {olderRevisions && (
              <p className="record-caption">
                Showing the latest {revisions.length} revisions.
              </p>
            )}
          </section>
        </>
      )}
    </div>
  );
}
