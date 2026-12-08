import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import {
  CompleteCycleResult,
  LabelRecord,
  ProjectCycle,
  type TaskSearchRow,
  type WorkspaceMember,
} from "@owneverything/contracts";
import type { ActionClient, ModulePageProps } from "@owneverything/core/web";
import { Plus } from "@phosphor-icons/react/Plus";
import { IssueTracker, IssueViewState, type IssueView } from "./issue-views.tsx";
import { localDate } from "./use-task-query.ts";
import { defaultWorkflow } from "./workflow-web.ts";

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
  onCreateTask,
  onCyclesChanged,
}: {
  actions: ActionClient;
  records: ModulePageProps["records"];
  Dialog: ModulePageProps["Dialog"];
  members: Member[];
  labels: Label[];
  projectId?: string;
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
        `Completed ${result.completedCycle.name}${result.rolledOverCount ? ` · Rolled over ${result.rolledOverCount} unfinished ${result.rolledOverCount === 1 ? "issue" : "issues"}` : ""}.`,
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

  if (!canRead) return <p>Your role does not include project access.</p>;

  const groups: Array<{ title: string; items: Cycle[] }> = [
    { title: "Active cycle", items: activeCycle ? [activeCycle] : [] },
    { title: "Upcoming", items: upcomingCycles },
    { title: "Completed", items: completedCycles },
  ];

  return (
    <section className="module-page cycles-view" aria-labelledby="cycles-title">
      <div className="page-heading">
        <div>
          <h1 id="cycles-title">Cycles</h1>
          <p>
            Time-boxed workspace sprints with automatic rollover for unfinished
            work.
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
          {canWrite && (
            <button
              type="button"
              className="primary"
              onClick={() => {
                setCreateFormKey((k) => k + 1);
                setFormError("");
                createDialog.current?.showModal();
              }}
            >
              <Plus size={16} />
              New cycle
            </button>
          )}
        </div>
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

      {loading && !cycles.length ? (
        <p role="status" className="module-status">
          Loading cycles…
        </p>
      ) : !cycles.length ? (
        <div className="empty-state">
          <h3>No cycles yet.</h3>
          <p>
            Create your first cycle to focus the team on a shared sprint window.
          </p>
          {canWrite && (
            <button
              type="button"
              className="primary"
              onClick={() => {
                setCreateFormKey((k) => k + 1);
                setFormError("");
                createDialog.current?.showModal();
              }}
            >
              New cycle
            </button>
          )}
        </div>
      ) : (
        <>
          <div className="cycles-groups">
            {groups.map((group) =>
              group.items.length ? (
                <section
                  key={group.title}
                  className="cycle-group"
                  aria-label={group.title}
                >
                  <h2 className="cycle-group-title">{group.title}</h2>
                  <div className="cycle-cards">
                    {group.items.map((cycle) => {
                      const pct = cycle.totalTasks
                        ? Math.round(
                            (cycle.completedTasks / cycle.totalTasks) * 100,
                          )
                        : 0;
                      const isSelected = selectedCycle?.id === cycle.id;
                      return (
                        <div
                          key={cycle.id}
                          className={`cycle-card${isSelected ? " is-selected" : ""}`}
                        >
                          <div className="cycle-card-head">
                            <button
                              type="button"
                              className="cycle-select-btn"
                              aria-pressed={isSelected}
                              onClick={() => setSelectedId(cycle.id)}
                            >
                              <strong>{cycle.name}</strong>
                              <span className="cycle-dates">
                                {cycle.startDate} → {cycle.endDate}
                              </span>
                            </button>
                            <span
                              className={`cycle-status-badge status-${cycle.status}`}
                            >
                              {cycle.status}
                            </span>
                          </div>
                          <div className="cycle-card-meta">
                            <span>
                              {cycle.completedTasks} / {cycle.totalTasks} done (
                              {pct}%)
                            </span>
                            {cycle.autoRollover && (
                              <span className="cycle-rollover-badge">
                                Auto-rollover
                              </span>
                            )}
                          </div>
                          <div
                            className="cycle-progress"
                            role="progressbar"
                            aria-valuenow={pct}
                            aria-valuemin={0}
                            aria-valuemax={100}
                            aria-label={`${cycle.name} progress`}
                          >
                            <span style={{ width: `${pct}%` }} />
                          </div>
                          {canWrite && cycle.status !== "completed" && (
                            <div className="cycle-card-actions">
                              {cycle.status === "upcoming" && (
                                <button
                                  type="button"
                                  disabled={saving || Boolean(activeCycle)}
                                  title={
                                    activeCycle
                                      ? "Complete the active cycle first"
                                      : undefined
                                  }
                                  onClick={() => void activate(cycle)}
                                >
                                  Activate cycle
                                </button>
                              )}
                              <button
                                type="button"
                                className={
                                  cycle.status === "active" ? "primary" : ""
                                }
                                disabled={saving}
                                onClick={() => openComplete(cycle)}
                              >
                                Complete cycle
                              </button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </section>
              ) : null,
            )}
          </div>

          {selectedCycle && (
            <div className="cycle-issues-panel">
              <div className="cycle-issues-heading">
                <h2>{selectedCycle.name} issues</h2>
                <span className="record-caption">
                  {selectedCycle.startDate} – {selectedCycle.endDate}
                </span>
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
                emptyMessage="No issues assigned to this cycle yet."
              />
            </div>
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
              Cycle name (optional)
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
              Auto-rollover unfinished issues on completion
            </label>
          </fieldset>
          {formError && <p role="alert">{formError}</p>}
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
                ? "issue"
                : "issues"}{" "}
              will roll over when this cycle completes.
            </p>
            <fieldset className="record-fields" disabled={saving}>
              <label>
                Roll over unfinished issues to
                <select
                  aria-label="Rollover target cycle"
                  value={targetChoice}
                  onChange={(event) => setTargetChoice(event.target.value)}
                >
                  {upcomingCycles
                    .filter((c) => c.id !== completing.id)
                    .map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name} ({c.startDate} – {c.endDate})
                      </option>
                    ))}
                  <option value="backlog">Backlog (clear cycle)</option>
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
            {formError && <p role="alert">{formError}</p>}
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
