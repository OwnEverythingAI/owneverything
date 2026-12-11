import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import {
  CompleteCycleResult,
  LabelRecord,
  ProjectCycle,
  type TaskSearchRow,
  type WorkspaceMember,
} from "@owneverything/contracts";
import { formatDay } from "@owneverything/core/web";
import type { ActionClient, ModulePageProps } from "@owneverything/core/web";
import { CheckCircle } from "@phosphor-icons/react/CheckCircle";
import { ListChecks } from "@phosphor-icons/react/ListChecks";
import { Plus } from "@phosphor-icons/react/Plus";
import {
  IssueTracker,
  IssueViewState,
  Progress,
  type IssueView,
} from "./issue-views.tsx";
import { localDate } from "./use-task-query.ts";
import { defaultWorkflow, sentenceCase, stateBadge } from "./workflow-web.ts";
import { Owen } from "@owneverything/ui";

type Cycle = z.infer<typeof ProjectCycle>;
type Member = z.infer<typeof WorkspaceMember>;
type Label = z.infer<typeof LabelRecord>;
type Row = z.infer<typeof TaskSearchRow>;

const LIVE_INVALIDATION_EVENT = "owneverything:invalidation";
const errorText = (cause: unknown) =>
  cause instanceof Error ? cause.message : "Unable to update cycles";

