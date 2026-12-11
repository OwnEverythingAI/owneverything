import { useRef, useState } from "react";
import { z } from "zod";
import {
  ConfigurationRevision,
  TaskWorkflowConfiguration,
  TaskWorkflowHistory,
  TaskWorkflowPreview,
  TaskWorkflowState,
} from "@owneverything/contracts";
import { errorText, formatDateTime } from "@owneverything/core/web";
import type { ActionClient, ModulePageProps } from "@owneverything/core/web";
import { ArrowDown } from "@phosphor-icons/react/ArrowDown";
import { ArrowUp } from "@phosphor-icons/react/ArrowUp";
import { Plus } from "@phosphor-icons/react/Plus";
import { Trash } from "@phosphor-icons/react/Trash";
import { categoryNames, type StatusCategory, type Workflow } from "./workflow-web.ts";
import { Owen } from "@owneverything/ui";

type Draft = {
  statuses: { key: string; name: string; category: StatusCategory; added: boolean }[];
  defaultStatus: string;
  cancelledCountsDone: boolean;
};
type Revision = z.infer<typeof ConfigurationRevision>;
const toDraft = (workflow: Workflow): Draft => ({
  statuses: workflow.statuses.map((status) => ({ ...status, added: false })),
  defaultStatus: workflow.defaultStatus,
  cancelledCountsDone: workflow.doneCategories.includes("cancelled"),
});
const keyFor = (name: string, taken: string[]) => {
  const base =
    name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^[^a-z]+|_+$/g, "").slice(0, 32) || "status";
  let key = base;
  for (let n = 2; taken.includes(key); n += 1) key = `${base}_${n}`;
  return key;
};

/**
 * Edits one project's workflow as configuration (ADR 0015/0046): preview shows
 * which tasks move, removed statuses in use need a target, and history can
 * be reverted. Nothing changes until Publish succeeds.
 */
