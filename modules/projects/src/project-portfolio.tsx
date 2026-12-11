import { ArrowRight } from "@phosphor-icons/react/ArrowRight";
import { MagnifyingGlass } from "@phosphor-icons/react/MagnifyingGlass";
import { useEffect, useRef, useState } from "react";
import type { z } from "zod";
import {
  ProjectPortfolioFilters,
  ProjectSearchResult,
  type ProjectSearchRow,
  type WorkspaceMember,
} from "@owneverything/contracts";
import { formatDay } from "@owneverything/core/web";
import type { ActionClient, ModulePageProps } from "@owneverything/core/web";
import { Avatar, Owen } from "@owneverything/ui";
import { OnboardingConfigurationEditor } from "./configuration-web.tsx";
import { Progress } from "./issue-views.tsx";
import { localDate } from "./use-task-query.ts";
import { sentenceCase, stateBadge } from "./workflow-web.ts";

type Filters = z.infer<typeof ProjectPortfolioFilters>;
type Row = z.infer<typeof ProjectSearchRow>;
const statuses = ["planned", "active", "completed", "archived"] as const;
const errorText = (cause: unknown) =>
  cause instanceof Error ? cause.message : "Unable to load projects";
export function ProjectPortfolio({
  actions,
  records,
  Dialog,
  members,
  filters,
  change,
  openProject,
}: {
  actions: ActionClient;
  records: ModulePageProps["records"];
  Dialog: ModulePageProps["Dialog"];
  members: readonly z.infer<typeof WorkspaceMember>[];
  filters: Filters;
  change(filters: Filters): void;
  openProject(id: string): void;
}) {
  const [rows, setRows] = useState<Row[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  // Resolve the browser's local day after hydration, as in the work queue.
  const [today, setToday] = useState("");
  const epoch = useRef(0);
  const filterKey = JSON.stringify(filters);
  const canRead = actions.permissions.includes("project:read");
  useEffect(() => {
    setToday(localDate());
    const timer = setInterval(() => setToday(localDate()), 60000);
    const focus = () => setToday(localDate());
    window.addEventListener("focus", focus);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", focus);
    };
  }, []);
  useEffect(() => {
    const current = ++epoch.current;
    setRows([]);
    setCursor(null);
    setError("");
    setLoading(canRead);
    if (!canRead || !today) return;
    const timer = setTimeout(
      () => {
        void actions
          .execute("projects.project.search", { ...filters, today, limit: 50 })
          .then((value) => {
            const result = ProjectSearchResult.parse(value);
            if (current === epoch.current) {
              setRows(result.rows);
              setCursor(result.nextCursor);
            }
          })
          .catch((cause) => {
            if (current === epoch.current) setError(errorText(cause));
          })
          .finally(() => {
            if (current === epoch.current) setLoading(false);
          });
      },
      filters.query ? 180 : 0,
    );
    return () => {
      clearTimeout(timer);
      epoch.current++;
    };
  }, [actions, filterKey, refresh, today, records?.revision, canRead]);
  async function more() {
    if (!cursor || loading) return;
    const current = epoch.current;
    setLoading(true);
    setError("");
    try {
      const result = ProjectSearchResult.parse(
        await actions.execute("projects.project.search", {
          ...filters,
          today,
          after: cursor,
          limit: 50,
        }),
      );
      if (current === epoch.current) {
        setRows((old) => [
          ...old,
          ...result.rows.filter(
            (row) => !old.some((existing) => existing.id === row.id),
          ),
        ]);
        setCursor(result.nextCursor);
      }
    } catch (cause) {
      if (current === epoch.current) setError(errorText(cause));
    } finally {
      if (current === epoch.current) setLoading(false);
    }
  }
  if (!canRead)
    return (
      <p className="module-empty">Your role does not include project access.</p>
    );
  const filtered = Boolean(
    filters.query ||
      filters.status ||
      filters.ownership !== "any" ||
      filters.overdueOnly ||
      filters.companyId,
  );
  // A count means something once a load has answered.
  const counted = rows.length > 0 || (!loading && !error);
  return (
    <section
      className="module-page project-portfolio"
      aria-labelledby="portfolio-title"
    >
      <header className="view-header">
        <div className="view-header-title">
          <h1 id="portfolio-title">Project portfolio</h1>
          {counted && (
            <span className="count">
              {rows.length}
              {cursor ? "+" : ""}
            </span>
          )}
        </div>
        <div className="toolbar-actions">
          <button
            type="button"
            className="quiet"
            aria-label="Refresh portfolio"
            aria-disabled={loading}
            aria-busy={loading}
            onClick={() => {
              if (!loading) setRefresh((n) => n + 1);
            }}
          >
            Refresh
          </button>
          {actions.permissions.includes("configuration:publish") && (
            <OnboardingConfigurationEditor
              actions={actions}
              Dialog={Dialog}
              members={members}
            />
          )}
        </div>
      </header>
      <div className="view-toolbar projects-toolbar">
        <div className="view-toolbar-group">
          <label className="search">
            <MagnifyingGlass size={14} aria-hidden="true" />
            <input
              type="search"
              aria-label="Search all projects"
              placeholder="Search projects and customers…"
              value={filters.query}
              maxLength={200}
              onChange={(event) =>
                change({ ...filters, query: event.target.value })
              }
            />
          </label>
        </div>
        <div className="view-toolbar-group">
          <select
            className={`quiet${filters.status ? " is-active" : ""}`}
            aria-label="Project status filter"
            value={filters.status ?? ""}
            onChange={(event) => {
              const { status: _old, ...rest } = filters;
              change(
                ProjectPortfolioFilters.parse({
                  ...rest,
                  ...(event.target.value ? { status: event.target.value } : {}),
                }),
              );
            }}
          >
            <option value="">All statuses</option>
            {statuses.map((status) => (
              <option key={status} value={status}>
                {sentenceCase(status)}
              </option>
            ))}
          </select>
          <select
            className={`quiet${filters.ownership !== "any" ? " is-active" : ""}`}
            aria-label="Project owner filter"
            value={filters.ownership}
            onChange={(event) =>
              change(
                ProjectPortfolioFilters.parse({
                  ...filters,
                  ownership: event.target.value,
                }),
              )
            }
          >
            <option value="any">All owners</option>
            <option value="mine">Owned by me</option>
            <option value="unassigned">No owner</option>
          </select>
          <label className="checkbox-label projects-toolbar-check">
            <input
              type="checkbox"
              checked={filters.overdueOnly}
              onChange={(event) =>
                change({ ...filters, overdueOnly: event.target.checked })
              }
            />
            Has overdue work
          </label>
          {filters.companyId && (
            <button
              type="button"
              className="quiet"
              onClick={() => {
                const { companyId: _old, ...rest } = filters;
                change(rest);
              }}
            >
              Clear company filter
            </button>
          )}
        </div>
      </div>
      <div className="view-body projects-fit" aria-busy={loading}>
        {error && (
          <p className="notice danger projects-view-notice" role="alert">
            {error}
          </p>
        )}
        <div className="table-scroll">
          <table className="list-table projects-table">
            <thead>
              <tr>
                <th>Project</th>
                <th className="projects-col-customer projects-col-extra">
                  Customer
                </th>
                <th className="projects-col-assignee col-optional">
                  Owner
                </th>
                <th className="projects-col-status col-secondary">
                  Status
                </th>
                <th className="projects-col-progress col-secondary">
                  Tasks done
                </th>
                <th className="numeric projects-col-count col-secondary">
                  Overdue
                </th>
                <th className="projects-col-due">Next due</th>
                <th className="actions-col projects-col-open">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const owner = row.ownerId
                  ? (row.ownerName ?? "Assigned member")
                  : null;
                return (
                  <tr key={row.id}>
                    <td>
                      <button
                        type="button"
                        className="record-link"
                        disabled={!records}
                        onClick={() =>
                          records?.open({
                            module: "projects",
                            type: "project",
                            id: row.id,
                          })
                        }
                      >
                        <span>{row.name}</span>
                      </button>
                    </td>
                    <td className="muted projects-col-extra">
                      {row.companyName && records ? (
                        <button
                          type="button"
                          className="record-link projects-quiet-link"
                          onClick={() =>
                            records.open({
                              module: "crm",
                              type: "company",
                              id: row.companyId!,
                            })
                          }
                        >
                          <span>{row.companyName}</span>
                        </button>
                      ) : (
                        (row.companyName ?? "—")
                      )}
                    </td>
                    <td
                      className={`col-optional${owner ? "" : " muted"}`}
                    >
                      <span className="projects-inline">
                        <Avatar name={owner} size={18} />
                        <span>{owner ?? "No owner"}</span>
                      </span>
                    </td>
                    <td className="col-secondary">
                      <span className={stateBadge(row.status)}>
                        {sentenceCase(row.status)}
                      </span>
                    </td>
                    <td className="col-secondary">
                      <Progress
                        name={row.name}
                        done={row.completedTasks}
                        total={row.totalTasks}
                      />
                    </td>
                    <td
                      className={`numeric col-secondary${row.overdueTasks ? "" : " muted"}`}
                    >
                      {row.overdueTasks || "—"}
                    </td>
                    <td className="muted">
                      {row.nextDueDate ? (
                        <time dateTime={row.nextDueDate}>
                          {formatDay(row.nextDueDate)}
                        </time>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td className="actions-col">
                      <button
                        type="button"
                        className="icon-button"
                        aria-label="Open workspace"
                        title="Open workspace"
                        onClick={() => openProject(row.id)}
                      >
                        <ArrowRight size={16} aria-hidden="true" />
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {!rows.length && !error && !loading && (
          <div className="empty-state">
            <MagnifyingGlass size={20} aria-hidden="true" />
            <h2>
              {filtered ? "No projects match these filters" : "No projects yet"}
            </h2>
            <p>
              {filtered
                ? "Change the search or filters to see more projects."
                : "Projects appear here when your team creates them."}
            </p>
            {filtered && (
              <button
                type="button"
                onClick={() => change(ProjectPortfolioFilters.parse({}))}
              >
                Clear filters
              </button>
            )}
          </div>
        )}
        {!rows.length && loading && (
          <p className="module-status projects-view-notice" role="status">
            <Owen state="spin" className="oe-owen-inline" />
            Loading projects…
          </p>
        )}
      </div>
      <div className="view-footer">
        <span>
          {counted &&
            `${rows.length}${cursor ? "+" : ""} ${rows.length === 1 && !cursor ? "project" : "projects"} · `}
          Counts cover every task in a project
          {today && (
            <>
              {" "}
              · Today is <time dateTime={today}>{formatDay(today)}</time>
            </>
          )}
        </span>
        {cursor && (
          <button
            type="button"
            className="quiet"
            aria-disabled={loading}
            aria-busy={loading}
            onClick={() => void more()}
          >
            Load more
          </button>
        )}
      </div>
    </section>
  );
}
