import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import {
  LabelRecord,
  ProjectCycle,
  ProjectMilestone,
  TaskQueryFilters,
  TaskRecord,
  TaskSavedView,
  TaskSearchResult,
  type TaskQueryCursor,
  type TaskSearchRow,
  type WorkspaceMember,
} from "@owneverything/contracts";
import {
  errorText,
  formatDay,
  type ActionClient,
  type ModulePageProps,
} from "@owneverything/core/web";
import { AskAi, Avatar, Combobox, Popover, Owen } from "@owneverything/ui";
import { addTasksPrompt, taskExamples } from "./ask-ai.ts";
import { CheckCircle } from "@phosphor-icons/react/CheckCircle";
import { Kanban } from "@phosphor-icons/react/Kanban";
import { List } from "@phosphor-icons/react/List";
import { ListChecks } from "@phosphor-icons/react/ListChecks";
import { MagnifyingGlass } from "@phosphor-icons/react/MagnifyingGlass";
import { BulkTaskEditor } from "./bulk-task-editor.tsx";
import { OverdueMark, PriorityIcon } from "./priority-icon.tsx";
import { localDate } from "./use-task-query.ts";
import {
  categoryNames,
  defaultWorkflow,
  isClosed,
  priorityNames,
  sentenceCase,
  statusName,
  type Workflow,
} from "./workflow-web.ts";

type Row = z.infer<typeof TaskSearchRow>;
type Label = z.infer<typeof LabelRecord>;
type Member = z.infer<typeof WorkspaceMember>;
type Cycle = z.infer<typeof ProjectCycle>;
type Milestone = z.infer<typeof ProjectMilestone>;
type Filters = z.infer<typeof TaskQueryFilters>;
export type Priority = keyof typeof priorityNames;
export const priorities = ["urgent", "high", "medium", "low", "none"] as const;
const LIVE_INVALIDATION_EVENT = "owneverything:invalidation";
// Stable defaults: a new array on every render would re-run the effects below.
const noCycles: Cycle[] = [];
const noMilestones: Milestone[] = [];
// What a tracker shows before anyone searches or filters.
const noFilters = JSON.stringify(
  TaskQueryFilters.parse({ includeCompleted: true }),
);

export const IssueViewState = z.object({
  layout: z.enum(["list", "board"]).default("list"),
  group: z
    .enum(["status", "priority", "assignee", "label", "cycle", "none"])
    .default("status"),
  sort: z.enum(["due", "priority", "number"]).default("priority"),
  viewId: z.uuid().optional(),
  filters: TaskQueryFilters.default(() =>
    TaskQueryFilters.parse({ includeCompleted: true }),
  ),
});
export type IssueView = z.infer<typeof IssueViewState>;
const typing = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable ||
    target.closest('[contenteditable="true"]') !== null ||
    ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));

/** Work done out of the total, as a short bar and a figure. */
export function Progress({
  name,
  done,
  total,
}: {
  name: string;
  done: number;
  total: number;
}) {
  const percent = total ? Math.round((done / total) * 100) : 0;
  return (
    <span className="projects-progress">
      <span
        className="projects-progress-bar"
        role="progressbar"
        aria-valuenow={percent}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label={`${name} progress`}
      >
        <span style={{ width: `${percent}%` }} />
      </span>
      <span aria-label={`${done} of ${total} tasks complete`}>
        {done} / {total}
      </span>
    </span>
  );
}

export function LabelChips({
  ids,
  labels,
}: {
  ids: readonly string[];
  labels: readonly Label[];
}) {
  if (!ids.length) return null;
  return (
    <span className="label-chips">
      {ids.map((id) => {
        const label = labels.find((entry) => entry.id === id);
        return (
          <span
            key={id}
            className={`label-chip label-${label?.color ?? "gray"}`}
          >
            {label?.name ?? "Label"}
          </span>
        );
      })}
    </span>
  );
}

/** Updates one task through the regular action with its expected version. */
function updateInput(row: Row, fields: Partial<z.infer<typeof TaskRecord>>) {
  return {
    id: row.id,
    expectedVersion: row.version,
    title: row.title,
    description: row.description,
    assigneeId: row.assigneeId,
    dueDate: row.dueDate,
    status: row.status,
    ...fields,
  };
}