export function WorkflowEditor({
  actions,
  Dialog = "dialog",
  projectId,
  onPublished,
}: {
  actions: ActionClient;
  Dialog: ModulePageProps["Dialog"];
  projectId: string;
  onPublished(): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [revision, setRevision] = useState<number | null>(null);
  const [history, setHistory] = useState<Revision[]>([]);
  const [revertOf, setRevertOf] = useState<Revision | null>(null);
  const [mapping, setMapping] = useState<Record<string, string>>({});
  const [preview, setPreview] = useState<z.infer<typeof TaskWorkflowPreview> | null>(null);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = useRef<{ fingerprint: string; key: string } | null>(null);
  if (!actions.permissions.includes("configuration:publish")) return null;

  async function load() {
    setBusy(true);
    setError("");
    try {
      const [state, past] = await Promise.all([
        actions.execute("projects.workflow.get", { projectId }).then((v) => TaskWorkflowState.parse(v)),
        actions.execute("projects.workflow.history", { projectId }).then((v) => TaskWorkflowHistory.parse(v)),
      ]);
      setDraft(toDraft(state.workflow));
      setRevision(state.current?.revision ?? null);
      setHistory(past.history);
      setRevertOf(null);
      setMapping({});
      setPreview(null);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }
  const content = (value: Draft) =>
    TaskWorkflowConfiguration.parse({
      statuses: value.statuses.map(({ key, name, category }) => ({ key, name: name.trim(), category })),
      defaultStatus: value.defaultStatus,
      doneCategories: value.cancelledCountsDone ? ["completed", "cancelled"] : ["completed"],
    });
  function edit(next: Draft) {
    setDraft(next);
    setRevertOf(null);
    setPreview(null);
    setStatus("");
  }
  async function runPreview(value: Draft) {
    setError("");
    try {
      const result = TaskWorkflowPreview.parse(
        await actions.execute("projects.workflow.preview", {
          projectId,
          content: content(value),
          statusMapping: mapping,
        }),
      );
      setPreview(result);
      return result;
    } catch (cause) {
      setError(cause instanceof z.ZodError ? cause.issues.map((issue) => issue.message).join(". ") : errorText(cause));
      return null;
    }
  }
  async function publish() {
    if (!draft || busy) return;
    setBusy(true);
    setStatus("");
    try {
      const checked = await runPreview(draft);
      if (!checked || checked.unmapped.length) return;
      const input = revertOf
        ? { projectId, expectedRevision: revision, revisionId: revertOf.id, statusMapping: mapping }
        : { projectId, expectedRevision: revision, content: content(draft), statusMapping: mapping };
      const action = revertOf ? "projects.workflow.revert" : "projects.workflow.publish";
      const fingerprint = JSON.stringify({ action, input });
      if (pending.current?.fingerprint !== fingerprint)
        pending.current = { fingerprint, key: crypto.randomUUID() };
      const saved = ConfigurationRevision.parse(await actions.execute(action, input, pending.current.key));
      pending.current = null;
      setRevision(saved.revision);
      setHistory((old) => [saved, ...old]);
      setRevertOf(null);
      setMapping({});
      setPreview(null);
      setStatus(`Published revision ${saved.revision}.`);
      onPublished();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }
  const move = (index: number, by: number) => {
    if (!draft) return;
    const statuses = [...draft.statuses];
    const [item] = statuses.splice(index, 1);
    statuses.splice(index + by, 0, item!);
    edit({ ...draft, statuses });
  };
  return (
    <>
      <button
        className="quiet"
        onClick={() => {
          dialog.current?.showModal();
          void load();
        }}
      >
        Workflow
      </button>
      <Dialog ref={dialog} className="record-dialog projects-workflow" aria-labelledby="workflow-title" aria-busy={busy}>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void publish();
          }}
        >
          <h2 id="workflow-title">Project workflow</h2>
          <p className="record-caption">
            {revision === null ? "Using the default workflow." : `Current revision ${revision}.`} Changes apply only
            after you publish. Tasks in a removed status move to the status you choose.
          </p>
          {!draft ? (
            busy && (
              <p className="module-status" role="status">
                <Owen state="spin" className="oe-owen-inline" />
                Loading workflow…
              </p>
            )
          ) : (
            <>
              <ol className="projects-workflow-statuses" aria-label="Workflow statuses">
                {draft.statuses.map((entry, index) => (
                  <li key={entry.key}>
                    <span className={`status-dot status-category-${entry.category}`} aria-hidden="true" />
                    <input
                      aria-label={`Status name ${index + 1}`}
                      value={entry.name}
                      maxLength={40}
                      required
                      onChange={(event) => {
                        const statuses = draft.statuses.map((s, i) =>
                          i === index ? { ...s, name: event.target.value } : s,
                        );
                        edit({ ...draft, statuses });
                      }}
                    />
                    <select
                      aria-label={`Status category ${index + 1}`}
                      value={entry.category}
                      onChange={(event) => {
                        const statuses = draft.statuses.map((s, i) =>
                          i === index ? { ...s, category: event.target.value as StatusCategory } : s,
                        );
                        edit({ ...draft, statuses });
                      }}
                    >
                      {Object.entries(categoryNames).map(([value, name]) => (
                        <option key={value} value={value}>{name}</option>
                      ))}
                    </select>
                    <code title="Status key, used by saved views and integrations">{entry.key}</code>
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={`Move ${entry.name} up`}
                      title="Move up"
                      disabled={index === 0}
                      onClick={() => move(index, -1)}
                    >
                      <ArrowUp size={16} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={`Move ${entry.name} down`}
                      title="Move down"
                      disabled={index === draft.statuses.length - 1}
                      onClick={() => move(index, 1)}
                    >
                      <ArrowDown size={16} aria-hidden="true" />
                    </button>
                    <button
                      className="icon-button"
                      type="button"
                      aria-label={`Remove ${entry.name}`}
                      title={entry.key === draft.defaultStatus ? "The default status cannot be removed" : "Remove status"}
                      disabled={draft.statuses.length === 1 || entry.key === draft.defaultStatus}
                      onClick={() => edit({ ...draft, statuses: draft.statuses.filter((_, i) => i !== index) })}
                    >
                      <Trash size={16} aria-hidden="true" />
                    </button>
                  </li>
                ))}
              </ol>
              <button
                type="button"
                onClick={() => {
                  const name = "New status";
                  edit({
                    ...draft,
                    statuses: [
                      ...draft.statuses,
                      { key: keyFor(name, draft.statuses.map((s) => s.key)), name, category: "started", added: true },
                    ],
                  });
                }}
              >
                <Plus size={14} aria-hidden="true" />
                Add status
              </button>
              <div className="record-field-pair">
                <label>
                  Default for new tasks
                  <select
                    aria-label="Default status"
                    value={draft.defaultStatus}
                    onChange={(event) => edit({ ...draft, defaultStatus: event.target.value })}
                  >
                    {draft.statuses
                      .filter((s) => s.category !== "completed" && s.category !== "cancelled")
                      .map((s) => (
                        <option key={s.key} value={s.key}>{s.name}</option>
                      ))}
                  </select>
                </label>
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={draft.cancelledCountsDone}
                    onChange={(event) => edit({ ...draft, cancelledCountsDone: event.target.checked })}
                  />
                  Count cancelled tasks as done in progress
                </label>
              </div>
              {preview && (
                <section className="projects-workflow-preview" aria-label="Workflow preview">
                  {!preview.moves.length && !preview.unmapped.length && !preview.recategorized ? (
                    <p>No tasks change.</p>
                  ) : null}
                  {preview.moves.map((entry) => (
                    <p key={entry.from}>
                      {entry.tasks} task{entry.tasks === 1 ? "" : "s"} move from <code>{entry.from}</code> to{" "}
                      <code>{entry.to}</code>.
                    </p>
                  ))}
                  {preview.recategorized > 0 && (
                    <p>
                      {preview.recategorized === 1
                        ? "1 task changes category."
                        : `${preview.recategorized} tasks change category.`}
                    </p>
                  )}
                  {preview.unmapped.map((entry) => (
                    <label key={entry.status}>
                      Move {entry.tasks} task{entry.tasks === 1 ? "" : "s"} from removed status <code>{entry.status}</code> to
                      <select
                        aria-label={`Move tasks from ${entry.status}`}
                        value={mapping[entry.status] ?? ""}
                        onChange={(event) => {
                          setMapping((old) => ({ ...old, [entry.status]: event.target.value }));
                          setPreview(null);
                        }}
                      >
                        <option value="">Choose a status</option>
                        {draft.statuses.map((s) => (
                          <option key={s.key} value={s.key}>{s.name}</option>
                        ))}
                      </select>
                    </label>
                  ))}
                </section>
              )}
              {history.length > 0 && (
                <details className="projects-revisions">
                  <summary>History · {history.length} revisions</summary>
                  <ul>
                    {history.map((entry) => (
                      <li key={entry.id}>
                        <span>
                          Revision {entry.revision} ·{" "}
                          <time dateTime={entry.createdAt}>{formatDateTime(entry.createdAt)}</time>
                        </span>
                        {entry.revision !== revision && (
                          <button
                            type="button"
                            className="quiet"
                            onClick={() => {
                              const parsed = TaskWorkflowConfiguration.safeParse(entry.content);
                              if (!parsed.success) {
                                setError("This revision no longer matches the workflow schema.");
                                return;
                              }
                              setDraft(toDraft(parsed.data));
                              setRevertOf(entry);
                              setMapping({});
                              setPreview(null);
                              setStatus(`Loaded revision ${entry.revision}. Publish to revert to it.`);
                            }}
                          >
                            Load revision {entry.revision}
                          </button>
                        )}
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </>
          )}
          {error && (
            <p role="alert" className="form-error">
              {error}
            </p>
          )}
          {status && (
            <p role="status" className="record-caption">
              {status}
            </p>
          )}
          <div className="dialog-actions">
            <button className="quiet" type="button" disabled={busy} onClick={() => dialog.current?.close()}>
              Close
            </button>
            <button type="button" disabled={busy || !draft} onClick={() => draft && void runPreview(draft)}>
              Preview changes
            </button>
            <button className="primary" disabled={busy || !draft}>
              {revertOf ? `Revert to revision ${revertOf.revision}` : "Publish workflow"}
            </button>
          </div>
        </form>
      </Dialog>
    </>
  );
}
