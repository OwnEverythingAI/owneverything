import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import {
  TaskQueryFilters,
  TaskSavedView,
  type TaskSearchRow,
} from "@owneverything/contracts";
import { formatDay } from "@owneverything/core/web";
import type { ActionClient, ModulePageProps } from "@owneverything/core/web";
import { Avatar, Popover, Owen } from "@owneverything/ui";
import { ArrowUp } from "@phosphor-icons/react/ArrowUp";
import { CheckCircle } from "@phosphor-icons/react/CheckCircle";
import { ListChecks } from "@phosphor-icons/react/ListChecks";
import { MagnifyingGlass } from "@phosphor-icons/react/MagnifyingGlass";
import { X } from "@phosphor-icons/react/X";
import { BulkTaskEditor } from "./bulk-task-editor.tsx";
import { OverdueMark, PriorityIcon } from "./priority-icon.tsx";
import { useTaskQuery } from "./use-task-query.ts";
import {
  categoryNames,
  defaultWorkflow,
  isClosed,
} from "./workflow-web.ts";

type Filters = z.infer<typeof TaskQueryFilters>;
type SavedView = z.infer<typeof TaskSavedView>;
const ViewLink = z.object({
  filters: TaskQueryFilters,
  selectedView: z.uuid().optional(),
});
const defaults = TaskQueryFilters.parse({ assignment: "mine" });
const presets = [
  { name: "Mine", filters: { assignment: "mine" } },
  { name: "All open", filters: {} },
  { name: "Reviews", filters: { status: "in_review" } },
  { name: "Overdue", filters: { due: "overdue" } },
  { name: "Unassigned", filters: { assignment: "unassigned" } },
  { name: "Completed", filters: { statusCategory: "completed" } },
].map((preset) => ({
  ...preset,
  filters: TaskQueryFilters.parse(preset.filters),
}));
const same = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);
const errorText = (cause: unknown) =>
  cause instanceof Error ? cause.message : "Unable to save view";

export function WorkQueue(props: ModulePageProps) {
  return props.actions ? (
    <LiveWorkQueue {...props} actions={props.actions} />
  ) : (
    <p className="module-empty">
      Sign in to a workspace to see your team's current work.
    </p>
  );
}