export function IssueTracker({
  actions,
  openTask,
  Dialog = "dialog",
  projectId,
  workflow,
  members,
  labels,
  cycles = noCycles,
  milestones = noMilestones,
  view,
  change,
  onCreate,
  revision,
  lockedFilters,
  clientFilter,
  emptyTitle = "No tasks yet",
  savedViewPicker = true,
}: {
  actions: ActionClient;
  openTask(row: Row): void;
  Dialog: ModulePageProps["Dialog"];
  projectId?: string;
  workflow: Workflow;
  members: Member[];
  labels: Label[];
  cycles?: Cycle[];
  milestones?: Milestone[];
  view: IssueView;
  change(view: IssueView): void;
  onCreate(): void;
  revision: number;
  lockedFilters?: Partial<Filters>;
  clientFilter?: (row: Row) => boolean;
  /** The heading shown when the view holds no tasks and no filter is set. */
  emptyTitle?: string;
  /** False where the surrounding view already lists the saved views. */
  savedViewPicker?: boolean;
}) {
  const canWrite = actions.permissions.includes("project:write");
  const [rows, setRows] = useState<Row[]>([]);
  const [cursor, setCursor] = useState<z.infer<typeof TaskQueryCursor> | null>(
    null,
  );
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [savedViews, setSavedViews] = useState<z.infer<typeof TaskSavedView>[]>(
    [],
  );
  const [focusId, setFocusId] = useState<string | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const dragged = useRef<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [picker, setPicker] = useState<
    null | "status" | "priority" | "assignee" | "label"
  >(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  const [liveRevision, setLiveRevision] = useState(0);
  const [workspaceCycles, setWorkspaceCycles] = useState<Cycle[]>(cycles);
  const pickerDialog = useRef<HTMLDialogElement>(null);
  const helpDialog = useRef<HTMLDialogElement>(null);
  const rowRefs = useRef(new Map<string, HTMLButtonElement>());
  const today = useMemo(() => localDate(), []);
  const request = useRef(0);
  const filters = view.filters;
  const lockedKey = JSON.stringify(lockedFilters ?? {});

  useEffect(() => {
    setWorkspaceCycles(cycles);
  }, [cycles]);

  useEffect(() => {
    if (cycles.length > 0) return;
    let cancelled = false;
    void actions
      .execute("projects.cycle.list", { limit: 100 })
      .then((value) => {
        if (!cancelled) setWorkspaceCycles(z.array(ProjectCycle).parse(value));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [actions, cycles.length, revision, liveRevision]);

  useEffect(() => {
    const onInvalidation = (event: Event) => {
      const detail = (event as CustomEvent<{ module?: string }>).detail;
      if (detail?.module === "projects") {
        setLiveRevision((value) => value + 1);
      }
    };
    window.addEventListener(LIVE_INVALIDATION_EVENT, onInvalidation);
    return () => {
      window.removeEventListener(LIVE_INVALIDATION_EVENT, onInvalidation);
    };
  }, []);

  const query = useCallback(
    async (after?: z.infer<typeof TaskQueryCursor>) => {
      const id = ++request.current;
      setLoading(true);
      setError("");
      try {
        const mergedFilters = TaskQueryFilters.parse({
          ...filters,
          ...(lockedFilters ?? {}),
          ...(projectId ? { projectId } : {}),
        });
        const page = TaskSearchResult.parse(
          await actions.execute("projects.task.search", {
            ...mergedFilters,
            sort: view.sort,
            limit: 100,
            today,
            ...(after ? { cursor: after } : {}),
          }),
        );
        if (id !== request.current) return;
        const nextRows = clientFilter
          ? page.rows.filter(clientFilter)
          : page.rows;
        setRows((previous) =>
          after
            ? [
                ...previous,
                ...nextRows.filter(
                  (row) => !previous.some((old) => old.id === row.id),
                ),
              ]
            : nextRows,
        );
        setCursor(page.nextCursor);
      } catch (cause) {
        if (id === request.current) setError(errorText(cause));
      } finally {
        if (id === request.current) setLoading(false);
      }
    },
    [actions, filters, lockedKey, projectId, view.sort, today, clientFilter],
  );

  useEffect(() => {
    // Typing in search changes filters on every keystroke; wait for a pause.
    const timer = setTimeout(() => void query(), 200);
    return () => clearTimeout(timer);
  }, [query, revision, liveRevision]);

  const filtersKey = JSON.stringify(filters);
  const filtered = filtersKey !== noFilters;
  useEffect(() => {
    setSelectedIds(new Set());
  }, [projectId, lockedKey, filtersKey]);

  useEffect(() => {
    if (!savedViewPicker) return;
    let cancelled = false;
    void actions
      .execute("projects.taskView.list", { limit: 100 })
      .then((value) => {
        if (!cancelled) setSavedViews(z.array(TaskSavedView).parse(value));
      })
      .catch(() => {
        if (!cancelled) setSavedViews([]);
      });
    return () => {
      cancelled = true;
    };
  }, [actions, savedViewPicker]);

  const memberName = (row: Row) =>
    row.assigneeName ??
    (row.assigneeId
      ? (members.find((member) => member.id === row.assigneeId)?.name ??
        "Assigned member")
      : "Unassigned");
  const statusOrder = workflow.statuses.map((status) => status.key);

  const groups = useMemo(() => {
    if (view.layout === "board" || view.group === "status") {
      const known = workflow.statuses.map((status) => ({
        key: status.key,
        title: status.name,
        category: status.category,
        rows: rows.filter((row) => row.status === status.key),
      }));
      const unknown = [...new Set(rows.map((row) => row.status))]
        .filter((key) => !statusOrder.includes(key))
        .map((key) => ({
          key,
          title: key,
          category: rows.find((row) => row.status === key)!.statusCategory,
          rows: rows.filter((row) => row.status === key),
        }));
      return [...known, ...unknown];
    }
    if (view.group === "priority")
      return priorities.map((priority) => ({
        key: priority,
        title: priorityNames[priority],
        category: null,
        rows: rows.filter((row) => row.priority === priority),
      }));
    if (view.group === "assignee") {
      const keys = [...new Set(rows.map((row) => row.assigneeId ?? ""))].sort(
        (a, b) => (a === "" ? 1 : b === "" ? -1 : 0),
      );
      return keys.map((key) => ({
        key: key || "unassigned",
        title: key
          ? memberName(rows.find((row) => row.assigneeId === key)!)
          : "Unassigned",
        category: null,
        rows: rows.filter((row) => (row.assigneeId ?? "") === key),
      }));
    }
    if (view.group === "label") {
      const used = labels.filter((label) =>
        rows.some((row) => row.labelIds.includes(label.id)),
      );
      return [
        ...used.map((label) => ({
          key: label.id,
          title: label.name,
          category: null,
          rows: rows.filter((row) => row.labelIds.includes(label.id)),
        })),
        {
          key: "no-label",
          title: "No label",
          category: null,
          rows: rows.filter((row) => !row.labelIds.length),
        },
      ];
    }
    if (view.group === "cycle") {
      const keys = [...new Set(rows.map((row) => row.cycleId ?? ""))].sort(
        (a, b) => (a === "" ? 1 : b === "" ? -1 : 0),
      );
      return keys.map((key) => {
        const cycle = workspaceCycles.find((entry) => entry.id === key);
        return {
          key: key || "no-cycle",
          title: key
            ? (cycle?.name ??
              rows.find((row) => row.cycleId === key)?.cycleName ??
              "Cycle")
            : "No cycle",
          category: null,
          rows: rows.filter((row) => (row.cycleId ?? "") === key),
        };
      });
    }
    return [{ key: "all", title: "All tasks", category: null, rows }];
  }, [
    rows,
    view.layout,
    view.group,
    workflow,
    labels,
    members,
    workspaceCycles,
    statusOrder,
  ]);

  // Keyboard order follows what is on screen; a task in several label groups appears once.
  const order = useMemo(() => {
    const seen = new Set<string>();
    return groups.flatMap((group) =>
      group.rows.filter((row) => !seen.has(row.id) && seen.add(row.id)),
    );
  }, [groups]);
  const focused = order.find((row) => row.id === focusId) ?? null;
  const open = openTask;

  const selectedRows = useMemo(
    () => rows.filter((row) => selectedIds.has(row.id)),
    [rows, selectedIds],
  );
  const selectedProjectIds = useMemo(
    () => [...new Set(selectedRows.map((row) => row.projectId))],
    [selectedRows],
  );

  function toggleSelect(row: Row) {
    setSelectedIds((previous) => {
      const next = new Set(previous);
      if (next.has(row.id)) {
        next.delete(row.id);
      } else if (next.size < 50) {
        next.add(row.id);
      }
      return next;
    });
  }

  async function save(
    row: Row,
    fields: Partial<z.infer<typeof TaskRecord>> & {
      cycleName?: string | null;
      milestoneName?: string | null;
    },
    describe: string,
  ) {
    const previous = row;
    const statusFields =
      fields.status !== undefined
        ? {
            statusName: statusName(workflow, fields.status),
            statusCategory:
              workflow.statuses.find((status) => status.key === fields.status)
                ?.category ?? row.statusCategory,
          }
        : {};
    const cycleFields =
      fields.cycleId !== undefined
        ? {
            cycleName: fields.cycleId
              ? (workspaceCycles.find((c) => c.id === fields.cycleId)?.name ??
                null)
              : null,
          }
        : {};
    setRows((current) =>
      current.map((entry) =>
        entry.id === row.id
          ? { ...entry, ...fields, ...statusFields, ...cycleFields }
          : entry,
      ),
    );
    setNotice("");
    setError("");
    try {
      const {
        cycleName: _cn,
        milestoneName: _mn,
        ...payloadFields
      } = fields;
      const saved = TaskRecord.parse(
        await actions.execute(
          "projects.task.update",
          updateInput(row, payloadFields),
          crypto.randomUUID(),
        ),
      );
      setRows((current) =>
        current.map((entry) =>
          entry.id === saved.id
            ? {
                ...entry,
                ...saved,
                statusName: statusName(workflow, saved.status),
                assigneeName:
                  saved.assigneeId === entry.assigneeId
                    ? entry.assigneeName
                    : (members.find((member) => member.id === saved.assigneeId)
                        ?.name ?? null),
                cycleName: saved.cycleId
                  ? (workspaceCycles.find((c) => c.id === saved.cycleId)
                      ?.name ?? entry.cycleName)
                  : null,
              }
            : entry,
        ),
      );
      setNotice(`${saved.identifier} ${describe}.`);
    } catch (cause) {
      // Optimistic changes always roll back to the last saved row.
      setRows((current) =>
        current.map((entry) => (entry.id === previous.id ? previous : entry)),
      );
      setError(
        `${previous.identifier} was not changed: ${errorText(cause)}${/changed|refresh/i.test(errorText(cause)) ? " Refresh to load the latest version." : ""}`,
      );
    }
  }

  async function applyBulk(
    changes: Record<string, unknown>,
    describe: string,
  ) {
    if (!selectedRows.length || bulkBusy) return;
    setBulkBusy(true);
    setNotice("");
    setError("");
    try {
      const updated = z.array(TaskRecord).parse(
        await actions.execute(
          "projects.task.bulkUpdate",
          {
            tasks: selectedRows.map((row) => ({
              id: row.id,
              expectedVersion: row.version,
            })),
            changes,
          },
          crypto.randomUUID(),
        ),
      );
      const updatedMap = new Map(updated.map((t) => [t.id, t]));
      setRows((current) =>
        current.map((entry) => {
          const saved = updatedMap.get(entry.id);
          if (!saved) return entry;
          return {
            ...entry,
            ...saved,
            statusName: statusName(workflow, saved.status),
            assigneeName:
              saved.assigneeId === entry.assigneeId
                ? entry.assigneeName
                : (members.find((m) => m.id === saved.assigneeId)?.name ??
                  null),
            cycleName: saved.cycleId
              ? (workspaceCycles.find((c) => c.id === saved.cycleId)?.name ??
                entry.cycleName)
              : null,
          };
        }),
      );
      setNotice(
        `${updated.length} ${updated.length === 1 ? "task" : "tasks"} ${describe}.`,
      );
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBulkBusy(false);
    }
  }

  function focusRow(id: string) {
    setFocusId(id);
    const element = rowRefs.current.get(id);
    element?.focus();
    element?.scrollIntoView?.({ block: "nearest" });
  }
  function openPicker(kind: NonNullable<typeof picker>) {
    if (!focused || !canWrite) return;
    setPicker(kind);
    pickerDialog.current?.showModal();
  }

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (
        event.defaultPrevented ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey
      )
        return;
      if (typing(event.target)) return;
      if (document.querySelector("dialog[open]")) return;
      if (document.querySelector(".oe-popover")) return;
      const index = focused ? order.indexOf(focused) : -1;
      const key = event.key;
      if (key === "j" || key === "k") {
        event.preventDefault();
        const next =
          order[
            key === "j"
              ? Math.min(index + 1, order.length - 1)
              : Math.max(index - 1, 0)
          ];
        if (next) focusRow(next.id);
      } else if (
        key === "Enter" &&
        focused &&
        !(event.target instanceof HTMLButtonElement)
      ) {
        event.preventDefault();
        open(focused);
      } else if (key === "c" && canWrite) {
        event.preventDefault();
        onCreate();
      } else if (key === "s" || key === "p" || key === "a" || key === "l") {
        if (!focused || !canWrite) return;
        event.preventDefault();
        openPicker(
          { s: "status", p: "priority", a: "assignee", l: "label" }[
            key
          ] as NonNullable<typeof picker>,
        );
      } else if (key === "?") {
        event.preventDefault();
        helpDialog.current?.showModal();
      }
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  });

  const overdue = (row: Row) =>
    row.dueDate !== null && row.dueDate < today && !isClosed(row.statusCategory);

  const renderBoardCard = (row: Row) => (
    <button
      key={row.id}
      ref={(element) => {
        if (element) rowRefs.current.set(row.id, element);
        else rowRefs.current.delete(row.id);
      }}
      className={`task-card issue-card${focusId === row.id ? " focused" : ""}${dragging === row.id ? " dragging" : ""}`}
      data-task={row.identifier}
      aria-label={row.title}
      title={`${row.identifier} · ${row.statusName} · ${priorityNames[row.priority]}`}
      draggable={canWrite}
      onDragStart={(event) => {
        event.dataTransfer.setData("text/plain", row.identifier);
        event.dataTransfer.effectAllowed = "move";
        dragged.current = row.id;
        setDragging(row.id);
      }}
      onDragEnd={() => {
        dragged.current = null;
        setDragging(null);
        setDropTarget(null);
      }}
      onFocus={() => setFocusId(row.id)}
      onClick={() => {
        setFocusId(row.id);
        open(row);
      }}
    >
      <span className="issue-card-top">
        <span className="task-identifier">{row.identifier}</span>
        <PriorityIcon priority={row.priority} />
      </span>
      <strong>{row.title}</strong>
      <LabelChips ids={row.labelIds} labels={labels} />
      {row.cycleName && (
        <span className="issue-cycle-badge">{row.cycleName}</span>
      )}
      <span className="task-footer">
        <span className="issue-due">
          {overdue(row) && <OverdueMark />}
          {row.dueDate ? formatDay(row.dueDate) : "No due date"}
        </span>
        <span className="issue-card-assignee">
          {row.assigneeId && <Avatar name={memberName(row)} size={18} />}
          <span>{memberName(row)}</span>
        </span>
      </span>
    </button>
  );

  const renderListRow = (row: Row) => {
    const activeLabels = labels.filter(
      (label) => !label.archived || row.labelIds.includes(label.id),
    );
    const isSelected = selectedIds.has(row.id);
    return (
      <div
        key={row.id}
        className={`issue-row${focusId === row.id ? " focused" : ""}${isSelected ? " is-selected" : ""}`}
        data-task={row.identifier}
      >
        {canWrite ? (
          <label className="issue-row-select">
            <input
              type="checkbox"
              className="issue-row-checkbox"
              aria-label={`Select task: ${row.title}`}
              checked={isSelected}
              disabled={!isSelected && selectedIds.size >= 50}
              onChange={() => toggleSelect(row)}
            />
          </label>
        ) : (
          <span className="issue-row-checkbox-spacer" aria-hidden="true" />
        )}
        {canWrite ? (
          <Popover
            ariaLabel={`Priority for ${row.title}`}
            trigger={
              <button
                type="button"
                className="issue-cell-btn"
                aria-label={`Priority: ${priorityNames[row.priority]}`}
                title={`Priority: ${priorityNames[row.priority]}`}
              >
                <PriorityIcon priority={row.priority} />
              </button>
            }
          >
            {({ close }) => (
              <div className="issue-popover-list">
                {priorities.map((priority) => (
                  <button
                    key={priority}
                    type="button"
                    aria-current={row.priority === priority ? "true" : undefined}
                    className={`issue-popover-option${row.priority === priority ? " is-selected" : ""}`}
                    onClick={() => {
                      close();
                      void save(
                        row,
                        { priority },
                        `set to ${priorityNames[priority]}`,
                      );
                    }}
                  >
                    <PriorityIcon priority={priority} />
                    <span>{priorityNames[priority]}</span>
                  </button>
                ))}
              </div>
            )}
          </Popover>
        ) : (
          <PriorityIcon priority={row.priority} />
        )}
        {canWrite ? (
          <Popover
            ariaLabel={`Status for ${row.title}`}
            trigger={
              <button
                type="button"
                className="issue-cell-btn"
                aria-label={`Status: ${row.statusName}`}
                title={row.statusName}
              >
                <span
                  className={`status-dot status-category-${row.statusCategory}`}
                />
              </button>
            }
          >
            {({ close }) => (
              <div className="issue-popover-list">
                {workflow.statuses.map((status) => (
                  <button
                    key={status.key}
                    type="button"
                    aria-current={row.status === status.key ? "true" : undefined}
                    className={`issue-popover-option${row.status === status.key ? " is-selected" : ""}`}
                    onClick={() => {
                      close();
                      void save(
                        row,
                        { status: status.key },
                        `set to ${status.name}`,
                      );
                    }}
                  >
                    <span
                      className={`status-dot status-category-${status.category}`}
                    />
                    <span>{status.name}</span>
                  </button>
                ))}
              </div>
            )}
          </Popover>
        ) : (
          <span
            className={`status-dot status-category-${row.statusCategory}`}
            title={row.statusName}
          />
        )}
        <button
          type="button"
          ref={(element) => {
            if (element) rowRefs.current.set(row.id, element);
            else rowRefs.current.delete(row.id);
          }}
          className="issue-row-title-btn"
          aria-label={row.title}
          title={`${row.identifier} · ${row.statusName} · ${priorityNames[row.priority]}`}
          onFocus={() => setFocusId(row.id)}
          onClick={() => {
            setFocusId(row.id);
            open(row);
          }}
        >
          <span className="task-identifier">{row.identifier}</span>
          <span className="issue-row-title">{row.title}</span>
        </button>
        <span className="label-chips-cell">
          {canWrite ? (
            <Popover
              role="dialog"
              ariaLabel={`Labels for ${row.title}`}
              trigger={
                <button
                  type="button"
                  className="issue-cell-btn issue-labels-trigger"
                  aria-label="Edit labels"
                >
                  {row.labelIds.length ? (
                    <LabelChips ids={row.labelIds} labels={labels} />
                  ) : (
                    <span className="issue-cell-placeholder">+ Label</span>
                  )}
                </button>
              }
            >
              {({ close }) => (
                <div className="issue-popover-list">
                  {activeLabels.length ? (
                    activeLabels.map((label) => {
                      const checked = row.labelIds.includes(label.id);
                      return (
                        <label key={label.id} className="issue-popover-check">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => {
                              const nextIds = checked
                                ? row.labelIds.filter((id) => id !== label.id)
                                : [...row.labelIds, label.id];
                              void save(
                                row,
                                { labelIds: nextIds },
                                "labels saved",
                              );
                            }}
                          />
                          <span className={`label-chip label-${label.color}`}>
                            {label.name}
                          </span>
                        </label>
                      );
                    })
                  ) : (
                    <p className="record-caption">No labels available.</p>
                  )}
                  <button
                    type="button"
                    className="issue-popover-done quiet"
                    onClick={close}
                  >
                    Done
                  </button>
                </div>
              )}
            </Popover>
          ) : (
            <LabelChips ids={row.labelIds} labels={labels} />
          )}
        </span>
        <span className="issue-cycle-cell">
          {canWrite && workspaceCycles.length > 0 ? (
            <Popover
              ariaLabel={`Cycle for ${row.title}`}
              trigger={
                <button
                  type="button"
                  className="issue-cell-btn issue-cycle-trigger"
                  aria-label="Cycle"
                >
                  {row.cycleName ? (
                    <span className="issue-cycle-badge">{row.cycleName}</span>
                  ) : (
                    <span className="issue-cell-placeholder">Cycle</span>
                  )}
                </button>
              }
            >
              {({ close }) => (
                <div className="issue-popover-list">
                  <button
                    type="button"
                    aria-current={!row.cycleId ? "true" : undefined}
                    className={`issue-popover-option${!row.cycleId ? " is-selected" : ""}`}
                    onClick={() => {
                      close();
                      void save(row, { cycleId: null }, "removed from cycle");
                    }}
                  >
                    No cycle
                  </button>
                  {workspaceCycles.map((cycle) => (
                    <button
                      key={cycle.id}
                      type="button"
                      aria-current={row.cycleId === cycle.id ? "true" : undefined}
                      className={`issue-popover-option${row.cycleId === cycle.id ? " is-selected" : ""}`}
                      onClick={() => {
                        close();
                        void save(
                          row,
                          { cycleId: cycle.id },
                          `added to ${cycle.name}`,
                        );
                      }}
                    >
                      <span>{cycle.name}</span>
                      <small>{sentenceCase(cycle.status)}</small>
                    </button>
                  ))}
                </div>
              )}
            </Popover>
          ) : row.cycleName ? (
            <span className="issue-cycle-badge">{row.cycleName}</span>
          ) : null}
        </span>
        <span className="issue-estimate" title="Estimate">
          {row.estimate !== null ? `${row.estimate} pt` : ""}
        </span>
        <span className="issue-due">
          {overdue(row) && <OverdueMark />}
          {row.dueDate ? formatDay(row.dueDate) : ""}
        </span>
        <span className="issue-assignee">
          {canWrite ? (
            <Combobox
              ariaLabel={`Assignee for ${row.title}`}
              options={[
                { value: "", label: "Unassigned" },
                ...members.map((member) => ({
                  value: member.id,
                  label: member.name,
                })),
              ]}
              value={row.assigneeId ?? ""}
              onChange={(next) => {
                const value = typeof next === "string" ? next : "";
                const name =
                  members.find((m) => m.id === value)?.name ?? "Unassigned";
                void save(
                  row,
                  { assigneeId: value || null },
                  `assigned to ${name}`,
                );
              }}
              renderTrigger={() => (
                <button
                  type="button"
                  className="issue-cell-btn issue-assignee-trigger"
                  aria-label={`Assignee: ${memberName(row)}`}
                >
                  <Avatar name={row.assigneeId ? memberName(row) : null} size={18} />
                  <span>{memberName(row)}</span>
                </button>
              )}
            />
          ) : (
            <>
              <Avatar name={row.assigneeId ? memberName(row) : null} size={18} />
              <span>{memberName(row)}</span>
            </>
          )}
        </span>
      </div>
    );
  };

  // A load that failed with nothing on screen has nothing to count or offer.
  const failed = Boolean(error) && !rows.length;
  const counted = loading
    ? "Loading…"
    : failed
      ? ""
      : `${rows.length}${cursor ? "+" : ""} ${rows.length === 1 && !cursor ? "task" : "tasks"}`;

  const setFilters = (next: Partial<Filters>) =>
    change({
      ...view,
      viewId: undefined,
      filters: TaskQueryFilters.parse({ ...filters, ...next }),
    });

  return (
    <div className="issue-tracker">
      <div className="view-toolbar issue-toolbar">
        <div className="view-toolbar-group">
          <div className="segmented" role="group" aria-label="Layout">
            {(["list", "board"] as const).map((layout) => (
              <button
                key={layout}
                type="button"
                className={view.layout === layout ? "active" : ""}
                aria-pressed={view.layout === layout}
                onClick={() => change({ ...view, layout })}
              >
                {layout === "board" ? (
                  <Kanban size={14} aria-hidden="true" />
                ) : (
                  <List size={14} aria-hidden="true" />
                )}
                {layout === "board" ? "Board" : "List"}
              </button>
            ))}
          </div>
          <label className="search issue-search">
            <MagnifyingGlass size={14} aria-hidden="true" />
            <input
              type="search"
              aria-label="Search tasks"
              placeholder="Search tasks…"
              maxLength={200}
              value={filters.query}
              onChange={(event) => setFilters({ query: event.target.value })}
            />
          </label>
        </div>
        <div className="issue-controls">
          <select
            aria-label="Priority filter"
            className={`quiet${filters.priority ? " is-active" : ""}`}
            value={filters.priority ?? ""}
            onChange={(event) => {
              const { priority: _old, ...rest } = filters;
              change({
                ...view,
                viewId: undefined,
                filters: TaskQueryFilters.parse({
                  ...rest,
                  ...(event.target.value
                    ? { priority: event.target.value }
                    : {}),
                }),
              });
            }}
          >
            <option value="">Any priority</option>
            {priorities.map((priority) => (
              <option key={priority} value={priority}>
                {priorityNames[priority]}
              </option>
            ))}
          </select>
          <select
            aria-label="Label filter"
            className={`quiet${filters.labelId ? " is-active" : ""}`}
            value={filters.labelId ?? ""}
            onChange={(event) => {
              const { labelId: _old, ...rest } = filters;
              change({
                ...view,
                viewId: undefined,
                filters: TaskQueryFilters.parse({
                  ...rest,
                  ...(event.target.value
                    ? { labelId: event.target.value }
                    : {}),
                }),
              });
            }}
          >
            <option value="">Any label</option>
            {labels
              .filter(
                (label) => !label.archived || label.id === filters.labelId,
              )
              .map((label) => (
                <option key={label.id} value={label.id}>
                  {label.name}
                </option>
              ))}
          </select>
          <select
            aria-label="Status category filter"
            className={`quiet${filters.statusCategory || !filters.includeCompleted ? " is-active" : ""}`}
            value={
              filters.statusCategory ?? (filters.includeCompleted ? "" : "open")
            }
            onChange={(event) => {
              const { statusCategory: _old, status: _status, ...rest } = filters;
              const value = event.target.value;
              change({
                ...view,
                viewId: undefined,
                filters: TaskQueryFilters.parse({
                  ...rest,
                  includeCompleted: value !== "open",
                  ...(value && value !== "open"
                    ? { statusCategory: value }
                    : {}),
                }),
              });
            }}
          >
            <option value="">All statuses</option>
            <option value="open">Open only</option>
            {Object.entries(categoryNames).map(([value, name]) => (
              <option key={value} value={value}>
                {name}
              </option>
            ))}
          </select>
          <span className="toolbar-divider" aria-hidden="true" />
          {view.layout === "list" && (
            <label className="select-prefixed">
              <span>Group</span>
              <select
                className="quiet"
                aria-label="Group tasks by"
                value={view.group}
                onChange={(event) =>
                  change({
                    ...view,
                    group: event.target.value as IssueView["group"],
                  })
                }
              >
                <option value="status">Status</option>
                <option value="priority">Priority</option>
                <option value="assignee">Assignee</option>
                <option value="label">Label</option>
                <option value="cycle">Cycle</option>
                <option value="none">No grouping</option>
              </select>
            </label>
          )}
          <label className="select-prefixed">
            <span>Sort</span>
            <select
              className="quiet"
              aria-label="Sort tasks by"
              value={view.sort}
              onChange={(event) =>
                change({
                  ...view,
                  sort: event.target.value as IssueView["sort"],
                })
              }
            >
              <option value="priority">Priority</option>
              <option value="due">Due date</option>
              <option value="number">Newest</option>
            </select>
          </label>
          {savedViewPicker && (
            <select
              aria-label="Saved view"
              className={`quiet${view.viewId ? " is-active" : ""}`}
              value={view.viewId ?? ""}
              onChange={(event) => {
                const saved = savedViews.find(
                  (entry) => entry.id === event.target.value,
                );
                change(
                  saved
                    ? {
                        ...view,
                        viewId: saved.id,
                        filters: TaskQueryFilters.parse({
                          ...saved.filters,
                          projectId: undefined,
                        }),
                      }
                    : { ...view, viewId: undefined },
                );
              }}
            >
              <option value="">
                {savedViews.length ? "Saved views" : "No saved views"}
              </option>
              {savedViews.map((saved) => (
                <option key={saved.id} value={saved.id}>
                  {saved.name}
                </option>
              ))}
            </select>
          )}
        </div>
        <button
          type="button"
          className="icon-button keys-hint"
          aria-label="Keyboard shortcuts"
          title="Keyboard shortcuts"
          onClick={() => helpDialog.current?.showModal()}
        >
          ?
        </button>
      </div>
      {canWrite && (
        <BulkTaskEditor
          actions={actions}
          Dialog={Dialog}
          selected={selectedRows}
          clear={() => setSelectedIds(new Set())}
          saved={(count) => {
            setSelectedIds(new Set());
            setNotice(`${count} ${count === 1 ? "task" : "tasks"} updated.`);
            void query();
          }}
        >
          <Popover
            ariaLabel="Bulk status"
            trigger={
              <button type="button" disabled={bulkBusy}>
                Status
              </button>
            }
          >
            {({ close }) => (
              <div className="issue-popover-list">
                {workflow.statuses.map((s) => (
                  <button
                    key={s.key}
                    type="button"
                    className="issue-popover-option"
                    onClick={() => {
                      close();
                      void applyBulk({ status: s.key }, `moved to ${s.name}`);
                    }}
                  >
                    <span
                      className={`status-dot status-category-${s.category}`}
                    />
                    <span>{s.name}</span>
                  </button>
                ))}
              </div>
            )}
          </Popover>
          <Popover
            ariaLabel="Bulk priority"
            trigger={
              <button type="button" disabled={bulkBusy}>
                Priority
              </button>
            }
          >
            {({ close }) => (
              <div className="issue-popover-list">
                {priorities.map((p) => (
                  <button
                    key={p}
                    type="button"
                    className="issue-popover-option"
                    onClick={() => {
                      close();
                      void applyBulk(
                        { priority: p },
                        `set to ${priorityNames[p]}`,
                      );
                    }}
                  >
                    <PriorityIcon priority={p} />
                    <span>{priorityNames[p]}</span>
                  </button>
                ))}
              </div>
            )}
          </Popover>
          <Combobox
            ariaLabel="Bulk assignee"
            options={[
              { value: "", label: "Unassigned" },
              ...members.map((m) => ({ value: m.id, label: m.name })),
            ]}
            value={null}
            onChange={(next) => {
              const value = typeof next === "string" ? next : "";
              const name =
                members.find((m) => m.id === value)?.name ?? "Unassigned";
              void applyBulk(
                { assigneeId: value || null },
                `assigned to ${name}`,
              );
            }}
            renderTrigger={() => (
              <button type="button" disabled={bulkBusy}>
                Assignee
              </button>
            )}
          />
          {workspaceCycles.length > 0 && (
            <Popover
              ariaLabel="Bulk cycle"
              trigger={
                <button type="button" disabled={bulkBusy}>
                  Cycle
                </button>
              }
            >
              {({ close }) => (
                <div className="issue-popover-list">
                  <button
                    type="button"
                    className="issue-popover-option"
                    onClick={() => {
                      close();
                      void applyBulk({ cycleId: null }, "removed from cycle");
                    }}
                  >
                    No cycle
                  </button>
                  {workspaceCycles.map((cycle) => (
                    <button
                      key={cycle.id}
                      type="button"
                      className="issue-popover-option"
                      onClick={() => {
                        close();
                        void applyBulk(
                          { cycleId: cycle.id },
                          `added to ${cycle.name}`,
                        );
                      }}
                    >
                      <span>{cycle.name}</span>
                      <small>{sentenceCase(cycle.status)}</small>
                    </button>
                  ))}
                </div>
              )}
            </Popover>
          )}
          {selectedProjectIds.length === 1 && milestones.length > 0 && (
            <Popover
              ariaLabel="Bulk milestone"
              trigger={
                <button type="button" disabled={bulkBusy}>
                  Milestone
                </button>
              }
            >
              {({ close }) => (
                <div className="issue-popover-list">
                  <button
                    type="button"
                    className="issue-popover-option"
                    onClick={() => {
                      close();
                      void applyBulk(
                        { milestoneId: null },
                        "cleared milestone",
                      );
                    }}
                  >
                    No milestone
                  </button>
                  {milestones.map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      className="issue-popover-option"
                      onClick={() => {
                        close();
                        void applyBulk(
                          { milestoneId: m.id },
                          `moved to ${m.name}`,
                        );
                      }}
                    >
                      <span>{m.name}</span>
                    </button>
                  ))}
                </div>
              )}
            </Popover>
          )}
          <Popover
            role="dialog"
            ariaLabel="Bulk labels"
            trigger={
              <button type="button" disabled={bulkBusy}>
                Labels
              </button>
            }
          >
            {({ close }) => (
              <div className="issue-popover-list">
                {labels
                  .filter((l) => !l.archived)
                  .map((label) => (
                    <div key={label.id} className="issue-popover-label-ops">
                      <span className={`label-chip label-${label.color}`}>
                        {label.name}
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          close();
                          void applyBulk(
                            { addLabelIds: [label.id] },
                            `added label ${label.name}`,
                          );
                        }}
                      >
                        Add
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          close();
                          void applyBulk(
                            { removeLabelIds: [label.id] },
                            `removed label ${label.name}`,
                          );
                        }}
                      >
                        Remove
                      </button>
                    </div>
                  ))}
              </div>
            )}
          </Popover>
        </BulkTaskEditor>
      )}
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
      {view.layout === "board" ? (
        <div
          className="board issue-board"
          style={{ ["--columns" as string]: groups.length }}
          aria-busy={loading}
        >
          {groups.map((group) => (
            <section
              className={`board-column${dropTarget === group.key ? " drop-target" : ""}`}
              key={group.key}
              aria-label={group.title}
              onDragOver={(event) => {
                if (!dragging || !statusOrder.includes(group.key)) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = "move";
                setDropTarget(group.key);
              }}
              onDragLeave={() =>
                setDropTarget((current) =>
                  current === group.key ? null : current,
                )
              }
              onDrop={(event) => {
                event.preventDefault();
                // Only cards dragged from this board can be dropped here.
                const id = dragged.current;
                dragged.current = null;
                setDragging(null);
                setDropTarget(null);
                const row = rows.find((entry) => entry.id === id);
                // Let the browser finish the drag (dragend on the source card)
                // before the optimistic move re-parents that card.
                if (row && row.status !== group.key)
                  setTimeout(
                    () =>
                      void save(
                        row,
                        { status: group.key },
                        `moved to ${group.title}`,
                      ),
                    0,
                  );
              }}
            >
              <div className="column-heading">
                <span
                  className={`status-dot status-category-${group.category}`}
                />
                <h2>{group.title}</h2>
                <span className="count">{group.rows.length}</span>
              </div>
              {group.rows.map((row) => renderBoardCard(row))}
              {!group.rows.length && !failed && (
                <p className="empty-message">
                  {loading
                    ? "Loading…"
                    : canWrite
                      ? "Drop tasks here"
                      : "No tasks"}
                </p>
              )}
            </section>
          ))}
        </div>
      ) : (
        <div className="issue-list" aria-busy={loading}>
          {rows.length ? (
            groups.map((group) =>
              group.rows.length || view.group === "status" ? (
                <section
                  key={group.key}
                  className="issue-group"
                  aria-label={`${group.title} tasks`}
                >
                  <h2 className="issue-group-heading">
                    {group.category && (
                      <span
                        className={`status-dot status-category-${group.category}`}
                      />
                    )}
                    {view.group === "priority" && group.key !== "none" && (
                      <PriorityIcon priority={group.key as Priority} />
                    )}
                    {group.title}
                    <span className="count">{group.rows.length}</span>
                  </h2>
                  {group.rows.map((row) => renderListRow(row))}
                </section>
              ) : null,
            )
          ) : loading ? (
            <p role="status" className="module-status projects-view-notice">
              <Owen state="spin" className="oe-owen-inline" />
              Loading tasks…
            </p>
          ) : (
            !failed && (
              <>
                <div className="empty-state">
                  <ListChecks size={20} aria-hidden="true" />
                  <h2>{filtered ? "No tasks match these filters" : emptyTitle}</h2>
                  <p>
                    {filtered
                      ? "Change the search or filters to see more tasks."
                      : "Tasks show up here as they are added."}
                  </p>
                  {filtered && (
                    <button
                      type="button"
                      onClick={() =>
                        change({
                          ...view,
                          viewId: undefined,
                          filters: TaskQueryFilters.parse({ includeCompleted: true }),
                        })
                      }
                    >
                      Clear filters
                    </button>
                  )}
                </div>
                {!filtered && canWrite && (
                  <AskAi
                    title="Ask your AI to add tasks"
                    description="Describe the work, or paste notes or a list. Your AI adds a task for each item, and they appear here."
                    label="What needs doing?"
                    placeholder="Describe it in your own words"
                    examples={taskExamples}
                    prompt={addTasksPrompt.render}
                    copiedHint="Copied. Paste it into your AI client. New tasks appear here."
                  />
                )}
              </>
            )
          )}
        </div>
      )}
      <div className="view-footer issue-footer">
        <span>
          {counted}
          <span className="keys-hint">
            {counted && " · "}Press <kbd>?</kbd> for keyboard shortcuts
          </span>
          {view.layout === "board" && canWrite
            ? " · Drag a card to change its status"
            : ""}
        </span>
        {cursor && (
          <button
            type="button"
            className="quiet"
            aria-disabled={loading}
            aria-busy={loading}
            onClick={() => {
              if (!loading) void query(cursor);
            }}
          >
            Load more
          </button>
        )}
      </div>
      <Dialog
        ref={helpDialog}
        aria-labelledby="issue-shortcuts-title"
        className="issue-shortcuts"
      >
        <h2 id="issue-shortcuts-title">Keyboard shortcuts</h2>
        <dl>
          {[
            ["j / k", "Move to the next or previous task"],
            ["Enter", "Open the focused task"],
            ["c", "Create a task"],
            ["s", "Change status"],
            ["p", "Change priority"],
            ["a", "Change assignee"],
            ["l", "Change labels"],
            ["?", "Show this panel"],
          ].map(([keys, text]) => (
            <div key={keys}>
              <dt>
                <kbd>{keys}</kbd>
              </dt>
              <dd>{text}</dd>
            </div>
          ))}
        </dl>
        <p className="record-caption">
          Shortcuts are ignored while typing in a field. Status, priority,
          assignee and label changes save immediately with the task's current
          version.
        </p>
        <div className="dialog-actions">
          <button
            className="quiet"
            type="button"
            onClick={() => helpDialog.current?.close()}
          >
            Close
          </button>
        </div>
      </Dialog>
      <Dialog
        ref={pickerDialog}
        aria-labelledby="issue-picker-title"
        onClose={() => {
          setPicker(null);
          if (focusId) rowRefs.current.get(focusId)?.focus();
        }}
      >
        {picker && focused && (
          <QuickPicker
            key={`${focused.id}:${picker}`}
            kind={picker}
            row={focused}
            workflow={workflow}
            members={members}
            labels={labels}
            close={() => pickerDialog.current?.close()}
            apply={(fields, describe) => {
              pickerDialog.current?.close();
              void save(focused, fields, describe);
            }}
          />
        )}
      </Dialog>
    </div>
  );
}

