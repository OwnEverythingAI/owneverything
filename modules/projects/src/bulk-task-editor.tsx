import { useEffect, useRef, useState, type ReactNode } from "react";
import { z } from "zod";
import {
  BulkTaskChanges,
  ProjectCycle,
  ProjectMilestone,
  TaskRecord,
  WorkspaceMember,
  type TaskSearchRow,
} from "@owneverything/contracts";
import { formatDay } from "@owneverything/core/web";
import type { ActionClient, ModulePageProps } from "@owneverything/core/web";
import { defaultWorkflow, priorityNames, useWorkflow } from "./workflow-web.ts";
import { Owen } from "@owneverything/ui";

type Row = z.infer<typeof TaskSearchRow>;
type Member = z.infer<typeof WorkspaceMember>;
type Cycle = z.infer<typeof ProjectCycle>;
type Milestone = z.infer<typeof ProjectMilestone>;

export function BulkTaskEditor({
  actions,
  selected,
  Dialog = "dialog",
  clear,
  saved,
  children,
}: {
  actions: ActionClient;
  selected: Row[];
  Dialog: ModulePageProps["Dialog"];
  clear(): void;
  saved(count: number): void;
  /** One-field changes a list offers in the bar, before the full editor. */
  children?: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [opened, setOpened] = useState(false);
  const [status, setStatus] = useState("");
  const [priority, setPriority] = useState("");
  const [assignee, setAssignee] = useState("keep");
  const [cycle, setCycle] = useState("keep");
  const [milestone, setMilestone] = useState("keep");
  const [changeDue, setChangeDue] = useState(false);
  const [dueDate, setDueDate] = useState("");
  const [members, setMembers] = useState<Member[]>([]);
  const [cycles, setCycles] = useState<Cycle[]>([]);
  const [milestones, setMilestones] = useState<Milestone[]>([]);
  const [after, setAfter] = useState<string>();
  const [membersBusy, setMembersBusy] = useState(false);
  const [memberError, setMemberError] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [review, setReview] = useState<Row[]>([]);
  const pending = useRef<{ fingerprint: string; key: string } | null>(null);
  const canReadMembers = actions.permissions.includes("member:read");
  const projectIds = [...new Set(review.map((task) => task.projectId))];
  const singleProjectId = projectIds.length === 1 ? projectIds[0] : undefined;
  const single = useWorkflow(actions, opened && singleProjectId ? singleProjectId : null);
  const statusOptions = (single.workflow ?? defaultWorkflow).statuses;

  useEffect(() => {
    if (!opened) return;
    let active = true;
    void actions
      .execute("projects.cycle.list", { limit: 100 })
      .then((value) => {
        if (active) setCycles(z.array(ProjectCycle).parse(value));
      })
      .catch(() => {
        if (active) setCycles([]);
      });
    if (singleProjectId) {
      void actions
        .execute("projects.milestone.list", {
          projectId: singleProjectId,
          limit: 100,
        })
        .then((value) => {
          if (active) setMilestones(z.array(ProjectMilestone).parse(value));
        })
        .catch(() => {
          if (active) setMilestones([]);
        });
    } else {
      setMilestones([]);
    }
    return () => {
      active = false;
    };
  }, [actions, opened, singleProjectId]);

  useEffect(() => {
    if (!opened || !canReadMembers) return;
    let active = true;
    setMembers([]);
    setAfter(undefined);
    setMembersBusy(true);
    setMemberError("");
    void actions
      .execute("workspace.member.list", { limit: 100 })
      .then((value) => {
        const rows = z.array(WorkspaceMember).parse(value);
        if (active) {
          setMembers(rows);
          setAfter(rows.length === 100 ? rows.at(-1)?.id : undefined);
        }
      })
      .catch((cause) => {
        if (active)
          setMemberError(
            cause instanceof Error ? cause.message : "Unable to load members",
          );
      })
      .finally(() => {
        if (active) setMembersBusy(false);
      });
    return () => {
      active = false;
    };
  }, [actions, opened, canReadMembers]);
  async function moreMembers() {
    if (!after || membersBusy) return;
    setMembersBusy(true);
    setMemberError("");
    try {
      const rows = z
        .array(WorkspaceMember)
        .parse(
          await actions.execute("workspace.member.list", { limit: 100, after }),
        );
      setMembers((old) => [
        ...old,
        ...rows.filter((row) => !old.some((member) => member.id === row.id)),
      ]);
      setAfter(rows.length === 100 ? rows.at(-1)?.id : undefined);
    } catch (cause) {
      setMemberError(
        cause instanceof Error ? cause.message : "Unable to load members",
      );
    } finally {
      setMembersBusy(false);
    }
  }
  function open() {
    setReview(selected);
    setStatus("");
    setPriority("");
    setAssignee("keep");
    setCycle("keep");
    setMilestone("keep");
    setChangeDue(false);
    setDueDate("");
    setError("");
    pending.current = null;
    setOpened(true);
    dialog.current?.showModal();
  }
  async function apply() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const changes = BulkTaskChanges.parse({
        ...(status ? { status } : {}),
        ...(priority ? { priority } : {}),
        ...(assignee !== "keep" ? { assigneeId: assignee || null } : {}),
        ...(cycle !== "keep" ? { cycleId: cycle || null } : {}),
        ...(milestone !== "keep" ? { milestoneId: milestone || null } : {}),
        ...(changeDue ? { dueDate: dueDate || null } : {}),
      });
      const input = {
        tasks: review.map((task) => ({
          id: task.id,
          expectedVersion: task.version,
        })),
        changes,
      };
      const fingerprint = JSON.stringify(input);
      if (pending.current?.fingerprint !== fingerprint)
        pending.current = { fingerprint, key: crypto.randomUUID() };
      const rows = z
        .array(TaskRecord)
        .parse(
          await actions.execute(
            "projects.task.bulkUpdate",
            input,
            pending.current.key,
          ),
        );
      pending.current = null;
      dialog.current?.close();
      saved(rows.length);
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Unable to update tasks",
      );
    } finally {
      setBusy(false);
    }
  }
  const hasChanges = Boolean(
    status ||
      priority ||
      assignee !== "keep" ||
      cycle !== "keep" ||
      milestone !== "keep" ||
      changeDue,
  );
  return (
    <>
      {selected.length > 0 && (
        <div
          className="work-queue-selection"
          role="group"
          aria-label="Selected tasks"
        >
          <strong>{selected.length} selected</strong>
          {children}
          <button type="button" onClick={open}>
            Edit selected tasks
          </button>
          <button type="button" className="quiet" onClick={clear}>
            Clear task selection
          </button>
          <span>Up to 50 tasks per change</span>
        </div>
      )}
      <Dialog
        ref={dialog}
        className="record-dialog"
        aria-labelledby="bulk-task-title"
        aria-busy={busy}
        onClose={() => setOpened(false)}
        onCancel={(event) => {
          if (busy) event.preventDefault();
        }}
      >
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void apply();
          }}
        >
          <h2 id="bulk-task-title">
            Edit {review.length} selected {review.length === 1 ? "task" : "tasks"}
          </h2>
          <p className="record-caption">
            Only the fields you change are updated. The tasks save together,
            or not at all if one was edited after you selected it.
          </p>
          <fieldset className="record-fields" disabled={busy}>
            <label>
              Status
              <select
                aria-label="Bulk task status"
                value={status}
                onChange={(event) => setStatus(event.target.value)}
              >
                <option value="">Keep each task's status</option>
                {statusOptions.map((option) => (
                  <option key={option.key} value={option.key}>
                    {option.name}
                  </option>
                ))}
              </select>
            </label>
            {projectIds.length > 1 && (
              <p className="record-caption">
                Statuses come from the default workflow. If a selected
                project's workflow lacks the chosen status, nothing is saved.
              </p>
            )}
            <label>
              Priority
              <select
                aria-label="Bulk task priority"
                value={priority}
                onChange={(event) => setPriority(event.target.value)}
              >
                <option value="">Keep each task's priority</option>
                {Object.entries(priorityNames).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Assignee
              <select
                aria-label="Bulk task assignee"
                value={assignee}
                onChange={(event) => setAssignee(event.target.value)}
              >
                <option value="keep">Keep each task's assignee</option>
                <option value="">Unassigned</option>
                {members.map((member) => (
                  <option key={member.id} value={member.id}>
                    {member.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Cycle
              <select
                aria-label="Bulk task cycle"
                value={cycle}
                onChange={(event) => setCycle(event.target.value)}
              >
                <option value="keep">Keep each task's cycle</option>
                <option value="">No cycle</option>
                {cycles.map((entry) => (
                  <option key={entry.id} value={entry.id}>
                    {entry.name} ({entry.status})
                  </option>
                ))}
              </select>
            </label>
            {singleProjectId && (
              <label>
                Milestone
                <select
                  aria-label="Bulk task milestone"
                  value={milestone}
                  onChange={(event) => setMilestone(event.target.value)}
                >
                  <option value="keep">Keep each task's milestone</option>
                  <option value="">No milestone</option>
                  {milestones.map((entry) => (
                    <option key={entry.id} value={entry.id}>
                      {entry.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {membersBusy && (
              <p className="record-caption"><Owen state="spin" className="oe-owen-inline" />Loading members…</p>
            )}
            {memberError && (
              <p role="alert" className="form-error">
                {memberError}
              </p>
            )}
            {after && (
              <button
                type="button"
                className="quiet"
                disabled={membersBusy}
                onClick={() => void moreMembers()}
              >
                More members
              </button>
            )}
            {!canReadMembers && (
              <p className="record-caption">
                Your role cannot list members, so you can only unassign tasks
                here.
              </p>
            )}
            <label className="checkbox-label">
              <input
                type="checkbox"
                checked={changeDue}
                onChange={(event) => setChangeDue(event.target.checked)}
              />
              Change due date
            </label>
            {changeDue && (
              <label>
                Due date
                <input
                  aria-label="Bulk due date"
                  type="date"
                  value={dueDate}
                  onChange={(event) => setDueDate(event.target.value)}
                />
                <small className="record-caption">
                  Leave blank to remove the due date.
                </small>
              </label>
            )}
          </fieldset>
          <details className="projects-bulk-review" open>
            <summary>Selected tasks · {review.length}</summary>
            <ul>
              {review.map((task) => (
                <li key={task.id}>
                  <span>
                    <span className="task-identifier">{task.identifier}</span>{" "}
                    {task.title}
                  </span>
                  <small>
                    {task.projectName} · {task.statusName} ·{" "}
                    {task.dueDate ? (
                      <time dateTime={task.dueDate}>
                        {formatDay(task.dueDate)}
                      </time>
                    ) : (
                      "No due date"
                    )}{" "}
                    · Version {task.version}
                  </small>
                </li>
              ))}
            </ul>
          </details>
          {error && (
            <p role="alert" className="form-error">
              {error}
            </p>
          )}
          <div className="dialog-actions">
            <button
              className="quiet"
              type="button"
              disabled={busy}
              onClick={() => dialog.current?.close()}
            >
              Cancel
            </button>
            <button className="primary" disabled={busy || !hasChanges}>
              {busy
                ? "Applying…"
                : `Apply to ${review.length} ${review.length === 1 ? "task" : "tasks"}`}
            </button>
          </div>
        </form>
      </Dialog>
    </>
  );
}
