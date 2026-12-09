import { useEffect, useId, useRef, useState } from "react";
import type { z } from "zod";
import { ChartBar } from "@phosphor-icons/react/ChartBar";
import { ChatCircle } from "@phosphor-icons/react/ChatCircle";
import { CheckSquare } from "@phosphor-icons/react/CheckSquare";
import { FileText } from "@phosphor-icons/react/FileText";
import { Handshake } from "@phosphor-icons/react/Handshake";
import { Lifebuoy } from "@phosphor-icons/react/Lifebuoy";
import { Siren } from "@phosphor-icons/react/Siren";
import { Warning } from "@phosphor-icons/react/Warning";
import {
  ReportCatalog,
  ReportExport,
  ReportId,
  ReportResult,
  type ReportAvailability,
  type ReportTile,
} from "@owneverything/contracts";
import {
  formatDay,
  type ActionClient,
  type ModulePageProps,
  type RecordNavigation,
} from "@owneverything/core/web";
import { BarChart, MatrixTable, RecordList, WeeklyChart } from "./charts.tsx";
import { delta, formatValue, periodDays, tileValue } from "./format.ts";

type Catalog = z.infer<typeof ReportCatalog>;
type Entry = z.infer<typeof ReportAvailability>;
type Result = z.infer<typeof ReportResult>;
type Id = z.infer<typeof ReportId>;
type Tile = z.infer<typeof ReportTile>;
type Loaded = { result?: Result; error?: string; loading: boolean };

export const windowChoices = [4, 12, 26] as const;
/** Each report's name and icon, for the sidebar, the header and Home. */
export const reports: Record<Id, { title: string; icon: typeof ChartBar }> = {
  issues: { title: "Tasks", icon: CheckSquare },
  support: { title: "Support", icon: Lifebuoy },
  sales: { title: "Sales", icon: Handshake },
  operations: { title: "Operations", icon: Siren },
  messages: { title: "Messages", icon: ChatCircle },
  documents: { title: "Documents", icon: FileText },
};

export function errorText(cause: unknown) {
  return cause instanceof Error ? cause.message : "The report could not be loaded";
}

/** A period's first and last UTC days. */
export function Period({ period }: { period: { from: string; to: string } }) {
  const { first, last } = periodDays(period);
  return (
    <>
      <time dateTime={first}>{formatDay(first)}</time> to <time dateTime={last}>{formatDay(last)}</time>
    </>
  );
}

/**
 * One figure with its change against the previous window. The page names that
 * window once, above the reports; Home has no such sentence, so there `versus`
 * spells it out in each tile.
 */
