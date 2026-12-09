import { useEffect, useState } from "react";
import { AlertPage, AlertSummary } from "@owneverything/contracts";
import { errorText, type ModulePageProps } from "@owneverything/core/web";
import { AlertTable, type Alert } from "./alert-table.tsx";

const LISTED = 10;

/** Stored alert records only; no live telemetry or health claims. */
export function OpsHome({ actions, records }: ModulePageProps) {
  const [data, setData] = useState<{
    firing: number;
    firingWithoutTicket: number;
    rows: Alert[];
  } | null>(null);
  const [error, setError] = useState("");
  const allowed = Boolean(actions?.permissions.includes("ops:read"));
  useEffect(() => {
    if (!actions || !allowed) return;
    let cancelled = false;
    setError("");
    void Promise.all([
      actions.execute("ops.alert.summary", {}),
      actions.execute("ops.alert.list", { status: "firing", limit: LISTED }),
    ])
      .then(([summary, page]) => {
        if (!cancelled)
          setData({
            ...AlertSummary.parse(summary),
            rows: AlertPage.parse(page).rows,
          });
      })
      .catch((cause) => {
        if (!cancelled) setError(errorText(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [actions, allowed, records?.revision]);
  if (!allowed)
    return (
      <section className="ops-home" aria-label="Firing alerts">
        <p className="module-empty">
          Alert access is not available for this role.
        </p>
      </section>
    );
  return (
    <section className="ops-home" aria-label="Firing alerts">
      <div className="tab-summary">
        <p role="status">
          {error
            ? ""
            : !data
              ? "Loading alerts…"
              : data.firing === 0
                ? "No recorded alerts are firing"
                : `${data.firing.toLocaleString("en-US")} firing · ${data.firingWithoutTicket.toLocaleString("en-US")} without a linked ticket`}
        </p>
        <a className="button-link" href="/ops">
          Open Ops
        </a>
      </div>
      {error && (
        <p className="notice danger" role="alert">
          {error}
        </p>
      )}
      {data && data.rows.length > 0 && (
        <div className="table-scroll">
          <AlertTable rows={data.rows} records={records} />
        </div>
      )}
      <p className="ops-home-note">
        Alerts are recorded from signed sources. This is not live monitoring.
        {data && data.rows.length > 0 && data.firing > data.rows.length
          ? ` The ${data.rows.length} most recently seen are listed.`
          : ""}
      </p>
    </section>
  );
}
