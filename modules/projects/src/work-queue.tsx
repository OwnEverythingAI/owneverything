import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import {
  TaskQueryFilters,
  TaskSavedView,
  type TaskSearchRow,
} from "@owneverything/contracts";
import { formatDay } from "@owneverything/core/web";
import type { ActionClient, ModulePageProps } from "@owneverything/core/web";
import { BulkTaskEditor } from "./bulk-task-editor.tsx";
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
    <p>Connect a workspace to query and save your team's current work.</p>
  );
}

function LiveWorkQueue({
  actions,
  records,
  viewState,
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
  const [deleting, setDeleting] = useState(false);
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
    setDeleting(false);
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
      setDeleting(false);
      pending.current = null;
    } catch (cause) {
      setViewError(errorText(cause));
    } finally {
      setSaving(false);
    }
  }

  if (!queue.canRead)
    return (
      <p role="status">Your role does not include access to project work.</p>
    );
  return (
    <section className="work-queue" aria-label="Project work queue">
      <div className="work-queue-presets" aria-label="Task views">
        {presets.map((preset) => (
          <button
            key={preset.name}
            aria-pressed={!selectedView && same(filters, preset.filters)}
            className={
              !selectedView && same(filters, preset.filters) ? "active" : ""
            }
            onClick={() => choose(preset.filters)}
          >
            {preset.name}
          </button>
        ))}
        <span className="work-queue-spacer" />
        <button
          className="quiet"
          onClick={() => setRevision((value) => value + 1)}
          disabled={queue.loading}
        >
          Refresh work
        </button>
      </div>
      <div className="work-queue-toolbar">
        <input
          className="work-queue-search"
          aria-label="Search all tasks"
          placeholder="Search tasks and projects…"
          maxLength={200}
          value={filters.query}
          onChange={(event) => change({ query: event.target.value })}
        />
        <select
          aria-label="Task status filter"
          value={
            filters.status
              ? `status:${filters.status}`
              : filters.statusCategory
                ? `category:${filters.statusCategory}`
                : ""
          }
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
              }),
              selectedView,
            );
          }}
        >
          <option value="">
            {filters.includeCompleted ? "Any status" : "Open statuses"}
          </option>
          <optgroup label="Status category, any workflow">
            {Object.entries(categoryNames).map(([value, label]) => (
              <option key={value} value={`category:${value}`}>
                {label}
              </option>
            ))}
          </optgroup>
          <optgroup label="Default workflow status">
            {defaultWorkflow.statuses.map((status) => (
              <option key={status.key} value={`status:${status.key}`}>
                {status.name}
              </option>
            ))}
            {filters.status &&
              !defaultWorkflow.statuses.some((s) => s.key === filters.status) && (
                <option value={`status:${filters.status}`}>{filters.status}</option>
              )}
          </optgroup>
        </select>
        <select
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
        <button
          onClick={() => {
            setSaveAs(!saveAs);
            setName(currentView?.name ?? "");
            setDeleting(false);
          }}
        >
          Save view
        </button>
      </div>
      <div className="work-queue-saved">
        <label>
          Saved views{" "}
          <select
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
              {viewsLoading ? "Loading views…" : "Personal views"}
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
        </label>
        {currentView && (
          <>
            <span>
              {same(filters, currentView.filters)
                ? "Saved filters"
                : "Unsaved filter changes"}
            </span>
            <button
              onClick={() => {
                setSaveAs(true);
                setName(currentView.name);
              }}
            >
              Edit view
            </button>
            <button className="danger" onClick={() => setDeleting(true)} disabled={saving}>
              Delete view
            </button>
          </>
        )}
        {viewsAfter && (
          <button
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
        {filters.projectId && (
          <button
            onClick={() => {
              const { projectId: _previous, ...rest } = filters;
              choose(TaskQueryFilters.parse(rest), selectedView);
            }}
          >
            Project filter ×
          </button>
        )}
        {filters.assigneeId && (
          <button
            onClick={() => {
              const { assigneeId: _previous, ...rest } = filters;
              choose(TaskQueryFilters.parse(rest), selectedView);
            }}
          >
            Specific assignee ×
          </button>
        )}
        <label>
          <input
            type="checkbox"
            checked={filters.includeCompleted}
            onChange={(event) =>
              change({ includeCompleted: event.target.checked })
            }
          />
          Include completed
        </label>
      </div>
      {saveAs && (
        <form
          className="work-queue-save"
          onSubmit={(event) => {
            event.preventDefault();
            void save("create");
          }}
        >
          <label>
            View name{" "}
            <input
              aria-label="View name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              required
              maxLength={60}
            />
          </label>
          <button className="primary" disabled={saving || !name.trim()}>
            Save as new view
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
          <button
            className="quiet"
            type="button"
            disabled={saving}
            onClick={() => setSaveAs(false)}
          >
            Cancel
          </button>
        </form>
      )}
      {deleting && (
        <div className="work-queue-save">
          <span>Delete “{currentView?.name}”? Tasks will stay in place.</span>
          <button className="danger" disabled={saving} onClick={() => void save("delete")}>
            Delete saved view
          </button>
          <button disabled={saving} onClick={() => setDeleting(false)}>
            Keep view
          </button>
        </div>
      )}
      {viewError && (
        <div role="alert">
          <p>{viewError}</p>
          <button
            className="quiet"
            onClick={() => setViewsRevision((value) => value + 1)}
            disabled={viewsLoading}
          >
            Reload saved views
          </button>
        </div>
      )}
      {notice && (
        <p className="work-queue-notice" role="status">
          {notice}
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
            setNotice(`${count} tasks updated.`);
            setRevision((n) => n + 1);
          }}
        />
      )}
      {queue.error && <p role="alert">{queue.error}</p>}
      <div className="table-scroll work-queue-table" aria-busy={queue.loading}>
        <table>
          <thead>
            <tr>
              {canWrite && (
                <th className="work-queue-select">
                  <input
                    type="checkbox"
                    aria-label={`Select ${Math.min(50, queue.rows.length)} loaded tasks`}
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
              <th className="work-queue-project-column">Project</th>
              <th className="work-queue-status-column">Status</th>
              <th className="work-queue-assignee-column">Assignee</th>
              <th className="work-queue-due-column">Due date ↑</th>
            </tr>
          </thead>
          <tbody>
            {queue.rows.map((task) => (
              <tr
                key={task.id}
                className={
                  selectedTasks.has(task.id)
                    ? "work-queue-row-selected"
                    : undefined
                }
              >
                {canWrite && (
                  <td className="work-queue-select">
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
                  </td>
                )}
                <td>
                  <div className="work-queue-task">
                  <span className="task-identifier">{task.identifier}</span>
                  <button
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
                    {task.title}
                  </button>
                  </div>
                </td>
                <td>
                  <button
                    className="record-link work-queue-project"
                    onClick={() =>
                      records?.open({
                        module: "projects",
                        type: "project",
                        id: task.projectId,
                      })
                    }
                    disabled={!records}
                  >
                    {task.projectName}
                  </button>
                </td>
                <td>
                  <span
                    className={`work-status work-status-${task.status} work-status-category-${task.statusCategory}`}
                  >
                    {task.statusName}
                  </span>
                </td>
                <td>
                  {task.assigneeId ? (
                    (task.assigneeName ?? "Assigned member")
                  ) : (
                    <span className="muted">Unassigned</span>
                  )}
                </td>
                <td
                  className={
                    task.dueDate &&
                    task.dueDate < queue.today &&
                    !isClosed(task.statusCategory)
                      ? "work-overdue"
                      : ""
                  }
                >
                  {task.dueDate ? (
                    <time dateTime={task.dueDate} title={task.dueDate}>
                      {formatDay(task.dueDate)}
                    </time>
                  ) : (
                    "—"
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {!queue.rows.length && (
          <p className="work-queue-empty">
            {queue.loading ? (
              "Loading work…"
            ) : queue.error ? (
              "Work could not be loaded. Refresh to try again."
            ) : (
              <>
                No tasks match this view. Change a filter,{" "}
                <a className="text-link" href="/projects">
                  open Projects
                </a>{" "}
                to create work, or{" "}
                <a className="text-link" href="/catalog">
                  browse App Catalog
                </a>
                .
              </>
            )}
          </p>
        )}
      </div>
      <div className="table-footer">
        <span>
          {queue.rows.length}
          {queue.hasMore ? "+" : ""} tasks · Due date order · {queue.today}
        </span>
        {queue.hasMore && (
          <button
            disabled={queue.loading}
            onClick={() => void queue.loadMore()}
          >
            {queue.loading ? "Loading…" : "Load more work"}
          </button>
        )}
      </div>
    </section>
  );
}
