import { useCallback, useEffect, useRef, useState } from "react";
import { z } from "zod";
import {
  LabelRecord,
  ProjectMilestone,
  ProjectRecord,
  type TaskSearchRow,
  type WorkspaceMember,
} from "@owneverything/contracts";
import type { ActionClient, ModulePageProps } from "@owneverything/core/web";
import { Plus } from "@phosphor-icons/react/Plus";
import { IssueTracker, IssueViewState, type IssueView } from "./issue-views.tsx";
import { defaultWorkflow, useWorkflow } from "./workflow-web.ts";

type Milestone = z.infer<typeof ProjectMilestone>;
type Project = z.infer<typeof ProjectRecord>;
type Member = z.infer<typeof WorkspaceMember>;
type Label = z.infer<typeof LabelRecord>;
type Row = z.infer<typeof TaskSearchRow>;

const LIVE_INVALIDATION_EVENT = "owneverything:invalidation";
const milestoneStatuses = ["planned", "active", "completed"] as const;
const errorText = (cause: unknown) =>
  cause instanceof Error ? cause.message : "Unable to update milestones";

export function MilestonesView({
  actions,
  records,
  Dialog = "dialog",
  projects,
  projectId,
  onSelectProject,
  members,
  labels,
  onCreateTask,
}: {
  actions: ActionClient;
  records: ModulePageProps["records"];
  Dialog: ModulePageProps["Dialog"];
  projects: Project[];
  projectId: string;
  onSelectProject(id: string): void;
  members: Member[];
  labels: Label[];
  onCreateTask(): void;
}) {
  const canRead = actions.permissions.includes("project:read");
  const canWrite = actions.permissions.includes("project:write");
  const [milestones, setMilestones] = useState<Milestone[]>([]);
  const [selectedId, setSelectedId] = useState<string>("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [formError, setFormError] = useState("");
  const [notice, setNotice] = useState("");
  const [revision, setRevision] = useState(0);
  const [editing, setEditing] = useState<Milestone | null>(null);
  const [formKey, setFormKey] = useState(0);
  const [issueView, setIssueView] = useState<IssueView>(() =>
    IssueViewState.parse({ layout: "list" }),
  );
  const dialog = useRef<HTMLDialogElement>(null);
  const { workflow } = useWorkflow(actions, projectId, revision);
  const activeProject = projects.find((p) => p.id === projectId);

  useEffect(() => {
    const onInvalidation = (event: Event) => {
      const detail = (event as CustomEvent<{ module?: string }>).detail;
      if (detail?.module === "projects") {
        setRevision((value) => value + 1);
      }
    };
    window.addEventListener(LIVE_INVALIDATION_EVENT, onInvalidation);
    return () => {
      window.removeEventListener(LIVE_INVALIDATION_EVENT, onInvalidation);
    };
  }, []);

  const load = useCallback(async () => {
    if (!canRead || !projectId) {
      setMilestones([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError("");
    try {
      const rows = z.array(ProjectMilestone).parse(
        await actions.execute("projects.milestone.list", {
          projectId,
          limit: 100,
        }),
      );
      setMilestones(rows);
      setSelectedId((previous) =>
        previous && rows.some((m) => m.id === previous)
          ? previous
          : (rows[0]?.id ?? ""),
      );
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setLoading(false);
    }
  }, [actions, canRead, projectId]);

  useEffect(() => {
    void load();
  }, [load, revision, records?.revision]);

  const selectedMilestone =
    milestones.find((m) => m.id === selectedId) ?? null;

  function openDialog(milestone: Milestone | null) {
    setEditing(milestone);
    setFormKey((k) => k + 1);
    setFormError("");
    dialog.current?.showModal();
  }

  async function save(form: HTMLFormElement) {
    if (saving || !projectId) return;
    setSaving(true);
    setFormError("");
    const data = new FormData(form);
    const name = String(data.get("name") ?? "").trim();
    const description = String(data.get("description") ?? "");
    const targetDate = String(data.get("targetDate") ?? "").trim() || null;
    const status = String(data.get("status") ?? "planned") as Milestone["status"];
    try {
      const saved = ProjectMilestone.parse(
        editing
          ? await actions.execute(
              "projects.milestone.update",
              {
                id: editing.id,
                expectedVersion: editing.version,
                name,
                description,
                targetDate,
                status,
              },
              crypto.randomUUID(),
            )
          : await actions.execute(
              "projects.milestone.create",
              {
                projectId,
                name,
                description,
                targetDate,
                status,
              },
              crypto.randomUUID(),
            ),
      );
      dialog.current?.close();
      setSelectedId(saved.id);
      setNotice(editing ? `Updated ${saved.name}.` : `Created ${saved.name}.`);
      setRevision((v) => v + 1);
    } catch (cause) {
      setFormError(errorText(cause));
    } finally {
      setSaving(false);
    }
  }

  async function remove(milestone: Milestone) {
    if (saving) return;
    setSaving(true);
    setError("");
    setNotice("");
    try {
      await actions.execute(
        "projects.milestone.delete",
        { id: milestone.id, expectedVersion: milestone.version },
        crypto.randomUUID(),
      );
      setNotice(`Deleted ${milestone.name}.`);
      setRevision((v) => v + 1);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setSaving(false);
    }
  }

  if (!canRead) return <p>Your role does not include project access.</p>;

  return (
    <section
      className="module-page milestones-view"
      aria-labelledby="milestones-title"
    >
      <div className="page-heading">
        <div>
          <h1 id="milestones-title">Milestones</h1>
          <p>
            {activeProject
              ? `Delivery checkpoints and scoped issue progress for ${activeProject.name}.`
              : "Track project delivery checkpoints and scoped issue progress."}
          </p>
        </div>
        <div className="toolbar-actions">
          <button
            type="button"
            className="quiet"
            disabled={loading}
            onClick={() => setRevision((v) => v + 1)}
          >
            Refresh
          </button>
          {canWrite && projectId && (
            <button
              type="button"
              className="primary"
              onClick={() => openDialog(null)}
            >
              <Plus size={16} />
              New milestone
            </button>
          )}
        </div>
      </div>

      <div className="project-controls">
        <label>
          Project{" "}
          <select
            aria-label="Select project"
            value={projectId}
            disabled={!projects.length}
            onChange={(event) => onSelectProject(event.target.value)}
          >
            {!projects.length && <option value="">No projects yet</option>}
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
      </div>

      {error && (
        <p role="alert" className="form-error">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="issue-notice">
          {notice}
        </p>
      )}

      {!projectId ? (
        <div className="empty-state">
          <h3>No project selected.</h3>
          <p>Select or create a project to manage milestones.</p>
        </div>
      ) : loading && !milestones.length ? (
        <p role="status" className="module-status">
          Loading milestones…
        </p>
      ) : !milestones.length ? (
        <div className="empty-state">
          <h3>No milestones yet.</h3>
          <p>
            Group {activeProject?.name ?? "project"} issues into target
            milestones to track release readiness.
          </p>
          {canWrite && (
            <button
              type="button"
              className="primary"
              onClick={() => openDialog(null)}
            >
              New milestone
            </button>
          )}
        </div>
      ) : (
        <>
          <div className="milestone-cards">
            {milestones.map((milestone) => {
              const pct = milestone.totalTasks
                ? Math.round(
                    (milestone.completedTasks / milestone.totalTasks) * 100,
                  )
                : 0;
              const isSelected = selectedMilestone?.id === milestone.id;
              return (
                <div
                  key={milestone.id}
                  className={`milestone-card${isSelected ? " is-selected" : ""}`}
                >
                  <div className="milestone-card-head">
                    <button
                      type="button"
                      className="milestone-select-btn"
                      aria-pressed={isSelected}
                      onClick={() => setSelectedId(milestone.id)}
                    >
                      <strong>{milestone.name}</strong>
                      <span className="milestone-target-date">
                        {milestone.targetDate
                          ? `Target ${milestone.targetDate}`
                          : "No target date"}
                      </span>
                    </button>
                    <span
                      className={`milestone-status-badge status-${milestone.status}`}
                    >
                      {milestone.status}
                    </span>
                  </div>
                  {milestone.description && (
                    <p className="milestone-description">
                      {milestone.description}
                    </p>
                  )}
                  <div className="milestone-card-meta">
                    <span>
                      {milestone.completedTasks} / {milestone.totalTasks} done (
                      {pct}%)
                    </span>
                  </div>
                  <div
                    className="cycle-progress"
                    role="progressbar"
                    aria-valuenow={pct}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-label={`${milestone.name} progress`}
                  >
                    <span style={{ width: `${pct}%` }} />
                  </div>
                  {canWrite && (
                    <div className="milestone-card-actions">
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => openDialog(milestone)}
                      >
                        Edit milestone
                      </button>
                      <button
                        type="button"
                        className="quiet danger"
                        disabled={saving}
                        onClick={() => void remove(milestone)}
                      >
                        Delete milestone
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {selectedMilestone && (
            <div className="milestone-issues-panel">
              <div className="cycle-issues-heading">
                <h2>{selectedMilestone.name} issues</h2>
                {selectedMilestone.targetDate && (
                  <span className="record-caption">
                    Target {selectedMilestone.targetDate}
                  </span>
                )}
              </div>
              <IssueTracker
                key={`${projectId}:${selectedMilestone.id}`}
                actions={actions}
                Dialog={Dialog}
                projectId={projectId}
                workflow={workflow ?? defaultWorkflow}
                members={members}
                labels={labels}
                milestones={milestones}
                view={issueView}
                change={setIssueView}
                revision={revision + (records?.revision ?? 0)}
                lockedFilters={{
                  milestoneId: selectedMilestone.id,
                  includeTriage: false,
                }}
                openTask={(task: Row) =>
                  records?.open({
                    module: "projects",
                    type: "task",
                    id: task.id,
                  })
                }
                onCreate={onCreateTask}
                emptyMessage="No issues assigned to this milestone yet."
              />
            </div>
          )}
        </>
      )}

      <Dialog
        ref={dialog}
        aria-labelledby="milestone-dialog-title"
        aria-busy={saving}
        onCancel={(event) => {
          if (saving) event.preventDefault();
        }}
      >
        <form
          key={formKey}
          onSubmit={(event) => {
            event.preventDefault();
            void save(event.currentTarget);
          }}
        >
          <h2 id="milestone-dialog-title">
            {editing ? "Edit milestone" : "New milestone"}
          </h2>
          <fieldset className="record-fields" disabled={saving}>
            <label>
              Milestone name
              <input
                name="name"
                required
                maxLength={120}
                defaultValue={editing?.name ?? ""}
                autoFocus
              />
            </label>
            <label>
              Description
              <textarea
                name="description"
                maxLength={4000}
                defaultValue={editing?.description ?? ""}
              />
            </label>
            <div className="record-field-pair">
              <label>
                Target date
                <input
                  name="targetDate"
                  type="date"
                  defaultValue={editing?.targetDate ?? ""}
                />
              </label>
              <label>
                Status
                <select
                  name="status"
                  aria-label="Milestone status"
                  defaultValue={editing?.status ?? "planned"}
                >
                  {milestoneStatuses.map((status) => (
                    <option key={status} value={status}>
                      {status}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          </fieldset>
          {formError && <p role="alert">{formError}</p>}
          <div className="dialog-actions">
            <button
              type="button"
              className="quiet"
              disabled={saving}
              onClick={() => dialog.current?.close()}
            >
              Cancel
            </button>
            <button className="primary" disabled={saving}>
              {saving ? "Saving…" : "Save milestone"}
            </button>
          </div>
        </form>
      </Dialog>
    </section>
  );
}
