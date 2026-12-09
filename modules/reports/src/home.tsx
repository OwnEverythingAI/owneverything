import { useEffect, useState } from "react";
import type { z } from "zod";
import { Warning } from "@phosphor-icons/react/Warning";
import { ReportHeadlines } from "@owneverything/contracts";
import type { ModulePageProps } from "@owneverything/core/web";
import { errorText, Period, reports, StatTile } from "./reports-page.tsx";

/** Home: up to three headline numbers over the last four UTC weeks. */
export function ReportsHome({ actions, records }: ModulePageProps) {
  const [headlines, setHeadlines] = useState<z.infer<typeof ReportHeadlines> | null>(null);
  const [error, setError] = useState("");
  const allowed = Boolean(actions?.permissions.includes("reports:read"));
  useEffect(() => {
    if (!actions || !allowed) return;
    let cancelled = false;
    actions
      .execute("reports.headlines", {})
      .then((value) => !cancelled && setHeadlines(ReportHeadlines.parse(value)))
      .catch((cause) => !cancelled && setError(errorText(cause)));
    return () => {
      cancelled = true;
    };
  }, [actions, allowed, records?.revision]);
  if (!allowed) return <p className="module-empty">Reports are not available for this role.</p>;
  if (error)
    return (
      <p role="alert" className="notice danger">
        <Warning size={16} aria-hidden="true" />
        <span>{error}</span>
      </p>
    );
  if (!headlines) return <p role="status" className="module-status">Computing headlines…</p>;
  const { window: period, tiles } = headlines;
  return (
    <>
      <div className="tab-summary">
        <p>
          <Period period={period} />, the last {period.weeks} UTC weeks.
        </p>
        <a className="button-link" href="/reports">
          Open reports
        </a>
      </div>
      {tiles.length ? (
        <div className="stat-grid report-tiles">
          {tiles.map(({ report, tile }) => (
            <StatTile
              key={`${report}:${tile.key}`}
              tile={{ ...tile, title: `${reports[report].title}: ${tile.title}` }}
              weeks={period.weeks}
              versus
            />
          ))}
        </div>
      ) : (
        <p className="module-empty">No reports are available to your role.</p>
      )}
    </>
  );
}
