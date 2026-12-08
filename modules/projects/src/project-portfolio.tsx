import { MagnifyingGlass } from "@phosphor-icons/react/MagnifyingGlass";
import { useEffect, useRef, useState } from "react";
import type { z } from "zod";
import {
  ProjectPortfolioFilters,
  ProjectSearchResult,
  type ProjectSearchRow,
} from "@owneverything/contracts";
import type { ActionClient, ModulePageProps } from "@owneverything/core/web";
import { OnboardingConfigurationEditor } from "./configuration-web.tsx";
import { localDate } from "./use-task-query.ts";

type Filters = z.infer<typeof ProjectPortfolioFilters>;
type Row = z.infer<typeof ProjectSearchRow>;
const errorText = (cause: unknown) =>
  cause instanceof Error ? cause.message : "Unable to load projects";
export function ProjectPortfolio({
  actions,
  records,
  filters,
  change,
  openProject,
}: {
  actions: ActionClient;
  records: ModulePageProps["records"];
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
  if (!canRead) return <p>Your role does not include project access.</p>;
  return (
    <section
      className="module-page project-portfolio"
      aria-labelledby="portfolio-title"
    >
      <div className="page-heading">
        <div className="title-line">
          <h1 id="portfolio-title">Project portfolio</h1>
          <span className="count">
            {rows.length}
            {cursor ? "+" : ""}
          </span>
        </div>
        <button className="quiet" disabled={loading} onClick={() => setRefresh((n) => n + 1)}>
          Refresh portfolio
        </button>
      </div>
      <div className="portfolio-filters">
        <input
          aria-label="Search all projects"
          placeholder="Search projects and customers…"
          value={filters.query}
          maxLength={200}
          onChange={(event) =>
            change({ ...filters, query: event.target.value })
          }
        />
        <select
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
          {["planned", "active", "completed", "archived"].map((status) => (
            <option key={status}>{status}</option>
          ))}
        </select>
        <select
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
          <option value="unassigned">Unassigned owner</option>
        </select>
        <label>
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
            onClick={() => {
              const { companyId: _old, ...rest } = filters;
              change(rest);
            }}
          >
            Clear company filter
          </button>
        )}
      </div>
      {error && <p role="alert">{error}</p>}
      <div className="table-scroll" aria-busy={loading}>
        <table>
          <thead>
            <tr>
              <th>Project</th>
              <th>Customer</th>
              <th>Owner</th>
              <th>Status</th>
              <th>Tasks done</th>
              <th>Overdue</th>
              <th>Next due</th>
              <th>
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id}>
                <td>
                  <button
                    className="portfolio-record-link"
                    disabled={!records}
                    onClick={() =>
                      records?.open({
                        module: "projects",
                        type: "project",
                        id: row.id,
                      })
                    }
                  >
                    {row.name}
                  </button>
                </td>
                <td>
                  {row.companyName && records ? (
                    <button
                      className="portfolio-related-link"
                      onClick={() =>
                        records.open({
                          module: "crm",
                          type: "company",
                          id: row.companyId!,
                        })
                      }
                    >
                      {row.companyName}
                    </button>
                  ) : (
                    (row.companyName ?? "—")
                  )}
                </td>
                <td>
                  {row.ownerName ??
                    (row.ownerId ? "Assigned member" : "Unassigned")}
                </td>
                <td>{row.status}</td>
                <td>
                  <span
                    aria-label={`${row.completedTasks} of ${row.totalTasks} tasks complete`}
                  >
                    {row.completedTasks} / {row.totalTasks}
                  </span>
                </td>
                <td className={row.overdueTasks ? "work-overdue" : ""}>
                  {row.overdueTasks || "—"}
                </td>
                <td>{row.nextDueDate ?? "—"}</td>
                <td>
                  <button onClick={() => openProject(row.id)}>
                    Open workspace
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!rows.length && !loading && !error && (
        <div className="empty-state">
          <MagnifyingGlass size={20} aria-hidden />
          <h3>No projects match these filters.</h3>
          <p>Change the search or filters to see more projects.</p>
          {(filters.query ||
            filters.status ||
            filters.ownership !== "any" ||
            filters.overdueOnly ||
            filters.companyId) && (
            <p>
              <button
                type="button"
                onClick={() => change(ProjectPortfolioFilters.parse({}))}
              >
                Reset filters
              </button>
            </p>
          )}
        </div>
      )}
      <div className="table-footer">
        <span>
          {loading ? "Loading projects…" : `${rows.length} projects loaded`} ·
          Task counts include all project tasks · {today}
        </span>
        {cursor && (
          <button disabled={loading} onClick={() => void more()}>
            More portfolio projects
          </button>
        )}
      </div>
      {actions.permissions.includes("configuration:publish") && (
        <OnboardingConfigurationEditor actions={actions} />
      )}
    </section>
  );
}
