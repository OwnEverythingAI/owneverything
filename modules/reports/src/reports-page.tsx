import { useCallback, useEffect, useId, useState } from "react";
import type { z } from "zod";
import {
  ReportCatalog,
  ReportExport,
  ReportResult,
  type ReportArea,
  type ReportId,
  type ReportTile,
} from "@owneverything/contracts";
import type { ActionClient, ModulePageProps, RecordNavigation } from "@owneverything/core/web";
import { BarChart, MatrixTable, WeeklyChart } from "./charts.tsx";
import { age, delta, formatValue, periodLabel } from "./format.ts";

type Catalog = z.infer<typeof ReportCatalog>;
type Result = z.infer<typeof ReportResult>;
type Id = z.infer<typeof ReportId>;
type Tile = z.infer<typeof ReportTile>;

export const windowChoices = [4, 12, 26] as const;
const areas: { key: z.infer<typeof ReportArea>; title: string }[] = [
  { key: "work", title: "Work" },
  { key: "customers", title: "Customers" },
  { key: "operations", title: "Operations" },
  { key: "workspace", title: "Workspace" },
];

export function errorText(cause: unknown) {
  return cause instanceof Error ? cause.message : "The report could not be loaded";
}

export function StatTile({ tile, weeks }: { tile: Tile; weeks: number }) {
  const id = useId();
  const change = delta(tile);
  const arrow = change ? (change.change > 0 ? "↑" : change.change < 0 ? "↓" : "→") : "";
  return (
    <div className="report-tile" tabIndex={0} aria-describedby={id}>
      <span className="report-tile-label">
        {tile.title}
        {tile.estimate && <em className="report-estimate">Estimate</em>}
      </span>
      <strong className={tile.value === null ? "no-data" : undefined}>
        {formatValue(tile.value, tile.unit, tile.currency)}
      </strong>
      <span className={`report-delta ${change?.tone ?? "neutral"}`}>
        {!tile.windowed ? (
          "Now"
        ) : change ? (
          <>
            <span aria-hidden="true">{arrow}</span> {change.text}{" "}
            <span className="report-delta-basis">
              vs previous {weeks} {weeks === 1 ? "week" : "weeks"}
              {change.tone !== "neutral" && (
                <span className="sr-only">, {change.tone === "good" ? "an improvement" : "a deterioration"}</span>
              )}
            </span>
          </>
        ) : (
          `No comparison: no data for the previous ${weeks} ${weeks === 1 ? "week" : "weeks"}`
        )}
      </span>
      <span role="tooltip" id={id} className="report-tile-definition">
        {tile.definition}
      </span>
    </div>
  );
}