function QuickPicker({
  kind,
  row,
  workflow,
  members,
  labels,
  apply,
  close,
}: {
  kind: "status" | "priority" | "assignee" | "label";
  row: Row;
  workflow: Workflow;
  members: Member[];
  labels: Label[];
  apply(fields: Partial<z.infer<typeof TaskRecord>>, describe: string): void;
  close(): void;
}) {
  const [chosen, setChosen] = useState<string[]>(row.labelIds);
  const options =
    kind === "status"
      ? workflow.statuses.map((status) => ({
          value: status.key,
          label: status.name,
        }))
      : kind === "priority"
        ? priorities.map((priority) => ({
            value: priority,
            label: priorityNames[priority],
          }))
        : kind === "assignee"
          ? [
              { value: "", label: "Unassigned" },
              ...members.map((member) => ({
                value: member.id,
                label: member.name,
              })),
            ]
          : labels
              .filter(
                (label) => !label.archived || row.labelIds.includes(label.id),
              )
              .map((label) => ({ value: label.id, label: label.name }));
  const current =
    kind === "status"
      ? row.status
      : kind === "priority"
        ? row.priority
        : kind === "assignee"
          ? (row.assigneeId ?? "")
          : "";
  const title = {
    status: "Change status",
    priority: "Change priority",
    assignee: "Change assignee",
    label: "Change labels",
  }[kind];
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (kind === "label") {
          apply({ labelIds: chosen }, "labels saved");
          return;
        }
        const value = String(new FormData(event.currentTarget).get("value") ?? "");
        const label =
          options.find((option) => option.value === value)?.label ?? value;
        apply(
          kind === "status"
            ? { status: value }
            : kind === "priority"
              ? { priority: value as Priority }
              : { assigneeId: value || null },
          kind === "assignee" ? `assigned to ${label}` : `set to ${label}`,
        );
      }}
    >
      <h2 id="issue-picker-title">{title}</h2>
      <p className="record-caption">
        <span className="task-identifier">{row.identifier}</span> {row.title}
      </p>
      {kind === "label" ? (
        <fieldset className="record-fields issue-label-picker">
          <legend>Labels</legend>
          {options.length ? (
            options.map((option, index) => (
              <label key={option.value} className="checkbox-label">
                <input
                  type="checkbox"
                  autoFocus={index === 0}
                  checked={chosen.includes(option.value)}
                  onChange={(event) =>
                    setChosen((old) =>
                      event.target.checked
                        ? [...old, option.value]
                        : old.filter((id) => id !== option.value),
                    )
                  }
                />
                {option.label}
              </label>
            ))
          ) : (
            <p className="record-caption">
              No labels yet. Create labels from the project page.
            </p>
          )}
        </fieldset>
      ) : (
        <label>
          {title.replace("Change ", "")}
          <select
            name="value"
            aria-label={title}
            defaultValue={current}
            autoFocus
            size={Math.min(options.length, 8)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
              }
            }}
          >
            {options.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
      )}
      <div className="dialog-actions">
        <button className="quiet" type="button" onClick={close}>
          Cancel
        </button>
        <button className="primary">Save</button>
      </div>
    </form>
  );
}
