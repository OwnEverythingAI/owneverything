import { useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import { TaskCalendarResult, TaskQueryFilters } from "@owneverything/contracts";
import type { ActionClient, ModulePageProps } from "@owneverything/core/web";
import { Avatar, Owen } from "@owneverything/ui";
import { CaretLeft } from "@phosphor-icons/react/CaretLeft";
import { CaretRight } from "@phosphor-icons/react/CaretRight";
import { MagnifyingGlass } from "@phosphor-icons/react/MagnifyingGlass";
import { localDate, useTaskQuery } from "./use-task-query.ts";
import { dateLabel, monthDays, shiftMonth } from "./calendar-dates.ts";
import { OverdueMark } from "./priority-icon.tsx";

export const DeadlineView = z
  .object({
    month: z
      .string()
      .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
      .refine((value) => value >= "1900-01" && value <= "2100-12")
      .default(() => localDate().slice(0, 7)),
    day: z.iso.date().default(localDate),
    query: z.string().max(200).default(""),
    assignment: z.enum(["any", "mine", "unassigned"]).default("any"),
    includeCompleted: z.boolean().default(false),
  })
  .refine(
    (value) => value.day.startsWith(value.month),
    "Choose a day in the selected month",
  );
type View = z.infer<typeof DeadlineView>;
export function TaskCalendar({
  actions,
  records,
  view,
  change,
}: {
  actions: ActionClient;
  records: ModulePageProps["records"];
  view: View;
  change(view: View): void;
}) {
  // Local calendar dates can differ from the server's date. Rendering the grid
  // after mount prevents hydration from retaining the server's aria-current day.
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const days = useMemo(() => monthDays(view.month), [view.month]);
  const filters = useMemo(
    () =>
      TaskQueryFilters.parse({
        query: view.query,
        assignment: view.assignment,
        includeCompleted: view.includeCompleted,
      }),
    [view.query, view.assignment, view.includeCompleted],
  );
  const dayFilters = useMemo(
    () => ({ ...filters, dueFrom: view.day, dueThrough: view.day }),
    [filters, view.day],
  );
  const [revision, setRevision] = useState(0);
  const agenda = useTaskQuery(
    actions,
    dayFilters,
    revision + (records?.revision ?? 0),
  );
  const [counts, setCounts] = useState<
    z.infer<typeof TaskCalendarResult>["days"]
  >([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const epoch = useRef(0);
  useEffect(() => {
    const current = ++epoch.current;
    setCounts([]);
    setLoading(true);
    setError("");
    if (!agenda.today) return;
    const timer = setTimeout(
      () => {
        void actions
          .execute("projects.task.calendar", {
            ...filters,
            from: days[0],
            through: days.at(-1),
            today: agenda.today,
          })
          .then((value) => {
            const result = TaskCalendarResult.parse(value);
            if (current === epoch.current) setCounts(result.days);
          })
          .catch((cause) => {
            if (current === epoch.current)
              setError(
                cause instanceof Error
                  ? cause.message
                  : "Unable to load deadlines",
              );
          })
          .finally(() => {
            if (current === epoch.current) setLoading(false);
          });
      },
      view.query ? 180 : 0,
    );
    return () => {
      clearTimeout(timer);
      epoch.current++;
    };
  }, [actions, filters, days, agenda.today, revision, records?.revision]);
  const byDate = new Map(counts.map((day) => [day.date, day]));
  const monthCount = counts
    .filter((day) => day.date.startsWith(view.month))
    .reduce((total, day) => total + day.count, 0);
  const selected = byDate.get(view.day);
  function month(value: string) {
    if (value >= "1900-01" && value <= "2100-12")
      change({ ...view, month: value, day: `${value}-01` });
  }
  if (!actions.permissions.includes("project:read"))
    return (
      <p className="module-empty">Your role does not include project access.</p>
    );
  if (!mounted)
    return (
      <p className="module-status" role="status">
        <Owen state="spin" className="oe-owen-inline" />
        Loading deadline calendar…
      </p>
    );
  return (
    <section
      className="module-page projects-calendar"
      aria-labelledby="deadline-title"
    >
      <header className="view-header">
        <div className="view-header-title">
          <h1 id="deadline-title">Deadline calendar</h1>
        </div>
        <div className="toolbar-actions">
          <button
            type="button"
            className="quiet"
            aria-label="Refresh deadlines"
            aria-disabled={loading || agenda.loading}
            aria-busy={loading || agenda.loading}
            onClick={() => {
              if (!loading && !agenda.loading) setRevision((n) => n + 1);
            }}
          >
            Refresh
          </button>
        </div>
      </header>
      <div className="view-toolbar projects-toolbar">
        <div className="view-toolbar-group">
          <button
            type="button"
            className="icon-button"
            aria-label="Previous deadline month"
            title="Previous month"
            disabled={view.month === "1900-01"}
            onClick={() => month(shiftMonth(view.month, -1))}
          >
            <CaretLeft size={16} aria-hidden="true" />
          </button>
          <input
            aria-label="Deadline month"
            type="month"
            min="1900-01"
            max="2100-12"
            value={view.month}
            onChange={(event) => {
              if (/^\d{4}-\d{2}$/.test(event.target.value))
                month(event.target.value);
            }}
          />
          <button
            type="button"
            className="icon-button"
            aria-label="Next deadline month"
            title="Next month"
            disabled={view.month === "2100-12"}
            onClick={() => month(shiftMonth(view.month, 1))}
          >
            <CaretRight size={16} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="quiet"
            disabled={!agenda.today}
            onClick={() =>
              change({
                ...view,
                month: agenda.today.slice(0, 7),
                day: agenda.today,
              })
            }
          >
            Today
          </button>
        </div>
        <div className="view-toolbar-group">
          <label className="search">
            <MagnifyingGlass size={14} aria-hidden="true" />
            <input
              type="search"
              aria-label="Search deadline tasks"
              maxLength={200}
              placeholder="Search tasks and projects…"
              value={view.query}
              onChange={(event) =>
                change({ ...view, query: event.target.value })
              }
            />
          </label>
          <select
            className={`quiet${view.assignment !== "any" ? " is-active" : ""}`}
            aria-label="Deadline assignment"
            value={view.assignment}
            onChange={(event) =>
              change({
                ...view,
                assignment: DeadlineView.shape.assignment.parse(
                  event.target.value,
                ),
              })
            }
          >
            <option value="any">Anyone</option>
            <option value="mine">Assigned to me</option>
            <option value="unassigned">Unassigned</option>
          </select>
          <label className="checkbox-label projects-toolbar-check">
            <input
              type="checkbox"
              checked={view.includeCompleted}
              onChange={(event) =>
                change({ ...view, includeCompleted: event.target.checked })
              }
            />
            Include completed
          </label>
        </div>
      </div>
      <div className="view-body projects-calendar-body projects-fit">
        {error && (
          <p className="notice danger" role="alert">
            {error}
          </p>
        )}
        <div className="projects-calendar-layout">
          <div>
            <div className="projects-calendar-weekdays" aria-hidden="true">
              {["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((day) => (
                <span key={day}>{day}</span>
              ))}
            </div>
            <div
              className="projects-calendar-grid"
              role="group"
              aria-label="Task deadlines by day"
              aria-busy={loading}
            >
              {days.map((day) => {
                const count = byDate.get(day);
                const outside = !day.startsWith(view.month);
                const disabled =
                  day.slice(0, 7) < "1900-01" || day.slice(0, 7) > "2100-12";
                const overdue =
                  day < agenda.today &&
                  count !== undefined &&
                  count.count > count.completed;
                return (
                  <button
                    key={day}
                    type="button"
                    disabled={disabled}
                    aria-label={`${dateLabel(day, { weekday: "long", month: "long", day: "numeric", year: "numeric" })}: ${loading ? "loading" : error ? "unavailable" : `${count?.count ?? 0} ${count?.count === 1 ? "task" : "tasks"}${overdue ? ", overdue" : ""}`}`}
                    aria-pressed={day === view.day}
                    aria-current={day === agenda.today ? "date" : undefined}
                    className={`projects-calendar-day${outside ? " is-outside" : ""}`}
                    onClick={() =>
                      change({ ...view, month: day.slice(0, 7), day })
                    }
                  >
                    <time dateTime={day}>{Number(day.slice(-2))}</time>
                    <span className="projects-calendar-count">
                      {overdue && <OverdueMark />}
                      {loading ? "…" : error ? "?" : (count?.count ?? "")}
                    </span>
                    {count?.completed ? (
                      <small>{count.completed} done</small>
                    ) : null}
                  </button>
                );
              })}
            </div>
          </div>
          <section
            className="projects-calendar-agenda"
            aria-label="Selected day tasks"
          >
            <div className="projects-calendar-agenda-heading">
              <h2>
                {dateLabel(view.day, {
                  weekday: "short",
                  month: "short",
                  day: "numeric",
                })}
              </h2>
              <span className="count">
                {selected?.count ?? (loading ? "…" : 0)}
              </span>
            </div>
            {agenda.error && (
              <p className="notice danger" role="alert">
                {agenda.error}
              </p>
            )}
            {agenda.rows.map((task) => {
              const assignee = task.assigneeId
                ? (task.assigneeName ?? "Assigned member")
                : null;
              return (
                <button
                  type="button"
                  className="projects-calendar-task"
                  key={task.id}
                  disabled={!records}
                  onClick={() =>
                    records?.open({
                      module: "projects",
                      type: "task",
                      id: task.id,
                    })
                  }
                >
                  <span className="projects-calendar-task-title">
                    <span className="task-identifier">{task.identifier}</span>{" "}
                    {task.title}
                  </span>
                  <span className="projects-calendar-task-meta">
                    <span className="projects-inline">
                      <span
                        className={`status-dot status-category-${task.statusCategory}`}
                        aria-hidden="true"
                      />
                      <span>{task.statusName}</span>
                    </span>
                    <span className="projects-inline">
                      <Avatar name={assignee} size={18} />
                      <span>{assignee ?? "Unassigned"}</span>
                    </span>
                    <span className="projects-row-detail">{task.projectName}</span>
                  </span>
                </button>
              );
            })}
            {agenda.loading && (
              <p className="module-status" role="status">
                <Owen state="spin" className="oe-owen-inline" />
                Loading day tasks…
              </p>
            )}
            {!agenda.loading && !agenda.error && !agenda.rows.length && (
              <p className="module-empty">No matching deadlines on this day.</p>
            )}
            {agenda.hasMore && (
              <button
                type="button"
                className="quiet"
                disabled={agenda.loading}
                onClick={() => void agenda.loadMore()}
              >
                More tasks for this day
              </button>
            )}
          </section>
        </div>
      </div>
      <div className="view-footer">
        <span>
          {loading
            ? "Counting matching tasks…"
            : error
              ? "Deadline counts are unavailable."
              : `${monthCount} matching ${monthCount === 1 ? "task" : "tasks"} this month`}{" "}
          · Tasks without a due date stay in Current work
        </span>
        {agenda.rows.length > 0 && (
          <span>
            {agenda.rows.length}
            {agenda.hasMore ? "+" : ""} shown for the selected day
          </span>
        )}
      </div>
    </section>
  );
}