function download(file: z.infer<typeof ReportExport>) {
  const url = URL.createObjectURL(new Blob([file.csv], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = file.filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

function ReportSection({
  id,
  title,
  state,
  weeks,
  actions,
  records,
}: {
  id: Id;
  title: string;
  state: { result?: Result; error?: string; loading: boolean } | undefined;
  weeks: number;
  actions: ActionClient;
  records?: RecordNavigation | undefined;
}) {
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState("");
  const result = state?.result;
  const exportCsv = async () => {
    setExporting(true);
    setExportError("");
    try {
      download(ReportExport.parse(await actions.execute("reports.report.export", { report: id, weeks })));
    } catch (cause) {
      setExportError(errorText(cause));
    } finally {
      setExporting(false);
    }
  };
  const headingId = `report-${id}`;
  return (
    <section className="report-section" aria-labelledby={headingId} aria-busy={state?.loading || undefined}>
      <header className="report-section-head">
        <h3 id={headingId}>{title}</h3>
        <button type="button" onClick={() => void exportCsv()} disabled={!result || exporting}>
          {exporting ? "Exporting…" : "Export CSV"}
        </button>
      </header>
      {exportError && <p role="alert" className="report-error">{exportError}</p>}
      {state?.error && <p role="alert" className="report-error">{state.error}</p>}
      {!result && !state?.error && <p role="status" className="record-caption">Computing {title.toLowerCase()} report…</p>}
      {result && (
        <div className="report-body">
          <div className="report-tiles">
            {result.tiles.map((tile) => (
              <StatTile key={tile.key} tile={tile} weeks={result.window.weeks} />
            ))}
          </div>
          <div className="report-grid">
            {result.series.map((series) => (
              <div key={series.key} className={series.form === "multiples" && series.lines.length > 1 ? "report-wide" : undefined}>
                <WeeklyChart series={series} />
              </div>
            ))}
            {result.bars.map((bars) => (
              <BarChart key={bars.key} bars={bars} />
            ))}
            {result.tables.map((table) => (
              <MatrixTable key={table.key} table={table} />
            ))}
            {result.lists.map((list) => (
              <figure key={list.key} className="report-chart">
                <figcaption>
                  <span className="report-chart-title">{list.title}</span>
                  <span className="report-definition">{list.definition}</span>
                </figcaption>
                {list.rows.length === 0 ? (
                  <p className="empty-message">Nothing to show.</p>
                ) : (
                  <ol className="report-list">
                    {list.rows.map((row) => (
                      <li key={row.key}>
                        <button
                          type="button"
                          disabled={!row.reference || !records}
                          onClick={() => row.reference && records?.open(row.reference)}
                        >
                          <span>{row.label}</span>
                          <small>
                            {row.detail}
                            {row.at && ` · open ${age(row.at)}`}
                          </small>
                        </button>
                      </li>
                    ))}
                  </ol>
                )}
              </figure>
            ))}
          </div>
          {result.notes.length > 0 && (
            <ul className="report-notes" aria-label={`${title} report notes`}>
              {result.notes.map((note) => (
                <li key={note}>{note}</li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}

export function ReportsPage(props: ModulePageProps) {
  if (!props.actions)
    return (
      <section className="module-page reports-page" aria-labelledby="reports-title">
        <div className="page-heading">
          <div>
            <h1 id="reports-title">Reports</h1>
            <p>Operating reports computed from your workspace's records.</p>
          </div>
        </div>
        <p>Sign in to see reports. This preview contains no report data.</p>
      </section>
    );
  return <LiveReports {...props} actions={props.actions} />;
}

function useWeeks(viewState: ModulePageProps["viewState"]) {
  const [local, setLocal] = useState<number>(12);
  const stored = viewState?.value["weeks"];
  const weeks = (windowChoices as readonly unknown[]).includes(stored) ? (stored as number) : viewState ? 12 : local;
  const choose = useCallback(
    (next: number) => (viewState ? viewState.replace({ weeks: next }) : setLocal(next)),
    [viewState],
  );
  return [weeks, choose] as const;
}

function LiveReports({ actions, records, viewState }: ModulePageProps & { actions: ActionClient }) {
  const [weeks, setWeeks] = useWeeks(viewState);
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [catalogError, setCatalogError] = useState("");
  const [states, setStates] = useState<Partial<Record<Id, { result?: Result; error?: string; loading: boolean }>>>({});
  const allowed = actions.permissions.includes("reports:read");
  useEffect(() => {
    if (!allowed) return;
    let cancelled = false;
    actions
      .execute("reports.catalog", {})
      .then((value) => !cancelled && setCatalog(ReportCatalog.parse(value)))
      .catch((cause) => !cancelled && setCatalogError(errorText(cause)));
    return () => {
      cancelled = true;
    };
  }, [actions, allowed]);
  useEffect(() => {
    if (!catalog) return;
    let cancelled = false;
    for (const entry of catalog.reports.filter((r) => r.status === "available")) {
      // Refetch keeps the previous render, dimmed, until the new result arrives.
      setStates((s) => ({ ...s, [entry.report]: { ...s[entry.report], error: undefined, loading: true } }));
      actions
        .execute("reports.report.get", { report: entry.report, weeks })
        .then((value) => {
          if (!cancelled)
            setStates((s) => ({ ...s, [entry.report]: { result: ReportResult.parse(value), loading: false } }));
        })
        .catch((cause) => {
          if (!cancelled)
            setStates((s) => ({ ...s, [entry.report]: { error: errorText(cause), loading: false } }));
        });
    }
    return () => {
      cancelled = true;
    };
  }, [actions, catalog, weeks, records?.revision]);
  const period = Object.values(states).find((s) => s?.result)?.result?.window;
  const hidden = catalog?.reports.filter((r) => r.status !== "available") ?? [];
  return (
    <section className="module-page reports-page" aria-labelledby="reports-title">
      <div className="page-heading">
        <div>
          <h1 id="reports-title">Reports</h1>
          <p>
            Computed on request from the records you can read. Nothing is cached, stored or forecast. Weeks are UTC,
            Monday to Sunday.
          </p>
        </div>
      </div>
      {!allowed ? (
        <p>Reports are not available for this role.</p>
      ) : (
        <>
          <div className="report-filters">
            <div className="report-window" role="group" aria-label="Time window">
              {windowChoices.map((choice) => (
                <button
                  key={choice}
                  type="button"
                  aria-pressed={weeks === choice}
                  onClick={() => setWeeks(choice)}
                >
                  {choice} weeks
                </button>
              ))}
            </div>
            {period && (
              <p className="report-window-label">
                {periodLabel(period)}
                {period.partial && " (current week to date)"}. Compared with the {period.weeks} weeks before.
              </p>
            )}
          </div>
          {catalogError && <p role="alert" className="report-error">{catalogError}</p>}
          {!catalog && !catalogError && <p role="status">Loading reports…</p>}
          {catalog &&
            areas.map((area) => {
              const entries = catalog.reports.filter((r) => r.area === area.key && r.status === "available");
              if (!entries.length) return null;
              return (
                <section key={area.key} className="report-area" aria-labelledby={`report-area-${area.key}`}>
                  <h2 id={`report-area-${area.key}`}>{area.title}</h2>
                  {entries.map((entry) => (
                    <ReportSection
                      key={entry.report}
                      id={entry.report}
                      title={entry.title}
                      state={states[entry.report]}
                      weeks={weeks}
                      actions={actions}
                      records={records}
                    />
                  ))}
                </section>
              );
            })}
          {catalog && (
            <footer className="report-footer">
              {hidden.length > 0 && (
                <section aria-labelledby="reports-hidden">
                  <h2 id="reports-hidden">Hidden reports</h2>
                  <ul>
                    {hidden.map((entry) => (
                      <li key={entry.report}>
                        <strong>{entry.title}</strong>{" "}
                        {entry.status === "not_installed"
                          ? `needs the ${entry.modules.join(", ")} module, which is not installed.`
                          : `is not available for your role (needs ${entry.missing.join(", ")}).`}
                      </li>
                    ))}
                  </ul>
                </section>
              )}
              <section aria-labelledby="reports-omitted">
                <h2 id="reports-omitted">Not reported</h2>
                <ul>
                  {catalog.omitted.map((entry) => (
                    <li key={entry.title}>
                      <strong>{entry.title}</strong>: {entry.reason}
                    </li>
                  ))}
                </ul>
              </section>
            </footer>
          )}
        </>
      )}
    </section>
  );
}