export function StatTile({ tile, weeks, versus = false }: { tile: Tile; weeks: number; versus?: boolean }) {
  const id = useId();
  const change = delta(tile);
  const arrow = change ? (change.change > 0 ? "↑" : change.change < 0 ? "↓" : "→") : "";
  const shown = tileValue(tile);
  const exact = formatValue(tile.value, tile.unit, tile.currency);
  return (
    <div className="stat-tile report-tile" tabIndex={0} aria-describedby={id}>
      <span className="stat-label">{tile.title}</span>
      <strong className={`stat-value${tile.value === null ? " report-no-data" : ""}`}>{shown}</strong>
      <span className="stat-detail">
        {!tile.windowed ? (
          // "Open now" already says it is a snapshot.
          !/\bnow\b/i.test(tile.title) && "Now"
        ) : change ? (
          <>
            <span className={`report-delta ${change.tone}`}>
              <span aria-hidden="true">{arrow}</span> {change.text}
            </span>
            <span className={versus ? undefined : "sr-only"}>
              {" "}
              vs previous {weeks} {weeks === 1 ? "week" : "weeks"}
            </span>
            {change.tone !== "neutral" && (
              <span className="sr-only">, {change.tone === "good" ? "an improvement" : "a deterioration"}</span>
            )}
          </>
        ) : (
          "No earlier data"
        )}
        {tile.estimate && (
          <>
            {" "}
            <span className="badge">Estimate</span>
          </>
        )}
      </span>
      <span role="tooltip" id={id} className="report-tile-definition">
        {tile.definition}
        {shown !== exact && ` Exactly ${exact}.`}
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

/** Each report exports on its own; a failure is shown with the report it belongs to. */
function useExport(actions: ActionClient, weeks: number) {
  const [busy, setBusy] = useState<readonly Id[]>([]);
  const [failures, setFailures] = useState<Partial<Record<Id, string>>>({});
  const run = async (report: Id) => {
    setBusy((all) => [...all, report]);
    setFailures((all) => ({ ...all, [report]: undefined }));
    try {
      download(ReportExport.parse(await actions.execute("reports.report.export", { report, weeks })));
    } catch (cause) {
      setFailures((all) => ({ ...all, [report]: errorText(cause) }));
    } finally {
      setBusy((all) => all.filter((id) => id !== report));
    }
  };
  return { busy, failures, run };
}
type Exporter = ReturnType<typeof useExport>;

function ExportButton({ report, ready, exporter }: { report: Id; ready: boolean; exporter: Exporter }) {
  const busy = exporter.busy.includes(report);
  return (
    // While it exports the button is aria-disabled, not disabled, so it keeps the focus.
    <button
      type="button"
      className="quiet"
      onClick={() => {
        if (!busy) void exporter.run(report);
      }}
      disabled={!ready}
      aria-disabled={busy || undefined}
    >
      {busy ? "Exporting…" : "Export CSV"}
    </button>
  );
}

function ReportSection({
  entry,
  state,
  exporter,
  records,
  titled,
  onRetry,
}: {
  entry: Entry;
  state: Loaded | undefined;
  exporter: Exporter;
  records?: RecordNavigation | undefined;
  /** False when the view header already names this report and holds its export. */
  titled: boolean;
  onRetry: () => void;
}) {
  const result = state?.result;
  const exportFailure = exporter.failures[entry.report];
  const headingId = `report-${entry.report}`;
  const figures = result
    ? result.series.length + result.bars.length + result.tables.length + result.lists.length
    : 0;
  return (
    <section
      className="module-section"
      aria-labelledby={titled ? headingId : undefined}
      aria-busy={state?.loading || undefined}
    >
      {titled && (
        <div className="module-section-heading">
          <h2 id={headingId}>{entry.title}</h2>
          <ExportButton report={entry.report} ready={Boolean(result)} exporter={exporter} />
        </div>
      )}
      {exportFailure && (
        <p role="alert" className="notice danger">
          <Warning size={16} aria-hidden="true" />
          <span>{exportFailure}</span>
        </p>
      )}
      {state?.error && (
        <p role="alert" className="notice danger">
          <Warning size={16} aria-hidden="true" />
          <span>{state.error}</span>
          <button type="button" className="quiet" onClick={onRetry}>
            Retry
          </button>
        </p>
      )}
      {!result && !state?.error && (
        <p role="status" className="module-status">Computing the {entry.title.toLowerCase()} report…</p>
      )}
      {result && (
        <div className="report-body">
          <div className="stat-grid report-tiles">
            {result.tiles.map((tile) => (
              <StatTile key={tile.key} tile={tile} weeks={result.window.weeks} />
            ))}
          </div>
          {figures > 0 && (
            <div className="report-grid">
              {result.series.map((series) => (
                <div key={series.key} className={series.form === "multiples" && series.lines.length > 1 ? "report-wide" : undefined}>
                  <WeeklyChart series={series} />
                </div>
              ))}
              {result.bars.map((bars, i) => (
                // Each currency's charts start a row of their own.
                <BarChart key={bars.key} bars={bars} rowStart={i > 0 && bars.currency !== result.bars[i - 1]?.currency} />
              ))}
              {result.tables.map((table) => (
                <MatrixTable key={table.key} table={table} />
              ))}
              {result.lists.map((list) => (
                <RecordList key={list.key} list={list} records={records} />
              ))}
            </div>
          )}
          {result.notes.length > 0 && (
            <ul className="report-notes" aria-label={`${entry.title} report notes`}>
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
      <section className="module-page" aria-labelledby="reports-title">
        <div className="page-heading">
          <div>
            <h1 id="reports-title">Reports</h1>
            <p>Operating reports computed from your workspace's records.</p>
          </div>
        </div>
        <div className="empty-state">
          <ChartBar size={20} aria-hidden="true" />
          <h2>Sign in to see reports</h2>
          <p>This preview contains no report data.</p>
        </div>
      </section>
    );
  return <LiveReports {...props} actions={props.actions} />;
}

/** The window and the report on show live in the link, so a reload or a shared link returns to them. */
function useView(viewState: ModulePageProps["viewState"]) {
  const [local, setLocal] = useState<Readonly<Record<string, unknown>>>({});
  const stored = viewState?.value ?? local;
  const weeks = windowChoices.find((choice) => choice === stored["weeks"]) ?? 12;
  const report = ReportId.safeParse(stored["view"]).data;
  const replace = (value: Readonly<Record<string, unknown>>) =>
    viewState ? viewState.replace(value) : setLocal(value);
  return {
    weeks,
    report,
    setWeeks: (next: number) => replace({ weeks: next, ...(report ? { view: report } : {}) }),
    open: (next: Id | undefined) =>
      replace({ ...("weeks" in stored ? { weeks } : {}), ...(next ? { view: next } : {}) }),
  };
}

/** The apps reports read from, by module ID, as people know them. */
const apps: Record<string, string> = {
  projects: "Projects",
  support: "Support",
  crm: "CRM",
  ops: "Ops",
  messaging: "Messages",
  documents: "Documents",
};
/** The exact permissions, for an owner who needs to grant them. */
const missingTitle = (entry: Entry) =>
  entry.missing.length ? `Missing ${entry.missing.join(", ")}` : undefined;
function hiddenBecause(entry: Entry) {
  const sources = entry.modules.map((id) => apps[id] ?? id).join(" and ");
  return entry.status === "not_installed"
    ? `needs the ${sources} app, which is not enabled.`
    : `needs read access to ${sources}, which your role does not have.`;
}

function LiveReports({ actions, records, viewState, navigation }: ModulePageProps & { actions: ActionClient }) {
  const view = useView(viewState);
  const { weeks, report } = view;
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [catalogError, setCatalogError] = useState("");
  const [states, setStates] = useState<Partial<Record<Id, Loaded>>>({});
  // "Retry" after a failure bumps one of these to run its request again.
  const [catalogAttempt, setCatalogAttempt] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const exporter = useExport(actions, weeks);
  const body = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const allowed = actions.permissions.includes("reports:read");
  useEffect(() => {
    if (!allowed) return;
    let cancelled = false;
    setCatalogError("");
    actions
      .execute("reports.catalog", {})
      .then((value) => !cancelled && setCatalog(ReportCatalog.parse(value)))
      .catch((cause) => !cancelled && setCatalogError(errorText(cause)));
    return () => {
      cancelled = true;
    };
  }, [actions, allowed, catalogAttempt]);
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
  }, [actions, catalog, weeks, records?.revision, attempt]);
  // Another report starts at its top.
  useEffect(() => {
    body.current?.scrollTo({ top: 0 });
  }, [report]);

  if (!allowed)
    return (
      <section className="module-page reports-page" aria-labelledby="reports-title">
        <header className="view-header">
          <div className="view-header-title">
            <h1 id="reports-title">Reports</h1>
          </div>
        </header>
        <div className="view-body">
          <div className="empty-state">
            <ChartBar size={20} aria-hidden="true" />
            <h2>Reports are not available for this role</h2>
            <p>Your role does not have read access to Reports.</p>
          </div>
        </div>
      </section>
    );

  const available = catalog?.reports.filter((r) => r.status === "available") ?? [];
  const hidden = catalog?.reports.filter((r) => r.status !== "available") ?? [];
  const chosen = report && catalog?.reports.find((r) => r.report === report);
  const shown = report ? available.filter((r) => r.report === report) : available;
  const period = Object.values(states).find((s) => s?.result)?.result?.window;
  // A report of current totals (Sales), a hidden report and a view with no reports have no window to choose.
  const one = report ? states[report]?.result : undefined;
  const snapshot = Boolean(one && !one.tiles.some((tile) => tile.windowed) && one.series.length === 0);
  const unavailable = Boolean(catalog && (report ? chosen?.status !== "available" : available.length === 0));

  const link = (target: Id | undefined, label: string, Icon: typeof ChartBar) => (
    <button
      key={target ?? "all"}
      type="button"
      className="side-nav-item"
      aria-current={report === target ? "page" : undefined}
      onClick={() => {
        view.open(target);
        navigation?.close();
      }}
    >
      <Icon size={16} aria-hidden="true" />
      <span>{label}</span>
    </button>
  );
  const nav = (
    <nav aria-label="Report views">
      <div className="side-nav-group">{link(undefined, "All reports", ChartBar)}</div>
      {available.length > 0 && (
        <div className="side-nav-group">
          {available.map((entry) => link(entry.report, entry.title, reports[entry.report].icon))}
        </div>
      )}
    </nav>
  );

  return (
    <section className="module-page reports-page" aria-labelledby="reports-title">
      {navigation?.render(nav)}
      <header className="view-header">
        <div className="view-header-title">
          <h1 id="reports-title" ref={heading} tabIndex={-1}>
            {report ? (chosen?.title ?? reports[report].title) : "All reports"}
          </h1>
        </div>
        <div className="toolbar-actions">
          {chosen?.status === "available" && (
            <ExportButton
              report={chosen.report}
              ready={Boolean(states[chosen.report]?.result)}
              exporter={exporter}
            />
          )}
          {!snapshot && !unavailable && (
            <div className="segmented" role="group" aria-label="Time window">
              {windowChoices.map((choice) => (
                <button
                  key={choice}
                  type="button"
                  className={weeks === choice ? "active" : ""}
                  aria-pressed={weeks === choice}
                  onClick={() => view.setWeeks(choice)}
                >
                  {choice} weeks
                </button>
              ))}
            </div>
          )}
        </div>
      </header>
      {!unavailable && (
        <p className="view-description">
          {snapshot ? (
            "Current totals. This report has no time window."
          ) : period?.weeks === weeks ? (
            <>
              <Period period={period} />
              {period.partial && " (current week to date)"}, compared with the {weeks} weeks before.
            </>
          ) : (
            `The last ${weeks} weeks, compared with the ${weeks} weeks before.`
          )}
        </p>
      )}
      <div className="view-body reading" ref={body}>
        {catalogError && (
          <p role="alert" className="notice danger">
            <Warning size={16} aria-hidden="true" />
            <span>{catalogError}</span>
            <button type="button" className="quiet" onClick={() => setCatalogAttempt((n) => n + 1)}>
              Retry
            </button>
          </p>
        )}
        {!catalog && !catalogError && <p role="status" className="module-status">Loading reports…</p>}
        {shown.map((entry) => (
          <ReportSection
            key={entry.report}
            entry={entry}
            state={states[entry.report]}
            exporter={exporter}
            records={records}
            titled={!report}
            onRetry={() => setAttempt((n) => n + 1)}
          />
        ))}
        {catalog && shown.length === 0 && (
          <div className="empty-state">
            <ChartBar size={20} aria-hidden="true" />
            <h2>{chosen ? `${chosen.title} is hidden` : "No reports to show"}</h2>
            <p title={chosen && missingTitle(chosen)}>
              {chosen
                ? `${chosen.title} ${hiddenBecause(chosen)}`
                : "A report appears when its app is enabled and your role can read it."}
            </p>
            {chosen && (
              <button
                type="button"
                onClick={() => {
                  view.open(undefined);
                  // This button leaves with the view; the title stays and takes the focus.
                  heading.current?.focus();
                }}
              >
                Show all reports
              </button>
            )}
          </div>
        )}
        {catalog && !report && hidden.length > 0 && (
          <section className="module-section" aria-labelledby="reports-hidden">
            <div className="module-section-heading">
              <h2 id="reports-hidden">Hidden reports</h2>
            </div>
            <ul className="report-notes">
              {hidden.map((entry) => (
                <li key={entry.report} title={missingTitle(entry)}>
                  <strong>{entry.title}</strong> {hiddenBecause(entry)}
                </li>
              ))}
            </ul>
          </section>
        )}
        {catalog && !report && catalog.omitted.length > 0 && (
          <section className="module-section" aria-labelledby="reports-omitted">
            <div className="module-section-heading">
              <div>
                <h2 id="reports-omitted">Not reported</h2>
                <p>Left out rather than approximated.</p>
              </div>
            </div>
            <ul className="report-notes">
              {catalog.omitted.map((entry) => (
                <li key={entry.title}>
                  <strong>{entry.title}</strong>: {entry.reason}
                </li>
              ))}
            </ul>
          </section>
        )}
        {catalog && !unavailable && (
          <p className="report-footnote">
            Computed on request from the records you can read. Nothing is cached, stored or forecast. Weeks are
            UTC, Monday to Sunday.
          </p>
        )}
      </div>
    </section>
  );
}