function addDays(dateStr: string, days: number): string {
  const date = new Date(`${dateStr}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export function CyclesView({
  actions,
  records,
  Dialog = "dialog",
  members,
  labels,
  projectId,
  projectName,
  onCreateTask,
  onCyclesChanged,
}: {
  actions: ActionClient;
  records: ModulePageProps["records"];
  Dialog: ModulePageProps["Dialog"];
  members: Member[];
  labels: Label[];
  /** Limits the task list, not the cycles, to one project. */
  projectId?: string;
  projectName?: string;
  onCreateTask(): void;
  onCyclesChanged?(): void;
}) {
  const canRead = actions.permissions.includes("project:read");
  const canWrite = actions.permissions.includes("project:write");
  const [cycles, setCycles] = useState<Cycle[]>([]);
  const [selectedId, setSelectedId] = useState<string>("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [formError, setFormError] = useState("");
  const [notice, setNotice] = useState("");
  const [revision, setRevision] = useState(0);
  const [issueView, setIssueView] = useState<IssueView>(() =>
    IssueViewState.parse({ layout: "list" }),
  );
  const [completing, setCompleting] = useState<Cycle | null>(null);
  const [targetChoice, setTargetChoice] = useState<string>("auto");
  const [activateTarget, setActivateTarget] = useState(true);

  const createDialog = useRef<HTMLDialogElement>(null);
  const completeDialog = useRef<HTMLDialogElement>(null);
  const [createFormKey, setCreateFormKey] = useState(0);
  const today = useMemo(() => localDate(), []);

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
    if (!canRead) return;
    setLoading(true);
    setError("");
    try {
      const rows = z.array(ProjectCycle).parse(
        await actions.execute("projects.cycle.list", { limit: 100 }),
      );
      setCycles(rows);
      setSelectedId((previous) => {
        if (previous && rows.some((c) => c.id === previous)) return previous;
        const active = rows.find((c) => c.status === "active");
        const upcoming = rows.find((c) => c.status === "upcoming");
        return (active ?? upcoming ?? rows[0])?.id ?? "";
      });
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setLoading(false);
    }
  }, [actions, canRead]);

  useEffect(() => {
    void load();
  }, [load, revision, records?.revision]);

  const activeCycle = cycles.find((c) => c.status === "active");
  const upcomingCycles = cycles.filter((c) => c.status === "upcoming");
  const completedCycles = cycles.filter((c) => c.status === "completed");
  const selectedCycle = cycles.find((c) => c.id === selectedId) ?? null;

  async function handleCreate(form: HTMLFormElement) {
    if (saving) return;
    setSaving(true);
    setFormError("");
    const data = new FormData(form);
    const name = String(data.get("name") ?? "").trim();
    const startDate = String(data.get("startDate") ?? "").trim();
    const endDate = String(data.get("endDate") ?? "").trim();
    const status = String(data.get("status") ?? "upcoming") as
      | "upcoming"
      | "active";
    const autoRollover = data.get("autoRollover") === "on";
    try {
      const created = ProjectCycle.parse(
        await actions.execute(
          "projects.cycle.create",
          {
            ...(name ? { name } : {}),
            startDate,
            endDate,
            status,
            autoRollover,
          },
          crypto.randomUUID(),
        ),
      );
      setSelectedId(created.id);
      createDialog.current?.close();
      setNotice(`Created ${created.name}.`);
      setRevision((v) => v + 1);
      onCyclesChanged?.();
    } catch (cause) {
      setFormError(errorText(cause));
    } finally {
      setSaving(false);
    }
  }

  async function activate(cycle: Cycle) {
    if (saving) return;
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const updated = ProjectCycle.parse(
        await actions.execute(
          "projects.cycle.update",
          {
            id: cycle.id,
            expectedVersion: cycle.version,
            status: "active",
          },
          crypto.randomUUID(),
        ),
      );
      setNotice(`${updated.name} is now active.`);
      setRevision((v) => v + 1);
      onCyclesChanged?.();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setSaving(false);
    }
  }

  function openComplete(cycle: Cycle) {
    setCompleting(cycle);
    const nextUpcoming = upcomingCycles.find((c) => c.id !== cycle.id);
    setTargetChoice(nextUpcoming ? nextUpcoming.id : "backlog");
    setActivateTarget(Boolean(nextUpcoming));
    setFormError("");
    completeDialog.current?.showModal();
  }

  async function submitComplete() {
    if (!completing || saving) return;
    setSaving(true);
    setFormError("");
    try {
      const targetCycleId =
        targetChoice === "backlog"
          ? null
          : targetChoice === "auto"
            ? undefined
            : targetChoice;
      const result = CompleteCycleResult.parse(
        await actions.execute(
          "projects.cycle.complete",
          {
            id: completing.id,
            expectedVersion: completing.version,
            ...(targetCycleId !== undefined ? { targetCycleId } : {}),
            activateTarget: targetChoice !== "backlog" && activateTarget,
          },
          crypto.randomUUID(),
        ),
      );
      completeDialog.current?.close();
      setCompleting(null);
      setNotice(
        `Completed ${result.completedCycle.name}${result.rolledOverCount ? ` · Rolled over ${result.rolledOverCount} unfinished ${result.rolledOverCount === 1 ? "task" : "tasks"}` : ""}.`,
      );
      if (result.targetCycle) setSelectedId(result.targetCycle.id);
      setRevision((v) => v + 1);
      onCyclesChanged?.();
    } catch (cause) {
      setFormError(errorText(cause));
    } finally {
      setSaving(false);
    }
  }

  if (!canRead)
    return (
      <p className="module-empty">Your role does not include project access.</p>
    );

  // Active first, then what is planned, then what is done.
  const ordered = [
    ...(activeCycle ? [activeCycle] : []),
    ...upcomingCycles,
    ...completedCycles,
  ];
  function openCreate() {
    setCreateFormKey((k) => k + 1);
    setFormError("");
    createDialog.current?.showModal();
  }

  return (
    <section className="module-page cycles-view" aria-labelledby="cycles-title">
      <header className="view-header">
        <div className="view-header-title">
          <h1 id="cycles-title">Cycles</h1>
          {projectId && projectName && (
            <span className="view-header-meta">Tasks in {projectName}</span>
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
          {/* An empty view offers the same action in its empty state instead. */}
          {canWrite && cycles.length > 0 && (
            <button type="button" className="primary" onClick={openCreate}>
              <Plus size={14} weight="bold" aria-hidden="true" />
              New cycle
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

      {loading && !cycles.length ? (
        <p role="status" className="module-status">
          <Owen state="spin" className="oe-owen-inline" />
          Loading cycles…
        </p>
      ) : error && !cycles.length ? null : !cycles.length ? (
        <div className="view-body">
          <div className="empty-state">
            <ListChecks size={20} aria-hidden="true" />
            <h2>No cycles yet</h2>
            <p>
              A cycle is a fixed window of work, such as a two-week sprint.
              Unfinished tasks can roll over when it ends.
            </p>
            {canWrite && (
              <button type="button" className="primary" onClick={openCreate}>
                New cycle
              </button>
            )}
          </div>
        </div>
      ) : (
        <>
          <div className="view-body projects-plan-list projects-fit">
            <table className="list-table projects-table" aria-label="Cycles">
              <thead>
                <tr>
                  <th>Cycle</th>
                  <th className="projects-col-dates col-secondary">Dates</th>
                  <th className="projects-col-status">Status</th>
                  <th className="projects-col-progress">Progress</th>
                  <th className="projects-col-status col-optional">
                    Rollover
                  </th>
                </tr>
              </thead>
              <tbody>
                {ordered.map((cycle) => {
                  const isSelected = selectedCycle?.id === cycle.id;
                  return (
                    <tr
                      key={cycle.id}
                      className={isSelected ? "selected" : undefined}
                    >
                      <td>
                        <button
                          type="button"
                          className="record-link"
                          aria-pressed={isSelected}
                          onClick={() => setSelectedId(cycle.id)}
                        >
                          <span>{cycle.name}</span>
                        </button>
                      </td>
                      <td className="muted col-secondary">
                        <time dateTime={cycle.startDate}>
                          {formatDay(cycle.startDate)}
                        </time>{" "}
                        –{" "}
                        <time dateTime={cycle.endDate}>
                          {formatDay(cycle.endDate)}
                        </time>
                      </td>
                      <td>
                        <span className={stateBadge(cycle.status)}>
                          {sentenceCase(cycle.status)}
                        </span>
                      </td>
                      <td>
                        <Progress
                          name={cycle.name}
                          done={cycle.completedTasks}
                          total={cycle.totalTasks}
                        />
                      </td>
                      <td className="muted col-optional">
                        {cycle.autoRollover ? "Rolls over" : "—"}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {selectedCycle && (
            <>
              <div className="projects-plan-heading">
                <h2>{selectedCycle.name} tasks</h2>
                {canWrite && selectedCycle.status !== "completed" && (
                  <div className="toolbar-actions">
                    {selectedCycle.status === "upcoming" && (
                      <button
                        type="button"
                        className="quiet"
                        disabled={saving || Boolean(activeCycle)}
                        title={
                          activeCycle
                            ? "Complete the active cycle first"
                            : undefined
                        }
                        onClick={() => void activate(selectedCycle)}
                      >
                        Activate cycle
                      </button>
                    )}
                    <button
                      type="button"
                      className="quiet"
                      disabled={saving}
                      onClick={() => openComplete(selectedCycle)}
                    >
                      Complete cycle
                    </button>
                  </div>
                )}
              </div>
              <IssueTracker
                key={`${selectedCycle.id}:${projectId ?? "all"}`}
                actions={actions}
                Dialog={Dialog}
                {...(projectId ? { projectId } : {})}
                workflow={defaultWorkflow}
                members={members}
                labels={labels}
                cycles={cycles}
                view={issueView}
                change={setIssueView}
                revision={revision + (records?.revision ?? 0)}
                lockedFilters={{ cycleId: selectedCycle.id, includeTriage: false }}
                openTask={(task: Row) =>
                  records?.open({
                    module: "projects",
                    type: "task",
                    id: task.id,
                  })
                }
                onCreate={onCreateTask}
                emptyTitle={
                  projectId && projectName
                    ? `No tasks from ${projectName} in this cycle`
                    : "No tasks in this cycle yet"
                }
              />
            </>
          )}
        </>
      )}

      <Dialog
        ref={createDialog}
        aria-labelledby="create-cycle-title"
        aria-busy={saving}
        onCancel={(event) => {
          if (saving) event.preventDefault();
        }}
      >
        <form
          key={createFormKey}
          onSubmit={(event) => {
            event.preventDefault();
            void handleCreate(event.currentTarget);
          }}
        >
          <h2 id="create-cycle-title">New cycle</h2>
          <fieldset className="record-fields" disabled={saving}>
            <label>
              Cycle name
              <input
                name="name"
                maxLength={100}
                placeholder={`Cycle ${cycles.length + 1}`}
                autoFocus
              />
            </label>
            <div className="record-field-pair">
              <label>
                Start date
                <input
                  name="startDate"
                  type="date"
                  required
                  defaultValue={today}
                />
              </label>
              <label>
                End date
                <input
                  name="endDate"
                  type="date"
                  required
                  defaultValue={addDays(today, 13)}
                />
              </label>
            </div>
            <label>
              Status
              <select
                name="status"
                aria-label="Cycle status"
                defaultValue={activeCycle ? "upcoming" : "active"}
              >
                <option value="upcoming">Upcoming</option>
                <option value="active" disabled={Boolean(activeCycle)}>
                  Active{activeCycle ? " (another cycle is active)" : ""}
                </option>
              </select>
            </label>
            <label className="checkbox-label">
              <input type="checkbox" name="autoRollover" defaultChecked />
              Roll unfinished tasks over when the cycle completes
            </label>
          </fieldset>
          {formError && (
            <p role="alert" className="form-error">
              {formError}
            </p>
          )}
          <div className="dialog-actions">
            <button
              type="button"
              className="quiet"
              disabled={saving}
              onClick={() => createDialog.current?.close()}
            >
              Cancel
            </button>
            <button className="primary" disabled={saving}>
              {saving ? "Creating…" : "Create cycle"}
            </button>
          </div>
        </form>
      </Dialog>

      <Dialog
        ref={completeDialog}
        aria-labelledby="complete-cycle-title"
        aria-busy={saving}
        onCancel={(event) => {
          if (saving) event.preventDefault();
        }}
      >
        {completing && (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void submitComplete();
            }}
          >
            <h2 id="complete-cycle-title">Complete {completing.name}</h2>
            <p className="record-caption">
              {Math.max(0, completing.totalTasks - completing.completedTasks)}{" "}
              unfinished{" "}
              {completing.totalTasks - completing.completedTasks === 1
                ? "task"
                : "tasks"}{" "}
              will roll over when this cycle completes.
            </p>
            <fieldset className="record-fields" disabled={saving}>
              <label>
                Roll over unfinished tasks to
                <select
                  aria-label="Rollover target cycle"
                  value={targetChoice}
                  onChange={(event) => setTargetChoice(event.target.value)}
                >
                  {upcomingCycles
                    .filter((c) => c.id !== completing.id)
                    .map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name} ({formatDay(c.startDate)} –{" "}
                        {formatDay(c.endDate)})
                      </option>
                    ))}
                  <option value="backlog">No cycle</option>
                </select>
              </label>
              {targetChoice !== "backlog" && (
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={activateTarget}
                    onChange={(event) =>
                      setActivateTarget(event.target.checked)
                    }
                  />
                  Start next cycle immediately
                </label>
              )}
            </fieldset>
            {formError && (
              <p role="alert" className="form-error">
                {formError}
              </p>
            )}
            <div className="dialog-actions">
              <button
                type="button"
                className="quiet"
                disabled={saving}
                onClick={() => completeDialog.current?.close()}
              >
                Cancel
              </button>
              <button className="primary" disabled={saving}>
                {saving ? "Completing…" : "Complete cycle"}
              </button>
            </div>
          </form>
        )}
      </Dialog>
    </section>
  );
}