function LiveWorkQueue({
  actions,
  records,
  viewState,
  confirm,
  Dialog = "dialog",
}: ModulePageProps & { actions: ActionClient }) {
  const [selectedTasks, setSelectedTasks] = useState<
    Map<string, z.infer<typeof TaskSearchRow>>
  >(new Map());
  const canWrite = actions.permissions.includes("project:write");
  const initial = ViewLink.safeParse(viewState?.value);
  const [filters, setFilters] = useState<Filters>(() =>
    initial.success ? initial.data.filters : defaults,
  );
  const [selectedView, setSelectedView] = useState<string | undefined>(() =>
    initial.success ? initial.data.selectedView : undefined,
  );
  const [views, setViews] = useState<SavedView[]>([]);
  const [viewsAfter, setViewsAfter] = useState<string>();
  const [viewError, setViewError] = useState("");
  const [viewsLoading, setViewsLoading] = useState(true);
  const [viewsRevision, setViewsRevision] = useState(0);
  const [revision, setRevision] = useState(0);
  const [saving, setSaving] = useState(false);
  const [saveAs, setSaveAs] = useState(false);
  const [name, setName] = useState("");
  const [notice, setNotice] = useState("");
  const pending = useRef<{ fingerprint: string; key: string } | null>(null);
  const syncTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const currentView = views.find((view) => view.id === selectedView);
  const queue = useTaskQuery(
    actions,
    filters,
    revision + (records?.revision ?? 0),
  );
  const selectionScope = JSON.stringify(filters);
  useEffect(() => {
    setSelectedTasks(new Map());
  }, [selectionScope, records?.revision, revision]);
  const linkKey = JSON.stringify(viewState?.value);
  useEffect(() => {
    const link = ViewLink.safeParse(viewState?.value);
    const next = link.success ? link.data.filters : defaults;
    setFilters((previous) => (same(previous, next) ? previous : next));
    setSelectedView(link.success ? link.data.selectedView : undefined);
  }, [linkKey]);
  useEffect(() => () => clearTimeout(syncTimer.current), []);
  useEffect(() => {
    let cancelled = false;
    setViews([]);
    setViewsAfter(undefined);
    setViewError("");
    if (!queue.canRead) return;
    setViewsLoading(true);
    void actions
      .execute("projects.taskView.list", { limit: 100 })
      .then((value) => {
        if (cancelled) return;
        const page = z.array(TaskSavedView).parse(value);
        setViews(page);
        setViewsAfter(page.length === 100 ? page.at(-1)?.id : undefined);
      })
      .catch((cause) => {
        if (!cancelled) setViewError(errorText(cause));
      })
      .finally(() => {
        if (!cancelled) setViewsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [actions, queue.canRead, viewsRevision]);
  useEffect(() => {
    if (!queue.canRead || viewsLoading || !selectedView || currentView) return;
    let cancelled = false;
    void actions
      .execute("projects.taskView.get", { id: selectedView })
      .then((value) => {
        const view = TaskSavedView.nullable().parse(value);
        if (!cancelled && view)
          setViews((previous) => [
            ...previous.filter((entry) => entry.id !== view.id),
            view,
          ]);
      })
      .catch((cause) => {
        if (!cancelled) setViewError(errorText(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [actions, queue.canRead, viewsLoading, selectedView, currentView?.id]);

  function choose(next: Filters, viewId?: string) {
    setFilters(next);
    setSelectedView(viewId);
    setNotice("");
    clearTimeout(syncTimer.current);
    syncTimer.current = setTimeout(
      () =>
        viewState?.replace({
          filters: next,
          ...(viewId ? { selectedView: viewId } : {}),
        }),
      240,
    );
  }
  function change(patch: Partial<Filters>) {
    choose(TaskQueryFilters.parse({ ...filters, ...patch }), selectedView);
  }
  async function save(action: "create" | "update" | "delete") {
    if (saving || (action !== "create" && !currentView)) return;
    const input =
      action === "create"
        ? { name, filters }
        : action === "update"
          ? {
              id: currentView!.id,
              expectedVersion: currentView!.version,
              name: name.trim() || currentView!.name,
              filters,
            }
          : { id: currentView!.id, expectedVersion: currentView!.version };
    const fingerprint = JSON.stringify({ action, input });
    if (pending.current?.fingerprint !== fingerprint)
      pending.current = { fingerprint, key: crypto.randomUUID() };
    setSaving(true);
    setViewError("");
    setNotice("");
    try {
      const result = await actions.execute(
        `projects.taskView.${action}`,
        input,
        pending.current.key,
      );
      if (action === "delete") {
        setViews((previous) =>
          previous.filter((view) => view.id !== currentView!.id),
        );
        choose(filters);
        setNotice("Saved view deleted. Tasks are unchanged.");
      } else {
        const saved = TaskSavedView.parse(result);
        setViews((previous) => [
          ...previous.filter((view) => view.id !== saved.id),
          saved,
        ]);
        choose(saved.filters, saved.id);
        setNotice("View saved to your workspace.");
      }
      setSaveAs(false);
      setName("");
      pending.current = null;
    } catch (cause) {
      setViewError(errorText(cause));
    } finally {
      setSaving(false);
    }
  }
  async function remove() {
    if (!currentView) return;
    if (
      !(await confirm?.({
        title: "Delete saved view",
        message: `Delete “${currentView.name}”? Tasks stay in place.`,
        confirmLabel: "Delete saved view",
        cancelLabel: "Keep view",
        tone: "danger",
      }))
    )
      return;
    await save("delete");
  }

  if (!queue.canRead)
    return (
      <p className="module-empty" role="status">
        Your role does not include access to project work.
      </p>
    );
  const viewAlert = viewError && (
    <div className="notice danger" role="alert">
      <span>{viewError}</span>
      <button
        type="button"
        className="quiet"
        onClick={() => setViewsRevision((value) => value + 1)}
        disabled={viewsLoading}
      >
        Reload saved views
      </button>
    </div>
  );
  // "Open statuses" and "Any status" are the two answers to includeCompleted;
  // an explicit status or category overrides it on the server.
  const statusValue = filters.status
    ? `status:${filters.status}`
    : filters.statusCategory
      ? `category:${filters.statusCategory}`
      : filters.includeCompleted
        ? "any"
        : "";
  const loadedCount = Math.min(50, queue.rows.length);
  // A count is only true once a load has answered: not while the first one runs, nor after it failed.
  const answered =
    queue.rows.length > 0 || (!queue.loading && !queue.error);
  return (
    <section className="projects-queue" aria-label="Project work queue">
      <div className="projects-queue-toolbar">
        <div
          className="segmented projects-queue-scopes"
          role="group"
          aria-label="Task views"
        >
          {presets.map((preset) => {
            const active = !selectedView && same(filters, preset.filters);
            return (
              <button
                key={preset.name}
                type="button"
                aria-pressed={active}
                className={active ? "active" : ""}
                onClick={() => choose(preset.filters)}
              >
                {preset.name}
              </button>
            );
          })}
        </div>
        <div className="toolbar-actions projects-queue-views">
          <button
            type="button"
            className="quiet"
            aria-label="Refresh work"
            aria-disabled={queue.loading}
            aria-busy={queue.loading}
            onClick={() => {
              if (!queue.loading) setRevision((value) => value + 1);
            }}
          >
            Refresh
          </button>
          {currentView && !same(filters, currentView.filters) && (
            <span className="badge">Unsaved changes</span>
          )}
          <select
            className={`quiet${selectedView ? " is-active" : ""}`}
            aria-label="Saved task view"
            value={selectedView ?? ""}
            disabled={viewsLoading || saving}
            onChange={(event) => {
              const view = views.find(
                (entry) => entry.id === event.target.value,
              );
              if (view) choose(view.filters, view.id);
              else choose(defaults);
            }}
          >
            <option value="">
              {viewsLoading ? "Loading views…" : "Saved views"}
            </option>
            {selectedView && !currentView && (
              <option value={selectedView}>Unavailable saved view</option>
            )}
            {views.map((view) => (
              <option key={view.id} value={view.id}>
                {view.name}
              </option>
            ))}
          </select>
          {viewsAfter && (
            <button
              type="button"
              className="quiet"
              disabled={viewsLoading}
              onClick={async () => {
                setViewsLoading(true);
                setViewError("");
                try {
                  const page = z.array(TaskSavedView).parse(
                    await actions.execute("projects.taskView.list", {
                      after: viewsAfter,
                      limit: 100,
                    }),
                  );
                  setViews((previous) => [
                    ...previous,
                    ...page.filter(
                      (view) => !previous.some((entry) => entry.id === view.id),
                    ),
                  ]);
                  setViewsAfter(
                    page.length === 100 ? page.at(-1)?.id : undefined,
                  );
                } catch (cause) {
                  setViewError(errorText(cause));
                } finally {
                  setViewsLoading(false);
                }
              }}
            >
              More saved views
            </button>
          )}
          <Popover
            role="dialog"
            ariaLabel={currentView ? "Edit saved view" : "Save view"}
            align="end"
            open={saveAs}
            onOpenChange={(open) => {
              setSaveAs(open);
              if (open) setName(currentView?.name ?? "");
            }}
            trigger={
              <button type="button" className="quiet">
                {currentView ? "Edit view" : "Save view"}
              </button>
            }
          >
            <form
              className="projects-popover-form"
              onSubmit={(event) => {
                event.preventDefault();
                void save("create");
              }}
            >
              <label>
                View name
                <input
                  aria-label="View name"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  required
                  maxLength={60}
                />
              </label>
              <p className="record-caption">
                Saves the current filters. Only you see your saved views.
              </p>
              {viewAlert}
              <div className="projects-popover-actions">
                <button
                  className="quiet"
                  type="button"
                  disabled={saving}
                  onClick={() => setSaveAs(false)}
                >
                  Cancel
                </button>
                {currentView && (
                  <button
                    type="button"
                    disabled={saving || !name.trim()}
                    onClick={() => void save("update")}
                  >
                    Update saved view
                  </button>
                )}
                <button className="primary" disabled={saving || !name.trim()}>
                  Save as new view
                </button>
              </div>
            </form>
          </Popover>
          {currentView && (
            <button
              type="button"
              className="quiet danger"
              disabled={saving}
              onClick={() => void remove()}
            >
              Delete view
            </button>
          )}
        </div>
      </div>
      <div className="projects-queue-toolbar">
        <label className="search projects-queue-search">
          <MagnifyingGlass size={14} aria-hidden="true" />
          <input
            type="search"
            aria-label="Search all tasks"
            placeholder="Search tasks and projects…"
            maxLength={200}
            value={filters.query}
            onChange={(event) => change({ query: event.target.value })}
          />
        </label>
        <div className="projects-queue-filters">
          <select
            className={`quiet${statusValue ? " is-active" : ""}`}
            aria-label="Task status filter"
            value={statusValue}
            onChange={(event) => {
              const {
                status: _previous,
                statusCategory: _category,
                ...rest
              } = filters;
              const [kind, value] = event.target.value.split(":");
              choose(
                TaskQueryFilters.parse({
                  ...rest,
                  ...(kind === "status" ? { status: value } : {}),
                  ...(kind === "category" ? { statusCategory: value } : {}),
                  ...(kind === "any" ? { includeCompleted: true } : {}),
                  ...(kind === "" ? { includeCompleted: false } : {}),
                }),
                selectedView,
              );
            }}
          >
            <option value="">Open statuses</option>
            <option value="any">Any status</option>
            <optgroup label="Category, in any workflow">
              {Object.entries(categoryNames).map(([value, label]) => (
                <option key={value} value={`category:${value}`}>
                  {label}
                </option>
              ))}
            </optgroup>
            <optgroup label="Status, in the default workflow">
              {defaultWorkflow.statuses.map((status) => (
                <option key={status.key} value={`status:${status.key}`}>
                  {status.name}
                </option>
              ))}
              {filters.status &&
                !defaultWorkflow.statuses.some(
                  (s) => s.key === filters.status,
                ) && (
                  <option value={`status:${filters.status}`}>
                    {filters.status}
                  </option>
                )}
            </optgroup>
          </select>
          <select
            className={`quiet${filters.assignment !== "any" ? " is-active" : ""}`}
            aria-label="Task assignment filter"
            value={filters.assignment}
            onChange={(event) => {
              const { assigneeId: _previous, ...rest } = filters;
              choose(
                TaskQueryFilters.parse({
                  ...rest,
                  assignment: event.target.value,
                }),
                selectedView,
              );
            }}
          >
            <option value="any">Anyone</option>
            <option value="mine">Assigned to me</option>
            <option value="unassigned">Unassigned</option>
          </select>
          <select
            className={`quiet${filters.due !== "any" ? " is-active" : ""}`}
            aria-label="Task due filter"
            value={filters.due}
            onChange={(event) =>
              change({ due: event.target.value as Filters["due"] })
            }
          >
            <option value="any">Any due date</option>
            <option value="overdue">Overdue</option>
            <option value="today">Due today</option>
            <option value="undated">No due date</option>
          </select>
          {filters.projectId && (
            <button
              type="button"
              className="quiet"
              aria-label="Clear project filter"
              title="Clear project filter"
              onClick={() => {
                const { projectId: _previous, ...rest } = filters;
                choose(TaskQueryFilters.parse(rest), selectedView);
              }}
            >
              One project
              <X size={12} aria-hidden="true" />
            </button>
          )}
          {filters.assigneeId && (
            <button
              type="button"
              className="quiet"
              aria-label="Clear assignee filter"
              title="Clear assignee filter"
              onClick={() => {
                const { assigneeId: _previous, ...rest } = filters;
                choose(TaskQueryFilters.parse(rest), selectedView);
              }}
            >
              One assignee
              <X size={12} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
      {!saveAs && viewAlert}
      {notice && (
        <p className="notice success" role="status">
          <CheckCircle size={16} aria-hidden="true" />
          <span>{notice}</span>
        </p>
      )}
      {canWrite && (
        <BulkTaskEditor
          actions={actions}
          Dialog={Dialog}
          selected={[...selectedTasks.values()]}
          clear={() => setSelectedTasks(new Map())}
          saved={(count) => {
            setSelectedTasks(new Map());
            setNotice(`${count} ${count === 1 ? "task" : "tasks"} updated.`);
            setRevision((n) => n + 1);
          }}
        />
      )}
      {queue.error && (
        <div className="notice danger" role="alert">
          <span>{queue.error}</span>
          <button
            type="button"
            className="quiet"
            aria-disabled={queue.loading}
            onClick={() => {
              if (!queue.loading) setRevision((value) => value + 1);
            }}
          >
            Retry
          </button>
        </div>
      )}
      <div className="table-scroll projects-fit" aria-busy={queue.loading}>
        <table className="list-table projects-table">
          <thead>
            <tr>
              {canWrite && (
                <th className="select-col">
                  <input
                    type="checkbox"
                    aria-label={`Select ${loadedCount} loaded tasks`}
                    disabled={queue.loading || !queue.rows.length}
                    checked={
                      queue.rows.length > 0 &&
                      queue.rows
                        .slice(0, 50)
                        .every((task) => selectedTasks.has(task.id))
                    }
                    onChange={(event) =>
                      setSelectedTasks(
                        event.target.checked
                          ? new Map(
                              queue.rows
                                .slice(0, 50)
                                .map((task) => [task.id, task]),
                            )
                          : new Map(),
                      )
                    }
                  />
                </th>
              )}
              <th>Task</th>
              <th className="projects-col-project col-optional">
                Project
              </th>
              <th className="projects-col-status projects-col-compact">
                <span>Status</span>
              </th>
              <th className="projects-col-assignee col-optional">
                Assignee
              </th>
              <th className="projects-col-due" aria-sort="ascending">
                <span className="projects-inline">
                  Due date
                  <ArrowUp size={12} aria-hidden="true" />
                </span>
              </th>
            </tr>
          </thead>
          <tbody>
            {queue.rows.map((task) => {
              const assignee = task.assigneeId
                ? (task.assigneeName ?? "Assigned member")
                : null;
              const overdue =
                task.dueDate !== null &&
                task.dueDate < queue.today &&
                !isClosed(task.statusCategory);
              return (
                <tr
                  key={task.id}
                  className={selectedTasks.has(task.id) ? "selected" : undefined}
                >
                  {canWrite && (
                    <td className="select-col">
                      <label>
                        <input
                          type="checkbox"
                          aria-label={`Select task: ${task.title}`}
                          checked={selectedTasks.has(task.id)}
                          disabled={
                            queue.loading ||
                            (!selectedTasks.has(task.id) &&
                              selectedTasks.size >= 50)
                          }
                          onChange={(event) =>
                            setSelectedTasks((old) => {
                              const next = new Map(old);
                              if (event.target.checked) next.set(task.id, task);
                              else next.delete(task.id);
                              return next;
                            })
                          }
                        />
                      </label>
                    </td>
                  )}
                  <td>
                    <div className="projects-inline">
                      <PriorityIcon priority={task.priority} />
                      <span className="task-identifier">{task.identifier}</span>
                      <button
                        type="button"
                        className="record-link"
                        onClick={() =>
                          records?.open({
                            module: "projects",
                            type: "task",
                            id: task.id,
                          })
                        }
                        disabled={!records}
                      >
                        <span>{task.title}</span>
                      </button>
                    </div>
                  </td>
                  <td className="col-optional">
                    <button
                      type="button"
                      className="record-link projects-quiet-link"
                      onClick={() =>
                        records?.open({
                          module: "projects",
                          type: "project",
                          id: task.projectId,
                        })
                      }
                      disabled={!records}
                    >
                      <span>{task.projectName}</span>
                    </button>
                  </td>
                  <td className="projects-col-compact">
                    <span className="projects-inline" title={task.statusName}>
                      <span
                        className={`status-dot status-category-${task.statusCategory}`}
                        aria-hidden="true"
                      />
                      <span>{task.statusName}</span>
                    </span>
                  </td>
                  <td
                    className={`col-optional${assignee ? "" : " muted"}`}
                  >
                    <span className="projects-inline">
                      <Avatar name={assignee} size={18} />
                      <span>{assignee ?? "Unassigned"}</span>
                    </span>
                  </td>
                  <td className="muted">
                    {overdue && <OverdueMark />}
                    {task.dueDate ? (
                      <time dateTime={task.dueDate}>
                        {formatDay(task.dueDate)}
                      </time>
                    ) : (
                      "No date"
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {!queue.rows.length &&
        !queue.error &&
        (queue.loading ? (
          <p className="module-status" role="status">
            <Owen state="spin" className="oe-owen-inline" />
            Loading work…
          </p>
        ) : (
          <div className="empty-state">
            <ListChecks size={20} aria-hidden="true" />
            <h2>No tasks match this view</h2>
            {canWrite ? (
              <p>
                Change a filter, or{" "}
                <a className="text-link" href="/projects">
                  open Projects
                </a>{" "}
                to add work.
              </p>
            ) : (
              <p>Change a filter to see more tasks.</p>
            )}
          </div>
        ))}
      <div className="table-footer">
        <span>
          {answered && (
            <>
              {queue.rows.length}
              {queue.hasMore ? "+" : ""}{" "}
              {queue.rows.length === 1 && !queue.hasMore ? "task" : "tasks"}
              {" · "}
            </>
          )}
          Due date order, undated last
          {queue.today && (
            <>
              {" "}
              · Today is{" "}
              <time dateTime={queue.today}>{formatDay(queue.today)}</time>
            </>
          )}
        </span>
        {queue.hasMore && (
          <button
            type="button"
            className="quiet"
            aria-disabled={queue.loading}
            aria-busy={queue.loading}
            onClick={() => {
              if (!queue.loading) void queue.loadMore();
            }}
          >
            {queue.loading ? "Loading…" : "Load more"}
          </button>
        )}
      </div>
    </section>
  );
}
