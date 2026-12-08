import { useEffect, useState } from "react";
import type { z } from "zod";
import { ReportHeadlines } from "@owneverything/contracts";
import type { ModulePageProps } from "@owneverything/core/web";
import { periodLabel } from "./format.ts";
import { errorText, StatTile } from "./reports-page.tsx";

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
  if (!allowed) return <p className="record-caption">Reports are not available for this role.</p>;
  if (error) return <p role="alert">{error}</p>;
  if (!headlines) return <p role="status">Computing headlines…</p>;
  return (
    <div className="reports-home">
      {headlines.tiles.length ? (
        <div className="report-tiles">
          {headlines.tiles.map(({ report, tile }) => (
            <StatTile key={`${report}:${tile.key}`} tile={{ ...tile, title: `${labels[report]}: ${tile.title}` }} weeks={headlines.window.weeks} />
          ))}
        </div>
      ) : (
        <p className="empty-message">No reports are available to your role.</p>
      )}
      <p className="record-caption">
        {periodLabel(headlines.window)}, UTC weeks. <a href="/reports">Open reports</a>
      </p>
    </div>
  );
}

const labels: Record<string, string> = {
  issues: "Issues",
  support: "Support",
  sales: "Sales",
  operations: "Operations",
  messages: "Messages",
  documents: "Documents",
};
