import { useCallback, useEffect, useRef, useState } from "react";
import { z } from "zod";
import {
  LabelRecord,
  ProjectMilestone,
  ProjectRecord,
  type TaskSearchRow,
  type WorkspaceMember,
} from "@owneverything/contracts";
import { formatDay } from "@owneverything/core/web";
import type { ActionClient, ModulePageProps } from "@owneverything/core/web";
import { CheckCircle } from "@phosphor-icons/react/CheckCircle";
import { Flag } from "@phosphor-icons/react/Flag";
import { Plus } from "@phosphor-icons/react/Plus";
import {
  IssueTracker,
  IssueViewState,
  Progress,
  type IssueView,
} from "./issue-views.tsx";
import {
  defaultWorkflow,
  sentenceCase,
  stateBadge,
  useWorkflow,
} from "./workflow-web.ts";
import { Owen } from "@owneverything/ui";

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
  confirm,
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
  confirm: ModulePageProps["confirm"];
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
    if (
      !(await confirm?.({
        title: "Delete milestone",
        message: `Delete “${milestone.name}”? Its tasks stay in the project without a milestone.`,
        confirmLabel: "Delete milestone",
        tone: "danger",
      }))
    )
      return;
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

  if (!canRead)
    return (
      <p className="module-empty">Your role does not include project access.</p>
    );

  return (
    <section
      className="module-page milestones-view"
      aria-labelledby="milestones-title"
    >
      <header className="view-header">
        <div className="view-header-title">
          <h1 id="milestones-title">Milestones</h1>
          <label className="select-prefixed">
            <span>Project</span>
            <select
              className="quiet"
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
          {/* An empty view offers the same action in its empty state instead. */}
          {canWrite && projectId && milestones.length > 0 && (
            <button
              type="button"
              className="primary"
              onClick={() => openDialog(null)}
            >
              <Plus size={14} weight="bold" aria-hidden="true" />
              New milestone
            </button>
          )}
        </div>
      </header>

      {error && (
        <p role="alert" className="notice danger projects-view-notice">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="notice success projects-view-notice">
          <CheckCircle size={16} aria-hidden="true" />
          <span>{notice}</span>
        </p>
      )}

      {!projectId ? (
        <div className="view-body">
          <div className="empty-state">
            <Flag size={20} aria-hidden="true" />
            <h2>No project selected</h2>
            <p>Milestones belong to a project. Create a project to add one.</p>
          </div>
        </div>
      ) : loading && !milestones.length ? (
        <p role="status" className="module-status">
          <Owen state="spin" className="oe-owen-inline" />
          Loading milestones…
        </p>
      ) : error && !milestones.length ? null : !milestones.length ? (
        <div className="view-body">
          <div className="empty-state">
            <Flag size={20} aria-hidden="true" />
            <h2>No milestones yet</h2>
            <p>
              A milestone groups {activeProject?.name ?? "project"} tasks
              around a target date and shows how many are done.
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
        </div>
      ) : (
        <>
          <div className="view-body projects-plan-list projects-fit">
            <table className="list-table projects-table" aria-label="Milestones">
              <thead>
                <tr>
                  <th>Milestone</th>
                  <th className="projects-col-dates col-secondary">
                    Target date
                  </th>
                  <th className="projects-col-status">Status</th>
                  <th className="projects-col-progress">Progress</th>
                </tr>
              </thead>
              <tbody>
                {milestones.map((milestone) => {
                  const isSelected = selectedMilestone?.id === milestone.id;
                  return (
                    <tr
                      key={milestone.id}
                      className={isSelected ? "selected" : undefined}
                    >
                      <td>
                        <div className="projects-inline">
                          <button
                            type="button"
                            className="record-link"
                            aria-pressed={isSelected}
                            onClick={() => setSelectedId(milestone.id)}
                          >
                            <span>{milestone.name}</span>
                          </button>
                          {milestone.description && (
                            <span
                              className="projects-row-detail"
                              title={milestone.description}
                            >
                              {milestone.description}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="muted col-secondary">
                        {milestone.targetDate ? (
                          <time dateTime={milestone.targetDate}>
                            {formatDay(milestone.targetDate)}
                          </time>
                        ) : (
                          "No date"
                        )}
                      </td>
                      <td>
                        <span className={stateBadge(milestone.status)}>
                          {sentenceCase(milestone.status)}
                        </span>
                      </td>
                      <td>
                        <Progress
                          name={milestone.name}
                          done={milestone.completedTasks}
                          total={milestone.totalTasks}
                        />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {selectedMilestone && (
            <>
              <div className="projects-plan-heading">
                <h2>{selectedMilestone.name} tasks</h2>
                {canWrite && (
                  <div className="toolbar-actions">
                    <button
                      type="button"
                      className="quiet"
                      disabled={saving}
                      onClick={() => openDialog(selectedMilestone)}
                    >
                      Edit milestone
                    </button>
                  </div>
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
                emptyTitle="No tasks in this milestone yet"
              />
            </>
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
                      {sentenceCase(status)}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          </fieldset>
          {formError && (
            <p role="alert" className="form-error">
              {formError}
            </p>
          )}
          <div className="dialog-actions">
            {editing && (
              <button
                type="button"
                className="danger"
                disabled={saving}
                onClick={() => {
                  dialog.current?.close();
                  void remove(editing);
                }}
              >
                Delete milestone
              </button>
            )}
            <button
              type="button"
              className="quiet"
              disabled={saving}
              onClick={() => dialog.current?.close()}
            >
              Cancel
            </button>
            <button className="primary" disabled={saving}>
              {saving
                ? "Saving…"
                : editing
                  ? "Save milestone"
                  : "Create milestone"}
            </button>
          </div>
        </form>
      </Dialog>
    </section>
  );
}
