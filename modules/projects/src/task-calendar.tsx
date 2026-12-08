import { useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import { TaskCalendarResult, TaskQueryFilters } from "@owneverything/contracts";
import type { ActionClient, ModulePageProps } from "@owneverything/core/web";
import { localDate, useTaskQuery } from "./use-task-query.ts";
import { dateLabel, monthDays, shiftMonth } from "./calendar-dates.ts";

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
    return <p>Your role does not include project access.</p>;
  if (!mounted) return <p role="status">Loading deadline calendar…</p>;
  return (
    <section
      className="module-page task-calendar"
      aria-labelledby="deadline-title"
    >
      <div className="page-heading">
        <div>
          <h1 id="deadline-title">Deadline calendar</h1>
          <p className="record-caption">
            Project task due dates across the workspace.
          </p>
        </div>
        <button
          className="quiet"
          onClick={() => setRevision((n) => n + 1)}
          disabled={loading || agenda.loading}
        >
          Refresh deadlines
        </button>
      </div>
      <div className="deadline-toolbar">
        <div className="deadline-month">
          <button
            aria-label="Previous deadline month"
            disabled={view.month === "1900-01"}
            onClick={() => month(shiftMonth(view.month, -1))}
          >
            ←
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
            aria-label="Next deadline month"
            disabled={view.month === "2100-12"}
            onClick={() => month(shiftMonth(view.month, 1))}
          >
            →
          </button>
          <button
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
        <input
          aria-label="Search deadline tasks"
          maxLength={200}
          placeholder="Find tasks or projects…"
          value={view.query}
          onChange={(event) => change({ ...view, query: event.target.value })}
        />
        <select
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
          <option value="any">All owners</option>
          <option value="mine">Assigned to me</option>
          <option value="unassigned">Unassigned</option>
        </select>
        <label>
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
      {error && <p role="alert">{error}</p>}
      <div className="deadline-layout">
        <div>
          <div className="deadline-weekdays" aria-hidden="true">
            {["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((day) => (
              <span key={day}>{day}</span>
            ))}
          </div>
          <div
            className="deadline-grid"
            role="group"
            aria-label="Task deadlines by day"
            aria-busy={loading}
          >
            {days.map((day) => {
              const count = byDate.get(day);
              const outside = !day.startsWith(view.month);
              const disabled =
                day.slice(0, 7) < "1900-01" || day.slice(0, 7) > "2100-12";
              return (
                <button
                  key={day}
                  disabled={disabled}
                  aria-label={`${dateLabel(day, { weekday: "long", month: "long", day: "numeric", year: "numeric" })}: ${loading ? "loading" : error ? "unavailable" : `${count?.count ?? 0} tasks`}`}
                  aria-pressed={day === view.day}
                  aria-current={day === agenda.today ? "date" : undefined}
                  className={`${outside ? "outside " : ""}${day < agenda.today && count && count.count > count.completed ? "overdue" : ""}`}
                  onClick={() =>
                    change({ ...view, month: day.slice(0, 7), day })
                  }
                >
                  <time dateTime={day}>{Number(day.slice(-2))}</time>
                  <span>
                    {loading ? "…" : error ? "?" : (count?.count ?? "")}
                  </span>
                  {count?.completed ? (
                    <small>{count.completed} done</small>
                  ) : null}
                </button>
              );
            })}
          </div>
          <p className="record-caption">
            {loading
              ? "Counting all matching tasks…"
              : error
                ? "Deadline counts unavailable."
                : `${monthCount} matching tasks this month. Counts include every matching task.`}{" "}
            Undated tasks remain in Current work.
          </p>
        </div>
        <section className="deadline-agenda" aria-label="Selected day tasks">
          <div className="deadline-agenda-heading">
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
          {agenda.error && <p role="alert">{agenda.error}</p>}
          {agenda.rows.map((task) => (
            <button
              className="deadline-task-row"
              key={task.id}
              disabled={!records}
              onClick={() =>
                records?.open({ module: "projects", type: "task", id: task.id })
              }
            >
              <strong>
                <span className="task-identifier">{task.identifier}</span>{" "}
                {task.title}
              </strong>
              <span>{task.projectName}</span>
              <small>
                <span
                  className={`work-status work-status-${task.status} work-status-category-${task.statusCategory}`}
                >
                  {task.statusName}
                </span>
                {task.assigneeName ??
                  (task.assigneeId ? "Assigned member" : "Unassigned")}
              </small>
            </button>
          ))}
          {agenda.loading && <p role="status">Loading day tasks…</p>}
          {!agenda.loading && !agenda.error && !agenda.rows.length && (
            <p className="empty-message">No matching deadlines on this day.</p>
          )}
          {agenda.hasMore && (
            <button
              disabled={agenda.loading}
              onClick={() => void agenda.loadMore()}
            >
              More tasks for this day
            </button>
          )}
          {agenda.rows.length > 0 && (
            <p className="record-caption">
              {agenda.rows.length} tasks loaded
              {agenda.hasMore ? " · More available" : ""}
            </p>
          )}
        </section>
      </div>
    </section>
  );
}
